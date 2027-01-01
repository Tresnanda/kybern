//! What a daemon in a box does so that its threads' work is safe elsewhere: write a save for the home machine to fetch,
//! put one into this box, take a thread out, and say what still uses each checkout.
//!
//! A save or restore can take minutes, longer than a call may. So it is a job with an id: the home machine asks with the
//! same id until the outcome is there, and a connection that breaks in between costs nothing.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path as UrlPath, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use futures::StreamExt as _;
use kybern_drivers::ProbeContext;
use kybern_git::work_snapshot;
use kybern_protocol::methods::{Empty, PeerLoginCallbackResult, TerminalInfo};
use kybern_protocol::*;
use serde_json::Value;
use tokio::io::AsyncWriteExt as _;
use tokio::sync::watch;
use tokio::task::AbortHandle;
use uuid::Uuid;

use super::save::{self, Continues, PartName, Repos};
use crate::state::AppState;

/// How long one call waits for a job before it says that it still runs.
const WAIT: Duration = Duration::from_secs(20);
/// A terminal that sits at its prompt counts as used for this long after the last key or output.
const TERMINAL_IDLE: Duration = Duration::from_secs(5 * 60);

type Outcome = Result<Value, String>;

struct Job {
    id: Uuid,
    outcome: watch::Receiver<Option<Outcome>>,
    task: AbortHandle,
}

/// A box that received a piece of an upload this recently is still being filled: the home machine sends the next one.
const RECEIVING: chrono::Duration = chrono::Duration::minutes(2);

/// The newest job of each thread.
#[derive(Default)]
pub struct BoxWork {
    jobs: Mutex<HashMap<ThreadId, Job>>,
    /// When the last piece of an upload arrived.
    received: Mutex<Option<chrono::DateTime<chrono::Utc>>>,
}

impl BoxWork {
    /// A piece of an upload arrives, or is asked about.
    pub fn received(&self, now: chrono::DateTime<chrono::Utc>) {
        *self.received.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(now);
    }

    /// Whether the home machine is sending files: between two jobs nothing else says that the box is being filled. A new
    /// job ends it, since it takes what was sent.
    pub fn is_receiving(&self, now: chrono::DateTime<chrono::Utc>) -> bool {
        self.received.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_some_and(|at| now - at < RECEIVING)
    }

    /// Whether a job is under way, wanted by a connected home machine or not.
    pub fn is_running(&self) -> bool {
        let jobs = self.jobs.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // One that was ended has nobody left to tell its outcome.
        jobs.values().any(|job| job.outcome.has_changed().is_ok() && job.outcome.borrow().is_none())
    }

    /// Start job `id` of a thread, or find it running, and wait a while for its outcome. A newer job ends an older one:
    /// the home machine has given that one up.
    pub(super) async fn job(
        &self,
        thread: ThreadId,
        id: Uuid,
        run: impl Future<Output = Result<Value>> + Send + 'static,
    ) -> Result<BoxJobResult, RpcError> {
        let mut outcome = {
            let mut jobs = self.jobs.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match jobs.get(&thread) {
                Some(job) if job.id == id => job.outcome.clone(),
                other => {
                    if let Some(old) = other {
                        old.task.abort();
                    }
                    // What was sent for this job has arrived; from here on the job itself keeps the box awake.
                    *self.received.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                    let (done, outcome) = watch::channel(None);
                    let task = tokio::spawn(async move {
                        let result = run.await.map_err(|error| format!("{error:#}"));
                        done.send_replace(Some(result));
                    });
                    jobs.insert(thread, Job { id, outcome: outcome.clone(), task: task.abort_handle() });
                    outcome
                }
            }
        };
        let waited = tokio::time::timeout(WAIT, outcome.wait_for(Option::is_some)).await;
        match waited.map(|done| done.map(|done| done.clone())) {
            Err(_) => Ok(BoxJobResult { done: None }),
            Ok(Ok(Some(Ok(value)))) => Ok(BoxJobResult { done: Some(value) }),
            Ok(Ok(Some(Err(error)))) => Err(RpcError::internal(error)),
            Ok(_) => Err(RpcError::internal("the job was ended")),
        }
    }
}

fn thread(state: &AppState, id: ThreadId) -> Result<Thread, RpcError> {
    state.store.thread_get(id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("thread"))
}

/// Where a thread's saves lie until the home machine has them, or before they are put back.
fn dir(state: &AppState, thread: ThreadId, side: &str) -> PathBuf {
    state.paths.root.join("saves").join(thread.to_string()).join(side)
}

/// The harness as the thread's agent runs it.
fn context(state: &AppState, thread: &Thread) -> Result<ProbeContext> {
    Ok(ProbeContext { cwd: Some(thread.cwd.clone().into()), ..crate::provider_accounts::context(state, &thread.provider)? })
}

/// `box.commits`.
pub async fn commits(state: &AppState, params: BoxCommitsParams) -> Result<BoxCommitsResult, RpcError> {
    let thread = thread(state, params.thread_id)?;
    let mut known = BoxCommitsResult { commits: Vec::new(), members: Default::default() };
    for (path, repo) in Repos::of(&thread, Path::new(&thread.cwd)).each() {
        let commits = work_snapshot::recent_commits(repo).await.map_err(RpcError::internal)?;
        match path {
            "" => known.commits = commits,
            path => drop(known.members.insert(path.to_string(), commits)),
        }
    }
    Ok(known)
}

/// `box.save`.
pub async fn save(state: &AppState, params: BoxSaveParams) -> Result<BoxJobResult, RpcError> {
    let thread = thread(state, params.thread_id)?;
    let known: save::Known = serde_json::from_value(params.known).map_err(RpcError::invalid_params)?;
    let (id, job, generated) = (thread.id, params.job, params.generated);
    let (context, dir) = (context(state, &thread).map_err(RpcError::internal)?, dir(state, id, "save"));
    let run = async move {
        let agent = thread.provider_session_id.as_deref().map(|session_id| save::Agent {
            provider: thread.provider.kind,
            session_id,
            context: &context,
        });
        let manifest = save::prepare(&dir, Repos::of(&thread, Path::new(&thread.cwd)), agent, &generated, &known).await?;
        super::power_loss::write_out(&dir).await;
        Ok(serde_json::to_value(manifest)?)
    };
    state.box_work.job(id, job, run).await
}

fn restored_key(thread: ThreadId) -> String {
    format!("sandbox_restored:{thread}")
}

/// `box.restore`. It only happens once: afterwards the agent has worked on what is there.
pub async fn restore(state: &AppState, params: BoxRestoreParams) -> Result<BoxJobResult, RpcError> {
    let thread = thread(state, params.thread_id)?;
    if let Some(done) = state.store.meta_get(&restored_key(thread.id)).map_err(RpcError::internal)? {
        return Ok(BoxJobResult { done: serde_json::from_str(&done).ok() });
    }
    // Nothing was ever saved: only the conversation goes on.
    let manifest: Option<save::Manifest> = serde_json::from_value(params.manifest).map_err(RpcError::invalid_params)?;
    let (id, job) = (thread.id, params.job);
    let (context, dirs) = (context(state, &thread).map_err(RpcError::internal)?, dir(state, id, "restore"));
    let state = state.clone();
    let work = state.box_work.clone();
    let run = async move {
        let continues = match &manifest {
            Some(manifest) => {
                let repos = Repos::of(&thread, Path::new(&thread.cwd));
                save::restore(&dirs.join(job.to_string()), manifest, repos, &context, &params.known).await?
            }
            None => Continues::Note,
        };
        let saved = manifest.and_then(|manifest| manifest.conversation);
        let session = saved.filter(|saved| continues == Continues::Conversation && saved.provider == thread.provider.kind);
        state.orchestrator.sandbox_continue(id, session.map(|saved| saved.session_id), &params.note)?;
        let done = serde_json::to_value(continues)?;
        state.store.meta_set(&restored_key(id), &done.to_string())?;
        let _ = tokio::fs::remove_dir_all(&dirs).await;
        Ok(done)
    };
    work.job(id, job, run).await
}

/// `box.leave`.
pub async fn leave(state: &AppState, params: BoxLeaveParams) -> Result<Empty, RpcError> {
    let Some(thread) = state.store.thread_get(params.thread_id).map_err(RpcError::internal)? else { return Ok(Empty {}) };
    state.orchestrator.archive_thread(thread.id).await.map_err(RpcError::internal)?;
    for terminal in state.terminals.list(Some(thread.id)) {
        let _ = state.terminals.close(terminal.id);
    }
    if let Err(error) = crate::settle::stop_thread(state, thread.id, &[]).await {
        tracing::warn!(thread_id = %thread.id, %error, "could not stop what a thread left running");
    }
    let _ = tokio::fs::remove_dir_all(dir(state, thread.id, "")).await;
    let project = state.store.project_get(thread.project_id).map_err(RpcError::internal)?;
    // The project's folder holds the repository of every other checkout, so it stays.
    if let Some(project) = project.filter(|project| project.path != thread.cwd && Path::new(&thread.cwd).exists()) {
        let (checkouts, kept) = (Repos::of(&thread, Path::new(&thread.cwd)), Repos::of(&thread, Path::new(&project.path)));
        // The checkout of a group's folder holds those of the other repositories, so it goes last.
        for ((_, checkout), (_, repo)) in checkouts.each().into_iter().zip(kept.each()).rev() {
            if checkout.workdir.exists() {
                repo.worktree_remove(&checkout.workdir, true).await.map_err(RpcError::internal)?;
            }
        }
        if !thread.members.is_empty() {
            let _ = tokio::fs::remove_dir_all(&thread.cwd).await;
        }
    }
    Ok(Empty {})
}

/// `box.redirect`: hand the browser's request to the program that waits for it here.
pub async fn redirect(params: BoxRedirectParams) -> Result<PeerLoginCallbackResult, RpcError> {
    let gone = |error: anyhow::Error| RpcError::invalid_params(error.to_string());
    crate::login_handoff::replay(params.port, &params.path_and_query).await.map_err(gone)
}

/// `box.activity`.
pub fn activity(state: &AppState) -> Result<BoxActivityResult, RpcError> {
    if let Some(home) = &state.box_home {
        home.heard(state.sandboxes.now());
    }
    let threads = state.store.threads_list(None, false).map_err(RpcError::internal)?;
    let count = |number: usize| u32::try_from(number).unwrap_or(u32::MAX);
    let used = |info: &TerminalInfo| {
        state.terminals.get(info.id).is_some_and(|terminal| {
            info.alive && (terminal.foreground_is_shell() == Some(false) || terminal.last_activity().elapsed() < TERMINAL_IDLE)
        })
    };
    let threads = threads.into_iter().map(|thread| {
        let jobs = state.store.runtime_tasks_for_thread(thread.id).map_err(RpcError::internal)?;
        Ok(BoxThreadActivity {
            thread_id: thread.id,
            terminals: count(state.terminals.list(Some(thread.id)).iter().filter(|info| used(info)).count()),
            previews: count(state.previews.live_of_thread(thread.id)),
            jobs: count(jobs.iter().filter(|task| task.status.is_active()).count()),
        })
    });
    Ok(BoxActivityResult { threads: threads.collect::<Result<_, RpcError>>()?, disk: disk(state), visitor_idle_seconds: visitor(state) })
}

/// How long ago a person did something here that isn't a message: at the service, over SSH, or on the box's screen.
fn visitor(state: &AppState) -> Option<u64> {
    let screen = state.screens.person_idle().map(|idle| idle.as_secs());
    let phone = state.phones.person_idle().map(|idle| idle.as_secs());
    elsewhere(state).into_iter().chain(screen).chain(phone).min()
}

fn elsewhere(state: &AppState) -> Option<u64> {
    // The machine that runs the tests has people of its own.
    #[cfg(test)]
    return *state.sandboxes.visitor.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    #[cfg(not(test))]
    {
        let _ = state;
        super::visitor::idle().map(|idle| idle.as_secs())
    }
}

/// The disk with the box's work folder, where checkouts and builds are.
fn disk(state: &AppState) -> Option<BoxDisk> {
    #[cfg(test)]
    if let Some(disk) = *state.sandboxes.box_disk.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) {
        return Some(disk);
    }
    let (free_bytes, total_bytes) = crate::storage::disk_space(&state.paths.root)?;
    Some(BoxDisk { free_bytes, total_bytes })
}

// ---- the files of a save ----

/// Where a part of a save is fetched from ([`routes`]).
pub fn part_path(thread: ThreadId, part: PartName) -> String {
    format!("/box/parts/{thread}/{part}")
}

/// Where a part goes that restore `job` needs.
pub fn restore_path(thread: ThreadId, job: Uuid, part: PartName) -> String {
    format!("/box/restores/{thread}/{job}/{part}")
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/box/parts/{thread}/{part}", get(send_part)).route("/box/restores/{thread}/{job}/{part}", put(take_part))
}

async fn send_part(State(state): State<AppState>, UrlPath((thread, part)): UrlPath<(Uuid, String)>) -> Response {
    let Some(part) = PartName::named(&part) else { return StatusCode::NOT_FOUND.into_response() };
    match tokio::fs::File::open(part.path(&dir(&state, thread, "save"))).await {
        Ok(file) => Body::from_stream(tokio_util::io::ReaderStream::with_capacity(file, 256 * 1024)).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn take_part(
    State(state): State<AppState>,
    UrlPath((thread, job, part)): UrlPath<(Uuid, Uuid, String)>,
    request: Request,
) -> Response {
    let Some(part) = PartName::named(&part) else { return StatusCode::NOT_FOUND.into_response() };
    let path = part.path(&dir(&state, thread, "restore").join(job.to_string()));
    let written = async {
        tokio::fs::create_dir_all(path.parent().context("a part has a folder")?).await?;
        let mut file = tokio::fs::File::create(&path).await?;
        let mut body = request.into_body().into_data_stream();
        while let Some(chunk) = body.next().await {
            file.write_all(&chunk?).await?;
        }
        anyhow::Ok(file.sync_all().await?)
    };
    match written.await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, format!("{error:#}")).into_response(),
    }
}
