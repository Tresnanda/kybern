//! The home copy: one box event in, at most one home event out.
//!
//! The box is hostile, so [`judge`] is an allow-list over every kind of event: what a box has a reason to send is kept,
//! with everything that belongs to the home machine put back; the rest is refused. A refused event is skipped, not
//! retried. [`kybern_store::Store::box_event_store`] stores the outcome together with the box's position, so an event
//! is stored once however often it arrives.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use kybern_git::work_snapshot::is_object_id;
use kybern_protocol::*;
use kybern_store::{BoxEventOutcome, TurnUsageRow, amend_refs, hex_sha256, payload_refs};
use serde_json::Value;
use uuid::Uuid;

use super::link::{Link, LinkError};
use super::place::{Given, given, mark};
use super::{has_room, refusal};
use crate::orchestrator::sandbox::BoxEvent;
use crate::state::AppState;

/// The largest picture or file taken from a box.
const MAX_MEDIA_BYTES: u64 = methods::MAX_ASSET_BYTES;
/// No count of tokens or milliseconds a turn can reach: sums of them must not overflow.
const MAX_COUNT: u64 = 1_000_000_000_000;
const MAX_COST_USD: f64 = 100_000.0;
/// Tasks of one thread whose first event is remembered.
const MAX_TASKS: usize = 10_000;

/// What happens to a box event.
#[derive(Debug)]
pub enum Verdict {
    Keep(Box<EventPayload>),
    /// The thread's status changed; the rest of the box's thread row is ignored.
    Status(ThreadStatus),
    /// The model its session runs.
    Model(String),
    /// Expected, and of no use here.
    Skip,
    Refuse(&'static str),
}

/// Judge an event of `thread`'s box. Every kind is named, so a new one has to be decided here.
pub fn judge(thread: &Thread, payload: EventPayload) -> Verdict {
    use EventPayload as E;
    let keep = |payload| Verdict::Keep(Box::new(payload));
    let foreign = Verdict::Refuse("it names another thread");
    match payload {
        // The home machine made the thread, and its project, title, settings and archive state are its own.
        E::ThreadCreated { .. } => Verdict::Skip,
        E::ThreadUpdated { thread: theirs } => {
            if theirs.id != thread.id {
                return foreign;
            }
            Verdict::Status(match theirs.status {
                ThreadStatus::Archived => ThreadStatus::Idle,
                status => status,
            })
        }

        E::MessageQueued { message } if message.thread_id != thread.id => foreign,
        E::MessageQueueUpdated { message } if message.thread_id != thread.id => foreign,
        E::RuntimeTaskStarted { task } | E::RuntimeTaskUpdated { task } | E::RuntimeTaskCompleted { task }
            if task.thread_id != thread.id =>
        {
            foreign
        }
        E::CheckpointUpdated { checkpoint } if checkpoint.thread_id != thread.id => foreign,
        // Git gets these ids as arguments, also after the thread went on here.
        E::CheckpointUpdated { checkpoint } if !names_commits(&checkpoint, thread) => Verdict::Refuse("its checkpoint names no commit"),
        E::WorkspaceReverted { commit, .. } if !is_object_id(&commit) => Verdict::Refuse("its checkpoint names no commit"),
        E::ApprovalRequested { approval } | E::UserInputRequested { approval } | E::ApprovalAutoAllowed { approval }
            if approval.thread_id != thread.id =>
        {
            foreign
        }
        // Cards of Kybern's own tools act on the home machine: they write secrets, open sign-ins, grant apps.
        E::ApprovalRequested { approval } | E::UserInputRequested { approval } if approval.tool_name.starts_with("kybern_") => {
            Verdict::Refuse("only the home machine asks for its own tools")
        }

        payload @ (E::MessageQueued { .. }
        | E::MessageRemoved { .. }
        | E::MessageQueueUpdated { .. }
        | E::MessageSteered { .. }
        | E::SendWaitingForHarness { .. }
        | E::SendWaitEnded { .. }
        | E::TurnStarted { .. }
        | E::TurnResumed
        | E::ProviderSessionReleased { .. }
        | E::AssistantTextDelta { .. }
        | E::ImageReceived { .. }
        | E::AssistantThinkingDelta { .. }
        | E::AssistantThinkingCompleted { .. }
        | E::AssistantMessageCompleted { .. }
        | E::AssistantMessageBlocksRecovered { .. }
        | E::ToolCallStarted { .. }
        | E::ToolCallOutputDelta { .. }
        | E::ToolCallCompleted { .. }
        | E::RuntimeTaskStarted { .. }
        | E::RuntimeTaskUpdated { .. }
        | E::RuntimeTaskCompleted { .. }
        | E::AsyncQuestionsRequested { .. }
        | E::AsyncQuestionsAnswered { .. }
        | E::UserInputRequested { .. }
        | E::ApprovalRequested { .. }
        | E::ApprovalAutoAllowed { .. }
        | E::ProviderCommandsUpdated { .. }
        | E::ProviderUsageUpdated { .. }
        | E::IdleCompactionStarted { .. }
        | E::WorkspaceReverted { .. }) => keep(payload),
        // The agent's own ids mean nothing here, and a rewind would hand them to an agent on this machine.
        E::CheckpointUpdated { checkpoint } => {
            keep(E::CheckpointUpdated { checkpoint: Checkpoint { provider_turn_id: None, provider_turn_end: None, ..checkpoint } })
        }

        // Who answered is known here: a client of the home machine.
        E::ApprovalResolved { approval_id, decision, .. } => keep(E::ApprovalResolved { approval_id, decision, answered_by: None }),
        E::TurnCompleted { stop_reason, usage, cost_usd, duration_ms, terminal_message_id, turn_usage } => keep(E::TurnCompleted {
            stop_reason,
            usage,
            cost_usd: cost_usd.filter(|cost| cost.is_finite()).map(|cost| cost.clamp(0.0, MAX_COST_USD)),
            duration_ms: duration_ms.min(MAX_COUNT),
            terminal_message_id,
            turn_usage,
        }),
        E::TurnFailed { error, problem, turn_usage } => {
            // A refused sign-in is mended here, with the one for sandboxes.
            let ours = super::sign_in::turn_problem(thread.provider.kind, problem.as_ref(), &error);
            keep(E::TurnFailed { error, problem: ours.or(problem.map(their_problem)), turn_usage })
        }
        // `data` makes some notices offer actions on this machine's accounts and threads.
        E::ProviderNotice { level, text, problem, .. } => {
            keep(E::ProviderNotice { level, text, data: None, problem: problem.map(their_problem) })
        }
        // The account is the one chosen here, whatever the box calls it, and no conversation here is the box's to name.
        E::SessionCleared { .. } => keep(E::SessionCleared { previous_session_id: None, provider: thread.provider.clone() }),
        E::TurnSettingsChanged { model, effort, previous_model, previous_effort, .. } => {
            keep(E::TurnSettingsChanged { provider: thread.provider.clone(), model, effort, previous_model, previous_effort })
        }

        // The agent's own conversation id means nothing here, and a session could be started from it.
        E::ProviderSessionBound { model: Some(model), .. } if is_model_name(&model) => Verdict::Model(model),
        E::ProviderSessionBound { .. } => Verdict::Skip,
        // Another person's or thread's business, or something only the home machine decides.
        E::ThreadArchived
        | E::WorktreeCleaned { .. }
        | E::WorktreeRestored { .. }
        | E::SessionImported { .. }
        | E::SubagentMessageUpdated { .. }
        | E::ThreadNotesUpdated { .. }
        | E::ThreadMessageHeld { .. }
        | E::ThreadMessageResolved { .. }
        | E::ThreadMessageUpdated { .. }
        | E::HtmlPublished { .. }
        | E::VisualAnswered { .. }
        | E::BrowserOpenRequested { .. }
        | E::BrowserOpenResolved { .. }
        | E::McpSignInRequested { .. }
        | E::McpSignInResolved { .. }
        | E::McpAppAttached { .. }
        | E::SessionTransitioned { .. }
        | E::AccountSwitched { .. }
        | E::AccountWait { .. }
        | E::AccountWaitEnded { .. }
        | E::OutsideRepoChanged { .. }
        | E::PullRequestLinked { .. }
        | E::ContextRotationStarted { .. }
        | E::ContextRotated { .. }
        | E::HandoffEdited { .. }
        | E::HistoryImported { .. } => Verdict::Refuse("a box has no business sending it"),
    }
}

fn is_model_name(model: &str) -> bool {
    !model.is_empty() && model.len() <= 200 && model.bytes().all(|byte| byte.is_ascii_graphic())
}

/// Whether a checkpoint holds object ids alone, by path only for the repositories the thread works in.
fn names_commits(checkpoint: &Checkpoint, thread: &Thread) -> bool {
    let ids = |before: &str, after: &Option<String>| is_object_id(before) && after.as_deref().is_none_or(is_object_id);
    let its_own = |repo: &str| thread.members.iter().any(|member| member.included && member.path == repo);
    ids(&checkpoint.before, &checkpoint.after) && checkpoint.repos.iter().all(|repo| its_own(&repo.repo) && ids(&repo.before, &repo.after))
}

/// A problem in the box, as text: its fix buttons would act on this machine. A signed-out agent is worded for a sandbox.
fn their_problem(problem: Problem) -> Problem {
    let subject = match problem.kind {
        ProblemKind::SignedOut => Some(sandbox_subjects::AGENT_SIGNED_OUT.to_string()),
        _ => problem.subject.map(|subject| bounded(subject, 200)),
    };
    Problem {
        subject,
        title: problem.title.map(|title| bounded(title, 300)),
        hint: problem.hint.map(|hint| bounded(hint, 1000)),
        action: None,
        secondary: None,
        ..Problem::new(problem.kind, problem.detail.unwrap_or_default())
    }
}

/// An error of the box, for a client of this machine.
pub fn their_error(error: RpcError) -> RpcError {
    let problem = error.problem().map(their_problem);
    let bare = RpcError::new(error.code, bounded(error.message, 4000));
    match problem {
        Some(problem) => bare.with_problem(&problem),
        None => bare,
    }
}

fn bounded(mut text: String, max: usize) -> String {
    if text.len() > max {
        let mut end = max;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

/// Keep every number in `value` within what a real count can be.
fn bound_counts(value: &mut Value) {
    match value {
        Value::Number(number) => {
            let bounded = number.as_u64().map(|n| n.min(MAX_COUNT).into());
            let bounded = bounded.or_else(|| number.as_f64().and_then(|n| serde_json::Number::from_f64(n.clamp(0.0, MAX_COUNT as f64))));
            *number = bounded.unwrap_or_else(|| 0.into());
        }
        Value::Array(items) => items.iter_mut().for_each(bound_counts),
        Value::Object(map) => map.values_mut().for_each(bound_counts),
        _ => {}
    }
}

/// Stores what one box sends, in order.
pub struct HomeCopy {
    thread_id: ThreadId,
    box_id: Uuid,
    /// The home event each provider task began with, which places its row in the transcript.
    tasks: HashMap<String, EventSeq>,
}

impl HomeCopy {
    pub fn new(state: &AppState, thread_id: ThreadId, box_id: Uuid) -> anyhow::Result<Self> {
        let tasks = state.store.runtime_tasks_for_thread(thread_id)?;
        Ok(Self { thread_id, box_id, tasks: tasks.into_iter().map(|task| (task.id, task.started_seq)).collect() })
    }

    /// Store one event. `Err` is a lost connection or a failing store: nothing was stored, and the event comes again.
    pub async fn take(&mut self, state: &AppState, link: &Link, raw: Value) -> Result<(), LinkError> {
        let failed = |error: anyhow::Error| LinkError::Lost(format!("could not store an event of the box: {error:#}"));
        has_room(state, 0).map_err(|full| LinkError::Refused(refusal(&full)))?;
        let Some(box_seq) = raw.get("seq").and_then(Value::as_i64).filter(|seq| *seq > 0) else {
            tracing::warn!(target: "kybern::sandbox", thread_id = %self.thread_id, "refused a box event without a position");
            return Ok(());
        };
        let place = state.store.sandbox_box_thread(self.box_id, self.thread_id).map_err(failed)?;
        if place.is_none_or(|place| box_seq <= place.last_box_event) {
            return Ok(());
        }
        let refuse = |reason: &str, kind: &str| {
            tracing::warn!(target: "kybern::sandbox", thread_id = %self.thread_id, box_seq, kind, reason, "refused a box event");
        };
        let Some(thread) = state.store.thread_get(self.thread_id).map_err(failed)? else { return Ok(()) };
        let mut stored = BoxEvent {
            box_id: self.box_id,
            thread_id: self.thread_id,
            box_seq,
            turn_id: None,
            at: Utc::now(),
            payload: None,
            status: None,
            usage: None,
        };
        match read(&raw) {
            Err(reason) => refuse(reason, raw.get("kind").and_then(Value::as_str).unwrap_or("unknown")),
            Ok(event) if event.thread_id != self.thread_id => {
                refuse("it names another thread", event.payload.kind());
                return Ok(());
            }
            Ok(event) => {
                let kind = event.payload.kind();
                stored.turn_id = event.turn_id;
                stored.at = event.at.clamp(thread.created_at, Utc::now().max(thread.created_at));
                let verdict = match self.touches_ours(state, &event.payload).map_err(failed)? {
                    Some(reason) => Verdict::Refuse(reason),
                    None => judge(&thread, event.payload),
                };
                match verdict {
                    Verdict::Keep(mut payload) => {
                        self.note_sign_in(state, &thread, &mut payload).await.map_err(failed)?;
                        super::chips::as_written(state, &mut payload).map_err(failed)?;
                        if let EventPayload::MessageQueued { message } = &*payload
                            && state.store.queue_receipt(message.id).map_err(failed)?.is_none()
                        {
                            mark(state, message.id, Given::Theirs).map_err(failed)?;
                        }
                        self.fetch_media(state, link, &mut payload).await?;
                        self.place_task(&mut payload);
                        stored.usage = usage(&thread, &payload, event.turn_id, stored.at);
                        stored.payload = Some(*payload);
                    }
                    Verdict::Status(status) => stored.status = Some(status),
                    Verdict::Model(model) => state.orchestrator.sandbox_runs_model(&thread, model).map_err(failed)?,
                    Verdict::Skip => {}
                    Verdict::Refuse(reason) => refuse(reason, kind),
                }
            }
        }
        match state.orchestrator.store_box_event(stored).map_err(failed)? {
            BoxEventOutcome::Stored(event) => {
                if let EventPayload::RuntimeTaskStarted { task }
                | EventPayload::RuntimeTaskUpdated { task }
                | EventPayload::RuntimeTaskCompleted { task } = &event.payload
                    && self.tasks.len() < MAX_TASKS
                {
                    self.tasks.entry(task.id.clone()).or_insert(task.started_seq);
                }
            }
            BoxEventOutcome::Refused(reason) => refuse(reason, "stored"),
            BoxEventOutcome::Skipped => {}
        }
        Ok(())
    }

    /// A turn that ended tells whether the sign-in the box has from its service still works.
    async fn note_sign_in(&self, state: &AppState, thread: &Thread, payload: &mut EventPayload) -> anyhow::Result<()> {
        let failed = match payload {
            EventPayload::TurnFailed { problem: Some(problem), .. }
                if problem.subject.as_deref() == Some(sandbox_subjects::AGENT_SIGNED_OUT) =>
            {
                Some(problem)
            }
            EventPayload::TurnCompleted { .. } => None,
            _ => return Ok(()),
        };
        let Some(row) = state.store.sandbox_box(self.box_id)? else { return Ok(()) };
        super::sign_in::turn_ended(state, &row, thread.provider.kind, failed).await?;
        if thread.provider.kind == ProviderKind::Antigravity {
            super::sign_in::google::bring_home_soon(state, self.box_id);
        }
        Ok(())
    }

    /// Why the event may not be taken: it would change something in this thread that is this machine's own.
    fn touches_ours(&self, state: &AppState, payload: &EventPayload) -> anyhow::Result<Option<&'static str>> {
        let id = match payload {
            EventPayload::TurnStarted { message_id, .. }
            | EventPayload::MessageSteered { message_id, .. }
            | EventPayload::MessageRemoved { message_id } => *message_id,
            EventPayload::MessageQueueUpdated { message } => {
                // A message written here says what was written here: it can still be sent somewhere else. An edit that
                // the box took is noted by whoever forwarded it (`super::forward`).
                let ours = state.store.queue_is_pending(message.id)? && given(&state.store, message.id)? != Given::Theirs;
                return Ok(ours.then_some("it changes a message of the home machine"));
            }
            EventPayload::ApprovalResolved { approval_id, .. } => {
                let ours = state.store.approval_get(*approval_id)?.is_some_and(|(card, _)| state.orchestrator.is_home_card(&card));
                return Ok(ours.then_some("it answers a card of the home machine"));
            }
            _ => return Ok(None),
        };
        let kept = state.store.queue_is_pending(id)? && matches!(given(&state.store, id)?, Given::No | Given::Refused);
        Ok(kept.then_some("it takes a message the box was never given"))
    }

    /// A task's positions are home events, not the box's.
    fn place_task(&self, payload: &mut EventPayload) {
        if let EventPayload::RuntimeTaskStarted { task }
        | EventPayload::RuntimeTaskUpdated { task }
        | EventPayload::RuntimeTaskCompleted { task } = payload
        {
            task.started_seq = self.tasks.get(&task.id).copied().unwrap_or(0);
            task.updated_seq = 0;
        }
    }

    /// Fetch the media an event names by its content hash, before the event is stored. What the box doesn't have, or
    /// what isn't what its hash says, is left out of the event.
    async fn fetch_media(&self, state: &AppState, link: &Link, payload: &mut EventPayload) -> Result<(), LinkError> {
        let mut kept = HashSet::new();
        for media in payload_refs(payload) {
            if kept.contains(&media.hash) || !kybern_store::is_media_hash(&media.hash) || media.size > MAX_MEDIA_BYTES {
                continue;
            }
            let Some(dir) = state.store.media_dir().cloned() else { break };
            has_room(state, media.size).map_err(|full| LinkError::Refused(refusal(&full)))?;
            // Written again even when it is here: that keeps the sweep from removing it before the event names it.
            let here = dir.read(&media).ok().filter(|bytes| bytes.len() as u64 == media.size);
            let bytes = match here {
                Some(bytes) => Some(bytes),
                None => link.fetch(&format!("/assets/{}", media.hash), media.size).await?,
            };
            let Some(bytes) = bytes.filter(|bytes| bytes.len() as u64 == media.size && hex_sha256(bytes) == media.hash) else {
                tracing::warn!(target: "kybern::sandbox", thread_id = %self.thread_id, hash = media.hash, "a box's file didn't match its hash");
                continue;
            };
            tokio::task::spawn_blocking(move || dir.write(&bytes))
                .await
                .map_err(anyhow::Error::from)
                .and_then(|written| written)
                .map_err(|error| LinkError::Lost(format!("could not keep a file of the box: {error:#}")))?;
            kept.insert(media.hash);
        }
        amend_refs(payload, &mut |media| {
            if !served_mime(&media.mime) {
                media.mime = "application/octet-stream".into();
            }
            kept.contains(&media.hash)
        });
        Ok(())
    }
}

/// Parse an event, with its counts bounded.
fn read(raw: &Value) -> Result<ThreadEvent, &'static str> {
    let mut raw = raw.clone();
    if let Some(map) = raw.as_object_mut() {
        for key in ["usage", "turn_usage", "used_tokens", "context_tokens"] {
            if let Some(counts) = map.get_mut(key) {
                bound_counts(counts);
            }
        }
        if let Some(Value::Object(task)) = map.get_mut("task") {
            for key in ["usage", "turn_usage", "stats"] {
                if let Some(counts) = task.get_mut(key) {
                    bound_counts(counts);
                }
            }
        }
    }
    serde_json::from_value(raw).map_err(|_| "it can't be read")
}

/// Whether the home machine may serve a stored file with this type: nothing a browser would run.
fn served_mime(mime: &str) -> bool {
    let known = ["image/", "audio/", "video/"].iter().any(|family| mime.starts_with(family)) || mime == "application/pdf";
    known && mime.len() <= 100 && mime.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"/+-.".contains(&byte))
}

fn usage(thread: &Thread, payload: &EventPayload, turn_id: Option<TurnId>, at: DateTime<Utc>) -> Option<TurnUsageRow> {
    let (usage, cost_usd, duration_ms) = match payload {
        EventPayload::TurnCompleted { turn_usage: Some(usage), cost_usd, duration_ms, .. } => (usage, *cost_usd, *duration_ms),
        EventPayload::TurnFailed { turn_usage: Some(usage), .. } => (usage, None, 0),
        _ => return None,
    };
    let row = crate::orchestrator::turn_usage_row(thread, turn_id?, usage, cost_usd, duration_ms);
    Some(TurnUsageRow { at, ..row })
}
