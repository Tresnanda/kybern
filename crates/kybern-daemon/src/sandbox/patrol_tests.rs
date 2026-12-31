//! Boxes that run although Kybern put them to sleep. Time passes only when a test says so.

use chrono::{DateTime, Duration as Time, Utc};

use super::*;

const HOUR: i64 = 50_000;

impl World {
    pub(super) fn now(&self) -> DateTime<Utc> {
        self.home.state.sandboxes.now()
    }

    /// The time in so many minutes. Read before they pass, since a look follows at once. The store keeps milliseconds.
    fn after(&self, minutes: i64) -> DateTime<Utc> {
        self.now() + Time::minutes(minutes) - Time::milliseconds(1)
    }

    /// The service's id of a box.
    fn service_id(&self, box_id: Uuid) -> String {
        self.row(box_id).service_box_id.unwrap()
    }

    /// A box that Kybern put to sleep when all in it was saved.
    async fn asleep(&self) -> (ThreadId, Uuid) {
        let id = self.thread("say one").await;
        self.says(id, "one").await;
        self.saved_since(id, None).await;
        self.sleeps(id).await;
        self.reaches(id, SandboxStage::Asleep).await;
        (id, self.box_of(id).await)
    }

    async fn wakes_elsewhere(&self, box_id: Uuid, since: Option<DateTime<Utc>>) {
        self.service.woken_elsewhere(&self.service_id(box_id), since).await;
    }

    /// Until the box is known to run and is connected to.
    async fn is_found(&self, id: ThreadId, box_id: Uuid) {
        self.eventually("the box is found", async || {
            let sandbox = self.sandbox(id).await;
            let life = &self.row(box_id).data["life"];
            (sandbox.state, sandbox.stage) == (SandboxBoxState::Awake, SandboxStage::Idle)
                && life["awake"] == true
                && self.home.state.sandboxes.place(id).is_some_and(|place| matches!(&*place.ready.borrow(), Ready::Up(_)))
        })
        .await;
    }

    /// Let time pass until every box was looked at, and what was seen counts.
    pub(super) async fn pass_and_look(&self, box_id: Uuid, minutes: i64) {
        let now = self.after(minutes);
        self.pass(minutes);
        self.eventually("the box is looked at", async || {
            let stretches = self.home.state.store.sandbox_running_since(now - Time::days(9)).unwrap();
            stretches.iter().any(|row| row.box_id == box_id && row.ended_at.is_none() && row.seen_at >= now)
        })
        .await;
    }

    /// Let time pass, and as many looks as it takes until the box sleeps: what is saved before that comes in between. So can
    /// the thread's last event, on a slow machine, and then it has to be quiet for as long again.
    async fn sleeps_after(&self, id: ThreadId, minutes: i64) {
        let box_id = self.box_of(id).await;
        self.pass(minutes);
        self.eventually("the box sleeps", async || {
            let life = &self.row(box_id).data["life"];
            let quiet_since: DateTime<Utc> = serde_json::from_value(life["threads"][id.to_string()]["quiet_since"].clone()).unwrap();
            let was_late = self.now() - quiet_since < life::IDLE;
            self.pass(if was_late { life::IDLE.num_minutes() } else { 0 });
            self.sandbox(id).await.stage == SandboxStage::Asleep
        })
        .await;
    }

    /// Of the last days and not of this month: on its last day a test's clock passes into the next one.
    async fn spent(&self) -> SandboxSpend {
        let params = json!({ "since": self.now() - Time::days(7) });
        let cost: SandboxesCostResult = serde_json::from_value(self.call("sandboxes.cost", params).await).unwrap();
        cost.total
    }

    /// How much more was spent than `before`, in minutes. A test itself takes less than one.
    async fn minutes_since(&self, before: &SandboxSpend) -> i64 {
        let of = |spend: &SandboxSpend| spend.amounts.iter().map(|amount| amount.micros).sum::<i64>();
        (of(&self.spent().await) - of(before)) * 60 / HOUR
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_woken_elsewhere_with_nothing_to_do_is_noticed_counted_and_put_to_sleep() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    let before = world.spent().await;
    world.pass(60);
    let wakes = world.service.calls(Op::Wake);
    world.wakes_elsewhere(box_id, Some(world.now() - Time::minutes(40))).await;
    world.pass(3);
    world.is_found(id, box_id).await;
    assert_eq!(world.service.calls(Op::Wake), wakes, "it runs already");
    assert_eq!(world.minutes_since(&before).await, 43, "from when it began, not from when it was seen");
    assert!(!world.spent().await.at_least);

    // Whoever woke it may still be about to use it.
    world.pass_and_look(box_id, 14).await;
    assert!(world.service.is_on(&world.service_id(box_id)).await);
    world.sleeps_after(id, 2).await;
    assert!(!world.service.is_on(&world.service_id(box_id)).await);
    let slept = world.spent().await;
    world.pass(300);
    assert_eq!(world.spent().await, slept);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_whose_service_does_not_say_since_when_it_runs_costs_at_least_what_was_seen() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    let before = world.spent().await;
    world.pass(60);
    world.wakes_elsewhere(box_id, None).await;
    world.pass(3);
    world.is_found(id, box_id).await;
    world.pass_and_look(box_id, 10).await;
    assert_eq!(world.minutes_since(&before).await, 10);
    assert!(world.spent().await.at_least);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn time_that_was_counted_is_not_counted_again_when_a_service_names_an_older_start() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    let before = world.spent().await;
    // As if the pause had never been.
    world.wakes_elsewhere(box_id, Some(world.now() - Time::hours(5))).await;
    world.pass(3);
    world.is_found(id, box_id).await;
    assert_eq!(world.minutes_since(&before).await, 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_person_who_works_in_a_box_keeps_it_and_what_they_changed_is_saved_before_it_sleeps() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    world.wakes_elsewhere(box_id, None).await;
    world.pass(3);
    world.is_found(id, box_id).await;
    let saved = world.info(id).await.saved_at;
    world.service.visited(box_id, Some(0)).await;
    for _ in 0..4 {
        world.pass_and_look(box_id, 30).await;
        assert!(world.service.is_on(&world.service_id(box_id)).await);
    }
    std::fs::write(world.folder(id).await.join("theirs.txt"), "by hand\n").unwrap();
    assert_eq!(world.info(id).await.saved_at, saved, "not while they are at it");

    // They left.
    world.service.visited(box_id, Some(14 * 60)).await;
    world.pass_and_look(box_id, 14).await;
    assert!(world.service.is_on(&world.service_id(box_id)).await);
    world.service.visited(box_id, Some(16 * 60)).await;
    world.sleeps_after(id, 2).await;
    assert!(world.info(id).await.saved_at > saved);
    // It is really at home: a new box has it.
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    world.send(id, "say back").await;
    world.says(id, "back").await;
    assert_eq!(std::fs::read_to_string(world.folder(id).await.join("theirs.txt")).unwrap(), "by hand\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_finds_the_box_that_was_woken_elsewhere() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    let before = world.spent().await;
    world.pass(60);
    let wakes = world.service.calls(Op::Wake);
    world.wakes_elsewhere(box_id, Some(world.now() - Time::minutes(20))).await;
    world.send(id, "wait work\nsay two").await;
    world.service.script.reached("work").await;
    assert_eq!((world.box_of(id).await, world.service.calls(Op::Wake)), (box_id, wakes));
    assert_eq!(world.minutes_since(&before).await, 20);
    world.pass_and_look(box_id, 120).await;
    assert!(world.service.is_on(&world.service_id(box_id)).await, "its agent works");
    world.service.script.open("work");
    world.says(id, "two").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_cannot_be_reached_is_shown_on_and_put_to_sleep_after_half_an_hour() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    let before = world.spent().await;
    world.service.breaks(Op::Run, Some(ServiceErrorKind::Unreachable));
    world.wakes_elsewhere(box_id, Some(world.now())).await;
    world.pass(3);
    world.until("it is shown on", id, |got| got.thread.sandbox.as_ref().unwrap().state == SandboxBoxState::Awake).await;
    assert_ne!(world.sandbox(id).await.stage, SandboxStage::Asleep);
    // This machine slept for a day: nobody looked, so that doesn't count.
    let mut passed = 3 + 24 * 60;
    world.pass_and_look(box_id, 24 * 60).await;
    for _ in 0..12 {
        world.pass_and_look(box_id, 2).await;
        passed += 2;
    }
    assert!(world.service.is_on(&world.service_id(box_id)).await);
    world.sleeps_after(id, 2).await;
    assert!(!world.service.is_on(&world.service_id(box_id)).await);
    assert_eq!(world.minutes_since(&before).await, passed + 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_woken_while_the_home_machine_was_off_is_noticed_when_it_starts() {
    let mut world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    let before = world.spent().await;
    let since = world.now() + Time::minutes(60);
    world.home.stop();
    world.wakes_elsewhere(box_id, Some(since)).await;
    world.restart_home_later(Time::minutes(5 * 60)).await;
    world.keep();
    world.is_found(id, box_id).await;
    assert_eq!(world.minutes_since(&before).await, 4 * 60);
    world.sleeps_after(id, 16).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn boxes_that_are_not_this_machines_are_never_touched() {
    let world = World::kept().await;
    let (id, box_id) = world.asleep().await;
    // One has the label of a box of ours, one an unknown label.
    let mut strangers = Vec::new();
    for label in [box_id, Uuid::now_v7()] {
        let stranger = world.service.stranger(label).await;
        world.service.woken_elsewhere(&stranger, None).await;
        strangers.push(stranger);
    }
    let touched = || [Op::Sleep, Op::Delete, Op::Run, Op::Wake, Op::KeepAwake].map(|op| world.service.calls(op));
    let before = touched();
    for _ in 0..20 {
        let asked = world.service.calls(Op::List);
        world.pass(3);
        world.eventually("the service is asked", async || world.service.calls(Op::List) > asked).await;
    }
    assert_eq!(touched(), before);
    for stranger in strangers {
        assert!(world.service.is_on(&stranger).await);
    }
    assert_eq!(world.sandbox(id).await.stage, SandboxStage::Asleep);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_service_is_asked_once_for_all_boxes_and_only_while_one_is_not_connected() {
    let world = World::kept().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let second = world.thread("wait on").await;
    world.service.script.reached("on").await;
    let (first_box, second_box) = (world.box_of(first).await, world.box_of(second).await);
    assert_ne!(first_box, second_box);
    // The first look can have been before they were connected.
    let asked = world.service.calls(Op::List);
    for _ in 0..3 {
        world.pass_and_look(second_box, 1).await;
    }
    patrol::round(&world.home.state).await;
    assert_eq!(world.service.calls(Op::List), asked, "both are connected");

    world.saved_since(first, None).await;
    world.sleeps(first).await;
    world.reaches(first, SandboxStage::Asleep).await;
    let (asked, states) = (world.service.calls(Op::List), world.service.calls(Op::State));
    world.pass(3);
    world.eventually("the service is asked", async || world.service.calls(Op::List) > asked).await;
    for _ in 0..5 {
        patrol::round(&world.home.state).await;
    }
    assert_eq!((world.service.calls(Op::List), world.service.calls(Op::State)), (asked + 1, states));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_prepared_box_that_runs_is_counted_and_put_to_sleep_but_not_while_it_is_copied() {
    let world = World::fresh().await;
    world.keep();
    world.approve(&[("Install", "echo made > made")]).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let (template, _) = world.prepared_after(None).await;
    assert!(!world.service.is_on(&template).await, "it sleeps when it is made");
    let row = world.home.state.store.sandbox_prepared(None).unwrap().remove(0);
    let open = || {
        let stretches = world.home.state.store.sandbox_running_since(world.now() - Time::days(9)).unwrap();
        stretches.into_iter().find(|stretch| stretch.box_id == row.id && stretch.ended_at.is_none())
    };
    assert!(open().is_none());

    let began = world.now() + Time::minutes(1);
    world.service.woken_elsewhere(&template, Some(began)).await;
    let sleeps = world.service.calls(Op::Sleep);
    world.pass(3);
    world.eventually("it is counted", async || open().is_some()).await;
    let stretch = open().unwrap();
    assert!((stretch.started_at - began).abs() < Time::seconds(1) && !stretch.at_least);
    let step = async || {
        let now = world.after(5);
        world.pass(5);
        world.eventually("it is seen", async || open().is_none_or(|stretch| stretch.seen_at >= now)).await;
    };
    for _ in 0..5 {
        step().await;
    }
    assert!(world.service.is_on(&template).await);
    {
        let _copied = world.home.state.sandboxes.preparing.copied().await;
        world.pass(30);
        patrol::round(&world.home.state).await;
        assert!(world.service.is_on(&template).await);
    }
    step().await;
    world.eventually("it sleeps", async || !world.service.is_on(&template).await).await;
    world.eventually("nothing more is counted", async || open().is_none()).await;
    assert!(world.service.calls(Op::Sleep) > sleeps);
    // And it is still good for copies.
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!(world.service.calls(Op::Copy), 1);
}
