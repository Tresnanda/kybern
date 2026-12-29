//! `/mcp/up/<name>`: the relay a session's MCP client talks to (T3's `McpGatewayHttp`).
//!
//! HTTP servers get a byte-for-byte relay of JSON and event streams: only the bytes pass, never Kybern's
//! schemas, so foreign payloads reach the agent as the server sent them. The session's own token stops
//! here; the server's credentials (OAuth token or configured headers) are added here and go nowhere else.
//! Stdio servers are served from the pool: the relay is an MCP server to the agent.
//!
//! A route whose server is on another machine is forwarded there ([`super::peers::forward`]), and that
//! machine serves it through [`serve_peer`] with the same checks, as a session of its own.
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use futures::StreamExt;
use http_body_util::BodyExt;
use kybern_protocol::{McpServerStatus, McpTransport};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::mux::is_answer;
use super::pool::{Answer, InFlight, StdioPool, StdioSpec};
use super::resolve::ResolvedServer;
use super::{Binding, McpRuntime};
use crate::state::AppState;

/// JSON-RPC requests are small; a body past this is not one an MCP client sends.
pub const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
pub(super) const SESSION_HEADER: &str = "mcp-session-id";

pub fn routes() -> Router<AppState> {
    Router::new().route("/mcp/up/{name}", any(handle))
}

pub(super) fn forwarded_request_header(name: &str) -> bool {
    // mcp-protocol-version and the per-message headers of newer protocols; the session id is checked first.
    name == "accept" || name == "content-type" || name == "last-event-id" || (name.starts_with("mcp-") && name != SESSION_HEADER)
}

pub(super) fn forwarded_response_header(name: &str) -> bool {
    name == "content-type" || name.starts_with("mcp-")
}

pub(super) fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(super) fn refuse(status: StatusCode, error: &str, message: &str) -> Response {
    no_store((status, Json(json!({ "error": error, "message": message }))).into_response())
}

pub(super) fn empty(status: StatusCode) -> Response {
    no_store(status.into_response())
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
}

/// What the request carries: method, headers and the bounded body.
pub(super) struct Incoming {
    pub(super) method: Method,
    pub(super) headers: HeaderMap,
    pub(super) body: Option<Bytes>,
    /// Refuse a server that isn't on the internet, by the address it is reached at.
    pub(super) internet_only: bool,
}

async fn handle(
    State(state): State<AppState>,
    Path(name): Path<String>,
    extensions: axum::http::Extensions,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires. Agents
    // run on this machine: the Tailscale listener serves the same routes, and never these.
    let peer = extensions.get::<axum::extract::ConnectInfo<std::net::SocketAddr>>().map(|info| info.0);
    if headers.contains_key(header::ORIGIN) || !peer.is_some_and(|peer| peer.ip().is_loopback()) {
        return empty(StatusCode::FORBIDDEN);
    }
    if !matches!(method, Method::POST | Method::GET | Method::DELETE) {
        let mut response = empty(StatusCode::METHOD_NOT_ALLOWED);
        response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("GET, POST, DELETE"));
        return response;
    }
    // Only a provider session's own token: clients and other machines never reach a user's servers here.
    let Some(token) = bearer(&headers).map(str::to_string) else { return invalid_credential() };
    let Some((thread_id, session)) = state.native_tools.session_of(&token) else {
        tracing::debug!(target: "kybern::mcp", server = %name, reason = "credential", "refused a gateway request");
        return invalid_credential();
    };
    if let Some(home) = &state.box_home {
        let body = match http_body_util::Limited::new(body, MAX_REQUEST_BYTES).collect().await {
            Ok(collected) => Some(collected.to_bytes()).filter(|body| !body.is_empty()),
            Err(_) => return empty(StatusCode::PAYLOAD_TOO_LARGE),
        };
        return super::boxed::relay(home, thread_id, name, Incoming { method, headers, body, internet_only: false }).await;
    }
    let runtime = state.native_tools.mcp();
    let Some(binding) = runtime.binding(session) else { return empty(StatusCode::NOT_FOUND) };
    let Some(route) = binding.routes.get(&name).cloned() else { return empty(StatusCode::NOT_FOUND) };
    if !still_allowed(&state, &binding, &route) {
        tracing::debug!(target: "kybern::mcp", server = %name, reason = "not_allowed", "refused a gateway request");
        return empty(StatusCode::NOT_FOUND);
    }
    let body = if method == Method::POST {
        let declared =
            headers.get(header::CONTENT_LENGTH).and_then(|value| value.to_str().ok()).and_then(|value| value.parse::<usize>().ok());
        if declared.is_some_and(|length| length > MAX_REQUEST_BYTES) {
            return empty(StatusCode::PAYLOAD_TOO_LARGE);
        }
        match http_body_util::Limited::new(body, MAX_REQUEST_BYTES).collect().await {
            Ok(collected) => Some(collected.to_bytes()),
            Err(_) => return empty(StatusCode::PAYLOAD_TOO_LARGE),
        }
    } else {
        None
    };
    let incoming = Incoming { method, headers, body, internet_only: false };
    let authorized = {
        let (state, token, binding, route) = (state.clone(), token.clone(), binding.clone(), route.clone());
        move || {
            // The token still names this session, the route is current, and settings still allow it.
            state.native_tools.session_of(&token).is_some_and(|(_, current)| current == binding.session)
                && !binding.revoked.is_cancelled()
                && still_allowed(&state, &binding, &route)
        }
    };
    serve_route(&state, &runtime, &binding, &route, incoming, &authorized, None).await
}

/// Answer one request on a route the caller is allowed: forward it to the machine that hosts the server, or
/// relay it to the server here. `stop` ends it early too (the other machine's stream closed).
async fn serve_route(
    state: &AppState,
    runtime: &Arc<McpRuntime>,
    binding: &Arc<Binding>,
    route: &ResolvedServer,
    incoming: Incoming,
    authorized: &(dyn Fn() -> bool + Send + Sync),
    stop: Option<CancellationToken>,
) -> Response {
    let started = std::time::Instant::now();
    let ended = runtime.route_ended(binding, &route.server);
    // The daemon stopping ends open streams too: its graceful shutdown waits for every connection.
    let (stopping, watched) = (state.shutdown.clone(), ended.clone());
    tokio::spawn(async move {
        let stopped = async {
            match stop {
                Some(stop) => stop.cancelled_owned().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = stopped => watched.cancel(),
            _ = stopping.cancelled() => watched.cancel(),
            _ = watched.cancelled() => {}
        }
    });
    // Dropped with the response body: an answered request, or a stream the agent hung up on, ends its watch.
    let answered = ended.clone().drop_guard();
    let response = match (&route.host, &route.transport) {
        (Some(_), _) => super::peers::forward(state, binding, route, incoming, ended).await,
        (None, McpTransport::Http { .. }) => http_relay(state, runtime, binding, route, incoming, ended, authorized).await,
        (None, McpTransport::Stdio { .. }) => stdio_relay(runtime, binding, route, incoming, ended).await,
    };
    tracing::debug!(target: "kybern::mcp", server = %route.server, host = ?route.host.as_ref().map(|host| &host.machine_name), peer = ?binding.peer, status = response.status().as_u16(), ms = started.elapsed().as_millis() as u64, "gateway request");
    let (parts, body) = response.into_parts();
    let body = body.map_frame(move |frame| {
        let _answered = &answered;
        frame
    });
    Response::from_parts(parts, Body::new(body))
}

/// A request of another machine's session (`peer.mcp.open`), on a server this machine shares: every check a local
/// session's request gets, with the calling machine in place of a session token. `stop` is the stream's end.
pub(super) async fn serve_peer(
    state: &AppState,
    binding: &Arc<Binding>,
    route: &ResolvedServer,
    incoming: Incoming,
    stop: CancellationToken,
) -> Response {
    let runtime = state.native_tools.mcp();
    if binding.revoked.is_cancelled() || !still_allowed(state, binding, route) {
        tracing::debug!(target: "kybern::mcp", server = %route.server, peer = ?binding.peer, reason = "not_allowed", "refused a request of another machine");
        return empty(StatusCode::NOT_FOUND);
    }
    let authorized = {
        let (state, binding, route) = (state.clone(), binding.clone(), route.clone());
        move || !binding.revoked.is_cancelled() && still_allowed(&state, &binding, &route)
    };
    serve_route(state, &runtime, binding, route, incoming, &authorized, Some(stop)).await
}

fn invalid_credential() -> Response {
    let mut response = refuse(StatusCode::UNAUTHORIZED, "invalid_mcp_credential", "A valid Kybern MCP credential is required.");
    response.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer error=\"invalid_token\""));
    response
}

/// Whether current settings still give the session's thread this server as it was routed. For another
/// machine's session, the server must also still be shared; for a route to another machine's server, that
/// machine must still be the one this thread gets it from.
pub fn still_allowed(state: &AppState, binding: &Binding, route: &ResolvedServer) -> bool {
    let settings = state.settings.get();
    if route.host.is_some() {
        let peers = super::peers::peer_inputs(&state.native_tools.mcp());
        return super::resolve::still_routes_remote(&settings.mcp_gateway, &binding.scope(), route, &peers);
    }
    if binding.peer.is_some() && !settings.mcp_gateway.servers.get(&route.server).is_some_and(|server| server.share_with_machines) {
        return false;
    }
    super::resolve::still_allows(&settings.mcp_gateway, &binding.scope(), route, &super::env_lookup, &super::secret_lookup)
}

/// The addresses of a name that are on the internet, for [`internet_client`].
struct OnTheInternet<L>(L);

impl<L, F> reqwest::dns::Resolve for OnTheInternet<L>
where
    L: Fn(String) -> F + Send + Sync,
    F: std::future::Future<Output = std::io::Result<Vec<std::net::SocketAddr>>> + Send + 'static,
{
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let found = (self.0)(name.as_str().to_string());
        Box::pin(async move {
            let public: Vec<_> = found.await?.into_iter().filter(|addr| super::boxed::is_public(addr.ip())).collect();
            match public.is_empty() {
                true => Err("the name has no address on the internet".into()),
                false => Ok(Box::new(public.into_iter()) as reqwest::dns::Addrs),
            }
        })
    }
}

async fn lookup(name: String) -> std::io::Result<Vec<std::net::SocketAddr>> {
    Ok(tokio::net::lookup_host((name, 0)).await?.collect())
}

/// [`upstream_client`] for a server that an agent in a sandbox may use only because it is on the internet. The name is
/// looked up for each new connection, which goes to an address that was checked: a name in public can lead into the
/// user's own network. No proxy, which would look it up itself.
fn internet_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| internet_client_with(lookup))
}

fn internet_client_with<L, F>(lookup: L) -> reqwest::Client
where
    L: Fn(String) -> F + Send + Sync + 'static,
    F: std::future::Future<Output = std::io::Result<Vec<std::net::SocketAddr>>> + Send + 'static,
{
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(15))
        .no_proxy()
        .dns_resolver(Arc::new(OnTheInternet(lookup)))
        .build()
        .expect("the client has nothing that can fail")
}

/// The upstream client: never follows a redirect (it would carry the credential to an address nobody
/// configured), no overall timeout (event streams stay open).
fn upstream_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_default()
    })
}

async fn http_relay(
    state: &AppState,
    runtime: &Arc<McpRuntime>,
    binding: &Arc<Binding>,
    route: &ResolvedServer,
    incoming: Incoming,
    ended: CancellationToken,
    authorized: &(dyn Fn() -> bool + Send + Sync),
) -> Response {
    let McpTransport::Http { url, headers: configured } = &route.transport else { unreachable!() };
    // An upstream session belongs to the session that opened it; an unknown one is answered as expired.
    let session_id = incoming.headers.get(SESSION_HEADER).and_then(|value| value.to_str().ok()).map(str::to_string);
    if let Some(id) = &session_id
        && !binding.upstream_sessions.lock().unwrap().get(&route.route).is_some_and(|owned| owned.contains(id))
    {
        return empty(StatusCode::NOT_FOUND);
    }
    let mut forwarded = reqwest::header::HeaderMap::new();
    for (name, value) in &incoming.headers {
        if forwarded_request_header(name.as_str()) {
            forwarded.insert(name.clone(), value.clone());
        }
    }
    if let Some(id) = &session_id
        && let Ok(value) = HeaderValue::from_str(id)
    {
        forwarded.insert(HeaderName::from_static(SESSION_HEADER), value);
    }
    let static_authorization = super::has_configured_authorization(route);
    for header in configured {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(header.name.as_bytes()), HeaderValue::from_str(&header.value)) {
            forwarded.insert(name, value);
        }
    }
    let oauth = super::oauth_server(route);
    let client = if incoming.internet_only { internet_client() } else { upstream_client() };
    let send = |token: Option<String>| {
        let mut request = client.request(incoming.method.clone(), url.as_str()).headers(forwarded.clone());
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = &incoming.body {
            request = request.body(body.clone());
        }
        request.send()
    };
    // Unlike T3, whose adapters turn a failed handshake into a card, every harness gets the thread's card here.
    let sign_in_required = || {
        // Settings shows what the relay last found, as T3 Code's gateway does.
        runtime.remember_probe(&route.server, McpServerStatus::NeedsSignIn);
        // Another machine's session has no thread here: the sign-in is done on this machine.
        if binding.peer.is_some() {
            let here = super::peers::this_machine_name(state);
            let message = format!(
                "{} needs a sign-in on {here}. Sign in to it in Kybern on {here} (Settings → Tools), then try again.",
                route.server
            );
            if let Some(id) = mid_session_call(incoming.body.as_deref()) {
                return rpc_error(&id, -32001, &message);
            }
            return refuse(StatusCode::UNAUTHORIZED, "mcp_sign_in_required", &message);
        }
        state.orchestrator.mcp_sign_in_card(binding.thread_id, &route.server);
        // A call in a running session gets an answer the agent can read: a 401 there reads as a broken
        // header and makes Claude Code drop the server's tools until it reconnects.
        if let Some(id) = mid_session_call(incoming.body.as_deref()) {
            let message = sign_in_message(&route.server);
            return rpc_error(&id, -32001, &message);
        }
        refuse(StatusCode::UNAUTHORIZED, "mcp_sign_in_required", &sign_in_message(&route.server))
    };
    let revoked = || empty(StatusCode::NOT_FOUND);
    // Runs `work` unless the route ends first.
    async fn while_routed<T>(ended: &CancellationToken, work: impl std::future::Future<Output = T>) -> Option<T> {
        tokio::select! {
            value = work => Some(value),
            _ = ended.cancelled() => None,
        }
    }
    let mut token = None;
    if !static_authorization && let Some(server) = &oauth {
        match while_routed(&ended, runtime.oauth.access_token(server, None)).await {
            None => return revoked(),
            Some(found) => token = found,
        }
    }
    if !authorized() {
        return revoked();
    }
    let Some(sent) = while_routed(&ended, send(token.clone())).await else { return revoked() };
    let mut response = match sent {
        Ok(response) => response,
        Err(_) => return refuse(StatusCode::BAD_GATEWAY, "mcp_upstream_unreachable", &format!("{} couldn't be reached.", route.server)),
    };
    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        && !static_authorization
        && let Some(server) = &oauth
    {
        match &token {
            // The upstream may have revoked it early: refresh once, then ask for a new sign-in.
            Some(used) => {
                let Some(next) = while_routed(&ended, runtime.oauth.access_token(server, Some(used))).await else { return revoked() };
                let Some(next) = next.filter(|next| next != used) else { return sign_in_required() };
                // Anything may have changed while the refresh waited.
                if !authorized() {
                    return revoked();
                }
                let Some(retried) = while_routed(&ended, send(Some(next))).await else { return revoked() };
                response = match retried {
                    Ok(response) => response,
                    Err(_) => {
                        return refuse(
                            StatusCode::BAD_GATEWAY,
                            "mcp_upstream_unreachable",
                            &format!("{} couldn't be reached.", route.server),
                        );
                    }
                };
                if response.status() == reqwest::StatusCode::UNAUTHORIZED {
                    return sign_in_required();
                }
            }
            // No sign-in held: when the server offers one, Kybern signs in; otherwise its own 401 goes back.
            None => {
                if while_routed(&ended, runtime.oauth.offers_sign_in(server)).await == Some(true) {
                    return sign_in_required();
                }
            }
        }
    }
    let status = response.status();
    if status.is_redirection() {
        tracing::warn!(target: "kybern::mcp", server = %route.server, "refused an upstream redirect");
        return refuse(StatusCode::BAD_GATEWAY, "mcp_upstream_redirect", &format!("{} answered with a redirect.", route.server));
    }
    if status.is_success() && runtime.cached_probe(&route.server) == Some(McpServerStatus::NeedsSignIn) {
        runtime.remember_probe(&route.server, McpServerStatus::Connected);
    }
    if let Some(issued) = response.headers().get(SESSION_HEADER).and_then(|value| value.to_str().ok())
        && status.is_success()
    {
        binding.upstream_sessions.lock().unwrap().entry(route.route.clone()).or_default().insert(issued.to_string());
    }
    if incoming.method == Method::DELETE
        && status.is_success()
        && let Some(id) = &session_id
        && let Some(owned) = binding.upstream_sessions.lock().unwrap().get_mut(&route.route)
    {
        owned.remove(id);
    }
    let mut out = Response::builder().status(status.as_u16());
    // Event streams must reach the agent as they arrive, not after a compression buffer.
    out = out.header(header::CACHE_CONTROL, "no-store, no-transform");
    for (name, value) in response.headers() {
        if forwarded_response_header(name.as_str()) {
            out = out.header(name, value);
        }
    }
    // Revoking the session or changing settings ends a stream already open; an agent that hangs up drops it.
    let stream = response.bytes_stream().take_until(ended.cancelled_owned());
    out.body(Body::from_stream(stream)).unwrap_or_else(|_| empty(StatusCode::BAD_GATEWAY))
}

/// The id of a JSON-RPC request other than `initialize`, which only a running session sends.
pub(super) fn mid_session_call(body: Option<&[u8]>) -> Option<Value> {
    let message: Value = serde_json::from_slice(body?).ok()?;
    let id = message.get("id").filter(|id| !id.is_null())?.clone();
    (message.get("method").and_then(Value::as_str)? != "initialize").then_some(id)
}

/// What an agent reads when a server waits for a sign-in: plain enough that it stops guessing at headers or
/// tokens of its own and tells the user what to do. The thread's Sign in card is posted with it.
fn sign_in_message(server: &str) -> String {
    format!(
        "{server} needs the user to sign in. Your request is fine; don't add headers or tokens. Ask the user to sign in to {server} in Kybern (the Sign in card in this conversation, or Settings → Tools), then try again."
    )
}

pub(super) fn rpc_error(id: &Value, code: i64, message: &str) -> Response {
    no_store(Json(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })).into_response())
}

/// A stdio server that failed or stopped, as the agent hears it: one fixed sentence. Its stderr stays in
/// the daemon, behind Show details on the server's card, and never reaches the transcript.
fn server_failed(id: &Value, error: &super::pool::StdioError) -> Response {
    rpc_error(id, -32000, &error.agent_message())
}

/// The process spec of a resolved stdio server for `binding`'s session.
pub fn stdio_spec(binding: &Binding, route: &ResolvedServer) -> Option<StdioSpec> {
    let McpTransport::Stdio { command, args, cwd, env } = &route.transport else { return None };
    Some(StdioSpec {
        server: route.server.clone(),
        command: command.clone(),
        args: args.clone(),
        cwd: cwd.as_ref().map(std::path::PathBuf::from).unwrap_or_else(|| binding.root.clone()),
        env: env.iter().map(|variable| (variable.name.clone(), variable.value.clone())).collect(),
        root: binding.root.clone(),
    })
}

async fn stdio_relay(
    runtime: &Arc<McpRuntime>,
    binding: &Arc<Binding>,
    route: &ResolvedServer,
    incoming: Incoming,
    ended: CancellationToken,
) -> Response {
    let Some(spec) = stdio_spec(binding, route) else { return empty(StatusCode::NOT_FOUND) };
    let key = StdioPool::key(&route.server, route.account.as_deref(), route.process, &binding.root, binding.session);
    match incoming.method {
        // The session's stream of what isn't tied to one request: list changes, log messages, updates.
        Method::GET => {
            return match runtime.pool.open_stream(&key, &spec, binding.session).await {
                Ok(stream) => event_stream(None, stream, false, None, ended),
                Err(_) => empty(StatusCode::SERVICE_UNAVAILABLE),
            };
        }
        Method::DELETE => {
            runtime.pool.detach(&key, binding.session).await;
            return empty(StatusCode::OK);
        }
        _ => {}
    }
    let Some(message) = incoming.body.as_ref().and_then(|body| serde_json::from_slice::<Value>(body).ok()) else {
        return no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Invalid JSON" } })),
            )
                .into_response(),
        );
    };
    let id = message.get("id").cloned();
    let streams = incoming
        .headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|accept| accept.contains("text/event-stream"));
    match runtime.pool.handle(&key, &spec, binding.session, message, &ended).await {
        Err(error) => match id {
            Some(id) if !id.is_null() => server_failed(&id, &error),
            _ => empty(StatusCode::ACCEPTED),
        },
        Ok(Answer::Accepted) => empty(StatusCode::ACCEPTED),
        Ok(Answer::Message(message)) => no_store(Json(message).into_response()),
        Ok(Answer::Ended) => empty(StatusCode::NOT_FOUND),
        Ok(Answer::Replies { first, rest, guard }) => {
            if is_answer(&first) {
                return no_store(Json(first).into_response());
            }
            if streams {
                return event_stream(Some(first), rest, true, Some(guard), ended);
            }
            // A client that takes JSON alone gets the answer; what came before it has nowhere to go.
            let mut rest = rest;
            let answer = tokio::select! {
                answer = async {
                    while let Some(next) = rest.recv().await {
                        if is_answer(&next) {
                            return Some(next);
                        }
                    }
                    None
                } => answer,
                _ = ended.cancelled() => return empty(StatusCode::NOT_FOUND),
            };
            drop(guard);
            match answer {
                Some(answer) => no_store(Json(answer).into_response()),
                None => match id {
                    Some(id) => rpc_error(&id, -32000, &format!("{} stopped. Open Settings → Tools in Kybern for details.", route.server)),
                    None => empty(StatusCode::ACCEPTED),
                },
            }
        }
    }
}

/// Messages to a session as an event stream: `first`, then the rest. A request's stream (`ends_with_answer`)
/// ends after its answer; a session's own stream when the route ends or the agent hangs up. `guard` keeps
/// the request open until then, and cancels it with the server if the stream ends first.
fn event_stream(
    first: Option<Value>,
    rest: mpsc::UnboundedReceiver<Value>,
    ends_with_answer: bool,
    guard: Option<InFlight>,
    ended: CancellationToken,
) -> Response {
    let messages = futures::stream::unfold((first, rest, guard, false), move |(first, mut rest, guard, done)| async move {
        if done {
            return None;
        }
        let next = match first {
            Some(first) => first,
            None => rest.recv().await?,
        };
        let done = ends_with_answer && is_answer(&next);
        let mut frame = b"event: message\ndata: ".to_vec();
        frame.extend_from_slice(next.to_string().as_bytes());
        frame.extend_from_slice(b"\n\n");
        Some((Ok::<_, std::convert::Infallible>(Bytes::from(frame)), (None, rest, guard, done)))
    })
    .take_until(ended.cancelled_owned());
    let response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-store, no-transform")
        .body(Body::from_stream(messages));
    response.unwrap_or_else(|_| empty(StatusCode::BAD_GATEWAY))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A request's event stream closes after the answer, or a client would wait on it forever.
    #[tokio::test]
    async fn a_request_stream_ends_after_its_answer_and_a_session_stream_does_not() {
        let (sender, receiver) = mpsc::unbounded_channel();
        sender.send(json!({ "jsonrpc": "2.0", "id": 3, "result": {} })).unwrap();
        sender.send(json!({ "jsonrpc": "2.0", "method": "notifications/message" })).unwrap();
        let first = json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progress": 1 } });
        let response = event_stream(Some(first), receiver, true, None, CancellationToken::new());
        assert_eq!(response.headers()[header::CONTENT_TYPE], "text/event-stream");
        let body = String::from_utf8(response.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
        assert_eq!(body.matches("event: message\ndata: ").count(), 2, "{body}");
        assert!(body.contains("notifications/progress") && body.contains("\"id\":3") && !body.contains("notifications/message"));
        // A session's own stream stays open until the route ends.
        let (sender, receiver) = mpsc::unbounded_channel();
        sender.send(json!({ "jsonrpc": "2.0", "id": 3, "result": {} })).unwrap();
        let ended = CancellationToken::new();
        let mut body = event_stream(None, receiver, false, None, ended.clone()).into_body().into_data_stream();
        assert!(body.next().await.is_some());
        ended.cancel();
        assert!(body.next().await.is_none());
        drop(sender);
    }

    #[tokio::test]
    async fn a_name_on_the_internet_never_leads_into_this_network() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://mcp.example.com:{}/", listener.local_addr().unwrap().port());
        for found in [vec!["127.0.0.1"], vec!["::ffff:127.0.0.1", "10.0.0.1", "fd00::1"], vec![]] {
            let client = internet_client_with(move |name| {
                assert_eq!(name, "mcp.example.com");
                let found = found.iter().map(|ip| std::net::SocketAddr::new(ip.parse().unwrap(), 0)).collect();
                async move { Ok(found) }
            });
            tokio::select! {
                biased;
                _ = listener.accept() => panic!("it was reached"),
                answer = client.post(&url).body("{}").send() => assert!(answer.unwrap_err().is_connect()),
            }
        }
    }

    /// A server's stderr can hold anything, a token included: the agent's answer never carries it.
    #[tokio::test]
    async fn a_failed_server_answers_the_agent_without_its_stderr() {
        let error = super::super::pool::StdioError {
            server: "memory".into(),
            stopped: false,
            detail: "memory refused to start: token=ghp_SECRET".into(),
        };
        let response = server_failed(&json!(7), &error);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(!text.contains("ghp_SECRET"), "{text}");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["error"]["message"], "memory failed to start. Open Settings → Tools in Kybern for details.");
        assert_eq!(value["id"], 7);
    }
}
