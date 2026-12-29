//! `claude setup-token` against a scripted stand-in that draws the way Claude Code 2.1 does: words placed by column,
//! only changed cells redrawn, codes masked, and a refused code that ends in "Press Enter to retry".
#![cfg(unix)]

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kybern_drivers::claude_setup_token::{Options, PastedCode, Phase, Progress, SetupToken, SetupTokenError, run};
use kybern_protocol::process::write_executable;
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

const FAKE: &str = r##"#!/usr/bin/env python3
import os, sys, time, tty
mode = os.environ["FAKE_MODE"]
home = os.environ["CLAUDE_CONFIG_DIR"]
out = os.environ["FAKE_OUT"]
assert sys.argv[1:] == ["setup-token"]
signed = [k for k in ("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "CI") if k in os.environ]
open(out + "/env", "w").write(",".join(signed) + "|" + home)
open(out + "/pid", "w").write(str(os.getpid()))
tty.setraw(0)
def show(text): os.write(1, text.encode())
TOKEN = "sk-ant-oat01-" + "FaKe_" * 19
def finish():
    # The page's row is redrawn as the token: cells that already show the right letter are skipped.
    show("\x1b[2J\x1b[H\x1b[2GYour\x1b[7GOAuth\x1b[13Gtoken\x1b[19G(valid\x1b[26Gfor\x1b[30G1\x1b[32Gyear):\r\n\r\n")
    show("  sk-ant-api99\r  ")
    old = "sk-ant-api99"
    for i, c in enumerate(TOKEN):
        show("\x1b[C" if i < len(old) and old[i] == c else c)
    show("\r\n\r\n\x1b[2GStore\x1b[8Gthis\x1b[13Gtoken\x1b[19Gsecurely.\r\n")
def page(n):
    show("\x1b[2J\x1b[H\x1b[2GPage\r\n\x1b]8;id=1;https://claude.ai/oauth/authorize?page%d\x07https://claude.ai/oauth/authorize?page%d\x1b]8;;\x07\r\n\r\n" % (n, n))
    show("\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\x1b[18Gif\x1b[21Gprompted\r\n > ")
def line():
    data = b""
    while not data.endswith(b"\r"): data += os.read(0, 1024)
    return data[:-1].replace(b"\x1b[200~", b"").replace(b"\x1b[201~", b"").decode()
if mode == "policy":
    show("setup-token creates a long-lived Claude.ai subscription token, which this policy does not permit.\r\n")
    sys.exit(1)
if mode == "local":
    open(os.environ["FAKE_OPENED"], "a").write("https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A9%2Fcallback\n")
    show("Opening browser\r\n")
    open(out + "/go", "r").read()
    finish()
    time.sleep(600)
n = 1
page(n)
while True:
    code = line()
    if "#" not in code:
        show("\r\n\x1b[2GThat\x1b[7Gdoesn't\x1b[15Glook\x1b[20Glike\x1b[25Gthe\x1b[29Gfull\x1b[34Gcode.")
    elif code.startswith("good"):
        show("\x1b[2J\x1b[HFinishing sign-in\r\n")
        finish()
        sys.exit(0)
    else:
        show("\x1b[2J\x1b[HOAuth error: That code wasn't accepted.\r\n\r\n\x1b[2GPress\x1b[8GEnter to\x1b[17Gretry")
        line()
        n += 1
        page(n)
"##;

struct Fake {
    dir: tempfile::TempDir,
    progress: watch::Receiver<Option<Progress>>,
    seen: Arc<Mutex<Vec<Progress>>>,
    codes: mpsc::Sender<PastedCode>,
    cancel: CancellationToken,
    done: tokio::task::JoinHandle<Result<SetupToken, SetupTokenError>>,
}

impl Fake {
    fn start(mode: &str, time_limit: Duration) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("claude");
        write_executable(&binary, FAKE).unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir(&home).unwrap();
        // Reading a fifo blocks until the test opens it: a signal without a clock.
        assert!(std::process::Command::new("mkfifo").arg(dir.path().join("go")).status().unwrap().success());
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let env = BTreeMap::from([
            ("FAKE_MODE".to_string(), mode.to_string()),
            ("FAKE_OUT".to_string(), text(dir.path())),
            ("FAKE_OPENED".to_string(), text(&dir.path().join("opened"))),
            ("ANTHROPIC_API_KEY".to_string(), "made-up".to_string()),
        ]);
        let options =
            Options { binary, home, env, opened_file: Some(dir.path().join("opened")), time_limit, settle: Duration::from_millis(50) };
        let (codes, receiver) = mpsc::channel(4);
        let (sender, progress) = watch::channel(None);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (cancel, record) = (CancellationToken::new(), seen.clone());
        let done = tokio::spawn(run(options, receiver, cancel.clone(), move |step| {
            record.lock().unwrap().push(step.clone());
            sender.send_replace(Some(step));
        }));
        Self { dir, progress, seen, codes, cancel, done }
    }

    async fn until(&mut self, what: impl Fn(&Progress) -> bool) -> Progress {
        self.progress.wait_for(|step| step.as_ref().is_some_and(&what)).await.expect("it reaches this step").clone().unwrap()
    }

    async fn paste(&self, code: &str) {
        self.codes.send(PastedCode::new(code).unwrap()).await.unwrap();
    }
}

fn expected() -> String {
    format!("sk-ant-oat01-{}", "FaKe_".repeat(19))
}

fn holds(dir: &Path, text: &str) -> bool {
    std::fs::read_dir(dir).unwrap().flatten().any(|entry| {
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            holds(&entry.path(), text)
        } else {
            kind.is_file() && String::from_utf8_lossy(&std::fs::read(entry.path()).unwrap()).contains(text)
        }
    })
}

#[tokio::test]
async fn a_code_that_fails_can_be_replaced_and_the_token_comes_back() {
    let mut fake = Fake::start("paste", Duration::from_secs(60));
    let first = fake.until(|step| step.phase == Phase::Waiting).await;
    assert_eq!(first.page.as_deref(), Some("https://claude.ai/oauth/authorize?page1"));
    assert!(!first.code_rejected);

    fake.paste("half-a-code").await;
    let partial = fake.until(|step| step.phase == Phase::Waiting && step.code_rejected).await;
    assert_eq!(partial.page, first.page, "a code that isn't whole keeps the page");

    fake.paste("bad#code").await;
    let refused = fake.until(|step| step.page.as_deref().is_some_and(|page| page.ends_with("page2"))).await;
    assert!(refused.code_rejected && refused.phase == Phase::Waiting, "a refused code needs the new page");

    fake.paste("good#code").await;
    let token = fake.done.await.unwrap().unwrap();
    assert_eq!(token.expose(), expected());
    assert!(!holds(fake.dir.path(), &expected()), "the token is in no file");
    let env = std::fs::read_to_string(fake.dir.path().join("env")).unwrap();
    assert_eq!(env, format!("|{}", fake.dir.path().join("home").display()), "its own folder, and no other sign-in");
    let shown = format!("{:?}", fake.seen.lock().unwrap());
    assert!(!shown.contains("claude.ai") && !shown.contains("sk-ant"), "{shown}");
}

#[tokio::test]
async fn a_browser_on_this_machine_needs_no_code() {
    let mut fake = Fake::start("local", Duration::from_secs(60));
    let step = fake.until(|step| step.local_page.is_some()).await;
    assert_eq!((step.phase, step.page.is_none()), (Phase::Waiting, true));
    let go = fake.dir.path().join("go");
    tokio::task::spawn_blocking(move || std::fs::write(go, "")).await.unwrap().unwrap();
    // The program shows the token and stays open.
    assert_eq!(fake.done.await.unwrap().unwrap().expose(), expected());
}

#[tokio::test]
async fn canceling_or_running_out_of_time_stops_the_program() {
    let mut fake = Fake::start("paste", Duration::from_secs(60));
    fake.until(|step| step.phase == Phase::Waiting).await;
    let pid = std::fs::read_to_string(fake.dir.path().join("pid")).unwrap();
    fake.cancel.cancel();
    assert_eq!(fake.done.await.unwrap().unwrap_err(), SetupTokenError::Canceled);
    let alive = || std::process::Command::new("kill").args(["-0", &pid]).stderr(std::process::Stdio::null()).status().unwrap().success();
    while alive() {
        tokio::task::yield_now().await;
    }

    let fake = Fake::start("paste", Duration::ZERO);
    assert_eq!(fake.done.await.unwrap().unwrap_err(), SetupTokenError::TimedOut);
}

#[tokio::test]
async fn an_organization_that_forbids_it_is_told_apart() {
    let fake = Fake::start("policy", Duration::from_secs(60));
    let error = fake.done.await.unwrap().unwrap_err();
    assert!(matches!(&error, SetupTokenError::NotAllowed(detail) if detail.contains("policy does not permit")), "{error:?}");
}

/// The installed Claude Code up to its page, then canceled: nobody signs in. Opens no browser.
/// `cargo test -p kybern-drivers --test claude_setup_token -- --ignored`
#[tokio::test]
#[ignore = "runs the installed Claude Code and asks Anthropic for a sign-in page"]
async fn the_installed_claude_code_reaches_its_page() {
    let binary = kybern_drivers::binary::resolve(kybern_protocol::ProviderKind::ClaudeCode, None).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let options = Options {
        binary,
        home: dir.path().to_path_buf(),
        env: BTreeMap::from([("BROWSER".to_string(), "true".to_string())]),
        opened_file: None,
        time_limit: Duration::from_secs(60),
        settle: Duration::from_secs(3),
    };
    let (_codes, receiver) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    let ended = run(options, receiver, cancel, move |step| {
        if step.phase == Phase::Waiting {
            stop.cancel();
        }
    })
    .await;
    assert_eq!(ended.unwrap_err(), SetupTokenError::Canceled, "it showed its page and was canceled");
}
