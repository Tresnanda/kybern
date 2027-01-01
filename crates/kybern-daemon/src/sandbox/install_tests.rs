//! The scripts really run, in a folder that plays the box: its `work_dir`, and its home folder in it.

use std::path::Path;

use kybern_protocol::process::NoWindow;

use super::*;
use crate::network::testutil::TempDir;

fn run(command: &BoxCommand, work: &Path) -> CommandOutput {
    let mut run = std::process::Command::new(&command.argv[0]).no_window();
    let output = run.args(&command.argv[1..]).current_dir(work).env("HOME", work.join("home")).output().unwrap();
    CommandOutput { status: output.status.code().unwrap_or(-1), stdout: output.stdout, stderr: output.stderr, cut: false }
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn sh(folder: &Path, script: &str) {
    let done = std::process::Command::new("sh").no_window().args(["-ec", script]).current_dir(folder).output().unwrap();
    assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
}

#[tokio::test]
async fn the_daemon_is_only_put_in_place_with_its_published_checksum() {
    let dir = TempDir::new("sandbox-install");
    let (published, work) = (dir.path().join("release"), dir.path().join("work"));
    std::fs::create_dir_all(&work).unwrap();
    let base = format!("file://{}", published.display());
    assert!(DaemonSource::find(Some(&base)).await.is_err(), "nothing is published there");
    for target in TARGETS {
        write(&published.join(format!("kybern-{target}/kybernd")), "#!/bin/sh\necho one\n");
        write(&published.join(format!("kybern-{target}/kybern")), "#!/bin/sh\necho cli\n");
        sh(
            &published,
            &format!("tar -cJf kybern-{target}.tar.xz kybern-{target}; sha256sum kybern-{target}.tar.xz > kybern-{target}.tar.xz.sha256"),
        );
    }
    let source = DaemonSource::find(Some(&base)).await.unwrap();
    let work_dir = work.to_str().unwrap();
    let there = || std::fs::read_to_string(work.join(".kybern/bin/kybernd"));

    // Another archive than the one this machine read the checksum of.
    let mut other = source.clone();
    other.sums = ["0".repeat(64), "0".repeat(64)];
    let refused = run(&install_command(work_dir, &other, SandboxSystem::Standard), &work);
    assert_eq!(refused.status, 4, "{}", tail(&refused.stderr));
    assert!(there().is_err());

    let done = run(&install_command(work_dir, &source, SandboxSystem::Standard), &work);
    assert_eq!(done.status, 0, "{}", tail(&done.stderr));
    assert_eq!(there().unwrap(), "#!/bin/sh\necho one\n");
    // Antigravity's tools start `kybern mcp-bridge`, found beside the daemon.
    assert_eq!(std::fs::read_to_string(work.join(".kybern/bin/kybern")).unwrap(), "#!/bin/sh\necho cli\n");
    assert_eq!(std::fs::read_dir(work.join(".kybern")).unwrap().count(), 1, "nothing is left over");
    // Once: it works without the archive now.
    std::fs::remove_dir_all(&published).unwrap();
    assert_eq!(run(&install_command(work_dir, &source, SandboxSystem::Standard), &work).status, 0);
    assert_ne!(run(&install_command(work_dir, &other, SandboxSystem::Standard), &work).status, 0, "another version is fetched");
}

/// A Mac says what it is in its own way, and has none of Linux's tools for checksums.
#[tokio::test]
async fn a_mac_gets_the_daemon_for_macs() {
    let dir = TempDir::new("sandbox-install-mac");
    let (published, work, tools) = (dir.path().join("release"), dir.path().join("work"), dir.path().join("tools"));
    std::fs::create_dir_all(&work).unwrap();
    write(&published.join(format!("kybern-{MAC}/kybernd")), "a Mac's daemon");
    sh(&published, &format!("tar -cJf kybern-{MAC}.tar.xz kybern-{MAC}; sha256sum kybern-{MAC}.tar.xz > kybern-{MAC}.tar.xz.sha256"));
    std::fs::create_dir_all(&tools).unwrap();
    for tool in ["sh", "cat", "mkdir", "mktemp", "curl", "cut", "tar", "xz", "find", "head", "chmod", "mv", "rm"] {
        std::os::unix::fs::symlink(which::which(tool).unwrap(), tools.join(tool)).unwrap();
    }
    let sum = which::which("sha256sum").unwrap();
    let program = |name: &str, text: String| kybern_protocol::process::write_executable(&tools.join(name), &text).unwrap();
    program("uname", "#!/bin/sh\n[ \"$1\" = -s ] && echo Darwin || echo arm64\n".into());
    program("shasum", format!("#!/bin/sh\nshift 2\nexec '{}' \"$@\"\n", sum.display()));
    let source = DaemonSource::find(Some(&format!("file://{}", published.display()))).await.unwrap();
    let command = install_command(work.to_str().unwrap(), &source, SandboxSystem::Iphone);
    let output = std::process::Command::new(tools.join("sh")).no_window().args(&command.argv[1..]).env("PATH", &tools).output().unwrap();
    assert!(output.status.success(), "{}", tail(&output.stderr));
    assert_eq!(std::fs::read_to_string(work.join(".kybern/bin/kybernd")).unwrap(), "a Mac's daemon");
    assert_eq!(std::fs::read_to_string(work.join(".kybern/bin/version")).unwrap(), source.mark(SandboxSystem::Iphone));
}

/// A name that no release has would only show once a real box asks for it.
#[test]
fn boxes_ask_for_archives_that_releases_have() {
    let release = include_str!("../../../../dist-workspace.toml");
    for target in TARGETS.into_iter().chain([MAC]) {
        assert!(release.contains(&format!("\"{target}\"")), "no release is built for {target}");
        assert!(INSTALL.contains(&format!("target={target};")), "the install script doesn't ask for {target}");
    }
}

#[test]
fn a_box_is_cleaned_and_what_must_not_be_in_a_prepared_one_is_found() {
    let dir = TempDir::new("sandbox-check");
    let work = dir.path();
    let (id, home, project) = (Uuid::now_v7(), work.join("home"), work.join("projects/app"));
    let work_dir = work.to_str().unwrap();
    std::fs::create_dir_all(&home).unwrap();
    write(&project.join(".env.shared"), "MODE=test\n");
    sh(&project, "git init -q; git add -f .; git -c user.name=t -c user.email=t@t commit -qm init");
    write(&project.join(".gitignore"), "*\n");
    write(&project.join(".env.example"), "TOKEN=\n");
    write(&project.join("node_modules/dep/.env"), "a package's own\n");
    write(&work.join(".kybern/bin/kybernd"), "");
    write(&work.join(".kybern/skills.json"), "[]");
    write(
        &home.join(".gitconfig"),
        "[credential]\n\thelper = store\n[credential \"https://github.com\"]\n\thelper = !gh auth git-credential\n",
    );
    let findings = || {
        let output = run(&check_command(work_dir, id, &["projects/app".into()]), work);
        check_result(&output).err().unwrap_or_default()
    };
    assert_eq!(findings(), "");

    // What the box's own daemon and the setup leave is cleaned.
    write(&work.join(format!(".kybern/{id}/daemon.token")), "made-up");
    write(&work.join(".kybern/setup.json"), "{}");
    let args = ["-c", "while :; do sleep 1; done", "kybernd", "--box-id", &id.to_string(), "--box-root", work_dir];
    let mut daemon = std::process::Command::new("sh").no_window().args(args).spawn().unwrap();
    write(&project.join("web/.env.local"), "TOKEN=made-up\n");
    let found = findings();
    for name in [format!("identity {id}"), "identity setup.json".into(), "running daemon".into(), "env web/.env.local".into()] {
        assert!(found.contains(&name), "{name}: {found}");
    }
    assert_eq!(run(&clean_command(work_dir, id, &["projects/app".into()]), work).status, 0);
    assert!(!daemon.wait().unwrap().success(), "it was ended");
    assert_eq!(findings(), "");
    assert!(project.join("node_modules/dep/.env").exists() && !project.join("web/.env.local").exists());

    // Anything else stops it, one at a time.
    let auth = "[http \"https://github.com/\"]\n\textraheader = AUTHORIZATION: basic bWFkZS11cA==\n";
    for (path, text, name) in [
        ("home/.claude/.credentials.json", "{}", "login .claude/.credentials.json"),
        ("home/.claude.json", r#"{"oauthAccount":{}}"#, "login .claude.json"),
        ("home/.config/gh/hosts.yml", "github.com:", "login .config/gh/hosts.yml"),
        (
            "home/.gemini/antigravity-cli/antigravity-oauth-token-unified",
            "{}",
            "login .gemini/antigravity-cli/antigravity-oauth-token-unified",
        ),
        ("home/.git-credentials", "https://t:made-up@github.com", "login .git-credentials"),
        ("home/.gitconfig", "[credential]\n\thelper = \"!f() { echo password=made-up; }; f\"\n", "login .gitconfig"),
        ("home/.gitconfig", "[url \"https://t:made-up@github.com/\"]\n\tinsteadOf = https://github.com/\n", "login .gitconfig"),
        ("home/.gitconfig", auth, "login .gitconfig"),
        ("home/.npmrc", "//registry.npmjs.org/:_authToken=made-up", "login .npmrc"),
        ("home/.docker/config.json", r#"{"auths":{"x":{"auth": "made-up"}}}"#, "login .docker/config.json"),
        ("home/.ssh/id_ed25519", "made-up", "login .ssh/id_ed25519"),
        ("home/.bashrc", "export GITHUB_TOKEN=made-up", "login shell profile"),
        (".netrc", "machine example.com", "login .netrc"),
        ("projects/app/.git/config", "[remote \"origin\"]\n\turl = https://t:made-up@github.com/a/b\n", "login git config"),
        ("projects/app/.env.example.local", "TOKEN=made-up", "env .env.example.local"),
    ] {
        let path = work.join(path);
        let before = std::fs::read(&path).ok();
        write(&path, text);
        let found = findings();
        assert!(found.ends_with(name), "{name}: {found}");
        assert!(!found.contains("made-up"));
        match before {
            Some(before) => std::fs::write(&path, before).unwrap(),
            None => std::fs::remove_file(&path).unwrap(),
        }
    }
    assert_eq!(findings(), "");

    // An answer that was cut short, or a check that broke off, is no clean box.
    let output = |status, stdout: &str| CommandOutput { status, stdout: stdout.into(), stderr: Vec::new(), cut: false };
    assert!(check_result(&output(0, "")).is_err() && check_result(&output(0, "env .env\n")).is_err());
    assert!(check_result(&output(1, "checked\n")).is_err());
    assert!(check_result(&CommandOutput { cut: true, ..output(0, "checked\n") }).is_err());
}
