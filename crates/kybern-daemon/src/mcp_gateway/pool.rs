//! Stdio MCP servers the daemon runs (design §7). The daemon is the server's only MCP client: it runs
//! `initialize` once and serves each session as an MCP server of its own through the relay, with the
//! bookkeeping in [`super::mux`].
//!
//! A `Shared` server runs one process for a project's sessions ([`PoolKey::Shared`]); a `PerSession` one,
//! such as a browser server, one per session ([`PoolKey::PerSession`]). A process with no session attached
//! and no call for [`IDLE_STOP`] is stopped by the settle sweep ([`StdioPool::sweep_idle`]).
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kybern_protocol::McpProcessMode;
use kybern_protocol::process::NoWindow;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::mux::{Action, Mux, Outgoing};

/// How long a server may take to answer `initialize`.
pub const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
/// The same, the first time a server starts on this daemon: `npx -y`, `uvx` and the like install it first.
pub const FIRST_STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
/// A process with no session attached and no call for this long is stopped (D4).
pub const IDLE_STOP: Duration = Duration::from_secs(30 * 60);
/// How long a server gets to exit when it is stopped, before it is killed.
const EXIT_GRACE: Duration = Duration::from_secs(2);
/// How long a failure waits for the rest of a stopped server's stderr, for its card.
const STDERR_SETTLE: Duration = Duration::from_secs(1);
/// The longest line read from a server (a large tool result).
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
/// How much of a server's stderr is kept for the problem shown on its card.
const STDERR_TAIL: usize = 2048;
/// The MCP version the daemon offers when it starts a server.
const PROTOCOL_VERSION: &str = "2025-06-18";

/// Which process serves a session.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PoolKey {
    /// One process for every session of a project.
    Shared { server: String, account: Option<String>, root: PathBuf },
    /// One process for one session.
    PerSession { server: String, account: Option<String>, session: Uuid },
}

impl PoolKey {
    pub fn server(&self) -> &str {
        match self {
            Self::Shared { server, .. } | Self::PerSession { server, .. } => server,
        }
    }
}

/// What to start.
#[derive(Clone)]
pub struct StdioSpec {
    pub server: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// The configured env, secrets resolved. Added to a stripped copy of the daemon's environment.
    pub env: Vec<(String, String)>,
    /// `roots/list` answers with this folder.
    pub root: PathBuf,
}

impl std::fmt::Debug for StdioSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StdioSpec")
            .field("server", &self.server)
            .field("command", &self.command)
            .field("cwd", &self.cwd)
            .finish_non_exhaustive()
    }
}

/// Why a server isn't serving.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StdioError {
    pub server: String,
    /// It ran, then stopped (rather than failing to start).
    pub stopped: bool,
    /// What happened, with the tail of the server's stderr. Daemon-side only: the card shows it behind
    /// Show details, and it never reaches an agent, an event or a transcript (a server can print anything
    /// there, a token included).
    pub detail: String,
}

impl StdioError {
    /// The one sentence an agent gets.
    pub fn agent_message(&self) -> String {
        let what = if self.stopped { "stopped" } else { "failed to start" };
        format!("{} {what}. Open Settings → Tools in Kybern for details.", self.server)
    }
}

impl std::fmt::Display for StdioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.agent_message())
    }
}

/// Variables of Kybern itself and of the providers' API keys, which a server never gets (Synara).
fn stripped(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    [
        "KYBERN_",
        "ANTHROPIC_",
        "OPENAI_",
        "CLAUDE_CODE_",
        "CODEX_",
        "OPENROUTER_",
        "CURSOR_API",
        "GEMINI_API",
        "XAI_API",
        "GROQ_API",
        "MISTRAL_API",
        "DEEPSEEK_API",
    ]
    .iter()
    .any(|prefix| upper.starts_with(prefix))
        || matches!(upper.as_str(), "GOOGLE_API_KEY" | "CLAUDE_CONFIG_DIR" | "CODEX_HOME")
}

/// One running server.
pub struct StdioProcess {
    server: String,
    stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
    /// Its sessions, shared with the slot: they outlive a restart.
    mux: Arc<Mutex<Mux>>,
    initialize: Mutex<Option<Value>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    /// Ends when the server's stderr closes.
    stderr_closed: CancellationToken,
    exited: CancellationToken,
    /// Stops the process group when the process is dropped (SIGTERM, then a kill after the grace), or
    /// when it is stopped on purpose ([`StdioPool::shutdown`], [`StdioPool::sweep_idle`] take it).
    tree: Mutex<Option<kybern_drivers::process_tree::ProcessTree>>,
    _child: Mutex<Option<tokio::process::Child>>,
}

impl StdioProcess {
    async fn start(spec: &StdioSpec, mux: Arc<Mutex<Mux>>) -> Result<Arc<Self>, StdioError> {
        let mut command = tokio::process::Command::new(&spec.command).no_window();
        command.args(&spec.args).current_dir(&spec.cwd);
        command.env_clear();
        command.envs(std::env::vars().filter(|(name, _)| !stripped(name)));
        command.envs(spec.env.iter().map(|(name, value)| (name.as_str(), value.as_str())));
        command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        command.kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().map_err(|error| StdioError {
            server: spec.server.clone(),
            stopped: false,
            detail: if error.kind() == std::io::ErrorKind::NotFound {
                format!("{} isn't installed, or Kybern can't find it.", spec.command)
            } else {
                format!("{} didn't start: {error}", spec.command)
            },
        })?;
        let pid = child.id().unwrap_or_default();
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr_pipe = child.stderr.take().expect("piped stderr");
        let process = Arc::new(Self {
            server: spec.server.clone(),
            stdin: tokio::sync::Mutex::new(stdin),
            mux: mux.clone(),
            initialize: Mutex::new(None),
            stderr: Arc::default(),
            stderr_closed: CancellationToken::new(),
            exited: CancellationToken::new(),
            tree: Mutex::new(Some(kybern_drivers::process_tree::ProcessTree::new(pid))),
            _child: Mutex::new(Some(child)),
        });
        let tail = process.stderr.clone();
        let closed = process.stderr_closed.clone();
        tokio::spawn(async move {
            let _closed = closed.drop_guard();
            let mut pipe = stderr_pipe;
            let mut buffer = [0u8; 1024];
            while let Ok(read) = pipe.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                let mut tail = tail.lock().unwrap();
                tail.extend_from_slice(&buffer[..read]);
                let excess = tail.len().saturating_sub(STDERR_TAIL);
                tail.drain(..excess);
            }
        });
        let weak = Arc::downgrade(&process);
        let exited = process.exited.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout);
            let mut line = Vec::new();
            loop {
                line.clear();
                match (&mut lines).take(MAX_LINE_BYTES as u64).read_until(b'\n', &mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let Some(process) = weak.upgrade() else { break };
                let Ok(message) = serde_json::from_slice::<Value>(&line) else { continue };
                process.received(message).await;
            }
            // Every waiting call fails now rather than at its timeout, before a restart can begin.
            let mut mux = mux.lock().unwrap();
            mux.process_ended();
            exited.cancel();
        });
        Ok(process)
    }

    async fn received(&self, message: Value) {
        let actions = self.mux.lock().unwrap().received(message);
        for action in actions {
            match action {
                Action::ToServer(reply) => {
                    let _ = self.write(&reply).await;
                }
                Action::Deliver(out, message) => {
                    let _ = out.send(message);
                }
            }
        }
    }

    async fn write(&self, message: &Value) -> std::io::Result<()> {
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&line).await?;
        stdin.flush().await
    }

    async fn write_all(&self, messages: Vec<Value>) {
        for message in messages {
            let _ = self.write(&message).await;
        }
    }

    /// The failure as the card tells it, with the rest of the stderr of a server that stopped.
    async fn failure(&self, what: &str, stopped: bool) -> StdioError {
        let _ = tokio::time::timeout(STDERR_SETTLE, self.stderr_closed.cancelled()).await;
        let tail = String::from_utf8_lossy(&self.stderr.lock().unwrap()).trim().to_string();
        let detail = if tail.is_empty() { format!("{} {what}.", self.server) } else { format!("{} {what}: {tail}", self.server) };
        StdioError { server: self.server.clone(), stopped, detail }
    }

    /// The server's answer to the daemon's `initialize`.
    pub fn initialize_result(&self) -> Option<Value> {
        self.initialize.lock().unwrap().clone()
    }

    pub fn alive(&self) -> bool {
        !self.exited.is_cancelled()
    }

    #[cfg(all(test, unix))]
    fn pid(&self) -> Option<u32> {
        self.tree.lock().unwrap().as_ref().map(|tree| tree.pid())
    }

    async fn handshake(&self, within: Duration) -> Result<(), StdioError> {
        // Sampling and elicitation are offered so a server asks at all; each request goes to the session that
        // caused it, and is refused when that session didn't offer it (see `mux`).
        let params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "roots": { "listChanged": false }, "sampling": {}, "elicitation": {} },
            "clientInfo": { "name": "kybern", "version": env!("CARGO_PKG_VERSION") },
        });
        let (upstream, message, mut replies) = self.mux.lock().unwrap().daemon_request("initialize", Some(params));
        if self.write(&message).await.is_err() {
            self.mux.lock().unwrap().abandon(upstream);
            return Err(self.failure("didn't start", false).await);
        }
        let answer = match tokio::time::timeout(within, replies.recv()).await {
            Err(_) => {
                self.mux.lock().unwrap().abandon(upstream);
                return Err(self.failure(&format!("didn't answer within {} seconds", within.as_secs()), false).await);
            }
            Ok(None) => return Err(self.failure("didn't start", false).await),
            Ok(Some(answer)) => answer,
        };
        let Some(result) = answer.get("result").cloned() else {
            return Err(self.failure("refused to start", false).await);
        };
        *self.initialize.lock().unwrap() = Some(result);
        if self.write(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await.is_err() {
            return Err(self.failure("stopped", true).await);
        }
        Ok(())
    }
}

#[derive(Default)]
struct Entry {
    process: Option<Arc<StdioProcess>>,
    /// Crashes since it last started cleanly: a second marks the server failed.
    crashes: u32,
    failed: Option<StdioError>,
}

/// One key's place in the pool. Its own lock serializes starts of that key alone: a server that takes its
/// time to start never holds up another session's server, a session ending, or the cards.
struct Slot {
    starting: tokio::sync::Mutex<()>,
    entry: Mutex<Entry>,
    /// The sessions using this key's process, across restarts.
    mux: Arc<Mutex<Mux>>,
    /// The last call, or the last session leaving.
    last_used: Mutex<Instant>,
}

impl Slot {
    fn new(root: &Path) -> Self {
        Self {
            starting: tokio::sync::Mutex::new(()),
            entry: Mutex::default(),
            mux: Arc::new(Mutex::new(Mux::new(root))),
            last_used: Mutex::new(Instant::now()),
        }
    }

    fn touch(&self) {
        *self.last_used.lock().unwrap() = Instant::now();
    }

    fn current(&self) -> Option<Arc<StdioProcess>> {
        self.entry.lock().unwrap().process.clone().filter(|process| process.alive())
    }

    /// No session attached, nothing in flight, no start under way, and no call for [`IDLE_STOP`].
    fn idle(&self, now: Instant) -> bool {
        let quiet = {
            let mux = self.mux.lock().unwrap();
            mux.attached() == 0 && !mux.busy()
        };
        quiet && self.starting.try_lock().is_ok() && now.saturating_duration_since(*self.last_used.lock().unwrap()) >= IDLE_STOP
    }

    /// The process's tree, taken to be stopped on purpose.
    fn take_tree(&self) -> Option<kybern_drivers::process_tree::ProcessTree> {
        let process = self.entry.lock().unwrap().process.take()?;
        process.tree.lock().unwrap().take()
    }
}

/// A request a session has in flight. Dropped before its answer (the agent hung up, the route ended), it
/// cancels the request with the server. Either way the call counts as use.
pub struct InFlight {
    slot: Arc<Slot>,
    process: Arc<StdioProcess>,
    upstream: i64,
}

impl Drop for InFlight {
    fn drop(&mut self) {
        self.slot.touch();
        let Some(cancel) = self.slot.mux.lock().unwrap().abandon(self.upstream) else { return };
        let process = self.process.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { process.write(&cancel).await });
        }
    }
}

/// What a session's message gets back.
pub enum Answer {
    /// Nothing (a notification, or a session answering the server): 202.
    Accepted,
    /// The daemon's own answer, with the session's id.
    Message(Value),
    /// The server's: `first`, then, unless `first` is already the answer ([`super::mux::is_answer`]),
    /// the rest of the request's messages on `rest`, the answer last.
    Replies { first: Value, rest: mpsc::UnboundedReceiver<Value>, guard: InFlight },
    /// The agent hung up or the route ended first.
    Ended,
}

impl std::fmt::Debug for Answer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Accepted => f.write_str("Accepted"),
            Self::Message(message) => write!(f, "Message({message})"),
            Self::Replies { first, .. } => write!(f, "Replies({first}, ..)"),
            Self::Ended => f.write_str("Ended"),
        }
    }
}

/// The running stdio servers, by [`PoolKey`].
#[derive(Default)]
pub struct StdioPool {
    slots: Mutex<HashMap<PoolKey, Arc<Slot>>>,
    /// The last failure of each server, for its card.
    failures: Mutex<HashMap<String, StdioError>>,
    /// Servers that started on this daemon once: their next start has no install to wait for.
    started: Mutex<HashSet<String>>,
    /// The daemon is stopping: nothing starts any more.
    closed: std::sync::atomic::AtomicBool,
}

impl StdioPool {
    /// The process a session of `server` uses: the project's (`Shared`) or its own (`PerSession`).
    pub fn key(server: &str, account: Option<&str>, mode: McpProcessMode, root: &Path, session: Uuid) -> PoolKey {
        let (server, account) = (server.to_string(), account.map(str::to_string));
        match mode {
            McpProcessMode::Shared => PoolKey::Shared { server, account, root: root.to_path_buf() },
            McpProcessMode::PerSession => PoolKey::PerSession { server, account, session },
        }
    }

    fn existing(&self, key: &PoolKey) -> Option<Arc<Slot>> {
        self.slots.lock().unwrap().get(key).cloned()
    }

    /// The process for `key`, started when none runs.
    #[cfg(all(test, unix))]
    pub async fn get_or_start(&self, key: &PoolKey, spec: &StdioSpec) -> Result<Arc<StdioProcess>, StdioError> {
        self.start(key, spec).await.map(|(_, process)| process)
    }

    /// The slot and process for `key`, started when none runs. A process that exited is started again
    /// once; a second crash marks the server failed until the slot goes (its sessions leave and it idles
    /// out, or the server's settings change).
    async fn start(&self, key: &PoolKey, spec: &StdioSpec) -> Result<(Arc<Slot>, Arc<StdioProcess>), StdioError> {
        let closed = || StdioError { server: spec.server.clone(), stopped: true, detail: "Kybern is stopping.".into() };
        if self.closed.load(Ordering::SeqCst) {
            return Err(closed());
        }
        let slot = self.slots.lock().unwrap().entry(key.clone()).or_insert_with(|| Arc::new(Slot::new(&spec.root))).clone();
        let _starting = slot.starting.lock().await;
        let ended = {
            let mut entry = slot.entry.lock().unwrap();
            if let Some(failed) = &entry.failed {
                return Err(failed.clone());
            }
            match entry.process.take() {
                Some(process) if process.alive() => {
                    entry.process = Some(process.clone());
                    return Ok((slot.clone(), process));
                }
                ended => ended,
            }
        };
        if let Some(process) = ended {
            let failed = process.failure("stopped twice", true).await;
            let mut entry = slot.entry.lock().unwrap();
            entry.crashes += 1;
            if entry.crashes > 1 {
                entry.failed = Some(failed.clone());
                self.failures.lock().unwrap().insert(spec.server.clone(), failed.clone());
                tracing::info!(target: "kybern::mcp", server = %spec.server, "an MCP server stopped twice; marked failed");
                return Err(failed);
            }
            tracing::info!(target: "kybern::mcp", server = %spec.server, "an MCP server stopped; starting it again");
        }
        let within = if self.started.lock().unwrap().contains(&spec.server) { STARTUP_TIMEOUT } else { FIRST_STARTUP_TIMEOUT };
        let started = async {
            let process = StdioProcess::start(spec, slot.mux.clone()).await?;
            process.handshake(within).await?;
            Ok::<_, StdioError>(process)
        }
        .await;
        // Removed while it started (the session ended, the server changed): the process ends with this call.
        let current = self.slots.lock().unwrap().get(key).is_some_and(|held| Arc::ptr_eq(held, &slot));
        let mut entry = slot.entry.lock().unwrap();
        match started {
            Ok(_) if self.closed.load(Ordering::SeqCst) => Err(closed()),
            Ok(process) => {
                if current {
                    entry.process = Some(process.clone());
                }
                self.failures.lock().unwrap().remove(&spec.server);
                self.started.lock().unwrap().insert(spec.server.clone());
                tracing::debug!(target: "kybern::mcp", server = %spec.server, shared = matches!(key, PoolKey::Shared { .. }), "started an MCP server");
                Ok((slot.clone(), process))
            }
            Err(error) => {
                entry.crashes += 1;
                if entry.crashes > 1 {
                    entry.failed = Some(error.clone());
                }
                tracing::info!(target: "kybern::mcp", server = %spec.server, detail = %error.detail, "an MCP server failed");
                self.failures.lock().unwrap().insert(spec.server.clone(), error.clone());
                Err(error)
            }
        }
    }

    /// Serve one JSON-RPC message from `session`.
    pub async fn handle(
        &self,
        key: &PoolKey,
        spec: &StdioSpec,
        session: Uuid,
        message: Value,
        ended: &CancellationToken,
    ) -> Result<Answer, StdioError> {
        let id = message.get("id").filter(|id| !id.is_null()).cloned();
        let method = message.get("method").and_then(Value::as_str).map(str::to_string);
        let params = message.get("params").cloned();
        if let Some(method) = &method {
            let tool = params.as_ref().and_then(|params| params.get("name")).and_then(Value::as_str).filter(|_| method == "tools/call");
            tracing::debug!(target: "kybern::mcp", server = %spec.server, %method, tool, %session, "stdio call");
        }
        match (method.as_deref(), id) {
            // The session answers a request the server passed to it.
            (None, Some(_)) => {
                if let Some(slot) = self.existing(key) {
                    let forward = slot.mux.lock().unwrap().answer_from_client(session, message);
                    if let (Some(forward), Some(process)) = (forward, slot.current()) {
                        let _ = process.write(&forward).await;
                    }
                }
                Ok(Answer::Accepted)
            }
            (None, None) => {
                Ok(Answer::Message(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": "Invalid request" } })))
            }
            // The daemon told the server `initialized` itself, and answers `roots/list` with the project.
            (Some("notifications/initialized" | "notifications/roots/list_changed"), None) => Ok(Answer::Accepted),
            (Some("notifications/cancelled"), None) => {
                let request = params.as_ref().and_then(|params| params.get("requestId"));
                if let (Some(slot), Some(request)) = (self.existing(key), request) {
                    let cancel = slot.mux.lock().unwrap().cancel(session, request, params.as_ref().and_then(|params| params.get("reason")));
                    if let (Some(cancel), Some(process)) = (cancel, slot.current()) {
                        let _ = process.write(&cancel).await;
                    }
                }
                Ok(Answer::Accepted)
            }
            (Some(_), None) => {
                let (_, process) = self.start(key, spec).await?;
                let _ = process.write(&message).await;
                Ok(Answer::Accepted)
            }
            // The daemon serves each session as a 2025-06-18 server over the one connection it initialized:
            // a newer client's discovery is answered the way such a server answers it, and the client
            // falls back to `initialize` without waiting for the process to start.
            (Some("server/discover"), Some(id)) => {
                Ok(Answer::Message(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } })))
            }
            // `initialize` ran once against the server; each session gets its capabilities back.
            (Some("initialize"), Some(id)) => {
                let (slot, process) = self.start(key, spec).await?;
                let capabilities = params.as_ref().and_then(|params| params.get("capabilities")).cloned().unwrap_or_else(|| json!({}));
                slot.mux.lock().unwrap().attach(session, Some(capabilities));
                slot.touch();
                let result = process.initialize_result().unwrap_or_else(|| json!({}));
                Ok(Answer::Message(json!({ "jsonrpc": "2.0", "id": id, "result": result })))
            }
            (Some(method), Some(id)) => {
                let (slot, process) = self.start(key, spec).await?;
                slot.touch();
                let outgoing = slot.mux.lock().unwrap().request(session, id.clone(), method, params);
                let (upstream, message, mut replies) = match outgoing {
                    Outgoing::Answer(result) => return Ok(Answer::Message(json!({ "jsonrpc": "2.0", "id": id, "result": result }))),
                    Outgoing::Forward { upstream, message, replies } => (upstream, message, replies),
                };
                let guard = InFlight { slot, process: process.clone(), upstream };
                if process.write(&message).await.is_err() {
                    drop(guard);
                    return Err(process.failure("stopped", true).await);
                }
                tokio::select! {
                    first = replies.recv() => match first {
                        Some(first) => Ok(Answer::Replies { first, rest: replies, guard }),
                        None => {
                            drop(guard);
                            Err(process.failure("stopped", true).await)
                        }
                    },
                    _ = ended.cancelled() => Ok(Answer::Ended),
                }
            }
        }
    }

    /// The session's stream of messages not tied to one of its requests (an open GET).
    pub async fn open_stream(&self, key: &PoolKey, spec: &StdioSpec, session: Uuid) -> Result<mpsc::UnboundedReceiver<Value>, StdioError> {
        let (slot, _) = self.start(key, spec).await?;
        slot.touch();
        tracing::debug!(target: "kybern::mcp", server = %spec.server, %session, "opened a session stream");
        Ok(slot.mux.lock().unwrap().open_stream(session))
    }

    /// The session ended its MCP session with this server (a DELETE).
    pub async fn detach(&self, key: &PoolKey, session: Uuid) {
        let Some(slot) = self.existing(key) else { return };
        Self::leave(&slot, session).await;
    }

    async fn leave(slot: &Slot, session: Uuid) {
        let Some(sent) = slot.mux.lock().unwrap().detach(session) else { return };
        slot.touch();
        if let Some(process) = slot.current() {
            process.write_all(sent).await;
        }
    }

    /// The session ended: it leaves every shared process, and the processes that served it alone stop.
    pub async fn release_session(&self, session: Uuid) {
        let (removed, shared): (Vec<Arc<Slot>>, Vec<Arc<Slot>>) = {
            let mut slots = self.slots.lock().unwrap();
            let keys: Vec<PoolKey> = slots
                .keys()
                .filter(|key| matches!(key, PoolKey::PerSession { session: owner, .. } if *owner == session))
                .cloned()
                .collect();
            let removed = keys.iter().filter_map(|key| slots.remove(key)).collect();
            (removed, slots.values().cloned().collect())
        };
        for slot in shared {
            Self::leave(&slot, session).await;
        }
        drop(removed);
    }

    /// Stop every process idle for [`IDLE_STOP`]: SIGTERM, then a kill after a short grace. Run from the
    /// settle sweep.
    pub async fn sweep_idle(&self) {
        let now = Instant::now();
        let idle: Vec<(PoolKey, Arc<Slot>)> = {
            let mut slots = self.slots.lock().unwrap();
            let keys: Vec<PoolKey> = slots.iter().filter(|(_, slot)| slot.idle(now)).map(|(key, _)| key.clone()).collect();
            keys.into_iter().filter_map(|key| slots.remove(&key).map(|slot| (key, slot))).collect()
        };
        let trees: Vec<_> = idle
            .iter()
            .filter_map(|(key, slot)| {
                let tree = slot.take_tree()?;
                tracing::debug!(target: "kybern::mcp", server = %key.server(), "stopped an idle MCP server");
                Some(tree)
            })
            .collect();
        stop(trees).await;
    }

    /// Stop every process of `server`, as after its settings changed or it was removed.
    pub async fn stop_server(&self, server: &str) {
        let removed: Vec<Arc<Slot>> = {
            let mut slots = self.slots.lock().unwrap();
            let keys: Vec<PoolKey> = slots.keys().filter(|key| key.server() == server).cloned().collect();
            keys.iter().filter_map(|key| slots.remove(key)).collect()
        };
        drop(removed);
        self.failures.lock().unwrap().remove(server);
    }

    /// Whether a process of `server` runs now. A server still starting doesn't count yet.
    pub async fn running(&self, server: &str) -> bool {
        self.slots
            .lock()
            .unwrap()
            .iter()
            .any(|(key, slot)| key.server() == server && slot.entry.lock().unwrap().process.as_ref().is_some_and(|process| process.alive()))
    }

    /// The last failure of `server`, if its last start failed.
    pub fn failure(&self, server: &str) -> Option<StdioError> {
        self.failures.lock().unwrap().get(server).cloned()
    }

    /// The daemon is exiting: nothing starts any more, and every server is asked to exit and killed after
    /// a short grace, rather than left to notice its closed stdin.
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let slots: Vec<Arc<Slot>> = self.slots.lock().unwrap().drain().map(|(_, slot)| slot).collect();
        stop(slots.iter().filter_map(|slot| slot.take_tree()).collect()).await;
    }

    /// How many processes of `server` run now.
    #[cfg(all(test, unix))]
    pub fn processes(&self, server: &str) -> usize {
        self.slots.lock().unwrap().iter().filter(|(key, slot)| key.server() == server && slot.current().is_some()).count()
    }

    #[cfg(all(test, unix))]
    fn is_starting(&self, key: &PoolKey) -> bool {
        self.slots.lock().unwrap().get(key).is_some_and(|slot| slot.starting.try_lock().is_err())
    }
}

/// SIGTERM, then a kill after [`EXIT_GRACE`], for each tree at once.
async fn stop(trees: Vec<kybern_drivers::process_tree::ProcessTree>) {
    let stops = trees.into_iter().map(|tree| tokio::task::spawn_blocking(move || tree.stop_blocking(EXIT_GRACE)));
    let _ = futures::future::join_all(stops).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::mcp_gateway::mux::is_answer;

    #[test]
    fn provider_keys_are_stripped_but_the_users_own_stay() {
        for name in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "KYBERN_THREAD_ID", "CODEX_HOME", "claude_code_oauth_token"] {
            assert!(stripped(name), "{name}");
        }
        for name in ["PATH", "HOME", "AWS_PROFILE", "GITHUB_TOKEN", "NODE_OPTIONS"] {
            assert!(!stripped(name), "{name}");
        }
    }

    #[test]
    fn the_mode_picks_the_key() {
        let (root, a, b) = (Path::new("/p"), Uuid::new_v4(), Uuid::new_v4());
        assert_eq!(
            StdioPool::key("memory", None, McpProcessMode::Shared, root, a),
            StdioPool::key("memory", None, McpProcessMode::Shared, root, b)
        );
        assert_ne!(
            StdioPool::key("memory", None, McpProcessMode::Shared, root, a),
            StdioPool::key("memory", None, McpProcessMode::Shared, Path::new("/q"), a),
            "another project has its own"
        );
        assert_ne!(
            StdioPool::key("memory", None, McpProcessMode::Shared, root, a),
            StdioPool::key("memory", Some("work"), McpProcessMode::Shared, root, a),
            "another account has its own"
        );
        assert_ne!(
            StdioPool::key("browser", None, McpProcessMode::PerSession, root, a),
            StdioPool::key("browser", None, McpProcessMode::PerSession, root, b)
        );
    }

    #[cfg(unix)]
    fn shell(server: &str, script: &str) -> StdioSpec {
        StdioSpec {
            server: server.into(),
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: std::env::temp_dir(),
            env: vec![],
            root: std::env::temp_dir(),
        }
    }

    #[cfg(unix)]
    fn per_session(server: &str, session: Uuid) -> PoolKey {
        StdioPool::key(server, None, McpProcessMode::PerSession, &std::env::temp_dir(), session)
    }

    #[cfg(unix)]
    fn shared(server: &str) -> PoolKey {
        StdioPool::key(server, None, McpProcessMode::Shared, &std::env::temp_dir(), Uuid::nil())
    }

    /// Answers `initialize` (the daemon's first request, id 1), then reads until stdin closes.
    #[cfg(unix)]
    const QUICK: &str = r#"read line; printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}'; cat >/dev/null"#;

    /// A small MCP server: answers every request with the id it saw. `poke` first announces a tool list
    /// change; `ask` asks the client (elicitation) and answers with what it got back; `die` exits.
    #[cfg(unix)]
    const ECHO: &str = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"die"'*) exit 1 ;;
    *'"method":"poke"'*) printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}' ;;
    *'"method":"ask"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":"s1","method":"elicitation/create","params":{"message":"Which?"}}'
      IFS= read -r answer
      printf '{"jsonrpc":"2.0","id":%s,"result":{"answer":%s}}\n' "$id" "$answer"
      continue ;;
  esac
  [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"seen":%s}}\n' "$id" "$id"
done"#;

    #[cfg(unix)]
    fn call(id: i64, method: &str) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": {} })
    }

    /// Serve `message` and return the answer, after anything that came before it.
    #[cfg(unix)]
    async fn answer(pool: &StdioPool, key: &PoolKey, spec: &StdioSpec, session: Uuid, message: Value) -> (Vec<Value>, Value) {
        match pool.handle(key, spec, session, message, &CancellationToken::new()).await.unwrap() {
            Answer::Message(message) => (vec![], message),
            Answer::Replies { first, mut rest, guard } => {
                let mut before = vec![];
                let mut next = first;
                while !is_answer(&next) {
                    before.push(next);
                    next = rest.recv().await.unwrap();
                }
                drop(guard);
                (before, next)
            }
            other => panic!("{other:?}"),
        }
    }

    #[cfg(unix)]
    async fn initialize(pool: &StdioPool, key: &PoolKey, spec: &StdioSpec, session: Uuid, capabilities: Value) {
        let message = json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": { "capabilities": capabilities } });
        let (_, answer) = answer(pool, key, spec, session, message).await;
        assert!(answer["result"].is_object(), "{answer}");
    }

    /// Two sessions of a project share one process, choose the same request id, and each gets its own answer.
    #[cfg(unix)]
    #[tokio::test]
    async fn sessions_of_a_project_share_one_process_and_get_their_own_answers() {
        let pool = StdioPool::default();
        let (key, spec) = (shared("echo"), shell("echo", ECHO));
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        initialize(&pool, &key, &spec, a, json!({})).await;
        initialize(&pool, &key, &spec, b, json!({})).await;
        let (_, answer_a) = answer(&pool, &key, &spec, a, call(1, "tools/list")).await;
        let (_, answer_b) = answer(&pool, &key, &spec, b, call(1, "tools/list")).await;
        assert_eq!((answer_a["id"].clone(), answer_b["id"].clone()), (json!(1), json!(1)));
        assert_ne!(answer_a["result"]["seen"], answer_b["result"]["seen"], "the server saw two requests");
        let process = pool.get_or_start(&key, &spec).await.unwrap();
        assert_eq!(pool.slots.lock().unwrap().len(), 1, "one process");
        assert!(process.alive());
        // A browser server (one per session) starts one for each.
        let (one, two) = (per_session("browser", a), per_session("browser", b));
        let first = pool.get_or_start(&one, &shell("browser", QUICK)).await.unwrap();
        let second = pool.get_or_start(&two, &shell("browser", QUICK)).await.unwrap();
        assert_ne!(first.pid(), second.pid());
        pool.release_session(a).await;
        assert!(!pool.slots.lock().unwrap().contains_key(&one), "a's own process goes with it");
        assert!(pool.slots.lock().unwrap().contains_key(&two));
        assert!(process.alive(), "b still uses the shared one");
        pool.shutdown().await;
    }

    /// A newer client's discovery is answered at once, without starting (or waiting for) the server.
    #[cfg(unix)]
    #[tokio::test]
    async fn discovery_is_answered_without_starting_the_server() {
        let pool = StdioPool::default();
        let (key, spec) = (shared("never"), shell("never", "exit 1"));
        let message = json!({ "jsonrpc": "2.0", "id": 1, "method": "server/discover" });
        let Answer::Message(answer) = pool.handle(&key, &spec, Uuid::new_v4(), message, &CancellationToken::new()).await.unwrap() else {
            panic!("the daemon answers")
        };
        assert_eq!(answer["error"]["code"], -32601);
        assert!(pool.slots.lock().unwrap().is_empty());
    }

    /// `tools/list_changed` reaches every session using the process, on its stream.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_list_change_reaches_every_session() {
        let pool = StdioPool::default();
        let (key, spec) = (shared("echo"), shell("echo", ECHO));
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        initialize(&pool, &key, &spec, a, json!({})).await;
        initialize(&pool, &key, &spec, b, json!({})).await;
        let mut stream_a = pool.open_stream(&key, &spec, a).await.unwrap();
        let mut stream_b = pool.open_stream(&key, &spec, b).await.unwrap();
        let (before, _) = answer(&pool, &key, &spec, a, call(5, "poke")).await;
        assert!(before.is_empty(), "not tied to the request");
        assert_eq!(stream_a.recv().await.unwrap()["method"], "notifications/tools/list_changed");
        assert_eq!(stream_b.recv().await.unwrap()["method"], "notifications/tools/list_changed");
        pool.shutdown().await;
    }

    /// The server asks the client mid-call: only the session whose call it is sees the request, on that
    /// call's stream, and its answer reaches the server.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_elicitation_reaches_only_the_session_that_caused_it() {
        let pool = Arc::new(StdioPool::default());
        let (key, spec) = (shared("echo"), shell("echo", ECHO));
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        initialize(&pool, &key, &spec, a, json!({ "elicitation": {} })).await;
        initialize(&pool, &key, &spec, b, json!({ "elicitation": {} })).await;
        let mut stream_b = pool.open_stream(&key, &spec, b).await.unwrap();
        let Answer::Replies { first, mut rest, guard } =
            pool.handle(&key, &spec, a, call(9, "ask"), &CancellationToken::new()).await.unwrap()
        else {
            panic!("the server answers")
        };
        assert_eq!(first["method"], "elicitation/create");
        let reply = json!({ "jsonrpc": "2.0", "id": first["id"], "result": { "action": "accept" } });
        // b can't answer what a was asked.
        assert!(matches!(pool.handle(&key, &spec, b, reply.clone(), &CancellationToken::new()).await.unwrap(), Answer::Accepted));
        assert!(matches!(pool.handle(&key, &spec, a, reply, &CancellationToken::new()).await.unwrap(), Answer::Accepted));
        let answer = rest.recv().await.unwrap();
        assert_eq!(answer["id"], 9);
        assert_eq!(answer["result"]["answer"]["result"]["action"], "accept");
        drop(guard);
        assert!(stream_b.try_recv().is_err(), "b heard nothing");
        pool.shutdown().await;
    }

    /// A process that crashes starts once more; a second crash marks the server failed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_crash_restarts_once_and_a_second_marks_it_failed() {
        let pool = StdioPool::default();
        let (key, spec) = (shared("echo"), shell("echo", ECHO));
        let session = Uuid::new_v4();
        initialize(&pool, &key, &spec, session, json!({})).await;
        let first = pool.get_or_start(&key, &spec).await.unwrap().pid();
        let died = pool.handle(&key, &spec, session, call(1, "die"), &CancellationToken::new()).await;
        assert!(died.err().is_some_and(|error| error.stopped));
        let (_, answer) = answer(&pool, &key, &spec, session, call(2, "tools/list")).await;
        assert_eq!(answer["id"], 2, "started again");
        assert_ne!(pool.get_or_start(&key, &spec).await.unwrap().pid(), first);
        assert!(pool.handle(&key, &spec, session, call(3, "die"), &CancellationToken::new()).await.is_err());
        let failed = pool.handle(&key, &spec, session, call(4, "tools/list"), &CancellationToken::new()).await.err().unwrap();
        assert!(failed.detail.contains("stopped twice"), "{failed:?}");
        assert!(pool.failure("echo").is_some());
        pool.shutdown().await;
    }

    /// A shared process stops after 30 minutes with no session and no call, not while a session is attached.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_idle_sweep_stops_a_process_nobody_uses() {
        let pool = StdioPool::default();
        let (key, spec) = (shared("echo"), shell("echo", ECHO));
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        initialize(&pool, &key, &spec, a, json!({})).await;
        initialize(&pool, &key, &spec, b, json!({})).await;
        let process = pool.get_or_start(&key, &spec).await.unwrap();
        tokio::time::pause();
        tokio::time::advance(IDLE_STOP * 2).await;
        pool.sweep_idle().await;
        assert!(pool.running("echo").await, "sessions are attached");
        pool.release_session(a).await;
        pool.release_session(b).await;
        tokio::time::advance(IDLE_STOP - Duration::from_secs(1)).await;
        pool.sweep_idle().await;
        assert!(pool.running("echo").await, "not idle long enough");
        tokio::time::advance(Duration::from_secs(1)).await;
        pool.sweep_idle().await;
        assert!(!pool.running("echo").await);
        process.exited.cancelled().await;
    }

    /// One server taking its time to start (an `npx -y` install) holds up only its own key: another
    /// session's server starts, the cards read the pool, and a session ends while it waits.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_slow_start_never_holds_up_other_servers() {
        let pool = Arc::new(StdioPool::default());
        let slow = per_session("slow", Uuid::new_v4());
        let starting = {
            let (pool, slow) = (pool.clone(), slow.clone());
            tokio::spawn(async move { pool.get_or_start(&slow, &shell("slow", "cat >/dev/null")).await.map(|_| ()) })
        };
        while !pool.is_starting(&slow) {
            tokio::task::yield_now().await;
        }
        let session = Uuid::new_v4();
        let quick = per_session("quick", session);
        let bound = Duration::from_secs(20);
        let process = tokio::time::timeout(bound, pool.get_or_start(&quick, &shell("quick", QUICK))).await.unwrap().unwrap();
        assert!(process.initialize_result().is_some());
        assert!(tokio::time::timeout(bound, pool.running("quick")).await.unwrap());
        assert!(!tokio::time::timeout(bound, pool.running("slow")).await.unwrap(), "a server still starting isn't running");
        tokio::time::timeout(bound, pool.release_session(session)).await.unwrap();
        assert!(!pool.running("quick").await);
        assert!(pool.is_starting(&slow), "the slow start is still waiting on its own");
        tokio::time::timeout(bound, pool.stop_server("slow")).await.unwrap();
        starting.abort();
    }

    /// A server's stderr reaches the card's details, never the agent's sentence.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_start_keeps_its_stderr_in_the_daemon() {
        let pool = StdioPool::default();
        let key = per_session("leaky", Uuid::new_v4());
        let error = pool.get_or_start(&key, &shell("leaky", "echo 'token=ghp_SECRET' >&2; exit 3")).await.err().unwrap();
        assert!(error.detail.contains("ghp_SECRET"), "{error:?}");
        assert!(!error.agent_message().contains("ghp_SECRET") && !error.to_string().contains("ghp_SECRET"));
        assert_eq!(error.agent_message(), "leaky failed to start. Open Settings → Tools in Kybern for details.");
        assert_eq!(pool.failure("leaky").unwrap().detail, error.detail);
    }

    /// The daemon exiting stops its servers itself and starts no new ones.
    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_stops_every_server_and_starts_none() {
        let pool = StdioPool::default();
        let key = per_session("quick", Uuid::new_v4());
        // Ignores SIGTERM, so only the kill after the grace stops it.
        let stubborn = format!("trap '' TERM; {QUICK}");
        let process = pool.get_or_start(&key, &shell("quick", &stubborn)).await.unwrap();
        pool.shutdown().await;
        tokio::time::timeout(Duration::from_secs(10), process.exited.cancelled()).await.unwrap();
        assert!(pool.get_or_start(&key, &shell("quick", QUICK)).await.is_err());
    }
}
