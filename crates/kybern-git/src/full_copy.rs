//! A whole repository in one file, for a folder that has nothing yet.
//!
//! [`create`] writes a bundle of what a person would call the project: branches, tags, what was fetched from `origin`,
//! and the commit checked out. Everything else stays: stashes and Kybern's own refs can hold files the user never
//! committed. [`unpack`] makes a repository of it. There is no size limit, and neither side holds the file in memory.
//!
//! The user's branches arrive as `refs/remotes/home/*`, so the copy has only the branches its own threads work on. The
//! address of `origin` travels without the login it may contain ([`clean_origin`]).

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::work_snapshot::{delete_refs, feed, is_object_id, is_plain_branch_name};
use crate::{GitOutput, Repo};

/// Refs one copy carries, the newest first: some repositories have a branch for every build.
const MAX_REFS: usize = 20_000;
/// Longest git run on a whole repository.
const GIT_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// Where a bundle's refs arrive before the ones named in the description are set.
const ARRIVED: &str = "refs/kybern/copy";

/// A tip that the copy has a name for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopiedRef {
    pub name: String,
    pub id: String,
}

/// What a bundle can't say about the repository it was made from.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FullCopy {
    /// The commit checked out; `None` before the first one.
    pub head: Option<String>,
    /// Its branch; `None` when detached.
    pub branch: Option<String>,
    pub refs: Vec<CopiedRef>,
    /// Where the history of a shallow clone was cut.
    #[serde(default)]
    pub shallow: Vec<String>,
    /// The address of `origin`, without a login.
    #[serde(default)]
    pub origin: Option<String>,
}

/// The address of a remote as it may be shown and stored elsewhere: without a login, and `None` for a folder of this
/// machine, which means nothing on another one.
pub fn clean_origin(url: &str) -> Option<String> {
    let url = url.trim();
    if url.is_empty() || url.starts_with('-') || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        // `git@host:owner/repo`, but not `C:\repo` or `../repo`.
        let (host, path) = url.split_once(':')?;
        let plain = host.len() > 1 && !path.is_empty() && !host.contains(['/', '\\']) && !path.contains(['?', '#']);
        return plain.then(|| url.to_string());
    };
    let scheme = scheme.to_ascii_lowercase();
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let (authority, path) = rest.split_once('/')?;
    let (login, host) = authority.rsplit_once('@').map_or((None, authority), |(login, host)| (Some(login), host));
    if host.is_empty() || path.is_empty() {
        return None;
    }
    match scheme.as_str() {
        "https" | "http" | "git" => Some(format!("{scheme}://{host}/{path}")),
        // The user name is part of an SSH address; a password is not.
        "ssh" => {
            let user = login.map(|login| login.split(':').next().unwrap_or_default()).filter(|user| !user.is_empty());
            Some(user.map_or_else(|| format!("ssh://{host}/{path}"), |user| format!("ssh://{user}@{host}/{path}")))
        }
        _ => None,
    }
}

/// Describe `repo` and write what the other side lacks to `out`. `have` are commits it has already. The second value is
/// `false` when there is nothing to send.
pub async fn create(repo: &Repo, have: &[String], out: &Path) -> Result<(FullCopy, bool)> {
    let _ = tokio::fs::remove_file(out).await;
    if let Some(parent) = out.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let git_dir = repo.git(&["rev-parse", "--git-common-dir"]).await?;
    let shallow = tokio::fs::read_to_string(repo.workdir.join(git_dir).join("shallow")).await.unwrap_or_default();
    let mut copy = FullCopy {
        head: repo.head().await,
        branch: repo.current_branch().await.filter(|name| is_plain_branch_name(name)),
        refs: refs(repo).await?,
        shallow: shallow.lines().filter(|id| is_object_id(id)).map(str::to_string).collect(),
        origin: repo.config_get("remote.origin.url").await.as_deref().and_then(clean_origin),
    };
    let Some(head) = &copy.head else {
        copy.refs.clear();
        return Ok((copy, false));
    };
    // The commit checked out may be on no branch, and a bundle only carries commits that have a ref.
    let mark = format!("refs/kybern/work/{}", Uuid::now_v7());
    repo.update_ref(&format!("{mark}/head"), head).await?;
    let mut input = format!("{mark}/head\n");
    for entry in &copy.refs {
        input.push_str(&format!("{}\n", entry.name));
    }
    for commit in have.iter().filter(|commit| is_object_id(commit)) {
        input.push_str(&format!("^{commit}\n"));
    }
    let target = out.to_string_lossy();
    let args = ["-c", "core.hooksPath=/dev/null", "bundle", "create", "--quiet", &target, "--stdin"];
    let made = feed(repo, &args, &[], input.as_bytes()).await;
    delete_refs(repo, &mark).await;
    match made {
        Ok(()) => Ok((copy, true)),
        Err(error) if error.to_string().contains("empty bundle") => {
            let _ = tokio::fs::remove_file(out).await;
            Ok((copy, false))
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(out).await;
            Err(error).context("copy the repository")
        }
    }
}

async fn refs(repo: &Repo) -> Result<Vec<CopiedRef>> {
    // A symbolic ref (`origin/HEAD`) names another one of these.
    let format = "--format=%(objectname) %(symref) %(refname)";
    let listed = repo.git(&["for-each-ref", "--sort=-creatordate", format, "refs/heads", "refs/remotes/origin", "refs/tags"]).await?;
    let plain = listed.lines().filter_map(|line| line.split_once("  "));
    Ok(plain.take(MAX_REFS).map(|(id, name)| CopiedRef { name: name.into(), id: id.into() }).collect())
}

/// The name a ref of the original has in the copy.
fn name_in_copy(name: &str) -> Option<String> {
    if name.contains("..") || name.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if let Some(branch) = name.strip_prefix("refs/heads/") {
        return Some(format!("refs/remotes/home/{branch}"));
    }
    (name.starts_with("refs/remotes/origin/") || name.starts_with("refs/tags/")).then(|| name.to_string())
}

/// Make the repository `into` from a bundle of [`create`], or from what `clone_of` put there. One that is complete is
/// left as it is; what an interrupted try left is replaced.
pub async fn unpack(copy: &FullCopy, bundle: Option<&Path>, into: &Path) -> Result<()> {
    if into.join(".git").exists() {
        return Ok(());
    }
    let staging = staging_of(into)?;
    let repo = Repo::new(&staging);
    let run = async |args: &[&str]| run(&repo, args).await;
    if !staging.join(".git").exists() {
        let _ = tokio::fs::remove_dir_all(&staging).await;
        tokio::fs::create_dir_all(&staging).await?;
        run(&["init", "--quiet", "-b", copy.branch.as_deref().unwrap_or("main")]).await?;
    }
    if !copy.shallow.is_empty() {
        ensure!(copy.shallow.iter().all(|id| is_object_id(id)), "the repository is not described the way Kybern does");
        tokio::fs::write(staging.join(".git/shallow"), format!("{}\n", copy.shallow.join("\n"))).await?;
    }
    if let Some(bundle) = bundle {
        let bundle = bundle.to_string_lossy();
        run(&["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", &bundle, &format!("+refs/*:{ARRIVED}/*")])
            .await?;
    }
    let mut update = String::new();
    for entry in &copy.refs {
        ensure!(is_object_id(&entry.id), "the repository is not described the way Kybern does");
        if let Some(name) = name_in_copy(&entry.name) {
            update.push_str(&format!("update {name} {}\n", entry.id));
        }
    }
    if let Some(head) = &copy.head {
        ensure!(is_object_id(head), "the repository is not described the way Kybern does");
        match copy.branch.as_deref().filter(|name| is_plain_branch_name(name)) {
            Some(branch) => {
                update.push_str(&format!("update refs/heads/{branch} {head}\n"));
                run(&["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")]).await?;
            }
            None => run(&["update-ref", "--no-deref", "HEAD", head]).await?,
        }
    }
    feed(&repo, &["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], &[], update.as_bytes()).await?;
    delete_refs(&repo, ARRIVED).await;
    let _ = repo.output(&["config", "--remove-section", "remote.origin"]).await;
    if let Some(origin) = copy.origin.as_deref().and_then(clean_origin) {
        run(&["config", "remote.origin.url", &origin]).await?;
        run(&["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]).await?;
    }
    if copy.head.is_some() {
        run(&["reset", "--quiet", "--hard"]).await?;
    }
    tokio::fs::rename(&staging, into).await.context("put the repository in its place")
}

/// Start the copy at `into` from a public address. [`unpack`] completes it. Returns the commits it has now.
pub async fn clone_of(address: &str, into: &Path) -> Result<Vec<String>> {
    ensure!(address.starts_with("https://") && clean_origin(address).as_deref() == Some(address), "not a public address");
    let staging = staging_of(into)?;
    let _ = tokio::fs::remove_dir_all(&staging).await;
    let parent = staging.parent().context("a repository needs a parent folder")?;
    tokio::fs::create_dir_all(parent).await?;
    let target = staging.to_string_lossy();
    let cloned = anonymous(parent, &["clone", "--quiet", "--no-checkout", "--no-hardlinks", "--", address, &target]).await;
    if !cloned.as_ref().is_ok_and(|out| out.success) {
        let _ = tokio::fs::remove_dir_all(&staging).await;
        bail!("git clone failed: {}", cloned.map_or_else(|error| error.to_string(), |out| out.stderr));
    }
    let repo = Repo::new(&staging);
    // Its own branch is on none of the user's; `unpack` sets the right one.
    let _ = repo.output(&["update-ref", "-d", "HEAD"]).await;
    let tips =
        repo.git(&["for-each-ref", "--sort=-committerdate", "--count=1000", "--format=%(objectname)", "refs/remotes/origin"]).await?;
    Ok(tips.lines().map(str::to_string).collect())
}

/// Whether anybody can read the repository at `address`, asked without this user's logins and settings.
pub async fn is_public(address: &str) -> bool {
    if !address.starts_with("https://") || clean_origin(address).as_deref() != Some(address) {
        return false;
    }
    let (folder, args) = (std::env::temp_dir(), ["ls-remote", "--quiet", "--", address, "HEAD"]);
    tokio::time::timeout(Duration::from_secs(10), anonymous(&folder, &args)).await.is_ok_and(|out| out.is_ok_and(|out| out.success))
}

async fn anonymous(folder: &Path, args: &[&str]) -> Result<GitOutput> {
    let nothing = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let env = [
        ("GIT_CONFIG_GLOBAL", nothing),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_ASKPASS", "true"),
        ("SSH_ASKPASS", "true"),
        ("GIT_ALLOW_PROTOCOL", "https"),
        ("GIT_LFS_SKIP_SMUDGE", "1"),
        // Not the repository this may be called in.
        ("GIT_CEILING_DIRECTORIES", "/"),
    ];
    let folder = Repo::new(folder);
    let mut all = vec!["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null"];
    all.extend_from_slice(args);
    folder.output_env(&all, &env, Some(GIT_TIMEOUT)).await
}

fn staging_of(into: &Path) -> Result<PathBuf> {
    let name = into.file_name().context("a repository needs a folder name")?;
    Ok(into.with_file_name(format!(".{}.partial", name.to_string_lossy())))
}

/// No hook, no large-file download, and no housekeeping in the middle of it.
async fn run(repo: &Repo, args: &[&str]) -> Result<()> {
    let mut all = vec!["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.autocrlf=false"];
    all.extend_from_slice(args);
    let out = repo.output_env(&all, &[("GIT_LFS_SKIP_SMUDGE", "1"), ("LC_ALL", "C")], Some(GIT_TIMEOUT)).await?;
    ensure!(out.success, "git {} failed: {}", args.first().unwrap_or(&""), out.stderr.chars().take(2000).collect::<String>());
    Ok(())
}

/// Files that say which packages a project needs. When none of them changed, installed packages still fit.
const DEPENDENCY_FILES: &[&str] = &[
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "requirements.txt",
    "pyproject.toml",
    "poetry.lock",
    "uv.lock",
    "Pipfile.lock",
    "Gemfile.lock",
    "go.mod",
    "go.sum",
    "composer.lock",
    "mix.lock",
    "pubspec.lock",
    "build.gradle",
    "build.gradle.kts",
    "pom.xml",
    "Podfile.lock",
    ".tool-versions",
    ".nvmrc",
    "mise.toml",
    "devcontainer.json",
];

/// Whether the packages a project needs differ between two commits. A commit that is gone counts as different.
pub async fn dependencies_differ(repo: &Repo, from: &str, to: &str) -> bool {
    !is_object_id(from) || !is_object_id(to) || lists_dependencies(repo, &["diff", "--name-only", "--no-renames", "-z", from, to]).await
}

/// Whether a commit has files that say which packages a project needs.
pub async fn has_dependencies(repo: &Repo, commit: &str) -> bool {
    !is_object_id(commit) || lists_dependencies(repo, &["ls-tree", "-r", "--name-only", "-z", commit]).await
}

async fn lists_dependencies(repo: &Repo, args: &[&str]) -> bool {
    match repo.output(args).await {
        Ok(out) if out.success => {
            out.stdout.split('\0').any(|path| path.rsplit('/').next().is_some_and(|name| DEPENDENCY_FILES.contains(&name)))
        }
        _ => true,
    }
}

#[cfg(test)]
#[path = "full_copy_tests.rs"]
mod tests;
