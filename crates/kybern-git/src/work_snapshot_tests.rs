use super::*;
use std::process::Command as Sync;

const LIMIT: u64 = 100 * 1024 * 1024;

fn git_raw(dir: &Path, args: &[&str]) -> std::process::Output {
    Sync::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .output()
        .unwrap()
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = git_raw(dir, args);
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_string()
}

fn write(dir: &Path, rel: &str, contents: &str) {
    let path = dir.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, contents).unwrap();
}

fn read(dir: &Path, rel: &str) -> String {
    std::fs::read_to_string(dir.join(rel)).unwrap_or_else(|error| panic!("{rel}: {error}"))
}

fn secret(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|name| name.starts_with(".env") || name.ends_with(".pem"))
}

/// The user's checkout, a box's copy of it, and a second box.
struct World {
    dir: tempfile::TempDir,
    generated: Vec<String>,
    base: String,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        git(&home, &["init", "-q", "-b", "main"]);
        for (rel, contents) in
            [("a.txt", "one\n"), ("b.txt", "one\n"), ("gone.txt", "x\n"), ("dir/c.txt", "one\n"), (".gitignore", "target\n*.db\n.env\n")]
        {
            write(&home, rel, contents);
        }
        git(&home, &["add", "-A"]);
        git(&home, &["commit", "-qm", "first"]);
        for name in ["box", "box2"] {
            git(dir.path(), &["clone", "-q", home.to_str().unwrap(), name]);
        }
        let base = git(&home, &["rev-parse", "HEAD"]);
        Self { dir, generated: vec!["target".into(), "dist".into()], base }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn repo(&self, name: &str) -> Repo {
        Repo::new(self.path(name))
    }

    fn rules(&self) -> Rules<'_> {
        Rules { secret: &secret, generated: &self.generated, large_folders: true }
    }

    async fn capture(&self, name: &str) -> WorkSnapshot {
        capture(&self.repo(name), &self.rules()).await.unwrap()
    }

    async fn bundle(&self, name: &str, work: &WorkSnapshot, id: Uuid, known: &[String]) -> Option<PathBuf> {
        let out = self.path(&format!("{id}.bundle"));
        create_bundle(&self.repo(name), work, id, known, &out, LIMIT).await.unwrap().map(|_| out)
    }

    /// Save from a box to the home checkout, the way one turn does.
    async fn save(&self, name: &str, prefix: &str, known: &[String]) -> Result<WorkSnapshot, ImportError> {
        let work = self.capture(name).await;
        let id = Uuid::now_v7();
        let bundle = self.bundle(name, &work, id, known).await;
        import(&self.repo("home"), bundle.as_deref(), &work, id, known, prefix).await.map(|()| work)
    }

    fn home_refs(&self) -> String {
        git(&self.path("home"), &["for-each-ref"])
    }
}

fn status(dir: &Path) -> Vec<String> {
    git(dir, &["status", "--porcelain", "-uall"]).lines().map(str::to_string).collect()
}

/// Work of every kind at once.
fn work_in(dir: &Path) {
    git(dir, &["switch", "-qc", "feature"]);
    write(dir, "a.txt", "committed\n");
    git(dir, &["commit", "-qam", "second"]);
    write(dir, "a.txt", "staged\n");
    write(dir, "added.txt", "staged new\n");
    git(dir, &["add", "a.txt", "added.txt"]);
    write(dir, "a.txt", "unstaged\n");
    write(dir, "b.txt", "unstaged\n");
    std::fs::remove_file(dir.join("gone.txt")).unwrap();
    git(dir, &["rm", "-q", "--cached", "dir/c.txt"]);
    write(dir, "notes/new.txt", "untracked\n");
}

#[tokio::test]
async fn work_continues_in_another_checkout_with_each_state_apart() {
    let world = World::new();
    let one = world.path("box");
    work_in(&one);
    let before = (status(&one), std::fs::read(one.join(".git/index")).unwrap(), git(&one, &["for-each-ref"]));
    let refs = world.home_refs();
    let head = git(&world.path("home"), &["rev-parse", "HEAD"]);

    let work = world.save("box", "refs/kybern/sandbox/t/1", std::slice::from_ref(&world.base)).await.unwrap();
    assert_eq!(
        before,
        (status(&one), std::fs::read(one.join(".git/index")).unwrap(), git(&one, &["for-each-ref"])),
        "capturing changes nothing"
    );
    assert!(work.left_out.is_empty(), "{:?}", work.left_out);
    // The user's side: only Kybern's refs are new.
    let home = world.path("home");
    assert!(status(&home).is_empty());
    assert_eq!(git(&home, &["rev-parse", "HEAD"]), head);
    assert!(world.home_refs().lines().all(|line| refs.contains(line) || line.contains("refs/kybern/sandbox/t/1/")));

    // The box is gone; a second one gets the work from home.
    let id = Uuid::now_v7();
    let bundle = world.bundle("home", &work, id, std::slice::from_ref(&world.base)).await.unwrap();
    let two = world.path("box2");
    import(&world.repo("box2"), Some(&bundle), &work, id, std::slice::from_ref(&world.base), "refs/kybern/restore").await.unwrap();
    apply(&world.repo("box2"), &work, Target::Box).await.unwrap();
    assert_eq!(status(&two), before.0);
    assert_eq!(git(&two, &["symbolic-ref", "--short", "HEAD"]), "feature");
    assert_eq!(git(&two, &["log", "--format=%s"]), "second\nfirst");
    assert_eq!(git(&two, &["show", ":a.txt"]), "staged");
    for (rel, contents) in [("a.txt", "unstaged\n"), ("b.txt", "unstaged\n"), ("dir/c.txt", "one\n"), ("notes/new.txt", "untracked\n")] {
        assert_eq!(read(&two, rel), contents);
    }
    assert!(!two.join("gone.txt").exists());
    assert!(work.same_work(&world.capture("box2").await), "and it saves as the same work");
    let leftovers = std::fs::read_dir(two.join(".git"))
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("kybern-work"));
    assert_eq!(leftovers.count(), 0);
}

#[tokio::test]
async fn the_next_save_sends_only_what_is_new_and_an_unchanged_one_nothing() {
    let world = World::new();
    write(&world.path("box"), "big.txt", &"line of text\n".repeat(20_000));
    let first = world.save("box", "refs/kybern/sandbox/t/1", std::slice::from_ref(&world.base)).await.unwrap();
    let mut known = first.commits();
    known.push(world.base.clone());

    let again = world.capture("box").await;
    assert_eq!(again, first, "the same work is the same commits");
    let id = Uuid::now_v7();
    assert!(world.bundle("box", &again, id, &known).await.is_none());
    import(&world.repo("home"), None, &again, id, &known, "refs/kybern/sandbox/t/2").await.unwrap();

    write(&world.path("box"), "small.txt", "x\n");
    let work = world.capture("box").await;
    let id = Uuid::now_v7();
    let bundle = world.bundle("box", &work, id, &known).await.unwrap();
    assert!(std::fs::metadata(&bundle).unwrap().len() < 2_000);
    import(&world.repo("home"), Some(&bundle), &work, id, &known, "refs/kybern/sandbox/t/3").await.unwrap();
}

#[tokio::test]
async fn both_sides_find_out_which_commits_they_share() {
    let world = World::new();
    let (home, sandbox) = (world.repo("home"), world.repo("box"));
    write(&world.path("home"), "private.txt", "x");
    git(&world.path("home"), &["add", "-A"]);
    git(&world.path("home"), &["commit", "-qm", "only here"]);
    git(&world.path("box"), &["commit", "-q", "--allow-empty", "-m", "only there"]);
    let mut named = recent_commits(&sandbox).await.unwrap();
    assert_eq!(named.len(), 2);
    named.extend(["--all".to_string(), "0".repeat(40)]);
    assert_eq!(common_commits(&home, &named).await.unwrap(), std::slice::from_ref(&world.base));
    assert!(common_commits(&home, &named[..1]).await.unwrap().is_empty());
}

#[tokio::test]
async fn threads_that_share_a_repository_do_not_touch_each_others_branches() {
    let world = World::new();
    let shared = world.path("box");
    let known = std::slice::from_ref(&world.base);
    for thread in ["ta", "tb"] {
        git(&shared, &["worktree", "add", "-q", "-b", thread, world.path(thread).to_str().unwrap()]);
        write(&world.path(thread), &format!("{thread}.txt"), "one\n");
        git(&world.path(thread), &["add", "-A"]);
        git(&world.path(thread), &["commit", "-qm", thread]);
        write(&world.path(thread), "a.txt", thread);
    }
    write(&world.path("ta"), "put-away.txt", "x");
    git(&world.path("ta"), &["stash", "push", "-qu", "put-away.txt"]);
    let work = world.save("ta", "refs/kybern/sandbox/a/1", known).await.unwrap();
    assert_eq!(work.branch.as_deref(), Some("ta"));
    assert!(work.branches.contains_key("ta") && !work.branches.contains_key("tb"), "{:?}", work.branches);
    assert!(work.left_out.contains(&LeftOut { path: "stash".into(), reason: LeftOutReason::Stash }));

    // An older save that knows the other thread's branch comes back into the same repository.
    let mut old = work.clone();
    old.branches.insert("tb".into(), world.base.clone());
    old.branches.insert("main".into(), git(&shared, &["rev-parse", "ta"]));
    git(&shared, &["switch", "-q", "--detach"]);
    git(&shared, &["worktree", "remove", "--force", world.path("ta").to_str().unwrap()]);
    let tb = git(&shared, &["rev-parse", "tb"]);
    git(&shared, &["worktree", "add", "-q", "--detach", world.path("again").to_str().unwrap(), "main"]);
    apply(&world.repo("again"), &old, Target::Box).await.unwrap();
    assert_eq!(git(&world.path("again"), &["symbolic-ref", "--short", "HEAD"]), "ta");
    assert_eq!(read(&world.path("again"), "a.txt"), "ta");
    assert_eq!(git(&shared, &["rev-parse", "tb"]), tb);
    assert_eq!(git(&shared, &["rev-parse", "main"]), git(&shared, &["rev-parse", "ta"]), "moved forward");
    assert_eq!(status(&world.path("tb")), [" M a.txt"]);

    // Its own branch is in use elsewhere: the work comes back without it.
    old.branch = Some("tb".into());
    apply(&world.repo("again"), &old, Target::Box).await.unwrap();
    assert!(!git_raw(&world.path("again"), &["symbolic-ref", "-q", "HEAD"]).status.success());
    assert_eq!(git(&shared, &["rev-parse", "tb"]), tb);
    assert_eq!(read(&world.path("again"), "a.txt"), "ta");
}

#[tokio::test]
async fn logins_dependencies_and_what_leads_outside_stay_behind() {
    let world = World::new();
    let one = world.path("box");
    write(&one, ".env.local", "TOKEN=1");
    write(&one, "certs/key.pem", "key");
    git(&one, &["add", "certs/key.pem"]);
    write(&one, "node_modules/pkg/index.js", "x");
    write(&one, "nested/file.txt", "x");
    git(&one.join("nested"), &["init", "-q"]);
    write(&one, "kept.txt", "kept");
    // Ignored files, for the set beside the bundle.
    write(&one, "data/dev.db", "small");
    write(&one, "data/large.db", &"x".repeat(5000));
    write(&one, ".env", "TOKEN=1");
    write(&one, "target/debug/app.db", "x");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc/passwd", one.join("out")).unwrap();
        std::os::unix::fs::symlink("kept.txt", one.join("in")).unwrap();
    }

    let work = world.capture("box").await;
    let files = git(&one, &["ls-tree", "-r", "--name-only", &work.untracked]);
    assert_eq!(files.lines().collect::<Vec<_>>(), if cfg!(unix) { vec!["in", "kept.txt"] } else { vec!["kept.txt"] });
    for commit in [&work.staged, &work.worktree] {
        assert!(!git(&one, &["ls-tree", "-r", "--name-only", commit]).contains("pem"));
    }
    let left: Vec<(&str, LeftOutReason)> = work.left_out.iter().map(|entry| (entry.path.as_str(), entry.reason)).collect();
    assert!(left.contains(&(".env.local", LeftOutReason::Secret)));
    assert!(left.contains(&("certs/key.pem", LeftOutReason::Secret)));
    assert!(left.contains(&("nested", LeftOutReason::NestedRepository)));
    assert!(!cfg!(unix) || left.contains(&("out", LeftOutReason::UnsafePath)));

    let (files, left) = ignored_files(&world.repo("box"), &world.rules(), 1000).await.unwrap();
    assert_eq!(files.iter().map(|file| file.rel.as_str()).collect::<Vec<_>>(), ["data/dev.db"]);
    assert!(left.contains(&LeftOut { path: "data/large.db".into(), reason: LeftOutReason::TooLarge }));
    assert!(left.contains(&LeftOut { path: ".env".into(), reason: LeftOutReason::Secret }));
}

#[tokio::test]
async fn a_large_untracked_folder_stays_whole_or_goes_whole() {
    let world = World::new();
    let one = world.path("box");
    write(&one, "films/first/frame.txt", "small");
    write(&one, "films-of-mine/note.txt", "small");
    // Together they are too large, and no file is by itself.
    for name in ["a", "b"] {
        std::fs::File::create(one.join("films").join(name)).unwrap().set_len(SNAPSHOT_SKIP_BYTES / 2).unwrap();
    }
    let work = capture(&world.repo("box"), &Rules { large_folders: false, ..world.rules() }).await.unwrap();
    assert_eq!(git(&one, &["ls-tree", "-r", "--name-only", &work.untracked]), "films-of-mine/note.txt");
    assert_eq!(work.left_out, [LeftOut { path: "films".into(), reason: LeftOutReason::TooLarge }]);
    // What an agent made in a box comes home.
    let work = world.capture("box").await;
    assert_eq!(git(&one, &["ls-tree", "-r", "--name-only", &work.untracked]).lines().count(), 4);
}

#[tokio::test]
async fn a_changed_env_file_that_is_committed_keeps_its_committed_contents() {
    let world = World::new();
    let one = world.path("box");
    write(&one, ".env.shared", "A=1\n");
    git(&one, &["add", "-f", ".env.shared"]);
    git(&one, &["commit", "-qm", "shared"]);
    write(&one, ".env.shared", "A=token\n");
    git(&one, &["add", ".env.shared"]);
    let work = world.capture("box").await;
    for commit in [&work.staged, &work.worktree] {
        assert_eq!(git(&one, &["show", &format!("{commit}:.env.shared")]), "A=1");
    }
    assert_eq!(work.left_out, [LeftOut { path: ".env.shared".into(), reason: LeftOutReason::Secret }]);
}

#[tokio::test]
async fn an_unfinished_merge_and_a_repository_without_commits_are_saved() {
    let world = World::new();
    let one = world.path("box");
    git(&one, &["switch", "-qc", "theirs"]);
    write(&one, "a.txt", "theirs\n");
    git(&one, &["commit", "-qam", "theirs"]);
    git(&one, &["switch", "-q", "main"]);
    write(&one, "a.txt", "ours\n");
    git(&one, &["commit", "-qam", "ours"]);
    assert!(!git_raw(&one, &["merge", "theirs"]).status.success());
    let work = world.save("box", "refs/kybern/sandbox/t/1", std::slice::from_ref(&world.base)).await.unwrap();
    assert_eq!(git(&one, &["show", &format!("{}:a.txt", work.staged)]), "ours");
    assert!(git(&one, &["show", &format!("{}:a.txt", work.worktree)]).contains("<<<<<<<"));
    assert_eq!(work.left_out, [LeftOut { path: "a.txt".into(), reason: LeftOutReason::UnfinishedMerge }]);

    let empty = world.path("empty");
    std::fs::create_dir(&empty).unwrap();
    git(&empty, &["init", "-q", "-b", "start"]);
    write(&empty, "a.txt", "staged\n");
    git(&empty, &["add", "a.txt"]);
    write(&empty, "b.txt", "untracked\n");
    let work = world.save("empty", "refs/kybern/sandbox/t/2", &[]).await.unwrap();
    assert_eq!((work.head.as_deref(), work.branch.as_deref()), (None, Some("start")));
}

#[tokio::test]
async fn a_bundle_that_builds_on_unknown_commits_says_so() {
    let world = World::new();
    let one = world.path("box");
    write(&one, "a.txt", "two\n");
    git(&one, &["commit", "-qam", "never sent"]);
    let unsent = git(&one, &["rev-parse", "HEAD"]);
    write(&one, "a.txt", "three\n");
    let result = world.save("box", "refs/kybern/sandbox/t/1", std::slice::from_ref(&unsent)).await;
    assert!(matches!(result, Err(ImportError::MissingBase)), "{result:?}");
    assert!(!world.home_refs().contains("refs/kybern"));
    world.save("box", "refs/kybern/sandbox/t/1", &[]).await.unwrap();
}

/// A tree with one entry, made without the checks `git add` has.
fn forge_tree(dir: &Path, entry: &str) -> String {
    use std::io::Write;
    let mut child =
        Sync::new("git").arg("-C").arg(dir).args(["mktree", "--missing"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(entry.as_bytes()).unwrap();
    String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap().trim().to_string()
}

fn blob(dir: &Path, contents: &str) -> String {
    let path = dir.join(".git/forged");
    std::fs::write(&path, contents).unwrap();
    git(dir, &["hash-object", "-w", "--no-filters", path.to_str().unwrap()])
}

#[tokio::test]
async fn a_hostile_box_gets_nothing_into_the_home_checkout() {
    let world = World::new();
    let one = world.path("box");
    let honest = world.capture("box").await;
    let known = vec![world.base.clone()];
    let file = blob(&one, "payload");
    let out = blob(&one, "../../outside");
    let deep = blob(&one, "dir/link/..");
    let parent = git(&one, &["rev-parse", "HEAD"]);
    let orphan = |tree: &str| git(&one, &["commit-tree", "-m", "x", tree]);
    let child = |tree: &str| git(&one, &["commit-tree", "-m", "x", "-p", &parent, tree]);
    let untracked = |entry: String| WorkSnapshot { untracked: orphan(&forge_tree(&one, &entry)), ..honest.clone() };
    let hooks = forge_tree(&one, &format!("100755 blob {file}\tpre-push\n"));
    let dotgit = forge_tree(&one, &format!("040000 tree {hooks}\thooks\n"));
    let cases: Vec<(&str, WorkSnapshot)> = vec![
        ("a link out", untracked(format!("120000 blob {out}\tlink\n"))),
        ("a link out through another link", untracked(format!("120000 blob {deep}\tlink\n"))),
        ("a submodule among the untracked files", untracked(format!("160000 commit {parent}\tsub\n"))),
        (".git", untracked(format!("040000 tree {dotgit}\t.git\n"))),
        (".git in other letters", untracked(format!("040000 tree {dotgit}\t.GiT\n"))),
        ("..", untracked(format!("040000 tree {hooks}\t..\n"))),
        ("a name Windows splits", untracked(format!("100644 blob {file}\ta\\b\n"))),
        (
            "a changed link that leads out",
            WorkSnapshot { worktree: child(&forge_tree(&one, &format!("120000 blob {out}\ta.txt\n"))), ..honest.clone() },
        ),
        (
            "staged work on another commit",
            WorkSnapshot { staged: orphan(&forge_tree(&one, &format!("100644 blob {file}\tx\n"))), ..honest.clone() },
        ),
        ("a file instead of a commit", WorkSnapshot { untracked: file.clone(), ..honest.clone() }),
        (
            "a branch that names a path",
            WorkSnapshot { branches: [("../../heads/main".to_string(), parent.clone())].into(), ..honest.clone() },
        ),
        ("a branch that names an option", WorkSnapshot { branch: Some("--upload-pack=x".into()), ..honest.clone() }),
        ("an id that is an option", WorkSnapshot { staged: "--all".into(), ..honest.clone() }),
    ];
    let before = world.home_refs();
    for (what, work) in cases {
        let id = Uuid::now_v7();
        let bundle = world.path(&format!("{id}.bundle"));
        // A box builds its bundle however it likes.
        let named = work.named_commits();
        for (name, commit) in &named {
            let _ = git_raw(&one, &["update-ref", &bundle_ref(id, name), commit]);
        }
        let refs: Vec<String> = named.iter().map(|(name, _)| bundle_ref(id, name)).collect();
        let mut args = vec!["bundle", "create", "-q", bundle.to_str().unwrap()];
        args.extend(refs.iter().map(String::as_str));
        let _ = git_raw(&one, &args);
        let bundle = bundle.exists().then_some(bundle);
        let result = import(&world.repo("home"), bundle.as_deref(), &work, id, &known, "refs/kybern/sandbox/t/1").await;
        assert!(result.is_err(), "{what} was accepted");
        assert_eq!(world.home_refs(), before, "{what} left a ref");
    }
    assert!(status(&world.path("home")).is_empty());
}

#[tokio::test]
async fn a_box_cannot_claim_commits_it_did_not_send() {
    let world = World::new();
    let home = world.path("home");
    git(&home, &["switch", "-qc", "private"]);
    write(&home, "a.txt", "private\n");
    git(&home, &["commit", "-qam", "private"]);
    let private = git(&home, &["rev-parse", "HEAD"]);
    git(&home, &["switch", "-q", "main"]);
    let mut work = world.capture("box").await;
    let known = vec![world.base.clone()];
    let id = Uuid::now_v7();
    let bundle = world.bundle("box", &work, id, &known).await;
    work.branches.insert("zz".into(), private);
    let result = import(&world.repo("home"), bundle.as_deref(), &work, id, &known, "refs/kybern/sandbox/t/1").await;
    assert!(matches!(result, Err(ImportError::Refused(_))), "{result:?}");
}

/// Both have the commit or file, and only home knows what is in it: a box that has its id gets it neither kept nor pushed.
#[tokio::test]
async fn a_box_cannot_have_something_kept_that_it_only_knows_the_id_of() {
    let world = World::new();
    let (home, one) = (world.path("home"), world.path("box"));
    git(&home, &["switch", "-qc", "private"]);
    write(&home, "private.txt", "not published\n");
    git(&home, &["add", "-A"]);
    git(&home, &["commit", "-qm", "private"]);
    let private = git(&home, &["rev-parse", "HEAD"]);
    let file = git(&home, &["rev-parse", "HEAD:private.txt"]);
    git(&home, &["switch", "-q", "main"]);
    let known = std::slice::from_ref(&world.base);
    let take = async |bundle: &Path, commit: &str, id: Uuid| {
        import_commit(&world.repo("home"), Some(bundle), commit, id, known, "refs/kybern/push/t").await
    };

    // A bundle that names the commit over a pack of something else.
    write(&one, "a.txt", "work\n");
    git(&one, &["commit", "-qam", "work"]);
    let work = git(&one, &["rev-parse", "HEAD"]);
    let id = Uuid::now_v7();
    let out = world.path("named.bundle");
    create_commit_bundle(&world.repo("box"), &work, id, known, &out, LIMIT).await.unwrap().unwrap();
    take(&out, &work, id).await.unwrap();
    git(&home, &["update-ref", "-d", "refs/kybern/push/t/commit"]);
    let mut bytes = std::fs::read(&out).unwrap();
    let at = bytes.windows(40).position(|part| part == work.as_bytes()).unwrap();
    bytes[at..at + 40].copy_from_slice(private.as_bytes());
    std::fs::write(&out, bytes).unwrap();
    assert!(matches!(take(&out, &private, id).await, Err(ImportError::Refused(_))));

    // A commit of the box's own whose tree names the file.
    let tree = {
        use std::io::Write as _;
        let mut child = Sync::new("git")
            .arg("-C")
            .arg(&one)
            .args(["mktree", "--missing"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(format!("100644 blob {file}\tmine.txt\n").as_bytes()).unwrap();
        String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap().trim().to_string()
    };
    let commit = git(&one, &["commit-tree", &tree, "-p", &world.base, "-m", "mine"]);
    let (id, out) = (Uuid::now_v7(), world.path("tree.bundle"));
    let name = bundle_ref(id, "commit");
    // Made by hand: git itself doesn't write a pack with something missing.
    let pack = {
        use std::io::Write as _;
        let mut child = Sync::new("git")
            .arg("-C")
            .arg(&one)
            .args(["pack-objects", "--stdout"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(format!("{commit}\n{tree}\n").as_bytes()).unwrap();
        child.wait_with_output().unwrap().stdout
    };
    let mut bytes = format!("# v2 git bundle\n-{} first\n{commit} {name}\n\n", world.base).into_bytes();
    bytes.extend(pack);
    std::fs::write(&out, bytes).unwrap();
    assert!(matches!(take(&out, &commit, id).await, Err(ImportError::Refused(_))));
    assert!(!world.home_refs().contains("refs/kybern/push"));
}

#[tokio::test]
async fn a_few_bytes_of_nested_trees_cannot_fill_memory_or_disk() {
    let world = World::new();
    let one = world.path("box");
    let mut tree = forge_tree(&one, &(0..64).map(|n| format!("100644 blob {}\tf{n:02}\n", blob(&one, "x"))).collect::<String>());
    // 64^6 files.
    for _ in 0..5 {
        tree = forge_tree(&one, &(0..64).map(|n| format!("040000 tree {tree}\td{n:02}\n")).collect::<String>());
    }
    let mut work = world.capture("box").await;
    work.untracked = git(&one, &["commit-tree", "-m", "x", &tree]);
    let id = Uuid::now_v7();
    let bundle = world.bundle("box", &work, id, std::slice::from_ref(&world.base)).await;
    let result =
        import(&world.repo("home"), bundle.as_deref(), &work, id, std::slice::from_ref(&world.base), "refs/kybern/sandbox/t/1").await;
    assert!(matches!(result, Err(ImportError::Refused(_))), "{result:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn checking_out_on_a_trusted_machine_runs_nothing_and_refuses_links_that_lead_out() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let world = World::new();
    let home = world.path("home");
    let marker = world.path("ran");
    // The user's repository takes its hooks from its own tree, and has a filter.
    git(&home, &["config", "core.hooksPath", ".hooks"]);
    git(&home, &["config", "filter.run.smudge", &format!("touch {}; cat", marker.display())]);
    git(&home, &["config", "filter.run.required", "true"]);
    let one = world.path("box");
    git(&one, &["switch", "-qc", "feature"]);
    write(&one, ".gitattributes", "*.txt filter=run\n");
    for hook in ["post-checkout", "reference-transaction", "post-index-change"] {
        write(&one, &format!(".hooks/{hook}"), &format!("#!/bin/sh\ntouch {}\n", marker.display()));
        std::fs::set_permissions(one.join(".hooks").join(hook), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    git(&one, &["add", "-A"]);
    git(&one, &["commit", "-qm", "hooks"]);
    write(&one, "a.txt", "changed\n");
    let known = vec![world.base.clone()];
    let work = world.save("box", "refs/kybern/sandbox/t/1", &known).await.unwrap();

    let place = world.path("worktree");
    let add =
        |branch: &str, head: &str| git(&home, &["worktree", "add", "-q", "--no-checkout", "-b", branch, place.to_str().unwrap(), head]);
    add("work", work.head.as_deref().unwrap());
    apply(&Repo::new(&place), &work, Target::Trusted).await.unwrap();
    assert_eq!(read(&place, "a.txt"), "changed\n");
    assert_eq!(git(&place, &["symbolic-ref", "--short", "HEAD"]), "work");
    assert!(!marker.exists(), "nothing from the box ran");
    assert!(!git(&home, &["branch", "--list", "feature"]).contains("feature"), "the box's branches stay under Kybern's refs");

    // A link that was committed cannot be left out of the save, but it is never written here.
    symlink("/etc", one.join("etc")).unwrap();
    git(&one, &["add", "etc"]);
    git(&one, &["commit", "-qm", "link"]);
    let work = world.save("box", "refs/kybern/sandbox/t/2", &known).await.unwrap();
    git(&home, &["worktree", "remove", "--force", place.to_str().unwrap()]);
    add("work2", work.head.as_deref().unwrap());
    let result = apply(&Repo::new(&place), &work, Target::Trusted).await;
    assert!(matches!(&result, Err(ImportError::Refused(why)) if why.contains("etc")), "{result:?}");
    assert!(place.join("etc").symlink_metadata().is_err());
}

#[test]
fn branch_names_are_checked_without_git() {
    for good in ["main", "feature/x", "kybern/01a2-b", "v1.2", "fix_#3"] {
        assert!(is_plain_branch_name(good), "{good}");
    }
    for bad in [
        "",
        "HEAD",
        "-f",
        "+a",
        "a..b",
        "a b",
        "a~1",
        "a:b",
        "+a",
        "refs/heads/x",
        "a/",
        "/a",
        "a//b",
        ".a",
        "a.lock",
        "a@{1}",
        "@",
        "a\nb",
        "a\\b",
    ] {
        assert!(!is_plain_branch_name(bad), "{bad:?}");
    }
}

#[test]
fn the_files_beside_repositories_are_found_without_what_is_in_them() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path();
    for rel in ["AGENTS.md", "docs/plan.md", ".env", "node_modules/a.js", "api/.git/HEAD", "api/a.txt", "other/.git/HEAD", "other/b.txt"] {
        write(folder, rel, "x\n");
    }
    let rules = Rules { secret: &secret, generated: &[], large_folders: true };
    let names = |found: &[SourceFile]| found.iter().map(|file| file.rel.clone()).collect::<Vec<_>>();
    let members = ["api".to_string()];
    let (found, left) = loose_files(folder, &members, None, &rules, 1 << 20);
    assert_eq!(names(&found), ["AGENTS.md", "docs/plan.md"]);
    let mut left: Vec<_> = left.into_iter().map(|left| (left.path, left.reason)).collect();
    left.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(left, [(".env".into(), LeftOutReason::Secret), ("other".into(), LeftOutReason::NestedRepository)]);

    let named = ["AGENTS.md".to_string(), "missing.md".to_string(), "api".to_string()];
    let (found, left) = loose_files(folder, &members, Some(&named), &rules, 1 << 20);
    assert_eq!((names(&found), left), (vec!["AGENTS.md".to_string()], vec![]));
}

/// A folder with members and many other checkouts: none of the others is looked into, whatever kind it is.
#[test]
fn no_repository_beside_the_members_is_entered() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path();
    for rel in [
        "api/.git/HEAD",
        "gone/left.txt",
        "group/ui/.git/HEAD",
        "group/notes.md",
        "wt-one/node_modules/big.js",
        "wt-one/src/a.ts",
        "other/.git/HEAD",
        "other/b.txt",
        "docs/plan.md",
        "docs/wt-deep/c.txt",
        "docs/node_modules/d.js",
        "mirror.git/HEAD",
        "mirror.git/objects/x",
        "mirror.git/refs/x",
        "todo.txt",
    ] {
        write(folder, rel, "x\n");
    }
    write(folder, "wt-one/.git", "gitdir: /nowhere/.git/worktrees/one\n");
    write(folder, "docs/wt-deep/.git", "gitdir: /nowhere/.git/worktrees/deep\n");
    let rules = Rules { secret: &secret, generated: &[], large_folders: true };
    let members = ["api", "gone", "group/ui"].map(String::from);
    let (found, left) = loose_files(folder, &members, None, &rules, 1 << 20);
    let mut found: Vec<_> = found.into_iter().map(|file| file.rel).collect();
    found.sort();
    assert_eq!(found, ["docs/plan.md", "group/notes.md", "todo.txt"]);
    assert!(left.iter().all(|left| left.reason == LeftOutReason::NestedRepository));
    let mut left: Vec<_> = left.into_iter().map(|left| left.path).collect();
    left.sort();
    assert_eq!(left, ["docs/wt-deep", "mirror.git", "other", "wt-one"]);
}

#[test]
fn files_directly_beside_the_members_come_before_those_in_folders() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "AGENTS.md", &"a".repeat(600));
    for n in 0..20 {
        write(dir.path(), &format!("Assets/{n:02}.txt"), &"b".repeat(100));
    }
    let rules = Rules { secret: &secret, generated: &[], large_folders: true };
    let (found, left) = loose_files(dir.path(), &[], None, &rules, 1000);
    let found: Vec<_> = found.into_iter().map(|file| file.rel).collect();
    assert_eq!(found, ["AGENTS.md", "Assets/00.txt", "Assets/01.txt", "Assets/02.txt", "Assets/03.txt"]);
    assert!(left.len() == 16 && left.iter().all(|left| left.reason == LeftOutReason::TooLarge));
}
