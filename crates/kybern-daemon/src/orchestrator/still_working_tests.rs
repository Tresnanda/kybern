// When a delegated agent is finished (`still_working.rs`). Included into `orchestrator::tests` after
// `delegation_tests.rs`, whose scripted driver and `Delegating` fixture it uses.

/// Long enough that no test ever waits for it.
const NEVER: Duration = Duration::from_secs(24 * 3600);

impl ScriptedChild {
    async fn starts(&self, title: &str, kind: RuntimeTaskKind) {
        let task = DriverRuntimeTask {
            id: title.into(),
            kind,
            status: RuntimeTaskStatus::Running,
            title: title.into(),
            detail: None,
            provider_type: None,
            parent_id: None,
            tool_call_id: None,
            provider_thread_id: None,
            model: None,
            effort: None,
            backgrounded: true,
            last_tool_name: None,
            usage: None,
            turn_usage: None,
            stats: Default::default(),
            capabilities: Default::default(),
        };
        self.tx.send(DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
    }

    async fn ends(&self, title: &str) {
        let done = DriverRuntimeTaskUpdate::status(title, RuntimeTaskStatus::Completed);
        self.tx.send(DriverEvent::RuntimeTaskCompleted(done)).await.unwrap();
    }
}

impl Delegating {
    /// Delegate `task` to an agent of this harness; the parent rests, so results wait in its queue.
    async fn one(&self, task: &str, provider: &str) -> (Thread, ScriptedChild) {
        let started = self.delegate(json!({ "task": task, "provider": provider })).await;
        self.end_parent_turn().await;
        (self.delegation(&started["task_id"]), self.agent(task).await)
    }

    fn info(&self, child: &Thread) -> DelegationInfo {
        self.fixture.store.thread_get(child.id).unwrap().unwrap().delegation.unwrap()
    }

    /// Until the agent's turn ended and it was found to wait for exactly this.
    async fn waits_for(&self, child: &Thread, what: &[&str]) {
        eventually(|| async {
            let thread = self.fixture.store.thread_get(child.id).unwrap().unwrap();
            (thread.status == ThreadStatus::Idle && self.fixture.orchestrator.waits_for(&thread) == what).then_some(())
        })
        .await;
        assert_eq!(self.info(child).status, DelegationStatus::Running);
        assert!(self.queued_results().is_empty(), "the parent hears nothing yet");
    }

    async fn result(&self, child: &Thread) -> AgentResultItem {
        eventually(|| async { self.queued_results().into_iter().flatten().find(|item| item.thread_id == child.id) }).await
    }
}

#[tokio::test]
async fn an_agent_that_waits_for_its_background_command_is_not_finished() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_hold_times(NEVER, NEVER);
    let (child, agent) = t.one("Run the tests", "claude-code").await;
    agent.starts("cargo test", RuntimeTaskKind::Process).await;
    agent.finish("The tests run in the background. I'll wait for them.").await;
    t.waits_for(&child, &["cargo test"]).await;

    // Claude Code wakes it when the command ends.
    agent.ends("cargo test").await;
    agent.finish("All 40 tests pass.").await;
    let item = t.result(&child).await;
    assert_eq!((item.status, item.result.as_deref()), (DelegationStatus::Completed, Some("All 40 tests pass.")));
    assert_eq!(t.queued_results().len(), 1);
}

#[tokio::test]
async fn an_agent_that_is_not_woken_after_all_is_finished_with_what_it_said() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_hold_times(Duration::ZERO, NEVER);
    let (child, agent) = t.one("Run the tests", "claude-code").await;
    agent.starts("watch the log", RuntimeTaskKind::Monitor).await;
    agent.finish("Done. I still watch the log.").await;
    t.waits_for(&child, &["watch the log"]).await;
    agent.ends("watch the log").await;
    let item = t.result(&child).await;
    assert_eq!((item.status, item.result.as_deref()), (DelegationStatus::Completed, Some("Done. I still watch the log.")));
}

#[tokio::test]
async fn a_server_that_never_ends_does_not_keep_an_agent_working() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_hold_times(NEVER, NEVER);
    let (child, agent) = t.one("Start the app", "claude-code").await;
    agent.starts("npm run dev", RuntimeTaskKind::Process).await;
    agent.finish("The app runs on port 3000.").await;
    t.waits_for(&child, &["npm run dev"]).await;

    // What the look at its processes finds (`only_servers`).
    t.fixture.orchestrator.leave_processes_running(child.id).await;
    let item = t.result(&child).await;
    assert_eq!(item.status, DelegationStatus::Completed);
    let result = item.result.unwrap();
    assert!(result.starts_with("The app runs on port 3000.") && result.contains("left running in the background: \"npm run dev\""), "{result}");

    // The server ends one day and the agent says so. That is no result.
    agent.ends("npm run dev").await;
    agent.finish("The dev server stopped.").await;
    eventually(|| async {
        let said = |event: ThreadEvent| matches!(event.payload, EventPayload::TurnCompleted { .. });
        (t.fixture.store.events_for_thread(child.id).unwrap().into_iter().filter(|event| said(event.clone())).count() == 2).then_some(())
    })
    .await;
    assert_eq!(t.info(&child).status, DelegationStatus::Completed);
}

#[tokio::test]
async fn work_that_takes_too_long_is_reported_and_its_end_as_well() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_hold_times(NEVER, Duration::ZERO);
    let (child, agent) = t.one("Train it", "claude-code").await;
    agent.starts("train.py", RuntimeTaskKind::Process).await;
    agent.finish("Training runs.").await;
    let first = t.result(&child).await.result.unwrap();
    assert!(first.contains("may not be the end") && first.contains("\"train.py\""), "{first}");

    agent.ends("train.py").await;
    agent.finish("Accuracy is 93%.").await;
    // The parent has not read the first one, so it gets both in one.
    let both = eventually(|| async { t.result(&child).await.result.filter(|result| result.contains("93%")) }).await;
    assert!(both.starts_with("Training runs."), "{both}");
}

#[tokio::test]
async fn an_agent_whose_background_work_is_cut_off_was_interrupted() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_hold_times(Duration::ZERO, NEVER);
    let (child, agent) = t.one("Run the tests", "claude-code").await;
    agent.starts("cargo test", RuntimeTaskKind::Process).await;
    agent.finish("I'll wait for the tests.").await;
    t.waits_for(&child, &["cargo test"]).await;
    agent.tx.send(DriverEvent::Exited { code: Some(1), error: None }).await.unwrap();
    let item = t.result(&child).await;
    assert_eq!((item.status, item.result.as_deref()), (DelegationStatus::Interrupted, Some("I'll wait for the tests.")));
    assert!(item.error.unwrap().contains("background work was cut off"));
}

#[tokio::test]
async fn a_harness_that_never_wakes_its_agent_is_finished_and_says_what_runs() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_hold_times(NEVER, NEVER);
    let started = t.delegate(json!({ "task": "Review it", "provider": "codex" })).await;
    t.end_parent_turn().await;
    let (child, agent) = (t.delegation(&started["task_id"]), t.agent("Review it").await);
    agent.starts("reviewer", RuntimeTaskKind::Agent).await;
    agent.finish("I started a reviewer.").await;
    let result = t.result(&child).await.result.unwrap();
    assert!(result.starts_with("I started a reviewer.") && result.contains("\"reviewer\"") && result.contains("isn't told"), "{result}");
}

/// An agent of the parent that delegated to one of its own and ended its turn.
async fn one_that_waits_for_its_own(t: &Delegating) -> (Thread, ScriptedChild, Thread, ScriptedChild) {
    let started = t.delegate(json!({ "task": "Lead the review" })).await;
    let (child, agent) = (t.delegation(&started["task_id"]), t.agent("Lead the review").await);
    let live = t.child_session(&child).await;
    let below = t.fixture.tool(&child, &live, "below", "kybern_agent_delegate", json!({ "task": "Read the parser" })).await.unwrap();
    let (grandchild, helper) = (t.delegation(&below["task_id"]), t.agent("Read the parser").await);
    t.end_parent_turn().await;
    agent.finish("I started a reader and wait for it.").await;
    let title = t.fixture.store.thread_get(grandchild.id).unwrap().unwrap().title;
    t.waits_for(&child, &[&title]).await;
    (child, agent, grandchild, helper)
}

#[tokio::test]
async fn an_agent_that_waits_for_its_own_agent_is_not_finished() {
    let t = Delegating::new().await;
    let (child, agent, _, helper) = one_that_waits_for_its_own(&t).await;
    helper.finish("The parser is fine.").await;
    eventually(|| async { (!t.fixture.store.queue_list(Some(child.id)).unwrap().is_empty()).then_some(()) }).await;
    assert_eq!(t.info(&child).status, DelegationStatus::Running, "the helper's result starts its next turn");
    t.fixture.orchestrator.drain_queues().await.unwrap();
    eventually(|| async { agent.transcript().await.contains("The parser is fine.").then_some(()) }).await;
    agent.finish("Reviewed: all fine.").await;
    let item = t.result(&child).await;
    assert_eq!((item.status, item.result.as_deref()), (DelegationStatus::Completed, Some("Reviewed: all fine.")));
}

#[tokio::test]
async fn after_a_restart_an_agent_still_waits_for_what_its_own_agent_did() {
    let t = Delegating::new().await;
    let (child, _, grandchild, _) = one_that_waits_for_its_own(&t).await;
    t.fixture.orchestrator.delegation_recover_after_restart().unwrap();
    assert_eq!(t.info(&grandchild).status, DelegationStatus::Interrupted);
    assert_eq!(t.info(&child).status, DelegationStatus::Running);
    eventually(|| async { (!t.fixture.store.queue_list(Some(child.id)).unwrap().is_empty()).then_some(()) }).await;
    assert!(t.queued_results().is_empty());
}

// ---- a message that waits when a turn ends ----

fn waiting(thread: ThreadId, text: &str) -> methods::QueuedMessage {
    methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread, message: UserMessage::text(text) }
}

#[tokio::test]
async fn the_parent_gets_what_an_agent_said_before_and_after_a_waiting_message() {
    let t = Delegating::new().await;
    let (child, agent) = t.one("Fix the bug", "claude-code").await;
    t.fixture.orchestrator.enqueue(waiting(child.id, "And write a test")).unwrap();
    agent.finish("Fixed in parser.rs.").await;
    let idle = || t.fixture.store.thread_get(child.id).unwrap().unwrap().status == ThreadStatus::Idle;
    eventually(|| async { idle().then_some(()) }).await;
    t.fixture.orchestrator.drain_queues().await.unwrap();
    eventually(|| async { agent.transcript().await.contains("And write a test").then_some(()) }).await;
    assert_eq!(t.info(&child).status, DelegationStatus::Running);
    assert!(t.queued_results().is_empty(), "no half result");
    agent.finish("The test is in parser_tests.rs.").await;

    let item = t.result(&child).await;
    let result = item.result.unwrap();
    let (first, second) = (result.find("Fixed in parser.rs.").unwrap(), result.find("The test is in parser_tests.rs.").unwrap());
    assert!(first < second, "{result}");
    assert_eq!(t.queued_results().iter().flatten().count(), 1);

    // The next report starts afresh.
    t.fixture.store.queue_list(Some(t.parent.id)).unwrap().into_iter().for_each(|queued| {
        t.fixture.orchestrator.remove_queued(t.parent.id, queued.id).unwrap();
    });
    t.fixture.orchestrator.send(child.id, UserMessage::text("Anything else?")).await.unwrap();
    eventually(|| async { agent.transcript().await.contains("Anything else?").then_some(()) }).await;
    agent.finish("No.").await;
    assert_eq!(t.result(&child).await.result.as_deref(), Some("No."));
}

#[tokio::test]
async fn an_agent_whose_waiting_message_is_taken_back_is_finished() {
    let t = Delegating::new().await;
    let (child, agent) = t.one("Fix the bug", "claude-code").await;
    let message = waiting(child.id, "And write a test");
    t.fixture.orchestrator.enqueue(message.clone()).unwrap();
    agent.finish("Fixed.").await;
    t.waits_for(&child, &[]).await;
    eventually(|| async { t.fixture.orchestrator.is_held(child.id).then_some(()) }).await;
    t.fixture.orchestrator.remove_queued(child.id, message.id).unwrap();
    assert_eq!(t.result(&child).await.result.as_deref(), Some("Fixed."));
}

#[tokio::test]
async fn a_second_report_does_not_replace_one_the_parent_has_not_read() {
    let t = Delegating::new().await;
    let (child, agent) = t.one("Fix the bug", "claude-code").await;
    agent.finish("Fixed.").await;
    t.result(&child).await;
    t.fixture.orchestrator.send(child.id, UserMessage::text("Go on")).await.unwrap();
    eventually(|| async { agent.transcript().await.contains("Go on").then_some(()) }).await;
    agent.finish("Went on.").await;
    let result = eventually(|| async { t.result(&child).await.result.filter(|result| result.contains("Went on.")) }).await;
    assert!(result.starts_with("Fixed."), "{result}");
    assert_eq!(t.queued_results().iter().flatten().count(), 1);
}
