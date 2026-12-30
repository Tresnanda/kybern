//! What sandboxes cost, the monthly limit, and what a thread can do when its sandbox failed (`sandboxes.cost`,
//! `sandbox.retry`, `sandbox.run_here`).
//!
//! Every amount is an estimate: running time times the service's hourly price. Services also bill for disks, traffic and
//! minimum times. Amounts are whole numbers in millionths of a currency.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::sandbox::SandboxLeftOut;
use crate::{PermissionMode, ProjectId, Thread, ThreadId};

/// The `tool_name` of the card that asks before a sandbox is created at the monthly limit. Its input is a
/// [`SandboxLimitCardInput`]. Answer with `Submit { response: {"allow_once": true} }`, or `{"limit_micros": <new limit>}`
/// to raise it, or `Deny`: the messages stay, and the thread shows as failed.
pub const SANDBOX_LIMIT_TOOL: &str = "kybern_sandbox_limit";

fn usd() -> String {
    "USD".into()
}

/// How much sandboxes may cost in a month (`SandboxSettings.monthly_limit`). It counts what the sandboxes of all the user's
/// machines cost, and stops new ones only: a sandbox that exists goes on and wakes as before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxMonthlyLimit {
    /// In millionths of `currency`.
    pub micros: i64,
    /// ISO 4217 code. Cost in another currency isn't counted.
    #[serde(default = "usd")]
    pub currency: String,
    /// IANA name of the time zone in which a month begins. Absent: this machine's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

/// `sandboxes.cost`: the estimated cost of the user's sandboxes, by default in the current month. A machine that can't be
/// reached counts with what it said last this month.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct SandboxesCostParams {
    /// Count from here instead of from the start of the month.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<DateTime<Utc>>,
    /// Count up to here instead of up to now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<DateTime<Utc>>,
    /// IANA name of the time zone in which the month begins. Absent: the limit's, or this machine's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxMoney {
    /// ISO 4217 code.
    pub currency: String,
    /// In millionths of `currency`.
    pub micros: i64,
}

/// An estimate.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSpend {
    /// One for each currency, never converted. Empty: nothing ran, or no price is known.
    pub amounts: Vec<SandboxMoney>,
    /// Kybern missed a part: a machine was off when a sandbox stopped or can't be reached now, or a price is unknown. Show
    /// "at least".
    pub at_least: bool,
    pub running_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceCost {
    pub service: String,
    /// The service's own spelling.
    pub service_name: String,
    pub cost: SandboxSpend,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxProjectCost {
    /// This machine's project. One that only another machine has keeps the id it has there.
    pub project_id: ProjectId,
    /// Absent when the project was removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub cost: SandboxSpend,
}

/// One sandbox, however many threads share it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxBoxCost {
    pub box_id: Uuid,
    pub service: String,
    pub project_id: ProjectId,
    /// Kybern set it up ahead, to start others from. No thread runs in it.
    pub prepared: bool,
    /// Every thread that was ever in it.
    pub threads: Vec<ThreadId>,
    /// It runs now, as far as is known.
    pub awake: bool,
    pub cost: SandboxSpend,
}

/// What one day cost.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxDayCost {
    /// `2026-12-30`, in the time zone the month is counted in.
    pub date: String,
    pub cost: SandboxSpend,
}

/// Where the month stands against the limit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxLimitStatus {
    pub limit: SandboxMonthlyLimit,
    /// The estimated cost this month, in millionths of the limit's currency.
    pub spent_micros: i64,
    /// What new sandboxes are counted for beyond that: each for its whole first hour, so several that start together
    /// can't all slip under the limit.
    pub held_micros: i64,
    pub left_micros: i64,
    pub at_least: bool,
    /// A new sandbox needs the user's answer.
    pub reached: bool,
    pub month_start: DateTime<Utc>,
    pub month_end: DateTime<Utc>,
}

/// Rows are sorted by cost, the highest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesCostResult {
    /// Always true: show every amount as an estimate.
    pub estimate: bool,
    pub since: DateTime<Utc>,
    pub until: DateTime<Utc>,
    pub total: SandboxSpend,
    pub services: Vec<SandboxServiceCost>,
    pub projects: Vec<SandboxProjectCost>,
    pub sandboxes: Vec<SandboxBoxCost>,
    /// `total` by day, the first day first and only days on which something ran. An older machine doesn't say its part, so
    /// they can add up to less.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub days: Vec<SandboxDayCost>,
    /// For the current month, whatever `since` is. Absent without a limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<SandboxLimitStatus>,
}

/// The input of a [`SANDBOX_LIMIT_TOOL`] card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxLimitCardInput {
    pub project_id: ProjectId,
    /// The sandbox that waits to be created.
    pub box_id: Uuid,
    pub service: String,
    pub service_name: String,
    /// As it was when the question was asked.
    pub status: SandboxLimitStatus,
    /// What the new one costs while it runs, in millionths of `currency` per hour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

/// `sandbox.retry`: try a sandbox that failed again, with the messages that wait. Answers with the thread, which shows how
/// far it is. Changes nothing for a sandbox that works.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxRetryParams {
    pub thread_id: ThreadId,
}

/// `sandbox.run_here`: "Run on this computer", for a thread whose sandbox failed or is gone. Kybern never does this by
/// itself. The waiting messages run here, in their order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxRunHereParams {
    pub thread_id: ThreadId,
    /// Work in a new worktree. Absent: when the project does by default. Always, when work was saved or the thread was
    /// started from a branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    /// Absent: the thread's own, but Full access becomes this machine's default. It was given for a sandbox.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// Go on although the sandbox has work that isn't saved here. That work is deleted with the sandbox. Without it such
    /// a call is refused with `sandbox_unsaved`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub leave_unsaved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SandboxRunHereResult {
    pub thread: Thread,
    /// When the work that was put into the new worktree was saved. Absent: there was none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restored_from: Option<DateTime<Utc>>,
    /// The agent also worked after that, or nothing was saved, and what it did isn't here.
    pub work_left_behind: bool,
    /// Files the save doesn't have, at most a few hundred.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub left_out: Vec<SandboxLeftOut>,
}

/// What became of a thread's work when its sandbox vanished at the service (`SandboxGetResult.lost`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxLost {
    /// When Kybern found that it was gone.
    pub found_at: DateTime<Utc>,
    /// The agent worked after the last save. False: nothing was lost.
    pub work_lost: bool,
    /// What it did from here on is lost. Absent with `work_lost`: nothing had been saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<DateTime<Utc>>,
}
