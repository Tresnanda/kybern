//! Keeping the pictures replies show. A reply names a file on this machine (`![Shot](shots/a.png)`), and that file is
//! often gone soon after: scratch folders are cleaned, worktrees removed. So the daemon copies each picture into its
//! own data folder (`kybern_store::kept_images`), and `GET /threads/{id}/image` answers with the copy once the live
//! file is missing.
//!
//! - A completed message: the pictures its text names (`shown_pictures`).
//! - A picture a client was just served that no message names word for word, because a ui block computed its path, or
//!   that changed since it was copied.
//!
//! Copies are made one at a time on the blocking pool, from a bounded queue. Nothing here delays or fails a turn or a
//! request: what cannot be copied is passed over. The reads are `thread_image`'s, so what the route refuses is never
//! kept. Paths are not logged.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use anyhow::Result;
use kybern_protocol::{Thread, ThreadId};
use kybern_store::Store;

use crate::http::{IMAGE_READ_TIMEOUT, MAX_ASSET_BYTES};
use crate::thread_image::{self, Image};

/// Messages and views waiting to be looked at; more than this are passed over (a view asks again next time).
const MAX_WAITING: usize = 256;

/// What one message may keep.
#[derive(Debug, Clone, Copy)]
struct Limits {
    pictures: usize,
    bytes: u64,
}

const PER_MESSAGE: Limits = Limits { pictures: 60, bytes: 200 * 1024 * 1024 };
/// References looked up for one message, found or not: a block's literals can name files that never existed.
const REFERENCES_PER_PICTURE: usize = 4;

enum Job {
    Message(ThreadId, String),
    Viewed(ThreadId, String),
    #[cfg(test)]
    Settled(tokio::sync::oneshot::Sender<()>),
}

#[derive(Default)]
struct Queue {
    jobs: VecDeque<Job>,
    running: bool,
    /// Pictures served while the message that shows them was still being written: looked at again when it completes.
    early: VecDeque<(ThreadId, String)>,
}

#[derive(Clone)]
pub(crate) struct KeptImages {
    store: Store,
    queue: Arc<Mutex<Queue>>,
    limits: Limits,
}

/// How a picture fared.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    /// A copy of the live file, of this size, is there.
    Kept(u64),
    /// No picture that can be kept.
    Passed,
    /// No message of the thread shows it so far.
    NotShown,
    /// Reading it took too long (a disk that does not answer).
    Stuck,
}

impl KeptImages {
    pub(crate) fn new(store: Store) -> Self {
        Self { store, queue: Arc::default(), limits: PER_MESSAGE }
    }

    /// A message completed: keep the pictures it shows.
    pub(crate) fn message(&self, thread_id: ThreadId, text: &str) {
        if kybern_protocol::may_show_pictures(text) {
            self.push(Job::Message(thread_id, text.to_owned()));
        }
    }

    /// A client was served the live picture `reference` names.
    pub(crate) fn viewed(&self, thread_id: ThreadId, reference: &str) {
        self.push(Job::Viewed(thread_id, reference.to_owned()));
    }

    #[cfg(test)]
    pub(crate) async fn settled(&self) {
        let (sender, settled) = tokio::sync::oneshot::channel();
        self.push(Job::Settled(sender));
        settled.await.unwrap();
    }

    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn push(&self, job: Job) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        if self.store.media_dir().is_none() {
            return;
        }
        let mut queue = self.queue();
        if queue.jobs.len() >= MAX_WAITING {
            tracing::debug!(target: "kybern::images", "too many pictures are waiting to be kept; one is passed over");
            return;
        }
        queue.jobs.push_back(job);
        if !queue.running {
            queue.running = true;
            runtime.spawn(self.clone().work());
        }
    }

    async fn work(self) {
        loop {
            let job = {
                let mut queue = self.queue();
                let Some(job) = queue.jobs.pop_front() else {
                    queue.running = false;
                    return;
                };
                job
            };
            match job {
                Job::Message(thread_id, text) => self.keep_message(thread_id, text).await,
                Job::Viewed(thread_id, reference) => self.keep_viewed(thread_id, reference).await,
                #[cfg(test)]
                Job::Settled(sender) => drop(sender.send(())),
            }
        }
    }

    async fn keep_message(&self, thread_id: ThreadId, text: String) {
        let Limits { pictures, bytes } = self.limits;
        let find = move || kybern_protocol::shown_pictures(&text, pictures * REFERENCES_PER_PICTURE);
        let references = tokio::task::spawn_blocking(find).await.unwrap_or_default();
        let (mut kept, mut room) = (0, bytes);
        for reference in references {
            if kept == pictures {
                break;
            }
            match self.keep(thread_id, reference, room, false).await {
                Outcome::Kept(size) => {
                    kept += 1;
                    room -= size;
                }
                Outcome::Stuck => break,
                Outcome::Passed | Outcome::NotShown => {}
            }
        }
        let early: Vec<String> = {
            let mut queue = self.queue();
            let (mine, others): (VecDeque<_>, VecDeque<_>) =
                std::mem::take(&mut queue.early).into_iter().partition(|(thread, _)| *thread == thread_id);
            queue.early = others;
            mine.into_iter().map(|(_, reference)| reference).collect()
        };
        for reference in early {
            self.keep_viewed(thread_id, reference).await;
        }
    }

    async fn keep_viewed(&self, thread_id: ThreadId, reference: String) {
        if self.keep(thread_id, reference.clone(), u64::MAX, true).await == Outcome::NotShown {
            let mut queue = self.queue();
            let entry = (thread_id, reference);
            if !queue.early.contains(&entry) {
                queue.early.push_back(entry);
            }
            if queue.early.len() > MAX_WAITING {
                queue.early.pop_front();
            }
        }
    }

    async fn keep(&self, thread_id: ThreadId, reference: String, room: u64, viewed: bool) -> Outcome {
        let store = self.store.clone();
        let copy = tokio::task::spawn_blocking(move || keep(&store, thread_id, &reference, room, viewed));
        match tokio::time::timeout(IMAGE_READ_TIMEOUT, copy).await {
            Ok(Ok(Ok(outcome))) => outcome,
            Ok(Ok(Err(error))) => {
                tracing::debug!(target: "kybern::images", thread = %thread_id, %error, "a picture could not be kept");
                Outcome::Passed
            }
            Ok(Err(_)) => Outcome::Passed,
            Err(_) => Outcome::Stuck,
        }
    }
}

/// Copy the live picture `reference` names, unless the copy there is matches its size and modification time. Blocks.
fn keep(store: &Store, thread_id: ThreadId, reference: &str, room: u64, viewed: bool) -> Result<Outcome> {
    // A box's reply names files of the box, never of this computer (`sandbox::http::image`).
    let Some(thread) = store.thread_get(thread_id)?.filter(|thread| thread.sandbox.is_none()) else { return Ok(Outcome::Passed) };
    let (root, home) = folders(&thread);
    let Some(found) = thread_image::find(&root, home.as_deref(), reference) else { return Ok(Outcome::Passed) };
    let size = found.meta.len();
    if size > room {
        return Ok(Outcome::Passed);
    }
    let modified = found
        .meta
        .modified()
        .ok()
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|since| i64::try_from(since.as_nanos()).ok())
        .unwrap_or(0);
    let kept = store.kept_image(thread_id, &found.key)?;
    if let Some(kept) = &kept
        && (kept.size, kept.modified) == (size, modified)
        && store.media_dir().and_then(|dir| dir.file(&kept.hash)).is_some_and(|file| file.exists())
    {
        return Ok(Outcome::Kept(size));
    }
    // The route serves any picture on this computer; only one the conversation shows is worth a copy.
    if viewed && kept.is_none() && !store.thread_may_show_picture(thread_id, reference, kybern_protocol::names_a_picture(reference))? {
        return Ok(Outcome::NotShown);
    }
    let Ok(image) = found.read(MAX_ASSET_BYTES) else { return Ok(Outcome::Passed) };
    // It can have grown since its size was read.
    let size = image.bytes.len() as u64;
    if size > room {
        return Ok(Outcome::Passed);
    }
    store.kept_image_put(thread_id, &found.key, image.mime, modified, &image.bytes)?;
    Ok(Outcome::Kept(size))
}

/// The copy kept of the picture `reference` names in this thread. Blocks.
pub(crate) fn load(store: &Store, thread_id: ThreadId, reference: &str) -> Option<Image> {
    let dir = store.media_dir()?;
    thread_image::image_keys(reference).iter().find_map(|key| {
        let kept = store.kept_image(thread_id, key).ok()??;
        thread_image::read_kept(&dir.file(&kept.hash)?, MAX_ASSET_BYTES)
    })
}

/// The folder a thread's relative references start from, and the user's own (`~/`). A folder that is gone (a removed
/// worktree) still serves absolute and `~/` references. Blocks.
pub(crate) fn folders(thread: &Thread) -> (PathBuf, Option<PathBuf>) {
    let cwd = PathBuf::from(&thread.cwd);
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    (std::fs::canonicalize(&cwd).unwrap_or(cwd), home)
}

#[cfg(test)]
#[path = "kept_images_tests.rs"]
mod tests;
