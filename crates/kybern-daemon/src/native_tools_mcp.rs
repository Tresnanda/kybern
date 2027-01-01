//! Session-scoped native tool transport. This endpoint never authenticates a
//! normal Kybern client token and never accepts a caller-selected identity.
//!
//! JSON-response Streamable HTTP supports the legacy initialize lifecycle and
//! the per-request 2026-07-28 lifecycle. Provider sessions own capability
//! lifetime; no independent MCP session IDs or resumable streams are issued.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{Result, ensure};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use kybern_drivers::{NativeToolBridge, NativeToolDefinition, NativeToolRestrictions};
use kybern_protocol::ThreadId;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::state::AppState;

const CURRENT_VERSION: &str = "2026-07-28";
const LEGACY_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED_VERSIONS: &[&str] = &[CURRENT_VERSION, "2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_SESSIONS: usize = 1024;
const MAX_REQUEST_BYTES: usize = 1024 * 1024;
/// Room for one computer-use screenshot; text results stay under MAX_TEXT_BYTES.
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 256 * 1024;

#[derive(Clone, Default)]
pub(crate) struct NativeToolsGateway {
    sessions: Arc<Mutex<HashMap<String, Arc<NativeToolSession>>>>,
    /// `kybern askpass` capabilities, one per agent session (see `askpass.rs`).
    askpass: Arc<Mutex<HashMap<String, AskpassSession>>>,
    /// `kybern open-url` capabilities, one per agent session (see `browser_open.rs`).
    browser: Arc<Mutex<HashMap<String, AskpassSession>>>,
    endpoint: Arc<RwLock<Option<String>>>,
    /// The MCP gateway (`mcp_gateway`): its relay takes the same per-session tokens as this endpoint.
    mcp: Arc<crate::mcp_gateway::McpRuntime>,
}

#[derive(Clone, Copy)]
struct AskpassSession {
    thread_id: ThreadId,
    session_instance_id: Uuid,
}

struct NativeToolSession {
    thread_id: ThreadId,
    session_instance_id: Uuid,
    tools: Vec<NativeToolDefinition>,
    instructions: Option<String>,
    permits: Semaphore,
    /// The MCP gateway's tools as `<server>__<tool>`, for harnesses that reach every server through this one
    /// endpoint (Antigravity, Cursor). Set once the session's routes are bound; not limited like `tools`.
    gateway_tools: RwLock<Vec<NativeToolDefinition>>,
}

impl NativeToolsGateway {
    pub(crate) fn set_endpoint(&self, mut addr: SocketAddr) {
        if addr.ip().is_unspecified() {
            addr.set_ip(if addr.is_ipv4() { std::net::Ipv4Addr::LOCALHOST.into() } else { std::net::Ipv6Addr::LOCALHOST.into() });
        }
        *self.endpoint.write().unwrap_or_else(|error| error.into_inner()) = Some(format!("http://{addr}/native-tools/mcp"));
    }

    #[cfg(test)]
    pub(crate) fn register(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        tools: Vec<NativeToolDefinition>,
        restrictions: NativeToolRestrictions,
    ) -> Result<NativeToolBridge> {
        self.register_coordinator(thread_id, session_instance_id, tools, restrictions, None, None)
    }

    pub(crate) fn register_coordinator(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        tools: Vec<NativeToolDefinition>,
        restrictions: NativeToolRestrictions,
        coordinator_instructions: Option<String>,
        guide: Option<String>,
    ) -> Result<NativeToolBridge> {
        let authorization = crate::auth::generate();
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone();
        let bridge = NativeToolBridge {
            server_name: "kybern".into(),
            authorization: endpoint.as_ref().map(|_| authorization.clone()),
            endpoint,
            tools,
            restrictions,
            coordinator_instructions,
            guide,
        };
        bridge.validate()?;
        let mut sessions = self.sessions.lock().unwrap_or_else(|error| error.into_inner());
        // A replacement invalidates the previous session even if its process
        // finishes shutting down later. Revocation is keyed to the instance.
        let replacing = sessions.values().any(|session| session.thread_id == thread_id);
        ensure!(replacing || sessions.len() < MAX_SESSIONS, "Too many native tool sessions. Release an idle thread and retry.");
        sessions.retain(|_, session| session.thread_id != thread_id);
        sessions.insert(
            crate::auth::hash(&authorization),
            Arc::new(NativeToolSession {
                thread_id,
                session_instance_id,
                tools: bridge.tools().cloned().collect(),
                instructions: mcp_instructions(&bridge),
                permits: Semaphore::new(4),
                gateway_tools: RwLock::default(),
            }),
        );
        Ok(bridge)
    }

    /// Issue the credential `kybern askpass` uses in this session, and the
    /// address it calls. A replacement revokes the thread's earlier one.
    pub(crate) fn register_askpass(&self, thread_id: ThreadId, session_instance_id: Uuid) -> Option<(String, String)> {
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone()?;
        let url = endpoint.strip_suffix("/mcp").map(|base| format!("{base}/askpass"))?;
        let token = crate::auth::generate();
        let mut sessions = self.askpass.lock().unwrap_or_else(|error| error.into_inner());
        sessions.retain(|_, session| session.thread_id != thread_id);
        sessions.insert(crate::auth::hash(&token), AskpassSession { thread_id, session_instance_id });
        Some((url, token))
    }

    /// Issue the credential `kybern open-url` uses in this session, and the address it calls. A
    /// replacement revokes the thread's earlier one.
    pub(crate) fn register_browser(&self, thread_id: ThreadId, session_instance_id: Uuid) -> Option<(String, String)> {
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone()?;
        let url = endpoint.strip_suffix("/mcp").map(|base| format!("{base}/browser"))?;
        let token = crate::auth::generate();
        let mut sessions = self.browser.lock().unwrap_or_else(|error| error.into_inner());
        sessions.retain(|_, session| session.thread_id != thread_id);
        sessions.insert(crate::auth::hash(&token), AskpassSession { thread_id, session_instance_id });
        Some((url, token))
    }

    fn authenticate_browser(&self, credential: &str) -> Option<AskpassSession> {
        if credential.len() > 256 {
            return None;
        }
        self.browser.lock().unwrap_or_else(|error| error.into_inner()).get(&crate::auth::hash(credential)).copied()
    }

    fn authenticate_askpass(&self, credential: &str) -> Option<AskpassSession> {
        if credential.len() > 256 {
            return None;
        }
        self.askpass.lock().unwrap_or_else(|error| error.into_inner()).get(&crate::auth::hash(credential)).copied()
    }

    /// The MCP gateway's state.
    pub(crate) fn mcp(&self) -> Arc<crate::mcp_gateway::McpRuntime> {
        self.mcp.clone()
    }

    /// The thread and session a gateway token belongs to: the gateway takes the same per-session tokens.
    pub(crate) fn session_of(&self, credential: &str) -> Option<(ThreadId, Uuid)> {
        self.authenticate(credential).map(|session| (session.thread_id, session.session_instance_id))
    }

    /// The relay address of a gateway route: `http://127.0.0.1:<port>/mcp/up/<name>`.
    pub(crate) fn relay_url(&self, name: &str) -> Option<String> {
        let endpoint = self.endpoint.read().unwrap_or_else(|error| error.into_inner()).clone()?;
        endpoint.strip_suffix("/native-tools/mcp").map(|base| format!("{base}{}{name}", kybern_protocol::MCP_GATEWAY_PATH_PREFIX))
    }

    /// Serve the gateway's flattened tools on this session's endpoint too.
    pub(crate) fn set_gateway_tools(&self, session_instance_id: Uuid, tools: Vec<NativeToolDefinition>) {
        let sessions = self.sessions.lock().unwrap_or_else(|error| error.into_inner());
        for session in sessions.values().filter(|session| session.session_instance_id == session_instance_id) {
            *session.gateway_tools.write().unwrap_or_else(|error| error.into_inner()) = tools.clone();
        }
    }

    pub(crate) fn revoke(&self, session_instance_id: Uuid) {
        let mcp = self.mcp.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { mcp.revoke(session_instance_id).await });
        }
        self.browser
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, session| session.session_instance_id != session_instance_id);
        self.askpass
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, session| session.session_instance_id != session_instance_id);
        self.sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, session| session.session_instance_id != session_instance_id);
    }

    fn authenticate(&self, credential: &str) -> Option<Arc<NativeToolSession>> {
        if credential.len() > 256 {
            return None;
        }
        self.sessions.lock().unwrap_or_else(|error| error.into_inner()).get(&crate::auth::hash(credential)).cloned()
    }
}

/// Brief MCP metadata only. Do not copy this into provider prompts or user
/// messages; native-tool providers already receive the tool descriptions. A
/// lead's role and a thread's project brief reach the provider through its own
/// instructions channel, so repeating them here would only double their cost.
fn mcp_instructions(bridge: &NativeToolBridge) -> Option<String> {
    bridge.tools().next()?;
    let mut parts = vec!["Kybern tools are scoped to this conversation and its permissions."];
    if bridge.has_tool("kybern_thread_read") {
        parts.push("Read conversation references with kybern_thread_read.");
    }
    if bridge.has_tool("kybern_computer_act") {
        // A sandbox's set comes without help.
        parts.push(match bridge.has_tool("kybern_computer_help") {
            true => "Use and open apps on the user's Mac with kybern_computer_apps, observe and act, not shell commands.",
            false => "Use this sandbox's screen with kybern_computer_apps, observe and act, not shell commands.",
        });
    }
    parts.push("See individual tool descriptions for details. Respect explicit plugin or provider-native choices.");
    Some(parts.join(" "))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/native-tools/mcp", post(handle))
        .route("/native-tools/askpass", post(handle_askpass))
        .route("/native-tools/browser", post(handle_browser))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

/// The same for the agents of a box. Its daemon listens beyond its own machine, and this is for that machine alone.
pub(crate) fn box_routes() -> Router<AppState> {
    async fn only_here(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
        let peer = request.extensions().get::<axum::extract::ConnectInfo<SocketAddr>>().map(|info| info.0);
        if !peer.is_some_and(|peer| peer.ip().is_loopback()) {
            return no_store(StatusCode::FORBIDDEN.into_response());
        }
        next.run(request).await
    }
    Router::new()
        .route("/native-tools/mcp", post(handle))
        .route("/native-tools/browser", post(handle_browser))
        .route("/native-tools/screen", post(handle_screen))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .merge(crate::mcp_gateway::relay::routes())
        .layer(axum::middleware::from_fn(only_here))
}

/// `kybern askpass`: one prompt from a command in an agent session. The reply
/// is `{"answer": ...}` or `{"cancelled": true, "message": ...}`; it is never
/// cached, logged or kept.
async fn handle_askpass(State(state): State<AppState>, extensions: axum::http::Extensions, headers: HeaderMap, body: Bytes) -> Response {
    // Loopback only: the Tailscale listener serves the same routes, and a prompt never comes from another machine.
    let peer = extensions.get::<axum::extract::ConnectInfo<std::net::SocketAddr>>().map(|info| info.0);
    if headers.contains_key(header::ORIGIN) || !peer.is_some_and(|peer| peer.ip().is_loopback()) {
        return no_store(StatusCode::FORBIDDEN.into_response());
    }
    let credential =
        headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer "));
    let Some((session, credential)) =
        credential.and_then(|credential| Some((state.native_tools.authenticate_askpass(credential)?, credential)))
    else {
        return no_store(StatusCode::UNAUTHORIZED.into_response());
    };
    #[derive(serde::Deserialize)]
    struct Body {
        prompt: String,
        #[serde(default)]
        pid: u32,
    }
    let Ok(Body { prompt, pid }) = serde_json::from_slice::<Body>(&body) else {
        return no_store(StatusCode::BAD_REQUEST.into_response());
    };
    // The pid is the client's word: it must own this very connection, or any process with the token could borrow a real
    // sudo's helper to raise a card whose answer comes back to it.
    let owned = match peer {
        Some(peer) => tokio::task::spawn_blocking(move || crate::askpass::connection_owned_by(pid, peer)).await.unwrap_or(false),
        None => false,
    };
    let reply = if owned {
        state.orchestrator.ask_prompt(session.thread_id, session.session_instance_id, prompt, pid, credential.to_string()).await
    } else {
        crate::orchestrator::PromptReply::Cancelled(
            "Kybern only shows a password prompt that sudo, ssh or git asked for. Run the real command (for example `sudo -A …`) instead."
                .into(),
        )
    };
    let value = match reply {
        crate::orchestrator::PromptReply::Answer(answer) => json!({ "answer": answer }),
        crate::orchestrator::PromptReply::Cancelled(message) => json!({ "cancelled": true, "message": message }),
    };
    no_store(Json(value).into_response())
}

/// `kybern open-url`: a page a command in an agent session asked to open. Answers at once with
/// `{"status": "shown" | "duplicate" | "limited" | "refused", "message": ...}`; the page waits in the
/// thread for the user and is never opened here.
async fn handle_browser(State(state): State<AppState>, extensions: axum::http::Extensions, headers: HeaderMap, body: Bytes) -> Response {
    // Loopback only, like askpass: the Tailscale listener serves the same routes.
    let peer = extensions.get::<axum::extract::ConnectInfo<std::net::SocketAddr>>().map(|info| info.0);
    if headers.contains_key(header::ORIGIN) || !peer.is_some_and(|peer| peer.ip().is_loopback()) {
        return no_store(StatusCode::FORBIDDEN.into_response());
    }
    let credential =
        headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer "));
    let Some(session) = credential.and_then(|credential| state.native_tools.authenticate_browser(credential)) else {
        return no_store(StatusCode::UNAUTHORIZED.into_response());
    };
    #[derive(serde::Deserialize)]
    struct Body {
        url: String,
        #[serde(default)]
        pid: u32,
        #[serde(default)]
        opener: Option<String>,
    }
    let Ok(Body { url, pid, opener }) = serde_json::from_slice::<Body>(&body) else {
        return no_store(StatusCode::BAD_REQUEST.into_response());
    };
    // The pid must own this very connection: the token alone, copied out of a session, is not enough.
    let owned = match peer {
        Some(peer) => tokio::task::spawn_blocking(move || crate::askpass::connection_owned_by(pid, peer)).await.unwrap_or(false),
        None => false,
    };
    if !owned {
        return no_store(StatusCode::FORBIDDEN.into_response());
    }
    let reply = state.orchestrator.request_browser_open(session.thread_id, session.session_instance_id, url, opener).await;
    no_store(Json(reply.to_json()).into_response())
}

/// `kybern screen-turn`: a command in an agent session wants to use the box's screen. The answer comes when it is its turn, or
/// says in `message` why it isn't.
async fn handle_screen(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let credential =
        headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer "));
    let Some(session) = credential.and_then(|credential| state.native_tools.authenticate_browser(credential)) else {
        return no_store(StatusCode::UNAUTHORIZED.into_response());
    };
    #[derive(serde::Deserialize)]
    struct Body {
        display: String,
    }
    let Ok(Body { display }) = serde_json::from_slice(&body) else { return no_store(StatusCode::BAD_REQUEST.into_response()) };
    let why = state.screens.command_waits(&state.store, session.thread_id, &display).await;
    no_store(Json(json!({ "message": why })).into_response())
}

fn authorize(gateway: &NativeToolsGateway, headers: &HeaderMap) -> std::result::Result<Arc<NativeToolSession>, StatusCode> {
    // Native provider clients do not send browser origins. No browser origin
    // is authorized to use this endpoint, including the desktop WebView.
    if headers.contains_key(header::ORIGIN) {
        return Err(StatusCode::FORBIDDEN);
    }
    let credential = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    gateway.authenticate(credential).ok_or(StatusCode::UNAUTHORIZED)
}

async fn handle(State(state): State<AppState>, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    // A harness that reaches the gateway's servers itself (Antigravity on ACP) asks for its catalog
    // without their flattened copies.
    let separate_gateway = uri.query().is_some_and(|query| query.split('&').any(|pair| pair == kybern_drivers::GATEWAY_SEPARATE_QUERY));
    let session = match authorize(&state.native_tools, &headers) {
        Ok(session) => session,
        Err(status) => return no_store((status, "Native tool session is unavailable").into_response()),
    };
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("");
    if content_type.split(';').next().map(str::trim) != Some("application/json") {
        return no_store((StatusCode::UNSUPPORTED_MEDIA_TYPE, "Use application/json").into_response());
    }
    if headers.get(header::ACCEPT).and_then(|value| value.to_str().ok()).is_some_and(|accept| {
        !accept.split(',').any(|part| matches!(part.split(';').next().unwrap_or("").trim(), "application/json" | "application/*" | "*/*"))
    }) {
        return no_store((StatusCode::NOT_ACCEPTABLE, "This endpoint returns application/json").into_response());
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return rpc_error(None, -32700, "Invalid JSON", StatusCode::BAD_REQUEST),
    };
    let id = request.get("id").cloned();
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || !request.is_object()
        || id.as_ref().is_some_and(|id| !(id.is_string() || id.is_i64() || id.is_u64()))
    {
        return rpc_error(None, -32600, "Invalid JSON-RPC request", StatusCode::BAD_REQUEST);
    }
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return rpc_error(id, -32600, "A method is required", StatusCode::BAD_REQUEST);
    };
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    if !params.is_object() {
        return rpc_error(id, -32602, "Parameters must be an object", StatusCode::BAD_REQUEST);
    }
    // Notifications never execute tools. Cancellation of a request does not
    // cancel an already accepted durable assignment; that has its own tool.
    if id.is_none() {
        return if method.starts_with("notifications/") {
            no_store(StatusCode::ACCEPTED.into_response())
        } else {
            rpc_error(None, -32600, "This method requires a request ID", StatusCode::BAD_REQUEST)
        };
    }
    let modern = match request_version(&headers, method, &params) {
        Ok(modern) => modern,
        Err((-32022, message)) => {
            let requested = headers
                .get("mcp-protocol-version")
                .and_then(|value| value.to_str().ok())
                .or_else(|| params.pointer("/_meta/io.modelcontextprotocol~1protocolVersion").and_then(Value::as_str))
                .unwrap_or("");
            let mut body = json!({ "jsonrpc": "2.0", "error": {
                "code": -32022, "message": message, "data": { "supported": SUPPORTED_VERSIONS, "requested": requested },
            }});
            if let Some(id) = id {
                body["id"] = id;
            }
            return no_store((StatusCode::BAD_REQUEST, Json(body)).into_response());
        }
        Err((code, message)) => return rpc_error(id, code, message, StatusCode::BAD_REQUEST),
    };
    let result = match method {
        "initialize" => {
            let Some(requested) = params.get("protocolVersion").and_then(Value::as_str) else {
                return rpc_error(id, -32602, "protocolVersion is required", StatusCode::BAD_REQUEST);
            };
            if !params.get("capabilities").is_some_and(Value::is_object)
                || params.pointer("/clientInfo/name").and_then(Value::as_str).is_none()
                || params.pointer("/clientInfo/version").and_then(Value::as_str).is_none()
            {
                return rpc_error(id, -32602, "capabilities and clientInfo are required", StatusCode::BAD_REQUEST);
            }
            let version = if LEGACY_VERSIONS.contains(&requested) { requested } else { LEGACY_VERSIONS[0] };
            let mut result =
                json!({ "protocolVersion": version, "capabilities": { "tools": { "listChanged": false } }, "serverInfo": server_info() });
            if let Some(instructions) = &session.instructions {
                result["instructions"] = json!(instructions);
            }
            result
        }
        "server/discover" => json!({
            "supportedVersions": SUPPORTED_VERSIONS,
            "capabilities": { "tools": { "listChanged": false } },
            "ttlMs": 0,
            "cacheScope": "private",
        }),
        "ping" => json!({}),
        "tools/list" => {
            if params.get("cursor").is_some_and(|value| !value.is_null()) {
                return rpc_error(id, -32602, "The tool catalog has no additional page", StatusCode::BAD_REQUEST);
            }
            let gateway_tools =
                if separate_gateway { Vec::new() } else { session.gateway_tools.read().unwrap_or_else(|error| error.into_inner()).clone() };
            let mut catalog = json!({ "tools": session.tools.iter().chain(gateway_tools.iter()).map(|tool| {
                let mut definition = json!({"name": tool.name, "description": tool.description, "inputSchema": tool.input_schema});
                if matches!(tool.name.as_str(), "kybern_html_preview" | "kybern_html_publish") {
                    definition["annotations"] = json!({"readOnlyHint":true,"destructiveHint":false,"idempotentHint":tool.name == "kybern_html_preview","openWorldHint":true});
                }
                // At home Kybern asks about these itself.
                if state.box_home.is_some() && matches!(tool.name.as_str(), "kybern_computer_observe" | "kybern_computer_screenshot") {
                    definition["annotations"] = json!({"readOnlyHint":true,"destructiveHint":false,"openWorldHint":false});
                }
                if tool.name == "kybern_preview_open" {
                    definition["annotations"] = json!({"readOnlyHint":true,"destructiveHint":false,"openWorldHint":false});
                }
                definition
            }).collect::<Vec<_>>() });
            if modern {
                catalog["ttlMs"] = json!(0);
                catalog["cacheScope"] = json!("private");
            }
            catalog
        }
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return rpc_error(id, -32602, "Tool name is required", StatusCode::BAD_REQUEST);
            };
            let gateway_tool = !separate_gateway
                && session.gateway_tools.read().unwrap_or_else(|error| error.into_inner()).iter().any(|tool| tool.name == name);
            if gateway_tool {
                let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                // The server's own result, as it sent it.
                return match state.orchestrator.mcp_gateway_tool_call(session.thread_id, session.session_instance_id, name, arguments).await
                {
                    Ok(result) => rpc_result(id.unwrap(), result, modern),
                    Err(message) => rpc_result(id.unwrap(), tool_result(bounded_text(&message, 4096), true), modern),
                };
            }
            if !session.tools.iter().any(|tool| tool.name == name) {
                return rpc_error(id, -32602, "Tool is unavailable in this session", StatusCode::BAD_REQUEST);
            }
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if !arguments.is_object() {
                return rpc_error(id, -32602, "Tool arguments must be an object", StatusCode::BAD_REQUEST);
            }
            // On a sandbox's screen the calls of a session queue for each other, so ten clicks at once are only a longer queue.
            let on_screen = state.box_home.is_some() && crate::computer::ComputerUse::is_tool(name);
            let _permit = match session.permits.try_acquire() {
                Ok(permit) => Some(permit),
                Err(_) if on_screen => None,
                Err(_) => return rpc_error(id, -32000, "Too many concurrent tool requests", StatusCode::TOO_MANY_REQUESTS),
            };
            let budget = crate::secrets::call_budget(name, &arguments)
                .or_else(|| crate::pick::call_budget(name, &arguments))
                .or_else(|| crate::lead_git::call_budget(name, &arguments))
                .or_else(|| crate::visuals::call_budget(name, &arguments))
                .or_else(|| crate::orchestrator::request_call_budget(name, &arguments))
                .unwrap_or(Duration::from_secs(65));
            let budget = if state.box_home.is_some() { crate::orchestrator::box_tools::call_budget(name, budget) } else { budget };
            // Claude Code names the call as its conversation does, which tells its subagents apart on the screen.
            let named = params.pointer("/_meta/claudecode~1toolUseId").and_then(Value::as_str);
            let call = match named.filter(|_| on_screen) {
                Some(named) => named.to_owned(),
                None => format!("mcp:{}", id.as_ref().expect("tools/call has a request id")),
            };
            let response = tokio::time::timeout(
                budget,
                state.orchestrator.execute_native_app_tool_call(session.thread_id, session.session_instance_id, &call, name, arguments),
            )
            .await;
            match response {
                Ok(Ok(value)) => content_result(crate::computer::content_blocks(&value)),
                Ok(Err(error)) => tool_result(bounded_text(&error.to_string(), 4096), true),
                Err(_) => tool_result("The tool request timed out. Inspect its operation ID before retrying.".into(), true),
            }
        }
        _ => return rpc_error(id, -32601, "Method is not supported", StatusCode::NOT_FOUND),
    };
    rpc_result(id.unwrap(), result, modern)
}

fn request_version(headers: &HeaderMap, method: &str, params: &Value) -> std::result::Result<bool, (i64, &'static str)> {
    let header_version = headers.get("mcp-protocol-version").and_then(|value| value.to_str().ok());
    let meta = params.get("_meta");
    let body_version = meta.and_then(|meta| meta.get("io.modelcontextprotocol/protocolVersion")).and_then(Value::as_str);
    let modern = header_version == Some(CURRENT_VERSION) || body_version == Some(CURRENT_VERSION) || method == "server/discover";
    if modern {
        if header_version != Some(CURRENT_VERSION) || body_version != Some(CURRENT_VERSION) {
            return Err((-32602, "Protocol version header and request metadata must agree"));
        }
        if !meta.and_then(|meta| meta.get("io.modelcontextprotocol/clientCapabilities")).is_some_and(Value::is_object) {
            return Err((-32602, "Client capabilities are required in request metadata"));
        }
        if headers.get("mcp-method").and_then(|value| value.to_str().ok()) != Some(method) {
            return Err((-32602, "Mcp-Method must match the request method"));
        }
        if method == "tools/call"
            && headers.get("mcp-name").and_then(|value| value.to_str().ok()) != params.get("name").and_then(Value::as_str)
        {
            return Err((-32602, "Mcp-Name must match the requested tool"));
        }
    } else if header_version.is_some_and(|version| !LEGACY_VERSIONS.contains(&version))
        || body_version.is_some_and(|version| !LEGACY_VERSIONS.contains(&version))
    {
        return Err((-32022, "Protocol version is not supported"));
    }
    Ok(modern)
}

fn tool_result(text: String, is_error: bool) -> Value {
    content_result_with(vec![json!({ "type": "text", "text": text })], is_error)
}

fn content_result(blocks: Vec<Value>) -> Value {
    content_result_with(blocks, false)
}

fn content_result_with(blocks: Vec<Value>, is_error: bool) -> Value {
    let text: usize = blocks.iter().filter_map(|block| block.get("text").and_then(Value::as_str)).map(str::len).sum();
    if text > MAX_TEXT_BYTES {
        return json!({ "isError": true, "content": [{ "type": "text", "text": "Tool result is too large. Narrow the request and retry." }] });
    }
    json!({ "isError": is_error, "content": blocks })
}

fn server_info() -> Value {
    json!({ "name": "Kybern", "version": env!("CARGO_PKG_VERSION") })
}

fn rpc_result(id: Value, mut result: Value, modern: bool) -> Response {
    if modern {
        result["resultType"] = json!("complete");
        result["_meta"] = json!({ "io.modelcontextprotocol/serverInfo": server_info() });
    }
    let response = json!({ "jsonrpc": "2.0", "id": id, "result": result });
    if response.to_string().len() > MAX_RESPONSE_BYTES {
        return rpc_error(
            response.get("id").cloned(),
            -32603,
            "Response is too large; narrow the request",
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    }
    no_store(Json(response).into_response())
}

fn rpc_error(id: Option<Value>, code: i64, message: &str, status: StatusCode) -> Response {
    let mut body = json!({ "jsonrpc": "2.0", "error": { "code": code, "message": message } });
    if let Some(id) = id {
        body["id"] = id;
    }
    if code == -32022 {
        body["error"]["data"] = json!({ "supported": SUPPORTED_VERSIONS });
    }
    no_store((status, Json(body)).into_response())
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn bounded_text(text: &str, limit: usize) -> String {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn initialize_explains_effective_tools_before_discovery_without_widening_policy() {
        let root = std::env::temp_dir().join(format!("kybern-mcp-routing-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        for allow_spawn in [true, false] {
            let tools = ["kybern_thread_read", "kybern_computer_act"]
                .into_iter()
                .map(|name| NativeToolDefinition { name: name.into(), description: name.into(), input_schema: json!({"type":"object"}) })
                .collect();
            let restrictions = NativeToolRestrictions {
                denied_tools: if allow_spawn { vec![] } else { vec!["kybern_computer_act".into()] },
                ..Default::default()
            };
            let bridge = state.native_tools.register(Uuid::new_v4(), Uuid::new_v4(), tools, restrictions).unwrap();
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(header::AUTHORIZATION, format!("Bearer {}", bridge.authorization.as_deref().unwrap()).parse().unwrap());
            let response = handle(
                State(state.clone()),
                Uri::from_static("/native-tools/mcp"),
                headers.clone(),
                Bytes::from(
                    json!({
                        "jsonrpc":"2.0", "id":1, "method":"initialize", "params":{
                            "protocolVersion":"2025-11-25", "capabilities":{}, "clientInfo":{"name":"fixture","version":"1"}
                        }
                    })
                    .to_string(),
                ),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            let instructions = body["result"]["instructions"].as_str().expect("MCP initialization must explain host routing");
            assert!(instructions.contains("kybern_thread_read"));
            assert_eq!(instructions.contains("kybern_computer_apps"), allow_spawn);
            assert!(instructions.len() <= 400, "MCP metadata should stay brief");
            assert!(!instructions.contains(bridge.authorization.as_deref().unwrap()));
            let response = handle(
                State(state.clone()),
                Uri::from_static("/native-tools/mcp"),
                headers,
                Bytes::from(
                    json!({
                        "jsonrpc":"2.0", "id":2, "method":"tools/list", "params":{}
                    })
                    .to_string(),
                ),
            )
            .await;
            let bytes = axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            let names: Vec<_> = body["result"]["tools"].as_array().unwrap().iter().filter_map(|tool| tool["name"].as_str()).collect();
            assert!(names.contains(&"kybern_thread_read"));
            assert_eq!(names.contains(&"kybern_computer_act"), allow_spawn);
        }
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn a_harness_with_the_gateways_own_servers_gets_no_flattened_copies() {
        let root = std::env::temp_dir().join(format!("kybern-mcp-separate-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let tool =
            |name: &str| NativeToolDefinition { name: name.into(), description: name.into(), input_schema: json!({"type":"object"}) };
        let session = Uuid::new_v4();
        let bridge = state
            .native_tools
            .register(Uuid::new_v4(), session, vec![tool("kybern_thread_read")], NativeToolRestrictions::default())
            .unwrap();
        state.native_tools.set_gateway_tools(session, vec![tool("docs__search")]);
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(header::AUTHORIZATION, format!("Bearer {}", bridge.authorization.as_deref().unwrap()).parse().unwrap());
        let endpoint = bridge.endpoint.clone().unwrap();
        let separate = kybern_drivers::McpGatewaySession::endpoint_without_flattened_tools(&endpoint);
        for (url, flattened) in [(endpoint.as_str(), true), (separate.as_str(), false)] {
            let path_and_query = &url[url.find("/native-tools").unwrap()..];
            let call = |method: &str, params: Value| {
                handle(
                    State(state.clone()),
                    path_and_query.parse().unwrap(),
                    headers.clone(),
                    Bytes::from(json!({ "jsonrpc":"2.0", "id":1, "method":method, "params":params }).to_string()),
                )
            };
            let response = call("tools/list", json!({})).await;
            let body: Value =
                serde_json::from_slice(&axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap()).unwrap();
            let names: Vec<_> = body["result"]["tools"].as_array().unwrap().iter().filter_map(|tool| tool["name"].as_str()).collect();
            assert!(names.contains(&"kybern_thread_read"), "{url}: Kybern's own tools stay");
            assert_eq!(names.contains(&"docs__search"), flattened, "{url}");
            if !flattened {
                let refused = call("tools/call", json!({ "name": "docs__search", "arguments": {} })).await;
                assert_eq!(refused.status(), StatusCode::BAD_REQUEST, "a flattened tool isn't callable there either");
            }
        }
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_page_route_takes_only_a_session_token_from_the_process_holding_the_connection() {
        let root = std::env::temp_dir().join(format!("kybern-browser-route-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let session = Uuid::new_v4();
        let (url, token) = state.native_tools.register_browser(Uuid::new_v4(), session).unwrap();
        assert_eq!(url, "http://127.0.0.1:4199/native-tools/browser");
        // A real loopback connection this process holds, as `kybern open-url` would.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let _server = listener.accept().unwrap();
        let ours = client.local_addr().unwrap();
        let call = |credential: Option<&str>, pid: u32, peer: std::net::SocketAddr, origin: bool| {
            let mut extensions = axum::http::Extensions::new();
            extensions.insert(axum::extract::ConnectInfo(peer));
            let mut headers = HeaderMap::new();
            if let Some(credential) = credential {
                headers.insert(header::AUTHORIZATION, format!("Bearer {credential}").parse().unwrap());
            }
            if origin {
                headers.insert(header::ORIGIN, HeaderValue::from_static("https://untrusted.example"));
            }
            let body = Bytes::from(json!({ "url": "https://dash.cloudflare.com/", "pid": pid, "opener": "xdg-open" }).to_string());
            handle_browser(State(state.clone()), extensions, headers, body)
        };
        let me = std::process::id();
        assert_eq!(call(None, me, ours, false).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(call(Some("normal-daemon-token"), me, ours, false).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(call(Some(&token), me, ours, true).await.status(), StatusCode::FORBIDDEN, "no browser origin");
        assert_eq!(
            call(Some(&token), me, "100.64.0.7:5000".parse().unwrap(), false).await.status(),
            StatusCode::FORBIDDEN,
            "loopback only"
        );
        assert_eq!(call(Some(&token), 1, ours, false).await.status(), StatusCode::FORBIDDEN, "the pid must own the connection");
        // The session's own token from the process that holds the connection reaches the orchestrator (which has no
        // live session for this made-up thread, and says so).
        let answered = call(Some(&token), me, ours, false).await;
        assert_eq!(answered.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(&axum::body::to_bytes(answered.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["status"], "refused");
        state.native_tools.revoke(session);
        assert_eq!(call(Some(&token), me, ours, false).await.status(), StatusCode::UNAUTHORIZED, "it dies with the session");
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn session_replacement_revokes_old_credentials_without_revoking_the_replacement() {
        let gateway = NativeToolsGateway::default();
        gateway.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let thread_id = Uuid::new_v4();
        let old_id = Uuid::new_v4();
        let old = gateway.register(thread_id, old_id, vec![], NativeToolRestrictions::default()).unwrap();
        let new_id = Uuid::new_v4();
        let new = gateway.register(thread_id, new_id, vec![], NativeToolRestrictions::default()).unwrap();
        assert!(gateway.authenticate(old.authorization.as_deref().unwrap()).is_none());
        gateway.revoke(old_id);
        assert!(gateway.authenticate(new.authorization.as_deref().unwrap()).is_some());
        gateway.revoke(new_id);
        assert!(gateway.authenticate(new.authorization.as_deref().unwrap()).is_none());
    }

    #[test]
    fn browser_origins_and_unregistered_tokens_cannot_use_native_capabilities() {
        let gateway = NativeToolsGateway::default();
        gateway.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let bridge = gateway.register(Uuid::new_v4(), Uuid::new_v4(), vec![], NativeToolRestrictions::default()).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {}", bridge.authorization.unwrap()).parse().unwrap());
        assert!(authorize(&gateway, &headers).is_ok());
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://untrusted.example"));
        assert!(matches!(authorize(&gateway, &headers), Err(StatusCode::FORBIDDEN)));
        headers.remove(header::ORIGIN);
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer normal-daemon-token"));
        assert!(matches!(authorize(&gateway, &headers), Err(StatusCode::UNAUTHORIZED)));
    }

    #[tokio::test]
    async fn client_notifications_are_accepted_without_reply_while_idless_requests_are_refused() {
        let root = std::env::temp_dir().join(format!("kybern-mcp-notifications-test-{}", Uuid::new_v4()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = AppState::initialize(&paths).unwrap();
        state.native_tools.set_endpoint("127.0.0.1:4199".parse().unwrap());
        let bridge = state.native_tools.register(Uuid::new_v4(), Uuid::new_v4(), vec![], NativeToolRestrictions::default()).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(header::AUTHORIZATION, format!("Bearer {}", bridge.authorization.as_deref().unwrap()).parse().unwrap());

        for method in ["notifications/initialized", "notifications/cancelled", "notifications/roots/list_changed", "notifications/progress"]
        {
            let response = handle(
                State(state.clone()),
                Uri::from_static("/native-tools/mcp"),
                headers.clone(),
                Bytes::from(json!({ "jsonrpc": "2.0", "method": method, "params": {} }).to_string()),
            )
            .await;
            assert_eq!(response.status(), StatusCode::ACCEPTED, "{method}");
            let bytes = axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES).await.unwrap();
            assert!(bytes.is_empty(), "{method} must not return a JSON-RPC body");
        }

        let refused = handle(
            State(state.clone()),
            Uri::from_static("/native-tools/mcp"),
            headers,
            Bytes::from(json!({ "jsonrpc": "2.0", "method": "tools/call", "params": { "name": "kybern_agent_delegate" } }).to_string()),
        )
        .await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        drop(state);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn modern_requests_require_matching_per_request_metadata() {
        let mut headers = HeaderMap::new();
        headers.insert("mcp-protocol-version", HeaderValue::from_static(CURRENT_VERSION));
        headers.insert("mcp-method", HeaderValue::from_static("tools/call"));
        headers.insert("mcp-name", HeaderValue::from_static("inspect"));
        let mut params = json!({ "name": "inspect", "_meta": {
            "io.modelcontextprotocol/protocolVersion": CURRENT_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
        }});
        assert_eq!(request_version(&headers, "tools/call", &params), Ok(true));
        params["_meta"]["io.modelcontextprotocol/protocolVersion"] = json!("2025-11-25");
        assert!(request_version(&headers, "tools/call", &params).is_err());
        assert_eq!(request_version(&HeaderMap::new(), "initialize", &json!({ "protocolVersion": "2025-11-25" })), Ok(false));
    }
}
