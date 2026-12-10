//! Signing in to a server: the daemon waits on its own loopback port for the browser (a browser on this
//! machine needs nothing pasted), takes the address pasted back from a browser anywhere else (T3), and lets
//! the desktop's daemon on another computer catch the redirect there (`login_handoff`, `Source::Mcp`).
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::State;
use axum::response::{Html, IntoResponse, Response};
use chrono::{DateTime, Utc};
use kybern_protocol::methods::{LoginHandoff, PeerLoginCallbackResult, PeerLoginPeek};
use kybern_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use kybern_protocol::{McpSignInResult, McpTransport, RpcError};
use rand::RngExt;
use tokio_util::sync::CancellationToken;

use super::oauth::{OAuthError, OAuthServer};
use super::resolve::{ResolvedServer, Scope};
use crate::state::AppState;

/// How long a sign-in waits for the browser.
const WAIT: Duration = Duration::from_secs(10 * 60);

struct Waiting {
    server: String,
    account: String,
    authorization_url: String,
    handoff: LoginHandoff,
    state: String,
    expires_at: DateTime<Utc>,
    done: CancellationToken,
}

/// Sign-ins waiting for the browser, by login id.
#[derive(Default)]
pub struct SignIns {
    waiting: Mutex<HashMap<String, Waiting>>,
}

impl SignIns {
    fn end_for(&self, server: &str) {
        self.waiting.lock().unwrap().retain(|_, waiting| {
            let keep = waiting.server != server;
            if !keep {
                waiting.done.cancel();
            }
            keep
        });
    }
}

/// The server `name` as a sign-in needs it: its address and OAuth client, secrets read, for its default
/// account (`for_account` names another). Only HTTP servers sign in.
pub fn oauth_target(state: &AppState, name: &str) -> Result<OAuthServer, RpcError> {
    oauth_target_in(&state.settings.get(), name)
}

/// [`oauth_target`] from these settings.
pub fn oauth_target_in(settings: &kybern_protocol::Settings, name: &str) -> Result<OAuthServer, RpcError> {
    let gateway = &settings.mcp_gateway;
    let server = gateway.servers.get(name).ok_or_else(|| not_found(name))?;
    let mut forced = gateway.clone();
    forced.enabled = true;
    let mut only = server.clone();
    only.enabled = true;
    forced.servers = [(name.to_string(), only)].into();
    forced.projects.clear();
    forced.threads.clear();
    let resolution = super::resolve::resolve(&forced, &Scope::default(), &super::env_lookup, &super::secret_lookup);
    if let Some(left) = resolution.left_out.into_iter().next() {
        return Err(RpcError::invalid_params(left.problem.hint.clone().unwrap_or_default()).with_problem(&left.problem));
    }
    let route: ResolvedServer = resolution.servers.into_iter().next().ok_or_else(|| not_found(name))?;
    match &route.transport {
        McpTransport::Http { .. } => {
            let target = super::oauth_server(&route).expect("http");
            Ok(target.for_account(super::accounts::default_of(server).as_deref()))
        }
        McpTransport::Stdio { .. } => {
            Err(RpcError::invalid_params(format!("{name} runs as a command on this machine; it has no sign-in.")))
        }
    }
}

fn not_found(name: &str) -> RpcError {
    let problem = Problem::new(ProblemKind::NotFound, format!("No MCP server is named {name} on this machine."))
        .with_subject("mcp_server")
        .with_copy(format!("{name} isn't in Settings → Tools"), "Add it again, then sign in.");
    RpcError::not_found("MCP server").with_problem(&problem)
}

/// An OAuth failure as an RPC error people can act on.
pub fn oauth_error(error: OAuthError) -> RpcError {
    let problem = Problem::new(ProblemKind::McpSignInRequired, error.detail.clone())
        .with_subject(error.server.clone())
        .with_copy(format!("Couldn't sign in to {}", error.server), error.detail.clone())
        .with_action(ProblemAction::new("mcp_sign_in", "Sign in again").with_params(serde_json::json!({ "server": error.server })));
    RpcError::invalid_params(error.detail).with_problem(&problem)
}

/// Which account a sign-in is for: a new one (Add account), the one asked for, else the default (the first,
/// which a server without accounts signs in as).
async fn account_to_sign_in(state: &AppState, name: &str, account: Option<&str>, add: bool) -> Result<String, RpcError> {
    if add {
        // A sign-in saved before accounts is listed first, so the new account never takes its place.
        super::accounts::adopt_first(state, name).await;
    }
    let settings = state.settings.get();
    let server = settings.mcp_gateway.servers.get(name).ok_or_else(|| not_found(name))?;
    if add {
        return Ok(super::accounts::next_id(server));
    }
    if let Some(account) = account {
        if !server.accounts.iter().any(|held| held.id == account) {
            let problem = Problem::new(ProblemKind::NotFound, format!("{name} has no account {account}."))
                .with_subject(name)
                .with_copy("That account was removed", "Add the account again from the server in Settings → Tools.");
            return Err(RpcError::invalid_params("That account was removed").with_problem(&problem));
        }
        return Ok(account.to_string());
    }
    Ok(super::accounts::default_of(server).unwrap_or_else(|| kybern_protocol::MCP_FIRST_ACCOUNT.to_string()))
}

/// `mcp.signin` without a pasted address: start a sign-in and wait for the browser on a loopback port here.
pub async fn start(state: &AppState, name: &str, account: Option<&str>, add: bool) -> Result<McpSignInResult, RpcError> {
    let account = account_to_sign_in(state, name, account, add).await?;
    let server = oauth_target(state, name)?.for_account(Some(&account));
    let runtime = state.native_tools.mcp();
    // Nothing else may listen there: a port the browser comes back to here. The port the server's client was
    // registered with comes first, so another account signs in with the same client (design §10).
    let registered = runtime.oauth.registered_redirect(&server).and_then(|uri| reqwest::Url::parse(&uri).ok()?.port());
    let bound = match registered {
        Some(port) => tokio::net::TcpListener::bind(("127.0.0.1", port)).await.ok().map(|listener| (listener, port)),
        None => None,
    };
    let (listener, port) = match bound {
        Some(bound) => bound,
        None => bind_loopback().await.ok_or_else(|| RpcError::internal("No free port on this machine for the sign-in"))?,
    };
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let started = runtime.oauth.start(&server, &redirect_uri).await.map_err(oauth_error)?;
    runtime.sign_ins.end_for(name);
    let login_id = uuid::Uuid::new_v4().to_string();
    let done = CancellationToken::new();
    let expires_at = Utc::now() + chrono::Duration::from_std(WAIT).unwrap_or_default();
    runtime.sign_ins.waiting.lock().unwrap().insert(
        login_id.clone(),
        Waiting {
            server: name.to_string(),
            account: account.clone(),
            authorization_url: started.authorization_url.clone(),
            handoff: LoginHandoff { port, path: "/callback".into() },
            state: started.state,
            expires_at,
            done: done.clone(),
        },
    );
    let app = axum::Router::new().route("/callback", axum::routing::get(callback_page)).with_state((
        state.clone(),
        name.to_string(),
        account.clone(),
        port,
        done.clone(),
    ));
    let (stop, id) = (done.clone(), login_id.clone());
    let cleanup = state.clone();
    tokio::spawn(async move {
        let wait = async move {
            tokio::select! {
                _ = stop.cancelled() => {}
                _ = tokio::time::sleep(WAIT) => {}
            }
        };
        let _ = axum::serve(listener, app).with_graceful_shutdown(wait).await;
        cleanup.native_tools.mcp().sign_ins.waiting.lock().unwrap().remove(&id);
    });
    Ok(McpSignInResult {
        authorization_url: Some(started.authorization_url),
        login_id: Some(login_id),
        listening: true,
        signed_in: false,
        account: Some(account),
    })
}

async fn bind_loopback() -> Option<(tokio::net::TcpListener, u16)> {
    for _ in 0..20 {
        let port: u16 = rand::rng().random_range(20_000..60_000);
        if let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            return Some((listener, port));
        }
    }
    None
}

type CallbackState = (AppState, String, String, u16, CancellationToken);

async fn callback_page(State((state, name, account, port, done)): State<CallbackState>, uri: axum::http::Uri) -> Response {
    let path_and_query = uri.path_and_query().map(|value| value.as_str().to_string()).unwrap_or_default();
    let url = format!("http://127.0.0.1:{port}{path_and_query}");
    match finish(&state, &name, Some(&account), &url).await {
        Ok(_) => {
            done.cancel();
            Html(format!("<!doctype html><meta charset=utf-8><title>Signed in</title><p style=\"font:15px system-ui;margin:3em\">Signed in to {}. You can close this tab.</p>", escape(&name))).into_response()
        }
        Err(error) => Html(format!(
            "<!doctype html><meta charset=utf-8><title>Sign-in failed</title><p style=\"font:15px system-ui;margin:3em\">{}</p>",
            escape(&error.message)
        ))
        .into_response(),
    }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The account a pasted address finishes: the waiting sign-in whose `state` it carries, else `account`, else
/// the default.
fn account_of_callback(state: &AppState, name: &str, account: Option<&str>, callback: &str) -> Option<String> {
    let carried = reqwest::Url::parse(callback.trim())
        .or_else(|_| reqwest::Url::parse(&format!("http://{}", callback.trim())))
        .ok()
        .and_then(|url| url.query_pairs().find(|(key, _)| key == "state").map(|(_, value)| value.into_owned()));
    let runtime = state.native_tools.mcp();
    let waiting = runtime.sign_ins.waiting.lock().unwrap();
    carried
        .and_then(|carried| {
            waiting.values().find(|waiting| waiting.server == name && waiting.state == carried).map(|waiting| waiting.account.clone())
        })
        .or_else(|| account.map(str::to_string))
}

/// Finish the sign-in of `name` with the address the browser went to, then tell what uses the server. Returns
/// the account that holds it.
pub async fn finish(state: &AppState, name: &str, account: Option<&str>, callback: &str) -> Result<String, RpcError> {
    let target = oauth_target(state, name)?;
    let account = account_of_callback(state, name, account, callback)
        .or_else(|| target.account.clone())
        .unwrap_or_else(|| kybern_protocol::MCP_FIRST_ACCOUNT.to_string());
    let server = target.for_account(Some(&account));
    let runtime = state.native_tools.mcp();
    let identity = runtime.oauth.complete(&server, callback).await.map_err(oauth_error)?;
    runtime.sign_ins.end_for(name);
    let held = match super::accounts::signed_in_as(state, name, &account, identity).await {
        Ok(held) => held,
        Err(error) => {
            tracing::warn!(target: "kybern::mcp", server = %name, %error, "could not list the account a sign-in added");
            account
        }
    };
    runtime.server_changed(name);
    signed_in(state, name).await;
    Ok(held)
}

/// After a sign-in: cards settle, probes start over, and live sessions reconnect the server (Claude) or
/// reload their servers (Codex); other harnesses pick it up when the session next opens (T3).
pub async fn signed_in(state: &AppState, name: &str) {
    let runtime = state.native_tools.mcp();
    runtime.remember_probe(name, kybern_protocol::McpServerStatus::Connected);
    for (thread, card) in runtime.take_cards(name) {
        state.orchestrator.mcp_sign_in_resolved(thread, card, kybern_protocol::McpSignInResolution::SignedIn);
    }
    for thread in runtime.threads_routing(name) {
        state.orchestrator.mcp_reconnect(thread, name).await;
    }
}

/// `peer.mcp.signin.peek`: the page and redirect of a sign-in waiting here, for the desktop's daemon.
pub fn peek(state: &AppState, login_id: &str) -> Result<PeerLoginPeek, RpcError> {
    let runtime = state.native_tools.mcp();
    let waiting = runtime.sign_ins.waiting.lock().unwrap();
    let waiting = waiting
        .get(login_id)
        .filter(|waiting| !waiting.done.is_cancelled())
        .ok_or_else(|| RpcError::invalid_params("This sign-in isn't waiting anymore. Start it again."))?;
    Ok(PeerLoginPeek {
        url: waiting.authorization_url.clone(),
        handoff: waiting.handoff.clone(),
        state: waiting.state.clone(),
        expires_at: waiting.expires_at,
    })
}

/// `peer.mcp.signin.callback`: the redirect the desktop's daemon caught, path and query only.
pub async fn callback(state: &AppState, login_id: &str, path_and_query: &str) -> Result<PeerLoginCallbackResult, RpcError> {
    let (name, account, handoff, expected) = {
        let runtime = state.native_tools.mcp();
        let waiting = runtime.sign_ins.waiting.lock().unwrap();
        let waiting =
            waiting.get(login_id).ok_or_else(|| RpcError::invalid_params("This sign-in isn't waiting anymore. Start it again."))?;
        (waiting.server.clone(), waiting.account.clone(), waiting.handoff.clone(), waiting.state.clone())
    };
    crate::login_handoff::check_redirect(&handoff, &expected, path_and_query)
        .map_err(|error| RpcError::invalid_params(error.to_string()))?;
    let url = format!("http://127.0.0.1:{}{path_and_query}", handoff.port);
    let status = match finish(state, &name, Some(&account), &url).await {
        Ok(_) => 200,
        Err(_) => 400,
    };
    Ok(PeerLoginCallbackResult { status, location: None })
}
