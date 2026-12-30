//! What the user's other machines last said about their own sandboxes, so that "this month", the monthly limit and the
//! number of agents' sandboxes are about all of them. It is asked for at every pass, and again before a new sandbox and
//! before a client shows the month. A machine that can't be reached counts with what it said last.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use kybern_protocol::methods::PeerSandboxesSync;
use kybern_protocol::*;
use kybern_store::Store;

use crate::orchestrator::Orchestrator;
use crate::sandbox::{cost, lock, names};
use crate::state::AppState;

const HEARD: &str = "network.sandboxes.heard.";
/// The last report of a machine that was removed, as long as something of it is at a service.
const LEFT: &str = "network.sandboxes.left.";
/// A machine says again what its sandboxes cost at least every five minutes while it can be reached.
const OLD: Duration = Duration::minutes(10);
/// Two machines can begin a month in different time zones.
const SAME_MONTH: Duration = Duration::days(2);

/// The time zone this machine counts its month in.
pub(super) fn zone(state: &AppState) -> Option<String> {
    let limit = state.settings.get().sandboxes.monthly_limit.and_then(|limit| limit.time_zone);
    limit.or_else(|| lock(&state.sandboxes.shared.zone).clone()).or_else(|| jiff::tz::TimeZone::system().iana_name().map(str::to_string))
}

/// A client counts the month in `zone`.
pub fn counts_in(state: &AppState, zone: &str) {
    *lock(&state.sandboxes.shared.zone) = Some(zone.to_string());
}

/// This machine's own report, with the month as it is in `zone`.
pub(super) fn own(state: &AppState, zone: Option<&str>) -> Result<SandboxMachineReport> {
    let now = state.sandboxes.now();
    let (month_start, _) = cost::month_in(zone, now)?;
    let mut boxes = boxes(state, month_start, now, zone)?;
    let mut members = cost::members(&state.store)?;
    let there = state.store.sandbox_boxes()?;
    let prepared = state.store.sandbox_prepared(None)?;
    let ids = there.iter().map(|row| (row.id, &row.service, row.project_id));
    for (id, service, project) in ids.chain(prepared.iter().map(|row| (row.id, &row.service, row.project_id))) {
        if let Entry::Vacant(one) = boxes.entry(id) {
            one.insert(report(state, cost::unused(id, service.clone(), project, members.remove(&id).unwrap_or_default()))?);
        }
    }
    for row in there {
        if let Some(one) = boxes.get_mut(&row.id) {
            (one.name, one.service_box_id, one.by_agent) = (names::shown(&row.name), row.service_box_id, row.agent_created);
        }
    }
    for row in prepared {
        if let Some(one) = boxes.get_mut(&row.id) {
            one.service_box_id = row.service_box_id;
        }
    }
    let held = cost::used(&state.orchestrator, month_start, now)?.held;
    let held = held.into_iter().map(|(currency, micros)| SandboxMoney { currency, micros }).collect();
    Ok(SandboxMachineReport { at: now, month_start, boxes: boxes.into_values().collect(), held, connected: state.sandboxes.connected() })
}

/// This machine's sandboxes that ran between two moments, with their days as they are in `zone`.
pub(super) fn boxes(
    state: &AppState,
    since: DateTime<Utc>,
    until: DateTime<Utc>,
    zone: Option<&str>,
) -> Result<BTreeMap<uuid::Uuid, SandboxBoxReport>> {
    let mut days = cost::days(&state.orchestrator, since, until, zone)?;
    let boxes = cost::boxes(&state.orchestrator, since, until)?.into_iter();
    boxes
        .map(|one| Ok((one.box_id, SandboxBoxReport { days: days.remove(&one.box_id).unwrap_or_default(), ..report(state, one)? })))
        .collect()
}

fn report(state: &AppState, mut cost: SandboxBoxCost) -> Result<SandboxBoxReport> {
    cost::not_ahead(&state.store, &mut cost)?;
    let project = state.store.project_get(cost.project_id)?;
    let repo = project.as_ref().map(|project| super::key_of(&state.store, project)).transpose()?.flatten();
    Ok(SandboxBoxReport {
        cost,
        days: Vec::new(),
        project_name: project.map(|project| project.name),
        repo,
        name: None,
        service_box_id: None,
        by_agent: false,
    })
}

/// `machine` said this.
pub(super) fn keep(state: &AppState, machine: &str, report: &SandboxMachineReport) {
    let kept = serde_json::to_string(report)
        .map_err(anyhow::Error::from)
        .and_then(|text| state.store.meta_set(&format!("{HEARD}{machine}"), &text));
    if let Err(error) = kept {
        tracing::warn!(target: "kybern::sandbox", machine, %error, "could not keep what another machine's sandboxes cost");
    }
    // It is back.
    let _ = state.store.meta_delete_prefix(&format!("{LEFT}{machine}"));
}

fn read(store: &Store, prefix: &str) -> Vec<(String, SandboxMachineReport)> {
    let kept = store.meta_list_prefix(prefix).unwrap_or_default().into_iter();
    kept.filter_map(|(key, text)| Some((key.strip_prefix(prefix)?.to_string(), serde_json::from_str(&text).ok()?))).collect()
}

/// What the other machines said about the month that began at `month_start`, with `at_least` where more may have been
/// spent since.
pub fn this_month(store: &Store, month_start: DateTime<Utc>, now: DateTime<Utc>) -> Vec<SandboxMachineReport> {
    let mut reports: Vec<_> = read(store, HEARD).into_iter().map(|(_, report)| report).collect();
    reports.retain(|report| (report.month_start - month_start).abs() < SAME_MONTH);
    for report in &mut reports {
        let old = now - report.at > OLD;
        for one in report.boxes.iter_mut().filter(|one| old && one.cost.awake) {
            (one.cost.awake, one.cost.cost.at_least) = (false, true);
        }
    }
    reports
}

/// What the other machines' sandboxes cost between two moments, and whether a machine that had some didn't answer.
pub async fn between(state: &AppState, since: DateTime<Utc>, until: DateTime<Utc>, zone: Option<&str>) -> (Vec<SandboxBoxReport>, bool) {
    let links = state.network.peers.links();
    let ask = links.iter().filter(|link| super::understands(state, link)).map(|link| async move {
        let params = PeerSandboxesSyncParams { between: Some((since, until)), time_zone: zone.map(str::to_string), ..Default::default() };
        let answer = tokio::time::timeout(super::FRESH_WAIT, link.call::<PeerSandboxesSync>(params)).await;
        Some((link.machine_id.clone(), answer.ok()?.ok()?.between?))
    });
    let answers: HashMap<_, _> = futures::future::join_all(ask).await.into_iter().flatten().collect();
    let silent = read(&state.store, HEARD).iter().any(|(machine, had)| !had.boxes.is_empty() && !answers.contains_key(machine));
    (answers.into_values().flatten().collect(), silent)
}

/// The other machines' sandboxes that agents had made, and that exist.
pub fn agents_have(orchestrator: &Orchestrator) -> u32 {
    let reports = read(orchestrator.store(), HEARD);
    reports.iter().flat_map(|(_, report)| &report.boxes).filter(|one| one.by_agent).count() as u32
}

/// How many sandboxes the other machines have at `service`.
pub fn boxes_at(store: &Store, service: &str) -> usize {
    let boxes = read(store, HEARD).into_iter().flat_map(|(_, report)| report.boxes);
    boxes.filter(|one| one.cost.service == service && one.service_box_id.is_some()).count()
}

/// The threads of the other machines with a sandbox at `service`, and how many sandboxes stand ready there.
pub fn at_service(store: &Store, service: &str) -> (Vec<ThreadId>, u32) {
    let boxes = read(store, HEARD).into_iter().flat_map(|(_, report)| report.boxes);
    let there: Vec<_> = boxes.filter(|one| one.cost.service == service && one.service_box_id.is_some()).collect();
    let prepared = there.iter().filter(|one| one.cost.prepared).count() as u32;
    (there.into_iter().flat_map(|one| one.cost.threads).collect(), prepared)
}

// ---- machines that were removed ----

/// `machine` was removed from the network. Its sandboxes don't go away with it.
pub fn removed(store: &Store, machine: &str) {
    let heard = format!("{HEARD}{machine}");
    if let Ok(Some(text)) = store.meta_get(&heard).map(|text| text.filter(|text| !text.is_empty())) {
        let _ = store.meta_set(&format!("{LEFT}{machine}"), &text);
        let _ = store.meta_delete_prefix(&heard);
    }
}

/// The names of what removed machines left at `service`.
pub fn left_at(store: &Store, service: &str) -> Vec<Option<String>> {
    let boxes = read(store, LEFT).into_iter().flat_map(|(_, report)| report.boxes);
    boxes.filter(|one| one.cost.service == service && one.service_box_id.is_some()).map(|one| one.name).collect()
}

/// Where removed machines left something.
pub fn left_where(store: &Store) -> HashSet<String> {
    let boxes = read(store, LEFT).into_iter().flat_map(|(_, report)| report.boxes);
    boxes.filter(|one| one.service_box_id.is_some()).map(|one| one.cost.service).collect()
}

/// `service` has only these now: what a removed machine left there and somebody deleted is done with.
pub fn still_there(store: &Store, service: &str, there: &HashSet<&str>) {
    for (machine, mut report) in read(store, LEFT) {
        let before = report.boxes.len();
        report.boxes.retain(|one| one.service_box_id.as_deref().is_some_and(|id| one.cost.service != service || there.contains(id)));
        let key = format!("{LEFT}{machine}");
        if report.boxes.is_empty() {
            let _ = store.meta_delete_prefix(&key);
        } else if report.boxes.len() != before
            && let Ok(text) = serde_json::to_string(&report)
        {
            let _ = store.meta_set(&key, &text);
        }
    }
}
