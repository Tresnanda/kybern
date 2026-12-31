//! Sandboxes made before a thread needs them, as a client of the home machine works with them.

use super::*;

/// Leaves a line for each time it ran.
const INSTALL: &str = "mkdir -p node_modules && echo installed >> node_modules/made";
const SECRET: &str = "made-up-secret-value";

fn read(path: impl AsRef<Path>) -> String {
    let path = path.as_ref();
    std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

impl World {
    async fn made_ahead(&self) -> Vec<SandboxAhead> {
        let listed: SandboxesAheadResult = serde_json::from_value(self.call("sandboxes.ahead", json!({})).await).unwrap();
        listed.sandboxes
    }

    fn ahead_params(&self, more: Value) -> Value {
        let mut params = json!({ "project_id": self.project.id, "service": fake::ID });
        params.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap());
        params
    }

    async fn create_ahead(&self, more: Value) -> SandboxAhead {
        serde_json::from_value(self.call("sandboxes.create", self.ahead_params(more)).await).unwrap()
    }

    async fn ahead_until(&self, box_id: Uuid, what: &str, done: impl Fn(&SandboxAhead) -> bool) -> SandboxAhead {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let there = self.made_ahead().await;
            if let Some(one) = there.iter().find(|one| one.box_id == box_id && done(one)) {
                return one.clone();
            }
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting until {what}: {there:#?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Make one, and wait until it is ready and sleeps.
    pub(super) async fn ahead(&self, more: Value) -> SandboxAhead {
        let made = self.create_ahead(more).await;
        assert_eq!((made.stage, made.threads), (SandboxAheadStage::Making, 0));
        self.rested(made.box_id).await
    }

    async fn rested(&self, box_id: Uuid) -> SandboxAhead {
        let done = |one: &SandboxAhead| one.stage == SandboxAheadStage::Ready && one.state == SandboxBoxState::Asleep;
        self.ahead_until(box_id, "it is ready and sleeps", done).await
    }

    /// Kybern looks after boxes, which are empty at first, and the project has these setup steps.
    async fn with_steps(steps: &[(&str, &str)]) -> Self {
        let world = Self::fresh().await;
        world.keep();
        world.approve(steps).await;
        world
    }

    fn app(&self) -> PathBuf {
        self.cluster.dir.path().join("app")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_first_thread_finds_everything_set_up_and_later_ones_join_too() {
    let world = World::with_steps(&[("Install", INSTALL)]).await;
    let mut told = world.home.state.sandboxes.subscribe_ahead();
    let made = world.ahead(json!({ "name": "Überbox für Tests" })).await;
    assert_eq!((made.name.as_str(), made.deleting, made.problem), ("Überbox für Tests", false, None));
    assert_eq!(world.service.spec(made.box_id).await.name, "uberbox-fur-tests", "services take plain names only");
    let mut stages = Vec::new();
    while let Ok(one) = told.try_recv() {
        stages.push((one.stage, one.step));
    }
    for step in [SandboxStep::CreatingBox, SandboxStep::CopyingProject, SandboxStep::SettingUp] {
        assert!(stages.contains(&(SandboxAheadStage::Making, Some(step))), "{stages:?}");
    }
    let folder = world.service.work_dir(made.box_id).await.join("projects/app");
    assert_eq!(read(folder.join("node_modules/made")), "installed\n");

    // Work of today, not of when it was made.
    std::fs::write(world.app().join("new.txt"), "untracked\n").unwrap();
    let mut events = world.home.state.events.subscribe();
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    while let Ok(event) = events.try_recv() {
        if let EventPayload::ThreadUpdated { thread } = event.payload {
            let sandbox = thread.sandbox.unwrap();
            assert_ne!(sandbox.stage, SandboxStage::Failed, "{:?}", sandbox.problem);
        }
    }
    assert_eq!(world.box_of(first).await, made.box_id);
    assert_eq!(world.folder(first).await, folder, "the project's own folder");
    assert_eq!((read(folder.join("node_modules/made")), read(folder.join("new.txt"))), ("installed\n".into(), "untracked\n".into()));
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!(world.box_of(second).await, made.box_id);
    assert_ne!(world.folder(second).await, folder);
    assert_eq!(world.ahead_until(made.box_id, "both are in it", |one| one.threads == 2).await.name, "Überbox für Tests");

    let mut other = world.create_params(None);
    other["sandbox"]["new"] = true.into();
    let created = world.call("threads.create", other).await;
    let other = created["id"].as_str().unwrap().parse().unwrap();
    assert_ne!(world.box_of(other).await, made.box_id, "a new one can still be chosen");

    let error = world.refused("sandboxes.delete", json!({ "box_id": made.box_id })).await;
    assert_eq!(subject(&error), sandbox_subjects::BOX_UNAVAILABLE, "it holds work now");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thread_that_comes_while_it_is_made_waits_for_it() {
    let world = World::with_steps(&[("Install", &format!("sleep 0.5 && {INSTALL}"))]).await;
    let made = world.create_ahead(json!({})).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    assert_eq!(world.box_of(first).await, made.box_id);
    assert_eq!(read(world.folder(first).await.join("node_modules/made")), "installed\n", "once");
    assert_eq!(world.ahead_until(made.box_id, "it is ready", |one| one.stage == SandboxAheadStage::Ready).await.threads, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_group_is_made_ahead_with_every_repository_and_the_env_files_that_were_allowed() {
    let world = World::group().await;
    world.keep();
    world.approve(&[("Install api", "cd api && test -f .env && mkdir -p node_modules && echo made >> node_modules/made")]).await;
    std::fs::write(Path::new(&world.project.path).join("api/.env"), SECRET).unwrap();
    let error = world.refused("sandboxes.create", world.ahead_params(json!({}))).await;
    assert_eq!(subject(&error), sandbox_subjects::ENV_FILES);
    assert!(error.message.contains("api/.env") && !error.message.contains(SECRET), "{}", error.message);
    assert_eq!((world.made_ahead().await.len(), world.service.calls(Op::Create)), (0, 0));

    let allow = json!({ "project_id": world.project.id, "service": fake::ID, "env_files": ["api/.env"] });
    world.call("sandboxes.project.update", allow).await;
    let made = world.ahead(json!({})).await;
    let first = world.thread("write web/b.txt loose\nsay one").await;
    world.says(first, "one").await;
    assert_eq!(world.box_of(first).await, made.box_id);
    let folder = world.folder(first).await;
    for member in ["api", "libs/ui", "web"] {
        assert_eq!(git(&folder.join(member), &["branch", "--show-current"]), format!("kybern/{first}"));
    }
    assert_eq!((read(folder.join("api/.env")), read(folder.join("AGENTS.md"))), (SECRET.into(), "read me first\n".into()));
    assert_eq!(read(folder.join("api/node_modules/made")), "made\n", "not installed again");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn it_starts_from_the_prepared_copy_when_that_has_what_the_project_needs_now() {
    let world = World::with_steps(&[("Install", INSTALL)]).await;
    let made = world.ahead(json!({})).await;
    world.prepared_after(None).await;
    let (creates, copies) = (world.service.calls(Op::Create), world.service.calls(Op::Copy));
    let second = world.ahead(json!({})).await;
    assert_eq!((world.service.calls(Op::Create), world.service.calls(Op::Copy)), (creates, copies + 1));
    assert_eq!((made.name.as_str(), second.name.as_str()), ("app-1", "app-2"));
    let thread = world.thread("say one").await;
    world.says(thread, "one").await;
    assert_eq!(world.box_of(thread).await, second.box_id, "the one used last");
    assert_eq!(read(world.folder(thread).await.join("node_modules/made")), "installed\n");

    // It would lack packages.
    std::fs::write(world.app().join("package.json"), r#"{"dependencies":{"left-pad":"1.0.0"}}"#).unwrap();
    git(&world.app(), &["add", "."]);
    git(&world.app(), &["commit", "-q", "-m", "left-pad"]);
    world.ahead(json!({})).await;
    assert_eq!((world.service.calls(Op::Create), world.service.calls(Op::Copy)), (creates + 1, copies + 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_made_that_may_not_be() {
    let world = World::new().await;
    world.keep();
    let refused = async |more: Value| subject(&world.refused("sandboxes.create", world.ahead_params(more)).await);
    assert_eq!(refused(json!({ "service": "boat" })).await, sandbox_subjects::NOT_CONNECTED);
    assert_eq!(refused(json!({ "size": "enormous" })).await, sandbox_subjects::UNSUPPORTED);
    assert_eq!(refused(json!({ "name": " \u{200b} " })).await, sandbox_subjects::UNSUPPORTED);
    world.service.set_capabilities(|can| can.sleep = false);
    assert_eq!(refused(json!({})).await, sandbox_subjects::UNSUPPORTED);
    world.service.set_capabilities(|can| can.sleep = true);
    let mut settings = world.home.state.settings.get();
    settings.sandboxes.monthly_limit = Some(SandboxMonthlyLimit { micros: 0, currency: "USD".into(), time_zone: Some("UTC".into()) });
    world.home.state.settings.set(settings.clone()).unwrap();
    assert_eq!(refused(json!({})).await, sandbox_subjects::MONTHLY_LIMIT);
    (settings.sandboxes.enabled, settings.sandboxes.monthly_limit) = (false, None);
    world.home.state.settings.set(settings.clone()).unwrap();
    assert_eq!(refused(json!({})).await, sandbox_subjects::OFF);
    assert!(world.home.state.store.sandbox_boxes().unwrap().is_empty());
    assert_eq!(world.service.calls(Op::Create), 0);

    settings.sandboxes.enabled = true;
    world.home.state.settings.set(settings).unwrap();
    let made = world.ahead(json!({ "name": "Mine", "size": "large" })).await;
    assert_eq!(made.size.as_deref(), Some("large"));
    assert_eq!(refused(json!({ "name": "mine" })).await, sandbox_subjects::UNSUPPORTED);
    // Not a size anyone chose for this thread.
    let mut small = world.create_params(None);
    small["sandbox"]["size"] = "small".into();
    let created = world.call("threads.create", small).await;
    assert_ne!(world.box_of(created["id"].as_str().unwrap().parse().unwrap()).await, made.box_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_that_fails_says_why_and_can_be_tried_again_or_deleted() {
    let world = World::with_steps(&[("Install", "test -f allowed || { echo no such package; exit 3; }")]).await;
    world.service.breaks(Op::Create, Some(ServiceErrorKind::OutOfCredit));
    let made = world.create_ahead(json!({})).await;
    let failed = |one: &SandboxAhead| one.stage == SandboxAheadStage::Failed;
    let broke = world.ahead_until(made.box_id, "it fails", failed).await;
    let problem = broke.problem.unwrap();
    assert!(problem.title.is_some() && problem.secondary.is_none(), "{problem:?}");
    // A thread doesn't get one that isn't there.
    world.service.breaks(Op::Create, None);

    world.call("sandboxes.retry", json!({ "box_id": made.box_id })).await;
    let failed = |one: &SandboxAhead| one.stage == SandboxAheadStage::Failed && one.state == SandboxBoxState::Asleep;
    let step = world.ahead_until(made.box_id, "the step fails, and it sleeps", failed).await.problem.unwrap();
    assert_eq!(step.title.as_deref(), Some("The setup step “Install” failed"));
    assert!(step.detail.as_ref().unwrap().contains("no such package"));
    let listed = world.list().await.remove(0);
    assert_eq!((listed.box_id, listed.ahead, listed.state, listed.problem), (made.box_id, true, SandboxListState::Failed, Some(step)));

    std::fs::write(world.service.work_dir(made.box_id).await.join("projects/app/allowed"), "").unwrap();
    world.call("sandboxes.retry", json!({ "box_id": made.box_id })).await;
    world.rested(made.box_id).await;
    let listed = world.list().await.remove(0);
    assert_eq!((listed.ahead, listed.state, listed.problem), (true, SandboxListState::Asleep, None));

    // Its project can't go before it, and the refusal names it.
    let error = world.refused("projects.remove", json!({ "project_id": world.project.id })).await;
    assert_eq!(subject(&error), sandbox_subjects::PROJECT_HAS_BOXES);
    assert_eq!(error.problem().unwrap().hint.as_deref(), Some("Delete the sandbox app-1 first."));
    world.call("sandboxes.delete", json!({ "box_id": made.box_id })).await;
    world.eventually("it is gone", async || world.made_ahead().await.is_empty()).await;
    let left = world.service.list().await.unwrap();
    assert!(left.iter().all(|one| one.kybern_id != Some(made.box_id)), "{left:?}");
    assert_eq!(subject(&world.refused("sandboxes.retry", json!({ "box_id": made.box_id })).await), sandbox_subjects::BOX_GONE);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn it_is_finished_after_a_restart_and_goes_when_nobody_uses_it() {
    let mut world = World::with_steps(&[("Install", INSTALL)]).await;
    let starting = world.service.hold(Op::OpenLink);
    let made = world.create_ahead(json!({})).await;
    starting.reached().await;
    world.home.stop();
    starting.go();
    world.restart_home().await;
    world.keep();
    world.rested(made.box_id).await;
    let made_once = world.service.list().await.unwrap().into_iter().filter(|one| one.kybern_id == Some(made.box_id)).count();
    assert_eq!(made_once, 1);
    let now = world.home.state.sandboxes.now();
    let costs = cost::boxes(&world.home.state.orchestrator, now - chrono::Duration::days(1), now).unwrap();
    assert!(costs.iter().any(|one| one.box_id == made.box_id && !one.prepared), "{costs:?}");

    world.pass(13 * 24 * 60);
    world.rested(made.box_id).await;
    world.pass(2 * 24 * 60);
    world.eventually("it is gone", async || world.made_ahead().await.is_empty()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_name_that_a_person_gave_stays_whatever_the_service_says() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;
    let other = {
        let mut params = world.create_params(None);
        params["sandbox"]["new"] = true.into();
        world.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap()
    };
    let other = world.sandbox(other).await.name.unwrap();
    let taken = json!({ "box_id": box_id, "name": other.to_uppercase() });
    assert_eq!(subject(&world.refused("sandboxes.rename", taken).await), sandbox_subjects::UNSUPPORTED);
    assert_eq!(subject(&world.refused("sandboxes.rename", json!({ "box_id": box_id, "name": "\n" })).await), sandbox_subjects::UNSUPPORTED);
    let renamed = world.call("sandboxes.rename", json!({ "box_id": box_id, "name": " Release\n box " })).await;
    assert_eq!(renamed["name"], "Release box");
    assert_eq!(world.sandbox(id).await.name.as_deref(), Some("Release box"));

    world.service.rename(box_id, "someone-elses-idea").await;
    world.sleeps(id).await;
    world.works(id, "say two", "two").await;
    assert_eq!(world.sandbox(id).await.name.as_deref(), Some("Release box"));

    // The next box of the thread goes on with it.
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    world.send(id, "say three").await;
    world.says(id, "three").await;
    assert_ne!(world.box_of(id).await, box_id);
    assert_eq!(world.sandbox(id).await.name.as_deref(), Some("Release box"));
}
