//! Grok Build driver: ACP over stdio (`grok agent stdio`), on `grok` 2.
//!
//! Cursor became Grok Build on 2026-11-30, and the old `grok` and Cursor's `agent` command lines became one
//! `grok` 2 (https://docs.grok.com/build/whats-new). Kybern's Cursor and Grok Build are this one agent. A
//! conversation Kybern had with Cursor's SDK (`cursor-sdk:` ids) can't be opened by `grok` 2, so it goes on
//! with the SDK while that still works (`cursor.rs`), and is handed over to a new `grok` session after that.
//!
//! A flavor of the shared ACP client (`crate::acp`), which owns the session; this file holds what is Grok's own.
//!
//! Seen from a real `grok` 2.0.31, signed out, with a local model server configured in `config.toml`:
//! - `--permission-mode <default|acceptEdits|auto|dontAsk|bypassPermissions|plan>` and
//!   `--no-auto-update` are top-level options; `--always-approve` belongs to `agent`.
//! - `initialize`'s `_meta.modelState` lists the models with `totalContextTokens` and `supportsReasoningEffort`
//!   (only "Auto" while signed out); `session/set_config_option` sets `model` and `reasoning_effort`.
//! - `session/new` while signed out fails with `-32000 Authentication required`.
//! - `_x.ai/interject` puts text into the running prompt.
//! - `turn_completed` and `prompt_complete` arrive just before the prompt's answer, which has the usage.
//! - A backgrounded command sends `_x.ai/task_backgrounded` and `_x.ai/task_completed`; then Grok replies by
//!   itself, under the prompt id `task-completed-…`, and ends that with `turn_completed` too.
//! - A subagent's conversation comes as `session/update`s of its own session id, between
//!   `subagent_spawned` and `subagent_finished`.
//!
//! The question and plan requests follow T3 Code's former Grok provider (`packages/provider-grok`), not a
//! recorded session; they are marked "(T3 Code)" where they are used.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    ContentBlock, InitializeResponse, Meta, PermissionOption, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption,
    SessionModeState, SessionNotification, ToolCall as AcpToolCall, ToolCallUpdateFields, ToolKind,
};
use async_trait::async_trait;
use kybern_protocol::process::NoWindow;
use kybern_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use kybern_protocol::*;
use serde_json::{Map, Value, json};
use tokio::process::Command;

use crate::acp::{self, AcpFlavor, Ask, ExtensionAsk, Startup, ToolIdentity, rejects_arguments, stderr_text};
use crate::binary::{parse_semver, resolve, version_of};
use crate::cursor::SDK_SESSION_PREFIX;
use crate::{
    AgentDriver, DriverError, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, ProbeContext, Result, SessionConfig, SpawnedSession,
};

/// The major version of the command line that is both the old `grok` and Cursor's `agent`.
const MAJOR: u64 = 2;

/// Whether `grok --version` names a version Kybern runs. Cursor's own command line numbered its versions by
/// date (`2026.10.20-…`), which is not a newer `grok`.
pub fn runs(version: &str) -> bool {
    parse_semver(version).is_some_and(|(major, ..)| (MAJOR..1000).contains(&major))
}

/// Keeps every short-lived `grok` (`--version`, `whoami`, `usage`) from starting Grok's updater.
/// Sessions also pass `--no-auto-update`.
pub const DISABLE_AUTOUPDATER: (&str, &str) = ("GROK_DISABLE_AUTOUPDATER", "1");

/// Where `grok` 2 reads a Cursor key and a `grok_…` key.
pub const ACCOUNT_KEY: &str = "CURSOR_API_KEY";
/// Where it reads an xAI developer key (`xai-…`).
pub const XAI_KEY: &str = "XAI_API_KEY";

/// The variable a key belongs in. `grok` 2 takes a Cursor key and a `grok_…` key in `CURSOR_API_KEY`, and an
/// xAI developer key only in `XAI_API_KEY`; people paste any of them in one field.
pub fn key_variable(key: &str) -> &'static str {
    if key.trim_start().starts_with("xai-") { XAI_KEY } else { ACCOUNT_KEY }
}

/// `grok`'s environment for an account: each key in the variable it belongs in, `GROK_HOME` with its `~`
/// expanded, and the updater off. `None` removes a variable (an account that uses its own login sets a key
/// empty so that the machine's isn't used). An account without a login or key of its own in `grok` uses the
/// sign-in Kybern made for Cursor's SDK, which is an API key.
pub fn environment(env: &BTreeMap<String, String>) -> Vec<(String, Option<String>)> {
    let mut out: BTreeMap<String, Option<String>> = env.iter().map(|(key, value)| (key.clone(), Some(value.clone()))).collect();
    let mut keys = Vec::new();
    for name in [ACCOUNT_KEY, XAI_KEY] {
        if let Some(value) = env.get(name) {
            out.insert(name.into(), None);
            if !value.trim().is_empty() {
                keys.push(value.trim().to_owned());
            }
        }
    }
    let own_key =
        !keys.is_empty() || [ACCOUNT_KEY, XAI_KEY].iter().any(|name| !env.contains_key(*name) && std::env::var_os(name).is_some());
    for key in keys {
        out.insert(key_variable(&key).into(), Some(key));
    }
    let home = env.get("HOME").map(PathBuf::from).or_else(crate::binary::user_home);
    let configured = env.get("GROK_HOME").cloned().or_else(|| std::env::var("GROK_HOME").ok());
    if let Some(grok_home) = crate::binary::grok_home_override(home.as_deref(), configured.as_deref()) {
        out.insert("GROK_HOME".into(), Some(grok_home.display().to_string()));
    }
    let signed_in = crate::binary::grok_home(home.as_deref(), configured.as_deref()).is_some_and(|home| home.join("auth.json").is_file());
    if !own_key
        && !signed_in
        && let Some(key) = crate::cursor::usage::saved_key(env)
    {
        out.insert(ACCOUNT_KEY.into(), Some(key));
    }
    out.insert(DISABLE_AUTOUPDATER.0.into(), Some(DISABLE_AUTOUPDATER.1.into()));
    out.into_iter().collect()
}

/// Give `command` [`environment`].
pub(crate) fn apply_environment(command: &mut Command, env: &BTreeMap<String, String>) {
    for (key, value) in environment(env) {
        match value {
            Some(value) => command.env(key, value),
            None => command.env_remove(key),
        };
    }
}

/// [`environment`] for a terminal or a child that can only be given variables, not have them removed. `grok`
/// reads an empty key as none.
pub fn process_environment(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    environment(env).into_iter().map(|(key, value)| (key, value.unwrap_or_default())).collect()
}

/// [`process_environment`] to sign in or out with: a key in the environment would stand in for the login.
pub fn login_environment(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = process_environment(env);
    for key in [ACCOUNT_KEY, XAI_KEY] {
        env.insert(key.into(), String::new());
    }
    env
}

/// The account's plan usage: `grok`'s own answer for a `grok login`, and Cursor's dashboard service for a key,
/// which `grok usage` doesn't take.
pub async fn read_account_usage(binary: Option<&PathBuf>, env: &BTreeMap<String, String>) -> Option<(Vec<UsageLimit>, Option<String>)> {
    let env = process_environment(env);
    if env.get(ACCOUNT_KEY).is_some_and(|key| !key.is_empty()) {
        return crate::cursor::usage::read_account_usage(&env).await.map(|usage| (usage.limits, usage.plan));
    }
    let mut command = Command::new(resolve(ProviderKind::Cursor, binary).ok()?).no_window();
    command.args(["usage", "--json"]).envs(&env).stdin(std::process::Stdio::null());
    let output = tokio::time::timeout(Duration::from_secs(15), crate::process_tree::output(&mut command)).await.ok()?.ok()?;
    parse_usage(&serde_json::from_slice(&output.stdout).ok()?)
}

/// `grok usage --json`: `{"status": "ok", "plan": "Pro", "period": "weekly", "usedPercent": 42.5, "resetsAt": "…"}`.
fn parse_usage(usage: &Value) -> Option<(Vec<UsageLimit>, Option<String>)> {
    let used = usage["usedPercent"].as_f64().filter(|used| used.is_finite())?;
    let (name, window_minutes) = match usage["period"].as_str() {
        Some("weekly") => ("Weekly", Some(7 * 24 * 60)),
        Some("monthly") => ("Monthly", Some(30 * 24 * 60)),
        _ => ("Included usage", None),
    };
    let resets_at = usage["resetsAt"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()).map(|at| at.timestamp());
    let limit = UsageLimit { name: name.into(), used_percent: used.clamp(0.0, 100.0), window_minutes, resets_at };
    Some((vec![limit], usage["plan"].as_str().map(str::to_owned)))
}

/// JSON-RPC error code Grok uses for a usage limit (T3 Code, `xAiRateLimitedErrorCode`).
const RATE_LIMITED: i32 = -32003;

/// Grok's only session-scoped "allow always" option; its other allow-always options save a grant
/// for the whole project (T3 Code, `grokApprovalOptions`).
const ALLOW_EDITS_SESSION: &str = "allow-edits-session";

pub struct GrokDriver;

impl GrokDriver {
    async fn probe_inner(&self, context: &ProbeContext) -> ProviderStatus {
        let kind = self.kind();
        let mut status = ProviderStatus {
            kind,
            display_name: kind.display_name().into(),
            available: false,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            // Supervised and Accept edits launch Grok with `--permission-mode default` and answer its
            // `session/request_permission` (Kybern accepts workspace edits itself in Accept edits); Auto
            // is Grok's own classifier, which asks only for what it refuses; Full access is `--always-approve`.
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![],
            instances: vec!["default".into()],
        };
        let bin = match resolve(kind, context.binary.as_ref()) {
            Ok(b) => b,
            Err(_) => {
                status.unavailable_reason = Some(install_hint().into());
                return status;
            }
        };
        status.binary_path = Some(bin.display().to_string());
        let Some(version) = version_of(&bin, &["--version"]).await else {
            status.unavailable_reason = Some("Grok Build didn’t start. Install it again, then refresh.".into());
            return status;
        };
        status.available = runs(&version);
        if status.available {
            // The list needs a sign-in; without one Grok offers its own default alone.
            if let Ok(init) = crate::sessions::grok_initialize(context).await {
                status.models = models(&init["_meta"]["modelState"]);
            }
            for effort in status.models.iter().flat_map(|model| &model.efforts) {
                if !status.supported_efforts.contains(effort) {
                    status.supported_efforts.push(effort.clone());
                }
            }
        } else {
            status.unavailable_reason = Some(update_hint(&version));
        }
        status.version = Some(version);
        status
    }
}

/// What to do when Grok Build is not installed.
fn install_hint() -> &'static str {
    "Grok Build isn’t installed on this machine."
}

/// What to do about a `grok` 1, or the command line Cursor had before it became Grok Build.
fn update_hint(version: &str) -> String {
    match parse_semver(version) {
        Some((major, ..)) if major >= 1000 => "Cursor is now Grok Build. Update it to version 2.".into(),
        _ => "Kybern needs Grok Build 2. Update it to continue.".into(),
    }
}

/// The efforts `grok` 2 offers for a model that says it takes one without listing them.
const EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];

/// The models in `initialize`'s `_meta.modelState` (and `session/new`'s `models`).
fn models(state: &Value) -> Vec<ProviderModel> {
    let current = state["currentModelId"].as_str();
    state["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["modelId"].as_str().filter(|id| !id.is_empty())?;
            let meta = &model["_meta"];
            let listed: Vec<String> = meta["reasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|effort| ["value", "id", "effort"].iter().find_map(|key| effort[*key].as_str()).or_else(|| effort.as_str()))
                .map(str::to_owned)
                .collect();
            let efforts = match (listed.is_empty(), meta["supportsReasoningEffort"].as_bool()) {
                (false, _) => listed,
                (true, Some(true)) => EFFORTS.map(str::to_owned).to_vec(),
                (true, _) => vec![],
            };
            Some(ProviderModel {
                id: id.to_owned(),
                display_name: model["name"].as_str().filter(|name| !name.is_empty()).unwrap_or(id).to_owned(),
                resolved_id: None,
                description: model["description"].as_str().filter(|text| !text.is_empty()).map(str::to_owned),
                provider: None,
                default_effort: meta["reasoningEffort"].as_str().filter(|effort| efforts.iter().any(|e| e == effort)).map(str::to_owned),
                efforts,
                is_default: current == Some(id),
                parameters: vec![],
                variants: vec![],
            })
        })
        .collect()
}

/// The model and effort in a `cursor-model:<base64url JSON>` selection, which Kybern stored while this agent
/// ran on Cursor's SDK. Its context size and fast mode have no counterpart in `grok`.
fn stored_selection(model: &str) -> Option<(String, Option<String>)> {
    use base64::Engine;
    let encoded = model.strip_prefix("cursor-model:")?;
    let selection: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded).ok()?).ok()?;
    let id = selection["id"].as_str().filter(|id| !id.is_empty())?;
    let effort = selection["params"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|param| matches!(param["id"].as_str(), Some("effort" | "reasoning" | "reasoning_effort" | "thinking")))
        .and_then(|param| param["value"].as_str())
        .map(str::to_owned);
    Some((id.to_owned(), effort))
}

/// A session Kybern opened with Cursor's SDK.
fn is_sdk_session(id: &str) -> bool {
    id.starts_with(SDK_SESSION_PREFIX)
}

#[async_trait]
impl AgentDriver for GrokDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Cursor
    }

    fn supports_fork(&self) -> bool {
        false
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        self.probe_inner(&ProbeContext { binary: binary.cloned(), ..ProbeContext::default() }).await
    }

    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe_inner(context).await
    }

    async fn list_sessions(
        &self,
        context: &ProbeContext,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<kybern_protocol::methods::SessionsListResult> {
        crate::sessions::list(self.kind(), context, cursor, query).await
    }

    async fn read_session(&self, context: &ProbeContext, id: &str) -> Result<crate::sessions::SessionHistory> {
        crate::sessions::read(self.kind(), context, id).await
    }

    async fn open_session_reader(&self, context: &ProbeContext) -> Result<Box<dyn crate::sessions::SessionReader>> {
        crate::sessions::reader(self.kind(), context).await
    }

    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession> {
        if config.resume_session_id.as_deref().is_some_and(is_sdk_session) {
            return crate::cursor::spawn(config).await;
        }
        if config.fork || config.rewind.is_some() {
            return Err(DriverError::Unsupported("Grok Build conversation forks and rollback".into()));
        }
        // Say to install or update it, instead of failing on an option an older command line doesn't know.
        let bin = resolve(self.kind(), config.binary.as_ref())?;
        if let Some(version) = version_of(&bin, &["--version"]).await
            && !runs(&version)
        {
            return Err(DriverError::problem(crate::failure::update_needed_problem(self.kind(), &format!("{}: {version}", bin.display()))));
        }
        acp::spawn(Grok::default(), config).await
    }
}

/// A `spawn_subagent` call whose subagent Grok hasn't announced yet.
struct Launch {
    tool_call_id: String,
    description: String,
    prompt: String,
}

/// What Grok's notices refer back to.
#[derive(Default)]
struct Tasks {
    launches: Vec<Launch>,
    /// Subagents seen, by session id: one can be resumed.
    subagents: HashSet<String>,
    /// Each model's context window, and the model in use.
    windows: HashMap<String, u64>,
    model: Option<String>,
}

/// Grok Build as an ACP flavor.
#[derive(Default)]
struct Grok {
    tasks: std::sync::Mutex<Tasks>,
}

impl Grok {
    fn tasks(&self) -> std::sync::MutexGuard<'_, Tasks> {
        self.tasks.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl AcpFlavor for Grok {
    // Grok can leave `session/load` unanswered once it has replayed the conversation.
    const REPLAY_IDLE: Option<Duration> = Some(crate::acp::LOAD_REPLAY_IDLE);
    const LOAD_TIMEOUT: Option<Duration> = Some(crate::acp::LOAD_TIMEOUT);
    type Completion = PromptComplete;
    const KIND: ProviderKind = ProviderKind::Cursor;
    // A new session takes the guide as rules; a resumed one that lacks it gets it on its next prompt.
    const CARRIES_GUIDE: bool = true;
    // The mode is a launch flag (`--permission-mode`, `--always-approve`); Grok has no runtime switch.
    const NO_MODE_SWITCH: &'static str = "Grok Build permission mode cannot be changed after session start";
    const CONFIG_AT_NEXT_PROMPT: bool = true;
    const EFFORT_OPTION: Option<&'static str> = Some("reasoning_effort");
    const COMPACT: Option<&'static str> = Some("/compact");
    // An image can't go into a running prompt: the message is sent as a follow-up.
    const STEER_FALLBACK: bool = true;
    const INTERJECTS: bool = true;
    const BACKGROUND_REPLIES: bool = true;
    const NAMES_REPLIES: bool = true;
    const CHILD_SESSIONS: bool = true;
    const ENDS_WITH_PROCESS: bool = true;

    fn name(&self) -> &str {
        "Grok Build"
    }

    fn command(&self, bin: &Path, config: &SessionConfig) -> Command {
        let mut cmd = Command::new(bin).no_window();
        cmd.args(launch_args(config.permission_mode));
        apply_environment(&mut cmd, &config.env.iter().map(|(key, value)| (key.clone(), value.clone())).collect());
        cmd
    }

    fn startup_error(&self, step: Startup, detail: &str, stderr: &str) -> DriverError {
        DriverError::problem(startup_problem(step, detail, stderr))
    }

    fn exited_during_startup(&self, stderr: &std::sync::Mutex<String>) -> DriverError {
        startup_exit_error(stderr)
    }

    fn initialize_meta(&self) -> Option<Meta> {
        Some(initialize_meta())
    }

    // `--rules` for one session: part of its system prompt, which `session/load` keeps. On a prompt the guide
    // would also become the session's title.
    fn system_prompt_meta(&self, _init: &InitializeResponse, guide: &str) -> Option<Meta> {
        let mut meta = Meta::new();
        meta.insert("rules".into(), json!(guide));
        Some(meta)
    }

    fn blocks(&self, message: &UserMessage) -> Vec<ContentBlock> {
        prompt_blocks(message)
    }

    // Grok echoes this id in `prompt_complete` (T3 Code sends it the same way).
    fn prompt_meta(&self, prompt_id: &str) -> Option<Meta> {
        let mut meta = Meta::new();
        meta.insert("promptId".into(), json!(prompt_id));
        meta.insert("requestId".into(), json!(prompt_id));
        Some(meta)
    }

    fn completion(&self, method: &str, params: &Value) -> Option<PromptComplete> {
        prompt_complete(method, params)
    }

    fn turn_usage(&self, meta: Option<&Meta>) -> TurnUsage {
        turn_usage(meta)
    }

    fn selection(&self, model: Option<String>, effort: Option<String>) -> (Option<String>, Option<String>) {
        let Some(wanted) = model else { return (None, effort) };
        let (id, stored) = stored_selection(&wanted).unwrap_or((wanted, None));
        // Cursor's SDK called its own choice "auto"; `grok` lists it as `default`, named Auto.
        let id = if id == "auto" { "default".into() } else { id };
        (Some(id), effort.or(stored))
    }

    fn session_bound(
        &self,
        init: &InitializeResponse,
        _protocol: u32,
        _modes: Option<&SessionModeState>,
        _options: &[SessionConfigOption],
    ) {
        let Some(state) = init.meta.as_ref().and_then(|meta| meta.get("modelState")) else { return };
        let mut tasks = self.tasks();
        tasks.model = state["currentModelId"].as_str().map(str::to_owned);
        for model in state["availableModels"].as_array().into_iter().flatten() {
            if let (Some(id), Some(window)) = (model["modelId"].as_str(), model["_meta"]["totalContextTokens"].as_u64()) {
                tasks.windows.insert(id.to_owned(), window);
            }
        }
    }

    fn context_usage(&self, meta: Option<&Meta>) -> Option<ContextUsage> {
        let meta = meta?;
        let mut tasks = self.tasks();
        if let Some(model) = meta.get("modelId").and_then(Value::as_str) {
            tasks.model = Some(model.to_owned());
        }
        // `/compact` answers 0: what is left is in its own notice.
        context(&tasks, meta.get("totalTokens").and_then(Value::as_u64).filter(|used| *used > 0)?)
    }

    fn steers_with_prompt(&self, _init: &InitializeResponse) -> bool {
        true
    }

    fn interjection(&self, session_id: &str, blocks: &[ContentBlock]) -> Option<(&'static str, Value)> {
        let text = blocks.iter().map(|block| if let ContentBlock::Text(text) = block { Some(text.text.as_str()) } else { None });
        let text = text.collect::<Option<Vec<_>>>()?.concat();
        let id = uuid::Uuid::new_v4().to_string();
        (!text.trim().is_empty()).then(|| ("_x.ai/interject", json!({ "sessionId": session_id, "text": text, "interjectionId": id })))
    }

    fn stop_task(&self, session_id: &str, task: &RuntimeTask) -> Option<(&'static str, Value)> {
        Some(match task.kind {
            RuntimeTaskKind::Agent => ("_x.ai/subagent/cancel", json!({ "sessionId": session_id, "subagentId": task.id })),
            _ => ("_x.ai/task/kill", json!({ "sessionId": session_id, "taskId": task.id })),
        })
    }

    fn reply_id(&self, update: &SessionNotification) -> Option<String> {
        let id = update.meta.as_ref()?.get("promptId")?.as_str()?;
        (!id.starts_with("kybern-")).then(|| id.to_owned())
    }

    fn notice_events(&self, method: &str, params: &Value) -> Vec<DriverEvent> {
        notice_events(&mut self.tasks(), method, params)
    }

    fn tool_call(&self, call: &AcpToolCall) -> (String, Value) {
        let identity = self.tool_identity(&call.kind, &call.title, call.meta.as_ref(), call.raw_input.as_ref());
        if identity.name == "spawn_subagent"
            && let Some(input) = &call.raw_input
        {
            let text = |key: &str| input[key].as_str().unwrap_or_default().to_owned();
            self.tasks().launches.push(Launch {
                tool_call_id: call.tool_call_id.to_string(),
                description: text("description"),
                prompt: text("prompt"),
            });
        }
        match identity.mcp_arguments {
            Some(arguments) => (identity.name, arguments),
            None => (identity.name, json!({ "title": call.title, "raw": call.raw_input })),
        }
    }

    fn prompt_failure(&self, error: &agent_client_protocol::Error) -> DriverEvent {
        prompt_failure(error)
    }

    fn tool_identity(&self, kind: &ToolKind, title: &str, meta: Option<&Meta>, raw_input: Option<&Value>) -> ToolIdentity {
        let name = tool_name(kind, title, meta);
        match mcp_call(&name, raw_input) {
            Some((name, arguments)) => ToolIdentity { name, mcp_arguments: Some(arguments) },
            None => ToolIdentity { name, mcp_arguments: None },
        }
    }

    fn tool_output(&self, status: Option<&str>, fields: ToolCallUpdateFields) -> (Value, bool) {
        let content = serde_json::to_value(&fields.content).unwrap_or(Value::Null);
        tool_output(status, fields.raw_output, content, fields.title)
    }

    fn auto_permission(&self, mode: PermissionMode, request: &RequestPermissionRequest, cwd: &Path) -> Option<RequestPermissionResponse> {
        auto_response(mode, &request.tool_call.fields, cwd, &request.options)
    }

    fn permission_answer(
        &self,
        options: &[PermissionOption],
        decision: Option<&ApprovalDecision>,
    ) -> (RequestPermissionResponse, Option<String>) {
        permission_response(options, decision)
    }

    fn extension_request(&self, method: &str, params: &Value) -> Option<Box<dyn ExtensionAsk>> {
        XaiRequest::parse(method, params).map(|ask| Box::new(ask) as Box<dyn ExtensionAsk>)
    }
}

/// The context in use as clients show it. The window is unknown (0) for a model Grok didn't list.
fn context(tasks: &Tasks, used_tokens: u64) -> Option<ContextUsage> {
    let window_tokens = tasks.model.as_ref().and_then(|model| tasks.windows.get(model)).copied().unwrap_or(0);
    Some(ContextUsage { used_tokens, window_tokens, unknown: false, auto_compact_tokens: None })
}

/// The end of a command's output that its task shows.
const OUTPUT_TAIL: usize = 2000;

/// Grok's notices about work that goes on beside the prompt, and about compaction.
fn notice_events(tasks: &mut Tasks, method: &str, params: &Value) -> Vec<DriverEvent> {
    if !matches!(
        method.trim_start_matches('_'),
        "x.ai/session_notification" | "x.ai/session/update" | "x.ai/task_backgrounded" | "x.ai/task_completed"
    ) {
        return vec![];
    }
    let update = &params["update"];
    let text = |value: &Value| value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    let task = |id: String, kind: RuntimeTaskKind, title: String| DriverRuntimeTask {
        id,
        kind,
        status: RuntimeTaskStatus::Running,
        title,
        detail: None,
        provider_type: None,
        parent_id: None,
        tool_call_id: None,
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded: false,
        last_tool_name: None,
        usage: None,
        turn_usage: None,
        stats: Default::default(),
        capabilities: RuntimeTaskCapabilities { stop: true, background: false },
    };
    let info = |text: &str| DriverEvent::Notice { level: NoticeLevel::Info, text: text.into(), data: None };
    match update["sessionUpdate"].as_str().unwrap_or_default() {
        "task_backgrounded" => {
            let Some(id) = text(&update["task_id"]) else { return vec![] };
            let command = text(&update["command"]);
            let title = text(&update["description"]).or_else(|| command.clone()).unwrap_or_else(|| "Background command".into());
            vec![DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                detail: command,
                provider_type: Some("bash".into()),
                tool_call_id: text(&update["tool_call_id"]),
                backgrounded: true,
                ..task(id, RuntimeTaskKind::Process, title)
            })]
        }
        "task_completed" => {
            let snapshot = &update["task_snapshot"];
            let Some(id) = text(&snapshot["task_id"]) else { return vec![] };
            let status = match snapshot["exit_code"].as_i64() {
                _ if snapshot["explicitly_killed"] == true => RuntimeTaskStatus::Stopped,
                Some(0) => RuntimeTaskStatus::Completed,
                Some(_) => RuntimeTaskStatus::Failed,
                None if snapshot["signal"].is_string() => RuntimeTaskStatus::Stopped,
                None => RuntimeTaskStatus::Completed,
            };
            let detail = text(&snapshot["output"]).map(|output| {
                let start = output.char_indices().rev().nth(OUTPUT_TAIL - 1).map_or(0, |(index, _)| index);
                output[start..].to_owned()
            });
            vec![DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate { detail, ..DriverRuntimeTaskUpdate::status(id, status) })]
        }
        "subagent_spawned" => {
            let Some(id) = text(&update["child_session_id"]).or_else(|| text(&update["subagent_id"])) else { return vec![] };
            let description = text(&update["description"]).unwrap_or_default();
            // Grok doesn't say which call launched it: the oldest open one with its description did.
            let launch =
                tasks.launches.iter().position(|launch| launch.description == description).map(|index| tasks.launches.remove(index));
            if !tasks.subagents.insert(id.clone()) {
                return vec![DriverEvent::RuntimeTaskResumed(DriverRuntimeTaskUpdate::status(id, RuntimeTaskStatus::Running))];
            }
            let title = if description.is_empty() { "Subagent".into() } else { description };
            let started = DriverRuntimeTask {
                provider_type: text(&update["subagent_type"]),
                parent_id: text(&update["parent_session_id"]).filter(|parent| tasks.subagents.contains(parent)),
                tool_call_id: launch.as_ref().map(|launch| launch.tool_call_id.clone()),
                provider_thread_id: Some(id.clone()),
                model: text(&params["_meta"]["x.ai/subagentModelName"]).or_else(|| text(&update["model"])),
                ..task(id.clone(), RuntimeTaskKind::Agent, title)
            };
            let prompt = launch.map(|launch| launch.prompt).filter(|prompt| !prompt.is_empty());
            let mut events = vec![DriverEvent::RuntimeTaskStarted(started)];
            events.extend(prompt.map(|prompt| DriverEvent::SubagentPrompt { task_id: id, prompt }));
            events
        }
        "subagent_finished" => {
            let Some(id) = text(&update["child_session_id"]).or_else(|| text(&update["subagent_id"])) else { return vec![] };
            let status = match update["status"].as_str() {
                Some("completed") | None => RuntimeTaskStatus::Completed,
                Some("cancelled" | "canceled" | "killed" | "stopped") => RuntimeTaskStatus::Stopped,
                Some(_) => RuntimeTaskStatus::Failed,
            };
            let stats = RuntimeTaskStats {
                token_count: update["tokens_used"].as_u64().filter(|tokens| *tokens > 0),
                tool_uses: update["tool_calls"].as_u64(),
                duration_ms: update["duration_ms"].as_u64(),
                ..Default::default()
            };
            vec![DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                stats: Some(stats),
                ..DriverRuntimeTaskUpdate::status(id, status)
            })]
        }
        "auto_compact_started" => vec![info("Grok Build is compacting the conversation")],
        "auto_compact_completed" => {
            let left = update["tokens_after"].as_u64().filter(|left| *left > 0).and_then(|left| context(tasks, left));
            let usage = left.map(|context| ProviderUsage { context: Some(context), limits: None, prompt_cache: None });
            std::iter::once(info("Grok Build compacted the conversation")).chain(usage.map(DriverEvent::UsageUpdated)).collect()
        }
        _ => vec![],
    }
}

/// `grok`'s arguments for a permission mode. `--permission-mode` on the command line overrides Grok's
/// own config, so Supervised never inherits an `always-approve` the user set there (T3 Code,
/// `grokAcpSpawnArgs`). A launch `acceptEdits` behaves like ask in `grok agent` (T3 Code), so Accept
/// edits launches as Supervised and Kybern accepts the workspace edits itself.
fn launch_args(mode: PermissionMode) -> Vec<&'static str> {
    let mut args = vec!["--no-auto-update"];
    match mode {
        PermissionMode::FullAccess => args.extend(["agent", "--always-approve", "stdio"]),
        PermissionMode::Auto => args.extend(["--permission-mode", "auto", "agent", "stdio"]),
        PermissionMode::Supervised | PermissionMode::AcceptEdits => args.extend(["--permission-mode", "default", "agent", "stdio"]),
    }
    args
}

/// `initialize`'s `_meta`. A `generic` client (Grok's default) has Auto's refusals denied silently;
/// an `extension` client is asked, and gets no persistent command grants (T3 Code, `GROK_ACP_INITIALIZE_META`).
fn initialize_meta() -> Meta {
    let mut meta = Meta::new();
    meta.insert("clientType".into(), json!("extension"));
    meta
}

/// What Kybern tells Grok for a decision (see [`acp::permission_response`]). Allow for this thread
/// takes `allow-edits-session` only; Grok's other allow-always options would save a project grant
/// that outlives the thread.
fn permission_response(options: &[PermissionOption], decision: Option<&ApprovalDecision>) -> (RequestPermissionResponse, Option<String>) {
    acp::permission_response("Grok Build", Some(ALLOW_EDITS_SESSION), options, decision)
}

/// The answer Kybern sends without showing a card (see [`acp::auto_response`]).
fn auto_response(
    mode: PermissionMode,
    fields: &ToolCallUpdateFields,
    cwd: &Path,
    options: &[PermissionOption],
) -> Option<RequestPermissionResponse> {
    acp::auto_response(mode, fields, cwd, options, Some(ALLOW_EDITS_SESSION))
}

/// Grok's extension requests Kybern answers (T3 Code, `XAiAskUserQuestionRequest`,
/// `XAiExitPlanModeRequest`). Both come plain or wrapped as `{method, params}`.
#[derive(Debug, Clone, PartialEq)]
enum XaiRequest {
    AskUserQuestion { tool_call_id: Option<String>, questions: Vec<Value> },
    ExitPlanMode { tool_call_id: Option<String>, plan: Option<String> },
}

impl XaiRequest {
    fn parse(method: &str, params: &Value) -> Option<Self> {
        let params = params.get("params").filter(|_| params.get("method").is_some()).unwrap_or(params);
        let tool_call_id = params.get("toolCallId").and_then(Value::as_str).map(str::to_owned);
        match method.trim_start_matches('_') {
            "x.ai/ask_user_question" => Some(Self::AskUserQuestion {
                tool_call_id,
                questions: params.get("questions").and_then(Value::as_array).cloned().unwrap_or_default(),
            }),
            "x.ai/exit_plan_mode" => Some(Self::ExitPlanMode {
                tool_call_id,
                plan: params.get("planContent").and_then(Value::as_str).map(str::trim).filter(|plan| !plan.is_empty()).map(str::to_owned),
            }),
            _ => None,
        }
    }
}

impl ExtensionAsk for XaiRequest {
    // Questions and plans always reach the user, whatever the permission mode.
    fn kind(&self) -> Ask {
        match self {
            Self::AskUserQuestion { .. } => Ask::Question,
            Self::ExitPlanMode { .. } => Ask::Plan,
        }
    }

    /// The card Kybern shows: a question in the `AskUserQuestion` shape every client already reads, or
    /// the plan in the `ExitPlanMode` shape Claude's plan approvals use.
    fn card(&self, request_id: String) -> DriverEvent {
        match self {
            Self::AskUserQuestion { tool_call_id, questions } => {
                let questions: Vec<Value> = questions
                    .iter()
                    .filter_map(|question| {
                        let text = question.get("question").and_then(Value::as_str)?;
                        let options: Vec<Value> = question
                            .get("options")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|option| {
                                let label = option.get("label").and_then(Value::as_str)?;
                                let mut out = json!({ "label": label });
                                for key in ["description", "preview"] {
                                    if let Some(value) = option.get(key).and_then(Value::as_str) {
                                        out[key] = json!(value);
                                    }
                                }
                                Some(out)
                            })
                            .collect();
                        Some(json!({
                            "question": text,
                            "options": options,
                            "multiSelect": question.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                        }))
                    })
                    .collect();
                let summary =
                    questions.first().and_then(|question| question["question"].as_str()).unwrap_or("Answer Grok's question").to_string();
                DriverEvent::PermissionRequest {
                    request_id,
                    tool_call_id: tool_call_id.clone(),
                    tool_name: "AskUserQuestion".into(),
                    input: json!({ "questions": questions }),
                    summary,
                    suggestions: vec![],
                }
            }
            Self::ExitPlanMode { tool_call_id, plan } => DriverEvent::PermissionRequest {
                request_id,
                tool_call_id: tool_call_id.clone(),
                tool_name: "ExitPlanMode".into(),
                input: plan.as_ref().map(|plan| json!({ "plan": plan })).unwrap_or_else(|| json!({})),
                summary: "Start implementing this plan?".into(),
                suggestions: vec![],
            },
        }
    }

    /// Grok's response to the user's decision.
    fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        match self {
            Self::AskUserQuestion { questions, .. } => match decision {
                Some(ApprovalDecision::Submit { response }) => xai_answers(questions, &response),
                _ => json!({ "outcome": "cancelled" }),
            },
            Self::ExitPlanMode { .. } => match decision {
                Some(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => json!({ "outcome": "approved" }),
                Some(ApprovalDecision::Deny { reason: Some(reason) }) if !reason.trim().is_empty() => {
                    json!({ "outcome": "request_changes", "feedback": reason.trim() })
                }
                _ => json!({
                    "outcome": "abandoned",
                    "feedback": "The user chose to keep planning. Stop here and wait for their feedback in a later message.",
                }),
            },
        }
    }
}

/// An `AskUserQuestion` answer (`{answers: {question: label | [labels]}, annotations}`) in xAI's shape:
/// `{outcome: "accepted", answers: {question: [labels]}, annotations: {question: {preview, notes}}}`.
/// Text that is not one of the question's options goes under "Other", with the text as a note (T3 Code,
/// `makeXAiAskUserQuestionResponse`).
fn xai_answers(questions: &[Value], response: &Value) -> Value {
    let mut answers = Map::new();
    let mut annotations = Map::new();
    for question in questions {
        let Some(text) = question.get("question").and_then(Value::as_str) else { continue };
        let values: Vec<String> = match response.pointer("/answers").and_then(|answers| answers.get(text)) {
            Some(Value::String(value)) => vec![value.clone()],
            Some(Value::Array(values)) => values.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            _ => Vec::new(),
        };
        let values: Vec<String> = values.into_iter().map(|value| value.trim().to_owned()).filter(|value| !value.is_empty()).collect();
        if values.is_empty() {
            continue;
        }
        let labels: Vec<&str> =
            question.get("options").and_then(Value::as_array).into_iter().flatten().filter_map(|o| o.get("label")?.as_str()).collect();
        let (chosen, custom): (Vec<String>, Vec<String>) = values.into_iter().partition(|value| labels.contains(&value.as_str()));
        let mut note =
            response.pointer("/annotations").and_then(|notes| notes.get(text)).and_then(Value::as_object).cloned().unwrap_or_default();
        if !custom.is_empty() {
            let mut notes: Vec<String> = custom;
            if let Some(existing) = note.get("notes").and_then(Value::as_str) {
                notes.push(existing.to_owned());
            }
            note.insert("notes".into(), json!(notes.join("\n")));
        }
        answers.insert(text.to_owned(), json!(if chosen.is_empty() { vec!["Other".to_owned()] } else { chosen }));
        if !note.is_empty() {
            annotations.insert(text.to_owned(), Value::Object(note));
        }
    }
    let mut out = json!({ "outcome": "accepted", "answers": answers });
    if !annotations.is_empty() {
        out["annotations"] = Value::Object(annotations);
    }
    out
}

/// Grok said a prompt finished without answering `session/prompt` (T3 Code, `xaiAcpExtension.ts`):
/// `x.ai/session/prompt_complete {sessionId, promptId, stopReason, agentResult}`, or a `turn_completed`
/// update on `x.ai/session_notification`, which also ends a reply Grok started by itself and says what it used.
#[derive(Debug, Clone, PartialEq)]
struct PromptComplete {
    prompt_id: Option<String>,
    stop_reason: Option<String>,
    agent_result: Option<Value>,
    usage: Option<Value>,
}

impl acp::Completion for PromptComplete {
    fn prompt_id(&self) -> Option<&str> {
        self.prompt_id.as_deref()
    }

    fn event(&self, duration_ms: u64) -> DriverEvent {
        completion_event(self, duration_ms)
    }
}

fn prompt_complete(method: &str, params: &Value) -> Option<PromptComplete> {
    let text = |value: Option<&Value>| value.and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    match method.trim_start_matches('_') {
        "x.ai/session/prompt_complete" => Some(PromptComplete {
            prompt_id: text(params.get("promptId")),
            stop_reason: text(params.get("stopReason")),
            agent_result: params.get("agentResult").filter(|value| !value.is_null()).cloned(),
            usage: None,
        }),
        "x.ai/session_notification" | "x.ai/session/update" => {
            let update = params.get("update")?;
            if update.get("sessionUpdate").and_then(Value::as_str) != Some("turn_completed") {
                return None;
            }
            // Only a turn that names its prompt: it settles that one, or the reply Grok gave that id.
            let prompt_id = text(update.get("prompt_id")).or_else(|| text(update.get("promptId")))?;
            Some(PromptComplete {
                prompt_id: Some(prompt_id),
                stop_reason: text(update.get("stop_reason")).or_else(|| text(update.get("stopReason"))),
                agent_result: update.get("agent_result").filter(|value| !value.is_null()).cloned(),
                usage: update.get("usage").filter(|value| value.is_object()).cloned(),
            })
        }
        _ => None,
    }
}

/// Grok's `agentResult` as the words for a failed turn, and all of it for details. A result that isn't
/// text is JSON: its `message` (or `error`) string is the words when it has one.
fn agent_result_text(result: Option<&Value>) -> (Option<String>, Option<String>) {
    let plain = |text: &str| Some(text.trim().to_owned()).filter(|text| !text.is_empty());
    match result {
        None => (None, None),
        Some(Value::String(text)) => (plain(text), plain(text)),
        Some(other) => {
            let message = ["/message", "/error", "/error/message", "/detail"]
                .iter()
                .find_map(|pointer| other.pointer(pointer).and_then(Value::as_str))
                .and_then(plain);
            (message, Some(other.to_string()))
        }
    }
}

/// The turn's end from Grok's own completion notice.
fn completion_event(complete: &PromptComplete, duration_ms: u64) -> DriverEvent {
    let (words, detail) = agent_result_text(complete.agent_result.as_ref());
    let stop = match complete.stop_reason.as_deref() {
        Some("rate_limit") => {
            let error = words.unwrap_or_else(|| "Grok Build reached its usage limit.".into());
            let problem = crate::failure::rate_limited_problem(ProviderKind::Cursor, detail.as_deref().unwrap_or(&error));
            return DriverEvent::TurnFailed { error, problem: Some(problem), turn_usage: None };
        }
        Some("error") => {
            let error = words.unwrap_or_else(|| "Grok Build ended the turn with an error.".into());
            let detail = detail.unwrap_or_else(|| "x.ai/session/prompt_complete: stopReason \"error\" without an agentResult".into());
            let problem = crate::failure::classify(ProviderKind::Cursor, &detail).unwrap_or_else(|| {
                Problem::new(ProblemKind::Internal, detail)
                    .with_subject("grok")
                    .with_copy(
                        "Grok Build ended the turn with an error",
                        "Send your message again. If it keeps happening, copy the details and report them.",
                    )
                    .with_action(ProblemAction::retry("Try again"))
            });
            return DriverEvent::TurnFailed { error, problem: Some(problem), turn_usage: None };
        }
        Some("cancelled") => StopReason::Interrupted,
        Some("max_tokens" | "max_turn_requests") => StopReason::MaxTurns,
        _ => StopReason::Completed,
    };
    let used = complete.usage.as_ref().map(|usage| turn_usage(Some(&Meta::from_iter([("usage".to_owned(), usage.clone())]))));
    DriverEvent::TurnCompleted {
        stop_reason: stop,
        usage: used.as_ref().map(TurnUsage::legacy).unwrap_or_default(),
        cost_usd: used.as_ref().and_then(|used| used.reported_cost).map(|cost| cost.usd),
        duration_ms,
        anchors: Default::default(),
        turn_usage: used,
    }
}

fn usage_limit_failure(error: String) -> DriverEvent {
    let problem = Some(crate::failure::rate_limited_problem(ProviderKind::Cursor, &error));
    DriverEvent::TurnFailed { error, problem, turn_usage: None }
}

/// A failed `session/prompt`: `-32003` is a usage limit whatever its text says.
fn prompt_failure(error: &agent_client_protocol::Error) -> DriverEvent {
    if i32::from(error.code) == RATE_LIMITED {
        return usage_limit_failure(error.to_string());
    }
    DriverEvent::turn_failed(ProviderKind::Cursor, error.to_string())
}

/// What a failed start means: an outdated `grok`, a cause `failure::classify` names (signed out, offline,
/// a usage limit), or else the step that failed. `detail` is the technical text, kept for Show details.
/// Only `grok`'s own `stderr` while it launches or initializes can say it rejected an option: an error a
/// later request answers with (`session/new`, `session/load`) is about that request, whatever its words.
fn startup_problem(step: Startup, detail: &str, stderr: &str) -> Problem {
    let kind = ProviderKind::Cursor;
    if matches!(step, Startup::Launch | Startup::Initialize) && rejects_arguments(stderr) {
        return crate::failure::update_needed_problem(kind, detail);
    }
    if let Some(problem) = crate::failure::classify(kind, detail) {
        return problem;
    }
    // Grok lets one process at a time write a conversation.
    if detail.contains("held_by_other_process") {
        return Problem::new(ProblemKind::Internal, detail)
            .with_subject("grok")
            .with_copy("This conversation is open in another Grok Build window", "Close it there, then try again.")
            .with_action(ProblemAction::retry("Try again"));
    }
    const CHECK: &str = "Check that Grok Build is signed in, then try again.";
    let (title, hint) = match step {
        Startup::Launch => ("Grok Build quit while starting", CHECK),
        Startup::Initialize => ("Grok Build didn't start", CHECK),
        Startup::NewSession => ("Grok Build couldn't start a conversation", CHECK),
        Startup::Resume => ("Grok Build couldn't reopen this conversation", "Try again, or start a new thread if it keeps happening."),
        Startup::ResumeTimedOut => (
            "Grok Build didn't reopen this conversation",
            "It didn't answer in time. Try again, or start a new thread if it keeps happening.",
        ),
    };
    Problem::new(ProblemKind::Internal, detail).with_subject("grok").with_copy(title, hint).with_action(ProblemAction::retry("Try again"))
}

/// `grok` quit before the session was bound; its stderr says why.
fn startup_exit_error(tail: &std::sync::Mutex<String>) -> DriverError {
    let stderr = stderr_text(tail);
    let detail = if stderr.is_empty() {
        "grok agent exited during startup".to_string()
    } else {
        format!("grok agent exited during startup: {stderr}")
    };
    DriverError::problem(startup_problem(Startup::Launch, &detail, &stderr))
}

/// The tool's name: Grok's own (`_meta["x.ai/tool"].name`, e.g. `read_file`), else the ACP kind
/// (when it says something), else the call's title.
fn tool_name(kind: &ToolKind, title: &str, meta: Option<&Meta>) -> String {
    if let Some(name) = meta
        .and_then(|meta| meta.get("x.ai/tool"))
        .and_then(|tool| tool.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        return name.to_string();
    }
    let kind = serde_json::to_value(kind).ok().and_then(|kind| kind.as_str().map(str::to_string));
    if let Some(kind) = kind.filter(|kind| kind != "other") {
        return kind;
    }
    let title = title.trim();
    if title.is_empty() { "other".into() } else { title.to_string() }
}

/// Grok runs every MCP tool through its `use_tool` built-in with `{tool_name: "<server>__<tool>",
/// tool_input}` (T3 Code, 3c9a54979a). Such a call is the MCP tool itself: `mcp__<server>__<tool>`,
/// with the tool's own arguments.
fn mcp_call(name: &str, raw_input: Option<&Value>) -> Option<(String, Value)> {
    if name != "use_tool" {
        return None;
    }
    let raw = raw_input?;
    let full = raw.get("tool_name").and_then(Value::as_str)?.trim();
    let (server, tool) = full.split_once("__").filter(|(server, tool)| !server.is_empty() && !tool.is_empty())?;
    let arguments = raw.get("tool_input").filter(|input| input.is_object()).cloned().unwrap_or_else(|| json!({}));
    Some((format!("mcp__{server}__{tool}"), arguments))
}

/// What a finished tool call reports. Grok wraps an MCP result as `{type: "MCP", output: {OkayOutput}
/// | {Error}}` (T3 Code); that becomes the MCP result shape other harnesses send, `{content: [{type:
/// "text", text}]}`, failed when it was an `Error`.
fn tool_output(status: Option<&str>, raw_output: Option<Value>, content: Value, title: Option<String>) -> (Value, bool) {
    let failed = status == Some("failed");
    let mcp = raw_output.as_ref().filter(|raw| raw.get("type").and_then(Value::as_str) == Some("MCP")).and_then(|raw| raw.get("output"));
    if let Some(output) = mcp {
        let (text, is_error) = match (output.get("OkayOutput").and_then(Value::as_str), output.get("Error").and_then(Value::as_str)) {
            (_, Some(error)) => (Some(error), true),
            (Some(okay), None) => (Some(okay), false),
            _ => (None, false),
        };
        if let Some(text) = text {
            let raw = json!({ "content": [{ "type": "text", "text": text }], "isError": is_error });
            return (json!({ "status": status, "raw": raw, "content": raw["content"], "title": title }), failed || is_error);
        }
    }
    (json!({ "status": status, "raw": raw_output, "content": content, "title": title }), failed)
}

/// A user message as ACP blocks. Text parts run together into one text block; an image is its own
/// image block (`grok` 1.0.92 advertises `promptCapabilities.image`, and T3 Code found Grok takes images
/// even where it says otherwise). A skill is Grok's own `/name` command, which Grok expands only at the
/// start of a prompt.
fn prompt_blocks(message: &UserMessage) -> Vec<ContentBlock> {
    acp::merge_text_blocks(acp::prompt_blocks(message))
}

/// One tick of `costUsdTicks` is 1e-10 USD.
const USD_PER_TICK: f64 = 1e-10;

/// A turn's tokens and cost from the prompt response's `_meta`. Grok's `inputTokens` already count the
/// cached reads (as Codex's do), so they are `TurnUsage`'s input as reported; `costUsdTicks` is Grok's own
/// cost for the turn.
fn turn_usage(meta: Option<&Meta>) -> TurnUsage {
    let Some(meta) = meta else { return TurnUsage::unavailable() };
    let usage = meta.get("usage").and_then(Value::as_object);
    let tokens = |keys: &[&str]| usage.and_then(|usage| keys.iter().find_map(|key| usage.get(*key)).and_then(Value::as_u64));
    let ticks = usage
        .and_then(|usage| usage.get("costUsdTicks"))
        .or_else(|| meta.get("costUsdTicks"))
        .and_then(|ticks| ticks.as_f64().or_else(|| ticks.as_str().and_then(|ticks| ticks.parse().ok())));
    let input = tokens(&["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
    let output = tokens(&["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]);
    let mut turn_usage = match (input, output) {
        (None, None) => TurnUsage::unavailable(),
        (input, output) => TurnUsage::counted(
            TurnUsageStatus::Complete,
            input.unwrap_or(0),
            tokens(&["cachedReadTokens", "cachedInputTokens", "cache_read_tokens", "cachedTokens", "cached_tokens"]),
            tokens(&["cachedWriteTokens", "cacheWriteTokens", "cacheCreationTokens", "cache_write_tokens"]),
            output.unwrap_or(0),
            tokens(&["reasoningTokens", "reasoning_tokens", "thoughtTokens"]),
        ),
    };
    turn_usage.reported_cost = ticks.map(|ticks| ReportedCost { usd: ticks * USD_PER_TICK, source: CostSource::Harness });
    turn_usage
}

#[cfg(test)]
mod grok_meta_tests {
    use super::*;
    use crate::acp::{STDERR_TAIL_BYTES, fail_startup, prompt_with_guide, remember_stderr};
    use tokio::sync::oneshot;

    fn meta(value: Value) -> Meta {
        value.as_object().cloned().expect("an object")
    }

    #[test]
    fn tool_name_prefers_xai_meta_then_kind_then_title() {
        let named = meta(json!({ "x.ai/tool": { "name": "read_file" } }));
        assert_eq!(tool_name(&ToolKind::Other, "Read Cargo.toml", Some(&named)), "read_file");
        assert_eq!(tool_name(&ToolKind::Read, "Read Cargo.toml", Some(&named)), "read_file");
        // No usable name in the metadata: the ACP kind says what it is.
        let blank = meta(json!({ "x.ai/tool": { "name": " " } }));
        assert_eq!(tool_name(&ToolKind::Execute, "ls", Some(&blank)), "execute");
        assert_eq!(tool_name(&ToolKind::SwitchMode, "Plan", None), "switch_mode");
        // An `other` kind says nothing, so the title does.
        assert_eq!(tool_name(&ToolKind::Other, "  List crates ", None), "List crates");
        assert_eq!(tool_name(&ToolKind::Other, "", None), "other");
    }

    #[test]
    fn turn_usage_reads_meta_usage_and_cost() {
        let reported = meta(json!({
            "usage": { "inputTokens": 36893, "outputTokens": 267, "cachedReadTokens": 30000, "costUsdTicks": 155000000 }
        }));
        let usage = turn_usage(Some(&reported));
        assert_eq!(
            (usage.status, usage.input_tokens, usage.cached_input_tokens, usage.output_tokens),
            (TurnUsageStatus::Complete, Some(36893), Some(30000), Some(267)),
            "input is kept as reported: it already includes the cached reads"
        );
        let cost = usage.reported_cost.expect("Grok reported a cost");
        assert!((cost.usd - 0.0155).abs() < 1e-12, "{cost:?}");
        assert_eq!(cost.source, CostSource::Harness);
        // The older clients' shape takes the cached reads back out of the input.
        let legacy = usage.legacy();
        assert_eq!((legacy.input_tokens, legacy.cache_read_tokens, legacy.output_tokens), (6893, 30000, 267));

        // The cost may sit beside the usage block.
        let beside = meta(json!({ "usage": { "inputTokens": 5, "outputTokens": 2 }, "costUsdTicks": 10_000_000_000u64 }));
        let usage = turn_usage(Some(&beside));
        assert_eq!((usage.input_tokens, usage.output_tokens), (Some(5), Some(2)));
        assert!((usage.reported_cost.unwrap().usd - 1.0).abs() < 1e-9);

        // Nothing reported: nothing counted and no cost, not a made-up one.
        assert_eq!(turn_usage(None), TurnUsage::unavailable());
        assert_eq!(turn_usage(Some(&meta(json!({})))), TurnUsage::unavailable());
    }

    #[test]
    fn models_come_from_the_model_state_with_the_efforts_a_model_takes() {
        // `grok` 2.0.31's `initialize`, with two models of a local server.
        let list = models(&json!({ "currentModelId": "fake-1", "availableModels": [
            { "modelId": "fake-1", "name": "Fake One", "_meta": { "totalContextTokens": 200000, "supportsReasoningEffort": true } },
            { "modelId": "fake-2", "name": "", "_meta": { "totalContextTokens": 100000 } },
            { "modelId": "fake-3", "_meta": { "reasoningEfforts": [{ "value": "low" }, "max"], "reasoningEffort": "max" } },
        ] }));
        assert_eq!(
            list.iter().map(|m| (m.id.as_str(), m.display_name.as_str(), m.is_default)).collect::<Vec<_>>(),
            [("fake-1", "Fake One", true), ("fake-2", "fake-2", false), ("fake-3", "fake-3", false),]
        );
        assert_eq!(list[0].efforts, EFFORTS);
        assert!(list[1].efforts.is_empty());
        assert_eq!((list[2].efforts.join(","), list[2].default_effort.as_deref()), ("low,max".into(), Some("max")));
        assert!(models(&Value::Null).is_empty());
    }

    #[test]
    fn a_resumed_session_that_lacks_the_guide_gets_it_on_its_first_ordinary_prompt() {
        let mut guide = Some("# Working in Kybern".to_string());
        // A slash command keeps the start of its prompt and leaves the guide for later.
        assert_eq!(prompt_with_guide(&mut guide, "/compact".into()), ("/compact".into(), None));
        assert!(guide.is_some());

        let (first, carried) = prompt_with_guide(&mut guide, "Hello".into());
        assert_eq!(carried.as_deref(), Some("# Working in Kybern"));
        assert!(first.starts_with("<kybern_instructions>\n# Working in Kybern\n</kybern_instructions>\n\n"), "{first}");
        assert!(first.ends_with("Hello"));
        assert_eq!(crate::cursor::without_guide(&first), "Hello");

        // Sent once: the next prompt is the user's own text.
        assert_eq!(prompt_with_guide(&mut guide, "Again".into()), ("Again".into(), None));
    }

    #[test]
    fn a_failed_start_reaches_the_caller_and_stderr_explains_an_early_exit() {
        let (tx, mut rx) = oneshot::channel::<Result<String>>();
        let mut bound = Some(tx);
        let _ = fail_startup(&mut bound, startup_problem(Startup::NewSession, "session/new: Internal error: boom", ""));
        assert!(bound.is_none());
        let Ok(Err(error)) = rx.try_recv() else { panic!("expected the startup error") };
        assert_eq!(error.to_string(), "session/new: Internal error: boom", "the error's text is the technical detail");
        let problem = crate::failure::classify_error(ProviderKind::Cursor, &error).expect("a worded problem");
        assert_eq!(problem.title.as_deref(), Some("Grok Build couldn't start a conversation"));

        let tail = std::sync::Mutex::new(String::new());
        assert_eq!(startup_exit_error(&tail).to_string(), "grok agent exited during startup");
        for line in 0..100 {
            remember_stderr(&tail, &format!("error line {line}"));
        }
        let message = startup_exit_error(&tail).to_string();
        assert!(message.contains("error line 99") && !message.contains("error line 0\n"), "{message}");
        assert!(tail.lock().unwrap().len() <= STDERR_TAIL_BYTES);
    }
}

#[cfg(test)]
#[path = "grok_tests.rs"]
mod grok_tests;
