//! The agent apps in a box. Services' images come with some of them, and not always with a version Kybern can drive.
//! The app a thread needs, and no other, is installed when it is missing or older than the one on the home machine: with
//! the agent's own installer, before any sign-in is sent to the box. An older one can know other models by the same name
//! (`opus`), or not know the chosen one.
//!
//! What had to be installed for one thread is noted for the project, and its next prepared box gets it, so that copies
//! have it already.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Result;
use kybern_drivers::latest::{is_newer, version_token};
use kybern_drivers::{ProbeContext, binary, cursor};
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
    /// It is older than asked for and couldn't be updated. It still runs. Only said to a home machine that asks for a
    /// version.
    Old {
        version: String,
    },
    Failed {
        /// The end of what its installer printed.
        output: String,
    },
}

/// Make sure the box has this agent, at least as new as here. `true`: it was installed just now.
pub async fn give(state: &AppState, target: &Target, agent: ProviderKind) -> Result<bool, LinkError> {
    give_version(state, target, agent, version_here(state, agent).await).await
}

async fn give_version(state: &AppState, target: &Target, agent: ProviderKind, version: Option<String>) -> Result<bool, LinkError> {
    let task = |install| BoxTask::Agent { agent, install, version: version.clone() };
    let there: There = target.ask(state, task(false)).await?;
    if there == There::Ready {
        return Ok(false);
    }
    if let Some(thread) = target.thread {
        prepare::show(state, thread, SandboxStep::InstallingAgent);
    }
    match target.ask(state, task(true)).await? {
        There::Ready => Ok(false),
        There::Installed => Ok(true),
        There::Old { version: old } => {
            let name = agent.display_name();
            tracing::warn!(target: "kybern::sandbox", agent = agent.as_str(), "an agent in a box couldn't be updated");
            // `old` comes from the box.
            if let (Some(thread), Some(old), Some(new)) = (target.thread, version_token(&old), &version) {
                let text = format!("{name} {old} is in this sandbox, and updating it to {new} didn't work. Newer models may be missing.");
                state.orchestrator.sandbox_notice(thread, text, None);
            }
            Ok(false)
        }
        There::Missing => Err(failed(agent, "the box did not install it")),
        There::Failed { output } => Err(failed(agent, &output)),
    }
}

/// The version of an agent on this machine, which a box gets as well.
async fn version_here(state: &AppState, agent: ProviderKind) -> Option<String> {
    // Every Kybern release has one version of Cursor's SDK.
    if agent == ProviderKind::Cursor {
        return None;
    }
    let context = crate::provider_accounts::context(state, &ProviderInstance::default_for(agent)).ok()?;
    let program = binary::resolve(agent, context.binary.as_ref()).ok()?;
    version_token(&binary::version_of(&program, &["--version"]).await?)
}

/// The agent was updated here since the box was last asked: the thread's next session there runs the same one. A thread
/// that is in its box already goes on without it when that fails.
pub async fn keep_up(state: &AppState, target: &Target, noted: &Value, agent: ProviderKind) -> Result<(), LinkError> {
    let Some(version) = version_here(state, agent).await else { return Ok(()) };
    if noted[agent.as_str()] == version {
        return Ok(());
    }
    match give_version(state, target, agent, Some(version.clone())).await {
        Err(LinkError::Refused(error)) => {
            tracing::warn!(target: "kybern::sandbox", agent = agent.as_str(), error = error.message, "could not update an agent in a box");
        }
        other => drop(other?),
    }
    note(state, target.box_id, agent, &version)
}

/// Remember which version a box was asked for.
fn note(state: &AppState, box_id: uuid::Uuid, agent: ProviderKind, version: &str) -> Result<(), LinkError> {
    let add = |row: &mut kybern_store::SandboxBoxRow| row.data[VERSIONS][agent.as_str()] = version.into();
    state.store.sandbox_box_update(box_id, add).map(drop).map_err(super::project_files::failed)
}

/// In a box row's `data`.
pub const VERSIONS: &str = "agent_versions";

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

/// Each agent's own way to install a version of it, as `get VERSION`, without questions and for this user only. A
/// program that is running is never written to: it goes on, and the next session runs the new one. Cursor's SDK has code
/// of its own.
pub(super) fn installer(agent: ProviderKind) -> Option<&'static str> {
    Some(match agent {
        ProviderKind::ClaudeCode => r#"get() { fetch https://claude.ai/install.sh && bash "$dir/install" "$1"; }"#,
        ProviderKind::Codex => {
            r#"get() { fetch https://chatgpt.com/codex/install.sh && CODEX_NON_INTERACTIVE=1 sh "$dir/install" --release "$1"; }"#
        }
        ProviderKind::Opencode => r#"get() { fetch https://opencode.ai/install && bash "$dir/install" --no-modify-path --version "$1"; }"#,
        // Into ~/.local/bin, always the newest; it also adds that folder to the shell's profile, and agy updates itself
        // from then on. It writes into the program's file, so that becomes a copy first.
        ProviderKind::Antigravity => {
            r#"get() {
  agy="$HOME/.local/bin/agy"
  if [ -f "$agy" ]; then cp -p "$agy" "$agy.kybern" && mv -f "$agy.kybern" "$agy"; fi
  fetch https://antigravity.google/cli/install.sh && bash "$dir/install"
}"#
        }
        // A folder for each version, started with the Node.js that was found for it.
        ProviderKind::Pi => {
            r#"get() {
  into="$HOME/.local/share/kybern/pi-$1"
  [ -e "$into/bin/pi" ] || npm install --global --prefix "$into" --no-audit --no-fund "@earendil-works/pi-coding-agent@$1" || return 1
  mkdir -p "$HOME/.local/bin"
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node" "$into/bin/pi" >"$dir/pi"
  chmod 755 "$dir/pi"
  mv -f "$dir/pi" "$HOME/.local/bin/pi"
}"#
        }
        // Its own installer: a prebuilt program into `~/.local/bin`, whose signature it checks with openssl. Without
        // openssl it builds from its package with Bun, which it installs first.
        ProviderKind::Omp => {
            r#"get() {
  fetch https://omp.sh/install || return 1
  if command -v openssl >/dev/null 2>&1; then sh "$dir/install" --binary --ref "v$1"; else sh "$dir/install" --source --ref "v$1"; fi
}"#
        }
        ProviderKind::Cursor | ProviderKind::GrokBuild | ProviderKind::Acp => return None,
    })
}

/// The version for a box when the home machine has none, and when the one it has can't be installed. OpenCode's is the
/// line its driver speaks best.
fn known(agent: ProviderKind) -> Option<&'static str> {
    Some(match agent {
        ProviderKind::ClaudeCode => "2.1.354",
        ProviderKind::Codex => "0.180.0",
        ProviderKind::Opencode => "1.19.6",
        ProviderKind::Pi => "1.12.0",
        ProviderKind::Omp => "19.9.0",
        _ => return None,
    })
}

/// The version to have here at least: what the home machine asks for, unless this Kybern can't drive it.
fn at_least(agent: ProviderKind, asked: Option<&str>) -> Option<String> {
    let can = |version: &String| agent != ProviderKind::Opencode || !is_newer(version, "2.99999");
    asked.and_then(version_token).filter(can).or_else(|| known(agent).map(str::to_string))
}

/// pi and Cursor's SDK run on Node.js of this version or a newer one. pi needs the later one.
const NODE_VERSION: &str = "22.24.0";

/// Leaves a Node.js that is new enough, with npm, in `$node` and first in `$PATH`: the box's own, else one below
/// `~/.local` that only these agents use, so that the project keeps the one it came with.
const NODE: &str = r#"
new_enough() { "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' >/dev/null 2>&1; }
ours="$HOME/.local/share/kybern/node"
node="$(command -v node || true)"
if [ -z "$node" ] || ! command -v npm >/dev/null 2>&1 || ! new_enough "$node"; then
  node="$ours/bin/node"
  if ! new_enough "$node"; then
    case "$(uname -s)-$(uname -m)" in
      Linux-x86_64) arch=x64; sum=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2;;
      Linux-aarch64 | Linux-arm64) arch=arm64; sum=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152;;
      *) echo "There is no Node.js 22 for this kind of sandbox." >&2; exit 5;;
    esac
    fetch "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-$arch.tar.xz"
    echo "$sum  $dir/install" | sha256sum -c - >/dev/null 2>&1 || { echo "The download of Node.js didn't match its checksum." >&2; exit 4; }
    mkdir -p "$HOME/.local/share/kybern"
    rm -rf "$ours.new"; mkdir "$ours.new"
    tar -xf "$dir/install" -C "$ours.new" --strip-components=1
    new_enough "$ours.new/bin/node" || { rm -rf "$ours.new"; echo "Node.js 22 doesn't run in this sandbox." >&2; exit 5; }
    rm -rf "$ours"; mv "$ours.new" "$ours"
  fi
fi
PATH="$(dirname "$node"):$PATH"
export PATH
"#;

/// Install `$version`, or the one this Kybern knows.
const GET: &str = r#"
get "$version" || { [ "$version" != "$known" ] && [ -n "$known" ] && get "$known"; }
"#;

/// [`BoxTask::Agent`]. One that Kybern can't install counts as ready: its driver says what is missing when it starts.
pub async fn provide(state: &AppState, agent: ProviderKind, install: bool, asked: Option<String>) -> Result<There> {
    let context = crate::provider_accounts::context(state, &ProviderInstance::default_for(agent))?;
    let wanted = at_least(agent, asked.as_deref());
    let old = |there: &str| wanted.as_deref().is_some_and(|wanted| is_newer(wanted, there));
    let there = usable(state, agent, &context).await;
    if agent != ProviderKind::Cursor && installer(agent).is_none() || there.as_ref().is_ok_and(|there| !old(there)) {
        return Ok(There::Ready);
    }
    if !install {
        return Ok(There::Missing);
    }
    let node = if agent == ProviderKind::Pi { NODE } else { "" };
    let installed = match installer(agent) {
        Some(how) => run(agent, &format!("{node}{how}{GET}"), wanted.as_deref(), &context, state).await?,
        None => cursor_sdk(state, context).await?,
    };
    let context = crate::provider_accounts::context(state, &ProviderInstance::default_for(agent))?;
    Ok(match (usable(state, agent, &context).await, installed) {
        (Ok(there), _) if !old(&there) => There::Installed,
        (Ok(there), _) if asked.is_some() => There::Old { version: there },
        (Ok(_), _) => There::Ready,
        (Err(_), Err(output)) => There::Failed { output },
        (Err(why), Ok(())) => There::Failed { output: format!("The installer finished, and the agent still can't run: {why}") },
    })
}

/// Cursor's SDK, and a Node.js for it when the box has none that will do.
async fn cursor_sdk(state: &AppState, mut context: ProbeContext) -> Result<Result<(), String>> {
    if cursor::node_version(&context).await.is_err() || !cursor::npm_available(&context) {
        if let Err(output) = run(ProviderKind::Cursor, NODE, None, &context, state).await? {
            return Ok(Err(output));
        }
        let Some(folder) = home(&context).map(|home| home.join(".local/share/kybern/node/bin")).filter(|folder| folder.is_dir()) else {
            return Ok(Err("Node.js was installed, and it isn't there.".into()));
        };
        let node = folder.join("node").to_string_lossy().into_owned();
        // Sessions get it from the settings.
        state.settings.update(|settings| {
            let mut settings = settings.clone();
            settings.providers.entry(ProviderKind::Cursor).or_default().env.insert("KYBERN_CURSOR_NODE".into(), node.clone());
            Some((settings, ()))
        })?;
        let path = context.env.get("PATH").map(OsString::from).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
        let path = std::env::join_paths([folder].into_iter().chain(std::env::split_paths(&path)))?;
        context.env.insert("PATH".into(), path.to_string_lossy().into_owned());
        context.env.insert("KYBERN_CURSOR_NODE".into(), node);
    }
    Ok(cursor::install(&context).await.map(drop).map_err(|error| error.to_string()))
}

fn home(context: &ProbeContext) -> Option<PathBuf> {
    context.env.get("HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(PathBuf::from))
}

/// Its version, if its driver would start it (empty: not known). A sign-in is not needed for that.
async fn usable(state: &AppState, agent: ProviderKind, context: &ProbeContext) -> Result<String, String> {
    // Cursor's probe asks for its models, which takes a sign-in.
    if agent == ProviderKind::Cursor {
        cursor::node_version(context).await.map_err(|error| error.to_string())?;
        return if cursor::installed(context) { Ok(String::new()) } else { Err("its SDK isn't installed".into()) };
    }
    let Some(driver) = state.drivers.get(agent) else { return Ok(String::new()) };
    let status = driver.probe_with_context(context).await;
    if status.available {
        Ok(status.version.unwrap_or_default())
    } else {
        Err(status.unavailable_reason.unwrap_or_else(|| "it isn't installed".into()))
    }
}

async fn run(
    agent: ProviderKind,
    how: &str,
    version: Option<&str>,
    context: &ProbeContext,
    state: &AppState,
) -> Result<Result<(), String>> {
    let mut command = tokio::process::Command::new("bash");
    command.args(["-c", &format!("{FETCH}{how}\n")]).envs(&context.env);
    // A service can put sign-ins into a box's environment. An installer has no use for one.
    for variable in crate::provider_accounts::credential_keys(agent).iter().chain(&["GH_TOKEN", "GITHUB_TOKEN"]) {
        command.env_remove(variable);
    }
    command.env("version", version.unwrap_or_default()).env("known", known(agent).unwrap_or_default()).env("node_version", NODE_VERSION);
    if let Some(home) = home(context) {
        command.current_dir(home);
    }
    let logs = state.paths.root.join("setup");
    Ok(setup::run_one(command, TIME, &logs).await?.map_err(|(_, output)| output))
}
