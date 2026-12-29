//! The MCP gateway (design `mcp-gateway`, step 1: T3 Code's gateway).
//!
//! Module boundaries, so later steps can build on them in parallel:
//! - settings and resolution: [`resolve`] (pure: which servers a session gets, and `still_allows`),
//!   [`vars`] (`${NAME}` references), [`settings`] (validation, secrets, the Coordinator carry-over);
//! - import: [`found`] (the harness configs, read only);
//! - sign-ins: [`oauth`] (T3's `McpClientOAuth`) and [`signin`] (loopback listener, handoff, cards), and
//!   [`accounts`] (several accounts per server, D10);
//! - the pool: [`pool`] (stdio processes, shared by a project's sessions or one per session) and [`mux`]
//!   (many sessions over one process: ids, notifications, requests from the server, subscriptions);
//! - relay forwarding: [`relay`] (`/mcp/up/<name>`) and [`client`] (the daemon's own MCP client of a route,
//!   for harnesses that take a flattened tool list);
//! - agents' proposals: [`propose`] (what `kybern_mcp_propose` turns into a card, and what Approve adds) and
//!   [`catalog`] (the catalog's verified addresses, the same list as Settings → Tools');
//! - [`rpc`]: `mcp.*` methods; [`icons`]: `mcp.icon` (a server's own icon for Settings → Tools);
//! - across machines: [`peers`] (other machines' shared lists, forwarding a route to its host, and serving
//!   other machines' sessions here).
pub mod accounts;
pub mod boxed;
pub mod catalog;
pub mod client;
pub mod found;
pub mod icons;
pub mod mux;
pub mod oauth;
pub mod peers;
pub mod pool;
pub mod propose;
pub mod relay;
pub mod resolve;
pub mod rpc;
pub mod settings;
pub mod signin;
pub mod vars;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use kybern_protocol::{McpServerStatus, McpTransport, ThreadId};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use resolve::{ResolvedServer, Scope, SecretKey};

/// How often a probe of one server may run (Synara).
const PROBE_EVERY: Duration = Duration::from_secs(10);

/// What a session was given, recorded when it started.
pub struct Binding {
    pub thread_id: ThreadId,
    /// `thread_id` as text, the key of the per-thread choices.
    pub thread_key: String,
    pub session: Uuid,
    pub project_id: Option<String>,
    pub coordinator: bool,
    /// The project folder: where stdio servers start and what `roots/list` answers.
    pub root: PathBuf,
    /// By route name.
    pub routes: BTreeMap<String, ResolvedServer>,
    /// Ends when the session ends or the binding is replaced: open relays end with it.
    pub revoked: CancellationToken,
    /// Upstream MCP session ids each HTTP route issued to this session.
    pub upstream_sessions: Mutex<HashMap<String, std::collections::HashSet<String>>>,
    /// Flattened tools (`<route>__<tool>`), for harnesses that take one tool list: name → (route, tool).
    pub flattened: Mutex<BTreeMap<String, (String, String)>>,
    /// The session's token, for the daemon's own calls through the relay (flattened tools). Memory only.
    pub token: String,
    /// Set when the session is another machine's (`peer.mcp.open`): that machine's id. It has no thread here,
    /// so a sign-in is asked for on this machine's Settings → Tools, not in a card.
    pub peer: Option<String>,
}

impl Binding {
    pub fn scope(&self) -> Scope<'_> {
        Scope { project_id: self.project_id.as_deref(), thread_id: Some(&self.thread_key), coordinator: self.coordinator }
    }
}

/// The daemon-wide gateway state: bindings, sign-ins, processes and probe results.
pub struct McpRuntime {
    pub oauth: oauth::OAuthClient,
    pub pool: pool::StdioPool,
    bindings: Mutex<HashMap<Uuid, Arc<Binding>>>,
    /// Bumped by every settings change: open relays end, and the next request is checked again (T3's
    /// `policyChanged`).
    policy: Mutex<CancellationToken>,
    /// Per server, for ending its relays alone (a sign-out).
    servers: Mutex<HashMap<String, CancellationToken>>,
    probes: Mutex<HashMap<String, (Instant, McpServerStatus)>>,
    pub sign_ins: signin::SignIns,
    /// Open Sign in cards, by thread and server.
    cards: Mutex<HashMap<(ThreadId, String), Uuid>>,
    /// What the other machines share, as last heard.
    pub peer_lists: peers::PeerLists,
    /// Other machines' sessions using the servers this machine shares.
    pub hosted: peers::Hosted,
    network: OnceLock<Arc<crate::network::Network>>,
}

impl Default for McpRuntime {
    fn default() -> Self {
        Self::with_tokens(Arc::new(oauth::SecretTokens::default()))
    }
}

impl McpRuntime {
    pub fn with_tokens(tokens: Arc<dyn oauth::TokenStore>) -> Self {
        Self {
            oauth: oauth::OAuthClient::new(tokens),
            pool: pool::StdioPool::default(),
            bindings: Mutex::default(),
            policy: Mutex::new(CancellationToken::new()),
            servers: Mutex::default(),
            probes: Mutex::default(),
            sign_ins: signin::SignIns::default(),
            cards: Mutex::default(),
            peer_lists: peers::PeerLists::default(),
            hosted: peers::Hosted::default(),
            network: OnceLock::new(),
        }
    }

    /// The machine network, for routes to servers on other machines.
    pub fn attach_network(&self, network: Arc<crate::network::Network>) {
        let _ = self.network.set(network);
    }

    pub fn network(&self) -> Option<&Arc<crate::network::Network>> {
        self.network.get()
    }

    /// A session's binding ended: its relays end, and the machines hosting its remote routes are told.
    fn end_binding(&self, binding: &Binding) {
        binding.revoked.cancel();
        client::forget(&binding.token);
        if let Some(network) = self.network() {
            peers::release_remote(network, binding);
        }
    }

    /// Record what a session was given. A replacement ends the thread's earlier binding.
    pub fn bind(&self, binding: Binding) -> Arc<Binding> {
        let binding = Arc::new(binding);
        let mut bindings = self.bindings.lock().unwrap();
        bindings.retain(|_, existing| {
            let keep = existing.thread_id != binding.thread_id;
            if !keep {
                self.end_binding(existing);
            }
            keep
        });
        bindings.insert(binding.session, binding.clone());
        binding
    }

    pub fn binding(&self, session: Uuid) -> Option<Arc<Binding>> {
        self.bindings.lock().unwrap().get(&session).cloned()
    }

    /// The binding of a thread's session. A thread has one.
    pub fn binding_of(&self, thread: ThreadId) -> Option<Arc<Binding>> {
        self.bindings.lock().unwrap().values().find(|binding| binding.thread_id == thread).cloned()
    }

    /// The session ended: its relays end and its own processes stop.
    pub async fn revoke(&self, session: Uuid) {
        let removed = self.bindings.lock().unwrap().remove(&session);
        if let Some(binding) = removed {
            self.end_binding(&binding);
        }
        self.pool.release_session(session).await;
    }

    /// Settings changed: every open relay ends, and each next request is checked against the new settings.
    pub fn policy_changed(&self) {
        let ended = std::mem::replace(&mut *self.policy.lock().unwrap(), CancellationToken::new());
        ended.cancel();
        self.probes.lock().unwrap().clear();
    }

    /// One server changed (signed out, edited, removed): its relays end; others keep running.
    pub fn server_changed(&self, server: &str) {
        if let Some(ended) = self.servers.lock().unwrap().remove(server) {
            ended.cancel();
        }
        self.probes.lock().unwrap().remove(server);
    }

    /// Ends when the route stops being authorized: the session ended, settings changed, or the server did.
    /// The caller cancels it when its request is answered (the relay ties it to the response body), which
    /// also ends the task watching the other tokens.
    pub fn route_ended(&self, binding: &Binding, server: &str) -> CancellationToken {
        let policy = self.policy.lock().unwrap().clone();
        let server = self.servers.lock().unwrap().entry(server.to_string()).or_default().clone();
        let ended = CancellationToken::new();
        let (revoked, out) = (binding.revoked.clone(), ended.clone());
        tokio::spawn(async move {
            tokio::select! {
                _ = revoked.cancelled() => {}
                _ = policy.cancelled() => {}
                _ = server.cancelled() => {}
                _ = out.cancelled() => {}
            }
            out.cancel();
        });
        ended
    }

    /// Threads whose live sessions route `server`.
    pub fn threads_routing(&self, server: &str) -> Vec<ThreadId> {
        self.bindings
            .lock()
            .unwrap()
            .values()
            .filter(|binding| binding.routes.values().any(|route| route.server == server))
            .map(|binding| binding.thread_id)
            .collect()
    }

    /// A Sign in card is open for this thread and server: don't post another.
    pub fn card_open(&self, thread: ThreadId, server: &str) -> Option<Uuid> {
        self.cards.lock().unwrap().get(&(thread, server.to_string())).copied()
    }

    pub fn remember_card(&self, thread: ThreadId, server: &str, id: Uuid) {
        self.cards.lock().unwrap().insert((thread, server.to_string()), id);
    }

    /// The open cards for `server`, forgotten as they are returned.
    pub fn take_cards(&self, server: &str) -> Vec<(ThreadId, Uuid)> {
        let mut cards = self.cards.lock().unwrap();
        let taken: Vec<_> = cards.iter().filter(|((_, name), _)| name == server).map(|((thread, _), id)| (*thread, *id)).collect();
        cards.retain(|(_, name), _| name != server);
        taken
    }

    pub fn forget_card(&self, thread: ThreadId, id: Uuid) {
        self.cards.lock().unwrap().retain(|(owner, _), card| !(*owner == thread && *card == id));
    }

    pub fn cached_probe(&self, server: &str) -> Option<McpServerStatus> {
        self.probes.lock().unwrap().get(server).filter(|(at, _)| at.elapsed() < PROBE_EVERY).map(|(_, status)| *status)
    }

    pub fn remember_probe(&self, server: &str, status: McpServerStatus) {
        self.probes.lock().unwrap().insert(server.to_string(), (Instant::now(), status));
    }
}

/// Read the daemon's environment for `${NAME}` references.
pub fn env_lookup(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// Read a server's secret value from the secret store.
pub fn secret_lookup(key: &SecretKey) -> Option<String> {
    crate::secret_store::current()?.get(&key.store_name()).ok().flatten().map(|value| value.expose().to_string())
}

/// The OAuth view of a resolved HTTP server.
pub fn oauth_server(route: &ResolvedServer) -> Option<oauth::OAuthServer> {
    match &route.transport {
        McpTransport::Http { url, .. } => Some(oauth::OAuthServer {
            name: route.server.clone(),
            url: url.clone(),
            oauth: route.oauth.clone(),
            account: route.account.clone(),
        }),
        McpTransport::Stdio { .. } => None,
    }
}

/// Whether a resolved HTTP server sends its own `Authorization` header (a static key), so Kybern adds no
/// OAuth token.
pub fn has_configured_authorization(route: &ResolvedServer) -> bool {
    matches!(&route.transport, McpTransport::Http { headers, .. } if headers.iter().any(|header| header.name.eq_ignore_ascii_case("authorization")))
}
