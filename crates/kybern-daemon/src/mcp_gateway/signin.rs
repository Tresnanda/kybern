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

/// The server `name` as a sign-in needs it: its address and OAuth client, secrets read. Only HTTP servers
/// sign in.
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
        McpTransport::Http { .. } => Ok(super::oauth_server(&route).expect("http")),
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

/// `mcp.signin` without a pasted address: start a sign-in and wait for the browser on a loopback port here.
pub async fn start(state: &AppState, name: &str) -> Result<McpSignInResult, RpcError> {
    let server = oauth_target(state, name)?;
    let runtime = state.native_tools.mcp();
    // Nothing else may listen there: a port the browser comes back to here.
    let (listener, port) = bind_loopback().await.ok_or_else(|| RpcError::internal("No free port on this machine for the sign-in"))?;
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
    Ok(McpSignInResult { authorization_url: Some(started.authorization_url), login_id: Some(login_id), listening: true, signed_in: false })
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

type CallbackState = (AppState, String, u16, CancellationToken);

async fn callback_page(State((state, name, port, done)): State<CallbackState>, uri: axum::http::Uri) -> Response {
    let path_and_query = uri.path_and_query().map(|value| value.as_str().to_string()).unwrap_or_default();
    let url = format!("http://127.0.0.1:{port}{path_and_query}");
    match finish(&state, &name, &url).await {
        Ok(()) => {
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

/// Finish the sign-in of `name` with the address the browser went to, then tell what uses the server.
pub async fn finish(state: &AppState, name: &str, callback: &str) -> Result<(), RpcError> {
    let server = oauth_target(state, name)?;
    let runtime = state.native_tools.mcp();
    runtime.oauth.complete(&server, callback).await.map_err(oauth_error)?;
    runtime.sign_ins.end_for(name);
    signed_in(state, name).await;
    Ok(())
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
    let (name, handoff, expected) = {
        let runtime = state.native_tools.mcp();
        let waiting = runtime.sign_ins.waiting.lock().unwrap();
        let waiting =
            waiting.get(login_id).ok_or_else(|| RpcError::invalid_params("This sign-in isn't waiting anymore. Start it again."))?;
        (waiting.server.clone(), waiting.handoff.clone(), waiting.state.clone())
    };
    crate::login_handoff::check_redirect(&handoff, &expected, path_and_query)
        .map_err(|error| RpcError::invalid_params(error.to_string()))?;
    let url = format!("http://127.0.0.1:{}{path_and_query}", handoff.port);
    let status = match finish(state, &name, &url).await {
        Ok(()) => 200,
        Err(_) => 400,
    };
    Ok(PeerLoginCallbackResult { status, location: None })
}
