//! A box gets the user's skills without holding up the agent, and its disk grows before it is full. The skills really
//! travel to the fake service's boxes, and each trip to a box is counted.

use super::*;
use crate::sandbox::project_files::{hold, trips};
use crate::sandbox::service::{DiskGrowth, ServiceErrorKind};

const SECRET: &str = "made-up-secret-value";
const SMALL: usize = 60;

fn read(path: impl AsRef<Path>) -> Vec<u8> {
    std::fs::read(path.as_ref()).unwrap_or_else(|error| panic!("{}: {error}", path.as_ref().display()))
}

/// `small` skills of a few bytes, one with a secret beside it, and `large` ones larger than a bundle takes.
fn skills(world: &World, small: usize, large: usize) -> Vec<Vec<u8>> {
    let home = world.cluster.dir.path().join("someone");
    for n in 0..small {
        let dir = home.join(format!(".claude/skills/small-{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), format!("small skill {n}\n")).unwrap();
    }
    std::fs::write(home.join(".claude/skills/small-0/.env"), SECRET).unwrap();
    let mut data = Vec::new();
    for n in 0..large {
        let dir = home.join(format!(".claude/skills/large-{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), "large").unwrap();
        // Doesn't compress, and goes in several pieces.
        let bytes: Vec<u8> = (0..200 * 1024 / 16).flat_map(|_| *Uuid::new_v4().as_bytes()).collect();
        std::fs::write(dir.join("data.bin"), &bytes).unwrap();
        data.push(bytes);
    }
    world.home.state.skill_homes.set(Default::default(), home);
    data
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn small_skills_go_together_and_large_ones_follow_the_agent_whole() {
    let world = World::fresh().await;
    let large = skills(&world, SMALL, 2);
    let held = hold::large_skills(&world.home.state.paths.root);
    world.approve(&[]).await;
    let id = world.thread("say one").await;

    // The agent works while the large skills still wait.
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    let in_box = world.service.work_dir(box_id).await.join(".claude/skills");
    for n in 0..SMALL {
        assert_eq!(read(in_box.join(format!("small-{n}/SKILL.md"))), format!("small skill {n}\n").into_bytes());
    }
    assert!(!in_box.join("small-0/.env").exists(), "what looks like a secret stays at home");
    assert!(!in_box.join("large-0").exists() && !in_box.join("large-1").exists(), "the agent didn't wait for them");
    let before = trips::take(box_id);
    eprintln!("before the agent, {SMALL} small skills and the project: {before:?}");
    assert!(before.requests < 12, "a few trips, not one or two for each skill: {before:?}");
    let steps = serde_json::to_string(&world.home.state.store.events_for_thread(id).unwrap()).unwrap();
    assert!(steps.contains("\"copying_skills\""), "the thread says what it waits for");

    // Each arrives whole, or not at all.
    held.add_permits(64);
    world
        .eventually("the large skills arrived", async || {
            (0..large.len())
                .all(|n| in_box.join(format!("large-{n}/data.bin")).exists() && in_box.join(format!("large-{n}/SKILL.md")).exists())
        })
        .await;
    for (n, bytes) in large.iter().enumerate() {
        assert!(read(in_box.join(format!("large-{n}/data.bin"))) == *bytes, "large-{n} is whole");
    }
    let behind = trips::take(box_id);
    eprintln!("behind the agent, 2 large skills: {behind:?}");

    // Another thread in the same box sends nothing again.
    let joined = world.thread_in(Some(box_id), "say two").await;
    world.says(joined, "two").await;
    let again = trips::take(box_id);
    eprintln!("a second thread in the box: {again:?}");
    assert!(again.bytes < 64 * 1024, "no skill went again: {again:?}");

    // The prepared box has every skill, the large ones too, and no secret.
    let (_, dir) = world.prepared_after(None).await;
    assert!(read(dir.join(".claude/skills/large-1/data.bin")) == large[1]);
    assert!(dir.join(".claude/skills/small-59/SKILL.md").exists() && !dir.join(".claude/skills/small-0/.env").exists());
}

fn disk(free_gb: f64, total_gb: u32) -> BoxDisk {
    BoxDisk { free_bytes: (free_gb * disk::GB as f64) as u64, total_bytes: u64::from(total_gb) * disk::GB }
}

fn notices(world: &World, id: ThreadId) -> Vec<Problem> {
    let events = world.home.state.store.events_for_thread(id).unwrap();
    let problems = events.into_iter().filter_map(|event| match event.payload {
        EventPayload::ProviderNotice { problem: Some(problem), .. } if problem.subject.as_deref() == Some(sandbox_subjects::DISK_FULL) => {
            Some(problem)
        }
        _ => None,
    });
    problems.collect()
}

/// What waits for the agent's next message in the box.
async fn told(world: &World, id: ThreadId) -> String {
    let daemon = world.service.daemon(world.box_of(id).await).await.expect("a running box");
    daemon.store.meta_get(&format!("sandbox_note:{id}")).unwrap().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disk_that_runs_low_grows_in_steps_up_to_a_bound_and_says_once_when_it_cannot() {
    let world = World::kept().await;
    world.service.set_capabilities(|can| can.grow_disk = Some(DiskGrowth { most_gb: 60, micros_per_gb_hour: Some(110) }));
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    let state = &world.home.state;
    let row = || state.store.sandbox_box(box_id).unwrap().unwrap();

    // The keeper's look at the box sees its disk; plenty is free.
    world.service.disk(box_id, 15.0, 20).await;
    world.pass(0);
    world.eventually("the disk was seen", async || row().data["disk"]["first_gb"] == 20).await;
    assert_eq!(world.service.calls(Op::GrowDisk), 0);

    // Low: it grows, by itself.
    world.service.disk(box_id, 2.0, 20).await;
    world.pass(0);
    world.eventually("the disk grew", async || world.service.calls(Op::GrowDisk) == 1).await;
    assert_eq!(row().data["disk"]["asked_gb"], 40);
    assert_eq!(disk::grown_gb(&row()), 20, "the growth is what costs");

    // Each size is asked for once, and a step never passes the bound.
    disk::seen(state, box_id, disk(3.0, 20)).await;
    assert_eq!(world.service.calls(Op::GrowDisk), 1, "40 GB was asked for already");
    disk::seen(state, box_id, disk(3.0, 40)).await;
    assert_eq!((world.service.calls(Op::GrowDisk), row().data["disk"]["asked_gb"].clone()), (2, json!(60)));
    assert!(notices(&world, id).is_empty());

    // At the bound: the thread says so once, and the agent hears it before its next message.
    disk::seen(state, box_id, disk(3.0, 60)).await;
    disk::seen(state, box_id, disk(2.5, 60)).await;
    let said = notices(&world, id);
    assert_eq!(said.len(), 1, "once");
    assert_eq!(said[0].title.as_deref(), Some("This sandbox is almost out of disk space"));
    assert_eq!(said[0].hint.as_deref(), Some("It already has 60 GB, the most Kybern asks for. Delete build output you don't need."));
    assert!(told(&world, id).await.contains("can't grow. Delete build output"));
    assert_eq!(world.service.calls(Op::GrowDisk), 2);

    // Room again, then low again: said again.
    disk::seen(state, box_id, disk(30.0, 60)).await;
    disk::seen(state, box_id, disk(1.0, 60)).await;
    assert_eq!(notices(&world, id).len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disk_the_service_wont_grow_is_said_once_and_a_busy_service_is_asked_again() {
    let world = World::new().await;
    world.service.set_capabilities(|can| can.grow_disk = Some(DiskGrowth { most_gb: 200, micros_per_gb_hour: None }));
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    let state = &world.home.state;

    // Busy for a moment: nobody is told, and the next look asks again.
    world.service.fail(Op::GrowDisk, ServiceErrorKind::RateLimited);
    disk::seen(state, box_id, disk(1.0, 20)).await;
    assert!(notices(&world, id).is_empty());
    // The plan has no larger disk: said once, and never asked again for that size.
    world.service.fail(Op::GrowDisk, ServiceErrorKind::PlanLimit);
    disk::seen(state, box_id, disk(1.0, 20)).await;
    disk::seen(state, box_id, disk(0.5, 20)).await;
    assert_eq!(world.service.calls(Op::GrowDisk), 2);
    let said = notices(&world, id);
    assert_eq!(said.len(), 1);
    assert!(said[0].hint.as_deref().unwrap().contains("didn't make it larger, often because of the plan"), "{said:?}");

    // A service that never grows a disk says so without asking.
    world.service.set_capabilities(|can| can.grow_disk = None);
    let other = world.thread("say two").await;
    world.says(other, "two").await;
    let other_box = world.box_of(other).await;
    disk::seen(state, other_box, disk(1.0, 20)).await;
    assert_eq!(world.service.calls(Op::GrowDisk), 2);
    assert!(notices(&world, other)[0].hint.as_deref().unwrap().contains("can't make it larger"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_prepared_box_whose_connection_ends_goes_on_where_it_stopped() {
    let world = World::fresh().await;
    let large = skills(&world, SMALL, 2);
    let held = hold::large_skills(&world.home.state.paths.root);
    world.approve(&[]).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    // The thread's box gets its large skills first; the prepared box waits for that.
    held.add_permits(2);
    let in_box = world.service.work_dir(world.box_of(id).await).await.join(".claude/skills");
    world.eventually("the thread's box has its skills", async || in_box.join("large-1/data.bin").exists()).await;
    let prepared = async || world.home.state.store.sandbox_prepared(None).unwrap().into_iter().find(|row| row.service_box_id.is_some());
    world
        .eventually("the prepared box has its small skills", async || match prepared().await {
            Some(row) => world.service.work_dir(row.id).await.join(".claude/skills/small-59/SKILL.md").exists(),
            None => false,
        })
        .await;
    let row = prepared().await.unwrap();
    trips::take(row.id);

    // The connection ends in the middle: a new one goes on, in the same box, without what is there already.
    world.service.wire(row.id).cut();
    held.add_permits(64);
    let (_, dir) = world.prepared_after(None).await;
    assert_eq!(world.home.state.store.sandbox_prepared(None).unwrap()[0].id, row.id, "the same box");
    assert_eq!(world.service.calls(Op::Create), 2);
    assert!(read(dir.join(".claude/skills/large-1/data.bin")) == large[1]);
    let after = trips::take(row.id);
    eprintln!("after the cut: {after:?}");
    assert!(after.bytes < 2 * 220 * 1024, "only the large skills went, once: {after:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_prepared_box_that_failed_for_a_moment_is_made_again_soon() {
    let world = World::fresh().await;
    skills(&world, 1, 1);
    let held = hold::large_skills(&world.home.state.paths.root);
    world.approve(&[]).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    // The service can't be reached when the prepared box is asked for.
    world.service.fail(Op::Create, ServiceErrorKind::Unreachable);
    held.add_permits(64);
    world.prepared_after(None).await;
    assert_eq!(world.service.calls(Op::Create), 3, "the thread's box, the try that failed, and the one again");
}
