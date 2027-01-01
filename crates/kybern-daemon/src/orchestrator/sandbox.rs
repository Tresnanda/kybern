//! What the orchestrator does differently for a thread that runs in a sandbox (`crate::sandbox`): nothing runs here,
//! its messages wait in the ordinary queue until its box has them, and its events come from the box.

use anyhow::Result;
use kybern_store::{BoxEventOutcome, BoxEventWrite, BoxThreadRow, JoinRefusal, SandboxBoxRow};

use super::delegation::TurnOutcome;
use super::*;
use crate::sandbox::life::Event;
use crate::sandbox::sign_in::at_service;
use crate::sandbox::{names, systems};

/// A checked event of a box, on its way into the home thread.
pub struct BoxEvent {
    pub box_id: Uuid,
    pub thread_id: ThreadId,
    pub box_seq: EventSeq,
    pub turn_id: Option<TurnId>,
    pub at: chrono::DateTime<Utc>,
    pub payload: Option<EventPayload>,
    /// The thread's status changed in the box.
    pub status: Option<ThreadStatus>,
    pub usage: Option<TurnUsageRow>,
}

/// A refusal in words a person can act on, for threads in a sandbox.
#[derive(Debug)]
pub struct SandboxRefusal(pub Problem);

impl std::fmt::Display for SandboxRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0.detail.as_deref().or(self.0.title.as_deref()).unwrap_or("not possible in a sandbox"))
    }
}

impl std::error::Error for SandboxRefusal {}

fn box_unavailable(refusal: JoinRefusal) -> Problem {
    let (detail, title, hint) = match refusal {
        JoinRefusal::Going => {
            ("the box is being deleted or is gone", "This sandbox is being deleted", "Choose another one, or start a new sandbox.")
        }
        JoinRefusal::OtherProject => (
            "the box belongs to another project or service",
            "This sandbox belongs to another project",
            "Start a new sandbox, because threads share one only within a project.",
        ),
        JoinRefusal::ElsewhereAlready | JoinRefusal::FolderTaken => {
            ("the thread has a box already", "This thread can't move to that sandbox", "Start a new sandbox instead.")
        }
    };
    Problem::new(ProblemKind::Conflict, detail).with_subject(sandbox_subjects::BOX_UNAVAILABLE).with_copy(title, hint)
}

impl Orchestrator {
    pub(crate) fn runs_in_sandbox(&self, thread_id: ThreadId) -> Result<bool> {
        Ok(self.inner.store.thread_get(thread_id)?.is_some_and(|thread| thread.sandbox.is_some()))
    }

    pub fn sandboxes(&self) -> &Arc<crate::sandbox::Sandboxes> {
        &self.inner.sandboxes
    }

    pub(crate) fn settings(&self) -> &SettingsStore {
        &self.inner.settings
    }

    /// Whether `service` can have sandboxes now.
    fn sandbox_admit_service(&self, service: &str) -> Result<()> {
        if !self.inner.settings.get().sandboxes.enabled {
            return Err(SandboxRefusal(crate::sandbox::off()).into());
        }
        match self.inner.sandboxes.service(service) {
            Ok(_) => Ok(()),
            Err(error) => Err(SandboxRefusal(error.problem(crate::sandbox::services::name(service))).into()),
        }
    }

    /// Whether `project` has something to work on in a sandbox.
    fn sandbox_admit_project(&self, project: &Project) -> Result<()> {
        let refuse =
            |detail: &str, title: &str, hint: &str| Err(SandboxRefusal(crate::sandbox::unsupported(detail).with_copy(title, hint)).into());
        if project.kind == ProjectKind::Group {
            if group_git::snapshot_members(project).iter().all(|member| member.missing) {
                return refuse(
                    "no repository of the group is there",
                    "None of this project's repositories are on this computer",
                    "Put them back or add others in the project's settings, then try again.",
                );
            }
        } else if !project.is_git && !project_path_is_git(&project.path) {
            return refuse(
                "the project is not a git repository",
                "A sandbox needs a git repository",
                "Run git init in the project's folder, or use a thread on a computer.",
            );
        }
        Ok(())
    }

    /// Whether a sandbox may be made for a project before a thread needs it.
    pub(crate) fn sandbox_admit_ahead(&self, service: &str, project: &Project) -> Result<()> {
        self.sandbox_admit_service(service)?;
        self.sandbox_admit_project(project)
    }

    /// Whether a thread may be created in a sandbox, before anything is made.
    pub(super) fn sandbox_admit(&self, params: &methods::ThreadsCreateParams, project: &Project) -> Result<()> {
        let Some(request) = &params.sandbox else { return Ok(()) };
        let refuse = |problem: Problem| Err(SandboxRefusal(problem).into());
        let unsupported =
            |detail: &str, title: &str, hint: &str| Err(SandboxRefusal(crate::sandbox::unsupported(detail).with_copy(title, hint)).into());
        self.sandbox_admit_service(&request.service)?;
        if params.project_id.is_none() {
            return unsupported(
                "a sandbox works on a project",
                "A sandbox needs a project",
                "Choose a project for this thread, or start it on a computer.",
            );
        }
        self.sandbox_admit_project(project)?;
        if params.use_worktree == Some(true) {
            return unsupported(
                "a sandbox has a checkout of its own, so it takes no worktree",
                "A sandbox already has its own copy",
                "Start the thread again without a worktree.",
            );
        }
        if let Some(id) = request.box_id {
            if request.sign_in.is_some() {
                return unsupported(
                    "a sign-in is chosen for a new sandbox, not for one that exists",
                    "This sandbox already has its sign-in",
                    "Join it without choosing one, or start a new sandbox.",
                );
            }
            let row = self.inner.store.sandbox_box(id)?;
            let Some(row) = row.filter(|row| row.closing_at.is_none() && row.deleted_at.is_none()) else {
                return refuse(box_unavailable(JoinRefusal::Going));
            };
            if row.project_id != project.id || row.service != request.service {
                return refuse(box_unavailable(JoinRefusal::OtherProject));
            }
        }
        Ok(())
    }

    /// The size a new box is asked for with, when the service has it. Without one it is the service's usual one.
    pub(crate) async fn sandbox_size(&self, request: Option<&SandboxRequest>) -> Result<Option<SandboxSizeInfo>> {
        let Some((request, id)) = request.and_then(|request| Some((request, request.size.as_deref()?))) else { return Ok(None) };
        let refuse = |detail: String, title: &str, hint: String| {
            let problem = crate::sandbox::unsupported(detail).with_copy(title, hint);
            Err(SandboxRefusal(problem).into())
        };
        if request.box_id.is_some() {
            return refuse(
                "a size is for a new sandbox, not for one that exists".into(),
                "This sandbox already has a size",
                "Leave the size out, or start a new sandbox.".into(),
            );
        }
        let sizes = self.inner.sandboxes.sizes(&request.service).await.map_err(SandboxRefusal)?;
        match sizes.iter().find(|size| size.id == id) {
            Some(size) => Ok(Some(size.clone())),
            None => {
                let known = sizes.iter().map(|size| size.id.as_str()).collect::<Vec<_>>().join(", ");
                refuse(
                    format!("the service has no size {id:?}; it has {known}"),
                    "This sandbox size doesn't exist",
                    "Choose one of the sizes that are offered.".into(),
                )
            }
        }
    }

    /// Whether a box can be made with the system that was asked for, before anything is. `size`: from [`Self::sandbox_size`].
    pub(crate) fn sandbox_system(&self, request: Option<&SandboxRequest>, size: Option<&SandboxSizeInfo>) -> Result<()> {
        let Some(request) = request.filter(|request| request.system.is_some()) else { return Ok(()) };
        let name = crate::sandbox::services::name(&request.service);
        let service = self.inner.sandboxes.service(&request.service).map_err(|error| SandboxRefusal(error.problem(name)))?;
        crate::sandbox::systems::refusal(service.name(), service.capabilities().systems, request, size)
            .map_err(|problem| SandboxRefusal(problem).into())
    }

    /// Place a new thread in the box it asked for, or in one that is still to be created. The box works on it from here.
    pub(super) fn sandbox_attach(
        &self,
        thread: &mut Thread,
        project: &Project,
        request: &SandboxRequest,
        base_branch: Option<String>,
    ) -> Result<()> {
        self.sandbox_attach_with(thread, project, request, |_| {}, |place| place.data["base_branch"] = base_branch.clone().into())
    }

    /// The same, with what else is known about a new box and about the thread's place.
    pub(super) fn sandbox_attach_with(
        &self,
        thread: &mut Thread,
        project: &Project,
        request: &SandboxRequest,
        new_box: impl FnOnce(&mut SandboxBoxRow),
        note: impl Fn(&mut BoxThreadRow),
    ) -> Result<()> {
        let now = thread.created_at;
        let store = &self.inner.store;
        let place = |box_id: Uuid, checkout: String| {
            let mut place = BoxThreadRow::new(box_id, thread.id, checkout, Some(format!("kybern/{}", thread.id)), now);
            note(&mut place);
            place
        };
        let agent = thread.provider.kind;
        let (box_id, state, size, name, sign_in, system) = match request.box_id {
            Some(id) => {
                let row = store.sandbox_box(id)?.ok_or_else(|| SandboxRefusal(box_unavailable(JoinRefusal::Going)))?;
                let project_dir = crate::sandbox::box_project_dir(&row).unwrap_or_else(|| crate::sandbox::project_dir(project));
                // Like the thread a box is made for, the first one of a box made ahead works where everything is set up.
                let first = crate::sandbox::ahead::is_ahead(&row) && !store.sandbox_box_was_used(id)?;
                let joined = match first {
                    true => store.sandbox_box_join(&place(id, project_dir.clone()))?,
                    false => Err(JoinRefusal::FolderTaken),
                };
                let joined = match joined {
                    // Another one was faster.
                    Err(JoinRefusal::FolderTaken) => {
                        store.sandbox_box_join(&place(id, crate::sandbox::joined_checkout(thread.id, &project_dir)))?
                    }
                    joined => joined,
                };
                joined.map_err(|refusal| SandboxRefusal(box_unavailable(refusal)))?;
                let (sign_in, system) = (at_service::chosen(&row, agent), systems::of(&row));
                (id, row.state, row.size, row.name, sign_in, system)
            }
            None => {
                let _naming = self.inner.sandboxes.naming();
                let mut row = SandboxBoxRow::new(&request.service, project.id, names::for_new(store, &project.name)?, now);
                row.size = request.size.clone();
                systems::set(&mut row, request.system);
                if let Some(from) = request.sign_in {
                    at_service::choose(&mut row, agent, from);
                }
                let project_dir = crate::sandbox::project_dir(project);
                row.data["project_dir"] = project_dir.clone().into();
                new_box(&mut row);
                // The thread a box is made for works in the project's folder itself, where everything is set up.
                store.sandbox_box_insert(&row, &place(row.id, project_dir))?;
                (row.id, row.state, row.size, row.name, request.sign_in, request.system.unwrap_or_default())
            }
        };
        let step = match state {
            SandboxBoxState::Asleep => SandboxStep::Waking,
            SandboxBoxState::Awake => SandboxStep::Connecting,
            SandboxBoxState::Starting | SandboxBoxState::Gone => SandboxStep::CreatingBox,
        };
        let sandbox = ThreadSandbox {
            box_id: Some(box_id),
            name: names::shown(&name),
            size,
            system: system.unusual(),
            state,
            step: Some(step),
            sign_in,
            ..ThreadSandbox::starting(&request.service, now)
        };
        thread.sandbox = Some(Box::new(sandbox));
        Ok(())
    }

    /// The thread is known to clients: get its box.
    pub(super) fn sandbox_start(&self, thread: &Thread) {
        if let Some(box_id) = thread.sandbox.as_ref().and_then(|sandbox| sandbox.box_id) {
            self.inner.sandboxes.add(box_id, thread.id, true);
            crate::sandbox::ahead::changed(self, box_id);
        }
    }

    /// Change a sandbox thread's row and publish it. `change` returns false to leave it as it is.
    pub(crate) fn update_sandbox(&self, thread_id: ThreadId, change: impl FnOnce(&mut Thread) -> bool) -> Result<Option<Thread>> {
        let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
        let Some(mut thread) = self.inner.store.thread_get(thread_id)? else { return Ok(None) };
        if thread.sandbox.is_none() || !change(&mut thread) {
            return Ok(Some(thread));
        }
        self.inner.store.thread_set_sandbox(thread_id, thread.sandbox.as_deref())?;
        let thread = self.write_thread_update(thread, true)?;
        self.sandbox_agents_changed(&thread);
        Ok(Some(thread))
    }

    /// Take a message for a sandbox thread: it waits in the queue, and the box is told or woken.
    pub(super) fn sandbox_send(
        &self,
        thread: &Thread,
        message_id: MessageId,
        mut message: UserMessage,
        retryable: bool,
    ) -> Result<(TurnId, MessageId, Admission)> {
        self.sandbox_revive(thread.id)?;
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        self.resolve_attachments(&mut message);
        if retryable && let Some((owner, turn_id, stored)) = self.inner.store.turn_started_receipt(message_id)? {
            anyhow::ensure!(
                owner == thread.id && stored == self.stored_shape(&message)?,
                "message_id already belongs to a different thread or message"
            );
            return Ok((turn_id, message_id, Admission::Replayed));
        }
        let waiting = self.inner.store.queue_receipt(message_id)?.is_some();
        if !waiting && matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            return Err(ThreadBusy.into());
        }
        if thread.title == DEFAULT_TITLE {
            let title = title_from_message(&message);
            self.update_sandbox(thread.id, |thread| {
                thread.title = title;
                true
            })?;
        }
        if thread.older_at.is_some() {
            self.inner.store.thread_set_older(thread.id, None)?;
        }
        self.enqueue_admitted(methods::QueuedMessage { id: message_id, thread_id: thread.id, message })?;
        Ok((Uuid::nil(), message_id, Admission::Queued))
    }

    /// Store one event of a box and publish it, in the order of the box.
    pub(crate) fn store_box_event(&self, event: BoxEvent) -> Result<BoxEventOutcome> {
        let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
        let current = self.inner.store.thread_get(event.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let mut payload = event.payload;
        let mut thread = None;
        // The box doesn't know the questions that this machine asks for its agent.
        let status = match event.status {
            Some(ThreadStatus::Running) if self.waits_for_home_card(event.thread_id)? => Some(ThreadStatus::AwaitingApproval),
            status => status,
        };
        if let Some(status) = status.filter(|status| *status != current.status && current.status != ThreadStatus::Archived) {
            let mut next = current.clone();
            next.status = status;
            next.updated_at = event.at;
            crate::sandbox::working_or_idle(&mut next);
            payload = Some(EventPayload::ThreadUpdated { thread: next.clone() });
            thread = Some(next);
        }
        let task_order = payload.as_ref().and_then(|payload| self.task_event_guard(event.thread_id, payload));
        let starts = matches!(payload, Some(EventPayload::TurnStarted { .. }));
        let waited = match &payload {
            Some(EventPayload::MessageQueued { message }) => Some(message.id),
            Some(EventPayload::MessageSteered { message_id, .. }) => Some(*message_id),
            _ => None,
        };
        let waited = waited.filter(|id| self.inner.store.queue_is_pending(*id).unwrap_or(false));
        let write = BoxEventWrite {
            box_id: event.box_id,
            box_seq: event.box_seq,
            thread_id: event.thread_id,
            turn_id: event.turn_id,
            at: event.at,
            payload,
            thread,
            usage: event.usage,
        };
        let outcome = self.inner.store.box_event_store(write, |stored| {
            let _ = self.inner.events.send(stored.clone());
        })?;
        // A box that lost its last moments answers a message again, whose turn began here before. That is new work too.
        if starts && matches!(outcome, BoxEventOutcome::Refused(_)) {
            self.inner.sandboxes.tell(event.box_id, Event::TurnStarted(event.thread_id));
        }
        // What follows from an event may change threads itself.
        drop(_updates);
        if status.is_some_and(|status| !matches!(status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)) {
            self.inner.sandboxes.tell(event.box_id, Event::Rests(event.thread_id));
            self.sandbox_desk_close(event.thread_id);
        }
        if let (BoxEventOutcome::Skipped, Some(id)) = (&outcome, waited) {
            // It is in the queue here already, and now there too: the agent didn't take it into its turn after all.
            self.messaging_steer_reverted(event.thread_id, event.turn_id.unwrap_or_default(), id);
        }
        if let BoxEventOutcome::Stored(stored) = &outcome {
            self.after_emit(stored, task_order);
            let turn_id = stored.turn_id.unwrap_or_default();
            let ended = match &stored.payload {
                // The agent goes on by itself, with new work to save.
                EventPayload::TurnResumed => {
                    self.inner.sandboxes.tell(event.box_id, Event::TurnStarted(event.thread_id));
                    self.delegation_resumed(event.thread_id);
                    None
                }
                EventPayload::TurnStarted { message_id, .. } => {
                    self.inner.sandboxes.tell(event.box_id, Event::TurnStarted(event.thread_id));
                    // The box had it already when the start seemed to fail.
                    self.sandbox_goes_on(event.thread_id);
                    self.messaging_turn_started(event.thread_id, turn_id, *message_id);
                    None
                }
                EventPayload::MessageSteered { message_id, .. } => {
                    self.messaging_steered(event.thread_id, turn_id, *message_id);
                    // For the clients, which show the queue.
                    let left = EventPayload::MessageRemoved { message_id: *message_id };
                    if waited.is_some()
                        && let Err(error) = self.emit(event.thread_id, None, left)
                    {
                        tracing::warn!(thread_id = %event.thread_id, %error, "could not say that a message left the queue");
                    }
                    None
                }
                EventPayload::MessageRemoved { message_id } => {
                    self.messaging_queue_removed(event.thread_id, *message_id);
                    None
                }
                EventPayload::TurnCompleted { stop_reason, terminal_message_id, .. } => {
                    Some(TurnOutcome::Completed { stop_reason: *stop_reason, terminal_message_id: *terminal_message_id })
                }
                EventPayload::TurnFailed { error, problem, .. } => {
                    if let Some(problem) = problem {
                        self.sandbox_agent_signed_out(event.thread_id, problem);
                    }
                    Some(TurnOutcome::Failed(error.clone()))
                }
                _ => None,
            };
            if let Some(outcome) = ended {
                self.sandbox_desk_close(event.thread_id);
                self.inner.sandboxes.tell(event.box_id, Event::TurnEnded(event.thread_id));
                self.delegation_turn_finished(event.thread_id, turn_id, outcome);
            }
            if matches!(stored.payload, EventPayload::TurnCompleted { .. }) {
                self.maybe_generate_title(&current);
                let (this, thread) = (self.clone(), current.clone());
                tokio::spawn(async move { this.link_sandbox_pull_requests(&thread, turn_id, "gh").await });
            }
        }
        Ok(outcome)
    }

    /// The home machine's words for the thread that the box could not say itself.
    pub(crate) fn sandbox_notice(&self, thread_id: ThreadId, text: String, problem: Option<Problem>) {
        self.sandbox_notice_level(thread_id, NoticeLevel::Warning, text, problem);
    }

    /// What went with a sandbox that vanished. `lost` tells a client which one says it while the thread shows the same.
    pub(crate) fn sandbox_lost_notice(&self, thread_id: ThreadId, text: String, problem: Problem, lost: &SandboxLost) {
        let data = serde_json::json!({ "kind": SANDBOX_NOTICE_KIND, "lost": lost });
        self.sandbox_notice_with(thread_id, NoticeLevel::Warning, text, data, Some(problem));
    }

    pub(crate) fn sandbox_notice_level(&self, thread_id: ThreadId, level: NoticeLevel, text: String, problem: Option<Problem>) {
        self.sandbox_notice_with(thread_id, level, text, serde_json::json!({ "kind": SANDBOX_NOTICE_KIND }), problem);
    }

    fn sandbox_notice_with(
        &self,
        thread_id: ThreadId,
        level: NoticeLevel,
        text: String,
        data: serde_json::Value,
        problem: Option<Problem>,
    ) {
        let notice = EventPayload::ProviderNotice { level, text, data: Some(data), problem };
        if let Err(error) = self.emit(thread_id, None, notice) {
            tracing::warn!(%thread_id, %error, "could not add a notice to a sandbox thread");
        }
    }

    /// The box came back without its last events, and with them perhaps the turn that ran: nobody would end that one.
    pub(crate) fn sandbox_lost_events(&self, thread_id: ThreadId) -> Result<()> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if thread.status == ThreadStatus::Idle {
            let events = self.inner.store.events_for_thread(thread_id)?;
            let started = events.iter().rev().find(|event| matches!(event.payload, EventPayload::TurnStarted { .. }));
            let ended = |turn| {
                events.iter().rev().any(|event| {
                    event.turn_id == Some(turn)
                        && matches!(event.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. })
                })
            };
            if let Some(turn) = started.and_then(|event| event.turn_id).filter(|turn| !ended(*turn)) {
                let interrupted = EventPayload::TurnCompleted {
                    stop_reason: StopReason::Interrupted,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    terminal_message_id: None,
                    turn_usage: None,
                };
                self.emit(thread_id, Some(turn), interrupted)?;
                self.inner.sandboxes.tell_box_of(thread_id, Event::TurnEnded(thread_id));
            }
        }
        let text = "The sandbox stopped without warning. What the agent did in its last moments may be missing there.";
        self.sandbox_notice(thread_id, text.into(), None);
        Ok(())
    }

    /// What a sandbox thread's next message runs on. The harness and its account are fixed.
    pub(super) fn sandbox_target(thread: &Thread) -> methods::ThreadTargetState {
        methods::ThreadTargetState {
            target: SessionTarget { provider: thread.provider.clone(), model: thread.model.clone(), effort: thread.effort.clone() },
            native_session_id: None,
            account_override: false,
            effective_permission_mode: thread.permission_mode,
            pending_permission_mode: None,
            quota_limited: false,
            account_unavailable: false,
            suggested_account: None,
            waiting_until: None,
            waiting_account: None,
        }
    }

    /// `threads.target.set` for a sandbox thread: the choice is stored here, and the box gets it with the next message.
    pub(super) fn set_sandbox_target(&self, thread: &Thread, target: SessionTarget) -> Result<()> {
        if target.provider.kind != thread.provider.kind || target.provider.instance != thread.provider.instance {
            return Err(SandboxRefusal(
                crate::sandbox::unsupported("a sandbox keeps the harness and account it started with")
                    .with_copy("This sandbox keeps its agent", "Start a new thread to use another agent or account."),
            )
            .into());
        }
        let chosen = self.admitted_selection(thread)?;
        let after = self.update_sandbox(thread.id, |thread| {
            thread.model = target.model.filter(|model| !model.is_empty());
            thread.effort = target.effort.filter(|effort| !effort.is_empty());
            true
        })?;
        self.keep_sandbox_choice(chosen, thread, after)?;
        self.inner.sandboxes.choice_changed(thread.id);
        Ok(())
    }

    /// Another effort was chosen while the row shows a model the box reported: the model's choice stays.
    fn keep_sandbox_choice(&self, chosen: Option<SessionTarget>, before: &Thread, after: Option<Thread>) -> Result<()> {
        let (Some(chosen), Some(after)) = (chosen, after) else { return Ok(()) };
        // One the picker lists by its exact name was picked as such.
        let listed = self.models_here(after.project_id, after.provider.kind).iter().any(|model| Some(&model.id) == after.model.as_ref());
        if before.model != after.model || listed {
            return Ok(());
        }
        self.record_admitted(&after, &SessionTarget { effort: after.effort.clone(), ..chosen })
    }

    /// The copy of a message for an agent in a sandbox: what it names on this machine is written out, under the rules of
    /// [`Self::provider_message`]. The box does the rest itself.
    pub(crate) fn message_for_sandbox(&self, message: &UserMessage) -> Option<UserMessage> {
        let items = self.expand_items(message, true);
        let about = |part: &ContentPart| match part {
            ContentPart::ThreadReference { title, .. } => {
                Some(format!("[the Kybern thread \"{title}\", which can't be read from this sandbox]"))
            }
            ContentPart::Mention { path, .. } if path == crate::computer::MENTION_PATH => Some(
                "[@Computer] The user asked you to use apps on their computer, which an agent in a sandbox can't do. \
Tell them so; a thread on their own machine can."
                    .to_string(),
            ),
            _ => None,
        };
        let copy = items.as_ref().unwrap_or(message);
        if !copy.parts.iter().any(|part| about(part).is_some()) {
            return items;
        }
        let parts = copy.parts.iter().map(|part| about(part).map_or_else(|| part.clone(), |text| ContentPart::Text { text })).collect();
        Some(UserMessage { parts })
    }

    /// This machine's last catalog of an agent for the project. Nothing is probed here.
    fn models_here(&self, project_id: ProjectId, kind: ProviderKind) -> Vec<ProviderModel> {
        let statuses = self.inner.provider_catalogs.last_known(&project_id.to_string()).map(|(statuses, _)| statuses).unwrap_or_default();
        statuses.into_iter().find(|status| status.kind == kind).map(|status| status.models).unwrap_or_default()
    }

    /// The model a box is asked for: exactly the one that the choice stands for on this machine, where the person made
    /// it. The agent in the box can be of another version, with other models behind the same names and as its default.
    pub(crate) fn sandbox_model(&self, thread: &Thread) -> Result<Option<String>> {
        let chosen = self.admitted_selection(thread)?.map_or_else(|| thread.model.clone(), |selected| selected.model);
        // The others name exact models only, and choose their default by the sign-in they have.
        if !matches!(thread.provider.kind, ProviderKind::ClaudeCode | ProviderKind::Codex) {
            return Ok(chosen);
        }
        let models = self.models_here(thread.project_id, thread.provider.kind);
        let meant = match &chosen {
            Some(chosen) => models.into_iter().find(|model| &model.id == chosen),
            None => models.into_iter().find(|model| model.is_default),
        };
        Ok(match meant {
            // `default` is a name only Claude Code itself knows.
            Some(ProviderModel { resolved_id: Some(exact), .. }) => Some(exact),
            Some(model) if thread.provider.kind == ProviderKind::Codex => Some(model.id),
            _ => chosen,
        })
    }

    /// A session in the box says which model it runs. The thread shows that one when it isn't what was chosen, and the
    /// choice is kept: it is what the next session is asked for.
    pub(crate) fn sandbox_runs_model(&self, thread: &Thread, runs: String) -> Result<()> {
        let base = |model: &str| model.split('[').next().unwrap_or_default().to_string();
        let chosen = self.admitted_selection(thread)?.map_or_else(|| thread.model.clone(), |selected| selected.model);
        let as_meant = self.sandbox_model(thread)?.is_some_and(|meant| base(&meant) == base(&runs));
        let shown = if as_meant { chosen.clone() } else { Some(runs) };
        if shown == thread.model {
            return Ok(());
        }
        let after = self.update_sandbox(thread.id, |thread| {
            thread.model = shown;
            true
        })?;
        match after {
            Some(after) if !as_meant => {
                let chosen = SessionTarget { provider: after.provider.clone(), model: chosen, effort: after.effort.clone() };
                self.record_admitted(&after, &chosen)
            }
            _ => Ok(()),
        }
    }

    /// The part of `threads.update` that a box follows. The rest is the home machine's own.
    pub(super) fn choose_in_sandbox(&self, params: &mut methods::ThreadsUpdateParams) -> Result<()> {
        let (model, effort, mode) = (params.model.take(), params.effort.take(), params.permission_mode.take());
        if model.is_none() && effort.is_none() && mode.is_none() {
            return Ok(());
        }
        let before = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let chosen = self.admitted_selection(&before)?;
        let after = self.update_sandbox(params.thread_id, |thread| {
            if let Some(model) = model {
                thread.model = (!model.is_empty()).then_some(model);
            }
            if let Some(effort) = effort {
                thread.effort = (!effort.is_empty()).then_some(effort);
            }
            thread.permission_mode = mode.unwrap_or(thread.permission_mode);
            true
        })?;
        self.keep_sandbox_choice(chosen, &before, after)?;
        self.inner.sandboxes.choice_changed(params.thread_id);
        Ok(())
    }

    /// In a box: the folder a thread works in, which its home machine chose.
    pub(crate) fn set_box_folder(&self, thread_id: ThreadId, folder: &str) -> Result<()> {
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        thread.cwd = folder.to_string();
        self.update_thread(thread).map(drop)
    }

    /// Whether a project can go: only its threads' work can say what a box of it holds.
    pub(super) fn no_sandboxes_left(&self, project_id: ProjectId) -> Result<()> {
        let mut titles = Vec::new();
        // One thread of each, to delete it from.
        let mut threads = Vec::new();
        let mut boxes = 0;
        // One that was made ahead of time, and no thread is in it.
        let mut ahead = None;
        for row in self.inner.store.sandbox_boxes()?.iter().filter(|row| row.project_id == project_id) {
            let places = self.inner.store.sandbox_box_threads(row.id)?;
            let before = titles.len();
            for place in &places {
                titles.extend(self.inner.store.thread_get(place.thread_id)?.map(|thread| {
                    let title = thread.title.trim();
                    format!("“{}”", if title.is_empty() { "Untitled" } else { title })
                }));
            }
            threads.extend(places.first().map(|place| place.thread_id));
            // One that no thread has and that was never asked for costs nothing (`crate::sandbox::left`).
            let there = titles.len() > before || row.service_box_id.is_some();
            boxes += usize::from(there);
            if there && places.is_empty() && row.closing_at.is_none() && crate::sandbox::ahead::is_ahead(row) {
                ahead = names::shown(&row.name);
            }
        }
        if boxes == 0 {
            return Ok(());
        }
        let detail = format!("the project has {boxes} sandboxes");
        let mut problem = Problem::new(ProblemKind::Conflict, detail).with_subject(sandbox_subjects::PROJECT_HAS_BOXES);
        if !threads.is_empty() {
            let button = if boxes == 1 { "Delete sandbox…" } else { "Show sandboxes" };
            let params = serde_json::json!({ "threads": threads });
            problem = problem.with_action(ProblemAction::new(SANDBOX_DELETE_ACTION, button).with_params(params));
        }
        let title =
            if boxes == 1 { "This project still has a sandbox".to_string() } else { format!("This project still has {boxes} sandboxes") };
        let hint = match titles.first() {
            None if boxes == 1
                && let Some(name) = ahead =>
            {
                format!("Delete the sandbox {name} first.")
            }
            None if ahead.is_some() => "Delete them first.".to_string(),
            // Without a thread, only its deletion is still on the way.
            None => "Kybern is deleting it. Try again in a few minutes.".to_string(),
            Some(thread) if boxes == 1 => format!("Delete the sandbox of {thread} first."),
            Some(_) => "Delete them first.".to_string(),
        };
        Err(SandboxRefusal(problem.with_copy(title, hint)).into())
    }

    /// Its work is saved, then its place in the box goes, and with the last thread the box (`crate::sandbox::keep`).
    pub(super) fn sandbox_archived(&self, thread: &Thread) {
        // A project's question can be asked on a thread outside any sandbox: the topmost one its agents work for.
        if let Err(error) = self.sandbox_cards_drop(thread.id, "The thread was archived.") {
            tracing::warn!(thread_id = %thread.id, %error, "could not close the questions of an archived thread");
        }
        if thread.sandbox.is_some() {
            self.sandbox_rests(thread.id);
            // The box forgets the sign-in of an agent that no other thread there uses.
            self.inner.sandboxes.sign_ins_changed();
            self.inner.sandboxes.tell_box_of(thread.id, Event::Archived(thread.id));
        }
    }
}
