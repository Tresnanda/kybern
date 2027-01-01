//! `kybern sandboxes`: the services Kybern can rent boxes from, connected with an API key.

use std::io::{IsTerminal, Read};

use anyhow::{Context, Result, bail};
use clap::{Subcommand, ValueEnum};
use kybern_client::Client;
use kybern_protocol::methods::*;
use kybern_protocol::{
    Problem, SandboxAgentsGetParams, SandboxAgentsPermission, SandboxAgentsStopParams, SandboxAhead, SandboxAheadStage, SandboxBoxParams,
    SandboxListItem, SandboxListState, SandboxMonthlyLimit, SandboxProjectGetParams, SandboxProjectInfo, SandboxProjectUpdateParams,
    SandboxServiceConnectParams, SandboxServiceDisconnectParams, SandboxServiceInfo, SandboxServicesListParams, SandboxSetupState,
    SandboxSizesParams, SandboxSpend, SandboxStep, SandboxSystem, SandboxesAheadParams, SandboxesCostParams, SandboxesCostResult,
    SandboxesCreateParams, SandboxesListParams, SandboxesPreparedDeleteParams, SandboxesRenameParams, SecretsPushState, ThreadId, features,
};

#[derive(Subcommand)]
pub enum SandboxesCmd {
    /// List the services and the account connected at each.
    Services {
        /// Ask each service whether its key still works.
        #[arg(long)]
        check: bool,
    },
    /// Connect a service, and share it with your other machines. For instabox you approve Kybern in the browser. An API
    /// key on standard input works for every service.
    Connect {
        /// `boat` or `instabox`.
        service: String,
    },
    /// Forget a service's key on this machine.
    Disconnect {
        /// `boat` or `instabox`.
        service: String,
        /// Go on although sandboxes are left there. Kybern can then no longer wake or delete them.
        #[arg(long)]
        leave_boxes: bool,
    },
    #[command(flatten)]
    SignedIn(crate::sandbox_sign_ins::SignedInCmd),
    /// Show or change what a project needs in its sandboxes at a service: setup steps and env files.
    Project {
        /// Project id, path or name.
        project: String,
        /// `boat` or `instabox`.
        service: String,
        /// Read the setup steps from standard input, as JSON: [{"name": "Install packages", "run": "pnpm install"}].
        #[arg(long, conflicts_with = "forget_setup")]
        setup: bool,
        /// Forget the steps. The agent of the next sandbox works them out again.
        #[arg(long)]
        forget_setup: bool,
        /// Let only this env file be copied there. Repeat it for more.
        #[arg(long = "env-file", value_name = "PATH")]
        env_files: Vec<String>,
        /// Let no env file be copied there.
        #[arg(long, conflicts_with = "env_files")]
        no_env_files: bool,
        /// Whether agents may put the agents they delegate to into sandboxes.
        #[arg(long, value_enum)]
        agents: Option<AgentsMay>,
    },
    /// Make a sandbox for a project before a thread needs it. It is set up, then sleeps, and the project's new threads
    /// start in it.
    Create {
        /// Project id, path or name.
        project: String,
        /// `boat` or `instabox`.
        service: String,
        /// How large it is, an id from `kybern sandboxes sizes`.
        #[arg(long, value_name = "ID")]
        size: Option<String>,
        /// What it runs, such as omarchy, t3os or android (`kybern sandboxes services`). Without it: the standard system.
        #[arg(long, value_parser = system, value_name = "SYSTEM")]
        system: Option<SandboxSystem>,
        /// What it is called. Without it: the project's name and a number.
        #[arg(long)]
        name: Option<String>,
        /// Let only this env file be copied to the service, now and for later sandboxes. Repeat it for more.
        #[arg(long = "env-file", value_name = "PATH")]
        env_files: Vec<String>,
        /// Let no env file be copied there.
        #[arg(long, conflicts_with = "env_files")]
        no_env_files: bool,
        /// Don't wait until it is ready.
        #[arg(long)]
        detach: bool,
    },
    /// List the sandboxes that were made before a thread needed them.
    Ahead {
        /// Project id, path or name.
        project: Option<String>,
    },
    /// Go on with one that could not be made.
    Retry {
        /// Its name or id.
        sandbox: String,
    },
    /// Delete one that no thread is in.
    Delete {
        /// Its name or id.
        sandbox: String,
    },
    /// Name a sandbox. It keeps the name, whatever the service calls it.
    Rename {
        /// Its name or id.
        sandbox: String,
        name: String,
    },
    /// Show the sandboxes that the agents of a thread work in, or stop those agents.
    Agents {
        thread: ThreadId,
        /// Stop them all. Their work is saved.
        #[arg(long)]
        stop: bool,
    },
    /// Show the sizes a sandbox can have at a service.
    Sizes {
        /// `boat` or `instabox`.
        service: String,
    },
    /// List the sandboxes this machine has, who uses each and what it cost this month.
    List,
    /// Delete a sandbox that new ones are copied from. The next new sandbox of its project makes another one.
    DeleteTemplate {
        /// Its id, from `kybern sandboxes list`.
        id: uuid::Uuid,
    },
    /// Estimate what this month's sandboxes cost, by service and by project.
    Cost,
    /// Show, set or remove the monthly limit. It stops new sandboxes only; ones that exist go on.
    Limit {
        /// An amount such as `25` or `12.50`, or `off`. Without it the limit is shown.
        amount: Option<String>,
        /// The currency the services charge in. Cost in another one isn't counted.
        #[arg(long)]
        currency: Option<String>,
    },
}

const MICROS: i64 = 1_000_000;

/// `12.50` in millionths. Digits only, so no amount is ever rounded.
fn amount(text: &str) -> Option<i64> {
    let (whole, part) = text.split_once('.').unwrap_or((text, ""));
    let digits = |text: &str| text.bytes().all(|digit| digit.is_ascii_digit());
    if whole.is_empty() || !digits(whole) || !digits(part) || part.len() > 6 {
        return None;
    }
    let part: i64 = format!("{part:0<6}").parse().ok()?;
    whole.parse::<i64>().ok()?.checked_mul(MICROS)?.checked_add(part)
}

/// Millionths as a person reads them: to the cent.
fn money(micros: i64, currency: &str) -> String {
    let cents = (i128::from(micros) + 5_000) / 10_000;
    format!("{}.{:02} {currency}", cents / 100, cents % 100)
}

fn spend(cost: &SandboxSpend) -> String {
    let amounts: Vec<_> = cost.amounts.iter().map(|amount| money(amount.micros, &amount.currency)).collect();
    let amounts = if amounts.is_empty() { "price unknown".to_string() } else { amounts.join(" + ") };
    let minutes = cost.running_seconds / 60;
    format!("{}{amounts}  ({}h {:02}m awake)", if cost.at_least { "at least " } else { "about " }, minutes / 60, minutes % 60)
}

fn limit_line(result: &SandboxesCostResult) -> String {
    let Some(status) = &result.limit else { return "No monthly limit.".into() };
    let money = |micros| money(micros, &status.limit.currency);
    match status.reached {
        true => format!("Monthly limit of {} reached. Kybern asks before it creates another sandbox.", money(status.limit.micros)),
        false => format!("Monthly limit: {}, {} left for new sandboxes.", money(status.limit.micros), money(status.left_micros)),
    }
}

fn show_cost(result: &SandboxesCostResult) {
    if result.sandboxes.is_empty() {
        println!("No sandbox ran this month.");
    } else {
        println!("Estimate for this month: {}", spend(&result.total));
        println!("By service:");
        for row in &result.services {
            println!("  {}: {}", row.service_name, spend(&row.cost));
        }
        println!("By project:");
        for row in &result.projects {
            println!("  {}: {}", row.project_name.as_deref().unwrap_or("Removed project"), spend(&row.cost));
        }
        println!("Services also bill for disks, traffic and minimum times.");
    }
    println!("{}", limit_line(result));
}

/// A system by its id, for clap.
pub fn system(id: &str) -> Result<SandboxSystem, String> {
    let for_threads = SandboxSystem::ALL.into_iter().filter(|system| system.holds_threads());
    let all = for_threads.map(SandboxSystem::id).collect::<Vec<_>>().join(", ");
    SandboxSystem::parse(&id.to_lowercase()).filter(|system| system.holds_threads()).ok_or_else(|| format!("use one of: {all}"))
}

/// A daemon that doesn't know systems would make a standard sandbox and say nothing.
pub async fn ensure_system(client: &Client, system: Option<SandboxSystem>) -> Result<()> {
    if system.and_then(SandboxSystem::unusual).is_none() {
        return Ok(());
    }
    let info = client.call::<DaemonInfoMethod>(Empty {}).await?;
    let knows = info.features.iter().any(|feature| feature == features::SANDBOX_SYSTEMS_V1);
    anyhow::ensure!(knows, "This Kybern can't choose a sandbox's system yet. Update it, or leave out --system.");
    Ok(())
}

fn show_sandbox(one: &SandboxListItem) {
    let state = match one.state {
        SandboxListState::Waiting => "waiting for you",
        SandboxListState::Working => "working",
        SandboxListState::On => "on",
        SandboxListState::Starting => "starting",
        SandboxListState::Asleep => "asleep",
        SandboxListState::Failed => "couldn't start",
        SandboxListState::Deleting => "deleting",
    };
    let has = one.cpus.zip(one.memory_mb).map_or(String::new(), |(cpus, memory)| format!(", {cpus} CPUs, {} GB", memory / 1024));
    let copied = if one.prepared { ", new sandboxes are copies of it" } else { "" };
    let runs = one.system.map_or(String::new(), |system| format!(", {}", system.name()));
    println!("{} ({state}) at {}{has}{runs}{copied}", one.name.as_deref().unwrap_or("unnamed"), one.service);
    println!("  {}", one.box_id);
    println!("  this month: {}{}", spend(&one.cost), price(one.price_micros_per_hour, one.currency.as_deref()));
    for used in &one.used_by {
        let title = if used.title.is_empty() { "Untitled" } else { &used.title };
        let harness = used.provider.display_name();
        match used.agents.len() {
            0 => println!("  {title}, {harness}"),
            1 => println!("  {title}, {harness}, 1 agent"),
            agents => println!("  {title}, {harness}, {agents} agents"),
        }
    }
}

async fn set_limit(client: &Client, text: &str, currency: Option<String>) -> Result<()> {
    let base = client.call::<SettingsGet>(Empty {}).await?;
    let mut settings = base.clone();
    let before = settings.sandboxes.monthly_limit.take();
    if text != "off" {
        let micros = amount(text).context("Write the limit as an amount such as 25 or 12.50, or `off` to remove it")?;
        let kept = before.as_ref().map(|limit| limit.currency.clone());
        let currency = currency.map(|code| code.to_ascii_uppercase()).or(kept).unwrap_or_else(|| "USD".into());
        // Absent, a month begins where the machine that runs the sandboxes is.
        let time_zone = before.and_then(|limit| limit.time_zone);
        settings.sandboxes.monthly_limit = Some(SandboxMonthlyLimit { micros, currency, time_zone });
    }
    client.call::<SettingsUpdate>(SettingsUpdateParams { settings, base: Some(base) }).await?;
    Ok(())
}

#[derive(Clone, Copy, ValueEnum)]
pub enum AgentsMay {
    /// Ask in the thread each time.
    Ask,
    /// Without asking, within the limits in the settings.
    Allowed,
    /// Never.
    Off,
}

impl From<AgentsMay> for SandboxAgentsPermission {
    fn from(may: AgentsMay) -> Self {
        match may {
            AgentsMay::Ask => Self::Ask,
            AgentsMay::Allowed => Self::Allowed,
            AgentsMay::Off => Self::Off,
        }
    }
}

fn price(micros: Option<i64>, currency: Option<&str>) -> String {
    micros.map_or(String::new(), |micros| format!(", {:.3} {} per hour", micros as f64 / 1e6, currency.unwrap_or("USD")))
}

fn line(service: &SandboxServiceInfo) -> String {
    let account = service.account.as_ref().map(|account| match &account.plan {
        Some(plan) => format!("{} ({plan})", account.label),
        None => account.label.clone(),
    });
    let status = match (service.connected, &service.problem) {
        // Sandboxes are left there.
        (false, Some(problem)) => format!("not connected. {}", problem.title.as_deref().unwrap_or("Sandboxes are left there")),
        (false, None) => "not connected".to_string(),
        (true, Some(problem)) => problem.title.clone().unwrap_or_else(|| "connected, but the last check failed".into()),
        (true, None) => account.unwrap_or_else(|| "connected, not checked yet".into()),
    };
    format!("{:<10} {status}", service.id)
}

fn show(info: &SandboxProjectInfo) {
    let setup = match info.setup.state {
        SandboxSetupState::Unknown => "not worked out yet; the agent of the next sandbox does it",
        SandboxSetupState::Proposed => "proposed by an agent, waiting for your answer in its thread",
        SandboxSetupState::Approved if info.setup.steps.is_empty() => "none needed",
        SandboxSetupState::Approved => "approved",
        SandboxSetupState::Declined => "declined",
    };
    println!("Setup steps: {setup}");
    for step in &info.setup.steps {
        println!("  {}: {}", step.name, step.run.replace('\n', "\n    "));
    }
    println!("Env files: {}", if info.env_files_decided { "decided" } else { "the next sandbox asks first" });
    for file in &info.env_files {
        println!("  {} {}", if file.allowed { "copied" } else { "stays " }, file.path);
    }
    println!(
        "Agents: {}",
        match info.agents {
            SandboxAgentsPermission::Ask => "ask before they use sandboxes",
            SandboxAgentsPermission::Allowed => "may use sandboxes",
            SandboxAgentsPermission::Off => "may not use sandboxes",
        }
    );
    match &info.prepared {
        Some(prepared) if prepared.ready => println!("New sandboxes start with everything installed."),
        Some(prepared) if prepared.building => println!("A sandbox is being set up ahead."),
        _ => println!("New sandboxes install everything themselves."),
    }
    if let Some(problem) = info.prepared.as_ref().and_then(|prepared| prepared.problem.as_ref()) {
        println!("  {}", problem.detail.as_deref().or(problem.title.as_deref()).unwrap_or("The last try failed."));
    }
}

fn step(step: SandboxStep) -> &'static str {
    match step {
        SandboxStep::CreatingBox => "Creating the sandbox",
        SandboxStep::Waking => "Waking it",
        SandboxStep::PreparingBox => "Installing Kybern's program",
        SandboxStep::Updating => "Waiting for other work there to end, to update it",
        SandboxStep::Connecting => "Connecting",
        SandboxStep::CopyingProject => "Copying the project",
        SandboxStep::CopyingSkills => "Copying your skills",
        SandboxStep::InstallingAgent => "Installing the agents",
        SandboxStep::SettingUp => "Running the setup steps",
        _ => "Finishing",
    }
}

fn ahead_line(one: &SandboxAhead) -> String {
    let how = match one.stage {
        _ if one.deleting => "being deleted".to_string(),
        SandboxAheadStage::Making => one.step.map_or("being made".into(), |now| step(now).to_lowercase()),
        SandboxAheadStage::Ready if one.threads > 0 => format!("ready, {} thread{}", one.threads, if one.threads == 1 { "" } else { "s" }),
        SandboxAheadStage::Ready => "ready".into(),
        SandboxAheadStage::Failed => one.problem.as_ref().map_or("failed".into(), words),
        SandboxAheadStage::Deleted => "deleted".into(),
    };
    let runs = one.system.map_or(String::new(), |system| format!("  {}", system.name()));
    format!("{}  {}  {}{runs}  {how}", one.box_id, one.name, one.service)
}

fn words(problem: &Problem) -> String {
    let said: Vec<&str> = [&problem.title, &problem.hint].into_iter().flatten().map(|part| part.trim_end_matches('.')).collect();
    if said.is_empty() { problem.detail.clone().unwrap_or_else(|| "It failed".into()) } else { said.join(". ") + "." }
}

/// Say what happens until it is ready, or why it isn't.
async fn follow(client: &Client, box_id: uuid::Uuid) -> Result<SandboxAhead> {
    let mut said = None;
    loop {
        let there = client.call::<SandboxesAhead>(SandboxesAheadParams::default()).await?.sandboxes;
        let one = there.into_iter().find(|one| one.box_id == box_id).context("The sandbox was deleted")?;
        match one.stage {
            SandboxAheadStage::Failed => {
                let detail = one.problem.as_ref().and_then(|problem| problem.detail.clone()).unwrap_or_default();
                bail!(
                    "{}\n{detail}\nTry again with: kybern sandboxes retry {}",
                    one.problem.as_ref().map(words).unwrap_or_default(),
                    one.box_id
                )
            }
            SandboxAheadStage::Making => {
                if one.step != said {
                    if let Some(now) = one.step {
                        eprintln!("{}…", step(now));
                    }
                    said = one.step;
                }
            }
            _ => return Ok(one),
        }
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    }
}

pub async fn run(client: &Client, cmd: SandboxesCmd, json: bool) -> Result<()> {
    match cmd {
        SandboxesCmd::Create { project, service, size, system, name, env_files, no_env_files, detach } => {
            ensure_system(client, system).await?;
            let project_id = crate::resolve_project(client, &project, false).await?;
            if no_env_files || !env_files.is_empty() {
                let params = SandboxProjectUpdateParams {
                    project_id,
                    service: service.clone(),
                    setup: None,
                    forget_setup: false,
                    env_files: Some(env_files),
                    agents: None,
                };
                client.call::<SandboxProjectUpdate>(params).await?;
            } else {
                let params = SandboxProjectGetParams { project_id, service: service.clone() };
                let there = client.call::<SandboxProjectGet>(params).await?;
                if !there.env_files_decided && !there.env_files.is_empty() {
                    let files = there.env_files.iter().map(|file| format!("  {}", file.path)).collect::<Vec<_>>().join("\n");
                    bail!("The project has env files:\n{files}\nAllow some with --env-file PATH, or pass --no-env-files to copy none.");
                }
            }
            let mut made = client.call::<SandboxesCreate>(SandboxesCreateParams { project_id, service, size, system, name }).await?;
            if !detach {
                made = follow(client, made.box_id).await?;
            }
            if json { println!("{}", serde_json::to_string_pretty(&made)?) } else { println!("{}", ahead_line(&made)) }
        }
        SandboxesCmd::Ahead { project } => {
            let project_id = match project {
                Some(project) => Some(crate::resolve_project(client, &project, false).await?),
                None => None,
            };
            let result = client.call::<SandboxesAhead>(SandboxesAheadParams { project_id }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
                return Ok(());
            }
            if result.sandboxes.is_empty() {
                println!("None. Make one with: kybern sandboxes create PROJECT SERVICE");
            }
            result.sandboxes.iter().for_each(|one| println!("{}", ahead_line(one)));
        }
        SandboxesCmd::Retry { sandbox } => {
            let box_id = crate::sandbox::any(client, &sandbox).await?;
            client.call::<SandboxesRetry>(SandboxBoxParams { box_id }).await?;
            let made = follow(client, box_id).await?;
            if json { println!("{}", serde_json::to_string_pretty(&made)?) } else { println!("{}", ahead_line(&made)) }
        }
        SandboxesCmd::Delete { sandbox } => {
            let box_id = crate::sandbox::any(client, &sandbox).await?;
            client.call::<SandboxesDelete>(SandboxBoxParams { box_id }).await?;
            if !json {
                println!("Kybern deletes it now.");
            }
        }
        SandboxesCmd::Rename { sandbox, name } => {
            let box_id = crate::sandbox::any(client, &sandbox).await?;
            let result = client.call::<SandboxesRename>(SandboxesRenameParams { box_id, name }).await?;
            if json { println!("{}", serde_json::to_string_pretty(&result)?) } else { println!("Renamed to {}.", result.name) }
        }
        SandboxesCmd::SignedIn(cmd) => return crate::sandbox_sign_ins::run(client, cmd, json).await,
        SandboxesCmd::Services { check } => {
            let result = client.call::<SandboxServicesList>(SandboxServicesListParams { check }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
                return Ok(());
            }
            for service in &result.services {
                println!("{}", line(service));
                if !service.systems.is_empty() {
                    let systems = service.systems.iter().map(|one| one.system.id()).collect::<Vec<_>>().join(", ");
                    println!("  systems: {systems}");
                }
            }
        }
        SandboxesCmd::Connect { service } => {
            let mut stdin = std::io::stdin();
            let mut api_key = String::new();
            if !stdin.is_terminal() {
                stdin.read_to_string(&mut api_key)?;
            }
            let result = if !api_key.trim().is_empty() {
                client.call::<SandboxServiceConnect>(SandboxServiceConnectParams { service, api_key }).await?
            } else if crate::sandbox_connect::offered(client, &service).await? {
                crate::sandbox_connect::connect(client, &service).await?
            } else {
                // An argument would stay in the shell's history, and typing here would show the key.
                bail!("Pass the API key on standard input, for example: kybern sandboxes connect {service} < key.txt");
            };
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
                return Ok(());
            }
            println!("{}", line(&result.service));
            for machine in &result.machines {
                let state = match machine.state {
                    SecretsPushState::Delivered => "has the key too",
                    SecretsPushState::Queued => "gets the key when it is back online",
                    SecretsPushState::Refused => "did not take the key",
                };
                println!("  {} {state}", machine.name);
            }
        }
        SandboxesCmd::Disconnect { service, leave_boxes } => {
            let params = SandboxServiceDisconnectParams { service, leave_boxes };
            let result = client.call::<SandboxServiceDisconnect>(params).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else if result.disconnected {
                println!("Disconnected on this machine.");
            } else {
                for thread in &result.threads {
                    println!("Thread {thread} has a sandbox there.");
                }
                if result.prepared > 0 {
                    println!("{} set up ahead for your projects are there.", result.prepared);
                }
                bail!("Nothing was changed. Delete them first, or pass --leave-boxes to disconnect anyway.");
            }
        }
        SandboxesCmd::Project { project, service, setup, forget_setup, env_files, no_env_files, agents } => {
            let project_id = crate::resolve_project(client, &project, false).await?;
            let setup = match setup {
                true => {
                    let mut text = String::new();
                    std::io::stdin().read_to_string(&mut text)?;
                    Some(serde_json::from_str(&text).context("The setup steps aren't a JSON list of names and commands")?)
                }
                false => None,
            };
            let env_files = (no_env_files || !env_files.is_empty()).then_some(env_files);
            let info = if setup.is_some() || forget_setup || env_files.is_some() || agents.is_some() {
                let params =
                    SandboxProjectUpdateParams { project_id, service, setup, forget_setup, env_files, agents: agents.map(Into::into) };
                client.call::<SandboxProjectUpdate>(params).await?
            } else {
                client.call::<SandboxProjectGet>(SandboxProjectGetParams { project_id, service }).await?
            };
            if json { println!("{}", serde_json::to_string_pretty(&info)?) } else { show(&info) }
        }
        SandboxesCmd::Agents { thread: thread_id, stop: true } => {
            let result = client.call::<SandboxAgentsStop>(SandboxAgentsStopParams { thread_id }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                println!("Stopped {} agents.", result.stopped.len());
            }
        }
        SandboxesCmd::Agents { thread: thread_id, stop: false } => {
            let summary = client.call::<SandboxAgentsGet>(SandboxAgentsGetParams { thread_id }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&summary)?);
                return Ok(());
            }
            let price = price(summary.price_micros_per_hour, summary.currency.as_deref());
            println!("{} sandboxes, {} agents working{price}", summary.sandboxes.len(), summary.running);
            for one in &summary.sandboxes {
                println!("  {} {} {}, {} agents", one.box_id, one.label.as_deref().unwrap_or("-"), one.state.as_str(), one.agents.len());
            }
        }
        SandboxesCmd::Sizes { service } => {
            let result = client.call::<SandboxSizes>(SandboxSizesParams { service, system: None }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
                return Ok(());
            }
            for size in &result.sizes {
                let price = price(size.price_micros_per_hour, size.currency.as_deref());
                let usual = if size.default { " (used when none is named)" } else { "" };
                println!("{}: {} CPUs, {} GB{price}{usual}", size.id, size.cpus, size.memory_mb / 1024);
            }
        }
        SandboxesCmd::List => {
            let result = client.call::<SandboxesList>(SandboxesListParams::default()).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
                return Ok(());
            }
            if result.sandboxes.is_empty() {
                println!("No sandboxes.");
            }
            for one in &result.sandboxes {
                show_sandbox(one);
            }
        }
        SandboxesCmd::DeleteTemplate { id } => {
            client.call::<SandboxesPreparedDelete>(SandboxesPreparedDeleteParams { box_id: id }).await?;
            if !json {
                println!("Deleted.");
            }
        }
        SandboxesCmd::Cost => {
            let result = client.call::<SandboxesCost>(SandboxesCostParams::default()).await?;
            if json { println!("{}", serde_json::to_string_pretty(&result)?) } else { show_cost(&result) }
        }
        SandboxesCmd::Limit { amount, currency } => {
            if let Some(amount) = &amount {
                set_limit(client, amount, currency).await?;
            } else if currency.is_some() {
                bail!("Name the amount too, for example: kybern sandboxes limit 25 --currency EUR");
            }
            let result = client.call::<SandboxesCost>(SandboxesCostParams::default()).await?;
            if json { println!("{}", serde_json::to_string_pretty(&result.limit)?) } else { println!("{}", limit_line(&result)) }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_read_without_rounding() {
        for (text, micros) in [("25", Some(25 * MICROS)), ("12.5", Some(12_500_000)), ("0.000001", Some(1)), ("0", Some(0))] {
            assert_eq!(amount(text), micros, "{text}");
        }
        for text in ["", "-5", "1,50", "1.2345678", ".5", "1e3", "99999999999999999999", "$5"] {
            assert_eq!(amount(text), None, "{text}");
        }
        assert_eq!((money(12_345_000, "USD"), money(12_344_999, "EUR")), ("12.35 USD".into(), "12.34 EUR".into()));
    }
}
