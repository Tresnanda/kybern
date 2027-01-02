//! Boxes whose daemon is older than the Kybern installed in them, and boxes with much to do when they wake. The older
//! daemon keeps its memory over a sleep, as at a real service, and knows no bundles of skills, as 0.36.0-dev.1.

use super::*;

impl World {
    /// One more small skill, which every box still lacks.
    pub(super) fn has_new_skill(&self, name: &str) {
        let home = self.cluster.dir.path().join("someone");
        std::fs::create_dir_all(home.join(".claude/skills").join(name)).unwrap();
        std::fs::write(home.join(".claude/skills").join(name).join("SKILL.md"), name).unwrap();
        self.home.state.skill_homes.set(Default::default(), home);
    }

    /// Programs go on where they were after a sleep.
    pub(super) fn keeps_memory(&self) {
        self.service.set_capabilities(|can| can.programs_survive_sleep = true);
    }

    async fn is_older(&self, box_id: Uuid) -> bool {
        self.service.daemon(box_id).await.expect("a box that runs").sandboxes.knows_no_bundles.load(Ordering::SeqCst)
    }

    async fn waits_for_update(&self, id: ThreadId) {
        self.until("it waits for the update", id, |got| {
            let sandbox = got.thread.sandbox.as_ref().unwrap();
            assert_ne!(sandbox.stage, SandboxStage::Failed, "{:?}", sandbox.problem);
            sandbox.step == Some(SandboxStep::Updating)
        })
        .await;
    }

    /// How often an agent was given this message.
    pub(super) fn times_asked(&self, text: &str) -> usize {
        self.service.script.asked().iter().filter(|asked| asked.contains(text)).count()
    }

    fn turns_failed(&self, id: ThreadId) -> usize {
        let events = self.home.state.store.events_for_thread(id).unwrap();
        let cut = |payload: &EventPayload| {
            matches!(payload, EventPayload::TurnFailed { .. } | EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. })
        };
        events.iter().filter(|event| cut(&event.payload)).count()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_daemon_gives_way_before_a_thread_starts_when_the_others_are_idle() {
    let world = World::kept().await;
    world.keeps_memory();
    let idle = world.thread("say one").await;
    world.says(idle, "one").await;
    let box_id = world.box_of(idle).await;
    world.service.is_updated(box_id).await;
    world.sleeps(idle).await;
    assert!(world.is_older(box_id).await, "it outlived the sleep");

    world.has_new_skill("new");
    let new = world.thread_in(Some(box_id), "say new").await;
    world.says(new, "new").await;
    assert!(!world.is_older(box_id).await);
    assert!(world.service.work_dir(box_id).await.join(".claude/skills/new/SKILL.md").exists());
    // The idle one goes on in its conversation, as after any stop, and nothing of it is lost or here twice.
    world.send(idle, "say two").await;
    assert_eq!(said(&world.says(idle, "two").await), ["one", "two"]);
    assert!(world.service.script.session(idle).resume_session_id.is_some());
    world.same_as_box(idle).await;
    world.same_as_box(new).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn work_on_an_older_daemon_goes_on_and_a_new_thread_starts_there_or_says_what_it_waits_for() {
    let world = World::kept().await;
    let works = world.thread("wait gate\nsay done").await;
    world.service.script.reached("gate").await;
    let box_id = world.box_of(works).await;
    world.service.is_updated(box_id).await;
    world.service.wire(box_id).cut();
    eventually("the older daemon is known", WAIT, || world.home.state.sandboxes.runs_older(box_id)).await;

    // What the older one can do, it does.
    let can = world.thread_in(Some(box_id), "say can").await;
    world.says(can, "can").await;
    world.has_new_skill("new");
    let cannot = world.thread_in(Some(box_id), "say cannot").await;
    world.waits_for_update(cannot).await;
    // The keeper looks, and nothing changes while an agent works.
    world.pass(1);
    assert!(world.is_older(box_id).await);
    assert_eq!((world.get(works).await.thread.status, world.waiting(cannot)), (ThreadStatus::Running, 1));

    world.service.script.open("gate");
    world.says(works, "done").await;
    world.says(cannot, "cannot").await;
    assert!(!world.is_older(box_id).await);
    assert_eq!((world.times_asked("say done"), world.times_asked("say cannot"), world.turns_failed(works)), (1, 1, 0));
    world.same_as_box(works).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_waits_for_an_answer_and_a_background_job_keep_an_older_daemon() {
    let world = World::kept().await;
    let asks = world.thread("ask the user").await;
    let asked = world.until("a question", asks, |got| !got.pending_approvals.is_empty()).await;
    let box_id = world.box_of(asks).await;
    let tests = world.thread_in(Some(box_id), "background tests\nsay they run").await;
    world.says(tests, "they run").await;
    let daemon = world.service.daemon(box_id).await.unwrap();
    let data = daemon.paths.root.clone();
    let started = serde_json::from_slice(&std::fs::read(data.join("box.json")).unwrap()).unwrap();
    assert_eq!(renew::at_work(&data, &started).await, Some(renew::AtWork::Agent), "nobody answered yet");

    let answer = json!({ "approval_id": asked.pending_approvals[0].id, "decision": "allow_once" });
    world.call("approvals.respond", answer).await;
    world.says(asks, "allowed").await;
    world.eventually("the job is what is left", async || renew::at_work(&data, &started).await == Some(renew::AtWork::Job)).await;
    world.service.script.open("tests");
    world.eventually("nothing works there", async || renew::at_work(&data, &started).await.is_none()).await;

    // One that doesn't answer can be at work.
    let nobody = box_mode::BoxStarted { port: 1, ..started };
    assert_eq!(renew::at_work(&data, &nobody).await, Some(renew::AtWork::Unknown));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_goes_on_when_the_box_had_no_room_for_a_call() {
    let world = World::new().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let box_id = world.box_of(first).await;
    let refused = std::sync::atomic::AtomicUsize::new(0);
    world.service.wire(box_id).tamper(move |mut frame| {
        if frame["result"].is_object() && refused.fetch_add(1, Ordering::SeqCst).is_multiple_of(2) {
            frame.as_object_mut().unwrap().remove("result");
            frame["error"] = json!({ "code": codes::CAPACITY_EXCEEDED, "message": "Too many calls in flight on this connection" });
        }
        vec![frame]
    });
    let new = world.thread_in(Some(box_id), "say two").await;
    let got = world
        .until("it starts", new, |got| {
            let sandbox = got.thread.sandbox.as_ref().unwrap();
            assert_ne!(sandbox.stage, SandboxStage::Failed, "{:?}", sandbox.problem);
            said(got) == ["two"]
        })
        .await;
    assert_eq!((asked(&got).len(), world.times_asked("say two")), (1, 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_wakes_hears_nothing_for_idle_threads_and_the_same_mode_costs_no_new_process() {
    let world = World::new().await;
    world.keeps_memory();
    let idle = world.thread("say one").await;
    world.call("threads.update", json!({ "thread_id": idle, "permission_mode": "full-access" })).await;
    world.says(idle, "one").await;
    let box_id = world.box_of(idle).await;
    let there = world.service.daemon(box_id).await.unwrap();
    let mode = || there.store.thread_get(idle).unwrap().unwrap().permission_mode;
    eventually("the box has the mode", WAIT, || mode() == PermissionMode::FullAccess).await;
    world.send(idle, "say two").await;
    world.says(idle, "two").await;

    // Said again, it keeps the process that has it.
    let before = world.service.script.sessions().len();
    let again = ThreadsUpdateParams {
        thread_id: idle,
        title: None,
        pinned: None,
        permission_mode: Some(PermissionMode::FullAccess),
        model: Some(String::new()),
        effort: Some(String::new()),
        keep_out_of_older: None,
        move_out_of_older: false,
        done: None,
    };
    there.orchestrator.update_session_fields(again).await.unwrap();
    assert_eq!(world.service.script.sessions().len(), before);

    // The home machine knows what it told this box. Only here does it have another mode.
    let mut other = there.store.thread_get(idle).unwrap().unwrap();
    other.permission_mode = PermissionMode::Supervised;
    there.store.thread_upsert(&other).unwrap();
    world.sleeps(idle).await;
    let new = world.thread_in(Some(box_id), "say new").await;
    world.says(new, "new").await;
    assert!(world.home.state.sandboxes.link(&world.home.state.store, idle, false).await.is_ok(), "the idle one is connected too");
    assert_eq!(mode(), PermissionMode::Supervised, "nothing was said for a thread that has nothing to do");
    world.send(idle, "say three").await;
    world.says(idle, "three").await;
    assert_eq!(mode(), PermissionMode::FullAccess, "the next message brings it");
}
