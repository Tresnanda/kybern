//! What the MCP gateway does for a thread's sessions: its routes at spawn, the Sign in card, reconnects
//! after a sign-in, and the calls of harnesses that take the gateway's tools as one flattened list.
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::Result;
use kybern_drivers::McpGatewaySession;
use kybern_protocol::{EventPayload, McpSignInRequest, McpSignInResolution, McpTransport, NoticeLevel, ProviderKind, Thread, ThreadId};
use serde_json::Value;
use uuid::Uuid;

use super::Orchestrator;
use crate::mcp_gateway::resolve::{Resolution, Scope};
use crate::mcp_gateway::{Binding, client};

const CARD_PREFIX: &str = "mcp.card.";

/// Where an open Sign in card is kept in the store's `meta` table; its value is the server.
fn card_key(thread: ThreadId, card: Uuid) -> String {
    format!("{CARD_PREFIX}{thread}.{card}")
}

/// Harnesses that take the gateway's tools as one flattened list rather than separate servers: Pi and OMP
/// through the extension (D11), and Antigravity's `-p` fallback through its one `kybern` entry. On ACP
/// Antigravity gets the routes as session servers and marks its `kybern` entry so the list stays out
/// (`McpGatewaySession::endpoint_without_flattened_tools`); Cursor gets them as inline SDK servers.
pub(super) fn takes_flattened_tools(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::Pi | ProviderKind::Omp | ProviderKind::Antigravity)
}

impl Orchestrator {
    pub(crate) fn gateway_resolution(&self, thread: &Thread) -> Result<Resolution> {
        let settings = self.inner.settings.get();
        if !settings.mcp_gateway.enabled {
            return Ok(Resolution::default());
        }
        let project = thread.project_id.to_string();
        let key = thread.id.to_string();
        let scope = Scope { project_id: Some(&project), thread_id: Some(&key), coordinator: thread.coordinator_project_id.is_some() };
        let peers =
            self.inner.native_tools.as_ref().map(|native| crate::mcp_gateway::peers::peer_inputs(&native.mcp())).unwrap_or_default();
        Ok(crate::mcp_gateway::resolve::resolve_with_peers(
            &settings.mcp_gateway,
            &scope,
            &peers,
            &crate::mcp_gateway::env_lookup,
            &crate::mcp_gateway::secret_lookup,
        ))
    }

    /// Part of the session's identity: a change to the thread's routes reopens its session at the next turn, and
    /// so does turning the gateway on, which brings `kybern_mcp_propose` and `kybern_mcp_found`. Empty while it is off.
    pub(super) fn mcp_gateway_fingerprint(&self, thread: &Thread) -> Result<String> {
        let routes = self.gateway_resolution(thread)?.fingerprint();
        Ok(if self.mcp_gateway_on() && super::mcp_proposals::offered_to(thread) { format!("tools:{routes}") } else { routes })
    }

    /// Whether the gateway is on: then it, not `coordinator_mcp_servers`, decides the Coordinator's servers (D13).
    pub(super) fn mcp_gateway_on(&self) -> bool {
        self.inner.settings.get().mcp_gateway.enabled
    }

    /// The gateway's part of a new session: routes on the relay with the session's own token, recorded so the
    /// relay can check them. `None` when the gateway is off or this daemon has no relay.
    pub(super) async fn mcp_gateway_session(
        &self,
        thread: &Thread,
        session_instance_id: Uuid,
        token: Option<&str>,
    ) -> Result<Option<McpGatewaySession>> {
        let Some(native) = self.inner.native_tools.as_ref() else { return Ok(None) };
        let Some(token) = token else { return Ok(None) };
        let resolution = self.gateway_resolution(thread)?;
        if resolution.replaced.is_empty() {
            return Ok(None);
        }
        let names = resolution.servers.iter().map(|server| server.route.clone()).collect();
        for left in &resolution.left_out {
            let text = left.problem.title.clone().unwrap_or_else(|| format!("{} isn't available in this session", left.server));
            let _ = self.emit(
                thread.id,
                None,
                EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, data: None, problem: Some(left.problem.clone()) },
            );
        }
        let project = self.inner.store.project_get(thread.project_id)?;
        let root = project.map(|project| PathBuf::from(project.path)).unwrap_or_else(|| PathBuf::from(&thread.cwd));
        let runtime = native.mcp();
        let binding = runtime.bind(Binding {
            thread_id: thread.id,
            thread_key: thread.id.to_string(),
            session: session_instance_id,
            project_id: Some(thread.project_id.to_string()),
            coordinator: thread.coordinator_project_id.is_some(),
            root,
            routes: resolution.servers.iter().map(|server| (server.route.clone(), server.clone())).collect(),
            revoked: tokio_util::sync::CancellationToken::new(),
            upstream_sessions: Mutex::default(),
            flattened: Mutex::default(),
            token: token.to_string(),
            peer: None,
        });
        Ok(Some(self.session_on_relay(native, thread, &binding, names, resolution.replaced.clone()).await))
    }

    /// The same in a box, whose relay asks the home machine: only the servers' names are known here.
    pub(super) async fn mcp_gateway_session_in_box(
        &self,
        thread: &Thread,
        session: Uuid,
        token: Option<&str>,
        servers: Vec<String>,
    ) -> Option<McpGatewaySession> {
        let native = self.inner.native_tools.as_ref()?;
        // instabox gives Codex and OpenCode the same program under this name. Beside Kybern's tools it would be there twice, and the
        // second one goes past the turns that agents take on the screen.
        let twice = crate::screen::display::driver().is_some().then(|| "computer-use".to_owned());
        let token = token.filter(|_| !servers.is_empty() || twice.is_some())?;
        let binding = native.mcp().bind(Binding {
            thread_id: thread.id,
            thread_key: thread.id.to_string(),
            session,
            project_id: Some(thread.project_id.to_string()),
            coordinator: false,
            root: PathBuf::from(&thread.cwd),
            routes: Default::default(),
            revoked: tokio_util::sync::CancellationToken::new(),
            upstream_sessions: Mutex::default(),
            flattened: Mutex::default(),
            token: token.to_string(),
            peer: None,
        });
        let replaced = servers.iter().cloned().chain(twice).collect();
        Some(self.session_on_relay(native, thread, &binding, servers, replaced).await)
    }

    /// `names` on this daemon's relay, as the thread's harness takes them.
    async fn session_on_relay(
        &self,
        native: &crate::native_tools_mcp::NativeToolsGateway,
        thread: &Thread,
        binding: &Binding,
        names: Vec<String>,
        replaced: Vec<String>,
    ) -> McpGatewaySession {
        let route = |name: String| {
            Some(kybern_drivers::McpGatewayRoute { url: native.relay_url(&name)?, name, authorization: binding.token.clone() })
        };
        let mut session = McpGatewaySession {
            routes: names.into_iter().filter_map(route).collect(),
            replaced,
            flattened_tools: Vec::new(),
            bridge_command: crate::askpass::find_cli(),
        };
        if takes_flattened_tools(thread.provider.kind) && !session.routes.is_empty() {
            let routes: Vec<client::Route> = session
                .routes
                .iter()
                .map(|route| client::Route { name: route.name.clone(), url: route.url.clone(), authorization: route.authorization.clone() })
                .collect();
            let (tools, map) = client::flattened_tools(&routes).await;
            *binding.flattened.lock().unwrap() = map;
            native.set_gateway_tools(binding.session, tools.clone());
            session.flattened_tools = tools;
        }
        session
    }

    /// The thread's sessions need Kybern to sign in to `server`: show a Sign in card, once while it is open.
    pub(crate) fn mcp_sign_in_card(&self, thread_id: ThreadId, server: &str) {
        let Some(native) = self.inner.native_tools.as_ref() else { return };
        let runtime = native.mcp();
        if runtime.card_open(thread_id, server).is_some() {
            return;
        }
        let url = match self.inner.settings.get().mcp_gateway.servers.get(server).map(|entry| &entry.transport) {
            Some(McpTransport::Http { url, .. }) => Some(url.clone()),
            _ => None,
        };
        let request = McpSignInRequest { id: Uuid::new_v4(), server: server.to_string(), machine_id: None, machine_name: None, url };
        runtime.remember_card(thread_id, server, request.id);
        // Kept in the store too, so a sign-in after a restart still settles the card.
        if let Err(error) = self.inner.store.meta_set(&card_key(thread_id, request.id), server) {
            tracing::warn!(target: "kybern::mcp", %error, "could not keep the Sign in card");
        }
        if let Err(error) = self.emit(thread_id, None, EventPayload::McpSignInRequested { request }) {
            tracing::warn!(target: "kybern::mcp", %error, "could not show a Sign in card");
        }
    }

    /// A Sign in card was signed in or dismissed.
    pub(crate) fn mcp_sign_in_resolved(&self, thread_id: ThreadId, request_id: Uuid, resolution: McpSignInResolution) {
        let _ = self.inner.store.meta_delete_prefix(&card_key(thread_id, request_id));
        if let Err(error) = self.emit(thread_id, None, EventPayload::McpSignInResolved { request_id, resolution }) {
            tracing::warn!(target: "kybern::mcp", %error, "could not settle a Sign in card");
        }
    }

    /// The Sign in cards still open when the daemon last stopped, back in the registry. Those whose server
    /// was removed since are dismissed; the caller settles those already signed in.
    pub(crate) fn mcp_load_cards(&self) -> Vec<(ThreadId, Uuid, String)> {
        let Some(native) = self.inner.native_tools.as_ref() else { return Vec::new() };
        let runtime = native.mcp();
        let configured = self.inner.settings.get().mcp_gateway.servers;
        let mut open = Vec::new();
        for (key, server) in self.inner.store.meta_list_prefix(CARD_PREFIX).unwrap_or_default() {
            let Some((thread, card)) = key[CARD_PREFIX.len()..].split_once('.') else { continue };
            let (Ok(thread), Ok(card)) = (thread.parse::<ThreadId>(), card.parse::<Uuid>()) else { continue };
            if !configured.contains_key(&server) {
                self.mcp_sign_in_resolved(thread, card, McpSignInResolution::Dismissed);
                continue;
            }
            // Two cards for one server in a thread: the older one goes.
            if let Some(older) = runtime.card_open(thread, &server) {
                runtime.forget_card(thread, older);
                self.mcp_sign_in_resolved(thread, older, McpSignInResolution::Dismissed);
            }
            runtime.remember_card(thread, &server, card);
            open.push((thread, card, server));
        }
        open
    }

    /// After a sign-in: the live session reconnects the server where its harness can (Claude, Codex).
    pub(crate) async fn mcp_reconnect(&self, thread_id: ThreadId, server: &str) {
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
        if let Some(live) = live
            && let Err(error) = live.session.mcp_reconnect(server).await
        {
            tracing::debug!(target: "kybern::mcp", %error, "the live session picks the server up when it next opens");
        }
    }

    /// Whether `name` is one of the gateway's flattened tools in this session.
    pub(crate) fn mcp_gateway_tool(&self, session_instance_id: Uuid, name: &str) -> bool {
        self.inner
            .native_tools
            .as_ref()
            .and_then(|native| native.mcp().binding(session_instance_id))
            .is_some_and(|binding| binding.flattened.lock().unwrap().contains_key(name))
    }

    /// Call one of the gateway's flattened tools through the relay. The server's `CallToolResult` as sent.
    pub(crate) async fn mcp_gateway_tool_call(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        name: &str,
        arguments: Value,
    ) -> Result<Value, String> {
        let native = self.inner.native_tools.as_ref().ok_or_else(|| "The MCP gateway isn't available.".to_string())?;
        let binding = native
            .mcp()
            .binding(session_instance_id)
            .filter(|binding| binding.thread_id == thread_id)
            .ok_or_else(|| "This session ended.".to_string())?;
        let (route, tool) =
            binding.flattened.lock().unwrap().get(name).cloned().ok_or_else(|| format!("{name} isn't available in this session."))?;
        let url = native.relay_url(&route).ok_or_else(|| "The MCP gateway isn't available.".to_string())?;
        let started = std::time::Instant::now();
        let result =
            client::call_tool(&client::Route { name: route.clone(), url, authorization: binding.token.clone() }, &tool, arguments).await;
        tracing::debug!(target: "kybern::mcp", server = %route, tool = %tool, ms = started.elapsed().as_millis() as u64, ok = result.is_ok(), "gateway tool call");
        result
    }
}
