//! One box: get it, start its daemon, hold the connection, and get it back after a drop.
//!
//! A step that can fail for a while is tried again with longer and longer waits. A box is only created or woken when
//! something needs it; the worker looks at one that was awake, and lets one that sleeps lie.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use chrono::{DateTime, Utc};
use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinSet;
use uuid::Uuid;

use super::life::Event;
use super::link::{FromBox, Link};
use super::service::{BoxInfo, SandboxService, ServiceError, ServiceErrorKind};
use super::sign_in::at_service;
use super::sign_in::give::Told;
use super::stages::logged;
use super::{
    BoxHandle, Ready, ahead, box_mode, cost, keep, left, lock, names, paused, phone_host, place, prepare, probe, recover, set_stage,
    systems, unreachable,
};
use crate::orchestrator::Orchestrator;
use crate::state::AppState;

/// Requests of one box that are answered at the same time.
const ANSWERS: usize = 8;
/// Tools and MCP servers have their own: many of those requests only wait ([`super::calls`]).
const CALLS: usize = 32;

/// Why there is no connection.
enum Down {
    /// Try again, after `wait` if the service asked for one.
    Again { problem: Box<Problem>, wait: Option<Duration> },
    /// Only a person can change it.
    Stop(Box<Problem>),
    /// The box doesn't exist any more.
    Gone,
    /// It sleeps, and nothing needs it.
    Asleep,
    /// The user has to answer something first. The answer asks for the box again.
    Waits,
}

enum After {
    Dropped,
    Slept,
    Shutdown,
}

pub async fn work(state: AppState, handle: Arc<BoxHandle>) {
    let mut tries = 0u32;
    // Something needs the box and hasn't got it yet.
    let mut owed = false;
    loop {
        if state.shutdown.is_cancelled() || handle.ended.load(Ordering::SeqCst) {
            return;
        }
        let order = lock(&handle.sleep).take();
        if let Some(done) = order {
            let _ = done.send(put_to_sleep(&state, &handle).await);
            continue;
        }
        if handle.wanted.swap(false, Ordering::SeqCst) {
            (owed, tries) = (true, 0);
        }
        // Its last thread moved away. The keeper deletes it. One that somebody waits for has a phone.
        owed &= !handle.places().is_empty() || ahead::is_making(&state.store, handle.id) || handle.waiting.load(Ordering::SeqCst) > 0;
        if !owed && !handle.look.load(Ordering::SeqCst) {
            tokio::select! {
                _ = state.shutdown.cancelled() => return,
                _ = handle.nudge.notified() => {}
            }
            continue;
        }
        // Once a thread said that it failed, it says so until it works or somebody asks again.
        let show = owed && tries < state.sandboxes.timing().tries;
        let attempt = tokio::select! {
            _ = state.shutdown.cancelled() => return,
            attempt = bring_up(&state, &handle, owed, show) => attempt,
        };
        // Asked for because its agent isn't done, whoever else needs it.
        let paused = match &attempt {
            Err(Down::Again { .. } | Down::Stop(_)) => paused::of_box(&state, handle.id),
            _ => None,
        };
        let (problem, wait) = match attempt {
            Ok((link, inbox)) => match serve(&state, &handle, link, inbox).await {
                After::Shutdown => return,
                After::Slept => {
                    // It fell asleep under a message or a request that came just then.
                    owed = is_needed(&state, &handle);
                    handle.look.store(false, Ordering::SeqCst);
                    continue;
                }
                After::Dropped => {
                    tracing::info!(target: "kybern::sandbox", box_id = %handle.id, "the connection to a box ended");
                    handle.look.store(true, Ordering::SeqCst);
                    owed = is_needed(&state, &handle);
                    // Even a box that drops every connection at once is asked no faster than this.
                    tries = 0;
                    (None, None)
                }
            },
            Err(Down::Asleep) => {
                asleep(&state, &handle, Slept::Found);
                handle.look.store(false, Ordering::SeqCst);
                tries = 0;
                continue;
            }
            Err(Down::Waits) => {
                ahead::at_limit(&state.orchestrator, handle.id);
                handle.look.store(false, Ordering::SeqCst);
                (owed, tries) = (false, 0);
                continue;
            }
            Err(Down::Gone) => {
                let threads: Vec<_> = handle.places().iter().map(|place| place.thread_id).collect();
                gone(&state, handle.id, Gone::Vanished);
                for thread in threads {
                    let why = "The sandbox no longer exists at its service. The branch has what was saved last.";
                    state.orchestrator.sandbox_child_stopped(thread, why.into(), true);
                }
                return;
            }
            Err(Down::Stop(problem)) => {
                tracing::warn!(target: "kybern::sandbox", box_id = %handle.id, problem = ?problem.detail, "a box can't be used");
                handle.look.store(false, Ordering::SeqCst);
                if std::mem::take(&mut owed) || paused.is_some() {
                    give_up_on(&state, &handle, &problem, paused.as_ref());
                    rest_alone(&state, &handle).await;
                    cost::release(&state.orchestrator, handle.id);
                } else if works(&state, &handle) {
                    // Nobody knows whether the agent goes on there, so its turn stays. What keeps it out of reach is said.
                    fail(&state.orchestrator, &handle, &problem);
                }
                continue;
            }
            Err(Down::Again { problem, wait }) => (Some(problem), wait),
        };
        tries += 1;
        if let Some(problem) = problem {
            tracing::info!(target: "kybern::sandbox", box_id = %handle.id, tries, problem = ?problem.detail, "could not reach a box");
            let timing = state.sandboxes.timing();
            owed |= paused.is_some();
            // A service that names the time for the next try has decided already.
            let rests = paused.is_some() && wait.is_some_and(|wait| wait > timing.longest_retry);
            if (tries >= timing.tries || rests) && owed {
                give_up_on(&state, &handle, &problem, paused.as_ref());
                rest_alone(&state, &handle).await;
                // A box that exists comes back by itself. One that was never made would cost money when nobody looks.
                if !matches!(state.store.sandbox_box(handle.id), Ok(Some(row)) if row.service_box_id.is_some()) {
                    cost::release(&state.orchestrator, handle.id);
                    handle.look.store(false, Ordering::SeqCst);
                    owed = false;
                    continue;
                }
            }
        }
        tokio::select! {
            _ = state.shutdown.cancelled() => return,
            _ = tokio::time::sleep(wait.unwrap_or_else(|| backoff(&state, tries))) => {}
            _ = handle.nudge.notified() => {}
        }
    }
}

/// Whether a message or a request waits for the box now.
pub(super) fn is_needed(state: &AppState, handle: &BoxHandle) -> bool {
    handle.waiting.load(Ordering::SeqCst) > 0
        || ahead::is_making(&state.store, handle.id)
        || handle.places().iter().any(|place| place::has_waiting(&state.store, place.thread_id))
}

/// Whether an agent works in the box, as far as is known here.
fn works(state: &AppState, handle: &BoxHandle) -> bool {
    let working = |thread: Thread| matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
    handle.places().iter().any(|place| state.store.thread_get(place.thread_id).ok().flatten().is_some_and(working))
}

/// What needs the box doesn't get it for now.
fn give_up_on(state: &AppState, handle: &BoxHandle, problem: &Problem, paused: Option<&paused::Paused>) {
    let Some(paused) = paused else { return fail(&state.orchestrator, handle, problem) };
    let problem = paused.refused(problem);
    fail(&state.orchestrator, handle, &problem);
    paused.tell(state, &problem);
    paused::asked(state, handle.id, false);
}

/// Nobody will ask again for a box that failed before a thread was in it, so it doesn't stay awake for it.
async fn rest_alone(state: &AppState, handle: &BoxHandle) {
    phone_host::find_left(state, handle.id).await;
    if handle.places().is_empty()
        && let Err(problem) = put_to_sleep(state, handle).await
    {
        tracing::info!(target: "kybern::sandbox", box_id = %handle.id, problem = ?problem.detail, "could not put an unused box to sleep");
    }
}

pub fn backoff(state: &AppState, tries: u32) -> Duration {
    let timing = state.sandboxes.timing();
    timing.first_retry.saturating_mul(1u32 << tries.saturating_sub(1).min(16)).min(timing.longest_retry)
}

/// From whatever state the box is in to an open connection. `wake`: create or wake it if that is what it takes. `show`:
/// the threads say which step they wait for.
async fn bring_up(state: &AppState, handle: &BoxHandle, wake: bool, show: bool) -> Result<(Arc<Link>, mpsc::Receiver<FromBox>), Down> {
    let store =
        |error: anyhow::Error| Down::Again { problem: Problem::new(ProblemKind::Internal, format!("{error:#}")).into(), wait: None };
    let mut row = state.store.sandbox_box(handle.id).map_err(store)?.filter(|row| row.deleted_at.is_none()).ok_or(Down::Gone)?;
    let service = left::service_of(state, &row.service, &row.data).map_err(Down::Stop)?;
    let system = systems::of(&row);
    let asked = |error: ServiceError| down(service.as_ref(), error.about(system));
    if wake {
        phone_host::may_run(state, &row).map_err(Down::Stop)?;
    }
    // One that is only asked for to let its agent go on says that it is paused until it runs.
    let quiet = |row: &SandboxBoxRow| {
        paused::of(row).is_some_and(|paused| !paused.asked)
            && handle.places().iter().all(|place| !place::has_waiting(&state.store, place.thread_id))
    };
    let show = show && !quiet(&row);
    let step = |step| {
        if show {
            show_step(&state.orchestrator, handle, step);
        }
    };
    // When it was asked to run, if that is now.
    let mut began = None;
    let info = match &row.service_box_id {
        Some(id) => service.state(id).await.map_err(asked)?,
        None if !wake => return Err(Down::Asleep),
        None => {
            if !state.settings.get().sandboxes.enabled {
                return Err(Down::Stop(super::off().into()));
            }
            // The limit last: its yes holds a part of what is left.
            if !prepare::before_box(state, &row, service.as_ref()).await.map_err(Down::Stop)?
                || !cost::may_create(state, &row, &service).await.map_err(store)?
            {
                return Err(Down::Waits);
            }
            step(SandboxStep::CreatingBox);
            // Written before the service is asked, so a box whose answer got lost is looked for when it has to go.
            state.store.sandbox_box_update(row.id, |row| row.data["asked"] = true.into()).map_err(store)?;
            began = Some(state.sandboxes.now());
            let info = logged(row.id, "create", prepare::get_box(state, service.as_ref(), &row)).await.map_err(|error| match error {
                prepare::NoBox::Service(error) => asked(error),
                prepare::NoBox::SignIn(problem) => Down::Stop(problem),
            })?;
            let slow = !systems::is_standard(&row) || info.service_sign_ins.as_ref().is_none_or(|agents| !agents.is_empty());
            each_thread(&state.orchestrator, handle, |sandbox| sandbox.slow_start = slow);
            let (id, size, account) = (info.id.clone(), info.size.clone(), left::account(state, &row.service));
            let noted = state.store.sandbox_box_update(row.id, |row| {
                row.service_box_id = Some(id);
                row.size = size.or(row.size.take());
                row.data["account"] = account.into();
            });
            row = noted.map_err(store)?;
            if row.deleted_at.is_some() {
                // It was deleted while the service made it. A failure here is made good by `left::sweep`.
                let _ = service.delete(&info.id).await;
                return Err(Down::Gone);
            }
            if info.state != SandboxBoxState::Asleep {
                runs(state, &row, &info, began).map_err(store)?;
            }
            row = prepare::note_origin(state, &row).map_err(store)?;
            info
        }
    };
    if info.kybern_id.is_some_and(|id| id != row.id) {
        return Err(down(service.as_ref(), ServiceError::new(ServiceErrorKind::NotOurs, "the box belongs to something else")));
    }
    names::note(state, row.id, &info.name).map_err(store)?;
    let mut wake = wake;
    if info.state == SandboxBoxState::Asleep && row.state == SandboxBoxState::Awake {
        let paused = paused::look(state, service.as_ref(), &row, &info.id).await.map_err(store)?;
        if paused || wake {
            // Waking it can take minutes, or be refused.
            asleep(state, handle, if paused { Slept::Paused } else { Slept::Found });
        }
        wake |= paused;
    }
    let info = match info.state {
        SandboxBoxState::Gone => return Err(Down::Gone),
        SandboxBoxState::Asleep if !wake => return Err(Down::Asleep),
        // One that was never connected to may still be starting: only an answered `wake` says that it isn't.
        SandboxBoxState::Awake if row.identity.is_some() => {
            if row.state == SandboxBoxState::Asleep {
                began = cost::found_began(state, row.id, info.running_since);
                found(state, row.id).map_err(store)?;
            }
            info
        }
        SandboxBoxState::Asleep | SandboxBoxState::Starting | SandboxBoxState::Awake => {
            step(if row.identity.is_some() { SandboxStep::Waking } else { SandboxStep::CreatingBox });
            if info.state == SandboxBoxState::Asleep {
                // It fell asleep while nobody looked.
                cost::found_stopped(state, row.id);
            }
            began = began.or_else(|| Some(state.sandboxes.now()));
            logged(row.id, "wake", service.wake(&info.id)).await.map_err(asked)?
        }
    };
    awake(state, &row, &info, began).map_err(store)?;
    if phone_host::is(&row) {
        phone_host::keep(state, row.id).await;
    }
    let begins = || step(SandboxStep::PreparingBox);
    let installed = prepare::install(state, service.as_ref(), (row.id, &info, system), row.data["daemon"].as_str(), begins).await;
    if let Some(mark) = installed.map_err(|problem| Down::Again { problem, wait: None })? {
        state.store.sandbox_box_update(row.id, |row| row.data["daemon"] = mark.into()).map_err(store)?;
    }
    let begins = || step(SandboxStep::PreparingBox);
    let brought = prepare::bring_tools(service.as_ref(), &row, &info, begins).await;
    if let Some(mark) = brought.map_err(|problem| Down::Again { problem, wait: None })? {
        state.store.sandbox_box_update(row.id, |row| row.data[systems::TOOLS_MARK] = mark.into()).map_err(store)?;
    }
    at_service::look(state, service.as_ref(), &row, &info).await.map_err(asked)?;
    step(SandboxStep::Connecting);
    // Programs may be gone after a sleep, and the address may be another one: ask for both every time.
    let mut start = box_mode::start_command(&info.work_dir, row.id);
    if let Some(folder) = service.capabilities().activity_probe.filter(|_| system.holds_threads()) {
        start.argv.extend(["--box-probe".into(), folder.into()]);
    }
    let output = logged(row.id, "start Kybern's program", service.run(&info.id, &start)).await.map_err(asked)?;
    probe::note(state, &row, &output);
    let again = |detail: String| Down::Again { problem: unreachable(detail).into(), wait: None };
    let started = box_mode::read_started(&output).map_err(again)?;
    pin_identity(state, &row, &started.identity).map_err(Down::Stop)?;
    handle.runs(started.older);
    let private = service.open_link(&info.id, started.port).await.map_err(asked)?;
    let timing = state.sandboxes.timing();
    logged(row.id, "connect", Link::connect(&private, &started.token, &timing)).await.map_err(again)
}

fn down(service: &dyn SandboxService, error: ServiceError) -> Down {
    match error.kind {
        ServiceErrorKind::BoxGone => Down::Gone,
        // Somebody waits for it, and would rather know.
        ServiceErrorKind::NoCapacity if error.system == Some(SandboxSystem::Iphone) => Down::Stop(error.problem(service.name()).into()),
        kind if kind.passes() => Down::Again { problem: error.problem(service.name()).into(), wait: error.retry_after },
        _ => Down::Stop(error.problem(service.name()).into()),
    }
}

/// The first identity a box daemon shows is the box's for good, and no other box and no machine has it.
fn pin_identity(state: &AppState, row: &SandboxBoxRow, identity: &str) -> Result<(), Box<Problem>> {
    let refuse = |detail: &str| {
        Err(unreachable(detail)
            .with_copy("This sandbox isn't the one Kybern set up", "Kybern stopped using it, and the conversation is kept.")
            .into())
    };
    match &row.identity {
        Some(pinned) if pinned == identity => return Ok(()),
        Some(_) => return refuse("the box daemon has another identity than before"),
        None => {}
    }
    let boxes = state.store.sandbox_boxes().unwrap_or_default();
    if identity == state.environment_id || boxes.iter().any(|other| other.identity.as_deref() == Some(identity)) {
        return refuse("the box daemon has the identity of another one");
    }
    state
        .store
        .sandbox_box_update(row.id, |row| row.identity = Some(identity.to_string()))
        .map(drop)
        .map_err(|error| Problem::new(ProblemKind::Internal, format!("{error:#}")).into())
}

/// Serve the box's threads until the connection ends.
async fn serve(state: &AppState, handle: &Arc<BoxHandle>, link: Arc<Link>, mut inbox: mpsc::Receiver<FromBox>) -> After {
    let mut threads = JoinSet::new();
    let mut answers = JoinSet::new();
    let mut started = HashSet::new();
    let mut filled_ahead = false;
    let told = Arc::new(Told::default());
    let permits = Arc::new(Semaphore::new(ANSWERS));
    let calls = Arc::new(Semaphore::new(CALLS));
    state.sandboxes.tell(handle.id, Event::Awake);
    *lock(&handle.link) = Some(link.clone());
    handle.silent.store(false, Ordering::SeqCst);
    answers.spawn(recover::clear_left(state.clone(), handle.id, link.clone()));
    let after = loop {
        if handle.ended.load(Ordering::SeqCst) {
            break After::Shutdown;
        }
        // Before `wanted` is cleared: who asks from here on asks for a box that is about to sleep, and wakes it again.
        let order = lock(&handle.sleep).take();
        if let Some(done) = order {
            link.close();
            threads.shutdown().await;
            let slept = put_to_sleep(state, handle).await;
            let after = if slept.is_ok() { After::Slept } else { After::Dropped };
            let _ = done.send(slept);
            break after;
        }
        if handle.renew.swap(false, Ordering::SeqCst) {
            break After::Dropped;
        }
        // Anyone who asked before this has the connection now.
        let asked = handle.wanted.swap(false, Ordering::SeqCst);
        // Before its threads: they wait for what is filled in ahead of them.
        if (asked || !filled_ahead)
            && let Some(fills) = ahead::begin(state, handle.id, &link)
        {
            threads.spawn(fills);
        }
        filled_ahead = true;
        for place in handle.places() {
            if started.insert(place.thread_id) {
                threads.spawn(place::run(state.clone(), place, link.clone(), told.clone()));
            }
        }
        tokio::select! {
            _ = state.shutdown.cancelled() => break After::Shutdown,
            _ = link.closed() => break After::Dropped,
            _ = handle.nudge.notified() => {}
            Some(_) = answers.join_next() => {}
            note = inbox.recv() => {
                // Nobody opened a terminal on this connection.
                let Some(FromBox::Request(request)) = note else { continue };
                let (state, link, box_id, id) = (state.clone(), link.clone(), handle.id, request.id);
                let permits = if matches!(request.kind, BoxRequestKind::Tool | BoxRequestKind::Mcp) { &calls } else { &permits };
                match permits.clone().try_acquire_owned() {
                    Ok(permit) => drop(answers.spawn(async move {
                        let _permit = permit;
                        link.answer(id, super::allow::answer(&state, box_id, request).await);
                    })),
                    Err(_) => link.answer(id, Err(RpcError::new(codes::CAPACITY_EXCEEDED, "too many requests at once"))),
                }
            }
        }
    };
    link.close();
    *lock(&handle.link) = None;
    threads.shutdown().await;
    for place in handle.places() {
        place.ready.send_if_modified(|ready| {
            let up = matches!(ready, Ready::Up(_));
            if up {
                *ready = Ready::Down;
            }
            up
        });
    }
    after
}

// ---- what is recorded ----

/// Count the time the box runs, from `began`.
fn runs(state: &AppState, row: &SandboxBoxRow, info: &BoxInfo, began: Option<DateTime<Utc>>) -> anyhow::Result<()> {
    let size = info.size.clone().or(row.size.clone());
    cost::runs(state, cost::Counted { id: row.id, service: &row.service, project: row.project_id, size }, began)
}

/// The box runs although it was put to sleep: somebody woke it at its service, and may work in it.
fn found(state: &AppState, box_id: Uuid) -> anyhow::Result<()> {
    tracing::info!(target: "kybern::sandbox", %box_id, "a box that was asleep runs; somebody woke it at its service");
    state.sandboxes.tell(box_id, Event::Found);
    for place in state.store.sandbox_box_threads(box_id)? {
        if keep::may_be_touched(&place) {
            state.sandboxes.tell(box_id, Event::Touched(place.thread_id));
        }
    }
    Ok(())
}

/// The box runs: note it, and where its threads are.
fn awake(state: &AppState, row: &SandboxBoxRow, info: &BoxInfo, began: Option<DateTime<Utc>>) -> anyhow::Result<()> {
    let now = state.sandboxes.now();
    let work_dir = info.work_dir.trim_end_matches('/').to_string();
    state.store.sandbox_box_update(row.id, |row| {
        row.state = SandboxBoxState::Awake;
        row.used_at = now;
        paused::forget(row);
        row.data["work_dir"] = work_dir.clone().into();
        // Whatever cut a deletion short: it didn't happen, and new work can begin.
        if row.data["deleting"] == true {
            row.data["deleting"] = false.into();
        }
    })?;
    runs(state, row, info, began)?;
    for place in state.store.sandbox_box_threads(row.id)? {
        state.orchestrator.update_sandbox(place.thread_id, |thread| {
            let Some(sandbox) = thread.sandbox.as_mut() else { return false };
            let before = sandbox.clone();
            sandbox.state = SandboxBoxState::Awake;
            // Somebody else woke it, and it may take a while to connect.
            if sandbox.stage == SandboxStage::Asleep {
                set_stage(sandbox, SandboxStage::Idle);
            }
            sandbox.checkout = Some(format!("{work_dir}/{}", place.checkout_path));
            *sandbox != before
        })?;
    }
    ahead::changed(&state.orchestrator, row.id);
    Ok(())
}

/// Every thread of the box shows which part of starting it waits for.
fn show_step(orchestrator: &Orchestrator, handle: &BoxHandle, step: SandboxStep) {
    ahead::step(orchestrator, handle.id, step);
    each_thread(orchestrator, handle, |sandbox| {
        set_stage(sandbox, SandboxStage::Starting);
        sandbox.step = Some(step);
    });
}

/// Nothing is tried for this box until somebody asks again.
pub fn give_up(orchestrator: &Orchestrator, box_id: Uuid, problem: &Problem) {
    let handle = lock(&orchestrator.sandboxes().boxes).get(&box_id).cloned();
    if let Some(handle) = handle {
        fail(orchestrator, &handle, problem);
    }
}

fn fail(orchestrator: &Orchestrator, handle: &BoxHandle, problem: &Problem) {
    ahead::failed(orchestrator, handle.id, problem);
    let problem = super::for_thread(problem);
    each_thread(orchestrator, handle, |sandbox| {
        set_stage(sandbox, SandboxStage::Failed);
        sandbox.problem = Some(problem.clone());
    });
    for place in handle.places() {
        place.ready.send_replace(Ready::Failed(problem.clone().into()));
        // One that works in the box goes on there; only what waits here is lost to its parent.
        if place::has_waiting(orchestrator.store(), place.thread_id) {
            orchestrator.sandbox_agent_signed_out(place.thread_id, &problem);
            orchestrator.sandbox_child_failed(place.thread_id, &problem);
        }
    }
}

/// A problem as an agent reads it.
pub fn words(problem: &Problem) -> String {
    let parts = [&problem.title, &problem.hint, &problem.detail].into_iter().flatten();
    parts.map(|part| part.trim_end_matches('.')).collect::<Vec<_>>().join(". ")
}

fn each_thread(orchestrator: &Orchestrator, handle: &BoxHandle, change: impl Fn(&mut ThreadSandbox)) {
    for place in handle.places() {
        let changed = orchestrator.update_sandbox(place.thread_id, |thread| {
            let Some(sandbox) = thread.sandbox.as_mut() else { return false };
            let before = sandbox.clone();
            change(sandbox);
            *sandbox != before
        });
        if let Err(error) = changed {
            tracing::warn!(target: "kybern::sandbox", thread_id = %place.thread_id, %error, "could not update a sandbox thread");
        }
    }
}

async fn put_to_sleep(state: &AppState, handle: &BoxHandle) -> Result<(), Box<Problem>> {
    let internal = |error: anyhow::Error| Box::new(Problem::new(ProblemKind::Internal, format!("{error:#}")));
    let row = state.store.sandbox_box(handle.id).map_err(internal)?.ok_or_else(|| Box::new(super::box_gone()))?;
    if let Some(id) = &row.service_box_id {
        let service = left::service_of(state, &row.service, &row.data)?;
        service.sleep(id).await.map_err(|error| Box::new(error.problem(service.name())))?;
        asleep(state, handle, Slept::Told);
    }
    Ok(())
}

enum Slept {
    /// Kybern put it to sleep just now.
    Told,
    /// It was found asleep.
    Found,
    /// The same, and the service says that it did that by itself. Who waits for its agents hears of it when the box
    /// doesn't come back ([`give_up_on`]).
    Paused,
}

/// The box sleeps, so nothing runs in any of its threads.
fn asleep(state: &AppState, handle: &BoxHandle, slept: Slept) {
    let row = state.store.sandbox_box_update(handle.id, |row| {
        if row.service_box_id.is_some() {
            row.state = SandboxBoxState::Asleep;
            // What a service was asked for ends with the pause.
            row.awake_until = None;
        }
    });
    if !matches!(row, Ok(row) if row.state == SandboxBoxState::Asleep) {
        return;
    }
    match slept {
        Slept::Told => cost::stopped(state, handle.id),
        Slept::Found | Slept::Paused => cost::found_stopped(state, handle.id),
    }
    rest(state, handle, !matches!(slept, Slept::Paused), |sandbox| {
        sandbox.state = SandboxBoxState::Asleep;
        set_stage(sandbox, SandboxStage::Asleep);
    });
    ahead::changed(&state.orchestrator, handle.id);
    state.sandboxes.tell(handle.id, Event::Asleep);
}

/// How a box went.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Gone {
    /// Kybern deleted it, when everything in it was saved or the user said that it may be lost.
    Deleted,
    /// It is not at its service any more, and Kybern didn't do that.
    Vanished,
}

/// The box doesn't exist any more. The threads stay, and each gets a new one when it is used again.
pub fn gone(state: &AppState, box_id: Uuid, how: Gone) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    if row.deleted_at.is_some() {
        return;
    }
    let how = if row.data["deleting"] == true { Gone::Deleted } else { how };
    let now = state.sandboxes.now();
    match how {
        Gone::Deleted => cost::stopped(state, box_id),
        Gone::Vanished => cost::found_stopped(state, box_id),
    }
    let threads: Vec<_> = state.store.sandbox_box_threads(box_id).unwrap_or_default().iter().map(|place| place.thread_id).collect();
    let losses = recover::losses(state, &row, now);
    let lost: Vec<_> = losses.iter().filter(|loss| loss.work_lost()).map(|loss| loss.thread).collect();
    let note = |row: &mut SandboxBoxRow| {
        (row.state, row.deleted_at) = (SandboxBoxState::Gone, Some(now));
        // `left::sweep` never deletes a box with lost work, unless Kybern was told to.
        (row.data["deleting"], row.data["lost"]) = ((how == Gone::Deleted).into(), serde_json::json!(lost));
    };
    if let Err(error) = state.store.sandbox_box_update(box_id, note) {
        tracing::error!(target: "kybern::sandbox", %box_id, %error, "could not note that a box is gone");
    }
    ahead::changed(&state.orchestrator, box_id);
    threads.iter().for_each(|thread| recover::put_aside(state, *thread));
    let places = lock(&state.sandboxes.boxes).get(&box_id).map(|handle| handle.places()).unwrap_or_default();
    state.sandboxes.forget(box_id);
    // Before the stage: who sees that the sandbox is gone finds the reason.
    match how {
        Gone::Deleted => lost.iter().for_each(|thread| {
            let text = "The sandbox was deleted without saving. What the agent did after the last save is lost.";
            state.orchestrator.sandbox_notice(*thread, text.into(), None);
        }),
        Gone::Vanished => losses.iter().for_each(|loss| recover::tell_loss(state, box_id, loss)),
    }
    stop(state, box_id, &threads, no_box);
    for place in places {
        place.ready.send_replace(Ready::Failed(super::box_gone().into()));
    }
    match how {
        Gone::Deleted => {
            // A message that waited when the user had the box deleted doesn't make a new one. One that came since does.
            let left = |id: &MessageId| row.data["left_waiting"].as_array().is_some_and(|left| left.contains(&serde_json::json!(id)));
            let wants = |thread: &&ThreadId| place::waiting(&state.store, **thread).iter().any(|id| !left(id));
            threads.iter().filter(wants).for_each(|thread| recover::revive(state, *thread));
        }
        Gone::Vanished => losses.into_iter().for_each(|loss| recover::go_on(state, loss)),
    }
}

/// The thread has no box now.
pub fn no_box(sandbox: &mut ThreadSandbox) {
    sandbox.state = SandboxBoxState::Gone;
    (sandbox.box_id, sandbox.name, sandbox.checkout, sandbox.screen) = (None, None, None, None);
    set_stage(sandbox, SandboxStage::Deleted);
}

/// Every thread of the box stops, and its sandbox record changes with it. `tell`: who waits for its agents hears that now.
fn rest(state: &AppState, handle: &BoxHandle, tell: bool, change: impl Fn(&mut ThreadSandbox)) {
    let threads: Vec<_> = handle.places().iter().map(|place| place.thread_id).collect();
    for thread in stop(state, handle.id, &threads, change).into_iter().filter(|_| tell) {
        let why = "The sandbox went to sleep before the agent finished. Send it a message to go on.";
        state.orchestrator.sandbox_child_stopped(thread, why.into(), false);
    }
}

/// Returns the ones whose turn this ended.
fn stop(state: &AppState, box_id: Uuid, threads: &[ThreadId], change: impl Fn(&mut ThreadSandbox)) -> Vec<ThreadId> {
    let mut stopped = Vec::new();
    for thread_id in threads {
        let mut here = false;
        let changed = state.orchestrator.update_sandbox(*thread_id, |thread| {
            // It can have another box already.
            if thread.sandbox.as_ref().is_none_or(|sandbox| sandbox.box_id != Some(box_id)) {
                return false;
            }
            here = true;
            let before = (thread.status, thread.sandbox.clone());
            if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                thread.status = ThreadStatus::Idle;
                stopped.push(*thread_id);
            }
            if let Some(sandbox) = thread.sandbox.as_mut() {
                change(sandbox);
            }
            (thread.status, &thread.sandbox) != (before.0, &before.1)
        });
        if let Err(error) = changed {
            tracing::warn!(target: "kybern::sandbox", %thread_id, %error, "could not update a sandbox thread");
        }
        if here {
            state.orchestrator.sandbox_rests(*thread_id);
        }
    }
    stopped
}
