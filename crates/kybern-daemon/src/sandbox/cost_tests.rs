//! What sandboxes cost and the monthly limit, as a client of the home machine sees them. The fake service's default size
//! costs 0.05 USD an hour.

use chrono::Duration as Time;

use kybern_store::{PreparedBoxRow, PreparedState};

use super::*;

const HOUR: i64 = 50_000;

/// One currency's amount, give or take the seconds that a test itself takes.
fn is_about(spend: &SandboxSpend, micros: i64) -> bool {
    let one = |amount: &SandboxMoney| amount.currency == "USD" && (micros..micros + 2_000).contains(&amount.micros);
    matches!(spend.amounts.as_slice(), [amount] if one(amount))
}

fn agent_steps(world: &World) -> usize {
    world.service.script.asked().len()
}

impl World {
    /// Of the last days and not of this month: on its last day a test's clock passes into the next one.
    async fn cost(&self) -> SandboxesCostResult {
        let since = self.now() - Time::days(7);
        serde_json::from_value(self.call("sandboxes.cost", json!({ "since": since })).await).unwrap()
    }

    /// The keeper looked at every awake box since time last passed, so all of it counts.
    async fn cost_when_seen(&self) -> SandboxesCostResult {
        self.eventually("the boxes were looked at", async || !self.cost().await.total.at_least).await;
        self.cost().await
    }

    async fn limit(&self, micros: i64) {
        let mut settings = self.home.state.settings.get();
        settings.sandboxes.monthly_limit = Some(SandboxMonthlyLimit { micros, currency: "USD".into(), time_zone: Some("UTC".into()) });
        self.call("settings.update", json!({ "settings": settings })).await;
    }

    async fn answer(&self, card: &ApprovalRequest, response: Value) {
        self.respond(card, ApprovalDecision::Submit { response }).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shared_box_counts_once_and_only_while_it_is_awake() {
    let world = World::kept().await;
    let first = world.thread("say one\nwait hour").await;
    world.service.script.reached("hour").await;
    let second = world.thread_in(Some(world.box_of(first).await), "say two").await;
    world.says(second, "two").await;
    world.pass(60);
    let cost = world.cost_when_seen().await;
    assert!(cost.estimate && is_about(&cost.total, HOUR), "{cost:#?}");
    let row = world.home.state.store.sandbox_box(world.box_of(first).await).unwrap().unwrap();
    assert_eq!(row.data["price"], json!({ "micros": HOUR, "currency": "USD" }), "a person's box says what it costs too");
    let ([service], [project], [sandbox]) = (cost.services.as_slice(), cost.projects.as_slice(), cost.sandboxes.as_slice()) else {
        panic!("{cost:#?}");
    };
    assert_eq!((service.service.as_str(), &service.cost), (fake::ID, &cost.total));
    assert_eq!((project.project_id, project.project_name.as_deref(), &project.cost), (world.project.id, Some("app"), &cost.total));
    assert_eq!((sandbox.awake, sandbox.prepared, sandbox.threads.len(), &sandbox.cost), (true, false, 2, &cost.total));

    world.service.script.open("hour");
    world.says(first, "one").await;
    // Kybern would wake it again to save what isn't saved.
    for id in [first, second] {
        world.saved_since(id, None).await;
    }
    world.sleeps(first).await;
    let asleep = world.cost().await;
    world.pass(300);
    let later = world.cost().await;
    assert!(!later.sandboxes[0].awake && !later.total.at_least, "{later:#?}");
    assert_eq!(later.total, asleep.total, "a sleeping box costs nothing more");

    // Awake again: another stretch of the same box.
    world.send(second, "wait again\nsay back").await;
    world.service.script.reached("again").await;
    world.pass(60);
    let cost = world.cost_when_seen().await;
    assert!(is_about(&cost.total, 2 * HOUR) && cost.sandboxes.len() == 1, "{cost:#?}");

    // The Usage page asks for ranges of its own.
    let since = cost.until - Time::minutes(30);
    let part: SandboxesCostResult = serde_json::from_value(world.call("sandboxes.cost", json!({ "since": since })).await).unwrap();
    assert!(is_about(&part.total, HOUR / 2), "{part:#?}");
    let refused = world.refused("sandboxes.cost", json!({ "time_zone": "Nowhere/Town" })).await;
    assert_eq!(refused.code, codes::INVALID_PARAMS);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_stopped_while_the_home_machine_was_off_costs_at_least_what_was_seen() {
    let mut world = World::kept().await;
    let id = world.thread("say one\nwait gone").await;
    world.service.script.reached("gone").await;
    let box_id = world.box_of(id).await;
    world.pass(60);
    world.cost_when_seen().await;
    // Off for five hours. The box still runs: the service would bill all of it.
    world.restart_home_later(Time::minutes(6 * 60)).await;
    world.keep();
    world
        .eventually("the box is seen again", async || {
            let cost = world.cost().await;
            is_about(&cost.total, 6 * HOUR) && !cost.total.at_least
        })
        .await;
    // Off again, and now the box stops at a time that nobody knows.
    world.home.stop();
    world.service.falls_asleep(box_id).await;
    world.restart_home_later(Time::minutes(20 * 60)).await;
    world.reaches(id, SandboxStage::Asleep).await;
    let cost = world.cost().await;
    assert!(is_about(&cost.total, 6 * HOUR) && cost.total.at_least && !cost.sandboxes[0].awake, "{cost:#?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_price_the_service_did_not_say_is_filled_in_and_never_invented() {
    let world = World::kept().await;
    world.service.breaks(Op::Sizes, Some(ServiceErrorKind::Unreachable));
    let id = world.thread("say one\nwait hour").await;
    world.service.script.reached("hour").await;
    let cost = world.cost().await;
    assert!(cost.total.amounts.is_empty() && cost.total.at_least, "{cost:#?}");
    world.service.breaks(Op::Sizes, None);
    world
        .eventually("the price is known", async || {
            world.pass(0);
            is_about(&world.cost().await.total, 0)
        })
        .await;
    assert!(!world.cost().await.total.at_least);
    assert_eq!(world.sandbox(id).await.stage, SandboxStage::Working);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_prepared_box_is_part_of_the_cost() {
    let world = World::fresh().await;
    world.approve(&[("Install", "true")]).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.prepared_after(None).await;
    let cost = world.cost().await;
    // The result leaves out what ran for less than a second, as this one may have.
    let boxes = cost::boxes(&world.home.state.orchestrator, cost.since, cost.until).unwrap();
    let prepared: Vec<_> = boxes.iter().filter(|one| one.prepared).collect();
    let [one] = prepared.as_slice() else { panic!("{boxes:#?}") };
    assert!(one.threads.is_empty() && !one.awake && one.project_id == world.project.id, "{one:?}");
    let sum = |parts: Vec<&SandboxSpend>| parts.iter().flat_map(|spend| &spend.amounts).map(|amount| amount.micros).sum::<i64>();
    assert_eq!(sum(cost.sandboxes.iter().map(|one| &one.cost).collect()), sum(vec![&cost.total]));
    assert_eq!(boxes.len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn at_the_limit_a_new_sandbox_asks_and_one_that_exists_goes_on() {
    let world = World::kept().await;
    world.limit(HOUR).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    // The first one is counted for a whole hour, which is all there is.
    let second = world.thread("say two").await;
    let card = world.card(second, SANDBOX_LIMIT_TOOL).await;
    let asked: SandboxLimitCardInput = serde_json::from_value(card.input.clone()).unwrap();
    assert_eq!((asked.service_name.as_str(), asked.price_micros_per_hour), ("Fake", Some(HOUR)));
    assert!(asked.status.reached && asked.status.left_micros == 0);
    let status = world.cost().await.limit.unwrap();
    assert!(status.reached && status.spent_micros + status.held_micros == HOUR, "{status:?}");
    assert_eq!(world.service.calls(Op::Create), 1);

    // Working, sleeping, waking and joining: nothing asks.
    world.works(first, "say more", "more").await;
    world.sleeps(first).await;
    world.works(first, "say awake", "awake").await;
    let joined = world.thread_in(Some(world.box_of(first).await), "say joined").await;
    world.says(joined, "joined").await;
    assert_eq!(world.service.calls(Op::Create), 1);

    world.answer(&card, json!({ "allow_once": true })).await;
    world.says(second, "two").await;
    // Once: the next one asks again, and a limit that wouldn't let it through isn't taken.
    let third = world.thread("say three").await;
    let card = world.card(third, SANDBOX_LIMIT_TOOL).await;
    let mut low = serde_json::to_value(ApprovalDecision::Submit { response: json!({ "limit_micros": 2 * HOUR }) }).unwrap();
    low["approval_id"] = json!(card.id);
    assert_eq!(subject(&world.refused("approvals.respond", low).await), sandbox_subjects::MONTHLY_LIMIT);
    world.answer(&card, json!({ "limit_micros": 4 * HOUR })).await;
    world.says(third, "three").await;
    assert_eq!(world.service.calls(Op::Create), 3);
    assert_eq!(world.home.state.settings.get().sandboxes.monthly_limit.unwrap().micros, 4 * HOUR);
    assert!(!world.cost().await.limit.unwrap().reached);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_no_at_the_limit_keeps_the_message_and_a_deleted_sandbox_asks_too() {
    let world = World::kept().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    world.saved_since(first, None).await;
    world.delete(first).await;
    world.reaches(first, SandboxStage::Deleted).await;
    world.limit(0).await;
    world.send(first, "say two").await;
    let card = world.card(first, SANDBOX_LIMIT_TOOL).await;
    world.respond(&card, ApprovalDecision::Deny { reason: None }).await;
    world.reaches(first, SandboxStage::Failed).await;
    let problem = world.sandbox(first).await.problem.unwrap();
    assert_eq!(problem.subject.as_deref(), Some(sandbox_subjects::MONTHLY_LIMIT));
    assert_eq!(world.waiting(first), 1);
    assert_eq!((world.service.calls(Op::Create), agent_steps(&world)), (1, 1), "nothing ran");

    // Try again asks again.
    world.call("sandbox.retry", json!({ "thread_id": first })).await;
    world.card(first, SANDBOX_LIMIT_TOOL).await;
    // Someone turns the limit off instead of answering: the question goes, and the message is on its way.
    let mut settings = world.home.state.settings.get();
    settings.sandboxes.monthly_limit = None;
    world.call("settings.update", json!({ "settings": settings })).await;
    let got = world.says(first, "two").await;
    assert!(got.pending_approvals.is_empty());
    assert_eq!(asked(&got), ["say one", "say two"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_starts_at_once_do_not_both_slip_under_the_limit() {
    let world = World::new().await;
    world.limit(HOUR).await;
    let (first, second) = tokio::join!(world.thread("say here"), world.thread("say here"));
    let mut asking = None;
    world
        .eventually("one runs and one asks", async || {
            let (one, two) = (world.get(first).await, world.get(second).await);
            let runs = said(&one).len() + said(&two).len();
            asking = one.pending_approvals.first().or(two.pending_approvals.first()).cloned();
            runs == 1 && asking.is_some()
        })
        .await;
    assert_eq!(world.service.calls(Op::Create), 1);
    world.answer(&asking.unwrap(), json!({ "allow_once": true })).await;
    for id in [first, second] {
        world.says(id, "here").await;
    }
    assert_eq!(world.service.calls(Op::Create), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn no_box_is_prepared_at_the_limit() {
    let world = World::fresh().await;
    world.approve(&[("Install", "true")]).await;
    world.limit(HOUR).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let row = PreparedBoxRow {
        id: Uuid::now_v7(),
        service: fake::ID.into(),
        project_id: world.project.id,
        service_box_id: None,
        name: "kybern-prepared-test".into(),
        state: PreparedState::Building,
        setup_hash: None,
        daemon_version: None,
        problem: None,
        created_at: chrono::Utc::now(),
        built_at: None,
        deleted_at: None,
        data: json!({}),
    };
    assert_eq!(cost::admit_prepared(&world.home.state.orchestrator, row, None).unwrap(), None);
    assert!(world.prepared_boxes().await.is_empty());
    assert_eq!(world.service.calls(Op::Create), 1);
    // More room, and it happens by itself.
    world.limit(10 * HOUR).await;
    let next = world.thread("say two").await;
    world.says(next, "two").await;
    world.prepared_after(None).await;
}
