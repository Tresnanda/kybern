//! A project's files on their way into a box: the repository once, then only the work of each new checkout, the env files
//! the user allowed, and the skills.
//!
//! Everything goes over the box's [`Link`]. Large files travel in pieces ([`super::fill`]): after a broken connection
//! the next try goes on where the last one stopped.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use base64::Engine as _;
use kybern_git::Repo;
use kybern_git::full_copy::{self, FullCopy};
use kybern_git::work_snapshot::{self, LeftOutReason};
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
use super::{leave_out, refusal, skills};
use crate::state::AppState;

/// What one request carries.
const PIECE: usize = if cfg!(test) { 64 * 1024 } else { 8 * 1024 * 1024 };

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
        let params = BoxPrepareParams { job: Uuid::now_v7(), thread_id: self.thread, task: serde_json::to_value(task).map_err(failed)? };
        loop {
            self.in_use(state);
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

    /// The box is needed: it must not be put to sleep in the middle of this.
    fn in_use(&self, state: &AppState) {
        if let Some(thread) = self.thread {
            state.sandboxes.tell(self.box_id, Event::Needed(thread));
        }
    }

    /// Send a file as the upload `name`, from where an earlier try stopped.
    pub async fn upload(&self, state: &AppState, from: &Path, name: &str) -> Result<(), LinkError> {
        let path = fill::upload_route(name);
        let mut file = tokio::fs::File::open(from).await.map_err(failed)?;
        let size = file.metadata().await.map_err(failed)?.len();
        let mut there = self.piece(HttpMethod::GET, &path, Vec::new()).await?;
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

/// Make sure the box has the project. The first time that is a whole copy of the repository; a public one comes from
/// where it is published, and only what is missing there from here. Returns the commits this machine and the box share.
pub async fn give_project(state: &AppState, target: &Target, repo: &Repo) -> Result<Vec<String>, LinkError> {
    let project = target.project_dir.clone();
    let there: Known = target.ask(state, BoxTask::Look { project: project.clone() }).await?;
    if !there.exists {
        let bundle = copies(state).join(format!("{}.bundle", target.box_id));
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
    let mut work = work_snapshot::capture(repo, &leave_out::rules(&generated)).await?;
    work.branch = Some(branch.to_string());
    work.branches = work.head.iter().map(|head| (branch.to_string(), head.clone())).collect();
    Ok(Start::Work(Box::new(work)))
}

/// A commit with everything that is in a checkout now, for the branch of an agent that goes on from there in a sandbox.
/// What stays on its machine for a sandbox isn't in it either.
pub async fn base_commit(repo: &Repo) -> Result<String> {
    let work = work_snapshot::capture(repo, &leave_out::rules(&leave_out::generated(&[]))).await?;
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

/// Give a thread its folder in the box. `common` are commits both sides have.
pub async fn place(
    state: &AppState,
    target: &Target,
    repo: &Repo,
    here: &BoxThreadRow,
    start: &Start,
    common: Vec<String>,
) -> Result<(), LinkError> {
    let branch = here.branch.clone().ok_or_else(|| failed("the thread has no branch"))?;
    let id = Uuid::now_v7();
    let bundle = copies(state).join(format!("{}.work", here.thread_id));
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
        let task = PlaceTask {
            thread: here.thread_id,
            project: target.project_dir.clone(),
            checkout: here.checkout_path.clone(),
            branch,
            start: start.clone(),
            id,
            upload,
            known: common,
        };
        target.ask::<()>(state, BoxTask::Place(task)).await
    }
    .await;
    let _ = tokio::fs::remove_file(&bundle).await;
    sent
}

/// What the user should know stayed here. Env files aren't among it: git ignores them, and they were asked about.
pub fn left_out_notice(start: &Start) -> Option<String> {
    let Start::Work(work) = start else { return None };
    let named: Vec<&str> =
        work.left_out.iter().filter(|entry| entry.reason != LeftOutReason::Stash).map(|entry| entry.path.as_str()).collect();
    let more = named.len().saturating_sub(5) + work.left_out_more;
    let list = named.iter().take(5).copied().collect::<Vec<_>>().join(", ");
    match (named.is_empty(), more) {
        (true, _) => None,
        (false, 0) => Some(format!("These files stayed on this computer and aren't in the sandbox: {list}.")),
        (false, more) => Some(format!("These files stayed on this computer and aren't in the sandbox: {list}, and {more} more.")),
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
    project: &Path,
    checkout: &str,
    allowed: &[String],
) -> Result<(), LinkError> {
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

/// Bring the box's skills in step with this machine's.
pub async fn give_skills(state: &AppState, target: &Target) -> Result<(), LinkError> {
    let roots = state.skill_homes.resolve();
    let ours = tokio::task::spawn_blocking(move || Arc::new(skills::at_home(&roots))).await.map_err(failed)?;
    for problem in &ours.problems {
        tracing::info!(target: "kybern::sandbox", problem, "a skill stays on this machine");
    }
    let wanted = || BoxTask::Skills { skills: ours.entries.clone() };
    let missing: Vec<String> = target.ask(state, wanted()).await?;
    if missing.is_empty() {
        return Ok(());
    }
    let dir = copies(state);
    tokio::fs::create_dir_all(&dir).await.map_err(failed)?;
    for hash in &missing {
        let set = dir.join(format!("{}-{}", target.box_id, Uuid::now_v7()));
        let (ours, version, out) = (ours.clone(), hash.clone(), set.clone());
        let packed = tokio::task::spawn_blocking(move || ours.pack(&version, &out)).await.map_err(failed)?;
        let sent = match packed {
            Ok(()) => target.upload(state, &set, &fill::skill_upload(hash)).await,
            // It is in step again at the next thread.
            Err(error) => {
                tracing::warn!(target: "kybern::sandbox", %error, "a skill was not sent to a box");
                Ok(())
            }
        };
        let _ = tokio::fs::remove_file(&set).await;
        sent?;
    }
    target.ask::<Vec<String>>(state, wanted()).await.map(drop)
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
