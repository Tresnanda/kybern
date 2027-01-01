//! Every way out of a box that costs money, and the boxes that nobody would notice, as a client of the home machine sees
//! them.

use kybern_store::SandboxServiceRow;

use super::*;

impl World {
    async fn there(&self) -> Vec<String> {
        self.service.list().await.unwrap().into_iter().map(|info| info.id).collect()
    }

    pub(super) fn row(&self, box_id: Uuid) -> SandboxBoxRow {
        self.home.state.store.sandbox_box(box_id).unwrap().unwrap()
    }

    fn connected_as(&self, account: &str) {
        let row = SandboxServiceRow {
            service: fake::ID.into(),
            account: Some(json!({ "label": account })),
            problem: None,
            connected_at: chrono::Utc::now(),
            checked_at: None,
            data: json!({}),
        };
        self.home.state.store.sandbox_service_put(&row).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_cannot_be_saved_is_deleted_only_by_naming_what_is_lost() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.works(id, "write kept.txt words\nsay two", "two").await;
    let box_id = world.box_of(id).await;
    world.spoil_saves(box_id, id);
    world.send(id, "write lost.txt words\nsay three").await;
    world.says(id, "three").await;
    assert!(!world.info(id).await.deleting);
    world.delete(id).await;
    let failures = || world.row(box_id).data["life"]["threads"][id.to_string()]["save"]["failures"].as_u64().unwrap();
    for _ in 0..3 {
        let before = failures();
        world.pass(24 * 60);
        world.eventually("it is tried again", async || failures() > before).await;
    }
    assert_eq!(world.service.calls(Op::Delete), 0, "nothing deletes it by itself");

    let info = world.info(id).await;
    assert_eq!(info.unsaved_work, [SandboxUnsavedWork { thread_id: id, saved_at: info.saved_at }]);
    assert!(info.saved_at.is_some() && info.deleting);
    assert!(world.notices(id).await.iter().any(|text| text.contains("delete it again")), "it says how to get rid of it");
    let named =
        |saved_at: Value| json!({ "thread_id": id, "threads": [id], "without_saving": [{ "thread_id": id, "saved_at": saved_at }] });
    let another = json!({ "thread_id": id, "threads": [id], "without_saving": [{ "thread_id": Uuid::now_v7() }] });
    // A screen that showed less than what would be lost, or something else.
    for stale in [named(json!(chrono::Utc::now())), another] {
        let refused = world.refused("sandbox.delete", stale).await;
        assert_eq!(refused.problem().unwrap().kind, ProblemKind::Conflict);
    }
    assert_eq!(world.service.calls(Op::Delete), 0);

    world.call("sandbox.delete", named(json!(info.saved_at))).await;
    world.reaches(id, SandboxStage::Deleted).await;
    assert!(world.there().await.is_empty());
    assert!(world.notices(id).await.iter().any(|text| text.contains("deleted without saving")));
    // It goes on from the last save.
    world.send(id, "say four").await;
    world.says(id, "four").await;
    let folder = world.folder(id).await;
    assert!(folder.join("kept.txt").exists() && !folder.join("lost.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_nobody_can_reach_in_the_middle_of_a_turn_can_be_deleted() {
    let world = World::kept().await;
    let id = world.thread("say one\nwait never").await;
    world.service.script.reached("never").await;
    let wire = world.service.wire(world.box_of(id).await);
    wire.refuse(true);
    wire.cut();
    world.eventually("its work is not saved", async || !world.info(id).await.unsaved_work.is_empty()).await;
    world.delete(id).await;
    let info = world.info(id).await;
    // The start of its work can have been saved before the connection ended.
    let lost = info.unsaved_work;
    assert_eq!(lost, [SandboxUnsavedWork { thread_id: id, saved_at: info.saved_at }]);
    world.call("sandbox.delete", json!({ "thread_id": id, "threads": [id], "without_saving": lost })).await;
    world.reaches(id, SandboxStage::Deleted).await;
    assert!(world.there().await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_project_goes_only_after_its_sandboxes() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    let title = world.get(id).await.thread.title;
    let refused = world.refused("projects.remove", json!({ "project_id": world.project.id })).await;
    let problem = refused.problem().unwrap();
    assert_eq!(problem.subject.as_deref(), Some(sandbox_subjects::PROJECT_HAS_BOXES));
    assert!(problem.hint.unwrap().contains(&title));
    assert_eq!(problem.action.unwrap().params, Some(json!({ "threads": [id] })), "a client leads there");
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    world.call("projects.remove", json!({ "project_id": world.project.id })).await;
    assert!(world.there().await.is_empty());
}

/// A thread whose box was made although the service never said so. It makes no other one until [`FakeService::recover`]:
/// the second of the calls below can still be on its way.
async fn unanswered(world: &World, text: &str) -> ThreadId {
    let before = world.there().await.len();
    world.service.work(Op::Create);
    world.service.lose_answer(Op::Create);
    // The new thread and its first message each ask for the box.
    for _ in 0..4 {
        world.service.fail(Op::Create, ServiceErrorKind::OutOfCredit);
    }
    let id = world.thread(text).await;
    world.reaches(id, SandboxStage::Failed).await;
    assert_eq!(world.there().await.len(), before + 1);
    assert_eq!(world.row(world.box_of(id).await).service_box_id, None);
    id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_whose_creation_was_never_answered_is_looked_after_or_deleted() {
    let world = World::kept().await;
    let first = unanswered(&world, "say one").await;
    left::sweep(&world.home.state).await;
    world.says(first, "one").await;
    assert_eq!(world.there().await.len(), 1);
    world.service.recover(Op::Create);

    let second = unanswered(&world, "say two").await;
    world.delete(second).await;
    world.reaches(second, SandboxStage::Deleted).await;
    world.eventually("it is deleted at the service", async || world.there().await.len() == 1).await;
    world.service.recover(Op::Create);
    // The message that waited for it makes no new one. It is still there, and goes with the next.
    world.send(second, "say three").await;
    assert_eq!(said(&world.says(second, "three").await), ["two", "three"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_a_deletion_missed_goes_and_a_strangers_box_stays() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    let box_id = world.box_of(id).await;
    world.service.miss_deletion();
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    let ours = world.there().await;
    assert_eq!(ours.len(), 1);
    let living = world.thread("say two").await;
    world.says(living, "two").await;
    let mut kept = vec![world.row(world.box_of(living).await).service_box_id.unwrap()];
    // Another Kybern's box, and copies somebody made of two of ours, labels included.
    for label in [Uuid::now_v7(), box_id, world.box_of(living).await] {
        kept.push(world.service.stranger(label).await);
    }
    kept.sort();

    left::sweep(&world.home.state).await;
    let mut there = world.there().await;
    there.sort();
    assert_eq!(there, kept);
    assert!(!kept.contains(&ours[0]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_only_seemed_gone_is_not_deleted_with_unsaved_work() {
    let world = World::kept().await;
    let id = world.thread("say one\nwait never").await;
    world.service.script.reached("never").await;
    let box_id = world.box_of(id).await;
    world.eventually("its work is not saved", async || !world.info(id).await.unsaved.is_empty()).await;
    world.service.fail(Op::State, ServiceErrorKind::BoxGone);
    world.service.wire(box_id).cut();
    world.reaches(id, SandboxStage::Deleted).await;
    for _ in 0..2 {
        left::sweep(&world.home.state).await;
    }
    assert_eq!(world.there().await.len(), 1);
    let told = world.notices(id).await.into_iter().filter(|text| text.contains("still exists at Fake")).count();
    assert_eq!(told, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deletion_that_was_cut_short_does_not_count_once_the_box_works_again() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    world.sleeps(id).await;
    let box_id = world.box_of(id).await;
    // As if this machine went off right before it asked the service.
    world.home.state.store.sandbox_box_update(box_id, |row| row.data["deleting"] = true.into()).unwrap();
    world.send(id, "say two\nwait never").await;
    world.service.script.reached("never").await;
    world.until("the turn is known here", id, |got| said(got).len() == 2).await;
    // The service is wrong about it for a moment.
    world.service.fail(Op::State, ServiceErrorKind::BoxGone);
    world.service.wire(box_id).cut();
    world.reaches(id, SandboxStage::Deleted).await;
    assert!(world.notices(id).await.iter().any(|text| text.contains("is lost")));
    left::sweep(&world.home.state).await;
    assert_eq!(world.there().await.len(), 1, "its work is only there");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_of_another_account_is_kept_until_that_account_is_back() {
    let world = World::kept().await;
    world.connected_as("first@example.com");
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    world.sleeps(id).await;
    world.connected_as("second@example.com");
    world.send(id, "say two").await;
    world.reaches(id, SandboxStage::Failed).await;
    let problem = world.sandbox(id).await.problem.unwrap();
    assert!(problem.title.unwrap().contains("belongs to another"));
    let refused = world.refused("sandbox.delete", json!({ "thread_id": id, "threads": [id] })).await;
    assert_eq!(subject(&refused), sandbox_subjects::NOT_CONNECTED);
    let left = left::left_behind(&world.home.state, fake::ID, true).unwrap().unwrap();
    assert!(left.hint.unwrap().contains("first@example.com"));

    world.connected_as("first@example.com");
    assert!(left::left_behind(&world.home.state, fake::ID, true).unwrap().is_none());
    world.home.state.sandboxes.message_waits(id);
    world.says(id, "two").await;
    assert_eq!(world.box_of(id).await, box_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn whoever_asks_while_a_box_falls_asleep_wakes_it_again() {
    // Without the keeper: nobody else announces what waits.
    let world = World::new().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    let handle = lock(&world.home.state.sandboxes.boxes).get(&box_id).cloned().unwrap();
    for request in [true, false] {
        let hold = world.service.hold(Op::Sleep);
        let sandboxes = world.home.state.sandboxes.clone();
        let sleep = tokio::spawn(async move { sandboxes.sleep(box_id).await });
        hold.reached().await;
        let asked = async {
            if request {
                world.call("threads.files.write", json!({ "thread_id": id, "path": "readme.md", "content": "words" })).await;
            } else {
                world.send(id, "say two").await;
                world.says(id, "two").await;
            }
        };
        let goes_on = async {
            eventually("somebody asks", WAIT, || handle.wanted.load(Ordering::SeqCst)).await;
            hold.go();
        };
        tokio::join!(asked, goes_on);
        sleep.await.unwrap().unwrap();
    }
    assert_eq!(std::fs::read_to_string(world.folder(id).await.join("readme.md")).unwrap(), "words");
}
