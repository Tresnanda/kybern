//! Agents that work in sandboxes for another agent: `kybern_agent_delegate` with workspace `sandbox`.
//!
//! The daemon decides here whether and where such an agent may work. An agent's own words never count: permission is
//! the project's setting or the user's answer to a card, and the limits are the user's settings. How the child's result
//! and branch come back is the second half: a child counts as finished when its last turn is saved on this machine
//! (`crate::sandbox::keep`), so its branch is here even when its box sleeps or is gone.

use std::collections::BTreeMap;

use anyhow::{Result, anyhow, bail, ensure};
use kybern_git::{DiffStat, Repo, work_snapshot};
use kybern_store::{BoxThreadRow, SandboxBoxRow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::delegation::TurnOutcome;
use super::still_working::Finished;
use super::*;
use crate::sandbox::fill::Start;
use crate::sandbox::life::Event;
use crate::sandbox::shared::heard;
use crate::sandbox::{ahead, cost, names, place, project, save, services, systems, worker};

/// The sandbox an agent gets for its children when it names none.
const USUAL: &str = "main";
const MAX_LABEL: usize = 32;
/// The same when its sandbox would cost too much.
const USE_ANOTHER: &str = "Use a sandbox that is awake (kybern_agent_capabilities lists them) or workspace \"worktree\", or ask the user";

/// What `kybern_agent_delegate` said about the sandbox.
pub(super) struct SandboxAsk {
    /// A sandbox's id, the caller's own short name for one, or what the sandbox is called.
    pub sandbox: Option<String>,
    pub service: Option<String>,
    pub size: Option<String>,
    pub system: Option<String>,
}

pub(super) enum Choice {
    Join(Box<SandboxBoxRow>),
    New { service: String, label: String, size: SandboxSizeInfo, system: Option<SandboxSystem> },
}

/// The place of a new thread that an agent asked for.
pub(super) struct AgentPlace {
    pub choice: Choice,
    pub caller: ThreadId,
    /// What the child starts from, by member path; an empty one for a project of one repository.
    pub bases: BTreeMap<String, String>,
    /// Only the box has the commit: its caller works there too.
    pub base_in_box: bool,
}

impl AgentPlace {
    pub fn first_base(&self) -> Option<String> {
        self.bases.values().next().cloned()
    }

    /// The repositories a group's child gets: those its parent has.
    pub fn members_from(&self, parent: &Thread) -> Vec<ThreadMember> {
        let mut members = super::group_git::child_members(parent);
        for member in &mut members {
            member.base_commit = self.bases.get(&member.path).cloned();
            member.missing |= member.included && member.base_commit.is_none();
            member.included &= member.base_commit.is_some();
        }
        members
    }
}

/// The current files of a caller on this machine as commits, by member path.
pub(super) async fn bases_here(parent: &Thread) -> Result<BTreeMap<String, String>> {
    let mut bases = BTreeMap::new();
    for (path, repo) in save::Repos::of(parent, Path::new(&parent.cwd)).each() {
        let base = crate::sandbox::project_files::base_commit(repo).await;
        bases.insert(path.to_string(), base.with_context(|| format!("read the work{}", save::named(path)))?);
    }
    Ok(bases)
}

/// A repository of the project on this machine; an empty path is the project itself.
fn repo_at(project: &Project, member: &str) -> Repo {
    let folder = Path::new(&project.path);
    if member.is_empty() { Repo::new(folder) } else { Repo::new(super::group_git::member_dir(folder, member)) }
}

/// Where a child's branch is on this machine, so that it is only moved from where Kybern put it.
#[derive(Serialize, Deserialize)]
struct HomeBranch {
    name: String,
    commit: String,
}

fn branch_key(thread_id: ThreadId, member: &str) -> String {
    if member.is_empty() { format!("sandbox_branch:{thread_id}") } else { format!("sandbox_branch:{thread_id}:{member}") }
}

pub(super) fn settled_key(thread_id: ThreadId) -> String {
    format!("sandbox_settled:{thread_id}")
}

/// The turn that had not ended when the parent was told that its agent stopped.
fn cut_key(thread_id: ThreadId) -> String {
    format!("sandbox_cut:{thread_id}")
}

fn in_sandbox(thread: &Thread) -> bool {
    thread.delegation.as_ref().is_some_and(|info| info.workspace == DelegationWorkspace::Sandbox)
}

fn is_running(thread: &Thread) -> bool {
    thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running)
}

/// In the meta table: the person was told that `agent` has no sign-in for sandboxes, in that thread. Without a thread, the
/// start of them all.
fn signed_out_key(agent: ProviderKind, thread_id: Option<ThreadId>) -> String {
    format!("sandbox_signed_out:{}:{}", agent.as_str(), thread_id.map(|id| id.to_string()).unwrap_or_default())
}

/// What the caller calls a box it had made.
fn label_of(row: &SandboxBoxRow) -> Option<&str> {
    row.data["label"].as_str()
}

/// Whether people see the box under this name.
fn is_called(row: &SandboxBoxRow, name: &str) -> bool {
    names::shown(&row.name).is_some_and(|shown| shown.to_lowercase() == name.to_lowercase())
}

/// Whether an agent may choose `size`. One that doesn't say what it has is only safe when it is the usual one.
fn may_choose(size: &SandboxSizeInfo, max_cpus: u32) -> bool {
    if size.cpus == 0 { size.default } else { size.cpus <= max_cpus }
}

/// A price as a person reads it.
fn price(micros: i64, currency: Option<&str>) -> String {
    let amount = format!("{:.3}", micros as f64 / 1_000_000.0);
    match currency {
        Some("USD") | None => format!("${amount}"),
        Some(other) => format!("{amount} {other}"),
    }
}

impl Orchestrator {
    // ---- may an agent use sandboxes ----

    /// Why agents of this project can't use sandboxes at all, in words for an agent.
    pub(super) fn sandboxes_unusable(&self, project: &Project) -> Result<Option<String>> {
        let settings = self.inner.settings.get();
        if !settings.sandboxes.enabled {
            return Ok(Some("Sandboxes are turned off. The user can turn them on in Settings → Sandboxes.".into()));
        }
        if self.inner.sandboxes.connected().is_empty() {
            return Ok(Some("No sandbox service is connected. The user can connect one in Settings → Sandboxes.".into()));
        }
        if save::Repos::of_project(project).each().is_empty()
            || (project.kind != ProjectKind::Group && !project.is_git && !project_path_is_git(&project.path))
        {
            return Ok(Some("A sandbox needs a project with a git repository, and this one has none.".into()));
        }
        if project::agents(&self.inner.store, project.id)? == SandboxAgentsPermission::Off {
            return Ok(Some("The user turned sandboxes off for agents in this project (Settings → Sandboxes).".into()));
        }
        Ok(None)
    }

    /// Whether the session of `thread` hears about sandboxes for its agents at all.
    pub(super) fn offers_sandboxes(&self, thread: &Thread) -> bool {
        let project = self.inner.store.project_get(thread.project_id).ok().flatten();
        thread.sandbox.is_none() && project.is_some_and(|project| matches!(self.sandboxes_unusable(&project), Ok(None)))
    }

    /// The user allowed it: for the project, or on a card in this turn. What the agent says about it doesn't count.
    pub(super) async fn sandbox_permission(
        &self,
        caller: &Thread,
        project: &Project,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        choice: &Choice,
    ) -> Result<()> {
        // Its own sandbox runs already, and it can't get to another one.
        if caller.sandbox.is_some() {
            return Ok(());
        }
        let instead = "Use workspace \"worktree\" or \"shared\" instead, or ask the user.";
        match project::agents(&self.inner.store, project.id)? {
            SandboxAgentsPermission::Allowed => return Ok(()),
            SandboxAgentsPermission::Off => {
                bail!("The user turned sandboxes off for agents in this project (Settings → Sandboxes). {instead}")
            }
            SandboxAgentsPermission::Ask => {}
        }
        let service = match choice {
            Choice::Join(row) => &row.service,
            Choice::New { service, .. } => service,
        };
        let limits = self.inner.settings.get().sandboxes.agents;
        let input = SandboxAgentsCardInput {
            project_id: project.id,
            project_name: project.name.clone(),
            service: service.clone(),
            service_name: services::name(service).into(),
            max_sandboxes: limits.max_sandboxes,
            max_cpus: limits.max_cpus,
        };
        let summary = format!("Let agents use sandboxes for {}?", project.name);
        // The card names the service, so its answer is for that one.
        let key = format!("sandbox_agents:{}:{service}", project.id);
        let input = serde_json::to_value(input)?;
        let (_, answer) = self.ask_daemon_approval(caller.id, turn_id, live, key, SANDBOX_AGENTS_TOOL, input, summary, None).await?;
        match answer {
            DaemonAnswer::Decided(ApprovalDecision::AllowOnce) => Ok(()),
            DaemonAnswer::Decided(ApprovalDecision::AllowAlways) => {
                project::set_agents(&self.inner.store, project.id, SandboxAgentsPermission::Allowed)?;
                self.inner.sandboxes.shared.changed.notify_one();
                Ok(())
            }
            DaemonAnswer::Decided(_) => bail!("The user declined sandboxes for agents. Don't ask again. {instead}"),
            DaemonAnswer::TurnEnded => bail!("The turn ended before the user answered. Nothing was started."),
            DaemonAnswer::Pending => {
                bail!("The user hasn't answered yet whether agents may use sandboxes. {}", crate::phones::agent::CALL_AGAIN)
            }
        }
    }

    /// A message wakes a sandbox that sleeps, which costs money again. An agent needs the project's permission for that,
    /// except for its own child, which the user allowed when it started.
    pub(super) fn ensure_agent_may_wake(&self, recipient: &Thread, own_child: bool) -> Result<()> {
        let asleep = self.inner.store.sandbox_box_of(recipient.id)?.is_some_and(|(row, _)| row.state == SandboxBoxState::Asleep);
        let may = project::agents(&self.inner.store, recipient.project_id)?;
        ensure!(
            !asleep || may == SandboxAgentsPermission::Allowed || own_child && may == SandboxAgentsPermission::Ask,
            "The sandbox of that thread sleeps, and waking it costs the user money. Ask the user to write in that thread, or to allow sandboxes for agents in this project (Settings → Sandboxes)."
        );
        if asleep {
            self.sandbox_may_spend("wake that thread's sandbox")?;
        }
        Ok(())
    }

    /// At the user's monthly limit an agent neither makes a sandbox nor wakes one. A person is asked about a new one
    /// (`sandbox::cost::may_create`), and may always wake one.
    pub(super) fn sandbox_may_spend(&self, what: &str) -> Result<()> {
        self.sandbox_may_spend_or(what, USE_ANOTHER)
    }

    /// `instead`: what the agent can do, and last that it can ask the user.
    pub(super) fn sandbox_may_spend_or(&self, what: &str, instead: &str) -> Result<()> {
        let Some(status) = cost::status_now(self)?.filter(|status| status.reached) else { return Ok(()) };
        bail!(
            "Sandboxes reached the user's limit of {} for this month, so agents can't {what}. {instead} to raise the limit in Settings → Sandboxes.",
            cost::shown(&status.limit)
        )
    }

    /// Agents may have one more sandbox: of how many there are, and of what they cost.
    fn ensure_room_for_one_more(&self, instead: &str, instead_of_paying: &str) -> Result<()> {
        let (made, most) = (self.agent_sandboxes()?, self.inner.settings.get().sandboxes.agents.max_sandboxes);
        ensure!(
            made < most,
            "Agents already have {made} sandboxes, the most they may have at once (max {most}; sleeping ones count). {instead} to delete one or to raise the limit in Settings → Sandboxes."
        );
        self.sandbox_may_spend_or("make another one", instead_of_paying)
    }

    /// The size of a sandbox that an agent wants for the phone in it, under the limits for all sandboxes of agents.
    pub(super) async fn phone_sandbox_size(&self, service: &str, system: &SandboxSystemInfo) -> Result<SandboxSizeInfo> {
        self.ensure_room_for_one_more("Ask the user", "Ask the user")?;
        let max_cpus = self.inner.settings.get().sandboxes.agents.max_cpus;
        let sizes = self.inner.sandboxes.sizes_for(service, Some(system.system)).await.map_err(sandbox::SandboxRefusal)?;
        let enough = |size: &&SandboxSizeInfo| {
            system.min_cpus.is_none_or(|least| size.cpus >= least) && system.min_memory_mb.is_none_or(|least| size.memory_mb >= least)
        };
        let fits = sizes.iter().filter(enough).filter(|size| may_choose(size, max_cpus));
        fits.min_by_key(|size| (!size.default, size.price_micros_per_hour.unwrap_or(i64::MAX), size.cpus)).cloned().ok_or_else(|| {
            anyhow!(
                "{} sandboxes need {} CPUs or more at {}, and agents may make sandboxes with at most {max_cpus}. Ask the user to raise the limit on CPUs in Settings → Sandboxes.",
                system.system.name(),
                system.min_cpus.or_else(|| sizes.iter().map(|size| size.cpus).min()).unwrap_or(1),
                services::name(service)
            )
        })
    }

    /// Whether an agent that works in a sandbox has a parent which waits for its result.
    pub(crate) fn works_for_a_parent(&self, thread_id: ThreadId) -> bool {
        self.inner.store.thread_get(thread_id).ok().flatten().is_some_and(|thread| in_sandbox(&thread) && is_running(&thread))
    }

    /// The agents that work in sandboxes now for the thread at the top of `thread`'s tree.
    fn sandbox_children_running(&self, thread: &Thread) -> Result<u32> {
        let mut top = thread.id;
        let mut above = thread.parent_thread_id.filter(|_| thread.delegation.is_some());
        for _ in 0..16 {
            let Some(parent) = above.map(|id| self.inner.store.thread_get(id)).transpose()?.flatten() else { break };
            top = parent.id;
            above = parent.parent_thread_id.filter(|_| parent.delegation.is_some());
        }
        Ok(self.delegation_descendants(top)?.iter().filter(|child| in_sandbox(child) && is_running(child)).count() as u32)
    }

    pub(super) fn ensure_room_in_sandboxes(&self, caller: &Thread) -> Result<()> {
        let (running, most) = (self.sandbox_children_running(caller)?, self.inner.settings.get().sandboxes.agents.max_children);
        ensure!(
            running < most,
            "{running} agents already work in sandboxes for this thread (max {most}). End your turn to be woken with their results, or cancel one with kybern_agent_cancel."
        );
        Ok(())
    }

    /// On all of the user's machines, as far as the others were heard.
    fn agent_sandboxes(&self) -> Result<u32> {
        let here = self.inner.store.sandbox_boxes()?.iter().filter(|row| row.agent_created && row.deleted_at.is_none()).count() as u32;
        Ok(here + heard::agents_have(self))
    }

    // ---- which one ----

    /// The sandbox a child goes to, inside the limits. Nothing is made: ask again under the lock that makes it.
    pub(super) async fn choose_sandbox(&self, caller: &Thread, project: &Project, agent: ProviderKind, ask: &SandboxAsk) -> Result<Choice> {
        let given = |value: &Option<String>| value.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
        let (wanted, service, size) = (given(&ask.sandbox), given(&ask.service), given(&ask.size));
        let system = given(&ask.system)
            .map(|id| {
                let all = systems::for_threads().map(SandboxSystem::id).collect::<Vec<_>>().join(", ");
                let named = SandboxSystem::parse(&id.to_lowercase()).filter(|system| system.holds_threads());
                named.ok_or_else(|| anyhow!("There is no system {id:?}. Pass one of: {all}."))
            })
            .transpose()?;
        self.ensure_room_in_sandboxes(caller)?;
        if caller.sandbox.is_some() {
            let (own, _) = self.inner.store.sandbox_box_of(caller.id)?.ok_or_else(|| anyhow!("Your sandbox is gone. End your turn."))?;
            let is_own = |wanted: String| wanted == own.id.to_string() || is_called(&own, &wanted);
            ensure!(
                service.is_none() && size.is_none() && system.is_none() && wanted.is_none_or(is_own),
                "You work in a sandbox yourself, so the agents you start work in the same one. Leave sandbox, service, size and system out."
            );
            ensure!(own.closing_at.is_none(), "This sandbox is being deleted. End your turn.");
            return Ok(Choice::Join(own.into()));
        }
        if let Some(why) = self.sandboxes_unusable(project)? {
            bail!("{why} Use workspace \"worktree\" or \"shared\" instead.");
        }
        // The usual one is always the caller's own, also when the user has a sandbox that is called so.
        let by_name = wanted.is_some();
        let wanted = wanted.unwrap_or_else(|| USUAL.into());
        let open = |row: &SandboxBoxRow| {
            row.deleted_at.is_none() && row.closing_at.is_none() && row.project_id == project.id && systems::of(row).holds_threads()
        };
        let there = match wanted.parse::<Uuid>() {
            Ok(id) => {
                Some(self.inner.store.sandbox_box(id)?.filter(open).ok_or_else(|| {
                    anyhow!("This project has no sandbox {id} any more. kybern_agent_capabilities lists the ones it has.")
                })?)
            }
            Err(_) => {
                let caller = caller.id.to_string();
                let mine = |row: &SandboxBoxRow| label_of(row) == Some(&wanted) && row.data["caller"] == caller.as_str();
                let boxes: Vec<_> = self.inner.store.sandbox_boxes()?.into_iter().filter(open).collect();
                let there = match boxes.iter().rfind(|row| mine(row)) {
                    None if by_name => {
                        let mut called: Vec<_> = boxes.iter().filter(|row| is_called(row, &wanted)).collect();
                        if called.len() > 1 && service.is_some() {
                            called.retain(|row| service.as_ref() == Some(&row.service));
                        }
                        ensure!(
                            called.len() < 2,
                            "Several sandboxes are called {wanted}. Pass the id of one from kybern_agent_capabilities."
                        );
                        called.pop()
                    }
                    mine => mine,
                };
                ensure!(
                    there.is_some()
                        || wanted.len() <= MAX_LABEL
                            && wanted.chars().all(|char| char.is_ascii_alphanumeric() || matches!(char, '-' | '_')),
                    "sandbox is an id or a name from kybern_agent_capabilities, or a short name of your own for a new sandbox: letters, digits, - and _, at most {MAX_LABEL}."
                );
                there.cloned()
            }
        };
        if let Some(row) = there {
            ensure!(
                service.is_none_or(|service| service == row.service),
                "Sandbox {wanted} is at {}. Leave service out, or use another name for a new sandbox.",
                services::name(&row.service)
            );
            ensure!(
                size.is_none_or(|size| row.size.as_deref() == Some(&size)),
                "Sandbox {wanted} exists already, and its size can't change. Leave size out, or use another name for a new sandbox."
            );
            ensure!(
                system.is_none_or(|system| systems::is(&row, system)),
                "Sandbox {wanted} exists already and runs {}, which can't change. Leave system out, or use another name for a new sandbox.",
                systems::of(&row).name()
            );
            if row.state == SandboxBoxState::Asleep {
                self.sandbox_may_spend(&format!("wake sandbox {wanted}"))?;
            }
            return Ok(Choice::Join(row.into()));
        }
        // One that was made for the project ahead of time, when nothing speaks for another one.
        if !by_name && let Some(row) = ahead::to_join(self, project.id, agent, service.as_deref(), size.as_deref(), system).await? {
            if row.state == SandboxBoxState::Asleep {
                self.sandbox_may_spend("wake a sandbox")?;
            }
            return Ok(Choice::Join(row.into()));
        }
        let limits = self.inner.settings.get().sandboxes.agents;
        let connected = self.inner.sandboxes.connected();
        let service = match service {
            Some(service) if connected.contains(&service) => service,
            None if connected.len() == 1 => connected[0].clone(),
            asked => {
                let wrong = asked.map(|asked| format!("{asked:?} is not connected. ")).unwrap_or_default();
                bail!("{wrong}Pass service, one of: {}.", connected.join(", "))
            }
        };
        let sizes = self.inner.sandboxes.sizes(&service).await.map_err(sandbox::SandboxRefusal)?;
        ensure!(!sizes.is_empty(), "{} offers no sandboxes to this account. Tell the user.", services::name(&service));
        let ids = |some: &dyn Fn(&&SandboxSizeInfo) -> bool| {
            sizes.iter().filter(some).map(|size| size.id.as_str()).collect::<Vec<_>>().join(", ")
        };
        let Some(size) = sizes.iter().find(|one| size.as_ref().map_or(one.default, |id| one.id == *id)) else {
            bail!("{} has no size {:?}. It has: {}.", services::name(&service), size.unwrap_or_default(), ids(&|_| true));
        };
        if !may_choose(size, limits.max_cpus) {
            let has = if size.cpus == 0 { "doesn't say how many it has".into() } else { format!("has {}", size.cpus) };
            let instead = match ids(&|size| may_choose(size, limits.max_cpus)) {
                none if none.is_empty() => String::new(),
                some => format!("Choose one of: {some}. Or "),
            };
            bail!(
                "Agents may make sandboxes with at most {} CPUs, and size {} {has}. {instead}ask the user to raise the limit on CPUs in Settings → Sandboxes.",
                limits.max_cpus,
                size.id
            );
        }
        let request = SandboxRequest { service, box_id: None, new: true, size: Some(size.id.clone()), system, sign_in: None };
        self.sandbox_system(Some(&request), Some(size))?;
        let service = request.service;
        self.ensure_room_for_one_more(
            "Put this agent into one of them (kybern_agent_capabilities lists those of this project), or ask the user",
            USE_ANOTHER,
        )?;
        Ok(Choice::New { service, label: wanted, size: size.clone(), system })
    }

    /// Put a new thread into the sandbox that was chosen for it.
    pub(super) fn attach_agent(&self, thread: &mut Thread, project: &Project, place: &AgentPlace) -> Result<()> {
        let request = match &place.choice {
            Choice::Join(row) => {
                SandboxRequest { service: row.service.clone(), box_id: Some(row.id), new: false, size: None, system: None, sign_in: None }
            }
            Choice::New { service, size, system, .. } => SandboxRequest {
                service: service.clone(),
                box_id: None,
                new: true,
                size: Some(size.id.clone()),
                system: *system,
                sign_in: None,
            },
        };
        let starts: BTreeMap<&String, Start> = place.bases.iter().map(|(path, base)| (path, Start::Commit(base.clone()))).collect();
        let (key, start) = match place.bases.get("") {
            Some(base) => ("start", serde_json::to_value(Start::Commit(base.clone()))?),
            None => ("member_starts", serde_json::to_value(starts)?),
        };
        self.sandbox_attach_with(
            thread,
            project,
            &request,
            |row: &mut SandboxBoxRow| {
                let Choice::New { label, size, .. } = &place.choice else { return };
                row.agent_created = true;
                row.data["label"] = label.clone().into();
                row.data["caller"] = place.caller.to_string().into();
                if let Some(micros) = size.price_micros_per_hour {
                    row.data["price"] = json!({ "micros": micros, "currency": size.currency });
                }
            },
            |here: &mut BoxThreadRow| {
                here.data[key] = start.clone();
                here.data["start_in_box"] = place.base_in_box.into();
            },
        )
    }

    /// The harnesses that an agent in a sandbox may start there. A harness brings its sign-in into the box, so an agent
    /// doesn't choose to: it gets those that somebody outside started a thread with in this box, unless the user allowed
    /// sandboxes for the project's agents.
    pub(super) fn agents_for_boxed(&self, caller: &Thread) -> Result<Vec<ProviderKind>> {
        let store = &self.inner.store;
        if project::agents(store, caller.project_id)? == SandboxAgentsPermission::Allowed {
            return Ok(SANDBOX_AGENTS.to_vec());
        }
        let mut there = HashSet::from([caller.provider.kind]);
        if let Some((row, _)) = store.sandbox_box_of(caller.id)? {
            for place in store.sandbox_box_threads(row.id)? {
                let Some(thread) = store.thread_get(place.thread_id)?.filter(|thread| thread.status != ThreadStatus::Archived) else {
                    continue;
                };
                let parent = thread.parent_thread_id.filter(|_| thread.delegation.is_some());
                let parent = parent.map(|id| store.thread_get(id)).transpose()?.flatten();
                if !parent.is_some_and(|parent| in_sandbox(&parent)) {
                    there.insert(thread.provider.kind);
                }
            }
        }
        Ok(SANDBOX_AGENTS.into_iter().filter(|agent| there.contains(agent)).collect())
    }

    pub(super) fn ensure_boxed_may_start(&self, caller: &Thread, agent: ProviderKind) -> Result<()> {
        let may = self.agents_for_boxed(caller)?;
        ensure!(
            may.contains(&agent),
            "Agents in this sandbox may only start {}: for {agent}, ask the user to start a {agent} thread in this sandbox or to allow sandboxes for agents in this project (Settings → Sandboxes).",
            may.iter().map(|agent| agent.as_str()).collect::<Vec<_>>().join(", ")
        );
        Ok(())
    }

    /// The agent signs in with a sign-in for sandboxes. Without one its box would be made for nothing.
    pub(super) async fn ensure_sandbox_sign_in(
        &self,
        caller: &Thread,
        agent: ProviderKind,
        choice: &Choice,
        project: &Project,
    ) -> Result<()> {
        ensure!(
            SANDBOX_AGENTS.contains(&agent),
            "{agent} can't run in a sandbox yet. Choose another provider: {}.",
            SANDBOX_AGENTS.map(|agent| agent.as_str()).join(", ")
        );
        let row = match choice {
            Choice::Join(row) => (**row).clone(),
            Choice::New { service, system, .. } => {
                let mut row = SandboxBoxRow::new(service, project.id, "", Utc::now());
                systems::set(&mut row, *system);
                row
            }
        };
        self.inner.sandboxes.has_sign_in(agent, row).await.map_err(|problem| {
            self.say_sign_in_missing(caller, agent, &problem);
            let title = problem.title.or(problem.detail).unwrap_or_else(|| "The agent has no sign-in for sandboxes".into());
            anyhow!("{title}. The user can add a sign-in in Settings → Sandboxes, and Kybern told them so in the main thread; until then use another provider or workspace.")
        })
    }

    /// The sign-in of `agent` for sandboxes changed. When it is missing after that, it is worth saying again.
    pub(crate) fn sandbox_sign_in_changed(&self, agent: ProviderKind) {
        if let Err(error) = self.inner.store.meta_delete_prefix(&signed_out_key(agent, None)) {
            tracing::warn!(%error, "could not forget that a sign-in for sandboxes was missing");
        }
    }

    /// An agent in a sandbox stopped because its sign-in is missing or was refused. Its own thread shows it; the person is
    /// mostly in another one.
    pub(crate) fn sandbox_agent_signed_out(&self, thread_id: ThreadId, problem: &Problem) {
        if problem.subject.as_deref() != Some(sandbox_subjects::AGENT_SIGNED_OUT) {
            return;
        }
        match self.inner.store.thread_get(thread_id) {
            Ok(Some(thread)) if thread.delegation.is_some() => self.say_sign_in_missing(&thread, thread.provider.kind, problem),
            Ok(_) => {}
            Err(error) => tracing::warn!(%thread_id, %error, "could not read an agent's thread"),
        }
    }

    /// Say in the person's own thread, above `thread` and its agents, what `agent` needs, with the button that fixes it.
    /// Once, until the sign-in changes: ten agents that all fail on it are one thing to do.
    fn say_sign_in_missing(&self, thread: &Thread, agent: ProviderKind, problem: &Problem) {
        if problem.subject.as_deref() != Some(sandbox_subjects::AGENT_SIGNED_OUT) {
            return;
        }
        let said = self.delegation_root(thread).and_then(|root| {
            let key = signed_out_key(agent, Some(root.id));
            if root.status == ThreadStatus::Archived || self.inner.store.meta_get(&key)?.is_some() {
                return Ok(());
            }
            self.inner.store.meta_set(&key, "said")?;
            let text = format!("An agent on {} can't work in a sandbox without a sign-in.", agent.display_name());
            self.sandbox_notice(root.id, text, Some(problem.clone()));
            Ok(())
        });
        if let Err(error) = said {
            tracing::warn!(thread_id = %thread.id, %error, "could not say that an agent has no sign-in for sandboxes");
        }
    }

    /// The thread at the top of the agents that `thread` belongs to: its own when nobody delegated it.
    fn delegation_root(&self, thread: &Thread) -> Result<Thread> {
        let mut root = thread.clone();
        let mut seen = HashSet::from([root.id]);
        while let Some(parent) = root.parent_thread_id.filter(|_| root.delegation.is_some()).filter(|id| seen.insert(*id)) {
            let Some(parent) = self.inner.store.thread_get(parent)? else { break };
            root = parent;
        }
        Ok(root)
    }

    /// For each agent that can run in a sandbox, the services where a new one could sign in. One that has no sign-in
    /// anywhere is in it too: the agent then knows what to say to the user.
    async fn agents_with_sign_ins(&self, project: &Project, services: &[String]) -> Value {
        let asked = services.iter().map(|service| {
            let row = SandboxBoxRow::new(service, project.id, "", Utc::now());
            tokio::time::timeout(Duration::from_secs(5), self.inner.sandboxes.have_sign_ins(SANDBOX_AGENTS.to_vec(), row))
        });
        let answers = futures::future::join_all(asked).await;
        let agents = SANDBOX_AGENTS.iter().enumerate().map(|(index, agent)| {
            let mut at = Vec::new();
            let mut unknown = Vec::new();
            for (service, answer) in services.iter().zip(&answers) {
                match answer.as_ref().ok().and_then(|answers| answers.get(index)) {
                    Some(Ok(())) => at.push(service),
                    Some(Err(_)) => {}
                    None => unknown.push(service),
                }
            }
            let mut one = json!({ "provider": agent, "signed_in_at": at });
            if !unknown.is_empty() {
                one["not_known_at"] = json!(unknown);
            }
            one
        });
        json!(agents.collect::<Vec<_>>())
    }

    // ---- what a caller sees ----

    /// The part of `kybern_agent_capabilities` about sandboxes; `None` when they are off here.
    pub(super) async fn sandbox_capabilities(&self, caller: &Thread) -> Result<Option<Value>> {
        let limits = self.inner.settings.get().sandboxes;
        let running = format!("{} of {}", self.sandbox_children_running(caller)?, limits.agents.max_children);
        if let Some(own) = caller.sandbox.as_ref().and_then(|sandbox| sandbox.box_id) {
            return Ok(Some(json!({
                "note": "You work in a sandbox. Agents you start work in the same one, each with its own checkout and branch from your current files.",
                "agents": self.agents_in(own)?,
                "running_agents": running,
            })));
        }
        if !limits.enabled {
            return Ok(None);
        }
        let Some(project) = self.inner.store.project_get(caller.project_id)? else { return Ok(None) };
        if let Some(why) = self.sandboxes_unusable(&project)? {
            return Ok(Some(json!({ "may_use": "no", "why_not": why })));
        }
        let may_use = match project::agents(&self.inner.store, project.id)? {
            SandboxAgentsPermission::Allowed => "yes",
            _ => "after the user allows it on a card that your first delegation shows",
        };
        let mut offered = Vec::new();
        let connected = self.inner.sandboxes.connected();
        let agents = self.agents_with_sign_ins(&project, &connected).await;
        for id in connected {
            let answer = tokio::time::timeout(Duration::from_secs(5), self.inner.sandboxes.sizes(&id)).await;
            let sizes = match answer {
                Ok(Ok(sizes)) => sizes.iter().map(|size| size_view(size, limits.agents.max_cpus)).collect(),
                _ => json!("not known right now"),
            };
            let mut one = json!({ "service": id, "sizes": sizes });
            let systems = self.inner.sandboxes.service(&id).map(|service| service.capabilities().systems).unwrap_or_default();
            if !systems.is_empty() {
                let for_threads = systems.iter().filter(|one| one.system.holds_threads());
                one["systems"] = json!(for_threads.map(system_view).collect::<Vec<_>>());
            }
            offered.push(one);
        }
        let mut there = Vec::new();
        for row in self.inner.store.sandbox_boxes()? {
            if row.project_id != project.id || row.deleted_at.is_some() || row.closing_at.is_some() || !systems::of(&row).holds_threads() {
                continue;
            }
            let yours = row.data["caller"] == caller.id.to_string().as_str();
            there.push(json!({
                "id": row.id,
                "name": names::shown(&row.name),
                "your_name": label_of(&row).filter(|_| yours),
                "service": row.service,
                "size": row.size,
                "system": systems::of(&row).unusual(),
                "state": row.state,
                "agents": self.agents_in(row.id)?,
            }));
        }
        Ok(Some(json!({
            "may_use": may_use,
            "providers": agents,
            "providers_note": "Only these run in a sandbox, and only with a sign-in: pick one whose signed_in_at names the service. The user adds sign-ins in Settings → Sandboxes.",
            "services": offered,
            "sandboxes_of_this_project": there,
            "sandboxes_made_by_agents": format!("{} of {}", self.agent_sandboxes()?, limits.agents.max_sandboxes),
            "running_agents": running,
            "max_cpus": limits.agents.max_cpus,
            "monthly_limit": cost::status_now(self)?.map(|status| {
                let left = SandboxMonthlyLimit { micros: status.left_micros, ..status.limit.clone() };
                json!({ "limit": cost::shown(&status.limit), "left_for_new_sandboxes": format!("about {}", cost::shown(&left)) })
            }),
        })))
    }

    fn agents_in(&self, box_id: Uuid) -> Result<Vec<Value>> {
        let mut there = Vec::new();
        for place in self.inner.store.sandbox_box_threads(box_id)? {
            let Some(thread) = self.inner.store.thread_get(place.thread_id)? else { continue };
            there.push(json!({ "thread_id": thread.id, "title": thread.title, "provider": thread.provider.kind, "status": thread.status }));
        }
        Ok(there)
    }

    // ---- what the user sees ----

    /// `sandboxes.agents.get`.
    pub(crate) fn sandbox_agents(&self, root: ThreadId) -> Result<SandboxAgentsSummary> {
        let mut boxes: BTreeMap<Uuid, SandboxAgentsBox> = BTreeMap::new();
        let mut running = 0;
        for child in self.delegation_descendants(root)?.into_iter().filter(in_sandbox) {
            running += u32::from(is_running(&child));
            let Some(row) = child.sandbox.as_ref().and_then(|sandbox| sandbox.box_id).map(|id| self.inner.store.sandbox_box(id)) else {
                continue;
            };
            let Some(row) = row?.filter(|row| row.deleted_at.is_none()) else { continue };
            let entry = boxes.entry(row.id).or_insert_with(|| SandboxAgentsBox {
                box_id: row.id,
                service: row.service.clone(),
                name: names::shown(&row.name),
                label: label_of(&row).map(str::to_string),
                size: row.size.clone(),
                state: row.state,
                agents: Vec::new(),
                price_micros_per_hour: row.data["price"]["micros"].as_i64(),
                currency: row.data["price"]["currency"].as_str().map(str::to_string),
            });
            entry.agents.push(child.id);
        }
        let sandboxes: Vec<_> = boxes.into_values().collect();
        let paid: Vec<_> = sandboxes.iter().filter(|one| one.state != SandboxBoxState::Asleep).collect();
        let currency = paid.first().and_then(|one| one.currency.clone());
        let same = paid.iter().all(|one| one.currency == currency);
        let sum = paid.iter().map(|one| one.price_micros_per_hour).sum::<Option<i64>>().filter(|_| same && !paid.is_empty());
        Ok(SandboxAgentsSummary {
            thread_id: root,
            currency: currency.filter(|_| sum.is_some()),
            price_micros_per_hour: sum,
            sandboxes,
            running,
        })
    }

    /// Something about a child in a sandbox changed: tell clients, for every thread above it.
    pub(super) fn sandbox_agents_changed(&self, child: &Thread) {
        if !in_sandbox(child) || !self.inner.sandboxes.agents_watched() {
            return;
        }
        let mut above = child.parent_thread_id;
        for _ in 0..16 {
            let Some(id) = above else { return };
            match self.sandbox_agents(id) {
                Ok(summary) => self.inner.sandboxes.agents_changed(summary),
                Err(error) => tracing::warn!(thread_id = %id, %error, "could not sum up the sandboxes of a thread's agents"),
            }
            above = self.inner.store.thread_get(id).ok().flatten().and_then(|thread| thread.parent_thread_id);
        }
    }

    /// `sandboxes.agents.stop`.
    pub(crate) async fn sandbox_agents_stop(&self, root: ThreadId) -> Result<SandboxAgentsStopResult> {
        let _stopping = self.delegation_flag_stopping(root);
        self.delegation_creation_barrier(root).await;
        let below = self.delegation_descendants(root)?;
        let mut stopped = Vec::new();
        for child in below.iter().filter(|child| in_sandbox(child)) {
            // A parent that is stopped with it needs no result.
            let parent_goes_on = child.parent_thread_id.is_none_or(|id| !below.iter().any(|parent| parent.id == id && in_sandbox(parent)));
            if self.delegation_mark_cancelled(child.id, parent_goes_on)? {
                stopped.push(child.id);
            }
        }
        futures::future::join_all(stopped.iter().map(|id| self.sandbox_halt(*id))).await;
        for one in self.sandbox_agents(root)?.sandboxes {
            let row = self.inner.store.sandbox_box(one.box_id)?;
            let there = self.inner.store.sandbox_box_threads(one.box_id)?;
            if row.is_some_and(|row| row.agent_created) && there.iter().all(|place| below.iter().any(|child| child.id == place.thread_id)) {
                self.inner.sandboxes.tell(one.box_id, Event::SleepNow);
            }
        }
        Ok(SandboxAgentsStopResult { stopped })
    }

    /// Stop what a sandbox thread does and what waits for it.
    pub(super) async fn sandbox_halt(&self, thread_id: ThreadId) {
        use kybern_protocol::methods::Method;
        let sandboxes = &self.inner.sandboxes;
        let link = sandboxes.link(&self.inner.store, thread_id, false).await.ok();
        // Not while a message is on its way to the box; but a box that hangs must not hold this up.
        let place = sandboxes.place(thread_id);
        let _delivery = match &place {
            Some(place) => tokio::time::timeout(Duration::from_secs(5), place.delivery.lock()).await.ok(),
            None => None,
        };
        for message in self.inner.store.queue_list(Some(thread_id)).unwrap_or_default() {
            if let Some(link) = link.as_ref().filter(|_| !matches!(place::given(&self.inner.store, message.id), Ok(place::Given::No))) {
                let _ = link.call(methods::QueueRemove::NAME, json!({ "thread_id": thread_id, "id": message.id })).await;
            }
            // Its event may have been faster.
            let _ = self.remove_queued(thread_id, message.id);
        }
        if let Some(link) = link
            && let Err(error) = link.call(methods::ThreadsInterrupt::NAME, json!({ "thread_id": thread_id })).await
        {
            tracing::debug!(%thread_id, %error, "a sandbox thread had nothing to interrupt");
        }
    }

    /// Answer a card that an agent in a box waits with, for another agent.
    pub(super) async fn answer_in_sandbox(&self, card: &ApprovalRequest, decision: &ApprovalDecision) -> Result<()> {
        use kybern_protocol::methods::Method;
        let link = self
            .inner
            .sandboxes
            .link(&self.inner.store, card.thread_id, true)
            .await
            .map_err(|problem| sandbox::SandboxRefusal(*problem))?;
        let params = methods::ApprovalsRespondParams { approval_id: card.id, decision: decision.clone() };
        let answered = link.call(methods::ApprovalsRespond::NAME, serde_json::to_value(params)?).await;
        answered.map(drop).map_err(|error| anyhow!("{error}"))
    }

    // ---- the child's branch ----

    /// The child's branch exists on this machine from the start.
    pub(super) async fn sandbox_branch_begin(&self, project: &Project, child: ThreadId, bases: &BTreeMap<String, String>) -> Result<()> {
        for (member, base) in bases {
            self.put_home_branch(&repo_at(project, member), child, member, base).await?;
        }
        Ok(())
    }

    /// Bring the child's branch on this machine to `commit`. A branch that somebody moved or checked out stays, and the
    /// work goes to one beside it. Returns the branch's name.
    async fn put_home_branch(&self, repo: &Repo, child: ThreadId, member: &str, commit: &str) -> Result<String> {
        let store = &self.inner.store;
        let last: Option<HomeBranch> = store.meta_get(&branch_key(child, member))?.and_then(|text| serde_json::from_str(&text).ok());
        let checked_out = repo.output(&["worktree", "list", "--porcelain"]).await?.stdout;
        let usual = format!("kybern/{child}");
        let others = (2..10).map(|n| format!("{usual}-{n}"));
        for name in last.iter().map(|last| last.name.clone()).chain([usual.clone()]).chain(others) {
            let full = format!("refs/heads/{name}");
            let now = repo.rev_parse(&format!("{full}^{{commit}}")).await.ok();
            let ours = match &now {
                Some(now) if now == commit => true,
                Some(now) => {
                    last.as_ref().is_some_and(|last| last.name == name && last.commit == *now)
                        && !checked_out.lines().any(|line| line.strip_prefix("branch ") == Some(&full))
                }
                None => true,
            };
            if !ours {
                continue;
            }
            if now.as_deref() != Some(commit) {
                // An empty old value: it must not exist.
                let moved = repo.output(&["update-ref", "-m", "kybern: sandbox", &full, commit, now.as_deref().unwrap_or("")]).await?;
                if !moved.success {
                    continue;
                }
            }
            store
                .meta_set(&branch_key(child, member), &serde_json::to_string(&HomeBranch { name: name.clone(), commit: commit.into() })?)?;
            return Ok(name);
        }
        bail!("no name is free for the child's branch")
    }

    /// The child's work was saved: its branch, commit and diffstat on this machine follow.
    async fn sandbox_branch_follow(&self, child: &Thread) -> Result<Option<save::Manifest>> {
        let Some(saved) = self.sandbox_saved(child.id)? else { return Ok(None) };
        let project = self.inner.store.project_get(child.project_id)?.ok_or_else(|| anyhow!("the project is gone"))?;
        let mut first = None;
        let mut diffstat: Option<DiffStat> = None;
        for (member, work) in saved.works() {
            let Some(head) = work.head.clone() else { continue };
            let repo = repo_at(&project, member);
            let branch = self.put_home_branch(&repo, child.id, member, &head).await?;
            let base = match child.members.iter().find(|own| own.path == member) {
                Some(own) => own.base_commit.clone(),
                None => child.delegation.as_ref().and_then(|info| info.base_commit.clone()),
            };
            if let Some(base) = &base
                && let Ok(stat) = repo.diffstat(base, &head).await
            {
                let all = diffstat.get_or_insert_with(Default::default);
                (all.files, all.additions, all.deletions) =
                    (all.files + stat.files, all.additions + stat.additions, all.deletions + stat.deletions);
            }
            first.get_or_insert((branch, head));
        }
        let Some((branch, head)) = first else { return Ok(Some(saved)) };
        self.delegation_update(child.id, |info| {
            let before = info.clone();
            (info.branch, info.head_commit, info.diffstat) = (Some(branch), Some(head), diffstat);
            *info != before
        })?;
        Ok(Some(saved))
    }

    fn sandbox_saved(&self, thread_id: ThreadId) -> Result<Option<save::Manifest>> {
        let places = self.inner.store.sandbox_places_of(thread_id)?;
        Ok(places.into_iter().find_map(|place| place.saved).and_then(|saved| serde_json::from_value(saved).ok()))
    }

    // ---- the child's result ----

    /// The newest turn of a thread, by its events: its last one, and how it ended if it did.
    pub(super) fn last_turn(&self, thread_id: ThreadId) -> Result<Option<(TurnId, EventSeq, Option<TurnOutcome>)>> {
        let last = self.inner.store.latest_event_of_kinds(thread_id, &["turn_started", "turn_resumed", "turn_completed", "turn_failed"])?;
        Ok(last.and_then(|event| {
            let outcome = match event.payload {
                EventPayload::TurnCompleted { stop_reason, terminal_message_id, .. } => {
                    Some(TurnOutcome::Completed { stop_reason, terminal_message_id })
                }
                EventPayload::TurnFailed { error, .. } => Some(TurnOutcome::Failed(error)),
                _ => None,
            };
            Some((event.turn_id?, event.seq, outcome))
        }))
    }

    /// The thread's work was saved on this machine, or it couldn't be again and again (`saved` false). When its last turn
    /// is in it, a child is finished.
    pub(crate) fn sandbox_child_saved(&self, thread_id: ThreadId, saved: bool) {
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.settle_sandbox_child(thread_id, saved).await {
                tracing::warn!(%thread_id, error = format!("{error:#}"), "could not take in what an agent in a sandbox did");
            }
        });
    }

    pub(super) async fn settle_sandbox_child(&self, thread_id: ThreadId, saved: bool) -> Result<()> {
        let store = &self.inner.store;
        let _one = self.inner.sandboxes.settling.lock().await;
        let Some(child) = store.thread_get(thread_id)?.filter(in_sandbox) else { return Ok(()) };
        let work = if saved { self.sandbox_branch_follow(&child).await? } else { None };
        let Some(child) = store.thread_get(thread_id)?.filter(is_running) else { return Ok(()) };
        // A message that waits starts another turn, which ends with a save too.
        let message_waits = place::has_waiting(store, thread_id);
        let Some((turn_id, ended, Some(outcome))) = self.last_turn(thread_id)? else { return Ok(()) };
        let key = settled_key(thread_id);
        if store.meta_get(&key)?.as_deref() == Some(&turn_id.to_string()) {
            return Ok(());
        }
        if saved {
            let places = store.sandbox_places_of(thread_id)?;
            if places.first().and_then(|place| place.data["saved_seq"].as_i64()).unwrap_or(0) < ended {
                return Ok(());
            }
        }
        if message_waits && !still_working::ended_well(&outcome) {
            return Ok(());
        }
        let Some(finished) = self.finished_working(&child, turn_id, &outcome, saved).await? else { return Ok(()) };
        let note = if saved {
            let project = store.project_get(child.project_id)?.ok_or_else(|| anyhow!("the project is gone"))?;
            let mut loose = false;
            for (member, work) in work.iter().flat_map(|work| work.works()) {
                loose |= work_snapshot::is_uncommitted(&repo_at(&project, member), work).await.unwrap_or(false);
            }
            loose.then_some(
                "[Kybern: the agent left changes in the sandbox that are not committed, so they are not on the branch. Ask the agent to commit them.]",
            )
        } else {
            Some(
                "[Kybern: the last work couldn't be saved on this machine yet, so the branch may lack commits. The sandbox is kept, and the branch follows when the save works.]",
            )
        };
        store.meta_set(&key, &turn_id.to_string())?;
        self.delegation_complete_child(&child, turn_id, outcome, note, finished).await
    }

    /// The agent couldn't start, or not go on with the message that waits for it. Its parent hears why, and the message
    /// waits for somebody to ask again ([`Self::sandbox_goes_on`]).
    pub(crate) fn sandbox_child_failed(&self, thread_id: ThreadId, problem: &Problem) {
        if !self.works_for_a_parent(thread_id) {
            return;
        }
        // Noted before the parent is told, so that whoever asks again right away finds it.
        if let Err(error) = place::hold(&self.inner.store, thread_id, Some(problem)) {
            tracing::warn!(%thread_id, %error, "could not keep an agent's messages back");
        }
        let (this, why) = (self.clone(), format!("{}. Its task is kept: send it a message to try again.", worker::words(problem)));
        tokio::spawn(async move {
            let _one = this.inner.sandboxes.settling.lock().await;
            if place::held(&this.inner.store, thread_id).is_none() {
                return;
            }
            if let Err(error) = this.fail_sandbox_child(thread_id, why).await {
                tracing::warn!(%thread_id, %error, "could not note that an agent in a sandbox failed");
            }
        });
    }

    /// Somebody asks again for an agent that failed to start, or its box had the message after all: what waits goes to
    /// the box, which knows each message by its id and answers it once, and the parent hears of the result.
    pub(crate) fn sandbox_goes_on(&self, thread_id: ThreadId) {
        if place::held(&self.inner.store, thread_id).is_none() {
            return;
        }
        if let Err(error) = place::hold(&self.inner.store, thread_id, None) {
            tracing::warn!(%thread_id, %error, "could not give an agent its messages again");
            return;
        }
        // Its message can have been taken out of the queue. What it did before that was told already.
        if !place::has_waiting(&self.inner.store, thread_id) && !self.in_a_turn(thread_id) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let reopened = async {
                {
                    // After the failure was told, if that is still under way.
                    let _one = this.inner.sandboxes.settling.lock().await;
                    this.delegation_reopen(thread_id)?;
                }
                // It can have finished meanwhile.
                this.settle_sandbox_child(thread_id, true).await
            };
            if let Err(error) = reopened.await {
                tracing::warn!(%thread_id, %error, "could not take an agent up again");
            }
        });
    }

    /// The agent can't go on: `why` is for its parent. With `give_up` its messages are dropped, so that nothing starts
    /// later that nobody waits for; without, a message that waits still gets its turn.
    pub(crate) fn sandbox_child_stopped(&self, thread_id: ThreadId, why: String, give_up: bool) {
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.stop_sandbox_child(thread_id, why, give_up).await {
                tracing::warn!(%thread_id, %error, "could not note that an agent in a sandbox stopped");
            }
        });
    }

    async fn stop_sandbox_child(&self, thread_id: ThreadId, why: String, give_up: bool) -> Result<()> {
        let _one = self.inner.sandboxes.settling.lock().await;
        let store = &self.inner.store;
        if !self.works_for_a_parent(thread_id) {
            return Ok(());
        }
        if !give_up && place::has_waiting(store, thread_id) {
            return Ok(());
        }
        if give_up {
            self.delegation_drop_queued(thread_id);
        }
        self.fail_sandbox_child(thread_id, why).await
    }

    /// The box runs again, and the turn in it that the parent was told is over goes on, or got to its end: its parent gets the result after all.
    pub(crate) fn sandbox_works_again(&self, thread_id: ThreadId) {
        let cut = move |this: &Self| this.inner.store.meta_get(&cut_key(thread_id)).ok().flatten().filter(|cut| !cut.is_empty());
        if cut(self).is_none() {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let reopened = async {
                {
                    // After its end was told, if that is still under way.
                    let _one = this.inner.sandboxes.settling.lock().await;
                    let (Some(cut), Some((turn_id, _, outcome))) = (cut(&this), this.last_turn(thread_id)?) else { return Ok(()) };
                    if cut != turn_id.to_string() || outcome.is_some_and(|outcome| !still_working::ended_well(&outcome)) {
                        return Ok(());
                    }
                    this.inner.store.meta_set(&cut_key(thread_id), "")?;
                    this.delegation_reopen_from(thread_id, DelegationStatus::Failed)?;
                }
                // Its work can have been saved meanwhile.
                this.settle_sandbox_child(thread_id, true).await
            };
            if let Err(error) = reopened.await {
                tracing::warn!(%thread_id, error = format!("{error:#}"), "could not take an agent up again whose sandbox slept");
            }
        });
    }

    /// Tell the parent that its agent failed. The caller holds `settling`.
    async fn fail_sandbox_child(&self, thread_id: ThreadId, why: String) -> Result<()> {
        let Some(child) = self.inner.store.thread_get(thread_id)?.filter(|child| in_sandbox(child) && is_running(child)) else {
            return Ok(());
        };
        let last = self.last_turn(thread_id)?;
        let turn_id = last.as_ref().map_or_else(Uuid::nil, |(turn_id, ..)| *turn_id);
        self.inner.store.meta_set(&settled_key(thread_id), &turn_id.to_string())?;
        if matches!(last, Some((.., None))) {
            self.inner.store.meta_set(&cut_key(thread_id), &turn_id.to_string())?;
        }
        self.delegation_complete_child(&child, turn_id, TurnOutcome::Failed(why), None, Finished::default()).await
    }

    /// After a restart of this machine's daemon the boxes went on: a child is only finished when its box says so.
    pub(super) fn sandbox_child_after_restart(&self, child: &Thread) {
        if self.inner.store.sandbox_box_of(child.id).is_ok_and(|place| place.is_none()) {
            self.sandbox_child_stopped(child.id, "The agent's sandbox no longer exists.".into(), true);
        } else {
            self.sandbox_child_saved(child.id, true);
        }
    }
}

fn size_view(size: &SandboxSizeInfo, max_cpus: u32) -> Value {
    let known = |number: u32| (number > 0).then_some(number);
    let mut view = json!({
        "size": size.id,
        "cpus": known(size.cpus),
        "memory_gb": known(size.memory_mb.div_ceil(1024)),
        "price_per_hour": size.price_micros_per_hour.map(|micros| price(micros, size.currency.as_deref())),
    });
    if size.default {
        view["usual"] = true.into();
    }
    if !may_choose(size, max_cpus) {
        view["over_limit"] = true.into();
    }
    view
}

fn system_view(one: &SandboxSystemInfo) -> Value {
    let what = match one.system {
        SandboxSystem::Standard => "the usual one, with every tool; starts fastest",
        SandboxSystem::Omarchy => "Arch Linux with the Omarchy desktop",
        SandboxSystem::T3os => "Ubuntu set up for agents",
        SandboxSystem::Android => "the usual one with an Android 14 phone, to test apps with adb",
        SandboxSystem::Iphone => "no place to work in",
    };
    let mut view = json!({ "system": one.system, "what": what });
    if let Some(cpus) = one.min_cpus {
        view["min_cpus"] = cpus.into();
    }
    view
}

/// Tell a session that its agents can work in sandboxes: `kybern_agent_delegate` gets what is needed for it. Sessions
/// that can't use sandboxes don't pay for the text.
pub(super) fn offer_sandboxes(tools: &mut [kybern_drivers::NativeToolDefinition]) {
    let Some(tool) = tools.iter_mut().find(|tool| tool.name == "kybern_agent_delegate") else { return };
    tool.description.push_str(
        " Workspace \"sandbox\" runs the agent in a cloud sandbox, which costs the user money while it runs: it gets a copy of your current files and its own branch, and its result carries the branch, which is in your repository by then. All your agents share one sandbox unless you name another; see kybern_agent_capabilities for sizes, prices and limits. The user may be asked first.",
    );
    let properties = &mut tool.input_schema["properties"];
    properties["workspace"] =
        json!({"enum":["shared","worktree","sandbox",null],"description":"shared (default), worktree or sandbox (git projects only)."});
    properties["sandbox"] = json!({"type":["string","null"],"description":"Sandbox workspace only: a name of your own for a sandbox, such as heavy; the first use makes it and later calls with the same name share it. Or the name or id of a sandbox of this project. Omit for the one all your agents share."});
    properties["service"] = json!({"type":["string","null"],"description":"A new sandbox's service, when several are connected."});
    properties["size"] = json!({"type":["string","null"],"description":"A new sandbox's size, by its id in kybern_agent_capabilities; defaults to the service's usual one."});
    properties["system"] = json!({"enum":["standard","omarchy","t3os","android",null],"description":"A new sandbox's system, where kybern_agent_capabilities lists several; defaults to standard. Others start slower, so only for work that needs one, such as android to test an app."});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_chooses_no_size_above_the_limit_or_without_facts() {
        let size = |cpus: u32, default: bool| SandboxSizeInfo {
            id: "s".into(),
            default,
            cpus,
            memory_mb: 0,
            disk_gb: None,
            price_micros_per_hour: None,
            currency: None,
        };
        assert!(may_choose(&size(16, false), 16) && !may_choose(&size(17, false), 16));
        assert!(!may_choose(&size(17, true), 16), "the usual one counts too");
        assert!(may_choose(&size(0, true), 16) && !may_choose(&size(0, false), 16));
        assert_eq!(size_view(&size(0, false), 16)["over_limit"], true);
    }
}
