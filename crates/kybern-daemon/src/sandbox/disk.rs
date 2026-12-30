//! A box's disk grows before it is full, with nothing for anyone to click.
//!
//! Every look at an awake box (`box.activity`, every 30 seconds) says how much of its disk is free. Below a quarter, and
//! never below 5 GB, the home machine asks the service for a larger one: half as large again, at least 20 GB more, never
//! more than the service's bound ([`DiskGrowth::most_gb`]) and never smaller. Each size is asked for once. When the service
//! can't or won't, the threads of the box say so once, and their agents are told before their next message.

use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use uuid::Uuid;

use super::fill::BoxTask;
use super::project_files::Target;
use super::service::{DiskGrowth, SandboxService, ServiceErrorKind};
use crate::state::AppState;

/// What services call a GB: theirs are GiB.
pub const GB: u64 = 1 << 30;
/// Less free than this is low, however large the disk.
const FLOOR: u64 = 5 * GB;
/// A disk grows by at least this much at a time.
const STEP_GB: u32 = 20;

/// Whether this much free space on a disk that large calls for a larger one.
pub fn is_low(disk: BoxDisk) -> bool {
    disk.free_bytes < FLOOR.max(disk.total_bytes / 4)
}

/// The size to ask for next, in GB. `None`: the disk is at the bound.
pub fn next_size(disk: BoxDisk, growth: DiskGrowth) -> Option<u32> {
    let now = u32::try_from(disk.total_bytes.div_ceil(GB)).unwrap_or(u32::MAX);
    let wanted = now.saturating_add(STEP_GB.max(now / 2)).min(growth.most_gb);
    (wanted > now).then_some(wanted)
}

/// What the box said about its disk just now.
pub async fn seen(state: &AppState, box_id: Uuid, disk: BoxDisk) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    let noted = &row.data["disk"];
    // What it was made with: the rest is what the growth costs.
    if noted["first_gb"].is_null() {
        let first = disk.total_bytes.div_ceil(GB);
        let _ = state.store.sandbox_box_update(box_id, |row| row.data["disk"]["first_gb"] = first.into());
    }
    if !is_low(disk) {
        if noted["told"] == true {
            let _ = state.store.sandbox_box_update(box_id, |row| row.data["disk"]["told"] = false.into());
        }
        return;
    }
    let (Some(id), Ok(service)) = (row.service_box_id.clone(), state.sandboxes.service(&row.service)) else { return };
    let Some(growth) = service.capabilities().grow_disk else { return cannot_grow(state, &row, disk, Why::Service(service.name())).await };
    let Some(wanted) = next_size(disk, growth) else { return cannot_grow(state, &row, disk, Why::Bound(growth.most_gb)).await };
    if noted["asked_gb"].as_u64().is_some_and(|asked| asked >= u64::from(wanted)) {
        // Asked once already: the box doesn't show it yet, or the service said no.
        if noted["refused"] == true {
            cannot_grow(state, &row, disk, Why::Refused(service.name())).await;
        }
        return;
    }
    grow(state, &row, service.as_ref(), &id, wanted, disk).await;
}

async fn grow(state: &AppState, row: &SandboxBoxRow, service: &dyn SandboxService, id: &str, gb: u32, disk: BoxDisk) {
    let box_id = row.id;
    tracing::info!(target: "kybern::sandbox", %box_id, gb, free = disk.free_bytes, "growing a sandbox's disk");
    match service.grow_disk(id, gb).await {
        Ok(()) => {
            let _ = state.store.sandbox_box_update(box_id, |row| {
                row.data["disk"]["asked_gb"] = gb.into();
                row.data["disk"]["refused"] = false.into();
                row.data["disk"]["told"] = false.into();
            });
            super::cost::disk_grew(state, box_id);
        }
        // The next look asks again.
        Err(error) if error.kind.passes() => {
            tracing::info!(target: "kybern::sandbox", %box_id, %error, "a sandbox's disk didn't grow yet");
        }
        Err(error) => {
            tracing::warn!(target: "kybern::sandbox", %box_id, %error, "a sandbox's disk can't grow");
            let _ = state.store.sandbox_box_update(box_id, |row| {
                row.data["disk"]["asked_gb"] = gb.into();
                row.data["disk"]["refused"] = true.into();
            });
            let why = if error.kind == ServiceErrorKind::Unsupported { Why::Service(service.name()) } else { Why::Refused(service.name()) };
            let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
            cannot_grow(state, &row, disk, why).await;
        }
    }
}

enum Why<'a> {
    /// The service never grows a disk.
    Service(&'a str),
    /// It said no, mostly for the plan.
    Refused(&'a str),
    /// The largest disk Kybern asks for.
    Bound(u32),
}

/// The problem the threads show.
fn problem(free_bytes: u64, why: &Why) -> Problem {
    let free = shown_gb(free_bytes);
    let hint = match why {
        Why::Service(service) => format!("{service} can't make it larger. Delete build output you don't need, or start a larger sandbox."),
        Why::Refused(service) => {
            format!(
                "{service} didn't make it larger, often because of the plan. Delete build output you don't need, or change your plan at {service}."
            )
        }
        Why::Bound(most) => format!("It already has {most} GB, the most Kybern asks for. Delete build output you don't need."),
    };
    Problem::new(ProblemKind::Permission, format!("{free} GB free on the sandbox's disk, and it can't grow"))
        .with_subject(sandbox_subjects::DISK_FULL)
        .with_copy("This sandbox is almost out of disk space", hint)
}

fn shown_gb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / GB as f64)
}

/// Say it once in each thread of the box, and tell each agent before its next message.
async fn cannot_grow(state: &AppState, row: &SandboxBoxRow, disk: BoxDisk, why: Why<'_>) {
    if row.data["disk"]["told"] == true {
        return;
    }
    let _ = state.store.sandbox_box_update(row.id, |row| row.data["disk"]["told"] = true.into());
    let problem = problem(disk.free_bytes, &why);
    let agent = format!(
        "The sandbox's disk is almost full ({} GB of {} GB free) and can't grow. Delete build output you no longer need (target/, node_modules/, caches) before you build again.",
        shown_gb(disk.free_bytes),
        disk.total_bytes.div_ceil(GB),
    );
    let link = match state.store.sandbox_box_threads(row.id).ok().and_then(|places| places.first().map(|place| place.thread_id)) {
        Some(thread) => state.sandboxes.link(&state.store, thread, false).await.ok(),
        None => None,
    };
    for place in state.store.sandbox_box_threads(row.id).unwrap_or_default() {
        state.orchestrator.sandbox_notice(place.thread_id, problem.title.clone().unwrap_or_default(), Some(problem.clone()));
        if let Some(link) = &link {
            let target = Target { link: link.clone(), box_id: row.id, thread: Some(place.thread_id), project_dir: String::new() };
            if let Err(error) = target.ask::<()>(state, BoxTask::Tell { thread: place.thread_id, text: agent.clone() }).await {
                tracing::info!(target: "kybern::sandbox", box_id = %row.id, %error, "could not tell an agent that the disk is full");
            }
        }
    }
}

/// The GB a box's disk has more than it was made with, as noted.
pub fn grown_gb(row: &SandboxBoxRow) -> u64 {
    let disk = &row.data["disk"];
    match (disk["asked_gb"].as_u64(), disk["first_gb"].as_u64(), disk["refused"] == true) {
        (Some(asked), Some(first), false) => asked.saturating_sub(first),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk(free_gb: u64, total_gb: u64) -> BoxDisk {
        BoxDisk { free_bytes: free_gb * GB, total_bytes: total_gb * GB }
    }

    #[test]
    fn a_disk_grows_in_steps_up_to_the_bound() {
        let growth = DiskGrowth { most_gb: 200, micros_per_gb_hour: Some(110) };
        assert!(!is_low(disk(10, 20)) && is_low(disk(4, 20)), "below 5 GB on a small disk");
        assert!(!is_low(disk(30, 100)) && is_low(disk(20, 100)), "below a quarter on a large one");
        let mut sizes = vec![20];
        while let Some(next) = next_size(disk(0, *sizes.last().unwrap()), growth) {
            sizes.push(u64::from(next));
        }
        assert_eq!(sizes, [20, 40, 60, 90, 135, 200]);
        assert_eq!(next_size(disk(0, 250), growth), None, "never smaller");
    }
}
