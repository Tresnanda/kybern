//! Sandboxes with another system than the usual one: which box a thread gets, and what happens in it.

use super::*;

/// One of each kind, as at instabox.
const SYSTEMS: &[SandboxSystemInfo] = &[
    info(SandboxSystem::Standard, None, false),
    info(SandboxSystem::Omarchy, None, true),
    info(SandboxSystem::T3os, None, false),
    info(SandboxSystem::Android, Some(8), false),
];

const fn info(system: SandboxSystem, min_cpus: Option<u32>, without_service_sign_ins: bool) -> SandboxSystemInfo {
    SandboxSystemInfo { system, in_chats: true, min_cpus, min_memory_mb: None, without_service_sign_ins }
}

const INSTALL: &str = "mkdir -p node_modules && echo installed >> node_modules/made";

impl World {
    async fn with_systems(steps: &[(&str, &str)]) -> Self {
        let world = Self::fresh().await;
        world.service.set_capabilities(|can| can.systems = SYSTEMS);
        world.keep();
        world.approve(steps).await;
        world
    }

    fn asks(&self, more: Value) -> Value {
        let mut params = self.create_params(None);
        params["sandbox"].as_object_mut().unwrap().extend(more.as_object().cloned().unwrap());
        params
    }

    /// A thread that asks for this and says `word`.
    async fn thread_with(&self, more: Value, word: &str) -> ThreadId {
        let created = self.call("threads.create", self.asks(more)).await;
        let id = created["id"].as_str().unwrap().parse().unwrap();
        self.send(id, &format!("say {word}")).await;
        self.says(id, word).await;
        id
    }

    async fn system_of(&self, id: ThreadId) -> SandboxSystem {
        let (box_id, shown) = (self.box_of(id).await, self.sandbox(id).await.system);
        let asked = self.service.spec(box_id).await.system;
        assert_eq!(shown, asked.unusual(), "the thread shows what its box was made with");
        asked
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "makes a prepared box, which reads /proc")]
async fn a_thread_never_lands_in_a_box_with_another_system() {
    let world = World::with_systems(&[("Install", INSTALL)]).await;
    let standard = world.thread("say one").await;
    world.says(standard, "one").await;
    world.prepared_after(None).await;
    assert_eq!(world.system_of(standard).await, SandboxSystem::Standard);

    // There is a prepared box to copy, and it isn't for this one.
    let copies = world.service.calls(Op::Copy);
    let arch = world.thread_with(json!({ "system": "omarchy" }), "two").await;
    assert_eq!((world.system_of(arch).await, world.service.calls(Op::Copy)), (SandboxSystem::Omarchy, copies));
    assert_eq!(world.service.tools(world.box_of(arch).await).await, 1, "it gets what its system lacks, once");
    assert_eq!(world.service.tools(world.box_of(standard).await).await, 0);
    assert!(world.sandbox(arch).await.slow_start);
    let folder = world.service.work_dir(world.box_of(arch).await).await.join("projects/app/node_modules/made");
    assert_eq!(std::fs::read_to_string(folder).unwrap(), "installed\n", "the steps ran there");

    // One made ahead is only for those that ask for its system.
    let made: SandboxAhead = serde_json::from_value(
        world.call("sandboxes.create", json!({ "project_id": world.project.id, "service": fake::ID, "system": "t3os" })).await,
    )
    .unwrap();
    assert_eq!(made.system, Some(SandboxSystem::T3os));
    let usual = world.thread_with(json!({}), "three").await;
    assert_eq!(world.system_of(usual).await, SandboxSystem::Standard);
    assert_ne!(world.box_of(usual).await, made.box_id);
    let joins = world.thread_with(json!({ "system": "t3os" }), "four").await;
    assert_eq!(world.box_of(joins).await, made.box_id);

    let listed: SandboxesListResult = serde_json::from_value(world.call("sandboxes.list", json!({})).await).unwrap();
    let mut systems: Vec<_> = listed.sandboxes.iter().map(|one| (one.prepared, one.system.map(SandboxSystem::id))).collect();
    systems.sort();
    assert_eq!(systems, [(false, None), (false, None), (false, Some("omarchy")), (false, Some("t3os")), (true, None)]);

    // Its next box is the same.
    let first = world.box_of(arch).await;
    world.sleeps(arch).await;
    world.service.loses(first).await;
    world.send(arch, "say five").await;
    world.says(arch, "five").await;
    assert_ne!(world.box_of(arch).await, first);
    assert_eq!(world.system_of(arch).await, SandboxSystem::Omarchy);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_project_that_only_uses_another_system_keeps_no_box_ready() {
    let world = World::with_systems(&[("Install", INSTALL)]).await;
    let arch = world.thread_with(json!({ "system": "omarchy" }), "one").await;
    // What makes prepared boxes looks at every project again.
    world.home.state.sandboxes.preparing.changed(world.project.id);
    world.thread_with(json!({ "box_id": world.box_of(arch).await }), "two").await;
    assert!(!world.home.state.sandboxes.preparing.building());
    assert!(world.prepared_boxes().await.is_empty(), "it would cost money for nobody");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn steps_for_debian_are_the_agents_on_arch() {
    let world = World::with_systems(&[("Install", INSTALL), ("Libraries", "touch ran && sudo apt-get install -y made-up")]).await;
    let created = world.call("threads.create", world.asks(json!({ "system": "omarchy" }))).await;
    let id: ThreadId = created["id"].as_str().unwrap().parse().unwrap();
    world.send(id, "say one").await;
    world.says(id, "one").await;
    let events = world.home.state.store.events_for_thread(id).unwrap();
    assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::ProviderNotice { .. })), "nothing failed");
    let folder = world.service.work_dir(world.box_of(id).await).await.join("projects/app");
    assert!(folder.join("node_modules/made").exists() && !folder.join("ran").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_can_not_be_made_is_refused_in_plain_words_before_anything_is() {
    let world = World::with_systems(&[]).await;
    let refused = |more: Value| {
        let params = world.asks(more);
        async { world.refused("threads.create", params).await.problem().unwrap() }
    };
    let small = refused(json!({ "system": "android", "size": "small" })).await;
    assert_eq!(small.title.as_deref(), Some("Android doesn't run on this size"));
    let theirs = refused(json!({ "system": "omarchy", "sign_in": "service" })).await;
    assert_eq!(theirs.title.as_deref(), Some("Omarchy can't use your sign-in at Fake"));
    world.service.set_capabilities(|can| can.systems = &[]);
    let nowhere = refused(json!({ "system": "omarchy" })).await;
    assert_eq!(nowhere.title.as_deref(), Some("Fake has no Omarchy sandboxes"));
    assert_eq!(world.service.calls(Op::Create), 0);
    world.thread_with(json!({ "system": "standard" }), "one").await;

    world.service.set_capabilities(|can| can.systems = SYSTEMS);
    let cases = [
        (ServiceErrorKind::SystemNotAllowed, "Your Fake plan doesn't include Omarchy"),
        (ServiceErrorKind::SystemLimit, "Fake allows no more Omarchy sandboxes"),
        (ServiceErrorKind::SizeNotAllowed, "Your Fake plan doesn't include this size"),
        (ServiceErrorKind::NoCapacity, "Fake can't start Omarchy right now"),
        (ServiceErrorKind::NoPlace, "Fake can't run sandboxes for your account"),
    ];
    for (kind, title) in cases {
        world.service.breaks(Op::Create, Some(kind));
        let created = world.call("threads.create", world.asks(json!({ "system": "omarchy", "new": true }))).await;
        let id: ThreadId = created["id"].as_str().unwrap().parse().unwrap();
        world.send(id, "say one").await;
        let shows = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.stage == SandboxStage::Failed);
        let got = world.until("it says why there is no sandbox", id, shows).await;
        let problem = got.thread.sandbox.unwrap().problem.unwrap();
        assert_eq!(problem.title.as_deref(), Some(title));
        assert!(problem.hint.is_some() && problem.action.is_some(), "{problem:?}");
    }
}
