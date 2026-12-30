//! One set of sandbox settings for a person, whatever machine they look from: `Settings.sandboxes`, what was decided for
//! each project, and which services are connected, kept in step by the user's machines themselves
//! (`peer.sandboxes.sync`). What each machine's sandboxes cost travels with it ([`heard`]).
//!
//! * **Registers.** Signed values like the shared accounts' (`network::accounts_sync`), one per setting. `set|<setting>`
//!   is what the user chose last: the newest `at` wins. A project's settings are named by its repository
//!   (`RepoIdentity::key`), so every checkout of it on every machine has the same ones. A project without a repository
//!   keeps its own.
//! * **Local changes** are found by comparing with what was last in step (the baseline), whatever route made them.
//! * **The first sync** of a machine changes nothing silently for the worse. What it had goes out as
//!   `first|<machine>|<setting>`, and where machines disagree the stricter answer counts ([`stricter`]). It also counts
//!   against something set on other machines before: that is then set anew. A value nobody chose is no answer, with two
//!   exceptions, so that an upgrade never sends a secret from a machine where nobody was asked: env files allowed
//!   elsewhere before are asked about here once more, and where GitHub was off for everything, a project that had it on
//!   elsewhere gets it off.
//! * **Offline** a machine goes on with what it has. Its changes and the others' meet at the next session.
//! * An older Kybern takes no part, and keeps its own settings.
//!
//! The user's GitHub login is not shared, only whether sandboxes may use one: a pasted token was given to one machine
//! (`sign_in::github`), and `gh`'s login belongs to it. Each machine gives its boxes its own.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use chrono::{DateTime, Utc};
use kybern_protocol::methods::PeerSandboxesSync;
use kybern_protocol::*;
use kybern_store::Store;
use serde_json::{Value, json};

use super::{lock, project, setup};
use crate::network::peers::PeerLink;
use crate::network::{Membership, TARGET, keys, ops, spaces};
use crate::state::AppState;

pub mod heard;
mod services;
#[cfg(test)]
mod tests;

pub use services::{disconnected, note_connected};

const REGISTERS: &str = "network.sandboxes.v1";
const BASELINE: &str = "network.sandboxes.base.v1";
const FIELD: &str = "sandbox";
const MAX_REGISTERS: usize = 4096;
const MAX_BODY: usize = 64 * 1024;
/// How long an answer about money or a service waits for the other machines. They usually need a few milliseconds.
const FRESH_WAIT: Duration = Duration::from_secs(3);

type Registers = BTreeMap<String, OpEnvelope>;

/// What this daemon keeps in memory about it.
#[derive(Default)]
pub struct Shared {
    /// Something was decided here: the others hear it now rather than at the next pass.
    pub changed: tokio::sync::Notify,
    /// The registers each machine has, for the session it was learned in.
    known: Mutex<HashMap<MachineId, (Instant, BTreeSet<String>)>>,
    keys_sent: services::Sent,
    /// The time zone clients last counted a month in.
    zone: Mutex<Option<String>>,
}

// ---- the settings ----

/// One shared setting.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Setting {
    Enabled,
    Github,
    Limit,
    MaxSandboxes,
    MaxCpus,
    MaxChildren,
    /// Whether a service is connected. Only ever said by connecting and disconnecting ([`services`]).
    Service(String),
    Setup(String),
    Agents(String),
    ProjectGithub(String),
    EnvFiles {
        service: String,
        repo: String,
    },
}

const GLOBAL: [Setting; 6] =
    [Setting::Enabled, Setting::Github, Setting::Limit, Setting::MaxSandboxes, Setting::MaxCpus, Setting::MaxChildren];

fn repo_name(text: &str) -> Option<String> {
    (!text.is_empty() && text.len() <= 300 && !text.contains('|')).then(|| text.to_string())
}

fn service_name(text: &str) -> Option<String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
    (!text.is_empty() && text.len() <= 64 && text.chars().all(plain)).then(|| text.to_string())
}

impl Setting {
    fn name(&self) -> String {
        match self {
            Self::Enabled => "enabled".into(),
            Self::Github => "github".into(),
            Self::Limit => "limit".into(),
            Self::MaxSandboxes => "max_sandboxes".into(),
            Self::MaxCpus => "max_cpus".into(),
            Self::MaxChildren => "max_children".into(),
            Self::Service(service) => format!("service:{service}"),
            Self::Setup(repo) => format!("setup:{repo}"),
            Self::Agents(repo) => format!("agents:{repo}"),
            Self::ProjectGithub(repo) => format!("project_github:{repo}"),
            Self::EnvFiles { service, repo } => format!("env:{service}:{repo}"),
        }
    }

    fn parse(name: &str) -> Option<Self> {
        if let Some(global) = GLOBAL.into_iter().find(|setting| setting.name() == name) {
            return Some(global);
        }
        let (kind, rest) = name.split_once(':')?;
        Some(match kind {
            "service" => Self::Service(service_name(rest)?),
            "setup" => Self::Setup(repo_name(rest)?),
            "agents" => Self::Agents(repo_name(rest)?),
            "project_github" => Self::ProjectGithub(repo_name(rest)?),
            "env" => {
                let (service, repo) = rest.split_once(':')?;
                Self::EnvFiles { service: service_name(service)?, repo: repo_name(repo)? }
            }
            _ => return None,
        })
    }

    /// Whether `value` can be used as it is. `null` is always "nobody chose".
    fn fits(&self, value: &Value) -> bool {
        if value.is_null() {
            return !matches!(self, Self::Service(_));
        }
        match self {
            Self::Enabled => value == &json!(false),
            Self::Github | Self::ProjectGithub(_) | Self::Service(_) => value.is_boolean(),
            Self::Limit => {
                serde_json::from_value::<SandboxMonthlyLimit>(value.clone()).is_ok_and(|limit| super::cost::check_limit(&limit).is_ok())
            }
            Self::MaxSandboxes | Self::MaxCpus | Self::MaxChildren => value.as_u64().is_some_and(|count| count <= 100_000),
            Self::Agents(_) => matches!(value.as_str(), Some("allowed" | "off")),
            Self::Setup(_) => serde_json::from_value::<SandboxSetup>(value.clone())
                .is_ok_and(|setup| setup::steps(&setup).is_some() && check_setup_steps(&setup.steps).is_ok()),
            Self::EnvFiles { .. } => paths(value).is_some_and(|paths| paths.len() <= 200 && paths.iter().all(|path| is_inside(path))),
        }
    }

    /// The answer lets something happen that would otherwise be asked about.
    fn allows(&self, value: &Value) -> bool {
        match self {
            Self::Github | Self::ProjectGithub(_) => value == &json!(true),
            Self::Agents(_) => value == "allowed",
            Self::Setup(_) => value["state"] == "approved",
            Self::EnvFiles { .. } => value.as_array().is_some_and(|files| !files.is_empty()),
            _ => false,
        }
    }
}

fn paths(value: &Value) -> Option<BTreeSet<String>> {
    serde_json::from_value(value.clone()).ok()
}

/// A path of a file inside the project, as `detect_env_files` writes them.
fn is_inside(path: &str) -> bool {
    !path.is_empty() && path.len() <= 1024 && !path.contains(['\\', '\0']) && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

/// The answer that allows less, for two machines that disagree at the first sync. The order they come in doesn't matter.
fn stricter(setting: &Setting, one: &Value, other: &Value) -> Value {
    if one.is_null() || other.is_null() || one == other {
        return if one.is_null() { other.clone() } else { one.clone() };
    }
    let first = |ahead: bool| if ahead { one.clone() } else { other.clone() };
    // Without a reason to prefer one, every machine still has to choose the same.
    let settle = || {
        let (one, other) = (one.to_string(), other.to_string());
        first(one <= other)
    };
    match setting {
        Setting::Enabled | Setting::Github | Setting::ProjectGithub(_) | Setting::Service(_) => json!(false),
        Setting::MaxSandboxes | Setting::MaxCpus | Setting::MaxChildren => first(one.as_u64() <= other.as_u64()),
        // Amounts in two currencies can't be compared, so the smaller number has to do.
        Setting::Limit => match one["micros"].as_i64().cmp(&other["micros"].as_i64()) {
            std::cmp::Ordering::Equal => settle(),
            order => first(order.is_lt()),
        },
        Setting::Agents(_) => json!("off"),
        Setting::Setup(_) => {
            let declined = |value: &Value| value["state"] == "declined";
            let at = |value: &Value| value["decided_at"].as_str().and_then(|at| at.parse::<DateTime<Utc>>().ok());
            match (declined(one), declined(other)) {
                (true, false) => one.clone(),
                (false, true) => other.clone(),
                _ if at(one) == at(other) => settle(),
                _ => first(at(one) > at(other)),
            }
        }
        Setting::EnvFiles { .. } => match (paths(one), paths(other)) {
            (Some(one), Some(other)) => json!(one.intersection(&other).collect::<Vec<_>>()),
            _ => json!([]),
        },
    }
}

/// The same for a machine that meets something set before. `null` was a choice there: ask, or no limit.
fn stricter_than_set(setting: &Setting, here: &Value, set: &Value) -> Value {
    if set.is_null() && setting.allows(here) { Value::Null } else { stricter(setting, here, set) }
}

// ---- where this machine keeps them ----

/// A setting as this machine has it: for every sandbox, or for one of its projects.
struct Slot {
    setting: Setting,
    project: Option<ProjectId>,
    value: Value,
}

impl Slot {
    fn key(&self) -> String {
        match self.project {
            Some(project) => format!("{}|{project}", self.setting.name()),
            None => self.setting.name(),
        }
    }
}

/// `null` for what is as it comes: nobody chose that.
fn global(settings: &SandboxSettings, setting: &Setting) -> Value {
    let usual = SandboxAgentSettings::default();
    let chosen = |now: u32, usual: u32| if now == usual { Value::Null } else { json!(now) };
    match setting {
        Setting::Enabled if !settings.enabled => json!(false),
        Setting::Github => json!(settings.github),
        Setting::Limit => json!(settings.monthly_limit),
        Setting::MaxSandboxes => chosen(settings.agents.max_sandboxes, usual.max_sandboxes),
        Setting::MaxCpus => chosen(settings.agents.max_cpus, usual.max_cpus),
        Setting::MaxChildren => chosen(settings.agents.max_children, usual.max_children),
        _ => Value::Null,
    }
}

fn set_global(settings: &mut SandboxSettings, setting: &Setting, value: &Value) {
    let usual = SandboxAgentSettings::default();
    let count = |usual: u32| value.as_u64().and_then(|count| u32::try_from(count).ok()).unwrap_or(usual);
    match setting {
        Setting::Enabled => settings.enabled = value != &json!(false),
        Setting::Github => settings.github = value.as_bool(),
        Setting::Limit => settings.monthly_limit = serde_json::from_value(value.clone()).unwrap_or_default(),
        Setting::MaxSandboxes => settings.agents.max_sandboxes = count(usual.max_sandboxes),
        Setting::MaxCpus => settings.agents.max_cpus = count(usual.max_cpus),
        Setting::MaxChildren => settings.agents.max_children = count(usual.max_children),
        _ => {}
    }
}

/// One name for a project on every machine, `None` until its repositories are known. A group's covers all of them and
/// where each one is, since setup steps and env files are written by those paths, and it is never one of a repository.
pub fn key_of(store: &Store, project: &Project) -> Result<Option<String>> {
    if project.kind != ProjectKind::Group {
        return Ok(project.repo.as_ref().and_then(RepoIdentity::key));
    }
    let Some(known) = store.project_repo_identity(project.id)? else { return Ok(None) };
    let named = |member: &ProjectMember| Some(format!("{}={}", member.path, known.members.get(&member.path)?.key()?));
    let Some(members) = project.members.iter().map(named).collect::<Option<Vec<_>>>() else { return Ok(None) };
    Ok((!members.is_empty()).then(|| format!("group:{}", &ops::digest_of(&members)[..32])))
}

/// Everything this machine has a value for or could have one for.
fn slots(state: &AppState, all: &Registers) -> Result<Vec<Slot>> {
    let settings = state.settings.get().sandboxes;
    let mut slots: Vec<Slot> =
        GLOBAL.into_iter().map(|setting| Slot { value: global(&settings, &setting), setting, project: None }).collect();
    // Where another machine decided about env files, by repository.
    let mut asked: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for name in all.keys() {
        if let Some(Setting::EnvFiles { service, repo }) = name.rsplit('|').next().and_then(Setting::parse) {
            asked.entry(repo).or_default().insert(service);
        }
    }
    for project in state.store.projects_list()? {
        let Some(repo) = key_of(&state.store, &project)?.and_then(|key| repo_name(&key)) else { continue };
        let id = Some(project.id);
        let rows = state.store.sandbox_project_rows(project.id)?;
        let every = rows.iter().find(|row| row.service.is_empty());
        let decided = every
            .and_then(|row| row.setup.clone())
            .filter(|setup| serde_json::from_value::<SandboxSetup>(setup.clone()).is_ok_and(|setup| setup::steps(&setup).is_some()));
        let agents = every.and_then(|row| row.agents_allowed).map_or(Value::Null, |may| json!(if may { "allowed" } else { "off" }));
        slots.push(Slot { setting: Setting::Setup(repo.clone()), project: id, value: decided.unwrap_or_default() });
        slots.push(Slot { setting: Setting::Agents(repo.clone()), project: id, value: agents });
        let github = json!(settings.github_projects.get(&project.id));
        slots.push(Slot { setting: Setting::ProjectGithub(repo.clone()), project: id, value: github });
        let mut services = asked.get(&repo).cloned().unwrap_or_default();
        services.extend(rows.iter().filter(|row| !row.service.is_empty()).map(|row| row.service.clone()));
        for service in services {
            let files = rows.iter().find(|row| row.service == service).and_then(|row| row.env_files.clone());
            let files = files.map(|files| files.into_iter().collect::<BTreeSet<_>>());
            slots.push(Slot { setting: Setting::EnvFiles { service, repo: repo.clone() }, project: id, value: json!(files) });
        }
    }
    slots.retain(|slot| slot.setting.fits(&slot.value));
    Ok(slots)
}

/// Take `value` in for a project, as if the user had decided it here: open questions about it are answered.
fn set_for_project(state: &AppState, project: ProjectId, setting: &Setting, value: &Value) -> Result<()> {
    let orchestrator = &state.orchestrator;
    match setting {
        Setting::Agents(_) => {
            let may = match value.as_str() {
                Some("allowed") => SandboxAgentsPermission::Allowed,
                Some("off") => SandboxAgentsPermission::Off,
                _ => SandboxAgentsPermission::Ask,
            };
            project::set_agents(&state.store, project, may)
        }
        Setting::Setup(_) => match serde_json::from_value::<Option<SandboxSetup>>(value.clone())? {
            Some(decided) => {
                let how = match decided.state {
                    SandboxSetupState::Declined => ApprovalDecision::Deny { reason: None },
                    _ => ApprovalDecision::Submit { response: json!({ "steps": decided.steps }) },
                };
                project::take_setup(orchestrator, project, &decided, how)
            }
            None => project::forget_setup(orchestrator, project),
        },
        Setting::EnvFiles { service, .. } => match paths(value) {
            Some(files) => {
                let how = ApprovalDecision::Submit { response: json!({ "env_files": files }) };
                project::allow_env_files(orchestrator, project, service, files.into_iter().collect(), how)
            }
            None => state.store.sandbox_project_update(project, service, Utc::now(), |row| row.env_files = None).map(drop),
        },
        _ => Ok(()),
    }
}

// ---- registers ----

fn parse(register: &OpEnvelope) -> Result<SpaceField> {
    Ok(serde_json::from_str(&register.body)?)
}

type Stamp = (DateTime<Utc>, u64, String, String);

fn stamp(register: &OpEnvelope) -> Option<Stamp> {
    parse(register).ok().map(|field| (field.at, field.lamport, register.signer.clone(), register.id.clone()))
}

fn value_of(all: &Registers, name: &str) -> Option<Value> {
    Some(parse(all.get(name)?).ok()?.value)
}

fn set_name(setting: &Setting) -> String {
    format!("set|{}", setting.name())
}

fn first_name(machine: &str, setting: &Setting) -> String {
    format!("first|{machine}|{}", setting.name())
}

/// The setting a register is about, when `signer` may write it.
fn about(name: &str, signer: &str) -> Option<Setting> {
    if let Some(setting) = name.strip_prefix("set|") {
        return Setting::parse(setting);
    }
    let (machine, setting) = name.strip_prefix("first|")?.split_once('|')?;
    Setting::parse(setting).filter(|_| machine == signer)
}

/// What counts for `setting`: what was set last, else the strictest of what the machines had. `null`: nobody chose.
fn agreed(all: &Registers, setting: &Setting) -> Value {
    if let Some(set) = value_of(all, &set_name(setting)) {
        return set;
    }
    let name = setting.name();
    let had = all.keys().filter(|key| key.strip_prefix("first|").and_then(|key| key.split_once('|')).is_some_and(|(_, had)| had == name));
    had.filter_map(|name| value_of(all, name)).fold(Value::Null, |one, other| stricter(setting, &one, &other))
}

fn registers(state: &AppState) -> Result<Registers> {
    Ok(state.store.meta_get(REGISTERS)?.map(|text| serde_json::from_str(&text)).transpose()?.unwrap_or_default())
}

fn baseline(state: &AppState) -> Result<BTreeMap<String, Value>> {
    Ok(state.store.meta_get(BASELINE)?.map(|text| serde_json::from_str(&text)).transpose()?.unwrap_or_default())
}

fn keep<T: serde::Serialize + PartialEq>(state: &AppState, key: &str, before: &T, now: &T) -> Result<()> {
    if before != now { state.store.meta_set(key, &serde_json::to_string(now)?) } else { Ok(()) }
}

fn active(state: &AppState) -> Option<&Membership> {
    state.network.membership().map(Arc::as_ref).filter(|m| m.self_is_member() && !m.key_mismatch())
}

/// Write one register, newer than the one it replaces also when this machine's clock is behind.
fn write(membership: &Membership, all: &mut Registers, name: String, value: Value) -> Result<()> {
    if !all.contains_key(&name) && all.len() >= MAX_REGISTERS {
        return Ok(());
    }
    let before = all.get(&name).and_then(stamp);
    let now = Utc::now();
    let field = SpaceField {
        network_id: membership.network_id().context("no network")?,
        lamport: before.as_ref().map_or(1, |(_, lamport, ..)| lamport + 1),
        entity: name.clone(),
        field: FIELD.into(),
        value,
        at: before.map_or(now, |(at, ..)| now.max(at + chrono::Duration::microseconds(1))),
    };
    let body = serde_json::to_string(&field)?;
    // Another machine wouldn't take it.
    if body.len() <= MAX_BODY {
        let signature = B64.encode(membership.keys().sign(&spaces::input(&body)));
        all.insert(name, OpEnvelope { id: ops::op_id(&body), signer: membership.machine_id(), signature, body });
    }
    Ok(())
}

// ---- in step ----

/// Write down what was changed here since the last time.
fn observe(state: &AppState) -> Result<Registers> {
    let before = registers(state)?;
    let Some(membership) = active(state) else { return Ok(before) };
    let mut all = before.clone();
    let base_before = baseline(state)?;
    let mut base = base_before.clone();
    let mut had: BTreeMap<String, (Setting, Value)> = BTreeMap::new();
    let mut met = BTreeSet::new();
    for slot in slots(state, &all)? {
        let (key, name) = (slot.key(), slot.setting.name());
        // Env files have a slot only once somebody decided about them at that service.
        let first_decision = match (&slot.setting, slot.project) {
            (Setting::EnvFiles { repo, .. }, Some(project)) => {
                base.contains_key(&format!("{}|{project}", Setting::Setup(repo.clone()).name()))
            }
            _ => false,
        };
        match base.get(&key).or(first_decision.then_some(&Value::Null)) {
            Some(was) => {
                if *was != slot.value {
                    write(membership, &mut all, set_name(&slot.setting), slot.value.clone())?;
                    base.insert(key, slot.value);
                }
                met.insert(name);
            }
            // It never met the other machines' answers.
            None => {
                let (_, value) = had.entry(name).or_insert((slot.setting.clone(), Value::Null));
                *value = stricter(&slot.setting, value, &slot.value);
            }
        }
    }
    // Connected here before there was anyone to tell.
    for service in services::unsaid(state)? {
        let name = set_name(&Setting::Service(service));
        if !all.contains_key(&name) {
            write(membership, &mut all, name, json!(true))?;
        }
    }
    for (setting, value) in had.into_iter().filter(|(name, _)| !met.contains(name)).map(|(_, had)| had) {
        let name = first_name(&membership.machine_id(), &setting);
        if value_of(&all, &name).unwrap_or_default() != value {
            write(membership, &mut all, name, value)?;
        }
    }
    keep(state, REGISTERS, &before, &all)?;
    keep(state, BASELINE, &base_before, &base)?;
    Ok(all)
}

/// Whether a register from another machine can be believed.
fn check(membership: &Membership, register: &OpEnvelope) -> Result<SpaceField> {
    let network = membership.projection();
    ensure!(register.body.len() <= MAX_BODY && register.id == ops::op_id(&register.body), "invalid hash or size");
    let field = parse(register)?;
    ensure!(field.field == FIELD && field.lamport < i64::MAX as u64, "invalid field");
    ensure!(
        network.network_id.as_ref() == Some(&field.network_id) || network.merged_networks.contains(&field.network_id),
        "it is from another network"
    );
    let signer = network.entry(&register.signer).context("its signer is not a member")?;
    keys::verify_signature(&signer.descriptor.signing_key, &spaces::input(&register.body), &B64.decode(&register.signature)?)?;
    Ok(field)
}

/// Take in what another machine sent, and put it to use here. Called with the exchange lock held.
fn merge(state: &AppState, mut all: Registers, incoming: &[OpEnvelope]) -> Result<Registers> {
    ensure!(incoming.len() <= MAX_REGISTERS, "too many sandbox settings");
    let Some(membership) = active(state) else { return Ok(all) };
    let before = registers(state)?;
    for register in incoming {
        // One that doesn't verify never stops the others.
        let field = match check(membership, register) {
            Ok(field) => field,
            Err(error) => {
                tracing::warn!(target: TARGET, signer = %register.signer, %error, "skipped a sandbox setting that doesn't verify");
                continue;
            }
        };
        // A newer Kybern can have settings this one doesn't know.
        if !about(&field.entity, &register.signer).is_some_and(|setting| setting.fits(&field.value)) {
            continue;
        }
        let room = all.contains_key(&field.entity) || all.len() < MAX_REGISTERS;
        if room && all.get(&field.entity).is_none_or(|old| stamp(old) < stamp(register)) {
            all.insert(field.entity, register.clone());
        }
    }
    let base_before = baseline(state)?;
    let mut base = base_before.clone();
    let mut changes: Vec<(Slot, Value)> = Vec::new();
    // This machine never was in step, and GitHub is off for all of its sandboxes.
    let no_github = !base_before.contains_key(&Setting::Github.name()) && state.settings.get().sandboxes.github == Some(false);
    for mut slot in slots(state, &all)? {
        let key = slot.key();
        let agreed = agreed(&all, &slot.setting);
        let had = slot.value.clone();
        let is_set = all.contains_key(&set_name(&slot.setting));
        if slot.value.is_null() && slot.setting.allows(&agreed) {
            match slot.setting {
                Setting::EnvFiles { .. } if !is_set => {
                    base.insert(key, Value::Null);
                    continue;
                }
                Setting::ProjectGithub(_) if no_github && !base.contains_key(&key) => slot.value = json!(false),
                _ => {}
            }
        }
        let target = match base.get(&key) {
            // Changed while this ran: the next pass sends it.
            Some(was) if *was != slot.value => continue,
            Some(_) => agreed,
            None if slot.value.is_null() => agreed,
            None => {
                let stricter = if is_set { stricter_than_set } else { stricter };
                let target = stricter(&slot.setting, &slot.value, &agreed);
                if target != agreed {
                    write(membership, &mut all, set_name(&slot.setting), target.clone())?;
                }
                target
            }
        };
        slot.value = had;
        if target == slot.value {
            base.insert(key, target);
        } else {
            changes.push((slot, target));
        }
    }
    keep(state, REGISTERS, &before, &all)?;
    use_here(state, changes, &mut base)?;
    keep(state, BASELINE, &base_before, &base)?;
    services::follow(state, &all);
    Ok(all)
}

/// Write `changes` where this machine keeps them. What the user changed meanwhile stays.
fn use_here(state: &AppState, changes: Vec<(Slot, Value)>, base: &mut BTreeMap<String, Value>) -> Result<()> {
    if changes.is_empty() {
        return Ok(());
    }
    let mut taken: Vec<(String, Value)> = Vec::new();
    let saved = state.settings.update(|settings| {
        let mut next = settings.clone();
        for (slot, value) in &changes {
            match (&slot.setting, slot.project) {
                (_, None) => {
                    if global(&settings.sandboxes, &slot.setting) != slot.value {
                        continue;
                    }
                    set_global(&mut next.sandboxes, &slot.setting, value);
                }
                (Setting::ProjectGithub(_), Some(project)) => {
                    if json!(settings.sandboxes.github_projects.get(&project)) != slot.value {
                        continue;
                    }
                    match value.as_bool() {
                        Some(on) => drop(next.sandboxes.github_projects.insert(project, on)),
                        None => drop(next.sandboxes.github_projects.remove(&project)),
                    }
                }
                _ => continue,
            }
            taken.push((slot.key(), value.clone()));
        }
        (next.sandboxes != settings.sandboxes).then_some((next, ()))
    });
    match saved {
        Ok(_) => base.extend(taken),
        // The baseline stays, so the next pass tries again.
        Err(error) => tracing::warn!(target: TARGET, error = format!("{error:#}"), "could not take the shared sandbox settings"),
    }
    for (slot, value) in changes.iter().filter(|(slot, _)| !matches!(slot.setting, Setting::ProjectGithub(_))) {
        let Some(project) = slot.project else { continue };
        match set_for_project(state, project, &slot.setting, value) {
            Ok(()) => drop(base.insert(slot.key(), value.clone())),
            Err(error) => {
                tracing::warn!(target: TARGET, %project, error = format!("{error:#}"), "could not take what was decided for a project's sandboxes")
            }
        }
    }
    if changes.iter().any(|(slot, _)| matches!(slot.setting, Setting::Github | Setting::ProjectGithub(_))) {
        state.sandboxes.sign_ins_changed();
    }
    Ok(())
}

// ---- the exchange ----

/// `peer.sandboxes.sync`.
pub async fn serve(state: &AppState, params: PeerSandboxesSyncParams) -> Result<PeerSandboxesSyncResult, RpcError> {
    if let Some((since, until)) = params.between {
        let boxes = heard::boxes(state, since, until, params.time_zone.as_deref()).map_err(RpcError::internal)?.into_values().collect();
        return Ok(PeerSandboxesSyncResult { between: Some(boxes), ..Default::default() });
    }
    let _one = state.network.spaces_lock.lock().await;
    let local = observe(state).map_err(RpcError::internal)?;
    let all = merge(state, local, &params.fields).map_err(RpcError::invalid_params)?;
    let report = heard::own(state, params.time_zone.as_deref()).map_err(RpcError::internal)?;
    let ids = all.values().map(|register| register.id.clone()).collect();
    let fields = all.into_values().filter(|register| !params.ids.contains(&register.id)).collect();
    Ok(PeerSandboxesSyncResult { ids, fields, report: Some(report), between: None })
}

fn understands(state: &AppState, link: &PeerLink) -> bool {
    let presence = state.network.peers.status(&link.machine_id).presence;
    presence.is_some_and(|presence| presence.features.iter().any(|feature| feature == features::SANDBOX_SETTINGS_V1))
}

/// Get in step with one machine, and hear what its sandboxes cost.
pub async fn sync(state: &AppState, link: &Arc<PeerLink>) {
    if !understands(state, link) {
        return;
    }
    let local = {
        let _one = state.network.spaces_lock.lock().await;
        observe(state)
    };
    let Ok(local) = local else { return };
    let known = lock(&state.sandboxes.shared.known).get(&link.machine_id).filter(|(opened, _)| *opened == link.opened_at).cloned();
    let known = known.map(|(_, ids)| ids).unwrap_or_default();
    let params = PeerSandboxesSyncParams {
        time_zone: heard::zone(state),
        ids: local.values().map(|register| register.id.clone()).collect(),
        fields: local.into_values().filter(|register| !known.contains(&register.id)).collect(),
        between: None,
    };
    let answer = match link.call::<PeerSandboxesSync>(params).await {
        Ok(answer) => answer,
        Err(error) => {
            tracing::warn!(target: TARGET, machine = %link.machine_id, code = error.code, error = %error.message, "could not get in step about sandboxes");
            return;
        }
    };
    let merged = {
        let _one = state.network.spaces_lock.lock().await;
        observe(state).and_then(|local| merge(state, local, &answer.fields))
    };
    let all = match merged {
        Ok(all) => all,
        Err(error) => {
            tracing::warn!(target: TARGET, machine = %link.machine_id, error = format!("{error:#}"), "could not take the shared sandbox settings");
            return;
        }
    };
    lock(&state.sandboxes.shared.known).insert(link.machine_id.clone(), (link.opened_at, answer.ids.into_iter().collect()));
    if let Some(report) = answer.report {
        services::send_missing(state, link, &all, &report.connected).await;
        heard::keep(state, &link.machine_id, &report);
    }
}

/// Until the daemon stops: what is decided here reaches the machines that are online at once. The others hear it when they
/// are back.
pub async fn run(state: AppState) {
    let mut settings = state.settings.subscribe();
    let mut before = state.settings.get().sandboxes;
    loop {
        tokio::select! {
            changed = settings.recv() => {
                if matches!(changed, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    return;
                }
                let now = state.settings.get().sandboxes;
                if now == before {
                    continue;
                }
                before = now;
            }
            _ = state.sandboxes.shared.changed.notified() => {}
            _ = state.shutdown.cancelled() => return,
        }
        tokio::select! {
            _ = refresh(&state) => {}
            _ = state.shutdown.cancelled() => return,
        }
    }
}

/// Get in step with every machine that is online, without waiting long for one that hangs.
pub async fn refresh(state: &AppState) {
    let links = state.network.peers.links();
    let _ = tokio::time::timeout(FRESH_WAIT, futures::future::join_all(links.iter().map(|link| sync(state, link)))).await;
}
