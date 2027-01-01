//! What sandboxes are called, as a client of the home machine and the service see it.

use super::*;

impl World {
    async fn name(&self, id: ThreadId) -> Option<String> {
        self.sandbox(id).await.name
    }

    /// The names of the boxes at the service.
    async fn at_service(&self) -> Vec<String> {
        let mut names: Vec<_> = self.service.list().await.unwrap().into_iter().map(|one| one.name).collect();
        names.sort();
        names
    }

    async fn is_called(&self, id: ThreadId, name: &str) {
        self.until(name, id, |got| got.thread.sandbox.as_ref().unwrap().name.as_deref() == Some(name)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_sandbox_has_its_projects_name_and_the_lowest_free_number() {
    let world = World::kept().await;
    let first = world.thread("say one").await;
    assert_eq!(world.name(first).await.as_deref(), Some("app-1"), "known before the service answers");
    world.says(first, "one").await;
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    // A thread that joins a box shows the same name.
    let joined = world.thread_in(Some(world.box_of(second).await), "say three").await;
    world.says(joined, "three").await;
    assert_eq!((world.name(second).await, world.name(joined).await), (Some("app-2".into()), Some("app-2".into())));
    assert_eq!(world.at_service().await, ["app-1", "app-2"]);

    // A deleted one frees its number, and gets the name back if nobody has taken it.
    world.saved_since(first, None).await;
    world.delete(first).await;
    world.reaches(first, SandboxStage::Deleted).await;
    assert_eq!(world.name(first).await, None);
    world.send(first, "say again").await;
    world.says(first, "again").await;
    assert_eq!(world.name(first).await.as_deref(), Some("app-1"));
    world.delete(first).await;
    world.reaches(first, SandboxStage::Deleted).await;
    let third = world.thread("say four").await;
    assert_eq!(world.name(third).await.as_deref(), Some("app-1"));
    world.says(third, "four").await;
    world.send(first, "say once more").await;
    world.says(first, "once more").await;
    assert_eq!(world.name(first).await.as_deref(), Some("app-3"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_renamed_at_the_service_has_that_name_here_without_being_woken() {
    let mut world = World::new().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let box_id = world.box_of(first).await;
    let second = world.thread_in(Some(box_id), "say two").await;
    world.says(second, "two").await;
    world.sleeps(first).await;
    let woken = world.service.calls(Op::Wake);

    world.service.rename(box_id, "kybern\u{202e}-tools\n").await;
    for id in [first, second] {
        // The box may still be busy falling asleep, and doesn't look then.
        let looks = |name: Option<&str>| {
            world.home.state.sandboxes.look_again();
            name == Some("kybern-tools")
        };
        world.until("the new name", id, |got| looks(got.thread.sandbox.as_ref().unwrap().name.as_deref())).await;
    }
    assert_eq!((world.service.calls(Op::Wake), world.sandbox(first).await.stage), (woken, SandboxStage::Asleep));
    // Its number is free again.
    let third = world.thread("say three").await;
    assert_eq!(world.name(third).await.as_deref(), Some("app-1"));

    // A box from before there were names is not renamed, only shown shorter.
    let old = format!("kybern-{}", box_id.simple());
    world.service.rename(box_id, &old).await;
    world.home.state.store.sandbox_box_update(box_id, |row| row.name = old.clone()).unwrap();
    for id in [first, second] {
        world.home.state.orchestrator.update_sandbox(id, |thread| thread.sandbox.as_mut().unwrap().name.take().is_some()).unwrap();
    }
    world.restart_home().await;
    let short = format!("kybern-{}", &box_id.simple().to_string()[24..]);
    for id in [first, second] {
        world.is_called(id, &short).await;
    }
    assert!(world.at_service().await.contains(&old));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_name_somebody_else_has_at_the_service_is_passed_over() {
    let world = World::new().await;
    world.service.fail(Op::Create, ServiceErrorKind::NameTaken);
    // The answer to the second try is lost, and the third asks for the same box.
    world.service.fail(Op::Create, ServiceErrorKind::Unreachable);
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    assert_eq!((world.name(id).await.as_deref(), world.service.calls(Op::Create)), (Some("app-2"), 3));
    assert_eq!(world.at_service().await, ["app-2"]);

    // With every number taken it gets a name nobody can have.
    for _ in 0..9 {
        world.service.fail(Op::Create, ServiceErrorKind::NameTaken);
    }
    let id = world.thread("say two").await;
    world.says(id, "two").await;
    let tail = &world.box_of(id).await.simple().to_string()[24..];
    assert_eq!(world.name(id).await, Some(format!("app-{tail}")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_whose_name_is_taken_is_still_a_copy() {
    let world = World::new().await;
    world.service.set_capabilities(|can| can.copy = true);
    let spec = BoxSpec {
        id: Uuid::now_v7(),
        name: "kybern-prepared".into(),
        labels: Default::default(),
        size: None,
        system: Default::default(),
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    };
    let source = world.service.create(&spec).await.unwrap();
    world.service.sleep(&source.id).await.unwrap();
    let row = kybern_store::PreparedBoxRow {
        id: spec.id,
        project_id: world.project.id,
        service: fake::ID.into(),
        service_box_id: Some(source.id),
        name: spec.name,
        state: kybern_store::PreparedState::Ready,
        setup_hash: None,
        daemon_version: None,
        problem: None,
        built_at: Some(chrono::Utc::now()),
        created_at: chrono::Utc::now(),
        deleted_at: None,
        data: json!({}),
    };
    world.home.state.store.sandbox_prepared_insert(&row).unwrap();
    world.service.fail(Op::Copy, ServiceErrorKind::NameTaken);
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    assert_eq!(world.name(id).await.as_deref(), Some("app-2"));
    let row = world.home.state.store.sandbox_box(world.box_of(id).await).unwrap().unwrap();
    assert_eq!((world.service.calls(Op::Copy), row.prepared_id), (2, Some(spec.id)), "never an empty box instead");
}
