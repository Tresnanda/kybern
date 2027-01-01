//! `kybernd` in a box: one project, the threads its home machine placed there, one client (that machine), and nothing
//! else.
//!
//! There is no machine network, login item, update, title helper or session import, and the tools agents get are the home
//! machine's (`orchestrator/box_tools.rs`). Requests are limited twice: the router has only the routes a thread needs, and [`allows`] lets through
//! only methods the home machine forwards ([`super::forward`]).
//!
//! The daemon's data is in a folder named after Kybern's id of the box. A copy of a prepared box starts with a new id,
//! so it makes its own identity and token on its first start, and the data it was copied with is removed.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use chrono::Utc;
use kybern_protocol::methods::*;
use kybern_protocol::process::NoWindow;
use kybern_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, oneshot};
use uuid::Uuid;

use super::renew::{self, AtWork};
use super::service::{BoxCommand, CommandOutput};
use super::sign_in::in_box::BoxLogins;
use crate::config::Paths;
use crate::orchestrator::group_git::member_dir;
use crate::state::AppState;

/// Carries the box daemon's token. Not `Authorization`: a previewed app can have one of its own.
pub const TOKEN_HEADER: &str = "x-kybern-box-token";
/// Carries a previewed page's own cookies. The request's `Cookie` can hold the service's link token, which no app gets.
pub const PAGE_COOKIES_HEADER: &str = "x-kybern-page-cookies";
/// Where box daemons listen.
pub const PORT: u16 = 4197;
const STARTED_FILE: &str = "box.json";
/// How long an answer from the home machine may take.
const HOME_ANSWER: Duration = Duration::from_secs(60);
/// The same for a push, which has commits to carry twice.
const PUSH_ANSWER: Duration = Duration::from_secs(10 * 60);

/// `<work_dir>/.kybern`: the daemon's program (`bin/`) and one data folder per box id.
fn kybern_dir(work_dir: &Path) -> PathBuf {
    work_dir.join(".kybern")
}

pub fn data_dir(work_dir: &Path, id: Uuid) -> PathBuf {
    kybern_dir(work_dir).join(id.to_string())
}

/// The daemon's program in a box. Putting it there is part of preparing a box.
pub fn program(work_dir: &str) -> String {
    format!("{work_dir}/.kybern/bin/kybernd")
}

/// What the home machine needs to connect, printed by [`start`]. It comes from the box: check it.
#[derive(Clone, Serialize, Deserialize)]
pub struct BoxStarted {
    pub port: u16,
    pub token: String,
    pub identity: String,
    /// The daemon that runs is another program than the installed one, and stays because of this ([`super::renew`]).
    /// Absent: it is the installed one, or an installed one from before this can't tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older: Option<AtWork>,
}

/// The command that starts the box daemon, or finds it running, and prints a [`BoxStarted`].
pub fn start_command(work_dir: &str, id: Uuid) -> BoxCommand {
    let id = id.to_string();
    let port = PORT.to_string();
    let program = program(work_dir);
    // The service forwards its private address to the box's own network, not to loopback.
    let mut command =
        BoxCommand::new([program.as_str(), "--box-start", "--box-id", &id, "--box-root", work_dir, "--port", &port, "--bind", "0.0.0.0"]);
    command.timeout = Some(Duration::from_secs(90));
    command
}

/// Read what [`start_command`] printed.
pub fn read_started(output: &CommandOutput) -> Result<BoxStarted, String> {
    if output.status != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr[output.stderr.len().saturating_sub(2000)..]).trim().to_string();
        return Err(format!("the box daemon didn't start (exit {}): {stderr}", output.status));
    }
    let line = output.stdout.split(|byte| *byte == b'\n').rfind(|line| line.starts_with(b"{")).unwrap_or_default();
    let started: BoxStarted = serde_json::from_slice(line).map_err(|_| "the box daemon's start gave an unreadable answer".to_string())?;
    let plain = |text: &str| !text.is_empty() && text.len() <= 200 && text.bytes().all(|byte| byte.is_ascii_graphic());
    if started.port == 0 || !plain(&started.token) || !plain(&started.identity) {
        return Err("the box daemon's start gave an unreadable answer".into());
    }
    Ok(started)
}

// ---- in the box ----

/// `kybernd --box-start`: make sure the daemon of this box id runs, and print how to reach it. `probe` is the folder for
/// the program that tells the service whether the box is busy; the box starts without it too.
pub async fn start(work_dir: &Path, id: Uuid, port: u16, bind: &str, probe: Option<&Path>) -> Result<()> {
    let text = start_daemon(work_dir, id, port, bind).await?;
    if let Some(folder) = probe
        && let Err(error) = super::probe::install(&data_dir(work_dir, id), folder, port, "sudo").await
    {
        eprintln!("{}{}", super::probe::FAILED, format!("{error:#}").replace('\n', " "));
    }
    println!("{text}");
    Ok(())
}

/// What the running daemon wrote about itself. One that isn't this program is replaced first, unless something works there.
async fn start_daemon(work_dir: &Path, id: Uuid, port: u16, bind: &str) -> Result<String> {
    let data = data_dir(work_dir, id);
    let started = data.join(STARTED_FILE);
    let running = |started: &Path| -> Option<String> {
        let text = std::fs::read_to_string(started).ok()?;
        let port = serde_json::from_str::<BoxStarted>(&text).ok()?.port;
        crate::login_service::answers_health(port).then_some(text)
    };
    if let Some(text) = running(&started) {
        let Some(process) = renew::older(id) else { return Ok(text) };
        let there: BoxStarted = serde_json::from_str(&text)?;
        if let Some(work) = renew::at_work(&data, &there).await {
            return Ok(serde_json::to_string(&BoxStarted { older: Some(work), ..there })?);
        }
        renew::stop(process).await?;
    }
    std::fs::create_dir_all(&data)?;
    remove_other_boxes(work_dir, id)?;
    let _ = std::fs::remove_file(&started);
    let log = std::fs::OpenOptions::new().create(true).append(true).open(data.join("daemon.log"))?;
    let mut command = std::process::Command::new(std::env::current_exe()?).no_window();
    command
        .args(["--box-id", &id.to_string(), "--port", &port.to_string(), "--bind", bind, "--box-root"])
        .arg(work_dir)
        .envs(super::agent_apps::environment())
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log);
    // Its own process group: the service ends the group of the command that started it.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command.spawn().context("start the box daemon")?;
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(text) = running(&started) {
            return Ok(text);
        }
        if let Some(status) = child.try_wait()? {
            anyhow::bail!("the box daemon ended at once ({status}); see {}", data.join("daemon.log").display());
        }
        ensure!(std::time::Instant::now() < deadline, "the box daemon didn't answer in time");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Remove the data a copied box was prepared with: it belongs to another box id.
pub(super) fn remove_other_boxes(work_dir: &Path, id: Uuid) -> Result<()> {
    for entry in std::fs::read_dir(kybern_dir(work_dir))?.flatten() {
        let other = entry.file_name().to_str().and_then(|name| name.parse::<Uuid>().ok()).is_some_and(|other| other != id);
        if other && entry.file_type()?.is_dir() {
            std::fs::remove_dir_all(entry.path()).with_context(|| format!("remove {}", entry.path().display()))?;
        }
    }
    Ok(())
}

/// `kybernd --box-id … --box-root …`: serve until told to stop.
pub async fn run(work_dir: &Path, id: Uuid, port: u16, bind: &str) -> Result<()> {
    let paths = Paths::resolve(Some(data_dir(work_dir, id)))?;
    let drivers = kybern_drivers::registry::DriverRegistry::with_cache_dir(&paths.root.join("cache"));
    let state = AppState::initialize_box(&paths, drivers)?;
    let listener = tokio::net::TcpListener::bind(SocketAddr::new(bind.parse()?, port)).await?;
    let (_, server) = serve(&state, listener).await?;
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = state.shutdown.cancelled() => {}
    }
    state.orchestrator.begin_shutdown();
    state.shutdown.cancel();
    let _ = server.await;
    state.orchestrator.shutdown().await;
    state.terminals.shutdown().await;
    Ok(())
}

/// Recover what a sleep interrupted, then answer the home machine on `listener`.
pub async fn serve(state: &AppState, listener: tokio::net::TcpListener) -> Result<(BoxStarted, tokio::task::JoinHandle<()>)> {
    let addr = listener.local_addr()?;
    state.port.store(addr.port(), std::sync::atomic::Ordering::Relaxed);
    *state.listen_addr.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(addr);
    state.native_tools.set_endpoint(addr);
    // The home machine does these, or nobody.
    state.settings.update(|settings| {
        let mut settings = settings.clone();
        settings.network.enabled = false;
        settings.generate_titles = false;
        settings.auto_update_daemon = false;
        settings.auto_update_harnesses = false;
        settings.check_harness_versions = false;
        settings.worktrees_default = false;
        settings.sandboxes = SandboxSettings { enabled: false, ..Default::default() };
        Some((settings, ()))
    })?;
    note_start(state)?;
    for project in state.store.projects_list()? {
        super::power_loss::remove_stale_locks(Path::new(&project.path));
        for member in project.members.iter().filter(|member| member.path != ".") {
            super::power_loss::remove_stale_locks(&member_dir(Path::new(&project.path), &member.path));
        }
    }
    state.orchestrator.recover_after_restart().await?;
    let queue = tokio::spawn(crate::drain_queues(state.clone()));
    let storage = tokio::spawn(crate::storage::run(state.clone()));
    let agents = tokio::spawn(crate::screen::watch_agents(state.clone()));
    // Finds the phone of an Android box, without which its agents get no phone tools.
    let phones = tokio::spawn(crate::phones::run(state.clone()));
    let app = router(state.clone());
    let shutdown = state.shutdown.clone();
    let server = tokio::spawn(async move {
        use axum::serve::ListenerExt as _;
        let listener = listener.tap_io(|socket| {
            let _ = socket.set_nodelay(true);
        });
        let served = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(async move { shutdown.cancelled().await })
            .await;
        if let Err(error) = served {
            tracing::error!(%error, "the box daemon stopped serving");
        }
        queue.abort();
        storage.abort();
        agents.abort();
        phones.abort();
    });
    let started =
        BoxStarted { port: addr.port(), token: state.bootstrap_token.clone(), identity: state.environment_id.clone(), older: None };
    write_private(&state.paths.root.join(STARTED_FILE), &serde_json::to_vec(&started)?)?;
    Ok((started, server))
}

const STARTS: &str = "sandbox_box_starts";
/// How many starts a home machine can miss and still learn which events were lost.
const STARTS_KEPT: usize = 100;

/// Note this start and the newest event, before anything adds one.
fn note_start(state: &AppState) -> Result<()> {
    let mut starts = starts(state)?;
    starts.push(BoxDaemonStart { id: Uuid::now_v7(), head_seq: state.store.events_head_seq()? });
    let old = starts.len().saturating_sub(STARTS_KEPT);
    state.store.meta_set(STARTS, &serde_json::to_string(&starts[old..])?)
}

fn starts(state: &AppState) -> Result<Vec<BoxDaemonStart>> {
    Ok(state.store.meta_get(STARTS)?.and_then(|starts| serde_json::from_str(&starts).ok()).unwrap_or_default())
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let temporary = path.with_extension("tmp");
    let _ = std::fs::remove_file(&temporary);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&temporary)?.write_all(bytes)?;
    Ok(std::fs::rename(&temporary, path)?)
}

/// The routes a thread needs, all behind the daemon's own token.
pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/ws", get(crate::ws::upgrade))
        .merge(crate::http::thread_routes())
        .merge(super::box_work::routes())
        .merge(super::fill::routes())
        .merge(super::box_push::routes())
        .merge(crate::phones::boxes::routes())
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(axum::middleware::from_fn_with_state(state.clone(), only_home))
        .route("/health", any(|| async { "ok" }))
        .route(super::probe::PATH, get(super::probe::busy))
        .merge(super::box_push::hook_routes())
        .merge(crate::native_tools_mcp::box_routes())
        .with_state(state)
}

async fn only_home(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let token = request.headers_mut().remove(TOKEN_HEADER);
    let token = token.as_ref().and_then(|token| token.to_str().ok()).unwrap_or_default();
    let home = crate::auth::authenticate(&state.store, token).ok().flatten().is_some_and(|who| crate::auth::is_bootstrap(&state, &who));
    if !home {
        return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
    }
    if let Some(line) = &state.box_home {
        line.heard(state.sandboxes.now());
    }
    let headers = request.headers_mut();
    headers.remove(header::COOKIE);
    if let Some(cookies) = headers.remove(PAGE_COOKIES_HEADER) {
        headers.insert(header::COOKIE, cookies);
    }
    // A previewed app keeps its own `Authorization`; the other routes read the daemon's.
    if !request.uri().path().starts_with("/preview-")
        && let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}"))
    {
        request.headers_mut().insert(header::AUTHORIZATION, value);
    }
    next.run(request).await
}

/// Whether a daemon in box mode answers `method`: what the home machine forwards, and what keeps the two in step.
pub fn allows(method: &str) -> bool {
    use super::forward::Route;
    match super::forward::route_of(method) {
        Some(Route::Box | Route::AwakeBox) => true,
        _ => matches!(
            method,
            BoxOpen::NAME
                | BoxAssetPut::NAME
                | BoxAnswer::NAME
                | BoxSignIn::NAME
                | BoxSignInNow::NAME
                | BoxGit::NAME
                | BoxPrepare::NAME
                | BoxCommits::NAME
                | BoxSave::NAME
                | BoxRestore::NAME
                | BoxLeave::NAME
                | BoxRedirect::NAME
                | BoxActivity::NAME
                | QueueAdd::NAME
                | QueueUpdate::NAME
                | QueueRemove::NAME
                | ThreadsUpdate::NAME
                | EventsSubscribe::NAME
                | EventsUnsubscribe::NAME
                | PhonesList::NAME
                | PhonesStart::NAME
                | PhonesStop::NAME
                | PhonesScreenOpen::NAME
                | PhonesScreenControl::NAME
                | PhonesScreenshot::NAME
        ),
    }
}

/// `box.open`.
pub async fn open(state: &AppState, params: BoxOpenParams) -> Result<BoxOpenResult, RpcError> {
    let internal = |error: anyhow::Error| RpcError::internal(format!("{error:#}"));
    let home = state.box_home.as_ref().ok_or_else(|| RpcError::method_not_found(BoxOpen::NAME))?;
    // Two threads that open at once change the same repository.
    let _opening = home.opening.lock().await;
    if state.store.projects_list().map_err(internal)?.iter().any(|project| project.id != params.project_id) {
        return Err(RpcError::new(codes::CONFLICT, "this box works on another project"));
    }
    if !Path::new(&params.project_path).is_dir() {
        return Err(RpcError::not_found("the project's folder in the box"));
    }
    if params.members.iter().any(|member| member.path != "." && !kybern_git::safe_path::is_safe_relative(&member.path)) {
        return Err(RpcError::invalid_params("a repository is outside the project's folder"));
    }
    let there = state.store.project_get(params.project_id).map_err(internal)?;
    if let Some(mut there) = there {
        // A repository that was added to the group since.
        let members = members(&params);
        if !members.is_empty() && there.members != members {
            for (_, _, repo) in repos(&params) {
                super::power_loss::keep_commits(&repo).await;
            }
            there.members = members;
            state.store.project_update(&there).map_err(internal)?;
        }
    } else {
        let is_git = kybern_git::Repo::is_repo(Path::new(&params.project_path)).await;
        for (_, _, repo) in repos(&params) {
            super::power_loss::keep_commits(&repo).await;
        }
        state.store.project_insert(&project(&params, is_git)).map_err(internal)?;
    }
    let known = state.store.thread_get(params.thread_id).map_err(internal)?;
    if known.as_ref().is_none_or(|thread| thread.cwd != params.checkout_path) {
        check_out(&params).await.map_err(internal)?;
        if known.is_none() {
            let thread = ThreadsCreateParams {
                project_id: Some(params.project_id),
                provider: ProviderInstance::default_for(params.provider),
                thread_id: Some(params.thread_id),
                title: Some(params.title.clone()),
                model: params.model.clone(),
                effort: params.effort.clone(),
                permission_mode: Some(params.permission_mode),
                use_worktree: Some(false),
                pin_account: false,
                base_branch: None,
                message: None,
                message_id: None,
                members: None,
                base_branches: None,
                sandbox: None,
            };
            let created = state.orchestrator.create_thread(thread).await;
            created.map_err(|error| crate::problem::rpc_error(codes::PROVIDER_ERROR, &error))?;
        }
        state.orchestrator.set_box_folder(params.thread_id, &params.checkout_path).map_err(internal)?;
    }
    for (member, through_home, repo) in repos(&params) {
        super::box_push::set_up(state, &repo.workdir, member, through_home).await.map_err(internal)?;
    }
    let thread = state.store.thread_get(params.thread_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    Ok(BoxOpenResult {
        identity: state.environment_id.clone(),
        version: env!("CARGO_PKG_VERSION").into(),
        status: thread.status,
        head_seq: state.store.events_head_seq().map_err(internal)?,
        starts: starts(state).map_err(internal)?,
        screen: crate::screen::display::kind(),
    })
}

/// The project's repositories: the member path, whether its pushes go through the home machine, and where it is.
fn repos(params: &BoxOpenParams) -> Vec<(Option<&str>, bool, kybern_git::Repo)> {
    let project = Path::new(&params.project_path);
    if params.members.is_empty() {
        return vec![(None, params.push_through_home, kybern_git::Repo::new(project))];
    }
    let there = params.members.iter().filter(|member| !member.missing);
    there
        .map(|member| (Some(member.path.as_str()), member.push_through_home, kybern_git::Repo::new(member_dir(project, &member.path))))
        .collect()
}

fn members(params: &BoxOpenParams) -> Vec<ProjectMember> {
    let member = |member: &BoxMember| ProjectMember {
        path: member.path.clone(),
        name: member.name.clone(),
        status: if member.missing { MemberStatus::Missing } else { MemberStatus::Ok },
    };
    params.members.iter().map(member).collect()
}

/// Give a thread its folder, on its branch in every repository. What an earlier, interrupted try left is used.
async fn check_out(params: &BoxOpenParams) -> Result<()> {
    let checkout = Path::new(&params.checkout_path);
    if params.members.is_empty() {
        return check_out_one(params, &kybern_git::Repo::new(&params.project_path), checkout, params.base_branch.as_deref()).await;
    }
    std::fs::create_dir_all(checkout)?;
    let mut members: Vec<&BoxMember> = params.members.iter().filter(|member| !member.missing).collect();
    // The folder's own repository holds the others.
    members.sort_by_key(|member| member.path != ".");
    for member in members {
        let repo = kybern_git::Repo::new(member_dir(Path::new(&params.project_path), &member.path));
        check_out_one(params, &repo, &member_dir(checkout, &member.path), member.base_branch.as_deref())
            .await
            .with_context(|| format!("check out {}", member.name))?;
    }
    Ok(())
}

async fn check_out_one(params: &BoxOpenParams, project: &kybern_git::Repo, folder: &Path, base: Option<&str>) -> Result<()> {
    let branch = params.branch.as_str();
    let branch_exists = project.rev_parse(&format!("refs/heads/{branch}")).await.is_ok();
    if params.checkout_path == params.project_path {
        return match branch_exists {
            _ if project.current_branch().await.as_deref() == Some(branch) => Ok(()),
            true => project.switch(branch).await,
            false => project.create_branch(branch, base).await,
        };
    }
    if folder.join(".git").exists() {
        return Ok(());
    }
    std::fs::create_dir_all(folder.parent().context("a checkout needs a parent folder")?)?;
    project.worktree_prune().await?;
    match branch_exists {
        true => project.worktree_add_existing(folder, branch).await,
        false => project.worktree_add(folder, branch, base).await,
    }
}

fn project(params: &BoxOpenParams, is_git: bool) -> Project {
    let now = Utc::now();
    Project {
        id: params.project_id,
        name: params.project_name.clone(),
        path: params.project_path.clone(),
        is_git,
        worktrees_default: Some(false),
        task_prefix: None,
        brief_in_all_threads: false,
        coordinator: None,
        space_id: None,
        kind: if params.members.is_empty() { ProjectKind::default() } else { ProjectKind::Group },
        members: members(params),
        worktree_copy: Vec::new(),
        instructions_offer_dismissed: false,
        repo: None,
        repos: Vec::new(),
        created_at: now,
        updated_at: now,
    }
}

// ---- what the box asks its home machine for ----

/// A box daemon's side of its home machine. Requests go out as `box.request` on the home machine's connection and
/// come back as `box.answer`; [`super::allow`] answers them there.
pub struct HomeLine {
    waiting: Mutex<HashMap<Uuid, oneshot::Sender<Result<Value, RpcError>>>>,
    out: broadcast::Sender<BoxRequest>,
    /// The home machine connected.
    arrived: tokio::sync::Notify,
    /// Requests that wait for an answer of [`super::calls`]. The home machine takes a few more.
    pub asking: tokio::sync::Semaphore,
    /// Held by [`open`].
    opening: tokio::sync::Mutex<()>,
    /// In the address of the hook that hands a `git push` over ([`super::box_push`]).
    pub push_secret: Uuid,
    /// When the home machine last asked for anything. It asks what runs here twice a minute while it is connected.
    heard: Mutex<chrono::DateTime<Utc>>,
}

impl Default for HomeLine {
    fn default() -> Self {
        Self {
            waiting: Mutex::default(),
            out: broadcast::channel(64).0,
            arrived: Default::default(),
            asking: tokio::sync::Semaphore::new(28),
            opening: Default::default(),
            push_secret: Uuid::new_v4(),
            heard: Mutex::new(Utc::now()),
        }
    }
}

impl HomeLine {
    fn waiting(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, oneshot::Sender<Result<Value, RpcError>>>> {
        self.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn subscribe(&self) -> broadcast::Receiver<BoxRequest> {
        let requests = self.out.subscribe();
        self.arrived.notify_waiters();
        requests
    }

    /// Whether the home machine listens.
    pub fn is_connected(&self) -> bool {
        self.out.receiver_count() > 0
    }

    pub fn heard(&self, now: chrono::DateTime<Utc>) {
        *self.heard.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = now;
    }

    pub fn last_heard(&self) -> chrono::DateTime<Utc> {
        *self.heard.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// What agents in this box sign in with, asking the home machine for what is missing or refused.
    pub fn logins(self: &Arc<Self>) -> Arc<BoxLogins> {
        let home = self.clone();
        BoxLogins::new(Box::new(move |thread_id, agent| {
            let home = home.clone();
            Box::pin(async move {
                let params = serde_json::to_value(BoxRenewSignIn { agent }).map_err(RpcError::internal)?;
                let answer = home.ask(thread_id, BoxRequestKind::RenewSignIn, params).await?;
                // The parser's error could quote the sign-in.
                serde_json::from_value(answer).map_err(|_| RpcError::internal("the home machine gave an unreadable sign-in"))
            })
        }))
    }

    pub async fn ask(&self, thread_id: ThreadId, kind: BoxRequestKind, params: Value) -> Result<Value, RpcError> {
        let away = || RpcError::new(codes::NOT_AVAILABLE, "the home machine isn't connected");
        let wait = if kind == BoxRequestKind::Push { PUSH_ANSWER } else { HOME_ANSWER };
        // A box that was woken goes on with its messages at once, and the home machine connects a moment later.
        let _ = tokio::time::timeout(HOME_ANSWER, async {
            loop {
                let arrived = self.arrived.notified();
                tokio::pin!(arrived);
                arrived.as_mut().enable();
                if self.out.receiver_count() > 0 {
                    break;
                }
                arrived.await;
            }
        })
        .await;
        let id = Uuid::now_v7();
        let (tx, rx) = oneshot::channel();
        self.waiting().insert(id, tx);
        let answer = match self.out.send(BoxRequest { id, thread_id, kind, params }) {
            Ok(_) => tokio::time::timeout(wait, rx).await.map_err(|_| away()).and_then(|answer| answer.map_err(|_| away())?),
            Err(_) => Err(away()),
        };
        self.waiting().remove(&id);
        answer
    }

    /// `box.answer`.
    pub fn answered(&self, params: BoxAnswerParams) {
        if let Some(waiting) = self.waiting().remove(&params.id) {
            let _ = waiting.send(match params.error {
                Some(error) => Err(error),
                None => Ok(params.result.unwrap_or(Value::Null)),
            });
        }
    }
}
