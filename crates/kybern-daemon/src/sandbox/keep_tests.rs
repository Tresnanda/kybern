//! Saving, sleeping, deleting and restoring, as a client of the home machine sees them. Time passes only when a test
//! says so ([`Sandboxes::pass`]).

use super::*;
use chrono::Duration as Time;

#[path = "names_tests.rs"]
mod named;

impl World {
    /// With the task that saves the threads' work, as in a daemon.
    pub(super) async fn kept() -> Self {
        let world = Self::new().await;
        world.keep();
        world
    }

    pub(super) fn keep(&self) {
        tokio::spawn(keep::run(self.home.state.clone()));
    }

    pub(super) fn pass(&self, minutes: i64) {
        self.home.state.sandboxes.pass(Time::minutes(minutes));
    }

    pub(super) async fn info(&self, id: ThreadId) -> SandboxGetResult {
        serde_json::from_value(self.call("sandbox.get", json!({ "thread_id": id })).await).unwrap()
    }

    /// Send a message and wait until what the agent did for it is saved at home.
    pub(super) async fn works(&self, id: ThreadId, script: &str, last: &str) {
        let before = self.info(id).await.saved_at;
        self.send(id, script).await;
        self.says(id, last).await;
        self.saved_since(id, before).await;
    }

    pub(super) async fn saved_since(&self, id: ThreadId, before: Option<chrono::DateTime<chrono::Utc>>) {
        self.eventually("the work is saved", async || {
            let info = self.info(id).await;
            info.saved_at > before && !info.unsaved.contains(&id)
        })
        .await;
    }

    pub(super) async fn eventually(&self, what: &str, mut done: impl AsyncFnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + WAIT;
        while !done().await {
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting until {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    pub(super) async fn reaches(&self, id: ThreadId, stage: SandboxStage) {
        self.until(&format!("{stage:?}"), id, |got| got.thread.sandbox.as_ref().unwrap().stage == stage).await;
    }

    pub(super) async fn delete(&self, id: ThreadId) {
        let threads = self.info(id).await.threads;
        self.call("sandbox.delete", json!({ "thread_id": id, "threads": threads })).await;
    }

    /// The thread's folder in its box.
    pub(super) async fn folder(&self, id: ThreadId) -> PathBuf {
        self.sandbox(id).await.checkout.expect("a checkout").into()
    }

    /// What the thread itself says, as every client reads it.
    pub(super) async fn notices(&self, id: ThreadId) -> Vec<String> {
        let transcript = self.home.state.store.project_transcript_through(id, i64::MAX).unwrap().into_iter();
        let text = |entry: TranscriptEntry| match entry {
            TranscriptEntry::Notice { text, .. } => Some(text),
            _ => None,
        };
        transcript.filter_map(text).collect()
    }

    /// Change what the box says about each save it wrote.
    pub(super) fn spoil_saves(&self, box_id: Uuid, thread: ThreadId) {
        self.service.wire(box_id).tamper(move |mut frame| {
            if let Some(work) = frame["result"]["done"]["work"].as_object_mut()
                && work["branch"] == json!(format!("kybern/{thread}"))
            {
                work.insert("worktree".into(), json!("1".repeat(40)));
            }
            vec![frame]
        });
    }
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

const SECRET: &str = "made-up-secret-value";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thread_whose_box_was_deleted_goes_on_with_its_work_and_conversation() {
    let world = World::kept().await;
    let id = world.thread("write new.txt untracked\nsay first\nwait edits").await;
    world.service.script.reached("edits").await;
    let folder = world.folder(id).await;
    std::fs::write(folder.join("staged.txt"), "staged\n").unwrap();
    git(&folder, &["add", "staged.txt"]);
    std::fs::write(folder.join("staged.txt"), "staged, then changed\n").unwrap();
    std::fs::write(folder.join("readme.md"), "hello, changed\n").unwrap();
    std::fs::write(folder.join(".env"), SECRET).unwrap();
    std::fs::create_dir_all(folder.join("node_modules/dep")).unwrap();
    std::fs::write(folder.join("node_modules/dep/index.js"), SECRET).unwrap();
    std::fs::write(folder.join(".git-credentials"), SECRET).unwrap();
    std::fs::create_dir_all(folder.join("venv/lib")).unwrap();
    std::fs::write(folder.join("venv/lib/dep.py"), SECRET).unwrap();
    std::fs::write(folder.join(".git/info/exclude"), "venv/\n").unwrap();
    world.service.script.open("edits");
    world.saved_since(id, None).await;
    let first_box = world.box_of(id).await;
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    assert_eq!(world.service.calls(Op::Delete), 1);
    assert!(world.service.list().await.unwrap().is_empty());
    assert!(holding(world.cluster.dir.path(), SECRET).is_empty(), "no login or dependency came home");
    assert_eq!(said(&world.get(id).await), ["first"], "the conversation is here without a box");

    world.send(id, "say second").await;
    let got = world.says(id, "second").await;
    assert_eq!(said(&got), ["first", "second"]);
    assert_ne!(world.box_of(id).await, first_box);
    let folder = world.folder(id).await;
    assert_eq!(git(&folder, &["status", "--porcelain"]).lines().collect::<Vec<_>>(), ["M readme.md", "AM staged.txt", "?? new.txt"]);
    assert_eq!(git(&folder, &["show", ":staged.txt"]), "staged");
    let read = |name: &str| std::fs::read_to_string(folder.join(name)).unwrap();
    assert_eq!((read("staged.txt"), read("readme.md")), ("staged, then changed\n".into(), "hello, changed\n".into()));
    assert_eq!(read("new.txt"), "untracked\n");
    assert_eq!(git(&folder, &["branch", "--show-current"]), format!("kybern/{id}"));
    assert!(!folder.join(".env").exists() && !folder.join("node_modules").exists() && !folder.join("venv").exists());
    // The same conversation, not a summary of it.
    let sessions = world.service.script.sessions();
    assert!(sessions[1].resume_session_id.is_some());
    assert_eq!(world.service.script.asked()[1], "say second");
    assert!(world.notices(id).await.is_empty(), "{:?}", world.notices(id).await);
    // And the next save builds on it.
    world.works(id, "write new.txt again\nsay third", "third").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_cannot_resume_starts_from_a_note_and_the_thread_says_so() {
    let world = World::kept().await;
    world.service.script.forget_conversations();
    let id = world.thread("write a.txt words\nsay first").await;
    world.says(id, "first").await;
    world.saved_since(id, None).await;
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    world.send(id, "say second").await;
    world.says(id, "second").await;
    assert_eq!(std::fs::read_to_string(world.folder(id).await.join("a.txt")).unwrap(), "words\n");
    let asked = world.service.script.asked();
    assert!(asked[1].contains("# Hand-off") && asked[1].contains("write a.txt words"), "{}", asked[1]);
    assert_eq!(super::asked(&world.get(id).await), ["write a.txt words\nsay first", "say second"], "the note is only for the agent");
    let notices = world.notices(id).await;
    assert!(notices.len() == 1 && notices[0].contains("starts again from a summary"), "{notices:?}");
    // Once.
    world.send(id, "say third").await;
    world.says(id, "third").await;
    assert_eq!(world.service.script.asked()[2], "say third");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_failed_save_of_two_keeps_the_box_until_it_works() {
    let world = World::kept().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    world.saved_since(first, None).await;
    let box_id = world.box_of(first).await;
    let second = world.thread_in(Some(box_id), "say two").await;
    world.says(second, "two").await;
    world.saved_since(second, None).await;
    world.spoil_saves(box_id, second);
    for id in [first, second] {
        world.send(id, "write late.txt words\nsay done").await;
        world.says(id, "done").await;
    }
    world.delete(first).await;
    // Only one of them can be saved, again and again.
    for _ in 0..4 {
        let failures = async || {
            let row = world.home.state.store.sandbox_box(box_id).unwrap().unwrap();
            row.data["life"]["threads"][second.to_string()]["save"]["failures"].as_u64().unwrap()
        };
        let before = failures().await;
        world.pass(24 * 60);
        world.eventually("it is tried again", async || failures().await > before).await;
    }
    let info = world.info(first).await;
    assert_eq!((info.unsaved.as_slice(), info.threads.len()), ([second].as_slice(), 2));
    assert_eq!(world.service.calls(Op::Delete), 0);
    assert!(world.notices(second).await.iter().any(|text| text.contains("delete it again")));

    world.service.wire(box_id).behave();
    world.pass(24 * 60);
    for id in [first, second] {
        world.reaches(id, SandboxStage::Deleted).await;
    }
    assert_eq!(world.service.calls(Op::Delete), 1);
    // Each gets a box of its own when it is used, and the other stays as it is.
    world.send(second, "say back").await;
    world.says(second, "back").await;
    assert_eq!(std::fs::read_to_string(world.folder(second).await.join("late.txt")).unwrap(), "words\n");
    assert_eq!(world.sandbox(first).await.stage, SandboxStage::Deleted);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn archiving_one_of_two_threads_removes_its_checkout_and_the_last_one_the_box() {
    let world = World::kept().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let box_id = world.box_of(first).await;
    let second = world.thread_in(Some(box_id), "write b.txt words\nsay two").await;
    world.says(second, "two").await;
    let folder = world.folder(second).await;
    world.call("threads.archive", json!({ "thread_id": second })).await;
    world.reaches(second, SandboxStage::Deleted).await;
    assert!(!folder.exists());
    assert_eq!(world.info(first).await.threads, [first]);
    world.works(first, "say still here", "still here").await;
    assert_eq!(world.service.calls(Op::Delete), 0);
    world.call("threads.archive", json!({ "thread_id": first })).await;
    world.reaches(first, SandboxStage::Deleted).await;
    assert_eq!(world.service.calls(Op::Delete), 1);

    // Back from the archive, with its work.
    world.call("threads.unarchive", json!({ "thread_id": second })).await;
    world.send(second, "say again").await;
    world.says(second, "again").await;
    assert_eq!(std::fs::read_to_string(world.folder(second).await.join("b.txt")).unwrap(), "words\n");
}

/// The box is awake although it had time to fall asleep, because the service was asked to leave it alone.
#[cfg(unix)]
async fn stays_awake(world: &World, box_id: Uuid, by: &str) {
    let until = || world.home.state.store.sandbox_box(box_id).unwrap().unwrap().awake_until;
    // One look sees what runs in it, the next one asks. Then hours pass, so what was asked before is over.
    for _ in 0..3 {
        let before = until();
        world
            .eventually(&format!("the box is kept awake by {by}"), async || {
                world.pass(0);
                until() > before
            })
            .await;
        world.pass(3 * 60);
    }
    assert_eq!(world.service.calls(Op::Sleep), 0);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_sleeps_when_nothing_uses_it() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    let box_id = world.box_of(id).await;
    let there = world.service.daemon(box_id).await.unwrap();

    let terminal = world.call("terminals.create", json!({ "thread_id": id, "command": ["/bin/sleep", "100000"] })).await;
    stays_awake(&world, box_id, "a terminal").await;
    world.call("terminals.close", json!({ "terminal_id": terminal["id"] })).await;

    std::fs::write(world.folder(id).await.join("page.html"), "<p>hi</p>").unwrap();
    let preview = world.call("previews.open", json!({ "thread_id": id, "target": "page.html" })).await;
    assert!(preview["ticket"].is_string(), "{preview}");
    stays_awake(&world, box_id, "a preview").await;
    there.previews.revoke_thread(id);

    let task = |status: &str| -> RuntimeTask {
        let now = chrono::Utc::now();
        serde_json::from_value(json!({
            "id": "job", "thread_id": id, "kind": "process", "status": status, "description": "a build",
            "origin_turn_id": Uuid::now_v7(), "title": "a build",
            "started_at": now, "updated_at": now, "started_seq": 0, "updated_seq": 0,
        }))
        .unwrap()
    };
    there.store.event_append(id, None, EventPayload::RuntimeTaskStarted { task: task("running") }).unwrap();
    stays_awake(&world, box_id, "a job").await;
    there.store.event_append(id, None, EventPayload::RuntimeTaskCompleted { task: task("completed") }).unwrap();

    world
        .eventually("it falls asleep", async || {
            world.pass(6);
            world.sandbox(id).await.stage == SandboxStage::Asleep
        })
        .await;
    assert!(world.info(id).await.unsaved.is_empty());
    // And is there for the next message.
    world.works(id, "say two", "two").await;
    assert_eq!(world.service.calls(Op::Create), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_nobody_used_for_two_weeks_is_deleted_without_waking_it() {
    let world = World::kept().await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    world.pass(6);
    world
        .eventually("it falls asleep", async || {
            world.pass(6);
            world.sandbox(id).await.stage == SandboxStage::Asleep
        })
        .await;
    world.pass(15 * 24 * 60);
    world.reaches(id, SandboxStage::Deleted).await;
    assert_eq!((world.service.calls(Op::Delete), world.service.calls(Op::Wake)), (1, 1), "woken once, when it was new");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn work_finished_while_the_home_machine_was_off_arrives_when_it_is_back() {
    let mut world = World::kept().await;
    let id = world.thread("say ready\nwait gone\nwrite away.txt done alone\nsay while you were away").await;
    world.service.script.reached("gone").await;
    let box_id = world.box_of(id).await;
    let there = world.service.daemon(box_id).await.unwrap();
    world.home.stop();
    world.service.wire(box_id).cut();
    world.service.script.open("gone");
    eventually("the box is done", WAIT, || there.store.thread_get(id).unwrap().unwrap().status == ThreadStatus::Idle).await;
    // The service even puts the box to sleep before anyone is back.
    world.service.falls_asleep(box_id).await;
    world.restart_home().await;
    world.keep();
    world
        .eventually("it arrives", async || {
            // The first save can meet the box as it is found asleep, and is tried again a minute later.
            world.pass(1);
            said(&world.get(id).await).iter().any(|said| said == "while you were away")
        })
        .await;
    world.saved_since(id, None).await;
    let made = world.call("sandbox.check_out", json!({ "thread_id": id })).await;
    let here = Path::new(made["path"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(here.join("away.txt")).unwrap(), "done alone\n");
    // The user's own checkout is as it was.
    let app = world.cluster.dir.path().join("app");
    assert_eq!((git(&app, &["status", "--porcelain"]), git(&app, &["branch", "--show-current"])), (String::new(), "main".into()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_vanished_costs_only_what_was_not_saved() {
    let world = World::kept().await;
    let id = world.thread("write kept.txt words\nsay one").await;
    world.says(id, "one").await;
    world.saved_since(id, None).await;
    world.send(id, "write lost.txt words\nsay two\nwait never").await;
    world.until("the turn is known here", id, |got| said(got).len() == 2).await;
    world.service.loses(world.box_of(id).await).await;
    world.reaches(id, SandboxStage::Deleted).await;
    let events = world.home.state.store.events_for_thread(id).unwrap();
    let notice =
        events.iter().position(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text.contains("is lost")));
    let gone = events.iter().position(|event| {
        matches!(&event.payload, EventPayload::ThreadUpdated { thread } if thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.stage == SandboxStage::Deleted))
    });
    assert!(notice.is_some() && notice < gone, "nobody sees it gone without the reason: {notice:?} {gone:?}");
    world.send(id, "say three").await;
    world.says(id, "three").await;
    let folder = world.folder(id).await;
    assert!(folder.join("kept.txt").exists() && !folder.join("lost.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deleting_a_sandbox_names_the_threads_it_is_about() {
    let world = World::kept().await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let second = world.thread_in(Some(world.box_of(first).await), "say two").await;
    world.says(second, "two").await;
    assert_eq!(world.info(second).await.threads.len(), 2);
    let refused = world.refused("sandbox.delete", json!({ "thread_id": first, "threads": [first] })).await;
    assert_eq!(subject(&refused), sandbox_subjects::BOX_UNAVAILABLE);
}

/// `git push` as the agent runs it: whether it worked, and what it printed.
#[cfg(unix)]
fn pushes(folder: &Path, thread: ThreadId, args: &[&str]) -> (bool, String) {
    tokio::task::block_in_place(|| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(folder)
            .arg("push")
            .args(args)
            .env("KYBERN_THREAD_ID", thread.to_string())
            .output()
            .unwrap();
        (output.status.success(), String::from_utf8_lossy(&output.stderr).into_owned())
    })
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_without_a_login_pushes_its_own_branches_through_the_home_machine() {
    let world = World::kept().await;
    let root = world.cluster.dir.path();
    let (origin, app) = (root.join("origin.git"), root.join("app"));
    let address = origin.to_str().unwrap();
    git(root, &["init", "-q", "--bare", "-b", "main", address]);
    git(&app, &["remote", "add", "origin", address]);
    git(&app, &["push", "-q", "origin", "main", "main:theirs"]);
    let image = world.service.image().join("projects/app");
    std::fs::remove_dir_all(&image).unwrap();
    git(root, &["clone", "-q", address, image.to_str().unwrap()]);
    let at_origin = |branch: &str| git(&origin, &["for-each-ref", "--format=%(objectname)", &format!("refs/heads/{branch}")]);
    let main = at_origin("main");
    let commit = |folder: &Path, name: &str| {
        std::fs::write(folder.join(name), name).unwrap();
        git(folder, &["add", name]);
        git(folder, &["commit", "-qm", name]);
        git(folder, &["rev-parse", "HEAD"])
    };

    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let folder = world.folder(id).await;
    let work = commit(&folder, "work.txt");
    let own = format!("kybern/{id}");
    let (done, said) = pushes(&folder, id, &["-u", "origin", "HEAD"]);
    assert!(done, "{said}");
    assert_eq!(at_origin(&own), work);
    let (done, said) = pushes(&folder, id, &["origin", "HEAD:feature"]);
    assert!(done, "{said}");

    for (args, why) in [
        (&["origin", "HEAD:main"][..], "main is the default branch"),
        (&["--force", "origin", "HEAD:theirs"], "theirs was not created in this sandbox"),
        (&["origin", ":feature"], "can't delete branches"),
        (&["origin", "HEAD:refs/tags/v1"], "only push branches"),
        (&["origin", "HEAD:one", "HEAD:two"], "one branch at a time"),
    ] {
        let (done, said) = pushes(&folder, id, args);
        assert!(!done && said.contains(why), "{args:?}: {said}");
    }
    assert_eq!((at_origin("main"), at_origin("theirs"), at_origin("one")), (main.clone(), main, String::new()));
    // The box says which remote it means, and home only ever pushes to the project's own.
    git(&folder, &["config", "remote.origin.url", "https://example.com/other.git"]);
    let (done, said) = pushes(&folder, id, &["origin", "HEAD:elsewhere"]);
    assert!(!done && said.contains("only push to this project's origin"), "{said}");
    assert_eq!(at_origin("elsewhere"), "");
    git(&folder, &["config", "remote.origin.url", address]);

    // A new box knows nothing of these pushes. The home machine does.
    world.works(id, "say two", "two").await;
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    world.works(id, "say three", "three").await;
    let folder = world.folder(id).await;
    git(&folder, &["commit", "-q", "--amend", "-m", "again"]);
    let (done, said) = pushes(&folder, id, &["--force", "origin", "HEAD:feature"]);
    assert!(done, "{said}");
    assert_eq!(at_origin("feature"), git(&folder, &["rev-parse", "HEAD"]));
    assert!(!git(&app, &["for-each-ref"]).contains("refs/kybern/push"), "nothing of a push stays in the user's checkout");
}

/// The box knows the id of a commit of the user's checkout that was never published. That doesn't get it pushed.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_cannot_have_a_commit_pushed_that_it_never_had() {
    let world = World::kept().await;
    let root = world.cluster.dir.path();
    let (origin, app) = (root.join("origin.git"), root.join("app"));
    let address = origin.to_str().unwrap();
    git(root, &["init", "-q", "--bare", "-b", "main", address]);
    git(&app, &["remote", "add", "origin", address]);
    git(&app, &["push", "-q", "origin", "main"]);
    let image = world.service.image().join("projects/app");
    std::fs::remove_dir_all(&image).unwrap();
    git(root, &["clone", "-q", address, image.to_str().unwrap()]);

    let id = world.thread("say one").await;
    world.says(id, "one").await;
    git(&app, &["switch", "-qc", "private"]);
    git(&app, &["commit", "-qm", "private", "--allow-empty"]);
    let private = git(&app, &["rev-parse", "HEAD"]);
    git(&app, &["switch", "-q", "main"]);

    let folder = world.folder(id).await;
    git(&folder, &["commit", "-qm", "work", "--allow-empty"]);
    let work = git(&folder, &["rev-parse", "HEAD"]);
    let wire = world.service.wire(world.box_of(id).await);
    wire.sends_no_commits();
    world.works(id, "say two", "two").await;
    let (from, to) = (work.clone(), private.clone());
    wire.tamper(move |message| vec![serde_json::from_str(&message.to_string().replace(&from, &to)).unwrap()]);
    let (done, said) = pushes(&folder, id, &["origin", "HEAD:leak"]);
    assert!(!done, "{said}");
    assert_eq!(git(&origin, &["for-each-ref", "--format=%(refname)"]), "refs/heads/main");
}
