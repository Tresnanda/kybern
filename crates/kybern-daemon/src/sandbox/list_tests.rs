//! The list of the sandboxes themselves, as a client of the home machine sees it.

use kybern_store::RunningRow;

use super::*;

/// A time zone where it is about noon: the hours a test lets pass never end in another month, where the cost starts again.
fn midday() -> String {
    // The names in `Etc` count the other way round: `Etc/GMT-3` is three hours ahead.
    format!("Etc/GMT{:+}", i64::from(chrono::Timelike::hour(&chrono::Utc::now())) - 12)
}

impl World {
    pub(super) async fn list(&self) -> Vec<SandboxListItem> {
        let got = self.call("sandboxes.list", json!({ "time_zone": midday() })).await;
        serde_json::from_value::<SandboxesListResult>(got).unwrap().sandboxes
    }

    async fn only(&self) -> SandboxListItem {
        let [one] = <[_; 1]>::try_from(self.list().await).unwrap();
        one
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_is_listed_once_with_everyone_who_uses_it() {
    let world = World::kept().await;
    let mut changes = world.home.state.sandboxes.subscribe_list();
    let first = world.thread("say one\nwait here").await;
    world.service.script.reached("here").await;
    tokio::time::timeout(WAIT, changes.changed()).await.expect("clients hear of it").unwrap();
    let box_id = world.box_of(first).await;
    let second = world.thread_in(Some(box_id), "say two").await;
    world.says(second, "two").await;
    world.pass(60);
    let mut one = world.only().await;
    world
        .eventually("the hour is counted", async || {
            one = world.only().await;
            !one.cost.at_least && one.cost.running_seconds >= 3600
        })
        .await;
    assert_eq!((one.box_id, one.name.as_deref(), one.service.as_str()), (box_id, Some("app-1"), fake::ID));
    assert_eq!((one.project_id, one.project_name.as_deref(), one.prepared), (world.project.id, Some("app"), false));
    assert_eq!((one.cpus, one.memory_mb, one.price_micros_per_hour), (Some(2), Some(4096), Some(50_000)));
    assert_eq!(one.state, SandboxListState::Working);
    let used: Vec<_> = one.used_by.iter().map(|one| (one.thread_id, one.inside, one.agents.len())).collect();
    assert_eq!(used, [(first, true, 0), (second, true, 0)]);

    // What one of its threads knows of its screen is true for everybody. The machine of this test may have a screen itself.
    let tells = |id, screen| {
        let change = |thread: &mut Thread| {
            thread.sandbox.as_mut().unwrap().screen = screen;
            true
        };
        world.home.state.orchestrator.update_sandbox(id, change).unwrap();
    };
    tells(first, None);
    tells(second, None);
    assert_eq!(world.only().await.screen, None);
    tells(second, Some(SandboxScreen::Shared));
    assert_eq!(world.only().await.screen, Some(SandboxScreen::Shared));

    world.service.script.open("here");
    world.says(first, "one").await;
    world.eventually("nobody works", async || world.only().await.state == SandboxListState::On).await;
    for id in [first, second] {
        world.saved_since(id, None).await;
    }
    world.sleeps(first).await;
    world.eventually("it sleeps", async || world.only().await.state == SandboxListState::Asleep).await;
    world.delete(first).await;
    world.eventually("it is gone", async || world.list().await.is_empty()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn the_prepared_box_comes_last_and_is_made_again_after_it_was_deleted() {
    let world = World::fresh().await;
    world.keep();
    world.approve(&[("Install", "true")]).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.prepared_after(None).await;
    let list = world.list().await;
    let [first, prepared] = list.as_slice() else { panic!("{list:#?}") };
    assert_eq!((first.prepared, prepared.prepared, prepared.name.as_deref()), (false, true, Some("app-template")));
    assert_eq!((prepared.state, prepared.used_by.len(), prepared.cpus), (SandboxListState::Asleep, 0, Some(2)));

    world.call("sandboxes.prepared.delete", json!({ "box_id": prepared.box_id })).await;
    assert!(world.prepared_boxes().await.is_empty(), "it is gone at the service");
    assert_eq!(world.list().await.len(), 1);
    // Twice is no error, and a person's sandbox is none of these.
    for box_id in [prepared.box_id, first.box_id] {
        world.call("sandboxes.prepared.delete", json!({ "box_id": box_id })).await;
    }
    assert_eq!(world.list().await.len(), 1);

    let next = world.thread("say two").await;
    world.says(next, "two").await;
    world.prepared_after(None).await;
    assert!(world.list().await.last().unwrap().prepared, "the next new sandbox has another one made");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_costs_by_the_day_in_the_time_zone_of_the_person() {
    let world = World::new().await;
    let at = |text: &str| text.parse::<chrono::DateTime<chrono::Utc>>().unwrap();
    let ran = |from: &str, to: &str| {
        let running = RunningRow {
            box_id: Uuid::now_v7(),
            service: fake::ID.into(),
            project_id: world.project.id,
            size: None,
            price_micros_per_hour: Some(50_000),
            currency: Some("USD".into()),
            started_at: at(from),
            seen_at: at(to),
            ended_at: None,
            at_least: false,
        };
        world.home.state.store.sandbox_running_start(&running).unwrap();
        world.home.state.store.sandbox_running_end(running.box_id, at(to)).unwrap();
    };
    // Berlin's clocks go back on 25 October, a day of 25 hours, and its November begins at 23:00 UTC.
    ran("2026-10-24T20:00:00Z", "2026-10-26T00:00:00Z");
    ran("2026-10-31T22:00:00Z", "2026-11-01T01:00:00Z");
    let days = |since: &str, until: &str, zone: &str| {
        let days = cost::days(&world.home.state.orchestrator, at(since), at(until), Some(zone)).unwrap();
        let days = days.into_values().flatten().map(|day| (day.date, day.cost.running_seconds / 3600, day.cost.amounts[0].micros));
        days.collect::<Vec<_>>()
    };
    let day = |date: &str, hours: i64| (date.to_string(), hours, hours * 50_000);
    let (october, november) = ("2026-09-30T22:00:00Z", "2026-10-31T23:00:00Z");
    assert_eq!(
        days(october, november, "Europe/Berlin"),
        [day("2026-10-24", 2), day("2026-10-25", 25), day("2026-10-26", 1), day("2026-10-31", 1)]
    );
    assert_eq!(days(november, "2026-11-30T00:00:00Z", "Europe/Berlin"), [day("2026-11-01", 2)]);
    assert_eq!(days("2026-10-31T00:00:00Z", "2026-11-30T00:00:00Z", "UTC"), [day("2026-10-31", 2), day("2026-11-01", 1)]);

    // The answer of `sandboxes.cost` has them for all sandboxes together.
    let range = json!({ "since": october, "until": november, "time_zone": "Europe/Berlin" });
    let cost: SandboxesCostResult = serde_json::from_value(world.call("sandboxes.cost", range).await).unwrap();
    assert_eq!(cost.days.iter().map(|day| day.cost.running_seconds).sum::<i64>(), cost.total.running_seconds);
    assert_eq!((cost.days.len(), cost.total.amounts[0].micros), (4, 29 * 50_000));
}
