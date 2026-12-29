//! Boxes that stop without warning, at the worst moments. Every fake box stops like this, also in the other tests: here
//! it happens in the middle of something, or costs what the box had not written to its disk.

use super::*;

/// The turns that began here and never ended.
fn open_turns(world: &World, id: ThreadId) -> usize {
    let events = world.home.state.store.events_for_thread(id).unwrap();
    let of = |ends: fn(&EventPayload) -> bool| -> BTreeSet<_> {
        events.iter().filter(|event| ends(&event.payload)).filter_map(|event| event.turn_id).collect()
    };
    let ended = of(|payload| matches!(payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. }));
    of(|payload| matches!(payload, EventPayload::TurnStarted { .. })).difference(&ended).count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_daemon_that_dies_in_a_turn_is_started_again() {
    let world = World::new().await;
    let id = world.thread("write one.txt first\nsay one\nwait gate").await;
    world.service.script.reached("gate").await;
    world.until("the turn is known here", id, |got| said(got) == ["one"]).await;
    world.service.daemon_dies(world.box_of(id).await).await;
    // Nobody asks for the box: it was awake, so it is looked after.
    world.until("the turn ended", id, |got| got.thread.status == ThreadStatus::Idle && open_turns(&world, id) == 0).await;
    world.send(id, "say two").await;
    assert_eq!(said(&world.says(id, "two").await), ["one", "two"]);
    let file = world.call("threads.files.read", json!({ "thread_id": id, "path": "one.txt" })).await;
    assert_eq!(file["content"], "first\n");
    assert_eq!(world.service.calls(Op::Wake), 1, "the box never slept");
    world.same_as_box(id).await;
}

/// The box numbers what it does now like what it lost. All of it has to arrive, however far the box is by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_lost_its_last_moments_goes_on_from_there() {
    let world = World::new().await;
    let id = world.thread("say one\nwait gate").await;
    world.service.script.reached("gate").await;
    let box_id = world.box_of(id).await;
    let waits = json!({ "thread_id": id, "id": Uuid::now_v7(), "message": UserMessage::text("say later") });
    world.call("queue.add", waits).await;
    let there = world.service.daemon(box_id).await.unwrap();
    eventually("it waits in the box", WAIT, || there.store.queue_list(Some(id)).unwrap().len() == 1).await;
    world.service.has_written(box_id).await;
    world.service.script.open("gate");
    world.says(id, "later").await;

    world.service.falls_asleep(box_id).await;
    world.until("it sleeps", id, |got| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Asleep).await;
    let connecting = world.service.hold(Op::OpenLink);
    world.send(id, "say again").await;
    connecting.reached().await;
    // It starts on the message that it still has before anybody connects, and needs a sign-in for it.
    let there = world.service.daemon(box_id).await.unwrap();
    let words = |state: &AppState| conversation(&state.store.events_for_thread(id).unwrap());
    let turns = || {
        let events = there.store.events_for_thread(id).unwrap();
        events.iter().filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. })).count()
    };
    eventually("it does that again", WAIT, || turns() == 2).await;
    connecting.go();
    world.says(id, "again").await;
    eventually("everything the box did is here", WAIT, || {
        let here = words(&world.home.state);
        // The message is in the conversation once, whoever answers it again.
        words(&there).iter().filter(|event| event["event"]["message"]["parts"][0]["text"] != "say later").all(|event| here.contains(event))
    })
    .await;
    assert_eq!(open_turns(&world, id), 0);
    let got = world.get(id).await;
    assert_eq!(
        (asked(&got), said(&got)),
        (
            vec!["say one\nwait gate".into(), "say later".into(), "say again".into()],
            ["one", "later", "later", "again"].map(String::from).to_vec()
        )
    );
    let failed = world.home.state.store.events_for_thread(id).unwrap();
    assert!(!failed.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })), "it waited for the sign-in");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_the_box_forgot_ends_here_and_the_thread_says_why() {
    let world = World::kept().await;
    let id = world.thread("write kept.txt yes\nsay one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    let box_id = world.box_of(id).await;
    world.service.has_written(box_id).await;
    world.send(id, "write lost.txt no\nsay two\nwait never").await;
    world.until("the turn is known here", id, |got| said(got).len() == 2).await;
    assert_eq!(open_turns(&world, id), 1);
    world.service.falls_asleep(box_id).await;
    world.works(id, "say three", "three").await;
    assert_eq!(said(&world.get(id).await), ["one", "two", "three"], "what was seen stays");
    assert_eq!(open_turns(&world, id), 0);
    assert!(world.notices(id).await.iter().any(|text| text.contains("stopped without warning")));
    let folder = world.folder(id).await;
    assert!(folder.join("kept.txt").exists() && !folder.join("lost.txt").exists());
    // It sleeps and can be deleted like any other: nothing waits for the turn that is gone.
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_save_and_a_restore_that_the_box_died_in_are_made_again() {
    let world = World::kept().await;
    let id = world.thread("say ready").await;
    world.says(id, "ready").await;
    world.saved_since(id, None).await;
    let before = world.info(id).await.saved_at;
    world.send(id, "write work.txt done\nsay one").await;
    world.until("the turn is over", id, |got| said(got).len() == 2).await;
    world.service.daemon_dies(world.box_of(id).await).await;
    world
        .eventually("the work is saved", async || {
            world.pass(1);
            let info = world.info(id).await;
            info.saved_at > before && info.unsaved.is_empty()
        })
        .await;
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;

    world.send(id, "say two").await;
    let restoring = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().unwrap().step == Some(SandboxStep::Restoring);
    world.until("it is put back", id, |got| restoring(got) || said(got).len() == 3).await;
    world.service.daemon_dies(world.box_of(id).await).await;
    world.says(id, "two").await;
    let folder = world.folder(id).await;
    assert_eq!(std::fs::read_to_string(folder.join("work.txt")).unwrap(), "done\n");
    let asked = world.service.script.sessions().last().unwrap().resume_session_id.clone();
    assert!(asked.is_some(), "the agent goes on in its conversation");
}
