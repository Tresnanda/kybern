//! One run against each real service, skipped unless asked for. It costs a few cents at most: two boxes of the smallest
//! size for a few minutes. It deletes what it makes, also when it fails.
//!
//! ```sh
//! KYBERN_BOAT_API_KEY=… cargo test -p kybern-daemon sandbox::services::live_tests::boat -- --ignored --nocapture
//! KYBERN_INSTABOX_API_KEY=… cargo test -p kybern-daemon sandbox::services::live_tests::instabox -- --ignored --nocapture
//! ```
//!
//! With `KYBERN_INSTABOX_LIVE_CLAUDE=1` the last one also makes a box with the account's own Claude sign-in and asks
//! Claude for one word, which uses a little of that plan. Connect Claude Code at instabox first.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::FutureExt as _;
use kybern_protocol::{ProviderKind, SandboxBoxState};
use uuid::Uuid;

use super::boat::BoatKind;
use super::instabox::InstaboxKind;
use crate::sandbox::service::{BoxCommand, BoxSpec, PrivateLink, SandboxService, SandboxServiceKind};

const PORT: u16 = 4199;

#[tokio::test]
#[ignore = "rents real boxes: set KYBERN_BOAT_API_KEY"]
async fn boat() {
    live(&BoatKind::default(), "KYBERN_BOAT_API_KEY", steps).await;
}

#[tokio::test]
#[ignore = "rents real boxes: set KYBERN_INSTABOX_API_KEY"]
async fn instabox() {
    live(&InstaboxKind::default(), "KYBERN_INSTABOX_API_KEY", steps).await;
}

#[tokio::test]
#[ignore = "rents a real box and uses the account's Claude plan: set KYBERN_INSTABOX_API_KEY and KYBERN_INSTABOX_LIVE_CLAUDE=1"]
async fn instabox_claude() {
    if std::env::var("KYBERN_INSTABOX_LIVE_CLAUDE").as_deref() != Ok("1") {
        return println!("skipped: set KYBERN_INSTABOX_LIVE_CLAUDE=1");
    }
    live(&InstaboxKind::default(), "KYBERN_INSTABOX_API_KEY", own_claude).await;
}

async fn live(kind: &dyn SandboxServiceKind, variable: &str, steps: impl AsyncFnOnce(&Arc<dyn SandboxService>, &Mutex<Vec<Uuid>>)) {
    let key = std::env::var(variable).unwrap_or_else(|_| panic!("set {variable}"));
    let service = kind.connect(&key);
    let asked = Mutex::new(vec![]);
    let run = std::panic::AssertUnwindSafe(tokio::time::timeout(Duration::from_secs(15 * 60), steps(&service, &asked)));
    let ended = run.catch_unwind().await;

    // By label as well as by id: a create whose answer was lost made a box too.
    let asked = asked.into_inner().unwrap();
    let mut left = vec![];
    for found in service.list().await.expect("list the boxes to delete") {
        if found.kybern_id.is_some_and(|id| asked.contains(&id))
            && let Err(error) = service.delete(&found.id).await
        {
            left.push(format!("{}: {error}", found.id));
        }
    }
    assert!(left.is_empty(), "delete these by hand: {left:?}");
    match ended {
        Ok(ended) => ended.expect("the run took longer than 15 minutes"),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

fn spec(asked: &Mutex<Vec<Uuid>>, size: &str) -> BoxSpec {
    let id = Uuid::now_v7();
    asked.lock().unwrap().push(id);
    BoxSpec {
        id,
        name: format!("kybern-live-test-{}", &id.simple().to_string()[24..]),
        labels: Default::default(),
        size: Some(size.into()),
        system: Default::default(),
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    }
}

/// A box with the account's own Claude sign-in and nothing of Kybern's.
async fn own_claude(service: &Arc<dyn SandboxService>, asked: &Mutex<Vec<Uuid>>) {
    let sizes = service.sizes().await.expect("sizes");
    let size = &sizes.iter().min_by_key(|size| (size.cpus, size.memory_mb)).expect("a size").id;
    let claude = BTreeSet::from([ProviderKind::ClaudeCode]);
    let spec = BoxSpec { service_sign_ins: claude.clone(), needed_sign_ins: claude.clone(), ..spec(asked, size) };
    let made = service.create(&spec).await.expect("create with the account's Claude sign-in: is it connected at instabox?");
    assert_eq!(made.service_sign_ins, Some(claude));
    let made = service.wake(&made.id).await.expect("wait for it");

    // Only names and yes or no leave the box: were a real login in it, this output must not have it.
    let look = r#"
        case "$CLAUDE_CODE_OAUTH_TOKEN" in
            "") echo "variable: empty" ;;
            sk-ant-oat*) echo "variable: like a real token, ${#CLAUDE_CODE_OAUTH_TOKEN} characters" ;;
            *) echo "variable: a placeholder" ;;
        esac
        grep -rlE "sk-ant-(oat|ort|api)[0-9]+-[A-Za-z0-9_-]{60,}" "$HOME" 2>/dev/null | sed "s/^/file with a login: /"
        env | grep -E "=.*sk-ant-(oat|ort|api)[0-9]+-[A-Za-z0-9_-]{60,}" | sed "s/=.*//; s/^/variable with a login: /"
        true"#;
    let looked = service.run(&made.id, &BoxCommand::new(["sh", "-c", look])).await.expect("look for a login");
    let looked = String::from_utf8_lossy(&looked.stdout).into_owned();
    println!("{looked}");

    let ask = BoxCommand {
        timeout: Some(Duration::from_secs(180)),
        ..BoxCommand::new(["sh", "-c", "claude -p 'Answer with the one word: pong' </dev/null"])
    };
    let said = service.run(&made.id, &ask).await.expect("ask Claude");
    let (out, err) = (String::from_utf8_lossy(&said.stdout), String::from_utf8_lossy(&said.stderr));
    assert!(said.status == 0 && out.to_lowercase().contains("pong"), "status {}: {out}{err}", said.status);
    // Checked after Claude ran, so that both answers are there when one is wrong.
    assert!(!looked.contains("with a login"), "a real login is in the box");
}

async fn steps(service: &Arc<dyn SandboxService>, asked: &Mutex<Vec<Uuid>>) {
    let account = service.check_account().await.expect("check the key");
    // Not whose it is: this output may be pasted somewhere.
    println!("plan: {:?}", account.plan);
    let sizes = service.sizes().await.expect("sizes");
    println!("sizes: {sizes:#?}");
    let size = &sizes.iter().min_by_key(|size| (size.cpus, size.memory_mb)).expect("a size").id;

    let spec_a = spec(asked, size);
    let source = service.create(&spec_a).await.expect("create");
    assert_eq!(service.create(&spec_a).await.expect("create again").id, source.id);
    let source = service.wake(&source.id).await.expect("wait for it");
    assert_eq!(source.kybern_id, Some(spec_a.id));

    let script = r#"read word && echo "$word $GREETING" > "$1/note" && cat "$1/note" && id -un && pwd && exit 3"#;
    let command = BoxCommand {
        env: [("GREETING".to_string(), "there".to_string())].into(),
        stdin: b"hello\n".to_vec(),
        ..BoxCommand::new(["sh", "-c", script, "sh", &source.work_dir])
    };
    let output = service.run(&source.id, &command).await.expect("run");
    println!("run: {}", String::from_utf8_lossy(&output.stdout));
    assert_eq!(output.status, 3);
    assert!(output.stdout.starts_with(b"hello there\n"));
    let bytes = BoxCommand { stdin: vec![0xff, 0x00, 0x01], ..BoxCommand::new(["od", "-An", "-tx1"]) };
    assert_eq!(service.run(&source.id, &bytes).await.expect("run with bytes").stdout, b" ff 00 01\n");

    let first = serve(service, &source.id, &source.work_dir).await;
    println!("kept awake until {}", service.keep_awake(&source.id, Duration::from_secs(1800)).await.expect("keep awake"));

    service.sleep(&source.id).await.expect("sleep");
    assert_eq!(service.state(&source.id).await.expect("state").state, SandboxBoxState::Asleep);
    let copy = service.copy(&source.id, &spec(asked, size)).await.expect("copy a sleeping box");
    let copy = service.wake(&copy.id).await.expect("wait for the copy");
    let read = BoxCommand::new(["cat".to_string(), format!("{}/note", copy.work_dir)]);
    assert_eq!(service.run(&copy.id, &read).await.expect("read in the copy").stdout, b"hello there\n");
    assert_eq!(service.state(&source.id).await.expect("state").state, SandboxBoxState::Asleep, "the copy left its source awake");
    service.delete(&copy.id).await.expect("delete the copy");

    service.wake(&source.id).await.expect("wake");
    let second = serve(service, &source.id, &source.work_dir).await;
    println!("the address changed over a short sleep: {}", first.url != second.url);

    service.delete(&source.id).await.expect("delete");
    service.delete(&source.id).await.expect("delete again");
    assert_eq!(service.state(&source.id).await.expect("state").state, SandboxBoxState::Gone);
}

/// Serve the work folder in the box, and reach it through the private link only.
async fn serve(service: &Arc<dyn SandboxService>, id: &str, folder: &str) -> PrivateLink {
    // Started again after a sleep only when it is gone.
    let start = format!(
        "curl -s -o /dev/null http://127.0.0.1:{PORT}/ || {{ cd \"$1\" && nohup python3 -m http.server {PORT} --bind 0.0.0.0 >/dev/null 2>&1 & }}"
    );
    service.run(id, &BoxCommand::new(["sh", "-c", &start, "sh", folder])).await.expect("start a server");
    let link = service.open_link(id, PORT).await.expect("open a link");
    let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(20)).build().unwrap();
    let get = |cookie: Option<String>| {
        let mut request = http.get(format!("{}/note", link.url));
        if let Some(cookie) = cookie {
            request = request.header("cookie", cookie);
        }
        request.send()
    };
    let cookie = link.cookies.iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>().join("; ");
    let mut said = String::new();
    // The server and the route both need a moment.
    for _ in 0..20 {
        let answer = get(Some(cookie.clone())).await.map(|answer| answer.error_for_status());
        match answer {
            Ok(Ok(answer)) => {
                said = answer.text().await.unwrap_or_default();
                break;
            }
            Ok(Err(error)) => said = error.without_url().to_string(),
            Err(error) => said = error.without_url().to_string(),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    assert_eq!(said, "hello there\n", "the link token as a cookie");
    let without = get(None).await.expect("ask without the token").status();
    assert!(!without.is_success(), "the port answered {without} without its token");
    link
}
