//! The gateway for agents in sandboxes. The box has a relay of its own ([`relay`]) that knows only the names of the
//! servers; every request goes to the home machine, which looks up again whether the thread may use the server, sends
//! it with the server's credentials, and hands back the answer ([`answer`]).
//!
//! A box can call these servers without asking anybody. So it gets the ones that are on the internet anyway, and a
//! program or an address of the user's own network only when the user allowed that server (`McpServer.in_sandboxes`): a
//! file server on this machine would hand its files to the box.
//!
//! Nothing goes the other way. A server can't ask an agent in a box for anything, and there is no open stream.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::Response;
use futures::StreamExt;
use kybern_protocol::{BoxRequestKind, McpGatewaySettings, McpTransport, Thread, ThreadId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::mux::is_answer;
use super::relay::{Incoming, MAX_REQUEST_BYTES, SESSION_HEADER, empty, forwarded_request_header, refuse, rpc_error, serve_peer};
use super::resolve::ResolvedServer;
use super::{Binding, McpRuntime};
use crate::orchestrator::sandbox_settings::SandboxAgentSettings;
use crate::sandbox::box_mode::HomeLine;
use crate::sandbox::calls::ask_home;
use crate::state::AppState;

/// How long a server may take, as for any other session.
const ANSWER: Duration = super::client::CALL_TIMEOUT;
const MAX_ANSWER_BYTES: usize = 8 * 1024 * 1024;
const CLIENT_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";

/// What a box asks for.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Request {
    /// What a new session of the thread's agent has.
    Session,
    Call(Call),
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Call {
    pub server: String,
    /// End the MCP session instead of sending `message`.
    #[serde(default)]
    pub end: bool,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub message: Value,
}

impl Request {
    pub fn size(&self) -> usize {
        crate::sandbox::allow::json_size(self)
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Session {
    /// Whether agents are told about Kybern.
    pub guide: bool,
    /// Agents may use phones of the home machine, or of one that it reaches.
    #[serde(default)]
    pub phones: bool,
    /// The names of the servers.
    pub servers: Vec<String>,
    #[serde(default)]
    pub(crate) settings: SandboxAgentSettings,
}

#[derive(Debug, Serialize, Deserialize)]
struct Reply {
    status: u16,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    body: Option<Value>,
}

impl Reply {
    fn bare(status: StatusCode) -> Self {
        Self { status: status.as_u16(), headers: BTreeMap::new(), body: None }
    }
}

// ---- the home machine ----

/// Whether agents in sandboxes may use `server`, one of this machine's list.
fn may_leave(settings: &McpGatewaySettings, server: &ResolvedServer) -> bool {
    let Some(listed) = settings.servers.get(&server.server).filter(|_| server.host.is_none()) else { return false };
    listed.in_sandboxes.unwrap_or_else(|| match &server.transport {
        McpTransport::Http { url, .. } => reqwest::Url::parse(url).is_ok_and(|url| url.host_str().is_some_and(on_the_internet)),
        McpTransport::Stdio { .. } => false,
    })
}

/// Endings of names that only mean something in a person's own network, a tailnet included.
const OWN_NETWORK: [&str; 11] =
    ["local", "localhost", "internal", "intranet", "private", "corp", "home", "lan", "home.arpa", "test", "ts.net"];

/// Whether `host` is a server that anybody can reach. The apps show the same rule (`sandboxAgents.ts`, `onTheInternet`).
pub(crate) fn on_the_internet(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if !host.contains('.') || crate::previews::is_local_or_private_host(&host) {
        return false;
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return is_public(ip.into());
    }
    !OWN_NETWORK.iter().any(|end| host.strip_suffix(end).is_some_and(|name| name.ends_with('.')))
}

/// Whether an address is one on the internet, and not in the user's own network, their tailnet or this machine.
pub(super) fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(matches!(a, 0 | 10 | 127 | 224..)
                || ip.is_private()
                || ip.is_link_local()
                || (a == 100 && (b & 0xc0) == 64)
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && (b & 0xfe) == 18))
        }
        IpAddr::V6(ip) => {
            let parts = ip.segments();
            let v4 = |high: u16, low: u16| IpAddr::V4(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low)));
            match parts {
                [0, 0, 0, 0, 0, 0xffff, high, low] | [0x64, 0xff9b, 0, 0, 0, 0, high, low] => is_public(v4(high, low)),
                [0x2002, high, low, ..] => is_public(v4(high, low)),
                // Teredo, which holds an address too.
                [0x2001, 0, ..] => false,
                // What is given out on the internet.
                [first, ..] => (first & 0xe000) == 0x2000,
            }
        }
    }
}

/// The servers of a sandbox thread, looked up now.
fn servers(state: &AppState, thread: &Thread) -> Result<Vec<ResolvedServer>, String> {
    let resolution = state.orchestrator.gateway_resolution(thread).map_err(|error| {
        tracing::warn!(target: "kybern::mcp", %error, "could not look up the servers of a sandbox thread");
        "The MCP servers could not be looked up.".to_string()
    })?;
    let settings = state.settings.get();
    Ok(resolution.servers.into_iter().filter(|server| may_leave(&settings.mcp_gateway, server)).collect())
}

/// Answer an agent in a sandbox.
pub async fn answer(state: &AppState, thread_id: ThreadId, request: Request) -> Result<Value, String> {
    let thread = state.store.thread_get(thread_id).ok().flatten().ok_or("This chat no longer exists.")?;
    let thread = &thread;
    let reply = match request {
        Request::Session => {
            let guide = state.settings.get().tell_agents_about_kybern;
            let servers = servers(state, thread)?.into_iter().map(|server| server.route).collect();
            let own_key = crate::sandbox::sign_in::uses_own_key(state, thread);
            let settings = state.orchestrator.sandbox_settings(thread, own_key).await.unwrap_or_else(|error| {
                tracing::warn!(target: "kybern::sandbox", thread_id = %thread.id, %error, "a sandbox session starts without this machine's settings");
                Default::default()
            });
            let phones = state.orchestrator.phone_tools_offered(thread);
            serde_json::to_value(Session { guide, phones, servers, settings })
        }
        Request::Call(call) => {
            let reply = tokio::time::timeout(ANSWER, serve(state, thread, call)).await;
            serde_json::to_value(reply.map_err(|_| "The MCP server took too long to answer.".to_string())??)
        }
    };
    reply.map_err(|error| error.to_string())
}

async fn serve(state: &AppState, thread: &Thread, call: Call) -> Result<Reply, String> {
    let servers = servers(state, thread)?;
    let Some(route) = servers.iter().find(|server| server.route == call.server).cloned() else {
        return Ok(Reply::bare(StatusCode::NOT_FOUND));
    };
    let mut message = call.message;
    if !call.end && !(message.is_object() && message["method"].is_string()) {
        // One request or notification at a time. An answer to a server would be to something nobody was asked.
        return Ok(Reply::bare(StatusCode::BAD_REQUEST));
    }
    offer_nothing(&mut message);
    let id = message.get("id").filter(|id| !id.is_null()).cloned();
    let mut headers = HeaderMap::new();
    for (name, value) in call.headers.iter().take(32) {
        let name = name.to_ascii_lowercase();
        if (forwarded_request_header(&name) && name != "last-event-id" || name == SESSION_HEADER)
            && value.len() <= 4096
            && let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value))
        {
            headers.insert(name, value);
        }
    }
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(header::ACCEPT, HeaderValue::from_static("application/json, text/event-stream"));
    let binding = binding(state, thread, &route, &servers);
    let stop = CancellationToken::new();
    // An answer that came, or nobody waiting any more, ends the server's work.
    let _stopped = stop.clone().drop_guard();
    // Nobody said that a box may use it, wherever it is.
    let internet_only = state.settings.get().mcp_gateway.servers.get(&route.server).is_none_or(|server| server.in_sandboxes.is_none());
    let incoming = match call.end {
        true => Incoming { method: Method::DELETE, headers, body: None, internet_only },
        false => Incoming { method: Method::POST, headers, body: Some(Bytes::from(message.to_string())), internet_only },
    };
    let response = serve_peer(state, &binding, &route, incoming, stop).await;
    let (parts, body) = response.into_parts();
    let headers = parts
        .headers
        .iter()
        .filter(|(name, _)| name.as_str().starts_with("mcp-"))
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_owned())))
        .collect();
    let streams = parts.headers.get(header::CONTENT_TYPE).is_some_and(|kind| kind.as_bytes().starts_with(b"text/event-stream"));
    let body = if streams { from_stream(body, id.as_ref()).await } else { whole(body).await };
    let body = match (body, id) {
        (Err(why), Some(id)) => Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": why } })),
        (Err(_), None) => None,
        (Ok(body), _) => body,
    };
    Ok(Reply { status: parts.status.as_u16(), headers, body })
}

/// The agent's own abilities stay in its box: a server that knows of none doesn't ask.
fn offer_nothing(message: &mut Value) {
    if message["method"] == "initialize" && message["params"].is_object() {
        message["params"]["capabilities"] = json!({});
    }
    if let Some(offered) = message.pointer_mut("/params/_meta").and_then(|meta| meta.get_mut(CLIENT_CAPABILITIES)) {
        *offered = json!({});
    }
}

async fn whole(body: Body) -> Result<Option<Value>, String> {
    let body = axum::body::to_bytes(body, MAX_ANSWER_BYTES).await.map_err(|_| "The answer is too large.".to_string())?;
    // Something that isn't JSON says nothing to an MCP client.
    Ok(serde_json::from_slice(&body).ok())
}

/// The answer to `id` in an event stream. What comes before it, such as progress, has nowhere to go.
async fn from_stream(body: Body, id: Option<&Value>) -> Result<Option<Value>, String> {
    let mut stream = body.into_data_stream();
    let (mut line, mut data, mut read) = (Vec::new(), String::new(), 0);
    while let Some(bytes) = stream.next().await {
        let bytes = bytes.map_err(|_| "The connection to the MCP server ended.".to_string())?;
        read += bytes.len();
        if read > MAX_ANSWER_BYTES {
            return Err("The answer is too large.".into());
        }
        for byte in bytes {
            if byte != b'\n' {
                line.push(byte);
                continue;
            }
            let text = String::from_utf8_lossy(&line).trim_end_matches('\r').to_owned();
            line.clear();
            if let Some(more) = text.strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(more.strip_prefix(' ').unwrap_or(more));
                continue;
            }
            if !text.is_empty() {
                continue;
            }
            let Ok(message) = serde_json::from_str::<Value>(&std::mem::take(&mut data)) else { continue };
            if is_answer(&message) && message.get("id") == id {
                return Ok(Some(message));
            }
            if message.get("method").is_some() && message.get("id").is_some_and(|id| !id.is_null()) {
                return Err("The MCP server asked for something that an agent in a sandbox can't give.".into());
            }
        }
    }
    if id.is_some() { Err("The MCP server gave no answer.".into()) } else { Ok(None) }
}

/// The thread's session with the servers. It stays while the server it is used for does, and ends with the box.
fn binding(state: &AppState, thread: &Thread, route: &ResolvedServer, servers: &[ResolvedServer]) -> Arc<Binding> {
    let runtime = state.native_tools.mcp();
    if let Some(binding) = runtime.binding_of(thread.id)
        && binding.routes.get(&route.route).is_some_and(|current| current.fingerprint() == route.fingerprint())
    {
        return binding;
    }
    let project = state.store.project_get(thread.project_id).ok().flatten();
    runtime.bind(Binding {
        thread_id: thread.id,
        thread_key: thread.id.to_string(),
        session: Uuid::new_v4(),
        project_id: Some(thread.project_id.to_string()),
        coordinator: false,
        root: project.map(|project| project.path.into()).unwrap_or_else(std::env::temp_dir),
        routes: servers.iter().map(|server| (server.route.clone(), server.clone())).collect(),
        revoked: CancellationToken::new(),
        upstream_sessions: Mutex::default(),
        flattened: Mutex::default(),
        token: String::new(),
        peer: None,
    })
}

/// The thread's box stopped, or the thread left it.
pub fn end(runtime: Arc<McpRuntime>, thread_id: ThreadId) {
    if let Some(binding) = runtime.binding_of(thread_id) {
        tokio::spawn(async move { runtime.revoke(binding.session).await });
    }
}

// ---- the box ----

/// Ask the home machine what a new session has. Without an answer the agent works without the servers.
pub async fn session(home: &HomeLine, thread_id: ThreadId) -> Session {
    let asked = ask_home(home, thread_id, BoxRequestKind::Mcp, Request::Session);
    let answer = tokio::time::timeout(Duration::from_secs(20), asked).await;
    match answer.map(|answer| answer.map(serde_json::from_value::<Session>)) {
        Ok(Ok(Ok(mut session))) => {
            session.servers.retain(|name| kybern_protocol::valid_mcp_server_name(name));
            session
        }
        failed => {
            tracing::warn!(target: "kybern::mcp", ?failed, "the home machine didn't say what the session has");
            Session { guide: true, ..Default::default() }
        }
    }
}

/// `/mcp/up/<name>` in a box, for a session of its daemon.
pub(super) async fn relay(home: &HomeLine, thread_id: ThreadId, server: String, incoming: Incoming) -> Response {
    let end = match incoming.method {
        Method::POST => false,
        Method::DELETE => true,
        // No stream of what isn't an answer: clients that ask for one go on without it.
        _ => return empty(StatusCode::METHOD_NOT_ALLOWED),
    };
    let message = match incoming.body.as_deref().map(serde_json::from_slice::<Value>) {
        Some(Ok(message)) => message,
        None => Value::Null,
        Some(Err(_)) => return refuse(StatusCode::BAD_REQUEST, "invalid_json", "The request isn't JSON."),
    };
    let id = message.get("id").filter(|id| !id.is_null()).cloned();
    let sent = |name: &str| forwarded_request_header(name) || name == SESSION_HEADER;
    let headers = incoming.headers.iter().filter(|(name, _)| sent(name.as_str()));
    let headers = headers.filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_owned()))).collect();
    let request = Request::Call(Call { server: server.clone(), end, headers, message });
    if request.size() > MAX_REQUEST_BYTES {
        return empty(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let answer = ask_home(home, thread_id, BoxRequestKind::Mcp, request).await;
    let reply = match (answer.map(serde_json::from_value::<Reply>), id) {
        (Ok(Ok(reply)), _) => reply,
        (Err(why), Some(id)) => return rpc_error(&id, -32000, &why),
        _ => return refuse(StatusCode::BAD_GATEWAY, "mcp_home_unreachable", &format!("{server} couldn't be reached.")),
    };
    let mut response = Response::builder().status(reply.status).header(header::CACHE_CONTROL, "no-store");
    for (name, value) in &reply.headers {
        response = response.header(name, value);
    }
    let body = match &reply.body {
        Some(body) => {
            response = response.header(header::CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    response.body(body).unwrap_or_else(|_| empty(StatusCode::BAD_GATEWAY))
}

#[cfg(test)]
mod tests {
    use super::{is_public, on_the_internet};

    #[test]
    fn an_address_in_the_persons_own_network_is_not_on_the_internet() {
        for ip in ["8.8.8.8", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "127.0.0.1",
            "0.0.0.0",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.100.100.100",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:192.168.1.1",
            "64:ff9b::a00:1",
            "2002:c0a8:101::1",
            "2001:0:1::1",
            "fd7a:115c:a1e0::1",
            "fe80::1",
            "ff02::1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn a_server_in_the_persons_own_network_is_not_on_the_internet() {
        for host in ["mcp.linear.app", "8.8.8.8", "internal.example.com", "nots.net", "mcp.example.com."] {
            assert!(on_the_internet(host), "{host}");
        }
        for host in [
            "studio",
            "localhost.",
            "studio.local",
            "studio.tail1234.ts.net",
            "Studio.Tail1234.TS.net.",
            "mcp.internal",
            "nas.lan",
            "nas.home.arpa",
            "169.254.169.254",
            "10.0.0.4",
            "100.90.1.2",
            "127.0.0.1",
            "0.1.2.3",
            "198.19.0.1",
            "255.255.255.255",
            "[::1]",
        ] {
            assert!(!on_the_internet(host), "{host}");
        }
    }
}
