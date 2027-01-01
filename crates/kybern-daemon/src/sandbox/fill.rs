//! What a box does while it is made ready, one [`BoxTask`] at a time (`box.prepare`), and the uploads that go with it.
//!
//! The home machine decides what happens and in which order ([`super::prepare`]). Every task can be asked for again: what
//! is done stays done. Files too large for a call arrive first, in pieces, as uploads with a name the home machine chose;
//! one that broke off goes on where it stopped.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use axum::Router;
use axum::extract::{Path as UrlPath, Query, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use base64::Engine as _;
use futures::StreamExt as _;
use kybern_git::Repo;
use kybern_git::full_copy::{self, FullCopy};
use kybern_git::safe_path::is_safe_relative;
use kybern_git::work_snapshot::{self, ImportError, Target, WorkSnapshot};
use kybern_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncWriteExt as _;
use uuid::Uuid;

use super::setup::{self, FailedStep};
use super::skills::{self, SkillEntry};
use crate::orchestrator::group_git;
use crate::state::AppState;

/// One part of making a box ready. Folders are relative to the box's `work_dir`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "task", rename_all = "snake_case")]
pub enum BoxTask {
    /// Whether the project is there, and which commits it has. Answered with a [`Known`].
    Look { project: String },
    /// Begin the project from a public address, with nothing of the user's yet. Answered with a [`Known`].
    Clone { project: String, address: String },
    /// Complete the project from an uploaded copy.
    Project { project: String, copy: FullCopy, upload: Option<String> },
    /// Give a thread its checkout with the user's work in it.
    Place(PlaceTask),
    /// Make the skill folders hold these. Answered with the versions that are missing. `bundle` names an upload with
    /// many small versions in one compressed set ([`skills::BUNDLE_LIMITS`]).
    Skills {
        skills: Vec<SkillEntry>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bundle: Option<String>,
    },
    /// Whether the agent can run here, after installing it if asked to. Answered with a [`super::agent_apps::There`].
    Agent {
        agent: ProviderKind,
        install: bool,
        /// The home machine's version: an older one here counts as missing.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
    },
    /// Install plugins with their own installers. Answered with what didn't work.
    Plugins { plugins: Vec<MachinePlugin> },
    /// Write the env files the user allowed into a checkout. Git there ignores them first, with the user's own ignore
    /// rules of the home machine (`ignore`), whatever the project's ignore files say.
    EnvFiles {
        checkout: String,
        files: Vec<EnvFile>,
        #[serde(default)]
        ignore: Vec<String>,
    },
    /// Run the approved steps. Answered with the [`FailedStep`], or null.
    Setup { checkout: String, steps: Vec<SandboxSetupStep> },
    /// Tell the thread's agent this ahead of its first message.
    Tell { thread: ThreadId, text: String },
    /// The setup steps an agent wrote down, as text, or null.
    Proposal {},
    /// The models the agent's driver lists here, signed in as for `thread`. Answered with a
    /// [`super::models::BoxModels`].
    Models { thread: ThreadId, agent: ProviderKind },
    /// [`Self::Place`] for a group: a checkout of each repository in the folder `checkout`, the one that holds the others
    /// first.
    PlaceGroup { thread: ThreadId, checkout: String, members: Vec<PlaceTask> },
    /// Put a set of files beside the repositories of a group, over what is there. Not once `thread` has begun.
    Loose {
        checkout: String,
        upload: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread: Option<ThreadId>,
    },
    /// Where each repository of a thread is, after committing what changed in those of `commit`. Answered with a map from
    /// member path to [`Head`].
    Heads { thread: ThreadId, commit: Vec<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Head {
    pub commit: Option<String>,
    pub branch: Option<String>,
    /// Whether the thread changed anything here since it began.
    pub changed: bool,
    pub dirty: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Known {
    pub exists: bool,
    pub commits: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PlaceTask {
    pub thread: ThreadId,
    pub project: String,
    pub checkout: String,
    pub branch: String,
    pub start: Start,
    /// Names the commits in the upload.
    pub id: Uuid,
    pub upload: Option<String>,
    /// The commits the upload builds on.
    pub known: Vec<String>,
}

/// What a checkout starts with.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Start {
    /// A commit, with nothing changed.
    Commit(String),
    /// The user's checkout as it is: staged, unstaged and untracked files included.
    Work(Box<WorkSnapshot>),
}

impl Start {
    pub fn head(&self) -> Option<String> {
        match self {
            Start::Commit(commit) => Some(commit.clone()),
            Start::Work(work) => work.head.clone(),
        }
    }
}

/// An env file the user allowed.
#[derive(Clone, Serialize, Deserialize)]
pub struct EnvFile {
    pub path: String,
    /// Base64.
    pub contents: String,
}

fn work_dir(state: &AppState) -> Result<&Path> {
    // `<work_dir>/.kybern/<box id>`
    state.paths.root.parent().and_then(Path::parent).context("the box has no work folder")
}

/// A folder the home machine named, inside the work folder.
fn folder(state: &AppState, rel: &str) -> Result<PathBuf> {
    ensure!(is_safe_relative(rel), "{rel:?} is not a folder of this box");
    Ok(work_dir(state)?.join(rel))
}

/// A task's answer in [`BoxJobResult::done`], where a bare null would read as "still running".
#[derive(Serialize, Deserialize)]
pub struct Answer<T> {
    pub answer: T,
}

/// Keeps these jobs apart from the ones of a thread's saves.
const LANE: u128 = 0x5a11_d80c_0f11_70b0;
/// Keeps a question about models apart from the tasks that make a box ready, which a newer job on their lane would end.
const MODELS_LANE: u128 = 0x5a11_d80c_0f11_70b1;

/// Skills are put in their folders one placement at a time.
static PLACING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// `box.prepare`.
pub async fn prepare(state: &AppState, params: BoxPrepareParams) -> Result<BoxJobResult, RpcError> {
    if state.box_home.is_none() {
        return Err(RpcError::method_not_found("box.prepare"));
    }
    let task: BoxTask = serde_json::from_value(params.task).map_err(|_| RpcError::invalid_params("this box doesn't know the task"))?;
    let lane = if matches!(task, BoxTask::Models { .. }) { MODELS_LANE } else { LANE };
    let lane = Uuid::from_u128(params.thread_id.unwrap_or_default().as_u128() ^ lane);
    let owned = state.clone();
    state.box_work.job(lane, params.job, async move { Ok(serde_json::to_value(Answer { answer: run(&owned, task).await? })?) }).await
}

async fn run(state: &AppState, task: BoxTask) -> Result<Value> {
    Ok(match task {
        BoxTask::Look { project } => serde_json::to_value(look(&folder(state, &project)?).await?)?,
        BoxTask::Clone { project, address } => {
            let commits = full_copy::clone_of(&address, &folder(state, &project)?).await?;
            serde_json::to_value(Known { exists: false, commits })?
        }
        BoxTask::Project { project, copy, upload } => {
            let upload = upload.map(|name| upload_path(state, &name)).transpose()?;
            full_copy::unpack(&copy, upload.as_deref(), &folder(state, &project)?).await?;
            remove(upload).await;
            Value::Null
        }
        BoxTask::Place(task) => {
            place(state, task).await?;
            Value::Null
        }
        BoxTask::PlaceGroup { thread, checkout, members } => {
            place_group(state, thread, &folder(state, &checkout)?, members).await?;
            Value::Null
        }
        BoxTask::Loose { checkout, upload, thread } => {
            let upload = upload_path(state, &upload)?;
            let begun = thread.map(|thread| state.store.thread_get(thread)).transpose()?.flatten().is_some();
            if !begun {
                super::save::place_loose(&upload, &folder(state, &checkout)?).await?;
            }
            remove(Some(upload)).await;
            Value::Null
        }
        BoxTask::Heads { thread, commit } => serde_json::to_value(heads(state, thread, &commit).await?)?,
        BoxTask::Skills { skills, bundle } => {
            #[cfg(test)]
            let bundle = bundle.filter(|_| !state.sandboxes.knows_no_bundles.load(std::sync::atomic::Ordering::SeqCst));
            let bundle = bundle.map(|name| upload_path(state, &name)).transpose()?;
            let (roots, kybern, owned) = (state.skill_homes.resolve(), work_dir(state)?.join(".kybern"), state.clone());
            let upload = move |hash: &str| uploads(&owned).join(skill_upload(hash));
            let placed = tokio::task::spawn_blocking(move || {
                // A job the home machine gave up on still finishes its part here: one at a time, or two would put the
                // same folder in place and each save the list of what is there without the other's.
                let _turn = PLACING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                // The one before took this bundle already; what it left out is still missing below.
                let bundle = bundle.filter(|bundle| bundle.exists());
                let unpacked = bundle.as_deref().map(|bundle| skills::unpack_bundle(bundle, &kybern)).transpose();
                let placed = unpacked
                    .and_then(|unpacked| skills::put(&kybern, &roots, &skills, unpacked.as_ref().map(skills::Unpacked::path), upload));
                if let Some(bundle) = bundle {
                    let _ = std::fs::remove_file(bundle);
                }
                placed
            })
            .await??;
            // A harness that reads its skills once starts again at its next turn.
            if placed.placed > 0 {
                state.orchestrator.skills_arrived();
            }
            serde_json::to_value(placed.missing)?
        }
        BoxTask::Agent { agent, install, version } => {
            serde_json::to_value(super::agent_apps::provide(state, agent, install, version).await?)?
        }
        BoxTask::Plugins { plugins } => serde_json::to_value(install_plugins(state, plugins).await)?,
        BoxTask::EnvFiles { checkout, files, ignore } => {
            let folder = folder(state, &checkout)?;
            // Before a byte is written: an agent's `git add -A` must never find them.
            keep_out_of_git(&folder, &ignore, &files).await?;
            tokio::task::spawn_blocking(move || files.iter().try_for_each(|file| write_env_file(&folder, file))).await??;
            Value::Null
        }
        BoxTask::Setup { checkout, steps } => {
            check_setup_steps(&steps).map_err(anyhow::Error::msg)?;
            let failed: Option<FailedStep> = setup::run(&steps, &folder(state, &checkout)?, &state.paths.root.join("setup")).await?;
            serde_json::to_value(failed)?
        }
        BoxTask::Tell { thread, text } => {
            state.orchestrator.sandbox_tell(thread, &text)?;
            Value::Null
        }
        BoxTask::Proposal {} => serde_json::to_value(proposal(&work_dir(state)?.join(setup::PROPOSAL)).await)?,
        BoxTask::Models { thread, agent } => serde_json::to_value(super::models::in_box(state, thread, agent).await?)?,
    })
}

async fn look(folder: &Path) -> Result<Known> {
    if !folder.join(".git").exists() {
        return Ok(Known::default());
    }
    Ok(Known { exists: true, commits: work_snapshot::recent_commits(&Repo::new(folder)).await? })
}

fn placed_key(thread: ThreadId) -> String {
    format!("sandbox_placed:{thread}")
}

/// From then on the checkout is the agent's.
fn is_placed(state: &AppState, thread: ThreadId) -> Result<bool> {
    Ok(state.store.meta_get(&placed_key(thread))?.is_some() || state.store.thread_get(thread)?.is_some())
}

async fn place(state: &AppState, task: PlaceTask) -> Result<()> {
    if is_placed(state, task.thread)? {
        return Ok(());
    }
    let (thread, upload) = (task.thread, task.upload.clone());
    place_one(state, task).await?;
    state.store.meta_set(&placed_key(thread), "1")?;
    remove(upload.map(|name| upload_path(state, &name)).transpose()?).await;
    Ok(())
}

/// All of them or none: a try that was cut off begins again.
async fn place_group(state: &AppState, thread: ThreadId, checkout: &Path, members: Vec<PlaceTask>) -> Result<()> {
    if is_placed(state, thread)? {
        return Ok(());
    }
    let mut uploads = Vec::new();
    for task in &members {
        ensure!(task.thread == thread, "a repository is for another thread");
        uploads.extend(task.upload.as_deref().map(|name| upload_path(state, name)).transpose()?);
    }
    tokio::fs::create_dir_all(checkout).await?;
    for task in members {
        let name = task.checkout.clone();
        place_one(state, task).await.with_context(|| format!("check out {name}"))?;
    }
    state.store.meta_set(&placed_key(thread), "1")?;
    for upload in uploads {
        remove(Some(upload)).await;
    }
    Ok(())
}

async fn heads(state: &AppState, thread: ThreadId, commit: &[String]) -> Result<BTreeMap<String, Head>> {
    let thread = state.store.thread_get(thread)?.context("no such thread")?;
    let changed = match group_git::group_diff(&state.store, &thread, None, false, None, group_git::DiffCaps::UNLIMITED_FILES).await {
        Ok(diff) => diff.repos.into_iter().filter(|repo| repo.files > 0).map(|repo| repo.repo).collect(),
        Err(_) => Vec::new(),
    };
    let mut heads = BTreeMap::new();
    for target in group_git::targets(&thread) {
        let mut dirty = crate::github::has_changes_excluding(&target.dir, &target.exclude).await;
        if dirty && commit.iter().any(|path| path == target.repo_path()) {
            state.orchestrator.commit_member(&thread, &target).await?;
            dirty = false;
        }
        let repo = target.git();
        let changed = changed.iter().any(|path| path == target.repo_path());
        let head = Head { commit: repo.head().await, branch: repo.current_branch().await, changed, dirty };
        heads.insert(target.repo_path().to_string(), head);
    }
    Ok(heads)
}

/// Bring the work here and check it out on the thread's own branch.
async fn place_one(state: &AppState, task: PlaceTask) -> Result<()> {
    let project_dir = folder(state, &task.project)?;
    let checkout = folder(state, &task.checkout)?;
    ensure!(work_snapshot::is_plain_branch_name(&task.branch), "{:?} is not a branch name", task.branch);
    let project = Repo::new(&project_dir);
    let upload = task.upload.as_deref().map(|name| upload_path(state, name)).transpose()?;
    let arrived = format!("refs/kybern/start/{}", task.id);
    let brought = match &task.start {
        Start::Commit(commit) => work_snapshot::import_commit(&project, upload.as_deref(), commit, task.id, &task.known, &arrived).await,
        Start::Work(work) => work_snapshot::import(&project, upload.as_deref(), work, task.id, &task.known, &arrived).await,
    };
    match brought {
        Ok(()) => {}
        Err(ImportError::MissingBase) => bail!("the sandbox lacks commits the work builds on"),
        Err(error) => return Err(error.into()),
    }
    let start = match &task.start {
        Start::Commit(commit) => Some(commit.as_str()),
        Start::Work(work) => work.head.as_deref(),
    };
    if checkout != project_dir {
        let head = start.context("a second thread in a sandbox needs the project's first commit")?;
        // What an interrupted try left.
        let _ = tokio::fs::remove_dir_all(&checkout).await;
        work_snapshot::guarded(&project, &["worktree", "prune"]).await?;
        work_snapshot::guarded(&project, &["branch", "--quiet", "-D", &task.branch]).await?;
        tokio::fs::create_dir_all(checkout.parent().context("a checkout needs a parent folder")?).await?;
        work_snapshot::add_worktree(&project, &checkout, &task.branch, head).await?;
    }
    let repo = Repo::new(&checkout);
    match task.start {
        Start::Commit(commit) => {
            let args = ["checkout", "--quiet", "--force", "--no-track", "-B", &task.branch, &commit];
            let out = work_snapshot::guarded(&repo, &args).await?;
            ensure!(out.success, "git checkout failed: {}", out.stderr.chars().take(1000).collect::<String>());
        }
        Start::Work(work) => work_snapshot::apply(&repo, &work, Target::Box).await?,
    }
    work_snapshot::delete_refs(&project, &arrived).await;
    Ok(())
}

/// Each with its own installer. One that fails is named and the others go on.
async fn install_plugins(state: &AppState, plugins: Vec<MachinePlugin>) -> Vec<String> {
    let mut problems = Vec::new();
    for plugin in plugins {
        let name = plugin.name.clone();
        let request = PluginInstallRequest { operation_id: Uuid::now_v7(), plugin, replaces: None };
        match crate::plugins::install(state, "home", request).await {
            Ok(result) if result.state != PluginInstallState::Failed => {}
            Ok(result) => problems.push(format!("{name}: {}", result.message)),
            Err(error) => problems.push(format!("{name}: {}", error.message)),
        }
    }
    problems
}

/// Where Kybern's lines in a repository's `info/exclude` start and end. Every checkout of a repository reads that one file.
const IGNORE_START: &str = "# >>> kybern: ignored here as on the home machine";
const IGNORE_END: &str = "# <<< kybern";
/// The most of the home machine's ignore rules a box takes, in lines and in bytes per line.
pub const MAX_IGNORE_LINES: usize = 4000;
const MAX_IGNORE_LINE: usize = 4096;

/// The ignore line that matches `path` and nothing else, from the top of the checkout.
pub fn exact_pattern(path: &str) -> Option<String> {
    if path.is_empty() || path.contains(['\n', '\r', '\0']) {
        return None;
    }
    let mut line = String::from("/");
    for c in path.chars() {
        if matches!(c, '\\' | '*' | '?' | '[' | ' ') {
            line.push('\\');
        }
        line.push(c);
    }
    Some(line)
}

/// What the home machine's ignore rules can be in a box: no blank lines, comments, or lines longer than a rule.
pub fn ignore_lines(text: &str) -> impl Iterator<Item = &str> {
    text.lines()
        .map(|line| line.trim_end_matches('\r'))
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#') && line.len() <= MAX_IGNORE_LINE && !line.contains('\0'))
}

/// `exclude` with Kybern's lines replaced by `lines`; the rest is left as it was.
pub fn with_kybern_lines(exclude: &str, lines: &[String]) -> String {
    let mut out = String::new();
    let mut ours = false;
    for line in exclude.lines() {
        match line {
            IGNORE_START => ours = true,
            IGNORE_END if ours => ours = false,
            _ if !ours => {
                out.push_str(line);
                out.push('\n');
            }
            _ => {}
        }
    }
    out.push_str(IGNORE_START);
    out.push('\n');
    for line in lines {
        out.push_str(line);
        out.push('\n');
    }
    out.push_str(IGNORE_END);
    out.push('\n');
    out
}

/// Make git in `checkout`, and in every other checkout of its repository, ignore the home machine's ignore rules and the
/// env files that are about to be written. An env file the repository tracks stays as git has it.
async fn keep_out_of_git(checkout: &Path, home: &[String], files: &[EnvFile]) -> Result<()> {
    if !Repo::is_repo(checkout).await {
        return Ok(());
    }
    let repo = Repo::new(checkout);
    let mut tracked = std::collections::BTreeSet::new();
    if !files.is_empty() {
        let specs: Vec<String> = files.iter().map(|file| format!(":(literal){}", file.path)).collect();
        let mut args = vec!["ls-files", "-z", "--"];
        args.extend(specs.iter().map(String::as_str));
        let out = work_snapshot::guarded(&repo, &args).await?;
        ensure!(out.success, "git can't list the checkout's files: {}", out.stderr.chars().take(300).collect::<String>());
        tracked.extend(out.stdout.split('\0').filter(|path| !path.is_empty()).map(str::to_string));
    }
    let mut lines: Vec<String> = home.iter().flat_map(|line| ignore_lines(line)).take(MAX_IGNORE_LINES).map(str::to_string).collect();
    // Last, so that no `!` rule of the user's brings one back.
    lines.extend(files.iter().filter(|file| !tracked.contains(&file.path)).filter_map(|file| exact_pattern(&file.path)));
    let out = work_snapshot::guarded(&repo, &["rev-parse", "--git-path", "info/exclude"]).await?;
    ensure!(out.success, "git can't name the checkout's exclude file: {}", out.stderr.chars().take(300).collect::<String>());
    let named = PathBuf::from(out.stdout.trim_end_matches(['\n', '\r']));
    let exclude = if named.is_relative() { checkout.join(named) } else { named };
    tokio::task::spawn_blocking(move || {
        let before = match std::fs::read_to_string(&exclude) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error).with_context(|| format!("read {}", exclude.display())),
        };
        let after = with_kybern_lines(&before, &lines);
        if after == before {
            return Ok(());
        }
        let folder = exclude.parent().context("the exclude file has no folder")?;
        std::fs::create_dir_all(folder)?;
        let staged = folder.join(format!(".kybern-exclude-{}", Uuid::now_v7()));
        let placed = std::fs::write(&staged, after).and_then(|()| std::fs::rename(&staged, &exclude));
        if placed.is_err() {
            let _ = std::fs::remove_file(&staged);
        }
        placed.with_context(|| format!("write {}", exclude.display()))
    })
    .await?
}

/// Write one env file, readable by this user only. Nothing is written through a link, and a file that is there already is
/// replaced.
fn write_env_file(checkout: &Path, file: &EnvFile) -> Result<()> {
    use std::io::Write as _;
    ensure!(is_safe_relative(&file.path), "an env file has a path that is not allowed");
    let contents = base64::engine::general_purpose::STANDARD.decode(&file.contents).context("an env file arrived damaged")?;
    let mut folder = checkout.to_path_buf();
    let (parents, name) = file.path.rsplit_once('/').unwrap_or(("", &file.path));
    for part in parents.split('/').filter(|part| !part.is_empty()) {
        folder.push(part);
        match std::fs::symlink_metadata(&folder) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => bail!("the folder of {} is not a folder in the sandbox", file.path),
            Err(_) => std::fs::create_dir(&folder)?,
        }
    }
    let staged = folder.join(format!(".kybern-{}", Uuid::now_v7()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options.open(&staged).and_then(|mut out| out.write_all(&contents));
    let placed = written.and_then(|()| std::fs::rename(&staged, folder.join(name)));
    if placed.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    placed.with_context(|| format!("write {}", file.path))
}

async fn proposal(path: &Path) -> Option<String> {
    use tokio::io::AsyncReadExt as _;
    let meta = tokio::fs::symlink_metadata(path).await.ok()?;
    if !meta.is_file() || meta.len() > setup::MAX_PROPOSAL_BYTES {
        return None;
    }
    let mut text = String::new();
    tokio::fs::File::open(path).await.ok()?.take(setup::MAX_PROPOSAL_BYTES).read_to_string(&mut text).await.ok()?;
    Some(text)
}

// ---- uploads ----

/// The most that one request may carry. The home machine sends less.
const MAX_PIECE: u64 = 32 * 1024 * 1024;

fn uploads(state: &AppState) -> PathBuf {
    state.paths.root.join("uploads")
}

pub fn skill_upload(hash: &str) -> String {
    format!("skill-{hash}")
}

pub fn upload_path(state: &AppState, name: &str) -> Result<PathBuf> {
    let plain = !name.is_empty() && name.len() <= 100 && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    ensure!(plain, "an upload has a name that is not allowed");
    Ok(uploads(state).join(name))
}

async fn remove(upload: Option<PathBuf>) {
    if let Some(upload) = upload {
        let _ = tokio::fs::remove_file(upload).await;
    }
}

pub fn upload_route(name: &str) -> String {
    format!("/box/uploads/{name}")
}

/// `GET` how much of an upload is here, `PUT` the next piece of it.
pub fn routes() -> Router<AppState> {
    Router::new().route("/box/uploads/{name}", get(uploaded).put(take_piece))
}

async fn uploaded(State(state): State<AppState>, UrlPath(name): UrlPath<String>) -> Response {
    let Ok(path) = upload_path(&state, &name) else { return StatusCode::NOT_FOUND.into_response() };
    state.box_work.received(state.sandboxes.now());
    tokio::fs::metadata(path).await.map_or(0, |meta| meta.len()).to_string().into_response()
}

#[derive(Deserialize)]
struct Piece {
    offset: u64,
}

/// Answers with how much is here afterwards, also when the piece begins somewhere else: the home machine goes on there.
/// A first piece starts over.
async fn take_piece(
    State(state): State<AppState>,
    UrlPath(name): UrlPath<String>,
    Query(piece): Query<Piece>,
    request: Request,
) -> Response {
    let Ok(path) = upload_path(&state, &name) else { return StatusCode::NOT_FOUND.into_response() };
    let written = async {
        tokio::fs::create_dir_all(uploads(&state)).await?;
        let mut file = tokio::fs::OpenOptions::new().create(true).append(true).open(&path).await?;
        if piece.offset == 0 {
            file.set_len(0).await?;
        }
        let there = file.metadata().await?.len();
        if there != piece.offset {
            return anyhow::Ok((StatusCode::CONFLICT, there));
        }
        let mut body = request.into_body().into_data_stream();
        let mut taken = 0u64;
        while let Some(chunk) = body.next().await {
            let chunk = chunk?;
            state.box_work.received(state.sandboxes.now());
            taken += chunk.len() as u64;
            ensure!(taken <= MAX_PIECE, "the piece is too large");
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        Ok((StatusCode::OK, there + taken))
    };
    match written.await {
        Ok((status, there)) => (status, there.to_string()).into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, format!("{error:#}")).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kybern_lines_replace_their_own_and_leave_the_users() {
        let lines = vec!["*.notes".to_string(), exact_pattern("apps/web/.env [x]*").unwrap()];
        assert_eq!(lines[1], "/apps/web/.env\\ \\[x]\\*");
        let once = with_kybern_lines("# mine\n.cache/\n", &lines);
        assert_eq!(once, format!("# mine\n.cache/\n{IGNORE_START}\n*.notes\n/apps/web/.env\\ \\[x]\\*\n{IGNORE_END}\n"));
        assert_eq!(with_kybern_lines(&once, &lines), once, "asked again, nothing changes");
        let fewer = with_kybern_lines(&once, &lines[..1]);
        assert!(fewer.starts_with("# mine\n.cache/\n") && !fewer.contains("apps/web"), "{fewer}");
        assert_eq!(exact_pattern("a\nb"), None);
        assert_eq!(ignore_lines("# c\n\n  \n*.log\r\n!keep.log\n").collect::<Vec<_>>(), ["*.log", "!keep.log"]);
    }
}
