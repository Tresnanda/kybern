//! Stdio MCP servers the daemon runs (design §7). The daemon is the server's only MCP client: it runs
//! `initialize` once, rewrites request ids, answers `roots/list` with the project folder, and serves each
//! session as an MCP server of its own through the relay.
//!
//! Step 1 keys every process by session ([`PoolKey::PerSession`]): one process per session. The
//! [`PoolKey::Shared`] key, the idle sweep and fanning notifications out to several sessions are step 3.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kybern_protocol::process::NoWindow;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// How long a server may take to answer `initialize`.
pub const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
/// The longest line read from a server (a large tool result).
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
/// How much of a server's stderr is kept for the problem shown on its card.
const STDERR_TAIL: usize = 2048;
/// The MCP version the daemon offers when it starts a server.
const PROTOCOL_VERSION: &str = "2025-06-18";

/// Which process serves a session.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PoolKey {
    /// One process for every session of a project (step 3 builds the sharing).
    #[allow(dead_code)]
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

/// Why a server isn't serving. The text is safe to show: it never holds env values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StdioError {
    pub detail: String,
}

impl std::fmt::Display for StdioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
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
    pending: Mutex<HashMap<i64, oneshot::Sender<Value>>>,
    next_id: AtomicI64,
    initialize: Mutex<Option<Value>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    exited: CancellationToken,
    last_used: Mutex<Instant>,
    /// Stops the process group when the process is dropped (SIGTERM, then a kill after the grace).
    _tree: kybern_drivers::process_tree::ProcessTree,
    _child: Mutex<Option<tokio::process::Child>>,
}

impl StdioProcess {
    async fn start(spec: &StdioSpec) -> Result<Arc<Self>, StdioError> {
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
            pending: Mutex::default(),
            next_id: AtomicI64::new(1),
            initialize: Mutex::new(None),
            stderr: Arc::default(),
            exited: CancellationToken::new(),
            last_used: Mutex::new(Instant::now()),
            _tree: kybern_drivers::process_tree::ProcessTree::new(pid),
            _child: Mutex::new(Some(child)),
        });
        let tail = process.stderr.clone();
        tokio::spawn(async move {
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
        let root = spec.root.clone();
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
                process.received(message, &root).await;
            }
            exited.cancel();
            if let Some(process) = weak.upgrade() {
                // Every waiting call fails now rather than at its timeout.
                process.pending.lock().unwrap().clear();
            }
        });
        Ok(process)
    }

    async fn received(&self, message: Value, root: &Path) {
        let id = message.get("id").cloned();
        let method = message.get("method").and_then(Value::as_str).map(str::to_string);
        match (id, method) {
            (Some(id), None) => {
                if let Some(id) = id.as_i64()
                    && let Some(waiting) = self.pending.lock().unwrap().remove(&id)
                {
                    let _ = waiting.send(message);
                }
            }
            (Some(id), Some(method)) => {
                // Requests from the server. Sampling and elicitation would need the session that asked, and
                // with one process per session there is just one, but no harness takes them through the relay yet.
                let reply = match method.as_str() {
                    "roots/list" => json!({ "jsonrpc": "2.0", "id": id, "result": {
                        "roots": [{ "uri": file_uri(root), "name": root.file_name().and_then(|name| name.to_str()).unwrap_or("project") }]
                    }}),
                    "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    _ => {
                        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Kybern doesn't pass this request on to the agent." } })
                    }
                };
                let _ = self.write(&reply).await;
            }
            // Notifications (`tools/list_changed`, progress, logs): a session that wants them reconnects. Fanning them out is step 3.
            _ => {}
        }
    }

    async fn write(&self, message: &Value) -> std::io::Result<()> {
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&line).await?;
        stdin.flush().await
    }

    fn failure(&self, what: &str) -> StdioError {
        let tail = String::from_utf8_lossy(&self.stderr.lock().unwrap()).trim().to_string();
        let detail = if tail.is_empty() { format!("{} {what}.", self.server) } else { format!("{} {what}: {tail}", self.server) };
        StdioError { detail }
    }

    /// Send a request and wait for its answer, a JSON-RPC response without its id. `None` when `cancel` fired.
    pub async fn request(&self, method: &str, params: Option<Value>, cancel: &CancellationToken) -> Result<Option<Value>, StdioError> {
        *self.last_used.lock().unwrap() = Instant::now();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, sender);
        let mut message = json!({ "jsonrpc": "2.0", "id": id, "method": method });
        if let Some(params) = params {
            message["params"] = params;
        }
        if self.write(&message).await.is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(self.failure("stopped"));
        }
        let answer = tokio::select! {
            answer = receiver => answer.map_err(|_| self.failure("stopped")),
            _ = self.exited.cancelled() => Err(self.failure("stopped")),
            _ = cancel.cancelled() => {
                self.pending.lock().unwrap().remove(&id);
                let _ = self.write(&json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": id } })).await;
                return Ok(None);
            }
        }?;
        let mut answer = answer;
        if let Some(object) = answer.as_object_mut() {
            object.remove("id");
        }
        Ok(Some(answer))
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), StdioError> {
        let mut message = json!({ "jsonrpc": "2.0", "method": method });
        if let Some(params) = params {
            message["params"] = params;
        }
        self.write(&message).await.map_err(|_| self.failure("stopped"))
    }

    /// The server's answer to the daemon's `initialize`.
    pub fn initialize_result(&self) -> Option<Value> {
        self.initialize.lock().unwrap().clone()
    }

    pub fn alive(&self) -> bool {
        !self.exited.is_cancelled()
    }

    async fn handshake(&self) -> Result<(), StdioError> {
        let params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "roots": { "listChanged": false } },
            "clientInfo": { "name": "kybern", "version": env!("CARGO_PKG_VERSION") },
        });
        let never = CancellationToken::new();
        let answer = tokio::time::timeout(STARTUP_TIMEOUT, self.request("initialize", Some(params), &never))
            .await
            .map_err(|_| self.failure("didn't answer within 10 seconds"))??
            .ok_or_else(|| self.failure("stopped"))?;
        let Some(result) = answer.get("result").cloned() else {
            return Err(self.failure("refused to start"));
        };
        *self.initialize.lock().unwrap() = Some(result);
        self.notify("notifications/initialized", None).await
    }
}

fn file_uri(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if text.starts_with('/') { format!("file://{text}") } else { format!("file:///{text}") }
}

struct Entry {
    process: Option<Arc<StdioProcess>>,
    /// Crashes since it last started cleanly: a second marks the server failed.
    crashes: u32,
    failed: Option<StdioError>,
}

/// The running stdio servers, by [`PoolKey`].
#[derive(Default)]
pub struct StdioPool {
    entries: tokio::sync::Mutex<HashMap<PoolKey, Entry>>,
    /// The last failure of each server, for its card.
    failures: Mutex<HashMap<String, StdioError>>,
}

impl StdioPool {
    /// The key for a session of `server` in step 1: always one process per session.
    pub fn key(server: &str, account: Option<&str>, session: Uuid) -> PoolKey {
        PoolKey::PerSession { server: server.to_string(), account: account.map(str::to_string), session }
    }

    /// The process for `key`, started when none runs. A process that exited is started again once; a
    /// second crash marks the server failed until the session ends.
    pub async fn get_or_start(&self, key: &PoolKey, spec: &StdioSpec) -> Result<Arc<StdioProcess>, StdioError> {
        let mut entries = self.entries.lock().await;
        let entry = entries.entry(key.clone()).or_insert(Entry { process: None, crashes: 0, failed: None });
        if let Some(failed) = &entry.failed {
            return Err(failed.clone());
        }
        if let Some(process) = entry.process.take() {
            if process.alive() {
                entry.process = Some(process.clone());
                return Ok(process);
            }
            entry.crashes += 1;
            if entry.crashes > 1 {
                let failed = process.failure("stopped twice");
                entry.failed = Some(failed.clone());
                self.failures.lock().unwrap().insert(spec.server.clone(), failed.clone());
                return Err(failed);
            }
        }
        let started = async {
            let process = StdioProcess::start(spec).await?;
            process.handshake().await?;
            Ok::<_, StdioError>(process)
        }
        .await;
        match started {
            Ok(process) => {
                entry.process = Some(process.clone());
                self.failures.lock().unwrap().remove(&spec.server);
                tracing::debug!(target: "kybern::mcp", server = %spec.server, "started an MCP server");
                Ok(process)
            }
            Err(error) => {
                entry.crashes += 1;
                if entry.crashes > 1 {
                    entry.failed = Some(error.clone());
                }
                self.failures.lock().unwrap().insert(spec.server.clone(), error.clone());
                Err(error)
            }
        }
    }

    /// Stop the processes that served `session` alone.
    pub async fn release_session(&self, session: Uuid) {
        let mut entries = self.entries.lock().await;
        entries.retain(|key, _| !matches!(key, PoolKey::PerSession { session: owner, .. } if *owner == session));
    }

    /// Stop every process of `server`, as after its settings changed or it was removed.
    pub async fn stop_server(&self, server: &str) {
        self.entries.lock().await.retain(|key, _| key.server() != server);
        self.failures.lock().unwrap().remove(server);
    }

    /// Whether a process of `server` runs now.
    pub async fn running(&self, server: &str) -> bool {
        self.entries
            .lock()
            .await
            .iter()
            .any(|(key, entry)| key.server() == server && entry.process.as_ref().is_some_and(|process| process.alive()))
    }

    /// The last failure of `server`, if its last start failed.
    pub fn failure(&self, server: &str) -> Option<StdioError> {
        self.failures.lock().unwrap().get(server).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_keys_are_stripped_but_the_users_own_stay() {
        for name in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "KYBERN_THREAD_ID", "CODEX_HOME", "claude_code_oauth_token"] {
            assert!(stripped(name), "{name}");
        }
        for name in ["PATH", "HOME", "AWS_PROFILE", "GITHUB_TOKEN", "NODE_OPTIONS"] {
            assert!(!stripped(name), "{name}");
        }
    }
}
