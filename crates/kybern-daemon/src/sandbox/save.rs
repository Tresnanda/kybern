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

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, ensure};
use kybern_drivers::sessions::conversation;
use kybern_drivers::{DriverError, ProbeContext};
use kybern_git::Repo;
use kybern_git::file_set::{self, Limits, PackedFile, SourceFile};
use kybern_git::work_snapshot::{self, ImportError, MAX_IGNORED_FILES, Target, WorkSnapshot};
use kybern_protocol::{ProviderKind, ThreadId};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::leave_out;
use super::runs_programs::{self, Guard};
use crate::network::git_transfer;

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

/// What a save holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub id: Uuid,
    pub work: WorkSnapshot,
    /// Absent when the other side already has every commit of `work`.
    pub bundle: Option<Part>,
    pub files: Option<Part>,
    pub conversation: Option<Conversation>,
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
}

/// The agent whose conversation is saved.
pub struct Agent<'a> {
    pub provider: ProviderKind,
    pub session_id: &'a str,
    pub context: &'a ProbeContext,
}

// ---- in the box ----

/// Write a save of `repo` into `dir`, which is emptied first.
pub async fn prepare(dir: &Path, repo: &Repo, agent: Option<Agent<'_>>, generated: &[String], known: &Known) -> Result<Manifest> {
    let _ = tokio::fs::remove_dir_all(dir).await;
    tokio::fs::create_dir_all(dir).await?;
    let id = Uuid::now_v7();
    let rules = leave_out::rules(generated);
    let mut work = work_snapshot::capture(repo, &rules).await?;
    let bundle = work_snapshot::create_bundle(repo, &work, id, &known.commits, &PartKind::Work.path(dir), MAX_WORK_BYTES).await?;
    let bundle = if bundle.is_some() { Some(describe(PartKind::Work.path(dir)).await?) } else { None };
    let (ignored, left) = work_snapshot::ignored_files(repo, &rules, MAX_IGNORED_BYTES).await?;
    work.note_left_out(left);
    let files = pack(ignored, PartKind::Files.path(dir)).await?;
    let conversation = match agent {
        Some(agent) => save_conversation(dir, &agent).await?,
        None => None,
    };
    Ok(Manifest { id, work, bundle, files, conversation })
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

/// Put the save in `dir` into a box's checkout. `known` are the commits the home machine was told this box has.
pub async fn restore(dir: &Path, manifest: &Manifest, repo: &Repo, context: &ProbeContext, known: &[String]) -> Result<Continues> {
    check_parts(dir, manifest).await?;
    let refs = format!("refs/kybern/restore/{}", manifest.id);
    let bundle = manifest.bundle.as_ref().map(|_| PartKind::Work.path(dir));
    work_snapshot::import(repo, bundle.as_deref(), &manifest.work, manifest.id, known, &refs).await?;
    let applied = work_snapshot::apply(repo, &manifest.work, Target::Box).await;
    work_snapshot::delete_refs(repo, &refs).await;
    applied?;
    place_files(dir, manifest, &repo.toplevel().await?, None).await?;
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

/// Put the ignored files in place, except those that `guard` refuses, which are returned.
async fn place_files(dir: &Path, manifest: &Manifest, root: &Path, guard: Option<Guard>) -> Result<Vec<String>> {
    if manifest.files.is_none() {
        return Ok(Vec::new());
    }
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
        let kept = file_set::place(&out, &files, &root);
        let _ = std::fs::remove_dir_all(&out);
        kept.map(|_| refused.into_iter().map(|file| file.rel).collect())
    })
    .await?
}

/// Whether every part in `dir` is the one the manifest describes.
async fn check_parts(dir: &Path, manifest: &Manifest) -> Result<()> {
    for kind in PartKind::ALL {
        if let Some(part) = manifest.part(kind) {
            ensure!(part.size <= kind.limit(), "the {} part of the save is too large", kind.name());
            ensure!(describe(kind.path(dir)).await? == *part, "the {} part of the save arrived damaged", kind.name());
        }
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

    /// What the box need not send again. `base` are commits both sides had when the thread started.
    pub async fn known(&self, thread: ThreadId, repo: &Repo, saved: Option<&Manifest>, base: &[String]) -> Known {
        let mut commits = base.to_vec();
        let mut parts = Vec::new();
        if let Some(saved) = saved {
            commits.extend(saved.work.commits());
            for kind in [PartKind::Files, PartKind::Conversation] {
                parts.extend(saved.part(kind).filter(|part| self.set(thread, part).is_file()).map(|part| part.sha256.clone()));
            }
        }
        commits.sort();
        commits.dedup();
        // The user may have pruned their checkout: only what is there now is offered.
        let mut there = Vec::new();
        for commit in commits {
            if git_transfer::has_commit(repo, &commit).await {
                there.push(commit);
            }
        }
        Known { commits: there, parts }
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
        repo: &Repo,
        manifest: Manifest,
        provider: ProviderKind,
        known: &Known,
    ) -> Result<Manifest, AcceptError> {
        let incoming = self.incoming(thread);
        if let Some(saved) = &manifest.conversation
            && saved.provider != provider
        {
            return Err(anyhow!("the save holds the conversation of another agent").into());
        }
        for kind in PartKind::ALL {
            let Some(part) = manifest.part(kind) else { continue };
            if !self.wants(thread, kind, part)? {
                continue;
            }
            let arrived = kind.path(&incoming);
            if describe(arrived.clone()).await? != *part {
                return Err(anyhow!("the {} part of the save arrived damaged", kind.name()).into());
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
        let bundle = manifest.bundle.as_ref().map(|_| PartKind::Work.path(&incoming));
        let refs = save_refs(thread, manifest.id);
        // The same save, accepted before a crash kept it from being recorded.
        work_snapshot::delete_refs(repo, &refs).await;
        work_snapshot::import(repo, bundle.as_deref(), &manifest.work, manifest.id, &known.commits, &refs).await?;
        Ok(manifest)
    }

    /// Remove what `saved`, the save on record, does not name.
    pub async fn tidy(&self, thread: ThreadId, repo: &Repo, saved: Option<&Manifest>) {
        let _ = tokio::fs::remove_dir_all(self.incoming(thread)).await;
        let keep: HashSet<PathBuf> = saved
            .iter()
            .flat_map(|saved| [PartKind::Files, PartKind::Conversation].into_iter().filter_map(|kind| saved.part(kind)))
            .map(|part| self.set(thread, part))
            .collect();
        if let Ok(entries) = std::fs::read_dir(self.folder(thread)) {
            for path in entries.flatten().map(|entry| entry.path()).filter(|path| path.is_file() && !keep.contains(path)) {
                let _ = std::fs::remove_file(path);
            }
        }
        let current = saved.map(|saved| format!("{}/", save_refs(thread, saved.id)));
        let listed = repo.output(&["for-each-ref", "--format=%(refname)", &thread_refs(thread)]).await;
        let mut old: Vec<String> = listed
            .iter()
            .flat_map(|out| out.stdout.lines())
            .filter(|name| current.as_ref().is_none_or(|current| !name.starts_with(current)))
            .filter_map(|name| name.rsplit_once('/').map(|(save, _)| save.to_string()))
            .collect();
        old.dedup();
        for prefix in old {
            work_snapshot::delete_refs(repo, &prefix).await;
        }
    }

    /// Write the thread's save into `dir` for a box that has `known`.
    pub async fn pack(&self, thread: ThreadId, repo: &Repo, saved: &Manifest, known: &[String], dir: &Path) -> Result<Manifest> {
        let _ = tokio::fs::remove_dir_all(dir).await;
        tokio::fs::create_dir_all(dir).await?;
        // The names of the refs come from the id. A try that was cut off can leave their locks behind, here or in the box, and
        // the next one must not meet them.
        let mut manifest = Manifest { id: Uuid::now_v7(), ..saved.clone() };
        let bundle = PartKind::Work.path(dir);
        // What the box says it has is only used to send less.
        let size = work_snapshot::create_bundle(repo, &manifest.work, manifest.id, known, &bundle, u64::MAX).await?;
        manifest.bundle = if size.is_some() { Some(describe(bundle).await?) } else { None };
        for kind in [PartKind::Files, PartKind::Conversation] {
            if let Some(part) = saved.part(kind) {
                tokio::fs::copy(self.set(thread, part), kind.path(dir)).await.context("read a part of the save")?;
            }
        }
        Ok(manifest)
    }

    /// "Check out here": the saved work in a new worktree at `path`, on the new branch `branch`. Returns the files that
    /// are the project's own there and not the sandbox's, or left out, because they can start programs.
    pub async fn check_out(&self, thread: ThreadId, repo: &Repo, saved: &Manifest, path: &Path, branch: &str) -> Result<Vec<String>> {
        let (work, mut own, guard) = runs_programs::with_own_versions(repo, &saved.work).await?;
        let head = work.head.as_deref().context("the sandbox has no commit yet")?;
        work_snapshot::add_worktree(repo, path, branch, head).await?;
        let checkout = Repo::new(path);
        let result = async {
            work_snapshot::apply(&checkout, &work, Target::Trusted).await?;
            if let Some(part) = &saved.files {
                let scratch = self.folder(thread).join(format!("checkout-{}", Uuid::new_v4().simple()));
                tokio::fs::create_dir_all(&scratch).await?;
                let placed = async {
                    tokio::fs::copy(self.set(thread, part), PartKind::Files.path(&scratch)).await?;
                    place_files(&scratch, saved, path, Some(guard)).await
                }
                .await;
                let _ = tokio::fs::remove_dir_all(&scratch).await;
                own.extend(placed?);
            }
            Ok(own.into_iter().collect())
        }
        .await;
        if result.is_err() {
            let _ = repo.worktree_remove(path, true).await;
            let _ = repo.delete_branch(branch, true).await;
        }
        result
    }
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
#[path = "save_tests.rs"]
mod tests;
