//! A project's files on their way into a box: the repository once, then only the work of each new checkout, the env files
//! the user allowed, and the skills.
//!
//! Everything goes over the box's [`Link`]. Large files travel in pieces ([`super::fill`]): after a broken connection
//! the next try goes on where the last one stopped.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use base64::Engine as _;
use futures::StreamExt as _;
use kybern_git::Repo;
use kybern_git::full_copy::{self, FullCopy};
use kybern_git::work_snapshot::{self, LeftOut, LeftOutReason};
use kybern_protocol::methods::BoxPrepare;
use kybern_protocol::*;
use kybern_store::BoxThreadRow;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};
use tokio_tungstenite::tungstenite::http::Method as HttpMethod;
use uuid::Uuid;

use super::fill::{self, Answer, BoxTask, EnvFile, Known, PlaceTask, Start};
use super::life::Event;
use super::link::{Link, LinkError};
use super::save::Repos;
use super::{leave_out, refusal, skills};
use crate::orchestrator::group_git;
use crate::state::AppState;

/// What one request carries.
const PIECE: usize = if cfg!(test) { 64 * 1024 } else { 8 * 1024 * 1024 };
/// A skill smaller than this travels in a bundle with others, and the agent waits for it.
const SMALL_SKILL: u64 = if cfg!(test) { 16 * 1024 } else { 2 * 1024 * 1024 };
/// What one bundle holds before it is compressed.
const BUNDLE: u64 = if cfg!(test) { 64 * 1024 } else { 16 * 1024 * 1024 };
/// Large skills that go up at the same time.
const LARGE_AT_ONCE: usize = 3;
/// Keeps the jobs of skills that arrive behind an agent apart from the thread's own ([`super::box_work`] ends an older
/// job of the same thread).
const BEHIND: u128 = 0x5b11_5be4_1d00_0000;

/// A box that is being made ready, over an open connection.
#[derive(Clone)]
pub struct Target {
    pub link: Arc<Link>,
    pub box_id: Uuid,
    /// The thread it happens for. A prepared box has none.
    pub thread: Option<ThreadId>,
    /// The project's folder in the box, below its `work_dir`.
    pub project_dir: String,
}

/// Something on this side, or in the box, that trying again at once won't change.
pub fn failed(error: impl std::fmt::Display) -> LinkError {
    LinkError::Refused(refusal(&super::not_ready(error.to_string())))
}

impl Target {
    /// Have the box do one task, however long it takes.
    pub async fn ask<T: DeserializeOwned>(&self, state: &AppState, task: BoxTask) -> Result<T, LinkError> {
        self.ask_as(state, task, self.thread).await
    }

    /// The same, as a job of `lane`: the box ends an older job of the same lane when a newer one comes.
    pub async fn ask_as<T: DeserializeOwned>(&self, state: &AppState, task: BoxTask, lane: Option<ThreadId>) -> Result<T, LinkError> {
        let params = BoxPrepareParams { job: Uuid::now_v7(), thread_id: lane, task: serde_json::to_value(task).map_err(failed)? };
        loop {
            self.in_use(state);
            #[cfg(all(test, unix))]
            trips::count(self.box_id, 0);
            match self.link.call_typed::<BoxPrepare>(&params).await {
                Ok(BoxJobResult { done: Some(done) }) => {
                    return serde_json::from_value::<Answer<T>>(done).map(|done| done.answer).map_err(failed);
                }
                Ok(BoxJobResult { done: None }) => {}
                Err(LinkError::Refused(error)) => return Err(failed(error.message)),
                Err(lost) => return Err(lost),
            }
        }
    }

    /// The box is needed: it must not be put to sleep in the middle of this. One that is to be deleted stays so: it was
    /// only woken to save what is in it.
    fn in_use(&self, state: &AppState) {
        let closing = state.store.sandbox_box(self.box_id).ok().flatten().is_some_and(|row| row.closing_at.is_some());
        if let Some(thread) = self.thread.filter(|_| !closing) {
            state.sandboxes.tell(self.box_id, Event::Needed(thread));
        }
    }

    /// Send a file as the upload `name`, from where an earlier try stopped.
    pub async fn upload(&self, state: &AppState, from: &Path, name: &str) -> Result<(), LinkError> {
        let path = fill::upload_route(name);
        let mut file = tokio::fs::File::open(from).await.map_err(failed)?;
        let size = file.metadata().await.map_err(failed)?.len();
        // One piece is sent whole again rather than asked about first: a first piece starts the upload over.
        let mut there = if size as usize <= PIECE { 0 } else { self.piece(HttpMethod::GET, &path, Vec::new()).await? };
        if there > size {
            there = 0;
        }
        while there < size {
            self.in_use(state);
            file.seek(std::io::SeekFrom::Start(there)).await.map_err(failed)?;
            let mut bytes = Vec::with_capacity(PIECE);
            (&mut file).take(PIECE as u64).read_to_end(&mut bytes).await.map_err(failed)?;
            let now = self.piece(HttpMethod::PUT, &format!("{path}?offset={there}"), bytes).await?;
            if now <= there || now > size {
                return Err(LinkError::Lost("an upload to the box got stuck".into()));
            }
            there = now;
        }
        Ok(())
    }

    /// One request about an upload. The answer is how much of it the box has.
    async fn piece(&self, method: HttpMethod, path: &str, bytes: Vec<u8>) -> Result<u64, LinkError> {
        let lost = |why: String| LinkError::Lost(format!("an upload didn't reach the box: {why}"));
        let request = self.link.http(method, path, None).ok_or_else(|| lost("the address can't be used".into()))?;
        #[cfg(all(test, unix))]
        trips::count(self.box_id, bytes.len());
        let answered = async {
            let response = request.body(bytes).send().await?;
            let status = response.status();
            Ok::<_, reqwest::Error>((status, response.text().await?))
        };
        let (status, text) = tokio::select! {
            _ = self.link.closed() => return Err(lost("the connection ended".into())),
            answered = answered => answered.map_err(|error| lost(error.without_url().to_string()))?,
        };
        text.trim().parse().map_err(|_| lost(format!("the box answered {status}")))
    }
}

/// Requests to each box and the bytes they carried, for tests that count round trips.
#[cfg(all(test, unix))]
pub mod trips {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};

    use uuid::Uuid;

    #[derive(Debug, Default, Clone, Copy)]
    pub struct Trips {
        pub requests: usize,
        pub bytes: usize,
    }

    static TRIPS: LazyLock<Mutex<HashMap<Uuid, Trips>>> = LazyLock::new(Default::default);

    pub(super) fn count(box_id: Uuid, bytes: usize) {
        let mut trips = TRIPS.lock().unwrap();
        let one = trips.entry(box_id).or_default();
        one.requests += 1;
        one.bytes += bytes;
    }

    /// What went to the box so far, and from now on nothing.
    pub fn take(box_id: Uuid) -> Trips {
        TRIPS.lock().unwrap().remove(&box_id).unwrap_or_default()
    }
}

/// Large skills that wait until a test lets them go, by the home machine's data folder.
#[cfg(all(test, unix))]
pub mod hold {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, LazyLock, Mutex};

    use tokio::sync::Semaphore;

    static HELD: LazyLock<Mutex<HashMap<PathBuf, Arc<Semaphore>>>> = LazyLock::new(Default::default);

    /// From now on each large skill of this home machine waits for a permit of the answer.
    pub fn large_skills(root: &Path) -> Arc<Semaphore> {
        HELD.lock().unwrap().entry(root.to_path_buf()).or_insert_with(|| Arc::new(Semaphore::new(0))).clone()
    }

    pub(super) async fn wait(root: &Path) {
        let held = HELD.lock().unwrap().get(root).cloned();
        if let Some(held) = held {
            held.acquire().await.expect("never closed").forget();
        }
    }
}

// ---- the repository ----

/// A copy on its way to one box, so that a broken connection doesn't start it over.
#[derive(Serialize, Deserialize)]
struct Outgoing {
    copy: FullCopy,
    /// Absent: the box has every commit.
    upload: Option<String>,
}

fn copies(state: &AppState) -> PathBuf {
    state.paths.root.join("sandboxes").join("copies")
}

/// Where a repository of the project lies below `dir`, a checkout of the whole project in the box.
pub fn inside(dir: &str, member: &str) -> String {
    if matches!(member, "" | ".") { dir.to_string() } else { format!("{dir}/{member}") }
}

/// What goes wrong with one repository of a group says which one it is.
fn for_member(member: &str, repo: &Repo, error: LinkError) -> LinkError {
    match error {
        LinkError::Refused(error) if !member.is_empty() => {
            let name = if member == "." { "The group's folder" } else { member };
            let problem = super::not_ready(error.problem().and_then(|problem| problem.detail).unwrap_or(error.message)).with_copy(
                format!("{name} couldn't be copied into the sandbox"),
                format!("Check that git works in {}, then try again.", repo.workdir.display()),
            );
            LinkError::Refused(refusal(&problem))
        }
        other => other,
    }
}

/// [`give_project`] for every repository. Returns the commits this machine and the box share, by member path.
pub async fn give_projects(state: &AppState, target: &Target, repos: &Repos) -> Result<BTreeMap<String, Vec<String>>, LinkError> {
    let mut common = BTreeMap::new();
    for (member, repo) in repos.each() {
        let own = Target { project_dir: inside(&target.project_dir, member), ..target.clone() };
        let shared = give_project(state, &own, repo, member).await.map_err(|error| for_member(member, repo, error))?;
        common.insert(member.to_string(), shared);
    }
    Ok(common)
}

/// `name`, or for a repository of a group a name of its own.
fn file_for(name: &str, member: &str, extension: &str) -> String {
    if member.is_empty() {
        return format!("{name}.{extension}");
    }
    use sha2::Digest as _;
    let hash = sha2::Sha256::digest(member.as_bytes());
    format!("{name}-{}.{extension}", hash.iter().take(8).map(|byte| format!("{byte:02x}")).collect::<String>())
}

/// Copy the files beside the repositories of a group ([`group_git::sandbox_files`]), by the measure a save has for files
/// outside git. Returns what stays here and nobody would expect to: neither other repositories nor the env files, which are
/// asked about.
pub async fn give_loose_files(
    state: &AppState,
    target: &Target,
    project: &Project,
    checkout: &str,
    thread: Option<ThreadId>,
) -> Result<Vec<LeftOut>, LinkError> {
    if project.kind != ProjectKind::Group {
        return Ok(Vec::new());
    }
    let set = copies(state).join(format!("{}.loose", thread.unwrap_or(target.box_id)));
    tokio::fs::create_dir_all(copies(state)).await.map_err(failed)?;
    let (folder, entries, out) = (PathBuf::from(&project.path), group_git::sandbox_files(project), set.clone());
    let members: Vec<String> = project.members.iter().map(|member| member.path.clone()).collect();
    let packed = tokio::task::spawn_blocking(move || {
        let (files, left) =
            work_snapshot::loose_files(&folder, &members, entries.as_deref(), &leave_out::rules(&[]), super::save::MAX_IGNORED_BYTES);
        let packed = kybern_git::file_set::pack(&files, &out)?;
        anyhow::Ok((!packed.is_empty(), left))
    });
    let (any, mut left) = packed.await.map_err(failed)?.map_err(failed)?;
    if !left.is_empty() {
        let asked = crate::orchestrator::provision::project_env_files(project).await;
        left.retain(|entry| entry.reason != LeftOutReason::NestedRepository && asked.iter().all(|file| file.path != entry.path));
    }
    let sent = async {
        if any {
            let upload = format!("loose-{}", Uuid::now_v7());
            target.upload(state, &set, &upload).await?;
            target.ask::<()>(state, BoxTask::Loose { checkout: checkout.into(), upload, thread }).await?;
        }
        Ok(left)
    }
    .await;
    let _ = tokio::fs::remove_file(&set).await;
    sent
}

/// Make sure the box has the project. The first time that is a whole copy of the repository; a public one comes from
/// where it is published, and only what is missing there from here. Returns the commits this machine and the box share.
async fn give_project(state: &AppState, target: &Target, repo: &Repo, member: &str) -> Result<Vec<String>, LinkError> {
    let project = target.project_dir.clone();
    let there: Known = target.ask(state, BoxTask::Look { project: project.clone() }).await?;
    if !there.exists {
        let bundle = copies(state).join(file_for(&target.box_id.to_string(), member, "bundle"));
        let note = bundle.with_extension("json");
        let ready = tokio::fs::read(&note).await.ok().and_then(|bytes| serde_json::from_slice::<Outgoing>(&bytes).ok());
        let outgoing = match ready.filter(|one| one.upload.is_none() || bundle.is_file()) {
            Some(outgoing) => outgoing,
            None => {
                let have = begin_from_origin(state, target, repo).await?;
                let (copy, any) = full_copy::create(repo, &have, &bundle).await.map_err(failed)?;
                let outgoing = Outgoing { copy, upload: any.then(|| format!("project-{}", Uuid::now_v7())) };
                tokio::fs::write(&note, serde_json::to_vec(&outgoing).map_err(failed)?).await.map_err(failed)?;
                outgoing
            }
        };
        if let Some(name) = &outgoing.upload {
            target.upload(state, &bundle, name).await?;
        }
        let made =
            target.ask::<()>(state, BoxTask::Project { project: project.clone(), copy: outgoing.copy, upload: outgoing.upload }).await;
        // Whatever is wrong with it, the next try makes a new one.
        if !matches!(made, Err(LinkError::Lost(_))) {
            for file in [bundle, note] {
                let _ = tokio::fs::remove_file(file).await;
            }
        }
        made?;
    }
    let there: Known = target.ask(state, BoxTask::Look { project }).await?;
    work_snapshot::common_commits(repo, &there.commits).await.map_err(failed)
}

/// Let the box clone a public repository itself. Returns what it has of this machine's commits then; nothing when it is
/// not public or the box can't get it.
async fn begin_from_origin(state: &AppState, target: &Target, repo: &Repo) -> Result<Vec<String>, LinkError> {
    let Some(address) = repo.config_get("remote.origin.url").await.as_deref().and_then(full_copy::clean_origin) else {
        return Ok(Vec::new());
    };
    if !full_copy::is_public(&address).await {
        return Ok(Vec::new());
    }
    match target.ask::<Known>(state, BoxTask::Clone { project: target.project_dir.clone(), address }).await {
        Ok(known) => work_snapshot::common_commits(repo, &known.commits).await.map_err(failed),
        Err(LinkError::Refused(error)) => {
            tracing::info!(target: "kybern::sandbox", error = error.message, "a box could not clone a public repository");
            Ok(Vec::new())
        }
        Err(lost) => Err(lost),
    }
}

// ---- a checkout ----

/// The work a new thread starts with, as it is on this machine now: the user's checkout with everything in it, or another
/// branch as it was committed.
pub async fn capture(repo: &Repo, branch: &str, base: Option<&str>) -> Result<Start> {
    let current = repo.current_branch().await;
    if let Some(base) = base.filter(|base| current.as_deref() != Some(*base)) {
        ensure!(!base.starts_with('-'), "{base:?} is not a branch");
        return Ok(Start::Commit(repo.rev_parse(&format!("{base}^{{commit}}")).await?));
    }
    let generated = leave_out::generated(&[]);
    let mut work = work_snapshot::capture(repo, &leave_out::going_out(&generated)).await?;
    work.branch = Some(branch.to_string());
    work.branches = work.head.iter().map(|head| (branch.to_string(), head.clone())).collect();
    Ok(Start::Work(Box::new(work)))
}

/// A commit with everything that is in a checkout now, for the branch of an agent that goes on from there in a sandbox.
/// What stays on its machine for a sandbox isn't in it either.
pub async fn base_commit(repo: &Repo) -> Result<String> {
    let work = work_snapshot::capture(repo, &leave_out::going_out(&leave_out::generated(&[]))).await?;
    work_snapshot::as_commit(repo, &work, "kybern delegation base").await
}

/// Whether a checkout needs other packages than the commit `installed` does.
pub async fn needs_other_packages(repo: &Repo, installed: &str, start: &Start) -> bool {
    match start {
        Start::Commit(commit) => full_copy::dependencies_differ(repo, installed, commit).await,
        // New files are in a commit of their own.
        Start::Work(work) => {
            full_copy::dependencies_differ(repo, installed, &work.worktree).await
                || full_copy::has_dependencies(repo, &work.untracked).await
        }
    }
}

/// Give a thread its folder in the box: a checkout of every repository, with the `starts` by member path. `common` are
/// commits both sides have.
pub async fn place(
    state: &AppState,
    target: &Target,
    repos: &Repos,
    here: &BoxThreadRow,
    starts: &BTreeMap<String, Start>,
    mut common: BTreeMap<String, Vec<String>>,
    turn: &tokio::sync::Mutex<()>,
) -> Result<(), LinkError> {
    let mut tasks = Vec::new();
    for (member, repo) in repos.each() {
        let start = starts.get(member).ok_or_else(|| failed(format!("there is no work to begin with{}", super::save::named(member))))?;
        let task = place_task(state, target, repo, member, here, start, common.remove(member).unwrap_or_default()).await;
        tasks.push(task.map_err(|error| for_member(member, repo, error))?);
    }
    // The work comes into the project's repositories, which are shared.
    let _turn = turn.lock().await;
    let task = match repos {
        Repos::One(_) => BoxTask::Place(tasks.remove(0)),
        Repos::Group { .. } => BoxTask::PlaceGroup { thread: here.thread_id, checkout: here.checkout_path.clone(), members: tasks },
    };
    target.ask::<()>(state, task).await
}

/// Send what one repository begins with.
async fn place_task(
    state: &AppState,
    target: &Target,
    repo: &Repo,
    member: &str,
    here: &BoxThreadRow,
    start: &Start,
    common: Vec<String>,
) -> Result<PlaceTask, LinkError> {
    let branch = here.branch.clone().ok_or_else(|| failed("the thread has no branch"))?;
    let id = Uuid::now_v7();
    let bundle = copies(state).join(file_for(&here.thread_id.to_string(), member, "work"));
    tokio::fs::create_dir_all(copies(state)).await.map_err(failed)?;
    // A commit that an agent of this box made there. The box finds it in the project's repository.
    let in_box = here.data["start_in_box"] == true;
    let common = match start {
        Start::Commit(commit) if in_box => vec![commit.clone()],
        _ => common,
    };
    let made = match start {
        Start::Commit(_) if in_box => Ok(None),
        Start::Commit(commit) => work_snapshot::create_commit_bundle(repo, commit, id, &common, &bundle, u64::MAX).await,
        Start::Work(work) => work_snapshot::create_bundle(repo, work, id, &common, &bundle, u64::MAX).await,
    };
    let sent = async {
        let upload = made.map_err(failed)?.map(|_| format!("work-{id}"));
        if let Some(name) = &upload {
            target.upload(state, &bundle, name).await?;
        }
        Ok(PlaceTask {
            thread: here.thread_id,
            project: inside(&target.project_dir, member),
            checkout: inside(&here.checkout_path, member),
            branch,
            start: start.clone(),
            id,
            upload,
            known: common,
        })
    }
    .await;
    let _ = tokio::fs::remove_file(&bundle).await;
    sent
}

/// What the user should know stayed here, of the repositories by member path and of the files beside them (`loose`). Env
/// files aren't among it: git ignores them, and they were asked about.
pub fn left_out_notice(starts: &BTreeMap<String, Start>, loose: &[LeftOut]) -> Option<String> {
    let mut named: Vec<String> = loose.iter().map(|entry| entry.path.clone()).collect();
    let mut more = 0;
    for (member, start) in starts {
        let Start::Work(work) = start else { continue };
        more += work.left_out_more;
        let there = work.left_out.iter().filter(|entry| entry.reason != LeftOutReason::Stash);
        named.extend(there.map(|entry| match member.as_str() {
            "" | "." => entry.path.clone(),
            member => format!("{member}/{}", entry.path),
        }));
    }
    more += named.len().saturating_sub(5);
    let list = named.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
    match (named.is_empty(), more) {
        (true, _) => None,
        (false, 0) => Some(format!("These files weren't copied into the sandbox: {list}.")),
        (false, more) => Some(format!("These files weren't copied into the sandbox: {list}, and {more} more.")),
    }
}

// ---- env files, skills and plugins ----

/// Whether a file may hold a login, a key or environment values ([`leave_out::is_secret`]): such a file stays out of what a
/// box commits for Kybern, as it stays out of what is copied or saved.
pub fn may_hold_a_login(path: &str) -> bool {
    leave_out::is_secret(path)
}

/// Copy the env files the user allowed into a checkout. One that is gone or too large by now is left out. Git in the box
/// ignores them, and what the user's own ignore rules of this machine ignore, before they arrive; with no env files the
/// rules still go.
pub async fn give_env_files(
    state: &AppState,
    target: &Target,
    project: &Project,
    repos: &Repos,
    checkout: &str,
    allowed: &[String],
) -> Result<(), LinkError> {
    if let Repos::Group { members, .. } = repos {
        return give_group_env_files(state, target, project, members, checkout, allowed).await;
    }
    let project = Path::new(&project.path);
    let mut files = Vec::new();
    if !allowed.is_empty() {
        // Only what is an env file of the project now: a name in the store alone opens nothing.
        let there = crate::orchestrator::provision::detect_env_files(project).await;
        let prefix = repo_prefix(project).await.map_err(failed)?;
        for file in there.iter().filter(|file| allowed.contains(&file.path)) {
            let bytes = read_inside(project, &file.path).await.map_err(failed)?;
            files.push(EnvFile {
                path: format!("{prefix}{}", file.path),
                contents: base64::engine::general_purpose::STANDARD.encode(bytes),
            });
        }
    }
    let ignore = home_ignore_rules(project).await;
    if files.is_empty() && ignore.is_empty() {
        return Ok(());
    }
    target.ask(state, BoxTask::EnvFiles { checkout: checkout.into(), files, ignore }).await
}

/// Each file goes with the repository it is in, or beside them.
async fn give_group_env_files(
    state: &AppState,
    target: &Target,
    project: &Project,
    members: &[(String, Repo)],
    checkout: &str,
    allowed: &[String],
) -> Result<(), LinkError> {
    let folder = Path::new(&project.path);
    let mut files: BTreeMap<&str, Vec<EnvFile>> = BTreeMap::new();
    if !allowed.is_empty() {
        let there = crate::orchestrator::provision::project_env_files(project).await;
        for file in there.iter().filter(|file| allowed.contains(&file.path)) {
            let owner =
                members.iter().filter_map(|(member, _)| Some((member, file.path.strip_prefix(member.as_str())?.strip_prefix('/')?)));
            let (member, path) =
                owner.max_by_key(|(member, _)| member.len()).map_or((".", file.path.as_str()), |(member, path)| (member.as_str(), path));
            let bytes = read_inside(folder, &file.path).await.map_err(failed)?;
            let contents = base64::engine::general_purpose::STANDARD.encode(bytes);
            files.entry(member).or_default().push(EnvFile { path: path.to_string(), contents });
        }
    }
    for (member, repo) in members {
        let files = files.remove(member.as_str()).unwrap_or_default();
        let ignore = home_ignore_rules(&repo.workdir).await;
        if !files.is_empty() || !ignore.is_empty() {
            let task = BoxTask::EnvFiles { checkout: inside(checkout, member), files, ignore };
            target.ask::<()>(state, task).await.map_err(|error| for_member(member, repo, error))?;
        }
    }
    match files.remove(".") {
        Some(files) => target.ask(state, BoxTask::EnvFiles { checkout: checkout.into(), files, ignore: Vec::new() }).await,
        None => Ok(()),
    }
}

/// The project's folder in its repository, as `apps/web/`: a checkout in a box is the whole repository.
pub async fn repo_prefix(project: &Path) -> Result<String> {
    let out = Repo::new(project).output(&["rev-parse", "--show-prefix"]).await?;
    Ok(out.stdout.trim_end_matches('\n').to_string())
}

/// The rules that make git on this machine ignore files beyond the project's own ignore files: the repository's
/// `info/exclude` and the user's global excludes file (`core.excludesFile`, else `~/.config/git/ignore`).
pub async fn home_ignore_rules(project: &Path) -> Vec<String> {
    let repo = Repo::new(project);
    let mut files = Vec::new();
    if let Ok(out) = repo.output(&["rev-parse", "--git-path", "info/exclude"]).await
        && out.success
    {
        let named = PathBuf::from(out.stdout.trim_end_matches(['\n', '\r']));
        files.push(if named.is_relative() { project.join(named) } else { named });
    }
    let global = match repo.output(&["config", "--path", "--get", "core.excludesFile"]).await {
        Ok(out) if out.success && !out.stdout.trim().is_empty() => Some(PathBuf::from(out.stdout.trim_end_matches(['\n', '\r']))),
        _ => std::env::var_os("XDG_CONFIG_HOME")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
            .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().join(".config")))
            .map(|dir| dir.join("git").join("ignore")),
    };
    files.extend(global);
    let mut lines = Vec::new();
    for file in files {
        let Ok(bytes) = read_up_to(&file, 256 * 1024).await else { continue };
        let text = String::from_utf8_lossy(&bytes);
        lines.extend(fill::ignore_lines(&text).map(str::to_string));
    }
    lines.truncate(fill::MAX_IGNORE_LINES);
    lines
}

async fn read_up_to(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    tokio::fs::File::open(path).await?.take(limit).read_to_end(&mut bytes).await?;
    Ok(bytes)
}

async fn read_inside(project: &Path, rel: &str) -> Result<Vec<u8>> {
    let root = tokio::fs::canonicalize(project).await?;
    let path = tokio::fs::canonicalize(root.join(rel)).await.with_context(|| format!("{rel} can't be read"))?;
    ensure!(path.starts_with(&root), "{rel} is outside the project");
    let mut bytes = Vec::new();
    let limit = crate::orchestrator::provision::MAX_ENV_FILE_BYTES;
    tokio::fs::File::open(path).await?.take(limit + 1).read_to_end(&mut bytes).await?;
    ensure!(bytes.len() as u64 <= limit, "{rel} is too large");
    Ok(bytes)
}

/// Skills a box still lacks after [`give_skills`]: the large ones, which go up behind the agent.
pub struct SkillsBehind {
    ours: Arc<skills::Skills>,
    large: Vec<String>,
}

/// Reports how many of the skills that are copied now are in place.
pub type Progress<'a> = &'a (dyn Fn(u32, u32) + Send + Sync);

/// Bring the box's skills in step with this machine's: the small ones now, a few compressed bundles of them, so that the
/// agent can start. What is returned goes up behind it ([`SkillsBehind::bring`]). `turn` is held for every change to the
/// box's skill folders.
pub async fn give_skills(
    state: &AppState,
    target: &Target,
    turn: &tokio::sync::Mutex<()>,
    progress: Progress<'_>,
) -> Result<Option<SkillsBehind>, LinkError> {
    let roots = state.skill_homes.resolve();
    let ours = tokio::task::spawn_blocking(move || Arc::new(skills::at_home(&roots))).await.map_err(failed)?;
    for problem in &ours.problems {
        tracing::info!(target: "kybern::sandbox", problem, "a skill stays on this machine");
    }
    let _turn = turn.lock().await;
    let missing: Vec<String> = target.ask(state, wanted(&ours, None)).await?;
    let (small, large): (Vec<String>, Vec<String>) = missing.into_iter().partition(|hash| ours.size(hash) < SMALL_SKILL);
    let total = u32::try_from(small.len()).unwrap_or(u32::MAX);
    let mut done = 0;
    for bundle in bundles(&ours, small) {
        progress(done, total);
        let count = u32::try_from(bundle.len()).unwrap_or(u32::MAX);
        send_bundle(state, target, &ours, bundle, target.thread).await?;
        done += count;
    }
    if total > 0 {
        progress(total, total);
    }
    Ok((!large.is_empty()).then_some(SkillsBehind { ours, large }))
}

impl SkillsBehind {
    /// Send the large skills, a few at a time; each is in its folder, whole, as soon as it arrived.
    pub async fn bring(self, state: &AppState, target: &Target, turn: &tokio::sync::Mutex<()>) -> Result<(), LinkError> {
        let lane = target.thread.map(|thread| Uuid::from_u128(thread.as_u128() ^ BEHIND));
        let packed = futures::stream::iter(self.large.iter().cloned())
            .map(|hash| {
                let ours = self.ours.clone();
                async move {
                    #[cfg(all(test, unix))]
                    hold::wait(&state.paths.root).await;
                    upload_bundle(state, target, &ours, vec![hash]).await
                }
            })
            .buffer_unordered(LARGE_AT_ONCE);
        futures::pin_mut!(packed);
        while let Some(sent) = packed.next().await {
            let Some(sent) = sent? else { continue };
            let _turn = turn.lock().await;
            put_in_place(state, target, &self.ours, sent, lane).await?;
        }
        Ok(())
    }
}

fn wanted(ours: &skills::Skills, bundle: Option<String>) -> BoxTask {
    BoxTask::Skills { skills: ours.entries.clone(), bundle }
}

/// Small skills in groups of at most [`BUNDLE`] bytes.
fn bundles(ours: &skills::Skills, small: Vec<String>) -> Vec<Vec<String>> {
    let mut groups: Vec<(u64, Vec<String>)> = Vec::new();
    for hash in small {
        let size = ours.size(&hash);
        match groups.last_mut() {
            Some((bytes, group)) if *bytes + size <= BUNDLE => {
                *bytes += size;
                group.push(hash);
            }
            _ => groups.push((size, vec![hash])),
        }
    }
    groups.into_iter().map(|(_, group)| group).collect()
}

/// Pack and send one bundle, and have the box put what is in it in place.
async fn send_bundle(
    state: &AppState,
    target: &Target,
    ours: &Arc<skills::Skills>,
    hashes: Vec<String>,
    lane: Option<ThreadId>,
) -> Result<(), LinkError> {
    let Some(sent) = upload_bundle(state, target, ours, hashes).await? else { return Ok(()) };
    put_in_place(state, target, ours, sent, lane).await
}

/// A bundle that went up.
struct Sent {
    name: String,
    file: PathBuf,
    hashes: Vec<String>,
}

/// Have the box put what is in a bundle in place. One that a lost connection's job took and left incomplete goes up
/// once more.
async fn put_in_place(
    state: &AppState,
    target: &Target,
    ours: &skills::Skills,
    sent: Sent,
    lane: Option<ThreadId>,
) -> Result<(), LinkError> {
    for again in [false, true] {
        if again {
            target.upload(state, &sent.file, &sent.name).await?;
        }
        let missing: Vec<String> = target.ask_as(state, wanted(ours, Some(sent.name.clone())), lane).await?;
        if !sent.hashes.iter().any(|hash| missing.contains(hash)) {
            let _ = tokio::fs::remove_file(&sent.file).await;
            return Ok(());
        }
    }
    Err(failed("skills didn't arrive in the box"))
}

/// Pack these versions into one bundle and send it; `None`
/// when a skill changed while it was read: it is in step again at the next thread.
///
/// The name comes from the versions in it, and the packed file stays until the box has placed them: after a lost
/// connection the same bundle goes on where it stopped, at home and in the box.
async fn upload_bundle(
    state: &AppState,
    target: &Target,
    ours: &Arc<skills::Skills>,
    mut hashes: Vec<String>,
) -> Result<Option<Sent>, LinkError> {
    use sha2::Digest as _;
    hashes.sort();
    let digest = sha2::Sha256::digest(hashes.join("\n").as_bytes());
    let name: String = std::iter::once("skills-".to_string()).chain(digest.iter().take(16).map(|byte| format!("{byte:02x}"))).collect();
    let dir = copies(state);
    tokio::fs::create_dir_all(&dir).await.map_err(failed)?;
    let file = dir.join(format!("{}-{name}", target.box_id));
    if !tokio::fs::try_exists(&file).await.unwrap_or(false) {
        // The packing of a try that was given up goes on by itself, and can end while this one packs the same.
        let packing = dir.join(format!("{}-{name}-{}.packing", target.box_id, Uuid::now_v7()));
        let (ours, out, packed) = (ours.clone(), packing.clone(), hashes.clone());
        let packed = tokio::task::spawn_blocking(move || ours.pack_bundle(&packed, &out)).await.map_err(failed)?;
        let placed = packed.and_then(|()| match std::fs::rename(&packing, &file) {
            Err(_) if file.exists() => Ok(()),
            renamed => Ok(renamed?),
        });
        if let Err(error) = placed {
            tracing::warn!(target: "kybern::sandbox", %error, "skills were not sent to a box");
            let _ = tokio::fs::remove_file(&packing).await;
            return Ok(None);
        }
    }
    target.upload(state, &file, &name).await?;
    Ok(Some(Sent { name, file, hashes }))
}

/// The plugins of this machine that a box can install for itself.
pub async fn plugins(state: &AppState) -> Vec<MachinePlugin> {
    let there = crate::plugins::inventory(state).await.map(|inventory| inventory.plugins).unwrap_or_default();
    there.into_iter().filter(|plugin| plugin.enabled == Some(true) && plugin.source.is_some() && plugin.problem.is_none()).collect()
}

/// Install them there, each with its own installer. One that fails doesn't stop anything.
pub async fn give_plugins(state: &AppState, target: &Target, plugins: Vec<MachinePlugin>) -> Result<(), LinkError> {
    if plugins.is_empty() {
        return Ok(());
    }
    let problems: Vec<String> = target.ask(state, BoxTask::Plugins { plugins }).await?;
    for problem in problems {
        tracing::warn!(target: "kybern::sandbox", box_id = %target.box_id, problem, "a plugin was not installed in a box");
    }
    Ok(())
}
