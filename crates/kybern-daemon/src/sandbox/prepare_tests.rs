//! Getting boxes ready, as a client of the home machine sees it: the project and the user's work, env files, setup steps
//! and prepared boxes. The steps really run, in the folders of the fake service's boxes.

use std::collections::HashSet;
use std::os::unix::fs::PermissionsExt as _;

use chrono::Duration as Time;

use super::*;
use crate::sandbox::fill::BoxTask;
use crate::sandbox::project_files::Target;
use crate::sandbox::sign_in::tests::codex_login;

const SECRET: &str = "made-up-secret-value";
/// Leaves a line for each time it ran.
const INSTALL: &str = "mkdir -p node_modules && echo installed >> node_modules/made";

impl World {
    /// Boxes are empty at first, and the project's setup is unknown.
    pub(super) async fn fresh() -> Self {
        let world = Self::new().await;
        std::fs::remove_dir_all(world.service.image().join("projects")).unwrap();
        world.service.set_capabilities(|can| can.copy = true);
        setup::set(&world.home.state.store, world.project.id, &SandboxSetup::default()).unwrap();
        std::fs::write(world.at_home(".gitignore"), "node_modules/\n.env*\n").unwrap();
        git(&world.at_home(""), &["add", "."]);
        git(&world.at_home(""), &["commit", "-q", "-m", "ignore"]);
        tokio::spawn(prepare::run(world.home.state.clone()));
        world
    }

    fn at_home(&self, path: &str) -> PathBuf {
        self.cluster.dir.path().join("app").join(path)
    }

    pub(super) async fn approve(&self, steps: &[(&str, &str)]) {
        let steps: Vec<Value> = steps.iter().map(|(name, run)| json!({ "name": name, "run": run })).collect();
        self.call("sandboxes.project.update", json!({ "project_id": self.project.id, "service": fake::ID, "setup": steps })).await;
    }

    async fn facts(&self) -> SandboxProjectInfo {
        serde_json::from_value(self.call("sandboxes.project.get", json!({ "project_id": self.project.id, "service": fake::ID })).await)
            .unwrap()
    }

    /// Wait until the prepared box is another one than `before`, alone and ready. Returns the service's id and its folder.
    pub(super) async fn prepared_after(&self, before: Option<&str>) -> (String, PathBuf) {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let there = self.prepared_boxes().await;
            if let [one] = there.as_slice()
                && Some(one.id.as_str()) != before
                && self.facts().await.prepared.is_some_and(|prepared| prepared.ready && !prepared.building)
            {
                return (one.id.clone(), PathBuf::from(&one.work_dir));
            }
            assert!(tokio::time::Instant::now() < deadline, "no prepared box: {there:?} {:?}", self.facts().await.prepared);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// The prepared boxes at the service, known by their label.
    pub(super) async fn prepared_boxes(&self) -> Vec<service::BoxInfo> {
        let ours: HashSet<Uuid> = self.home.state.store.sandbox_prepared(None).unwrap().into_iter().map(|row| row.id).collect();
        self.service.list().await.unwrap().into_iter().filter(|one| one.kybern_id.is_some_and(|id| ours.contains(&id))).collect()
    }

    async fn checkout(&self, id: ThreadId) -> PathBuf {
        self.sandbox(id).await.checkout.expect("a checkout").into()
    }

    pub(super) async fn card(&self, id: ThreadId, tool: &str) -> ApprovalRequest {
        let is_it = |card: &&ApprovalRequest| card.tool_name == tool;
        let got = self.until(tool, id, |got| got.pending_approvals.iter().any(|card| is_it(&card))).await;
        got.pending_approvals.iter().find(is_it).cloned().unwrap()
    }

    /// The env files questions open now, of every thread.
    async fn env_cards(&self) -> Vec<ApprovalRequest> {
        let listed: ApprovalsListResult = serde_json::from_value(self.call("approvals.list", json!({})).await).unwrap();
        listed.approvals.into_iter().filter(|card| card.tool_name == SANDBOX_ENV_TOOL).collect()
    }

    /// Until an env files question other than `besides` is open.
    async fn env_card_besides(&self, besides: Uuid) -> ApprovalRequest {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            if let Some(card) = self.env_cards().await.into_iter().find(|card| card.id != besides) {
                return card;
            }
            assert!(tokio::time::Instant::now() < deadline, "no env files question");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    pub(super) async fn env_card(&self) -> ApprovalRequest {
        self.env_card_besides(Uuid::nil()).await
    }

    pub(super) async fn respond(&self, card: &ApprovalRequest, decision: ApprovalDecision) {
        let mut answer = serde_json::to_value(decision).unwrap();
        answer["approval_id"] = json!(card.id);
        self.call("approvals.respond", answer).await;
    }
}

fn read(path: impl AsRef<Path>) -> String {
    std::fs::read_to_string(path.as_ref()).unwrap_or_else(|error| panic!("{}: {error}", path.as_ref().display()))
}

/// Everything under `dir` that holds `text`.
fn holding(dir: &Path, text: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            found.extend(holding(&path, text));
        } else if std::fs::read(&path).is_ok_and(|bytes| bytes.windows(text.len()).any(|part| part == text.as_bytes())) {
            found.push(path);
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_second_thread_starts_from_a_copy_with_its_packages_and_the_users_work() {
    let world = World::fresh().await;
    let skill = world.cluster.dir.path().join("someone/.claude/skills/review");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(skill.join("SKILL.md"), "review").unwrap();
    std::fs::write(skill.join(".env"), SECRET).unwrap();
    world.home.state.skill_homes.set(Default::default(), world.cluster.dir.path().join("someone"));
    world.approve(&[("Install", INSTALL)]).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    assert_eq!(read(world.checkout(first).await.join("node_modules/made")), "installed\n");
    world.prepared_after(None).await;
    assert_eq!((world.service.calls(Op::Create), world.service.calls(Op::Copy)), (2, 0));

    // Committed here and nowhere else, staged, changed and new.
    let home = world.at_home("");
    std::fs::write(home.join("committed.txt"), "committed\n").unwrap();
    git(&home, &["add", "."]);
    git(&home, &["commit", "-q", "-m", "not pushed"]);
    std::fs::write(home.join("staged.txt"), "staged\n").unwrap();
    git(&home, &["add", "staged.txt"]);
    std::fs::write(home.join("staged.txt"), "staged, then changed\n").unwrap();
    std::fs::write(home.join("readme.md"), "hello, changed\n").unwrap();
    std::fs::write(home.join("new.txt"), "untracked\n").unwrap();
    let status = git(&home, &["status", "--porcelain"]);

    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!((world.service.calls(Op::Create), world.service.calls(Op::Copy)), (2, 1));
    let folder = world.checkout(second).await;
    assert_eq!(read(folder.join("node_modules/made")), "installed\n", "from the prepared box, not installed again");
    assert_eq!(git(&folder, &["log", "--format=%s"]), "not pushed\nignore\ninit");
    assert_eq!(git(&folder, &["status", "--porcelain"]), status);
    assert_eq!(git(&folder, &["show", ":staged.txt"]), "staged");
    assert_eq!(
        (read(folder.join("staged.txt")), read(folder.join("readme.md"))),
        ("staged, then changed\n".into(), "hello, changed\n".into())
    );
    assert_eq!(read(folder.join("new.txt")), "untracked\n");
    assert_eq!(git(&folder, &["branch", "--show-current"]), format!("kybern/{second}"));
    assert_eq!(git(&home, &["status", "--porcelain"]), status, "nothing changed here");
    let in_box = world.service.work_dir(world.box_of(second).await).await;
    assert_eq!(folder.strip_prefix(&in_box).unwrap(), Path::new("projects/app"), "the same folder in every box");
    assert_eq!(read(in_box.join(".claude/skills/review/SKILL.md")), "review");
    assert!(!in_box.join(".claude/skills/review/.env").exists());

    // Other packages than the prepared box has are installed.
    std::fs::write(home.join("package.json"), r#"{"dependencies":{"left-pad":"1.0.0"}}"#).unwrap();
    let third = world.thread("say three").await;
    world.says(third, "three").await;
    assert_eq!(read(world.checkout(third).await.join("node_modules/made")), "installed\ninstalled\n");

    // One that joins a box has a folder of its own, set up as well.
    let joined = world.thread_in(Some(world.box_of(third).await), "say four").await;
    world.says(joined, "four").await;
    let folder = world.checkout(joined).await;
    assert_eq!((read(folder.join("node_modules/made")), read(folder.join("new.txt"))), ("installed\n".into(), "untracked\n".into()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn nothing_is_copied_before_the_env_files_are_decided_and_no_prepared_box_has_one() {
    let world = World::fresh().await;
    std::fs::create_dir(world.at_home("web")).unwrap();
    std::fs::write(world.at_home(".env"), format!("TOKEN={SECRET}\n")).unwrap();
    std::fs::write(world.at_home("web/.env.local"), format!("OTHER={SECRET}\n")).unwrap();
    // The setup makes an env file as well, as `cp .env.example .env` does.
    world.approve(&[("Install", INSTALL), ("Env", "[ -f .env ] || echo TOKEN=empty > .env")]).await;

    let first = world.thread("say one").await;
    let card = world.card(first, SANDBOX_ENV_TOOL).await;
    let waits = world.until("the answer", first, |got| got.thread.status == ThreadStatus::AwaitingApproval).await;
    assert_eq!(world.service.calls(Op::Create) + world.service.calls(Op::Copy), 0);
    let shown = serde_json::to_string(&waits).unwrap();
    assert!(shown.contains(".env.local") && !shown.contains(SECRET), "names only");
    assert_eq!(card.input["service_name"], "Fake");
    let unshown = json!({ "approval_id": card.id, "decision": "submit", "response": { "env_files": [".env", "../elsewhere/.env"] } });
    world.refused("approvals.respond", unshown).await;
    world.respond(&card, ApprovalDecision::Submit { response: json!({ "env_files": [".env"] }) }).await;
    world.says(first, "one").await;
    let folder = world.checkout(first).await;
    assert_eq!(read(folder.join(".env")), format!("TOKEN={SECRET}\n"));
    assert_eq!(std::fs::metadata(folder.join(".env")).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(!folder.join("web/.env.local").exists(), "only what was allowed");

    let (_, prepared) = world.prepared_after(None).await;
    assert_eq!(holding(&prepared, SECRET), Vec::<PathBuf>::new());
    assert!(!prepared.join("projects/app/.env").exists() && prepared.join("projects/app/node_modules/made").exists());
    let kept: Vec<_> = std::fs::read_dir(prepared.join(".kybern")).unwrap().flatten().map(|entry| entry.file_name()).collect();
    assert_eq!(kept, ["skills.json"], "no identity, token or conversation");

    // Asked once, and the copy gets them.
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!(world.service.calls(Op::Copy), 1);
    assert_eq!(read(world.checkout(second).await.join(".env")), format!("TOKEN={SECRET}\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn declining_the_env_files_starts_without_them() {
    let world = World::fresh().await;
    world.approve(&[]).await;
    std::fs::write(world.at_home(".env"), SECRET).unwrap();
    let (one, two) = tokio::join!(world.thread("say one"), world.thread("say two"));
    let card = world.env_card().await;
    world.respond(&card, ApprovalDecision::Deny { reason: None }).await;
    // One answer is for both.
    world.says(one, "one").await;
    world.says(two, "two").await;
    assert!(!world.checkout(one).await.join(".env").exists() && !world.checkout(two).await.join(".env").exists());
    let facts = world.facts().await;
    assert!(facts.env_files_decided && facts.env_files.iter().all(|file| !file.allowed), "{facts:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_projects_env_files_are_asked_once_and_the_question_moves_when_its_thread_goes() {
    let world = World::fresh().await;
    world.approve(&[]).await;
    std::fs::write(world.at_home(".env"), format!("TOKEN={SECRET}\n")).unwrap();
    std::fs::write(world.at_home(".env.production"), format!("PROD={SECRET}\n")).unwrap();
    let (one, two, three) = tokio::join!(world.thread("say one"), world.thread("say two"), world.thread("say three"));
    // Every thread shows that it waits, and there is one question for all of them.
    for id in [one, two, three] {
        world.until("it waits for the answer", id, |got| got.thread.status == ThreadStatus::AwaitingApproval).await;
    }
    let card = world.env_card().await;
    assert_eq!(world.env_cards().await.len(), 1);
    // Only the env file a project normally runs with starts ticked.
    let files: Vec<SandboxEnvFile> = serde_json::from_value(card.input["env_files"].clone()).unwrap();
    let ticked: Vec<&str> = files.iter().filter(|file| file.allowed).map(|file| file.path.as_str()).collect();
    assert_eq!((files.len(), ticked), (2, vec![".env"]));

    // Its thread goes: the question moves to one that still waits.
    world.call("threads.archive", json!({ "thread_id": card.thread_id })).await;
    let moved = world.env_card_besides(card.id).await;
    assert_ne!(moved.thread_id, card.thread_id);
    assert_eq!((moved.input.clone(), world.env_cards().await.len()), (card.input.clone(), 1));

    // One answer, and every thread that waited goes on.
    world.respond(&moved, ApprovalDecision::Submit { response: json!({ "env_files": [".env"] }) }).await;
    for (id, text) in [(one, "one"), (two, "two"), (three, "three")].into_iter().filter(|(id, _)| *id != card.thread_id) {
        world.says(id, text).await;
        let folder = world.checkout(id).await;
        assert!(folder.join(".env").exists() && !folder.join(".env.production").exists());
    }
    assert!(world.env_cards().await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_files_in_a_box_are_ignored_by_git_in_every_checkout_and_kept_out_of_checkpoints() {
    let world = World::fresh().await;
    world.approve(&[]).await;
    // As on the machine that found it: the project ignores no env file, only rules that live on this machine do.
    std::fs::write(world.at_home(".gitignore"), "node_modules/\n").unwrap();
    git(&world.at_home(""), &["commit", "-qam", "only packages"]);
    std::fs::write(world.at_home(".git/info/exclude"), "# mine\n.env.boat\n").unwrap();
    let global = world.cluster.dir.path().join("global-ignore");
    std::fs::write(&global, "*.notes\n").unwrap();
    git(&world.at_home(""), &["config", "core.excludesFile", global.to_str().unwrap()]);
    std::fs::write(world.at_home(".env.boat"), format!("BOAT={SECRET}\n")).unwrap();
    let allow = json!({ "project_id": world.project.id, "service": fake::ID, "env_files": [".env.boat"] });
    world.call("sandboxes.project.update", allow).await;

    let first = world.thread("write credentials.json {\"key\":1}\nsay one").await;
    world.says(first, "one").await;
    let second = world.thread_in(Some(world.box_of(first).await), "say two").await;
    world.says(second, "two").await;
    let (one, two) = (world.checkout(first).await, world.checkout(second).await);
    assert_ne!(one, two);
    for folder in [&one, &two] {
        assert!(read(folder.join(".env.boat")).contains(SECRET));
        std::fs::write(folder.join("mine.notes"), "x").unwrap();
        let status = git(folder, &["status", "--porcelain", "--untracked-files=all"]);
        assert!(!status.contains(".env") && !status.contains("mine.notes"), "{status}");
        git(folder, &["add", "-A"]);
        let staged = git(folder, &["diff", "--cached", "--name-only"]);
        assert!(!staged.contains(".env") && !staged.contains("mine.notes"), "{staged}");
        git(folder, &["reset", "-q"]);
    }

    // Kybern's checkpoints there hold neither the env files nor the login the agent wrote, which stays in the checkout.
    let deadline = tokio::time::Instant::now() + WAIT;
    let checkpoints = loop {
        let refs = git(&one, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/kybern"]);
        let after: Vec<String> =
            refs.lines().filter(|line| line.contains("/after ")).map(|line| line.rsplit(' ').next().unwrap().into()).collect();
        if after.len() >= 2 {
            break after;
        }
        assert!(tokio::time::Instant::now() < deadline, "no checkpoints: {refs}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    for commit in checkpoints {
        let files = git(&one, &["ls-tree", "-r", "--name-only", &commit]);
        assert!(!files.contains(".env") && !files.contains("credentials.json"), "{files}");
    }
    assert!(one.join("credentials.json").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_box_that_holds_a_login_is_never_used_as_a_prepared_one() {
    let world = World::fresh().await;
    world.approve(&[("Sign in", &format!("echo 'machine example.com password {SECRET}' > ../../.netrc"))]).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let deadline = tokio::time::Instant::now() + WAIT;
    let prepared = loop {
        let prepared = world.facts().await.prepared;
        if let Some(prepared) = &prepared
            && prepared.problem.is_some()
            && world.prepared_boxes().await.is_empty()
        {
            break prepared.clone();
        }
        assert!(tokio::time::Instant::now() < deadline, "{prepared:?}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert!(!prepared.ready);
    let detail = prepared.problem.unwrap().detail.unwrap();
    assert!(detail.contains("login .netrc") && !detail.contains(SECRET), "{detail}");
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!(world.service.calls(Op::Copy), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn other_steps_or_a_week_make_a_new_prepared_box_and_two_threads_make_one() {
    let world = World::fresh().await;
    world.approve(&[("Install", INSTALL)]).await;
    let (one, two) = tokio::join!(world.thread("say one"), world.thread("say two"));
    world.says(one, "one").await;
    world.says(two, "two").await;
    let (first, _) = world.prepared_after(None).await;
    assert_eq!(world.service.calls(Op::Create), 3, "two boxes and one prepared one");

    world.approve(&[("Install", INSTALL), ("Generate", "echo generated > node_modules/generated")]).await;
    let (second, folder) = world.prepared_after(Some(&first)).await;
    assert!(folder.join("projects/app/node_modules/generated").exists());
    assert_eq!(world.service.calls(Op::Create), 4);

    let three = world.thread("say three").await;
    world.says(three, "three").await;
    assert_eq!(world.prepared_after(None).await.0, second, "fresh enough");
    world.home.state.sandboxes.pass(Time::days(8));
    let (four, five) = tokio::join!(world.thread("say four"), world.thread("say five"));
    world.says(four, "four").await;
    world.says(five, "five").await;
    world.prepared_after(Some(&second)).await;
    assert_eq!((world.service.calls(Op::Create), world.service.calls(Op::Copy)), (5, 3), "the old one serves until the new one is ready");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn an_agent_works_the_setup_out_and_only_the_users_answer_makes_it_run() {
    let world = World::fresh().await;
    std::fs::create_dir(world.at_home(".devcontainer")).unwrap();
    std::fs::write(world.at_home(".devcontainer/devcontainer.json"), "{}").unwrap();
    let proposal = json!({ "steps": [{ "name": "Install", "run": INSTALL }] });
    let message = format!("write ../../.kybern/setup.json {proposal}\nsay one");
    let first = world.thread(&message).await;
    let got = world.says(first, "one").await;
    assert_eq!(asked(&got), [message.as_str()], "the thread shows what the user wrote");
    let told = world.service.script.asked().remove(0);
    assert!(told.contains("setup.json") && told.contains(".devcontainer/devcontainer.json") && told.ends_with(&message), "{told}");

    let card = world.card(first, SANDBOX_SETUP_TOOL).await;
    assert_eq!(card.input["steps"], proposal["steps"]);
    // The thread goes on without the answer, and nothing is made from it yet.
    world.send(first, "say two").await;
    world.says(first, "two").await;
    assert_eq!(world.facts().await.setup.state, SandboxSetupState::Proposed);
    assert!(world.prepared_boxes().await.is_empty());

    let edited = json!([{ "name": "Install", "run": INSTALL }, { "name": "Generate", "run": "echo generated > node_modules/generated" }]);
    world.respond(&card, ApprovalDecision::Submit { response: json!({ "steps": edited }) }).await;
    let (_, prepared) = world.prepared_after(None).await;
    assert!(prepared.join("projects/app/node_modules/generated").exists(), "as the user left them");
    let second = world.thread("say three").await;
    world.says(second, "three").await;
    assert_eq!(world.service.script.asked().last().unwrap(), "say three", "nobody is asked again");
    assert!(world.checkout(second).await.join("node_modules/generated").exists());
    assert!(world.get(second).await.pending_approvals.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_project_that_needs_no_setup_asks_nothing() {
    let world = World::fresh().await;
    let id = world.thread("write ../../.kybern/setup.json {\"steps\": []}\nsay one").await;
    world.says(id, "one").await;
    world.prepared_after(None).await;
    assert_eq!(world.facts().await.setup.state, SandboxSetupState::Approved);
    assert!(world.get(id).await.pending_approvals.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_step_is_named_and_the_thread_opens() {
    let world = World::fresh().await;
    world.approve(&[("Install", INSTALL), ("Generate code", "echo no such tool >&2; exit 3"), ("Never", "touch never.txt")]).await;
    let id = world.thread("say one").await;
    let got = world.says(id, "one").await;
    let events = world.home.state.store.events_for_thread(id).unwrap();
    let told = events.iter().find_map(|event| match &event.payload {
        EventPayload::ProviderNotice { text, problem, .. } if text.contains("Generate code") => problem.clone(),
        _ => None,
    });
    assert!(told.expect("a notice").detail.unwrap().contains("no such tool"));
    assert_eq!(got.thread.status, ThreadStatus::Idle);
    let folder = world.checkout(id).await;
    assert!(folder.join("node_modules/made").exists() && !folder.join("never.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_repository_goes_up_in_pieces_and_goes_on_where_it_broke_off() {
    let world = World::fresh().await;
    world.approve(&[]).await;
    world.service.set_capabilities(|can| can.copy = false);
    // Many pieces in a test; no limit applies to the whole.
    let large: Vec<u8> = (0..4 * 1024 * 1024 / 16).flat_map(|_| *Uuid::new_v4().as_bytes()).collect();
    std::fs::write(world.at_home("large.bin"), &large).unwrap();
    git(&world.at_home(""), &["add", "."]);
    git(&world.at_home(""), &["commit", "-q", "-m", "large"]);
    let id = world.thread("say one").await;
    let box_id = world.box_of(id).await;
    let deadline = tokio::time::Instant::now() + WAIT;
    let begun = async || {
        let Some(daemon) = world.service.daemon(box_id).await else { return false };
        std::fs::read_dir(daemon.paths.root.join("uploads")).is_ok_and(|mut there| there.next().is_some())
    };
    while !begun().await {
        assert!(tokio::time::Instant::now() < deadline, "no upload began");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    world.service.wire(box_id).cut();
    world.says(id, "one").await;
    assert!(std::fs::read(world.checkout(id).await.join("large.bin")).unwrap() == large);

    // What is there already isn't sent again: a first half that differs stays as it is.
    let state = &world.home.state;
    let link = state.sandboxes.link(&state.store, id, true).await.unwrap();
    let target = Target { link, box_id, thread: Some(id), project_dir: "projects/app".into() };
    let uploads = world.service.daemon(box_id).await.unwrap().paths.root.join("uploads");
    let half = 100_001;
    std::fs::write(uploads.join("again"), vec![0u8; half]).unwrap();
    target.upload(state, &world.at_home("large.bin"), "again").await.unwrap();
    let arrived = std::fs::read(uploads.join("again")).unwrap();
    assert!(arrived[..half].iter().all(|byte| *byte == 0) && arrived[half..] == large[half..]);
    // Nothing outside the box's work folder can be named.
    for project in ["../elsewhere", "/tmp", ""] {
        assert!(target.ask::<Value>(state, BoxTask::Look { project: project.into() }).await.is_err(), "{project:?}");
    }
}

/// Puts the agent where its real installer does, and leaves a line for each time it ran.
const AGENT_INSTALLER: &str = r#"case "$1" in *claude*) name=claude ;; *codex*) name=codex ;; esac
mkdir -p "$HOME/.local/bin" && touch "$HOME/.local/bin/$name" && echo "$name" >> "$HOME/installed""#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_box_without_the_threads_agent_gets_it_and_copies_have_it_already() {
    let world = World::fresh().await;
    world.service.has_no_agents(None);
    world.approve(&[("Install", INSTALL)]).await;
    let first = world.thread("say one").await;
    let failed = world.until("it fails", first, |got| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Failed).await;
    let problem = failed.thread.sandbox.unwrap().problem.unwrap();
    assert_eq!(problem.title.as_deref(), Some("Claude Code couldn't be installed in this sandbox"));
    assert!(problem.detail.unwrap().contains("Could not resolve host"));
    assert_eq!(world.service.script.sessions().len(), 0);

    world.service.has_no_agents(Some(AGENT_INSTALLER));
    world.send(first, "say again").await;
    assert_eq!(said(&world.says(first, "again").await), ["one", "again"]);
    let steps = serde_json::to_string(&world.home.state.store.events_for_thread(first).unwrap()).unwrap();
    assert!(steps.contains("\"installing_agent\""), "the thread says what it waits for");
    let installed = async |id| read(world.service.work_dir(world.box_of(id).await).await.join("home/installed"));
    assert_eq!(installed(first).await, "claude\n", "no other agent");
    let (prepared, dir) = world.prepared_after(None).await;
    assert_eq!(read(dir.join("home/installed")), "claude\n");

    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!(world.service.calls(Op::Copy), 1);
    assert_eq!(installed(second).await, "claude\n", "from the prepared box, not installed again");

    // Another agent, once. The next prepared box has both.
    world.codex_signs_in(&codex_login("first", chrono::Duration::days(9)).1);
    let other = world.codex_in(None, "say three").await;
    world.says(other, "three").await;
    assert_eq!(installed(other).await, "claude\ncodex\n");
    let (_, dir) = world.prepared_after(Some(&prepared)).await;
    assert_eq!(read(dir.join("home/installed")), "claude\ncodex\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn the_prepared_box_of_a_removed_project_is_deleted() {
    let world = World::fresh().await;
    world.keep();
    world.approve(&[("Install", INSTALL)]).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.prepared_after(None).await;
    world.delete(id).await;
    world.until("its box is deleted", id, |got| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Deleted).await;
    world.call("projects.remove", json!({ "project_id": world.project.id })).await;
    world.eventually("nothing is left at the service", async || world.service.list().await.unwrap().is_empty()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_box_with_the_services_sign_ins_is_no_copy_and_installs_at_once() {
    let world = World::fresh().await;
    world.service.signs_in([ProviderKind::ClaudeCode], true);
    world.approve(&[("Install", INSTALL)]).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let start = || sign_in::at_service::start(&world.home.state, world.service.as_ref());
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!(world.service.calls(Op::Copy), 0);
    assert_eq!(read(world.checkout(second).await.join("node_modules/made")), "installed\n");
    assert!(world.sandbox(second).await.slow_start);
    assert_eq!(start(), Some(SandboxStart::Slow));
    // Nothing would be copied from one, so none is made.
    world.eventually("nothing is being prepared", async || !world.home.state.sandboxes.preparing.building()).await;
    assert!(world.prepared_boxes().await.is_empty());
    assert_eq!(world.service.calls(Op::Create), 2);

    // With Kybern's own it is a copy again, and the prepared box comes. Its name says what it is for, with a number when
    // another box at the service has it.
    world.service.fail(Op::Create, ServiceErrorKind::NameTaken);
    world.call("sandbox.sign_ins.prefer", json!({ "agent": "claude-code", "prefer": "kybern" })).await;
    assert_eq!(start(), Some(SandboxStart::Fast));
    let (_, folder) = world.prepared_after(None).await;
    assert_eq!(holding(&folder, "a placeholder"), Vec::<PathBuf>::new(), "a prepared box is signed in to nothing");
    assert_eq!(world.prepared_boxes().await.into_iter().map(|one| one.name).collect::<Vec<_>>(), ["app-template-2"]);
    let third = world.thread("say three").await;
    world.says(third, "three").await;
    assert_eq!(world.service.calls(Op::Copy), 1);
    assert!(!world.sandbox(third).await.slow_start);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_prepared_box_is_called_for_its_project_and_goes_once_new_sandboxes_are_no_copies() {
    let world = World::fresh().await;
    world.approve(&[("Install", INSTALL)]).await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    world.prepared_after(None).await;
    assert_eq!(world.prepared_boxes().await.into_iter().map(|one| one.name).collect::<Vec<_>>(), ["app-template"]);
    // A copy that the service still calls like its source keeps the thread's own name.
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    names::note(&world.home.state, world.box_of(second).await, "app-template").unwrap();
    assert_eq!(world.sandbox(second).await.name.as_deref(), Some("app-2"));

    // Now the service has the person's sign-in, and new sandboxes start with it instead.
    world.service.signs_in([ProviderKind::ClaudeCode], true);
    world.home.state.sandboxes.sign_ins_changed();
    world.eventually("the prepared box is gone", async || world.prepared_boxes().await.is_empty()).await;
}
