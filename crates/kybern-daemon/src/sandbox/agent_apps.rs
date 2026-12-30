//! The agent apps in a box. Services' images come with some of them, and not always with a version Kybern can drive.
//! The app a thread needs, and no other, is installed when it is missing or too old: with the agent's own installer,
//! before any sign-in is sent to the box.
//!
//! What had to be installed for one thread is noted for the project, and its next prepared box gets it, so that copies
//! have it already.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Result;
use kybern_drivers::{ProbeContext, cursor};
use kybern_protocol::*;
use kybern_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::fill::BoxTask;
use super::link::LinkError;
use super::project_files::Target;
use super::{prepare, refusal, setup};
use crate::state::AppState;

// ---- on the home machine ----

/// Whether a box can run an agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "agent", rename_all = "snake_case")]
pub enum There {
    Ready,
    /// It was missing or too old, and is there now.
    Installed,
    Missing,
    Failed {
        /// The end of what its installer printed.
        output: String,
    },
}

/// Make sure the box has this agent. `true`: it was installed just now.
pub async fn give(state: &AppState, target: &Target, agent: ProviderKind) -> Result<bool, LinkError> {
    let there: There = target.ask(state, BoxTask::Agent { agent, install: false }).await?;
    if there == There::Ready {
        return Ok(false);
    }
    if let Some(thread) = target.thread {
        prepare::show(state, thread, SandboxStep::InstallingAgent);
    }
    match target.ask(state, BoxTask::Agent { agent, install: true }).await? {
        There::Ready => Ok(false),
        There::Installed => Ok(true),
        There::Missing => Err(failed(agent, "the box did not install it")),
        There::Failed { output } => Err(failed(agent, &output)),
    }
}

/// `output` comes from the box.
fn failed(agent: ProviderKind, output: &str) -> LinkError {
    let output: String = output.chars().filter(|c| *c == '\n' || !c.is_control()).take(3_000).collect();
    let name = agent.display_name();
    let problem = Problem::new(ProblemKind::Internal, format!("{name}'s installer failed\n\n{output}"))
        .with_subject(sandbox_subjects::AGENT_NOT_INSTALLED)
        .with_copy(format!("{name} couldn't be installed in this sandbox"), "If it keeps failing, start a thread with another agent.");
    LinkError::Refused(refusal(&problem))
}

/// The agents that boxes of this project come without.
pub fn wanted(store: &Store, project: ProjectId, service: &str) -> Result<BTreeSet<ProviderKind>> {
    Ok(store.sandbox_project(project, service)?.map(|row| list(&row.data["agents"])).unwrap_or_default())
}

pub fn want(store: &Store, project: ProjectId, service: &str, agent: ProviderKind) -> Result<()> {
    let add = |row: &mut kybern_store::SandboxProjectRow| {
        let mut agents = list(&row.data["agents"]);
        agents.insert(agent);
        row.data["agents"] = serde_json::json!(agents);
    };
    store.sandbox_project_update(project, service, chrono::Utc::now(), add).map(drop)
}

/// The agents a row's `data["agents"]` names.
pub fn list(data: &Value) -> BTreeSet<ProviderKind> {
    serde_json::from_value(data.clone()).unwrap_or_default()
}

// ---- in a box ----

const TIME: Duration = Duration::from_secs(15 * 60);

/// Where the installers below put a program, ahead of an older one that came with the box.
const FOLDERS: [&str; 3] = [".local/bin", ".opencode/bin", ".bun/bin"];

/// What the box daemon starts with so that it finds agents that are installed later. Cursor's SDK is kept where a
/// prepared box keeps the daemon: everything else of Kybern's is removed there.
pub fn environment(work_dir: &Path) -> Vec<(&'static str, OsString)> {
    let mut set =
        vec![("KYBERN_CURSOR_SDK_DIR", work_dir.join(".kybern/bin").join(format!("cursor-sdk-{}", cursor::SDK_VERSION)).into_os_string())];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let folders = FOLDERS.map(|folder| home.join(folder)).into_iter().chain(std::env::split_paths(&path));
        if let Ok(path) = std::env::join_paths(folders) {
            set.push(("PATH", path));
        }
    }
    set
}

/// `fetch` leaves an installer in `$dir/install`. It runs only once all of it is there.
const FETCH: &str = r#"
set -eu
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
fetch() {
  if command -v curl >/dev/null 2>&1; then curl --connect-timeout 15 --max-time 300 --retry 2 -fsSL "$1" -o "$dir/install"
  elif command -v wget >/dev/null 2>&1; then wget -q -T 60 -O "$dir/install" "$1"
  else echo "This sandbox has neither curl nor wget." >&2; exit 5; fi
}
"#;

/// Each agent's own way to install it, without questions and for this user only. Cursor's SDK has code of its own.
pub(super) fn installer(agent: ProviderKind) -> Option<&'static str> {
    Some(match agent {
        ProviderKind::ClaudeCode => r#"fetch https://claude.ai/install.sh; bash "$dir/install""#,
        ProviderKind::Codex => r#"fetch https://chatgpt.com/codex/install.sh; CODEX_NON_INTERACTIVE=1 sh "$dir/install""#,
        ProviderKind::Opencode => r#"fetch https://opencode.ai/install; bash "$dir/install" --no-modify-path"#,
        // Into ~/.local/bin; it also adds that folder to the shell's profile, and agy updates itself from then on.
        ProviderKind::Antigravity => r#"fetch https://antigravity.google/cli/install.sh; bash "$dir/install""#,
        ProviderKind::Pi => {
            r#"command -v npm >/dev/null 2>&1 || { echo "pi installs with npm, which comes with Node.js. This sandbox has no Node.js." >&2; exit 5; }
npm install --global --prefix "$HOME/.local" --no-audit --no-fund @earendil-works/pi-coding-agent"#
        }
        // Its own installer: a prebuilt program into `~/.local/bin`, whose signature it checks with openssl. Without
        // openssl it builds from its package with Bun, which it installs first.
        ProviderKind::Omp => {
            r#"fetch https://omp.sh/install
if command -v openssl >/dev/null 2>&1; then sh "$dir/install" --binary; else sh "$dir/install" --source; fi"#
        }
        ProviderKind::Cursor | ProviderKind::Antigravity | ProviderKind::GrokBuild | ProviderKind::Acp => return None,
    })
}

/// [`BoxTask::Agent`]. One that Kybern can't install counts as ready: its driver says what is missing when it starts.
pub async fn provide(state: &AppState, agent: ProviderKind, install: bool) -> Result<There> {
    let context = crate::provider_accounts::context(state, &ProviderInstance::default_for(agent))?;
    if agent != ProviderKind::Cursor && installer(agent).is_none() || usable(state, agent, &context).await.is_ok() {
        return Ok(There::Ready);
    }
    if !install {
        return Ok(There::Missing);
    }
    let installed = match installer(agent) {
        Some(how) => run(state, agent, how, &context).await?,
        None => cursor::install(&context).await.map(drop).map_err(|error| error.to_string()),
    };
    Ok(match installed {
        Err(output) => There::Failed { output },
        Ok(()) => match usable(state, agent, &context).await {
            Ok(()) => There::Installed,
            Err(why) => There::Failed { output: format!("The installer finished, and the agent still can't run: {why}") },
        },
    })
}

/// Whether its driver would start it. A sign-in is not needed for that.
async fn usable(state: &AppState, agent: ProviderKind, context: &ProbeContext) -> Result<(), String> {
    // Cursor's probe asks for its models, which takes a sign-in.
    if agent == ProviderKind::Cursor {
        cursor::node_version(context).await.map_err(|error| error.to_string())?;
        return if cursor::installed(context) { Ok(()) } else { Err("its SDK isn't installed".into()) };
    }
    let Some(driver) = state.drivers.get(agent) else { return Ok(()) };
    let status = driver.probe_with_context(context).await;
    if status.available { Ok(()) } else { Err(status.unavailable_reason.unwrap_or_else(|| "it isn't installed".into())) }
}

async fn run(state: &AppState, agent: ProviderKind, how: &str, context: &ProbeContext) -> Result<Result<(), String>> {
    let mut command = tokio::process::Command::new("bash");
    command.args(["-c", &format!("{FETCH}{how}\n")]).envs(&context.env);
    // A service can put sign-ins into a box's environment. An installer has no use for one.
    for variable in crate::provider_accounts::credential_keys(agent).iter().chain(&["GH_TOKEN", "GITHUB_TOKEN"]) {
        command.env_remove(variable);
    }
    if let Some(home) = context.env.get("HOME").cloned().or_else(|| std::env::var("HOME").ok()) {
        command.current_dir(home);
    }
    let logs = state.paths.root.join("setup");
    Ok(setup::run_one(command, TIME, &logs).await?.map_err(|(_, output)| output))
}
