//! Keeps the work of threads in boxes safe on this machine, and boxes no longer than they are needed.
//!
//! One task runs the [`BoxLife`] of every box: the worker, the threads and clients tell it what happened
//! ([`Sandboxes::tell`]), and it does what the life decides, one thing per box at a time. What it knows is written into
//! the box's row before it acts, so a restart carries on where it was.
//!
//! A save counts only once [`save`] has recorded it: the box wrote it, every part was fetched and checked, and the row
//! names it. A box is deleted only after that, for every thread in it.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, anyhow, ensure};
use chrono::{DateTime, Utc};
use futures::FutureExt as _;
use kybern_git::Repo;
use kybern_git::work_snapshot;
use kybern_protocol::methods::Empty;
use kybern_protocol::*;
use kybern_store::{BoxThreadRow, SandboxBoxRow};
use serde_json::Value;
use tokio::io::AsyncWriteExt as _;
use tokio::task::{AbortHandle, JoinSet};
use tokio_tungstenite::tungstenite::http::Method as HttpMethod;
use uuid::Uuid;

use super::box_work::{part_path, restore_path};
use super::fill::Start;
use super::life::{Action, Activity, BoxLife, Event};
use super::link::{Link, LinkError};
use super::save::{AcceptError, Continues, Home, Known, Manifest, Repos};
use super::service::ServiceError;
use super::{
    Place, Sandboxes, ahead, cost, leave_out, left, lock, patrol, phone_host, prepare, refusal, set_stage, worker, working_or_idle,
};
use crate::orchestrator::sandbox::SandboxRefusal;
use crate::state::AppState;

/// How often every awake box is looked at.
const LOOK_EVERY: Duration = Duration::from_secs(30);
/// What a service is asked for while something runs in a box. It is asked again when half of what it grants is over.
const KEEP_AWAKE: Duration = Duration::from_secs(2 * 60 * 60);
/// The same where the box itself says that an agent works ([`super::probe`]). What was asked for goes on when this machine
/// is off, also after the agent finished, so it is short.
const KEEP_PROBED_AWAKE: Duration = Duration::from_secs(10 * 60);
/// How often a box is asked for the outcome of a save or restore. Each time it has some seconds to answer.
const JOB_ASKS: usize = 90;
/// No action takes longer. A box that sends its save a byte at a time would otherwise never be looked after again.
const LONGEST_ACTION: Duration = Duration::from_secs(2 * 60 * 60);
/// After this many failed saves in a row the thread says so.
const SAY_AFTER: u32 = 3;

/// Something for the keeper.
#[derive(Debug)]
pub enum Note {
    Box(Uuid, Event),
    /// Look at this one now.
    LookAt(Uuid),
    /// Look at every box now.
    #[cfg(test)]
    Look,
}

enum Finished {
    Did(Uuid, Action, Result<()>),
    /// Nothing that the keeper has to know.
    Aside,
    /// `None`: the box gave no answer, so what was seen last still counts.
    Saw(Uuid, Option<Seen>),
}

/// What uses a box now.
struct Seen {
    threads: Vec<(ThreadId, Activity)>,
    /// When a person last did something there past Kybern.
    visited: Option<DateTime<Utc>>,
}

struct Keeper {
    state: AppState,
    lives: HashMap<Uuid, BoxLife>,
    running: JoinSet<Finished>,
    /// What is being done for each box, to stop it when the life decides otherwise.
    doing: HashMap<Uuid, AbortHandle>,
    /// The boxes that are being looked at.
    looking: HashSet<Uuid>,
    /// The GitHub CLI's logins when they were looked at last.
    gh: Option<(SystemTime, u64)>,
}

/// Until the daemon stops.
pub async fn run(state: AppState) {
    let Some(mut notes) = state.sandboxes.take_notes() else { return };
    let mut keeper = Keeper {
        state: state.clone(),
        lives: HashMap::new(),
        running: JoinSet::new(),
        doing: HashMap::new(),
        looking: HashSet::new(),
        gh: state.sandbox_sign_ins.github.logins_mark(),
    };
    Home::new(&state.paths.root).forget_pushes();
    keeper.load();
    let mut every = tokio::time::interval(LOOK_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => return,
            Some(note) = notes.recv() => match note {
                Note::Box(id, event) => keeper.step(id, event),
                Note::LookAt(id) => keeper.look_at(id),
                #[cfg(test)]
                Note::Look => keeper.look(),
            },
            // One that was stopped has no outcome.
            Some(finished) = keeper.running.join_next() => if let Ok(finished) = finished { keeper.finished(finished) },
            _ = every.tick() => keeper.look(),
        }
    }
}

impl Keeper {
    fn load(&mut self) {
        let boxes = self.state.store.sandbox_boxes().unwrap_or_else(|error| {
            tracing::error!(target: "kybern::sandbox", %error, "could not read the sandboxes");
            Vec::new()
        });
        for row in boxes {
            for place in self.state.store.sandbox_box_threads(row.id).unwrap_or_default() {
                // Only when the daemon stopped between an event of the box and the note about it.
                if worked_since(&self.state, &place).is_some() {
                    self.step(row.id, Event::Changed(place.thread_id));
                }
            }
            self.step(row.id, Event::Tick);
        }
    }

    /// The box's life, with the threads that are in it now. `None`: the box is gone.
    fn life(&mut self, box_id: Uuid) -> Result<Option<&mut BoxLife>> {
        let Some(row) = self.state.store.sandbox_box(box_id)?.filter(|row| row.deleted_at.is_none()) else {
            self.lives.remove(&box_id);
            return Ok(None);
        };
        let threads: Vec<_> = self.state.store.sandbox_box_threads(box_id)?.into_iter().map(|place| place.thread_id).collect();
        let now = self.state.sandboxes.now();
        let life = self.lives.entry(box_id).or_insert_with(|| read(&row).unwrap_or_else(|| BoxLife::new(now)));
        life.members(&threads, now);
        life.alone(phone_host::in_use(&self.state, &row, ahead::alone(&self.state.store, &row)?));
        Ok(Some(life))
    }

    fn step(&mut self, box_id: Uuid, event: Event) {
        if let Err(error) = self.try_step(box_id, event) {
            tracing::error!(target: "kybern::sandbox", %box_id, %error, "could not decide about a sandbox");
        }
    }

    fn try_step(&mut self, box_id: Uuid, event: Event) -> Result<()> {
        let now = self.state.sandboxes.now();
        let Some(life) = self.life(box_id)? else { return Ok(()) };
        let action = life.step(event, now);
        let idle = life.doing().is_none();
        let (stored, going) = (serde_json::to_value(life.to_store())?, life.is_going());
        let leaving = matches!(action, Some(Action::Save(thread)) if life.is_leaving(thread));
        let stop: Vec<_> = match event {
            Event::Archived(_) | Event::DeleteNow => life.threads().filter(|id| life.is_leaving(*id) && life.in_turn(*id)).collect(),
            _ => Vec::new(),
        };
        let mut turned = false;
        self.state.store.sandbox_box_update(box_id, |row| {
            row.data["life"] = stored;
            turned = row.closing_at.is_some() != going;
            row.closing_at = going.then(|| row.closing_at.unwrap_or(now));
        })?;
        if turned {
            ahead::changed(&self.state.orchestrator, box_id);
        }
        if (idle || action.is_some())
            && let Some(before) = self.doing.remove(&box_id)
        {
            before.abort();
        }
        for thread in stop {
            interrupt(&self.state, thread);
        }
        if let Some(action) = action {
            let state = self.state.clone();
            let doing = self.running.spawn(async move {
                let done = AssertUnwindSafe(tokio::time::timeout(LONGEST_ACTION, perform(&state, box_id, action, leaving)));
                let done = match done.catch_unwind().await {
                    Ok(Ok(done)) => done,
                    Ok(Err(_)) => Err(anyhow!("it took too long")),
                    Err(_) => Err(anyhow!("it panicked")),
                };
                Finished::Did(box_id, action, done)
            });
            self.doing.insert(box_id, doing);
        }
        Ok(())
    }

    fn finished(&mut self, finished: Finished) {
        match finished {
            // It ended just before it was stopped.
            Finished::Did(box_id, action, _) if self.lives.get(&box_id).and_then(BoxLife::doing) != Some(action) => {}
            Finished::Aside => {}
            Finished::Did(box_id, action, Ok(())) => {
                self.step(box_id, Event::Done);
                if self.state.sandboxes.runs_older(box_id) {
                    // A turn ended, and with it perhaps the last work there.
                    self.look_at(box_id);
                }
                if let Action::Save(thread) = action {
                    self.state.orchestrator.sandbox_child_saved(thread, true);
                }
                if action == Action::Delete {
                    self.lives.remove(&box_id);
                }
            }
            Finished::Did(box_id, action, Err(error)) => {
                tracing::warn!(target: "kybern::sandbox", %box_id, ?action, error = format!("{error:#}"), "could not look after a sandbox");
                self.step(box_id, Event::Failed);
                if let Action::Save(thread) = action
                    && let Some(life) = self.lives.get(&box_id).filter(|life| life.failures(thread) == SAY_AFTER)
                {
                    let text = if life.is_going() {
                        "This sandbox isn't deleted yet, because its work can't be saved. Kybern keeps trying. To delete it without saving, delete it again."
                    } else {
                        "The work in this sandbox can't be saved right now. The sandbox is kept, and Kybern keeps trying."
                    };
                    let problem = error.downcast_ref::<SandboxRefusal>().map(|refused| refused.0.clone());
                    self.state.orchestrator.sandbox_notice(thread, text.into(), problem);
                    self.state.orchestrator.sandbox_child_saved(thread, false);
                }
                if action == Action::Delete
                    && let Some(life) = self.lives.get(&box_id).filter(|life| life.failures_of_box() == SAY_AFTER)
                {
                    let problem = error.downcast_ref::<SandboxRefusal>().map(|refused| refused.0.clone());
                    ahead::not_deleted(&self.state.orchestrator, box_id, problem.as_ref());
                    for thread in life.threads() {
                        let text = "This sandbox can't be deleted right now, and it can still cost money. Kybern keeps trying.";
                        self.state.orchestrator.sandbox_notice(thread, text.into(), problem.clone());
                    }
                }
            }
            Finished::Saw(box_id, seen) => {
                self.looking.remove(&box_id);
                if let Some(handle) = lock(&self.state.sandboxes.boxes).get(&box_id) {
                    handle.silent.store(seen.is_none(), Ordering::SeqCst);
                }
                if seen.is_some() {
                    cost::seen(&self.state, box_id);
                }
                let event = if seen.is_some() { Event::Looked } else { Event::Tick };
                let saw_box = seen.is_some();
                if let Some(seen) = seen {
                    for (thread, activity) in seen.threads {
                        self.step(box_id, Event::Activity(thread, activity));
                    }
                    if let Some(at) = seen.visited
                        && self.lives.get(&box_id).is_some_and(|life| life.is_new_visit(at))
                    {
                        self.step(box_id, Event::Visited(at));
                        for place in self.state.store.sandbox_box_threads(box_id).unwrap_or_default() {
                            if may_be_touched(&place) {
                                self.step(box_id, Event::Touched(place.thread_id));
                            }
                        }
                    }
                }
                self.step(box_id, event);
                if saw_box && self.lives.get(&box_id).is_some_and(|life| !life.is_busy() && life.doing().is_none()) {
                    self.state.sandboxes.renew(&self.state, box_id);
                }
            }
        }
    }

    fn look(&mut self) {
        // Nobody says so when `gh` signs in or out.
        let gh = self.state.sandbox_sign_ins.github.logins_mark();
        if std::mem::replace(&mut self.gh, gh) != gh {
            self.state.sandboxes.sign_ins_changed();
        }
        prepare::seen(&self.state);
        ahead::seen(&self.state);
        let state = self.state.clone();
        // The prices of boxes that run, when a service gave none at first.
        self.running.spawn(async move {
            cost::fill_prices(&state).await;
            Finished::Aside
        });
        let state = self.state.clone();
        self.running.spawn(async move {
            patrol::round(&state).await;
            Finished::Aside
        });
        for (box_id, awake) in self.lives.iter().map(|(id, life)| (*id, life.is_awake())).collect::<Vec<_>>() {
            if !awake {
                self.step(box_id, Event::Tick);
                continue;
            }
            self.look_at(box_id);
        }
    }

    fn look_at(&mut self, box_id: Uuid) {
        self.follow_turns(box_id);
        if self.looking.insert(box_id) {
            let state = self.state.clone();
            let busy = self.lives.get(&box_id).is_some_and(BoxLife::is_busy);
            self.running.spawn(async move {
                if busy {
                    keep_awake(&state, box_id).await;
                }
                Finished::Saw(box_id, activity(&state, box_id).await)
            });
        }
    }

    /// A box can lose its last events, among them a turn's end: then only the thread itself says that it rests.
    fn follow_turns(&mut self, box_id: Uuid) {
        let Some(life) = self.lives.get(&box_id) else { return };
        let mut late = Vec::new();
        for thread in life.threads() {
            let Ok(Some(row)) = self.state.store.thread_get(thread) else { continue };
            match (row.status, life.in_turn(thread)) {
                (ThreadStatus::Running | ThreadStatus::AwaitingApproval, false) => late.push(Event::TurnStarted(thread)),
                (ThreadStatus::Idle, true) => late.push(Event::TurnEnded(thread)),
                _ => {}
            }
        }
        for event in late {
            self.step(box_id, event);
        }
    }
}

fn read(row: &SandboxBoxRow) -> Option<BoxLife> {
    serde_json::from_value(row.data.get("life")?.clone()).ok()
}

/// The threads of a box with work that is not confirmed here, as last written down.
pub fn unsaved(row: &SandboxBoxRow) -> Vec<ThreadId> {
    read(row).map(|life| life.unsaved()).unwrap_or_default()
}

/// The threads that lost work with a box that is gone, as noted when it went.
pub fn lost_work(row: &SandboxBoxRow) -> BTreeSet<ThreadId> {
    serde_json::from_value(row.data["lost"].clone()).unwrap_or_default()
}

/// The same as [`unsaved`], with the time from which on work would be lost.
fn unsaved_work(row: &SandboxBoxRow, places: &[BoxThreadRow]) -> Vec<SandboxUnsavedWork> {
    let saved_at = |thread| places.iter().find(|place| place.thread_id == thread).and_then(|place| place.saved_at);
    unsaved(row).into_iter().map(|thread_id| SandboxUnsavedWork { thread_id, saved_at: saved_at(thread_id) }).collect()
}

pub(super) fn saved_work(place: &BoxThreadRow) -> Option<Manifest> {
    serde_json::from_value(place.saved.clone()?).ok()
}

/// Whether the thread's saved work still has to be put into this box.
pub(super) fn waits_for_restore(place: &BoxThreadRow) -> bool {
    place.data["restore"] == true
}

/// Whether the thread's checkout is in the box, as far as this machine did that, so that somebody there can change it.
pub(super) fn may_be_touched(place: &BoxThreadRow) -> bool {
    place.data["placed"] == true && !waits_for_restore(place)
}

/// Whether an agent worked in the box when it was last heard of.
pub(super) fn in_turn(row: &SandboxBoxRow) -> bool {
    read(row).is_some_and(|life| life.threads().any(|thread| life.in_turn(thread)))
}

/// When the agent first worked after what was saved last, if it did.
pub(super) fn worked_since(state: &AppState, place: &BoxThreadRow) -> Option<DateTime<Utc>> {
    if waits_for_restore(place) {
        return None;
    }
    let mut after = place.data["saved_seq"].as_i64().unwrap_or(0);
    loop {
        let events = state.store.events_after(Some(place.thread_id), after, 500).unwrap_or_default();
        after = events.last()?.seq;
        if let Some(turn) =
            events.iter().find(|event| matches!(event.payload, EventPayload::TurnStarted { .. } | EventPayload::TurnResumed))
        {
            return Some(turn.at);
        }
    }
}

// ---- what is done ----

async fn perform(state: &AppState, box_id: Uuid, action: Action, leaving: bool) -> Result<()> {
    match action {
        Action::Wake => {
            let place = state.store.sandbox_box_threads(box_id)?.into_iter().next().context("nobody is in the box")?;
            state.sandboxes.link(&state.store, place.thread_id, true).await.map(drop).map_err(told)
        }
        Action::Save(thread) => {
            if leaving {
                show(state, box_id, thread, |sandbox| set_stage(sandbox, SandboxStage::Saving));
            }
            let saved = save(state, box_id, thread).await;
            if leaving && saved.is_err() {
                show(state, box_id, thread, |sandbox| set_stage(sandbox, SandboxStage::Idle));
            }
            saved
        }
        Action::Remove(thread) => {
            link(state, thread).await?.call_typed::<methods::BoxLeave>(&BoxLeaveParams { thread_id: thread }).await.map_err(lost)?;
            state.store.sandbox_box_leave(box_id, thread, state.sandboxes.now())?;
            state.sandboxes.leave(box_id, thread);
            show(state, box_id, thread, worker::no_box);
            Ok(())
        }
        Action::Sleep => {
            let row = state.store.sandbox_box(box_id)?.context("no such box")?;
            // One that can't sleep stays awake until it is deleted.
            if state.sandboxes.service(&row.service).is_ok_and(|service| !service.capabilities().sleep) {
                return Ok(());
            }
            state.sandboxes.sleep(box_id).await.map_err(told)
        }
        Action::Delete => delete_box(state, box_id).await,
    }
}

async fn delete_box(state: &AppState, box_id: Uuid) -> Result<()> {
    // Its row says that it closes, so nobody joins it from here on. Whoever did just before that is not lost with it.
    let row = state.store.sandbox_box(box_id)?.context("no such box")?;
    let life = read(&row).context("nothing is known about the box")?;
    let places = state.store.sandbox_box_threads(box_id)?;
    ensure!(row.closing_at.is_some(), "the box is in use again");
    ensure!(places.iter().all(|place| life.threads().any(|id| id == place.thread_id)), "a thread joined the box");
    // Its worker may find it gone before the service answers.
    let deleting = |yes: bool| state.store.sandbox_box_update(box_id, |row| row.data["deleting"] = yes.into()).map(drop);
    deleting(true)?;
    if let Err(problem) = delete_at_service(state, &row).await {
        deleting(false)?;
        return Err(SandboxRefusal(*problem).into());
    }
    worker::gone(state, box_id, worker::Gone::Deleted);
    Ok(())
}

async fn delete_at_service(state: &AppState, row: &SandboxBoxRow) -> Result<(), Box<Problem>> {
    let service = match left::service_of(state, &row.service, &row.data) {
        // It was never made, and nothing can be asked.
        Err(_) if row.service_box_id.is_none() => return Ok(()),
        service => service?,
    };
    let told = |error: ServiceError| Box::new(error.problem(service.name()));
    let id = match &row.service_box_id {
        Some(id) => Some(id.clone()),
        // It was asked for, and the answer got lost.
        None if row.data["asked"] == true => prepare::left_at_service(service.as_ref(), row.id).await.map_err(told)?.map(|info| info.id),
        None => None,
    };
    match id {
        Some(id) => service.delete(&id).await.map_err(told),
        None => Ok(()),
    }
}

/// Bring a thread's work and conversation home. `Ok`: they are confirmed here.
async fn save(state: &AppState, box_id: Uuid, thread_id: ThreadId) -> Result<()> {
    let place = state.store.sandbox_box_thread(box_id, thread_id)?.context("the thread isn't in the box")?;
    ensure!(!waits_for_restore(&place), "the thread's saved work isn't in the box yet");
    let thread = state.store.thread_get(thread_id)?.context("no such thread")?;
    let saved_seq = thread.last_seq;
    let repos = home_repos(state, &place)?;
    there(&repos)?;
    let home = Home::new(&state.paths.root);
    let link = link(state, thread_id).await?;
    let sent = sent(state, box_id, &repos).await?;
    let known = home.known(thread_id, &repos, saved_work(&place).as_ref(), &sent).await;
    let generated = leave_out::generated(
        &state.settings.get().thread_cleanup.get(&thread.project_id.to_string()).cloned().unwrap_or_default().folders(),
    );
    let manifest = match fetch(state, &home, &link, &repos, &thread, &generated, &known).await {
        Err(AcceptError::MissingBase) => fetch(state, &home, &link, &repos, &thread, &generated, &Known::default()).await,
        fetched => fetched,
    }?;
    let (record, now) = (serde_json::to_value(&manifest)?, state.sandboxes.now());
    state.store.sandbox_box_thread_update(box_id, thread_id, |place| {
        (place.saved, place.saved_at) = (Some(record), Some(now));
        place.data["saved_seq"] = saved_seq.into();
    })?;
    home.tidy(thread_id, &repos, Some(&manifest)).await;
    Ok(())
}

/// A repository that was moved or deleted at home. Its work stays in the box until it is back.
fn there(repos: &Repos) -> Result<()> {
    is_there(repos, "Its work is still in the sandbox.")
}

/// Whether every repository of a group is on this machine. `kept` says what doesn't have to be worried about.
pub(super) fn is_there(repos: &Repos, kept: &str) -> Result<()> {
    let Repos::Group { folder, members } = repos else { return Ok(()) };
    let Some((path, repo)) = members.iter().find(|(_, repo)| !repo.workdir.join(".git").exists()) else { return Ok(()) };
    let name = if path == "." { folder.display().to_string() } else { path.clone() };
    let problem = Problem::new(ProblemKind::NotFound, format!("{} is no repository", repo.workdir.display()))
        .with_subject(sandbox_subjects::UNSUPPORTED)
        .with_copy(
            format!("{name} is missing on this machine"),
            format!("Put the repository back at {}, then try again. {kept}", repo.workdir.display()).trim_end().to_string(),
        );
    Err(SandboxRefusal(problem).into())
}

/// The commits of `repos` that this machine gave the box or got from it, by its own records and by member path. Whatever
/// else the box names has to come out of the box: that it knows an id doesn't say that it has the commit.
pub(super) async fn sent(state: &AppState, box_id: Uuid, repos: &Repos) -> Result<BTreeMap<String, Vec<String>>> {
    let mut sent = BTreeMap::new();
    for (path, repo) in repos.each() {
        sent.insert(path.to_string(), sent_of(state, box_id, path, repo).await?);
    }
    Ok(sent)
}

/// The same for one of them.
pub(super) async fn sent_of(state: &AppState, box_id: Uuid, path: &str, repo: &Repo) -> Result<Vec<String>> {
    let row = state.store.sandbox_box(box_id)?.context("no such box")?;
    let prepared = match path {
        "" => &row.data["prepared"]["head"],
        path => &row.data["prepared"]["heads"][path],
    };
    let mut sent: Vec<String> = prepared.as_str().map(str::to_string).into_iter().collect();
    for place in state.store.sandbox_box_threads(box_id)? {
        if place.data["placed"] == true {
            match serde_json::from_value(start_in(&place.data, path).clone()) {
                Ok(Start::Commit(commit)) => sent.push(commit),
                Ok(Start::Work(work)) => sent.extend(work.commits()),
                Err(_) => {}
            }
        }
        if !waits_for_restore(&place) {
            sent.extend(saved_work(&place).and_then(|saved| Some(saved.work_of(path)?.commits())).into_iter().flatten());
        }
    }
    work_snapshot::common_commits(repo, &sent).await
}

/// What a repository of a thread began with, in its place's `data`. `path` is empty where there is only one.
pub(super) fn start_in<'a>(data: &'a Value, path: &str) -> &'a Value {
    if path.is_empty() { &data["start"] } else { &data["member_starts"][path] }
}

async fn fetch(
    state: &AppState,
    home: &Home,
    link: &Link,
    repos: &Repos,
    thread: &Thread,
    generated: &[String],
    known: &Known,
) -> Result<Manifest, AcceptError> {
    let known_there = serde_json::to_value(known).context("describe what is here")?;
    let params = BoxSaveParams { thread_id: thread.id, job: Uuid::now_v7(), known: known_there, generated: generated.to_vec() };
    let answer = outcome::<methods::BoxSave>(link, &params).await.map_err(lost)?;
    let manifest: Manifest = serde_json::from_value(answer).context("read the save's description")?;
    let incoming = home.empty_incoming(thread.id).await?;
    // The files as they arrive, and what git makes of them.
    let size = manifest.parts().iter().map(|(_, part)| part).fold(0u64, |all, part| all.saturating_add(part.size));
    room(state, size.saturating_mul(2))?;
    for (name, part) in manifest.parts() {
        if home.wants(thread.id, name.kind, part)? {
            let to = name.path(&incoming);
            tokio::fs::create_dir_all(to.parent().unwrap_or(&incoming)).await.context("make room for the save")?;
            download(link, &part_path(thread.id, name), &to, part.size).await?;
        }
    }
    home.accept(thread.id, repos, manifest, thread.provider.kind, known).await
}

/// Ask for a job until it is done.
async fn outcome<M: methods::Method<Result = BoxJobResult>>(link: &Link, params: &M::Params) -> Result<Value, LinkError> {
    for _ in 0..JOB_ASKS {
        if let Some(done) = link.call_typed::<M>(params).await?.done {
            return Ok(done);
        }
    }
    Err(LinkError::Lost("the box didn't finish in time".into()))
}

pub(super) fn room(state: &AppState, bytes: u64) -> Result<()> {
    super::has_room(state, bytes).map_err(|full| SandboxRefusal(*full).into())
}

/// Fetch exactly `size` bytes into a new file.
pub(super) async fn download(link: &Link, from: &str, to: &Path, size: u64) -> Result<()> {
    let request = link.http(HttpMethod::GET, from, None).context("the box's address can't be used")?;
    receive(link, request, to, |_| Ok(Some(size))).await.map(drop)
}

/// Write the answer to `request` into a new file. `size` says from its head how long it has to be; `None`: nothing is
/// sent, and `false` comes back.
pub(super) async fn receive(
    link: &Link,
    request: reqwest::RequestBuilder,
    to: &Path,
    size: impl FnOnce(&reqwest::Response) -> Result<Option<u64>>,
) -> Result<bool> {
    let mut response = tokio::select! {
        _ = link.closed() => return Err(anyhow!("the connection to the box ended")),
        response = request.send() => response.map_err(reqwest::Error::without_url)?,
    };
    ensure!(response.status().is_success(), "the box didn't send a file ({})", response.status());
    let Some(mut left) = size(&response)? else { return Ok(false) };
    let mut file = tokio::fs::File::create(to).await?;
    while let Some(chunk) = response.chunk().await.map_err(reqwest::Error::without_url)? {
        left = left.checked_sub(chunk.len() as u64).context("the box sent more than it announced")?;
        file.write_all(&chunk).await?;
    }
    ensure!(left == 0, "the box sent less than it announced");
    file.sync_all().await?;
    Ok(true)
}

/// Put a thread's saved work and conversation into its new box, before anything runs for it there. Nothing to do for a
/// thread that has always been in this box.
pub async fn restore(state: &AppState, place: &Place, link: &Link) -> Result<(), LinkError> {
    let local = |error: anyhow::Error| {
        let problem = super::not_ready(format!("{error:#}"))
            .with_copy("The saved work couldn't be put into the new sandbox", "Try again; the saved work is kept.");
        LinkError::Refused(refusal(&problem))
    };
    let row = state.store.sandbox_box_thread(place.box_id, place.thread_id).map_err(local)?;
    let Some(row) = row.filter(waits_for_restore) else { return Ok(()) };
    let thread_id = place.thread_id;
    show(state, place.box_id, thread_id, |sandbox| {
        set_stage(sandbox, SandboxStage::Starting);
        sandbox.step = Some(SandboxStep::Restoring);
    });
    let job = Uuid::now_v7();
    let (mut manifest, mut common) = (Value::Null, Vec::new());
    let home = Home::new(&state.paths.root);
    if row.saved.is_some() {
        let saved = saved_work(&row).context("the record of the saved work can't be read").map_err(local)?;
        let repos = home_repos(state, &row).map_err(local)?;
        let named = link.call_typed::<methods::BoxCommits>(&BoxCommitsParams { thread_id }).await?;
        let mut known = BTreeMap::new();
        for (path, repo) in repos.each() {
            let named = if path.is_empty() { &named.commits[..] } else { named.members.get(path).map(Vec::as_slice).unwrap_or_default() };
            known.insert(path.to_string(), work_snapshot::common_commits(repo, named).await.map_err(local)?);
        }
        let dir = home.outgoing(thread_id);
        let packed = home.pack(thread_id, &repos, &saved, &known, &dir).await.map_err(local)?;
        common = known.into_values().flatten().collect();
        for (name, _) in packed.parts() {
            upload(link, &name.path(&dir), &restore_path(thread_id, job, name)).await?;
        }
        manifest = serde_json::to_value(packed).map_err(|error| local(error.into()))?;
    }
    let ending = "\nThe sandbox this ran in was replaced. The files are as they were, committed or not; what was running is gone.\n";
    let note = state.orchestrator.sandbox_handoff(thread_id, ending).await.map_err(local)?;
    let done = outcome::<methods::BoxRestore>(link, &BoxRestoreParams { thread_id, job, manifest, known: common, note }).await?;
    if serde_json::from_value::<Continues>(done).ok() != Some(Continues::Conversation) {
        let text = "The agent couldn't take its own conversation into the new sandbox. It starts again from a summary of this one.";
        state.orchestrator.sandbox_notice(thread_id, text.into(), None);
    }
    state.store.sandbox_box_thread_update(place.box_id, thread_id, |row| row.data["restore"] = false.into()).map_err(local)?;
    let _ = tokio::fs::remove_dir_all(home.outgoing(thread_id)).await;
    Ok(())
}

async fn upload(link: &Link, from: &Path, to: &str) -> Result<(), LinkError> {
    let lost = |why: &str| LinkError::Lost(format!("a part of the save didn't reach the box: {why}"));
    let file = tokio::fs::File::open(from).await.map_err(|error| lost(&error.to_string()))?;
    let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::with_capacity(file, 256 * 1024));
    let request = link.http(HttpMethod::PUT, to, None).ok_or_else(|| lost("the address can't be used"))?;
    let response = tokio::select! {
        _ = link.closed() => return Err(lost("the connection ended")),
        response = request.body(body).send() => response.map_err(|error| lost(&error.without_url().to_string()))?,
    };
    if response.status().is_success() { Ok(()) } else { Err(lost(response.status().as_str())) }
}

async fn activity(state: &AppState, box_id: Uuid) -> Option<Seen> {
    if let Some(row) = state.store.sandbox_box(box_id).ok()?.filter(phone_host::is) {
        return phone_host::look(state, &row).then(|| Seen { threads: Vec::new(), visited: None });
    }
    // One without a thread can run for its phone.
    let thread = state.store.sandbox_box_threads(box_id).ok()?.first().map(|place| place.thread_id);
    let handle = lock(&state.sandboxes.boxes).get(&box_id).cloned()?;
    // A thread that can't be opened doesn't keep the box on. One with a message that waits does.
    // Neither does one that waits for a newer daemon, which needs to hear that the others are done.
    let waits = !state.sandboxes.runs_older(box_id) && worker::is_needed(state, &handle);
    let link = match handle.link().filter(|_| !waits) {
        Some(link) => link,
        None => link(state, thread?).await.ok()?,
    };
    let seen = link.call_typed::<methods::BoxActivity>(&Empty {}).await.ok()?;
    if let Some(disk) = seen.disk {
        super::disk::seen(state, box_id, disk).await;
    }
    let threads = seen.threads.into_iter();
    let ago = |seconds| i64::try_from(seconds).ok().and_then(chrono::Duration::try_seconds);
    Some(Seen {
        visited: seen.visitor_idle_seconds.and_then(ago).and_then(|ago| state.sandboxes.now().checked_sub_signed(ago)),
        threads: threads
            .map(|one| (one.thread_id, Activity { terminals: one.terminals, previews: one.previews, jobs: one.jobs }))
            .collect(),
    })
}

/// Something runs in the box: the service must not end it.
async fn keep_awake(state: &AppState, box_id: Uuid) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    if phone_host::is(&row) {
        return phone_host::keep(state, box_id).await;
    }
    let (Some(id), Ok(service)) = (&row.service_box_id, state.sandboxes.service(&row.service)) else { return };
    let can = service.capabilities();
    let Some(longest) = can.keep_awake else { return };
    let probed = can.activity_probe.is_some() && row.data["no_probe"] != true;
    let wanted = if probed { KEEP_PROBED_AWAKE } else { KEEP_AWAKE }.min(longest);
    let left = row.awake_until.and_then(|until| (until - state.sandboxes.now()).to_std().ok()).unwrap_or_default();
    if left > wanted / 2 {
        return;
    }
    match service.keep_awake(id, wanted).await {
        Ok(until) => drop(state.store.sandbox_box_update(box_id, |row| row.awake_until = Some(until))),
        Err(error) => tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not ask a service to keep a box awake"),
    }
}

/// Stop the turn of a thread whose place is to go.
fn interrupt(state: &AppState, thread_id: ThreadId) {
    let state = state.clone();
    tokio::spawn(async move {
        if let Ok(link) = link(&state, thread_id).await {
            let _ = link.call(<methods::ThreadsInterrupt as methods::Method>::NAME, serde_json::json!({ "thread_id": thread_id })).await;
        }
    });
}

async fn link(state: &AppState, thread_id: ThreadId) -> Result<Arc<Link>> {
    state.sandboxes.link(&state.store, thread_id, false).await.map_err(told)
}

fn told(problem: Box<Problem>) -> anyhow::Error {
    anyhow!(problem.detail.or(problem.title).unwrap_or_default())
}

fn lost(error: LinkError) -> anyhow::Error {
    anyhow!("{error}")
}

/// The project's repositories on this machine, as the thread has them.
pub(super) fn home_repos(state: &AppState, place: &BoxThreadRow) -> Result<Repos> {
    let row = state.store.sandbox_box(place.box_id)?.context("no such box")?;
    let project = state.store.project_get(row.project_id)?.context("the project isn't on this machine any more")?;
    let thread = state.store.thread_get(place.thread_id)?.context("no such thread")?;
    Ok(Repos::of(&thread, Path::new(&project.path)))
}

/// Change what a thread shows about its box, while it is the one it is in.
fn show(state: &AppState, box_id: Uuid, thread_id: ThreadId, change: impl FnOnce(&mut ThreadSandbox)) {
    let changed = state.orchestrator.update_sandbox(thread_id, |thread| {
        let before = thread.sandbox.clone();
        if let Some(sandbox) = thread.sandbox.as_mut().filter(|sandbox| sandbox.box_id == Some(box_id)) {
            change(sandbox);
        }
        working_or_idle(thread);
        thread.sandbox != before
    });
    if let Err(error) = changed {
        tracing::warn!(target: "kybern::sandbox", %thread_id, %error, "could not update a sandbox thread");
    }
}

// ---- for clients ----

pub(super) fn sandbox_thread(state: &AppState, id: ThreadId) -> Result<Thread, RpcError> {
    let thread = state.store.thread_get(id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    if thread.sandbox.is_none() {
        return Err(RpcError::invalid_params("this thread doesn't run in a sandbox"));
    }
    Ok(thread)
}

/// `sandbox.get`.
pub fn get(state: &AppState, params: SandboxGetParams) -> Result<SandboxGetResult, RpcError> {
    let thread = sandbox_thread(state, params.thread_id)?;
    let places = state.store.sandbox_places_of(thread.id).map_err(RpcError::internal)?;
    let last = places.iter().find(|place| place.saved.is_some());
    let saved = last.and_then(saved_work);
    let (threads, unsaved_work, deleting): (Vec<ThreadId>, _, _) =
        match state.store.sandbox_box_of(thread.id).map_err(RpcError::internal)? {
            Some((row, _)) => {
                let there = state.store.sandbox_box_threads(row.id).map_err(RpcError::internal)?;
                (there.iter().map(|place| place.thread_id).collect(), unsaved_work(&row, &there), row.closing_at.is_some())
            }
            None => Default::default(),
        };
    let lost = places.first().and_then(|place| serde_json::from_value(place.data["lost"].clone()).ok());
    let title = |id: &ThreadId| Some((*id, state.store.thread_get(*id).ok()??.title));
    Ok(SandboxGetResult {
        titles: threads.iter().filter_map(title).collect(),
        threads,
        unsaved: unsaved_work.iter().map(|work| work.thread_id).collect(),
        unsaved_work,
        deleting,
        saved_at: last.and_then(|place| place.saved_at),
        branch: saved.as_ref().and_then(|saved| saved.works().first().and_then(|(_, work)| work.branch.clone())),
        left_out: saved.map(|saved| left_out(saved.left_out())).unwrap_or_default(),
        lost,
    })
}

pub(super) fn left_out(entries: Vec<work_snapshot::LeftOut>) -> Vec<SandboxLeftOut> {
    let name = |reason| serde_json::to_value(reason).ok().and_then(|reason| Some(reason.as_str()?.to_string())).unwrap_or_default();
    entries.into_iter().map(|entry| SandboxLeftOut { path: entry.path, reason: name(entry.reason) }).collect()
}

/// `sandbox.sleep`.
pub fn sleep(state: &AppState, params: SandboxSleepParams) -> Result<Empty, RpcError> {
    state.sandboxes.tell_box_of(sandbox_thread(state, params.thread_id)?.id, Event::SleepNow);
    Ok(Empty {})
}

/// `sandbox.delete`. The threads show how far it is.
pub fn delete(state: &AppState, params: SandboxDeleteParams) -> Result<Empty, RpcError> {
    sandbox_thread(state, params.thread_id)?;
    let Some((row, _)) = state.store.sandbox_box_of(params.thread_id).map_err(RpcError::internal)? else { return Ok(Empty {}) };
    let places = state.store.sandbox_box_threads(row.id).map_err(RpcError::internal)?;
    let there: Vec<_> = places.iter().map(|place| place.thread_id).collect();
    if there.iter().any(|thread| !params.threads.contains(thread)) {
        let problem = Problem::new(ProblemKind::Conflict, "the sandbox has other threads than the ones that were named")
            .with_subject(sandbox_subjects::BOX_UNAVAILABLE)
            .with_copy("Another thread uses this sandbox now", "Look at which threads are in it, then delete it again.");
        return Err(refusal(&problem));
    }
    // Without the service nothing can be saved or deleted, so it is said now and not tried in silence.
    if row.service_box_id.is_some() {
        left::service_of(state, &row.service, &row.data).map_err(|problem| refusal(&problem))?;
    }
    if !params.without_saving.is_empty() {
        // The user was shown since when a thread's work isn't saved. More than that is never lost for them.
        let shown = |work: &SandboxUnsavedWork| {
            let named = params.without_saving.iter().find(|named| named.thread_id == work.thread_id);
            named.is_some_and(|named| work.saved_at >= named.saved_at)
        };
        if !unsaved_work(&row, &places).iter().all(shown) {
            let problem = Problem::new(ProblemKind::Conflict, "other work would be lost than what was named")
                .with_subject(sandbox_subjects::BOX_UNAVAILABLE)
                .with_copy("More work would be lost than was shown", "Look at what isn't saved yet, then decide again.");
            return Err(refusal(&problem));
        }
        for work in params.without_saving.iter().filter(|work| there.contains(&work.thread_id)) {
            state.sandboxes.tell(row.id, Event::GiveUp(work.thread_id));
        }
    }
    let waiting: Vec<_> = there.iter().flat_map(|thread| super::place::waiting(&state.store, *thread)).collect();
    let noted = state.store.sandbox_box_update(row.id, |row| row.data["left_waiting"] = serde_json::json!(waiting));
    noted.map_err(RpcError::internal)?;
    state.sandboxes.tell(row.id, Event::DeleteNow);
    Ok(Empty {})
}

/// `sandbox.check_out`.
pub async fn check_out(state: &AppState, params: SandboxCheckOutParams) -> Result<SandboxCheckOutResult, RpcError> {
    let thread = sandbox_thread(state, params.thread_id)?;
    let places = state.store.sandbox_places_of(thread.id).map_err(RpcError::internal)?;
    let saved = places.iter().find_map(|place| Some((place, saved_work(place)?)));
    let Some((place, saved)) = saved else {
        let problem = Problem::new(ProblemKind::NotFound, "the thread has no saved work")
            .with_subject(sandbox_subjects::UNSUPPORTED)
            .with_copy("Nothing is saved yet", "Try again when the agent has finished a turn.");
        return Err(refusal(&problem));
    };
    let project = state.store.project_get(thread.project_id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let name = format!("sandbox-{}", &Uuid::new_v4().simple().to_string()[..8]);
    let path = state.paths.worktrees.join(crate::orchestrator::worktree_label(&project.name)).join(&name);
    let branch = format!("kybern/{name}");
    let made = async {
        std::fs::create_dir_all(path.parent().context("a worktree needs a parent folder")?)?;
        check_out_at(state, &project, place, &saved, &path, &branch).await
    };
    let own = made.await.map_err(|error| {
        let problem = Problem::new(ProblemKind::Internal, format!("{error:#}"))
            .with_subject(sandbox_subjects::UNSUPPORTED)
            .with_copy("The saved work couldn't be checked out", "Nothing was changed, and the save is kept.");
        refusal(&problem)
    })?;
    if let Some(own) = super::recover::own_versions(&own) {
        state.orchestrator.sandbox_notice_level(
            thread.id,
            NoticeLevel::Info,
            format!("The saved work is checked out on {branch}. {own}"),
            None,
        );
    }
    Ok(SandboxCheckOutResult { path: path.to_string_lossy().into_owned(), branch })
}

/// [`Home::check_out`], with the project's own files beside the repositories of a group.
pub(super) async fn check_out_at(
    state: &AppState,
    project: &Project,
    place: &BoxThreadRow,
    saved: &Manifest,
    path: &Path,
    branch: &str,
) -> Result<Vec<String>> {
    let repos = home_repos(state, place)?;
    there(&repos)?;
    let own = Home::new(&state.paths.root).check_out(place.thread_id, &repos, saved, path, branch).await?;
    if matches!(repos, Repos::Group { .. }) {
        crate::orchestrator::group_git::copy_own_files(project, path).await;
        let (project, path, refused) = (project.clone(), path.to_path_buf(), own.clone());
        tokio::task::spawn_blocking(move || put_own_versions(&project, &path, &refused)).await?;
    }
    Ok(own)
}

/// The project's own versions of files beside its repositories that were `refused` from a box. A repository brings its own
/// itself, and what is there stays.
fn put_own_versions(project: &Project, checkout: &Path, refused: &[String]) {
    let in_member = |file: &str| {
        let inside = |member: &str| file.strip_prefix(member).is_some_and(|rest| rest.starts_with('/'));
        project.members.iter().any(|member| member.path == "." || inside(&member.path))
    };
    let Ok(folder) = std::fs::canonicalize(&project.path) else { return };
    // The box chose these names.
    let may = |file: &&String| kybern_git::safe_path::is_safe_relative(file) && !in_member(file) && !super::leave_out::is_secret(file);
    for file in refused.iter().filter(may) {
        let (from, to) = (folder.join(file), checkout.join(file));
        let plain = std::fs::canonicalize(&from).is_ok_and(|real| real == from && real.is_file());
        if !plain || std::fs::symlink_metadata(&to).is_ok() {
            continue;
        }
        let put = to.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::copy(&from, &to));
        if let Err(error) = put {
            tracing::warn!(target: "kybern::sandbox", file, %error, "a project's own file could not be copied into a checkout");
        }
    }
}

impl Sandboxes {
    /// Tell the keeper what happened to a box.
    pub fn tell(&self, box_id: Uuid, event: Event) {
        let _ = self.notes.send(Note::Box(box_id, event));
    }

    /// The same, for the box a thread is in.
    pub fn tell_box_of(&self, thread_id: ThreadId, event: Event) {
        if let Some(place) = self.place(thread_id) {
            self.tell(place.box_id, event);
        }
    }
}
