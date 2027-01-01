//! instabox (`https://api.instabox.sh`).
//!
//! Every change is an operation: the answer names it, and its end is what says whether the change worked.
//! A paused box can't be copied, so a copy of one wakes it for the few seconds that takes. A private port's
//! token is only told when it is made or replaced, so opening a link always replaces it.
//!
//! People connect coding agents in its dashboard, and a new box can start signed in to them by name. A key can't list
//! them (that call takes a signed-in person only), so what is there shows in what a create is refused for. The login
//! never enters the box: it has a placeholder, which the service replaces on the way out.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use kybern_protocol::{ProviderKind, SandboxBoxState, SandboxSystem, SandboxSystemInfo};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::time::Instant;
use uuid::Uuid;

use super::http::{ApiKey, Call, Dialect, Failure, FailureKind, Http, segment};
use super::{
    Input, Ours, SIGN_INS_LABEL, command_status, label_of, labels_for, plan_text, shell_input, sign_ins_label, sign_ins_of, too_long,
};
use crate::sandbox::names;
use crate::sandbox::service::{
    Account, BOX_LABEL, BoxCommand, BoxInfo, BoxSpec, BrowserConnect, Capabilities, CommandOutput, DiskGrowth, MAC_GUARD, PrivateLink,
    Result as ServiceResult, SandboxService, SandboxServiceKind, ServiceError, ServiceErrorKind, SizeFacts,
};

#[path = "instabox_macs.rs"]
pub mod macs;

pub const BASE: &str = "https://api.instabox.sh";
/// Between polls of a box that is changing without naming an operation to wait for.
pub const PAUSE: Duration = Duration::from_millis(500);
/// The cookie a private port takes its token from. It leaves `Authorization` to the program behind the port.
pub const LINK_COOKIE: &str = "__Host-instabox_port_auth";

pub const LONGEST_COMMAND: Duration = Duration::from_secs(600);
pub const LONGEST_LEASE: Duration = Duration::from_secs(60 * 60);
const SHORTEST_LEASE: Duration = Duration::from_secs(30);
/// How long a change may take before Kybern gives up waiting. A copy on another host takes about two minutes.
const CHANGE_DEADLINE: Duration = Duration::from_secs(300);
/// How often a change is sent again after waiting for the one that was in its way.
const CONFLICT_ATTEMPTS: u32 = 4;
/// Can't be a box: names hold no `_`, and ids are the service's own.
const NO_SUCH_BOX: &str = "kybern_scope_check";

pub(super) const DIALECT: Dialect = Dialect { label: "instabox", read_error };

const ID: &str = "instabox";
/// The box user's home, on the disk that outlives a stop.
const WORK_DIR: &str = "/data/home";
/// The most a command reads on its standard input.
const LONGEST_INPUT: usize = 1024 * 1024;
/// Its guest agent runs every program in here as the box's user, for 5 seconds at most, and reads
/// `{"busy": bool, "seq": number, "reason": text}`. A probe that fails doesn't count.
const PROBES: &str = "/usr/local/lib/instabox/activity.d";
/// The task Kybern keeps a box awake for.
const LEASE: &str = "kybern";

/// The agents people connect there that sandboxes run, by instabox's own names (`agentLogins`).
const SIGN_INS: [ProviderKind; 3] = [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Opencode];

fn login_name(agent: ProviderKind) -> Option<&'static str> {
    match agent {
        ProviderKind::ClaudeCode => Some("claude"),
        ProviderKind::Codex => Some("codex"),
        ProviderKind::Opencode => Some("opencode"),
        ProviderKind::Pi | ProviderKind::Omp | ProviderKind::Cursor | ProviderKind::Antigravity | ProviderKind::Acp => None,
    }
}

/// The systems a new box can have, by its template (https://instabox.sh/docs/machines/templates.md; every plan has them).
/// Omarchy comes without agents, and instabox signs in only those that a template has
/// (https://instabox.sh/docs/integrations/coding-agent-accounts.md). Android wants the default size, 4 CPUs and 8 GB, or a
/// larger one (https://instabox.sh/docs/use-cases/android.md).
const SYSTEMS: [SandboxSystemInfo; 5] = [
    system(SandboxSystem::Standard, true),
    SandboxSystemInfo { without_service_sign_ins: true, ..system(SandboxSystem::Omarchy, true) },
    system(SandboxSystem::T3os, true),
    SandboxSystemInfo { min_cpus: Some(4), min_memory_mb: Some(8192), ..system(SandboxSystem::Android, false) },
    SandboxSystemInfo { without_service_sign_ins: true, ..system(SandboxSystem::Iphone, false) },
];

const fn system(system: SandboxSystem, in_chats: bool) -> SandboxSystemInfo {
    SandboxSystemInfo { system, in_chats, min_cpus: None, min_memory_mb: None, without_service_sign_ins: false }
}

/// `None` where instabox chooses: the usual one.
fn template(system: SandboxSystem) -> Option<&'static str> {
    match system {
        // A Mac starts from a snapshot ([`macs`]).
        SandboxSystem::Standard | SandboxSystem::Iphone => None,
        SandboxSystem::Omarchy => Some("omarchy"),
        SandboxSystem::T3os => Some("t3os"),
        SandboxSystem::Android => Some("android"),
    }
}

/// List prices per running hour (docs, 2026-12). Storage within a size's own disk is included.
const DOLLARS_PER_VCPU_HOUR: f64 = 0.004;
const DOLLARS_PER_GIB_HOUR: f64 = 0.00225;
/// A disk's every GB past what the plan includes for all boxes together (Pro 200 GB), while the box exists: $0.08 a
/// month (docs, 2026-12).
const DISK_MICROS_PER_GB_HOUR: i64 = 110;
/// The largest disk a Pro box can have, and as far as Kybern grows one by itself.
const MOST_DISK_GB: u32 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Spec {
    pub vcpus: u32,
    #[serde(rename = "memMiB")]
    pub memory_mib: u32,
    #[serde(rename = "persistentDiskGiB")]
    pub disk_gib: Option<u32>,
}

impl Spec {
    /// Such as `2cpu-4096mb`: what [`BoxSpec::size`] takes.
    fn id(&self) -> String {
        format!("{}cpu-{}mb", self.vcpus, self.memory_mib)
    }

    fn parse(id: &str) -> Option<Self> {
        let (vcpus, memory) = id.strip_suffix("mb")?.split_once("cpu-")?;
        Some(Self { vcpus: vcpus.parse().ok()?, memory_mib: memory.parse().ok()?, disk_gib: None })
    }

    pub fn dollars_per_hour(&self) -> f64 {
        f64::from(self.vcpus) * DOLLARS_PER_VCPU_HOUR + f64::from(self.memory_mib) / 1024.0 * DOLLARS_PER_GIB_HOUR
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Me {
    pub login: String,
    pub email: Option<String>,
    /// The org the key creates boxes in: the person's own, or a workspace key's workspace. Absent from older servers.
    pub org: Option<Org>,
    /// Set for a workspace key, and also for a key made in the person's own org (as one approved in the browser is).
    /// So it alone says nothing about whose agent accounts the key can use: [`Org::is_shared`] does.
    pub org_id: Option<String>,
    pub allowed_specs: Vec<Spec>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Org {
    pub name: String,
    pub tier: String,
    /// `personal` or `workspace`.
    pub kind: String,
    pub personal: Option<bool>,
}

impl Org {
    /// Whether it is known to be a workspace to share. Its key acts for nobody there, so it can't use a person's agent
    /// accounts. `None`: the answer doesn't say.
    pub fn is_shared(&self) -> Option<bool> {
        match (self.kind.as_str(), self.personal) {
            ("workspace", None | Some(false)) => Some(true),
            ("personal", None | Some(true)) => Some(false),
            ("", Some(personal)) => Some(!personal),
            // Unknown, or two fields that disagree.
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Usage {
    pub limits: UsageLimits,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageLimits {
    pub max_machines: u32,
    pub unlimited: Option<Vec<String>>,
}

impl Usage {
    /// How many boxes may exist, or `None` for no limit.
    pub fn most_machines(&self) -> Option<u32> {
        let unlimited = self.limits.unlimited.iter().flatten().any(|name| name == "maxMachines");
        (!unlimited).then_some(self.limits.max_machines)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub state: String,
    pub operation_id: Option<String>,
    pub spec: Spec,
    pub runtime: Runtime,
    pub last_error: Option<Value>,
    /// The start of the run it is in. It can stay after the box went to sleep.
    pub run_started_at: Option<DateTime<Utc>>,
    /// When instabox paused it by itself, for some of the reasons it has. Its next start clears it.
    pub auto_suspended_at: Option<DateTime<Utc>>,
    pub metadata: BTreeMap<String, String>,
    pub template: Template,
    pub guest_user: Option<String>,
    /// For a Mac: whether it is billed by the minute, and after how many of them its run ends.
    pub mac_per_minute: bool,
    pub max_run_minutes: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Template {
    pub id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Runtime {
    pub ready: bool,
}

impl Machine {
    pub fn is_gone(&self) -> bool {
        matches!(self.state.as_str(), "deleting" | "deleted")
    }

    fn is_up(&self) -> bool {
        self.state == "running" && self.runtime.ready
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Operation {
    pub id: String,
    pub machine_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub state: String,
    /// Why instabox did it by itself. Absent: a client asked for it.
    pub trigger: Option<String>,
    pub error: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct NewMachine {
    /// From [`machine_name`].
    pub name: String,
    pub metadata: BTreeMap<String, String>,
    /// `None` for the source's size on a copy, the plan's default on a create.
    pub spec: Option<Spec>,
    /// `None` for the usual one. Only for a create.
    pub template: Option<&'static str>,
    /// The agents to sign in with the account the person connected at instabox ([`login_name`]). Only for a create.
    pub agent_logins: Vec<&'static str>,
}

#[derive(Debug, Clone, Default)]
pub struct Command {
    /// The program and its arguments, run without a shell.
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    /// `None` for instabox's own 60 seconds.
    pub timeout: Option<Duration>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub truncated: bool,
}

/// A private port: its address, and the token that goes in [`LINK_COOKIE`].
#[derive(Clone, PartialEq, Eq)]
pub struct Link {
    pub url: String,
    pub token: String,
}

impl std::fmt::Debug for Link {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Link").field("url", &self.url).finish_non_exhaustive()
    }
}

/// `name` as instabox takes it: lowercase letters, digits and `-`, at most 63. Only one box of a workspace may have it.
pub fn machine_name(name: &str) -> String {
    names::slug(name, 63)
}

fn new_key() -> String {
    Uuid::new_v4().to_string()
}

pub struct InstaboxClient {
    http: Http,
}

/// Per source, held while a paused box is awake to be copied, so that a second copy doesn't find it half asleep.
static COPYING: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(Default::default);

impl std::fmt::Debug for InstaboxClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.http.fmt(f)
    }
}

impl InstaboxClient {
    pub fn new(base: &str, key: ApiKey, pause: Duration) -> Self {
        Self { http: Http::new(base, key, DIALECT, pause) }
    }

    fn read<T: DeserializeOwned>(&self, value: Value) -> Result<T, Failure> {
        serde_json::from_value(value).map_err(|error| {
            let message = self.http.clean(&format!("instabox sent an answer Kybern can't read: {error}"));
            Failure::new(FailureKind::Unreachable, "", message)
        })
    }

    pub async fn me(&self) -> Result<Me, Failure> {
        self.read(self.http.send(Call::get("/v1/me")).await?)
    }

    pub async fn usage(&self) -> Result<Usage, Failure> {
        self.read(self.http.send(Call::get("/v1/usage")).await?)
    }

    /// Refuse a key that can't change or delete boxes. A key can't read its own scopes, so this asks for two
    /// changes to a box that can't exist: "no such box" means the key was allowed to ask.
    pub async fn check_scope(&self) -> Result<(), Failure> {
        let write = Call::new(Method::DELETE, format!("/v1/machines/{NO_SUCH_BOX}/ports/1"));
        let delete =
            Call::new(Method::DELETE, format!("/v1/machines/{NO_SUCH_BOX}")).header("x-confirm-delete", "none").idempotent(new_key());
        for call in [write, delete] {
            match self.http.send(call).await {
                Err(failure)
                    if matches!(
                        failure.kind,
                        FailureKind::KeyLimited | FailureKind::KeyRefused | FailureKind::KeyExpired | FailureKind::Unreachable
                    ) =>
                {
                    return Err(failure);
                }
                _ => {}
            }
        }
        Ok(())
    }

    pub async fn get(&self, id: &str) -> Result<Machine, Failure> {
        self.read(self.http.send(Call::get(format!("/v1/machines/{}", segment(id)?))).await?)
    }

    /// The last changes to a box, the oldest first. Reading them never wakes it.
    async fn operations(&self, id: &str) -> Result<Vec<Operation>, Failure> {
        let mut answer = self.http.send(Call::get(format!("/v1/machines/{}/logs", segment(id)?)).query("tail", "1")).await?;
        self.read(answer["operations"].take())
    }

    /// Every box of the workspace, sleeping ones too; only those with the label when one is given.
    pub async fn list(&self, label: Option<(&str, &str)>) -> Result<Vec<Machine>, Failure> {
        let mut found = vec![];
        let mut cursor: Option<String> = None;
        loop {
            let mut call = Call::get("/v1/machines");
            if let Some((key, value)) = label {
                call = call.query("metadata", format!("{key}:{value}"));
            }
            if let Some(cursor) = &cursor {
                call = call.query("cursor", cursor.clone());
            }
            let mut answer = self.http.send(call).await?;
            let page: Vec<Machine> = self.read(answer["machines"].take())?;
            found.extend(page);
            let next = answer["nextCursor"].as_str().filter(|next| !next.is_empty()).map(str::to_string);
            if next.is_none() || next == cursor {
                return Ok(found);
            }
            cursor = next;
        }
    }

    /// The failure an operation or a box carries. It has a code but no HTTP status of its own.
    fn carried(&self, error: Option<&Value>, otherwise: &str) -> Failure {
        match error.filter(|error| error.is_object()) {
            Some(error) => self.http.refusal(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": error }), None),
            None => Failure::new(FailureKind::Unreachable, "", format!("instabox: {otherwise}")),
        }
    }

    /// Wait for an operation to end, and take its failure as this call's.
    async fn finish(&self, id: &str) -> Result<(), Failure> {
        let deadline = Instant::now() + CHANGE_DEADLINE;
        loop {
            // The service holds the answer back until the operation ends, 30 seconds at most.
            let call = Call::get(format!("/v1/operations/{}", segment(id)?)).query("wait", "25s").timeout(Duration::from_secs(45));
            let operation: Operation = self.read(self.http.send(call).await?)?;
            match operation.state.as_str() {
                "succeeded" => return Ok(()),
                "failed" => return Err(self.carried(operation.error.as_ref(), "the change failed without saying why.")),
                _ if Instant::now() >= deadline => {
                    return Err(Failure::new(FailureKind::Unreachable, "", "instabox: the sandbox didn't finish changing in time."));
                }
                _ => tokio::time::sleep(self.http.pause()).await,
            }
        }
    }

    /// Send a change to box `id`, waiting for the change that is in its way when there is one. The answer's
    /// operation is still running.
    async fn change(&self, id: &str, call: impl Fn() -> Call<'static>) -> Result<Operation, Failure> {
        let mut attempt = 1;
        loop {
            // A new idempotency key each time: the refused one would answer with the same refusal.
            match self.http.send(call().idempotent(new_key())).await {
                Ok(answer) => return self.read(answer),
                Err(failure) if failure.code == "operation_conflict" && attempt < CONFLICT_ATTEMPTS => {
                    match self.get(id).await?.operation_id {
                        // How it ended is for whoever asked for it.
                        Some(running) => _ = self.finish(&running).await,
                        None => tokio::time::sleep(self.http.pause()).await,
                    }
                    attempt += 1;
                }
                Err(failure) => return Err(failure),
            }
        }
    }

    fn settings(new: &NewMachine) -> Value {
        // None of the workspace's secrets.
        let mut body = json!({ "name": new.name, "metadata": new.metadata, "secrets": [] });
        if let Some(spec) = new.spec {
            body["vcpus"] = json!(spec.vcpus);
            body["memMiB"] = json!(spec.memory_mib);
        }
        body
    }

    /// Ask for a new box and answer its id. It is still starting then. The same `repeat_key` and box answers with
    /// the one the first call made.
    pub async fn create(&self, new: &NewMachine, repeat_key: &str) -> Result<String, Failure> {
        let mut body = Self::settings(new);
        body["vault"] = json!(false);
        if let Some(template) = new.template {
            body["templateId"] = json!(template);
        }
        if !new.agent_logins.is_empty() {
            body["agentLogins"] = json!(new.agent_logins);
        }
        let answer = self.http.send(Call::post("/v1/machines", body).idempotent(repeat_key).timeout(Duration::from_secs(60))).await?;
        self.made(self.read(answer)?)
    }

    fn made(&self, operation: Operation) -> Result<String, Failure> {
        match operation.machine_id {
            id if id.is_empty() => Err(Failure::new(FailureKind::Unreachable, "", "instabox's answer names no sandbox.")),
            id => Ok(id),
        }
    }

    /// Ask for a copy of `source`'s files and answer its id. It is still starting then. A paused source is
    /// woken for the copy and paused again.
    pub async fn fork(&self, source: &str, new: &NewMachine) -> Result<String, Failure> {
        let mut body = Self::settings(new);
        body["elsewhere"] = json!("allow");
        let path = format!("/v1/machines/{}/fork", segment(source)?);
        let copy = || self.change(source, || Call::post(path.clone(), body.clone()).timeout(Duration::from_secs(150)));

        let source_lock = COPYING.lock().unwrap().entry(source.to_string()).or_default().clone();
        let copying = source_lock.lock().await;
        if !matches!(self.get(source).await?.state.as_str(), "suspended" | "suspending") {
            drop(copying);
            return match copy().await {
                // Its files are only in storage now: a start brings them back to a host.
                Err(failure) if failure.code == "fork_unavailable" && self.get(source).await?.state == "stopped" => {
                    self.wake(source).await?;
                    let copied = copy().await;
                    let copied = self.copied(copied).await;
                    self.rest(source, "stop").await;
                    copied
                }
                other => self.made(other?),
            };
        }
        self.wake(source).await?;
        let copied = copy().await;
        let copied = self.copied(copied).await;
        self.rest(source, "suspend").await;
        copied
    }

    /// Wait until a copy no longer needs its source awake. A copy that failed is `ready`'s to report, by its id.
    async fn copied(&self, sent: Result<Operation, Failure>) -> Result<String, Failure> {
        let operation = sent?;
        let id = operation.id.clone();
        let machine = self.made(operation)?;
        if let Err(failure) = self.finish(&id).await {
            tracing::debug!(target: "kybern::sandbox", %failure, "a copy failed after it was accepted");
        }
        Ok(machine)
    }

    /// Put a source back to rest. A failure costs a little money, not the copy: the idle timer pauses it.
    async fn rest(&self, id: &str, verb: &'static str) {
        if let Err(failure) = self.lifecycle(id, verb).await {
            tracing::warn!(target: "kybern::sandbox", %failure, "a copied sandbox did not go back to sleep");
        }
    }

    async fn lifecycle(&self, id: &str, verb: &'static str) -> Result<(), Failure> {
        let path = format!("/v1/machines/{}/{verb}", segment(id)?);
        let operation = self.change(id, || Call::new(Method::POST, path.clone())).await?;
        self.finish(&operation.id).await
    }

    /// Wait for a box that was just made or woken to take commands.
    pub async fn ready(&self, id: &str) -> Result<Machine, Failure> {
        let deadline = Instant::now() + CHANGE_DEADLINE;
        loop {
            let machine = self.get(id).await?;
            if machine.is_up() {
                return Ok(machine);
            }
            if machine.is_gone() {
                return Err(self.gone());
            }
            if let Some(operation) = &machine.operation_id {
                self.finish(operation).await?;
            } else if matches!(machine.state.as_str(), "error" | "stopped" | "suspended") {
                return Err(self.carried(machine.last_error.as_ref(), "the sandbox didn't start."));
            }
            if Instant::now() >= deadline {
                return Err(Failure::new(FailureKind::Unreachable, "", "instabox: the sandbox didn't get ready in time."));
            }
            tokio::time::sleep(self.http.pause()).await;
        }
    }

    fn gone(&self) -> Failure {
        Failure::new(FailureKind::BoxGone, "not_found", "instabox: the sandbox was deleted.")
    }

    /// Bring a box back, whatever it is doing, and wait until it takes commands.
    pub async fn wake(&self, id: &str) -> Result<Machine, Failure> {
        // Pausing, then paused, then stopped by a restore that failed: three rounds are the longest way.
        for _ in 0..CONFLICT_ATTEMPTS {
            let machine = self.get(id).await?;
            let verb = match (machine.state.as_str(), &machine.operation_id) {
                // One that was just made says so until it first runs.
                ("stopped", Some(operation)) => {
                    _ = self.finish(operation).await;
                    continue;
                }
                // It starts only after a stop. Its next start says so when it fails the same way.
                ("error", _) => {
                    tracing::warn!(target: "kybern::sandbox", id, error = ?machine.last_error, "a sandbox broke at instabox, so it starts again");
                    self.lifecycle(id, "stop").await?;
                    continue;
                }
                ("suspended", _) => "resume",
                ("stopped", _) => "start",
                ("suspending" | "stopping", operation) => {
                    match operation {
                        Some(operation) => _ = self.finish(operation).await,
                        None => tokio::time::sleep(self.http.pause()).await,
                    }
                    continue;
                }
                _ => return self.ready(id).await,
            };
            let started = match verb {
                "start" if macs::is_mac(&machine.template) => self.start_mac(id).await,
                _ => self.lifecycle(id, verb).await,
            };
            match started {
                Ok(()) => return self.ready(id).await,
                // The paused memory is lost and the files are kept: the box is stopped now, and starts afresh.
                Err(failure) if failure.code == "restore_failed" => {}
                Err(failure) => return Err(failure),
            }
        }
        Err(Failure::new(FailureKind::Conflict, "", "instabox: the sandbox kept going back to sleep."))
    }

    /// Pause a box: its memory and files are kept, and nothing runs. A Mac is stopped.
    pub async fn suspend(&self, id: &str) -> Result<(), Failure> {
        let machine = self.get(id).await?;
        match machine.state.as_str() {
            "suspended" | "stopped" => Ok(()),
            "deleting" | "deleted" => Err(self.gone()),
            _ if macs::is_mac(&machine.template) => self.stop_mac(&machine).await,
            _ => self.lifecycle(id, "suspend").await,
        }
    }

    /// Erase a box and wait until it is. One that is already gone is no error.
    pub async fn delete(&self, id: &str) -> Result<(), Failure> {
        let path = format!("/v1/machines/{}", segment(id)?);
        let sent = self.change(id, || Call::new(Method::DELETE, path.clone()).header("x-confirm-delete", id)).await;
        let done = match sent {
            Ok(operation) => self.finish(&operation.id).await,
            Err(failure) => Err(failure),
        };
        match done {
            Err(failure) if failure.kind != FailureKind::BoxGone => Err(failure),
            _ => Ok(()),
        }
    }

    /// Run a command as the box's own user and wait for it, [`LONGEST_COMMAND`] at most. It stays out of the
    /// box's command history.
    pub async fn command(&self, id: &str, command: &Command) -> Result<CommandResult, Failure> {
        let mut body = json!({ "argv": command.argv, "noHistory": true });
        if let Some(timeout) = command.timeout {
            body["timeoutSeconds"] = json!(timeout.as_secs().max(1));
        }
        if let Some(cwd) = &command.cwd {
            body["cwd"] = json!(cwd);
        }
        if !command.env.is_empty() {
            body["envs"] = json!(command.env);
        }
        if let Some(stdin) = &command.stdin {
            body["stdin"] = json!(stdin);
        }
        // Without this header a long quiet command loses its connection.
        let call = Call::post(format!("/v1/machines/{}/exec", segment(id)?), body)
            .header("x-instabox-exec-keepalive", "1")
            .timeout(command.timeout.unwrap_or(LONGEST_COMMAND) + Duration::from_secs(60));
        let answer = self.http.send(call).await?;
        if answer["error"].is_object() {
            // It had already answered 200 to keep the connection when this happened.
            let status = answer["status"].as_u64().and_then(|status| StatusCode::from_u16(status as u16).ok());
            return Err(self.http.refusal(status.unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &answer, None));
        }
        self.read(answer)
    }

    /// Publish `port` for its token only, with a new token: whoever held the last one is cut off.
    pub async fn link(&self, id: &str, port: u16) -> Result<Link, Failure> {
        let body = json!({ "port": port, "name": "kybern", "access": "private", "rotateToken": true });
        let answer = self.http.send(Call::post(format!("/v1/machines/{}/ports", segment(id)?), body).repeatable()).await?;
        let text = |name: &str| answer[name].as_str().filter(|text| !text.is_empty()).map(str::to_string);
        let private = answer["access"].as_str() == Some("private");
        match (text("url").filter(|url| url.starts_with("https://")), text("token")) {
            (Some(url), Some(token)) if private => Ok(Link { url: url.trim_end_matches('/').to_string(), token }),
            _ => Err(Failure::new(FailureKind::Rejected, "", "instabox opened a port without a token, so Kybern didn't use it.")),
        }
    }

    /// Keep a box from pausing for `lasting`, an hour at most. Renewed by asking again with the same `lease`.
    pub async fn hold(&self, id: &str, lease: &str, lasting: Duration) -> Result<Option<DateTime<Utc>>, Failure> {
        let seconds = lasting.clamp(SHORTEST_LEASE, LONGEST_LEASE).as_secs();
        let path = format!("/v1/machines/{}/activity-leases/{}", segment(id)?, segment(lease)?);
        let answer = self.http.send(Call::new(Method::PUT, path).json(json!({ "ttlSeconds": seconds })).repeatable()).await?;
        Ok(answer["expiresAt"].as_str().and_then(|at| at.parse().ok()))
    }
}

impl InstaboxClient {
    /// Make the disk (`/data`) of a box `gb` large; a running one grows without a restart. Paid plans only: a free box's
    /// disk is fixed (`spec_not_allowed`).
    pub async fn grow_disk(&self, id: &str, gb: u32) -> Result<(), Failure> {
        self.update(id, json!({ "persistentDiskGiB": gb })).await.map(drop)
    }

    /// Change settings of a box. instabox wants a key for that too, though the same change ends the same twice.
    async fn update(&self, id: &str, settings: Value) -> Result<Machine, Failure> {
        let call = Call::new(Method::PATCH, format!("/v1/machines/{}", segment(id)?)).json(settings);
        self.read(self.http.send(call.idempotent(new_key())).await?)
    }
}

/// instabox's `{"error": {code, message, …}}`.
pub(super) fn read_error(status: StatusCode, body: &Value) -> Failure {
    let error = &body["error"];
    let text = |name: &str| error[name].as_str().unwrap_or_default();
    let (code, reason) = (text("code"), text("reason"));
    let kind = match code {
        "expired_key" | "api_key_expired" => FailureKind::KeyExpired,
        "missing_scope" | "insufficient_scope" | "permission_denied" => FailureKind::KeyLimited,
        "account_disabled" | "invite_required" => FailureKind::KeyRefused,
        "credit_exhausted"
        | "spend_limit_reached"
        | "subscription_required"
        | "payment_method_required"
        | "payment_failed"
        | "card_required" => FailureKind::OutOfCredit,
        // Too many commands at once is over in a moment; too many boxes is not.
        "quota_exceeded" if error["retryable"].as_bool() == Some(true) => FailureKind::RateLimited,
        "quota_exceeded" | "concurrency_limit" | "early_allowance_ended" => FailureKind::PlanLimit,
        "spec_not_allowed" => FailureKind::SizeNotAllowed,
        "template_not_allowed" => FailureKind::SystemNotAllowed,
        "template_limit" => FailureKind::SystemLimit,
        "rate_limited" => FailureKind::RateLimited,
        // With a reason it is a check for abuse that paused the box.
        "machine_cooldown" if reason.is_empty() => FailureKind::RunLimit,
        "machine_cooldown" => FailureKind::Paused,
        // An account that is bound to machines the service doesn't have.
        "no_capacity" if error["retryable"].as_bool() == Some(false) => FailureKind::NoPlace,
        "no_capacity" | "template_unavailable" | "kernel_unavailable" => FailureKind::NoCapacity,
        "fork_unavailable" if reason.starts_with("source_host_") => FailureKind::NoCapacity,
        "not_found" => FailureKind::BoxGone,
        _ => match status.as_u16() {
            401 => FailureKind::KeyRefused,
            402 => FailureKind::OutOfCredit,
            403 => FailureKind::KeyLimited,
            404 => FailureKind::BoxGone,
            409 => FailureKind::Conflict,
            429 => FailureKind::RateLimited,
            500.. => FailureKind::Unreachable,
            _ => FailureKind::Rejected,
        },
    };
    let mut message = match text("message") {
        "" => format!("HTTP {status}"),
        message => message.to_string(),
    };
    if !code.is_empty() {
        message = format!("{message} ({code})");
    }
    if !text("requestId").is_empty() {
        message = format!("{message} [{}]", text("requestId"));
    }
    let mut failure = Failure::new(kind, code, message);
    failure.retry_after = error["retryAfterSeconds"].as_u64().map(Duration::from_secs);
    failure.retryable = error["retryable"].as_bool().unwrap_or(false);
    failure
}

/// instabox, before an account is connected.
pub struct InstaboxKind {
    base: String,
    pause: Duration,
}

impl Default for InstaboxKind {
    fn default() -> Self {
        Self { base: BASE.into(), pause: PAUSE }
    }
}

impl InstaboxKind {
    /// instabox played by a local server.
    #[cfg(test)]
    pub fn at(base: &str) -> Self {
        Self { base: base.into(), pause: Duration::ZERO }
    }
}

impl SandboxServiceKind for InstaboxKind {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        DIALECT.label
    }

    fn connect(&self, api_key: &str) -> Arc<dyn SandboxService> {
        Arc::new(Instabox { client: InstaboxClient::new(&self.base, ApiKey::new(api_key), self.pause), ours: Ours::default() })
    }

    fn browser_connect(&self) -> Option<Arc<dyn BrowserConnect>> {
        Some(Arc::new(super::instabox_claim::Claims::new(&self.base)))
    }
}

/// One instabox account, or one of its workspaces.
struct Instabox {
    client: InstaboxClient,
    ours: Ours,
}

impl Instabox {
    /// Refuse a box that isn't Kybern's, asking only the first time.
    async fn known(&self, id: &str) -> ServiceResult<()> {
        if !self.ours.has(id) {
            let machine = self.client.get(id).await?;
            self.ours.check(id, &machine.metadata)?;
        }
        Ok(())
    }

    /// The box an earlier call made for `spec`.
    async fn made_before(&self, spec: &BoxSpec) -> ServiceResult<Option<BoxInfo>> {
        Ok(self.labelled(spec).await?.map(info))
    }

    async fn labelled(&self, spec: &BoxSpec) -> ServiceResult<Option<Machine>> {
        let found = self.client.list(Some((BOX_LABEL, &spec.id.to_string()))).await?;
        Ok(found.into_iter().find(|machine| !machine.is_gone() && label_of(&machine.metadata) == Some(spec.id)))
    }

    fn new_box(spec: &BoxSpec) -> ServiceResult<NewMachine> {
        let size = spec
            .size
            .as_deref()
            .map(|size| Spec::parse(size).ok_or_else(|| Failure::new(FailureKind::PlanLimit, "", format!("instabox has no size {size}."))));
        Ok(NewMachine {
            name: machine_name(&spec.name),
            metadata: labels_for(spec),
            spec: size.transpose()?,
            template: template(spec.system),
            agent_logins: vec![],
        })
    }

    /// `spec` was refused. The reason may be its name, for which instabox documents no code of its own: look who has it.
    /// A box with this very label is the one an earlier call made, which the list didn't have yet.
    async fn refused(&self, spec: &BoxSpec, failure: Failure) -> ServiceResult<BoxInfo> {
        if !matches!(failure.kind, FailureKind::Conflict | FailureKind::Rejected) {
            return Err(failure.into());
        }
        let name = machine_name(&spec.name);
        let taken = match self.client.get(&name).await {
            // It finds a box by its id too.
            Ok(machine) if machine.name == name => {
                if label_of(&machine.metadata) == Some(spec.id) && !machine.is_gone() {
                    return Ok(info(machine));
                }
                true
            }
            Ok(_) => false,
            // Whose it is stays hidden, such as from a key that sees its own boxes only.
            Err(unseen) if matches!(unseen.kind, FailureKind::BoxGone | FailureKind::KeyLimited) => {
                let words = format!("{} {}", failure.code, failure.message).to_lowercase();
                words.contains("name") && ["taken", "already", "in use", "exists", "unique"].iter().any(|word| words.contains(word))
            }
            Err(failure) => return Err(failure.into()),
        };
        Err(if taken { ServiceError::new(ServiceErrorKind::NameTaken, failure.message) } else { failure.into() })
    }

    /// Create a box with as many of the wanted agent sign-ins as the person has. instabox refuses a create that names one
    /// it can't give, makes nothing then, and doesn't say which one it was, so fewer are asked for until it agrees.
    async fn create_signed_in(&self, new: NewMachine, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        let mut refused = String::new();
        for agents in fewer_and_fewer(&spec.service_sign_ins, &spec.needed_sign_ins) {
            let mut new = new.clone();
            new.agent_logins = agents.iter().copied().filter_map(login_name).collect();
            new.metadata.insert(SIGN_INS_LABEL.into(), sign_ins_label(&agents));
            // A new key each time: instabox repeats a refusal for its key, also after the person connected the agent. What
            // keeps a repeat from making a second box is its label.
            let made = self.client.create(&new, &new_key()).await;
            if let Err(failure) = &made {
                // Its words are cleaned of the key already; they are all anyone will learn of why.
                tracing::info!(target: "kybern::sandbox", code = %failure.code, message = %failure.message, agents = ?new.agent_logins, "instabox refused a sandbox with agent sign-ins");
            }
            match made {
                // The same code can be about the name, which no other set of agents changes. Once is enough to look.
                Err(failure) if failure.code == "bad_request" => {
                    let first = std::mem::replace(&mut refused, failure.message.clone()).is_empty();
                    if first {
                        match self.refused(spec, failure).await {
                            Err(error) if error.kind == ServiceErrorKind::Other => {}
                            known => return known,
                        }
                    }
                }
                // This key may not use anybody's accounts.
                Err(failure) if failure.code == "permission_denied" => {
                    refused = failure.message;
                    break;
                }
                Err(failure) => return self.refused(spec, failure).await,
                Ok(id) => return self.made(id).await,
            }
        }
        Err(ServiceError::new(ServiceErrorKind::NoSignIns, refused))
    }

    /// The box that was just asked for. Its answer names it and nothing more.
    async fn made(&self, id: String) -> ServiceResult<BoxInfo> {
        Ok(info(self.client.get(&id).await?))
    }
}

/// Every set of `wanted` that has all of `needed`, the largest first. instabox has three agents, so seven at most.
fn fewer_and_fewer(wanted: &BTreeSet<ProviderKind>, needed: &BTreeSet<ProviderKind>) -> Vec<BTreeSet<ProviderKind>> {
    let wanted: Vec<_> = SIGN_INS.into_iter().filter(|agent| wanted.contains(agent)).collect();
    let mut sets: Vec<BTreeSet<_>> = (1..1u32 << wanted.len())
        .map(|bits| wanted.iter().enumerate().filter(|(at, _)| bits & (1 << at) != 0).map(|(_, agent)| *agent).collect())
        .filter(|set: &BTreeSet<_>| needed.is_subset(set))
        .collect();
    sets.sort_by_key(|set| std::cmp::Reverse(set.len()));
    sets
}

/// What instabox's reasons for a pause of its own mean (https://instabox.sh/docs/api-reference, `Operation.trigger`), as
/// [`read_error`] has it for the refusals that follow them.
fn paused_for(trigger: &str) -> ServiceError {
    let kind = match trigger {
        "credit" | "spend_cap" | "subscription_ended" | "payment_method" => ServiceErrorKind::OutOfCredit,
        "downgrade" | "members" | "early_allowance_ended" => ServiceErrorKind::PlanLimit,
        "max_run" => ServiceErrorKind::RunLimit,
        _ => ServiceErrorKind::Paused,
    };
    ServiceError::new(kind, format!("instabox paused the sandbox by itself ({trigger})."))
}

fn info(machine: Machine) -> BoxInfo {
    let state = match machine.state.as_str() {
        _ if machine.is_gone() => SandboxBoxState::Gone,
        "suspended" | "suspending" | "stopped" | "stopping" | "error" => SandboxBoxState::Asleep,
        _ if machine.is_up() => SandboxBoxState::Awake,
        _ => SandboxBoxState::Starting,
    };
    let is_mac = macs::is_mac(&machine.template);
    BoxInfo {
        work_dir: if is_mac { macs::work_dir(&machine) } else { WORK_DIR.into() },
        kybern_id: label_of(&machine.metadata),
        service_sign_ins: sign_ins_of(&machine.metadata),
        id: machine.id,
        name: machine.name,
        running_since: machine.run_started_at.filter(|_| state == SandboxBoxState::Awake),
        state,
        size: (machine.spec.vcpus > 0).then(|| if is_mac { macs::size_id(&machine.spec) } else { machine.spec.id() }),
    }
}

#[async_trait]
impl SandboxService for Instabox {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        DIALECT.label
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            copy: true,
            sleep: true,
            keep_awake: Some(LONGEST_LEASE),
            // Its memory is kept, but a resume that can't restore it starts from the files.
            programs_survive_sleep: false,
            // The address stays by the docs; a long sleep is untested, and every ask replaces the token.
            link_survives_sleep: false,
            service_sign_ins: &SIGN_INS,
            names_sign_ins: true,
            sign_ins_bring_others: false,
            activity_probe: Some(PROBES),
            grow_disk: Some(DiskGrowth { most_gb: MOST_DISK_GB, micros_per_gb_hour: Some(DISK_MICROS_PER_GB_HOUR) }),
            systems: &SYSTEMS,
        }
    }

    async fn check_account(&self) -> ServiceResult<Account> {
        let (me, usage, ()) = tokio::try_join!(self.client.me(), self.client.usage(), self.client.check_scope())?;
        Ok(Account {
            label: me.email.unwrap_or(me.login),
            plan: plan_text(me.org.as_ref().map(|org| org.tier.as_str()), usage.most_machines(), "in all"),
        })
    }

    async fn sizes(&self) -> ServiceResult<Vec<SizeFacts>> {
        // The first is what a box gets when no size is named.
        let allowed = self.client.me().await?.allowed_specs;
        let fact = |(index, spec): (usize, &Spec)| SizeFacts {
            id: spec.id(),
            cpus: spec.vcpus,
            memory_mb: spec.memory_mib,
            disk_gb: spec.disk_gib,
            price_micros_per_hour: Some((spec.dollars_per_hour() * 1e6).round() as i64),
            currency: Some("USD".into()),
            default: index == 0,
            mac: false,
        };
        Ok(allowed.iter().enumerate().map(fact).chain(macs::sizes()).collect())
    }

    async fn mac(&self) -> ServiceResult<SizeFacts> {
        self.mac_facts().await
    }

    /// None for a key known to be a shared workspace's. Of any other key instabox can't list them: a create that names
    /// them is the answer, where `403 permission_denied` says that the key may not use them.
    async fn agent_sign_ins(&self) -> ServiceResult<Option<BTreeSet<ProviderKind>>> {
        let shared = self.client.me().await?.org.and_then(|org| org.is_shared());
        Ok((shared == Some(true)).then(BTreeSet::new))
    }

    async fn create(&self, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        if spec.system == SandboxSystem::Iphone {
            return self.new_mac(spec).await;
        }
        let new = Self::new_box(spec)?;
        if let Some(made) = self.made_before(spec).await? {
            return Ok(made);
        }
        if !spec.service_sign_ins.is_empty() {
            return self.create_signed_in(new, spec).await;
        }
        // The key belongs to one request, and another name makes it another one.
        match self.client.create(&new, &format!("{}-{}", spec.id, new.name)).await {
            Ok(id) => self.made(id).await,
            Err(failure) => self.refused(spec, failure).await,
        }
    }

    async fn copy(&self, source: &str, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        let new = Self::new_box(spec)?;
        self.known(source).await?;
        if let Some(made) = self.made_before(spec).await? {
            return Ok(made);
        }
        match self.client.fork(source, &new).await {
            Ok(id) => self.made(id).await,
            Err(failure) => self.refused(spec, failure).await,
        }
    }

    async fn state(&self, id: &str) -> ServiceResult<BoxInfo> {
        match self.client.get(id).await {
            Ok(machine) => Ok(info(machine)),
            Err(failure) if failure.kind == FailureKind::BoxGone => Ok(super::gone(id, WORK_DIR)),
            Err(failure) => Err(failure.into()),
        }
    }

    async fn paused(&self, id: &str) -> ServiceResult<Option<ServiceError>> {
        let machine = self.client.get(id).await?;
        if !matches!(machine.state.as_str(), "suspended" | "suspending" | "stopped" | "stopping") {
            return Ok(None);
        }
        let by_itself = machine.auto_suspended_at.is_some();
        let operations = match self.client.operations(id).await {
            Err(failure) if !by_itself => return Err(failure.into()),
            operations => operations.unwrap_or_default(),
        };
        let power =
            |one: &&Operation| one.state != "failed" && matches!(one.kind.as_str(), "create" | "start" | "resume" | "stop" | "suspend");
        let why = match operations.iter().rev().find(power) {
            Some(last) if matches!(last.kind.as_str(), "stop" | "suspend") => last.trigger.as_deref().filter(|trigger| !trigger.is_empty()),
            Some(_) => None,
            None => by_itself.then_some("idle"),
        };
        Ok(why.map(paused_for))
    }

    async fn list(&self) -> ServiceResult<Vec<BoxInfo>> {
        // instabox finds a label by its value only, and each box has its own.
        Ok(self.client.list(None).await?.into_iter().map(info).filter(|found| found.kybern_id.is_some()).collect())
    }

    async fn wake(&self, id: &str) -> ServiceResult<BoxInfo> {
        self.known(id).await?;
        Ok(info(self.client.wake(id).await?))
    }

    async fn sleep(&self, id: &str) -> ServiceResult<()> {
        self.known(id).await?;
        Ok(self.client.suspend(id).await?)
    }

    async fn delete(&self, id: &str) -> ServiceResult<()> {
        match self.client.get(id).await {
            Ok(machine) => self.ours.check(id, &machine.metadata)?,
            Err(failure) if failure.kind == FailureKind::BoxGone => return Ok(()),
            Err(failure) => return Err(failure.into()),
        }
        Ok(self.client.delete(id).await?)
    }

    async fn run(&self, id: &str, command: &BoxCommand) -> ServiceResult<CommandOutput> {
        too_long(DIALECT.label, command, LONGEST_COMMAND)?;
        let Input { text, encoded } = shell_input(DIALECT.label, &command.stdin, LONGEST_INPUT)?;
        let mut argv = command.argv.clone();
        if encoded {
            argv = ["sh", "-c", r#"base64 -d | "$@""#, "sh"].map(str::to_string).into_iter().chain(argv).collect();
        }
        self.known(id).await?;
        let command = Command { argv, cwd: command.cwd.clone(), env: command.env.clone(), stdin: text, timeout: command.timeout };
        let result = self.client.command(id, &command).await?;
        Ok(command_status(result.exit_code, result.timed_out, result.truncated, result.stdout, result.stderr))
    }

    async fn open_link(&self, id: &str, port: u16) -> ServiceResult<PrivateLink> {
        self.known(id).await?;
        let link = self.client.link(id, port).await?;
        Ok(PrivateLink { url: link.url, cookies: vec![(LINK_COOKIE.into(), link.token)], headers: vec![] })
    }

    async fn keep_awake(&self, id: &str, wanted: Duration) -> ServiceResult<DateTime<Utc>> {
        self.known(id).await?;
        let until = self.client.hold(id, LEASE, wanted).await?;
        Ok(until.unwrap_or_else(|| Utc::now() + wanted.min(LONGEST_LEASE)))
    }

    async fn keep_mac(&self, id: &str) -> ServiceResult<DateTime<Utc>> {
        Instabox::keep_mac(self, id).await
    }

    async fn grow_disk(&self, id: &str, gb: u32) -> ServiceResult<()> {
        self.known(id).await?;
        Ok(self.client.grow_disk(id, gb.min(MOST_DISK_GB)).await?)
    }
}
