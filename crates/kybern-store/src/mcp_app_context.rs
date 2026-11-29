//! MCP Apps' model context (`ui/update-model-context`), T3 Code's `McpAppModelContext`: the latest note each app in a
//! thread set, kept across daemon restarts, and which provider session last received it.
use crate::*;

/// One app's note in a thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpAppNote {
    pub tool_call_id: String,
    pub server: String,
    pub tool: String,
    pub text: String,
    /// RFC 3339 time the app last set the note.
    pub updated_at: String,
    /// sha256 of the text `delivered_session` received in a completed turn.
    pub delivered_digest: Option<String>,
    pub delivered_session: Option<String>,
}

impl Store {
    /// Replace the app's note; empty text removes it.
    pub fn mcp_app_context_set(&self, thread_id: ThreadId, tool_call_id: &str, server: &str, tool: &str, text: &str) -> Result<()> {
        self.with(|c| {
            if text.trim().is_empty() {
                c.execute(
                    "DELETE FROM mcp_app_model_context WHERE thread_id=?1 AND tool_call_id=?2",
                    params![thread_id.to_string(), tool_call_id],
                )?;
                return Ok(());
            }
            c.execute(
                "INSERT INTO mcp_app_model_context(thread_id,tool_call_id,server,tool,text,updated_at) VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(thread_id,tool_call_id) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at",
                params![thread_id.to_string(), tool_call_id, server, tool, text, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// The thread's notes, oldest first.
    pub fn mcp_app_context_for_thread(&self, thread_id: ThreadId) -> Result<Vec<McpAppNote>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT tool_call_id,server,tool,text,updated_at,delivered_digest,delivered_session FROM mcp_app_model_context
                 WHERE thread_id=?1 ORDER BY updated_at, tool_call_id",
            )?;
            let rows = stmt.query_map([thread_id.to_string()], |r| {
                Ok(McpAppNote {
                    tool_call_id: r.get(0)?,
                    server: r.get(1)?,
                    tool: r.get(2)?,
                    text: r.get(3)?,
                    updated_at: r.get(4)?,
                    delivered_digest: r.get(5)?,
                    delivered_session: r.get(6)?,
                })
            })?;
            Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
        })
    }

    /// `session` received these notes (tool call id, digest of the text it was sent) in a turn that completed.
    pub fn mcp_app_context_delivered(&self, thread_id: ThreadId, session: &str, delivered: &[(String, String)]) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            for (tool_call_id, digest) in delivered {
                tx.execute(
                    "UPDATE mcp_app_model_context SET delivered_digest=?3, delivered_session=?4 WHERE thread_id=?1 AND tool_call_id=?2",
                    params![thread_id.to_string(), tool_call_id, digest, session],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// The provider's conversation no longer holds what it was sent (compaction, rewind): send every note again.
    pub fn mcp_app_context_forget_delivery(&self, thread_id: ThreadId) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE mcp_app_model_context SET delivered_digest=NULL, delivered_session=NULL WHERE thread_id=?1",
                [thread_id.to_string()],
            )?;
            Ok(())
        })
    }

    /// A rewind to `turn_id` drops the notes of apps opened in that turn or later; `/clear` (no turn) drops them all.
    pub fn mcp_app_context_drop(&self, thread_id: ThreadId, from_turn: Option<TurnId>) -> Result<()> {
        self.with(|c| {
            match from_turn {
                None => c.execute("DELETE FROM mcp_app_model_context WHERE thread_id=?1", [thread_id.to_string()])?,
                Some(turn_id) => c.execute(
                    "DELETE FROM mcp_app_model_context WHERE thread_id=?1 AND tool_call_id IN (
                       SELECT json_extract(payload, '$.call.id') FROM events WHERE thread_id=?1 AND kind='tool_call_started'
                       AND seq >= (SELECT MIN(seq) FROM events WHERE thread_id=?1 AND turn_id=?2))",
                    params![thread_id.to_string(), turn_id.to_string()],
                )?,
            };
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread_in(store: &Store) -> ThreadId {
        let project = Uuid::now_v7();
        let thread = Uuid::now_v7();
        store.with(|c| {
            c.execute("INSERT INTO projects(id,name,path,is_git,created_at,updated_at) VALUES(?1,'Apps','/scratch',0,'2026-11-29T00:00:00Z','2026-11-29T00:00:00Z')", [project.to_string()])?;
            c.execute("INSERT INTO threads(id,project_id,title,provider_kind,provider_instance,permission_mode,status,cwd,created_at,updated_at) VALUES(?1,?2,'Apps','claude_code','default','supervised','idle','/scratch','2026-11-29T00:00:00Z','2026-11-29T00:00:00Z')", params![thread.to_string(), project.to_string()])?;
            Ok(())
        }).unwrap();
        thread
    }

    #[test]
    fn model_context_survives_a_restart_and_keeps_what_was_delivered() {
        let dir = std::env::temp_dir().join(format!("kybern-mcp-context-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.sqlite");
        let thread = {
            let store = Store::open(&path).unwrap();
            let thread = thread_in(&store);
            store.mcp_app_context_set(thread, "call_a", "counter", "show", "count is 3").unwrap();
            store.mcp_app_context_set(thread, "call_a", "counter", "show", "count is 4").unwrap();
            store.mcp_app_context_set(thread, "call_b", "notes", "show", "draft").unwrap();
            store.mcp_app_context_delivered(thread, "session-1", &[("call_b".into(), "digest-b".into())]).unwrap();
            thread
        };
        let store = Store::open(&path).unwrap();
        let notes = store.mcp_app_context_for_thread(thread).unwrap();
        assert_eq!(
            notes.iter().map(|n| (n.tool_call_id.as_str(), n.text.as_str())).collect::<Vec<_>>(),
            [("call_a", "count is 4"), ("call_b", "draft")]
        );
        assert_eq!(notes[1].delivered_digest.as_deref(), Some("digest-b"));
        assert_eq!(notes[1].delivered_session.as_deref(), Some("session-1"));
        store.mcp_app_context_set(thread, "call_a", "counter", "show", "  ").unwrap();
        assert_eq!(store.mcp_app_context_for_thread(thread).unwrap().len(), 1, "empty content clears the note");
        store.mcp_app_context_forget_delivery(thread).unwrap();
        assert!(store.mcp_app_context_for_thread(thread).unwrap()[0].delivered_digest.is_none());
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
