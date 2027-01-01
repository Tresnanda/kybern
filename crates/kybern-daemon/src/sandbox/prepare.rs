//! Getting a box ready for a project: what is asked first, where the box comes from, what goes into it, and the prepared
//! box that new ones are copied from.
//!
//! ```text
//! worker ── before_box ──> may anything be copied?          (env files are asked about first, once)
//!        ── get_box ─────> a copy of the prepared box, or an empty one
//!        ── install ─────> the box daemon of this version
//! place  ── before_open ─> project, small skills, the thread's agent if it is missing, plugins, the thread's checkout with the user's work, env files
//!                          (large skills follow behind the agent)
//!        ── after_open ──> setup steps, or the agent is asked to work them out
//! ```
//!
//! Threads of one box get ready at the same time. What they share takes turns ([`Part`]): the project's repository, the
//! skill folders, installing an agent, the plugins, and the setup steps, which install system packages and fill shared
//! caches such as `~/.cargo` and can't safely run twice at once. A thread's own checkout, its env files and the upload of
//! its work take no turn.
//!
//! ```text
//! run    ───────────────> steps an agent proposed become a card; prepared boxes are made, replaced and removed
//! ```
//!
//! A prepared box is made from nothing but the repository as it is committed, the approved steps, skills, plugins, and
//! the agents that boxes of the project came without. No agent ever runs in it, no env file or login is sent to it, and [`install::check_command`] looks for them before it
//! sleeps. A box an agent used never becomes one.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use kybern_git::Repo;
use kybern_protocol::methods::Empty;
use kybern_protocol::*;
use kybern_store::{BoxThreadRow, PreparedBoxRow, PreparedState, SandboxBoxRow};
use tokio::sync::mpsc;
use uuid::Uuid;

use super::fill::{BoxTask, Start};
use super::install::{self, DaemonSource};
use super::link::{Link, LinkError};
use super::project_files::{self, Target, failed};
use super::save::Repos;
use super::service::{BoxInfo, BoxSpec, SandboxService, ServiceError, ServiceErrorKind};
use super::setup::{self, FailedStep};
use super::sign_in::{at_service, give};
use super::stages::logged;
use super::{
    Place, agent_apps, ahead, box_mode, box_project_dir, cost, left, lock, names, project, project_dir, services, set_stage, shared,
    systems,
};
use crate::orchestrator::group_git::member_dir;
use crate::state::AppState;

/// A prepared box is made again after this long.
const FRESH: chrono::Duration = chrono::Duration::days(7);
/// After a failure with the same steps, the next try waits this long.
const RETRY: chrono::Duration = chrono::Duration::hours(1);
/// After a lost connection, or a service that couldn't be reached, it is tried again this soon instead, a few times.
const AGAIN: Duration = if cfg!(test) { Duration::from_millis(50) } else { Duration::from_secs(3 * 60) };
const AGAIN_TRIES: u32 = 3;
const TIDY_EVERY: Duration = Duration::from_secs(60 * 60);
/// What a service is asked for while a box is filled.
const FILLING: Duration = Duration::from_secs(2 * 60 * 60);
/// While a prepared box is filled, it is asked for again this often: a service gives less than [`FILLING`] at a time.
const RENEW_EVERY: Duration = Duration::from_secs(20 * 60);
/// New connections a prepared box gets while it is filled, after the first one ended.
pub(super) const RECONNECTS: u32 = 5;

/// Where boxes get their daemon from.
#[derive(Debug, Clone, Default)]
enum Daemons {
    /// The release of this machine's version, or the folder `KYBERN_BOX_DAEMON_URL` names.
    #[cfg_attr(test, allow(dead_code))]
    #[cfg_attr(not(test), default)]
    Published,
    /// Boxes come with one.
    #[cfg_attr(not(test), allow(dead_code))]
    #[cfg_attr(test, default)]
    There,
}

/// What this machine remembers while it gets boxes ready.
/// One part of filling a box at a time; the rest of the work goes on beside it.
type Turn = Arc<tokio::sync::Mutex<()>>;

pub struct Preparing {
    daemons: RwLock<Daemons>,
    source: tokio::sync::Mutex<Option<DaemonSource>>,
    /// What threads of one box take turns for.
    turns: Mutex<HashMap<(Uuid, Part), Turn>>,
    /// The boxes whose large skills are being sent, behind their agents.
    behind: Mutex<HashSet<Uuid>>,
    /// Says when a box is done with them.
    behind_done: tokio::sync::watch::Sender<()>,
    /// Who signs in where changed: whether new sandboxes are copies can be another answer now.
    sign_ins: tokio::sync::Notify,
    /// The projects a prepared box is made for, by service.
    building: Mutex<HashSet<(ProjectId, String)>>,
    /// Held shared while a prepared box is copied, so none is deleted then.
    copying: tokio::sync::RwLock<()>,
    changes: mpsc::UnboundedSender<ProjectId>,
    unread: Mutex<Option<mpsc::UnboundedReceiver<ProjectId>>>,
}

impl Default for Preparing {
    fn default() -> Self {
        let (changes, unread) = mpsc::unbounded_channel();
        Self {
            daemons: RwLock::default(),
            source: Default::default(),
            turns: Mutex::default(),
            behind: Mutex::default(),
            behind_done: tokio::sync::watch::Sender::new(()),
            sign_ins: tokio::sync::Notify::new(),
            building: Mutex::default(),
            copying: Default::default(),
            changes,
            unread: Mutex::new(Some(unread)),
        }
    }
}

impl Preparing {
    /// The project's setup steps are other ones now.
    pub fn changed(&self, project: ProjectId) {
        let _ = self.changes.send(project);
    }

    /// As while a prepared box is copied.
    #[cfg(all(test, unix))]
    pub(super) async fn copied(&self) -> tokio::sync::RwLockReadGuard<'_, ()> {
        self.copying.read().await
    }

    /// Keeps prepared boxes from being copied for as long as it is held. An error when one is being copied now.
    pub(super) fn alone(&self) -> Result<tokio::sync::RwLockWriteGuard<'_, ()>, tokio::sync::TryLockError> {
        self.copying.try_write()
    }

    /// Whether a prepared box is being looked after now.
    #[cfg(all(test, unix))]
    pub fn building(&self) -> bool {
        !lock(&self.building).is_empty()
    }

    /// Whether large skills still go into a box, behind its agents.
    pub(super) fn is_behind(&self, box_id: Uuid) -> bool {
        lock(&self.behind).contains(&box_id)
    }

    /// Sign-ins at a service, or the preference for them, changed.
    pub fn sign_ins_changed(&self) {
        self.sign_ins.notify_one();
    }

    async fn source(&self) -> Result<Option<DaemonSource>> {
        if matches!(*self.daemons.read().unwrap_or_else(|poisoned| poisoned.into_inner()), Daemons::There) {
            return Ok(None);
        }
        let mut known = self.source.lock().await;
        if known.is_none() {
            *known = Some(DaemonSource::find(std::env::var("KYBERN_BOX_DAEMON_URL").ok().as_deref()).await?);
        }
        Ok(known.clone())
    }

    pub(super) fn turn(&self, box_id: Uuid, part: Part) -> Turn {
        lock(&self.turns).entry((box_id, part)).or_default().clone()
    }
}

/// Something in a box that its threads share, and that one changes at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Part {
    /// The repository, which every checkout is a worktree of.
    Project,
    Skills,
    Agents,
    Plugins,
    /// The setup steps.
    Setup,
    /// All of it, in a box that is filled before a thread needs it.
    Ahead,
}

fn internal(error: anyhow::Error) -> Box<Problem> {
    super::not_ready(format!("{error:#}")).into()
}

// ---- a box ----

/// Whether anything may be made and copied for this box yet. `false`: the user was asked, and the answer brings the
/// worker back here.
pub async fn before_box(state: &AppState, row: &SandboxBoxRow, service: &dyn SandboxService) -> Result<bool, Box<Problem>> {
    let mut ready = true;
    for here in state.store.sandbox_box_threads(row.id).map_err(internal)? {
        ready &= may_start(state, row, &here, service.name()).await.map_err(internal)?;
    }
    Ok(ready)
}

/// Note the user's work as it is now, and ask about env files if nobody did.
async fn may_start(state: &AppState, row: &SandboxBoxRow, here: &BoxThreadRow, service_name: &str) -> Result<bool> {
    let project = state.store.project_get(row.project_id)?.context("the project isn't on this machine any more")?;
    if project.kind == ProjectKind::Group {
        if here.data["member_starts"].is_null() {
            let starts = serde_json::to_value(member_starts(state, &project, here).await?)?;
            state.store.sandbox_box_thread_update(here.box_id, here.thread_id, |here| here.data["member_starts"] = starts)?;
        }
    } else if here.data["start"].is_null() {
        let start = start_of(&project, here).await?;
        let start = serde_json::to_value(start)?;
        state.store.sandbox_box_thread_update(here.box_id, here.thread_id, |here| here.data["start"] = start)?;
    }
    let unasked = project::unasked_env_files(&state.store, &project, &row.service).await?;
    if unasked.is_empty() {
        return Ok(true);
    }
    // One question per project and service: this thread waits for its answer, wherever it is asked.
    project::waits_for_env_files(&state.store, here)?;
    project::ask_env_files(&state.orchestrator, here.thread_id, &project, (&row.service, service_name), unasked)?;
    // Without a message there is nothing the answer holds up, and the first message must not be refused.
    if super::place::has_waiting(&state.store, here.thread_id) {
        state.orchestrator.sandbox_waits_for_answer(here.thread_id, true)?;
    }
    Ok(false)
}

async fn start_of(project: &Project, here: &BoxThreadRow) -> Result<Start> {
    let repo = Repo::new(&project.path);
    // Its own work is put back afterwards, from the last save.
    if here.saved.is_some()
        && let Some(head) = repo.head().await
    {
        return Ok(Start::Commit(head));
    }
    let branch = here.branch.as_deref().context("the thread has no branch")?;
    project_files::capture(&repo, branch, super::base_branch(here).as_deref()).await
}

/// The same for each repository of a group, by member path.
async fn member_starts(state: &AppState, project: &Project, here: &BoxThreadRow) -> Result<BTreeMap<String, Start>> {
    let thread = state.store.thread_get(here.thread_id)?.context("no such thread")?;
    let repos = Repos::of(&thread, Path::new(&project.path));
    super::keep::is_there(&repos, "")?;
    let branch = here.branch.as_deref().context("the thread has no branch")?;
    let paths: Vec<String> = thread.members.iter().map(|member| member.path.clone()).collect();
    let mut starts = BTreeMap::new();
    for (path, repo) in repos.each() {
        let base = thread.members.iter().find(|member| member.path == path).and_then(|member| member.base_branch.clone());
        let mut start = match repo.head().await.filter(|_| here.saved.is_some()) {
            Some(head) => Start::Commit(head),
            None => project_files::capture(repo, branch, base.as_deref())
                .await
                .with_context(|| format!("read the work{}", super::save::named(path)))?,
        };
        if let Start::Work(work) = &mut start {
            work.travels_apart(&paths);
        }
        starts.insert(path.to_string(), start);
    }
    Ok(starts)
}

/// What a thread begins with, by member path; the project's own repository has an empty one.
fn starts_of(here: &BoxThreadRow) -> Result<BTreeMap<String, Start>> {
    if here.data["member_starts"].is_null() {
        return Ok(BTreeMap::from([(String::new(), serde_json::from_value(here.data["start"].clone())?)]));
    }
    Ok(serde_json::from_value(here.data["member_starts"].clone())?)
}

/// How many numbers are tried for a box whose name others have at the service, before it gets a name nobody has.
const NUMBERS: usize = 8;

/// A box for this row, under its name or the next one that is free at the service. It still has to be woken: a copy is
/// only private then.
pub async fn get_box(state: &AppState, service: &dyn SandboxService, row: &SandboxBoxRow) -> Result<BoxInfo, NoBox> {
    let mut row = row.clone();
    let mut tried = 1;
    loop {
        match box_named(state, service, &row).await {
            Err(NoBox::Service(error)) if error.kind == ServiceErrorKind::NameTaken && tried <= NUMBERS + 1 => {
                let other = |error: anyhow::Error| ServiceError::new(ServiceErrorKind::Other, format!("{error:#}"));
                names::take_next(state, &row, tried > NUMBERS).map_err(other)?;
                row = state.store.sandbox_box(row.id).map_err(other)?.unwrap_or(row);
                tried += 1;
            }
            made => return made,
        }
    }
}

/// A copy of the project's prepared box when there is one, or an empty box, called like the row.
async fn box_named(state: &AppState, service: &dyn SandboxService, row: &SandboxBoxRow) -> Result<BoxInfo, NoBox> {
    let other = |error: anyhow::Error| ServiceError::new(ServiceErrorKind::Other, format!("{error:#}"));
    let preparing = &state.sandboxes.preparing;
    let system = systems::of(row);
    let mut spec = BoxSpec {
        id: row.id,
        name: names::at_service(row),
        labels: Default::default(),
        size: row.size.clone(),
        system,
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    };
    // A copy never gets the service's own sign-ins, so a box that should have them starts empty.
    let (wanted, needed) = give::ask_service(state, service, row).await.map_err(NoBox::SignIn)?;
    if !wanted.is_empty() {
        (spec.service_sign_ins, spec.needed_sign_ins) = (wanted, needed);
        match service.create(&spec).await {
            Ok(info) => {
                // Without any it is one that an earlier call made, which can be a copy.
                if info.service_sign_ins.as_ref().is_none_or(|there| !there.is_empty()) {
                    state.store.sandbox_box_update(row.id, |row| row.prepared_id = None).map_err(other)?;
                }
                return Ok(info);
            }
            Err(error) if error.kind == ServiceErrorKind::NoSignIns => {
                let (asked, needed) = (std::mem::take(&mut spec.service_sign_ins), std::mem::take(&mut spec.needed_sign_ins));
                // Another system can lack an agent that the account is signed in to.
                if systems::is_standard(row) {
                    at_service::refused(state, service.id(), &asked, &needed);
                }
                if !needed.is_empty() {
                    return Err(NoBox::SignIn(give::nobody_signed_in(state, row, &needed, error.message).await));
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    let mut made = None;
    // A prepared box runs the standard system, and so would its copy.
    if service.capabilities().copy && systems::is_standard(row) {
        let _copying = preparing.copying.read().await;
        // A repeated call must ask for the same thing: the service knows the box by its id.
        let prepared = state.store.sandbox_prepared(Some((row.project_id, &row.service))).map_err(other)?;
        let known = row.prepared_id.and_then(|id| prepared.iter().find(|one| one.id == id));
        // One that is made ahead runs no setup steps in a copy, so it only comes from one that has all it needs.
        let mut unfit = HashSet::new();
        for one in prepared.iter().filter(|_| known.is_none() && ahead::is_ahead(row)) {
            if !ahead::fits(state, row, one).await.map_err(other)? {
                unfit.insert(one.id);
            }
        }
        let usable = |state| prepared.iter().find(|one| one.state == state && one.service_box_id.is_some() && !unfit.contains(&one.id));
        if let Some(one) = known.or_else(|| usable(PreparedState::Ready)).or_else(|| usable(PreparedState::Stale))
            && let Some(source) = &one.service_box_id
        {
            state.store.sandbox_box_update(row.id, |row| row.prepared_id = Some(one.id)).map_err(other)?;
            // The size of the prepared box is no limit: without one asked for, this says the usual one.
            if spec.size.is_none() {
                spec.size = one.data["size"].as_str().map(str::to_string);
            }
            match service.copy(source, &spec).await {
                Ok(info) => made = Some(info),
                Err(error) if error.kind.passes() || error.kind == ServiceErrorKind::NameTaken => return Err(error.into()),
                Err(error) => {
                    tracing::warn!(target: "kybern::sandbox", box_id = %row.id, %error, "could not copy a prepared box");
                    if error.kind == ServiceErrorKind::BoxGone {
                        let gone =
                            |one: &mut PreparedBoxRow| (one.state, one.deleted_at) = (PreparedState::Failed, Some(chrono::Utc::now()));
                        state.store.sandbox_prepared_update(one.id, gone).map_err(other)?;
                    }
                    spec.size = row.size.clone();
                }
            }
        }
    }
    match made {
        Some(info) => Ok(info),
        None => {
            state.store.sandbox_box_update(row.id, |row| row.prepared_id = None).map_err(other)?;
            Ok(service.create(&spec).await?)
        }
    }
}

/// Why there is no box.
pub enum NoBox {
    Service(ServiceError),
    /// Nobody signed in to its agent.
    SignIn(Box<Problem>),
}

impl From<ServiceError> for NoBox {
    fn from(error: ServiceError) -> Self {
        Self::Service(error)
    }
}

/// Put this machine's version of the daemon into an awake box, unless `mark` says that it has it. Returns the new mark.
/// `begins` is called when there is something to do: it can take minutes.
pub async fn install(
    state: &AppState,
    service: &dyn SandboxService,
    (box_id, info, system): (Uuid, &BoxInfo, SandboxSystem),
    mark: Option<&str>,
    begins: impl FnOnce(),
) -> Result<Option<String>, Box<Problem>> {
    let Some(source) = state.sandboxes.preparing.source().await.map_err(|error| Box::new(super::unreachable(format!("{error:#}"))))? else {
        return Ok(None);
    };
    let wanted = source.mark(system);
    if mark == Some(wanted.as_str()) {
        return Ok(None);
    }
    begins();
    let command = install::install_command(&info.work_dir, &source, system);
    let installing = async {
        let output = service.run(&info.id, &command).await.map_err(|error| Box::new(error.problem(service.name())))?;
        if output.status != 0 {
            let detail = format!("the box daemon was not installed (exit {}): {}", output.status, install::tail(&output.stderr));
            return Err(Box::new(
                super::unreachable(detail)
                    .with_copy("Kybern couldn't set up this sandbox", "Kybern keeps trying, and your messages are kept."),
            ));
        }
        Ok(Some(wanted))
    };
    logged(box_id, "install Kybern's program", installing).await
}

/// Bring what the box's system lacks and Kybern or an agent needs, unless `mark` says that it is there. Returns the new
/// mark.
pub async fn bring_tools(
    service: &dyn SandboxService,
    row: &SandboxBoxRow,
    info: &BoxInfo,
    begins: impl FnOnce(),
) -> Result<Option<String>, Box<Problem>> {
    let Some((mark, command)) = systems::tools_command(systems::of(row)).filter(|(mark, _)| row.data[systems::TOOLS_MARK] != mark.as_str())
    else {
        return Ok(None);
    };
    begins();
    let bringing = async {
        let output = service.run(&info.id, &command).await.map_err(|error| Box::new(error.problem(service.name())))?;
        if output.status != 0 {
            let detail =
                format!("the system's missing tools were not installed (exit {}): {}", output.status, install::tail(&output.stderr));
            return Err(Box::new(
                super::unreachable(detail)
                    .with_copy("Kybern couldn't set up this sandbox", "Kybern keeps trying, and your messages are kept."),
            ));
        }
        Ok(Some(mark))
    };
    logged(row.id, "bring the tools", bringing).await
}

// ---- a thread's place ----

pub(super) fn show(state: &AppState, thread: ThreadId, step: SandboxStep) {
    let shown = state.orchestrator.update_sandbox(thread, |thread| {
        let Some(sandbox) = thread.sandbox.as_mut() else { return false };
        let before = sandbox.clone();
        set_stage(sandbox, SandboxStage::Starting);
        if sandbox.step != Some(step) {
            sandbox.progress = None;
        }
        sandbox.step = Some(step);
        *sandbox != before
    });
    if let Err(error) = shown {
        tracing::warn!(target: "kybern::sandbox", thread_id = %thread, %error, "could not update a sandbox thread");
    }
}

/// How far `step` is, in every thread of the box that shows it: the ones that wait for their turn too.
pub(super) fn show_progress(state: &AppState, box_id: Uuid, step: SandboxStep, done: u32, total: u32) {
    for place in state.store.sandbox_box_threads(box_id).unwrap_or_default() {
        let shown = state.orchestrator.update_sandbox(place.thread_id, |thread| {
            let Some(sandbox) =
                thread.sandbox.as_mut().filter(|sandbox| sandbox.stage == SandboxStage::Starting && sandbox.step == Some(step))
            else {
                return false;
            };
            let progress = Some(SandboxProgress { done, total });
            std::mem::replace(&mut sandbox.progress, progress) != progress
        });
        if let Err(error) = shown {
            tracing::warn!(target: "kybern::sandbox", thread_id = %place.thread_id, %error, "could not update a sandbox thread");
        }
    }
}

/// Make everything ready that the thread's agent starts with. `false`: the user has to answer first.
pub async fn before_open(state: &AppState, place: &Place, link: &Arc<Link>) -> Result<bool, LinkError> {
    let rows = || -> Result<(SandboxBoxRow, BoxThreadRow)> {
        let row = state.store.sandbox_box(place.box_id)?.context("the box is gone")?;
        Ok((row, state.store.sandbox_box_thread(place.box_id, place.thread_id)?.context("the thread left the box")?))
    };
    let (row, here) = rows().map_err(failed)?;
    if here.data["placed"] == true {
        let thread = state.store.thread_get(place.thread_id).map_err(failed)?.ok_or_else(|| failed("the thread is gone"))?;
        let project_dir = box_project_dir(&row).ok_or_else(|| failed("the box has no project folder"))?;
        let target = Target { link: link.clone(), box_id: row.id, thread: Some(place.thread_id), project_dir };
        {
            let turn = state.sandboxes.preparing.turn(row.id, Part::Agents);
            let _turn = turn.lock().await;
            agent_apps::keep_up(state, &target, &row.data[agent_apps::VERSIONS], thread.provider.kind).await?;
        }
        // Large skills that an earlier connection didn't finish.
        if row.data["skills_behind"] == true {
            bring_behind(state, link, &row, here.thread_id, None);
        }
        return Ok(true);
    }
    if !may_start(state, &row, &here, services::name(&row.service)).await.map_err(failed)? {
        return Ok(false);
    }
    // What it starts with was only noted now when its box was there before it.
    let (row, here) = rows().map_err(failed)?;
    fill(state, link, &row, &here).await.map(|()| true)
}

/// Send the large skills behind the agent, unless that happens for the box already. Without `behind`, find out first
/// what is missing.
fn bring_behind(state: &AppState, link: &Arc<Link>, row: &SandboxBoxRow, thread: ThreadId, behind: Option<project_files::SkillsBehind>) {
    let box_id = row.id;
    if !lock(&state.sandboxes.preparing.behind).insert(box_id) {
        return;
    }
    let (state, link) = (state.clone(), link.clone());
    tokio::spawn(async move {
        struct Done(AppState, Uuid);
        impl Drop for Done {
            fn drop(&mut self) {
                let preparing = &self.0.sandboxes.preparing;
                lock(&preparing.behind).remove(&self.1);
                preparing.behind_done.send_replace(());
            }
        }
        let _done = Done(state.clone(), box_id);
        let note = |behind: bool| state.store.sandbox_box_update(box_id, |row| row.data["skills_behind"] = behind.into()).map(drop);
        if let Err(error) = note(true) {
            tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not note skills that are still to come");
        }
        let target = Target { link, box_id, thread: Some(thread), project_dir: String::new() };
        let turn = state.sandboxes.preparing.turn(box_id, Part::Skills);
        let brought = async {
            let behind = match behind {
                Some(behind) => Some(behind),
                None => project_files::give_skills(&state, &target, &turn, &|_, _| {}).await?,
            };
            match behind {
                Some(behind) => behind.bring(&state, &target, &turn).await,
                None => Ok(()),
            }
        };
        match logged(box_id, "copy the large skills", brought).await {
            Ok(()) => drop(note(false)),
            // The next connection to the box goes on.
            Err(error) => tracing::info!(target: "kybern::sandbox", %box_id, %error, "large skills didn't all reach a box yet"),
        }
    });
}

async fn fill(state: &AppState, link: &Arc<Link>, row: &SandboxBoxRow, here: &BoxThreadRow) -> Result<(), LinkError> {
    let project =
        state.store.project_get(row.project_id).map_err(failed)?.ok_or_else(|| failed("the project isn't on this machine any more"))?;
    let owner = state.store.thread_get(here.thread_id).map_err(failed)?.ok_or_else(|| failed("the thread is gone"))?;
    let repos = Repos::of(&owner, Path::new(&project.path));
    let project_dir = box_project_dir(row).ok_or_else(|| failed("the box has no project folder"))?;
    let target = Target { link: link.clone(), box_id: row.id, thread: Some(here.thread_id), project_dir };
    let starts = starts_of(here).map_err(failed)?;

    let preparing = &state.sandboxes.preparing;
    let thread = here.thread_id;
    // What a box made ahead still gets is for this thread too.
    let ahead = preparing.turn(row.id, Part::Ahead);
    drop(ahead.lock().await);

    show(state, thread, SandboxStep::CopyingProject);
    let common = {
        let turn = preparing.turn(row.id, Part::Project);
        let _turn = turn.lock().await;
        logged(row.id, "copy the project", project_files::give_projects(state, &target, &repos)).await?
    };

    show(state, thread, SandboxStep::CopyingSkills);
    let progress = |done, total| show_progress(state, row.id, SandboxStep::CopyingSkills, done, total);
    let turn = preparing.turn(row.id, Part::Skills);
    let behind = logged(row.id, "copy the skills", project_files::give_skills(state, &target, &turn, &progress)).await?;
    if let Some(behind) = behind {
        bring_behind(state, link, row, thread, Some(behind));
    }

    let agent = state.store.thread_get(thread).map_err(failed)?.ok_or_else(|| failed("the thread is gone"))?.provider.kind;
    let installed = {
        let turn = preparing.turn(row.id, Part::Agents);
        let _turn = turn.lock().await;
        logged(row.id, "find the agent", agent_apps::give(state, &target, agent)).await?
    };
    if installed && systems::is_standard(row) {
        // The next prepared box gets it as well.
        agent_apps::want(&state.store, row.project_id, &row.service, agent).map_err(failed)?;
    }
    {
        let turn = preparing.turn(row.id, Part::Plugins);
        let _turn = turn.lock().await;
        let row = state.store.sandbox_box(row.id).map_err(failed)?.ok_or_else(|| failed("the box is gone"))?;
        let plugins = project_files::plugins(state).await;
        let wanted = digest(&plugins);
        // An agent that was missing has none of its plugins yet.
        if installed || row.data["plugins"] != wanted {
            logged(row.id, "install the plugins", project_files::give_plugins(state, &target, plugins)).await?;
            state.store.sandbox_box_update(row.id, |row| row.data["plugins"] = wanted.into()).map_err(failed)?;
        }
    }
    let turn = preparing.turn(row.id, Part::Project);
    logged(row.id, "copy the user's work", project_files::place(state, &target, &repos, here, &starts, common, &turn)).await?;
    let loose = project_files::give_loose_files(state, &target, &project, &here.checkout_path, Some(here.thread_id)).await?;
    // With no env files too: the user's own ignore rules go along.
    let allowed = project::env_files(&state.store, project.id, &row.service).map_err(failed)?.unwrap_or_default();
    project_files::give_env_files(state, &target, &project, &repos, &here.checkout_path, &allowed).await?;
    if let Some(notice) = project_files::left_out_notice(&starts, &loose) {
        state.orchestrator.sandbox_notice(here.thread_id, notice, None);
    }
    for member in owner.members.iter().filter(|member| member.missing) {
        let text = format!(
            "{} isn't in this sandbox because it is missing on this computer. Put the repository back at {}, then start a new thread.",
            member.name, member.source_path
        );
        state.orchestrator.sandbox_notice(here.thread_id, text, None);
    }
    state.store.sandbox_box_thread_update(row.id, here.thread_id, |here| here.data["placed"] = true.into()).map_err(failed)?;
    Ok(())
}

pub(super) fn digest(plugins: &[MachinePlugin]) -> String {
    let marks: Vec<&str> = plugins.iter().map(|plugin| plugin.fingerprint.as_str()).collect();
    if marks.is_empty() { String::new() } else { marks.join(" ") }
}

/// The thread is open in the box, and nothing runs for it yet: install what the project needs, once. A step that fails
/// is named in the thread, which starts all the same.
pub async fn after_open(state: &AppState, place: &Place, link: &Arc<Link>) -> Result<(), LinkError> {
    let here = state.store.sandbox_box_thread(place.box_id, place.thread_id).map_err(failed)?;
    let row = state.store.sandbox_box(place.box_id).map_err(failed)?;
    let (Some(here), Some(row)) = (here, row) else { return Ok(()) };
    if here.data["set_up"] == true {
        return Ok(());
    }
    let target = Target {
        link: link.clone(),
        box_id: row.id,
        thread: Some(here.thread_id),
        project_dir: box_project_dir(&row).ok_or_else(|| failed("the box has no project folder"))?,
    };
    let decided = setup::of(&state.store, row.project_id).map_err(failed)?;
    let system = systems::of(&row);
    let left = systems::runnable(setup::steps(&decided).unwrap_or_default(), system).1;
    if let Some(text) = systems::told(system, left) {
        target.ask::<()>(state, BoxTask::Tell { thread: here.thread_id, text }).await?;
    }
    match setup::steps(&decided) {
        Some(steps) => {
            if !steps.is_empty() && !is_set_up(state, &row, &here, &setup::hash(steps)).await.map_err(failed)? {
                show(state, here.thread_id, SandboxStep::SettingUp);
                // Steps install system packages and fill shared caches: one thread's run at a time.
                let turn = state.sandboxes.preparing.turn(row.id, Part::Setup);
                let _turn = turn.lock().await;
                let owner = state.store.thread_get(here.thread_id).map_err(failed)?;
                let missing: Vec<String> = owner
                    .iter()
                    .flat_map(|thread| &thread.members)
                    .filter(|member| member.missing || !member.included)
                    .map(|member| member.path.clone())
                    .collect();
                let steps = &setup::without(systems::runnable(steps, system).0, &missing)[..];
                if let Some(failed_step) = run_setup(state, &target, &here.checkout_path, steps).await? {
                    let (text, problem) = setup::failure(&failed_step, steps);
                    state.orchestrator.sandbox_notice(here.thread_id, text, Some(problem));
                }
            }
        }
        // An agent that goes on with saved work has other things to read first.
        // Steps that work here would fail in the project's other sandboxes.
        None if here.saved.is_none() && systems::has_apt(system) => ask_for_setup(state, &target, &row, here.thread_id).await?,
        None => {}
    }
    state.store.sandbox_box_thread_update(row.id, here.thread_id, |here| here.data["set_up"] = true.into()).map_err(failed)?;
    if systems::is_standard(&row) {
        refresh(state, row.project_id, &row.service);
    }
    Ok(())
}

/// The members of a group that are not among `repos`.
pub(super) fn missing(project: &Project, repos: &Repos) -> Vec<String> {
    let there: HashSet<&str> = repos.each().into_iter().map(|(member, _)| member).collect();
    project.members.iter().filter(|member| !there.contains(member.path.as_str())).map(|member| member.path.clone()).collect()
}

pub(super) async fn run_setup(
    state: &AppState,
    target: &Target,
    checkout: &str,
    steps: &[SandboxSetupStep],
) -> Result<Option<FailedStep>, LinkError> {
    let task = BoxTask::Setup { checkout: checkout.into(), steps: steps.to_vec() };
    let failed: Option<FailedStep> = logged(target.box_id, "run the setup steps", target.ask(state, task)).await?;
    if let Some(step) = &failed {
        // What it printed is in the problem that the thread shows.
        tracing::warn!(target: "kybern::sandbox", box_id = %target.box_id, exit = step.exit, "a setup step failed");
    }
    Ok(failed)
}

/// Whether the checkout already has what the steps install: it is the project's own folder of a box these steps ran in
/// before, or of a copy of one, and needs the same packages.
async fn is_set_up(state: &AppState, row: &SandboxBoxRow, here: &BoxThreadRow, steps: &str) -> Result<bool> {
    if box_project_dir(row).as_deref() != Some(here.checkout_path.as_str()) || here.saved.is_some() {
        return Ok(false);
    }
    // It can have been replaced since, so the box itself says what it was copied with.
    let from = &row.data["prepared"];
    let known = [Some(row.id), row.prepared_id].into_iter().flatten().any(|id| from["id"] == id.to_string());
    if !known || from["setup_hash"] != steps {
        return Ok(false);
    }
    let Some(project) = state.store.project_get(row.project_id)? else { return Ok(false) };
    Ok(same_packages(&project, from, &starts_of(here)?).await)
}

/// Whether nothing in `starts` needs other packages than those installed for the commits in `from`.
pub(super) async fn same_packages(project: &Project, from: &serde_json::Value, starts: &BTreeMap<String, Start>) -> bool {
    for (member, start) in starts {
        let (repo, head) = match member.as_str() {
            "" => (Repo::new(&project.path), &from["head"]),
            path => (Repo::new(member_dir(Path::new(&project.path), path)), &from["heads"][path]),
        };
        let Some(head) = head.as_str() else { return false };
        if project_files::needs_other_packages(&repo, head, start).await {
            return false;
        }
    }
    true
}

/// What the row of a copied box keeps about the prepared one.
pub fn note_origin(state: &AppState, row: &SandboxBoxRow) -> Result<SandboxBoxRow> {
    let row = state.store.sandbox_box(row.id)?.context("the box is gone")?;
    let Some(id) = row.prepared_id else { return Ok(row) };
    let prepared = state.store.sandbox_prepared(Some((row.project_id, &row.service)))?.into_iter().find(|one| one.id == id);
    let Some(prepared) = prepared else { return Ok(row) };
    state.store.sandbox_box_update(row.id, |row| {
        row.data["prepared"] =
            serde_json::json!({ "id": id.to_string(), "setup_hash": prepared.setup_hash, "head": prepared.data["head"] });
        if !prepared.data["heads"].is_null() {
            row.data["prepared"]["heads"] = prepared.data["heads"].clone();
        }
        row.data["plugins"] = prepared.data["plugins"].clone();
        row.data["daemon"] = prepared.data["daemon"].clone();
    })
}

// ---- working the steps out ----

/// The project's first agent finds out what it needs. One is enough.
async fn ask_for_setup(state: &AppState, target: &Target, row: &SandboxBoxRow, thread: ThreadId) -> Result<(), LinkError> {
    let project = row.project_id;
    if let Some(asked) = setup::asked(&state.store, project).map_err(failed)?
        && asked != thread
        && state.store.thread_get(asked).map_err(failed)?.is_some_and(|thread| thread.status != ThreadStatus::Archived)
    {
        return Ok(());
    }
    if setup::of(&state.store, project).map_err(failed)?.state == SandboxSetupState::Proposed {
        return Ok(());
    }
    setup::ask(&state.store, project, thread).map_err(failed)?;
    let there = state.store.project_get(project).map_err(failed)?;
    let members: Vec<String> = there.iter().flat_map(|project| &project.members).map(|member| member.path.clone()).collect();
    let containers = there.as_ref().map_or_else(Vec::new, |project| setup::container_files(Path::new(&project.path), &members));
    let work_dir = super::work_dir(row).ok_or_else(|| failed("the box has no work folder"))?;
    target.ask(state, BoxTask::Tell { thread, text: setup::instruction(&work_dir, &containers, &members) }).await
}

/// A turn of the thread that works the steps out is over: show what it found, or let the next one try.
async fn take_proposal(state: &AppState, thread_id: ThreadId) -> Result<()> {
    let Some(thread) = state.store.thread_get(thread_id)?.filter(|thread| thread.sandbox.is_some()) else { return Ok(()) };
    let project_id = thread.project_id;
    if setup::asked(&state.store, project_id)? != Some(thread_id)
        || setup::of(&state.store, project_id)?.state != SandboxSetupState::Unknown
    {
        return Ok(());
    }
    let Some(project) = state.store.project_get(project_id)? else { return Ok(()) };
    let link = state.sandboxes.link(&state.store, thread_id, false).await.map_err(|problem| anyhow!(problem.detail.unwrap_or_default()))?;
    let (row, _) = state.store.sandbox_box_of(thread_id)?.context("the thread has no box")?;
    let target = Target { link, box_id: row.id, thread: Some(thread_id), project_dir: String::new() };
    let written: Option<String> = target.ask(state, BoxTask::Proposal {}).await.map_err(|error| anyhow!("{error}"))?;
    match written.map(|text| setup::read_proposal(&text)) {
        // Nothing would run, so there is nothing to approve.
        Some(Ok(steps)) if steps.is_empty() => {
            setup::decide(&state.store, project_id, SandboxSetupState::Approved, steps)?;
            state.sandboxes.preparing.changed(project_id);
        }
        Some(Ok(steps)) => {
            setup::set(
                &state.store,
                project_id,
                &SandboxSetup { state: SandboxSetupState::Proposed, steps: steps.clone(), decided_at: None },
            )?;
            // Asked where the person is: the topmost thread they started.
            let on = state.orchestrator.sandbox_card_thread(thread_id, None)?.unwrap_or(thread_id);
            state.orchestrator.sandbox_card_open(
                on,
                SANDBOX_SETUP_TOOL,
                setup::card(&project, steps),
                "Set up new sandboxes like this?",
            )?;
        }
        other => {
            if let Some(Err(problem)) = other {
                tracing::info!(target: "kybern::sandbox", %thread_id, problem, "an agent's setup steps can't be used");
            }
            setup::ask_nobody(&state.store, project_id)?;
        }
    }
    Ok(())
}

// ---- prepared boxes ----

/// Until the daemon stops: turn proposals into cards, and keep the prepared boxes as they should be.
pub async fn run(state: AppState) {
    let Some(mut changes) = lock(&state.sandboxes.preparing.unread).take() else { return };
    let mut events = state.events.subscribe();
    let mut every = tokio::time::interval(TIDY_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => return,
            _ = every.tick() => {
                // Another month can have begun.
                cost::look_again(&state.orchestrator);
                let state = state.clone();
                tokio::spawn(async move {
                    tidy(&state).await;
                    left::sweep(&state).await;
                });
            }
            Some(project) = changes.recv() => used_at(&state, Some(project)).iter().for_each(|(project, service)| refresh(&state, *project, service)),
            _ = state.sandboxes.preparing.sign_ins.notified() => used_at(&state, None).iter().for_each(|(project, service)| refresh(&state, *project, service)),
            event = events.recv() => match event {
                Ok(event) if matches!(event.payload, EventPayload::TurnCompleted { .. }) => {
                    let state = state.clone();
                    tokio::spawn(async move {
                        if let Err(error) = take_proposal(&state, event.thread_id).await {
                            tracing::warn!(target: "kybern::sandbox", thread_id = %event.thread_id, error = format!("{error:#}"), "could not read a project's setup steps");
                        }
                    });
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                _ => {}
            }
        }
    }
}

/// The services each project is used at, of one project or of all. A service without a sandbox of a project gets no
/// prepared box of it, and neither does one where the project only has sandboxes that are never copies.
fn used_at(state: &AppState, project: Option<ProjectId>) -> HashSet<(ProjectId, String)> {
    let boxes =
        state.store.sandbox_boxes().unwrap_or_default().into_iter().filter(systems::is_standard).map(|row| (row.project_id, row.service));
    let prepared = state.store.sandbox_prepared(None).unwrap_or_default().into_iter().map(|row| (row.project_id, row.service));
    boxes.chain(prepared).filter(|(of, _)| project.is_none_or(|project| project == *of)).collect()
}

/// Make the project's prepared box at this service, or make it again, when that is needed. Nobody waits for it.
pub fn refresh(state: &AppState, project: ProjectId, service: &str) {
    let (state, service) = (state.clone(), service.to_string());
    tokio::spawn(async move {
        let Some(_building) = Building::begin(&state, project, &service) else { return };
        tokio::select! {
            _ = state.shutdown.cancelled() => {}
            done = keep_fresh(&state, project, &service) => if let Err(error) = done {
                tracing::warn!(target: "kybern::sandbox", %project, error = format!("{error:#}"), "could not look after a prepared box");
            }
        }
    });
}

struct Building {
    state: AppState,
    key: (ProjectId, String),
}

impl Building {
    /// `None` while somebody else looks after the project's prepared box at this service.
    fn begin(state: &AppState, project: ProjectId, service: &str) -> Option<Self> {
        let key = (project, service.to_string());
        lock(&state.sandboxes.preparing.building).insert(key.clone()).then(|| Self { state: state.clone(), key })
    }
}

impl Drop for Building {
    fn drop(&mut self) {
        lock(&self.state.sandboxes.preparing.building).remove(&self.key);
        // It was made, replaced or removed, or nothing changed.
        self.state.sandboxes.list.changed();
    }
}

async fn keep_fresh(state: &AppState, project_id: ProjectId, service_id: &str) -> Result<()> {
    let Ok(service) = state.sandboxes.service(service_id) else { return Ok(()) };
    if state.store.project_get(project_id)?.is_none() {
        return forget(state, service.as_ref(), project_id).await;
    }
    let can = service.capabilities();
    if !can.copy || !can.sleep || !state.settings.get().sandboxes.enabled {
        return Ok(());
    }
    let mut again = 0;
    // The steps can change while one is made.
    loop {
        let Some(project) = state.store.project_get(project_id)? else { return forget(state, service.as_ref(), project_id).await };
        if !at_service::copied(state, service.as_ref(), project_id).await {
            // New sandboxes get the service's own sign-ins, which a copy never has: one would only cost money.
            return forget(state, service.as_ref(), project_id).await;
        }
        let decided = setup::of(&state.store, project_id)?;
        let rows = state.store.sandbox_prepared(Some((project_id, service_id)))?;
        let Some(steps) = setup::steps(&decided) else {
            // The user forgot the steps, and with them what was made from them.
            for old in &rows {
                remove(state, service.as_ref(), old).await?;
            }
            return Ok(());
        };
        let (hash, now) = (setup::hash(steps), state.sandboxes.now());
        let agents = agent_apps::wanted(&state.store, project_id, service_id)?;
        let fits = |row: &PreparedBoxRow| {
            row.state == PreparedState::Ready
                && row.setup_hash.as_deref() == Some(&hash)
                && row.built_at.is_some_and(|built| now - built < FRESH)
                && agents.is_subset(&agent_apps::list(&row.data["agents"]))
        };
        if let Some(good) = rows.iter().find(|row| fits(row)) {
            for old in rows.iter().filter(|row| row.id != good.id) {
                remove(state, service.as_ref(), old).await?;
            }
            return Ok(());
        }
        let failed_lately = |row: &PreparedBoxRow| {
            let wait = if row.data["passes"] == true { chrono::Duration::from_std(AGAIN).unwrap_or(RETRY) } else { RETRY };
            row.state == PreparedState::Failed && row.setup_hash.as_deref() == Some(&hash) && now - row.created_at < wait
        };
        if rows.iter().any(failed_lately) {
            return Ok(());
        }
        for old in rows {
            match old.state {
                // It is used until the new one is ready.
                PreparedState::Ready => drop(state.store.sandbox_prepared_update(old.id, |row| row.state = PreparedState::Stale)?),
                PreparedState::Stale => {}
                // What an earlier try left.
                PreparedState::Building | PreparedState::Failed => remove(state, service.as_ref(), &old).await?,
            }
        }
        after_skills(state, project_id, service_id).await;
        match make(state, service.as_ref(), &project, steps, hash).await? {
            Made::Ready | Made::Failed { passes: false } => {}
            Made::AtLimit => return Ok(()),
            Made::Failed { passes: true } if again < AGAIN_TRIES => {
                again += 1;
                tokio::time::sleep(AGAIN).await;
            }
            // The next sandbox of the project asks again.
            Made::Failed { passes: true } => return Ok(()),
        }
    }
}

/// Until no box of the project at the service still gets its large skills from this machine. The prepared box needs the
/// same ones: sent at the same time, they would take turns with what that box's agent waits for.
async fn after_skills(state: &AppState, project: ProjectId, service: &str) {
    let busy = || {
        let behind = lock(&state.sandboxes.preparing.behind).clone();
        !behind.is_empty()
            && state
                .store
                .sandbox_boxes()
                .unwrap_or_default()
                .iter()
                .any(|row| row.project_id == project && row.service == service && behind.contains(&row.id))
    };
    let _ = state.sandboxes.preparing.behind_done.subscribe().wait_for(|_| !busy()).await;
}

/// The project was removed from Kybern, or new sandboxes of it are no copies. Nothing of the user's is in a prepared box.
async fn forget(state: &AppState, service: &dyn SandboxService, project: ProjectId) -> Result<()> {
    for old in state.store.sandbox_prepared(Some((project, service.id())))? {
        remove(state, service, &old).await?;
    }
    Ok(())
}

/// The prepared boxes that are being made now, so that their running time counts as seen.
pub fn seen(state: &AppState) {
    let building = lock(&state.sandboxes.preparing.building).clone();
    if building.is_empty() {
        return;
    }
    for row in state.store.sandbox_prepared(None).unwrap_or_default() {
        if row.state == PreparedState::Building && building.contains(&(row.project_id, row.service.clone())) {
            cost::seen(state, row.id);
        }
    }
}

/// What came of making a prepared box.
enum Made {
    Ready,
    /// The monthly limit is reached: new sandboxes do without.
    AtLimit,
    /// Kept on its row. `passes`: only for a while, such as a lost connection; not a setup step that failed.
    Failed {
        passes: bool,
    },
}

/// Make one, unless the monthly limit is reached. Only trouble with the store is an error.
async fn make(state: &AppState, service: &dyn SandboxService, project: &Project, steps: &[SandboxSetupStep], hash: String) -> Result<Made> {
    let id = Uuid::now_v7();
    let price = cost::price(state, service, None).await;
    if state.settings.get().sandboxes.monthly_limit.is_some() {
        shared::refresh(state).await;
    }
    // What people see in the service's own list: what it is for, and for which project.
    let naming = state.sandboxes.naming();
    let row = PreparedBoxRow {
        id,
        service: service.id().into(),
        project_id: project.id,
        service_box_id: None,
        name: names::for_template(&state.store, &project.name)?,
        state: PreparedState::Building,
        setup_hash: Some(hash),
        daemon_version: Some(env!("CARGO_PKG_VERSION").into()),
        problem: None,
        created_at: state.sandboxes.now(),
        built_at: None,
        deleted_at: None,
        data: serde_json::json!({}),
    };
    let admitted = cost::admit_prepared(&state.orchestrator, row, price.as_ref());
    drop(naming);
    let Some(row) = admitted? else { return Ok(Made::AtLimit) };
    state.sandboxes.list.changed();
    let made = build(state, service, project, steps, &row).await;
    if let Err(error) = made {
        let (detail, passes) = (format!("{error:#}"), passes(&error));
        tracing::warn!(target: "kybern::sandbox", prepared = %id, detail, passes, "a prepared box could not be made");
        let hint = if passes {
            "Kybern tries again in a few minutes. Until then, each one installs everything itself."
        } else {
            "Check the setup steps. Until then, each one installs everything itself."
        };
        let problem = Problem::new(ProblemKind::Internal, super::told_by_a_service(&detail))
            .with_subject("sandbox_setup")
            .with_copy("New sandboxes can't start prepared yet", hint);
        let row = state.store.sandbox_prepared_update(id, |row| {
            (row.state, row.problem) = (PreparedState::Failed, Some(problem));
            row.data["passes"] = passes.into();
        })?;
        // The row stays to say what was wrong.
        delete_at_service(state, service, &row).await?;
        state.store.sandbox_prepared_update(id, |row| row.service_box_id = None)?;
        return Ok(Made::Failed { passes });
    }
    // It sleeps now.
    cost::stopped(state, id);
    let built = state.sandboxes.now();
    state.store.sandbox_prepared_update(id, |row| (row.state, row.built_at) = (PreparedState::Ready, Some(built)))?;
    Ok(Made::Ready)
}

async fn build(
    state: &AppState,
    service: &dyn SandboxService,
    project: &Project,
    steps: &[SandboxSetupStep],
    row: &PreparedBoxRow,
) -> Result<()> {
    let mut spec = BoxSpec {
        id: row.id,
        name: row.name.clone(),
        labels: Default::default(),
        size: None,
        // Only this one is kept ready: each costs money while it waits.
        system: SandboxSystem::Standard,
        // It is copied for threads of any agent and any user of the project, so it never has a sign-in.
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    };
    let began = state.sandboxes.now();
    let mut tried = 0;
    let info = loop {
        match logged(row.id, "create", service.create(&spec)).await {
            // Another box at the service, of another machine or not Kybern's, has the name.
            Err(error) if error.kind == ServiceErrorKind::NameTaken && tried < NUMBERS => {
                let name = {
                    let _naming = state.sandboxes.naming();
                    let name = names::next_template(&state.store, &spec.name)?;
                    state.store.sandbox_prepared_update(row.id, |row| row.name = name.clone())?;
                    name
                };
                spec.name = name;
                tried += 1;
            }
            made => break made?,
        }
    };
    let account = left::account(state, &row.service);
    state.store.sandbox_prepared_update(row.id, |row| {
        row.service_box_id = Some(info.id.clone());
        row.data["size"] = info.size.clone().into();
        row.data["account"] = account.into();
    })?;
    let counted = cost::Counted { id: row.id, service: &row.service, project: row.project_id, size: info.size.clone() };
    cost::runs(state, counted, Some(began))?;
    let info = logged(row.id, "wake", service.wake(&info.id)).await?;
    if service.capabilities().keep_awake.is_some() {
        service.keep_awake(&info.id, FILLING).await?;
    }
    let told = |problem: Box<Problem>| anyhow!(problem.detail.or(problem.title).unwrap_or_default());
    let daemon = install(state, service, (row.id, &info, SandboxSystem::Standard), None, || {}).await.map_err(told)?;
    let agents = agent_apps::wanted(&state.store, project.id, &row.service)?;
    let project_dir = project_dir(project);
    let mut info = info;
    let mut lost = 0;
    // What was there before a connection ended stays: the next one goes on from it.
    let repos = Repos::of_project(project);
    let mut folders: Vec<String> = repos.each().into_iter().map(|(member, _)| project_files::inside(&project_dir, member)).collect();
    if !folders.contains(&project_dir) {
        folders.push(project_dir.clone());
    }
    let (marks, heads, failed_step) = loop {
        match fill_prepared(state, service, project, steps, row, &info, &agents).await {
            Err(error) if error.downcast_ref::<Lost>().is_some() && lost < RECONNECTS => {
                lost += 1;
                tracing::info!(target: "kybern::sandbox", prepared = %row.id, %error, "the connection to a prepared box ended; going on with a new one");
                // It can have fallen asleep meanwhile.
                info = logged(row.id, "wake", service.wake(&info.id)).await?;
            }
            filled => break filled?,
        }
    };
    if let Some(step) = failed_step {
        bail!(setup::failure(&step, steps).1.detail.unwrap_or_default());
    }
    let cleaned = service.run(&info.id, &install::clean_command(&info.work_dir, row.id, &folders)).await?;
    ensure!(cleaned.status == 0, "the box could not be cleaned: {}", install::tail(&cleaned.stderr));
    let checked = service.run(&info.id, &install::check_command(&info.work_dir, row.id, &folders)).await?;
    install::check_result(&checked).map_err(anyhow::Error::msg)?;
    service.sleep(&info.id).await?;
    state.store.sandbox_prepared_update(row.id, |row| {
        (row.data["plugins"], row.data["daemon"]) = (marks.into(), daemon.into());
        match heads.get("") {
            Some(head) => row.data["head"] = head.clone().into(),
            None => row.data["heads"] = serde_json::json!(heads),
        }
        row.data["agents"] = serde_json::json!(agents);
    })?;
    Ok(())
}

/// A connection to a box that ended, or a service that couldn't be reached for a moment: a new try can go on.
#[derive(Debug)]
struct Lost(String);

impl std::fmt::Display for Lost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Lost {}

/// Whether making a prepared box failed for a while only, so that it is tried again soon.
fn passes(error: &anyhow::Error) -> bool {
    error.downcast_ref::<Lost>().is_some() || error.downcast_ref::<ServiceError>().is_some_and(|error| error.kind.passes())
}

/// Connect to the box being made and fill it: the project, the skills, the agents, the plugins and the setup steps. Each
/// part looks at what is there already, so after a lost connection it is called again.
async fn fill_prepared(
    state: &AppState,
    service: &dyn SandboxService,
    project: &Project,
    steps: &[SandboxSetupStep],
    row: &PreparedBoxRow,
    info: &BoxInfo,
    agents: &std::collections::BTreeSet<ProviderKind>,
) -> Result<(String, BTreeMap<String, String>, Option<FailedStep>)> {
    let lost = |error: String| anyhow::Error::new(Lost(error));
    let started = logged(row.id, "start Kybern's program", service.run(&info.id, &box_mode::start_command(&info.work_dir, row.id))).await?;
    let started = box_mode::read_started(&started).map_err(anyhow::Error::msg)?;
    ensure!(started.identity != state.environment_id, "the box daemon has the identity of this machine");
    let private = service.open_link(&info.id, started.port).await?;
    let timing = state.sandboxes.timing();
    let connecting = logged(row.id, "connect", Link::connect(&private, &started.token, &timing));
    let (link, mut inbox) = connecting.await.map_err(lost)?;
    let project_dir = project_dir(project);
    let target = Target { link: link.clone(), box_id: row.id, thread: None, project_dir: project_dir.clone() };
    let filled = async {
        // As it is committed: nothing of the user's work in progress, which can hold anything.
        let repos = Repos::of_project(project);
        logged(row.id, "copy the project", project_files::give_projects(state, &target, &repos)).await?;
        // Later boxes are copies of this one, so it waits for every skill.
        let turn = tokio::sync::Mutex::new(());
        if let Some(behind) = logged(row.id, "copy the skills", project_files::give_skills(state, &target, &turn, &|_, _| {})).await? {
            logged(row.id, "copy the large skills", behind.bring(state, &target, &turn)).await?;
        }
        for agent in agents {
            logged(row.id, "find the agent", agent_apps::give(state, &target, *agent)).await?;
        }
        let plugins = project_files::plugins(state).await;
        let marks = digest(&plugins);
        let mut heads = BTreeMap::new();
        for (member, repo) in repos.each() {
            if let Some(head) = repo.head().await {
                heads.insert(member.to_string(), head);
            }
        }
        project_files::give_loose_files(state, &target, project, &project_dir, None).await?;
        logged(row.id, "install the plugins", project_files::give_plugins(state, &target, plugins)).await?;
        let failed_step = run_setup(state, &target, &project_dir, &setup::without(steps, &missing(project, &repos))).await?;
        Ok::<_, LinkError>((marks, heads, failed_step))
    };
    // The service is asked again before the last lease ends, however long the copy takes.
    let held = async {
        if service.capabilities().keep_awake.is_none() {
            return std::future::pending().await;
        }
        loop {
            tokio::time::sleep(RENEW_EVERY).await;
            if let Err(error) = service.keep_awake(&info.id, FILLING).await {
                tracing::info!(target: "kybern::sandbox", prepared = %row.id, %error, "could not keep a prepared box awake");
            }
        }
    };
    // Nothing the box asks for is answered.
    let filled = tokio::select! {
        filled = filled => filled,
        _ = async { while inbox.recv().await.is_some() {} } => Err(LinkError::Lost("the connection to the box ended".into())),
        never = held => never,
    };
    link.close();
    match filled {
        Ok(filled) => Ok(filled),
        Err(LinkError::Lost(reason)) => Err(lost(reason)),
        Err(LinkError::Refused(error)) => Err(anyhow!(error.message)),
    }
}

/// Delete a prepared box and forget it, when nothing is being copied.
async fn remove(state: &AppState, service: &dyn SandboxService, row: &PreparedBoxRow) -> Result<()> {
    left::service_of(state, &row.service, &row.data).map_err(|problem| anyhow!(problem.detail.unwrap_or_default()))?;
    let _alone = state.sandboxes.preparing.copying.write().await;
    delete_at_service(state, service, row).await?;
    let deleted = state.store.sandbox_prepared_update(row.id, |row| row.deleted_at = Some(chrono::Utc::now())).map(drop);
    state.sandboxes.list.changed();
    deleted
}

/// `sandboxes.prepared.delete`. The next new sandbox of the project has another one made.
pub async fn delete(state: &AppState, params: SandboxesPreparedDeleteParams) -> Result<Empty, RpcError> {
    let row = state.store.sandbox_prepared_by_id(params.box_id).map_err(RpcError::internal)?;
    let Some(row) = row.filter(|row| row.deleted_at.is_none()) else { return Ok(Empty {}) };
    let _alone = Building::begin(state, row.project_id, &row.service).ok_or_else(|| {
        let problem = Problem::new(ProblemKind::Conflict, "the prepared box is being made")
            .with_subject(sandbox_subjects::BOX_UNAVAILABLE)
            .with_copy("This sandbox is still being set up", "Delete it when that is done.");
        super::refusal(&problem)
    })?;
    let service = left::service_of(state, &row.service, &row.data).map_err(|problem| super::refusal(&problem))?;
    if let Err(error) = remove(state, service.as_ref(), &row).await {
        let problem = Problem::new(ProblemKind::Offline, format!("{error:#}"))
            .with_subject(sandbox_subjects::UNREACHABLE)
            .with_copy(format!("{} didn't delete this sandbox", services::name(&row.service)), "Try again in a moment.");
        return Err(super::refusal(&problem));
    }
    Ok(Empty {})
}

async fn delete_at_service(state: &AppState, service: &dyn SandboxService, row: &PreparedBoxRow) -> Result<()> {
    let there = match &row.service_box_id {
        Some(id) => Some(service.state(id).await?),
        // Kybern can have stopped before the service said what it made.
        None if row.state == PreparedState::Building || row.problem.is_none() => left_at_service(service, row.id).await?,
        None => None,
    };
    let ran = there.as_ref().is_some_and(|info| matches!(info.state, SandboxBoxState::Awake | SandboxBoxState::Starting));
    if let Some(info) = there {
        service.delete(&info.id).await?;
    }
    // Nothing is open for one that slept since it was made. One whose making was cut short ran until now, or stopped unseen.
    if ran {
        cost::stopped(state, row.id)
    } else {
        cost::found_stopped(state, row.id)
    }
    Ok(())
}

/// The box a service made for this id, when its answer never arrived.
pub async fn left_at_service(service: &dyn SandboxService, id: Uuid) -> Result<Option<BoxInfo>, ServiceError> {
    Ok(service.list().await?.into_iter().find(|info| info.kybern_id == Some(id)))
}

/// Remove what nobody needs any more: prepared boxes of projects that are gone, and ones whose making was cut short.
async fn tidy(state: &AppState) {
    for row in state.store.sandbox_prepared(None).unwrap_or_default() {
        let busy = lock(&state.sandboxes.preparing.building).contains(&(row.project_id, row.service.clone()));
        let gone = matches!(state.store.project_get(row.project_id), Ok(None));
        let left = row.state == PreparedState::Building || (row.state == PreparedState::Failed && row.service_box_id.is_some());
        if busy || !(gone || left) {
            continue;
        }
        let Ok(service) = state.sandboxes.service(&row.service) else { continue };
        if let Err(error) = remove(state, service.as_ref(), &row).await {
            tracing::warn!(target: "kybern::sandbox", prepared = %row.id, error = format!("{error:#}"), "could not remove a prepared box");
        }
    }
    let copies = state.paths.root.join("sandboxes").join("copies");
    let _ = tokio::task::spawn_blocking(move || {
        let week = Duration::from_secs(7 * 24 * 60 * 60);
        for file in std::fs::read_dir(copies).into_iter().flatten().flatten() {
            if file.metadata().and_then(|meta| meta.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age > week)) {
                let _ = std::fs::remove_file(file.path());
            }
        }
    })
    .await;
}
