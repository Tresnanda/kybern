//! A thread's work as three separate states, to move between two checkouts of one repository.
//!
//! [`Repo::snapshot`] folds everything into one tree, which is right for a checkpoint. Work that has to continue
//! in another machine needs more: what was committed, what was staged, what was changed but not staged, and what
//! git never knew about. [`capture`] writes them as commits no branch points to, using indexes of its own, so the
//! user's index, branch and files are not touched:
//!
//! ```text
//! head ──┬── staged     the index
//!        └── worktree   the tracked files as they are on disk
//! untracked             files git does not track and does not ignore, with no parent
//! ```
//!
//! [`create_bundle`] packs them for a checkout that already has some commits, [`import`] takes a bundle from a
//! machine nobody trusts, and [`apply`] puts the work back. Small ignored files travel beside the bundle in a
//! [`crate::file_set`]; [`ignored_files`] picks them.
//!
//! **The importing side trusts nothing.** Objects pass git's own fsck before any ref exists, refs land only under
//! the prefix the caller names, branch names never become ref names, every listing is read up to a limit, and no
//! hook, filter or submodule runs.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use kybern_protocol::process::NoWindow;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use uuid::Uuid;

use crate::file_set::SourceFile;
use crate::safe_path::{MAX_PATH_BYTES, is_git_dir, is_safe_relative, link_stays_inside};
use crate::{AUTHOR_EMAIL, AUTHOR_NAME, Repo, SNAPSHOT_SKIP_BYTES};

/// Local branches one snapshot carries.
pub const MAX_BRANCHES: usize = 200;
/// Files git does not track that one snapshot carries.
pub const MAX_UNTRACKED_FILES: usize = 50_000;
/// All of those files together.
pub const MAX_UNTRACKED_BYTES: u64 = 1024 * 1024 * 1024;
/// Paths changed between a commit and the staged or working state.
const MAX_CHANGED_PATHS: usize = 500_000;
/// Files in a tree that is checked out on a trusted machine.
const MAX_TREE_FILES: usize = 1_000_000;
const MAX_TREE_BYTES: u64 = 50 * 1024 * 1024 * 1024;
/// Entries of `WorkSnapshot::left_out`: the rest is only counted.
const MAX_LEFT_OUT: usize = 200;
/// Longest git run while importing or applying untrusted work.
const GIT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Files and folders looked at while picking ignored files.
const MAX_IGNORED_VISITS: usize = 200_000;
/// Ignored files one save carries.
pub const MAX_IGNORED_FILES: usize = 5_000;

const REGULAR: &str = "100644";
const EXECUTABLE: &str = "100755";
const LINK: &str = "120000";
const SUBMODULE: &str = "160000";
/// The mode of a path that isn't there.
const GONE: &str = "000000";

/// Settings for every git command that touches untrusted work. A repository may point `core.hooksPath` into its own
/// tree, so hooks have to be off even though the hooks folder itself never travels.
const GUARDED: &[&str] = &[
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "fetch.recurseSubmodules=false",
    "-c",
    "fetch.fsckObjects=true",
    "-c",
    "transfer.fsckObjects=true",
    // Keep one pack: a small bundle of many or huge objects is not exploded into files.
    "-c",
    "fetch.unpackLimit=1",
    "-c",
    "transfer.unpackLimit=1",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
];

/// Why something is not part of a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeftOutReason {
    /// A login, key or env file.
    Secret,
    /// Too large, or past what one snapshot carries in total.
    TooLarge,
    /// A link that leads outside the project, or a name other systems cannot store.
    UnsafePath,
    /// A repository inside the project: its own commits and changes do not travel.
    NestedRepository,
    /// The file could not be read.
    Unreadable,
    /// A merge with conflicts was in progress: the files came along with their conflict markers, the merge did not.
    UnfinishedMerge,
    /// Changes put away with `git stash`: they may hold anything, logins included, and belong to every worktree.
    Stash,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeftOut {
    pub path: String,
    pub reason: LeftOutReason,
}

/// The work of one checkout. Every id is a commit.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkSnapshot {
    /// The commit checked out; `None` before the first commit.
    pub head: Option<String>,
    /// The branch checked out; `None` when detached.
    pub branch: Option<String>,
    pub staged: String,
    pub worktree: String,
    pub untracked: String,
    /// Local branches and their tips.
    #[serde(default)]
    pub branches: BTreeMap<String, String>,
    #[serde(default)]
    pub left_out: Vec<LeftOut>,
    /// How many more were left out than `left_out` lists.
    #[serde(default)]
    pub left_out_more: usize,
}

impl WorkSnapshot {
    /// Every commit of the snapshot with its place under a ref prefix. Branches are numbered: a branch name chosen
    /// elsewhere never becomes a path here.
    fn named_commits(&self) -> Vec<(String, &str)> {
        let mut out = Vec::new();
        if let Some(head) = &self.head {
            out.push(("head".to_string(), head.as_str()));
        }
        out.push(("staged".into(), &self.staged));
        out.push(("worktree".into(), &self.worktree));
        out.push(("untracked".into(), &self.untracked));
        out.extend(self.branches.values().enumerate().map(|(index, tip)| (format!("b{index}"), tip.as_str())));
        out
    }

    /// Every commit of the snapshot, for the next bundle's `known`.
    pub fn commits(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.named_commits().into_iter().map(|(_, id)| id.to_string()).collect();
        ids.sort();
        ids.dedup();
        ids
    }

    /// Whether both hold the same work, whatever was left out.
    pub fn same_work(&self, other: &WorkSnapshot) -> bool {
        self.head == other.head
            && self.branch == other.branch
            && self.staged == other.staged
            && self.worktree == other.worktree
            && self.untracked == other.untracked
            && self.branches == other.branches
    }

    /// Add what was left out of the files beside the bundle.
    pub fn note_left_out(&mut self, entries: Vec<LeftOut>) {
        for entry in entries {
            self.leave_out(&entry.path, entry.reason);
        }
    }

    /// Forget that the repositories at `paths` were left out: they travel on their own.
    pub fn travels_apart(&mut self, paths: &[String]) {
        self.left_out.retain(|entry| entry.reason != LeftOutReason::NestedRepository || !paths.contains(&entry.path));
    }

    fn leave_out(&mut self, path: &str, reason: LeftOutReason) {
        let path: String = path.chars().filter(|c| !c.is_control()).take(MAX_PATH_BYTES).collect();
        let entry = LeftOut { path, reason };
        if self.left_out.contains(&entry) {
        } else if self.left_out.len() < MAX_LEFT_OUT {
            self.left_out.push(entry);
        } else {
            self.left_out_more += 1;
        }
    }
}

/// What a snapshot never carries.
pub struct Rules<'a> {
    /// Logins, keys and env files, by path.
    pub secret: &'a (dyn Fn(&str) -> bool + Sync),
    /// Names of folders with installed dependencies, caches or build output. They only count when git ignores them.
    pub generated: &'a [String],
    /// Also untracked folders of [`SNAPSHOT_SKIP_BYTES`] or more. A checkpoint leaves them out too: they are data, not work, and
    /// half of one is of no use.
    pub large_folders: bool,
}

/// Folders that hold installed packages or caches whatever git thinks of them: a project without a `.gitignore`
/// still does not want them saved.
const ALWAYS_GENERATED: &[&str] =
    &["node_modules", "__pycache__", ".venv", ".tox", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".gradle"];

/// Extensions of compiler output, left out of the ignored files.
const COMPILED: &[&str] = &["o", "obj", "a", "so", "dylib", "dll", "lib", "pyc", "pyo", "class", "rlib", "rmeta", "wasm", "tsbuildinfo"];

/// One changed path, from `--raw`.
struct Change {
    old_mode: String,
    new_mode: String,
    old_id: String,
    new_id: String,
    path: String,
}

// ---- capture ----

/// Write the work in `repo` as commits no branch points to. Nothing the user can see changes: not the index, the
/// branch or a file. The same work gives the same ids.
pub async fn capture(repo: &Repo, rules: &Rules<'_>) -> Result<WorkSnapshot> {
    let (top, git_dir) = tokio::try_join!(repo.toplevel(), repo.git_dir())?;
    let git_dir = if git_dir.is_absolute() { git_dir } else { repo.workdir.join(git_dir) };
    let repo = Repo { workdir: top, env: repo.env.clone(), leave_out: repo.leave_out }
        .with_env([("GIT_OPTIONAL_LOCKS".to_string(), "0".to_string())]);
    let scratch = Scratch::new(&git_dir);
    let mut work = WorkSnapshot { head: repo.head().await, branch: current_branch(&repo).await, ..Default::default() };

    let index = scratch.index("staged");
    let index_path = repo.index_path().await?;
    let index_path = if index_path.is_absolute() { index_path } else { repo.workdir.join(index_path) };
    let written = tokio::fs::metadata(&index_path).await.and_then(|index| index.modified());
    match tokio::fs::copy(&index_path, &index.path).await {
        // Git looks again at files that are as new as the index. A copy that looks newer would hide an edit made in that moment.
        Ok(_) => std::fs::File::options().write(true).open(&index.path)?.set_modified(written?).context("copy the git index")?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("copy the git index"),
    }
    let env = [("GIT_INDEX_FILE", index.text.as_str())];
    flatten_unmerged(&repo, &env, &mut work).await?;

    // The index and then the tracked files, each compared with the commit so what may not travel goes back to it.
    let base = match &work.head {
        Some(head) => head.clone(),
        None => empty_tree(&repo).await?,
    };
    revert_refused(&repo, &env, &base, rules, &mut work).await?;
    let staged = repo.git_env(&["write-tree"], &env).await?;
    // `-u` takes every tracked file as it is on disk, deletions too, and leaves untracked ones alone.
    repo.git_env(&["add", "-u", "--", "."], &env).await?;
    revert_refused(&repo, &env, &base, rules, &mut work).await?;
    let worktree = repo.git_env(&["write-tree"], &env).await?;

    let parent = work.head.clone();
    work.staged = commit_tree(&repo, &staged, parent.as_deref(), "kybern staged").await?;
    work.worktree = commit_tree(&repo, &worktree, parent.as_deref(), "kybern worktree").await?;

    let large = if rules.large_folders { Vec::new() } else { repo.large_untracked(&[]).await? };
    let large: Vec<String> = large.into_iter().filter(|entry| !entry.secret).map(|entry| entry.path).collect();
    for path in &large {
        work.leave_out(path, LeftOutReason::TooLarge);
    }
    let in_large =
        |path: &str| large.iter().any(|large| path.strip_prefix(large).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')));
    let listed = repo.git(&["ls-files", "-z", "-o", "--exclude-standard"]).await?;
    let index = scratch.index("untracked");
    let env = [("GIT_INDEX_FILE", index.text.as_str())];
    let mut input = Vec::new();
    let (mut files, mut bytes) = (0usize, 0u64);
    let mut paths: Vec<&str> = listed.split('\0').filter(|path| !path.is_empty()).collect();
    paths.sort_unstable();
    for path in paths {
        if in_large(path) || path.split('/').any(|part| ALWAYS_GENERATED.contains(&part)) {
            continue;
        }
        // Git lists a repository inside this one as a folder.
        if path.ends_with('/') {
            work.leave_out(path.trim_end_matches('/'), LeftOutReason::NestedRepository);
            continue;
        }
        match judge_file(&repo.workdir, path, rules) {
            Ok(size) if size >= SNAPSHOT_SKIP_BYTES || files >= MAX_UNTRACKED_FILES || bytes + size > MAX_UNTRACKED_BYTES => {
                work.leave_out(path, LeftOutReason::TooLarge)
            }
            Ok(size) => {
                files += 1;
                bytes += size;
                input.extend_from_slice(path.as_bytes());
                input.push(0);
            }
            Err(Some(reason)) => work.leave_out(path, reason),
            Err(None) => {}
        }
    }
    // `--remove` lets a file that vanished since it was listed pass.
    feed(&repo, &["update-index", "--add", "--remove", "-z", "--stdin"], &env, &input).await?;
    let untracked = repo.git_env(&["write-tree"], &env).await?;
    work.untracked = commit_tree(&repo, &untracked, None, "kybern untracked").await?;

    if repo.output(&["rev-parse", "--verify", "--quiet", "refs/stash"]).await?.success {
        work.leave_out("stash", LeftOutReason::Stash);
    }
    // A branch another worktree has checked out is that one's work, not this one's.
    let format = "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(worktreepath)";
    let branches = repo.git(&["for-each-ref", "--sort=-committerdate", format, "refs/heads"]).await?;
    for line in branches.lines() {
        let mut fields = line.split('\0');
        let (Some(name), Some(tip), Some(here), Some(elsewhere)) = (fields.next(), fields.next(), fields.next(), fields.next()) else {
            continue;
        };
        let name = name.trim_start_matches("refs/heads/");
        if (here == "*" || elsewhere.is_empty()) && is_plain_branch_name(name) && work.branches.len() < MAX_BRANCHES {
            work.branches.insert(name.to_string(), tip.to_string());
        }
    }
    Ok(work)
}

/// `work` as one commit that a branch can start from: the checkout with every change and new file in it. That is the
/// commit checked out when there are none.
pub async fn as_commit(repo: &Repo, work: &WorkSnapshot, message: &str) -> Result<String> {
    let git_dir = repo.git_dir().await?;
    let git_dir = if git_dir.is_absolute() { git_dir } else { repo.workdir.join(git_dir) };
    let scratch = Scratch::new(&git_dir);
    let index = scratch.index("staged");
    let env = [("GIT_INDEX_FILE", index.text.as_str())];
    repo.git_env(&["read-tree", &work.worktree], &env).await?;
    let new = repo.git(&["ls-tree", "-r", "-z", "--full-tree", &work.untracked]).await?;
    feed(repo, &["update-index", "-z", "--index-info"], &env, new.as_bytes()).await?;
    let tree = repo.git_env(&["write-tree"], &env).await?;
    match &work.head {
        Some(head) if tree_of(repo, head).await? == tree => Ok(head.clone()),
        head => commit_tree(repo, &tree, head.as_deref(), message).await,
    }
}

/// Whether the checkout held anything that no commit has.
pub async fn is_uncommitted(repo: &Repo, work: &WorkSnapshot) -> Result<bool> {
    let committed = match &work.head {
        Some(head) => tree_of(repo, head).await?,
        None => empty_tree(repo).await?,
    };
    Ok(tree_of(repo, &work.worktree).await? != committed || tree_of(repo, &work.untracked).await? != empty_tree(repo).await?)
}

async fn tree_of(repo: &Repo, commit: &str) -> Result<String> {
    repo.git(&["rev-parse", "--verify", &format!("{commit}^{{tree}}")]).await
}

/// The size of a file that may travel, why it may not, or `Err(None)` for something that is simply not a file.
fn judge_file(root: &Path, path: &str, rules: &Rules<'_>) -> std::result::Result<u64, Option<LeftOutReason>> {
    if !is_safe_relative(path) {
        return Err(Some(LeftOutReason::UnsafePath));
    }
    if (rules.secret)(path) {
        return Err(Some(LeftOutReason::Secret));
    }
    let full = root.join(path);
    let meta = std::fs::symlink_metadata(&full).map_err(|_| None)?;
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(&full).map_err(|_| None)?;
        return match target.to_str() {
            Some(target) if link_stays_inside(path, target) => Ok(target.len() as u64),
            _ => Err(Some(LeftOutReason::UnsafePath)),
        };
    }
    if !meta.is_file() {
        return Err(None);
    }
    std::fs::File::open(&full).map_err(|_| Some(LeftOutReason::Unreadable))?;
    Ok(meta.len())
}

/// Give every path of an unfinished merge one entry again, ours when there is one, or a tree cannot be written.
async fn flatten_unmerged(repo: &Repo, env: &[(&str, &str)], work: &mut WorkSnapshot) -> Result<()> {
    let listing = repo.git_env(&["ls-files", "-u", "-z"], env).await?;
    let mut entries = BTreeMap::<&str, Option<(&str, &str)>>::new();
    for record in listing.split('\0').filter(|record| !record.is_empty()) {
        let Some((meta, path)) = record.split_once('\t') else { continue };
        let mut meta = meta.split(' ');
        let (Some(mode), Some(id), Some(stage)) = (meta.next(), meta.next(), meta.next()) else { continue };
        let ours = entries.entry(path).or_default();
        // Ours, else theirs: the file has to stay tracked, or its contents would be left behind.
        if stage == "2" || (stage == "3" && ours.is_none()) {
            *ours = Some((mode, id));
        }
    }
    if entries.is_empty() {
        return Ok(());
    }
    let mut input = Vec::new();
    for (path, ours) in entries {
        work.leave_out(path, LeftOutReason::UnfinishedMerge);
        let zeros = "0".repeat(ours.map_or(40, |(_, id)| id.len()));
        input.extend_from_slice(format!("0 {zeros}\t{path}\0").as_bytes());
        if let Some((mode, id)) = ours {
            input.extend_from_slice(format!("{mode} {id} 0\t{path}\0").as_bytes());
        }
    }
    feed(repo, &["update-index", "-z", "--index-info"], env, &input).await
}

/// Put every changed path that may not travel back to what the commit has.
async fn revert_refused(repo: &Repo, env: &[(&str, &str)], base: &str, rules: &Rules<'_>, work: &mut WorkSnapshot) -> Result<()> {
    let raw = records(repo, &["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", base], env, usize::MAX).await?;
    let mut input = Vec::new();
    for change in parse_raw(raw)? {
        let reason = if change.new_mode == SUBMODULE {
            // The entry itself is only an id and may stay; what is inside does not travel.
            work.leave_out(&change.path, LeftOutReason::NestedRepository);
            None
        } else if change.new_mode == "000000" {
            None
        } else if !is_safe_relative(&change.path) {
            Some(LeftOutReason::UnsafePath)
        } else if (rules.secret)(&change.path) {
            Some(LeftOutReason::Secret)
        } else if change.new_mode == LINK {
            let target = link_target(repo, &change.new_id).await?;
            (!target.is_some_and(|target| link_stays_inside(&change.path, &target))).then_some(LeftOutReason::UnsafePath)
        } else {
            None
        };
        let Some(reason) = reason else { continue };
        work.leave_out(&change.path, reason);
        input.extend_from_slice(format!("0 {}\t{}\0", "0".repeat(change.new_id.len()), change.path).as_bytes());
        if change.old_mode != "000000" {
            input.extend_from_slice(format!("{} {} 0\t{}\0", change.old_mode, change.old_id, change.path).as_bytes());
        }
    }
    if input.is_empty() { Ok(()) } else { feed(repo, &["update-index", "-z", "--index-info"], env, &input).await }
}

/// A commit with a fixed author and date, so the same tree on the same parent is always the same commit.
async fn commit_tree(repo: &Repo, tree: &str, parent: Option<&str>, message: &str) -> Result<String> {
    let mut args = vec!["commit-tree", tree, "-m", message];
    if let Some(parent) = parent {
        args.extend(["-p", parent]);
    }
    const DATE: &str = "@0 +0000";
    let env = [
        ("GIT_AUTHOR_NAME", AUTHOR_NAME),
        ("GIT_AUTHOR_EMAIL", AUTHOR_EMAIL),
        ("GIT_AUTHOR_DATE", DATE),
        ("GIT_COMMITTER_NAME", AUTHOR_NAME),
        ("GIT_COMMITTER_EMAIL", AUTHOR_EMAIL),
        ("GIT_COMMITTER_DATE", DATE),
    ];
    repo.git_env(&args, &env).await
}

/// The tree without files, which exists after this.
pub async fn empty_tree(repo: &Repo) -> Result<String> {
    // Written rather than named, so it is right in a SHA-256 repository too.
    repo.git(&["mktree"]).await
}

/// The branch checked out, before its first commit too.
async fn current_branch(repo: &Repo) -> Option<String> {
    let name = repo.git(&["symbolic-ref", "-q", "--short", "HEAD"]).await.ok()?;
    Some(name).filter(|name| is_plain_branch_name(name))
}

/// The ignored files small enough to save: smallest first, until `budget` bytes. Folders of dependencies, caches
/// and build output are not entered.
pub async fn ignored_files(repo: &Repo, rules: &Rules<'_>, budget: u64) -> Result<(Vec<SourceFile>, Vec<LeftOut>)> {
    let top = repo.toplevel().await?;
    let repo = Repo { workdir: top, env: repo.env.clone(), leave_out: repo.leave_out };
    // `--directory` names a wholly ignored folder once instead of everything in it.
    let listed = repo.git(&["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"]).await?;
    let stack = listed.split('\0').filter(|path| !path.is_empty()).rev().map(str::to_string).collect();
    let (found, left, _) = small_files(&repo.workdir, stack, None, rules, budget);
    Ok((found, left))
}

/// Whether `dir` is a git repository, a linked worktree or a bare repository. Only its own entries are looked at.
pub fn is_repository(dir: &Path) -> bool {
    let has = |name: &str| std::fs::symlink_metadata(dir.join(name));
    has(".git").is_ok()
        || (has("HEAD").is_ok_and(|head| head.is_file()) && ["objects", "refs"].iter().all(|name| has(name).is_ok_and(|dir| dir.is_dir())))
}

/// Whether a folder of this name holds only packages or caches in every project.
pub fn is_always_generated(name: &str) -> bool {
    ALWAYS_GENERATED.contains(&name)
}

/// The files in a folder that is no repository itself and holds the repositories `members`, by the same measure:
/// those of `entries`, or all of them. They are named relative to `folder`. The ones directly in it come first, so a large
/// folder doesn't take their place. No repository is entered, whether it is a member or not.
pub fn loose_files(
    folder: &Path,
    members: &[String],
    entries: Option<&[String]>,
    rules: &Rules<'_>,
    budget: u64,
) -> (Vec<SourceFile>, Vec<LeftOut>) {
    let mut stack: Vec<String> = match entries {
        Some(entries) => entries.to_vec(),
        None => std::fs::read_dir(folder)
            .map(|found| found.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default(),
    };
    // The last one is looked at first: the files, then the folders, each by name.
    stack.sort_by_cached_key(|entry| (!folder.join(entry).is_dir(), std::cmp::Reverse(entry.clone())));
    // Without git nobody says that a folder called `build` is only output.
    let (found, left, nested) = small_files(folder, stack, Some(members), &Rules { generated: &[], ..*rules }, budget);
    let mut work = WorkSnapshot { left_out: left, ..Default::default() };
    for path in &nested {
        work.leave_out(path, LeftOutReason::NestedRepository);
    }
    (found, work.left_out)
}

/// The files of `stack`, folders and files under `root`, that are small enough to save, and the repositories met there,
/// which are not entered. `beside` are the repositories the files lie beside: they are passed over, and what is directly
/// in `root` comes before what is in folders.
fn small_files(
    root: &Path,
    mut stack: Vec<String>,
    beside: Option<&[String]>,
    rules: &Rules<'_>,
    budget: u64,
) -> (Vec<SourceFile>, Vec<LeftOut>, Vec<String>) {
    let generated = |name: &str| is_always_generated(name) || rules.generated.iter().any(|entry| entry == name);
    let mut work = WorkSnapshot::default();
    let mut found: Vec<SourceFile> = Vec::new();
    let mut nested = Vec::new();
    let mut visits = 0;
    while let Some(entry) = stack.pop() {
        visits += 1;
        if visits > MAX_IGNORED_VISITS {
            work.leave_out(&entry, LeftOutReason::TooLarge);
            break;
        }
        let path = entry.trim_end_matches('/');
        if path.split('/').any(|part| generated(part) || is_git_dir(part)) {
            continue;
        }
        if beside.is_some_and(|members| members.iter().any(|member| member == path)) {
            continue;
        }
        let full = root.join(path);
        let Ok(meta) = std::fs::symlink_metadata(&full) else { continue };
        if meta.is_dir() {
            // A folder that says it is a cache.
            if full.join("CACHEDIR.TAG").exists() {
                continue;
            }
            if is_repository(&full) {
                nested.push(path.to_string());
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&full) else {
                work.leave_out(path, LeftOutReason::Unreadable);
                continue;
            };
            stack.extend(entries.flatten().map(|entry| format!("{path}/{}", entry.file_name().to_string_lossy())));
            continue;
        }
        // Links to somewhere else are recreated by whatever made them.
        if !meta.is_file() {
            continue;
        }
        let extension = path.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase());
        if extension.is_some_and(|extension| COMPILED.contains(&extension.as_str())) {
            continue;
        }
        match judge_file(root, path, rules) {
            Ok(size) => found.push(SourceFile { path: full, rel: path.to_string(), size }),
            Err(Some(reason)) => work.leave_out(path, reason),
            Err(None) => {}
        }
    }
    let in_folder = |file: &SourceFile| beside.is_some() && file.rel.contains('/');
    found.sort_by(|a, b| (in_folder(a), a.size, &a.rel).cmp(&(in_folder(b), b.size, &b.rel)));
    let mut total = 0;
    let mut names = HashSet::new();
    found.retain(|file| {
        let fits = names.len() < MAX_IGNORED_FILES && total + file.size <= budget;
        if !fits {
            work.leave_out(&file.rel, LeftOutReason::TooLarge);
            return false;
        }
        // Names that differ only in case are one file on some systems: the first one is kept.
        let first = names.insert(file.rel.to_lowercase());
        if first {
            total += file.size;
        } else {
            work.leave_out(&file.rel, LeftOutReason::UnsafePath);
        }
        first
    });
    (found, work.left_out, nested)
}

// ---- moving it ----

/// Commits named to the other side to find out what both have.
const RECENT_COMMITS: &str = "--max-count=1000";

/// The newest commits this repository has, from every branch and what was fetched.
pub async fn recent_commits(repo: &Repo) -> Result<Vec<String>> {
    let listed = repo.git(&["rev-list", RECENT_COMMITS, "HEAD", "--branches", "--remotes"]).await;
    // Before the first commit there is no HEAD, and no other branch counts then.
    Ok(listed.map(|listed| listed.lines().map(str::to_string).collect()).unwrap_or_default())
}

/// The commits among `named`, which somebody else listed, that this repository has too, without the ones another one
/// of them already reaches.
pub async fn common_commits(repo: &Repo, named: &[String]) -> Result<Vec<String>> {
    let named: Vec<&String> = named.iter().filter(|id| is_object_id(id)).take(1000).collect();
    if named.is_empty() {
        return Ok(Vec::new());
    }
    let input: String = named.iter().map(|id| format!("{id}\n")).collect();
    let listed = ask(repo, &["cat-file", "--batch-check=%(objectname) %(objecttype)"], &[], input.as_bytes()).await?;
    let here: Vec<&str> = listed.lines().filter_map(|line| line.strip_suffix(" commit")).collect();
    if here.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = vec!["merge-base", "--independent"];
    args.extend(here);
    Ok(repo.git(&args).await?.lines().map(str::to_string).collect())
}

/// The ref a bundle carries one commit under.
fn bundle_ref(id: Uuid, name: &str) -> String {
    format!("refs/kybern/work/{id}/{name}")
}

/// Write the commits of `work` that `known` does not reach to `out`. `None` when there is nothing to send. Commits
/// in `known` that this repository lacks are passed over.
pub async fn create_bundle(repo: &Repo, work: &WorkSnapshot, id: Uuid, known: &[String], out: &Path, limit: u64) -> Result<Option<u64>> {
    bundle_commits(repo, &work.named_commits(), id, known, out, limit).await
}

/// One commit and what it needs, for a push that another machine makes: see [`import_commit`].
pub async fn create_commit_bundle(repo: &Repo, commit: &str, id: Uuid, known: &[String], out: &Path, limit: u64) -> Result<Option<u64>> {
    bundle_commits(repo, &[("commit".to_string(), commit)], id, known, out, limit).await
}

async fn bundle_commits(repo: &Repo, named: &[(String, &str)], id: Uuid, known: &[String], out: &Path, limit: u64) -> Result<Option<u64>> {
    if let Some(parent) = out.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let _ = tokio::fs::remove_file(out).await;
    let refs: Vec<String> = named.iter().map(|(name, _)| bundle_ref(id, name)).collect();
    let mut create = String::new();
    for ((_, commit), name) in named.iter().zip(&refs) {
        ensure!(is_object_id(commit), "{commit:?} is not a commit");
        create.push_str(&format!("update {name} {commit}\n"));
    }
    let mut have = Vec::new();
    for commit in known {
        if is_object_id(commit) && is_commit(repo, commit).await {
            have.push(format!("^{commit}"));
        }
    }
    let out_text = out.to_string_lossy().into_owned();
    let mut args: Vec<&str> = vec!["bundle", "create", "--quiet", &out_text];
    args.extend(refs.iter().map(String::as_str));
    args.extend(have.iter().map(String::as_str));
    let result = async {
        feed(repo, &["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], &[], create.as_bytes()).await?;
        guarded(repo, &args).await
    }
    .await;
    delete_refs(repo, &format!("refs/kybern/work/{id}")).await;
    let result = result?;
    if !result.success {
        let _ = tokio::fs::remove_file(out).await;
        if result.stderr.contains("empty bundle") {
            return Ok(None);
        }
        bail!("git bundle create failed: {}", result.stderr.trim());
    }
    let size = tokio::fs::metadata(out).await?.len();
    if size > limit {
        let _ = tokio::fs::remove_file(out).await;
        bail!("the work is {} MiB, over the {} MiB limit", size / (1024 * 1024), limit / (1024 * 1024));
    }
    Ok(Some(size))
}

/// Why work could not be imported.
#[derive(Debug, thiserror::Error)]
pub enum ImportError {
    /// The bundle builds on commits this checkout lacks: one made without `known` would work.
    #[error("this checkout lacks commits the work builds on")]
    MissingBase,
    /// The work breaks a rule. Sending the same again will not help.
    #[error("the work was refused: {0}")]
    Refused(String),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

fn refused(reason: impl Into<String>) -> ImportError {
    ImportError::Refused(reason.into())
}

/// Take untrusted `work` into `repo` under `prefix` (`refs/kybern/…`), which must be new. `bundle` holds the commits
/// that `known`, the ones this side told the sender about, does not reach. Either everything is there, checked and
/// kept by refs under `prefix`, or nothing is.
pub async fn import(
    repo: &Repo,
    bundle: Option<&Path>,
    work: &WorkSnapshot,
    id: Uuid,
    known: &[String],
    prefix: &str,
) -> Result<(), ImportError> {
    if !prefix.starts_with("refs/kybern/") {
        return Err(ImportError::Other(anyhow!("{prefix} is not one of Kybern's refs")));
    }
    check_shape(work)?;
    let result = async {
        import_commits(repo, bundle, &work.named_commits(), id, known, prefix).await?;
        check_contents(repo, work).await
    }
    .await;
    if result.is_err() {
        delete_refs(repo, prefix).await;
    }
    result
}

/// [`import`] for one commit of [`create_commit_bundle`], kept as `<prefix>/commit`.
pub async fn import_commit(
    repo: &Repo,
    bundle: Option<&Path>,
    commit: &str,
    id: Uuid,
    known: &[String],
    prefix: &str,
) -> Result<(), ImportError> {
    if !is_object_id(commit) || !prefix.starts_with("refs/kybern/") {
        return Err(refused("a commit id is not valid"));
    }
    let result = import_commits(repo, bundle, &[("commit".to_string(), commit)], id, known, prefix).await;
    if result.is_err() {
        delete_refs(repo, prefix).await;
    }
    result
}

/// Run git with what may come from an untrusted machine: no hooks, submodules or prompts.
pub async fn guarded(repo: &Repo, args: &[&str]) -> Result<crate::GitOutput> {
    let mut all = GUARDED.to_vec();
    all.extend_from_slice(args);
    // Its messages are read, so they have to be the English ones.
    repo.output_env(&all, &[("LC_ALL", "C")], Some(GIT_TIMEOUT)).await
}

/// The parts of a snapshot that can be judged without git.
fn check_shape(work: &WorkSnapshot) -> Result<(), ImportError> {
    if work.branches.len() > MAX_BRANCHES || work.left_out.len() > MAX_LEFT_OUT {
        return Err(refused("too many branches or notes"));
    }
    if work.left_out.iter().any(|entry| entry.path.len() > 4 * MAX_PATH_BYTES) {
        return Err(refused("a note is too long"));
    }
    if work.named_commits().iter().any(|(_, commit)| !is_object_id(commit)) {
        return Err(refused("a commit id is not valid"));
    }
    if work.branches.keys().chain(&work.branch).any(|name| !is_plain_branch_name(name)) {
        return Err(refused("a branch name is not valid"));
    }
    Ok(())
}

/// Take the commits `named` (a name under `prefix`, and its commit) from an untrusted bundle that carries each under
/// [`bundle_ref`]`(id, name)`. The caller removes the refs under `prefix` when this fails.
async fn import_commits(
    repo: &Repo,
    bundle: Option<&Path>,
    named: &[(String, &str)],
    id: Uuid,
    known: &[String],
    prefix: &str,
) -> Result<(), ImportError> {
    let mut advertised = BTreeMap::new();
    if let Some(bundle) = bundle {
        let bundle_text = bundle.to_string_lossy().into_owned();
        let verify = guarded(repo, &["bundle", "verify", &bundle_text]).await?;
        if !verify.success {
            if verify.stderr.contains("prerequisite") || verify.stderr.contains("lacks") {
                return Err(ImportError::MissingBase);
            }
            return Err(refused(format!("the bundle is not valid: {}", brief(&verify.stderr))));
        }
        let heads = guarded(repo, &["bundle", "list-heads", &bundle_text]).await?;
        for line in heads.stdout.lines().take(named.len() + 1) {
            let Some((commit, name)) = line.split_once(' ') else { continue };
            advertised.insert(name.to_string(), commit.to_string());
        }
        let mut refspecs = Vec::new();
        for (name, commit) in named {
            let source = bundle_ref(id, name);
            match advertised.get(&source) {
                Some(tip) if tip == commit => refspecs.push(format!("+{source}:{prefix}/{name}")),
                Some(_) => return Err(refused("the bundle does not match its description")),
                None => {}
            }
        }
        if refspecs.len() != advertised.len() {
            return Err(refused("the bundle holds something it does not mention"));
        }
        let mut args = vec![
            "fetch",
            "--quiet",
            "--atomic",
            "--no-tags",
            "--no-prune",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "--no-auto-maintenance",
            "--end-of-options",
            &bundle_text,
        ];
        args.extend(refspecs.iter().map(String::as_str));
        let fetch = guarded(repo, &args).await?;
        if !fetch.success {
            return Err(refused(format!("git did not accept the bundle: {}", brief(&fetch.stderr))));
        }
        let tips: Vec<&str> = advertised.values().map(String::as_str).collect();
        check_sent(repo, bundle, &tips, known).await?;
    }
    // What the bundle did not carry has to be something this side already offered, not any commit it happens to have.
    let mut keep = String::new();
    for (name, commit) in named {
        if advertised.contains_key(&bundle_ref(id, name)) {
            continue;
        }
        if !is_commit(repo, commit).await {
            return Err(ImportError::MissingBase);
        }
        let mut offered = false;
        for base in known.iter().filter(|base| is_object_id(base)) {
            offered |= repo.is_ancestor(commit, base).await.unwrap_or(false);
        }
        if !offered {
            return Err(refused("the work names a commit it did not send"));
        }
        keep.push_str(&format!("update {prefix}/{name} {commit}\n"));
    }
    if !keep.is_empty() {
        feed(repo, &["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], &[], keep.as_bytes()).await?;
    }
    for (_, commit) in named {
        if !is_commit(repo, commit).await {
            return Err(refused("something in the work is not a commit"));
        }
    }
    Ok(())
}

/// Refuse a bundle that names something it doesn't hold. Git is content when nothing is missing here, so a sender that
/// only knows the id of a commit or file of this checkout could have it kept, and pushed, as its own work.
async fn check_sent(repo: &Repo, bundle: &Path, tips: &[&str], known: &[String]) -> Result<(), ImportError> {
    let sent = sent_objects(repo, bundle).await?;
    let known: Vec<&str> = known.iter().map(String::as_str).filter(|id| is_object_id(id)).collect();
    let mut missing = HashSet::new();
    objects(repo, tips, &known, |id| {
        if !sent.contains(id) {
            missing.insert(id.to_string());
        }
    })
    .await?;
    if !missing.is_empty() {
        // Something from older history that came back, for example: the sender knew that this side has it.
        objects(repo, &known, &[], |id| {
            missing.remove(id);
        })
        .await?;
    }
    if missing.is_empty() { Ok(()) } else { Err(refused("the work names something it did not send")) }
}

/// Every object that `tips` reach and `without` don't, by id.
async fn objects(repo: &Repo, tips: &[&str], without: &[&str], mut each: impl FnMut(&str)) -> Result<()> {
    if tips.is_empty() {
        return Ok(());
    }
    let mut args = GUARDED.to_vec();
    args.extend(["rev-list", "--objects", "--ignore-missing", "--stdin"]);
    let mut child = spawn(repo, &args, &[("GIT_NO_REPLACE_OBJECTS", "1")], Stdio::piped())?;
    let mut stdin = child.stdin.take().context("git stdin")?;
    let input: String = tips.iter().map(|id| format!("{id}\n")).chain(without.iter().map(|id| format!("^{id}\n"))).collect();
    let mut stdout = BufReader::new(child.stdout.take().context("git stdout")?);
    let mut stderr = child.stderr.take().context("git stderr")?.take(64 * 1024);
    let read = async {
        // A path can be anything, so the lines are bytes.
        let mut line = Vec::new();
        while stdout.read_until(b'\n', &mut line).await? > 0 {
            let id = line.split(|byte| matches!(byte, b' ' | b'\n')).next().unwrap_or_default();
            each(std::str::from_utf8(id).unwrap_or_default());
            line.clear();
        }
        anyhow::Ok(())
    };
    let write = async move {
        let _ = stdin.write_all(input.as_bytes()).await;
        drop(stdin);
    };
    let mut why = Vec::new();
    let done = async { tokio::join!(write, read, stderr.read_to_end(&mut why)) };
    tokio::time::timeout(GIT_TIMEOUT, done).await.context("git rev-list took too long")?.1?;
    ensure!(child.wait().await?.success(), "git rev-list failed: {}", brief(&String::from_utf8_lossy(&why)));
    Ok(())
}

/// The objects a bundle really carries. Git completes a pack with the objects its differences build on; those come after
/// the ones that were sent, and don't count.
async fn sent_objects(repo: &Repo, bundle: &Path) -> Result<HashSet<String>, ImportError> {
    let (path, bundle) = (bundle.with_extension("pack-check"), bundle.to_path_buf());
    let _ = tokio::fs::remove_dir_all(&path).await;
    tokio::fs::create_dir_all(&path).await.map_err(anyhow::Error::from)?;
    let listed = list_sent(repo, &bundle, &path.join("sent.pack")).await;
    let _ = tokio::fs::remove_dir_all(&path).await;
    listed
}

async fn list_sent(repo: &Repo, bundle: &Path, pack: &Path) -> Result<HashSet<String>, ImportError> {
    let bundle = bundle.to_path_buf();
    let (file, size) = tokio::task::spawn_blocking(move || pack_in(&bundle)).await.map_err(anyhow::Error::from)??;
    let pack_text = pack.to_string_lossy().into_owned();
    let mut args = GUARDED.to_vec();
    args.extend(["index-pack", "--stdin", "--fix-thin", &pack_text]);
    let indexed = spawn(repo, &args, &[], Stdio::from(file))?.wait_with_output();
    let indexed = tokio::time::timeout(GIT_TIMEOUT, indexed).await.context("git index-pack took too long")?.map_err(anyhow::Error::from)?;
    if !indexed.status.success() {
        return Err(refused(format!("the pack is not valid: {}", brief(&String::from_utf8_lossy(&indexed.stderr)))));
    }
    let index = std::fs::File::open(pack.with_extension("idx")).map_err(anyhow::Error::from)?;
    let mut child = spawn(repo, &["show-index"], &[], Stdio::from(index))?;
    let mut lines = BufReader::new(child.stdout.take().context("git stdout")?).lines();
    let mut sent = HashSet::new();
    while let Some(line) = lines.next_line().await.map_err(anyhow::Error::from)? {
        let mut words = line.split(' ');
        let (Some(offset), Some(id)) = (words.next().and_then(|offset| offset.parse::<u64>().ok()), words.next()) else { continue };
        // The pack as it was sent ends with its own hash, as long as an id.
        if offset < size.saturating_sub(id.len() as u64 / 2) {
            sent.insert(id.to_string());
        }
    }
    if !child.wait().await.map_err(anyhow::Error::from)?.success() {
        return Err(anyhow!("git show-index failed").into());
    }
    Ok(sent)
}

/// The bundle, open where its pack begins, and the size of the pack.
fn pack_in(bundle: &Path) -> Result<(std::fs::File, u64)> {
    use std::io::{BufRead as _, Read as _, Seek as _, SeekFrom};
    /// The refs and commits a bundle names ahead of its pack.
    const MAX_HEADER: u64 = 64 * 1024 * 1024;
    let mut file = std::fs::File::open(bundle)?;
    let size = file.metadata()?.len();
    let mut head = std::io::BufReader::new((&mut file).take(MAX_HEADER));
    let (mut start, mut line) = (0, Vec::new());
    loop {
        line.clear();
        let read = head.read_until(b'\n', &mut line)?;
        ensure!(read > 0, "the bundle has no pack");
        start += read as u64;
        if line == b"\n" {
            break;
        }
    }
    file.seek(SeekFrom::Start(start))?;
    Ok((file, size - start))
}

/// The staged, changed and untracked files, which are written to disk by [`apply`].
async fn check_contents(repo: &Repo, work: &WorkSnapshot) -> Result<(), ImportError> {
    let head = work.head.as_deref().unwrap_or_default();
    for (commit, expected) in [(&work.staged, head), (&work.worktree, head), (&work.untracked, "")] {
        let line = repo.git(&["rev-list", "--parents", "-n", "1", commit]).await?;
        if line.split(' ').nth(1).unwrap_or_default() != expected || line.split(' ').count() > 2 {
            return Err(refused("the work is not built the way Kybern builds it"));
        }
    }
    let base = match &work.head {
        Some(head) => head.clone(),
        None => empty_tree(repo).await?,
    };
    for commit in [&work.staged, &work.worktree] {
        let raw =
            records(repo, &["diff-tree", "-r", "--raw", "-z", "--no-renames", "--no-abbrev", &base, commit], &[], 2 * MAX_CHANGED_PATHS)
                .await
                .map_err(over_limit)?;
        for change in parse_raw(raw)? {
            if change.new_mode != "000000" {
                check_entry(repo, &change.path, &change.new_mode, &change.new_id, true).await?;
            }
        }
    }
    let mut bytes = 0u64;
    for entry in tree(repo, &work.untracked, MAX_UNTRACKED_FILES).await? {
        check_entry(repo, &entry.path, &entry.mode, &entry.id, false).await?;
        bytes = bytes.saturating_add(entry.size);
        if bytes > MAX_UNTRACKED_BYTES {
            return Err(refused("the untracked files are too large"));
        }
    }
    Ok(())
}

async fn check_entry(repo: &Repo, path: &str, mode: &str, id: &str, submodules: bool) -> Result<(), ImportError> {
    if !is_safe_relative(path) {
        return Err(refused(format!("{:?} is not an allowed path", brief(path))));
    }
    match mode {
        REGULAR | EXECUTABLE => Ok(()),
        SUBMODULE if submodules => Ok(()),
        LINK if link_target(repo, id).await?.is_some_and(|target| link_stays_inside(path, &target)) => Ok(()),
        LINK => Err(refused(format!("the link {path} leads outside the project"))),
        _ => Err(refused(format!("{path} is not a plain file"))),
    }
}

/// Where a link points; `None` when that is longer than any allowed target.
async fn link_target(repo: &Repo, id: &str) -> Result<Option<String>> {
    let size: u64 = repo.git(&["cat-file", "-s", id]).await?.parse().context("read the size of a link")?;
    if size > MAX_PATH_BYTES as u64 {
        return Ok(None);
    }
    // Not trimmed by `git`: a target may end in a line break, which is not allowed either.
    let mut bytes = Vec::new();
    let mut child = spawn(repo, &["cat-file", "blob", id], &[], Stdio::null())?;
    child.stdout.take().context("git stdout")?.take(size + 1).read_to_end(&mut bytes).await?;
    ensure!(child.wait().await?.success(), "git cat-file failed");
    Ok(String::from_utf8(bytes).ok())
}

// ---- the trusted side's own version of some files ----

/// A file, or a link, of a commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeFile {
    pub path: String,
    pub id: String,
    pub size: u64,
    pub link: bool,
    pub executable: bool,
}

/// A path that is not the same in two commits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Changed {
    pub path: String,
    /// What the second one has there. `None`: nothing.
    pub file: Option<TreeFile>,
}

pub async fn tree_files(repo: &Repo, commit: &str) -> Result<Vec<TreeFile>> {
    let entries = tree(repo, commit, MAX_TREE_FILES).await?;
    Ok(entries.into_iter().map(|TreeEntry { mode, id, size, path }| tree_file(path, id, size, &mode)).collect())
}

fn tree_file(path: String, id: String, size: u64, mode: &str) -> TreeFile {
    TreeFile { path, id, size, link: mode == LINK, executable: mode == EXECUTABLE }
}

/// Every path at which `theirs` isn't what `own` is. Sizes are not looked up.
pub async fn changes(repo: &Repo, own: &str, theirs: &str) -> Result<Vec<Changed>> {
    let changes = differences(repo, own, theirs).await?.into_iter().map(|change| Changed {
        path: change.path.clone(),
        file: (change.new_mode != GONE).then(|| tree_file(change.path, change.new_id, 0, &change.new_mode)),
    });
    Ok(changes.collect())
}

async fn differences(repo: &Repo, own: &str, theirs: &str) -> Result<Vec<Change>> {
    ensure!(is_object_id(own) && is_object_id(theirs), "not a commit id");
    let args = ["diff-tree", "-r", "--raw", "-z", "--no-renames", "--no-abbrev", own, theirs];
    parse_raw(records(repo, &args, &[], 2 * MAX_CHANGED_PATHS).await?)
}

/// The contents of a file by its id. `None` when it is longer than `limit`, or no file.
pub async fn read_file(repo: &Repo, id: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    ensure!(is_object_id(id), "not a file's id");
    let size = repo.output(&["cat-file", "-s", id]).await?;
    if !size.success || size.stdout.trim().parse::<u64>().map_or(true, |size| size > limit) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    let mut child = spawn(repo, &["cat-file", "blob", id], &[], Stdio::null())?;
    child.stdout.take().context("git stdout")?.take(limit + 1).read_to_end(&mut bytes).await?;
    Ok(child.wait().await?.success().then_some(bytes))
}

/// `work`, whose commits `repo` has, with `paths` as the commit or tree `own` has them: what isn't there is left out. The
/// commit that was checked out stays, so git shows these files as changed.
pub async fn with_own(repo: &Repo, work: &WorkSnapshot, own: &str, paths: &BTreeSet<String>) -> Result<WorkSnapshot> {
    check_shape(work)?;
    check_contents(repo, work).await?;
    let git_dir = repo.git_dir().await?;
    let git_dir = if git_dir.is_absolute() { git_dir } else { repo.workdir.join(git_dir) };
    let scratch = Scratch::new(&git_dir);
    let mut ours = work.clone();
    let untracked = tree_files(repo, &work.untracked).await?;
    let loose: HashSet<&str> = untracked.iter().map(|file| file.path.as_str()).filter(|path| !paths.contains(*path)).collect();
    // Where the work has a file now, a folder of ours has no place.
    let has_place = |path: &str| !path.match_indices('/').any(|(at, _)| loose.contains(&path[..at]));
    let gone = |id_len: usize, path: &str| format!("0 {}\t{path}\0", "0".repeat(id_len));
    for (name, commit) in [("staged", &mut ours.staged), ("worktree", &mut ours.worktree)] {
        let (mut out, mut back) = (String::new(), String::new());
        for change in differences(repo, own, commit).await?.into_iter().filter(|change| paths.contains(&change.path)) {
            if change.new_mode != GONE {
                out.push_str(&gone(change.new_id.len(), &change.path));
            }
            // A link that no checkout of untrusted work may have is left out, also when it is ours.
            let fits = match change.old_mode.as_str() {
                REGULAR | EXECUTABLE => true,
                LINK => link_target(repo, &change.old_id).await?.is_some_and(|target| link_stays_inside(&change.path, &target)),
                _ => false,
            };
            if fits && is_safe_relative(&change.path) && has_place(&change.path) {
                back.push_str(&format!("{} {} 0\t{}\0", change.old_mode, change.old_id, change.path));
            }
        }
        *commit = edited(repo, &scratch.index(name), commit, &(out + &back), work.head.as_deref()).await?;
    }
    let out: String = untracked.iter().filter(|file| paths.contains(&file.path)).map(|file| gone(file.id.len(), &file.path)).collect();
    ours.untracked = edited(repo, &scratch.index("untracked"), &work.untracked, &out, None).await?;
    Ok(ours)
}

/// `commit` with some entries changed, on `parent`.
async fn edited(repo: &Repo, index: &ScratchIndex, commit: &str, entries: &str, parent: Option<&str>) -> Result<String> {
    if entries.is_empty() {
        return Ok(commit.to_string());
    }
    let env = [("GIT_INDEX_FILE", index.text.as_str())];
    repo.git_env(&["read-tree", commit], &env).await?;
    feed(repo, &["update-index", "--replace", "-z", "--index-info"], &env, entries.as_bytes()).await?;
    let tree = repo.git_env(&["write-tree"], &env).await?;
    commit_tree(repo, &tree, parent, "kybern: own versions").await
}

// ---- putting it back ----

/// Where [`apply`] works.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    /// A checkout in a box, which other worktrees may share the repository with. Its own branch is set to the saved
    /// one; the others are created or moved forward, never back, and never while another worktree is on them.
    Box,
    /// A worktree on a trusted machine that was added for this work, on its own branch and without files yet. The
    /// other branches stay under Kybern's refs, and links that lead outside the project are refused.
    Trusted,
}

/// Put `work`, whose commits `repo` already has, into the checkout `repo`: files as they were on disk, the index as
/// it was staged, untracked files untracked. Files git ignores are left alone.
pub async fn apply(repo: &Repo, work: &WorkSnapshot, target: Target) -> Result<(), ImportError> {
    check_shape(work)?;
    let top = repo.toplevel().await?;
    let git_dir = repo.git_dir().await?;
    let git_dir = if git_dir.is_absolute() { git_dir } else { repo.workdir.join(git_dir) };
    let repo = &Repo { workdir: top, env: repo.env.clone(), leave_out: repo.leave_out };
    check_contents(repo, work).await?;
    if target == Target::Trusted {
        check_checkout(repo, work).await?;
    }
    let scratch = Scratch::new(&git_dir);
    let filters = no_filters(repo).await;
    let run = async |args: &[&str], env: &[(&str, &str)]| -> Result<()> {
        let mut all: Vec<&str> = GUARDED.to_vec();
        for setting in &filters {
            all.extend(["-c", setting]);
        }
        all.extend_from_slice(args);
        let mut env = env.to_vec();
        env.push(("GIT_LFS_SKIP_SMUDGE", "1"));
        let out = repo.output_env(&all, &env, Some(GIT_TIMEOUT)).await?;
        ensure!(out.success, "git {} failed: {}", args.first().unwrap_or(&""), brief(&out.stderr));
        Ok(())
    };
    if target == Target::Box {
        // Detach first: a branch that is checked out cannot be moved under it.
        match &work.head {
            Some(head) => run(&["checkout", "--quiet", "--force", "--detach", head], &[]).await?,
            None => run(&["read-tree", "--reset", "-u", &empty_tree(repo).await?], &[]).await?,
        }
        let own = restore_branches(repo, work).await?;
        if let Some(branch) = own {
            run(&["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")], &[]).await?;
        }
    }
    run(&["read-tree", "--reset", "-u", &work.worktree], &[]).await?;
    let index = scratch.index("untracked");
    let env = [("GIT_INDEX_FILE", index.text.as_str())];
    run(&["read-tree", &work.untracked], &env).await?;
    let force = if target == Target::Box { vec!["checkout-index", "--all", "--force"] } else { vec!["checkout-index", "--all"] };
    run(&force, &env).await?;
    // Only the index: the files already are what the working state says.
    run(&["read-tree", "--reset", &work.staged], &[]).await?;
    let _ = repo.output(&["update-index", "-q", "--refresh"]).await;
    Ok(())
}

/// Set the local branches of a box to the saved ones as far as that takes nothing from another worktree. Returns the
/// branch to check out; `None` stays detached, with the same work.
async fn restore_branches<'a>(repo: &Repo, work: &'a WorkSnapshot) -> Result<Option<&'a str>> {
    let listed = repo.git(&["for-each-ref", "--format=%(refname:lstrip=2)%00%(objectname)%00%(worktreepath)", "refs/heads"]).await?;
    let there: BTreeMap<&str, (&str, bool)> = listed
        .lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once('\0')?;
            let (tip, worktree) = rest.split_once('\0')?;
            Some((name, (tip, !worktree.is_empty())))
        })
        .collect();
    let own = work.branch.as_deref().filter(|name| there.get(name).is_none_or(|(_, used)| !used));
    let mut update = String::new();
    for (name, tip) in &work.branches {
        let set = match there.get(name.as_str()) {
            None => true,
            Some((_, true)) => false,
            Some((old, false)) => Some(name.as_str()) == own || repo.is_ancestor(old, tip).await.unwrap_or(false),
        };
        if set {
            update.push_str(&format!("update refs/heads/{name} {tip}\n"));
        }
    }
    feed(repo, &["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], &[], update.as_bytes()).await?;
    Ok(own)
}

/// Add a worktree for untrusted work: the new branch `branch` at `head`, no files yet. [`apply`] fills it.
pub async fn add_worktree(repo: &Repo, path: &Path, branch: &str, head: &str) -> Result<()> {
    ensure!(is_plain_branch_name(branch) && is_object_id(head), "{branch:?} is not a branch name");
    let path = path.to_string_lossy();
    let out = guarded(repo, &["worktree", "add", "--quiet", "--no-track", "--no-checkout", "-b", branch, &path, head]).await?;
    ensure!(out.success, "git worktree add failed: {}", brief(&out.stderr));
    Ok(())
}

/// Everything a checkout of `work` writes, before a trusted machine writes it: a small repository can describe
/// millions of files, and a committed link can lead anywhere.
async fn check_checkout(repo: &Repo, work: &WorkSnapshot) -> Result<(), ImportError> {
    let mut bytes = 0u64;
    for entry in tree(repo, &work.worktree, MAX_TREE_FILES).await? {
        bytes = bytes.saturating_add(entry.size);
        if bytes > MAX_TREE_BYTES {
            return Err(refused("the project is too large"));
        }
        if entry.mode == LINK {
            check_entry(repo, &entry.path, &entry.mode, &entry.id, true).await?;
        }
    }
    Ok(())
}

/// Settings that turn off the smudge, clean and process commands of every filter the user configured: a tree from
/// elsewhere picks which files they run on.
async fn no_filters(repo: &Repo) -> Vec<String> {
    let Ok(out) = repo.output(&["config", "--name-only", "-z", "--get-regexp", r"^filter\."]).await else { return Vec::new() };
    let mut settings: Vec<String> = out
        .stdout
        .split('\0')
        .filter_map(|key| key.rsplit_once('.'))
        .filter(|(name, _)| !name.contains('='))
        .flat_map(|(name, _)| ["smudge=", "clean=", "process=", "required=false"].map(|rest| format!("{name}.{rest}")))
        .collect();
    settings.sort();
    settings.dedup();
    settings
}

/// Delete every ref below `prefix`. It ends even when the caller is dropped: git locks all packed refs for it, and one that
/// is cut off leaves the lock in the user's repository, where every later deletion of a branch fails on it.
pub async fn delete_refs(repo: &Repo, prefix: &str) {
    let (repo, prefix) = (repo.clone(), prefix.to_string());
    let done = tokio::spawn(async move {
        let Ok(listed) = repo.git(&["for-each-ref", "--format=delete %(refname)", &prefix]).await else { return };
        if !listed.is_empty() {
            let _ = feed(&repo, &["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], &[], format!("{listed}\n").as_bytes()).await;
        }
    });
    let _ = done.await;
}

// ---- helpers ----

/// A branch name that is safe to give to git and to print: git's own rules, and a little stricter.
pub fn is_plain_branch_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.eq_ignore_ascii_case("HEAD")
        && !name.starts_with("refs/")
        && !name.starts_with(['-', '+'])
        && !name.contains("..")
        && !name.contains("@{")
        && name != "@"
        && !name.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\' | '\u{fffd}'))
        && name.split('/').all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with('.') && !part.ends_with(".lock"))
}

/// A full object id.
pub fn is_object_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

async fn is_commit(repo: &Repo, id: &str) -> bool {
    repo.output(&["cat-file", "-t", id]).await.is_ok_and(|out| out.success && out.stdout == "commit")
}

/// The first line of something git or the sender wrote, short enough for an error.
fn brief(text: &str) -> String {
    text.lines().next().unwrap_or_default().chars().filter(|c| !c.is_control()).take(300).collect()
}

fn over_limit(error: anyhow::Error) -> ImportError {
    if error.is::<OverLimit>() { refused("it holds too many files") } else { ImportError::Other(error) }
}

#[derive(Debug, thiserror::Error)]
#[error("git listed more than expected")]
struct OverLimit;

struct TreeEntry {
    mode: String,
    id: String,
    size: u64,
    path: String,
}

async fn tree(repo: &Repo, commit: &str, limit: usize) -> Result<Vec<TreeEntry>, ImportError> {
    let listed = records(repo, &["ls-tree", "-r", "-l", "-z", "--full-tree", commit], &[], limit).await.map_err(over_limit)?;
    listed
        .into_iter()
        .map(|record| {
            let (meta, path) = record.split_once('\t').context("read a tree")?;
            let mut meta = meta.split_ascii_whitespace();
            let (mode, _, id, size) = (meta.next(), meta.next(), meta.next(), meta.next());
            Ok(TreeEntry {
                mode: mode.context("read a tree")?.into(),
                id: id.context("read a tree")?.into(),
                size: size.and_then(|size| size.parse().ok()).unwrap_or(0),
                path: path.into(),
            })
        })
        .collect::<Result<_>>()
        .map_err(ImportError::Other)
}

fn parse_raw(records: Vec<String>) -> Result<Vec<Change>> {
    let mut out = Vec::new();
    let mut records = records.into_iter();
    // `:<old mode> <new mode> <old id> <new id> <status>` and then the path, each ended by NUL.
    while let Some(meta) = records.next() {
        let path = records.next().context("read a git diff")?;
        let mut parts = meta.trim_start_matches(':').split(' ').map(str::to_string);
        let (Some(old_mode), Some(new_mode), Some(old_id), Some(new_id)) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            bail!("read a git diff");
        };
        out.push(Change { old_mode, new_mode, old_id, new_id, path });
    }
    Ok(out)
}

fn spawn(repo: &Repo, args: &[&str], env: &[(&str, &str)], stdin: Stdio) -> Result<tokio::process::Child> {
    let mut cmd = Command::new("git").no_window();
    cmd.arg("-C").arg(&repo.workdir).args(args).stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd.envs(repo.env.iter().map(|(k, v)| (k, v))).envs(env.iter().copied()).env("GIT_TERMINAL_PROMPT", "0");
    Ok(cmd.spawn().map_err(crate::spawn_error)?)
}

/// The NUL-ended records git prints, read as they come and given up on past `limit`: a few kilobytes of trees can
/// describe more files than fit in memory.
async fn records(repo: &Repo, args: &[&str], env: &[(&str, &str)], limit: usize) -> Result<Vec<String>> {
    let mut child = spawn(repo, args, env, Stdio::null())?;
    let mut stdout = BufReader::new(child.stdout.take().context("git stdout")?);
    let mut stderr = child.stderr.take().context("git stderr")?;
    let mut out = Vec::new();
    let read = async {
        let mut record = Vec::new();
        loop {
            record.clear();
            if (&mut stdout).take(64 * 1024).read_until(0, &mut record).await? == 0 {
                return Ok(());
            }
            if out.len() >= limit || record.pop() != Some(0) {
                return Err(anyhow::Error::new(OverLimit));
            }
            out.push(String::from_utf8_lossy(&record).into_owned());
        }
    };
    let mut errors = Vec::new();
    let complaints = async { (&mut stderr).take(64 * 1024).read_to_end(&mut errors).await.map_err(anyhow::Error::from) };
    // Dropping the child on an early return stops git.
    tokio::try_join!(read, complaints)?;
    ensure!(child.wait().await?.success(), "git {} failed: {}", args.first().unwrap_or(&""), brief(&String::from_utf8_lossy(&errors)));
    Ok(out)
}

/// Run git with `input` on its standard input.
pub(crate) async fn feed(repo: &Repo, args: &[&str], env: &[(&str, &str)], input: &[u8]) -> Result<()> {
    ask(repo, args, env, input).await.map(drop)
}

/// [`feed`], with what git answered.
async fn ask(repo: &Repo, args: &[&str], env: &[(&str, &str)], input: &[u8]) -> Result<String> {
    let mut child = spawn(repo, args, env, Stdio::piped())?;
    let mut stdin = child.stdin.take().context("git stdin")?;
    let write = async move {
        // A git that stops early says why on stderr; the broken pipe itself says nothing.
        let _ = stdin.write_all(input).await;
        drop(stdin);
    };
    let (_, out) = tokio::join!(write, child.wait_with_output());
    let out = out?;
    ensure!(out.status.success(), "git {} failed: {}", args.join(" "), brief(&String::from_utf8_lossy(&out.stderr)));
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Indexes of our own in the git folder, removed with their lock files when dropped.
struct Scratch {
    base: PathBuf,
}

struct ScratchIndex {
    path: PathBuf,
    text: String,
}

impl Scratch {
    fn new(git_dir: &Path) -> Self {
        Self { base: git_dir.join(format!("kybern-work-{}", Uuid::new_v4().simple())) }
    }

    fn index(&self, name: &str) -> ScratchIndex {
        let mut path = self.base.clone().into_os_string();
        path.push(format!("-{name}"));
        let path = PathBuf::from(path);
        ScratchIndex { text: path.to_string_lossy().into_owned(), path }
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        for name in ["staged", "untracked"] {
            let index = self.index(name);
            let _ = std::fs::remove_file(&index.path);
            let _ = std::fs::remove_file(format!("{}.lock", index.text));
        }
    }
}

#[cfg(test)]
#[path = "work_snapshot_tests.rs"]
mod tests;
