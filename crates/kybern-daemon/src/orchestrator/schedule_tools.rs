//! Schedules for agents (#297): `kybern_schedule` (propose a new schedule, or change one), `kybern_schedules_list`,
//! `kybern_schedule_delete` and `kybern_schedule_run_now`, after T3 Code's `schedule_task`, `list_scheduled_tasks`,
//! `delete_scheduled_task` and `run_scheduled_task_now`.
//!
//! **Creating** always asks the user through a daemon-owned card ([`SCHEDULE_PROPOSAL_TOOL`]) in every permission
//! mode, Full access included (Kybern's exception: T3 creates directly). The proposal copies the calling thread's
//! account, model, effort and permission mode, runs on the thread's machine unless the agent names another one or
//! "any", and is not tied to the calling thread. The user may change it in the card or the editor; the agent gets back
//! the schedule as saved. A wait that runs out leaves the card open, and the agent calls again with the same arguments.
//! Without a zone from the agent, the zone is the one of the machine that will keep the schedule (a member that keeps its
//! own names its zone in its presence), and each computer in the card carries the zone it would bring. The card names the
//! model by the display name in this machine's last catalog.
//! A retried call with the same operation returns the first result (an operation receipt), so nothing is made twice.
//!
//! **Changing** (edit, pause, resume, delete, run now) asks nothing, as in T3, but only for a schedule whose permission
//! mode is no wider than the calling thread's (T3's rule). Edits never change the harness, account, model, effort or
//! permission mode, and Run now needs a Full access thread. A schedule kept on another machine is changed there with
//! `peer.schedules.change`, which applies the same rules.
//!
//! **Listing** reads this machine's schedules and every online member's with `peer.schedules.list`, a read that
//! creates nothing there (no inbound thread). A member's last full answer is kept, so a member that is offline lists
//! its schedules as unavailable; one never read is named as unreachable.
//!
//! The daemon's card is the consent for creating, so a harness that has a pre-approval list leaves these tools off its own
//! permission prompt (Claude: `--allowedTools`, `kybern_schedule*` in `claude.rs`); the limits above are checked here
//! whatever the harness allowed, Run now included. A harness that asks for every MCP tool in a supervised thread (OpenCode, the
//! ACP agents) still shows its own prompt first.
//!
//! Every agent thread gets the tools, the project's Coordinator and delegated children included; provider subagent
//! threads and inbound threads get none ([`offered_to`]).

use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use chrono::Utc;
use kybern_protocol::methods::{Method, PeerSchedulesChange, PeerSchedulesList};
use kybern_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::remote_delegation::{CallFailure, RemoteTarget};
use super::schedules::MISSED_GRACE;
use super::{DaemonAnswer, LiveSession, Orchestrator};
use crate::app_tools::parse;
use crate::schedules::timing;

pub(crate) const SCHEDULE_TOOL: &str = "kybern_schedule";
pub(crate) const LIST_TOOL: &str = "kybern_schedules_list";
pub(crate) const DELETE_TOOL: &str = "kybern_schedule_delete";
pub(crate) const RUN_NOW_TOOL: &str = "kybern_schedule_run_now";
pub(crate) const TOOLS: [&str; 4] = [SCHEDULE_TOOL, LIST_TOOL, DELETE_TOOL, RUN_NOW_TOOL];
/// How long a list waits for each other machine.
const PEER_READ_WAIT: Duration = Duration::from_secs(8);
/// Recent runs listed per schedule.
const LISTED_RUNS: u32 = 5;
/// How much of a prompt a list shows.
const PROMPT_PREVIEW_BYTES: usize = 2 * 1024;
const CACHE_PREFIX: &str = "schedules.peer_list:";

pub(crate) fn is_tool(name: &str) -> bool {
    TOOLS.contains(&name)
}

/// Whether `thread`'s agent gets the schedule tools: not a provider subagent's thread, not an inbound thread.
pub(crate) fn offered_to(thread: &Thread) -> bool {
    thread.subagent.is_none() && thread.inbound.is_none()
}

/// The proposal waits for the user and Run now for the run to start.
pub(crate) fn call_budget(name: &str) -> Option<Duration> {
    is_tool(name).then_some(Duration::from_secs(65))
}

pub(crate) fn tool_definitions() -> Vec<kybern_drivers::NativeToolDefinition> {
    use kybern_drivers::NativeToolDefinition;
    let id = |what: &str| json!({"type": "string", "format": "uuid", "description": what});
    vec![
        NativeToolDefinition {
            name: SCHEDULE_TOOL.into(),
            description: concat!(
                "Create or change a schedule: a prompt Kybern runs at set times in this project as a new agent run, with no turn of yours active. ",
                "Without schedule_id this proposes a new schedule from prompt and timing (name optional). The user sees it in a card, can change it, and approves or declines; the call waits for them. ",
                "It runs with this thread's agent, account, model, effort and permission mode, on this computer unless computer names another (a name from kybern_machines) or \"any\". ",
                "When the user only asks to schedule something, propose it and don't do the work now. Write the prompt so it stands alone: each run starts without this conversation. ",
                "With schedule_id this changes only the fields you pass, without a card; enabled false pauses and true resumes. ",
                "You can change only a schedule whose permission mode is no wider than yours, and never its agent, model or permission mode. ",
                "Result: {status: created, declined, updated, paused or resumed, schedule}. If the call says it is still waiting, call again with exactly the same arguments."
            )
            .into(),
            input_schema: json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "operation_id": {"type": "string", "format": "uuid"},
                    "schedule_id": {"type": ["string", "null"], "format": "uuid", "description": "A schedule to change (from kybern_schedules_list). Omit to propose a new one."},
                    "name": {"type": ["string", "null"], "maxLength": 120, "description": "A short name. Default: the prompt's first line."},
                    "prompt": {"type": ["string", "null"], "description": "What the agent does on each run."},
                    "timing": {
                        "type": ["object", "null"], "additionalProperties": false,
                        "description": "When it runs. Pass kind and the fields that kind uses.",
                        "properties": {
                            "kind": {"enum": ["once", "every_hours", "daily", "weekly", "cron"]},
                            "at": {"type": ["string", "null"], "description": "once: YYYY-MM-DDTHH:MM in time_zone, or RFC 3339 with an offset."},
                            "hours": {"type": ["integer", "null"], "minimum": 1, "maximum": 8784, "description": "every_hours: hours between runs, counted from now."},
                            "time": {"type": ["string", "null"], "description": "daily and weekly: 24-hour HH:MM."},
                            "days": {"type": ["array", "null"], "items": {"type": "integer", "minimum": 0, "maximum": 6}, "description": "weekly: the weekdays, 0 is Sunday."},
                            "expr": {"type": ["string", "null"], "description": "cron: minute hour day-of-month month day-of-week."}
                        },
                        "required": ["kind"]
                    },
                    "time_zone": {"type": ["string", "null"], "description": "IANA zone, such as Europe/Berlin. Default: the zone of the computer that keeps the schedule."},
                    "computer": {"type": ["string", "null"], "description": "Where runs start: \"home\" (the computer that keeps it; for a new schedule, this one), \"any\" (any online computer with this project), or a machine name from kybern_machines."},
                    "thread_policy": {"enum": ["new_each", "continue", "fresh_session", null], "description": "new_each (default): each run starts its own thread. continue: runs add to one thread. fresh_session: one thread, each run in a new session."},
                    "missed": {"enum": ["run_once", "skip", null], "description": "A run missed while the computer was off: run_once runs it late, skip waits for the next time. Default: skip for daily, weekly and cron, else run_once."},
                    "enabled": {"type": ["boolean", "null"], "description": "false pauses, true resumes. A new schedule starts on."}
                },
                "required": ["operation_id"]
            }),
        },
        NativeToolDefinition {
            name: LIST_TOOL.into(),
            description: concat!(
                "List schedules: this project's on every computer of your network, as the Schedules page shows them (all_projects for every project, schedule_id for one). ",
                "Each has its timing in words, next run, whether it is on, the computer that keeps it, its agent and permission mode, and recent runs (trigger, outcome, reason, thread, computer). ",
                "A schedule kept on an offline computer is listed as unavailable; computers that could not be read are named. Read-only. ",
                "In a scheduled run, don't call this to find your schedule: do the prompt."
            )
            .into(),
            input_schema: json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "schedule_id": {"type": ["string", "null"], "format": "uuid", "description": "Only this schedule."},
                    "all_projects": {"type": ["boolean", "null"], "description": "Every project's schedules, not only this project's."}
                },
                "required": []
            }),
        },
        NativeToolDefinition {
            name: DELETE_TOOL.into(),
            description: concat!(
                "Delete a schedule. It stops at once; the threads of its past runs stay. To pause it instead, call kybern_schedule with enabled false. ",
                "Only for a schedule whose permission mode is no wider than yours."
            )
            .into(),
            input_schema: json!({
                "type": "object", "additionalProperties": false,
                "properties": {"operation_id": {"type": "string", "format": "uuid"}, "schedule_id": id("The schedule (from kybern_schedules_list).")},
                "required": ["operation_id", "schedule_id"]
            }),
        },
        NativeToolDefinition {
            name: RUN_NOW_TOOL.into(),
            description: concat!(
                "Run a schedule once now, outside its timing. Only from a thread in Full access. ",
                "Result: the run, started (with its thread), skipped or failed (with the reason)."
            )
            .into(),
            input_schema: json!({
                "type": "object", "additionalProperties": false,
                "properties": {"operation_id": {"type": "string", "format": "uuid"}, "schedule_id": id("The schedule (from kybern_schedules_list).")},
                "required": ["operation_id", "schedule_id"]
            }),
        },
    ]
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScheduleArgs {
    #[serde(default)]
    schedule_id: Option<ScheduleId>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    timing: Option<TimingArgs>,
    #[serde(default)]
    time_zone: Option<String>,
    #[serde(default)]
    computer: Option<String>,
    #[serde(default)]
    thread_policy: Option<ScheduleThreadPolicy>,
    #[serde(default)]
    missed: Option<ScheduleMissed>,
    #[serde(default)]
    enabled: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TimingArgs {
    kind: String,
    #[serde(default)]
    at: Option<String>,
    #[serde(default)]
    hours: Option<u32>,
    #[serde(default)]
    time: Option<String>,
    #[serde(default)]
    days: Option<Vec<u8>>,
    #[serde(default)]
    expr: Option<String>,
}

impl TimingArgs {
    fn timing(self, zone: &jiff::tz::TimeZone) -> Result<ScheduleTiming> {
        let need = |value: Option<String>, field: &str| {
            value
                .map(|text| text.trim().to_owned())
                .filter(|text| !text.is_empty())
                .ok_or_else(|| anyhow!("A {} timing needs {field}. Pass it in timing, then call again.", self.kind.replace('_', " ")))
        };
        let timing = match self.kind.as_str() {
            "once" => ScheduleTiming::Once { at: timing::parse_at(&need(self.at.clone(), "at")?, zone).map_err(|error| anyhow!(error))? },
            "every_hours" => ScheduleTiming::EveryHours {
                hours: self.hours.ok_or_else(|| anyhow!("An every_hours timing needs hours. Pass it in timing, then call again."))?,
                from: Utc::now(),
            },
            "daily" => ScheduleTiming::Daily { time: need(self.time.clone(), "time")? },
            "weekly" => ScheduleTiming::Weekly {
                days: self
                    .days
                    .clone()
                    .filter(|days| !days.is_empty())
                    .ok_or_else(|| anyhow!("A weekly timing needs days (0 is Sunday). Pass them in timing, then call again."))?,
                time: need(self.time.clone(), "time")?,
            },
            "cron" => ScheduleTiming::Cron { expr: need(self.expr.clone(), "expr")? },
            other => bail!("Unknown timing kind {other:?}. Use once, every_hours, daily, weekly or cron."),
        };
        timing::validate(&timing).map_err(|error| anyhow!(error))?;
        Ok(timing)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    #[serde(default)]
    schedule_id: Option<ScheduleId>,
    #[serde(default)]
    all_projects: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArgs {
    schedule_id: ScheduleId,
}

/// Where a schedule an agent named is kept.
enum Located {
    Here(Schedule),
    Peer { target: RemoteTarget, schedule: Schedule },
}

/// One other machine's schedules as a list read them.
struct PeerList {
    target: RemoteTarget,
    list: PeerSchedulesListResult,
    /// From the last full answer: the machine can't be reached now.
    cached: bool,
}

/// Permission modes from narrowest to widest.
fn rank(mode: PermissionMode) -> u8 {
    match mode {
        PermissionMode::Supervised => 0,
        PermissionMode::AcceptEdits => 1,
        PermissionMode::Auto => 2,
        PermissionMode::FullAccess => 3,
    }
}

fn mode_label(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Supervised => "Ask for approval",
        PermissionMode::AcceptEdits => "Approve edits",
        PermissionMode::Auto => "Approve for me",
        PermissionMode::FullAccess => "Full access",
    }
}

fn policy_words(policy: ScheduleThreadPolicy) -> &'static str {
    match policy {
        ScheduleThreadPolicy::NewEach => "Starts a new thread",
        ScheduleThreadPolicy::Continue => "Adds to one thread",
        ScheduleThreadPolicy::FreshSession => "Adds to one thread, new session",
    }
}

fn missed_words(missed: ScheduleMissed) -> &'static str {
    match missed {
        ScheduleMissed::RunOnce => "Run once when possible",
        ScheduleMissed::Skip => "Skip that run",
    }
}

/// The editor's default: a wall-clock rule skips a missed run, an instant runs it late.
fn default_missed(timing: &ScheduleTiming) -> ScheduleMissed {
    match timing {
        ScheduleTiming::Daily { .. } | ScheduleTiming::Weekly { .. } | ScheduleTiming::Cron { .. } => ScheduleMissed::Skip,
        ScheduleTiming::Once { .. } | ScheduleTiming::EveryHours { .. } => ScheduleMissed::RunOnce,
    }
}

/// The timing in words with its zone where it matters.
fn timing_words(timing: &ScheduleTiming, zone_name: &str) -> String {
    let zone = timing::zone(zone_name).unwrap_or(jiff::tz::TimeZone::UTC);
    let words = timing::describe(timing, &zone);
    match timing {
        ScheduleTiming::EveryHours { .. } => words,
        _ if zone_name.trim().is_empty() => words,
        _ => format!("{words} ({})", zone_name.trim()),
    }
}

/// An effort as the desktop shows it: `xhigh` is "X-High", the rest capitalized.
fn effort_label(effort: &str) -> String {
    match effort.trim() {
        "xhigh" => "X-High".into(),
        other => {
            let mut chars = other.chars();
            chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
        }
    }
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map(|first| first.to_lowercase().chain(chars).collect()).unwrap_or_default()
}

fn digest(value: &Value) -> String {
    let bytes = Sha256::digest(serde_json::to_vec(value).unwrap_or_default());
    bytes.iter().take(12).map(|byte| format!("{byte:02x}")).collect()
}

fn cut(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

fn has_agent_feature(target: &RemoteTarget) -> bool {
    target.features.as_ref().is_none_or(|list| list.iter().any(|feature| feature == features::SCHEDULES_AGENT_V1))
}

/// A machine's answer to a schedule change, as the agent reads it.
fn peer_failure(target: &RemoteTarget, failure: CallFailure) -> anyhow::Error {
    match failure {
        CallFailure::Offline(_) => anyhow!("{} is offline. Change this schedule when it’s back.", target.name),
        CallFailure::Gone(reason) => anyhow!(reason),
        CallFailure::Remote(error) if error.code == codes::METHOD_NOT_FOUND => {
            anyhow!("{} needs a newer Kybern to change its schedules from here. Ask the user to update it.", target.name)
        }
        CallFailure::Remote(error) => anyhow!(error.message),
    }
}

impl Orchestrator {
    /// Run one schedule tool for the agent of `thread`.
    pub(super) async fn execute_schedule_tool(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &std::sync::Arc<LiveSession>,
        name: &str,
        mut arguments: Value,
    ) -> Result<Value> {
        ensure!(offered_to(thread), "Schedules aren't available in this thread.");
        let object = arguments.as_object_mut().ok_or_else(|| anyhow!("tool arguments must be a JSON object"))?;
        let operation_id: Option<OperationId> =
            object.remove("operation_id").filter(|value| !value.is_null()).map(serde_json::from_value).transpose()?;
        if name == LIST_TOOL {
            return self.agent_schedules_list(thread, arguments).await;
        }
        let actor = format!("thread:{}", thread.id);
        if let Some(id) = operation_id
            && let Some(receipt) = self.inner.store.operation_receipt::<Value>(id, &actor, name, &arguments)?
        {
            return Ok(receipt);
        }
        match name {
            SCHEDULE_TOOL => {
                let args: ScheduleArgs = parse(arguments.clone())?;
                match args.schedule_id {
                    None => self.propose_schedule(thread, turn_id, live, args, operation_id, &arguments).await,
                    Some(id) => {
                        let receipt = Receipt { actor: &actor, name, arguments: &arguments, operation_id };
                        self.edit_schedule(thread, id, args, receipt).await
                    }
                }
            }
            DELETE_TOOL | RUN_NOW_TOOL => {
                let IdArgs { schedule_id } = parse(arguments.clone())?;
                let change = if name == DELETE_TOOL { ScheduleAgentChange::Delete } else { ScheduleAgentChange::RunNow };
                if change == ScheduleAgentChange::RunNow {
                    ensure!(
                        thread.permission_mode == PermissionMode::FullAccess,
                        "Run now needs a thread in Full access. Ask the user to run it from the Schedules page, or to switch this thread to Full access."
                    );
                }
                let located = self.locate_schedule(schedule_id).await?;
                let receipt = Receipt { actor: &actor, name, arguments: &arguments, operation_id };
                self.change_located(thread, located, change, receipt).await
            }
            _ => bail!("unknown Kybern schedule tool: {name}"),
        }
    }

    // ---- kybern_schedule without an id: a proposal ----

    async fn propose_schedule(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &std::sync::Arc<LiveSession>,
        args: ScheduleArgs,
        operation_id: Option<OperationId>,
        arguments: &Value,
    ) -> Result<Value> {
        ensure!(
            !is_free_chat_project(thread.project_id),
            "Schedules run in a project, and this chat has none. Ask the user which project it belongs to; they can also make it on the Schedules page."
        );
        let (Some(prompt), Some(timing_args)) = (args.prompt.filter(|prompt| !prompt.trim().is_empty()), args.timing) else {
            bail!("To propose a schedule, pass prompt and timing. To change one, pass its schedule_id.");
        };
        let machine = match args.computer.as_deref().map(str::trim).filter(|text| !text.is_empty()) {
            Some(text) => self.resolve_computer(text, None)?,
            None => ScheduleMachine::Home,
        };
        // A zone the agent names stays; otherwise the zone of the machine that will keep the schedule, which follows a
        // change of computer in the card.
        let explicit_zone = args.time_zone.map(|zone| zone.trim().to_owned()).filter(|zone| !zone.is_empty());
        let zone_follows = explicit_zone.is_none();
        let zone_name = explicit_zone.unwrap_or_else(|| self.keeper_zone(&machine));
        let zone = timing::zone(&zone_name).map_err(|error| anyhow!(error))?;
        let timing = timing_args.timing(&zone)?;
        let draft = ScheduleDraft {
            name: args.name.unwrap_or_default(),
            prompt,
            project_id: thread.project_id,
            provider: thread.provider.clone(),
            model: thread.model.clone(),
            effort: thread.effort.clone(),
            permission_mode: Some(thread.permission_mode),
            machine,
            missed: args.missed.unwrap_or_else(|| default_missed(&timing)),
            timing,
            time_zone: zone_name,
            thread_policy: args.thread_policy.unwrap_or_default(),
            enabled: args.enabled.unwrap_or(true),
        };
        // Checked before the user is asked, so the card never shows a schedule that can't be saved.
        let checked = self.new_schedule(draft)?;
        let draft = checked.draft();
        let input = self.proposal_input(&draft, &checked, zone_follows)?;
        let summary = format!("Schedule “{}”, {}?", draft.name, lower_first(&input.words.timing));
        let key = format!("schedule:{}", digest(&json!([&draft])));
        let input = serde_json::to_value(&input)?;
        let actor = format!("thread:{}", thread.id);
        let operation = operation_id.unwrap_or_else(Uuid::now_v7);
        loop {
            let (card, answer) = self
                .ask_daemon_approval(
                    thread.id,
                    turn_id,
                    live,
                    key.clone(),
                    SCHEDULE_PROPOSAL_TOOL,
                    input.clone(),
                    summary.clone(),
                    Some(operation),
                )
                .await?;
            // `None`: declined. `Some(None)`: approved as proposed (an Allow). `Some(Some(_))`: the user's own draft.
            let approved: Option<Option<Value>> = match answer {
                DaemonAnswer::Decided(ApprovalDecision::Deny { .. }) => None,
                DaemonAnswer::Decided(ApprovalDecision::Submit { response }) => Some(response.get("draft").cloned()),
                DaemonAnswer::Decided(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => Some(None),
                DaemonAnswer::TurnEnded => bail!("The turn ended before the user answered. Nothing was scheduled."),
                DaemonAnswer::Pending => bail!(
                    "Still waiting for the user to answer the schedule card. It stays open; call kybern_schedule again with exactly the same arguments after they answer."
                ),
            };
            // One write at a time, so a transport retry waits for the first call's receipt.
            let _ops = self.inner.agent_item_ops.lock().await;
            if let Some(id) = operation_id
                && let Some(receipt) = self.inner.store.operation_receipt::<Value>(id, &actor, SCHEDULE_TOOL, arguments)?
            {
                return Ok(receipt);
            }
            if !self.consume_daemon_approval(live, card, operation).await? {
                // A parallel identical call took that answer first: ask again.
                continue;
            }
            let Some(answer) = approved else {
                let value = json!({
                    "status": "declined",
                    "message": format!("Declined “{}”", draft.name),
                    "note": "The user declined this schedule. Don't propose it again unless they ask."
                });
                if let Some(id) = operation_id {
                    self.inner.store.operation_begin(id, &actor, SCHEDULE_TOOL, arguments)?;
                    self.inner.store.operation_complete(id, &value)?;
                }
                return Ok(value);
            };
            let chosen = match answer {
                Some(value) => serde_json::from_value::<ScheduleDraft>(value)
                    .map_err(|_| anyhow!("The answer held no usable schedule. Nothing was scheduled; propose it again."))?,
                None => draft.clone(),
            };
            let edited = chosen != draft;
            if let Some(id) = operation_id {
                self.inner.store.operation_begin(id, &actor, SCHEDULE_TOOL, arguments)?;
            }
            let created = self.schedule_create_routed(chosen).await;
            let schedule = match created {
                Ok(schedule) => schedule,
                Err(error) => {
                    if let Some(id) = operation_id {
                        self.inner.store.operation_abandon(id)?;
                    }
                    bail!("The user approved the schedule, but it couldn't be saved: {error:#} Nothing was scheduled.");
                }
            };
            let mut value = json!({
                "status": "created",
                "message": format!("Scheduled “{}”", schedule.name),
                "schedule": self.schedule_row(&schedule, self.keeper_name(&schedule).as_deref(), &[], false),
            });
            if edited {
                value["note"] = json!("The user changed the proposal before approving it; the schedule above is what they saved.");
            }
            if let Some(id) = operation_id {
                self.inner.store.operation_complete(id, &value)?;
            }
            return Ok(value);
        }
    }

    /// The zone a schedule with this Runs on gets when nobody named one: the zone of the machine that will keep it (a
    /// member that keeps its own schedules and said its zone), else this machine's.
    fn keeper_zone(&self, machine: &ScheduleMachine) -> String {
        self.adopting_member(machine)
            .and_then(|target| target.time_zone)
            .filter(|zone| !zone.trim().is_empty())
            .unwrap_or_else(timing::local_zone_name)
    }

    /// The card's input: the draft, the same in words, the next times and the computers to choose from. `zone_follows`:
    /// nobody named the zone, so each computer carries the zone the schedule takes when it is chosen.
    fn proposal_input(&self, draft: &ScheduleDraft, checked: &Schedule, zone_follows: bool) -> Result<ScheduleProposalInput> {
        let zone = timing::zone(&draft.time_zone).unwrap_or(jiff::tz::TimeZone::UTC);
        let next_runs = match checked.next_run_at {
            Some(first) => {
                let mut times = vec![first];
                times.extend(timing::upcoming(&draft.timing, &zone, first, 2).unwrap_or_default());
                times
            }
            None => Vec::new(),
        };
        let project = self.inner.store.project_get(draft.project_id)?.map(|project| project.name).unwrap_or_default();
        let here = self.schedule_home_name();
        let mut computers = vec![
            ScheduleComputerChoice {
                machine: ScheduleMachine::Home,
                label: format!("{here} (this computer)"),
                offline: false,
                time_zone: None,
            },
            ScheduleComputerChoice {
                machine: ScheduleMachine::Any,
                label: "Any computer with this project".into(),
                offline: false,
                time_zone: None,
            },
        ];
        if let Some(hub) = self.remote_hub() {
            let mut targets = hub.targets();
            targets.sort_by_key(|target| target.name.to_lowercase());
            computers.extend(targets.into_iter().map(|target| ScheduleComputerChoice {
                offline: !target.online || target.paused,
                label: target.name.clone(),
                machine: ScheduleMachine::Fixed { machine_id: target.id, name: target.name },
                time_zone: None,
            }));
        }
        // An instant (once, every few hours) runs when it runs whatever the zone, so only clock times follow the computer.
        let clock_time = matches!(draft.timing, ScheduleTiming::Daily { .. } | ScheduleTiming::Weekly { .. } | ScheduleTiming::Cron { .. });
        if zone_follows && clock_time {
            for choice in &mut computers {
                choice.time_zone = Some(self.keeper_zone(&choice.machine));
            }
        }
        let model_name = self.model_display_name(draft.project_id, draft.provider.kind, draft.model.as_deref());
        let words = ScheduleProposalWords {
            name: draft.name.clone(),
            prompt: draft.prompt.clone(),
            timing: timing_words(&draft.timing, &draft.time_zone),
            computer: self.computer_words(&draft.machine, None),
            project,
            agent: self.card_agent_words(&draft.provider, model_name.as_deref().or(draft.model.as_deref()), draft.effort.as_deref()),
            model_name,
            permissions: mode_label(draft.permission_mode.unwrap_or(PermissionMode::Supervised)).into(),
            each_run: policy_words(draft.thread_policy).into(),
            if_missed: missed_words(draft.missed).into(),
        };
        Ok(ScheduleProposalInput { draft: draft.clone(), words, next_runs, computers })
    }

    fn schedule_home_name(&self) -> String {
        self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(crate::rpc::hostname)
    }

    /// Where runs start, in words. `keeper` names the machine that keeps the schedule (`None`: this one).
    fn computer_words(&self, machine: &ScheduleMachine, keeper: Option<&str>) -> String {
        match machine {
            ScheduleMachine::Home => match keeper {
                Some(name) => name.to_owned(),
                None => format!("{} (this computer)", self.schedule_home_name()),
            },
            ScheduleMachine::Any => "Any computer with this project".into(),
            ScheduleMachine::Fixed { machine_id, name } => {
                let hub = self.remote_hub();
                if hub.as_ref().is_some_and(|hub| hub.self_id() == *machine_id) {
                    return format!("{} (this computer)", self.schedule_home_name());
                }
                let target = hub.and_then(|hub| hub.target(machine_id));
                let name = target.as_ref().map(|target| target.name.clone()).unwrap_or_else(|| name.clone());
                if target.is_some_and(|target| !target.online || target.paused) { format!("{name} (offline)") } else { name }
            }
        }
    }

    /// "Claude Code · work account · claude-haiku-4-5 · low".
    fn agent_words(&self, provider: &ProviderInstance, model: Option<&str>, effort: Option<&str>) -> String {
        let mut parts = vec![provider.kind.display_name().to_owned()];
        if provider.instance != "default" {
            parts.push(self.account_label(provider));
        }
        parts.push(model.filter(|model| !model.trim().is_empty()).unwrap_or("default model").to_owned());
        if let Some(effort) = effort.filter(|effort| !effort.trim().is_empty()) {
            parts.push(effort.to_owned());
        }
        parts.join(" · ")
    }

    /// The agent as the card and the desktop editor show it: "Claude Code · work · Claude Haiku 4.5 · Low". `model` is
    /// the model's display name where the catalog has one.
    fn card_agent_words(&self, provider: &ProviderInstance, model: Option<&str>, effort: Option<&str>) -> String {
        let effort = effort.map(effort_label);
        self.agent_words(provider, model, effort.as_deref())
    }

    /// The display name of `model` (`None`: the harness's default) in this machine's last catalog for the project. The
    /// catalog is the one saved after the last model list; nothing is probed here.
    fn model_display_name(&self, project_id: ProjectId, kind: ProviderKind, model: Option<&str>) -> Option<String> {
        let (statuses, _) = self.inner.provider_catalogs.last_known(&project_id.to_string())?;
        let models = &statuses.iter().find(|status| status.kind == kind)?.models;
        let found = match model.map(str::trim).filter(|model| !model.is_empty()) {
            None => models.iter().find(|entry| entry.is_default),
            Some(id) => {
                let base = id.split('[').next().unwrap_or(id);
                models
                    .iter()
                    .find(|entry| entry.id == id)
                    .or_else(|| models.iter().find(|entry| entry.variants.iter().any(|variant| variant.id == id)))
                    .or_else(|| models.iter().find(|entry| entry.resolved_id.as_deref() == Some(id)))
                    .or_else(|| {
                        models
                            .iter()
                            .find(|entry| entry.resolved_id.as_deref().is_some_and(|resolved| resolved.split('[').next() == Some(base)))
                    })
            }
        };
        found.map(|entry| entry.display_name.trim().to_owned()).filter(|name| !name.is_empty())
    }

    /// An agent's name for a computer as a [`ScheduleMachine`] in the terms of the machine that keeps the schedule:
    /// `keeper` is that machine's id, `None` for this one.
    fn resolve_computer(&self, text: &str, keeper: Option<&str>) -> Result<ScheduleMachine> {
        let lowered = text.trim().to_lowercase();
        match lowered.as_str() {
            "home" | "this computer" | "here" => return Ok(ScheduleMachine::Home),
            "any" | "any computer" => return Ok(ScheduleMachine::Any),
            _ => {}
        }
        let hub = self.remote_hub().ok_or_else(|| {
            anyhow!("This computer isn't in a machine network, so its schedules run here. Leave computer out, or pass \"home\".")
        })?;
        let (id, name) = if lowered == hub.self_id().to_lowercase() || lowered == hub.self_name().to_lowercase() {
            (hub.self_id(), hub.self_name())
        } else {
            let target = hub.resolve(text.trim()).map_err(|reason| anyhow!("{reason} Check the names with kybern_machines."))?;
            (target.id, target.name)
        };
        let keeper = keeper.map(str::to_owned).unwrap_or_else(|| hub.self_id());
        Ok(if id == keeper { ScheduleMachine::Home } else { ScheduleMachine::Fixed { machine_id: id, name } })
    }

    // ---- kybern_schedule with an id, kybern_schedule_delete, kybern_schedule_run_now ----

    async fn edit_schedule(&self, thread: &Thread, id: ScheduleId, args: ScheduleArgs, receipt: Receipt<'_>) -> Result<Value> {
        let located = self.locate_schedule(id).await?;
        let (schedule, keeper) = match &located {
            Located::Here(schedule) => (schedule, None),
            Located::Peer { target, schedule } => (schedule, Some(target.id.as_str())),
        };
        let time_zone = args.time_zone.map(|zone| zone.trim().to_owned()).filter(|zone| !zone.is_empty());
        let zone_name = time_zone.clone().unwrap_or_else(|| schedule.time_zone.clone());
        let zone = timing::zone(&zone_name).map_err(|error| anyhow!(error))?;
        let patch = ScheduleAgentPatch {
            name: args.name,
            prompt: args.prompt,
            timing: args.timing.map(|timing| timing.timing(&zone)).transpose()?,
            time_zone,
            machine: args.computer.as_deref().map(|text| self.resolve_computer(text, keeper)).transpose()?,
            thread_policy: args.thread_policy,
            missed: args.missed,
            enabled: args.enabled,
        };
        ensure!(
            patch != ScheduleAgentPatch::default(),
            "Pass the fields to change, such as enabled false to pause it. Its agent, model and permission mode can't be changed here."
        );
        self.change_located(thread, located, ScheduleAgentChange::Update { patch }, receipt).await
    }

    /// Apply `change` where the schedule is kept, with an operation receipt, and word the result.
    async fn change_located(&self, thread: &Thread, located: Located, change: ScheduleAgentChange, receipt: Receipt<'_>) -> Result<Value> {
        let _ops = self.inner.agent_item_ops.lock().await;
        if let Some(done) = receipt.done(&self.inner.store)? {
            return Ok(done);
        }
        receipt.begin(&self.inner.store)?;
        let before = match &located {
            Located::Here(schedule) | Located::Peer { schedule, .. } => schedule.clone(),
        };
        let outcome = match &located {
            Located::Here(_) => self.agent_schedule_change(before.id, change.clone(), thread.permission_mode).await,
            Located::Peer { target, .. } => self.change_on_peer(target, before.id, change.clone(), thread.permission_mode).await,
        };
        let outcome = match outcome {
            Ok(outcome) => outcome,
            Err(error) => {
                receipt.abandon(&self.inner.store)?;
                return Err(error);
            }
        };
        let keeper = match &located {
            Located::Here(_) => None,
            Located::Peer { target, .. } => Some(target.name.as_str()),
        };
        let value = match change {
            ScheduleAgentChange::Delete => {
                json!({ "status": "deleted", "message": format!("Deleted “{}”", before.name), "schedule_id": before.id })
            }
            ScheduleAgentChange::RunNow => {
                let run = outcome
                    .run
                    .ok_or_else(|| anyhow!("The run was not recorded. Check the schedule's runs with kybern_schedules_list."))?;
                let message = match run.outcome {
                    ScheduleRunOutcome::Started | ScheduleRunOutcome::Starting => format!("Started a run of “{}”", before.name),
                    ScheduleRunOutcome::Skipped => format!("Skipped a run of “{}”", before.name),
                    ScheduleRunOutcome::Failed => format!("A run of “{}” didn’t start", before.name),
                };
                json!({ "status": run_status(run.outcome), "message": message, "run": self.run_row(&run, keeper) })
            }
            ScheduleAgentChange::Update { patch } => {
                let after =
                    outcome.schedule.ok_or_else(|| anyhow!("The schedule was not returned. Check it with kybern_schedules_list."))?;
                let only_enabled = ScheduleAgentPatch { enabled: None, ..patch.clone() } == ScheduleAgentPatch::default();
                let (status, verb) = match (only_enabled, patch.enabled) {
                    (true, Some(false)) => ("paused", "Paused"),
                    (true, Some(true)) => ("resumed", "Resumed"),
                    _ => ("updated", "Updated"),
                };
                // A move hands it to another machine: name the machine that keeps it now.
                let keeper_now = if after.home_machine_id.is_empty() { keeper.map(str::to_owned) } else { self.keeper_name(&after) };
                json!({
                    "status": status,
                    "message": format!("{verb} “{}”", after.name),
                    "schedule": self.schedule_row(&after, keeper_now.as_deref(), &[], false),
                })
            }
        };
        receipt.complete(&self.inner.store, &value)?;
        Ok(value)
    }

    /// The name of the machine `schedule.home_machine_id` names, when it isn't this one.
    fn keeper_name(&self, schedule: &Schedule) -> Option<String> {
        let hub = self.remote_hub()?;
        if schedule.home_machine_id.is_empty() || schedule.home_machine_id == hub.self_id() {
            return None;
        }
        Some(hub.target(&schedule.home_machine_id).map(|target| target.name).unwrap_or_else(|| schedule.home_machine_id.clone()))
    }

    async fn change_on_peer(
        &self,
        target: &RemoteTarget,
        id: ScheduleId,
        change: ScheduleAgentChange,
        caller_mode: PermissionMode,
    ) -> Result<PeerSchedulesChangeResult> {
        let hub = self.remote_hub().ok_or_else(|| anyhow!("Turn on the machine network to change schedules on {}.", target.name))?;
        let params = serde_json::to_value(PeerSchedulesChangeParams { id, change, caller_mode })?;
        let value = hub.call(&target.id, PeerSchedulesChange::NAME, params).await.map_err(|failure| peer_failure(target, failure))?;
        Ok(serde_json::from_value(value)?)
    }

    /// Find the schedule an agent named: here, else on the first machine that keeps it.
    async fn locate_schedule(&self, id: ScheduleId) -> Result<Located> {
        if let Some(schedule) = self.inner.store.schedule_get(id)? {
            return Ok(Located::Here(schedule));
        }
        let (lists, unreachable) = self.peer_schedule_lists(Some(id)).await;
        for PeerList { target, list, cached } in lists {
            let Some(found) = list.schedules.into_iter().find(|entry| entry.schedule.id == id) else { continue };
            if cached {
                bail!("{} is offline. Change “{}” when it’s back.", target.name, found.schedule.name);
            }
            return Ok(Located::Peer { target, schedule: found.schedule });
        }
        if !unreachable.is_empty() {
            let names: Vec<&str> = unreachable.iter().filter_map(|row| row["computer"].as_str()).collect();
            bail!("No schedule with that id was found. {} couldn't be reached, and it may be kept there.", names.join(", "));
        }
        bail!("No schedule has that id. List them with kybern_schedules_list.")
    }

    /// Change one of the schedules this machine keeps for an agent whose thread runs in `caller`: the tools here and
    /// `peer.schedules.change` from another machine.
    pub(super) async fn agent_schedule_change(
        &self,
        id: ScheduleId,
        change: ScheduleAgentChange,
        caller: PermissionMode,
    ) -> Result<PeerSchedulesChangeResult> {
        let schedule = self.inner.store.schedule_get(id)?.ok_or(super::ScheduleError::NotFound)?;
        let mode = self.schedule_permission(&schedule);
        if rank(mode) > rank(caller) {
            return Err(super::ScheduleError::Invalid(format!(
                "“{}” runs with {} permissions, wider than this thread’s ({}). Ask the user to change it on the Schedules page.",
                schedule.name,
                mode_label(mode),
                mode_label(caller)
            ))
            .into());
        }
        match change {
            ScheduleAgentChange::RunNow => {
                if caller != PermissionMode::FullAccess {
                    return Err(super::ScheduleError::Invalid(
                        "Run now needs a thread in Full access. Ask the user to run it from the Schedules page.".into(),
                    )
                    .into());
                }
                let run = self.schedule_run_now(id).await?;
                let schedule = self.inner.store.schedule_get(id)?.map(|schedule| self.stamp(schedule));
                Ok(PeerSchedulesChangeResult { schedule, run: Some(run), deleted: false })
            }
            ScheduleAgentChange::Delete => {
                self.schedule_delete(id)?;
                Ok(PeerSchedulesChangeResult { deleted: true, ..Default::default() })
            }
            ScheduleAgentChange::Update { patch } => {
                let only_enabled = ScheduleAgentPatch { enabled: None, ..patch.clone() } == ScheduleAgentPatch::default();
                if let (true, Some(enabled)) = (only_enabled, patch.enabled) {
                    let schedule = self.schedule_set_enabled(SchedulesSetEnabledParams { id, enabled })?;
                    return Ok(PeerSchedulesChangeResult { schedule: Some(self.stamp(schedule)), ..Default::default() });
                }
                // Everything an agent may set; the harness, account, model, effort and permission mode stay.
                let mut draft = schedule.draft();
                if let Some(name) = patch.name {
                    draft.name = name;
                }
                if let Some(prompt) = patch.prompt {
                    draft.prompt = prompt;
                }
                if let Some(timing) = patch.timing {
                    draft.timing = timing;
                }
                if let Some(zone) = patch.time_zone {
                    draft.time_zone = zone;
                }
                if let Some(machine) = patch.machine {
                    draft.machine = machine;
                }
                if let Some(policy) = patch.thread_policy {
                    draft.thread_policy = policy;
                }
                if let Some(missed) = patch.missed {
                    draft.missed = missed;
                }
                if let Some(enabled) = patch.enabled {
                    draft.enabled = enabled;
                }
                if let ScheduleTiming::Once { at } = &draft.timing
                    && draft.enabled
                    && Utc::now() - *at >= MISSED_GRACE
                {
                    return Err(super::ScheduleError::Invalid("That time has passed. Pick a time in the future.".into()).into());
                }
                let schedule = self.schedule_update_routed(SchedulesUpdateParams { id, draft }).await?;
                Ok(PeerSchedulesChangeResult { schedule: Some(schedule), ..Default::default() })
            }
        }
    }

    /// The permission mode a schedule's runs get: its own, else what a new thread of its harness gets here.
    fn schedule_permission(&self, schedule: &Schedule) -> PermissionMode {
        if schedule.provider.kind == ProviderKind::Antigravity {
            return PermissionMode::FullAccess;
        }
        schedule.permission_mode.unwrap_or_else(|| {
            super::default_provider_permission(schedule.provider.kind, self.inner.settings.get().default_permission_mode)
        })
    }

    /// `peer.schedules.change`.
    pub(super) async fn peer_schedules_change(&self, params: PeerSchedulesChangeParams) -> Result<PeerSchedulesChangeResult, RpcError> {
        self.agent_schedule_change(params.id, params.change, params.caller_mode).await.map_err(crate::rpc::schedule_err)
    }

    // ---- kybern_schedules_list ----

    /// `peer.schedules.list`: the schedules this machine keeps. Reads the store and nothing else.
    pub(super) fn peer_schedules_list(&self, params: PeerSchedulesListParams) -> Result<PeerSchedulesListResult, RpcError> {
        let internal = super::remote_delegation::internal;
        let store = &self.inner.store;
        let schedules = match params.id {
            Some(id) => store.schedule_get(id).map_err(internal)?.into_iter().collect(),
            None => store.schedules_list(None).map_err(internal)?,
        };
        let limit = params.run_limit.unwrap_or(LISTED_RUNS).min(20);
        let mut out = Vec::with_capacity(schedules.len());
        for schedule in schedules {
            let project = store.project_get(schedule.project_id).map_err(internal)?;
            let runs = if limit == 0 { Vec::new() } else { store.schedule_runs(schedule.id, limit).map_err(internal)? };
            out.push(PeerListedSchedule {
                project_name: project.as_ref().map(|project| project.name.clone()).unwrap_or_default(),
                repo: project.as_ref().and_then(|project| project.repo.clone()),
                repos: project.map(|project| project.repos).unwrap_or_default(),
                schedule: self.stamp(schedule),
                runs,
            });
        }
        Ok(PeerSchedulesListResult { schedules: out, time_zone: timing::local_zone_name() })
    }

    /// `kybern_schedules_list` for the agent of `thread`.
    pub(super) async fn agent_schedules_list(&self, thread: &Thread, arguments: Value) -> Result<Value> {
        let args: ListArgs = parse(arguments)?;
        let all = args.all_projects.unwrap_or(false) || is_free_chat_project(thread.project_id);
        let project = if all { None } else { self.inner.store.project_get(thread.project_id)? };
        let store = &self.inner.store;
        let mut rows = Vec::new();
        for schedule in store.schedules_list(None)? {
            if args.schedule_id.is_some_and(|id| id != schedule.id) || (!all && schedule.project_id != thread.project_id) {
                continue;
            }
            let runs = store.schedule_runs(schedule.id, LISTED_RUNS)?;
            let row = self.schedule_row(&self.stamp(schedule.clone()), None, &runs, false);
            rows.push((schedule.created_at, row));
        }
        let (lists, unreachable) = self.peer_schedule_lists(args.schedule_id).await;
        for PeerList { target, list, cached } in lists {
            for entry in list.schedules {
                // A thread whose project is gone matches no other machine's project.
                if args.schedule_id.is_some_and(|id| id != entry.schedule.id)
                    || (!all && !project.as_ref().is_some_and(|project| same_project(project, &entry)))
                {
                    continue;
                }
                let mut row = self.schedule_row(&entry.schedule, Some(&target.name), &entry.runs, cached);
                row["project"] = json!(entry.project_name);
                rows.push((entry.schedule.created_at, row));
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row.0));
        let mut value = json!({ "schedules": rows.into_iter().map(|(_, row)| row).collect::<Vec<_>>() });
        if !unreachable.is_empty() {
            value["unreachable"] = json!(unreachable);
        }
        Ok(value)
    }

    /// Every other member's schedules: a fresh answer from each one that is online, else its last full answer (marked
    /// `cached`), else a row in the second list naming it and why. `id` asks for one schedule and keeps no copy.
    async fn peer_schedule_lists(&self, id: Option<ScheduleId>) -> (Vec<PeerList>, Vec<Value>) {
        let Some(hub) = self.remote_hub() else { return (Vec::new(), Vec::new()) };
        let params = serde_json::to_value(PeerSchedulesListParams { id, run_limit: Some(if id.is_some() { 0 } else { LISTED_RUNS }) })
            .unwrap_or(Value::Null);
        let reads = hub.targets().into_iter().map(|target| {
            let (hub, params) = (hub.clone(), params.clone());
            async move {
                let reachable = target.online && !target.paused;
                let mut reason = if !reachable { "offline" } else { "didn’t answer" };
                if reachable && has_agent_feature(&target) {
                    match tokio::time::timeout(PEER_READ_WAIT, hub.call(&target.id, PeerSchedulesList::NAME, params)).await {
                        Ok(Ok(value)) => {
                            if let Ok(list) = serde_json::from_value::<PeerSchedulesListResult>(value) {
                                if id.is_none() {
                                    self.cache_peer_list(&target.id, &list);
                                }
                                return Ok(PeerList { target, list, cached: false });
                            }
                        }
                        Ok(Err(CallFailure::Remote(error))) if error.code == codes::METHOD_NOT_FOUND => {
                            reason = "needs a newer Kybern to list its schedules"
                        }
                        Ok(Err(CallFailure::Offline(_))) => reason = "offline",
                        _ => {}
                    }
                } else if reachable {
                    reason = "needs a newer Kybern to list its schedules";
                }
                match self.cached_peer_list(&target.id) {
                    Some(mut list) => {
                        if let Some(id) = id {
                            list.schedules.retain(|entry| entry.schedule.id == id);
                        }
                        Ok(PeerList { target, list, cached: true })
                    }
                    None => Err(json!({ "computer": target.name, "reason": reason })),
                }
            }
        });
        let mut lists = Vec::new();
        let mut unreachable = Vec::new();
        for read in futures::future::join_all(reads).await {
            match read {
                Ok(list) => lists.push(list),
                Err(row) => unreachable.push(row),
            }
        }
        (lists, unreachable)
    }

    fn cache_peer_list(&self, machine_id: &str, list: &PeerSchedulesListResult) {
        if let Ok(text) = serde_json::to_string(list)
            && let Err(error) = self.inner.store.meta_set(&format!("{CACHE_PREFIX}{machine_id}"), &text)
        {
            tracing::debug!(%error, "could not keep another machine's schedule list");
        }
    }

    fn cached_peer_list(&self, machine_id: &str) -> Option<PeerSchedulesListResult> {
        let text = self.inner.store.meta_get(&format!("{CACHE_PREFIX}{machine_id}")).ok().flatten()?;
        serde_json::from_str(&text).ok()
    }

    /// One schedule as an agent reads it. `keeper` names the machine that keeps it (`None`: this one).
    fn schedule_row(&self, schedule: &Schedule, keeper: Option<&str>, runs: &[ScheduleRun], unavailable: bool) -> Value {
        let mut row = json!({
            "id": schedule.id,
            "name": schedule.name,
            "prompt": cut(&schedule.prompt, PROMPT_PREVIEW_BYTES),
            "enabled": schedule.enabled,
            "timing": timing_words(&schedule.timing, &schedule.time_zone),
            "next_run_at": schedule.next_run_at,
            "computer": self.computer_words(&schedule.machine, keeper),
            "kept_on": keeper.map(str::to_owned).unwrap_or_else(|| format!("{} (this computer)", self.schedule_home_name())),
            "agent": self.agent_words(&schedule.provider, schedule.model.as_deref(), schedule.effort.as_deref()),
            "permission_mode": schedule.permission_mode,
            "each_run": policy_words(schedule.thread_policy),
            "if_missed": missed_words(schedule.missed),
        });
        if keeper.is_none()
            && let Ok(Some(project)) = self.inner.store.project_get(schedule.project_id)
        {
            row["project"] = json!(project.name);
        }
        if !runs.is_empty() {
            row["recent_runs"] = json!(runs.iter().map(|run| self.run_row(run, keeper)).collect::<Vec<_>>());
        }
        if unavailable {
            row["unavailable"] = json!(format!(
                "{} is offline: this is its last known state, and it can’t be changed until it’s back.",
                keeper.unwrap_or("Its computer")
            ));
        }
        row
    }

    fn run_row(&self, run: &ScheduleRun, keeper: Option<&str>) -> Value {
        let computer = if !run.machine_name.is_empty() {
            run.machine_name.clone()
        } else {
            keeper.map(str::to_owned).unwrap_or_else(|| self.schedule_home_name())
        };
        let mut row = json!({
            "started_at": run.started_at,
            "trigger": run.trigger,
            "outcome": run.outcome,
            "computer": computer,
        });
        if let Some(reason) = &run.reason {
            row["reason"] = json!(reason);
        }
        if let Some(thread) = run.thread_id {
            row["thread_id"] = json!(thread);
        }
        row
    }
}

fn run_status(outcome: ScheduleRunOutcome) -> &'static str {
    match outcome {
        ScheduleRunOutcome::Started | ScheduleRunOutcome::Starting => "started",
        ScheduleRunOutcome::Skipped => "skipped",
        ScheduleRunOutcome::Failed => "failed",
    }
}

/// Whether another machine's listed schedule belongs to `project`: the same repository (any shared member for a
/// group), else the same name.
fn same_project(project: &Project, entry: &PeerListedSchedule) -> bool {
    use crate::network::git_transfer::same_repo;
    if let (Some(mine), Some(theirs)) = (&project.repo, &entry.repo)
        && same_repo(mine, theirs)
    {
        return true;
    }
    if project.repos.iter().any(|mine| entry.repos.iter().any(|theirs| same_repo(mine, theirs))) {
        return true;
    }
    let known = project.repo.as_ref().is_some_and(|repo| !repo.is_empty()) && entry.repo.as_ref().is_some_and(|repo| !repo.is_empty());
    !known && project.name.eq_ignore_ascii_case(&entry.project_name)
}

/// A changing call's operation receipt, so a retry returns the first result.
struct Receipt<'a> {
    actor: &'a str,
    name: &'a str,
    arguments: &'a Value,
    operation_id: Option<OperationId>,
}

impl Receipt<'_> {
    fn done(&self, store: &kybern_store::Store) -> Result<Option<Value>> {
        match self.operation_id {
            Some(id) => store.operation_receipt::<Value>(id, self.actor, self.name, self.arguments),
            None => Ok(None),
        }
    }

    fn begin(&self, store: &kybern_store::Store) -> Result<()> {
        if let Some(id) = self.operation_id {
            store.operation_begin(id, self.actor, self.name, self.arguments)?;
        }
        Ok(())
    }

    fn complete(&self, store: &kybern_store::Store, value: &Value) -> Result<()> {
        if let Some(id) = self.operation_id {
            store.operation_complete(id, value)?;
        }
        Ok(())
    }

    fn abandon(&self, store: &kybern_store::Store) -> Result<()> {
        if let Some(id) = self.operation_id {
            store.operation_abandon(id)?;
        }
        Ok(())
    }
}
