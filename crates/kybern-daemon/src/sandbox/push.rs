//! How a `git push` from a box reaches the remote ([`path`]), and whether one through this machine may happen.
//!
//! With a GitHub login in the box the agent pushes by itself. Everything else here is the way without one: the box asks
//! ([`super::box_push`]), and the home machine pushes with the user's own login. So the box never names the remote that
//! is pushed to, and [`decide`] judges what it asks against facts the home machine found out itself, among them the
//! branch as the remote has it now. The answer carries the state the remote must still be in, which git checks as it
//! pushes (`--force-with-lease`), so nothing can change in between.
//!
//! A branch belongs to the thread that created it, but threads in one box can read each other's files: the box is the
//! line of trust. So the branches that may be pushed again are the ones of every thread the home machine put into that
//! box, from its own records. Which thread the box says is pushing decides nothing.
//!
//! The commits themselves have to come from the box, or have gone there ([`super::keep::sent`]). A box that only knows
//! the id of a commit of the user's checkout can't have it published.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use anyhow::{Context as _, Result, anyhow, ensure};
use kybern_git::Repo;
use kybern_git::work_snapshot::{self, ImportError, is_object_id, is_plain_branch_name};
use kybern_protocol::{BoxRequest, RpcError, ThreadId, codes};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_tungstenite::tungstenite::http::{Method, StatusCode};
use uuid::Uuid;

use super::link::Link;
use crate::network::git_transfer::normalize_remote;
use crate::state::AppState;

/// How a thread's pushes reach the remote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushPath {
    /// From the box, with the GitHub login the user gave its sandboxes. This machine sees nothing of such a push.
    Direct,
    /// Through this machine, by the rule below.
    ThroughHome,
}

/// Which way a project's threads push. This is the only place that chooses.
pub fn path(github_login: bool, origin: Option<&str>) -> PushPath {
    if github_login && origin.is_some_and(is_on_github) { PushPath::Direct } else { PushPath::ThroughHome }
}

pub fn is_on_github(origin: &str) -> bool {
    normalize_remote(origin).is_some_and(|origin| origin.starts_with("github.com/"))
}

/// Branches the threads of one box may create.
pub const MAX_BOX_BRANCHES: usize = 50;
/// The commits of one push.
pub const MAX_PUSH_BYTES: u64 = 1024 * 1024 * 1024;

/// What the home machine then asks the box for.
#[derive(Debug, Serialize, Deserialize)]
pub struct BundleRequest {
    pub thread_id: ThreadId,
    /// The repository of a group, by member path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    pub id: Uuid,
    pub commit: String,
    /// Commits that went to this box, or came from it, before.
    pub known: Vec<String>,
}

/// What a box asks for, as the `params` of its request: one ref of a `git push`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushRequest {
    /// The repository of a group it is from, by member path. Its origin at home still has to be `remote`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    /// The address the box pushed to.
    pub remote: String,
    /// The full ref to update, `refs/heads/…`.
    pub target: String,
    /// The commit to put there; `None` deletes the branch.
    pub commit: Option<String>,
}

/// What the home machine knows.
#[derive(Debug, Clone, Default)]
pub struct PushFacts {
    /// `remote.origin.url` of the project's checkout.
    pub origin: Option<String>,
    /// The remote's default branch, as the remote says now.
    pub default_branch: Option<String>,
    /// The branch as the remote has it now.
    pub remote_tip: Option<String>,
    /// Whether the remote's tip is part of the new commit's history.
    pub fast_forward: bool,
    /// Branches created by the threads this machine placed in the box, with the commit last pushed from there (`None`
    /// when never pushed).
    pub box_branches: BTreeMap<String, Option<String>>,
    /// Local branches of the user's checkout.
    pub home_branches: BTreeSet<String>,
}

/// A push that may happen, exactly as it may happen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushPlan {
    pub branch: String,
    pub commit: String,
    /// The tip the remote must still have; `None` when the branch must not exist yet.
    pub expect: Option<String>,
}

impl PushPlan {
    /// The arguments of the push. The lease makes the remote refuse when the branch moved since it was looked at,
    /// and refuses to touch a branch that appeared in the meantime.
    pub fn args(&self) -> Vec<String> {
        let target = format!("refs/heads/{}", self.branch);
        vec![
            format!("--force-with-lease={target}:{}", self.expect.as_deref().unwrap_or("")),
            "origin".into(),
            format!("{}:{target}", self.commit),
        ]
    }
}

/// Why a push may not happen. The text is what `git push` prints in the box.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PushRefusal {
    #[error("this project has no origin to push to")]
    NoOrigin,
    #[error("a sandbox can only push to this project's origin")]
    OtherRemote,
    #[error("a sandbox can only push branches, and {0} is not one")]
    NotABranch(String),
    #[error("{0} is the default branch. Push a branch of your own and open a pull request")]
    DefaultBranch(String),
    #[error("Kybern could not find out the default branch, so nothing was pushed. Try again later")]
    UnknownDefault,
    #[error("{0} was not created in this sandbox. Push to a branch with a new name")]
    NotYours(String),
    #[error("{0} has commits this sandbox didn't push. Get them first, or push to a branch with a new name")]
    Moved(String),
    #[error("a sandbox can't delete branches")]
    Deletes,
    #[error("this sandbox already created {MAX_BOX_BRANCHES} branches")]
    TooMany,
}

/// Judge one ref of a push.
pub fn decide(request: &PushRequest, facts: &PushFacts) -> Result<PushPlan, PushRefusal> {
    let origin = facts.origin.as_deref().and_then(normalize_remote).ok_or(PushRefusal::NoOrigin)?;
    if normalize_remote(&request.remote) != Some(origin) {
        return Err(PushRefusal::OtherRemote);
    }
    let shown = || request.target.chars().filter(|c| !c.is_control()).take(100).collect::<String>();
    let branch = request.target.strip_prefix("refs/heads/").filter(|name| is_plain_branch_name(name));
    let branch = branch.ok_or_else(|| PushRefusal::NotABranch(shown()))?;
    let default = facts.default_branch.as_deref().ok_or(PushRefusal::UnknownDefault)?;
    // Some hosts and file systems do not tell `Main` from `main`.
    if [default, "main", "master"].iter().any(|name| name.eq_ignore_ascii_case(branch)) {
        return Err(PushRefusal::DefaultBranch(branch.into()));
    }
    let commit = request.commit.as_deref().ok_or(PushRefusal::Deletes)?;
    if !is_object_id(commit) {
        return Err(PushRefusal::NotABranch(shown()));
    }
    let plan = PushPlan { branch: branch.into(), commit: commit.into(), expect: facts.remote_tip.clone() };
    match (facts.box_branches.get(branch), &facts.remote_tip) {
        // The box's own branch, new on the remote or merged and deleted there since.
        (Some(_), None) => Ok(plan),
        (Some(pushed), Some(tip)) => {
            // Rewriting is fine as long as the box wrote what it replaces.
            if facts.fast_forward || pushed.as_ref() == Some(tip) { Ok(plan) } else { Err(PushRefusal::Moved(branch.into())) }
        }
        (None, Some(_)) => Err(PushRefusal::NotYours(branch.into())),
        // Not on the remote, but the user has a branch of that name here and may not have pushed it yet.
        (None, None) if facts.home_branches.iter().any(|name| name.eq_ignore_ascii_case(branch)) => {
            Err(PushRefusal::NotYours(branch.into()))
        }
        (None, None) if facts.box_branches.len() >= MAX_BOX_BRANCHES => Err(PushRefusal::TooMany),
        (None, None) => Ok(plan),
    }
}

/// How a push went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushOutcome {
    /// The remote has the commit. The branch belongs to the thread that asked from here on.
    Pushed(PushPlan),
    /// The rule or the remote said no; the text is for whoever ran `git push`.
    Refused(String),
    /// The bundle builds on commits this checkout lacks: ask for one that builds on nothing.
    MissingBase,
}

/// Push for a box, from the user's checkout `repo` with the user's own login. `bundle` holds the commit, as
/// [`work_snapshot::create_commit_bundle`] wrote it for `id` and `known`. `env_files` are the env files Kybern gave the
/// box, from the top of the repository: commits that add one are refused. An `Err` is a push that could not be judged or
/// made, not one that was refused.
pub async fn push(
    repo: &Repo,
    request: &PushRequest,
    box_branches: &BTreeMap<String, Option<String>>,
    bundle: Option<&Path>,
    id: Uuid,
    known: &[String],
    env_files: &[String],
) -> Result<PushOutcome> {
    let mut facts = PushFacts {
        origin: repo.config_get("remote.origin.url").await,
        box_branches: box_branches.clone(),
        // Judged by what is known without the network first.
        default_branch: Some("main".into()),
        ..Default::default()
    };
    if let Err(refusal) = decide(request, &facts) {
        return Ok(PushOutcome::Refused(refusal.to_string()));
    }
    let branch = request.target.trim_start_matches("refs/heads/");
    facts.home_branches = home_branches(repo).await?;
    (facts.default_branch, facts.remote_tip) = remote_state(repo, &request.target).await?;
    let commit = request.commit.as_deref().unwrap_or_default();
    let refs = format!("refs/kybern/push/{id}");
    match work_snapshot::import_commit(repo, bundle, commit, id, known, &refs).await {
        Ok(()) => {}
        Err(ImportError::MissingBase) => return Ok(PushOutcome::MissingBase),
        Err(ImportError::Refused(why)) => {
            // Git's own words can name folders of this machine, and the answer goes to the box.
            tracing::warn!(target: "kybern::sandbox", why, "refused the commits of a push");
            return Ok(PushOutcome::Refused("the commits of this push can't be used".into()));
        }
        Err(ImportError::Other(error)) => return Err(error),
    }
    let outcome = async {
        let added = added_env_files(repo, commit, env_files).await?;
        if let Some(refusal) = env_files_refusal(&added) {
            return Ok(PushOutcome::Refused(refusal));
        }
        if let Some(tip) = &facts.remote_tip
            && box_branches.contains_key(branch)
        {
            facts.fast_forward = contains(repo, tip, commit, &request.target, &refs).await;
        }
        let plan = match decide(request, &facts) {
            Ok(plan) => plan,
            Err(refusal) => return Ok(PushOutcome::Refused(refusal.to_string())),
        };
        let mut args = vec![
            "-c",
            "push.followTags=false",
            "-c",
            "push.gpgSign=false",
            "push",
            "--porcelain",
            "--no-verify",
            "--recurse-submodules=no",
        ];
        let plan_args = plan.args();
        args.extend(plan_args.iter().map(String::as_str));
        let out = work_snapshot::guarded(repo, &args).await?;
        if out.success {
            return Ok(PushOutcome::Pushed(plan));
        }
        // `!<tab>from:to<tab>[remote rejected] (why)`: the remote answered. Anything else never got that far.
        match out.stdout.lines().find_map(|line| line.strip_prefix("!\t")?.split_once('\t')) {
            Some((_, why)) => Ok(PushOutcome::Refused(format!("{branch}: {}", why.chars().take(300).collect::<String>()))),
            None => Err(anyhow!("git push failed: {}", out.stderr.lines().last().unwrap_or_default())),
        }
    }
    .await;
    work_snapshot::delete_refs(repo, &refs).await;
    outcome
}

/// The `env_files` that commits of the push add and that no branch of the remote has: what the user allowed into the box
/// for its agents to run with, never for a repository.
async fn added_env_files(repo: &Repo, commit: &str, env_files: &[String]) -> Result<Vec<String>> {
    if env_files.is_empty() || !is_object_id(commit) {
        return Ok(Vec::new());
    }
    let specs: Vec<String> = env_files.iter().map(|path| format!(":(literal){path}")).collect();
    let mut args = vec!["log", "-z", "--format=", "--name-only", "--diff-filter=A", "--no-renames", commit, "--not", "--remotes", "--"];
    args.extend(specs.iter().map(String::as_str));
    let out = work_snapshot::guarded(repo, &args).await?;
    ensure!(out.success, "git log failed: {}", out.stderr.lines().last().unwrap_or_default());
    let added: BTreeSet<&str> = out.stdout.split('\0').map(|path| path.trim_matches('\n')).filter(|path| !path.is_empty()).collect();
    Ok(added.into_iter().map(str::to_string).collect())
}

/// What the agent is told when its commits add env files: which, and how to take them out.
pub fn env_files_refusal(added: &[String]) -> Option<String> {
    let first = added.first()?;
    let named = match added.len() {
        1 => first.clone(),
        2 => format!("{first} and {}", added[1]),
        more => format!("{first} and {} more", more - 1),
    };
    let what = if added.len() == 1 { "an env file" } else { "env files" };
    Some(format!(
        "this push adds {named}, {what} Kybern copied into the sandbox, and the keys in it would leave with the commits. \
         Take it out of every commit that adds it (git rm --cached {first}, then git commit --amend, or rewrite the \
         commits that added it) and push again. Git in the sandbox ignores it, so it stays for your work."
    ))
}

/// Answer a box's request. `request.thread_id` is a thread of the box.
pub async fn answer(state: &AppState, box_id: Uuid, request: &BoxRequest) -> Result<Value, RpcError> {
    let asked: PushRequest = serde_json::from_value(request.params.clone()).map_err(RpcError::invalid_params)?;
    let refused = |why: String| {
        tracing::info!(target: "kybern::sandbox", %box_id, thread_id = %request.thread_id, why, "refused a push from a box");
        Err(RpcError::new(codes::FORBIDDEN, why))
    };
    match take(state, box_id, request.thread_id, &asked).await {
        Ok(PushOutcome::Pushed(_)) => Ok(Value::Null),
        Ok(PushOutcome::Refused(why)) => refused(why),
        Ok(PushOutcome::MissingBase) => refused("the push builds on commits that are missing here".into()),
        Err(error) => {
            // The reason can name this machine's folders, or an address with a login in it.
            tracing::warn!(target: "kybern::sandbox", %box_id, error = format!("{error:#}"), "could not push for a box");
            Err(RpcError::internal("the home machine could not push. Try again later"))
        }
    }
}

/// Get the commit out of the box and push it, if that may happen.
pub async fn take(state: &AppState, box_id: Uuid, thread_id: ThreadId, asked: &PushRequest) -> Result<PushOutcome> {
    let place = state.store.sandbox_box_thread(box_id, thread_id)?.context("the thread isn't in the box")?;
    let repos = super::keep::home_repos(state, &place)?;
    let member = asked.member.as_deref().unwrap_or_default();
    let Some((_, repo)) = repos.each().into_iter().find(|(path, _)| *path == member) else {
        return Ok(PushOutcome::Refused("this repository is not part of the project on the home machine".into()));
    };
    let branches = box_branches(state, box_id, member)?;
    let env_files = given_env_files(state, box_id, member).await?;
    let Some(commit) = asked.commit.as_deref().filter(|commit| is_object_id(commit)) else {
        return push(repo, asked, &branches, None, Uuid::now_v7(), &[], &env_files).await;
    };
    let link = state.sandboxes.link(&state.store, thread_id, false).await.map_err(|_| anyhow!("the box can't be reached"))?;
    let sent = super::keep::sent_of(state, box_id, member, repo).await?;
    let dir = super::save::Home::new(&state.paths.root).push_dir(Uuid::now_v7()).await?;
    let outcome = fetch_and_push(state, repo, &link, thread_id, asked, commit, &branches, sent, &dir, &env_files).await;
    let _ = tokio::fs::remove_dir_all(&dir).await;
    if let Ok(PushOutcome::Pushed(plan)) = &outcome {
        state.store.sandbox_box_thread_update(box_id, thread_id, |place| {
            let commit = plan.commit.clone().into();
            match member {
                "" => place.data["pushed"][&plan.branch] = commit,
                member => place.data["member_pushed"][member][&plan.branch] = commit,
            }
        })?;
    }
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn fetch_and_push(
    state: &AppState,
    repo: &Repo,
    link: &Link,
    thread_id: ThreadId,
    asked: &PushRequest,
    commit: &str,
    branches: &BTreeMap<String, Option<String>>,
    sent: Vec<String>,
    dir: &Path,
    env_files: &[String],
) -> Result<PushOutcome> {
    // The box can have lost what it was sent, or this checkout can. Then everything is sent.
    for known in [sent, Vec::new()] {
        let id = Uuid::now_v7();
        let bundle = dir.join(format!("{id}.bundle"));
        let wanted = BundleRequest { thread_id, member: asked.member.clone(), id, commit: commit.into(), known };
        let request = link.http(Method::POST, "/box/push-bundle", None).context("the box's address can't be used")?.json(&wanted);
        let made = super::keep::receive(link, request, &bundle, |response| {
            if response.status() == StatusCode::NO_CONTENT {
                return Ok(None);
            }
            let size = response.content_length().filter(|size| *size <= MAX_PUSH_BYTES).context("the push is too large")?;
            super::keep::room(state, 2 * size)?;
            Ok(Some(size))
        })
        .await?;
        match push(repo, asked, branches, made.then_some(bundle.as_path()), id, &wanted.known, env_files).await? {
            PushOutcome::MissingBase => {}
            outcome => return Ok(outcome),
        }
    }
    Ok(PushOutcome::MissingBase)
}

/// The env files the project's boxes at this service are given, from the top of the repository `member`.
async fn given_env_files(state: &AppState, box_id: Uuid, member: &str) -> Result<Vec<String>> {
    let row = state.store.sandbox_box(box_id)?.context("no such box")?;
    let Some(allowed) = super::project::env_files(&state.store, row.project_id, &row.service)? else { return Ok(Vec::new()) };
    let project = state.store.project_get(row.project_id)?.context("the project isn't on this machine any more")?;
    if !member.is_empty() && member != "." {
        let inside = |path: String| path.strip_prefix(member)?.strip_prefix('/').map(str::to_string);
        return Ok(allowed.into_iter().filter_map(inside).collect());
    }
    let prefix = super::project_files::repo_prefix(Path::new(&project.path)).await?;
    Ok(allowed.into_iter().map(|path| format!("{prefix}{path}")).collect())
}

/// The branches of the threads in a box in one repository, as this machine wrote them down, here and in the boxes they
/// had before.
fn box_branches(state: &AppState, box_id: Uuid, member: &str) -> Result<BTreeMap<String, Option<String>>> {
    let mut branches = BTreeMap::new();
    for thread in state.store.sandbox_box_threads(box_id)? {
        for place in state.store.sandbox_places_of(thread.thread_id)?.into_iter().rev() {
            for (branch, commit) in if member.is_empty() { &place.data["pushed"] } else { &place.data["member_pushed"][member] }
                .as_object()
                .into_iter()
                .flatten()
            {
                branches.insert(branch.clone(), commit.as_str().map(str::to_string));
            }
            if let Some(own) = place.branch {
                branches.entry(own).or_insert(None);
            }
        }
    }
    Ok(branches)
}

async fn home_branches(repo: &Repo) -> Result<BTreeSet<String>> {
    let out = repo.output(&["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]).await?;
    ensure!(out.success, "the branches of the checkout could not be read");
    Ok(out.stdout.lines().map(str::to_string).collect())
}

/// The remote's default branch and the tip of `target`, asked now: what this checkout remembers can be old.
async fn remote_state(repo: &Repo, target: &str) -> Result<(Option<String>, Option<String>)> {
    let out = work_snapshot::guarded(repo, &["ls-remote", "--symref", "origin", "HEAD", target]).await?;
    ensure!(out.success, "origin can't be reached: {}", out.stderr.lines().last().unwrap_or_default());
    let mut default = None;
    let mut tip = None;
    for line in out.stdout.lines() {
        match line.split_once('\t') {
            Some((symref, "HEAD")) if symref.starts_with("ref: ") => {
                default = symref.strip_prefix("ref: refs/heads/").map(str::to_string);
            }
            Some((id, name)) if name == target => tip = Some(id.to_string()),
            _ => {}
        }
    }
    Ok((default, tip))
}

/// Whether `commit` has `tip` in its history. A tip somebody else pushed is fetched first.
async fn contains(repo: &Repo, tip: &str, commit: &str, target: &str, refs: &str) -> bool {
    if !crate::network::git_transfer::has_commit(repo, tip).await {
        let refspec = format!("+{target}:{refs}/tip");
        let _ = work_snapshot::guarded(repo, &["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", &refspec]).await;
    }
    repo.is_ancestor(tip, commit).await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_github_origin_with_a_login_is_pushed_to_from_the_box() {
        for origin in ["git@github.com:owner/app.git", "https://github.com/owner/app", "ssh://git@github.com/owner/app.git"] {
            assert_eq!(path(true, Some(origin)), PushPath::Direct, "{origin}");
            assert_eq!(path(false, Some(origin)), PushPath::ThroughHome, "{origin}");
        }
        for origin in [Some("git@gitlab.com:owner/app.git"), Some("https://github.com.evil.example/o/r"), Some("/srv/app.git"), None] {
            assert_eq!(path(true, origin), PushPath::ThroughHome, "{origin:?}");
        }
    }

    const NEW: &str = "1111111111111111111111111111111111111111";
    const TIP: &str = "2222222222222222222222222222222222222222";
    const OTHER: &str = "3333333333333333333333333333333333333333";

    fn facts() -> PushFacts {
        PushFacts {
            origin: Some("git@github.com:owner/app.git".into()),
            default_branch: Some("trunk".into()),
            box_branches: [("mine".to_string(), Some(TIP.to_string()))].into(),
            home_branches: ["trunk".to_string(), "draft".to_string()].into(),
            ..Default::default()
        }
    }

    fn asks(target: &str) -> PushRequest {
        PushRequest { member: None, remote: "https://github.com/Owner/app".into(), target: target.into(), commit: Some(NEW.into()) }
    }

    #[test]
    fn a_new_branch_and_the_boxs_own_ones_are_pushed() {
        let plan = decide(&asks("refs/heads/feature/x"), &facts()).unwrap();
        assert_eq!(plan.args(), ["--force-with-lease=refs/heads/feature/x:", "origin", &format!("{NEW}:refs/heads/feature/x")]);
        // Rewritten since the box's own push, and moved on by a colleague but not rewritten.
        for (tip, fast_forward) in [(TIP, false), (OTHER, true)] {
            let facts = PushFacts { remote_tip: Some(tip.into()), fast_forward, ..facts() };
            assert_eq!(decide(&asks("refs/heads/mine"), &facts).unwrap().expect.as_deref(), Some(tip));
        }
    }

    #[test]
    fn everything_else_is_refused() {
        let there = |tip: &str, fast_forward| PushFacts { remote_tip: Some(tip.into()), fast_forward, ..facts() };
        for (what, request, facts, refusal) in [
            ("default", asks("refs/heads/trunk"), facts(), PushRefusal::DefaultBranch("trunk".into())),
            ("default, other letters", asks("refs/heads/Trunk"), facts(), PushRefusal::DefaultBranch("Trunk".into())),
            ("main", asks("refs/heads/main"), facts(), PushRefusal::DefaultBranch("main".into())),
            ("unknown default", asks("refs/heads/x"), PushFacts { default_branch: None, ..facts() }, PushRefusal::UnknownDefault),
            ("a colleague's branch", asks("refs/heads/theirs"), there(OTHER, true), PushRefusal::NotYours("theirs".into())),
            ("a colleague's branch, forced", asks("refs/heads/theirs"), there(OTHER, false), PushRefusal::NotYours("theirs".into())),
            ("over a colleague's commits", asks("refs/heads/mine"), there(OTHER, false), PushRefusal::Moved("mine".into())),
            ("the user's own unpushed branch", asks("refs/heads/draft"), facts(), PushRefusal::NotYours("draft".into())),
            ("a tag", asks("refs/tags/v1"), facts(), PushRefusal::NotABranch("refs/tags/v1".into())),
            ("a pull request ref", asks("refs/pull/1/head"), facts(), PushRefusal::NotABranch("refs/pull/1/head".into())),
            (
                "a second refspec",
                asks("refs/heads/x:refs/heads/trunk"),
                facts(),
                PushRefusal::NotABranch("refs/heads/x:refs/heads/trunk".into()),
            ),
            ("a delete", PushRequest { commit: None, ..asks("refs/heads/mine") }, facts(), PushRefusal::Deletes),
            (
                "another origin",
                PushRequest { remote: "https://github.com/owner/other".into(), ..asks("refs/heads/x") },
                facts(),
                PushRefusal::OtherRemote,
            ),
            (
                "another host",
                PushRequest { remote: "https://evil.example/owner/app".into(), ..asks("refs/heads/x") },
                facts(),
                PushRefusal::OtherRemote,
            ),
            ("no address", PushRequest { remote: String::new(), ..asks("refs/heads/x") }, facts(), PushRefusal::OtherRemote),
            ("no origin", asks("refs/heads/x"), PushFacts { origin: None, ..facts() }, PushRefusal::NoOrigin),
            (
                "not a commit",
                PushRequest { commit: Some("trunk".into()), ..asks("refs/heads/x") },
                facts(),
                PushRefusal::NotABranch("refs/heads/x".into()),
            ),
        ] {
            assert_eq!(decide(&request, &facts), Err(refusal), "{what}");
        }
        let many = PushFacts { box_branches: (0..MAX_BOX_BRANCHES).map(|n| (n.to_string(), None)).collect(), ..facts() };
        assert_eq!(decide(&asks("refs/heads/x"), &many), Err(PushRefusal::TooMany));
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_string()
    }

    fn commit(dir: &Path, name: &str) -> String {
        std::fs::write(dir.join(name), name).unwrap();
        git(dir, &["add", name]);
        git(dir, &["commit", "-qm", name]);
        git(dir, &["rev-parse", "HEAD"])
    }

    /// A bare origin whose default branch is `trunk`, the user's clone, a box and a colleague.
    struct World {
        dir: crate::network::testutil::TempDir,
        branches: BTreeMap<String, Option<String>>,
        base: String,
        env_files: Vec<String>,
    }

    impl World {
        fn new() -> Self {
            let dir = crate::network::testutil::TempDir::new("sandbox-push");
            let origin = dir.path().join("origin.git");
            std::fs::create_dir_all(&origin).unwrap();
            git(&origin, &["init", "-q", "--bare", "-b", "trunk"]);
            for name in ["home", "box", "colleague"] {
                git(dir.path(), &["clone", "-q", origin.to_str().unwrap(), name]);
                if name == "home" {
                    git(&dir.path().join(name), &["switch", "-qc", "trunk"]);
                    commit(&dir.path().join(name), "first");
                    git(&dir.path().join(name), &["push", "-q", "origin", "trunk"]);
                }
            }
            let base = git(&dir.path().join("home"), &["rev-parse", "HEAD"]);
            Self { dir, branches: BTreeMap::new(), base, env_files: Vec::new() }
        }

        fn at(&self, name: &str) -> std::path::PathBuf {
            self.dir.path().join(name)
        }

        fn origin(&self) -> String {
            self.at("origin.git").to_string_lossy().into_owned()
        }

        fn remote(&self, branch: &str) -> String {
            git(&self.at("home"), &["ls-remote", "origin", &format!("refs/heads/{branch}")]).split('\t').next().unwrap().to_string()
        }

        /// `git push <remote> <commit>:<target>` in the box.
        async fn push(&mut self, remote: &str, commit: &str, target: &str) -> PushOutcome {
            let id = Uuid::now_v7();
            let known = [self.base.clone()];
            let bundle = self.at(&format!("{id}.bundle"));
            let made = work_snapshot::create_commit_bundle(&Repo::new(self.at("box")), commit, id, &known, &bundle, 1 << 30).await.unwrap();
            let request = PushRequest { member: None, remote: remote.into(), target: target.into(), commit: Some(commit.into()) };
            let home = Repo::new(self.at("home"));
            let outcome = push(&home, &request, &self.branches, made.map(|_| bundle.as_path()), id, &known, &self.env_files).await.unwrap();
            if let PushOutcome::Pushed(plan) = &outcome {
                self.branches.insert(plan.branch.clone(), Some(plan.commit.clone()));
            }
            assert!(!git(&self.at("home"), &["for-each-ref"]).contains("refs/kybern"), "nothing is left in the checkout");
            outcome
        }
    }

    fn refused(outcome: &PushOutcome, why: &str) -> bool {
        matches!(outcome, PushOutcome::Refused(text) if text.contains(why))
    }

    #[tokio::test]
    async fn commits_that_add_an_env_file_kybern_gave_are_refused() {
        let mut world = World::new();
        world.env_files = vec![".env.boat".into(), "apps/web/.env".into()];
        let origin = world.origin();
        let at = world.at("box");
        std::fs::write(at.join(".env.boat"), "BOAT_KEY=secret\n").unwrap();
        git(&at, &["add", "-A"]);
        git(&at, &["commit", "-qm", "with keys"]);
        // Taking it out later leaves it in the history the push would send.
        git(&at, &["rm", "-q", "--cached", ".env.boat"]);
        let later = commit(&at, "without");
        let outcome = world.push(&origin, &later, "refs/heads/feature").await;
        assert!(refused(&outcome, "adds .env.boat, an env file Kybern copied"), "{outcome:?}");
        assert!(refused(&outcome, "git rm --cached .env.boat"), "{outcome:?}");
        assert_eq!(git(&world.at("home"), &["ls-remote", "origin", "refs/heads/feature"]), "", "nothing reached the remote");

        // The same work without it goes.
        git(&at, &["switch", "-q", "--orphan", "clean"]);
        let clean = commit(&at, "work");
        assert!(matches!(world.push(&origin, &clean, "refs/heads/feature").await, PushOutcome::Pushed(_)));
    }

    #[test]
    fn the_refusal_names_what_to_take_out() {
        assert_eq!(env_files_refusal(&[]), None);
        let two = env_files_refusal(&[".env".into(), "apps/web/.env.local".into()]).unwrap();
        assert!(two.starts_with("this push adds .env and apps/web/.env.local, env files Kybern copied"), "{two}");
    }

    #[tokio::test]
    async fn a_box_pushes_its_own_branch_and_nothing_else() {
        let mut world = World::new();
        let origin = world.origin();
        let first = commit(&world.at("box"), "work");
        assert!(matches!(world.push(&origin, &first, "refs/heads/feature").await, PushOutcome::Pushed(_)));
        assert_eq!(world.remote("feature"), first);

        // Its own branch may be rewritten.
        git(&world.at("box"), &["commit", "-q", "--amend", "-m", "again"]);
        let amended = git(&world.at("box"), &["rev-parse", "HEAD"]);
        assert!(matches!(world.push(&origin, &amended, "refs/heads/feature").await, PushOutcome::Pushed(_)));
        assert_eq!(world.remote("feature"), amended);

        let default = world.push(&origin, &amended, "refs/heads/trunk").await;
        assert!(refused(&default, "default branch"), "{default:?}");
        assert_eq!(world.remote("trunk"), world.base);
        let elsewhere = world.push("https://example.com/other.git", &amended, "refs/heads/x").await;
        assert!(refused(&elsewhere, "origin"), "{elsewhere:?}");

        // A colleague's branch, with and without rewriting it.
        git(&world.at("colleague"), &["fetch", "-q"]);
        git(&world.at("colleague"), &["switch", "-qc", "theirs", "origin/trunk"]);
        let theirs = commit(&world.at("colleague"), "theirs");
        git(&world.at("colleague"), &["push", "-q", "origin", "theirs"]);
        let taken = world.push(&origin, &amended, "refs/heads/theirs").await;
        assert!(refused(&taken, "not created in this sandbox"), "{taken:?}");
        assert_eq!(world.remote("theirs"), theirs);

        // The colleague adds to the box's branch: rewriting it would lose their commit.
        git(&world.at("colleague"), &["fetch", "-q"]);
        git(&world.at("colleague"), &["switch", "-qc", "feature", "origin/feature"]);
        let added = commit(&world.at("colleague"), "added");
        git(&world.at("colleague"), &["push", "-q", "origin", "feature"]);
        let over = world.push(&origin, &commit(&world.at("box"), "more"), "refs/heads/feature").await;
        assert!(refused(&over, "didn't push"), "{over:?}");
        assert_eq!(world.remote("feature"), added);
        git(&world.at("box"), &["pull", "-q", "--no-rebase", "--no-edit", "origin", "feature"]);
        let merged = git(&world.at("box"), &["rev-parse", "HEAD"]);
        assert!(matches!(world.push(&origin, &merged, "refs/heads/feature").await, PushOutcome::Pushed(_)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pushing_runs_no_hook_and_reports_what_the_remote_says() {
        use std::os::unix::fs::PermissionsExt;
        let mut world = World::new();
        let origin = world.origin();
        let ran = world.at("ran");
        let hook = |path: std::path::PathBuf, script: String| {
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        for name in ["pre-push", "reference-transaction"] {
            hook(world.at("home/.git/hooks").join(name), format!("#!/bin/sh\ntouch {}\n", ran.display()));
        }
        hook(world.at("origin.git/hooks/pre-receive"), "#!/bin/sh\nexit 1\n".into());
        let work = commit(&world.at("box"), "work");
        let outcome = world.push(&origin, &work, "refs/heads/feature").await;
        assert!(refused(&outcome, "pre-receive hook declined"), "{outcome:?}");
        assert!(!ran.exists());
    }
}
