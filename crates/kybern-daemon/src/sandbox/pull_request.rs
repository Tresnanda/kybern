//! "Create pull request" for a sandbox thread: its work comes from the box, and this machine pushes it and opens the pull
//! request with the user's own login. The agent's own tool goes the same way (`orchestrator/sandbox_tools.rs`).

use std::path::Path;

use kybern_git::work_snapshot::{is_object_id, is_plain_branch_name};
use kybern_protocol::methods::*;
use kybern_protocol::rpc::{Problem, ProblemKind};
use kybern_protocol::*;
use serde_json::json;

use super::forward::{answer_of, unreadable};
use super::life::Event;
use super::link::Link;
use super::push::{self, PushOutcome, PushRequest};
use super::{box_gone, refusal};
use crate::state::AppState;

/// The clients show the words of a sandbox's problem as they are.
const SUBJECT: &str = "sandbox_pull_request";

/// The longest title and body that GitHub takes, about.
const MAX_TITLE: usize = 256;
const MAX_BODY: usize = 60_000;

pub async fn create(state: &AppState, link: &Link, thread_id: ThreadId, asked: PrCreateParams) -> Result<PullRequest, RpcError> {
    let internal = |error: anyhow::Error| RpcError::internal(error);
    let gone = || refusal(&box_gone());
    let thread = state.store.thread_get(thread_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    let (row, place) = state.store.sandbox_box_of(thread_id).map_err(internal)?.ok_or_else(gone)?;
    let branch = place.branch.ok_or_else(gone)?;
    let project = state.store.project_get(thread.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let folder = Path::new(&project.path);
    let origin = kybern_git::Repo::new(folder).config_get("remote.origin.url").await.filter(|origin| push::is_on_github(origin));
    let Some(origin) = origin else {
        let missing = Problem::new(ProblemKind::NotFound, "the project's origin isn't on GitHub").with_subject("github_remote");
        let words = ("This project isn't on GitHub", "Add a GitHub remote to this repository, then try again.");
        return Err(refusal(&missing.with_copy(words.0, words.1)));
    };
    let gh = state.sandbox_sign_ins.github.program();
    if gh == "gh" && !crate::github::gh_available().await {
        return Err(crate::rpc::gh_missing());
    }
    let base = match asked.base {
        Some(base) => base,
        None => crate::github::default_base_with(&gh, folder).await,
    };
    if !is_plain_branch_name(&base) || base == branch {
        return Err(refused(format!("base: {base}"), "The pull request needs another base", "Choose a branch to merge this one into."));
    }

    if asked.commit_first {
        let status = link.call_typed::<GitStatusMethod>(&GitStatusParams { thread_id }).await.map_err(answer_of)?;
        if status.dirty_files > 0 {
            link.call(GitCommit::NAME, json!({ "thread_id": thread_id })).await.map_err(answer_of)?;
            state.sandboxes.tell_box_of(thread_id, Event::Changed(thread_id));
        }
    }
    let head = ThreadsCommitParams { thread_id, sha: "HEAD".into() };
    let commit = link.call_typed::<ThreadsCommit>(&head).await.map_err(answer_of)?.sha;
    if !is_object_id(&commit) {
        return Err(unreadable());
    }
    let request = PushRequest { remote: origin, target: format!("refs/heads/{branch}"), commit: Some(commit.clone()) };
    let not_pushed = |why: String| {
        let hint = "The work is safe in the sandbox. Try again, or ask the agent to push it.";
        refused(why, "The branch couldn't be pushed", hint)
    };
    match push::take(state, row.id, thread_id, &request).await {
        Ok(PushOutcome::Pushed(_)) => {}
        Ok(PushOutcome::Refused(why)) => return Err(not_pushed(why)),
        Ok(PushOutcome::MissingBase) => return Err(not_pushed("it builds on commits that this computer doesn't have".into())),
        Err(error) => return Err(not_pushed(super::told_by_a_service(&format!("{error:#}")))),
    }

    let (title, body) = match (asked.title, asked.body) {
        (Some(title), Some(body)) => (title, body),
        (title, body) => {
            // The commits came with the push.
            let diff = crate::github::diff_of_commit(folder, &base, &commit).await.unwrap_or_default();
            // The branch is pushed by now, so words that can't be written don't stop it.
            let written = state.orchestrator.pr_text_of(&thread, &diff).await.unwrap_or_else(|error| {
                tracing::info!(target: "kybern::sandbox", %thread_id, %error, "a pull request goes without a written description");
                (thread.title.clone(), String::new())
            });
            (title.unwrap_or(written.0), body.unwrap_or(written.1))
        }
    };
    let title: String = title.trim().chars().take(MAX_TITLE).collect();
    let body: String = body.chars().take(MAX_BODY).collect();
    let made = crate::github::pr_create_from(&gh, folder, &branch, &title, &body, &base, asked.draft).await;
    let (pr, _) = made.map_err(crate::rpc::gh_bad)?;
    state.orchestrator.link_created_pull_request(thread_id, &pr);
    Ok(pr)
}

/// The open pull request of the thread's branch, asked with the user's own login: `gh` in the box has none.
pub async fn open_of(state: &AppState, thread_id: ThreadId) -> Option<PullRequest> {
    let thread = state.store.thread_get(thread_id).ok()??;
    let branch = state.store.sandbox_box_of(thread_id).ok()??.1.branch?;
    let project = state.store.project_get(thread.project_id).ok()??;
    let folder = Path::new(&project.path);
    kybern_git::Repo::new(folder).config_get("remote.origin.url").await.filter(|origin| push::is_on_github(origin))?;
    let gh = state.sandbox_sign_ins.github.program();
    if gh == "gh" && !crate::github::gh_available().await {
        return None;
    }
    crate::github::open_pr_of(&gh, folder, &branch).await.ok()?
}

fn refused(detail: impl Into<String>, title: &str, hint: &str) -> RpcError {
    refusal(&Problem::new(ProblemKind::InvalidInput, detail).with_subject(SUBJECT).with_copy(title, hint))
}
