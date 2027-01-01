//! Sandboxes that a person has made before a thread needs them (`sandboxes.create`).
//!
//! Such a box is an ordinary one whose row says so in its `data` ([`Mark`]). Its worker makes it, then [`fill`] copies
//! what every thread of the project needs and runs the project's setup, and it sleeps. New threads of the project join it
//! by default ([`join_by_default`]), and so do agents of others ([`to_join`]). The first one works in the project's own
//! folder, where everything is set up. From then on the box is kept and goes like any other.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;

use anyhow::{Context as _, Result};
use chrono::{DateTime, Utc};
use kybern_git::work_snapshot;
use kybern_protocol::methods::{Empty, ThreadsCreateParams};
use kybern_protocol::*;
use kybern_store::{PreparedBoxRow, SandboxBoxRow, Store};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::fill::Start;
use super::life::{Alone, Event};
use super::link::{Link, LinkError};
use super::prepare::{self, Part};
use super::project_files::{self, Target, failed as local};
use super::save::Repos;
use super::stages::logged;
use super::{agent_apps, box_project_dir, cost, left, names, phone_host, project, refusal, services, setup, systems};
use crate::orchestrator::Orchestrator;
use crate::state::AppState;

/// Where [`Mark`] is in `SandboxBoxRow::data`.
const AHEAD: &str = "ahead";

/// What a box that was made ahead of time is marked with, for as long as it exists.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Mark {
    stage: SandboxAheadStage,
    since: DateTime<Utc>,
    #[serde(default)]
    step: Option<SandboxStep>,
    #[serde(default)]
    progress: Option<SandboxProgress>,
    #[serde(default)]
    problem: Option<Problem>,
    /// The size a box gets there when nobody names one.
    #[serde(default)]
    usual_size: Option<String>,
    /// The commits the project's folder in the box has checked out, by member path.
    #[serde(default)]
    heads: Option<BTreeMap<String, String>>,
}

impl Mark {
    fn new(now: DateTime<Utc>) -> Self {
        Self { stage: SandboxAheadStage::Making, since: now, step: None, progress: None, problem: None, usual_size: None, heads: None }
    }

    fn of(row: &SandboxBoxRow) -> Option<Self> {
        serde_json::from_value(row.data.get(AHEAD)?.clone()).ok()
    }

    fn enter(&mut self, stage: SandboxAheadStage, problem: Option<Problem>, now: DateTime<Utc>) {
        (self.stage, self.since, self.problem, self.step, self.progress) = (stage, now, problem, None, None);
    }
}

/// Whether the box was made before a thread needed it.
pub fn is_ahead(row: &SandboxBoxRow) -> bool {
    Mark::of(row).is_some()
}

/// Mark a box without a thread as one that is made from now on.
pub(super) fn mark(row: &mut SandboxBoxRow, now: DateTime<Utc>) {
    row.data[AHEAD] = json!(Mark::new(now));
}

pub(super) fn stage(row: &SandboxBoxRow) -> Option<SandboxAheadStage> {
    Mark::of(row).map(|mark| mark.stage)
}

pub(super) fn problem(row: &SandboxBoxRow) -> Option<Problem> {
    Mark::of(row)?.problem
}

pub(super) fn making_since(row: &SandboxBoxRow) -> Option<DateTime<Utc>> {
    Mark::of(row).filter(|mark| mark.stage == SandboxAheadStage::Making).map(|mark| mark.since)
}

/// Whether it still has to be made or filled.
pub fn is_making(store: &Store, box_id: Uuid) -> bool {
    let row = store.sandbox_box(box_id).ok().flatten().filter(|row| row.deleted_at.is_none() && row.closing_at.is_none());
    row.as_ref().and_then(Mark::of).is_some_and(|mark| mark.stage == SandboxAheadStage::Making)
}

/// What the life of a box has to know while no thread was in it.
pub fn alone(store: &Store, row: &SandboxBoxRow) -> Result<Option<Alone>> {
    let Some(mark) = Mark::of(row) else { return Ok(None) };
    let alone = Alone { since: mark.since, making: mark.stage == SandboxAheadStage::Making, over: false };
    Ok((!store.sandbox_box_was_used(row.id)?).then_some(alone))
}

/// How many at `service` no thread is in, on this machine.
pub fn unused_at(store: &Store, service: &str) -> Result<u32> {
    let mut unused = 0;
    for row in store.sandbox_boxes()?.iter().filter(|row| row.service == service && is_ahead(row)) {
        unused += u32::from(store.sandbox_box_threads(row.id)?.is_empty());
    }
    Ok(unused)
}

/// The box as clients see it, if it was made ahead of time.
pub(crate) fn view(store: &Store, row: &SandboxBoxRow) -> Result<Option<SandboxAhead>> {
    let Some(mark) = Mark::of(row) else { return Ok(None) };
    let threads = store.sandbox_box_threads(row.id)?.len() as u32;
    let stage = match mark.stage {
        _ if row.deleted_at.is_some() => SandboxAheadStage::Deleted,
        // Its threads got the rest themselves, and say what is wrong.
        SandboxAheadStage::Failed if threads > 0 && row.service_box_id.is_some() => SandboxAheadStage::Ready,
        stage => stage,
    };
    Ok(Some(SandboxAhead {
        box_id: row.id,
        project_id: row.project_id,
        service: row.service.clone(),
        name: names::shown(&row.name).unwrap_or_default(),
        size: row.size.clone(),
        system: systems::of(row).unusual(),
        state: row.state,
        stage,
        step: mark.step.filter(|_| stage == SandboxAheadStage::Making),
        progress: mark.progress.filter(|_| stage == SandboxAheadStage::Making),
        problem: mark.problem.filter(|_| stage == SandboxAheadStage::Failed),
        since: mark.since,
        deleting: row.closing_at.is_some() && row.deleted_at.is_none(),
        threads,
    }))
}

// ---- what is noted ----

/// Tell clients how the box is now, if it was made ahead of time.
pub fn changed(orchestrator: &Orchestrator, box_id: Uuid) {
    let store = orchestrator.store();
    match store.sandbox_box(box_id).and_then(|row| row.map_or(Ok(None), |row| view(store, &row))) {
        Ok(Some(one)) => {
            // Progress isn't in the list.
            if one.progress.is_none() {
                orchestrator.sandboxes().list.changed();
            }
            drop(orchestrator.sandboxes().ahead.send(one));
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not tell how a sandbox is"),
    }
}

/// Change the mark of a box that has one, and say so.
fn note(orchestrator: &Orchestrator, box_id: Uuid, change: impl FnOnce(&mut Mark)) {
    let store = orchestrator.store();
    if !matches!(store.sandbox_box(box_id), Ok(Some(row)) if is_ahead(&row)) {
        return;
    }
    let mut differs = false;
    let noted = store.sandbox_box_update(box_id, |row| {
        let Some(mut mark) = Mark::of(row) else { return };
        let before = mark.clone();
        change(&mut mark);
        differs = mark != before;
        row.data[AHEAD] = json!(mark);
    });
    match noted {
        Ok(_) if differs => changed(orchestrator, box_id),
        Ok(_) => {}
        Err(error) => tracing::error!(target: "kybern::sandbox", %box_id, %error, "could not note how far a sandbox is"),
    }
}

/// What it waits for now, while it is made.
pub fn step(orchestrator: &Orchestrator, box_id: Uuid, step: SandboxStep) {
    note(orchestrator, box_id, |mark| {
        if mark.stage == SandboxAheadStage::Making && mark.step != Some(step) {
            (mark.step, mark.progress) = (Some(step), None);
        }
    });
}

/// It can't be made as it is now. One that is ready already stays so.
pub fn failed(orchestrator: &Orchestrator, box_id: Uuid, problem: &Problem) {
    let now = orchestrator.sandboxes().now();
    note(orchestrator, box_id, |mark| {
        if mark.stage == SandboxAheadStage::Making {
            mark.enter(SandboxAheadStage::Failed, Some(for_person(problem)), now);
        }
    });
}

/// It is made, or started, again.
pub(super) fn makes(orchestrator: &Orchestrator, box_id: Uuid) {
    let now = orchestrator.sandboxes().now();
    note(orchestrator, box_id, |mark| mark.enter(SandboxAheadStage::Making, None, now));
}

/// It can't go on, however far it is.
pub(super) fn stops(orchestrator: &Orchestrator, box_id: Uuid, problem: Problem) {
    let now = orchestrator.sandboxes().now();
    note(orchestrator, box_id, |mark| mark.enter(SandboxAheadStage::Failed, Some(problem), now));
}

/// A problem without what only a thread can do: nobody wrote a message, and nothing can run here instead.
fn for_person(problem: &Problem) -> Problem {
    let mut problem = match problem.title {
        Some(_) => problem.clone(),
        None => super::not_ready(problem.detail.clone().unwrap_or_default()),
    };
    problem.hint = problem.hint.map(|hint| {
        let hint = hint.replace("Kybern keeps trying, and your messages are kept.", "Try again in a few minutes.");
        hint.replace("Try again; your messages are kept.", "Try again.")
    });
    let of_a_thread = |action: &ProblemAction| action.id == SANDBOX_RETRY_ACTION || action.id == SANDBOX_RUN_HERE_ACTION;
    problem.action = problem.action.filter(|action| !of_a_thread(action));
    problem.secondary = problem.secondary.filter(|action| !of_a_thread(action));
    problem
}

/// Nothing was made. At the monthly limit nobody is asked about a box that no thread waits for.
pub fn at_limit(orchestrator: &Orchestrator, box_id: Uuid) {
    match cost::status_now(orchestrator) {
        Ok(Some(status)) if status.reached => failed(orchestrator, box_id, &limit_reached(&status)),
        // A question about env files, which a thread in it asked.
        Ok(_) => {}
        Err(error) => tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not read the monthly limit"),
    }
}

/// It should go, and its service doesn't let it.
pub fn not_deleted(orchestrator: &Orchestrator, box_id: Uuid, problem: Option<&Problem>) {
    let now = orchestrator.sandboxes().now();
    let detail = problem.and_then(|problem| problem.detail.clone()).unwrap_or_default();
    let problem = Problem::new(ProblemKind::Offline, detail)
        .with_subject(sandbox_subjects::BOX_UNAVAILABLE)
        .with_copy("This sandbox can't be deleted right now", "Kybern keeps trying. Until then it can still cost money.");
    note(orchestrator, box_id, |mark| mark.enter(SandboxAheadStage::Failed, Some(problem), now));
}

/// The running time of boxes that are made now counts as seen: nothing in them says that they run.
pub fn seen(state: &AppState) {
    for row in state.store.sandbox_boxes().unwrap_or_default() {
        if row.state == SandboxBoxState::Awake && is_making(&state.store, row.id) {
            cost::seen(state, row.id);
        }
    }
}

// ---- filling it ----

/// Fill the box behind this connection, if that is still to be done. Its threads wait for the future that comes back, from
/// now on.
pub fn begin(state: &AppState, box_id: Uuid, link: &Arc<Link>) -> Option<impl Future<Output = ()> + Send + 'static> {
    if !is_making(&state.store, box_id) {
        return None;
    }
    let turn = state.sandboxes.preparing.turn(box_id, Part::Ahead);
    let now = turn.clone().try_lock_owned().ok();
    let (state, link) = (state.clone(), link.clone());
    Some(async move {
        // An earlier one is about to end: it failed, and somebody tries again.
        let _turn = match now {
            Some(turn) => turn,
            None => turn.lock_owned().await,
        };
        if is_making(&state.store, box_id) {
            fill(&state, box_id, &link).await;
        }
    })
}

async fn fill(state: &AppState, box_id: Uuid, link: &Arc<Link>) {
    let mut lost = 0;
    let failure = loop {
        match fill_once(state, box_id, link).await {
            Ok(failure) => break failure,
            Err(LinkError::Refused(error)) => {
                tracing::warn!(target: "kybern::sandbox", %box_id, error = error.message, "a sandbox could not be filled ahead of time");
                break Some(error.problem().unwrap_or_else(|| super::not_ready(error.message)));
            }
            Err(LinkError::Lost(reason)) => {
                lost += 1;
                tracing::info!(target: "kybern::sandbox", %box_id, reason, lost, "filling a sandbox was interrupted");
                if lost > prepare::RECONNECTS {
                    break Some(super::unreachable(reason));
                }
                // With a new connection it goes on from what is there.
                if !link.is_open() {
                    return;
                }
                tokio::time::sleep(super::worker::backoff(state, lost)).await;
            }
        }
    };
    match &failure {
        Some(problem) => failed(&state.orchestrator, box_id, problem),
        None => {
            let now = state.sandboxes.now();
            note(&state.orchestrator, box_id, |mark| mark.enter(SandboxAheadStage::Ready, None, now));
        }
    }
    // One with a phone was made to use that now, and somebody may already: it rests like any other, when nobody does.
    let has_phone = state.store.sandbox_box(box_id).is_ok_and(|row| row.is_some_and(|row| systems::of(&row).phone().is_some()));
    if !(has_phone && failure.is_none()) && state.store.sandbox_box_threads(box_id).is_ok_and(|there| there.is_empty()) {
        state.sandboxes.tell(box_id, Event::SleepNow);
    }
    if failure.is_none()
        && let Ok(Some(row)) = state.store.sandbox_box(box_id)
        && systems::is_standard(&row)
    {
        prepare::refresh(state, row.project_id, &row.service);
    }
}

/// Every thread that joined already waits for this, and shows the same.
fn show(state: &AppState, box_id: Uuid, now: SandboxStep) {
    step(&state.orchestrator, box_id, now);
    for place in state.store.sandbox_box_threads(box_id).unwrap_or_default() {
        prepare::show(state, place.thread_id, now);
    }
}

/// Each part looks at what is there already, so it can be called again. `Some`: a setup step failed.
async fn fill_once(state: &AppState, box_id: Uuid, link: &Arc<Link>) -> Result<Option<Problem>, LinkError> {
    let row = state.store.sandbox_box(box_id).map_err(local)?.ok_or_else(|| local("the box is gone"))?;
    if phone_host::is(&row) {
        return phone_host::fill(state, &row, link).await;
    }
    let project =
        state.store.project_get(row.project_id).map_err(local)?.ok_or_else(|| local("the project isn't on this machine any more"))?;
    if !row.data[PHONE_FOR].is_null() {
        return Ok(None);
    }
    let project_dir = box_project_dir(&row).ok_or_else(|| local("the box has no project folder"))?;
    let target = Target { link: link.clone(), box_id, thread: None, project_dir: project_dir.clone() };
    let repos = Repos::of_project(&project);
    let preparing = &state.sandboxes.preparing;

    show(state, box_id, SandboxStep::CopyingProject);
    let heads = match Mark::of(&row).and_then(|mark| mark.heads) {
        Some(heads) => heads,
        None => {
            // Before the copy, which then has them.
            let mut heads = BTreeMap::new();
            for (member, repo) in repos.each() {
                heads.extend(repo.head().await.map(|head| (member.to_string(), head)));
            }
            note(&state.orchestrator, box_id, |mark| mark.heads = Some(heads.clone()));
            heads
        }
    };
    let common = {
        let turn = preparing.turn(box_id, Part::Project);
        let _turn = turn.lock().await;
        logged(box_id, "copy the project", project_files::give_projects(state, &target, &repos)).await?
    };

    show(state, box_id, SandboxStep::CopyingSkills);
    let turn = preparing.turn(box_id, Part::Skills);
    let progress = |done, total| {
        note(&state.orchestrator, box_id, |mark| mark.progress = Some(SandboxProgress { done, total }));
        prepare::show_progress(state, box_id, SandboxStep::CopyingSkills, done, total);
    };
    if let Some(behind) = logged(box_id, "copy the skills", project_files::give_skills(state, &target, &turn, &progress)).await? {
        // Nobody waits for the small ones alone.
        logged(box_id, "copy the large skills", behind.bring(state, &target, &turn)).await?;
    }

    show(state, box_id, SandboxStep::InstallingAgent);
    {
        let turn = preparing.turn(box_id, Part::Agents);
        let _turn = turn.lock().await;
        for agent in agents(state, &row).map_err(local)? {
            match logged(box_id, "find the agent", agent_apps::give(state, &target, agent)).await {
                // The first thread with this agent tries again, and says what is wrong.
                Err(LinkError::Refused(error)) => {
                    tracing::info!(target: "kybern::sandbox", %box_id, %agent, error = error.message, "an agent could not be installed ahead of time");
                }
                given => drop(given?),
            }
        }
    }
    {
        let turn = preparing.turn(box_id, Part::Plugins);
        let _turn = turn.lock().await;
        let plugins = project_files::plugins(state).await;
        let marks = prepare::digest(&plugins);
        logged(box_id, "install the plugins", project_files::give_plugins(state, &target, plugins)).await?;
        state.store.sandbox_box_update(box_id, |row| row.data["plugins"] = marks.into()).map_err(local)?;
    }

    project_files::give_loose_files(state, &target, &project, &project_dir, None).await?;
    let allowed = project::env_files(&state.store, project.id, &row.service).map_err(local)?.unwrap_or_default();
    project_files::give_env_files(state, &target, &project, &repos, &project_dir, &allowed).await?;

    // Without steps that somebody decided on, the first agent works them out.
    let decided = setup::of(&state.store, project.id).map_err(local)?;
    let Some(steps) = setup::steps(&decided) else { return Ok(None) };
    let hash = setup::hash(steps);
    let (steps, left) = systems::runnable(steps, systems::of(&row));
    // A copy of a prepared box that has all this needs ([`fits`]).
    if row.prepared_id.is_some_and(|id| row.data["prepared"]["id"] == id.to_string()) && row.data["prepared"]["setup_hash"] == hash {
        return Ok(None);
    }
    show(state, box_id, SandboxStep::SettingUp);
    let turn = preparing.turn(box_id, Part::Setup);
    let _turn = turn.lock().await;
    let steps = setup::without(steps, &prepare::missing(&project, &repos));
    if let Some(step) = prepare::run_setup(state, &target, &project_dir, &steps).await? {
        let mut problem = setup::failure(&step, &steps).1;
        problem.hint = Some("Change the project's setup steps, or try again.".into());
        return Ok(Some(problem));
    }
    if !left.is_empty() {
        // The first thread's agent does the rest in the system's own way.
        return Ok(None);
    }
    // What it was given, as for a copy of a prepared box: a thread that needs the same packages installs nothing.
    let mut given = BTreeMap::new();
    for (member, repo) in repos.each() {
        let common = common.get(member).cloned().unwrap_or_default();
        if let Some(head) = heads.get(member)
            && has(repo, head, &common).await
        {
            given.insert(member.to_string(), head.clone());
        }
    }
    let mut from = json!({ "id": box_id.to_string(), "setup_hash": hash });
    match given.get("") {
        Some(head) => from["head"] = head.clone().into(),
        None => from["heads"] = json!(given),
    }
    state.store.sandbox_box_update(box_id, |row| row.data["prepared"] = from).map_err(local)?;
    Ok(None)
}

/// Whether the box has `head`, when it has the commits in `common`, none of which reaches another one.
async fn has(repo: &kybern_git::Repo, head: &str, common: &[String]) -> bool {
    let mut both = common.to_vec();
    both.push(head.to_string());
    let sorted = |mut commits: Vec<String>| {
        commits.sort();
        commits.dedup();
        commits
    };
    work_snapshot::common_commits(repo, &both).await.is_ok_and(|reached| sorted(reached) == sorted(common.to_vec()))
}

/// The agents that go into it now: those the project's sandboxes needed before, and the one new threads start with.
fn agents(state: &AppState, row: &SandboxBoxRow) -> Result<std::collections::BTreeSet<ProviderKind>> {
    let mut agents = agent_apps::wanted(&state.store, row.project_id, &row.service)?;
    let usual = state.settings.get().default_provider;
    if SANDBOX_AGENTS.contains(&usual) {
        agents.insert(usual);
    }
    Ok(agents)
}

/// Whether a copy of the prepared box needs no setup steps: these ran in it, for the same packages. One where nobody
/// decided about the steps yet needs none either.
pub(super) async fn fits(state: &AppState, row: &SandboxBoxRow, prepared: &PreparedBoxRow) -> Result<bool> {
    let decided = setup::of(&state.store, row.project_id)?;
    let Some(steps) = setup::steps(&decided) else { return Ok(true) };
    let project = state.store.project_get(row.project_id)?.context("the project isn't on this machine any more")?;
    let mut starts = BTreeMap::new();
    for (member, repo) in Repos::of_project(&project).each() {
        let Some(head) = repo.head().await else { return Ok(false) };
        starts.insert(member.to_string(), Start::Commit(head));
    }
    Ok(prepared.setup_hash.as_deref() == Some(&setup::hash(steps)) && prepare::same_packages(&project, &prepared.data, &starts).await)
}

// ---- which one a thread joins ----

/// The sandbox made ahead that a new thread of the project gets when nothing speaks for another one: the one used last of
/// those that are ready or being made, have room on their disk and a sign-in for `agent`. A size keeps it out of the ones
/// that have another. Only one with this `system` counts, and none named is the standard one.
pub async fn to_join(
    orchestrator: &Orchestrator,
    project: ProjectId,
    agent: ProviderKind,
    service: Option<&str>,
    size: Option<&str>,
    system: Option<SandboxSystem>,
) -> Result<Option<SandboxBoxRow>> {
    let store = orchestrator.store();
    for row in joinable(store, project)? {
        let mark = Mark::of(&row);
        let its_size = row.size.as_ref().or(mark.as_ref().and_then(|mark| mark.usual_size.as_ref()));
        let fits = service.is_none_or(|service| service == row.service)
            && systems::is(&row, system.unwrap_or_default())
            && size.is_none_or(|size| its_size.is_none_or(|its| its == size))
            && orchestrator.sandboxes().is_connected(&row.service);
        if fits && orchestrator.sandboxes().has_sign_in(agent, row.clone()).await.is_ok() {
            return Ok(Some(row));
        }
    }
    Ok(None)
}

/// The project's sandboxes made ahead that a thread may join, the one used last first.
fn joinable(store: &Store, project: ProjectId) -> Result<Vec<SandboxBoxRow>> {
    let mut rows = Vec::new();
    for row in store.sandbox_boxes()? {
        let open = row.project_id == project && row.closing_at.is_none() && row.deleted_at.is_none();
        // `super::disk` said that it can't grow, and it is almost full.
        if open && row.data["disk"]["told"] != true && view(store, &row)?.is_some_and(|one| one.stage != SandboxAheadStage::Failed) {
            rows.push(row);
        }
    }
    rows.sort_by_key(|row| std::cmp::Reverse((row.used_at, row.created_at)));
    Ok(rows)
}

/// A person starts a thread in a sandbox and chose neither one that exists nor a new one: it gets the project's own.
pub async fn join_by_default(state: &AppState, params: &mut ThreadsCreateParams) -> Result<()> {
    let (Some(project), Some(request)) = (params.project_id, params.sandbox.as_mut()) else { return Ok(()) };
    if request.new || request.box_id.is_some() || request.sign_in.is_some() || !state.settings.get().sandboxes.enabled {
        return Ok(());
    }
    let agent = params.provider.kind;
    if let Some(row) = to_join(&state.orchestrator, project, agent, Some(&request.service), request.size.as_deref(), request.system).await?
    {
        (request.box_id, request.size, request.system) = (Some(row.id), None, None);
    }
    Ok(())
}

// ---- the methods ----

pub fn no_such_box() -> Problem {
    Problem::new(ProblemKind::NotFound, "there is no such sandbox")
        .with_subject(sandbox_subjects::BOX_GONE)
        .with_copy("This sandbox no longer exists", "Choose another one, or make a new sandbox.")
}

pub(super) fn limit_reached(status: &SandboxLimitStatus) -> Problem {
    let detail = format!("limit {} micros {}, spent {}", status.limit.micros, status.limit.currency, status.spent_micros);
    Problem::new(ProblemKind::Permission, detail)
        .with_subject(sandbox_subjects::MONTHLY_LIMIT)
        .with_copy(
            "Sandboxes reached your monthly limit",
            format!("Raise the limit of {} in Settings → Sandboxes, then try again.", cost::shown(&status.limit)),
        )
        .with_action(super::settings_action("Open Settings"))
}

fn refused(error: anyhow::Error) -> RpcError {
    crate::rpc::bad(error)
}

/// `sandboxes.create`.
pub async fn create(state: &AppState, params: SandboxesCreateParams) -> Result<SandboxAhead, RpcError> {
    if params.system == Some(SandboxSystem::Iphone) {
        return phone_host::create(state, params).await;
    }
    let orchestrator = &state.orchestrator;
    let project = state.store.project_get(params.project_id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    orchestrator.sandbox_admit_ahead(&params.service, &project).map_err(refused)?;
    let request = SandboxRequest {
        service: params.service.clone(),
        box_id: None,
        new: true,
        size: params.size.clone(),
        system: params.system,
        sign_in: None,
    };
    let size = orchestrator.sandbox_size(Some(&request)).await.map_err(refused)?;
    orchestrator.sandbox_system(Some(&request), size.as_ref()).map_err(refused)?;
    let unasked = project::unasked_env_files(&state.store, &project, &params.service).await.map_err(refused)?;
    if !unasked.is_empty() {
        let files = unasked.iter().map(|file| file.path.as_str()).collect::<Vec<_>>().join(", ");
        let service = services::name(&params.service);
        let problem = Problem::new(ProblemKind::Permission, format!("nobody decided about these files: {files}"))
            .with_subject(sandbox_subjects::ENV_FILES)
            .with_copy(
                format!("Choose which env files may go to {service}"),
                format!("Kybern copies none of {}'s before you chose. Then make the sandbox again.", project.name),
            );
        return Err(refusal(&problem));
    }
    let service = state.sandboxes.service(&params.service).map_err(|error| refusal(&error.problem(services::name(&params.service))))?;
    if !service.capabilities().sleep {
        let problem = super::unsupported("the service's boxes can't sleep").with_copy(
            format!("{} can't keep a sandbox for later", service.name()),
            "Its sandboxes run, and cost money, until they are deleted. Start a thread in a new one instead.",
        );
        return Err(refusal(&problem));
    }
    let now = state.sandboxes.now();
    let mut mark = Mark::new(now);
    if params.size.is_none() {
        // Only to know which size it will have.
        let sizes = state.sandboxes.sizes(&params.service).await.unwrap_or_default();
        mark.usual_size = sizes.into_iter().find(|size| size.default).map(|size| size.id);
    }
    let price = match state.settings.get().sandboxes.monthly_limit {
        Some(_) => {
            super::shared::refresh(state).await;
            cost::price(state, service.as_ref(), params.size.as_deref()).await
        }
        None => None,
    };
    let id = {
        let _naming = state.sandboxes.naming();
        let mut row = SandboxBoxRow::new(&params.service, project.id, "", now);
        match &params.name {
            Some(name) => {
                let name = names::given(&state.store, name, None).map_err(RpcError::internal)?;
                names::give(&mut row, name.map_err(|problem| refusal(&problem))?);
            }
            None => row.name = names::for_new(&state.store, &project.name).map_err(RpcError::internal)?,
        }
        row.size = params.size;
        systems::set(&mut row, params.system);
        row.data["project_dir"] = super::project_dir(&project).into();
        row.data[AHEAD] = json!(mark);
        let id = row.id;
        match cost::admit_ahead(orchestrator, row, price.as_ref()).map_err(RpcError::internal)? {
            cost::Admission::Yes => id,
            cost::Admission::AtLimit(status) => return Err(refusal(&limit_reached(&status))),
        }
    };
    state.sandboxes.add_alone(id, true);
    changed(orchestrator, id);
    one(state, id)
}

/// In `SandboxBoxRow::data`: the thread whose agent had the box made for the phone in it.
const PHONE_FOR: &str = "phone_for";

/// A box that an agent of `thread` wants for its phone. The user said yes to it. Nobody works in it, so it gets nothing of the
/// project; a thread that joins it later brings all that itself. It sleeps by itself once nobody uses it.
pub fn create_for_phone(
    orchestrator: &Orchestrator,
    project: &Project,
    service: &str,
    system: SandboxSystem,
    size: &SandboxSizeInfo,
    thread: ThreadId,
) -> Result<cost::Admission> {
    let store = orchestrator.store();
    let sandboxes = orchestrator.sandboxes();
    let now = sandboxes.now();
    let price = size.price_micros_per_hour.zip(size.currency.clone());
    let id = {
        let _naming = sandboxes.naming();
        let mut row = SandboxBoxRow::new(service, project.id, "", now);
        // As the person's own ones are called.
        row.name = names::for_new(store, if system.holds_threads() { &project.name } else { system.name() })?;
        row.size = Some(size.id.clone());
        row.agent_created = true;
        systems::set(&mut row, Some(system));
        if system.holds_threads() {
            row.data["project_dir"] = super::project_dir(project).into();
        }
        row.data[AHEAD] = json!(Mark::new(now));
        row.data[PHONE_FOR] = thread.to_string().into();
        if let Some((micros, currency)) = &price {
            row.data["price"] = json!({ "micros": micros, "currency": currency });
        }
        let price = price.map(|(micros_per_hour, currency)| cost::Price { micros_per_hour, currency });
        let id = row.id;
        match cost::admit_ahead(orchestrator, row, price.as_ref())? {
            cost::Admission::Yes => id,
            at_limit => return Ok(at_limit),
        }
    };
    sandboxes.add_alone(id, true);
    changed(orchestrator, id);
    Ok(cost::Admission::Yes)
}

/// Whether an agent of `thread` had this box made for its phone.
pub fn is_phone_of(row: &SandboxBoxRow, thread: ThreadId) -> bool {
    row.data[PHONE_FOR] == thread.to_string().as_str()
}

/// The box with this system that the agent of `thread` had made for its phone, if it still has one.
pub fn made_for_phone(store: &Store, thread: ThreadId, service: &str, system: SandboxSystem) -> Result<Option<SandboxBoxRow>> {
    let theirs =
        |row: &SandboxBoxRow| is_phone_of(row, thread) && row.service == service && systems::is(row, system) && row.closing_at.is_none();
    Ok(store.sandbox_boxes()?.into_iter().find(|row| theirs(row) && row.deleted_at.is_none()))
}

/// The box as clients see it; a refusal when it wasn't made ahead of time or is gone.
pub(super) fn one(state: &AppState, box_id: Uuid) -> Result<SandboxAhead, RpcError> {
    let row = state.store.sandbox_box(box_id).map_err(RpcError::internal)?.filter(|row| row.deleted_at.is_none());
    let view = row.map(|row| view(&state.store, &row)).transpose().map_err(RpcError::internal)?.flatten();
    view.ok_or_else(|| refusal(&no_such_box()))
}

/// `sandboxes.ahead`.
pub fn list(state: &AppState, params: SandboxesAheadParams) -> Result<SandboxesAheadResult, RpcError> {
    let mut rows = state.store.sandbox_boxes().map_err(RpcError::internal)?;
    rows.retain(|row| params.project_id.is_none_or(|project| project == row.project_id));
    rows.sort_by_key(|row| std::cmp::Reverse((row.used_at, row.created_at)));
    let sandboxes = rows.iter().filter_map(|row| view(&state.store, row).transpose()).collect::<Result<Vec<_>>>();
    Ok(SandboxesAheadResult { sandboxes: sandboxes.map_err(RpcError::internal)? })
}

/// `sandboxes.retry`.
pub async fn retry(state: &AppState, params: SandboxBoxParams) -> Result<SandboxAhead, RpcError> {
    let there = one(state, params.box_id)?;
    if there.deleting {
        let problem = Problem::new(ProblemKind::Conflict, "the box is being deleted")
            .with_subject(sandbox_subjects::BOX_UNAVAILABLE)
            .with_copy("This sandbox is being deleted", "Make a new one instead.");
        return Err(refusal(&problem));
    }
    if there.stage == SandboxAheadStage::Failed && there.system == Some(SandboxSystem::Iphone) {
        phone_host::start(state, params.box_id, None).await?;
    } else if there.stage == SandboxAheadStage::Failed {
        if !state.settings.get().sandboxes.enabled {
            return Err(refusal(&super::off()));
        }
        makes(&state.orchestrator, params.box_id);
        state.sandboxes.add_alone(params.box_id, true);
    }
    one(state, params.box_id)
}

/// `sandboxes.delete`. Nothing in it is anybody's work, so nothing is saved.
pub fn delete(state: &AppState, params: SandboxBoxParams) -> Result<Empty, RpcError> {
    let there = one(state, params.box_id)?;
    if there.threads > 0 {
        let problem = Problem::new(ProblemKind::Conflict, "threads use the box")
            .with_subject(sandbox_subjects::BOX_UNAVAILABLE)
            .with_copy("A thread uses this sandbox now", "Delete it from that thread, which shows whose work is in it.");
        return Err(refusal(&problem));
    }
    let row = state.store.sandbox_box(params.box_id).map_err(RpcError::internal)?;
    if let Some(row) = row.filter(|row| row.service_box_id.is_some()) {
        left::service_of(state, &row.service, &row.data).map_err(|problem| refusal(&problem))?;
    }
    state.sandboxes.tell(params.box_id, Event::DeleteNow);
    Ok(Empty {})
}
