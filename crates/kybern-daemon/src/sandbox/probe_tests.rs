//! What a service that asks its boxes whether they are busy hears. The probe is the real one, and asks a real box daemon.
//! Time passes only when a test says so.

use chrono::Duration as Time;

use super::*;

const PROBES: &str = "/usr/local/lib/service/activity.d";

impl World {
    /// At a service that asks its boxes, with the task that looks after them.
    async fn asking() -> Self {
        let world = Self::new().await;
        world.service.set_capabilities(|can| can.activity_probe = Some(PROBES));
        tokio::spawn(keep::run(world.home.state.clone()));
        world
    }

    /// Until the service hears this from the box.
    async fn hears(&self, box_id: Uuid, busy: bool, reason: &str) {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let said = self.service.probe(box_id).await.expect("a probe");
            if said["busy"] == busy && said["reason"] == reason {
                return;
            }
            assert!(tokio::time::Instant::now() < deadline, "waited for {busy}, {reason:?}: {said}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// The home machine goes away while an agent works, after it asked the service for time. Returns the box, its daemon
    /// and when that time is over.
    async fn leaves_an_agent_alone(&mut self) -> (Uuid, AppState, chrono::DateTime<chrono::Utc>) {
        let id = self.thread("wait gone\nsay done").await;
        self.service.script.reached("gone").await;
        let box_id = self.box_of(id).await;
        let deadline = tokio::time::Instant::now() + WAIT;
        let lease = loop {
            self.home.state.sandboxes.pass(Time::zero());
            if let Some(until) = self.home.state.store.sandbox_box(box_id).unwrap().unwrap().awake_until {
                break until;
            }
            assert!(tokio::time::Instant::now() < deadline, "the service was never asked");
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        self.home.stop();
        self.service.wire(box_id).refuse(true);
        self.service.wire(box_id).cut();
        (box_id, self.service.daemon(box_id).await.unwrap(), lease + Time::seconds(1))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_keeps_its_box_awake_by_itself_until_its_turn_ends() {
    let mut world = World::asking().await;
    let (box_id, there, later) = world.leaves_an_agent_alone().await;
    there.sandboxes.pass(Time::hours(11));
    world.hears(box_id, true, "an agent works").await;
    assert!(world.service.is_busy(box_id, later).await);
    world.service.script.open("gone");
    world.hears(box_id, false, "nothing runs").await;
    assert!(!world.service.is_busy(box_id, later).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_ends_while_the_home_machine_is_gone_leaves_its_box_to_the_services_own_pause() {
    let mut world = World::asking().await;
    let asked = world.now();
    let (box_id, _, lease_over) = world.leaves_an_agent_alone().await;
    assert!(lease_over < asked + Time::minutes(11), "no more than it needs: the box speaks for itself");
    world.service.script.open("gone");
    world.hears(box_id, false, "nothing runs").await;
    assert!(world.service.is_busy(box_id, asked + Time::minutes(9)).await);
    assert!(!world.service.is_busy(box_id, lease_over).await, "the service's idle time starts here");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_service_is_asked_to_keep_a_box_on_twice_in_the_time_it_grants() {
    let world = World::asking().await;
    let id = world.thread("wait on").await;
    world.service.script.reached("on").await;
    let box_id = world.box_of(id).await;
    world.pass_and_look(box_id, 0).await;
    world.eventually("it is asked", async || world.service.calls(Op::KeepAwake) == 1).await;
    world.pass_and_look(box_id, 4).await;
    assert_eq!(world.service.calls(Op::KeepAwake), 1);
    world.pass_and_look(box_id, 2).await;
    assert_eq!(world.service.calls(Op::KeepAwake), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn work_that_never_ends_keeps_a_box_awake_for_a_limited_time_while_the_home_machine_is_gone() {
    let mut world = World::asking().await;
    let (box_id, there, later) = world.leaves_an_agent_alone().await;
    there.sandboxes.pass(probe::ALONE - Time::minutes(5));
    world.hears(box_id, true, "an agent works").await;
    let away = json!({ "busy": false, "reason": "the home machine is away for too long" });
    let deadline = tokio::time::Instant::now() + WAIT;
    // Its last question can still be on the way in the box, and counts from then.
    while world.service.probe(box_id).await.unwrap() != away {
        assert!(tokio::time::Instant::now() < deadline, "it never ends");
        there.sandboxes.pass(Time::minutes(5));
    }
    assert_eq!(world.service.probe(box_id).await.unwrap(), away, "asking doesn't start it again");
    assert!(!world.service.is_busy(box_id, later).await);
    // It is back, so its own rules count again.
    world.service.wire(box_id).refuse(false);
    world.restart_home().await;
    tokio::spawn(keep::run(world.home.state.clone()));
    world.hears(box_id, true, "an agent works").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_is_busy_with_jobs_and_saves_but_not_while_it_waits_for_the_user() {
    let world = World::asking().await;
    let id = world.thread("ask something").await;
    world.until("the question", id, |got| !got.pending_approvals.is_empty()).await;
    let box_id = world.box_of(id).await;
    let there = world.service.daemon(box_id).await.unwrap();
    world.hears(box_id, false, "nothing runs").await;

    let task = |kind: &str, status: &str| -> RuntimeTask {
        let now = chrono::Utc::now();
        serde_json::from_value(json!({
            "id": kind, "thread_id": id, "kind": kind, "status": status, "description": "", "origin_turn_id": Uuid::now_v7(),
            "title": "", "started_at": now, "updated_at": now, "started_seq": 0, "updated_seq": 0,
        }))
        .unwrap()
    };
    let started = |kind| there.store.event_append(id, None, EventPayload::RuntimeTaskStarted { task: task(kind, "running") }).unwrap();
    // The agent that asks can be one that the thread's agent started.
    started("agent");
    world.hears(box_id, false, "nothing runs").await;
    started("process");
    world.hears(box_id, true, "a background job runs").await;
    there.store.event_append(id, None, EventPayload::RuntimeTaskCompleted { task: task("process", "completed") }).unwrap();
    world.hears(box_id, false, "nothing runs").await;

    let (finish, finished) = tokio::sync::oneshot::channel::<()>();
    let work = there.box_work.clone();
    let save = tokio::spawn(async move { work.job(id, Uuid::now_v7(), async { Ok(json!(finished.await.is_ok())) }).await });
    world.hears(box_id, true, "work is being prepared").await;
    finish.send(()).unwrap();
    save.await.unwrap().unwrap();
    world.hears(box_id, false, "nothing runs").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_receives_files_between_two_jobs_stays_awake() {
    let world = World::asking().await;
    let id = world.thread("ask something").await;
    world.until("the question", id, |got| !got.pending_approvals.is_empty()).await;
    let box_id = world.box_of(id).await;
    let there = world.service.daemon(box_id).await.unwrap();
    world.hears(box_id, false, "nothing runs").await;

    // A piece arrives, and the next one is a while on the way.
    there.box_work.received(there.sandboxes.now());
    there.sandboxes.pass(Time::seconds(90));
    world.hears(box_id, true, "work is being prepared").await;
    there.sandboxes.pass(Time::minutes(1));
    world.hears(box_id, false, "nothing runs").await;

    // The job that takes what was sent keeps it awake from then on.
    there.box_work.received(there.sandboxes.now());
    there.box_work.job(id, Uuid::now_v7(), async { Ok(json!(true)) }).await.unwrap();
    world.hears(box_id, false, "nothing runs").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_daemon_that_is_gone_or_hangs_keeps_no_box_awake() {
    let dir = crate::network::testutil::TempDir::new("probe");
    let folder = dir.path().join("activity.d");
    let says = async || {
        let output = tokio::process::Command::new(folder.join(probe::NAME)).env_clear().output();
        let output = tokio::time::timeout(WAIT, output).await.expect("the probe ends by itself").unwrap();
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let nothing = json!({ "busy": false, "reason": "Kybern gave no answer" });
    // It takes connections and never answers one.
    let hangs = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    probe::install(dir.path(), &folder, hangs.local_addr().unwrap().port(), "false").await.unwrap();
    assert_eq!(says().await, nothing);
    drop(hangs);
    assert_eq!(says().await, nothing);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_whose_probe_cannot_be_written_works_without_it() {
    let world = World::asking().await;
    // A file where the folder has to go.
    std::fs::write(world.service.image().join("usr"), "").unwrap();
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    assert!(world.service.probe(box_id).await.is_none());
    assert_eq!(world.home.state.store.sandbox_box(box_id).unwrap().unwrap().data["no_probe"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_from_before_gets_the_probe_when_it_is_woken_and_other_services_never() {
    let world = World::asking().await;
    world.service.set_capabilities(|can| can.activity_probe = None);
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    let place = world.service.work_dir(box_id).await.join("usr");
    assert!(!place.exists(), "nothing is written for a service that doesn't ask");

    world.service.set_capabilities(|can| can.activity_probe = Some(PROBES));
    world.sleeps(id).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    world.hears(box_id, false, "nothing runs").await;
}
