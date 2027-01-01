//! The agents a person is signed in to at the sandbox service itself.
//!
//! They come first: a new box is asked for with every one the service has, Kybern can run and the user left on
//! Automatic, because a box gets them when it is created or never, and other threads can join it later. So every agent in
//! that box can use those accounts. Kybern never sees a login, only which agents there are.
//!
//! A service whose sign-ins bring a GitHub login along is asked for none of them while the user keeps that login out of
//! sandboxes ([`held_back`]).
//!
//! A service that can't list them is tried instead. What a try showed is remembered for a while, so that people who have
//! none there keep the fast start from a prepared box.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::Result;
use chrono::{DateTime, Utc};
use kybern_protocol::SandboxSignInPreference::Automatic;
use kybern_protocol::*;
use kybern_store::{SandboxBoxRow, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::service::{BoxCommand, BoxInfo, Capabilities, SandboxService, ServiceError, ServiceErrorKind};
use super::super::{services, systems, worker};
use super::{github, prefer_in, prefers};
use crate::state::AppState;

/// How long "the service has none" counts when only a look into a box said so.
const LOOKED: chrono::Duration = chrono::Duration::days(1);
/// Looks into a new box before what is missing is taken as missing: a service writes logins while the box starts.
const LOOKS: u32 = 4;

/// What is known about one service, in the `data` of its row.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Known {
    agents: BTreeMap<ProviderKind, bool>,
    /// The service itself said it. Otherwise a new box showed it.
    told: bool,
    at: DateTime<Utc>,
}

const KNOWN: &str = "sign_ins";
/// In the `data` of a box: the agents whose sign-in at the service it has.
const IN_BOX: &str = "service_sign_ins";
/// In the `data` of a box: when an agent's sign-in at the service was refused there, in milliseconds.
const ENDED: &str = "service_sign_ins_ended";
/// In the `data` of a box: the sign-in the user chose for an agent when the box was made, by agent.
const CHOSEN: &str = "sign_in_from";

fn known(store: &Store, service: &str) -> Option<Known> {
    serde_json::from_value(store.sandbox_service(service).ok()??.data.get(KNOWN)?.clone()).ok()
}

/// Returns whether it differs from what was known.
fn learn(state: &AppState, service: &str, now: Known) -> Result<bool> {
    let store = &state.store;
    let before = known(store, service);
    let differs = before.as_ref().is_none_or(|before| (&before.agents, before.told) != (&now.agents, now.told));
    let mut row = match store.sandbox_service(service)? {
        Some(row) => row,
        // Its key came from another machine and wasn't checked here yet.
        None if state.sandboxes.service(service).is_ok() => services::connect::new_row(service),
        // It was disconnected meanwhile.
        None => return Ok(false),
    };
    if !row.data.is_object() {
        row.data = serde_json::json!({});
    }
    row.data[KNOWN] = serde_json::to_value(now)?;
    store.sandbox_service_put(&row)?;
    Ok(differs)
}

/// Whether the service has a sign-in for `agent`; `None` when nobody can say.
pub fn has(state: &AppState, service: &dyn SandboxService, agent: ProviderKind) -> Option<bool> {
    if !service.capabilities().service_sign_ins.contains(&agent) {
        return Some(false);
    }
    let known = known(&state.store, service.id())?;
    let fresh = known.told || state.sandboxes.now() - known.at < LOOKED;
    known.agents.get(&agent).copied().filter(|there| *there || fresh)
}

/// Ask the service again. A failure only makes what it said earlier less certain: it must not keep a box from starting.
pub async fn refresh(state: &AppState, service: &dyn SandboxService) {
    let can = service.capabilities().service_sign_ins;
    if can.is_empty() {
        return;
    }
    let now = match service.agent_sign_ins().await {
        Ok(Some(there)) => {
            Known { agents: can.iter().map(|agent| (*agent, there.contains(agent))).collect(), told: true, at: state.sandboxes.now() }
        }
        // The service says that it can't tell: what it said before doesn't count any more, nor for another day. A create
        // asks again.
        Ok(None) => match known(&state.store, service.id()) {
            Some(before) if before.told => Known { agents: BTreeMap::new(), told: false, at: state.sandboxes.now() },
            _ => return,
        },
        Err(error) => {
            tracing::info!(target: "kybern::sandbox", service = service.id(), %error, "could not ask a service for its agent sign-ins");
            match known(&state.store, service.id()) {
                Some(before) if before.told => Known { told: false, ..before },
                _ => return,
            }
        }
    };
    match learn(state, service.id(), now) {
        Ok(true) => state.sandboxes.sign_ins_changed(),
        Ok(false) => {}
        Err(error) => tracing::warn!(target: "kybern::sandbox", %error, "could not keep what a service said about its agent sign-ins"),
    }
}

/// A new box showed which of `asked` the service has.
fn seen(state: &AppState, service: &str, asked: &BTreeSet<ProviderKind>, there: &BTreeSet<ProviderKind>) {
    let mut now = known(&state.store, service).unwrap_or_default();
    if now.told {
        // What the service said itself is better than what one box lacks, but a box that has a sign-in proves it there.
        let proved: Vec<_> = there.iter().copied().filter(|agent| now.agents.get(agent) == Some(&false)).collect();
        if proved.is_empty() {
            return;
        }
        now.agents.extend(proved.into_iter().map(|agent| (agent, true)));
        now.told = false;
    } else {
        now.agents.extend(asked.iter().map(|agent| (*agent, there.contains(agent))));
    }
    now.at = state.sandboxes.now();
    if let Err(error) = learn(state, service, now) {
        tracing::warn!(target: "kybern::sandbox", %error, "could not keep what a new box showed about a service's agent sign-ins");
    }
}

/// The service refused to make a box with `asked`, of which it needed `needed`.
pub fn refused(state: &AppState, service: &str, asked: &BTreeSet<ProviderKind>, needed: &BTreeSet<ProviderKind>) {
    // With several it isn't said which one was missing.
    match needed.len() {
        0 => seen(state, service, asked, &BTreeSet::new()),
        1 => seen(state, service, needed, &BTreeSet::new()),
        _ => {}
    }
}

/// Whether the service's sign-ins can't be used, because the user turned the GitHub login off and they would bring one.
/// `project`: `None` for all sandboxes.
pub fn held_back(state: &AppState, service: &dyn SandboxService, project: Option<ProjectId>) -> bool {
    service.capabilities().sign_ins_bring_others && github::turned_off(state, project)
}

/// The agents the new box of `row` should be signed in to by its service.
pub async fn wanted(state: &AppState, service: &dyn SandboxService, row: &SandboxBoxRow) -> BTreeSet<ProviderKind> {
    let can = service.capabilities();
    if !systems::takes_service_sign_ins(can.systems, row) || held_back(state, service, Some(row.project_id)) {
        return BTreeSet::new();
    }
    let automatic: Vec<_> = can.service_sign_ins.iter().copied().filter(|agent| prefer_in(state, *agent, row) == Automatic).collect();
    if automatic.is_empty() {
        return BTreeSet::new();
    }
    refresh(state, service).await;
    let told = known(&state.store, service.id()).is_some_and(|known| known.told);
    // Where a refusal costs nothing, it is asked each time: somebody may just have connected the agent.
    let asks_anyway = can.names_sign_ins && !told;
    automatic.into_iter().filter(|agent| asks_anyway || has(state, service, *agent) != Some(false)).collect()
}

/// Whether new boxes of `project` at `service` are made as copies of its prepared box. One that gets sign-ins of the
/// service is made empty, since a copy never has them ([`super::give::ask_service`]); when that the service has them is
/// not known yet, it may well be a copy.
pub async fn copied(state: &AppState, service: &dyn SandboxService, project: ProjectId) -> bool {
    // As the settings say it: a choice for one box is only known with that box.
    let row = SandboxBoxRow::new(service.id(), project, "", state.sandboxes.now());
    let wanted = wanted(state, service, &row).await;
    !wanted.iter().any(|agent| has(state, service, *agent) == Some(true))
}

// ---- one box ----

/// The agents whose sign-in at the service this box has. `None`: nobody looked yet.
pub fn in_box(row: &SandboxBoxRow) -> Option<BTreeSet<ProviderKind>> {
    serde_json::from_value(row.data.get(IN_BOX)?.clone()).ok()
}

/// The sign-in the user chose for `agent` in this box. `None`: the settings say it.
pub fn chosen(row: &SandboxBoxRow, agent: ProviderKind) -> Option<SandboxSignInFrom> {
    serde_json::from_value(row.data.get(CHOSEN)?.get(agent.as_str())?.clone()).ok()
}

pub fn choose(row: &mut SandboxBoxRow, agent: ProviderKind, from: SandboxSignInFrom) {
    if !row.data[CHOSEN].is_object() {
        row.data[CHOSEN] = serde_json::json!({});
    }
    row.data[CHOSEN][agent.as_str()] = serde_json::json!(from);
}

/// Find out what a new box really has, once, and keep it with the box. Before its daemon starts, so that the daemon and
/// its agents have what this look has seen.
pub async fn look(state: &AppState, service: &dyn SandboxService, row: &SandboxBoxRow, info: &BoxInfo) -> Result<(), ServiceError> {
    if in_box(row).is_some() {
        return Ok(());
    }
    let can: BTreeSet<_> = service.capabilities().service_sign_ins.iter().copied().collect();
    let there = match &info.service_sign_ins {
        Some(there) => there.clone(),
        None => {
            let expected = known(&state.store, service.id()).filter(|known| known.told).map(|known| known.agents).unwrap_or_default();
            let mut there = BTreeSet::new();
            for tries in 1..=LOOKS {
                let shown = service.run(&info.id, &look_command(&can)).await?;
                let shown = String::from_utf8_lossy(&shown.stdout).into_owned();
                there = can.iter().copied().filter(|agent| shown.lines().any(|line| line == agent.as_str())).collect();
                let all = expected.iter().all(|(agent, there_is)| !there_is || there.contains(agent));
                if (all && !there.is_empty()) || tries == LOOKS {
                    break;
                }
                tokio::time::sleep(worker::backoff(state, tries)).await;
            }
            there
        }
    };
    // Whether it was asked for some: one made without them says nothing about the service.
    if info.service_sign_ins.as_ref().is_none_or(|there| !there.is_empty()) {
        let asked = can.into_iter().filter(|agent| there.contains(agent) || prefer_in(state, *agent, row) == Automatic).collect();
        seen(state, service.id(), &asked, &there);
    }
    let there = serde_json::to_value(&there).unwrap_or_default();
    state
        .store
        .sandbox_box_update(row.id, |row| row.data[IN_BOX] = there)
        .map(drop)
        .map_err(|error| ServiceError::new(ServiceErrorKind::Other, format!("{error:#}")))
}

/// Prints the agents that find a login in the box. It names them and nothing else: no value leaves the box.
fn look_command(agents: &BTreeSet<ProviderKind>) -> BoxCommand {
    let mut script = String::from("some() { for value; do [ -n \"$value\" ] && return 0; done; return 1; }\n");
    for agent in agents {
        let (more, file) = match agent {
            ProviderKind::ClaudeCode => (None, ".claude/.credentials.json"),
            ProviderKind::Codex => (None, ".codex/auth.json"),
            ProviderKind::Opencode => (Some(OPENCODE_KEY), ".local/share/opencode/auth.json"),
            ProviderKind::Pi => (None, ".pi/agent/auth.json"),
            // No service signs these in: a pi or OpenCode sign-in there is not one of Oh My Pi's.
            ProviderKind::Omp | ProviderKind::Cursor | ProviderKind::Antigravity | ProviderKind::Acp => continue,
        };
        let variables = crate::provider_accounts::credential_keys(*agent).iter().copied().chain(more);
        let values: Vec<_> = variables.map(|name| format!("\"${name}\"")).collect();
        script.push_str(&format!("if some {} || [ -s \"$HOME/{file}\" ]; then echo {}; fi\n", values.join(" "), agent.as_str()));
    }
    BoxCommand::new(["sh", "-c", &script])
}

/// What signs OpenCode in to its own service.
pub const OPENCODE_KEY: &str = "OPENCODE_API_KEY";

/// The agent's sign-in at the service was refused in this box, or works.
pub fn note_ended(state: &AppState, row: &SandboxBoxRow, agent: ProviderKind, ended: bool) -> Result<()> {
    if ended_at(row, agent).is_some() == ended {
        return Ok(());
    }
    let now = if ended { Value::from(Utc::now().timestamp_millis()) } else { Value::Null };
    state
        .store
        .sandbox_box_update(row.id, |row| {
            if !row.data[ENDED].is_object() {
                row.data[ENDED] = serde_json::json!({});
            }
            row.data[ENDED][agent.as_str()] = now;
        })
        .map(drop)
}

pub fn ended_at(row: &SandboxBoxRow, agent: ProviderKind) -> Option<i64> {
    row.data.get(ENDED)?.get(agent.as_str())?.as_i64()
}

// ---- what clients see ----

/// `agent` at every connected service that can run it. `ours`: Kybern has a sign-in for it.
pub fn at_services(state: &AppState, agent: ProviderKind, ours: bool) -> Vec<SandboxServiceSignIn> {
    let prefer = prefers(state, agent);
    let view = |service: &dyn SandboxService| {
        let service_has = has(state, service, agent);
        let service_has_it = service_has == Some(true) && !held_back(state, service, None);
        let through = match (prefer, service_has_it, ours) {
            (Automatic, true, _) => SandboxSignInThrough::Service,
            (_, _, true) => SandboxSignInThrough::Kybern,
            _ => SandboxSignInThrough::Nobody,
        };
        SandboxServiceSignIn { service: service.id().into(), through, service_has }
    };
    state.sandboxes.accounts().iter().map(|service| view(service.as_ref())).collect()
}

/// How a new box starts at `service`, as far as its sign-ins decide that.
pub fn start(state: &AppState, service: &dyn SandboxService) -> Option<SandboxStart> {
    let Capabilities { copy, sleep, service_sign_ins, .. } = service.capabilities();
    if !copy || !sleep {
        return Some(SandboxStart::Slow);
    }
    if held_back(state, service, None) {
        return Some(SandboxStart::Fast);
    }
    let automatic = service_sign_ins.iter().filter(|agent| prefers(state, **agent) == Automatic);
    let there: Vec<_> = automatic.map(|agent| has(state, service, *agent)).collect();
    if there.contains(&Some(true)) {
        Some(SandboxStart::Slow)
    } else if there.contains(&None) {
        None
    } else {
        Some(SandboxStart::Fast)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ProviderKind::{ClaudeCode, Codex};

    #[tokio::test]
    async fn a_box_that_has_a_sign_in_proves_it_over_what_the_service_said() {
        let dir = crate::network::testutil::TempDir::new("sandbox-told");
        let state = AppState::initialize_in_memory(&crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap()).unwrap();
        state.store.sandbox_service_put(&services::connect::new_row("instabox")).unwrap();
        let none = Known { agents: [(ClaudeCode, false), (Codex, false)].into(), told: true, at: state.sandboxes.now() };
        learn(&state, "instabox", none.clone()).unwrap();
        // A box without them says nothing against the service.
        seen(&state, "instabox", &[ClaudeCode, Codex].into(), &BTreeSet::new());
        assert_eq!(known(&state.store, "instabox").unwrap(), none);
        // One that got Claude Code's proves that one, and no more.
        seen(&state, "instabox", &[ClaudeCode, Codex].into(), &[ClaudeCode].into());
        let now = known(&state.store, "instabox").unwrap();
        assert_eq!((now.agents[&ClaudeCode], now.agents[&Codex], now.told), (true, false, false));
    }
}
