//! Keeping a box awake while its agents work and nobody is there to ask the service for it.
//!
//! Some services ask the box itself whether it is busy before they put it to sleep: they run every program in a folder
//! there ([`Capabilities::activity_probe`](super::service::Capabilities::activity_probe)) and read one line of JSON. Ours
//! only passes on what the box daemon answers at [`PATH`], and says "idle" when no answer comes in time, so a daemon that
//! is gone or hangs keeps no box awake.
//!
//! The start command puts it there each time ([`install`]), so older boxes and copies get it too. It holds no identity
//! and no secret. A box without it works as before: it can fall asleep under an agent once the home machine is gone.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use kybern_protocol::process::{NoWindow, write_executable};
use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use serde::{Deserialize, Serialize};

use super::install::tail;
use super::service::CommandOutput;
use crate::state::AppState;

/// How long work keeps a box awake after its home machine was last heard of. An agent that never ends, or says so, costs
/// its user no more than this.
pub const ALONE: chrono::Duration = chrono::Duration::hours(12);
/// Where the box daemon answers. It needs no token: the answer says nothing about the work.
pub const PATH: &str = "/box/busy";
/// The probe's name in the service's folder.
pub const NAME: &str = "kybern";
/// Starts the line in which a box says why it has no probe.
pub const FAILED: &str = "no activity probe: ";
const INSTALL_LIMIT: Duration = Duration::from_secs(10);

/// What the service runs. It allows 5 seconds, so the daemon gets less.
fn script(port: u16) -> String {
    format!(
        r#"#!/bin/sh
# Tells the sandbox service whether an agent works here, so that it doesn't pause the sandbox then. Written by Kybern.
PATH=/usr/local/bin:/usr/bin:/bin
answer=$(curl -q -fsS --noproxy '*' --connect-timeout 1 --max-time 3 --max-filesize 1000 'http://127.0.0.1:{port}{PATH}' 2>/dev/null)
case "$answer" in
  '{{"busy":'*'}}') printf '%s\n' "$answer" ;;
  *) echo '{{"busy":false,"reason":"Kybern gave no answer"}}' ;;
esac
"#
    )
}

/// As the box's user where that is enough, or else with `$3`.
const INSTALL: &str = r#"
put() { "$@" install -d -m 0755 "$folder" && "$@" install -m 0755 "$new" "$folder/$name"; }
new="$1"; folder="$2"; name="$4"
put env 2>/dev/null || put "$3" -n
"#;

/// Put the probe for the daemon at `port` into `folder`, unless it is there. `data` is a folder of our own, and `root`
/// the program that runs others as root (`sudo`).
pub async fn install(data: &Path, folder: &Path, port: u16, root: &str) -> Result<()> {
    let (text, there) = (script(port), folder.join(NAME));
    if std::fs::read_to_string(&there).is_ok_and(|there| there == text) {
        return Ok(());
    }
    let new = data.join("activity-probe");
    write_executable(&new, text)?;
    let mut command = tokio::process::Command::new("sh").no_window();
    command.args(["-c", INSTALL, "kybern"]).arg(&new).arg(folder).args([root, NAME]).stdin(Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(INSTALL_LIMIT, command.output()).await.context("it took too long")??;
    ensure!(output.status.success(), "{} can't be written: {}", there.display(), tail(&output.stderr));
    Ok(())
}

/// At home: log once for each box that it has no probe.
pub fn note(state: &AppState, row: &SandboxBoxRow, started: &CommandOutput) {
    let said = String::from_utf8_lossy(&started.stderr);
    let Some(why) = said.lines().find_map(|line| line.strip_prefix(FAILED)) else { return };
    if row.data["no_probe"] == true {
        return;
    }
    let why: String = why.chars().take(300).collect();
    tracing::warn!(target: "kybern::sandbox", box_id = %row.id, ?why, "a box can fall asleep under its agent while this machine is off");
    let _ = state.store.sandbox_box_update(row.id, |row| row.data["no_probe"] = true.into());
}

// ---- in the box ----

/// The same, as the installed program reads it from a daemon of any age.
#[derive(Debug, Deserialize)]
pub struct Busy {
    pub busy: bool,
    #[serde(default)]
    pub seq: Option<EventSeq>,
}

#[derive(Debug, Serialize)]
struct Answer {
    busy: bool,
    /// The newest event. A change between two answers is activity to the service.
    #[serde(skip_serializing_if = "Option::is_none")]
    seq: Option<EventSeq>,
    /// For a person who looks at the box. Nothing of the work.
    reason: &'static str,
}

pub async fn busy(State(state): State<AppState>) -> Response {
    match answer(&state) {
        Ok(answer) => Json(answer).into_response(),
        Err(error) => {
            tracing::warn!(target: "kybern::sandbox", error = format!("{error:#}"), "could not tell whether anything runs");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn answer(state: &AppState) -> Result<Answer> {
    let home = state.box_home.as_ref().context("this is not a box")?;
    // Without a position: events that go on must not count as activity either.
    if state.sandboxes.now() - home.last_heard() >= ALONE {
        return Ok(Answer { busy: false, seq: None, reason: "the home machine is away for too long" });
    }
    let work = work(state)?;
    Ok(Answer { busy: work.is_some(), seq: Some(state.store.events_head_seq()?), reason: work.unwrap_or("nothing runs") })
}

/// What the box must stay awake for.
fn work(state: &AppState) -> Result<Option<&'static str>> {
    if state.box_work.is_running() || state.box_work.is_receiving(state.sandboxes.now()) {
        return Ok(Some("work is being prepared"));
    }
    if state.phones.has_guest() {
        return Ok(Some("an agent uses the phone"));
    }
    let mut threads = state.store.threads_list(None, false)?;
    // An agent's own agents are jobs of its thread.
    threads.retain(|thread| thread.subagent.is_none());
    if threads.iter().any(|thread| thread.status == ThreadStatus::Running) {
        return Ok(Some("an agent works"));
    }
    for thread in threads {
        // The agents of one that waits for the user can be what waits.
        let waits = thread.status == ThreadStatus::AwaitingApproval;
        let counts = |task: &RuntimeTask| task.status.is_active() && !(waits && task.kind == RuntimeTaskKind::Agent);
        if state.store.runtime_tasks_for_thread(thread.id)?.iter().any(counts) {
            return Ok(Some("a background job runs"));
        }
    }
    Ok(None)
}
