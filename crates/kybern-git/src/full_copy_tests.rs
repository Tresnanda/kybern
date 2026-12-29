use std::process::Command as Sync;

use super::*;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Sync::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "protocol.file.allow=always"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_string()
}

fn commit(dir: &Path, file: &str, text: &str) -> String {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-qm", text]);
    git(dir, &["rev-parse", "HEAD"])
}

/// A remote with two commits, and a clone of it with an unpushed branch, a stash and one of Kybern's refs.
fn world(dir: &Path) -> (PathBuf, PathBuf) {
    let (origin, home) = (dir.join("origin"), dir.join("home"));
    std::fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "-q", "-b", "main"]);
    commit(&origin, "a.txt", "one");
    git(&origin, &["tag", "-a", "v1", "-m", "v1"]);
    commit(&origin, "a.txt", "two");
    git(dir, &["clone", "-q", &format!("file://{}", origin.display()), "home"]);
    git(&home, &["switch", "-qc", "feature"]);
    commit(&home, "b.txt", "mine");
    std::fs::write(home.join("a.txt"), "STASHED").unwrap();
    git(&home, &["stash"]);
    std::fs::write(home.join("a.txt"), "KEPT").unwrap();
    let kept = git(&home, &["stash", "create"]);
    git(&home, &["update-ref", "refs/kybern/checkpoints/x", &kept]);
    git(&home, &["config", "remote.origin.url", "https://someone:SENTINEL@example.com/owner/app.git"]);
    (origin, home)
}

async fn copy(home: &Path, have: &[String], into: &Path) -> FullCopy {
    let bundle = into.with_extension("bundle");
    let (copy, sent) = create(&Repo::new(home), have, &bundle).await.unwrap();
    unpack(&copy, sent.then_some(bundle.as_path()), into).await.unwrap();
    copy
}

#[tokio::test]
async fn a_copy_has_the_history_and_neither_logins_nor_private_refs() {
    let dir = tempfile::tempdir().unwrap();
    let (_, home) = world(dir.path());
    let before = git(&home, &["for-each-ref"]);
    let box_copy = dir.path().join("box/projects/app");
    copy(&home, &[], &box_copy).await;

    assert_eq!(git(&home, &["for-each-ref"]), before, "nothing stays behind in the user's checkout");
    assert_eq!(git(&box_copy, &["status", "--porcelain=v1", "--branch"]), "## feature");
    assert_eq!(git(&box_copy, &["rev-parse", "HEAD"]), git(&home, &["rev-parse", "HEAD"]));
    assert_eq!(
        git(&box_copy, &["for-each-ref", "--format=%(refname)"]).lines().collect::<Vec<_>>(),
        ["refs/heads/feature", "refs/remotes/home/feature", "refs/remotes/home/main", "refs/remotes/origin/main", "refs/tags/v1"]
    );
    assert_eq!(git(&box_copy, &["remote", "get-url", "origin"]), "https://example.com/owner/app.git");
    let everything = git(&box_copy, &["cat-file", "--batch-all-objects", "--batch"]);
    assert!(!everything.contains("STASHED") && !everything.contains("KEPT"));
    // Twice changes nothing that the first one made.
    std::fs::write(box_copy.join("a.txt"), "changed since").unwrap();
    copy(&home, &[], &box_copy).await;
    assert_eq!(std::fs::read_to_string(box_copy.join("a.txt")).unwrap(), "changed since");
}

#[tokio::test]
async fn what_a_public_clone_brought_is_not_sent_again() {
    let dir = tempfile::tempdir().unwrap();
    let (origin, home) = world(dir.path());
    let into = dir.path().join("box/app");
    let staging = staging_of(&into).unwrap();
    std::fs::create_dir_all(staging.parent().unwrap()).unwrap();
    git(dir.path(), &["clone", "-q", "--no-checkout", &format!("file://{}", origin.display()), staging.to_str().unwrap()]);
    let have = vec![git(&origin, &["rev-parse", "HEAD"])];
    let copied = copy(&home, &have, &into).await;
    assert_eq!(git(&into, &["rev-parse", "HEAD"]), copied.head.unwrap());
    assert_eq!(std::fs::read_to_string(into.join("b.txt")).unwrap(), "mine");
    let mut sent = Vec::new();
    for line in std::fs::read(into.with_extension("bundle")).unwrap().split(|byte| *byte == b'\n').take(3) {
        sent.push(String::from_utf8_lossy(line).into_owned());
    }
    assert!(sent.iter().any(|line| line.starts_with(&format!("-{}", have[0]))), "{sent:?}");
}

#[tokio::test]
async fn shallow_and_empty_repositories_copy_too() {
    let dir = tempfile::tempdir().unwrap();
    let (origin, _) = world(dir.path());
    git(dir.path(), &["clone", "-q", "--depth", "1", &format!("file://{}", origin.display()), "shallow"]);
    let into = dir.path().join("box");
    copy(&dir.path().join("shallow"), &[], &into).await;
    assert_eq!(git(&into, &["rev-list", "--count", "HEAD"]), "1");
    assert!(git(&into, &["fsck", "--connectivity-only"]).is_empty());

    let empty = dir.path().join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    git(&empty, &["init", "-q", "-b", "trunk"]);
    let into = dir.path().join("empty-box");
    copy(&empty, &[], &into).await;
    assert_eq!(git(&into, &["symbolic-ref", "HEAD"]), "refs/heads/trunk");
}

#[tokio::test]
async fn only_dependency_files_ask_for_another_install() {
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    let first = commit(dir.path(), "a.txt", "one");
    let second = commit(dir.path(), "a.txt", "two");
    let third = commit(dir.path(), "pnpm-lock.yaml", "three");
    let repo = Repo::new(dir.path());
    assert!(!dependencies_differ(&repo, &first, &second).await);
    assert!(dependencies_differ(&repo, &second, &third).await);
    assert!(dependencies_differ(&repo, &"0".repeat(40), &third).await);
}

#[test]
fn an_address_loses_its_login_and_a_folder_is_none() {
    for (url, expected) in [
        ("https://user:pw@example.com/o/r.git?token=x", Some("https://example.com/o/r.git")),
        ("https://ghp_token@example.com/o/r", Some("https://example.com/o/r")),
        ("git@example.com:o/r.git", Some("git@example.com:o/r.git")),
        ("ssh://git:pw@example.com:22/o/r", Some("ssh://git@example.com:22/o/r")),
        ("/srv/git/r.git", None),
        ("file:///srv/git/r.git", None),
        (r"C:\work\r", None),
        ("ext::sh -c whoami", None),
        ("--upload-pack=x", None),
    ] {
        assert_eq!(clean_origin(url).as_deref(), expected, "{url}");
    }
}
