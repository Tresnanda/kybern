//! `git push` in a box that has no login for the project's origin.
//!
//! The project's `origin` there pushes into an empty repository of the box daemon. Its hook hands the push to the
//! daemon, which asks the home machine to make it ([`super::push`]), and prints the answer. Nothing here decides
//! anything: whoever controls the box can call all of it.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path as UrlPath, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use kybern_git::{Repo, work_snapshot};
use kybern_protocol::*;

use super::push::{BundleRequest, MAX_PUSH_BYTES, PushRequest};
use super::save::Repos;
use crate::state::AppState;

fn dir(state: &AppState) -> PathBuf {
    state.paths.root.join("push")
}

/// Point the pushes of a repository here, or back at its origin. `member` is its member path in a group.
pub async fn set_up(state: &AppState, project: &Path, member: Option<&str>, through_home: bool) -> Result<()> {
    // Threads that open together would fail on each other's lock of the project's configuration.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    let project = Repo::new(project);
    let bare = dir(state).join(member.map_or("origin.git".into(), |member| format!("{}.git", named(member))));
    let here = bare.to_string_lossy().into_owned();
    let ours = project.config_get("remote.origin.pushurl").await.as_deref() == Some(&*here);
    if !through_home || project.config_get("remote.origin.url").await.is_none() {
        if ours {
            git(&project, &["config", "--unset-all", "remote.origin.pushurl"]).await?;
        }
        return Ok(());
    }
    let hooks = bare.join("hooks");
    std::fs::create_dir_all(&hooks)?;
    let repo = Repo::new(&bare);
    git(&repo, &["init", "--quiet", "--bare"]).await?;
    // Hooks of the box's user must not come before this one: a push would look done without it.
    git(&repo, &["config", "core.hooksPath", &hooks.to_string_lossy()]).await?;
    // What the project has needs no copy here.
    let objects = git(&project, &["rev-parse", "--path-format=absolute", "--git-path", "objects"]).await?;
    std::fs::create_dir_all(bare.join("objects/info"))?;
    std::fs::write(bare.join("objects/info/alternates"), format!("{}\n", objects.trim()))?;
    let home = state.box_home.as_ref().context("this is not a box")?;
    let port = state.port.load(std::sync::atomic::Ordering::Relaxed);
    let member = member.map(|member| format!("/{}", named(member))).unwrap_or_default();
    let hook = format!(
        "#!/bin/sh\n\
         # The home machine makes this push. Kybern asks it, and prints what it says.\n\
         url=\"http://127.0.0.1:{port}/box/push/{}/${{KYBERN_THREAD_ID:-none}}{member}\"\n\
         answer=$(curl -sS --noproxy '*' --data-binary @- \"$url\") || {{ echo \"Kybern could not be asked to push\" >&2; exit 1; }}\n\
         [ \"$answer\" = ok ] && exit 0\n\
         printf '%s\\n' \"$answer\" >&2\n\
         exit 1\n",
        home.push_secret
    );
    process::write_executable(&hooks.join("pre-receive"), hook)?;
    if !ours {
        git(&project, &["config", "--replace-all", "remote.origin.pushurl", &here]).await?;
    }
    Ok(())
}

/// A member path as a name in an address and a folder.
fn named(member: &str) -> String {
    member.bytes().map(|byte| format!("{byte:02x}")).collect()
}

async fn git(repo: &Repo, args: &[&str]) -> Result<String> {
    let out = repo.output(args).await?;
    ensure!(out.success, "git {} failed: {}", args[0], out.stderr.trim());
    Ok(out.stdout)
}

/// For the hook, which has the secret in its address and no token.
pub fn hook_routes() -> Router<AppState> {
    let one = |state, UrlPath((secret, thread)): UrlPath<(String, String)>, refs| pushed(state, secret, thread, None, refs);
    let of_group = |state, UrlPath((secret, thread, member)): UrlPath<(String, String, String)>, refs| {
        pushed(state, secret, thread, Some(member), refs)
    };
    Router::new().route("/box/push/{secret}/{thread}", post(one)).route("/box/push/{secret}/{thread}/{member}", post(of_group))
}

/// For the home machine.
pub fn routes() -> Router<AppState> {
    Router::new().route("/box/push-bundle", post(send_bundle))
}

/// The hook's standard input: a line `<old> <new> <ref>` for each ref.
async fn pushed(State(state): State<AppState>, secret: String, thread: String, member: Option<String>, refs: String) -> Response {
    if state.box_home.as_ref().is_none_or(|home| home.push_secret.to_string() != secret) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match ask_home(&state, thread.parse().ok(), member.as_deref(), &refs).await {
        Ok(()) => "ok".into_response(),
        Err(why) => why.into_response(),
    }
}

async fn ask_home(state: &AppState, thread: Option<ThreadId>, member: Option<&str>, refs: &str) -> Result<(), String> {
    let internal = |error: anyhow::Error| format!("the push could not be prepared: {error:#}");
    let line = refs.lines().next().filter(|_| refs.lines().count() == 1).ok_or("push one branch at a time from a sandbox")?;
    let [_, commit, target] = line.split(' ').collect::<Vec<_>>()[..] else { return Err("the push could not be read".into()) };
    let threads = state.store.threads_list(None, false).map_err(internal)?;
    // The agent's own environment names it. Someone else in the box pushes as any of them.
    let of = threads.iter().find(|one| Some(one.id) == thread).or(threads.first()).ok_or("no thread runs in this sandbox")?;
    let repos = Repos::of(of, Path::new(&of.cwd));
    let (path, project) = repos
        .each()
        .into_iter()
        .find(|(path, _)| if path.is_empty() { member.is_none() } else { member == Some(&named(path)) })
        .ok_or("this repository is not part of the project")?;
    let asked = PushRequest {
        member: (!path.is_empty()).then(|| path.to_string()),
        remote: project.config_get("remote.origin.url").await.unwrap_or_default(),
        target: target.into(),
        commit: commit.bytes().any(|byte| byte != b'0').then(|| commit.into()),
    };
    let home = state.box_home.as_ref().ok_or("this is not a box")?;
    let params = serde_json::to_value(asked).map_err(|error| internal(error.into()))?;
    home.ask(of.id, BoxRequestKind::Push, params).await.map(drop).map_err(|error| error.message)
}

/// The commit of a push with what the home machine lacks of its history. No content: it has everything.
async fn send_bundle(State(state): State<AppState>, axum::Json(request): axum::Json<BundleRequest>) -> Response {
    let sent = async {
        let thread = state.store.thread_get(request.thread_id)?.context("no such thread")?;
        let path = dir(&state).join(format!("{}.bundle", request.id));
        let repos = Repos::of(&thread, Path::new(&thread.cwd));
        let member = request.member.as_deref().unwrap_or_default();
        let (_, project) = repos.each().into_iter().find(|(path, _)| *path == member).context("no such repository")?;
        let made = work_snapshot::create_commit_bundle(project, &request.commit, request.id, &request.known, &path, MAX_PUSH_BYTES).await?;
        let Some(size) = made else { return Ok(StatusCode::NO_CONTENT.into_response()) };
        let file = tokio::fs::File::open(&path).await;
        // An open file is read to its end.
        let _ = tokio::fs::remove_file(&path).await;
        let body = Body::from_stream(tokio_util::io::ReaderStream::with_capacity(file?, 256 * 1024));
        anyhow::Ok(([(header::CONTENT_LENGTH, size)], body).into_response())
    };
    sent.await.unwrap_or_else(|error| (StatusCode::INTERNAL_SERVER_ERROR, format!("{error:#}")).into_response())
}
