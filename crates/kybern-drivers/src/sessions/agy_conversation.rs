//! An Antigravity conversation as one file that continues in another machine.
//!
//! `agy` keeps each conversation in a SQLite database of its own, `conversations/<id>.db` under
//! `~/.gemini/antigravity-cli` (a named account's profile has its own). That database is all `agy acp`'s
//! `session/load` needs: checked with agy 1.6.5, a fresh home holding only it replays the conversation, rebuilds
//! `brain/<id>/` and sends the earlier turns to the model with the next prompt.
//!
//! The database is in WAL mode and may be open in a running `agy`, so it is never copied as bytes: [`collect`] takes a
//! consistent copy with `VACUUM INTO`. [`restore`] puts one in place only where the box has no copy that is as far
//! along, and only a database whose `trajectory_meta` names this conversation.

use super::*;
use rusqlite::{Connection, OpenFlags};

use super::conversation::{ConversationFile, MAX_CONVERSATION_BYTES};

/// The folder below the store, and the only one a saved conversation names.
pub(super) const FOLDER: &str = "conversations";

/// `conversations/<id>.db`.
pub(super) fn rel(id: &str) -> String {
    format!("{FOLDER}/{id}.db")
}

fn store(context: &ProbeContext) -> Result<PathBuf> {
    super::antigravity::root(context)
}

fn open(db: &Path, flags: OpenFlags) -> Result<Connection> {
    let conn = Connection::open_with_flags(db, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(unreadable)?;
    // agy may be writing it: wait a little for its lock rather than fail.
    conn.busy_timeout(Duration::from_secs(5)).map_err(unreadable)?;
    Ok(conn)
}

fn unreadable(_: rusqlite::Error) -> DriverError {
    DriverError::Protocol("Antigravity's conversation can't be read.".into())
}

/// The conversation a database belongs to, and its newest step (`-1` when it has none).
fn describe(conn: &Connection) -> Result<(String, i64)> {
    let id: String = conn.query_row("SELECT cascade_id FROM trajectory_meta LIMIT 1", [], |row| row.get(0)).map_err(unreadable)?;
    let last: i64 = conn.query_row("SELECT coalesce(max(idx), -1) FROM steps", [], |row| row.get(0)).map_err(unreadable)?;
    Ok((id, last))
}

/// A copy of conversation `id` in `scratch`.
pub(super) async fn collect(context: &ProbeContext, id: &str, scratch: &Path) -> Result<Vec<ConversationFile>> {
    let source = store(context)?.join(rel(id));
    let target = scratch.join(format!("antigravity-{id}.db"));
    let id = id.to_string();
    tokio::task::spawn_blocking(move || {
        let size = match source.metadata() {
            Ok(meta) if meta.is_file() => meta.len(),
            _ => return Err(DriverError::Unsupported("The agent's conversation file was not found.".into())),
        };
        if size > MAX_CONVERSATION_BYTES {
            return Err(DriverError::Unsupported("The agent's conversation is too large to save.".into()));
        }
        let _ = std::fs::remove_file(&target);
        let conn = open(&source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        if describe(&conn)?.0 != id {
            return Err(DriverError::Protocol("Antigravity keeps another conversation under this one's name.".into()));
        }
        let into = target.to_str().ok_or_else(|| DriverError::Protocol("The save folder has an unusable name.".into()))?;
        conn.execute("VACUUM INTO ?1", [into]).map_err(unreadable)?;
        drop(conn);
        let size = target.metadata()?.len();
        if size > MAX_CONVERSATION_BYTES {
            return Err(DriverError::Unsupported("The agent's conversation is too large to save.".into()));
        }
        Ok(vec![ConversationFile { path: target, rel: rel(&id), size }])
    })
    .await
    .map_err(|e| DriverError::Other(e.into()))?
}

/// Put the saved database `file` of conversation `id` where `agy` resumes it. A copy that is already there and as far
/// along is kept; the file must belong to this conversation.
pub(super) async fn restore(context: &ProbeContext, id: &str, file: &Path) -> Result<()> {
    let target = store(context)?.join(rel(id));
    let (id, file) = (id.to_string(), file.to_path_buf());
    tokio::task::spawn_blocking(move || {
        let (saved_id, saved_last) = describe(&open(&file, OpenFlags::SQLITE_OPEN_READ_ONLY)?)?;
        if saved_id != id {
            return Err(DriverError::Protocol("Antigravity's saved conversation is a different one.".into()));
        }
        if let Ok(meta) = std::fs::symlink_metadata(&target) {
            if !meta.is_file() {
                return Err(DriverError::Protocol("Another conversation is stored under the same name, so it was not replaced.".into()));
            }
            // The box's own copy: one that is as far along stays, and one that isn't this conversation is never replaced.
            match open(&target, OpenFlags::SQLITE_OPEN_READ_ONLY).and_then(|conn| describe(&conn)) {
                Ok((there, _)) if there != id => {
                    return Err(DriverError::Protocol(
                        "Another conversation is stored under the same name, so it was not replaced.".into(),
                    ));
                }
                Ok((_, last)) if last >= saved_last => return Ok(()),
                _ => {}
            }
        }
        let parent = target.parent().ok_or_else(|| DriverError::Protocol("Antigravity's store has no folder.".into()))?;
        std::fs::create_dir_all(parent)?;
        // Beside it first, then renamed: agy never opens half a conversation.
        let partial = parent.join(format!(".kybern-{}", Uuid::new_v4().simple()));
        let written = (|| {
            std::fs::copy(&file, &partial)?;
            #[cfg(unix)]
            std::fs::set_permissions(&partial, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
            std::fs::File::open(&partial)?.sync_all()?;
            // The journal of the copy it replaces would be applied to this one.
            for journal in ["-wal", "-shm"] {
                let mut name = target.clone().into_os_string();
                name.push(journal);
                match std::fs::remove_file(PathBuf::from(name)) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
                    _ => {}
                }
            }
            std::fs::rename(&partial, &target)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&partial);
        }
        written?;
        Ok(())
    })
    .await
    .map_err(|e| DriverError::Other(e.into()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "8bfb42f9-9fe2-4b6e-ae07-8aeda7def4f5";

    fn context(home: &Path) -> ProbeContext {
        ProbeContext { binary: None, cwd: None, env: [("HOME".to_string(), home.to_string_lossy().into_owned())].into() }
    }

    /// A conversation database the way agy lays it out, in WAL mode, with `steps` steps. The connection stays open
    /// with the newest steps still in the WAL, as while agy runs.
    fn conversation(home: &Path, id: &str, steps: i64) -> Connection {
        let db = home.join(".gemini/antigravity-cli").join(rel(id));
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
             CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, step_payload BLOB);",
        )
        .unwrap();
        conn.execute("INSERT OR IGNORE INTO trajectory_meta VALUES ('t', ?1, 4, 17)", [id]).unwrap();
        for idx in 0..steps {
            conn.execute("INSERT OR REPLACE INTO steps (idx, step_payload) VALUES (?1, x'0a03686921')", [idx]).unwrap();
        }
        conn
    }

    fn steps(home: &Path) -> i64 {
        let conn = Connection::open(home.join(".gemini/antigravity-cli").join(rel(ID))).unwrap();
        describe(&conn).unwrap().1 + 1
    }

    #[tokio::test]
    async fn a_conversation_moves_whole_while_agy_has_it_open_and_a_newer_copy_stays() {
        let dir = tempfile::tempdir().unwrap();
        let (one, two, scratch) = (dir.path().join("one"), dir.path().join("two"), dir.path().join("scratch"));
        std::fs::create_dir_all(&scratch).unwrap();
        let open = conversation(&one, ID, 3);
        let files = collect(&context(&one), ID, &scratch).await.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].rel, format!("conversations/{ID}.db"));
        drop(open);

        restore(&context(&two), ID, &files[0].path).await.unwrap();
        assert_eq!(steps(&two), 3, "the steps still in the WAL came along");

        // The box went on: its copy is further along than the save, and stays.
        drop(conversation(&two, ID, 5));
        restore(&context(&two), ID, &files[0].path).await.unwrap();
        assert_eq!(steps(&two), 5);
    }

    #[tokio::test]
    async fn another_conversation_is_neither_saved_nor_restored_under_this_name() {
        let dir = tempfile::tempdir().unwrap();
        let (one, two, scratch) = (dir.path().join("one"), dir.path().join("two"), dir.path().join("scratch"));
        std::fs::create_dir_all(&scratch).unwrap();
        // A file named after this conversation that holds another one.
        let other = "0a1b2c3d-0000-4000-8000-000000000002";
        drop(conversation(&one, other, 2));
        let store = one.join(".gemini/antigravity-cli");
        std::fs::rename(store.join(rel(other)), store.join(rel(ID))).unwrap();
        assert!(collect(&context(&one), ID, &scratch).await.is_err());
        assert!(restore(&context(&two), ID, &store.join(rel(ID))).await.is_err());
        assert!(!two.join(".gemini/antigravity-cli").join(rel(ID)).exists());
        assert!(matches!(collect(&context(&two), ID, &scratch).await, Err(DriverError::Unsupported(_))), "nothing to save");
    }
}
