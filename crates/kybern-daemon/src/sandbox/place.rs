//! One thread in a box, on an open connection: its events come home, its messages go out.
//!
//! Both sides may be repeated at any point. An event that arrives twice is stored once, by its position in the box; a
//! message that is offered twice is taken once, by its id.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use kybern_protocol::methods::*;
use kybern_protocol::*;
use kybern_store::Store;

use super::chips;
use super::home_copy::{HomeCopy, their_error};
use super::life::Event;
use super::link::{EventStream, FromThread, Link, LinkError};
use super::sign_in::give;
use super::{Place, Ready, base_branch, box_project_dir, renew, set_stage, unreachable, work_dir};
use crate::state::AppState;

/// What the box was last told about how the thread's agent runs.
type Choice = (Option<String>, Option<String>, PermissionMode);

/// What this connection knows about that.
enum Told {
    /// It said this one.
    Now(Choice),
    /// It said nothing: this one goes with the next message.
    Later(Choice),
}

/// Whether a box that was just connected to has to hear the choice before the thread's next message: it works, or could go
/// on by itself with another choice than it had.
fn must_hear(state: &AppState, place: &Place, thread: &Thread, choice: &Choice) -> anyhow::Result<bool> {
    let here = state.store.sandbox_box_thread(place.box_id, place.thread_id)?;
    Ok(match here.map(|here| serde_json::from_value::<Choice>(here.data["told"].clone())) {
        Some(Ok(told)) => told != *choice,
        // An older Kybern didn't note it.
        _ => matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval),
    })
}

fn choice(state: &AppState, thread: &Thread) -> anyhow::Result<Choice> {
    Ok((state.orchestrator.sandbox_model(thread)?, thread.effort.clone(), thread.permission_mode))
}

/// Who has a queued message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Given {
    /// Only this machine. The box doesn't know it.
    No,
    /// It was offered, so the box may have it: only the box can change or remove it. It is offered again after a lost
    /// connection.
    Offered,
    /// The box put it in the queue itself, so it is only for the agent in that box (`super::recover::put_aside`).
    Theirs,
    /// The box refused it. It stays here, and neither goes there again nor wakes the box.
    Refused,
}

pub fn given(store: &Store, id: MessageId) -> anyhow::Result<Given> {
    Ok(match store.meta_get(&format!("sandbox_given:{id}"))?.as_deref() {
        Some("offered") => Given::Offered,
        Some("theirs") => Given::Theirs,
        Some("refused") => Given::Refused,
        _ => Given::No,
    })
}

pub fn mark(state: &AppState, id: MessageId, given: Given) -> anyhow::Result<()> {
    let value = match given {
        Given::No => "",
        Given::Offered => "offered",
        Given::Theirs => "theirs",
        Given::Refused => "refused",
    };
    state.store.meta_set(&format!("sandbox_given:{id}"), value)
}

fn steers_key(id: MessageId) -> String {
    format!("sandbox_steers:{id}")
}

/// Whether a message goes into the running turn. Its box can have taken it when the connection ended, so it is asked the
/// same again before it gets the message as a follow-up: it answers that by the message's id, and its queue doesn't.
fn steers(store: &Store, id: MessageId) -> anyhow::Result<bool> {
    Ok(store.meta_get(&steers_key(id))?.is_some_and(|steers| !steers.is_empty()))
}

fn runs_key(id: MessageId) -> String {
    format!("sandbox_runs:{id}")
}

/// The model and effort that are chosen now.
fn chosen(state: &AppState, thread: &Thread) -> anyhow::Result<String> {
    let (model, effort, _) = choice(state, thread)?;
    Ok(serde_json::to_string(&(model, effort))?)
}

/// Note what a message is given to the box with: its turn keeps that, whatever is chosen meanwhile. When it is given again
/// with something else, nobody knows which of them the box took.
fn note_runs(state: &AppState, thread: &Thread, id: MessageId) -> anyhow::Result<()> {
    let now = chosen(state, thread)?;
    let same = state.store.meta_get(&runs_key(id))?.is_none_or(|before| before == now);
    state.store.meta_set(&runs_key(id), if same { &now } else { "" })
}

/// Whether the running turn has the model and effort that are chosen now. A box takes every steer for the user's and
/// restarts the turn when they changed; only the user may cause that.
fn runs_as_chosen(state: &AppState, thread: &Thread) -> anyhow::Result<bool> {
    let began = state.store.latest_event_of_kinds(thread.id, &["turn_started"])?;
    let Some(EventPayload::TurnStarted { message_id, .. }) = began.map(|event| event.payload) else { return Ok(false) };
    Ok(state.store.meta_get(&runs_key(message_id))? == Some(chosen(state, thread)?))
}

fn held_key(thread_id: ThreadId) -> String {
    format!("sandbox_held:{thread_id}")
}

/// Why the messages of an agent stay here: its start failed, and its parent was told so. They wait for somebody to ask for
/// them again (`Orchestrator::sandbox_goes_on`), so that nothing starts later that nobody waits for.
pub fn held(store: &Store, thread_id: ThreadId) -> Option<Problem> {
    let held = store.meta_get(&held_key(thread_id)).ok().flatten().filter(|held| !held.is_empty())?;
    Some(serde_json::from_str(&held).unwrap_or_else(|_| super::not_ready("the agent couldn't start")))
}

pub fn hold(store: &Store, thread_id: ThreadId, why: Option<&Problem>) -> anyhow::Result<()> {
    store.meta_set(&held_key(thread_id), &why.map(serde_json::to_string).transpose()?.unwrap_or_default())
}

/// The messages that wait here for the box.
pub fn waiting(store: &Store, thread_id: ThreadId) -> Vec<MessageId> {
    if held(store, thread_id).is_some() {
        return Vec::new();
    }
    let waits = |id: &MessageId| matches!(given(store, *id), Ok(Given::No | Given::Offered));
    store.queue_list(Some(thread_id)).unwrap_or_default().into_iter().map(|message| message.id).filter(waits).collect()
}

pub fn has_waiting(store: &Store, thread_id: ThreadId) -> bool {
    !waiting(store, thread_id).is_empty()
}

/// Keep one thread in step with its box until the connection ends. Nothing here ends the connection: the other threads
/// of the box use it too.
pub async fn run(state: AppState, place: Arc<Place>, link: Arc<Link>, signed_in: Arc<give::Told>) {
    tokio::select! {
        _ = place.left.cancelled() => {}
        _ = stay_in_step(&state, &place, &link, &signed_in) => {}
    }
}

async fn stay_in_step(state: &AppState, place: &Place, link: &Arc<Link>, signed_in: &give::Told) {
    let mut tries = 0;
    while link.is_open() {
        match follow(state, place, link, signed_in).await {
            Ok(()) => tries = 0,
            Err(LinkError::Lost(reason)) => {
                tries += 1;
                tracing::info!(target: "kybern::sandbox", thread_id = %place.thread_id, reason, tries, "a sandbox thread fell out of step");
                tokio::time::sleep(super::worker::backoff(state, tries)).await;
            }
            Err(LinkError::Refused(error)) => {
                tracing::warn!(target: "kybern::sandbox", thread_id = %place.thread_id, error = error.message, "a box refused its thread");
                let problem = their_error(error).problem().unwrap_or_else(|| unreachable("the box refused the thread"));
                if state.sandboxes.runs_older(place.box_id) && renew::may_be_its_age(&problem) {
                    place.waits_for_update(state);
                } else {
                    place.failed(state, &super::for_thread(&problem));
                }
                // Until somebody asks again.
                place.changed.notified().await;
            }
        }
    }
}

/// Open the thread in the box, take in what happened, then carry both directions. `Ok`: the box dropped events, start over.
async fn follow(state: &AppState, place: &Place, link: &Arc<Link>, signed_in: &give::Told) -> Result<(), LinkError> {
    let local = |error: anyhow::Error| LinkError::Lost(format!("{error:#}"));
    let thread = state.store.thread_get(place.thread_id).map_err(local)?.ok_or_else(|| local(anyhow::anyhow!("the thread is gone")))?;
    place.updating.store(false, Ordering::SeqCst);
    if let Some(problem) = held(&state.store, thread.id)
        && !in_box(state, place).map_err(local)?
    {
        // Nobody waits for it, so nothing is made ready for it either.
        place.shows_failure(state, &problem);
        place.changed.notified().await;
        return Ok(());
    }
    if !super::prepare::before_open(state, place, link).await? {
        // The answer to the question asks for the box again.
        place.changed.notified().await;
        return Ok(());
    }
    let params = open_params(state, place, &thread).await.map_err(local)?;
    let opened = link.call_typed::<BoxOpen>(&params).await?;
    let identity = state.store.sandbox_box(place.box_id).map_err(local)?.and_then(|row| row.identity);
    if identity.as_deref() != Some(opened.identity.as_str()) {
        return Err(LinkError::Refused(RpcError::internal("the box daemon has another identity than before")));
    }
    super::keep::restore(state, place, link).await?;
    super::prepare::after_open(state, place, link).await?;
    // A box that lost power can come back without its last events, which are here. What follows them is new.
    let starts: Vec<_> = opened.starts.iter().map(|start| (start.id, start.head_seq)).collect();
    let (position, lost) = state.store.sandbox_box_rewind(place.box_id, place.thread_id, opened.head_seq, &starts).map_err(local)?;
    if lost {
        tracing::warn!(target: "kybern::sandbox", thread_id = %place.thread_id, position, "a box came back without its last events");
    }
    state
        .orchestrator
        .update_sandbox(place.thread_id, |thread| {
            let status = if opened.status == ThreadStatus::Archived { ThreadStatus::Idle } else { opened.status };
            let changed = thread.status != ThreadStatus::Archived && thread.status != status;
            if changed {
                thread.status = status;
                super::working_or_idle(thread);
            }
            changed
        })
        .map_err(local)?;
    let mut stream = link.subscribe(place.thread_id, position).await?;
    let mut copy = HomeCopy::new(state, place.thread_id, place.box_id).map_err(local)?;
    if !take_events(state, link, &mut stream, &mut copy).await? {
        return Ok(());
    }
    if lost {
        state.orchestrator.sandbox_lost_events(place.thread_id).map_err(local)?;
    }
    if matches!(opened.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
        state.orchestrator.sandbox_works_again(place.thread_id);
    }
    place.show(state, |sandbox| {
        if sandbox.stage == SandboxStage::Starting {
            sandbox.step = Some(SandboxStep::SigningIn);
        }
    });
    // Before anything can start in the box, a terminal included. A sign-in that is missing is said below.
    signed_in.give(state, place.box_id, link, &thread).await?;
    place.up(state, link, params.checkout_path, opened.screen);
    // Both at once: a message can wait for a box that is slow to take it while events keep coming.
    tokio::select! {
        ended = take_events(state, link, &mut stream, &mut copy) => ended.map(drop),
        ended = send_messages(state, place, link, signed_in) => ended,
    }
}

/// Store events until the stream is up to date (`true`) or lost some (`false`).
async fn take_events(state: &AppState, link: &Link, stream: &mut EventStream, copy: &mut HomeCopy) -> Result<bool, LinkError> {
    loop {
        match stream.next().await {
            None => return Err(LinkError::Lost("the connection to the box ended".into())),
            Some(FromThread::Event(event)) => copy.take(state, link, event).await?,
            Some(FromThread::Lagged) => return Ok(false),
            Some(FromThread::Ready) => return Ok(true),
        }
    }
}

/// Whether the thread's checkout is in the box.
fn in_box(state: &AppState, place: &Place) -> anyhow::Result<bool> {
    Ok(state.store.sandbox_box_thread(place.box_id, place.thread_id)?.is_some_and(|here| here.data["placed"] == true))
}

async fn send_messages(state: &AppState, place: &Place, link: &Arc<Link>, signed_in: &give::Told) -> Result<(), LinkError> {
    // What this connection told the box already.
    let mut told = None;
    let mut sent = std::collections::HashSet::new();
    loop {
        give_messages(state, place, link, signed_in, &mut told, &mut sent).await?;
        place.changed.notified().await;
    }
}

/// Give the box every message that waits here, oldest first. A message stays in the queue here until the box says that
/// it started, so each connection offers it again; the box knows it by its id.
async fn give_messages(
    state: &AppState,
    place: &Place,
    link: &Arc<Link>,
    signed_in: &give::Told,
    told: &mut Option<Told>,
    sent: &mut std::collections::HashSet<MessageId>,
) -> Result<(), LinkError> {
    let local = |error: anyhow::Error| LinkError::Lost(format!("{error:#}"));
    let _delivery = place.delivery.lock().await;
    let Some(thread) = state.store.thread_get(place.thread_id).map_err(local)? else { return Ok(()) };
    let missing = signed_in.give(state, place.box_id, link, &thread).await?;
    let waiting = has_waiting(&state.store, thread.id);
    if !place.signed_in(state, missing.filter(|_| waiting)) {
        return Ok(());
    }
    let choice = choice(state, &thread).map_err(local)?;
    if told.is_none() && !waiting && !must_hear(state, place, &thread, &choice).map_err(local)? {
        // It comes with the next message: a box that wakes has many threads, and most of them have nothing to do.
        *told = Some(Told::Later(choice.clone()));
    }
    let known = match told {
        Some(Told::Now(told)) => *told == choice,
        Some(Told::Later(seen)) => *seen == choice && !waiting,
        None => false,
    };
    if !known {
        let (model, effort, permission_mode) = choice.clone();
        let update = ThreadsUpdateParams {
            thread_id: place.thread_id,
            title: None,
            pinned: None,
            permission_mode: Some(permission_mode),
            // An empty one means the harness's own default.
            model: Some(model.unwrap_or_default()),
            effort: Some(effort.unwrap_or_default()),
            keep_out_of_older: None,
            move_out_of_older: false,
            done: None,
        };
        match link.call_typed::<ThreadsUpdate>(&update).await {
            Err(LinkError::Refused(error)) => notice(state, place, "The sandbox didn't take the new model or permissions", error),
            other => drop(other?),
        }
        let noted = serde_json::to_value(&choice).map_err(|error| local(error.into()))?;
        state.store.sandbox_box_thread_update(place.box_id, place.thread_id, |here| here.data["told"] = noted).map_err(local)?;
        *told = Some(Told::Now(choice));
    }
    if held(&state.store, thread.id).is_some() {
        return Ok(());
    }
    for message in state.store.queue_list(Some(place.thread_id)).map_err(local)? {
        let id = message.id;
        if sent.contains(&id) || matches!(given(&state.store, id).map_err(local)?, Given::Theirs | Given::Refused) {
            continue;
        }
        if !matches!(give(state, place, link, &thread, message).await?, Taken::No) {
            sent.insert(id);
        }
    }
    Ok(())
}

/// What the box did with a message.
enum Taken {
    /// It refused it.
    No,
    Queued,
    /// This turn took it.
    Steered(TurnId),
}

/// Give the box a message of the queue. Only with [`Place::delivery`] held.
async fn give(state: &AppState, place: &Place, link: &Link, thread: &Thread, message: QueuedMessage) -> Result<Taken, LinkError> {
    let local = |error: anyhow::Error| LinkError::Lost(format!("{error:#}"));
    let id = message.id;
    mark(state, id, Given::Offered).map_err(local)?;
    state.sandboxes.tell(place.box_id, Event::Given(place.thread_id));
    match offer(state, link, thread, message).await {
        Err(LinkError::Refused(error)) => {
            mark(state, id, Given::Refused).map_err(local)?;
            notice(state, place, "The sandbox didn't take a message. It is still in the queue", error);
            Ok(Taken::No)
        }
        other => other,
    }
}

async fn offer(state: &AppState, link: &Link, thread: &Thread, mut message: QueuedMessage) -> Result<Taken, LinkError> {
    let local = |error: anyhow::Error| LinkError::Lost(format!("{error:#}"));
    give_files(state, link, &mut message).await?;
    if steers(&state.store, message.id).map_err(local)? {
        // What was chosen can have changed since the last time.
        if runs_as_chosen(state, thread).map_err(local)? {
            match link.call_typed::<ThreadsSteer>(&message).await {
                Ok(taken) if !taken.queued => return Ok(Taken::Steered(taken.turn_id)),
                Err(error @ LinkError::Lost(_)) => return Err(error),
                // The turn is over, or its agent takes nothing now.
                _ => {}
            }
        }
        state.store.meta_set(&steers_key(message.id), "").map_err(local)?;
    }
    note_runs(state, thread, message.id).map_err(local)?;
    link.call_typed::<QueueAdd>(&message).await.map(|_| Taken::Queued)
}

/// Put a message of this machine's own into the running turn. It is in the queue here before the box hears of it, and
/// leaves it when the box's event says that the turn has it, so wherever this ends it is neither lost nor there twice.
pub async fn steer(state: &AppState, message: QueuedMessage) -> anyhow::Result<Option<TurnId>> {
    use anyhow::Context as _;
    let place = state.sandboxes.place(message.thread_id).context("the sandbox no longer exists")?;
    let _delivery = place.delivery.lock().await;
    let ready = place.ready.borrow().clone();
    let Ready::Up(link) = ready else { anyhow::bail!("the sandbox isn't connected") };
    let thread = state.store.thread_get(message.thread_id)?.context("the thread is gone")?;
    anyhow::ensure!(runs_as_chosen(state, &thread)?, "the thread changes its model on its next turn, so the message waits for that");
    state.store.meta_set(&steers_key(message.id), "yes")?;
    state.orchestrator.enqueue(message.clone())?;
    Ok(match give(state, &place, &link, &thread, message).await {
        Ok(Taken::Steered(turn)) => Some(turn),
        Ok(_) => None,
        // It is given to the box again, which knows whether it has it.
        Err(error) => {
            tracing::info!(target: "kybern::sandbox", thread_id = %thread.id, %error, "could not tell whether a turn took a message");
            None
        }
    })
}

/// Make a message complete for the box: the notes and pictures inside it, its attachments sent ahead.
pub async fn give_files(state: &AppState, link: &Link, queued: &mut QueuedMessage) -> Result<(), LinkError> {
    let message = &mut queued.message;
    chips::for_box(state, queued.thread_id, queued.id, message)
        .and_then(|()| state.store.inline_message(message))
        .map_err(|error| LinkError::Refused(RpcError::internal(format!("{error:#}"))))?;
    crate::network::asset_push::carry_to_box(state, link, message).await
}

fn notice(state: &AppState, place: &Place, what: &str, error: RpcError) {
    let error = their_error(error);
    state.orchestrator.sandbox_notice(place.thread_id, format!("{what}: {}", error.message), error.problem());
}

async fn open_params(state: &AppState, place: &Place, thread: &Thread) -> anyhow::Result<BoxOpenParams> {
    use anyhow::Context as _;
    let row = state.store.sandbox_box(place.box_id)?.context("the box is gone")?;
    let here = state.store.sandbox_box_thread(place.box_id, place.thread_id)?.context("the thread left the box")?;
    let project = state.store.project_get(row.project_id)?.context("the project is gone")?;
    let work_dir = work_dir(&row).context("the box has no work folder yet")?;
    let project_dir = box_project_dir(&row).context("the box has no project folder")?;
    let base_branch = base_branch(&here);
    // The same answer that `sign_in::give` sends to the box.
    let git = super::sign_in::github::for_box(state, project.id).await.0;
    let members = thread.members.iter().map(|member| BoxMember {
        path: member.path.clone(),
        name: member.name.clone(),
        base_branch: member.base_branch.clone().filter(|_| !member.missing),
        push_through_home: git.members_through_home.contains(&member.path),
        missing: member.missing || !member.included,
    });
    Ok(BoxOpenParams {
        project_id: project.id,
        project_name: project.name,
        project_path: format!("{work_dir}/{project_dir}"),
        checkout_path: format!("{work_dir}/{}", here.checkout_path),
        branch: here.branch.context("the thread has no branch")?,
        base_branch,
        thread_id: thread.id,
        title: thread.title.clone(),
        provider: thread.provider.kind,
        model: state.orchestrator.sandbox_model(thread)?,
        effort: thread.effort.clone(),
        permission_mode: thread.permission_mode,
        push_through_home: git.push_through_home,
        members: members.collect(),
    })
}

impl Place {
    fn failed(&self, state: &AppState, problem: &Problem) {
        self.shows_failure(state, problem);
        if has_waiting(&state.store, self.thread_id) {
            state.orchestrator.sandbox_agent_signed_out(self.thread_id, problem);
            state.orchestrator.sandbox_child_failed(self.thread_id, problem);
        }
    }

    fn shows_failure(&self, state: &AppState, problem: &Problem) {
        self.show(state, |sandbox| {
            set_stage(sandbox, SandboxStage::Failed);
            sandbox.problem = Some(problem.clone());
        });
        self.ready.send_replace(Ready::Failed(problem.clone().into()));
    }

    /// Show that the thread's messages wait for a sign-in, or that they don't any more. The box itself works, so its
    /// files and terminals stay reachable. Returns whether messages can go.
    fn signed_in(&self, state: &AppState, missing: Option<Problem>) -> bool {
        let signed_in = missing.is_none();
        if let Some(problem) = &missing {
            state.orchestrator.sandbox_agent_signed_out(self.thread_id, problem);
            state.orchestrator.sandbox_child_failed(self.thread_id, problem);
        }
        let held = held(&state.store, self.thread_id).is_some();
        self.show(state, |sandbox| match missing {
            Some(problem) => {
                set_stage(sandbox, SandboxStage::Failed);
                sandbox.problem = Some(super::for_thread(&problem));
            }
            None if sandbox.stage == SandboxStage::Failed && !held => set_stage(sandbox, SandboxStage::Idle),
            None => {}
        });
        signed_in
    }

    fn up(&self, state: &AppState, link: &Arc<Link>, checkout: String, screen: Option<SandboxScreen>) {
        let working = |thread: Thread| matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
        let works = state.store.thread_get(self.thread_id).ok().flatten().is_some_and(working);
        let held = held(&state.store, self.thread_id).filter(|_| !works);
        self.show(state, |sandbox| {
            (sandbox.checkout, sandbox.screen) = (Some(checkout), screen);
            if let Some(problem) = held {
                // The box works again, and its first message still waits for somebody to try again.
                set_stage(sandbox, SandboxStage::Failed);
                sandbox.problem = Some(problem);
            } else if !matches!(sandbox.stage, SandboxStage::Working | SandboxStage::Idle) {
                set_stage(sandbox, SandboxStage::Idle);
            }
        });
        self.ready.send_replace(Ready::Up(link.clone()));
    }

    pub(super) fn show(&self, state: &AppState, change: impl FnOnce(&mut ThreadSandbox)) {
        let changed = state.orchestrator.update_sandbox(self.thread_id, |thread| {
            let before = thread.sandbox.clone();
            if let Some(sandbox) = thread.sandbox.as_mut() {
                change(sandbox);
            }
            super::working_or_idle(thread);
            thread.sandbox != before
        });
        if let Err(error) = changed {
            tracing::warn!(target: "kybern::sandbox", thread_id = %self.thread_id, %error, "could not update a sandbox thread");
        }
    }
}
