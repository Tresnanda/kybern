//! A box daemon that isn't the program installed in its box gives way to that one, once nothing works there.
//!
//! A box sleeps with its memory, so its daemon survives every sleep and every update of Kybern. The program is
//! exchanged under it ([`super::install`]), and what runs stays as old as the last start of the box.
//!
//! ```text
//! in the box  --box-start, the installed program ── the running one is another file? ── nothing works? ──> stop it, start
//!                                                                                   └─ something does ──> BoxStarted.older
//! at home     worker ── keeps it on the handle ── keeper looks ── at rest ──> a new connection, and with it --box-start
//!             place  ── a start that fails there waits for that (`SandboxStep::Updating`), and is tried again after it
//! ```
//!
//! The installed program decides, never the one that runs: so this works for a daemon of any age, and what the home
//! machine takes for rest is only a reason to ask. Nothing here compares versions. A new thread is tried with the daemon
//! that is there, because most of them can still start one, and only a failure nobody can do anything about waits.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Duration;

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use kybern_protocol::methods::{BoxActivity, Empty};
use kybern_protocol::*;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::box_mode::BoxStarted;
use super::link::Link;
use super::service::PrivateLink;
use super::{BoxHandle, Place, Ready, SandboxTiming, Sandboxes, keep, lock, place, probe, set_stage};
use crate::state::AppState;

/// What still works in a box, so that its daemon stays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AtWork {
    /// It works, or waits for the user in the middle of a turn.
    Agent,
    Terminal,
    Preview,
    Job,
    /// The home machine is filling the box or saving from it.
    Preparing,
    /// The daemon didn't say. It may work.
    #[serde(other)]
    Unknown,
}

// ---- in the box ----

/// The daemon has to be at rest for this long, with no event in between: an agent that a finished job wakes is not.
const QUIET: Duration = if cfg!(test) { Duration::from_millis(50) } else { Duration::from_secs(1) };

/// What works in the box of the daemon that wrote `started`, whose data is in `data`. `None`: nothing, so it can end.
pub async fn at_work(data: &Path, started: &BoxStarted) -> Option<AtWork> {
    let asked = async {
        let (work, before) = look(data, started).await?;
        if work.is_some() {
            return Ok(work);
        }
        tokio::time::sleep(QUIET).await;
        let (work, after) = look(data, started).await?;
        Ok::<_, anyhow::Error>(work.or((before != after).then_some(AtWork::Agent)))
    };
    asked.await.unwrap_or_else(|error| {
        eprintln!("could not tell what works in this sandbox: {error:#}");
        Some(AtWork::Unknown)
    })
}

/// What works there now, and the newest event.
async fn look(data: &Path, started: &BoxStarted) -> Result<(Option<AtWork>, Option<EventSeq>)> {
    // Before anything connects: what an agent asks its home machine for goes to whoever is connected. Only the database
    // tells of an agent that waits for an answer.
    let database = data.join("state.sqlite");
    if tokio::task::spawn_blocking(move || kybern_store::agent_at_work(&database)).await?? {
        return Ok((Some(AtWork::Agent), None));
    }
    let address = format!("http://127.0.0.1:{}", started.port);
    let private = PrivateLink { url: address.clone(), cookies: Vec::new(), headers: Vec::new() };
    let timing = SandboxTiming { connect: Duration::from_secs(5), call: Duration::from_secs(10), ..Default::default() };
    let (link, _requests) = Link::connect(&private, &started.token, &timing).await.map_err(|error| anyhow!(error))?;
    let seen = link.call_typed::<BoxActivity>(&Empty {}).await.map_err(|error| anyhow!("{error}"))?;
    link.close();
    let any = |of: fn(&BoxThreadActivity) -> u32| seen.threads.iter().any(|thread| of(thread) > 0);
    for (works, work) in
        [(any(|one| one.jobs), AtWork::Job), (any(|one| one.terminals), AtWork::Terminal), (any(|one| one.previews), AtWork::Preview)]
    {
        if works {
            return Ok((Some(work), None));
        }
    }
    // The question just asked counts as a sign of the home machine, without which this always says that nothing runs.
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build()?;
    let busy: probe::Busy = client.get(format!("{address}{}", probe::PATH)).send().await?.error_for_status()?.json().await?;
    Ok((busy.busy.then_some(AtWork::Preparing), busy.seq))
}

/// The process that runs the daemon of box `id` from another file than this program, which is the installed one.
#[cfg(target_os = "linux")]
pub fn older(id: Uuid) -> Option<u32> {
    use std::os::unix::fs::MetadataExt as _;
    // The link leads to the file itself, also when another one has its name by now.
    let file = |process: &Path| process.join("exe").metadata().ok().map(|file| (file.dev(), file.ino()));
    let installed = file(Path::new("/proc/self"))?;
    let entries = std::fs::read_dir("/proc").ok()?.flatten();
    let mut processes = entries.filter_map(|entry| Some((entry.file_name().to_str()?.parse::<u32>().ok()?, entry.path())));
    let (pid, _) = processes.find(|(_, process)| serves(process, id) && file(process).is_some_and(|file| file != installed))?;
    Some(pid)
}

/// Whether a process is the daemon of this box, and neither one that starts it nor an agent's command that names it.
#[cfg(target_os = "linux")]
fn serves(process: &Path, id: Uuid) -> bool {
    let named = std::fs::read_link(process.join("exe")).unwrap_or_default();
    if !named.to_string_lossy().trim_end_matches(" (deleted)").ends_with("/kybernd") {
        return false;
    }
    let line = std::fs::read(process.join("cmdline")).unwrap_or_default();
    let words: Vec<&[u8]> = line.split(|byte| *byte == 0).collect();
    let id = id.to_string();
    words.windows(2).any(|pair| pair[0] == b"--box-id" && pair[1] == id.as_bytes()) && !words.contains(&&b"--box-start"[..])
}

/// Boxes run Linux.
#[cfg(not(target_os = "linux"))]
pub fn older(_: Uuid) -> Option<u32> {
    None
}

/// End a daemon in whose box nothing works. It is asked to, and ended when it doesn't.
#[cfg(target_os = "linux")]
pub async fn stop(pid: u32) -> Result<()> {
    let process = libc::pid_t::try_from(pid)?;
    for (signal, checks) in [(libc::SIGINT, 200), (libc::SIGKILL, 200)] {
        // SAFETY: kill takes no pointers. The process was found by what it runs, right before.
        unsafe { libc::kill(process, signal) };
        for _ in 0..checks {
            if !runs(pid) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    Err(anyhow!("the older box daemon doesn't end"))
}

/// One that ended and that nobody waited for has no program any more.
#[cfg(target_os = "linux")]
fn runs(pid: u32) -> bool {
    std::fs::read_link(format!("/proc/{pid}/exe")).is_ok()
}

#[cfg(not(target_os = "linux"))]
pub async fn stop(_: u32) -> Result<()> {
    Ok(())
}

// ---- at home ----

/// The daemon of a box is another program than the installed one.
#[derive(Debug, Default)]
pub struct Older {
    /// New connections made to have it give way, after which it still ran.
    tries: u32,
    /// Not before this.
    next: Option<DateTime<Utc>>,
}

/// The longest wait between two of these tries.
const LONGEST: chrono::Duration = chrono::Duration::hours(1);

impl BoxHandle {
    /// What the start of the box's daemon said about the one that runs.
    pub fn runs(&self, older: Option<AtWork>) {
        self.renew.store(false, Ordering::SeqCst);
        let mut known = lock(&self.older);
        match older {
            Some(work) => {
                if known.is_none() {
                    tracing::info!(target: "kybern::sandbox", box_id = %self.id, ?work, "a box runs an older Kybern while something works there");
                }
                known.get_or_insert_default();
            }
            None => {
                if known.take().is_some() {
                    tracing::info!(target: "kybern::sandbox", box_id = %self.id, "a box runs the installed Kybern now");
                }
            }
        }
    }
}

impl Sandboxes {
    /// Whether the box's daemon is older than the program in the box.
    pub fn runs_older(&self, box_id: Uuid) -> bool {
        lock(&self.boxes).get(&box_id).is_some_and(|handle| lock(&handle.older).is_some())
    }

    /// Have the keeper look at one box now.
    fn look_at(&self, box_id: Uuid) {
        let _ = self.notes.send(keep::Note::LookAt(box_id));
    }

    /// Nothing works in the box as far as the keeper saw: connect to it again, so that an older daemon gives way.
    pub(super) fn renew(&self, state: &AppState, box_id: Uuid) {
        let Some(handle) = lock(&self.boxes).get(&box_id).cloned() else { return };
        if handle.link().is_none() || self.preparing.is_behind(box_id) || !handle.places().iter().all(|place| rests(state, place)) {
            return;
        }
        let now = self.now();
        if let Some(older) = lock(&handle.older).as_mut().filter(|older| older.next.is_none_or(|next| now >= next)) {
            older.tries += 1;
            // It can see work that this machine doesn't: each new connection is a short break for everyone in the box.
            older.next = Some(now + (chrono::Duration::seconds(30) * 2i32.pow(older.tries.min(10))).min(LONGEST));
            handle.renew.store(true, Ordering::SeqCst);
            handle.nudge.notify_one();
        }
    }
}

/// Whether nothing is on its way into the box for this thread, and it doesn't work.
fn rests(state: &AppState, place: &Place) -> bool {
    match &*place.ready.borrow() {
        Ready::Failed(_) => true,
        Ready::Down => place.updating.load(Ordering::SeqCst),
        Ready::Up(_) => match state.store.thread_get(place.thread_id) {
            Ok(Some(thread)) => {
                let working = matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
                let failed = thread.sandbox.is_some_and(|sandbox| sandbox.stage == SandboxStage::Failed);
                !working && (failed || !place::has_waiting(&state.store, place.thread_id))
            }
            _ => true,
        },
    }
}

/// Whether a thread that failed this way in a box with an older daemon may work with the installed one: a failure in
/// Kybern's own words for "it didn't work", and none that names something a person can do.
pub(super) fn may_be_its_age(problem: &Problem) -> bool {
    [super::not_ready(""), super::unreachable("")].iter().any(|one| one.subject == problem.subject && one.title == problem.title)
}

impl Place {
    /// The box's daemon can't start this thread. It starts once the installed one runs, which the thread says.
    pub(super) fn waits_for_update(&self, state: &AppState) {
        self.show(state, |sandbox| {
            set_stage(sandbox, SandboxStage::Starting);
            (sandbox.step, sandbox.progress) = (Some(SandboxStep::Updating), None);
        });
        self.updating.store(true, Ordering::SeqCst);
        // What worked there may have ended since the connection was made.
        state.sandboxes.look_at(self.box_id);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use kybern_protocol::process::write_executable;

    use super::*;
    use crate::network::testutil::TempDir;

    /// A shell under the name of the daemon stands in for it: it takes any words, and waits for its input to end.
    #[tokio::test]
    async fn the_daemon_of_a_box_is_found_and_ended_after_its_file_was_exchanged() {
        let dir = TempDir::new("renew");
        let program = dir.path().join("kybernd");
        write_executable(&program, std::fs::read("/bin/sh").unwrap()).unwrap();
        let runs_with = |words: &[&str]| {
            let mut command = std::process::Command::new(&program);
            command.args(["-c", "read _", "kybernd"]).args(words).stdin(std::process::Stdio::piped()).spawn().unwrap()
        };
        let (id, other) = (Uuid::new_v4(), Uuid::new_v4());
        let mut starter = runs_with(&["--box-start", "--box-id", &other.to_string()]);
        let mut daemon = runs_with(&["--box-id", &id.to_string(), "--port", "1"]);
        std::fs::remove_file(&program).unwrap();
        assert_eq!((older(id), older(other)), (Some(daemon.id()), None));
        stop(daemon.id()).await.unwrap();
        assert_eq!(older(id), None);
        assert!(!daemon.wait().unwrap().success());
        starter.kill().unwrap();
        starter.wait().unwrap();
    }
}
