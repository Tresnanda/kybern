//! "Create pull request" for a sandbox thread: its work comes from the box, and this machine pushes it and opens the pull
//! request with the user's own login. The agent's own tool goes the same way (`orchestrator/sandbox_tools.rs`).

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use kybern_git::work_snapshot::{is_object_id, is_plain_branch_name};
use kybern_protocol::methods::*;
use kybern_protocol::rpc::{Problem, ProblemKind};
use kybern_protocol::*;
use serde_json::json;
use uuid::Uuid;

use super::fill::{BoxTask, Head};
use super::forward::{answer_of, unreadable};
use super::life::Event;
use super::link::Link;
use super::project_files::Target;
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
    if !thread.members.is_empty() {
        let hint = "Open one for each repository that changed.";
        return Err(refused("the thread has several repositories", "This project has several repositories", hint));
    }
    let folder = Path::new(&project.path);
    let Some(origin) = github_origin(folder).await else {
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
    let request = PushRequest { member: None, remote: origin, target: format!("refs/heads/{branch}"), commit: Some(commit.clone()) };
    if let Err(why) = push_it(state, row.id, thread_id, &request).await {
        let hint = "The work is safe in the sandbox. Try again, or ask the agent to push it.";
        return Err(refused(why, "The branch couldn't be pushed", hint));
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

async fn github_origin(folder: &Path) -> Option<String> {
    kybern_git::Repo::new(folder).config_get("remote.origin.url").await.filter(|origin| push::is_on_github(origin))
}

/// `Err` says why nothing was pushed.
async fn push_it(state: &AppState, box_id: Uuid, thread_id: ThreadId, request: &PushRequest) -> Result<(), String> {
    match push::take(state, box_id, thread_id, request).await {
        Ok(PushOutcome::Pushed(_)) => Ok(()),
        Ok(PushOutcome::Refused(why)) => Err(why),
        Ok(PushOutcome::MissingBase) => Err("it builds on commits that this computer doesn't have".into()),
        Err(error) => Err(super::told_by_a_service(&format!("{error:#}"))),
    }
}

/// `github.pr.create_group`: one pull request for each repository that the thread changed, opened from this machine one
/// after another and then linked to each other. One that fails is skipped with the reason, as at home.
pub async fn create_group(
    state: &AppState,
    link: &Arc<Link>,
    thread_id: ThreadId,
    asked: PrCreateGroupParams,
) -> Result<PrCreateGroupResult, RpcError> {
    let internal = |error: anyhow::Error| RpcError::internal(error);
    let thread = state.store.thread_get(thread_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    let (row, place) = state.store.sandbox_box_of(thread_id).map_err(internal)?.ok_or_else(|| refusal(&box_gone()))?;
    let repos = super::keep::home_repos(state, &place).map_err(internal)?;
    if thread.members.is_empty() {
        return Err(RpcError::invalid_params("This thread works in one repository. Use Create pull request (github.pr.create)."));
    }
    let known: Vec<&str> = repos.each().into_iter().map(|(path, _)| path).collect();
    if let Some(other) = asked.repos.iter().flatten().find(|path| !known.contains(&path.as_str())) {
        return Err(RpcError::invalid_params(format!("{other} isn't a repository of this thread.")));
    }
    let gh = state.sandbox_sign_ins.github.program();
    if gh == "gh" && !crate::github::gh_available().await {
        return Err(crate::rpc::gh_missing());
    }

    let target = Target { link: link.clone(), box_id: row.id, thread: Some(thread_id), project_dir: String::new() };
    let heads = async |commit: Vec<String>| -> Result<BTreeMap<String, Head>, RpcError> {
        target.ask(state, BoxTask::Heads { thread: thread_id, commit }).await.map_err(answer_of)
    };
    let mut there = heads(Vec::new()).await?;
    let chosen: Vec<&str> =
        known.iter().copied().filter(|path| asked.repos.as_ref().is_none_or(|repos| repos.iter().any(|repo| repo == path))).collect();
    let (chosen, unchanged): (Vec<&str>, Vec<&str>) =
        chosen.into_iter().partition(|path| there.get(*path).is_some_and(|head| head.changed));
    let mut skipped: Vec<RejectedFolder> = Vec::new();
    if asked.repos.is_some() {
        skipped
            .extend(unchanged.iter().map(|path| RejectedFolder { path: path.to_string(), reason: "This thread didn't change it".into() }));
    }
    if chosen.is_empty() && skipped.is_empty() {
        return Err(RpcError::invalid_params("This thread hasn't changed any repository yet."));
    }
    let uncommitted: Vec<String> =
        chosen.iter().filter(|path| asked.commit_first && there[**path].dirty).map(|path| path.to_string()).collect();
    if !uncommitted.is_empty() {
        there = heads(uncommitted).await?;
        state.sandboxes.tell_box_of(thread_id, Event::Changed(thread_id));
    }

    let name = |path: &str| thread.members.iter().find(|member| member.path == path).map_or(path.to_string(), |member| member.name.clone());
    let names: Vec<String> = chosen.iter().map(|path| name(path)).collect();
    let mut created: Vec<(String, std::path::PathBuf, PullRequest, String)> = Vec::new();
    for (path, repo) in repos.each().into_iter().filter(|(path, _)| chosen.contains(path)) {
        let one = async {
            let origin = github_origin(&repo.workdir).await.ok_or("No GitHub remote")?;
            let head = there.get(path).ok_or("The sandbox doesn't have it")?;
            let commit = head.commit.clone().filter(|commit| is_object_id(commit)).ok_or("It has no commit yet")?;
            let branch = place.branch.clone().filter(|_| head.branch == place.branch).ok_or_else(|| {
                format!(
                    "{} is on another branch in the sandbox. Switch to {} there first",
                    name(path),
                    place.branch.as_deref().unwrap_or("its own")
                )
            })?;
            let base = crate::github::default_base_with(&gh, &repo.workdir).await;
            let request = PushRequest {
                member: Some(path.to_string()),
                remote: origin,
                target: format!("refs/heads/{branch}"),
                commit: Some(commit.clone()),
            };
            push_it(state, row.id, thread_id, &request).await.map_err(|why| format!("Couldn't push: {why}"))?;
            let diff = crate::github::diff_of_commit(&repo.workdir, &base, &commit).await.unwrap_or_default();
            let written = state.orchestrator.member_pr_text_of(&thread, &name(path), &diff, &names).await;
            let (title, body) = written.unwrap_or_else(|_| (thread.title.clone(), String::new()));
            let title: String = title.trim().chars().take(MAX_TITLE).collect();
            let body: String = body.chars().take(MAX_BODY).collect();
            let made = crate::github::pr_create_from(&gh, &repo.workdir, &branch, &title, &body, &base, asked.draft).await;
            let (pr, _) = made.map_err(|error| crate::rpc::gh_bad(error).message)?;
            Ok::<_, String>((pr, body))
        };
        match one.await {
            Ok((pr, body)) => created.push((path.to_string(), repo.workdir.clone(), pr, body)),
            Err(reason) => skipped.push(RejectedFolder { path: path.to_string(), reason }),
        }
    }
    if created.len() >= 2 {
        let reference = |pr: &PullRequest| crate::github::pr_reference(&pr.url).unwrap_or_else(|| pr.url.clone());
        let references: Vec<String> = created.iter().map(|(_, _, pr, _)| reference(pr)).collect();
        let block = crate::github::cross_link_block(&thread.title, &references);
        for (path, folder, pr, body) in &created {
            let body = if body.trim().is_empty() { block.clone() } else { format!("{}\n\n{block}", body.trim_end()) };
            if let Err(error) = crate::github::pr_edit_body(&gh, folder, pr.number, &body).await {
                tracing::warn!(repo = path, number = pr.number, %error, "could not link the pull requests of a sandbox to each other");
            }
        }
    }
    for (_, _, pr, _) in &created {
        state.orchestrator.link_created_pull_request(thread_id, pr);
    }
    let pull_requests = created.into_iter().map(|(repo, _, pull_request, _)| RepoPullRequest { repo, pull_request }).collect();
    Ok(PrCreateGroupResult { pull_requests, skipped })
}

/// The open pull requests of the thread's branch by member path, asked with the user's own login: `gh` in the box has
/// none.
pub async fn open_of(state: &AppState, thread_id: ThreadId) -> BTreeMap<String, PullRequest> {
    let found = async {
        let (_, place) = state.store.sandbox_box_of(thread_id).ok()??;
        let (branch, repos) = (place.branch.clone()?, super::keep::home_repos(state, &place).ok()?);
        let gh = state.sandbox_sign_ins.github.program();
        if gh == "gh" && !crate::github::gh_available().await {
            return None;
        }
        let mut open = BTreeMap::new();
        for (path, repo) in repos.each() {
            if github_origin(&repo.workdir).await.is_some()
                && let Ok(Some(mut pr)) = crate::github::open_pr_of(&gh, &repo.workdir, &branch).await
            {
                pr.repo = (!path.is_empty()).then(|| path.to_string());
                open.insert(path.to_string(), pr);
            }
        }
        Some(open)
    };
    found.await.unwrap_or_default()
}

fn refused(detail: impl Into<String>, title: &str, hint: &str) -> RpcError {
    refusal(&Problem::new(ProblemKind::InvalidInput, detail).with_subject(SUBJECT).with_copy(title, hint))
}
