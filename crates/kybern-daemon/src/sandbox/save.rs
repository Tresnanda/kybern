//! Saving a thread's work and conversation at home, and putting them into another box.
//!
//! A save is a [`Manifest`] and up to three files: a git bundle, the small ignored files and the agent's own
//! conversation. The box writes them into a folder of its own ([`prepare`]) and the home machine fetches what it does
//! not have yet. Then the home machine decides:
//!
//! ```text
//! box: prepare ─> manifest ─> home: fetch the parts ─> accept ─> record it in the box's row ─> confirmed
//! ```
//!
//! [`Home::accept`] checks everything and leaves it where a crash can't lose it, and only the record that names it
//! (the manifest, in `sandbox_boxes.saved`) makes it the thread's save. Until then the save before it counts, so there is
//! never a moment without a complete one. [`Home::tidy`] removes what the record no longer names.
//!
//! The box is not trusted. Its work lands under `refs/kybern/sandbox/<thread>/<save>` of the matching checkout, its
//! files in the daemon's data folder, unopened. Going back, [`Home::pack`] writes the same kind of save and [`restore`]
//! puts it into a new box.
//!
//! A group of repositories ([`Repos::Group`]) is one save with a save of each repository inside it: its own is the
//! conversation and the files beside the repositories. It counts as a whole, so no repository is ahead of another.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, ensure};
use kybern_drivers::sessions::conversation;
use kybern_drivers::{DriverError, ProbeContext};
use kybern_git::Repo;
use kybern_git::file_set::{self, Limits, PackedFile, SourceFile};
use kybern_git::work_snapshot::{self, ImportError, LeftOut, MAX_IGNORED_FILES, Target, WorkSnapshot};
use kybern_protocol::{Project, ProjectKind, ProviderKind, Thread, ThreadId};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::leave_out;
use super::runs_programs::{self, Guard};
use crate::network::git_transfer;
use crate::orchestrator::group_git::member_dir;

/// The most bytes of ignored files one save carries.
pub const MAX_IGNORED_BYTES: u64 = 50 * 1024 * 1024;
/// The largest bundle: what a thread changed, not the repository.
pub const MAX_WORK_BYTES: u64 = 1024 * 1024 * 1024;
const FILE_LIMITS: Limits = Limits { files: MAX_IGNORED_FILES, bytes: MAX_IGNORED_BYTES };
const CONVERSATION_LIMITS: Limits = Limits { files: conversation::MAX_CONVERSATION_FILES, bytes: conversation::MAX_CONVERSATION_BYTES };
/// What a set may add to its contents: a path, a size and a hash for each file.
const SET_OVERHEAD: u64 = 4 * 1024 * 1024;

/// One of the files of a save.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartKind {
    Work,
    Files,
    Conversation,
}

impl PartKind {
    pub const ALL: [PartKind; 3] = [PartKind::Work, PartKind::Files, PartKind::Conversation];

    pub fn name(self) -> &'static str {
        match self {
            PartKind::Work => "work",
            PartKind::Files => "files",
            PartKind::Conversation => "conversation",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }

    fn file_name(self) -> &'static str {
        match self {
            PartKind::Work => "work.bundle",
            PartKind::Files => "files.set",
            PartKind::Conversation => "conversation.set",
        }
    }

    pub fn limit(self) -> u64 {
        match self {
            PartKind::Work => MAX_WORK_BYTES,
            PartKind::Files => MAX_IGNORED_BYTES + SET_OVERHEAD,
            PartKind::Conversation => conversation::MAX_CONVERSATION_BYTES + SET_OVERHEAD,
        }
    }

    /// Where this part of a save lies in the folder of that save.
    pub fn path(self, dir: &Path) -> PathBuf {
        dir.join(self.file_name())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Part {
    pub size: u64,
    pub sha256: String,
}

/// The conversation an agent resumes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conversation {
    pub provider: ProviderKind,
    /// The harness's own id of it.
    pub session_id: String,
    /// Its files; `None` when this harness can't continue from files, so the next box starts from a hand-off note.
    pub files: Option<Part>,
}

/// What a save is of.
#[derive(Clone)]
pub enum Repos {
    One(Repo),
    /// A folder with several repositories, by member path; "." is the folder itself.
    Group {
        folder: PathBuf,
        members: Vec<(String, Repo)>,
    },
}

impl From<&Repo> for Repos {
    fn from(repo: &Repo) -> Self {
        Repos::One(repo.clone())
    }
}

impl From<&Repos> for Repos {
    fn from(repos: &Repos) -> Self {
        repos.clone()
    }
}

impl Repos {
    /// The repositories a thread has at `cwd`.
    pub fn of(thread: &Thread, cwd: &Path) -> Self {
        if thread.members.is_empty() {
            return Repos::One(Repo::new(cwd));
        }
        let there = thread.members.iter().filter(|member| member.included && !member.missing);
        Repos::group(cwd, there.map(|member| member.path.clone()))
    }

    /// The project's repositories that are on this machine now.
    pub fn of_project(project: &Project) -> Self {
        let folder = Path::new(&project.path);
        if project.kind != ProjectKind::Group {
            return Repos::One(Repo::new(folder));
        }
        let there = project.members.iter().filter(|member| member_dir(folder, &member.path).join(".git").exists());
        Repos::group(folder, there.map(|member| member.path.clone()))
    }

    pub fn group(folder: &Path, members: impl IntoIterator<Item = String>) -> Self {
        let mut members: Vec<(String, Repo)> =
            members.into_iter().map(|path| (path.clone(), Repo::new(member_dir(folder, &path)))).collect();
        // The folder's own repository holds the others.
        members.sort_by_key(|(path, _)| path != ".");
        Repos::Group { folder: folder.to_path_buf(), members }
    }

    /// Every repository with its member path, which is empty where there is only one.
    pub fn each(&self) -> Vec<(&str, &Repo)> {
        match self {
            Repos::One(repo) => vec![("", repo)],
            Repos::Group { members, .. } => members.iter().map(|(path, repo)| (path.as_str(), repo)).collect(),
        }
    }

    /// Whether files lie beside the repositories, in no history.
    fn has_loose_files(&self) -> bool {
        matches!(self, Repos::Group { members, .. } if !members.iter().any(|(path, _)| path == "."))
    }
}

/// `repo` as a problem names it: nothing where there is only one.
pub fn named(path: &str) -> String {
    match path {
        "" => String::new(),
        "." => " of the group's folder".into(),
        path => format!(" of {path}"),
    }
}

/// The save of one repository of a group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberSave {
    pub path: String,
    /// Without a conversation and members of its own.
    pub save: Manifest,
}

/// What a save holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub id: Uuid,
    pub work: WorkSnapshot,
    /// Absent when the other side already has every commit of `work`.
    pub bundle: Option<Part>,
    pub files: Option<Part>,
    pub conversation: Option<Conversation>,
    /// The repositories of a group. `work` is then only what was left out of the files beside them, which are `files`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<MemberSave>,
}

/// One file of a save: `work`, or `2.work` for the third repository of a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PartName {
    pub member: Option<usize>,
    pub kind: PartKind,
}

impl From<PartKind> for PartName {
    fn from(kind: PartKind) -> Self {
        Self { member: None, kind }
    }
}

impl std::fmt::Display for PartName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.member {
            Some(member) => write!(f, "{member}.{}", self.kind.name()),
            None => f.write_str(self.kind.name()),
        }
    }
}

impl PartName {
    pub fn named(name: &str) -> Option<Self> {
        let Some((member, kind)) = name.split_once('.') else {
            return Some(PartKind::named(name)?.into());
        };
        let index = member.parse().ok().filter(|index: &usize| *index < MAX_MEMBERS && index.to_string() == member)?;
        Some(Self { member: Some(index), kind: PartKind::named(kind)? })
    }

    pub fn path(self, dir: &Path) -> PathBuf {
        match self.member {
            Some(member) => self.kind.path(&member_folder(dir, member)),
            None => self.kind.path(dir),
        }
    }
}

/// The most repositories a save is taken from.
const MAX_MEMBERS: usize = 200;

fn member_folder(dir: &Path, index: usize) -> PathBuf {
    dir.join(format!("member-{index}"))
}

impl Manifest {
    /// Every file of the save.
    pub fn parts(&self) -> Vec<(PartName, &Part)> {
        let mut parts: Vec<(PartName, &Part)> = Vec::new();
        for kind in PartKind::ALL {
            parts.extend(self.part(kind).map(|part| (PartName::from(kind), part)));
        }
        for (index, member) in self.members.iter().enumerate() {
            for kind in PartKind::ALL {
                parts.extend(member.save.part(kind).map(|part| (PartName { member: Some(index), kind }, part)));
            }
        }
        parts
    }

    /// The work of each repository with its member path, as [`Repos::each`] names it.
    pub fn works(&self) -> Vec<(&str, &WorkSnapshot)> {
        match self.members.is_empty() {
            true => vec![("", &self.work)],
            false => self.members.iter().map(|member| (member.path.as_str(), &member.save.work)).collect(),
        }
    }

    pub fn work_of(&self, path: &str) -> Option<&WorkSnapshot> {
        self.works().into_iter().find(|(member, _)| *member == path).map(|(_, work)| work)
    }

    /// What stayed in the box, by path from the thread's folder.
    pub fn left_out(&self) -> Vec<LeftOut> {
        let mut left = self.work.left_out.clone();
        for member in &self.members {
            left.extend(member.save.work.left_out.iter().map(|entry| match member.path.as_str() {
                "." => entry.clone(),
                path => LeftOut { path: format!("{path}/{}", entry.path), reason: entry.reason },
            }));
        }
        left
    }

    /// Whether the save is of these repositories. A box can say anything.
    fn check_members(&self, repos: &Repos) -> Result<()> {
        let mut named: Vec<&str> = self.members.iter().map(|member| member.path.as_str()).collect();
        let mut there = match repos {
            Repos::One(_) => Vec::new(),
            Repos::Group { .. } => repos.each().into_iter().map(|(path, _)| path).collect(),
        };
        named.sort_unstable();
        there.sort_unstable();
        ensure!(named == there, "the save is not of this project's repositories");
        ensure!(
            self.members.iter().all(|member| member.save.members.is_empty() && member.save.conversation.is_none()),
            "the save is not described the way Kybern does"
        );
        Ok(())
    }

    /// The repositories in the order they are put in place: the one that holds the others first.
    fn members_in_order(&self) -> Vec<(usize, &MemberSave)> {
        let mut members: Vec<_> = self.members.iter().enumerate().collect();
        members.sort_by_key(|(_, member)| member.path != ".");
        members
    }
}

impl Manifest {
    pub fn part(&self, kind: PartKind) -> Option<&Part> {
        match kind {
            PartKind::Work => self.bundle.as_ref(),
            PartKind::Files => self.files.as_ref(),
            PartKind::Conversation => self.conversation.as_ref()?.files.as_ref(),
        }
    }
}

/// What the receiving side has, so it is not sent again.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Known {
    pub commits: Vec<String>,
    /// SHA-256 of file sets.
    pub parts: Vec<String>,
    /// Commits per repository of a group, by member path.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub members: BTreeMap<String, Vec<String>>,
}

impl Known {
    fn commits_of(&self, path: &str) -> &[String] {
        match path {
            "" => &self.commits,
            path => self.members.get(path).map(Vec::as_slice).unwrap_or_default(),
        }
    }
}

/// The agent whose conversation is saved.
pub struct Agent<'a> {
    pub provider: ProviderKind,
    pub session_id: &'a str,
    pub context: &'a ProbeContext,
}

// ---- in the box ----

/// Write a save of `repos` into `dir`, which is emptied first.
pub async fn prepare(
    dir: &Path,
    repos: impl Into<Repos>,
    agent: Option<Agent<'_>>,
    generated: &[String],
    known: &Known,
) -> Result<Manifest> {
    let repos = repos.into();
    let _ = tokio::fs::remove_dir_all(dir).await;
    tokio::fs::create_dir_all(dir).await?;
    let mut manifest = match &repos {
        Repos::One(repo) => prepare_one(dir, repo, generated, &known.commits).await?,
        Repos::Group { folder, members } => {
            let mut saved = Vec::new();
            for (index, (path, repo)) in members.iter().enumerate() {
                let dir = member_folder(dir, index);
                tokio::fs::create_dir_all(&dir).await?;
                let mut save = prepare_one(&dir, repo, generated, known.commits_of(path))
                    .await
                    .with_context(|| format!("save the work{}", named(path)))?;
                if path == "." {
                    let others: Vec<String> = members.iter().map(|(path, _)| path.clone()).collect();
                    save.work.travels_apart(&others);
                }
                saved.push(MemberSave { path: path.clone(), save });
            }
            let mut work = WorkSnapshot::default();
            let mut files = None;
            if repos.has_loose_files() {
                let (folder, paths) = (folder.clone(), members.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>());
                let (loose, left) = tokio::task::spawn_blocking(move || {
                    work_snapshot::loose_files(&folder, &paths, None, &leave_out::rules(&[]), MAX_IGNORED_BYTES)
                })
                .await?;
                work.note_left_out(left);
                files = pack(loose, PartKind::Files.path(dir)).await?;
            }
            Manifest { id: Uuid::now_v7(), work, bundle: None, files, conversation: None, members: saved }
        }
    };
    manifest.conversation = match agent {
        Some(agent) => save_conversation(dir, &agent).await?,
        None => None,
    };
    Ok(manifest)
}

async fn prepare_one(dir: &Path, repo: &Repo, generated: &[String], known: &[String]) -> Result<Manifest> {
    let id = Uuid::now_v7();
    let rules = leave_out::rules(generated);
    let mut work = work_snapshot::capture(repo, &rules).await?;
    let bundle = work_snapshot::create_bundle(repo, &work, id, known, &PartKind::Work.path(dir), MAX_WORK_BYTES).await?;
    let bundle = if bundle.is_some() { Some(describe(PartKind::Work.path(dir)).await?) } else { None };
    let (ignored, left) = work_snapshot::ignored_files(repo, &rules, MAX_IGNORED_BYTES).await?;
    work.note_left_out(left);
    let files = pack(ignored, PartKind::Files.path(dir)).await?;
    Ok(Manifest { id, work, bundle, files, conversation: None, members: Vec::new() })
}

async fn save_conversation(dir: &Path, agent: &Agent<'_>) -> Result<Option<Conversation>> {
    let scratch = dir.join("export");
    tokio::fs::create_dir_all(&scratch).await?;
    let files = match conversation::collect(agent.provider, agent.context, agent.session_id, &scratch).await {
        Ok(files) => {
            let files = files.into_iter().map(|file| SourceFile { path: file.path, rel: file.rel, size: file.size }).collect();
            let files = without_logins(files, scratch.clone()).await?;
            let packed = pack(files, PartKind::Conversation.path(dir)).await?;
            Some(packed.ok_or_else(|| anyhow!("the agent's conversation changed while it was read"))?)
        }
        // Not an error of this save: it will never work for this conversation, and the next box is told so.
        Err(DriverError::Unsupported(why)) => {
            tracing::info!(provider = %agent.provider, why, "the agent's conversation can't be saved");
            None
        }
        Err(error) => return Err(error).context("save the agent's conversation"),
    };
    let _ = tokio::fs::remove_dir_all(&scratch).await;
    Ok(Some(Conversation { provider: agent.provider, session_id: agent.session_id.to_string(), files }))
}

/// The same files, with the logins they show hidden: those are copies in `scratch`.
async fn without_logins(mut files: Vec<SourceFile>, scratch: PathBuf) -> Result<Vec<SourceFile>> {
    tokio::task::spawn_blocking(move || {
        for (number, file) in files.iter_mut().enumerate() {
            let copy = scratch.join(format!("hidden-{number}"));
            // A database (Antigravity's conversation) breaks when text in it gets shorter.
            let hidden = match file.rel.ends_with(".db") {
                true => leave_out::mask_logins_in(&file.path, file.size, &copy)?,
                false => leave_out::hide_logins_in(&file.path, file.size, &copy)?,
            };
            if let Some(size) = hidden {
                (file.path, file.size) = (copy, size);
            }
        }
        Ok(files)
    })
    .await?
}

async fn pack(files: Vec<SourceFile>, out: PathBuf) -> Result<Option<Part>> {
    let target = out.clone();
    let packed = tokio::task::spawn_blocking(move || file_set::pack(&files, &target)).await??;
    if packed.is_empty() {
        let _ = tokio::fs::remove_file(&out).await;
        return Ok(None);
    }
    describe(out).await.map(Some)
}

async fn describe(path: PathBuf) -> Result<Part> {
    let file = tokio::task::spawn_blocking(move || git_transfer::describe(&path)).await??;
    Ok(Part { size: file.size, sha256: file.sha256 })
}

/// How a restored thread continues.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Continues {
    /// The agent resumes its own conversation.
    Conversation,
    /// It starts again, from the hand-off note.
    Note,
}

/// Put the save in `dir` into a box's checkouts. `known` are the commits the home machine was told this box has.
pub async fn restore(
    dir: &Path,
    manifest: &Manifest,
    repos: impl Into<Repos>,
    context: &ProbeContext,
    known: &[String],
) -> Result<Continues> {
    let repos = repos.into();
    manifest.check_members(&repos)?;
    check_parts(dir, manifest).await?;
    match &repos {
        Repos::One(repo) => restore_one(dir, manifest, repo, known).await?,
        Repos::Group { folder, .. } => {
            let there: BTreeMap<&str, &Repo> = repos.each().into_iter().collect();
            for (index, member) in manifest.members_in_order() {
                let repo = there[member.path.as_str()];
                let mut own = Vec::new();
                for commit in known {
                    if git_transfer::has_commit(repo, commit).await {
                        own.push(commit.clone());
                    }
                }
                restore_one(&member_folder(dir, index), &member.save, repo, &own)
                    .await
                    .with_context(|| format!("restore the work{}", named(&member.path)))?;
            }
            // They are newer than what came along from the project.
            place_files(dir, manifest, folder, None, true).await?;
        }
    }
    let Some(saved) = manifest.conversation.as_ref().filter(|saved| saved.files.is_some()) else {
        return Ok(Continues::Note);
    };
    let unpacked = dir.join("conversation");
    let (set, out) = (PartKind::Conversation.path(dir), unpacked.clone());
    let files = tokio::task::spawn_blocking(move || file_set::unpack(&set, &out, CONVERSATION_LIMITS)).await??;
    let names: Vec<String> = files.into_iter().map(|file| file.rel).collect();
    match conversation::restore(saved.provider, context, &saved.session_id, &unpacked, &names).await {
        Ok(()) => Ok(Continues::Conversation),
        Err(error) => {
            // The work is there: starting from the note beats not starting.
            tracing::warn!(provider = %saved.provider, %error, "the agent's conversation could not be restored");
            Ok(Continues::Note)
        }
    }
}

/// Put a set of files that came along from the home machine into `root`, over what is there.
pub async fn place_loose(set: &Path, root: &Path) -> Result<()> {
    let dir = set.with_extension("loose");
    tokio::fs::create_dir_all(&dir).await?;
    let placed = async {
        tokio::fs::copy(set, PartKind::Files.path(&dir)).await?;
        tokio::fs::create_dir_all(root).await?;
        place_set_in(&dir, root, None, true).await
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&dir).await;
    placed.map(drop)
}

async fn restore_one(dir: &Path, manifest: &Manifest, repo: &Repo, known: &[String]) -> Result<()> {
    let refs = format!("refs/kybern/restore/{}", manifest.id);
    let bundle = manifest.bundle.as_ref().map(|_| PartKind::Work.path(dir));
    work_snapshot::import(repo, bundle.as_deref(), &manifest.work, manifest.id, known, &refs).await?;
    let applied = work_snapshot::apply(repo, &manifest.work, Target::Box).await;
    work_snapshot::delete_refs(repo, &refs).await;
    applied?;
    place_files(dir, manifest, &repo.toplevel().await?, None, false).await?;
    Ok(())
}

/// Put the files outside git in place, except those that `guard` refuses, which are returned. A file that is there stays,
/// or is replaced with `replace`.
async fn place_files(dir: &Path, manifest: &Manifest, root: &Path, guard: Option<Guard>, replace: bool) -> Result<Vec<String>> {
    if manifest.files.is_none() {
        return Ok(Vec::new());
    }
    place_set_in(dir, root, guard, replace).await
}

async fn place_set_in(dir: &Path, root: &Path, guard: Option<Guard>, replace: bool) -> Result<Vec<String>> {
    let (set, out, root) = (PartKind::Files.path(dir), dir.join("files"), root.to_path_buf());
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&out);
        let files = file_set::unpack(&set, &out, FILE_LIMITS)?;
        let refused = |file: &PackedFile| {
            guard
                .as_ref()
                .is_some_and(|guard| guard.refuses_ignored(&file.rel, file.executable, || std::fs::read(out.join(&file.rel)).ok()))
        };
        let (refused, files): (Vec<_>, Vec<_>) = files.into_iter().partition(refused);
        let mut kept = file_set::place(&out, &files, &root);
        if let (true, Ok(there)) = (replace, &kept) {
            let again: Vec<PackedFile> = files.into_iter().filter(|file| there.contains(&file.rel)).collect();
            // Only a plain file or a link gives way, and what a link leads to is not touched.
            for file in &again {
                if !file.rel.split('/').any(|part| part == "..") && plain_folders(&root, &file.rel) {
                    let _ = std::fs::remove_file(root.join(&file.rel));
                }
            }
            kept = file_set::place(&out, &again, &root);
        }
        let _ = std::fs::remove_dir_all(&out);
        kept.map(|_| refused.into_iter().map(|file| file.rel).collect())
    })
    .await?
}

/// Whether the folders of `rel` below `root` are folders and not links to one.
fn plain_folders(root: &Path, rel: &str) -> bool {
    let mut path = root.to_path_buf();
    let folders: Vec<&str> = rel.split('/').collect();
    folders[..folders.len() - 1].iter().all(|part| {
        path.push(part);
        std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir())
    })
}

/// Whether every part in `dir` is the one the manifest describes.
async fn check_parts(dir: &Path, manifest: &Manifest) -> Result<()> {
    for (name, part) in manifest.parts() {
        ensure!(part.size <= name.kind.limit(), "the {name} part of the save is too large");
        ensure!(describe(name.path(dir)).await? == *part, "the {name} part of the save arrived damaged");
    }
    Ok(())
}

// ---- at home ----

/// The saves this machine keeps.
#[derive(Debug, Clone)]
pub struct Home {
    root: PathBuf,
}

/// Why a save was not accepted.
#[derive(Debug, thiserror::Error)]
pub enum AcceptError {
    /// It builds on commits the user's checkout no longer has: ask for one that builds on nothing.
    #[error("the checkout lacks commits this save builds on")]
    MissingBase,
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

impl From<ImportError> for AcceptError {
    fn from(error: ImportError) -> Self {
        match error {
            ImportError::MissingBase => AcceptError::MissingBase,
            other => AcceptError::Other(other.into()),
        }
    }
}

fn thread_refs(thread: ThreadId) -> String {
    format!("refs/kybern/sandbox/{thread}")
}

fn save_refs(thread: ThreadId, save: Uuid) -> String {
    format!("{}/{save}", thread_refs(thread))
}

impl Home {
    pub fn new(data_dir: &Path) -> Self {
        Self { root: data_dir.join("sandbox-saves") }
    }

    fn folder(&self, thread: ThreadId) -> PathBuf {
        self.root.join(thread.to_string())
    }

    /// Where the parts of a save arrive.
    pub fn incoming(&self, thread: ThreadId) -> PathBuf {
        self.folder(thread).join("incoming")
    }

    /// The same, empty and only for this user.
    pub async fn empty_incoming(&self, thread: ThreadId) -> Result<PathBuf> {
        self.empty(self.incoming(thread)).await
    }

    /// Where the commits of a push arrive. The caller removes it.
    pub async fn push_dir(&self, id: Uuid) -> Result<PathBuf> {
        self.empty(self.root.join("pushes").join(id.to_string())).await
    }

    /// What pushes left when the daemon stopped in the middle of one.
    pub fn forget_pushes(&self) {
        let _ = std::fs::remove_dir_all(self.root.join("pushes"));
    }

    async fn empty(&self, dir: PathBuf) -> Result<PathBuf> {
        tokio::fs::create_dir_all(&self.root).await?;
        #[cfg(unix)]
        tokio::fs::set_permissions(&self.root, std::os::unix::fs::PermissionsExt::from_mode(0o700)).await?;
        let _ = tokio::fs::remove_dir_all(&dir).await;
        tokio::fs::create_dir_all(&dir).await?;
        Ok(dir)
    }

    /// Where the parts for the thread's next box are made.
    pub fn outgoing(&self, thread: ThreadId) -> PathBuf {
        self.folder(thread).join("outgoing")
    }

    fn set(&self, thread: ThreadId, part: &Part) -> PathBuf {
        self.folder(thread).join(format!("{}.set", part.sha256))
    }

    /// What the box need not send again. `base` are commits both sides had when the thread started, by member path.
    pub async fn known(
        &self,
        thread: ThreadId,
        repos: impl Into<Repos>,
        saved: Option<&Manifest>,
        base: &BTreeMap<String, Vec<String>>,
    ) -> Known {
        let repos = repos.into();
        let mut known = Known::default();
        if let Some(saved) = saved {
            let sets = saved.parts().into_iter().filter(|(name, part)| name.kind != PartKind::Work && self.set(thread, part).is_file());
            known.parts = sets.map(|(_, part)| part.sha256.clone()).collect();
        }
        for (path, repo) in repos.each() {
            let mut commits = base.get(path).cloned().unwrap_or_default();
            commits.extend(saved.and_then(|saved| saved.work_of(path)).into_iter().flat_map(WorkSnapshot::commits));
            commits.sort();
            commits.dedup();
            // The user may have pruned their checkout: only what is there now is offered.
            let mut there = Vec::new();
            for commit in commits {
                if git_transfer::has_commit(repo, &commit).await {
                    there.push(commit);
                }
            }
            match path {
                "" => known.commits = there,
                path => drop(known.members.insert(path.to_string(), there)),
            }
        }
        known
    }

    /// Whether a part a box announced has to be fetched, or why it can't be.
    pub fn wants(&self, thread: ThreadId, kind: PartKind, part: &Part) -> Result<bool> {
        ensure!(part.size <= kind.limit(), "the {} part of the save is too large", kind.name());
        ensure!(is_sha256(&part.sha256), "the save is not described the way Kybern does");
        Ok(kind == PartKind::Work || !self.set(thread, part).is_file())
    }

    /// Check a save whose fetched parts lie in [`Home::incoming`] and keep it. It is the thread's save once the caller
    /// recorded what this returns. `provider` is the thread's agent. Which conversation it is in is the box's to say: it
    /// is only ever put back into a box of this thread.
    pub async fn accept(
        &self,
        thread: ThreadId,
        repos: impl Into<Repos>,
        manifest: Manifest,
        provider: ProviderKind,
        known: &Known,
    ) -> Result<Manifest, AcceptError> {
        let repos = repos.into();
        let incoming = self.incoming(thread);
        manifest.check_members(&repos)?;
        if let Some(saved) = &manifest.conversation
            && saved.provider != provider
        {
            return Err(anyhow!("the save holds the conversation of another agent").into());
        }
        for (name, part) in manifest.parts() {
            let kind = name.kind;
            if !self.wants(thread, kind, part)? {
                continue;
            }
            let arrived = name.path(&incoming);
            // Two repositories can have the same small files.
            if kind != PartKind::Work && self.set(thread, part).is_file() {
                continue;
            }
            if describe(arrived.clone()).await? != *part {
                return Err(anyhow!("the {name} part of the save arrived damaged").into());
            }
            let limits = match kind {
                PartKind::Work => continue,
                PartKind::Files => FILE_LIMITS,
                PartKind::Conversation => CONVERSATION_LIMITS,
            };
            let path = arrived.clone();
            let files = tokio::task::spawn_blocking(move || file_set::check(&path, limits)).await.context("check a save")??;
            if kind == PartKind::Conversation
                && let Some(saved) = &manifest.conversation
                && let Some(other) = files.iter().find(|file| !conversation::allowed(saved.provider, &saved.session_id, &file.rel))
            {
                return Err(anyhow!("{:?} is not part of the agent's conversation", other.rel).into());
            }
            tokio::fs::rename(&arrived, self.set(thread, part)).await.context("keep a part of the save")?;
        }
        for (path, repo) in repos.each() {
            let (save, dir) = match manifest.members.iter().enumerate().find(|(_, member)| member.path == path) {
                Some((index, member)) => (&member.save, member_folder(&incoming, index)),
                None => (&manifest, incoming.clone()),
            };
            let bundle = save.bundle.as_ref().map(|_| PartKind::Work.path(&dir));
            let refs = save_refs(thread, save.id);
            // The same save, accepted before a crash kept it from being recorded.
            work_snapshot::delete_refs(repo, &refs).await;
            match work_snapshot::import(repo, bundle.as_deref(), &save.work, save.id, known.commits_of(path), &refs).await {
                Ok(()) => {}
                Err(ImportError::MissingBase) => return Err(AcceptError::MissingBase),
                Err(error) if path.is_empty() => return Err(error.into()),
                Err(error) => return Err(anyhow::Error::from(error).context(format!("save the work{}", named(path))).into()),
            }
        }
        Ok(manifest)
    }

    /// Remove what `saved`, the save on record, does not name.
    pub async fn tidy(&self, thread: ThreadId, repos: impl Into<Repos>, saved: Option<&Manifest>) {
        let _ = tokio::fs::remove_dir_all(self.incoming(thread)).await;
        let keep: HashSet<PathBuf> = saved
            .iter()
            .flat_map(|saved| saved.parts())
            .filter(|(name, _)| name.kind != PartKind::Work)
            .map(|(_, part)| self.set(thread, part))
            .collect();
        if let Ok(entries) = std::fs::read_dir(self.folder(thread)) {
            for path in entries.flatten().map(|entry| entry.path()).filter(|path| path.is_file() && !keep.contains(path)) {
                let _ = std::fs::remove_file(path);
            }
        }
        // Two repositories of a group can be worktrees of one, so each keeps the refs of all.
        let current: Vec<String> = saved
            .iter()
            .flat_map(|saved| std::iter::once(saved.id).chain(saved.members.iter().map(|member| member.save.id)))
            .map(|id| format!("{}/", save_refs(thread, id)))
            .collect();
        for (_, repo) in repos.into().each() {
            let listed = repo.output(&["for-each-ref", "--format=%(refname)", &thread_refs(thread)]).await;
            let mut old: Vec<String> = listed
                .iter()
                .flat_map(|out| out.stdout.lines())
                .filter(|name| !current.iter().any(|current| name.starts_with(current)))
                .filter_map(|name| name.rsplit_once('/').map(|(save, _)| save.to_string()))
                .collect();
            old.dedup();
            for prefix in old {
                work_snapshot::delete_refs(repo, &prefix).await;
            }
        }
    }

    /// Write the thread's save into `dir` for a box that has `known`, by member path.
    pub async fn pack(
        &self,
        thread: ThreadId,
        repos: impl Into<Repos>,
        saved: &Manifest,
        known: &BTreeMap<String, Vec<String>>,
        dir: &Path,
    ) -> Result<Manifest> {
        let repos = repos.into();
        saved.check_members(&repos)?;
        let _ = tokio::fs::remove_dir_all(dir).await;
        tokio::fs::create_dir_all(dir).await?;
        // The names of the refs come from the id. A try that was cut off can leave their locks behind, here or in the box, and
        // the next one must not meet them.
        let mut manifest = Manifest { id: Uuid::now_v7(), ..saved.clone() };
        for (path, repo) in repos.each() {
            let known = known.get(path).map(Vec::as_slice).unwrap_or_default();
            let (save, dir) = match manifest.members.iter_mut().enumerate().find(|(_, member)| member.path == path) {
                Some((index, member)) => {
                    member.save.id = Uuid::now_v7();
                    (&mut member.save, member_folder(dir, index))
                }
                None => (&mut manifest, dir.to_path_buf()),
            };
            tokio::fs::create_dir_all(&dir).await?;
            let bundle = PartKind::Work.path(&dir);
            // What the box says it has is only used to send less.
            let size = work_snapshot::create_bundle(repo, &save.work, save.id, known, &bundle, u64::MAX).await?;
            save.bundle = if size.is_some() { Some(describe(bundle).await?) } else { None };
        }
        for (name, part) in saved.parts() {
            if name.kind != PartKind::Work {
                tokio::fs::copy(self.set(thread, part), name.path(dir)).await.context("read a part of the save")?;
            }
        }
        Ok(manifest)
    }

    /// "Check out here": the saved work in a new worktree at `path`, on the new branch `branch`; for a group in a folder
    /// with a worktree of each repository. Returns the files that are the project's own there and not the sandbox's, or
    /// left out, because they can start programs.
    pub async fn check_out(
        &self,
        thread: ThreadId,
        repos: impl Into<Repos>,
        saved: &Manifest,
        path: &Path,
        branch: &str,
    ) -> Result<Vec<String>> {
        let repos = repos.into();
        saved.check_members(&repos)?;
        let (folder, there) = match &repos {
            Repos::One(repo) => return self.check_out_one(thread, repo, saved, path, branch, HashSet::new()).await,
            Repos::Group { folder, .. } => (folder, repos.each().into_iter().collect::<BTreeMap<_, _>>()),
        };
        // An agent works in the folder and sees every repository, so the settings of one can run a file of another.
        let mut run = runs_programs::run_beside(folder);
        for path in there.keys() {
            run.extend(runs_programs::run_beside(&member_dir(folder, path)));
        }
        ensure!(!path.exists(), "{} already exists", path.display());
        let mut own = Vec::new();
        let mut made: Vec<(&Repo, PathBuf)> = Vec::new();
        let result = async {
            for (_, member) in saved.members_in_order() {
                let (repo, target) = (there[member.path.as_str()], member_dir(path, &member.path));
                if let Some(parent) = target.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                let inside = |file: &String| match member.path.as_str() {
                    "." => Some(file.clone()),
                    path => file.strip_prefix(path)?.strip_prefix('/').map(str::to_string),
                };
                let run = run.iter().filter_map(inside).collect();
                let kept = self
                    .check_out_one(thread, repo, &member.save, &target, branch, run)
                    .await
                    .with_context(|| format!("check out the work{}", named(&member.path)))?;
                made.push((repo, target));
                own.extend(kept.into_iter().map(|file| if member.path == "." { file } else { format!("{}/{file}", member.path) }));
            }
            if saved.files.is_some() {
                own.extend(self.place_set(thread, saved, path, Guard::of_folder(run)).await?);
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            // The folder's own worktree holds the others.
            for (repo, target) in made.into_iter().rev() {
                let _ = repo.worktree_remove(&target, true).await;
                let _ = repo.delete_branch(branch, true).await;
            }
            let _ = tokio::fs::remove_dir_all(path).await;
            return Err(error);
        }
        own.sort();
        Ok(own)
    }

    async fn check_out_one(
        &self,
        thread: ThreadId,
        repo: &Repo,
        saved: &Manifest,
        path: &Path,
        branch: &str,
        run: HashSet<String>,
    ) -> Result<Vec<String>> {
        let (work, mut own, guard) = runs_programs::with_own_versions(repo, &saved.work, run).await?;
        let head = work.head.as_deref().context("the sandbox has no commit yet")?;
        work_snapshot::add_worktree(repo, path, branch, head).await?;
        let checkout = Repo::new(path);
        let result = async {
            work_snapshot::apply(&checkout, &work, Target::Trusted).await?;
            own.extend(self.place_set(thread, saved, path, guard).await?);
            Ok(own.into_iter().collect())
        }
        .await;
        if result.is_err() {
            let _ = repo.worktree_remove(path, true).await;
            let _ = repo.delete_branch(branch, true).await;
        }
        result
    }

    /// Put the files outside git of a save into `root`.
    async fn place_set(&self, thread: ThreadId, saved: &Manifest, root: &Path, guard: Guard) -> Result<Vec<String>> {
        let Some(part) = &saved.files else { return Ok(Vec::new()) };
        let scratch = self.folder(thread).join(format!("checkout-{}", Uuid::new_v4().simple()));
        tokio::fs::create_dir_all(&scratch).await?;
        let placed = async {
            tokio::fs::copy(self.set(thread, part), PartKind::Files.path(&scratch)).await?;
            place_files(&scratch, saved, root, Some(guard), false).await
        }
        .await;
        let _ = tokio::fs::remove_dir_all(&scratch).await;
        placed
    }
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
#[path = "save_tests.rs"]
mod tests;
