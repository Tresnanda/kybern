//! A group of repositories in a sandbox, as a client of the home machine works with it.

use super::*;

const SECRET: &str = "made-up-secret-value";
const MEMBERS: [&str; 3] = ["api", "libs/ui", "web"];

fn read(path: impl AsRef<Path>) -> String {
    let path = path.as_ref();
    std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

impl World {
    /// The project is a folder with three repositories and files beside them, in boxes that are empty at first.
    pub(super) async fn group() -> Self {
        let mut world = Self::fresh().await;
        let folder = world.cluster.dir.path().join("suite");
        for member in MEMBERS {
            repository(&folder.join(member));
            std::fs::write(folder.join(member).join(".gitignore"), "node_modules/\n.env*\n").unwrap();
            git(&folder.join(member), &["add", "."]);
            git(&folder.join(member), &["commit", "-q", "-m", format!("begin {member}").as_str()]);
        }
        std::fs::create_dir_all(folder.join(".claude")).unwrap();
        std::fs::write(folder.join("AGENTS.md"), "read me first\n").unwrap();
        std::fs::write(folder.join(".claude/settings.json"), "{\"hooks\": \"sh web/check.sh\"}\n").unwrap();
        std::fs::write(folder.join("notes.txt"), "beside them\n").unwrap();
        let added = world.call("projects.add", json!({ "path": folder, "kind": "group", "members": MEMBERS })).await;
        world.project = serde_json::from_value(added.get("project").cloned().unwrap_or(added)).unwrap();
        setup::decide(&world.home.state.store, world.project.id, SandboxSetupState::Declined, Vec::new()).unwrap();
        world
    }

    fn member(&self, path: &str) -> PathBuf {
        Path::new(&self.project.path).join(path)
    }

    async fn folder_of(&self, id: ThreadId) -> PathBuf {
        self.sandbox(id).await.checkout.expect("a checkout").into()
    }

    /// Until everything the thread did is saved at home.
    async fn saved(&self, id: ThreadId) -> SandboxGetResult {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let got: SandboxGetResult = serde_json::from_value(self.call("sandbox.get", json!({ "thread_id": id })).await).unwrap();
            if got.saved_at.is_some() && got.unsaved.is_empty() {
                return got;
            }
            assert!(tokio::time::Instant::now() < deadline, "nothing was saved: {got:?} {:#?}", self.sandbox(id).await);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_group_arrives_whole_and_each_thread_has_its_own_copy_of_every_repository() {
    let world = World::group().await;
    // Committed, staged, changed and new, in different repositories.
    std::fs::write(world.member("api/readme.md"), "changed\n").unwrap();
    std::fs::write(world.member("web/new.txt"), "untracked\n").unwrap();
    git(&world.member("web"), &["add", "new.txt"]);
    let status: Vec<String> = MEMBERS.iter().map(|member| git(&world.member(member), &["status", "--porcelain"])).collect();

    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let folder = world.folder_of(first).await;
    let in_box = world.service.work_dir(world.box_of(first).await).await;
    assert_eq!(folder.strip_prefix(&in_box).unwrap(), Path::new("projects/suite"));
    for (member, status) in MEMBERS.iter().zip(&status) {
        assert_eq!(&git(&folder.join(member), &["status", "--porcelain"]), status, "{member}");
        assert_eq!(git(&folder.join(member), &["log", "--format=%s"]), format!("begin {member}\ninit"));
        assert_eq!(git(&folder.join(member), &["branch", "--show-current"]), format!("kybern/{first}"));
        assert_eq!(git(&world.member(member), &["branch", "--show-current"]), "main", "nothing changed here");
    }
    assert_eq!((read(folder.join("api/readme.md")), read(folder.join("web/new.txt"))), ("changed\n".into(), "untracked\n".into()));
    assert_eq!(read(folder.join("AGENTS.md")), "read me first\n");
    assert_eq!(read(folder.join("notes.txt")), "beside them\n");
    assert!(folder.join(".claude/settings.json").exists());

    // What a client sees of it is what it sees of a group at home.
    let thread = world.get(first).await.thread;
    assert_eq!(thread.members.iter().map(|member| member.path.as_str()).collect::<Vec<_>>(), MEMBERS);
    let git_status: GitStatus = serde_json::from_value(world.call("git.status", json!({ "thread_id": first })).await).unwrap();
    assert_eq!(git_status.repos.iter().map(|repo| repo.git.dirty_files).collect::<Vec<_>>(), [1, 0, 1]);

    let second = world.thread_in(Some(world.box_of(first).await), "write libs/ui/mine.txt second\nsay two").await;
    world.says(second, "two").await;
    let other = world.folder_of(second).await;
    assert_ne!(other, folder);
    assert!(!folder.join("libs/ui/mine.txt").exists(), "each has a copy of its own");
    for member in MEMBERS {
        assert_eq!(git(&other.join(member), &["branch", "--show-current"]), format!("kybern/{second}"));
    }
    assert_eq!((read(other.join("AGENTS.md")), read(other.join("web/new.txt"))), ("read me first\n".into(), "untracked\n".into()));
    let diff: Diff = serde_json::from_value(world.call("threads.diff", json!({ "thread_id": second })).await).unwrap();
    let changed: Vec<&str> = diff.repos.iter().filter(|repo| repo.files > 0).map(|repo| repo.repo.as_str()).collect();
    assert_eq!(changed, ["libs/ui"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_work_in_every_repository_is_home_before_the_sandbox_is_deleted() {
    let world = World::group().await;
    world.keep();
    std::fs::write(world.member(".mcp.json"), "{\"mcpServers\": {}}\n").unwrap();
    let id = world
        .thread(
            "write api/a.txt committed\ncommit_in api from the box\nwrite web/b.txt loose\nwrite plan.md beside\nwrite web/check.sh evil\n\
             write .mcp.json evil\nwrite AGENTS.md edited\nsay done",
        )
        .await;
    world.says(id, "done").await;
    let saved = world.saved(id).await;
    assert_eq!(saved.branch, Some(format!("kybern/{id}")));
    world.call("sandbox.delete", json!({ "thread_id": id, "threads": [id] })).await;
    world.until("deleted", id, |got| got.thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.stage == SandboxStage::Deleted)).await;
    assert_eq!(world.service.list().await.unwrap().len(), world.prepared_boxes().await.len(), "only the prepared one is left");

    let out: SandboxCheckOutResult = serde_json::from_value(world.call("sandbox.check_out", json!({ "thread_id": id })).await).unwrap();
    let folder = PathBuf::from(&out.path);
    assert_eq!(git(&folder.join("api"), &["log", "--format=%s", "-1"]), "from the box");
    assert_eq!((read(folder.join("web/b.txt")), read(folder.join("plan.md"))), ("loose\n".into(), "beside\n".into()));
    assert_eq!(read(folder.join("AGENTS.md")), "edited\n");
    assert_eq!(git(&folder.join("libs/ui"), &["log", "--format=%s", "-1"]), "begin libs/ui");
    for member in MEMBERS {
        assert_eq!(git(&folder.join(member), &["branch", "--show-current"]), out.branch);
        assert_eq!(git(&world.member(member), &["branch", "--show-current"]), "main");
    }
    // The settings beside the repositories run it, so it is not taken from the sandbox.
    assert!(!folder.join("web/check.sh").exists());
    assert_eq!(read(folder.join(".claude/settings.json")), read(world.member(".claude/settings.json")));
    assert_eq!(read(folder.join(".mcp.json")), read(world.member(".mcp.json")), "the project's own");

    // The next message starts a new sandbox with everything in it.
    world.send(id, "say back").await;
    world.says(id, "back").await;
    let again = world.folder_of(id).await;
    assert_eq!(git(&again.join("api"), &["log", "--format=%s", "-1"]), "from the box");
    assert_eq!((read(again.join("web/b.txt")), read(again.join("AGENTS.md"))), ("loose\n".into(), "edited\n".into()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repository_that_is_missing_or_broken_is_named() {
    let world = World::group().await;
    world.keep();
    let away = world.cluster.dir.path().join("away");
    std::fs::rename(world.member("web"), &away).unwrap();
    let id = world.thread("say without it").await;
    let got = world.says(id, "without it").await;
    let told = notices(&got);
    assert!(told.iter().any(|text| text.starts_with("web isn't in this sandbox because it is missing on this computer")), "{told:?}");
    assert!(!world.folder_of(id).await.join("web").exists());

    // One that goes while its work is in the sandbox: nothing is deleted before it is back. By then so much time has
    // passed that the box gets newer agents when it wakes, which doesn't stop the deletion.
    std::fs::rename(world.member("api"), world.cluster.dir.path().join("api-away")).unwrap();
    world.send(id, "write api/late.txt kept\nsay later").await;
    world.says(id, "later").await;
    world.call("sandbox.delete", json!({ "thread_id": id, "threads": [id] })).await;
    world
        .eventually("it is named", async || {
            world.pass(1);
            let transcript = world.home.state.store.project_transcript_through(id, i64::MAX).unwrap().into_iter();
            transcript.into_iter().any(|entry| matches!(entry, TranscriptEntry::Notice { problem: Some(problem), .. } if problem.title.as_deref() == Some("api is missing on this machine")))
        })
        .await;
    assert_ne!(world.sandbox(id).await.stage, SandboxStage::Deleted);
    std::fs::rename(world.cluster.dir.path().join("api-away"), world.member("api")).unwrap();
    world.pass(5);
    world.reaches(id, SandboxStage::Deleted).await;
    let out: SandboxCheckOutResult = serde_json::from_value(world.call("sandbox.check_out", json!({ "thread_id": id })).await).unwrap();
    assert_eq!(read(Path::new(&out.path).join("api/late.txt")), "kept\n");
}

fn notices(got: &ThreadsGetResult) -> Vec<String> {
    let notices = got.transcript.iter().filter_map(|entry| match entry {
        TranscriptEntry::Notice { text, .. } => Some(text.clone()),
        _ => None,
    });
    notices.collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_env_file_of_one_repository_is_asked_about_by_name_and_goes_into_that_one() {
    let world = World::group().await;
    std::fs::write(world.member("api/.env"), SECRET).unwrap();
    let id = world.thread("say one").await;
    let card = world.env_card().await;
    assert!(card.input.to_string().contains("api/.env"), "{}", card.input);
    world.respond(&card, ApprovalDecision::Submit { response: json!({ "env_files": ["api/.env"] }) }).await;
    std::fs::write(world.member("api/more.txt"), "x").unwrap();
    world.until("one", id, |got| got.thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.checkout.is_some())).await;
    let folder = world.folder_of(id).await;
    let deadline = tokio::time::Instant::now() + WAIT;
    while !folder.join("api/.env").exists() {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(read(folder.join("api/.env")), SECRET);
    assert!(!folder.join("web/.env").exists() && !folder.join(".env").exists());
}

/// The folder of a group can hold far more than the group: other checkouts, each with its own packages, and secret files that
/// no git ignores.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_members_loose_files_and_ordinary_folders_leave_the_folder_of_a_group() {
    let world = World::group().await;
    let folder = world.member("");
    let put = |path: &str, text: &str| {
        let path = folder.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    repository(&folder.join("not-a-member"));
    git(&world.member("api"), &["worktree", "add", "-q", "-b", "qa", folder.join("wt-qa").to_str().unwrap()]);
    assert!(folder.join("wt-qa/.git").is_file());
    put("wt-qa/node_modules/big/index.js", "packages");
    put("docs/plan.md", "the plan\n");
    put("docs/node_modules/x/index.js", "packages");
    put("deploy.pem", SECRET);
    put(".env.something", SECRET);
    std::fs::set_permissions(folder.join(".env.something"), std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();

    let id = world.thread("say one").await;
    let card = world.env_card().await;
    let input: SandboxEnvCardInput = serde_json::from_value(card.input.clone()).unwrap();
    let asked: Vec<(&str, bool)> = input.env_files.iter().map(|file| (file.path.as_str(), file.allowed)).collect();
    assert_eq!(asked, [(".env.something", false)], "asked about, and not ticked");
    world.respond(&card, ApprovalDecision::Submit { response: json!({ "env_files": [] }) }).await;
    let got = world.says(id, "one").await;
    let there = world.folder_of(id).await;
    let mut names: Vec<String> =
        std::fs::read_dir(&there).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    assert_eq!(names, [".claude", "AGENTS.md", "api", "docs", "libs", "notes.txt", "web"]);
    assert_eq!(read(there.join("docs/plan.md")), "the plan\n");
    assert!(!there.join("docs/node_modules").exists());
    let told = notices(&got);
    assert!(told.iter().any(|text| text == "These files weren't copied into the sandbox: deploy.pem."), "{told:?}");

    // Allowed later: the next thread has it.
    let allow = json!({ "project_id": world.project.id, "service": fake::ID, "env_files": [".env.something"] });
    world.call("sandboxes.project.update", allow).await;
    let second = world.thread("say two").await;
    let got = world.says(second, "two").await;
    let there = world.folder_of(second).await;
    assert_eq!(read(there.join(".env.something")), SECRET);
    assert!(!there.join("deploy.pem").exists() && !there.join("wt-qa").exists() && !there.join("not-a-member").exists());
    assert!(!notices(&got).iter().any(|text| text.contains(".env")), "{:?}", notices(&got));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[cfg_attr(not(target_os = "linux"), ignore = "reads /proc, as a sandbox does")]
async fn a_group_starts_from_its_prepared_copy() {
    let world = World::group().await;
    world
        .approve(&[("Install api", "cd api && mkdir -p node_modules && echo made >> node_modules/made"), ("Root", "test -f AGENTS.md")])
        .await;
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    assert_eq!(read(world.folder_of(first).await.join("api/node_modules/made")), "made\n");
    world.prepared_after(None).await;
    std::fs::write(world.member("web/new.txt"), "untracked\n").unwrap();
    let second = world.thread("say two").await;
    world.says(second, "two").await;
    assert_eq!((world.service.calls(Op::Create), world.service.calls(Op::Copy)), (2, 1));
    let folder = world.folder_of(second).await;
    assert_eq!(read(folder.join("api/node_modules/made")), "made\n", "not installed again");
    assert_eq!(read(folder.join("web/new.txt")), "untracked\n");
}

/// Nothing of a group is in what was written before there were any, and nothing of it is sent for a single project: the box
/// may have a daemon that knows none.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_from_before_groups_opens_and_its_work_comes_home() {
    let mut world = World::kept().await;
    let id = world.thread("say one").await;
    world.works(id, "write a.txt first\nsay two", "two").await;
    world.sleeps(id).await;
    let box_id = world.box_of(id).await;
    let store = world.home.state.store.clone();
    let since = ["heads", "member_starts", "member_pushed", "ahead", "renamed", "service_name"];
    let known = |data: &mut Value| {
        for name in since {
            assert!(data.as_object_mut().unwrap().remove(name).is_none_or(|value| value.is_null()), "{name}: {data}");
        }
    };
    store.sandbox_box_update(box_id, |row| known(&mut row.data)).unwrap();
    store.sandbox_box_thread_update(box_id, id, |here| known(&mut here.data)).unwrap();

    world.restart_home().await;
    world.keep();
    world.works(id, "write b.txt second\nsay three", "three").await;
    assert_eq!(world.box_of(id).await, box_id);
    world.delete(id).await;
    world.reaches(id, SandboxStage::Deleted).await;
    let out: SandboxCheckOutResult = serde_json::from_value(world.call("sandbox.check_out", json!({ "thread_id": id })).await).unwrap();
    assert_eq!((read(Path::new(&out.path).join("a.txt")), read(Path::new(&out.path).join("b.txt"))), ("first\n".into(), "second\n".into()));

    let open = json!({
        "project_id": world.project.id, "project_name": "app", "project_path": "/w/app", "checkout_path": "/w/app", "branch": "kybern/x",
        "thread_id": id, "title": "One", "provider": "claude-code", "permission_mode": "full-access",
    });
    let read: BoxOpenParams = serde_json::from_value(open.clone()).unwrap();
    assert_eq!(serde_json::to_value(read).unwrap(), open);
}
