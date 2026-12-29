//! Servers on other machines (design `mcp-gateway` §9, D5–D9).
//!
//! Each machine keeps its own list and sign-ins. What it shares ("Available to my other machines") the other
//! machines' agents can use through it:
//! - the calling machine keeps each member's shared list ([`PeerLists`]): asked for with `peer.mcp.servers` when
//!   the member's presence arrives on a session, on the network's passes once [`REFRESH_EVERY`] has gone by, and
//!   at once on `peer.mcp.changed`; a member without `mcp.gateway.peers.v1` shares nothing;
//! - a session's routes merge those lists in ([`super::resolve::resolve_with_peers`]): local wins, a project's or
//!   thread's `host` picks another machine, Use both names each, an offline machine's servers are left out;
//! - a route on another machine is forwarded there ([`forward`]) as a stream on the session with it
//!   (`network::relay::forward_mcp`), byte for byte, event streams included;
//! - the host ([`serve_open`]) treats each calling session as a session of its own, keyed by the machine and the
//!   caller's session, and runs every relay check on every request: the switch, the server still shared, its
//!   configuration unchanged. Its credentials and local files never leave it, only the MCP bytes do (D9).
//!
//! Sharing is part of forwarded agent tools (`machine:tools`): turning that off for a machine, pausing it or
//! removing it ends its streams and refuses new ones.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use kybern_protocol::methods::{Empty, Method as _, PeerMcpChanged, PeerMcpRelease, PeerMcpServers};
use kybern_protocol::rpc::{Problem, ProblemKind};
use kybern_protocol::{
    McpPeerServerEntry, McpSharedServer, PeerMcpOpenParams, PeerMcpReleaseParams, PeerMcpServersResult, RpcError, codes, features,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::relay::{Incoming, SESSION_HEADER, empty, forwarded_request_header, forwarded_response_header, no_store};
use super::resolve::{PeerServers, ResolvedServer, Scope};
use super::{Binding, McpRuntime};
use crate::network::Network;
use crate::network::peers::PeerLink;
use crate::network::relay::McpForward;
use crate::state::AppState;

/// How old a member's list may get before a pass of the network asks again.
pub const REFRESH_EVERY: Duration = Duration::from_secs(300);
/// JSON-RPC error codes the agent sees for a server on another machine.
const OFFLINE_CODE: i64 = -32003;
const REFUSED_CODE: i64 = -32004;

// ---- the calling machine ----

/// What each member shares, as last heard: by machine id.
#[derive(Default)]
pub struct PeerLists {
    lists: Mutex<HashMap<String, (Instant, Vec<McpSharedServer>)>>,
}

impl PeerLists {
    pub fn set(&self, machine_id: &str, servers: Vec<McpSharedServer>) {
        self.lists.lock().unwrap().insert(machine_id.to_string(), (Instant::now(), servers));
    }

    pub fn forget(&self, machine_id: &str) {
        self.lists.lock().unwrap().remove(machine_id);
    }

    fn fresh(&self, machine_id: &str) -> bool {
        self.lists.lock().unwrap().get(machine_id).is_some_and(|(at, _)| at.elapsed() < REFRESH_EVERY)
    }

    fn all(&self) -> Vec<(String, Vec<McpSharedServer>)> {
        let mut all: Vec<_> = self.lists.lock().unwrap().iter().map(|(id, (_, servers))| (id.clone(), servers.clone())).collect();
        all.sort_by(|left, right| left.0.cmp(&right.0));
        all
    }
}

/// Whether `machine_id` listed `mcp.gateway.peers.v1` in its presence.
fn shares_servers(network: &Network, machine_id: &str) -> bool {
    network
        .peers
        .status(machine_id)
        .presence
        .is_some_and(|presence| presence.features.iter().any(|feature| feature == features::MCP_GATEWAY_PEERS_V1))
}

fn open_link(network: &Network, machine_id: &str) -> Option<Arc<PeerLink>> {
    network.peers.link(machine_id).filter(|link| !link.is_closed())
}

/// The other members' shared lists, for a session's routes and Settings → Tools.
pub fn peer_inputs(runtime: &McpRuntime) -> Vec<PeerServers> {
    let Some(network) = runtime.network() else { return Vec::new() };
    let Some(membership) = network.membership() else { return Vec::new() };
    if !network.is_enabled() {
        return Vec::new();
    }
    let me = membership.machine_id();
    let projection = membership.projection();
    runtime
        .peer_lists
        .all()
        .into_iter()
        .filter(|(id, servers)| *id != me && !servers.is_empty() && membership.is_member(id))
        .map(|(id, servers)| PeerServers {
            machine_name: projection.entry(&id).map(|entry| entry.descriptor.name.clone()).unwrap_or_else(|| id.clone()),
            online: open_link(network, &id).is_some(),
            servers,
            machine_id: id,
        })
        .collect()
}

/// Ask `link`'s machine what it shares now. A machine that doesn't share (its presence lacks the feature, or it
/// refuses `machine:tools` to this one) shares nothing. Anything else keeps what was heard last: a machine going
/// offline keeps its list, so its servers are left out with a notice and a call says it is offline (D8).
pub async fn refresh(runtime: &McpRuntime, link: &Arc<PeerLink>) {
    let Some(network) = runtime.network() else { return };
    let Some(presence) = network.peers.status(&link.machine_id).presence else { return };
    if !presence.features.iter().any(|feature| feature == features::MCP_GATEWAY_PEERS_V1) {
        runtime.peer_lists.forget(&link.machine_id);
        return;
    }
    match link.call::<PeerMcpServers>(Empty {}).await {
        Ok(result) => runtime.peer_lists.set(&link.machine_id, result.servers),
        Err(error) if error.code == codes::FORBIDDEN && !link.is_closed() => runtime.peer_lists.set(&link.machine_id, Vec::new()),
        Err(error) => {
            tracing::debug!(target: "kybern::mcp", machine = %link.machine_id, %error.message, "could not read another machine's MCP servers")
        }
    }
}

/// A pass of the network: ask `link`'s machine for its list when the copy is missing or old.
pub async fn sync(state: &AppState, link: &Arc<PeerLink>) {
    let runtime = state.native_tools.mcp();
    if !runtime.peer_lists.fresh(&link.machine_id) || !shares_servers(&state.network, &link.machine_id) {
        refresh(&runtime, link).await;
    }
}

/// A member's presence arrived (a new session, or an update): ask for its list when it is missing or old.
pub fn presence_heard(state: &AppState, link: &Arc<PeerLink>) {
    let runtime = state.native_tools.mcp();
    if runtime.peer_lists.fresh(&link.machine_id) && shares_servers(&state.network, &link.machine_id) {
        return;
    }
    let link = link.clone();
    tokio::spawn(async move { refresh(&runtime, &link).await });
}

/// `peer.mcp.changed`: what `link`'s machine shares changed.
pub fn changed(state: &AppState, link: &Arc<PeerLink>) {
    let runtime = state.native_tools.mcp();
    let link = link.clone();
    tokio::spawn(async move { refresh(&runtime, &link).await });
}

/// A session with remote routes ended: each machine hosting one stops what it held for it.
pub fn release_remote(network: &Arc<Network>, binding: &Binding) {
    let mut hosts: Vec<&str> =
        binding.routes.values().filter_map(|route| route.host.as_ref()).map(|host| host.machine_id.as_str()).collect();
    hosts.sort_unstable();
    hosts.dedup();
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    for host in hosts {
        let Some(link) = open_link(network, host) else { continue };
        let params = PeerMcpReleaseParams { session: binding.session.to_string() };
        runtime.spawn(async move {
            let _ = link.notify(PeerMcpRelease::NAME, serde_json::to_value(params).unwrap_or(Value::Null)).await;
        });
    }
}

/// This machine's name in the network, else its host name.
pub fn this_machine_name(state: &AppState) -> String {
    state
        .network
        .membership()
        .and_then(|membership| membership.projection().entry(&membership.machine_id()).map(|entry| entry.descriptor.name.clone()))
        .unwrap_or_else(crate::rpc::hostname)
}

/// The id of a JSON-RPC request (any method), for an answer the agent reads.
fn request_id(body: Option<&[u8]>) -> Option<Value> {
    let message: Value = serde_json::from_slice(body?).ok()?;
    message.get("id").filter(|id| !id.is_null()).cloned()
}

fn rpc_failure(id: &Value, code: i64, message: &str, problem: &Problem) -> Response {
    no_store(
        Json(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message, "data": { "problem": problem } } }))
            .into_response(),
    )
}

/// The host is offline (D8): a request gets a JSON-RPC error that says what to do; anything else a 503.
fn offline(state: &AppState, binding: &Binding, route: &ResolvedServer, incoming: &Incoming) -> Response {
    let host = route.host.as_ref().map(|host| host.machine_name.clone()).unwrap_or_default();
    let server = &route.server;
    let settings = state.settings.get();
    let local = settings
        .mcp_gateway
        .servers
        .get(server)
        .is_some_and(|listed| super::resolve::effective(&settings.mcp_gateway, &binding.scope(), server, listed).enabled);
    let hint = if local {
        format!("Wake it, or use {}'s {server} in this thread.", this_machine_name(state))
    } else {
        format!("Wake it to use {server}, or carry on without it.")
    };
    let message = format!("{host} is offline. {hint}");
    let problem = Problem::new(ProblemKind::MachineOffline, format!("{host} is offline, so {server} on it can't be reached."))
        .with_subject(&host)
        .with_copy(format!("{host} is offline"), hint);
    if let Some(id) = request_id(incoming.body.as_deref()) {
        return rpc_failure(&id, OFFLINE_CODE, &message, &problem);
    }
    no_store(
        (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "machine_offline", "message": message, "problem": problem })))
            .into_response(),
    )
}

/// The host refused the request: it stopped sharing the server, or turned tools off for this machine.
fn refused(route: &ResolvedServer, incoming: &Incoming, error: &RpcError) -> Response {
    let host = route.host.as_ref().map(|host| host.machine_name.as_str()).unwrap_or_default();
    let server = &route.server;
    tracing::debug!(target: "kybern::mcp", %server, %host, code = error.code, "another machine refused an MCP request");
    let message = format!("{host} doesn't share {server} with this machine now. Turn on sharing for it in Settings → Tools on {host}.");
    let problem = Problem::new(ProblemKind::McpServerFailed, error.message.clone())
        .with_subject(server)
        .with_copy(format!("{host} doesn't share {server} now"), format!("Turn on sharing for it in Settings → Tools on {host}."));
    match request_id(incoming.body.as_deref()) {
        Some(id) => rpc_failure(&id, REFUSED_CODE, &message, &problem),
        None => empty(StatusCode::NOT_FOUND),
    }
}

/// Forward one request on a route whose server is on another machine. `ended` ends it (the route was withdrawn
/// here, or the agent hung up).
pub(super) async fn forward(
    state: &AppState,
    binding: &Arc<Binding>,
    route: &ResolvedServer,
    incoming: Incoming,
    ended: CancellationToken,
) -> Response {
    let Some(host) = &route.host else { return empty(StatusCode::NOT_FOUND) };
    let Some(link) = open_link(&state.network, &host.machine_id) else { return offline(state, binding, route, &incoming) };
    // The session id travels too: the host checks it belongs to this session.
    let headers = incoming
        .headers
        .iter()
        .filter(|(name, _)| forwarded_request_header(name.as_str()) || name.as_str() == SESSION_HEADER)
        .filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string())))
        .collect();
    let open = PeerMcpOpenParams {
        stream_id: 0,
        server: route.server.clone(),
        method: incoming.method.to_string(),
        headers,
        session: binding.session.to_string(),
    };
    let body = incoming.body.as_ref().map(|body| body.to_vec());
    match crate::network::relay::forward_mcp(state, link, open, body, ended).await {
        McpForward::Answered { status, headers, body } => {
            let mut out = Response::builder().status(status).header(header::CACHE_CONTROL, "no-store, no-transform");
            for (name, value) in headers {
                let name = name.to_ascii_lowercase();
                if forwarded_response_header(&name)
                    && let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value))
                {
                    out = out.header(name, value);
                }
            }
            out.body(body).unwrap_or_else(|_| empty(StatusCode::BAD_GATEWAY))
        }
        McpForward::Lost => offline(state, binding, route, &incoming),
        McpForward::Refused(error) => refused(route, &incoming, &error),
        McpForward::Ended => empty(StatusCode::NOT_FOUND),
    }
}

// ---- the host ----

/// What this machine's list shares: enabled servers with "Available to my other machines", none while the gateway
/// is off. Never an address, a header, an env value or a token.
fn shared_servers(gateway: &kybern_protocol::McpGatewaySettings) -> Vec<(&String, &kybern_protocol::McpServer)> {
    if !gateway.enabled {
        return Vec::new();
    }
    gateway.servers.iter().filter(|(_, server)| server.enabled && server.share_with_machines).collect()
}

/// `peer.mcp.servers`.
pub async fn shared(state: &AppState) -> PeerMcpServersResult {
    let settings = state.settings.get();
    let mut servers = Vec::new();
    for (name, server) in shared_servers(&settings.mcp_gateway) {
        let status = super::rpc::entry(state, name, false, false).await.map(|entry| entry.status);
        servers.push(McpSharedServer {
            name: name.clone(),
            transport: server.transport.kind().to_string(),
            status: status.unwrap_or(kybern_protocol::McpServerStatus::Unknown),
            accounts: server.accounts.iter().map(|account| account.label.clone()).collect(),
            process: server.process,
        });
    }
    PeerMcpServersResult { servers }
}

/// Changes when what this machine shares does (names, kinds, process modes, account labels), not with status.
fn shared_digest(gateway: &kybern_protocol::McpGatewaySettings) -> String {
    let shape: Vec<_> = shared_servers(gateway)
        .into_iter()
        .map(|(name, server)| {
            (name, server.transport.kind(), server.process, server.accounts.iter().map(|account| &account.label).collect::<Vec<_>>())
        })
        .collect();
    Sha256::digest(serde_json::to_vec(&shape).unwrap_or_default()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Other machines' sessions here, by `(machine, the caller's session, server)`.
#[derive(Default)]
pub struct Hosted {
    bindings: Mutex<HashMap<(String, String, String), Arc<Binding>>>,
    digest: Mutex<Option<String>>,
}

impl Hosted {
    fn take(&self, matches: impl Fn(&(String, String, String), &Binding) -> bool) -> Vec<Arc<Binding>> {
        let mut bindings = self.bindings.lock().unwrap();
        let keys: Vec<_> = bindings.iter().filter(|(key, binding)| matches(key, binding)).map(|(key, _)| key.clone()).collect();
        keys.into_iter().filter_map(|key| bindings.remove(&key)).collect()
    }

    /// How many sessions of other machines are held here.
    #[cfg(all(test, unix))]
    pub fn len(&self) -> usize {
        self.bindings.lock().unwrap().len()
    }
}

async fn end_hosted(runtime: &McpRuntime, ended: Vec<Arc<Binding>>) {
    for binding in ended {
        binding.revoked.cancel();
        runtime.pool.release_session(binding.session).await;
    }
}

/// The calling session's binding for `route` here: the one it has while the route is unchanged, else a new one
/// (an edit ends the old one, as it does for a local session). It ends with the session with that machine.
fn hosted_binding(state: &AppState, link: &Arc<PeerLink>, session: &str, route: ResolvedServer) -> Arc<Binding> {
    let runtime = state.native_tools.mcp();
    let key = (link.machine_id.clone(), session.to_string(), route.server.clone());
    let (binding, replaced) = {
        let mut bindings = runtime.hosted.bindings.lock().unwrap();
        if let Some(existing) = bindings.get(&key)
            && !existing.revoked.is_cancelled()
            && existing.routes.get(&route.server).is_some_and(|current| current.fingerprint() == route.fingerprint())
        {
            return existing.clone();
        }
        let root = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()).unwrap_or_else(std::env::temp_dir);
        let binding = Arc::new(Binding {
            thread_id: Uuid::nil(),
            thread_key: String::new(),
            session: Uuid::new_v4(),
            project_id: None,
            coordinator: false,
            root,
            routes: [(route.server.clone(), route)].into(),
            revoked: CancellationToken::new(),
            upstream_sessions: Mutex::default(),
            flattened: Mutex::default(),
            token: String::new(),
            peer: Some(link.machine_id.clone()),
        });
        let replaced = bindings.insert(key, binding.clone());
        // It ends with the session with that machine (removed, paused past its grant, or gone offline) or on release.
        let (watched, closed, runtime) = (binding.clone(), link.token(), runtime.clone());
        tokio::spawn(async move {
            tokio::select! {
                _ = closed.cancelled() => {}
                _ = watched.revoked.cancelled() => {}
            }
            runtime.hosted.bindings.lock().unwrap().retain(|_, held| !Arc::ptr_eq(held, &watched));
            end_hosted(&runtime, vec![watched]).await;
        });
        (binding, replaced)
    };
    if let Some(replaced) = replaced {
        replaced.revoked.cancel();
    }
    binding
}

/// `peer.mcp.open`: check the server is shared and configured, then serve the request the stream carries.
pub async fn serve_open(state: &AppState, link: &Arc<PeerLink>, params: PeerMcpOpenParams) -> Result<(), RpcError> {
    let settings = state.settings.get();
    let gateway = &settings.mcp_gateway;
    if !gateway.enabled {
        return Err(RpcError::new(codes::NOT_FOUND, "The MCP gateway is off on this machine."));
    }
    if !shared_servers(gateway).iter().any(|(name, _)| **name == params.server) {
        return Err(RpcError::new(codes::NOT_FOUND, format!("{} isn't shared with other machines.", params.server)));
    }
    let method = match params.method.as_str() {
        "POST" => Method::POST,
        "GET" => Method::GET,
        "DELETE" => Method::DELETE,
        _ => return Err(RpcError::invalid_params("an MCP request is a POST, GET or DELETE")),
    };
    // The server as the list sets it, for a session with no project or thread here.
    let resolution = super::resolve::resolve(gateway, &Scope::default(), &super::env_lookup, &super::secret_lookup);
    let Some(route) = resolution.servers.into_iter().find(|server| server.server == params.server) else {
        let problem = resolution.left_out.into_iter().find(|left| left.server == params.server).map(|left| left.problem);
        let message = format!("{} can't start on this machine.", params.server);
        let error = RpcError::new(codes::NOT_FOUND, message);
        return Err(match problem {
            Some(problem) => error.with_problem(&problem),
            None => error,
        });
    };
    let mut headers = HeaderMap::new();
    for (name, value) in &params.headers {
        let name = name.to_ascii_lowercase();
        if (forwarded_request_header(&name) || name == SESSION_HEADER)
            && let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value))
        {
            headers.insert(name, value);
        }
    }
    let binding = hosted_binding(state, link, &params.session, route.clone());
    let served = state.clone();
    crate::network::relay::serve_mcp(state, link, params.stream_id, super::relay::MAX_REQUEST_BYTES, move |body, stop| async move {
        let body = (method == Method::POST).then(|| axum::body::Bytes::from(body));
        super::relay::serve_peer(&served, &binding, &route, Incoming { method, headers, body, internet_only: false }, stop).await
    })
    .await
}

/// `peer.mcp.release`: the calling machine's session ended.
pub async fn release(state: &AppState, machine_id: &str, session: &str) {
    let runtime = state.native_tools.mcp();
    let ended = runtime.hosted.take(|(machine, held, _), _| machine == machine_id && held == session);
    end_hosted(&runtime, ended).await;
}

/// Settings changed: other machines' sessions on servers no longer shared end, and when what this machine shares
/// changed, the members that read it are told to ask again.
pub fn settings_changed(state: &AppState) {
    let settings = state.settings.get();
    let gateway = &settings.mcp_gateway;
    let runtime = state.native_tools.mcp();
    let shared: Vec<String> = shared_servers(gateway).into_iter().map(|(name, _)| name.clone()).collect();
    let ended = runtime.hosted.take(|(_, _, server), _| !shared.contains(server));
    if !ended.is_empty() {
        let runtime = runtime.clone();
        tokio::spawn(async move { end_hosted(&runtime, ended).await });
    }
    let digest = shared_digest(gateway);
    {
        let mut last = runtime.hosted.digest.lock().unwrap();
        if last.as_deref() == Some(digest.as_str()) {
            return;
        }
        let first = last.is_none();
        *last = Some(digest);
        // At start nobody has asked yet: each member asks when its session opens.
        if first {
            return;
        }
    }
    for link in state.network.peers.links() {
        if !shares_servers(&state.network, &link.machine_id) {
            continue;
        }
        tokio::spawn(async move {
            let _ = link.notify(PeerMcpChanged::NAME, json!({})).await;
        });
    }
}

/// "From your other machines" in `mcp.servers.list`: every member's shared servers, and for a project or thread,
/// the name agents get there.
pub fn list_entries(state: &AppState, scope: Option<&Scope>) -> Vec<McpPeerServerEntry> {
    let runtime = state.native_tools.mcp();
    let peers = peer_inputs(&runtime);
    let settings = state.settings.get();
    let gateway = &settings.mcp_gateway;
    let routes = scope.map(|scope| {
        // Every machine online, so a machine that is offline now still shows the name its server would have.
        let online: Vec<PeerServers> = peers.iter().map(|peer| PeerServers { online: true, ..peer.clone() }).collect();
        super::resolve::resolve_with_peers(gateway, scope, &online, &|_| None, &|_| None).servers
    });
    let mut entries = Vec::new();
    for peer in &peers {
        for server in &peer.servers {
            let route = routes.as_ref().and_then(|routes| {
                routes
                    .iter()
                    .find(|route| route.server == server.name && route.host.as_ref().is_some_and(|host| host.machine_id == peer.machine_id))
                    .map(|route| route.route.clone())
            });
            entries.push(McpPeerServerEntry {
                machine_id: peer.machine_id.clone(),
                machine_name: peer.machine_name.clone(),
                online: peer.online,
                server: server.clone(),
                route,
                also_local: gateway.servers.contains_key(&server.name),
            });
        }
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;
    use kybern_protocol::{McpGatewaySettings, McpProcessMode, McpServer, McpTransport, McpVariable};

    fn server(transport: McpTransport) -> McpServer {
        McpServer {
            transport,
            enabled: true,
            share_with_machines: true,
            in_sandboxes: None,
            process: McpProcessMode::Shared,
            oauth: None,
            default_account: None,
            accounts: vec![],
        }
    }

    /// What another machine is told about a server is its name and kind, never where it is or what it sends.
    #[test]
    fn the_shared_shape_never_carries_an_address_or_a_secret() {
        let secret = McpVariable { name: "Authorization".into(), value: "Bearer sk-SECRET".into(), secret: false, value_redacted: false };
        let gateway = McpGatewaySettings {
            enabled: true,
            servers: [
                (
                    "linear".to_string(),
                    server(McpTransport::Http { url: "https://linear.example/mcp?key=SECRET".into(), headers: vec![secret] }),
                ),
                (
                    "private".to_string(),
                    McpServer { share_with_machines: false, ..server(McpTransport::Http { url: "https://p".into(), headers: vec![] }) },
                ),
                (
                    "off".to_string(),
                    McpServer { enabled: false, ..server(McpTransport::Http { url: "https://o".into(), headers: vec![] }) },
                ),
            ]
            .into(),
            ..Default::default()
        };
        let shared: Vec<&String> = shared_servers(&gateway).into_iter().map(|(name, _)| name).collect();
        assert_eq!(shared, vec!["linear"], "only enabled servers that are shared");
        let before = shared_digest(&gateway);
        let mut rotated = gateway.clone();
        rotated.servers.get_mut("linear").unwrap().transport =
            McpTransport::Http { url: "https://linear.example/other".into(), headers: vec![] };
        assert_eq!(shared_digest(&rotated), before, "an address or secret change isn't news to other machines");
        rotated.servers.get_mut("private").unwrap().share_with_machines = true;
        assert_ne!(shared_digest(&rotated), before);
        let off = McpGatewaySettings { enabled: false, ..gateway };
        assert!(shared_servers(&off).is_empty(), "nothing is shared while the gateway is off");
    }
}
