//! What a project needs in its sandboxes, as the user decided it: `sandboxes.project.get` and `.update`,
//! `sandboxes.sizes`, and the answers to this machine's own cards (`orchestrator::sandbox_cards`).

use std::collections::BTreeSet;
use std::path::Path;

use anyhow::{Context, Result};
use chrono::Utc;
use kybern_protocol::*;
use kybern_store::{BoxThreadRow, PreparedState, Store};
use serde_json::{Value, json};

use super::{refusal, setup};
use crate::orchestrator::Orchestrator;
use crate::orchestrator::provision::detect_env_files;
use crate::state::AppState;

// ---- env files ----

/// The env files that may go to `service`; `None` until the user was asked.
pub fn env_files(store: &Store, project: ProjectId, service: &str) -> Result<Option<Vec<String>>> {
    Ok(store.sandbox_project(project, service)?.and_then(|row| row.env_files))
}

/// The env files a project normally runs with, in any folder. Only these start ticked, so a reflex answer never sends
/// `.env.production` or a file of keys.
pub fn is_usual_env_file(path: &str) -> bool {
    matches!(path.rsplit('/').next(), Some(".env" | ".env.local" | ".env.development" | ".env.development.local"))
}

/// The env files the user still has to be asked about; `allowed` is what the card ticks at first.
pub async fn unasked_env_files(store: &Store, project: &Project, service: &str) -> Result<Vec<SandboxEnvFile>> {
    if env_files(store, project.id, service)?.is_some() {
        return Ok(Vec::new());
    }
    let there = detect_env_files(Path::new(&project.path)).await;
    Ok(there.into_iter().map(|file| SandboxEnvFile { allowed: is_usual_env_file(&file.path), path: file.path, size: file.size }).collect())
}

/// Set on a thread's place in a box (`BoxThreadRow::data`) while its box waits for the project's env files answer.
const WAITS_FOR_ENV_FILES: &str = "waits_for_env_files";

/// Note that `here` waits for the answer about the project's env files at its service.
pub fn waits_for_env_files(store: &Store, here: &BoxThreadRow) -> Result<()> {
    store.sandbox_box_thread_update(here.box_id, here.thread_id, |here| here.data[WAITS_FOR_ENV_FILES] = json!(true)).map(drop)
}

/// The threads whose boxes wait for the env files answer of a project at a service.
fn env_files_waiters(store: &Store, project: ProjectId, service: &str) -> Result<Vec<BoxThreadRow>> {
    let mut waiting = Vec::new();
    for row in store.sandbox_boxes()?.into_iter().filter(|row| row.project_id == project && row.service == service) {
        waiting.extend(store.sandbox_box_threads(row.id)?.into_iter().filter(|here| here.data[WAITS_FOR_ENV_FILES] == json!(true)));
    }
    Ok(waiting)
}

static ASKING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Ask once per project and service, on the topmost thread the person started; every other thread waits for that one
/// answer. `service_name` is the service's own spelling.
pub fn ask_env_files(
    orchestrator: &Orchestrator,
    thread: ThreadId,
    project: &Project,
    service: (&str, &str),
    env_files: Vec<SandboxEnvFile>,
) -> Result<()> {
    // Threads that start together ask together: the look and the card are one step.
    let _one = ASKING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let open = orchestrator.sandbox_cards(SANDBOX_ENV_TOOL, project.id)?;
    if open.iter().any(|card| card.input["service"] == service.0) {
        return Ok(());
    }
    let on = orchestrator.sandbox_card_thread(thread, None)?.unwrap_or(thread);
    let input = SandboxEnvCardInput {
        project_id: project.id,
        project_name: project.name.clone(),
        service: service.0.into(),
        service_name: service.1.into(),
        env_files,
    };
    let summary = format!("Copy env files to {}?", service.1);
    orchestrator.sandbox_card_open(on, SANDBOX_ENV_TOOL, serde_json::to_value(input)?, &summary)
}

pub fn allow_env_files(
    orchestrator: &Orchestrator,
    project: ProjectId,
    service: &str,
    allowed: Vec<String>,
    how: ApprovalDecision,
) -> Result<()> {
    orchestrator.store().sandbox_project_update(project, service, Utc::now(), |row| row.env_files = Some(allowed))?;
    // Every thread that waits for the same answer goes on.
    let mut going_on = BTreeSet::new();
    for card in orchestrator.sandbox_cards(SANDBOX_ENV_TOOL, project)?.iter().filter(|card| card.input["service"] == service) {
        orchestrator.sandbox_card_close(card, how.clone())?;
        going_on.insert(card.thread_id);
    }
    let store = orchestrator.store();
    for here in env_files_waiters(store, project, service)? {
        store.sandbox_box_thread_update(here.box_id, here.thread_id, |here| {
            if let Some(data) = here.data.as_object_mut() {
                data.remove(WAITS_FOR_ENV_FILES);
            }
        })?;
        orchestrator.sandbox_waits_for_answer(here.thread_id, false)?;
        going_on.insert(here.thread_id);
    }
    for thread in going_on {
        orchestrator.sandboxes().message_waits(thread);
    }
    orchestrator.sandboxes().shared.changed.notify_one();
    Ok(())
}

/// Where a project's question goes when the thread it was asked on is archived or leaves its sandbox: the env files
/// question to another thread that waits for it, the setup steps to the thread that worked them out. `None`: nobody
/// else waits, and it is dropped.
pub fn moves_to(orchestrator: &Orchestrator, card: &ApprovalRequest, leaving: ThreadId) -> Result<Option<ThreadId>> {
    let project = || card.input["project_id"].as_str().and_then(|id| id.parse::<ProjectId>().ok());
    let candidates: Vec<ThreadId> = match card.tool_name.as_str() {
        SANDBOX_ENV_TOOL => match (project(), card.input["service"].as_str()) {
            (Some(project), Some(service)) => {
                env_files_waiters(orchestrator.store(), project, service)?.into_iter().map(|here| here.thread_id).collect()
            }
            _ => Vec::new(),
        },
        SANDBOX_SETUP_TOOL => match project() {
            Some(project) => setup::asked(orchestrator.store(), project)?.into_iter().collect(),
            None => Vec::new(),
        },
        _ => Vec::new(),
    };
    for thread in candidates {
        if let Some(to) = orchestrator.sandbox_card_thread(thread, Some(leaving))? {
            return Ok(Some(to));
        }
    }
    Ok(None)
}

// ---- agents ----

/// Whether agents may use sandboxes for the project by themselves.
pub fn agents(store: &Store, project: ProjectId) -> Result<SandboxAgentsPermission> {
    Ok(match store.sandbox_project(project, "")?.and_then(|row| row.agents_allowed) {
        None => SandboxAgentsPermission::Ask,
        Some(true) => SandboxAgentsPermission::Allowed,
        Some(false) => SandboxAgentsPermission::Off,
    })
}

pub fn set_agents(store: &Store, project: ProjectId, may: SandboxAgentsPermission) -> Result<()> {
    let allowed = match may {
        SandboxAgentsPermission::Ask => None,
        SandboxAgentsPermission::Allowed => Some(true),
        SandboxAgentsPermission::Off => Some(false),
    };
    store.sandbox_project_update(project, "", Utc::now(), |row| row.agents_allowed = allowed).map(drop)
}

// ---- cards ----

/// What the user answered to one of this machine's cards.
pub fn answered(orchestrator: &Orchestrator, card: &ApprovalRequest, decision: ApprovalDecision) -> Result<()> {
    if card.tool_name == SANDBOX_LIMIT_TOOL {
        anyhow::ensure!(
            matches!(decision, ApprovalDecision::Submit { .. } | ApprovalDecision::Deny { .. }),
            "allow it once, raise the limit, or decline"
        );
        return super::cost::answered(orchestrator, card, decision);
    }
    let response = match &decision {
        ApprovalDecision::Submit { response } => Some(response),
        ApprovalDecision::Deny { .. } => None,
        _ => anyhow::bail!("choose what is allowed, or decline"),
    };
    if card.tool_name == SANDBOX_ENV_TOOL {
        let asked: SandboxEnvCardInput = serde_json::from_value(card.input.clone())?;
        let chosen: Vec<String> = match response {
            Some(response) => serde_json::from_value(response["env_files"].clone()).context("the answer names no env files")?,
            None => Vec::new(),
        };
        // Only what the card showed.
        let allowed = asked.env_files.into_iter().map(|file| file.path).filter(|path| chosen.contains(path)).collect();
        return allow_env_files(orchestrator, asked.project_id, &asked.service, allowed, decision);
    }
    let asked: SandboxSetupCardInput = serde_json::from_value(card.input.clone())?;
    let (state, steps) = match response {
        Some(response) => (SandboxSetupState::Approved, setup::answered(response).map_err(anyhow::Error::msg)?),
        None => (SandboxSetupState::Declined, Vec::new()),
    };
    decide_setup(orchestrator, asked.project_id, state, steps, decision)
}

/// A card goes without an answer: the next sandbox asks again.
pub fn dropped(orchestrator: &Orchestrator, card: &ApprovalRequest) -> Result<()> {
    if card.tool_name == SANDBOX_SETUP_TOOL {
        let asked: SandboxSetupCardInput = serde_json::from_value(card.input.clone())?;
        setup::set(orchestrator.store(), asked.project_id, &SandboxSetup::default())?;
    }
    Ok(())
}

fn decide_setup(
    orchestrator: &Orchestrator,
    project: ProjectId,
    state: SandboxSetupState,
    steps: Vec<SandboxSetupStep>,
    how: ApprovalDecision,
) -> Result<()> {
    let setup = SandboxSetup { state, steps, decided_at: Some(Utc::now()) };
    take_setup(orchestrator, project, &setup, how)
}

/// The user decided this, here or on another machine.
pub fn take_setup(orchestrator: &Orchestrator, project: ProjectId, setup: &SandboxSetup, how: ApprovalDecision) -> Result<()> {
    setup::set(orchestrator.store(), project, setup)?;
    setup_changed(orchestrator, project, how)
}

/// The next sandbox's agent works the steps out again.
pub fn forget_setup(orchestrator: &Orchestrator, project: ProjectId) -> Result<()> {
    setup::set(orchestrator.store(), project, &SandboxSetup::default())?;
    setup::ask_nobody(orchestrator.store(), project)?;
    setup_changed(orchestrator, project, ApprovalDecision::Deny { reason: None })
}

fn setup_changed(orchestrator: &Orchestrator, project: ProjectId, how: ApprovalDecision) -> Result<()> {
    for card in orchestrator.sandbox_cards(SANDBOX_SETUP_TOOL, project)? {
        orchestrator.sandbox_card_close(&card, how.clone())?;
    }
    orchestrator.sandboxes().preparing.changed(project);
    orchestrator.sandboxes().shared.changed.notify_one();
    Ok(())
}

// ---- for clients ----

fn find(state: &AppState, id: ProjectId) -> Result<Project, RpcError> {
    state.store.project_get(id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))
}

/// `sandboxes.project.get`.
pub async fn get(state: &AppState, params: SandboxProjectGetParams) -> Result<SandboxProjectInfo, RpcError> {
    let project = find(state, params.project_id)?;
    let allowed = env_files(&state.store, project.id, &params.service).map_err(RpcError::internal)?;
    let there = detect_env_files(Path::new(&project.path)).await;
    let is_allowed = |path: &String| allowed.as_ref().is_some_and(|allowed| allowed.contains(path));
    let env_files =
        there.into_iter().map(|file| SandboxEnvFile { allowed: is_allowed(&file.path), path: file.path, size: file.size }).collect();
    let rows = state.store.sandbox_prepared(Some((project.id, &params.service))).map_err(RpcError::internal)?;
    let usable = rows.iter().find(|row| matches!(row.state, PreparedState::Ready | PreparedState::Stale));
    let prepared = (!rows.is_empty()).then(|| SandboxPrepared {
        ready: usable.is_some(),
        building: rows.iter().any(|row| row.state == PreparedState::Building),
        built_at: usable.and_then(|row| row.built_at),
        problem: rows.first().filter(|row| row.state == PreparedState::Failed).and_then(|row| row.problem.clone()),
    });
    Ok(SandboxProjectInfo {
        project_id: project.id,
        service: params.service,
        setup: setup::of(&state.store, project.id).map_err(RpcError::internal)?,
        env_files,
        env_files_decided: allowed.is_some(),
        agents: agents(&state.store, project.id).map_err(RpcError::internal)?,
        prepared,
    })
}

/// `sandboxes.project.update`.
pub async fn update(state: &AppState, params: SandboxProjectUpdateParams) -> Result<SandboxProjectInfo, RpcError> {
    let project = find(state, params.project_id)?;
    let orchestrator = &state.orchestrator;
    let chosen = |response: Value| ApprovalDecision::Submit { response };
    if let Some(steps) = &params.setup {
        check_setup_steps(steps).map_err(RpcError::invalid_params)?;
    }
    if let Some(may) = params.agents {
        set_agents(&state.store, project.id, may).map_err(RpcError::internal)?;
        state.sandboxes.shared.changed.notify_one();
    }
    if let Some(mut allowed) = params.env_files {
        let there = detect_env_files(Path::new(&project.path)).await;
        if let Some(unknown) = allowed.iter().find(|path| there.iter().all(|file| file.path != **path)) {
            return Err(RpcError::invalid_params(format!("{unknown} is not an env file of this project")));
        }
        // One that was allowed on a machine that has it, and that nobody could choose here.
        let before = env_files(&state.store, project.id, &params.service).map_err(RpcError::internal)?.unwrap_or_default();
        allowed.extend(before.into_iter().filter(|path| there.iter().all(|file| file.path != *path)));
        let how = chosen(json!({ "env_files": allowed }));
        allow_env_files(orchestrator, project.id, &params.service, allowed, how).map_err(RpcError::internal)?;
    }
    if let Some(steps) = params.setup {
        let how = chosen(json!({ "steps": steps }));
        decide_setup(orchestrator, project.id, SandboxSetupState::Approved, steps, how).map_err(RpcError::internal)?;
    } else if params.forget_setup {
        forget_setup(orchestrator, project.id).map_err(RpcError::internal)?;
    }
    get(state, SandboxProjectGetParams { project_id: project.id, service: params.service }).await
}

/// `sandboxes.sizes`.
pub async fn sizes(state: &AppState, params: SandboxSizesParams) -> Result<SandboxSizesResult, RpcError> {
    let sizes = state.sandboxes.sizes(&params.service).await.map_err(|problem| refusal(&problem))?;
    Ok(SandboxSizesResult { sizes })
}
