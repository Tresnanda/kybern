//! Boxes that their service pauses while an agent works in them, and the cases that only look like it.

use super::*;

const PAUSED: &str = "Fake paused this sandbox";

impl World {
    /// A thread whose agent works, in a box that keeps its programs through a sleep.
    async fn at_work(&self) -> (ThreadId, Uuid) {
        self.keeps_memory();
        let id = self.thread("say one\nwait gate\nsay two").await;
        self.service.script.reached("gate").await;
        self.until("the turn is known here", id, |got| said(got) == ["one"]).await;
        (id, self.box_of(id).await)
    }

    async fn stops(&self, id: ThreadId) -> Problem {
        let failed = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Failed;
        let got = self.until("the thread says what stopped it", id, failed).await;
        assert_eq!(got.thread.status, ThreadStatus::Idle);
        let sandbox = got.thread.sandbox.unwrap();
        assert_eq!(sandbox.state, SandboxBoxState::Asleep);
        sandbox.problem.unwrap()
    }

    /// The turn that was cut ends as if nothing had been, and was asked for once.
    async fn goes_on(&self, id: ThreadId) {
        self.until("it works again", id, |got| {
            (got.thread.status, got.thread.sandbox.as_ref().unwrap().stage) == (ThreadStatus::Running, SandboxStage::Working)
        })
        .await;
        self.service.script.open("gate");
        assert_eq!(said(&self.says(id, "two").await), ["one", "two"]);
        assert_eq!(self.service.script.asked().len(), 1);
        self.same_as_box(id).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_its_plan_paused_says_so_and_goes_on_when_the_user_tries_again() {
    let world = World::kept().await;
    let (id, box_id) = world.at_work().await;
    world.service.breaks(Op::Wake, Some(ServiceErrorKind::PlanLimit));
    world.service.pauses(box_id, ServiceErrorKind::PlanLimit).await;
    let problem = world.stops(id).await;
    assert_eq!((problem.title.as_deref(), problem.subject.as_deref()), (Some(PAUSED), Some(sandbox_subjects::PLAN_LIMIT)));
    let hint = problem.hint.unwrap();
    assert!(hint.starts_with("Your plan doesn't allow it to run") && hint.ends_with("change your plan at Fake."), "{hint}");
    assert_eq!(problem.action.unwrap().id, SANDBOX_RETRY_ACTION);

    world.service.breaks(Op::Wake, None);
    world.call("sandbox.retry", json!({ "thread_id": id })).await;
    world.goes_on(id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_to_a_paused_box_comes_after_the_turn_that_was_cut() {
    let world = World::kept().await;
    let (id, box_id) = world.at_work().await;
    world.service.breaks(Op::Wake, Some(ServiceErrorKind::Paused));
    world.service.pauses(box_id, ServiceErrorKind::Paused).await;
    let problem = world.stops(id).await;
    // No reason is made up.
    assert_eq!((problem.title.as_deref(), problem.hint.as_deref()), (Some(PAUSED), Some("Send a message to wake it.")));
    world.service.breaks(Op::Wake, None);
    world.send(id, "say three").await;
    world.until("it works again", id, |got| got.thread.status == ThreadStatus::Running).await;
    world.service.script.open("gate");
    assert_eq!(said(&world.says(id, "three").await), ["one", "two", "three"]);
    assert_eq!(world.service.script.asked().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_parent_hears_of_a_pause_and_of_the_result_when_the_box_runs_again() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    world.keeps_memory();
    let child = caller.start("say one\nwait gate\nsay did it", json!({})).await.unwrap();
    world.service.script.reached("gate").await;
    let box_id = world.box_of(child.id).await;
    world.service.breaks(Op::Wake, Some(ServiceErrorKind::OutOfCredit));
    world.service.pauses(box_id, ServiceErrorKind::OutOfCredit).await;
    let told = caller.finished(&child).await;
    let error = told["error"].as_str().unwrap();
    assert!(told["status"] == "failed" && error.contains(PAUSED) && error.contains("out of credit"), "{told}");

    // Somebody adds credit and wakes it at the service.
    let at_service = world.home.state.store.sandbox_box(box_id).unwrap().unwrap().service_box_id.unwrap();
    world.service.woken_elsewhere(&at_service, None).await;
    world.pass(3);
    world.until("it works again", child.id, |got| got.thread.status == ThreadStatus::Running).await;
    world
        .eventually("its parent sees that", async || {
            let status = caller.tool("kybern_agent_status", json!({ "task_ids": [child.task] })).await.unwrap();
            status["agents"][0]["status"] == "running"
        })
        .await;
    world.service.script.open("gate");
    let done = caller.finished(&child).await;
    assert_eq!((done["status"].as_str(), done["result"].as_str()), (Some("completed"), Some("did it")), "{done}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pause_that_the_service_takes_back_at_once_ends_nothing_for_a_parent() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    world.keeps_memory();
    let child = caller.start("say one\nwait gate\nsay did it", json!({})).await.unwrap();
    world.service.script.reached("gate").await;
    let wakes = world.service.calls(Op::Wake);
    world.service.pauses(world.box_of(child.id).await, ServiceErrorKind::Paused).await;
    world.eventually("it is woken", async || world.service.calls(Op::Wake) > wakes).await;
    world.until("it works again", child.id, |got| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Working).await;
    world.service.script.open("gate");
    let done = caller.finished(&child).await;
    assert_eq!((done["status"].as_str(), done["result"].as_str()), (Some("completed"), Some("did it")), "{done}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pause_behind_a_connection_that_stays_open_is_found() {
    let world = World::new().await;
    let timing = world.home.state.sandboxes.timing();
    world.home.state.sandboxes.set_timing(SandboxTiming { call: Duration::from_secs(2), ..timing });
    world.keep();
    let (id, box_id) = world.at_work().await;
    world.service.breaks(Op::Wake, Some(ServiceErrorKind::PlanLimit));
    world.service.pauses_in_silence(box_id, ServiceErrorKind::PlanLimit).await;
    world
        .eventually("nobody hears from it", async || {
            world.pass(0);
            lock(&world.home.state.sandboxes.boxes).get(&box_id).unwrap().silent.load(Ordering::SeqCst)
        })
        .await;
    assert_eq!(world.get(id).await.thread.status, ThreadStatus::Running, "silence alone says nothing");
    world.pass(3);
    assert_eq!(world.stops(id).await.title.as_deref(), Some(PAUSED));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pause_while_the_service_gave_no_answer_is_found_later() {
    let world = World::kept().await;
    let (id, box_id) = world.at_work().await;
    world.service.breaks(Op::Wake, Some(ServiceErrorKind::PlanLimit));
    for op in [Op::State, Op::List] {
        world.service.breaks(op, Some(ServiceErrorKind::KeyLimited));
    }
    world.service.pauses(box_id, ServiceErrorKind::PlanLimit).await;
    // It doesn't say how the box is, so the turn isn't over. But it says what is wrong.
    let failed = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Failed;
    let got = world.until("the thread says what is wrong", id, failed).await;
    assert_eq!(got.thread.status, ThreadStatus::Running);
    assert_eq!(got.thread.sandbox.unwrap().problem.unwrap().subject.as_deref(), Some(sandbox_subjects::KEY_LIMITED));
    for op in [Op::State, Op::List] {
        world.service.breaks(op, None);
    }
    world.pass(3);
    world.until("the turn is over", id, |got| got.thread.status == ThreadStatus::Idle).await;
    world
        .until("it is paused", id, |got| {
            got.thread.sandbox.as_ref().unwrap().problem.as_ref().is_some_and(|it| it.title.as_deref() == Some(PAUSED))
        })
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_works_out_of_reach_is_neither_paused_nor_ended() {
    let world = World::kept().await;
    let (id, box_id) = world.at_work().await;
    for op in [Op::State, Op::List] {
        world.service.breaks(op, Some(ServiceErrorKind::Unreachable));
    }
    let asked = world.service.calls(Op::State);
    world.service.wire(box_id).cut();
    let tries = world.home.state.sandboxes.timing().tries as usize;
    world.eventually("it was looked for", async || world.service.calls(Op::State) > asked + tries).await;
    // As when this machine slept through it all.
    world.pass(600);
    world.eventually("it was looked for again", async || world.service.calls(Op::State) > asked + 2 * tries).await;
    let got = world.get(id).await;
    assert_eq!((got.thread.status, got.thread.sandbox.unwrap().stage), (ThreadStatus::Running, SandboxStage::Working));
    for op in [Op::State, Op::List] {
        world.service.breaks(op, None);
    }
    world.goes_on(id).await;
    assert_eq!(world.service.calls(Op::Wake), 1, "it never slept");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_somebody_put_to_sleep_is_only_asleep() {
    // Without the keeper, which wakes it to save the work.
    let world = World::new().await;
    let (id, box_id) = world.at_work().await;
    // Kybern on another machine, or a person: the service knows that it was asked to.
    world.service.falls_asleep(box_id).await;
    let rests = |got: &ThreadsGetResult| {
        (got.thread.sandbox.as_ref().unwrap().stage, got.thread.status) == (SandboxStage::Asleep, ThreadStatus::Idle)
    };
    assert_eq!(world.until("it sleeps", id, rests).await.thread.sandbox.unwrap().problem, None);
    assert!(paused::of_box(&world.home.state, box_id).is_none());
}
