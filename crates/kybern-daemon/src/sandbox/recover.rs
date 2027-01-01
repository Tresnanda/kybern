//! What a person can do when a sandbox failed, and what a vanished one took with it.
//!
//! [`retry`] asks for the box again. [`run_here`] is the only way from a sandbox to this machine, and only the user calls
//! it: whatever goes wrong with a box, its thread stays a sandbox thread and its messages wait. Both leave each waiting
//! message in its place in the queue, and with one owner.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use kybern_git::Repo;
use kybern_protocol::methods::BoxLeave;
use kybern_protocol::*;
use kybern_store::{BoxThreadRow, SandboxBoxRow};
use serde_json::json;
use uuid::Uuid;

use super::fill::Start;
use super::life::Event;
use super::link::Link;
use super::place::{self, Given};
use super::save::Repos;
use super::{Ready, keep, refusal, services, set_stage, unsupported};
use crate::orchestrator::group_git::member_dir;
use crate::state::AppState;

// ---- try again ----

/// `sandbox.retry`.
pub async fn retry(state: &AppState, params: SandboxRetryParams) -> Result<Thread, RpcError> {
    let _moving = state.sandboxes.moving.lock().await;
    let thread = keep::sandbox_thread(state, params.thread_id)?;
    in_use(&thread)?;
    let queue = state.store.queue_list(Some(thread.id)).map_err(RpcError::internal)?;
    let again = match thread.sandbox.as_ref().map(|sandbox| sandbox.stage) {
        Some(SandboxStage::Failed) => true,
        Some(SandboxStage::Deleted) => !queue.is_empty(),
        // One that works or sleeps isn't woken by it, unless its first message was kept back.
        _ => place::held(&state.store, thread.id).is_some(),
    };
    if !again {
        return Ok(thread);
    }
    if let Some(place) = state.sandboxes.place(thread.id) {
        super::paused::asked(state, place.box_id, true);
    }
    state.orchestrator.sandbox_goes_on(thread.id);
    for message in queue {
        // The box said no to it, so it doesn't have it.
        if matches!(place::given(&state.store, message.id), Ok(Given::Refused)) {
            place::mark(state, message.id, Given::No).map_err(RpcError::internal)?;
        }
    }
    // Does nothing while the thread has a box.
    state.orchestrator.sandbox_revive(thread.id).map_err(crate::rpc::bad)?;
    state.sandboxes.message_waits(thread.id);
    keep::sandbox_thread(state, thread.id)
}

fn in_use(thread: &Thread) -> Result<(), RpcError> {
    if thread.status == ThreadStatus::Archived {
        let problem = unsupported("the thread is archived").with_copy("This thread is archived", "Unarchive it, then try again.");
        return Err(refusal(&problem));
    }
    Ok(())
}

// ---- run on this computer ----

/// Where a thread goes on here.
pub struct NewHome {
    pub cwd: String,
    pub worktree: Option<WorktreeInfo>,
    /// The repositories of a group there.
    pub members: Vec<ThreadMember>,
    pub permission_mode: Option<PermissionMode>,
    /// What its agent reads first.
    pub note: Option<String>,
}

/// `sandbox.run_here`.
pub async fn run_here(state: &AppState, params: SandboxRunHereParams) -> Result<SandboxRunHereResult, RpcError> {
    let _moving = state.sandboxes.moving.lock().await;
    let place = state.sandboxes.place(params.thread_id);
    // No message is on its way to the box from here on.
    let _delivery = match &place {
        Some(place) => Some(place.delivery.lock().await),
        None => None,
    };
    let thread = keep::sandbox_thread(state, params.thread_id)?;
    in_use(&thread)?;
    if !matches!(thread.sandbox.as_ref().map(|sandbox| sandbox.stage), Some(SandboxStage::Failed | SandboxStage::Deleted)) {
        return Err(refusal(&still_works()));
    }

    let places = state.store.sandbox_places_of(thread.id).map_err(RpcError::internal)?;
    let last = places.first().ok_or_else(|| refusal(&super::box_gone()))?;
    let saved = places.iter().find_map(|place| Some((keep::saved_work(place)?, place.saved_at)));
    let current = state.store.sandbox_box_of(thread.id).map_err(RpcError::internal)?.map(|(row, _)| row);
    let unsaved_from = keep::worked_since(state, last);
    let mut left_behind = unsaved_from.is_some() || last.data["lost"]["work_lost"] == true;
    if let Some(row) = current.as_ref().filter(|row| row.service_box_id.is_some()) {
        // A message that was offered to a box nobody reaches may be at work there.
        let queue = state.store.queue_list(Some(thread.id)).map_err(RpcError::internal)?;
        let may_run = queue.iter().any(|message| matches!(place::given(&state.store, message.id), Ok(Given::Offered | Given::Theirs)));
        left_behind |= may_run || (keep::unsaved(row).contains(&thread.id) && !keep::waits_for_restore(last));
        if left_behind && !params.leave_unsaved {
            return Err(refusal(&unsaved(saved.as_ref().and_then(|(_, at)| *at))));
        }
    }

    let project = state.store.project_get(thread.project_id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let base = super::base_branch(last);
    let wanted = params.use_worktree.or(project.worktrees_default).unwrap_or(state.settings.get().worktrees_default);
    let repos = Repos::of(&thread, Path::new(&project.path));
    let has_base = base.is_some() || thread.members.iter().any(|member| member.base_branch.is_some());
    let mut own = Vec::new();
    let worktree = if saved.is_some() || has_base || wanted {
        let (path, branch) = free_worktree(state, &project, &repos, thread.id).await;
        let made = match &saved {
            Some((saved, _)) => {
                let folder = path.parent().map(std::fs::create_dir_all).transpose().context("make the folder for worktrees");
                match folder {
                    Ok(_) => keep::check_out_at(state, &project, last, saved, &path, &branch).await,
                    Err(error) => Err(error),
                }
            }
            None => add_worktrees(&project, &thread, &repos, &path, &branch, base.as_deref()).await.map(|()| Vec::new()),
        };
        own = made.map_err(|error| refusal(&no_folder(&error)))?;
        Some((path, branch))
    } else {
        None
    };

    let cwd = worktree.as_ref().map_or_else(|| project.path.clone(), |(path, _)| path.to_string_lossy().into_owned());
    let left_out = saved.as_ref().map(|(saved, _)| keep::left_out(saved.left_out())).unwrap_or_default();
    let restored_from = saved.as_ref().and_then(|(_, at)| *at);
    let moved = async {
        let had_turns = state.store.latest_turn_id(thread.id)?.is_some();
        let note = match had_turns {
            true => Some(state.orchestrator.sandbox_handoff(thread.id, &note_for_here(&cwd, saved.is_some(), !own.is_empty())).await?),
            false => None,
        };
        let home = NewHome {
            cwd: cwd.clone(),
            worktree: worktree
                .as_ref()
                .map(|(path, branch)| WorktreeInfo { path: path.to_string_lossy().into_owned(), branch: branch.clone() }),
            members: members_at(&thread, last, worktree.as_ref()),
            permission_mode: params.permission_mode,
            note,
        };
        let told = told(restored_from, worktree.is_some(), left_behind, had_turns, &left_out, &own);
        state.orchestrator.sandbox_go_home(&thread, home, told)
    };
    let moved = match moved.await {
        Ok(moved) => moved,
        Err(error) => {
            if let Some((path, branch)) = &worktree {
                remove_worktrees(&repos, path, branch).await;
            }
            return Err(crate::rpc::bad(error));
        }
    };
    put_aside(state, thread.id);
    if let Some(row) = current {
        leave_box(state, &row, thread.id, place.as_ref().map(|place| place.ready.borrow().clone()));
    }
    Ok(SandboxRunHereResult { thread: moved, restored_from, work_left_behind: left_behind, left_out })
}

fn still_works() -> Problem {
    Problem::new(ProblemKind::Conflict, "the sandbox works or is starting")
        .with_subject(sandbox_subjects::UNSUPPORTED)
        .with_copy("This sandbox is in use", "Delete the sandbox first, which saves its work.")
}

fn unsaved(saved_at: Option<DateTime<Utc>>) -> Problem {
    let hint = match saved_at {
        Some(at) => {
            format!("What the agent did after {} isn't saved, and would be deleted with the sandbox.", shown_time(at))
        }
        None => "What the agent did there isn't saved, and would be deleted with the sandbox.".into(),
    };
    Problem::new(ProblemKind::Conflict, "the sandbox has work that isn't saved here")
        .with_subject(sandbox_subjects::UNSAVED)
        .with_copy("Some work is only in this sandbox", hint)
        .with_action(super::retry_action())
        .with_secondary(ProblemAction::new(SANDBOX_RUN_HERE_ACTION, "Go on without it").with_params(json!({ "leave_unsaved": true })))
}

fn no_folder(error: &anyhow::Error) -> Problem {
    Problem::new(ProblemKind::Internal, format!("{error:#}"))
        .with_subject(sandbox_subjects::UNSUPPORTED)
        .with_copy("Kybern couldn't make a worktree for this thread", "Try again; your messages and the saved work are kept.")
        .with_action(super::run_here_action())
}

/// The name a worktree of this thread has here, or another one when it is taken.
async fn free_worktree(state: &AppState, project: &Project, repos: &Repos, thread: ThreadId) -> (PathBuf, String) {
    let folder = state.paths.worktrees.join(crate::orchestrator::worktree_label(&project.name));
    let named = |name: &str| (folder.join(name), format!("kybern/{name}"));
    let own = named(&thread.to_string());
    let mut free = !own.0.exists();
    for (_, repo) in repos.each() {
        free &= repo.rev_parse(&format!("refs/heads/{}", own.1)).await.is_err();
    }
    if free {
        return own;
    }
    named(&format!("sandbox-{}", &Uuid::new_v4().simple().to_string()[..8]))
}

/// The members of a group thread where it goes on: in worktrees of `worktree`, or in the project's folder.
fn members_at(thread: &Thread, place: &BoxThreadRow, worktree: Option<&(PathBuf, String)>) -> Vec<ThreadMember> {
    let at = |mut member: ThreadMember| {
        if member.included
            && let Some((path, branch)) = worktree
        {
            let path = member_dir(path, &member.path).to_string_lossy().into_owned();
            member.worktree = Some(WorktreeInfo { path, branch: branch.clone() });
            let start = serde_json::from_value::<Start>(keep::start_in(&place.data, &member.path).clone()).ok();
            member.base_commit = start.and_then(|start| start.head()).or(member.base_commit);
        }
        member
    };
    thread.members.iter().cloned().map(at).collect()
}

/// A worktree of the project's repository; for a group a folder with one of each.
async fn add_worktrees(project: &Project, thread: &Thread, repos: &Repos, path: &Path, branch: &str, base: Option<&str>) -> Result<()> {
    for (member, repo) in repos.each() {
        let own = thread.members.iter().find(|own| own.path == member).and_then(|own| own.base_branch.as_deref());
        if let Err(error) = add_worktree(repo, &in_folder(path, member), branch, own.or(base)).await {
            remove_worktrees(repos, path, branch).await;
            return Err(error.context(format!("add a worktree{}", super::save::named(member))));
        }
    }
    if matches!(repos, Repos::Group { .. }) {
        crate::orchestrator::group_git::copy_own_files(project, path).await;
    }
    Ok(())
}

async fn remove_worktrees(repos: &Repos, path: &Path, branch: &str) {
    for (member, repo) in repos.each().into_iter().rev() {
        let there = in_folder(path, member);
        if there.exists() {
            let _ = repo.worktree_remove(&there, true).await;
            let _ = repo.delete_branch(branch, true).await;
        }
    }
    if matches!(repos, Repos::Group { .. }) {
        let _ = std::fs::remove_dir_all(path);
    }
}

/// Where a repository lies in a checkout of its project: the checkout itself where there is only one.
fn in_folder(path: &Path, member: &str) -> PathBuf {
    if member.is_empty() { path.to_path_buf() } else { member_dir(path, member) }
}

async fn add_worktree(repo: &Repo, path: &Path, branch: &str, base: Option<&str>) -> Result<()> {
    std::fs::create_dir_all(path.parent().context("a worktree needs a parent folder")?)?;
    let added = repo.worktree_add(path, branch, base).await;
    if added.is_err() {
        // It can fail after it made the folder and the branch, which are both new.
        let _ = repo.worktree_remove(path, true).await;
        let _ = std::fs::remove_dir_all(path);
        let _ = repo.worktree_prune().await;
        let _ = repo.delete_branch(branch, true).await;
    }
    added
}

fn note_for_here(cwd: &str, restored: bool, own: bool) -> String {
    let files = match restored {
        true => "The files are as they were when the sandbox was last saved.",
        false => "Nothing the sandbox changed is here.",
    };
    let own = match own {
        true => {
            " Files that can start programs (agent settings, hooks, env files) are the project's own version, on purpose: don't bring the \
             sandbox's versions back without asking the user."
        }
        false => "",
    };
    format!("\nThis ran in a cloud sandbox before. It goes on in `{cwd}` on the user's own computer now. {files}{own}\n")
}

/// What the thread says about the move.
fn told(
    saved: Option<DateTime<Utc>>,
    worktree: bool,
    left_behind: bool,
    had_turns: bool,
    left_out: &[SandboxLeftOut],
    own: &[String],
) -> String {
    let mut text = match (saved, worktree) {
        (Some(at), _) => format!("This thread left its sandbox and goes on in a new worktree, with the work saved on {}.", shown_time(at)),
        (None, true) => "This thread left its sandbox and goes on in a new worktree.".into(),
        (None, false) => "This thread left its sandbox and goes on in the project's folder.".to_string(),
    };
    if left_behind {
        text.push_str(match saved {
            Some(_) => " What the agent did in the sandbox after that was left behind.",
            None => " What the agent did in the sandbox was left behind.",
        });
    }
    if let Some(names) = names(left_out) {
        text.push_str(&format!(" These files weren't saved and were left behind: {names}."));
    }
    if let Some(own) = own_versions(own) {
        text.push_str(&format!(" {own}"));
    }
    if had_turns {
        text.push_str(" The agent starts again from a summary of this thread.");
    }
    text
}

/// Which files a worktree with the sandbox's work doesn't have from it.
pub fn own_versions(paths: &[String]) -> Option<String> {
    let names = few(&paths.iter().map(String::as_str).collect::<Vec<_>>())?;
    Some(format!("Files that can start programs are the project's own, not the sandbox's: {names}."))
}

fn names(left_out: &[SandboxLeftOut]) -> Option<String> {
    few(&left_out.iter().filter(|file| file.reason != "stash").map(|file| file.path.as_str()).collect::<Vec<_>>())
}

/// A few of the files, and how many more there are. Short enough for a sentence.
fn few(named: &[&str]) -> Option<String> {
    const LONGEST: usize = 100;
    let mut list = String::new();
    let mut shown = 0;
    for path in named {
        // The box chose these names.
        let path: String = path.chars().filter(|c| !c.is_control()).collect();
        if list.len() + path.len() > LONGEST {
            break;
        }
        list.push_str(if shown == 0 { "" } else { ", " });
        list.push_str(&path);
        shown += 1;
    }
    match (shown, named.len() - shown) {
        (0, 0) => None,
        (0, 1) => Some("one file".into()),
        (0, more) => Some(format!("{more} files")),
        (_, 0) => Some(list),
        (_, more) => Some(format!("{list}, and {more} more")),
    }
}

/// In this machine's time zone, as a person says it.
fn shown_time(at: DateTime<Utc>) -> String {
    at.with_timezone(&chrono::Local).format("%-d %B at %H:%M").to_string()
}

/// The box goes on without the thread, or is deleted when it was the last one.
fn leave_box(state: &AppState, row: &SandboxBoxRow, thread: ThreadId, ready: Option<Ready>) {
    let noted = state.store.sandbox_box_update(row.id, |row| match row.data["left"].as_array_mut() {
        Some(left) => left.push(json!(thread)),
        None => row.data["left"] = json!([thread]),
    });
    if let Err(error) = noted {
        tracing::warn!(target: "kybern::sandbox", box_id = %row.id, %error, "could not note that a thread left a box");
    }
    state.sandboxes.leave(row.id, thread);
    if let Some(Ready::Up(link)) = ready {
        tokio::spawn(clear_left(state.clone(), row.id, link));
    }
    // The keeper looks at who is left.
    state.sandboxes.tell(row.id, Event::Tick);
}

/// Have a box stop and remove the threads that went on here. They may still work there.
pub async fn clear_left(state: AppState, box_id: Uuid, link: Arc<Link>) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    let left: Vec<ThreadId> = serde_json::from_value(row.data["left"].clone()).unwrap_or_default();
    for thread_id in left {
        if let Err(error) = link.call_typed::<BoxLeave>(&BoxLeaveParams { thread_id }).await {
            tracing::info!(target: "kybern::sandbox", %box_id, %thread_id, %error, "a box kept a thread that left it");
            continue;
        }
        let forgotten = state.store.sandbox_box_update(box_id, |row| {
            if let Some(left) = row.data["left"].as_array_mut() {
                left.retain(|id| *id != json!(thread_id));
            }
        });
        if let Err(error) = forgotten {
            tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not note that a box forgot a thread");
        }
    }
}

// ---- a box that vanished ----

/// What one thread of it lost.
pub struct Loss {
    pub thread: ThreadId,
    /// `None`: it never did anything there.
    lost: Option<(SandboxLost, Problem)>,
}

impl Loss {
    pub fn work_lost(&self) -> bool {
        self.lost.as_ref().is_some_and(|(lost, _)| lost.work_lost)
    }
}

/// Compare what was saved last with what is known to have happened since. Asked before the threads leave the box.
pub fn losses(state: &AppState, row: &SandboxBoxRow, now: DateTime<Utc>) -> Vec<Loss> {
    let unsaved = keep::unsaved(row);
    let service = services::name(&row.service);
    let places = state.store.sandbox_box_threads(row.id).unwrap_or_default();
    let of = |place: kybern_store::BoxThreadRow| {
        let turn = keep::worked_since(state, &place);
        // What waits to be put into the box is here.
        let work_lost = turn.is_some() || (unsaved.contains(&place.thread_id) && !keep::waits_for_restore(&place));
        let saved = keep::saved_work(&place);
        let since = place.saved_at.filter(|_| work_lost && saved.is_some()).map(|saved_at| turn.unwrap_or(saved_at));
        let lost = (work_lost || saved.is_some()).then_some(SandboxLost { found_at: now, work_lost, since });
        let left_out = saved.map(|saved| keep::left_out(saved.left_out())).unwrap_or_default();
        Loss { thread: place.thread_id, lost: lost.map(|lost| (lost.clone(), vanished(service, &lost, &left_out))) }
    };
    places.into_iter().map(of).collect()
}

/// Say it in the thread, before the thread shows that its box is gone.
pub fn tell_loss(state: &AppState, box_id: Uuid, loss: &Loss) {
    let Some((lost, problem)) = &loss.lost else { return };
    let kept = state.store.sandbox_box_thread_update(box_id, loss.thread, |place| place.data["lost"] = json!(lost));
    if let Err(error) = kept {
        tracing::warn!(target: "kybern::sandbox", thread_id = %loss.thread, %error, "could not note what a thread lost");
    }
    let text = format!("{}. {}", problem.title.as_deref().unwrap_or_default(), problem.hint.as_deref().unwrap_or_default());
    state.orchestrator.sandbox_lost_notice(loss.thread, text, problem.clone(), lost);
}

/// A thread that lost nothing goes on in a new sandbox when a message waits; one that did asks first.
pub fn go_on(state: &AppState, loss: Loss) {
    let thread = loss.thread;
    // An agent's parent hears of it instead, and starts another one if it wants to.
    if !place::has_waiting(&state.store, thread) || state.orchestrator.works_for_a_parent(thread) {
        return;
    }
    let Some((_, problem)) = loss.lost.filter(|(lost, _)| lost.work_lost) else { return revive(state, thread) };
    // The message was written for work that isn't there any more.
    let shown = state.orchestrator.update_sandbox(thread, |thread| {
        let Some(sandbox) = thread.sandbox.as_mut().filter(|sandbox| sandbox.box_id.is_none()) else { return false };
        set_stage(sandbox, SandboxStage::Failed);
        sandbox.problem = Some(problem);
        true
    });
    if let Err(error) = shown {
        tracing::warn!(target: "kybern::sandbox", thread_id = %thread, %error, "could not update a sandbox thread");
    }
}

/// A message waits in a thread without a box.
pub fn revive(state: &AppState, thread: ThreadId) {
    if let Err(error) = state.orchestrator.sandbox_revive(thread) {
        tracing::warn!(target: "kybern::sandbox", thread_id = %thread, error = format!("{error:#}"), "could not get a new box");
    }
}

fn vanished(service: &str, lost: &SandboxLost, left_out: &[SandboxLeftOut]) -> Problem {
    let hint = match (lost.work_lost, lost.since) {
        (true, Some(since)) => {
            format!("What the agent did after {} is lost. Everything before that is saved.", shown_time(since))
        }
        (true, None) => "Nothing was saved yet, so what the agent did there is lost.".into(),
        (false, _) => match names(left_out) {
            Some(names) => format!("The work is saved, without these files: {names}."),
            None => "Nothing was lost. The work is saved.".into(),
        },
    };
    Problem::new(ProblemKind::NotFound, format!("{service} doesn't have the sandbox any more, and Kybern didn't delete it"))
        .with_subject(sandbox_subjects::BOX_GONE)
        .with_copy(format!("This sandbox no longer exists at {service}"), hint)
        .with_action(super::retry_action())
        .with_secondary(super::run_here_action())
}

/// Messages that the box put in the queue itself were for the agent in that box. What they say is the box's word, so they
/// go nowhere else, neither to an agent here nor to another box; the thread says what they were.
pub fn put_aside(state: &AppState, thread: ThreadId) {
    let queue = state.store.queue_list(Some(thread)).unwrap_or_default();
    let mut aside = Vec::new();
    for message in queue.into_iter().filter(|message| matches!(place::given(&state.store, message.id), Ok(Given::Theirs))) {
        match state.orchestrator.remove_queued(thread, message.id) {
            Ok(()) => aside.push(message.message.plain_text()),
            Err(error) => {
                tracing::warn!(target: "kybern::sandbox", thread_id = %thread, %error, "could not take a box's message out of the queue")
            }
        }
    }
    if !aside.is_empty() {
        state.orchestrator.sandbox_notice(thread, not_sent(&aside), None);
    }
}

fn not_sent(messages: &[String]) -> String {
    const SHOWN: usize = 3;
    const LONGEST: usize = 300;
    let quoted = messages.iter().take(SHOWN).map(|text| {
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let short: String = line.chars().filter(|c| !c.is_control()).take(LONGEST).collect();
        format!("“{short}{}”", if line.chars().count() > LONGEST { "…" } else { "" })
    });
    let quoted = quoted.collect::<Vec<_>>().join(", ");
    match messages.len() {
        1 => format!("A message still waited in the sandbox and won't be sent: {quoted}"),
        count if count <= SHOWN => format!("{count} messages still waited in the sandbox and won't be sent: {quoted}"),
        count => format!("{count} messages still waited in the sandbox and won't be sent: {quoted}, and {} more", count - SHOWN),
    }
}
