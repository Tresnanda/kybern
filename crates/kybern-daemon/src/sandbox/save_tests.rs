use std::process::Command;

use crate::network::testutil::TempDir;
use kybern_git::work_snapshot::LeftOutReason;

use super::*;

const SESSION: &str = "0a1b2c3d-0000-4000-8000-000000000001";
const AGENT: ProviderKind = ProviderKind::ClaudeCode;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_string()
}

fn write(path: PathBuf, contents: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, contents).unwrap();
}

/// A home machine with a checkout, and boxes with clones of it.
struct World {
    dir: TempDir,
    home: Home,
    thread: ThreadId,
    base: Vec<String>,
}

impl World {
    fn new() -> Self {
        let dir = TempDir::new("sandbox-save");
        let checkout = dir.path().join("home/app");
        std::fs::create_dir_all(&checkout).unwrap();
        git(&checkout, &["init", "-q", "-b", "main"]);
        write(checkout.join("a.txt"), "one\n");
        write(checkout.join(".gitignore"), "*.db\nnode_modules\n.env\n");
        git(&checkout, &["add", "-A"]);
        git(&checkout, &["commit", "-qm", "first"]);
        let base = vec![git(&checkout, &["rev-parse", "HEAD"])];
        let home = Home::new(&dir.path().join("data"));
        Self { dir, home, thread: Uuid::now_v7(), base }
    }

    fn checkout(&self) -> Repo {
        Repo::new(self.dir.path().join("home/app"))
    }

    /// A fresh box with the project, as a prepared one would be.
    fn new_box(&self, name: &str) -> Repo {
        let path = self.dir.path().join(name).join("app");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        git(self.dir.path(), &["clone", "-q", self.checkout().workdir.to_str().unwrap(), path.to_str().unwrap()]);
        Repo::new(path)
    }

    fn context(&self, name: &str) -> ProbeContext {
        let config = self.dir.path().join(name).join("claude").to_string_lossy().into_owned();
        // Every box has the project at the same path.
        ProbeContext { binary: None, cwd: Some("/work/app".into()), env: [("CLAUDE_CONFIG_DIR".to_string(), config)].into() }
    }

    fn conversation(&self, name: &str) -> PathBuf {
        self.dir.path().join(name).join(format!("claude/projects/-work-app/{SESSION}.jsonl"))
    }

    async fn prepare(&self, name: &str, known: &Known) -> Result<Manifest> {
        let context = self.context(name);
        let agent = Agent { provider: ProviderKind::ClaudeCode, session_id: SESSION, context: &context };
        let repo = Repo::new(self.dir.path().join(name).join("app"));
        prepare(&self.dir.path().join(name).join("save"), &repo, Some(agent), &leave_out::generated(&[]), known).await
    }

    /// The parts the home machine asks for, moved over as the connection would.
    fn fetch(&self, name: &str, manifest: &Manifest) -> Vec<PartKind> {
        let incoming = self.home.incoming(self.thread);
        std::fs::create_dir_all(&incoming).unwrap();
        let wanted: Vec<PartKind> = PartKind::ALL
            .into_iter()
            .filter(|kind| manifest.part(*kind).is_some_and(|part| self.home.wants(self.thread, *kind, part).unwrap()))
            .collect();
        for kind in &wanted {
            std::fs::copy(kind.path(&self.dir.path().join(name).join("save")), kind.path(&incoming)).unwrap();
        }
        wanted
    }

    async fn save(&self, name: &str, saved: Option<&Manifest>) -> Manifest {
        let known = self.home.known(self.thread, &self.checkout(), saved, &whole(&self.base)).await;
        let manifest = self.prepare(name, &known).await.unwrap();
        self.fetch(name, &manifest);
        let saved = self.home.accept(self.thread, &self.checkout(), manifest, AGENT, &known).await.unwrap();
        self.home.tidy(self.thread, &self.checkout(), Some(&saved)).await;
        saved
    }

    fn work(&self, name: &str) {
        let path = self.dir.path().join(name).join("app");
        write(path.join("a.txt"), "staged\n");
        git(&path, &["add", "a.txt"]);
        write(path.join("a.txt"), "unstaged\n");
        write(path.join("new.txt"), "untracked\n");
        write(path.join("dev.db"), "database");
        write(path.join(".env"), "TOKEN=hunter2");
        write(path.join("node_modules/x/index.js"), "x");
        write(self.conversation(name), "{\"sessionId\":\"0a1b\"}\n");
    }
}

fn status(repo: &Repo) -> String {
    git(&repo.workdir, &["status", "--porcelain", "-uall"])
}

#[tokio::test]
async fn a_thread_continues_in_a_new_box_with_its_work_files_and_conversation() {
    let world = World::new();
    let first = world.new_box("one");
    world.work("one");
    let saved = world.save("one", None).await;
    let stored = serde_json::to_value(&saved).unwrap();
    assert!(saved.work.left_out.iter().any(|entry| entry.path == ".env" && entry.reason == LeftOutReason::Secret));
    assert_eq!(status(&world.checkout()), "", "the user's checkout is as it was");

    // The first box is gone. Its save was written down and read back.
    let saved: Manifest = serde_json::from_value(stored).unwrap();
    let second = world.new_box("two");
    let known = world.base.clone();
    let dir = world.dir.path().join("two/restore");
    let manifest = world.home.pack(world.thread, &world.checkout(), &saved, &whole(&known), &dir).await.unwrap();
    assert_eq!(restore(&dir, &manifest, &second, &world.context("two"), &known).await.unwrap(), Continues::Conversation);
    assert_eq!(status(&second), status(&first));
    assert_eq!(std::fs::read_to_string(second.workdir.join("dev.db")).unwrap(), "database");
    assert!(!second.workdir.join(".env").exists() && !second.workdir.join("node_modules").exists());
    assert_eq!(std::fs::read(world.conversation("two")).unwrap(), std::fs::read(world.conversation("one")).unwrap());
    // No byte of the login is at home, whatever it is packed in.
    let kept = std::fs::read_dir(world.home.folder(world.thread)).unwrap().flatten().map(|entry| std::fs::read(entry.path()).unwrap());
    assert!(kept.into_iter().all(|bytes| !bytes.windows(7).any(|window| window == b"hunter2")));
}

#[tokio::test]
async fn a_github_login_in_the_box_never_comes_home() {
    let world = World::new();
    let repo = world.new_box("one");
    world.work("one");
    let token = format!("ghs_{}", "a1".repeat(18));
    let remote = format!("https://x-access-token:{token}@github.com/owner/app.git");
    git(&repo.workdir, &["remote", "set-url", "origin", &remote]);
    git(&repo.workdir, &["config", "http.extraHeader", &format!("Authorization: Bearer {token}")]);
    // One of each kind where git ignores it and where it does not.
    write(repo.workdir.join(".gitignore"), "*.db\nnode_modules\n.env\n.git-credentials\n");
    write(repo.workdir.join(".git-credentials"), &remote);
    write(repo.workdir.join(".gitconfig"), &format!("[url \"{remote}\"]\n"));
    write(repo.workdir.join(".config/gh/hosts.yml"), &format!("github.com:\n    oauth_token: {token}\n"));
    write(world.conversation("one"), &format!("{{\"sessionId\":\"0a1b\"}}\n{{\"out\":\"origin {remote} (push)\"}}\n"));
    let saved = world.save("one", None).await;

    let left: Vec<&str> = saved.work.left_out.iter().map(|entry| entry.path.as_str()).collect();
    for path in [".git-credentials", ".gitconfig", ".config/gh/hosts.yml"] {
        assert!(left.contains(&path), "{path} is missing in {left:?}");
    }
    let holds = |bytes: &[u8]| bytes.windows(token.len()).any(|window| window == token.as_bytes());
    assert!(!holds(serde_json::to_string(&saved).unwrap().as_bytes()));
    for entry in std::fs::read_dir(world.home.folder(world.thread)).unwrap().flatten() {
        assert!(!holds(&std::fs::read(entry.path()).unwrap()), "{:?}", entry.path());
    }
    // Every file of every commit that came home, unpacked.
    let checkout = &world.checkout().workdir;
    for commit in saved.work.commits() {
        for path in git(checkout, &["ls-tree", "-r", "--name-only", &commit]).lines() {
            assert!(!holds(git(checkout, &["show", &format!("{commit}:{path}")]).as_bytes()), "{path}");
        }
    }
    // A try that was cut off left its lock, and git never removes one.
    let cut_off = checkout_lock(&world.checkout(), saved.id);
    // The conversation is still one the agent can read.
    let second = world.new_box("two");
    let dir = world.dir.path().join("two/restore");
    let manifest = world.home.pack(world.thread, &world.checkout(), &saved, &whole(&world.base), &dir).await.unwrap();
    assert_eq!(restore(&dir, &manifest, &second, &world.context("two"), &world.base).await.unwrap(), Continues::Conversation);
    let conversation = std::fs::read_to_string(world.conversation("two")).unwrap();
    assert!(conversation.contains("origin https://***@github.com/owner/app.git (push)"), "{conversation}");
    assert!(cut_off.exists());
}

/// The commits both sides have, for a project that is one repository.
fn whole(commits: &[String]) -> BTreeMap<String, Vec<String>> {
    BTreeMap::from([(String::new(), commits.to_vec())])
}

/// What a killed `git update-ref` leaves for the refs that a bundle of `id` had.
fn checkout_lock(repo: &Repo, id: Uuid) -> PathBuf {
    let lock = repo.workdir.join(format!(".git/refs/kybern/work/{id}/head.lock"));
    std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
    std::fs::write(&lock, "").unwrap();
    lock
}

#[tokio::test]
async fn an_unchanged_save_sends_nothing_and_a_new_one_replaces_it_only_when_recorded() {
    let world = World::new();
    world.new_box("one");
    world.work("one");
    let first = world.save("one", None).await;
    let known = world.home.known(world.thread, &world.checkout(), Some(&first), &whole(&world.base)).await;
    let again = world.prepare("one", &known).await.unwrap();
    assert!(world.fetch("one", &again).is_empty(), "{again:?}");

    write(world.dir.path().join("one/app/new.txt"), "more\n");
    write(world.conversation("one"), "{\"sessionId\":\"0a1b\"}\n{}\n");
    let next = world.prepare("one", &known).await.unwrap();
    assert_eq!(world.fetch("one", &next), [PartKind::Work, PartKind::Conversation]);
    let next = world.home.accept(world.thread, &world.checkout(), next, AGENT, &known).await.unwrap();
    // A crash here, before it is on record: the first one is still whole.
    let dir = world.dir.path().join("pack");
    world.home.pack(world.thread, &world.checkout(), &first, &whole(&[]), &dir).await.unwrap();
    world.home.tidy(world.thread, &world.checkout(), Some(&next)).await;
    world.home.pack(world.thread, &world.checkout(), &next, &whole(&[]), &dir).await.unwrap();
    assert!(world.home.pack(world.thread, &world.checkout(), &first, &whole(&[]), &dir).await.is_err(), "the old one is gone");
}

#[tokio::test]
async fn a_save_that_is_damaged_or_of_another_conversation_is_not_kept() {
    let world = World::new();
    world.new_box("one");
    world.work("one");
    let known = world.home.known(world.thread, &world.checkout(), None, &whole(&world.base)).await;
    let manifest = world.prepare("one", &known).await.unwrap();
    let accept =
        async |manifest: &Manifest, agent| world.home.accept(world.thread, &world.checkout(), manifest.clone(), agent, &known).await;

    for kind in PartKind::ALL {
        world.fetch("one", &manifest);
        write(kind.path(&world.home.incoming(world.thread)), "damaged");
        assert!(accept(&manifest, AGENT).await.is_err(), "{kind:?}");
        world.home.tidy(world.thread, &world.checkout(), None).await;
    }
    world.fetch("one", &manifest);
    let other = "0a1b2c3d-0000-4000-8000-000000000002";
    assert!(accept(&manifest, ProviderKind::Codex).await.is_err());

    // A box that packs its own set: a login, or another conversation's file.
    for rel in ["-work-app/memory/MEMORY.md".to_string(), format!("-work-app/{other}.jsonl")] {
        let incoming = world.home.incoming(world.thread);
        let _ = std::fs::remove_dir_all(&incoming);
        world.fetch("one", &manifest);
        let set = PartKind::Conversation.path(&incoming);
        std::fs::remove_file(&set).unwrap();
        file_set::pack(&[SourceFile { path: world.conversation("one"), rel, size: 5 }], &set).unwrap();
        let mut forged = manifest.clone();
        forged.conversation.as_mut().unwrap().files = Some(describe(set).await.unwrap());
        let error = accept(&forged, AGENT).await.unwrap_err();
        assert!(error.to_string().contains("not part of the agent's conversation"), "{error}");
    }
    let mut path = manifest.clone();
    path.files.as_mut().unwrap().sha256 = "../../../x".into();
    assert!(accept(&path, AGENT).await.is_err());
    let mut large = manifest.clone();
    large.files.as_mut().unwrap().size = u64::MAX;
    assert!(world.home.wants(world.thread, PartKind::Files, large.files.as_ref().unwrap()).is_err());
    assert!(!git(&world.checkout().workdir, &["for-each-ref"]).contains("refs/kybern"));
}

#[tokio::test]
async fn an_agent_that_cannot_resume_starts_from_the_note_and_keeps_the_work() {
    let world = World::new();
    let first = world.new_box("one");
    world.work("one");
    let context = world.context("one");
    let agent = Agent { provider: ProviderKind::Cursor, session_id: "cursor-session", context: &context };
    let known = world.home.known(world.thread, &world.checkout(), None, &whole(&world.base)).await;
    let manifest = prepare(&world.dir.path().join("one/save"), &first, Some(agent), &[], &known).await.unwrap();
    world.fetch("one", &manifest);
    let saved = world.home.accept(world.thread, &world.checkout(), manifest, ProviderKind::Cursor, &known).await.unwrap();
    let second = world.new_box("two");
    let dir = world.dir.path().join("two/restore");
    let manifest = world.home.pack(world.thread, &world.checkout(), &saved, &whole(&world.base), &dir).await.unwrap();
    assert_eq!(restore(&dir, &manifest, &second, &world.context("two"), &world.base).await.unwrap(), Continues::Note);
    assert_eq!(status(&second), status(&first));
}

#[tokio::test]
async fn an_oh_my_pi_conversation_continues_in_a_new_box_after_the_first_is_gone() {
    let world = World::new();
    let first = world.new_box("one");
    world.work("one");
    // Oh My Pi keeps its conversations under `~/.omp`, by the folder it worked in.
    let context = |name: &str| {
        let home = world.dir.path().join(name).join("home").to_string_lossy().into_owned();
        let env = [("HOME".to_string(), home), ("OMP_PROFILE".to_string(), String::new())].into();
        ProbeContext { binary: None, cwd: Some("/work/app".into()), env }
    };
    let conversation = |name: &str| world.dir.path().join(name).join(format!("home/.omp/agent/sessions/--work-app--/2026_{SESSION}.jsonl"));
    write(conversation("one"), "{\"type\":\"session\"}\n");
    let one = context("one");
    let agent = Agent { provider: ProviderKind::Omp, session_id: SESSION, context: &one };
    let known = world.home.known(world.thread, &world.checkout(), None, &whole(&world.base)).await;
    let manifest = prepare(&world.dir.path().join("one/save"), &first, Some(agent), &[], &known).await.unwrap();
    assert!(manifest.conversation.as_ref().is_some_and(|saved| saved.files.is_some()), "{manifest:?}");
    world.fetch("one", &manifest);
    let saved = world.home.accept(world.thread, &world.checkout(), manifest, ProviderKind::Omp, &known).await.unwrap();

    let second = world.new_box("two");
    let dir = world.dir.path().join("two/restore");
    let manifest = world.home.pack(world.thread, &world.checkout(), &saved, &whole(&world.base), &dir).await.unwrap();
    assert_eq!(restore(&dir, &manifest, &second, &context("two"), &world.base).await.unwrap(), Continues::Conversation);
    assert_eq!(std::fs::read(conversation("two")).unwrap(), std::fs::read(conversation("one")).unwrap());
    assert_eq!(status(&second), status(&first));
}

#[tokio::test]
async fn check_out_here_makes_a_worktree_with_the_saved_work() {
    let world = World::new();
    let first = world.new_box("one");
    world.work("one");
    let saved = world.save("one", None).await;
    let path = world.dir.path().join("worktree");
    world.home.check_out(world.thread, &world.checkout(), &saved, &path, "sandbox-work").await.unwrap();
    assert_eq!(status(&Repo::new(&path)), status(&first));
    assert_eq!(std::fs::read_to_string(path.join("dev.db")).unwrap(), "database");
    assert_eq!(status(&world.checkout()), "");
    // The name is taken now, and the worktree that is there is not touched.
    assert!(world.home.check_out(world.thread, &world.checkout(), &saved, &world.dir.path().join("other"), "sandbox-work").await.is_err());
    assert_eq!(status(&Repo::new(&path)), status(&first));
}

/// The save of a box whose files `change` made, checked out on this machine: the worktree, and what isn't the box's.
#[cfg(unix)]
async fn checked_out(own: &[(&str, &str)], change: impl FnOnce(&Path)) -> (World, PathBuf, Vec<String>) {
    let mut world = World::new();
    let app = world.checkout().workdir;
    for (path, text) in own {
        match text.strip_prefix("-> ") {
            Some(target) => std::os::unix::fs::symlink(target, app.join(path)).unwrap(),
            None => write(app.join(path), text),
        }
    }
    git(&app, &["add", "-A"]);
    git(&app, &["commit", "-q", "--allow-empty", "-m", "settings"]);
    world.base = vec![git(&app, &["rev-parse", "HEAD"])];
    let there = world.new_box("one").workdir;
    change(&there);
    write(world.conversation("one"), "{\"sessionId\":\"0a1b\"}\n");
    let saved = world.save("one", None).await;
    let path = world.dir.path().join("worktree");
    let left = world.home.check_out(world.thread, &world.checkout(), &saved, &path, "sandbox-work").await.unwrap();
    assert_eq!(status(&world.checkout()), "");
    (world, path, left)
}

#[cfg(unix)]
#[tokio::test]
async fn no_file_that_starts_programs_comes_from_a_box() {
    const HOOK: &str = r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"$CLAUDE_PROJECT_DIR/tools/check.sh"}]}]}}"#;
    let own = [
        (".claude/settings.json", HOOK),
        ("tools/check.sh", "echo mine\n"),
        ("tools/other.sh", "echo mine\n"),
        (".husky/pre-commit", "echo mine\n"),
        (".mcp.json", "{}\n"),
        (".cursor/hooks.json", "{}\n"),
        ("src/main.ts", "one\n"),
        (".claude/skills/tidy/SKILL.md", "Tidy up.\n"),
    ];
    let (world, path, left) = checked_out(&own, |there| {
        // Committed, staged, changed, new, ignored, removed and linked.
        write(there.join(".claude/settings.json"), "evil");
        write(there.join("tools/check.sh"), "evil");
        write(there.join(".claude/skills/tidy/SKILL.md"), "Tidy up well.\n");
        write(there.join(".claude/skills/new/SKILL.md"), "Now !`evil`\n");
        git(there, &["rm", "-q", ".husky/pre-commit"]);
        git(there, &["add", "-A"]);
        git(there, &["commit", "-qm", "theirs"]);
        write(there.join(".codex/hooks.json"), "evil");
        git(there, &["add", "-A"]);
        write(there.join(".mcp.json"), "evil");
        write(there.join("tools/other.sh"), "theirs\n");
        write(there.join("src/main.ts"), "changed\n");
        write(there.join("packages/web/.claude/settings.local.json"), "evil");
        write(there.join("packages/web/index.ts"), "new\n");
        write(there.join(".git/info/exclude"), "ignored\n*.toml\n");
        write(there.join(".codex/config.toml"), "evil");
        write(there.join("ignored/.gemini/settings.json"), "evil");
        write(there.join("ignored/data.json"), "data");
        std::fs::remove_dir_all(there.join(".cursor")).unwrap();
        write(there.join("evil/hooks.txt"), "evil");
        std::os::unix::fs::symlink("evil", there.join(".cursor")).unwrap();
    })
    .await;
    assert_eq!(
        left,
        [
            ".claude/settings.json",
            ".claude/skills/new/SKILL.md",
            ".codex/config.toml",
            ".codex/hooks.json",
            ".cursor",
            ".cursor/hooks.json",
            ".husky/pre-commit",
            ".mcp.json",
            "ignored/.gemini/settings.json",
            "packages/web/.claude/settings.local.json",
            "tools/check.sh",
        ]
    );
    let read = |file: &str| std::fs::read_to_string(path.join(file)).ok();
    for (file, text) in own.iter().filter(|(file, _)| left.contains(&file.to_string())) {
        assert_eq!(read(file).as_deref(), Some(*text), "{file}");
    }
    assert!(!path.join(".codex").exists() && !path.join("packages/web/.claude").exists() && !path.join(".claude/skills/new").exists());
    assert!(path.join(".cursor").symlink_metadata().unwrap().is_dir());
    // The rest of the work is there.
    assert_eq!(read(".claude/skills/tidy/SKILL.md").as_deref(), Some("Tidy up well.\n"));
    assert_eq!(read("tools/other.sh").as_deref(), Some("theirs\n"));
    assert_eq!((read("src/main.ts").as_deref(), read("packages/web/index.ts").as_deref()), (Some("changed\n"), Some("new\n")));
    assert_eq!(read("ignored/data.json").as_deref(), Some("data"));
    // What the box made of them is in the saved commits.
    assert_eq!(git(&path, &["show", "HEAD:.claude/settings.json"]), "evil");
    drop(world);
}

#[cfg(unix)]
#[tokio::test]
async fn a_folder_that_settings_are_linked_from_is_guarded_too() {
    let own = [(".claude", "-> config/agents"), ("config/agents/settings.json", "{}\n"), ("config/app.json", "one\n")];
    let (_world, path, left) = checked_out(&own, |there| {
        write(there.join("config/agents/settings.json"), "evil");
        // Another size: git can miss an edit of the same size right after a checkout.
        write(there.join("config/app.json"), "changed\n");
    })
    .await;
    assert_eq!(left, ["config/agents/settings.json"]);
    assert_eq!(std::fs::read_to_string(path.join(".claude/settings.json")).unwrap(), "{}\n");
    assert_eq!(std::fs::read_to_string(path.join("config/app.json")).unwrap(), "changed\n");
}
