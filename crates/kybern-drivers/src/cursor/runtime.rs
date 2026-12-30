use kybern_protocol::process::NoWindow;

use std::path::PathBuf;
#[cfg(all(test, unix))]
use std::time::Duration;

use serde_json::Value;
#[cfg(all(test, unix))]
use serde_json::json;
use tokio::process::Command;
#[cfg(all(test, unix))]
use tokio::sync::mpsc;

#[cfg(all(test, unix))]
use super::Connection;
#[cfg(all(test, unix))]
use crate::DriverEvent;
use crate::{DriverError, ProbeContext, Result};

pub const SDK_VERSION: &str = "1.4.2";
const NODE_MINIMUM: &str = "22.13";
const HOST: &str = include_str!("sdk/host.mjs");
#[cfg(all(test, unix))]
const PACKAGE: &str = include_str!("sdk/package.json");
#[cfg(all(test, unix))]
const LOCK: &str = include_str!("sdk/package-lock.json");

pub(super) fn env(context: &ProbeContext, name: &str) -> Option<String> {
    context.env.get(name).cloned().or_else(|| std::env::var(name).ok()).filter(|s| !s.is_empty())
}

pub(super) fn installed_dir(context: &ProbeContext) -> Result<PathBuf> {
    if let Some(path) = env(context, "KYBERN_CURSOR_SDK_DIR") {
        return Ok(path.into());
    }
    let home = env(context, "HOME")
        .or_else(|| env(context, "USERPROFILE"))
        .ok_or_else(|| DriverError::Protocol("Set KYBERN_CURSOR_SDK_DIR to the installed Cursor SDK directory".into()))?;
    Ok(PathBuf::from(home).join(".kybern/cache/cursor-sdk").join(SDK_VERSION))
}

fn sdk_dir(context: &ProbeContext) -> Result<PathBuf> {
    let installed = installed_dir(context)?;
    if env(context, "KYBERN_CURSOR_SDK_DIR").is_some() || installed.join("node_modules/@cursor/sdk/package.json").is_file() {
        return Ok(installed);
    }
    // Development builds reuse the exact-pinned package beside this host.
    // Release binaries never depend on the build machine's source checkout.
    if cfg!(debug_assertions) {
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/cursor/sdk");
        if source.join("node_modules/@cursor/sdk/package.json").is_file() {
            return Ok(source);
        }
    }
    Ok(installed)
}

fn node(context: &ProbeContext) -> Result<PathBuf> {
    if let Some(path) = env(context, "KYBERN_CURSOR_NODE") {
        return which::which_in(path, env(context, "PATH"), context.cwd.clone().unwrap_or_else(|| PathBuf::from(".")))
            .map_err(|_| DriverError::BinaryNotFound("KYBERN_CURSOR_NODE must point to Node.js 22.13 or newer".into()));
    }
    which::which_in("node", env(context, "PATH"), context.cwd.clone().unwrap_or_else(|| PathBuf::from("."))).map_err(|_| {
        DriverError::BinaryNotFound(format!("This conversation runs on Cursor’s SDK, which needs Node.js {NODE_MINIMUM} or newer"))
    })
}

pub(super) fn command(context: &ProbeContext, mode: &str) -> Result<Command> {
    let sdk = sdk_dir(context)?;
    let mut cmd = Command::new(node(context)?).no_window();
    // The SDK locates its platform helpers by walking up from argv[1], not
    // from require.resolve(). Give our embedded host its package-side origin;
    // an eval marker alone would resolve helpers from the user's workspace.
    cmd.args(["--input-type=module", "--eval", HOST, "--"]).arg(sdk.join("host.mjs")).args(["--kybern-cursor-sdk", mode]);
    cmd.envs(&context.env).env("KYBERN_CURSOR_SDK_DIR", sdk);
    if let Some(cwd) = &context.cwd {
        cmd.current_dir(cwd);
    }
    Ok(cmd)
}

pub(super) fn diagnostic(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    if text.contains("ENOENT") || text.contains("Cannot find module") {
        return "Cursor’s SDK isn’t installed.".into();
    }
    let text: String = text.chars().take(4000).collect();
    if text.trim().is_empty() { "Cursor SDK host exited unexpectedly".into() } else { text.trim().into() }
}

/// Whether `dir` holds the pinned SDK.
fn holds_pinned(dir: &std::path::Path) -> bool {
    std::fs::read(dir.join("node_modules/@cursor/sdk/package.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|manifest| manifest["version"] == SDK_VERSION)
}

/// Whether the pinned SDK is in place where new sessions load it.
pub fn installed(context: &ProbeContext) -> bool {
    sdk_dir(context).is_ok_and(|dir| holds_pinned(&dir))
}

/// Whether this machine can still run an SDK conversation: the pinned SDK, Node.js and a sign-in are all
/// here. Kybern installs none of them anymore, so when one is gone the conversation goes on in `grok`.
pub fn usable(context: &ProbeContext) -> bool {
    let signed_in = env(context, "CURSOR_API_KEY").is_some() || super::usage::saved_key(&context.env).is_some();
    signed_in && installed(context) && node(context).is_ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn fixture(root: &std::path::Path, body: &str) -> ProbeContext {
        let path = root.join("node-fixture");
        kybern_protocol::process::write_executable(&path, format!("#!/usr/bin/env python3\n{body}")).unwrap();
        ProbeContext {
            cwd: Some(root.into()),
            env: std::collections::BTreeMap::from([("KYBERN_CURSOR_NODE".into(), path.display().to_string())]),
            ..Default::default()
        }
    }

    /// Linux refuses to run a file that another test's freshly forked child
    /// still holds open for writing (ETXTBSY) until that child execs. Retry.
    fn spawn(context: &ProbeContext) -> (Connection, mpsc::Receiver<DriverEvent>) {
        for _ in 0..50 {
            match Connection::spawn(context) {
                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                result => return result.unwrap(),
            }
        }
        Connection::spawn(context).unwrap()
    }

    #[tokio::test]
    async fn correlates_protocol_calls_and_delivers_stream_before_exit() {
        let root = tempfile::tempdir().unwrap();
        let context = fixture(
            root.path(),
            r#"
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    op = request['type']
    if op == 'send':
        print(json.dumps({'type':'run_started','runId':'r1'}), flush=True)
        print(json.dumps({'type':'update','runId':'r1','update':{'type':'text-delta','text':'Hello'}}), flush=True)
        print(json.dumps({'type':'run_completed','result':{'status':'finished','result':'Hello **world**'}}), flush=True)
    print(json.dumps({'id':request['id'],'result':{'agentId':'a1'}}), flush=True)
    if op == 'close': break
"#,
        );
        let (connection, mut events) = spawn(&context);
        assert_eq!(connection.call("open", json!({})).await.unwrap()["agentId"], "a1");
        connection.call("send", json!({})).await.unwrap();
        let mut completed = false;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if matches!(event, DriverEvent::MessageCompleted { ref text, .. } if text == "Hello **world**") {
                    completed = true;
                }
                if matches!(event, DriverEvent::TurnCompleted { .. }) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(completed);
        connection.close().await.unwrap();
    }

    #[tokio::test]
    async fn process_exit_rejects_pending_and_later_requests_without_timeout() {
        let root = tempfile::tempdir().unwrap();
        let context = fixture(root.path(), "import sys\nsys.stdin.readline()\nsys.exit(1)\n");
        let (connection, _events) = spawn(&context);
        tokio::time::timeout(Duration::from_secs(5), async {
            assert!(connection.call("open", json!({})).await.is_err());
            assert!(connection.call("send", json!({})).await.is_err());
        })
        .await
        .unwrap();
    }

    #[test]
    fn installed_requires_the_pinned_sdk_version() {
        let root = tempfile::tempdir().unwrap();
        let context = ProbeContext {
            env: std::collections::BTreeMap::from([("KYBERN_CURSOR_SDK_DIR".into(), root.path().display().to_string())]),
            ..Default::default()
        };
        assert!(!installed(&context));
        let package = root.path().join("node_modules/@cursor/sdk");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("package.json"), r#"{"version":"0.0.1"}"#).unwrap();
        assert!(!installed(&context));
        std::fs::write(package.join("package.json"), format!(r#"{{"version":"{SDK_VERSION}"}}"#)).unwrap();
        assert!(installed(&context));
    }

    #[test]
    fn sdk_version_pin_matches_embedded_host_and_npm_manifests() {
        assert!(HOST.contains(&format!(r#"export const SDK_VERSION = "{SDK_VERSION}";"#)));
        let manifest: Value = serde_json::from_str(PACKAGE).unwrap();
        assert_eq!(manifest["dependencies"]["@cursor/sdk"].as_str(), Some(SDK_VERSION));
        let lock: Value = serde_json::from_str(LOCK).unwrap();
        assert_eq!(lock["packages"][""]["dependencies"]["@cursor/sdk"].as_str(), Some(SDK_VERSION));
        assert_eq!(lock["packages"]["node_modules/@cursor/sdk"]["version"].as_str(), Some(SDK_VERSION));
    }
}
