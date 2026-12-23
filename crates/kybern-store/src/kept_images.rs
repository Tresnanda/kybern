//! Copies of the pictures a thread's replies show. A reply names a file on this machine; scratch folders are cleaned
//! and worktrees removed, so the daemon keeps the bytes under `assets/<sha256>` like other media (`media.rs`) and
//! remembers here which thread and reference they belong to. The daemon decides what is kept
//! (`kybern-daemon/src/kept_images.rs`); this holds the rows, their total size, and what they refer to.
//!
//! The rows are separate from `media`/`media_refs`, which belong to events: a kept copy is served only for its thread
//! and reference, never by hash.

use anyhow::{Context, Result};
use kybern_protocol::ThreadId;
use rusqlite::{Connection, OptionalExtension, params};

use crate::Store;

/// All kept copies together. Replies mostly show screenshots of 0.1 to 1 MB, so this holds a few thousand of them, ten
/// messages at their own limit, and about 1% of a small laptop's disk.
pub const KEPT_IMAGES_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeptImage {
    pub hash: String,
    pub mime: String,
    pub size: u64,
    /// The live file's modification time when it was copied, in nanoseconds since 1970 (0 when unknown).
    pub modified: i64,
}

impl Store {
    pub fn kept_image(&self, thread_id: ThreadId, reference: &str) -> Result<Option<KeptImage>> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT hash, mime, size, modified FROM kept_images WHERE thread_id = ?1 AND reference = ?2",
                params![thread_id.to_string(), reference],
                |r| Ok(KeptImage { hash: r.get(0)?, mime: r.get(1)?, size: r.get::<_, i64>(2)? as u64, modified: r.get(3)? }),
            )
            .optional()?)
        })
    }

    /// Keep `bytes` as the picture `reference` names in this thread, in place of an earlier copy. The oldest copies go
    /// when all of them together pass [`KEPT_IMAGES_MAX_BYTES`]; the media sweep then removes their files.
    pub fn kept_image_put(&self, thread_id: ThreadId, reference: &str, mime: &str, modified: i64, bytes: &[u8]) -> Result<()> {
        let dir = self.media.as_ref().context("this store keeps no media files")?;
        // The file first: a row never points at a missing one, and the sweep spares a file written just now.
        let hash = dir.write(bytes)?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            // A replaced row gets a new, highest id: ids are the order copies were made in.
            tx.execute(
                "INSERT OR REPLACE INTO kept_images(thread_id, reference, hash, mime, size, modified) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![thread_id.to_string(), reference, hash, mime, bytes.len() as i64, modified],
            )?;
            trim(&tx, KEPT_IMAGES_MAX_BYTES)?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Whether a reply or a question of this thread could show `reference`: a reply names it or, for a path a block
    /// computed (`computed`), the thread has a ui block at all.
    pub fn thread_may_show_picture(&self, thread_id: ThreadId, reference: &str, computed: bool) -> Result<bool> {
        // As it stands inside the stored JSON.
        let quoted = serde_json::to_string(reference)?;
        let written = &quoted[1..quoted.len() - 1];
        self.with(|c| {
            // Newest first: what is being looked at is mostly recent.
            Ok(c.query_row(
                "SELECT 1 FROM events WHERE thread_id = ?1
                   AND kind IN ('assistant_message_completed', 'assistant_message_blocks_recovered', 'history_imported', 'approval_requested')
                   AND ((kind != 'approval_requested' AND instr(payload, ?2) > 0)
                     OR (?3 AND (instr(payload, '```ui') > 0 OR instr(payload, '~~~ui') > 0
                                 OR (kind = 'approval_requested' AND instr(payload, '\"ui\":\"') > 0))))
                 ORDER BY seq DESC LIMIT 1",
                params![thread_id.to_string(), written, computed],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
        })
    }
}

/// Drop the oldest copies until the files left total at most `max` bytes. A file several references share counts once,
/// and is as old as its newest reference.
fn trim(c: &Connection, max: u64) -> Result<usize> {
    let total: i64 = c.query_row("SELECT COALESCE(SUM(size), 0) FROM (SELECT DISTINCT hash, size FROM kept_images)", [], |r| r.get(0))?;
    if total as u64 <= max {
        return Ok(0);
    }
    Ok(c.execute(
        "DELETE FROM kept_images WHERE hash IN (
           SELECT hash FROM (
             SELECT hash, SUM(size) OVER (ORDER BY newest DESC) AS total
             FROM (SELECT hash, MAX(size) AS size, MAX(id) AS newest FROM kept_images GROUP BY hash))
           WHERE total > ?1)",
        [max as i64],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::tests::{files, fixture, on_disk};
    use kybern_protocol::EventPayload;
    use std::time::Duration;

    fn picture(size: usize, salt: u8) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.resize(size, salt);
        bytes
    }

    #[test]
    fn the_sweep_and_the_stats_know_kept_copies_and_a_deleted_thread_frees_them() {
        let (dir, store) = on_disk();
        let (archived, deleted) = (fixture(&store), fixture(&store));
        let (shared, own) = (picture(500, 1), picture(300, 2));
        store.kept_image_put(archived.id, "a.png", "image/png", 7, &shared).unwrap();
        store.kept_image_put(deleted.id, "a.png", "image/png", 7, &shared).unwrap();
        store.kept_image_put(deleted.id, "b.png", "image/png", 7, &own).unwrap();
        store.event_append(archived.id, None, EventPayload::ThreadArchived).unwrap();
        let stats = store.storage_stats().unwrap();
        assert_eq!((stats.media_files, stats.media_bytes), (2, 800), "the shared picture is one file");
        assert_eq!(store.media_sweep(Duration::ZERO).unwrap().removed_files, 0);
        let hash = store.kept_image(deleted.id, "b.png").unwrap().unwrap().hash;
        assert!(store.media_get(&hash).unwrap().is_none(), "never served by its hash alone");

        store.project_delete(deleted.project_id).unwrap();
        assert!(store.kept_image(deleted.id, "a.png").unwrap().is_none());
        assert_eq!(store.media_sweep(Duration::ZERO).unwrap().removed_files, 1);
        assert_eq!(files(&dir), 1);
        let kept = store.kept_image(archived.id, "a.png").unwrap().unwrap();
        assert_eq!(std::fs::read(store.media_dir().unwrap().file(&kept.hash).unwrap()).unwrap(), shared);
    }

    #[test]
    fn a_new_copy_replaces_the_one_before_it() {
        let (dir, store) = on_disk();
        let thread = fixture(&store);
        store.kept_image_put(thread.id, "a.png", "image/png", 1, &picture(100, 1)).unwrap();
        store.kept_image_put(thread.id, "a.png", "image/png", 2, &picture(120, 2)).unwrap();
        let kept = store.kept_image(thread.id, "a.png").unwrap().unwrap();
        assert_eq!((kept.size, kept.modified), (120, 2));
        store.media_sweep(Duration::ZERO).unwrap();
        assert_eq!(files(&dir), 1);
    }

    #[test]
    fn the_oldest_copies_go_first_when_the_total_is_passed() {
        let (_dir, store) = on_disk();
        let thread = fixture(&store);
        for (name, salt) in [("old.png", 1), ("again.png", 2), ("mid.png", 3), ("new.png", 4)] {
            store.kept_image_put(thread.id, name, "image/png", 0, &picture(100, salt)).unwrap();
        }
        // The same picture shown again under another name is as new as that.
        store.kept_image_put(thread.id, "copy.png", "image/png", 0, &picture(100, 2)).unwrap();
        let left = |store: &Store| {
            ["old.png", "again.png", "mid.png", "new.png", "copy.png"]
                .into_iter()
                .filter(|name| store.kept_image(thread.id, name).unwrap().is_some())
                .collect::<Vec<_>>()
        };
        assert_eq!(store.with(|c| trim(c, 400)).unwrap(), 0);
        store.with(|c| trim(c, 399)).unwrap();
        assert_eq!(left(&store), ["again.png", "mid.png", "new.png", "copy.png"]);
        store.with(|c| trim(c, 200)).unwrap();
        assert_eq!(left(&store), ["again.png", "new.png", "copy.png"]);
    }
}
