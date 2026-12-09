//! Schedules (#297): a prompt the daemon runs on a chosen harness, model and machine at set times.
//!
//! A schedule lives on the daemon of its home machine, which computes the next run, fires it once per due time
//! and records every run. A schedule whose Runs on names a fixed machine has that machine as its home when the
//! machine lists `schedules.home.v1` (created there, moved there when Runs on changes, `peer.schedules.adopt`);
//! otherwise, and for "this computer" and "any machine", its home is the machine where it was made. The
//! methods are in `methods.rs`.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::{PermissionMode, ProjectId, ProviderInstance, ThreadId};
use crate::network::{GroupMatch, RepoIdentity};

pub type ScheduleId = uuid::Uuid;
pub type ScheduleRunId = uuid::Uuid;

/// Notification sent to every orchestration reader after a schedule or one of its runs changed.
pub const SCHEDULES_CHANGED_NOTIFICATION: &str = "schedules.changed";

/// When a schedule runs. Wall-clock rules (`daily`, `weekly`, `cron`) are read in the schedule's
/// `time_zone`, so 09:00 stays 09:00 across daylight-saving changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleTiming {
    /// One run at this moment.
    Once { at: DateTime<Utc> },
    /// Every `hours` hours of elapsed time, counted from `from`.
    EveryHours { hours: u32, from: DateTime<Utc> },
    /// Every day at `time` (`HH:MM`).
    Daily { time: String },
    /// On the chosen weekdays (0 is Sunday) at `time` (`HH:MM`).
    Weekly { days: Vec<u8>, time: String },
    /// A five-field cron line: minute, hour, day of month, month, day of week.
    Cron { expr: String },
}

/// Which machine a run starts on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleMachine {
    /// The schedule's home machine.
    Home,
    /// Always this member of the network.
    Fixed { machine_id: String, name: String },
    /// Any online machine with the project, the home machine first.
    Any,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleThreadPolicy {
    /// Every run is a message in one kept thread.
    Continue,
    /// Every run starts its own thread.
    #[default]
    NewEach,
    /// Every run is a message in one kept thread, in a new agent session: the thread shows a "New session"
    /// divider before it, and the agent starts without the earlier runs' context (T3 Code's `fresh_session`).
    FreshSession,
}

impl ScheduleThreadPolicy {
    /// Runs go to one kept thread.
    pub fn keeps_thread(self) -> bool {
        matches!(self, Self::Continue | Self::FreshSession)
    }
}

/// What happens to a due time that passed while the daemon was off or asleep.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleMissed {
    /// Run once when the daemon is back, however many times were missed.
    #[default]
    RunOnce,
    /// Skip them and wait for the next time.
    Skip,
}

/// Everything a person sets on a schedule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleDraft {
    /// Empty: the prompt's first line.
    #[serde(default)]
    pub name: String,
    pub prompt: String,
    pub project_id: ProjectId,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    pub machine: ScheduleMachine,
    pub timing: ScheduleTiming,
    /// IANA name, such as `Europe/Berlin`. Empty: the home machine's zone.
    #[serde(default)]
    pub time_zone: String,
    #[serde(default)]
    pub thread_policy: ScheduleThreadPolicy,
    #[serde(default)]
    pub missed: ScheduleMissed,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
}

fn enabled_default() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Schedule {
    pub id: ScheduleId,
    pub name: String,
    pub prompt: String,
    pub project_id: ProjectId,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    pub machine: ScheduleMachine,
    pub timing: ScheduleTiming,
    pub time_zone: String,
    pub thread_policy: ScheduleThreadPolicy,
    pub missed: ScheduleMissed,
    pub enabled: bool,
    /// The next due time; `None` when paused or when a one-time schedule has run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<DateTime<Utc>>,
    /// `continue`: the kept thread, once the first run made it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The machine the kept thread is on; empty for the home machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_machine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<ScheduleRun>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// The machine that keeps this schedule (stores it and fires its timer), as that machine's daemon says.
    /// Empty from a daemon outside a network or from before `schedules.home.v1`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub home_machine_id: String,
}

impl Schedule {
    pub fn draft(&self) -> ScheduleDraft {
        ScheduleDraft {
            name: self.name.clone(),
            prompt: self.prompt.clone(),
            project_id: self.project_id,
            provider: self.provider.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            permission_mode: self.permission_mode,
            machine: self.machine.clone(),
            timing: self.timing.clone(),
            time_zone: self.time_zone.clone(),
            thread_policy: self.thread_policy,
            missed: self.missed,
            enabled: self.enabled,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunTrigger {
    /// At its due time.
    Scheduled,
    /// Late, after the daemon was off or asleep at the due time.
    CatchUp,
    /// Run now.
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunOutcome {
    /// Claimed and being started. A daemon that stops here marks it failed when it is back (T3 Code's rule).
    Starting,
    /// The thread got the prompt (or queued it behind the turn in progress).
    Started,
    /// Nothing ran; `reason` says why.
    Skipped,
    /// It did not start, or its turn failed or was stopped; `reason` says why.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleRun {
    pub id: ScheduleRunId,
    pub schedule_id: ScheduleId,
    /// The due time it ran for; `None` for Run now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<DateTime<Utc>>,
    /// How many due times this run stands for (missed ones coalesce into one run).
    #[serde(default = "one")]
    pub occurrences: u32,
    pub trigger: ScheduleRunTrigger,
    pub started_at: DateTime<Utc>,
    /// Where it ran (or would have); empty for the home machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine_id: String,
    #[serde(default)]
    pub machine_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub outcome: ScheduleRunOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// When its turn ended (completed, failed or stopped), here or as the machine that ran it reported. A run
    /// that ended takes no further report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<DateTime<Utc>>,
}

fn one() -> u32 {
    1
}

// ---- method params ----

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesListParams {
    /// Only this project's schedules.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesListResult {
    pub schedules: Vec<Schedule>,
    /// The home machine's time zone, for new schedules.
    pub time_zone: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleRef {
    pub id: ScheduleId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesGetParams {
    pub id: ScheduleId,
    /// Newest runs first; default 50.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleDetail {
    pub schedule: Schedule,
    pub runs: Vec<ScheduleRun>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesUpdateParams {
    pub id: ScheduleId,
    pub draft: ScheduleDraft,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesSetEnabledParams {
    pub id: ScheduleId,
    pub enabled: bool,
}

/// `schedules.move`: hand a schedule to another machine of the network, which keeps and fires it from then on
/// (`schedules.home.v1`). Its settings (with `draft`'s changes) and run history go along; the copy here is
/// deleted once that machine has it. The result is the schedule as the new home stores it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesMoveParams {
    pub id: ScheduleId,
    /// The new home.
    pub machine_id: String,
    /// Changes saved with the move, as `schedules.update` takes them (`project_id` is this machine's). Absent: the
    /// settings as they are, running on the new home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<ScheduleDraft>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesPreviewParams {
    pub timing: ScheduleTiming,
    /// Empty: the home machine's zone.
    #[serde(default)]
    pub time_zone: String,
    /// How many times to list; default 3, at most 10.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesPreviewResult {
    pub times: Vec<DateTime<Utc>>,
    /// Why the timing is not valid, worded for a person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesChangedNotification {
    /// The schedule after the change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Schedule>,
    /// Set instead of `schedule` when one was deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_id: Option<ScheduleId>,
}

/// `peer.schedules.start`: the home machine asks another member to start one run. The target finds its
/// own checkout of the repository, then starts (or, with `continue_thread`, continues) an ordinary thread.
/// `thread_id` and `message_id` are fixed by the home machine, so a repeated request starts nothing new.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesStartParams {
    pub repo: RepoIdentity,
    /// The project's name on the home machine, to choose between several checkouts.
    #[serde(default)]
    pub project_name: String,
    pub launch: ScheduleLaunch,
    /// Set for a group project (to targets listing `schedules.group.v1`): the run starts in the target's copy of
    /// this group rather than in a checkout of `repo`, which is then the group's primary member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupMatch>,
}

/// One run as the machine that starts it needs it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleLaunch {
    pub schedule_id: ScheduleId,
    pub schedule_name: String,
    pub prompt: String,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// The id a new thread gets.
    pub thread_id: ThreadId,
    pub message_id: uuid::Uuid,
    /// Continue this thread instead of starting one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_thread: Option<ThreadId>,
    /// Start the continued thread's run in a new agent session (`threads.session.clear` first). Sent only to a
    /// machine that lists `schedules.fresh_session.v1`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fresh_session: bool,
    /// The home machine's run: when its turn ends, the target reports how with `peer.schedules.report`. Sent only
    /// to a machine that lists `schedules.report.v1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<ScheduleRunId>,
}

/// `peer.schedules.report`: the machine that ran a run tells its home machine how the run's turn ended. Queued in
/// the runner's outbox (it waits for a home machine that is offline) and idempotent: a run that ended already, or
/// whose schedule was deleted, takes nothing from it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesReportParams {
    pub schedule_id: ScheduleId,
    pub run_id: ScheduleRunId,
    pub thread_id: ThreadId,
    /// Why the turn failed or was stopped; `None` when it completed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
}

/// `peer.schedules.adopt`: another machine hands this one a schedule to keep and fire (`schedules.home.v1`), new
/// or moved with its run history. This machine finds its own checkout of the project, as `peer.schedules.start`
/// does, and stores the schedule under the same id; a repeated request replaces the copy it stored. Machine ids in
/// the schedule and its runs are the sender's view: empty means the sender.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesAdoptParams {
    pub repo: RepoIdentity,
    /// The project's name on the sending machine, to choose between several checkouts.
    #[serde(default)]
    pub project_name: String,
    pub schedule: Schedule,
    /// Its runs, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<ScheduleRun>,
    /// Set for a group project (as `PeerSchedulesStartParams::group`): the schedule is kept with this machine's copy of
    /// the group, and `repo` is the group's primary member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupMatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleLaunchResult {
    Started {
        thread_id: ThreadId,
    },
    /// The kept thread is still busy with the previous run.
    Busy,
}

// ---- agents (`kybern_schedule`, `kybern_schedules_list`, `kybern_schedule_delete`, `kybern_schedule_run_now`) ----

/// `tool_name` of the daemon-raised approval behind `kybern_schedule` when it creates a schedule. Creating always asks,
/// in every permission mode (Full access included): the card shows the proposed schedule in plain words, and the user
/// can edit the name and the prompt, choose another computer, or open it in the schedule editor, then approve or
/// decline. Edits, pauses and resumes of an existing schedule ask nothing.
///
/// `input` is a [`ScheduleProposalInput`]. The answer is `ApprovalDecision::Submit { response: {"draft": <ScheduleDraft>} }`
/// (the user's final schedule, in the terms `schedules.create` takes on the thread's machine), `AllowOnce` or
/// `AllowAlways` (the proposal as it is: what a client that doesn't know this card sends from its Allow button), or
/// `Deny`.
pub const SCHEDULE_PROPOSAL_TOOL: &str = "kybern_schedule_proposal";

/// The `input` of a [`SCHEDULE_PROPOSAL_TOOL`] approval.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleProposalInput {
    /// The proposed schedule, as `schedules.create` takes it on the thread's machine.
    pub draft: ScheduleDraft,
    /// The same schedule in plain words, one line per row of the card.
    pub words: ScheduleProposalWords,
    /// The next due times, at most three; empty for a timing that has none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub next_runs: Vec<DateTime<Utc>>,
    /// The computers the card offers to run it on: this computer, any computer, then the network's other members.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub computers: Vec<ScheduleComputerChoice>,
}

/// A proposed schedule in plain words, for any client (older ones show `input` as it is).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleProposalWords {
    pub name: String,
    pub prompt: String,
    /// When it runs, such as "Every weekday at 09:00 (Europe/Berlin)".
    pub timing: String,
    /// Where it runs, such as "fedora (this computer)".
    pub computer: String,
    pub project: String,
    /// Harness, account, model and effort, such as "Claude Code · Claude Haiku 4.5 · Low".
    pub agent: String,
    /// The model's display name from the harness's model catalog ("Claude Haiku 4.5"), when the catalog names it.
    /// `agent` already uses it; this is for a client that lays out the agent itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    pub permissions: String,
    /// What each run does with threads.
    pub each_run: String,
    /// What happens to a run that can't start on time.
    pub if_missed: String,
}

/// One computer a proposal card offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleComputerChoice {
    pub machine: ScheduleMachine,
    pub label: String,
    /// The machine can't be reached now; a run there would be skipped.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub offline: bool,
    /// The time zone the schedule takes when this computer is chosen: the zone of the machine that would keep it.
    /// Absent when the zone was set on purpose (or the timing is an instant), so it stays as the draft has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

/// What an agent changes on an existing schedule (`kybern_schedule` with an id, `kybern_schedule_delete`,
/// `kybern_schedule_run_now`). None of it changes the harness, account, model, effort or permission mode.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleAgentChange {
    /// Replace the given fields; `enabled` pauses or resumes.
    Update {
        patch: ScheduleAgentPatch,
    },
    Delete,
    RunNow,
}

/// The fields an agent may change on a schedule. Absent fields stay as they are.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleAgentPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timing: Option<ScheduleTiming>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// In the terms of the machine that keeps the schedule: `home` is that machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<ScheduleMachine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_policy: Option<ScheduleThreadPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missed: Option<ScheduleMissed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// `peer.schedules.list` (`schedules.agent.v1`): the schedules this machine keeps, for an agent's
/// `kybern_schedules_list` on another machine. A read: nothing is created here, no inbound thread either.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesListParams {
    /// Only this schedule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<ScheduleId>,
    /// Recent runs per schedule, newest first; default 5, at most 20.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesListResult {
    pub schedules: Vec<PeerListedSchedule>,
    /// This machine's time zone.
    #[serde(default)]
    pub time_zone: String,
}

/// One schedule with what the asking machine needs to match its project and show its runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerListedSchedule {
    pub schedule: Schedule,
    /// The schedule's project here.
    pub project_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<RepoIdentity>,
    /// A group's members' identities.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoIdentity>,
    /// Its recent runs, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<ScheduleRun>,
}

/// `peer.schedules.change` (`schedules.agent.v1`): an agent on another machine changes one of the schedules this machine
/// keeps. Checked here as for an agent of this machine: the schedule's permission mode must be no wider than
/// `caller_mode`, and Run now needs Full access. A schedule this machine doesn't keep is `not_found`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesChangeParams {
    pub id: ScheduleId,
    pub change: ScheduleAgentChange,
    /// The permission mode of the calling agent's thread.
    pub caller_mode: PermissionMode,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesChangeResult {
    /// The schedule after an update (it may have moved to another machine).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Schedule>,
    /// The run Run now started (or skipped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<ScheduleRun>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}
