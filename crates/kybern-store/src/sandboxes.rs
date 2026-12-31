//! Sandbox rows: connected services, per-project choices, prepared boxes, the boxes, the threads in each box, and how
//! long each box ran. `docs/design/sandboxes.md` says who writes which table.
//!
//! Rows are read whole and changed through `*_update` closures that run in one transaction, so two writers never
//! overwrite each other's columns. The closures can't change a row's key, and `last_box_event` moves only together
//! with the event it counts.

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use kybern_protocol::{EventPayload, EventSeq, Problem, ProjectId, SandboxBoxState, Thread, ThreadEvent, ThreadId, ThreadSandbox, TurnId};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    Store, THREAD_SELECT, TurnUsageRow, append_event_at, enum_from_column, other, parse_time, parse_uuid, resolve_approval, row_to_thread,
    write_approval, write_checkpoint, write_thread, write_usage,
};

/// A connected sandbox service. Its API key is in the secret store, never here.
#[derive(Debug, Clone, PartialEq)]
pub struct SandboxServiceRow {
    pub service: String,
    /// What the last check said about the account: its name, plan, credit.
    pub account: Option<Value>,
    /// Why the last check failed.
    pub problem: Option<Problem>,
    pub connected_at: DateTime<Utc>,
    pub checked_at: Option<DateTime<Utc>>,
    pub data: Value,
}

/// What the user chose for one project at one service (`service` is empty for every service).
#[derive(Debug, Clone, PartialEq)]
pub struct SandboxProjectRow {
    pub project_id: ProjectId,
    pub service: String,
    /// The approved setup steps.
    pub setup: Option<Value>,
    /// The env files that may be copied there, by path inside the project.
    pub env_files: Option<Vec<String>>,
    /// Whether agents may create boxes. `None`: not chosen.
    pub agents_allowed: Option<bool>,
    pub updated_at: DateTime<Utc>,
    pub data: Value,
}

impl SandboxProjectRow {
    pub fn new(project_id: ProjectId, service: impl Into<String>, now: DateTime<Utc>) -> Self {
        Self { project_id, service: service.into(), setup: None, env_files: None, agents_allowed: None, updated_at: now, data: json!({}) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreparedState {
    Building,
    /// Threads may start from a copy of it.
    Ready,
    /// Too old or its setup changed: it is used until its replacement is ready.
    Stale,
    Failed,
}

/// A sleeping box set up for one project, copied for each new thread. It never holds logins, env files or an identity.
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedBoxRow {
    pub id: Uuid,
    pub service: String,
    pub project_id: ProjectId,
    /// The service's own id, once it answered.
    pub service_box_id: Option<String>,
    pub name: String,
    pub state: PreparedState,
    pub setup_hash: Option<String>,
    pub daemon_version: Option<String>,
    pub problem: Option<Problem>,
    pub created_at: DateTime<Utc>,
    pub built_at: Option<DateTime<Utc>>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub data: Value,
}

/// A box, for the threads of one project ([`BoxThreadRow`]).
#[derive(Debug, Clone, PartialEq)]
pub struct SandboxBoxRow {
    /// Kybern's id, chosen before the box is asked for; the box carries it as a label.
    pub id: Uuid,
    pub service: String,
    pub project_id: ProjectId,
    /// The prepared box it was copied from.
    pub prepared_id: Option<Uuid>,
    /// The service's own id, once it answered.
    pub service_box_id: Option<String>,
    pub name: String,
    pub state: SandboxBoxState,
    /// The identity the box daemon made on its first start. Another one on the same row is refused.
    pub identity: Option<String>,
    pub size: Option<String>,
    /// An agent asked for it, so it counts towards the limit on those.
    pub agent_created: bool,
    pub created_at: DateTime<Utc>,
    /// When one of its threads last needed it: idle sleep and deletion after unused days count from here.
    pub used_at: DateTime<Utc>,
    /// Until when the service was asked to keep it awake.
    pub awake_until: Option<DateTime<Utc>>,
    /// Its work is being saved before it is deleted. No thread may join it any more.
    pub closing_at: Option<DateTime<Utc>>,
    /// Setting it takes every thread out of the box.
    pub deleted_at: Option<DateTime<Utc>>,
    pub data: Value,
}

impl SandboxBoxRow {
    pub fn new(service: impl Into<String>, project_id: ProjectId, name: impl Into<String>, now: DateTime<Utc>) -> Self {
        Self {
            id: Uuid::now_v7(),
            service: service.into(),
            project_id,
            prepared_id: None,
            service_box_id: None,
            name: name.into(),
            state: SandboxBoxState::Starting,
            identity: None,
            size: None,
            agent_created: false,
            created_at: now,
            used_at: now,
            awake_until: None,
            closing_at: None,
            deleted_at: None,
            data: json!({}),
        }
    }
}

/// A thread's place in a box, which it has now or had once.
#[derive(Debug, Clone, PartialEq)]
pub struct BoxThreadRow {
    pub box_id: Uuid,
    pub thread_id: ThreadId,
    /// The thread's own folder in the box. It stays the same in every box the thread gets, because agents look up
    /// conversations by folder.
    pub checkout_path: String,
    /// The branch the thread works on there.
    pub branch: Option<String>,
    /// The box daemon's sequence of the last event stored in the home thread.
    pub last_box_event: EventSeq,
    pub joined_at: DateTime<Utc>,
    pub left_at: Option<DateTime<Utc>>,
    pub saved_at: Option<DateTime<Utc>>,
    /// What was saved at `saved_at`: refs, files, the agent's conversation.
    pub saved: Option<Value>,
    pub data: Value,
}

impl BoxThreadRow {
    pub fn new(box_id: Uuid, thread_id: ThreadId, checkout_path: impl Into<String>, branch: Option<String>, now: DateTime<Utc>) -> Self {
        Self {
            box_id,
            thread_id,
            checkout_path: checkout_path.into(),
            branch,
            last_box_event: 0,
            joined_at: now,
            left_at: None,
            saved_at: None,
            saved: None,
            data: json!({}),
        }
    }
}

/// Why a thread may not join a box.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JoinRefusal {
    /// The box is being deleted, was deleted, or never was.
    Going,
    OtherProject,
    /// The thread is in another box.
    ElsewhereAlready,
    /// The folder is another thread's.
    FolderTaken,
}

/// One stretch of time a box was awake.
#[derive(Debug, Clone, PartialEq)]
pub struct RunningRow {
    pub box_id: Uuid,
    pub service: String,
    pub project_id: ProjectId,
    pub size: Option<String>,
    /// The service's price then, in millionths of `currency` per hour. `None`: unknown.
    pub price_micros_per_hour: Option<i64>,
    pub currency: Option<String>,
    pub started_at: DateTime<Utc>,
    /// When it was last known to be awake.
    pub seen_at: DateTime<Utc>,
    /// `None` while it still runs, as far as anyone knows.
    pub ended_at: Option<DateTime<Utc>>,
    /// It ran for longer than this says: nobody saw when it began or ended.
    pub at_least: bool,
}

/// A stretch of running time whose price is still missing.
#[derive(Debug, Clone, PartialEq)]
pub struct UnpricedRow {
    pub id: i64,
    pub box_id: Uuid,
    pub service: String,
    pub size: Option<String>,
}

/// One box event for the home thread, checked and ready to store.
#[derive(Debug, Clone)]
pub struct BoxEventWrite {
    pub box_id: Uuid,
    /// The thread the event is for. It must be in the box.
    pub thread_id: ThreadId,
    /// The box daemon's own sequence of the event.
    pub box_seq: EventSeq,
    pub turn_id: Option<TurnId>,
    pub at: DateTime<Utc>,
    /// `None`: the event is not kept, only the position moves past it.
    pub payload: Option<EventPayload>,
    /// The thread row as it is with this event, its sandbox record included. Written in the same transaction.
    pub thread: Option<Thread>,
    /// The turn's usage, when the event ends one.
    pub usage: Option<TurnUsageRow>,
}

#[derive(Debug, Clone)]
pub enum BoxEventOutcome {
    Stored(Box<ThreadEvent>),
    /// Already stored before, or there was nothing to store.
    Skipped,
    /// Its thread isn't in the box, or it names an id that belongs to another thread. The position moved past it.
    Refused(&'static str),
}

const SERVICE_SELECT: &str = "SELECT service, account, problem, connected_at, checked_at, data FROM sandbox_services";
const PROJECT_SELECT: &str = "SELECT project_id, service, setup, env_files, agents_allowed, updated_at, data FROM sandbox_projects";
const PREPARED_SELECT: &str = "SELECT id, service, project_id, service_box_id, name, state, setup_hash, daemon_version, problem,
    created_at, built_at, deleted_at, data FROM sandbox_prepared";
const BOX_SELECT: &str = "SELECT id, service, project_id, prepared_id, service_box_id, name, state, identity, size,
    agent_created, created_at, used_at, awake_until, closing_at, deleted_at, data FROM sandbox_boxes";
const BOX_THREAD_SELECT: &str = "SELECT box_id, thread_id, checkout_path, branch, last_box_event, joined_at, left_at, saved_at, saved, data
    FROM sandbox_box_threads";
const RUNNING_SELECT: &str =
    "SELECT box_id, service, project_id, size, price_micros_per_hour, currency, started_at, ended_at, seen_at, at_least
    FROM sandbox_running";

/// Whether an agent works, or waits for its user in a turn, in the database of another daemon that runs, of any age. Nothing
/// is written there.
pub fn agent_at_work(database: &std::path::Path) -> Result<bool> {
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let database = Connection::open_with_flags(database, flags).context("open the daemon's database")?;
    database.busy_timeout(std::time::Duration::from_secs(5))?;
    // An agent's own agents are jobs of its thread.
    let working = "SELECT EXISTS (SELECT 1 FROM threads WHERE status IN ('running', 'awaiting-approval') AND subagent IS NULL)";
    Ok(database.query_row(working, [], |row| row.get(0))?)
}

impl Store {
    /// Set or clear a thread's sandbox record (`threads.sandbox`). Returns the thread as it is afterwards, or `None`
    /// when there is no such thread. Nothing else writes the column.
    pub fn thread_set_sandbox(&self, id: ThreadId, sandbox: Option<&ThreadSandbox>) -> Result<Option<Thread>> {
        self.with(|c| {
            let json = sandbox.map(serde_json::to_string).transpose()?;
            c.execute("UPDATE threads SET sandbox = ?2 WHERE id = ?1", params![id.to_string(), json])?;
            Ok(c.query_row(&format!("{THREAD_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread).optional()?)
        })
    }

    // ---- services ----

    pub fn sandbox_services(&self) -> Result<Vec<SandboxServiceRow>> {
        self.with(|c| all(c, &format!("{SERVICE_SELECT} ORDER BY connected_at, service"), [], service_row))
    }

    pub fn sandbox_service(&self, service: &str) -> Result<Option<SandboxServiceRow>> {
        self.with(|c| Ok(c.query_row(&format!("{SERVICE_SELECT} WHERE service = ?1"), [service], service_row).optional()?))
    }

    /// Save a connected service, in place of what was known about it.
    pub fn sandbox_service_put(&self, row: &SandboxServiceRow) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT OR REPLACE INTO sandbox_services(service, account, problem, connected_at, checked_at, data)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    row.service,
                    json(&row.account)?,
                    json(&row.problem)?,
                    time(row.connected_at),
                    opt_time(row.checked_at),
                    row.data.to_string()
                ],
            )?;
            Ok(())
        })
    }

    pub fn sandbox_service_remove(&self, service: &str) -> Result<bool> {
        self.with(|c| Ok(c.execute("DELETE FROM sandbox_services WHERE service = ?1", [service])? > 0))
    }

    // ---- per-project choices ----

    pub fn sandbox_project(&self, project_id: ProjectId, service: &str) -> Result<Option<SandboxProjectRow>> {
        self.with(|c| {
            Ok(c.query_row(
                &format!("{PROJECT_SELECT} WHERE project_id = ?1 AND service = ?2"),
                params![project_id.to_string(), service],
                project_row,
            )
            .optional()?)
        })
    }

    /// Everything chosen for one project, at each service.
    pub fn sandbox_project_rows(&self, project_id: ProjectId) -> Result<Vec<SandboxProjectRow>> {
        self.with(|c| {
            let mut statement = c.prepare(&format!("{PROJECT_SELECT} WHERE project_id = ?1 ORDER BY service"))?;
            let rows = statement.query_map([project_id.to_string()], project_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Change one project's choices, starting from none.
    pub fn sandbox_project_update(
        &self,
        project_id: ProjectId,
        service: &str,
        now: DateTime<Utc>,
        change: impl FnOnce(&mut SandboxProjectRow),
    ) -> Result<SandboxProjectRow> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut row = tx
                .query_row(
                    &format!("{PROJECT_SELECT} WHERE project_id = ?1 AND service = ?2"),
                    params![project_id.to_string(), service],
                    project_row,
                )
                .optional()?
                .unwrap_or_else(|| SandboxProjectRow::new(project_id, service, now));
            change(&mut row);
            (row.project_id, row.service, row.updated_at) = (project_id, service.to_string(), now);
            tx.execute(
                "INSERT OR REPLACE INTO sandbox_projects(project_id, service, setup, env_files, agents_allowed, updated_at, data)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    project_id.to_string(),
                    service,
                    json(&row.setup)?,
                    json(&row.env_files)?,
                    row.agents_allowed,
                    time(now),
                    row.data.to_string()
                ],
            )?;
            tx.commit()?;
            Ok(row)
        })
    }

    // ---- prepared boxes ----

    /// The prepared boxes that still exist, newest first; of one project and service when given.
    pub fn sandbox_prepared(&self, of: Option<(ProjectId, &str)>) -> Result<Vec<PreparedBoxRow>> {
        let (project, service) = of.map_or((None, None), |(project, service)| (Some(project.to_string()), Some(service)));
        self.with(|c| {
            all(
                c,
                &format!(
                    "{PREPARED_SELECT} WHERE deleted_at IS NULL AND (?1 IS NULL OR (project_id = ?1 AND service = ?2))
                     ORDER BY created_at DESC, id DESC"
                ),
                params![project, service],
                prepared_row,
            )
        })
    }

    /// One prepared box, also when it was deleted.
    pub fn sandbox_prepared_by_id(&self, id: Uuid) -> Result<Option<PreparedBoxRow>> {
        self.with(|c| Ok(c.query_row(&format!("{PREPARED_SELECT} WHERE id = ?1"), [id.to_string()], prepared_row).optional()?))
    }

    pub fn sandbox_prepared_insert(&self, row: &PreparedBoxRow) -> Result<()> {
        self.with(|c| write_prepared(c, row))
    }

    pub fn sandbox_prepared_update(&self, id: Uuid, change: impl FnOnce(&mut PreparedBoxRow)) -> Result<PreparedBoxRow> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut row = tx
                .query_row(&format!("{PREPARED_SELECT} WHERE id = ?1"), [id.to_string()], prepared_row)
                .optional()?
                .context("no such prepared box")?;
            change(&mut row);
            row.id = id;
            write_prepared(&tx, &row)?;
            tx.commit()?;
            Ok(row)
        })
    }

    // ---- boxes ----

    /// Every service this store ever asked for a box.
    pub fn sandbox_services_used(&self) -> Result<Vec<String>> {
        self.with(|c| {
            all(c, "SELECT service FROM sandbox_boxes UNION SELECT service FROM sandbox_prepared ORDER BY service", [], |r| r.get(0))
        })
    }

    /// Every box that isn't deleted, oldest first.
    pub fn sandbox_boxes(&self) -> Result<Vec<SandboxBoxRow>> {
        self.with(|c| all(c, &format!("{BOX_SELECT} WHERE deleted_at IS NULL ORDER BY created_at, id"), [], box_row))
    }

    pub fn sandbox_box(&self, id: Uuid) -> Result<Option<SandboxBoxRow>> {
        self.with(|c| box_by_id(c, id))
    }

    /// Record a box and the thread it is made for before the service is asked for it, so a crash never leaves an
    /// unknown one.
    pub fn sandbox_box_insert(&self, row: &SandboxBoxRow, first: &BoxThreadRow) -> Result<()> {
        ensure!(first.box_id == row.id, "the thread is for another box");
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            write_box(&tx, row)?;
            if let Some(refusal) = join(&tx, first)? {
                anyhow::bail!("the thread can't use the new box: {refusal:?}");
            }
            Ok(tx.commit()?)
        })
    }

    /// Write a new box that no thread is in yet.
    pub fn sandbox_box_insert_alone(&self, row: &SandboxBoxRow) -> Result<()> {
        self.with(|c| write_box(c, row))
    }

    /// Whether a thread is or ever was in the box.
    pub fn sandbox_box_was_used(&self, id: Uuid) -> Result<bool> {
        self.with(|c| {
            let used = "SELECT EXISTS (SELECT 1 FROM sandbox_box_threads WHERE box_id = ?1)";
            Ok(c.query_row(used, [id.to_string()], |r| r.get(0))?)
        })
    }

    /// Change a box. Deleting it takes every thread out of it in the same transaction.
    pub fn sandbox_box_update(&self, id: Uuid, change: impl FnOnce(&mut SandboxBoxRow)) -> Result<SandboxBoxRow> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let before = box_by_id(&tx, id)?.context("no such box")?;
            let mut row = before.clone();
            change(&mut row);
            (row.id, row.project_id) = (id, before.project_id);
            write_box(&tx, &row)?;
            if let Some(at) = row.deleted_at {
                tx.execute(
                    "UPDATE sandbox_box_threads SET left_at = ?2 WHERE box_id = ?1 AND left_at IS NULL",
                    params![id.to_string(), time(at)],
                )?;
            }
            tx.commit()?;
            Ok(row)
        })
    }

    // ---- the threads of a box ----

    /// Put a thread into an existing box. One that was in this box before gets its position back, so nothing the box
    /// still remembers is stored twice.
    pub fn sandbox_box_join(&self, row: &BoxThreadRow) -> Result<Result<(), JoinRefusal>> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            if let Some(refusal) = join(&tx, row)? {
                return Ok(Err(refusal));
            }
            tx.commit()?;
            Ok(Ok(()))
        })
    }

    /// Take a thread out of its box. Returns whether it was in it.
    pub fn sandbox_box_leave(&self, box_id: Uuid, thread_id: ThreadId, now: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE sandbox_box_threads SET left_at = ?3 WHERE box_id = ?1 AND thread_id = ?2 AND left_at IS NULL",
                params![box_id.to_string(), thread_id.to_string(), time(now)],
            )? > 0)
        })
    }

    /// The threads in a box now, in the order they joined.
    pub fn sandbox_box_threads(&self, box_id: Uuid) -> Result<Vec<BoxThreadRow>> {
        self.with(|c| {
            all(
                c,
                &format!("{BOX_THREAD_SELECT} WHERE box_id = ?1 AND left_at IS NULL ORDER BY joined_at, thread_id"),
                [box_id.to_string()],
                box_thread_row,
            )
        })
    }

    /// A thread's place in a box, also when it left.
    pub fn sandbox_box_thread(&self, box_id: Uuid, thread_id: ThreadId) -> Result<Option<BoxThreadRow>> {
        self.with(|c| box_thread(c, box_id, thread_id))
    }

    /// The box a thread is in now, and its place there.
    pub fn sandbox_box_of(&self, thread_id: ThreadId) -> Result<Option<(SandboxBoxRow, BoxThreadRow)>> {
        self.with(|c| {
            let place = c
                .query_row(
                    &format!("{BOX_THREAD_SELECT} WHERE thread_id = ?1 AND left_at IS NULL"),
                    [thread_id.to_string()],
                    box_thread_row,
                )
                .optional()?;
            Ok(match place {
                Some(place) => box_by_id(c, place.box_id)?.map(|row| (row, place)),
                None => None,
            })
        })
    }

    /// Every place a thread had, the newest first. The last saved work is in the first one that has some.
    pub fn sandbox_places_of(&self, thread_id: ThreadId) -> Result<Vec<BoxThreadRow>> {
        self.with(|c| {
            all(
                c,
                &format!("{BOX_THREAD_SELECT} WHERE thread_id = ?1 ORDER BY julianday(joined_at) DESC, box_id DESC"),
                [thread_id.to_string()],
                box_thread_row,
            )
        })
    }

    /// Which threads each box ever had, those that left included.
    pub fn sandbox_box_members_ever(&self) -> Result<Vec<(Uuid, ThreadId)>> {
        self.with(|c| {
            all(c, "SELECT box_id, thread_id FROM sandbox_box_threads ORDER BY joined_at, thread_id", [], |r| {
                Ok((parse_uuid(r.get(0)?)?, parse_uuid(r.get(1)?)?))
            })
        })
    }

    /// The thread stops running in sandboxes: it becomes `thread`, leaves its box, and its waiting messages are this
    /// machine's own again. All of it or nothing, so no message can be both here and in a box.
    pub fn sandbox_thread_home(&self, thread: &Thread, now: DateTime<Utc>) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let id = thread.id.to_string();
            write_thread(&tx, thread)?;
            tx.execute("UPDATE threads SET sandbox = NULL WHERE id = ?1", [&id])?;
            tx.execute("UPDATE sandbox_box_threads SET left_at = ?2 WHERE thread_id = ?1 AND left_at IS NULL", params![id, time(now)])?;
            tx.execute("DELETE FROM meta WHERE key IN (SELECT 'sandbox_given:' || id FROM queued_messages WHERE thread_id = ?1)", [&id])?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Change a thread's place in a box. `last_box_event` is kept: only storing the event it counts moves it. Joining
    /// and leaving have their own calls.
    pub fn sandbox_box_thread_update(
        &self,
        box_id: Uuid,
        thread_id: ThreadId,
        change: impl FnOnce(&mut BoxThreadRow),
    ) -> Result<BoxThreadRow> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let before = box_thread(&tx, box_id, thread_id)?.context("the thread was never in this box")?;
            let mut row = before.clone();
            change(&mut row);
            (row.box_id, row.thread_id, row.last_box_event) = (box_id, thread_id, before.last_box_event);
            (row.joined_at, row.left_at) = (before.joined_at, before.left_at);
            write_box_thread(&tx, &row)?;
            tx.commit()?;
            Ok(row)
        })
    }

    /// The position to ask a box for events after, and whether the box lost some that are stored here.
    ///
    /// A box that stopped without warning can come back without its last events, and uses their numbers again. `starts`
    /// says for each start of its daemon which event was the newest then. So the position goes back to the lowest of the
    /// starts that weren't known here yet: `head`, the newest event now, can be past the lost ones already.
    pub fn sandbox_box_rewind(
        &self,
        box_id: Uuid,
        thread_id: ThreadId,
        head: EventSeq,
        starts: &[(Uuid, EventSeq)],
    ) -> Result<(EventSeq, bool)> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut row = box_thread(&tx, box_id, thread_id)?.context("the thread was never in this box")?;
            let known: Vec<Uuid> = serde_json::from_value(row.data["starts"].clone()).unwrap_or_default();
            let new = starts.iter().filter(|(id, _)| !known.contains(id)).map(|(_, newest)| *newest);
            let kept = new.chain([head]).min().unwrap_or(head).max(0);
            let lost = row.last_box_event > kept;
            row.last_box_event = row.last_box_event.min(kept);
            row.data["starts"] = serde_json::to_value(starts.iter().map(|(id, _)| id).collect::<Vec<_>>())?;
            write_box_thread(&tx, &row)?;
            tx.commit()?;
            Ok((row.last_box_event, lost))
        })
    }

    /// Store one event of a box in its home thread and move the thread's position, in one transaction. An event at or
    /// before the position was stored already and changes nothing, so replaying after a lost connection is safe at any
    /// point. `publish` runs before another event can take the next `seq`, and must not read the store.
    pub fn box_event_store(&self, mut write: BoxEventWrite, publish: impl FnOnce(&ThreadEvent)) -> Result<BoxEventOutcome> {
        if let Some(payload) = write.payload.as_mut() {
            self.externalize(payload)?;
        }
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let thread_id = write.thread_id;
            let Some(place) = box_thread(&tx, write.box_id, thread_id)?.filter(|place| place.left_at.is_none()) else {
                return Ok(BoxEventOutcome::Refused("the thread is not in this box"));
            };
            if write.box_seq <= place.last_box_event {
                return Ok(BoxEventOutcome::Skipped);
            }
            tx.execute(
                "UPDATE sandbox_box_threads SET last_box_event = ?3 WHERE box_id = ?1 AND thread_id = ?2",
                params![write.box_id.to_string(), thread_id.to_string(), write.box_seq],
            )?;
            let Some(payload) = write.payload else {
                tx.commit()?;
                return Ok(BoxEventOutcome::Skipped);
            };
            if let Some(reason) = foreign_id(&tx, thread_id, write.turn_id, &payload)? {
                tx.commit()?;
                return Ok(BoxEventOutcome::Refused(reason));
            }
            if let Some(thread) = &write.thread {
                ensure!(thread.id == thread_id, "the thread row is another thread's");
                write_thread(&tx, thread)?;
                let sandbox = thread.sandbox.as_ref().map(serde_json::to_string).transpose()?;
                tx.execute("UPDATE threads SET sandbox = ?2 WHERE id = ?1", params![thread_id.to_string(), sandbox])?;
            }
            match &payload {
                EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => {
                    write_approval(&tx, approval)?;
                }
                EventPayload::ApprovalResolved { approval_id, decision, .. } => resolve_approval(&tx, *approval_id, decision)?,
                EventPayload::CheckpointUpdated { checkpoint } => write_checkpoint(&tx, checkpoint)?,
                EventPayload::MessageQueued { message } => {
                    // Sent from here: the thread already says that it is queued, or that it was removed or started.
                    let known: bool =
                        tx.query_row("SELECT EXISTS (SELECT 1 FROM queued_messages WHERE id = ?1)", [message.id.to_string()], |r| {
                            r.get(0)
                        })?;
                    if known {
                        tx.commit()?;
                        return Ok(BoxEventOutcome::Skipped);
                    }
                }
                _ => {}
            }
            if let Some(usage) = &write.usage {
                write_usage(&tx, usage)?;
            }
            let event = append_event_at(&tx, thread_id, write.turn_id, write.at, payload)?;
            tx.commit()?;
            publish(&event);
            Ok(BoxEventOutcome::Stored(Box::new(event)))
        })
    }

    // ---- running time ----

    /// The box runs. A stretch that is already open goes on, so a repeated call counts nothing twice.
    pub fn sandbox_running_start(&self, row: &RunningRow) -> Result<()> {
        ensure!(row.ended_at.is_none(), "a stretch of running time starts open");
        self.with(|c| {
            let started = c.execute(
                "INSERT OR IGNORE INTO sandbox_running(box_id, service, project_id, size, price_micros_per_hour, currency,
                        started_at, seen_at, at_least)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    row.box_id.to_string(),
                    row.service,
                    row.project_id.to_string(),
                    row.size,
                    row.price_micros_per_hour,
                    row.currency,
                    time(row.started_at),
                    time(row.seen_at),
                    row.at_least
                ],
            )?;
            if started == 0 {
                running_seen(c, row.box_id, row.seen_at)?;
            }
            Ok(())
        })
    }

    /// The box is still awake.
    pub fn sandbox_running_seen(&self, box_id: Uuid, now: DateTime<Utc>) -> Result<()> {
        self.with(|c| running_seen(c, box_id, now))
    }

    /// The box slept or went away just now. Returns whether a stretch was open.
    pub fn sandbox_running_end(&self, box_id: Uuid, now: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE sandbox_running SET ended_at = ?2, seen_at = ?2 WHERE box_id = ?1 AND ended_at IS NULL",
                params![box_id.to_string(), time(now)],
            )? > 0)
        })
    }

    /// The box was found asleep or gone, and nobody saw it happen. A stretch that was seen less than `slack` ago ends now.
    /// An older one ends when it was last seen, and is marked as the least it can have been.
    pub fn sandbox_running_settle(&self, box_id: Uuid, now: DateTime<Utc>, slack: chrono::Duration) -> Result<()> {
        self.with(|c| {
            let open = c
                .query_row(&format!("{RUNNING_SELECT} WHERE box_id = ?1 AND ended_at IS NULL"), [box_id.to_string()], running_row)
                .optional()?;
            let Some(row) = open else { return Ok(()) };
            let unseen = now - row.seen_at > slack;
            c.execute(
                "UPDATE sandbox_running SET ended_at = ?2, at_least = at_least OR ?3 WHERE box_id = ?1 AND ended_at IS NULL",
                params![box_id.to_string(), time(if unseen { row.seen_at } else { now }), unseen],
            )?;
            Ok(())
        })
    }

    /// Stretches without a price that are open or began after `since`.
    pub fn sandbox_running_unpriced(&self, since: DateTime<Utc>) -> Result<Vec<UnpricedRow>> {
        self.with(|c| {
            all(
                c,
                "SELECT id, service, size, box_id FROM sandbox_running
                 WHERE price_micros_per_hour IS NULL AND (ended_at IS NULL OR julianday(started_at) >= julianday(?1)) ORDER BY id",
                [time(since)],
                |r| Ok(UnpricedRow { id: r.get(0)?, service: r.get(1)?, size: r.get(2)?, box_id: parse_uuid(r.get(3)?)? }),
            )
        })
    }

    /// The price a stretch began with, learned a moment later. One that is known stays.
    pub fn sandbox_running_price(&self, id: i64, micros_per_hour: i64, currency: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE sandbox_running SET price_micros_per_hour = ?2, currency = ?3 WHERE id = ?1 AND price_micros_per_hour IS NULL",
                params![id, micros_per_hour, currency],
            )?;
            Ok(())
        })
    }

    /// The hourly price of the last stretch that has one.
    pub fn sandbox_running_last_price(&self, box_id: Uuid) -> Result<Option<(i64, String)>> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT price_micros_per_hour, currency FROM sandbox_running
                 WHERE box_id = ?1 AND price_micros_per_hour IS NOT NULL AND currency IS NOT NULL ORDER BY id DESC LIMIT 1",
                [box_id.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
        })
    }

    /// Every stretch that still ran at `since` or later, in the order they began.
    pub fn sandbox_running_since(&self, since: DateTime<Utc>) -> Result<Vec<RunningRow>> {
        self.with(|c| {
            all(
                c,
                &format!("{RUNNING_SELECT} WHERE ended_at IS NULL OR julianday(ended_at) >= julianday(?1) ORDER BY id"),
                [time(since)],
                running_row,
            )
        })
    }
}

fn running_seen(c: &Connection, box_id: Uuid, now: DateTime<Utc>) -> Result<()> {
    c.execute("UPDATE sandbox_running SET seen_at = ?2 WHERE box_id = ?1 AND ended_at IS NULL", params![box_id.to_string(), time(now)])?;
    Ok(())
}

fn all<T>(c: &Connection, sql: &str, params: impl rusqlite::Params, row: impl FnMut(&Row<'_>) -> rusqlite::Result<T>) -> Result<Vec<T>> {
    let mut statement = c.prepare(sql)?;
    let rows = statement.query_map(params, row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn box_by_id(c: &Connection, id: Uuid) -> Result<Option<SandboxBoxRow>> {
    Ok(c.query_row(&format!("{BOX_SELECT} WHERE id = ?1"), [id.to_string()], box_row).optional()?)
}

fn box_thread(c: &Connection, box_id: Uuid, thread_id: ThreadId) -> Result<Option<BoxThreadRow>> {
    Ok(c.query_row(
        &format!("{BOX_THREAD_SELECT} WHERE box_id = ?1 AND thread_id = ?2"),
        params![box_id.to_string(), thread_id.to_string()],
        box_thread_row,
    )
    .optional()?)
}

/// Write a thread's place, unless one of the rules on sharing a box is against it.
fn join(c: &Connection, row: &BoxThreadRow) -> Result<Option<JoinRefusal>> {
    let Some(place) = box_by_id(c, row.box_id)?.filter(|place| place.closing_at.is_none() && place.deleted_at.is_none()) else {
        return Ok(Some(JoinRefusal::Going));
    };
    let project: Option<String> =
        c.query_row("SELECT project_id FROM threads WHERE id = ?1", [row.thread_id.to_string()], |r| r.get(0)).optional()?;
    // A thread that is being created takes its place before its row is written.
    if project.is_some_and(|project| project != place.project_id.to_string()) {
        return Ok(Some(JoinRefusal::OtherProject));
    }
    let (box_id, thread_id) = (row.box_id.to_string(), row.thread_id.to_string());
    let taken = |sql: &str| -> Result<bool> {
        let named: &[(&str, &dyn rusqlite::ToSql)] = &[(":path", &row.checkout_path), (":box", &box_id), (":thread", &thread_id)];
        let mut statement = c.prepare(sql)?;
        let used: Vec<_> = named.iter().filter(|(name, _)| sql.contains(name)).copied().collect();
        Ok(statement.query_row(used.as_slice(), |r| r.get(0))?)
    };
    if taken("SELECT EXISTS (SELECT 1 FROM sandbox_box_threads WHERE thread_id = :thread AND box_id <> :box AND left_at IS NULL)")? {
        return Ok(Some(JoinRefusal::ElsewhereAlready));
    }
    if taken(
        "SELECT EXISTS (SELECT 1 FROM sandbox_box_threads WHERE checkout_path = :path AND box_id = :box AND thread_id <> :thread AND left_at IS NULL)",
    )? {
        return Ok(Some(JoinRefusal::FolderTaken));
    }
    let new = BoxThreadRow { last_box_event: 0, left_at: None, ..row.clone() };
    let place = match box_thread(c, row.box_id, row.thread_id)? {
        Some(before) => {
            BoxThreadRow { checkout_path: new.checkout_path, branch: new.branch, joined_at: new.joined_at, left_at: None, ..before }
        }
        None => new,
    };
    write_box_thread(c, &place)?;
    Ok(None)
}

/// Why an event may not be stored in `thread_id`: an id in it is already another thread's, or answers a request this
/// thread never had. Side tables are keyed by these ids alone, so a box could otherwise change another thread's rows.
fn foreign_id(c: &Connection, thread_id: ThreadId, turn_id: Option<TurnId>, payload: &EventPayload) -> Result<Option<&'static str>> {
    let owner = |table: &str, key: &str, id: Uuid| -> Result<Option<bool>> {
        let owner: Option<String> =
            c.query_row(&format!("SELECT thread_id FROM {table} WHERE {key} = ?1"), [id.to_string()], |r| r.get(0)).optional()?;
        Ok(owner.map(|owner| owner == thread_id.to_string()))
    };
    if let Some(turn_id) = turn_id
        && (owner("turn_usage", "turn_id", turn_id)? == Some(false) || owner("checkpoints", "turn_id", turn_id)? == Some(false))
    {
        return Ok(Some("the turn is another thread's"));
    }
    Ok(match payload {
        EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => {
            owner("approvals", "id", approval.id)?.map(|_| "the request id is taken")
        }
        EventPayload::ApprovalResolved { approval_id, .. } => {
            (owner("approvals", "id", *approval_id)? != Some(true)).then_some("the request is not this thread's")
        }
        EventPayload::CheckpointUpdated { checkpoint } => {
            (owner("checkpoints", "turn_id", checkpoint.turn_id)? == Some(false)).then_some("the checkpoint is another thread's")
        }
        EventPayload::MessageQueued { message } => {
            (owner("queued_messages", "id", message.id)? == Some(false)).then_some("the message is another thread's")
        }
        EventPayload::MessageSteered { .. } if turn_id.is_none() => Some("the message was steered into no turn"),
        EventPayload::MessageSteered { message_id, .. } => {
            owner("steered_messages", "id", *message_id)?.map(|_| "the message was steered before")
        }
        EventPayload::TurnStarted { message_id, .. } => {
            let elsewhere: bool = c.query_row(
                "SELECT EXISTS (SELECT 1 FROM events WHERE kind = 'turn_started' AND json_extract(payload, '$.message_id') = ?1)",
                [message_id.to_string()],
                |r| r.get(0),
            )?;
            let queued_elsewhere = owner("queued_messages", "id", *message_id)? == Some(false);
            (elsewhere || queued_elsewhere).then_some("the message started a turn before")
        }
        _ => None,
    })
}

fn time(at: DateTime<Utc>) -> String {
    at.to_rfc3339()
}

fn opt_time(at: Option<DateTime<Utc>>) -> Option<String> {
    at.map(time)
}

fn json<T: Serialize>(value: &Option<T>) -> Result<Option<String>> {
    Ok(value.as_ref().map(serde_json::to_string).transpose()?)
}

fn enum_text<T: Serialize>(value: T) -> Result<String> {
    Ok(serde_json::to_value(value)?.as_str().context("not a plain name")?.to_string())
}

fn read_json<T: DeserializeOwned>(r: &Row<'_>, column: usize) -> rusqlite::Result<Option<T>> {
    r.get::<_, Option<String>>(column)?.map(|text| serde_json::from_str(&text).map_err(other)).transpose()
}

fn read_value(r: &Row<'_>, column: usize) -> rusqlite::Result<Value> {
    serde_json::from_str(&r.get::<_, String>(column)?).map_err(other)
}

fn read_time(r: &Row<'_>, column: usize) -> rusqlite::Result<Option<DateTime<Utc>>> {
    r.get::<_, Option<String>>(column)?.map(parse_time).transpose()
}

fn service_row(r: &Row<'_>) -> rusqlite::Result<SandboxServiceRow> {
    Ok(SandboxServiceRow {
        service: r.get(0)?,
        account: read_json(r, 1)?,
        problem: read_json(r, 2)?,
        connected_at: parse_time(r.get(3)?)?,
        checked_at: read_time(r, 4)?,
        data: read_value(r, 5)?,
    })
}

fn project_row(r: &Row<'_>) -> rusqlite::Result<SandboxProjectRow> {
    Ok(SandboxProjectRow {
        project_id: parse_uuid(r.get(0)?)?,
        service: r.get(1)?,
        setup: read_json(r, 2)?,
        env_files: read_json(r, 3)?,
        agents_allowed: r.get(4)?,
        updated_at: parse_time(r.get(5)?)?,
        data: read_value(r, 6)?,
    })
}

fn prepared_row(r: &Row<'_>) -> rusqlite::Result<PreparedBoxRow> {
    Ok(PreparedBoxRow {
        id: parse_uuid(r.get(0)?)?,
        service: r.get(1)?,
        project_id: parse_uuid(r.get(2)?)?,
        service_box_id: r.get(3)?,
        name: r.get(4)?,
        state: enum_from_column(r.get(5)?)?,
        setup_hash: r.get(6)?,
        daemon_version: r.get(7)?,
        problem: read_json(r, 8)?,
        created_at: parse_time(r.get(9)?)?,
        built_at: read_time(r, 10)?,
        deleted_at: read_time(r, 11)?,
        data: read_value(r, 12)?,
    })
}

fn write_prepared(c: &Connection, row: &PreparedBoxRow) -> Result<()> {
    c.execute(
        "INSERT OR REPLACE INTO sandbox_prepared(id, service, project_id, service_box_id, name, state, setup_hash, daemon_version,
            problem, created_at, built_at, deleted_at, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            row.id.to_string(),
            row.service,
            row.project_id.to_string(),
            row.service_box_id,
            row.name,
            enum_text(row.state)?,
            row.setup_hash,
            row.daemon_version,
            json(&row.problem)?,
            time(row.created_at),
            opt_time(row.built_at),
            opt_time(row.deleted_at),
            row.data.to_string()
        ],
    )?;
    Ok(())
}

fn box_row(r: &Row<'_>) -> rusqlite::Result<SandboxBoxRow> {
    Ok(SandboxBoxRow {
        id: parse_uuid(r.get(0)?)?,
        service: r.get(1)?,
        project_id: parse_uuid(r.get(2)?)?,
        prepared_id: r.get::<_, Option<String>>(3)?.map(parse_uuid).transpose()?,
        service_box_id: r.get(4)?,
        name: r.get(5)?,
        state: enum_from_column(r.get(6)?)?,
        identity: r.get(7)?,
        size: r.get(8)?,
        agent_created: r.get(9)?,
        created_at: parse_time(r.get(10)?)?,
        used_at: parse_time(r.get(11)?)?,
        awake_until: read_time(r, 12)?,
        closing_at: read_time(r, 13)?,
        deleted_at: read_time(r, 14)?,
        data: read_value(r, 15)?,
    })
}

/// An upsert by id.
fn write_box(c: &Connection, row: &SandboxBoxRow) -> Result<()> {
    c.execute(
        "INSERT INTO sandbox_boxes(id, service, project_id, prepared_id, service_box_id, name, state, identity, size,
            agent_created, created_at, used_at, awake_until, closing_at, deleted_at, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(id) DO UPDATE SET prepared_id = excluded.prepared_id, service_box_id = excluded.service_box_id,
            name = excluded.name, state = excluded.state, identity = excluded.identity, size = excluded.size,
            agent_created = excluded.agent_created, used_at = excluded.used_at, awake_until = excluded.awake_until,
            closing_at = excluded.closing_at, deleted_at = excluded.deleted_at, data = excluded.data",
        params![
            row.id.to_string(),
            row.service,
            row.project_id.to_string(),
            row.prepared_id.map(|id| id.to_string()),
            row.service_box_id,
            row.name,
            row.state.as_str(),
            row.identity,
            row.size,
            row.agent_created,
            time(row.created_at),
            time(row.used_at),
            opt_time(row.awake_until),
            opt_time(row.closing_at),
            opt_time(row.deleted_at),
            row.data.to_string()
        ],
    )?;
    Ok(())
}

fn box_thread_row(r: &Row<'_>) -> rusqlite::Result<BoxThreadRow> {
    Ok(BoxThreadRow {
        box_id: parse_uuid(r.get(0)?)?,
        thread_id: parse_uuid(r.get(1)?)?,
        checkout_path: r.get(2)?,
        branch: r.get(3)?,
        last_box_event: r.get(4)?,
        joined_at: parse_time(r.get(5)?)?,
        left_at: read_time(r, 6)?,
        saved_at: read_time(r, 7)?,
        saved: read_json(r, 8)?,
        data: read_value(r, 9)?,
    })
}

/// An upsert by box and thread. It never replaces another thread's place: that is an error.
fn write_box_thread(c: &Connection, row: &BoxThreadRow) -> Result<()> {
    c.execute(
        "INSERT INTO sandbox_box_threads(box_id, thread_id, checkout_path, branch, last_box_event, joined_at, left_at, saved_at, saved, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(box_id, thread_id) DO UPDATE SET checkout_path = excluded.checkout_path, branch = excluded.branch,
            last_box_event = excluded.last_box_event, joined_at = excluded.joined_at, left_at = excluded.left_at,
            saved_at = excluded.saved_at, saved = excluded.saved, data = excluded.data",
        params![
            row.box_id.to_string(),
            row.thread_id.to_string(),
            row.checkout_path,
            row.branch,
            row.last_box_event,
            time(row.joined_at),
            opt_time(row.left_at),
            opt_time(row.saved_at),
            json(&row.saved)?,
            row.data.to_string()
        ],
    )?;
    Ok(())
}

fn running_row(r: &Row<'_>) -> rusqlite::Result<RunningRow> {
    let started_at = parse_time(r.get(6)?)?;
    Ok(RunningRow {
        box_id: parse_uuid(r.get(0)?)?,
        service: r.get(1)?,
        project_id: parse_uuid(r.get(2)?)?,
        size: r.get(3)?,
        price_micros_per_hour: r.get(4)?,
        currency: r.get(5)?,
        started_at,
        ended_at: read_time(r, 7)?,
        seen_at: read_time(r, 8)?.unwrap_or(started_at),
        at_least: r.get(9)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A store with `threads` threads of one project, and a box that the first one is in.
    fn shared_box(threads: usize) -> (Store, Vec<Thread>, SandboxBoxRow) {
        let store = Store::open_in_memory().unwrap();
        let first = crate::storage::tests::fixture(&store);
        let mut all = vec![first.clone()];
        for _ in 1..threads {
            let thread = Thread { id: Uuid::now_v7(), ..first.clone() };
            store.thread_upsert(&thread).unwrap();
            all.push(thread);
        }
        let row = SandboxBoxRow::new("fake", first.project_id, "kybern-a", Utc::now());
        store.sandbox_box_insert(&row, &place(&row, &first)).unwrap();
        (store, all, row)
    }

    fn place(row: &SandboxBoxRow, thread: &Thread) -> BoxThreadRow {
        BoxThreadRow::new(row.id, thread.id, format!("/work/{}", thread.id), None, Utc::now())
    }

    fn text(row: &SandboxBoxRow, thread: &Thread, box_seq: EventSeq) -> BoxEventWrite {
        let payload = EventPayload::ProviderNotice {
            level: kybern_protocol::NoticeLevel::Info,
            text: format!("event {box_seq}"),
            data: None,
            problem: None,
        };
        BoxEventWrite {
            box_id: row.id,
            thread_id: thread.id,
            box_seq,
            turn_id: None,
            at: Utc::now(),
            payload: Some(payload),
            thread: None,
            usage: None,
        }
    }

    #[test]
    fn a_box_that_lost_events_is_followed_from_the_last_one_it_kept() {
        let (store, threads, row) = shared_box(1);
        let id = threads[0].id;
        store.box_event_store(text(&row, &threads[0], 100), |_| {}).unwrap();
        let rewind = |head, starts: &[(Uuid, EventSeq)]| store.sandbox_box_rewind(row.id, id, head, starts).unwrap();
        let start = |head| (Uuid::now_v7(), head);
        let mut starts = vec![start(100)];
        assert_eq!(rewind(100, &starts), (100, false));
        // It slept, and kept everything.
        starts.push(start(100));
        assert_eq!(rewind(104, &starts), (100, false));
        // It came back without ten events and is past them again. The start in between was never seen.
        starts.extend([start(90), start(95)]);
        assert_eq!(rewind(120, &starts), (90, true));
        store.box_event_store(text(&row, &threads[0], 120), |_| {}).unwrap();
        assert_eq!(rewind(120, &starts), (120, false), "the same starts mean nothing the second time");
        // It lost even the start that was seen last.
        starts.truncate(2);
        starts.push(start(80));
        assert_eq!(rewind(130, &starts), (80, true));
    }

    #[test]
    fn threads_of_one_project_share_a_box_and_are_in_one_at_a_time() {
        let (store, threads, row) = shared_box(3);
        store.sandbox_box_join(&place(&row, &threads[1])).unwrap().unwrap();
        assert_eq!(store.sandbox_box_threads(row.id).unwrap().len(), 2);
        assert_eq!(store.sandbox_box_of(threads[1].id).unwrap().unwrap().0, row);

        let other = SandboxBoxRow::new("fake", row.project_id, "kybern-b", Utc::now());
        assert!(store.sandbox_box_insert(&other, &place(&other, &threads[1])).is_err(), "it is in another box");
        assert_eq!(store.sandbox_box(other.id).unwrap(), None, "a refused box leaves nothing behind");
        let same_folder = BoxThreadRow { checkout_path: format!("/work/{}", threads[0].id), ..place(&row, &threads[2]) };
        assert_eq!(store.sandbox_box_join(&same_folder).unwrap(), Err(JoinRefusal::FolderTaken));

        store.sandbox_box_update(row.id, |row| row.closing_at = Some(Utc::now())).unwrap();
        assert_eq!(store.sandbox_box_join(&place(&row, &threads[2])).unwrap(), Err(JoinRefusal::Going));
        store.sandbox_box_update(row.id, |row| row.deleted_at = Some(Utc::now())).unwrap();
        assert!(store.sandbox_box_threads(row.id).unwrap().is_empty(), "a deleted box holds no thread");
        store.sandbox_box_insert(&other, &place(&other, &threads[1])).unwrap();
        assert_eq!(
            store.sandbox_places_of(threads[1].id).unwrap().iter().map(|place| place.box_id).collect::<Vec<_>>(),
            [other.id, row.id]
        );
    }

    #[test]
    fn a_thread_of_another_project_never_joins() {
        let (store, _, row) = shared_box(1);
        let elsewhere = crate::storage::tests::fixture(&store);
        assert_eq!(store.sandbox_box_join(&place(&row, &elsewhere)).unwrap(), Err(JoinRefusal::OtherProject));
    }

    #[test]
    fn box_events_are_stored_once_per_thread_and_only_for_threads_in_the_box() {
        let (store, threads, row) = shared_box(3);
        store.sandbox_box_join(&place(&row, &threads[1])).unwrap().unwrap();
        let stored = |thread: &Thread, seq| matches!(store.box_event_store(text(&row, thread, seq), |_| {}).unwrap(), BoxEventOutcome::Stored(event) if event.thread_id == thread.id);
        assert!(stored(&threads[0], 5));
        assert!(!stored(&threads[0], 5), "the same event again");
        assert!(stored(&threads[1], 4), "each thread has its own position");
        assert!(!stored(&threads[2], 6), "it was never placed in the box");
        assert_eq!(store.events_after(Some(threads[2].id), 0, 10).unwrap().len(), 0);

        // It keeps its position when it leaves and comes back, and nothing is stored while it is away.
        store.sandbox_box_leave(row.id, threads[1].id, Utc::now()).unwrap();
        assert!(!stored(&threads[1], 7));
        store.sandbox_box_join(&place(&row, &threads[1])).unwrap().unwrap();
        let place = store.sandbox_box_thread_update(row.id, threads[1].id, |place| place.last_box_event = 99).unwrap();
        assert_eq!(place.last_box_event, 4, "only storing an event moves the position");
        assert!(stored(&threads[1], 7));
    }

    #[test]
    fn a_box_event_cannot_touch_another_threads_rows() {
        let (store, threads, row) = shared_box(2);
        let approval = kybern_protocol::ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id: threads[1].id,
            turn_id: Uuid::now_v7(),
            tool_call_id: None,
            tool_name: "shell".into(),
            input: json!({}),
            summary: String::new(),
            suggestions: Vec::new(),
            created_at: Utc::now(),
            questions: Vec::new(),
        };
        store.approval_insert(&approval).unwrap();
        let resolve = EventPayload::ApprovalResolved {
            approval_id: approval.id,
            decision: kybern_protocol::ApprovalDecision::AllowOnce,
            answered_by: None,
        };
        let write = BoxEventWrite { payload: Some(resolve), ..text(&row, &threads[0], 1) };
        assert!(matches!(store.box_event_store(write, |_| {}).unwrap(), BoxEventOutcome::Refused(_)));
        assert_eq!(store.approvals_pending(Some(threads[1].id)).unwrap().len(), 1);
    }

    #[test]
    fn a_repeated_wake_counts_running_time_once() {
        let store = Store::open_in_memory().unwrap();
        let start = Utc::now();
        let row = RunningRow {
            box_id: Uuid::now_v7(),
            service: "fake".into(),
            project_id: Uuid::now_v7(),
            size: None,
            price_micros_per_hour: Some(90_000),
            currency: Some("USD".into()),
            started_at: start,
            seen_at: start,
            ended_at: None,
            at_least: false,
        };
        store.sandbox_running_start(&row).unwrap();
        store.sandbox_running_start(&RunningRow { started_at: start + chrono::Duration::minutes(5), ..row.clone() }).unwrap();
        assert_eq!(store.sandbox_running_since(start).unwrap(), vec![row.clone()]);
        let end = start + chrono::Duration::minutes(10);
        assert!(store.sandbox_running_end(row.box_id, end).unwrap());
        assert!(!store.sandbox_running_end(row.box_id, end).unwrap());
        assert_eq!(store.sandbox_running_since(start).unwrap(), vec![RunningRow { ended_at: Some(end), seen_at: end, ..row }]);
        assert!(store.sandbox_running_since(end + chrono::Duration::seconds(1)).unwrap().is_empty());
    }

    #[test]
    fn a_stretch_whose_end_nobody_saw_ends_when_the_box_was_last_seen() {
        let store = Store::open_in_memory().unwrap();
        let (start, slack) = (Utc::now(), chrono::Duration::minutes(2));
        let after = |minutes| start + chrono::Duration::minutes(minutes);
        let ends = |found: i64| {
            let row = RunningRow {
                box_id: Uuid::now_v7(),
                service: "fake".into(),
                project_id: Uuid::now_v7(),
                size: Some("small".into()),
                price_micros_per_hour: None,
                currency: None,
                started_at: start,
                seen_at: start,
                ended_at: None,
                at_least: false,
            };
            store.sandbox_running_start(&row).unwrap();
            store.sandbox_running_seen(row.box_id, after(10)).unwrap();
            store.sandbox_running_settle(row.box_id, after(found), slack).unwrap();
            let row = store.sandbox_running_since(start).unwrap().into_iter().find(|one| one.box_id == row.box_id).unwrap();
            (row.ended_at.unwrap(), row.at_least)
        };
        assert_eq!(ends(11), (after(11), false));
        assert_eq!(ends(600), (after(10), true));
        // The price of both comes late, and never replaces one that is known.
        for row in store.sandbox_running_unpriced(start).unwrap() {
            store.sandbox_running_price(row.id, 50_000, "USD").unwrap();
            store.sandbox_running_price(row.id, 90_000, "USD").unwrap();
        }
        assert!(store.sandbox_running_since(start).unwrap().iter().all(|row| row.price_micros_per_hour == Some(50_000)));
    }
}
