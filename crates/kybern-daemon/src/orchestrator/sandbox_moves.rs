//! A sandbox thread that gets another box: what the orchestrator does at home and in the new box.

use anyhow::Result;
use kybern_store::{BoxThreadRow, SandboxBoxRow};

use super::*;
use crate::sandbox::sign_in::at_service;
use crate::sandbox::{names, systems};

fn note_key(thread_id: ThreadId) -> String {
    format!("sandbox_note:{thread_id}")
}

impl Orchestrator {
    /// Give a thread whose box is gone a new one, at the same service and with the same folder and branch. What was
    /// saved is put into it before the agent starts (`crate::sandbox::keep`). Nothing happens while it has a box.
    pub(crate) fn sandbox_revive(&self, thread_id: ThreadId) -> Result<()> {
        let sandboxes = &self.inner.sandboxes;
        let _one = sandboxes.reviving();
        let store = &self.inner.store;
        if sandboxes.place(thread_id).is_some() {
            return Ok(());
        }
        let thread = store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let sign_in = thread.sandbox.as_ref().ok_or_else(|| anyhow!("the thread has no sandbox"))?.sign_in;
        let places = store.sandbox_places_of(thread_id)?;
        let last = places.first().ok_or_else(|| sandbox::SandboxRefusal(crate::sandbox::box_gone()))?;
        let old = store.sandbox_box(last.box_id)?.ok_or_else(|| sandbox::SandboxRefusal(crate::sandbox::box_gone()))?;
        let now = Utc::now();
        let naming = sandboxes.naming();
        let mut row = SandboxBoxRow::new(&old.service, old.project_id, names::for_replacement(store, &old)?, now);
        names::go_on(&old, &mut row);
        row.size = old.size.clone();
        systems::go_on(&old, &mut row);
        row.data["project_dir"] = old.data["project_dir"].clone();
        if let Some(from) = sign_in {
            at_service::choose(&mut row, thread.provider.kind, from);
        }
        // It takes the place of the one that is gone, for the limits on agents too. Its name was the caller's.
        row.agent_created = old.agent_created;
        row.data["price"] = old.data["price"].clone();
        // The same folder again: agents look up their conversation by it.
        let mut place = BoxThreadRow::new(row.id, thread_id, last.checkout_path.clone(), last.branch.clone(), now);
        place.data["base_branch"] = last.data["base_branch"].clone();
        if let Some(saved) = places.iter().find(|place| place.saved.is_some()) {
            (place.saved, place.saved_at) = (saved.saved.clone(), saved.saved_at);
            place.data["saved_seq"] = saved.data["saved_seq"].clone();
            place.data["restore"] = true.into();
        } else if last.data["start_in_box"] != true {
            // Nothing was saved, so it begins where it began.
            place.data["start"] = last.data["start"].clone();
        }
        store.sandbox_box_insert(&row, &place)?;
        drop(naming);
        self.update_sandbox(thread_id, |thread| {
            thread.sandbox = Some(Box::new(ThreadSandbox {
                box_id: Some(row.id),
                name: names::shown(&row.name),
                size: row.size.clone(),
                system: systems::of(&row).unusual(),
                sign_in,
                ..ThreadSandbox::starting(&row.service, now)
            }));
            true
        })?;
        sandboxes.add(row.id, thread_id, true);
        Ok(())
    }

    /// "Run on this computer": the thread becomes an ordinary one, with the messages that wait. `seen` is the thread as it
    /// was when the user's choice was checked; one that went on since stays where it is. `told` is said in the thread.
    pub(crate) fn sandbox_go_home(&self, seen: &Thread, home: crate::sandbox::recover::NewHome, told: String) -> Result<Thread> {
        let sandboxes = &self.inner.sandboxes;
        // No new box while it moves.
        let _one = sandboxes.reviving();
        self.sandbox_cards_drop(seen.id, "The thread left its sandbox.")?;
        let settings = self.inner.settings.get();
        let thread = {
            let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
            let mut thread = self.inner.store.thread_get(seen.id)?.ok_or_else(|| anyhow!("thread not found"))?;
            let as_seen = |sandbox: &ThreadSandbox| {
                let before = seen.sandbox.as_ref();
                matches!(sandbox.stage, SandboxStage::Failed | SandboxStage::Deleted)
                    && before.is_some_and(|before| before.box_id == sandbox.box_id)
            };
            if thread.status == ThreadStatus::Archived || !thread.sandbox.as_deref().is_some_and(as_seen) {
                let problem = Problem::new(ProblemKind::Conflict, "the sandbox changed while the thread was moved")
                    .with_subject(sandbox_subjects::UNSUPPORTED)
                    .with_copy("This sandbox is starting again", "Nothing was moved; wait until it runs.");
                return Err(sandbox::SandboxRefusal(problem).into());
            }
            (thread.cwd, thread.worktree, thread.members) = (home.cwd, home.worktree, home.members);
            (thread.status, thread.provider_session_id) = (ThreadStatus::Idle, None);
            // Full access was given for a sandbox. The user's own computer has its own default.
            let usual = settings.default_permission_mode;
            thread.permission_mode = match (home.permission_mode, thread.permission_mode) {
                (Some(chosen), _) => chosen,
                (None, PermissionMode::FullAccess) => usual,
                (None, own) => own,
            };
            thread.updated_at = Utc::now();
            if let Some(note) = &home.note {
                self.inner.store.meta_set(&note_key(thread.id), note)?;
            }
            self.inner.store.sandbox_thread_home(&thread, sandboxes.now())?;
            self.write_thread_update(thread, true)?
        };
        self.sandbox_goes_on(thread.id);
        self.sandbox_notice_level(thread.id, NoticeLevel::Info, told, None);
        Ok(self.inner.store.thread_get(thread.id)?.unwrap_or(thread))
    }

    /// What the agent reads first when it can't continue its own conversation. `ending` says where it is now.
    pub(crate) async fn sandbox_handoff(&self, thread_id: ThreadId, ending: &str) -> Result<String> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let mut note = self.handoff_note(&thread).await?;
        // It ends with the checkout on this machine, which a sandbox thread doesn't have.
        if let Some(checkout) = note.rfind("\n## Checkout on ") {
            note.truncate(checkout);
        }
        note.push_str(ending);
        Ok(note)
    }

    /// In a box: the thread was restored. Its agent resumes `session_id`, or starts again with `note` before its first
    /// message.
    pub(crate) fn sandbox_continue(&self, thread_id: ThreadId, session_id: Option<String>, note: &str) -> Result<()> {
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if session_id.is_none() {
            self.inner.store.meta_set(&note_key(thread_id), note)?;
        }
        thread.provider_session_id = session_id;
        self.update_thread(thread).map(drop)
    }

    /// In a box: the agent reads `note` before the thread's first message.
    /// In a sandbox: skills arrived. A session that started before takes them in at its next turn.
    pub(crate) fn skills_arrived(&self) {
        self.inner.skills_arrived.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// Add to what the agent is told before its next message. The same note twice is told once.
    pub(crate) fn sandbox_tell(&self, thread_id: ThreadId, note: &str) -> Result<()> {
        let notes = match self.sandbox_note(thread_id) {
            Some(before) if before.contains(note) => return Ok(()),
            Some(before) => format!("{before}\n\n{note}"),
            None => note.to_string(),
        };
        self.inner.store.meta_set(&note_key(thread_id), &notes)
    }

    /// The note that waits for the thread's next message.
    pub(super) fn sandbox_note(&self, thread_id: ThreadId) -> Option<String> {
        self.inner.store.meta_get(&note_key(thread_id)).ok().flatten().filter(|note| !note.is_empty())
    }

    pub(super) fn sandbox_note_sent(&self, thread_id: ThreadId) {
        if let Err(error) = self.inner.store.meta_set(&note_key(thread_id), "") {
            tracing::warn!(%thread_id, %error, "could not note that the agent has its hand-off note");
        }
    }
}
