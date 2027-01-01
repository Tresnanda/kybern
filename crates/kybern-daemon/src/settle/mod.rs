//! Cleaning up after a thread settles (issue #297, item 3).
//!
//! A thread settles when it is archived, or when it goes to Older, which the desktop calls Done: a person marked it
//! done, or it was inactive for the `older_after` setting's time. The agents that worked for it settle with it. The end
//! of a turn never settles a thread: agents often leave a dev server running on purpose.
//!
//! - `cleanup.thread` lists the processes and ports a settled (or any) thread started (`procs`), and
//!   `cleanup.thread.stop` stops them, all or one with what runs below it. With the project's `stop_on_settle` the
//!   sweep stops them by itself once the thread settles, the way T3 Code stops a thread's actions on settle.
//! - `cleanup.worktrees` lists a project's linked worktrees, `cleanup.worktree.usage` measures one (cached, on the
//!   blocking pool) and `cleanup.worktree.clean` removes its build output (`build_output`), by hand or on archive
//!   with the project's `clean_on_archive`.
//!
//! The sweep records each thread it cleaned up with the time it settled at, so a restart neither forgets a due cleanup
//! nor repeats one, and it waits [`STOP_GRACE`] after a thread went to Done, so an undo finds everything still running.

pub mod build_output;
pub mod procs;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use kybern_protocol::methods::{
    CleanupThreadStopResult, CleanupWorktree, CleanupWorktreeCleanResult, CleanupWorktreeUsage, CleanupWorktreesResult, ProcessAttribution,
    SettledReason, StopSkipped, ThreadCleanup, ThreadProcess,
};
use kybern_protocol::process::NoWindow;
use kybern_protocol::{PermissionMode, Project, ProjectId, ProviderKind, Thread, ThreadCleanupSettings, ThreadId, ThreadStatus};
use kybern_store::SettleRow;

use crate::state::AppState;

pub use procs::THREAD_MARKER;

/// How long a worktree's measured size is answered from the cache.
const USAGE_TTL: Duration = Duration::from_secs(10 * 60);

/// How long a thread is in Done before what it started is stopped.
const STOP_GRACE: chrono::Duration = chrono::Duration::minutes(1);

/// Why a thread counts as settled now, if it does. `row` is its settle row, when it is in Done.
fn settled_reason(status: ThreadStatus, row: Option<&SettleRow>, busy: bool) -> Option<SettledReason> {
    if status == ThreadStatus::Archived {
        return Some(SettledReason::Archived);
    }
    let row = row?;
    (matches!(row.status, ThreadStatus::Idle | ThreadStatus::Failed) && !row.waiting && !busy).then_some(SettledReason::Idle)
}

fn stopped_key(thread_id: ThreadId) -> String {
    format!("settle_stopped:{thread_id}")
}

/// Whether the sweep still owes this thread its cleanup: it settled, and not at the time it was last cleaned up at (a
/// new turn and a new settle owe another).
fn stop_due(row: &SettleRow, busy: bool, last: Option<&str>, now: DateTime<Utc>) -> bool {
    settled_reason(row.status, Some(row), busy).is_some()
        && now.signed_duration_since(row.settled_at) >= STOP_GRACE
        && last != Some(row.settled_at.to_rfc3339().as_str())
}

// ---- processes ----

struct Attributed {
    procs: Vec<procs::Proc>,
    pids: HashSet<u32>,
    ports: HashMap<u32, Vec<u16>>,
}

async fn attribute(state: &AppState, thread_id: ThreadId) -> Result<Option<Attributed>> {
    if !procs::SUPPORTED {
        return Ok(None);
    }
    let harness: HashSet<u32> = state.orchestrator.harness_pids(thread_id).await.into_iter().collect();
    let shells: HashSet<u32> = state.terminals.thread_shell_pids(thread_id).into_iter().collect();
    let ports = crate::previews::discovery::listening_ports().await.unwrap_or_default();
    let procs =
        tokio::task::spawn_blocking(procs::snapshot).await?.ok_or_else(|| anyhow!("Kybern couldn't read this computer's process list."))?;
    let exclusions = procs::Exclusions { protected: procs::own_lineage(&procs), harness, shells };
    let listening: HashSet<u32> = ports.keys().copied().collect();
    let pids = procs::attributed(&procs, &thread_id.to_string(), &exclusions, &listening);
    Ok(Some(Attributed { procs, pids, ports }))
}

fn listed(attributed: &Attributed) -> Vec<ThreadProcess> {
    procs::outermost(&attributed.procs, &attributed.pids)
        .into_iter()
        .filter_map(|root| {
            let proc = attributed.procs.iter().find(|proc| proc.pid == root)?;
            let below = procs::subtree(&attributed.procs, &attributed.pids, root);
            let mut ports: Vec<u16> = below.iter().flat_map(|pid| attributed.ports.get(pid).into_iter().flatten().copied()).collect();
            ports.sort_unstable();
            ports.dedup();
            Some(ThreadProcess {
                pid: root,
                name: proc.name.clone(),
                command: proc.command.clone(),
                cwd: proc.cwd.clone(),
                ports,
                children: u32::try_from(below.len().saturating_sub(1)).unwrap_or(u32::MAX),
            })
        })
        .collect()
}

fn thread(state: &AppState, thread_id: ThreadId) -> Result<Thread> {
    state.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))
}

async fn settled_now(state: &AppState, thread: &Thread) -> Result<Option<SettledReason>> {
    if thread.status == ThreadStatus::Archived {
        return Ok(Some(SettledReason::Archived));
    }
    let Some(row) = state.store.settle_candidates(&[thread.project_id])?.into_iter().find(|row| row.thread_id == thread.id) else {
        return Ok(None);
    };
    let busy = state.orchestrator.thread_busy(thread.id).await;
    Ok(settled_reason(row.status, Some(&row), busy))
}

/// Whether nothing is left to do in this thread: it is archived, done, or gone.
pub async fn is_settled(state: &AppState, thread_id: ThreadId) -> bool {
    match state.store.thread_get(thread_id) {
        Ok(Some(thread)) => matches!(settled_now(state, &thread).await, Ok(Some(_))),
        Ok(None) => true,
        Err(_) => false,
    }
}

/// `cleanup.thread`: what a thread started that still runs.
pub async fn thread_cleanup(state: &AppState, thread_id: ThreadId) -> Result<ThreadCleanup> {
    let thread = thread(state, thread_id)?;
    let settled = settled_now(state, &thread).await?;
    let may_miss = thread.provider.kind == ProviderKind::Codex && thread.permission_mode != PermissionMode::FullAccess;
    let Some(attributed) = attribute(state, thread_id).await? else {
        return Ok(ThreadCleanup {
            thread_id,
            settled,
            attribution: ProcessAttribution::Unavailable,
            processes: Vec::new(),
            may_miss: false,
        });
    };
    Ok(ThreadCleanup { thread_id, settled, attribution: ProcessAttribution::Environment, processes: listed(&attributed), may_miss })
}

/// `cleanup.thread.stop`: stop what a thread started, all of it or the given processes with what runs below them.
/// Only processes attributed to this thread right now are ever signalled.
pub async fn stop_thread(state: &AppState, thread_id: ThreadId, pids: &[u32]) -> Result<CleanupThreadStopResult> {
    thread(state, thread_id)?;
    let mut skipped = Vec::new();
    let mut stopped = Vec::new();
    if let Some(attributed) = attribute(state, thread_id).await? {
        let roots = if pids.is_empty() { procs::outermost(&attributed.procs, &attributed.pids) } else { pids.to_vec() };
        let mut targets: Vec<(u32, u64)> = Vec::new();
        for root in roots {
            if !attributed.pids.contains(&root) {
                skipped.push(StopSkipped { pid: root, reason: "This thread didn't start it, or it already stopped.".into() });
                continue;
            }
            for pid in procs::subtree(&attributed.procs, &attributed.pids, root) {
                if let Some(proc) = attributed.procs.iter().find(|proc| proc.pid == pid)
                    && !targets.iter().any(|(seen, _)| *seen == pid)
                {
                    targets.push((pid, proc.start));
                }
            }
        }
        if !targets.is_empty() {
            tracing::info!(%thread_id, count = targets.len(), "stopping what a thread started");
        }
        stopped = procs::stop(&targets).await;
        for (pid, _) in &targets {
            if !stopped.contains(pid) {
                skipped.push(StopSkipped { pid: *pid, reason: "It kept running after it was asked to stop and then killed.".into() });
            }
        }
    }
    let cleanup = thread_cleanup(state, thread_id).await?;
    Ok(CleanupThreadStopResult { stopped, skipped, cleanup })
}

// ---- the sweep ----

/// One pass, from the maintenance sweep: clean up after threads archived since the last pass, and after threads that
/// went to Done.
pub async fn sweep(state: &AppState) {
    // Shared MCP servers nobody has used for a while (design mcp-gateway §7).
    state.native_tools.mcp().pool.sweep_idle().await;
    let settings = state.settings.get();
    for thread_id in state.orchestrator.take_settled_archives() {
        let Ok(Some(thread)) = state.store.thread_get(thread_id) else { continue };
        let cleanup = settings.cleanup_for(&thread.project_id.to_string());
        if cleanup.stop_on_settle
            && let Err(error) = stop_thread(state, thread_id, &[]).await
        {
            tracing::warn!(%thread_id, %error, "could not stop what an archived thread started");
        }
        if cleanup.clean_on_archive {
            clean_thread_worktree(&thread, &cleanup).await;
        }
    }
    let projects: Vec<ProjectId> =
        settings.thread_cleanup.iter().filter(|(_, cleanup)| cleanup.stop_on_settle).filter_map(|(id, _)| id.parse().ok()).collect();
    let rows = match state.store.settle_candidates(&projects) {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "could not read threads that may have settled");
            return;
        }
    };
    let now = Utc::now();
    for row in rows {
        let last = state.store.meta_get(&stopped_key(row.thread_id)).ok().flatten();
        // Cheap checks first; whether the session is busy only matters for a thread that is otherwise due.
        if !stop_due(&row, false, last.as_deref(), now) || state.orchestrator.thread_busy(row.thread_id).await {
            continue;
        }
        match stop_thread(state, row.thread_id, &[]).await {
            Ok(result) => {
                if !result.stopped.is_empty() {
                    tracing::info!(thread_id = %row.thread_id, count = result.stopped.len(), "stopped what a settled thread started");
                }
                if let Err(error) = state.store.meta_set(&stopped_key(row.thread_id), &row.settled_at.to_rfc3339()) {
                    tracing::warn!(%error, "could not record a settled thread's cleanup");
                }
            }
            Err(error) => tracing::warn!(thread_id = %row.thread_id, %error, "could not stop what a settled thread started"),
        }
    }
}

async fn clean_thread_worktree(thread: &Thread, cleanup: &ThreadCleanupSettings) {
    let Some(worktree) = &thread.worktree else { return };
    let path = PathBuf::from(&worktree.path);
    // Group threads keep one worktree per member inside their container.
    let roots: Vec<PathBuf> = if thread.members.is_empty() {
        vec![path]
    } else {
        std::fs::read_dir(&path)
            .map(|entries| entries.flatten().map(|entry| entry.path()).filter(|path| path.join(".git").is_file()).collect())
            .unwrap_or_default()
    };
    for root in roots.into_iter().filter(|root| root.join(".git").is_file()) {
        let names = cleanup.folders();
        let cleaned = tokio::task::spawn_blocking(move || build_output::clean(&root, &names)).await;
        match cleaned {
            Ok(cleaned) => {
                tracing::info!(thread_id = %thread.id, freed = cleaned.freed_bytes, kept = cleaned.skipped.len(), "cleaned an archived thread's build output")
            }
            Err(error) => tracing::warn!(thread_id = %thread.id, %error, "could not clean an archived thread's build output"),
        }
    }
    forget_usage(Path::new(&worktree.path));
}

// ---- worktrees ----

/// `git worktree list` of one repository: each linked worktree's path and branch. The main checkout is left out.
fn linked_worktrees(repo: &Path) -> Vec<(PathBuf, Option<String>)> {
    let Ok(output) =
        std::process::Command::new("git").no_window().arg("-C").arg(repo).args(["worktree", "list", "--porcelain", "-z"]).output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut current: Option<(PathBuf, Option<String>)> = None;
    let mut first = true;
    for field in output.stdout.split(|byte| *byte == 0).map(String::from_utf8_lossy) {
        if field.is_empty() {
            if let Some(entry) = current.take()
                && !std::mem::replace(&mut first, false)
            {
                out.push(entry);
            }
        } else if let Some(path) = field.strip_prefix("worktree ") {
            current = Some((PathBuf::from(path), None));
        } else if let (Some(branch), Some(entry)) = (field.strip_prefix("branch "), current.as_mut()) {
            entry.1 = Some(branch.trim_start_matches("refs/heads/").to_string());
        } else if field == "prunable" || field.starts_with("prunable ") {
            current = None;
        }
    }
    out.into_iter().filter(|(path, _)| path.is_dir()).collect()
}

fn project_repos(project: &Project) -> Vec<PathBuf> {
    let root = PathBuf::from(&project.path);
    if project.members.is_empty() {
        return if project.is_git { vec![root] } else { Vec::new() };
    }
    project.members.iter().map(|member| if member.path == "." { root.clone() } else { root.join(&member.path) }).collect()
}

/// `cleanup.worktrees`: a project's linked worktrees, with the thread in each.
pub async fn worktrees(state: &AppState, project_id: ProjectId) -> Result<CleanupWorktreesResult> {
    let project = state.store.project_get(project_id)?.ok_or_else(|| anyhow!("project not found"))?;
    let repos = project_repos(&project);
    let found = tokio::task::spawn_blocking(move || repos.iter().flat_map(|repo| linked_worktrees(repo)).collect::<Vec<_>>()).await?;
    let threads = state.store.threads_list(Some(project_id), true)?;
    let rows: HashMap<ThreadId, SettleRow> =
        state.store.settle_candidates(&[project_id])?.into_iter().map(|row| (row.thread_id, row)).collect();
    let mut out = Vec::new();
    for (path, branch) in found {
        let owner = threads.iter().filter(|thread| thread.subagent.is_none()).find(|thread| {
            thread.worktree.as_ref().is_some_and(|worktree| {
                let root = Path::new(&worktree.path);
                path == root || path.parent() == Some(root)
            })
        });
        let settled = owner.and_then(|thread| settled_reason(thread.status, rows.get(&thread.id), false));
        out.push(CleanupWorktree {
            path: path.display().to_string(),
            branch,
            thread_id: owner.map(|thread| thread.id),
            thread_title: owner.map(|thread| thread.title.clone()),
            settled,
        });
    }
    Ok(CleanupWorktreesResult { worktrees: out })
}

/// The project a linked worktree belongs to. Only paths `cleanup.worktrees` lists are ever measured or cleaned.
async fn known_worktree(state: &AppState, path: &str) -> Result<(PathBuf, ThreadCleanupSettings)> {
    let wanted = std::fs::canonicalize(path).map_err(|_| anyhow!("This worktree folder no longer exists."))?;
    let projects = state.store.projects_list()?;
    let settings = state.settings.get();
    let found = tokio::task::spawn_blocking(move || {
        projects.into_iter().find_map(|project| {
            project_repos(&project)
                .iter()
                .flat_map(|repo| linked_worktrees(repo))
                .any(|(linked, _)| std::fs::canonicalize(&linked).is_ok_and(|linked| linked == wanted))
                .then(|| (wanted.clone(), project.id))
        })
    })
    .await?;
    let (root, project_id) = found.ok_or_else(|| anyhow!("Kybern only cleans worktrees of your projects, never a main checkout."))?;
    Ok((root, settings.cleanup_for(&project_id.to_string())))
}

fn usage_cache() -> &'static Mutex<HashMap<PathBuf, (Instant, CleanupWorktreeUsage)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, CleanupWorktreeUsage)>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn forget_usage(path: &Path) {
    let mut cache = usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.retain(|cached, _| !cached.starts_with(path) && std::fs::canonicalize(path).map_or(true, |path| !cached.starts_with(path)));
}

fn usage_of(root: &Path, measured: build_output::Measured) -> CleanupWorktreeUsage {
    CleanupWorktreeUsage {
        path: root.display().to_string(),
        total_bytes: measured.total_bytes,
        build_output_bytes: measured.folders.iter().map(|folder| folder.bytes).sum(),
        folders: measured.folders,
        measured_at: Utc::now(),
    }
}

/// `cleanup.worktree.usage`: a worktree's size and its build output's, from the cache unless asked to measure again.
pub async fn usage(state: &AppState, path: &str, refresh: bool) -> Result<CleanupWorktreeUsage> {
    let (root, cleanup) = known_worktree(state, path).await?;
    if !refresh
        && let Some((at, usage)) = usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&root)
        && at.elapsed() < USAGE_TTL
    {
        return Ok(usage.clone());
    }
    let names = cleanup.folders();
    let measured_root = root.clone();
    let usage = usage_of(&root, tokio::task::spawn_blocking(move || build_output::measure(&measured_root, &names)).await?);
    usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(root, (Instant::now(), usage.clone()));
    Ok(usage)
}

/// `cleanup.worktree.clean`: remove a worktree's build output, keeping everything a guard protects.
pub async fn clean(state: &AppState, path: &str) -> Result<CleanupWorktreeCleanResult> {
    let (root, cleanup) = known_worktree(state, path).await?;
    let names = cleanup.folders();
    let cleaned_root = root.clone();
    let (cleaned, measured) = tokio::task::spawn_blocking(move || {
        let cleaned = build_output::clean(&cleaned_root, &names);
        (cleaned, build_output::measure(&cleaned_root, &names))
    })
    .await?;
    let usage = usage_of(&root, measured);
    usage_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(root.clone(), (Instant::now(), usage.clone()));
    Ok(CleanupWorktreeCleanResult {
        path: root.display().to_string(),
        removed: cleaned.removed,
        skipped: cleaned.skipped,
        freed_bytes: cleaned.freed_bytes,
        volume_freed_bytes: cleaned.volume_freed_bytes,
        snapshots_may_hold: cfg!(target_os = "macos"),
        usage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use kybern_protocol::ProviderInstance;
    use kybern_store::Store;
    use uuid::Uuid;

    /// A store file with one project and one idle thread.
    fn store_with_idle_thread(path: &Path) -> (ProjectId, ThreadId) {
        let store = Store::open(path).unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "demo".into(),
            path: "/tmp/demo".into(),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        let thread = Thread {
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "dev server".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            done_at: None,
            latest_reply_preview: None,
            sandbox: None,
            subagent: None,
            delegation: None,
            members: Vec::new(),
        };
        store.thread_upsert(&thread).unwrap();
        (project.id, thread.id)
    }

    #[test]
    fn a_done_thread_is_cleaned_up_once_after_the_grace_with_its_agents_and_across_a_restart() {
        let dir = std::env::temp_dir().join(format!("kybern-settle-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.sqlite");
        let (project, thread) = store_with_idle_thread(&path);
        let store = Store::open(&path).unwrap();
        let mut agent = store.thread_get(thread).unwrap().unwrap();
        agent.id = Uuid::now_v7();
        agent.parent_thread_id = Some(thread);
        store.thread_upsert(&agent).unwrap();
        assert!(store.settle_candidates(&[project]).unwrap().is_empty(), "a finished turn settles nothing");

        let marked = Utc::now();
        store.thread_set_done(thread, true, None, marked).unwrap();
        let row =
            |store: &Store, id: ThreadId| store.settle_candidates(&[project]).unwrap().into_iter().find(|row| row.thread_id == id).unwrap();
        let done = row(&store, thread);
        assert_eq!(row(&store, agent.id).settled_at, done.settled_at, "its agents settle with it");
        let later = marked + STOP_GRACE;
        assert!(!stop_due(&done, false, None, marked + chrono::Duration::seconds(30)), "an undo still finds everything running");
        assert!(stop_due(&done, false, None, later));
        assert!(!stop_due(&done, true, None, later), "a busy session hasn't settled");
        assert!(!stop_due(&SettleRow { waiting: true, ..done.clone() }, false, None, later));

        // The sweep records the settle it handled; after a restart it isn't owed again.
        store.meta_set(&stopped_key(thread), &done.settled_at.to_rfc3339()).unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        let last = store.meta_get(&stopped_key(thread)).unwrap();
        assert!(!stop_due(&row(&store, thread), false, last.as_deref(), later), "once per settle");
        store.thread_set_done(thread, false, None, later).unwrap();
        assert!(store.settle_candidates(&[project]).unwrap().is_empty(), "taken back");
        store.thread_set_done(thread, true, None, later).unwrap();
        assert!(stop_due(&row(&store, thread), false, last.as_deref(), later + STOP_GRACE), "done again");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn archived_and_done_threads_are_settled_and_a_working_one_is_not() {
        let row =
            |status| SettleRow { thread_id: Uuid::now_v7(), project_id: Uuid::now_v7(), status, settled_at: Utc::now(), waiting: false };
        assert_eq!(settled_reason(ThreadStatus::Archived, None, false), Some(SettledReason::Archived));
        assert_eq!(settled_reason(ThreadStatus::Idle, None, false), None);
        assert_eq!(settled_reason(ThreadStatus::Idle, Some(&row(ThreadStatus::Idle)), false), Some(SettledReason::Idle));
        assert_eq!(settled_reason(ThreadStatus::Running, Some(&row(ThreadStatus::Running)), false), None);
    }
}
