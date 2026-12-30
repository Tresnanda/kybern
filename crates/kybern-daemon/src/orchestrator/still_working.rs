//! When a delegated agent is finished.
//!
//! The end of its turn is not enough: an agent often starts something, says "I'll wait for it" and ends its turn. It is
//! finished when its turn ended and nothing is left that will start it again:
//!
//! - a message that waits in its queue;
//! - an agent it delegated work to itself, until that one's result reached it;
//! - background work its harness wakes it for ([`wakes_its_agent`]), and, for a moment after that work ended, the turn
//!   it is about to start.
//!
//! Until then its delegation stays `running`, its parent hears nothing, and the result is the last turn's message.
//! A turn that failed or was interrupted ends the delegation at once: nothing goes on by itself.
//!
//! What never ends must not keep it working forever. A background command counts as a server when every background
//! command of the harness listens on a port and rests, seen twice ([`only_servers`]); the daemon that runs the agent
//! marks its task `left_running`, and nobody waits for it. Anything else is waited for at most [`LONGEST`] after the
//! turn. Then the agent is reported with a line about what still runs, and when it goes on later after all, its
//! delegation runs again and its parent gets the next result too.
//!
//! What the harnesses tell: Claude Code reports its background commands and monitors and starts the agent again when
//! they end; its subagents already hold the turn open. Antigravity's driver holds the turn itself. The others never
//! start an agent again for something it left running, or don't say so, so there the turn's end is the end; what still
//! runs is named in the result. Kybern's own delegated agents wake their parent on every harness.
//!
//! An agent in a sandbox is judged here at home by the same rule, from the events its box sends.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use kybern_protocol::*;

use kybern_drivers::DriverRuntimeTaskUpdate;

use super::delegation::TurnOutcome;
use super::{Orchestrator, RuntimeTaskUpdateKind};
use crate::sandbox::place;
use crate::settle::procs::{self, Proc};

/// How long an agent has to start again after what it waited for ended.
const GRACE: Duration = Duration::from_secs(15);
/// The longest wait for background work after a turn.
const LONGEST: Duration = Duration::from_secs(30 * 60);
/// Between two looks at what background commands do.
const LOOK: Duration = Duration::from_secs(30);
/// A server at rest uses at most this part of one processor between two looks.
const REST_PERCENT: u128 = 10;

/// An agent whose turn ended while something will start it again.
#[derive(Clone)]
pub(super) struct Hold {
    pub(super) turn_id: TurnId,
    pub(super) outcome: TurnOutcome,
    /// For an agent in a sandbox: its work is at home, or can't be brought there.
    pub(super) saved: bool,
    since: Instant,
    /// What it waited for was cut off, so nothing may start it again.
    lost: bool,
    timed: bool,
}

pub(super) struct Holds {
    held: std::sync::Mutex<HashMap<ThreadId, Hold>>,
    /// When background work last ended that the agent has not reacted to yet.
    woken: std::sync::Mutex<HashMap<ThreadId, Instant>>,
    /// Finished agents that may only start again because a server they had left running ended.
    server_ended: std::sync::Mutex<HashSet<ThreadId>>,
    watched: std::sync::Mutex<HashSet<ThreadId>>,
    grace_ms: AtomicU64,
    longest_ms: AtomicU64,
}

impl Default for Holds {
    fn default() -> Self {
        Self {
            held: Default::default(),
            woken: Default::default(),
            server_ended: Default::default(),
            watched: Default::default(),
            grace_ms: AtomicU64::new(GRACE.as_millis() as u64),
            longest_ms: AtomicU64::new(LONGEST.as_millis() as u64),
        }
    }
}

fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// What is left when nothing will start the agent again.
#[derive(Default)]
pub(super) struct Finished {
    /// What still runs, for its parent.
    pub(super) note: Option<String>,
    /// What it waited for was cut off.
    pub(super) lost: bool,
}

/// Harnesses that start their agent again when background work of its ends, and report that work.
fn wakes_its_agent(thread: &Thread) -> bool {
    match thread.provider.kind {
        ProviderKind::ClaudeCode => true,
        ProviderKind::Cursor => !super::runs_on_cursor_sdk(thread),
        _ => false,
    }
}

/// Whether the turn ended as the agent wanted it to.
pub(super) fn ended_well(outcome: &TurnOutcome) -> bool {
    matches!(outcome, TurnOutcome::Completed { stop_reason: StopReason::Completed | StopReason::MaxTurns, .. })
}

fn is_results(message: &UserMessage) -> bool {
    matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }])
}

fn names(tasks: &[RuntimeTask]) -> String {
    let mut names: Vec<String> =
        tasks.iter().take(3).map(|task| format!("\"{}\"", super::child_questions::clip(&task.title, 80))).collect();
    if tasks.len() > 3 {
        names.push(format!("{} more", tasks.len() - 3));
    }
    names.join(", ")
}

impl Orchestrator {
    #[cfg(test)]
    pub(crate) fn set_hold_times(&self, grace: Duration, longest: Duration) {
        self.inner.delegation.holds.grace_ms.store(grace.as_millis() as u64, Ordering::Relaxed);
        self.inner.delegation.holds.longest_ms.store(longest.as_millis() as u64, Ordering::Relaxed);
    }

    #[cfg(test)]
    pub(crate) fn is_held(&self, thread_id: ThreadId) -> bool {
        lock(&self.inner.delegation.holds.held).contains_key(&thread_id)
    }

    /// Whether `child`, whose turn `turn_id` just ended, is finished. `None`: it is not, and [`Self::delegation_look`]
    /// asks again when something it waits for changes.
    pub(super) async fn finished_working(
        &self,
        child: &Thread,
        turn_id: TurnId,
        outcome: &TurnOutcome,
        saved: bool,
    ) -> Result<Option<Finished>> {
        let holds = &self.inner.delegation.holds;
        if matches!(outcome, TurnOutcome::Failed(_)) {
            lock(&holds.held).remove(&child.id);
            return Ok(Some(Finished::default()));
        }
        // Held before anything is read, so that no change after the reading is missed.
        let hold = {
            let mut held = lock(&holds.held);
            let hold = held.entry(child.id).and_modify(|hold| hold.saved |= saved).or_insert_with(|| Hold {
                turn_id,
                outcome: outcome.clone(),
                saved,
                since: Instant::now(),
                lost: false,
                timed: false,
            });
            hold.clone()
        };
        if self.message_waits(child)? || (ended_well(outcome) && self.waits_for_own_agents(child.id)?) {
            return Ok(None);
        }
        let tasks = self.running_tasks(child).await?;
        let wakes = wakes_its_agent(child);
        let (left, waited): (Vec<_>, Vec<_>) = tasks.into_iter().partition(|task| !wakes || task.left_running);
        if ended_well(outcome) {
            if !waited.is_empty() {
                let longest = Duration::from_millis(holds.longest_ms.load(Ordering::Relaxed));
                if let Some(rest) = longest.checked_sub(hold.since.elapsed()).filter(|rest| !rest.is_zero()) {
                    let timed = lock(&holds.held).get_mut(&child.id).is_some_and(|hold| std::mem::replace(&mut hold.timed, true));
                    if !timed {
                        self.look_after(child.id, rest);
                    }
                    return Ok(None);
                }
            } else if let Some(ended) = lock(&holds.woken).get(&child.id).copied() {
                let grace = Duration::from_millis(holds.grace_ms.load(Ordering::Relaxed));
                if let Some(rest) = grace.checked_sub(ended.elapsed()).filter(|rest| !rest.is_zero()) {
                    self.look_after(child.id, rest);
                    return Ok(None);
                }
            }
        }
        lock(&holds.held).remove(&child.id);
        lock(&holds.woken).remove(&child.id);
        let note = if !waited.is_empty() {
            Some(format!(
                "[Kybern: this may not be the end. Still running in the background: {}. If the agent goes on when that ends, you get its next result too.]",
                names(&waited)
            ))
        } else if left.is_empty() {
            None
        } else if wakes {
            Some(format!("[Kybern: left running in the background: {}.]", names(&left)))
        } else {
            Some(format!(
                "[Kybern: still running in the background: {}. The agent isn't told when that ends. Send it a message to have it look.]",
                names(&left)
            ))
        };
        Ok(Some(Finished { note, lost: hold.lost && waited.is_empty() }))
    }

    /// Whether a message waits that will start the thread's next turn.
    fn message_waits(&self, thread: &Thread) -> Result<bool> {
        // A message leaves the queue and starts its turn in one step under this lock.
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let store = &self.inner.store;
        if thread.sandbox.is_some() {
            return Ok(place::has_waiting(store, thread.id));
        }
        // One that a sandbox had taken, which the thread has left, is given to nobody.
        let mut queued = store.queue_list(Some(thread.id))?.into_iter();
        Ok(queued.any(|message| !matches!(place::given(store, message.id), Ok(place::Given::Theirs))))
    }

    /// Whether an agent that `thread_id` delegated work to still runs, or its result is on the way.
    fn waits_for_own_agents(&self, thread_id: ThreadId) -> Result<bool> {
        let here = self.inner.store.delegation_children(thread_id)?.into_iter().any(|child| {
            child.delegation.as_ref().is_some_and(|info| match info.status {
                DelegationStatus::Running => child.status != ThreadStatus::Archived,
                _ => !info.parent_notified,
            })
        });
        Ok(here
            || self
                .inner
                .store
                .remote_children_of(thread_id)?
                .iter()
                .any(|child| !child.state.is_terminal() || !child.info.parent_notified))
    }

    /// The thread's background work. The session knows it here; a box tells it in events.
    async fn running_tasks(&self, thread: &Thread) -> Result<Vec<RuntimeTask>> {
        let mut tasks: Vec<RuntimeTask> = if thread.sandbox.is_some() {
            self.inner.store.runtime_tasks_for_thread(thread.id)?
        } else {
            let live = self.inner.sessions.lock().await.get(&thread.id).cloned();
            match live {
                Some(live) => live.tasks.lock().await.values().cloned().collect(),
                None => Vec::new(),
            }
        };
        tasks.retain(|task| task.status.is_active());
        tasks.sort_by_key(|task| task.started_at);
        Ok(tasks)
    }

    /// What a running agent whose turn ended waits for, by name.
    pub(super) fn waits_for(&self, thread: &Thread) -> Vec<String> {
        if !lock(&self.inner.delegation.holds.held).contains_key(&thread.id) {
            return Vec::new();
        }
        let store = &self.inner.store;
        let tasks = store.runtime_tasks_for_thread(thread.id).unwrap_or_default().into_iter();
        let tasks = tasks.filter(|task| task.status.is_active() && !task.left_running).map(|task| task.title);
        let agents = store.delegation_children(thread.id).unwrap_or_default().into_iter();
        let agents = agents
            .filter(|child| child.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running))
            .map(|child| child.title);
        let remote = store.remote_children_of(thread.id).unwrap_or_default().into_iter();
        let remote = remote.filter(|child| !child.state.is_terminal()).map(|child| child.title);
        tasks.chain(agents).chain(remote).map(|title| super::child_questions::clip(&title, 80)).take(10).collect()
    }

    /// Whether a child whose last turn ended before a restart still waits for its own agents or for a message. Its own
    /// background work ended with the daemon.
    pub(super) fn goes_on_after_restart(&self, child: &Thread, turn_id: TurnId, outcome: &TurnOutcome) -> Result<bool> {
        if !self.message_waits(child)? && !self.waits_for_own_agents(child.id)? {
            return Ok(false);
        }
        let hold = Hold { turn_id, outcome: outcome.clone(), saved: true, since: Instant::now(), lost: false, timed: false };
        lock(&self.inner.delegation.holds.held).insert(child.id, hold);
        Ok(true)
    }

    fn look_after(&self, thread_id: ThreadId, wait: Duration) {
        let this = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            this.delegation_look(thread_id);
        });
    }

    /// Something changed that a held agent may have waited for: decide again. Cheap for every other thread.
    pub(super) fn delegation_look(&self, thread_id: ThreadId) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let Some(hold) = lock(&self.inner.delegation.holds.held).get(&thread_id).cloned() else { return };
        let this = self.clone();
        runtime.spawn(async move {
            if let Err(error) = this.delegation_settle_held(thread_id, hold).await {
                tracing::warn!(%thread_id, error = format!("{error:#}"), "could not look whether a delegated agent is finished");
            }
        });
    }

    /// The agent is not held any more: it works again, or its delegation ended.
    pub(super) fn delegation_unhold(&self, thread_id: ThreadId) {
        lock(&self.inner.delegation.holds.held).remove(&thread_id);
        lock(&self.inner.delegation.holds.woken).remove(&thread_id);
    }

    /// Follow what a held agent waits for. Called for every stored event.
    pub(super) fn track_hold(&self, event: &ThreadEvent) {
        let holds = &self.inner.delegation.holds;
        let thread_id = event.thread_id;
        match &event.payload {
            EventPayload::TurnStarted { .. } | EventPayload::TurnResumed => self.delegation_unhold(thread_id),
            EventPayload::MessageRemoved { .. } => self.delegation_look(thread_id),
            EventPayload::RuntimeTaskUpdated { task } if task.left_running => self.delegation_look(thread_id),
            EventPayload::RuntimeTaskCompleted { task } if task.kind != RuntimeTaskKind::Agent => {
                let delegated = self.inner.store.thread_get(thread_id).ok().flatten().and_then(|thread| thread.delegation);
                let Some(info) = delegated else { return };
                if info.status != DelegationStatus::Running {
                    let mut servers = lock(&holds.server_ended);
                    if task.left_running {
                        servers.insert(thread_id)
                    } else {
                        servers.remove(&thread_id)
                    };
                    return;
                }
                if !task.left_running {
                    lock(&holds.woken).insert(thread_id, Instant::now());
                }
                if task.status == RuntimeTaskStatus::Interrupted
                    && let Some(hold) = lock(&holds.held).get_mut(&thread_id)
                {
                    hold.lost = true;
                }
                self.delegation_look(thread_id);
            }
            _ => {}
        }
    }

    /// The agent went on by itself after its delegation counted as finished: it runs again. A result its parent has not
    /// been handed yet is taken back, since a later one follows.
    pub(super) fn delegation_resumed(&self, thread_id: ThreadId) {
        if lock(&self.inner.delegation.holds.server_ended).remove(&thread_id) {
            return;
        }
        if let Err(error) = self.delegation_reopen_resumed(thread_id) {
            tracing::warn!(%thread_id, %error, "could not note that a delegated agent goes on");
        }
    }

    // ---- a turn that ends while a message waits ----

    /// Whether the turn after the one that just ended answers another message, so that what the agent said is a result of
    /// its own. Not so when it was still waiting for something: then it had only said that it waits.
    pub(super) async fn ended_before_a_message(&self, child: &Thread, outcome: &TurnOutcome) -> Result<bool> {
        if !ended_well(outcome) || self.waits_for_own_agents(child.id)? {
            return Ok(false);
        }
        let next = {
            let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
            let kinds = ["turn_started", "turn_resumed", "turn_completed", "turn_failed"];
            match self.inner.store.latest_event_of_kinds(child.id, &kinds)?.map(|event| event.payload) {
                Some(EventPayload::TurnStarted { message, .. }) => Some(message),
                // It goes on with the same turn.
                Some(EventPayload::TurnResumed) => None,
                _ => self.inner.store.queue_list(Some(child.id))?.into_iter().next().map(|queued| queued.message),
            }
        };
        if !next.is_some_and(|message| !is_results(&message)) {
            return Ok(false);
        }
        let waits = wakes_its_agent(child) && self.running_tasks(child).await?.iter().any(|task| !task.left_running);
        Ok(!waits)
    }

    // ---- servers ----

    /// Look every now and then whether the background commands of a thread that ended its turn only serve others.
    pub(super) fn watch_for_servers(&self, thread: &Thread) {
        let thread_id = thread.id;
        if !procs::SUPPORTED || !wakes_its_agent(thread) || thread.sandbox.is_some() {
            return;
        }
        if !lock(&self.inner.delegation.holds.watched).insert(thread_id) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let mut before: Option<(Instant, Shells)> = None;
            while !this.awaited_processes(thread_id).await.is_empty() {
                tokio::time::sleep(LOOK).await;
                let Some(now) = this.look_at_shells(thread_id).await else { break };
                let at = Instant::now();
                if before.as_ref().is_some_and(|(then, shells)| only_servers(shells, &now, at - *then)) {
                    this.leave_processes_running(thread_id).await;
                    break;
                }
                before = Some((at, now));
            }
            lock(&this.inner.delegation.holds.watched).remove(&thread_id);
        });
    }

    /// The background commands an idle thread's agent would be woken for.
    async fn awaited_processes(&self, thread_id: ThreadId) -> Vec<String> {
        let idle = |thread: &Thread| thread.status == ThreadStatus::Idle;
        let Some(thread) = self.inner.store.thread_get(thread_id).ok().flatten().filter(idle) else { return Vec::new() };
        let tasks = self.running_tasks(&thread).await.unwrap_or_default().into_iter();
        tasks.filter(|task| task.kind == RuntimeTaskKind::Process && !task.left_running).map(|task| task.id).collect()
    }

    async fn look_at_shells(&self, thread_id: ThreadId) -> Option<Shells> {
        let harness: HashSet<u32> = self.harness_pids(thread_id).await.into_iter().collect();
        let listening: HashSet<u32> = crate::previews::discovery::listening_ports().await?.into_keys().collect();
        tokio::task::spawn_blocking(move || {
            let table = procs::snapshot()?;
            let pids: Vec<u32> = table.iter().map(|proc| proc.pid).collect();
            Some(shells(&table, &harness, &listening, &procs::cpu_time(&pids)?))
        })
        .await
        .ok()?
    }

    /// The background commands of this thread only serve others: nobody waits for them any more.
    pub(crate) async fn leave_processes_running(&self, thread_id: ThreadId) {
        let ids = self.awaited_processes(thread_id).await;
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else { return };
        for id in ids {
            if let Some(task) = live.tasks.lock().await.get_mut(&id) {
                task.left_running = true;
            }
            let update = DriverRuntimeTaskUpdate { status: None, ..DriverRuntimeTaskUpdate::status(id, RuntimeTaskStatus::Running) };
            if let Err(error) = self.apply_runtime_task_update(thread_id, &live, update, RuntimeTaskUpdateKind::Progress).await {
                tracing::debug!(%thread_id, %error, "could not note that a server was left running");
            }
        }
    }
}

// ---- what background commands do ----

/// A harness's background commands by the pid and start of their shell: whether something below it listens, and the
/// processor time used so far.
type Shells = BTreeMap<(u32, u64), (bool, Duration)>;

/// The background commands below `harness`: each runs in a process group of its own, while the MCP servers and helpers
/// of a harness stay in the harness's group.
fn shells(table: &[Proc], harness: &HashSet<u32>, listening: &HashSet<u32>, cpu: &HashMap<u32, Duration>) -> Shells {
    let by_pid: HashMap<u32, &Proc> = table.iter().map(|proc| (proc.pid, proc)).collect();
    let groups: HashSet<u32> = harness.iter().filter_map(|pid| by_pid.get(pid)).map(|proc| proc.pgid).collect();
    let mut found = Shells::new();
    for proc in table {
        // Up to the outermost ancestor outside the harness's group; it is a shell if the harness is above it.
        let (mut top, mut next) = (proc, proc.ppid);
        if groups.contains(&proc.pgid) {
            continue;
        }
        for _ in 0..64 {
            match by_pid.get(&next) {
                Some(above) if groups.contains(&above.pgid) => {
                    let shell = found.entry((top.pid, top.start)).or_default();
                    shell.0 |= listening.contains(&proc.pid);
                    shell.1 += cpu.get(&proc.pid).copied().unwrap_or_default();
                    break;
                }
                Some(above) if above.pid != top.pid => (top, next) = (above, above.ppid),
                _ => break,
            }
        }
    }
    found
}

/// Whether all background commands listened and rested between two looks `apart`. One that works beside a server (tests
/// against a dev server) will end and wake the agent, and one command that does both uses the processor.
fn only_servers(before: &Shells, now: &Shells, apart: Duration) -> bool {
    !now.is_empty()
        && now.iter().all(|(shell, (listens, used))| {
            *listens
                && before.get(shell).is_some_and(|(listened, then)| {
                    *listened && used.saturating_sub(*then).as_millis() * 100 <= apart.as_millis() * REST_PERCENT
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, pgid: u32) -> Proc {
        let (name, command, cwd, marker) = (String::new(), None, None, None);
        Proc { pid, ppid, pgid, start: 1, name, command, cwd, marker, environ_read: true }
    }

    /// Claude Code (10) with an MCP server (11) that listens too, and the background shells the caller adds.
    fn seen(extra: &[Proc], listening: &[u32], used: &[(u32, u64)]) -> Shells {
        let mut table = vec![proc(1, 0, 1), proc(10, 1, 10), proc(11, 10, 10)];
        table.extend_from_slice(extra);
        let cpu = used.iter().map(|(pid, ms)| (*pid, Duration::from_millis(*ms))).collect();
        let listening = listening.iter().copied().chain([11]).collect();
        shells(&table, &HashSet::from([10]), &listening, &cpu)
    }

    #[test]
    fn a_server_at_rest_is_told_from_work_that_ends() {
        let apart = Duration::from_secs(30);
        let dev = [proc(20, 10, 20), proc(21, 20, 20)];
        let first = seen(&dev, &[21], &[(20, 5), (21, 900)]);
        assert_eq!(first.len(), 1, "the MCP server is no background command");
        assert!(only_servers(&first, &seen(&dev, &[21], &[(20, 5), (21, 1_500)]), apart));
        assert!(!only_servers(&first, &seen(&dev, &[21], &[(20, 5), (21, 9_000)]), apart), "it works");
        assert!(!only_servers(&first, &seen(&dev, &[], &[(21, 900)]), apart), "it listens no more");
        assert!(!only_servers(&seen(&dev, &[], &[]), &first, apart), "it only just listens");

        let tests = [dev[0].clone(), dev[1].clone(), proc(30, 10, 30)];
        let both = seen(&tests, &[21], &[]);
        assert_eq!(both.len(), 2);
        assert!(!only_servers(&both, &both, apart), "a command beside it will end");
        assert!(!only_servers(&seen(&[], &[], &[]), &seen(&[], &[], &[]), apart), "nothing runs that could be a server");
    }

    #[test]
    fn a_shell_below_a_wrapper_or_with_groups_of_its_own_counts_once() {
        // The harness's launcher (10) runs the harness (12); the shell (20) has a child in a group of its own (21).
        let table = [proc(12, 10, 10), proc(20, 12, 20), proc(21, 20, 21), proc(40, 1, 40)];
        let found = seen(&table, &[21, 40], &[]);
        assert_eq!(found.into_iter().collect::<Vec<_>>(), vec![((20, 1), (true, Duration::ZERO))]);
    }
}
