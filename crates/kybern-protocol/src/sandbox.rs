//! Threads whose agent runs in a sandbox: a cloud computer ("box") on the user's own account at a sandbox service.
//!
//! The thread is an ordinary one on its home machine; [`ThreadSandbox`] is the record added to it. Clients only ever
//! talk to the home machine, so one that doesn't know this record still lists, opens and replies to the thread. Who
//! owns what is in `docs/design/sandboxes.md`.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::rpc::{Problem, RpcError};
use crate::sandbox_agents::SandboxAgentSettings;
use crate::sandbox_cost::{SandboxLost, SandboxMonthlyLimit};
use crate::sandbox_sign_in::SandboxSignInFrom;
use crate::sandbox_systems::SandboxSystem;
use crate::{PermissionMode, ProjectId, ProviderKind, ThreadId, ThreadStatus};

/// `Problem.subject` of sandbox failures, so clients can word them (`packages/kybern-client/src/problems.ts`).
pub mod sandbox_subjects {
    /// Sandboxes are turned off in the settings.
    pub const OFF: &str = "sandbox_off";
    /// The service isn't connected on this machine.
    pub const NOT_CONNECTED: &str = "sandbox_not_connected";
    /// A machine that was removed had sandboxes at the service.
    pub const LEFT_BY_REMOVED: &str = "sandbox_left_by_removed";
    /// The service refused the API key.
    pub const KEY_REFUSED: &str = "sandbox_key_refused";
    pub const KEY_EXPIRED: &str = "sandbox_key_expired";
    /// The API key works, but lacks a right that Kybern needs.
    pub const KEY_LIMITED: &str = "sandbox_key_limited";
    pub const OUT_OF_CREDIT: &str = "sandbox_out_of_credit";
    /// The account's plan doesn't allow it (too many boxes, a size, a feature).
    pub const PLAN_LIMIT: &str = "sandbox_plan_limit";
    /// The service has no machine free right now.
    pub const NO_CAPACITY: &str = "sandbox_no_capacity";
    /// The account has nothing saved that a Mac with Xcode can start from.
    pub const NO_MAC: &str = "sandbox_no_mac";
    /// Too many requests or starts just now.
    pub const RATE_LIMITED: &str = "sandbox_rate_limited";
    /// The box no longer exists at the service.
    pub const BOX_GONE: &str = "sandbox_box_gone";
    /// A thread can't join this box: it is another project's, or it is being deleted.
    pub const BOX_UNAVAILABLE: &str = "sandbox_box_unavailable";
    /// The project can't be removed while threads of it have a box.
    pub const PROJECT_HAS_BOXES: &str = "sandbox_project_has_boxes";
    /// No sign-in for the thread's agent that a sandbox may use.
    pub const AGENT_SIGNED_OUT: &str = "sandbox_agent_signed_out";
    /// The box came without the thread's agent, and its installer failed there.
    pub const AGENT_NOT_INSTALLED: &str = "sandbox_agent_not_installed";
    /// The monthly limit is reached, and the user didn't allow another sandbox.
    pub const MONTHLY_LIMIT: &str = "sandbox_monthly_limit";
    /// The box has work that isn't saved, and the call would leave it behind.
    pub const UNSAVED: &str = "sandbox_unsaved";
    /// Kybern couldn't get the project ready in the box, whatever the service did.
    pub const NOT_READY: &str = "sandbox_not_ready";
    /// The call needs the box, and the box is asleep. Looking never wakes one.
    pub const ASLEEP: &str = "sandbox_asleep";
    /// The service or the box can't be reached.
    pub const UNREACHABLE: &str = "sandbox_unreachable";
    /// Kybern can't do this for a thread that runs in a sandbox.
    pub const UNSUPPORTED: &str = "sandbox_unsupported";
    /// The disk of a sandbox is almost full and can't grow.
    pub const DISK_FULL: &str = "sandbox_disk_full";
    /// Nobody decided yet which env files of the project may be copied to the service.
    pub const ENV_FILES: &str = "sandbox_env_files";
}

/// `ProblemAction.id`: open Settings → Sandboxes; `params.service` names the service it is about, when there is one.
pub const SANDBOX_SETTINGS_ACTION: &str = "sandbox_settings";
/// `ProblemAction.id`: `sandbox.retry` for the thread that shows the problem.
pub const SANDBOX_RETRY_ACTION: &str = "sandbox_retry";
/// `ProblemAction.id`: `sandbox.run_here` for the thread, with `params` added to the call.
pub const SANDBOX_RUN_HERE_ACTION: &str = "sandbox_run_here";

/// What a sandbox service says about a box.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxBoxState {
    /// Asked for, or being created, copied or woken.
    Starting,
    Awake,
    Asleep,
    /// Deleted, or it vanished at the service.
    Gone,
}

impl SandboxBoxState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Awake => "awake",
            Self::Asleep => "asleep",
            Self::Gone => "gone",
        }
    }
}

/// Where a sandbox thread is in its life: what the thread itself does, unless its box can't do anything. Threads that
/// share a box are asleep, starting or failed together, and working or idle each on its own.
///
/// ```text
/// starting → working ⇄ idle → asleep → (wake) → working
/// any stage → saving → deleted → (reply) → starting
/// any stage → failed
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxStage {
    /// Getting a box ready, or waking it; [`ThreadSandbox::step`] says which part.
    Starting,
    Working,
    Idle,
    Asleep,
    /// The work is being saved before the box is deleted.
    Saving,
    /// The box is gone and its work is saved here. A reply starts another one.
    Deleted,
    /// It could not start or come back; [`ThreadSandbox::problem`] says why. The messages are kept.
    Failed,
}

/// The part of starting that is under way, for the thread's one live status line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxStep {
    CreatingBox,
    Waking,
    // Kybern's own program is downloaded and installed there.
    PreparingBox,
    // Kybern's program there is an older one that this thread can't start with. It is replaced once other work there ends.
    Updating,
    Connecting,
    CopyingProject,
    // The user's skills; [`ThreadSandbox::progress`] counts them while that takes a while.
    CopyingSkills,
    // The box came without the thread's agent.
    InstallingAgent,
    SettingUp,
    SigningIn,
    Restoring,
    StartingAgent,
}

/// A step this version doesn't know is none: the thread then says that its sandbox is starting.
fn known_step<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<SandboxStep>, D::Error> {
    let step = Option::<Value>::deserialize(deserializer)?;
    Ok(step.and_then(|step| serde_json::from_value(step).ok()))
}

/// How much of a [`SandboxStep`] is done.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxProgress {
    pub done: u32,
    pub total: u32,
}

/// The sandbox record of a thread (`Thread.sandbox`). Only the home machine's daemon writes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadSandbox {
    /// The sandbox service's id, such as `instabox` or `boat`. Clients show an unknown one by its id.
    pub service: String,
    /// Kybern's own id of the box the thread is in. Threads of one project can share it. Absent before the first one and
    /// after it was deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub box_id: Option<Uuid>,
    /// What the box is called, here and at the service, such as `acme-web-2`. The same in every thread of the box. Absent
    /// without a box, and from an older daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The thread's folder in the box, once it has one. `Thread.cwd` is no folder at all for these threads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkout: Option<String>,
    /// How large the box is: an id from `sandboxes.sizes`. Absent: none was asked for, so it is the service's usual one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    /// What the box runs, when it isn't the standard system. The thread's next box has it too.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::sandbox_systems::known_system")]
    pub system: Option<SandboxSystem>,
    /// What the service last said about the box.
    pub state: SandboxBoxState,
    pub stage: SandboxStage,
    /// While `stage` is `starting`. One a newer daemon names reads as none.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "known_step")]
    pub step: Option<SandboxStep>,
    /// How far `step` is, when it has a real count, such as 40 of 190 skills.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<SandboxProgress>,
    /// While `stage` is `failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    /// Its box has a screen that `sandbox.screen.open` shows. It stays while the box sleeps. Absent: it has none, the box was
    /// never reached, or its daemon is older.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "known_screen")]
    pub screen: Option<SandboxScreen>,
    /// When `stage` began.
    pub since: DateTime<Utc>,
    /// Its box was made from nothing, because of the service's own agent sign-ins, which no copy has, or because of its
    /// system. So starting it takes longer: the project's setup steps run in it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub slow_start: bool,
    /// The sign-in the user chose for the agent when the sandbox was made ([`SandboxRequest::sign_in`]). It stays with the
    /// thread in every sandbox it gets. Absent: nobody chose, so it is the one the settings say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SandboxSignInFrom>,
}

impl ThreadSandbox {
    /// The record of a thread that was just asked to run in a sandbox.
    pub fn starting(service: impl Into<String>, now: DateTime<Utc>) -> Self {
        Self {
            service: service.into(),
            box_id: None,
            name: None,
            checkout: None,
            size: None,
            system: None,
            state: SandboxBoxState::Starting,
            stage: SandboxStage::Starting,
            step: Some(SandboxStep::CreatingBox),
            progress: None,
            problem: None,
            screen: None,
            since: now,
            slow_start: false,
            sign_in: None,
        }
    }
}

/// Run a new thread in a sandbox (`ThreadsCreateParams.sandbox`). It never falls back to this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxRequest {
    /// The sandbox service's id.
    pub service: String,
    /// Join this box, which has to be of the same project and service; it is woken when it sleeps. Absent: one that was
    /// made ahead of time (`sandboxes.create`) when the project has one there, else a new box.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub box_id: Option<Uuid>,
    /// How large the new box is: an id from `sandboxes.sizes`. Absent: the usual size. Not together with `box_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    /// What the new box runs, one of `SandboxServiceInfo.systems`. Absent: the standard system, and then one made ahead of
    /// time with another system is passed over. Not together with `box_id`: a box keeps what it has. Needs
    /// `sandbox.systems.v1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<SandboxSystem>,
    /// Which of the agent's two sign-ins the new box uses, whatever the settings say; the other one never takes over by
    /// itself. Absent: the one the settings say. Not together with `box_id`: a box keeps what it has. Needs
    /// `sandbox.sign_in_choice.v1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SandboxSignInFrom>,
    /// A new box, also when one was made ahead of time: the user chose so. Needs `sandboxes.ahead.v1`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub new: bool,
}

/// Sandboxes on this machine (Settings → Sandboxes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct SandboxSettings {
    /// Threads can run in sandboxes. On by default; nothing happens before a service is connected. Turning it off starts no new box; threads that already have one
    /// keep working.
    pub enabled: bool,
    /// Sandboxes get the user's GitHub login. Absent: when there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github: Option<bool>,
    /// The same for single projects, which wins over `github`.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub github_projects: BTreeMap<ProjectId, bool>,
    /// New sandboxes need the user's answer once this month's estimated cost reaches it. Absent: no limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub monthly_limit: Option<SandboxMonthlyLimit>,
    /// What agents may do with sandboxes by themselves. Whether they may at all is chosen per project
    /// (`sandboxes.project.update`), or asked in the thread.
    #[serde(skip_serializing_if = "SandboxAgentSettings::is_default")]
    pub agents: SandboxAgentSettings,
}

impl Default for SandboxSettings {
    fn default() -> Self {
        Self { enabled: true, github: None, github_projects: BTreeMap::new(), monthly_limit: None, agents: SandboxAgentSettings::default() }
    }
}

// ---- between the home machine and a box ----
//
// The home machine is the only client of a daemon in box mode, so these methods exist nowhere else. A thread, a project
// and a message have the same ids on both sides.

/// `box.open`: one more thread of the box's one project. Repeating it changes nothing that is there.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxOpenParams {
    pub project_id: ProjectId,
    pub project_name: String,
    /// The project's folder in the box, with its repository. It must be there.
    pub project_path: String,
    /// The thread's own checkout: the project's folder itself, or a worktree of it, which is made when it isn't there.
    pub checkout_path: String,
    /// The branch the thread works on there, made from `base_branch` (absent: what is checked out) when it is new.
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    pub thread_id: ThreadId,
    pub title: String,
    /// The box uses its default account for it.
    pub provider: ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub permission_mode: PermissionMode,
    /// The box has no login for the project's origin, so its pushes there are made by the home machine.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub push_through_home: bool,
    /// The project is a group: its repositories, each at its path in the project's folder and in the checkout.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<BoxMember>,
}

/// One repository of a group in a box.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxMember {
    /// As in [`ProjectMember::path`].
    pub path: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub push_through_home: bool,
    /// It was not there on the home machine, so it isn't in the box either.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxOpenResult {
    /// The identity this box daemon made on its first start.
    pub identity: String,
    pub version: String,
    /// The thread's status in the box. Events after `head_seq` can change it.
    pub status: ThreadStatus,
    pub head_seq: crate::EventSeq,
    /// The daemon's last starts, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub starts: Vec<BoxDaemonStart>,
    /// The box has a screen.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "known_screen")]
    pub screen: Option<SandboxScreen>,
}

/// One start of a box daemon. A box that lost power can come back without its last events, and numbers new ones the same.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxDaemonStart {
    pub id: Uuid,
    /// The newest event it found.
    pub head_seq: crate::EventSeq,
}

/// Notification with which a box asks its home machine for something: a [`BoxRequest`]. The answer is `box.answer`.
pub const BOX_REQUEST_NOTIFICATION: &str = "box.request";

/// The only things a box may ask for. Anything else it sends is ignored or refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BoxRequestKind {
    /// Call an allowed Kybern tool as the thread.
    Tool,
    /// Call an allowed MCP server.
    Mcp,
    /// Take commits for the thread's branch.
    Push,
    /// Renew the agent's short-lived sign-in.
    RenewSignIn,
    /// Show the user a web page that a program there wants to open. Only they open it.
    OpenPage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxRequest {
    pub id: Uuid,
    /// The thread it is for. The home machine refuses one it didn't place in this box.
    pub thread_id: ThreadId,
    pub kind: BoxRequestKind,
    #[serde(default)]
    pub params: Value,
}

/// `box.answer`: exactly one of `result` and `error`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BoxAnswerParams {
    pub id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

// ---- saving, sleeping, deleting ----

/// `data.kind` of a `provider_notice` about the thread's sandbox. It has no turn: nothing in the thread ran for it.
/// `data.lost` ([`SandboxLost`]) is there when it is about a sandbox that vanished.
pub const SANDBOX_NOTICE_KIND: &str = "sandbox";

/// `ProblemAction::id` that leads to deleting sandboxes; `params.threads` has one thread of each.
pub const SANDBOX_DELETE_ACTION: &str = "sandbox_delete";

/// `sandbox.get`: what a client shows about a thread's sandbox, and names before it is deleted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxGetParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxGetResult {
    /// Every thread in the same sandbox, this one included. "Delete sandbox" is about all of them. Empty when the
    /// thread has no sandbox now; its next message makes one.
    pub threads: Vec<ThreadId>,
    /// The titles of `threads`: a client lists no agents, and the question names them. Absent from an older daemon.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub titles: BTreeMap<ThreadId, String>,
    /// The threads with work that isn't saved on this computer yet.
    pub unsaved: Vec<ThreadId>,
    /// The same threads, with the time after which nothing was saved: what deleting the sandbox without saving would
    /// lose. Show it before asking for that, and send exactly what was shown as `SandboxDeleteParams::without_saving`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unsaved_work: Vec<SandboxUnsavedWork>,
    /// Deleting it was asked for, and it waits for `unsaved_work` to be saved. Asking again is then about deleting it
    /// without saving.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleting: bool,
    /// When this thread's work was last saved on this computer. Absent: never.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_at: Option<DateTime<Utc>>,
    /// The branch the saved work was on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// What the last save left behind, at most a few hundred entries.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub left_out: Vec<SandboxLeftOut>,
    /// The thread's last sandbox vanished at the service: whether anything was lost with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lost: Option<SandboxLost>,
}

/// What a thread did in its sandbox that isn't on this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxUnsavedWork {
    pub thread_id: ThreadId,
    /// Everything after this is only in the sandbox. Absent: nothing was ever saved, so all of the thread's work is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_at: Option<DateTime<Utc>>,
}

/// Something in a sandbox that is not saved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxLeftOut {
    pub path: String,
    /// `secret`, `too_large`, `unsafe_path`, `nested_repository`, `unreadable`, `unfinished_merge` or `stash`.
    pub reason: String,
}

/// Whose screen a thread sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxScreen {
    /// The threads of the box share one.
    Shared,
    /// Each agent session has its own (t3os).
    Own,
}

/// A kind of screen that a newer daemon names reads as none.
pub(crate) fn known_screen<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<SandboxScreen>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// `sandbox.screen.open`: watch the screen of a thread's sandbox. It never wakes one. What is shown, and what goes wrong, comes on
/// the stream itself, because the first time the sandbox has to get the program that sends its picture.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxScreenOpenParams {
    pub thread_id: crate::ThreadId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxScreenOpenResult {
    /// Lets one client watch. `sandbox.screen.control` lets it use the mouse and keyboard too, `previews.close` ends it.
    pub ticket: String,
    /// The ticket's address on this daemon, `/screen/<ticket>`. The picture is the WebSocket `stream` below it, a dropped file
    /// is a `POST` to `file`.
    pub path: String,
}

/// `sandbox.screen.control`: this ticket may use the mouse, the keyboard, the clipboard and drop files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxScreenControlParams {
    pub thread_id: crate::ThreadId,
    pub ticket: String,
}

/// `sandbox.wake`: wake a sleeping sandbox because somebody wants to look at it. It answers once the sandbox can be used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxWakeParams {
    pub thread_id: crate::ThreadId,
}

/// `sandbox.sleep`: save what is unsaved, then put the sandbox to sleep.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSleepParams {
    pub thread_id: ThreadId,
}

/// `sandbox.delete`: save every thread in it, then delete the sandbox. The threads stay. It is kept, and saving is tried
/// again, for as long as a thread can't be saved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxDeleteParams {
    pub thread_id: ThreadId,
    /// The threads the user was told about, from [`SandboxGetResult::threads`]. Refused when others joined since.
    pub threads: Vec<ThreadId>,
    /// The way out when saving keeps failing: delete it although this work, from [`SandboxGetResult::unsaved_work`], is
    /// lost. Refused when more than that would be lost now. Only ever the user's own answer to being shown it: no agent
    /// and nothing automatic may send this.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub without_saving: Vec<SandboxUnsavedWork>,
}

/// `sandbox.check_out`: put a thread's saved work into a new worktree on this computer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxCheckOutParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxCheckOutResult {
    pub path: String,
    pub branch: String,
}

// Between the home machine and a box. What a save holds is `sandbox/save.rs` in the daemon; here it is only passed on.

/// `box.commits`: the newest commits a thread's checkout knows, so neither side sends what the other has.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxCommitsParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxCommitsResult {
    pub commits: Vec<String>,
    /// For a group, the commits of each repository instead, by member path.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub members: std::collections::BTreeMap<String, Vec<String>>,
}

/// `box.save`: write a save of a thread, for the home machine to fetch. Answered with a [`BoxJobResult`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxSaveParams {
    pub thread_id: ThreadId,
    /// Names this save, so asking again waits for it instead of starting another.
    pub job: Uuid,
    /// What the home machine has already.
    pub known: Value,
    /// Names of folders with build output, which stay behind.
    pub generated: Vec<String>,
}

/// `box.restore`: put the save whose files were sent ahead into a new box's checkout. Answered with a [`BoxJobResult`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxRestoreParams {
    pub thread_id: ThreadId,
    pub job: Uuid,
    pub manifest: Value,
    /// The commits the save's files build on.
    pub known: Vec<String>,
    /// What the agent reads first when it can't continue its own conversation.
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxJobResult {
    /// The outcome; absent while it still runs. Ask again then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<Value>,
}

/// `box.leave`: stop everything of a thread and remove its checkout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxLeaveParams {
    pub thread_id: ThreadId,
}

/// `box.redirect`: the browser came back from a page that a program in the box had asked to open (`open_page`). The box
/// hands the request to that program, on its own loopback `port`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxRedirectParams {
    pub thread_id: ThreadId,
    pub port: u16,
    /// The path and query alone.
    pub path_and_query: String,
}

/// `box.activity`: what uses each thread's checkout besides turns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxActivityResult {
    pub threads: Vec<BoxThreadActivity>,
    /// The disk with the box's work folder. Absent from an older box daemon, or when it can't tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk: Option<BoxDisk>,
    /// How long ago a person last did something in the box by another way than Kybern, such as the service's terminal or
    /// SSH. Absent from an older box daemon, or when nothing shows that somebody was there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visitor_idle_seconds: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxDisk {
    pub free_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxThreadActivity {
    pub thread_id: ThreadId,
    pub terminals: u32,
    pub previews: u32,
    /// Background tasks of the agent.
    pub jobs: u32,
}

#[cfg(test)]
mod step_tests {
    use super::*;

    #[test]
    fn a_step_a_newer_daemon_names_reads_as_none() {
        let mut sandbox = serde_json::to_value(ThreadSandbox::starting("boat", Utc::now())).unwrap();
        sandbox["step"] = "copying_skills".into();
        sandbox["progress"] = serde_json::json!({ "done": 40, "total": 190 });
        let read: ThreadSandbox = serde_json::from_value(sandbox.clone()).unwrap();
        assert_eq!((read.step, read.progress), (Some(SandboxStep::CopyingSkills), Some(SandboxProgress { done: 40, total: 190 })));
        sandbox["step"] = "warming_up".into();
        assert_eq!(serde_json::from_value::<ThreadSandbox>(sandbox).unwrap().step, None);
    }
}
