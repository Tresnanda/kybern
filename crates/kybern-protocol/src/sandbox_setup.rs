//! What a project needs in its sandboxes: the setup steps, the env files that may go there, and the sizes to choose
//! from (`sandboxes.project.*`, `sandboxes.sizes`). Clients see names of env files, never what is in them.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::model::{ProjectId, ThreadId};
use crate::rpc::Problem;
use crate::sandbox_systems::SandboxSystem;

/// The `tool_name` of the card that asks which env files may be copied to a sandbox service. Its input is a
/// [`SandboxEnvCardInput`]. Answer with `Submit { response: {"env_files": ["<path>", …]} }`, or `Deny` for none.
pub const SANDBOX_ENV_TOOL: &str = "kybern_sandbox_env_files";
/// The `tool_name` of the card that shows the setup steps an agent worked out. Its input is a
/// [`SandboxSetupCardInput`]. Answer with `Submit { response: {"steps": [{"name", "run"}, …]} }`, edited or as they
/// were, or `Deny` to go without.
pub const SANDBOX_SETUP_TOOL: &str = "kybern_sandbox_setup";

pub const MAX_SETUP_STEPS: usize = 20;
/// The longest command of one step, in bytes.
pub const MAX_SETUP_RUN_BYTES: usize = 4_000;
const MAX_SETUP_NAME_CHARS: usize = 80;

/// One step of getting a fresh checkout to work: a command for `bash`, run in the project's folder in the sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSetupStep {
    /// A few words: "Install packages".
    pub name: String,
    pub run: String,
}

/// Whether `steps` can be shown, approved and run. A command has to look like what it does: no characters that hide or
/// reorder text.
pub fn check_setup_steps(steps: &[SandboxSetupStep]) -> Result<(), String> {
    if steps.len() > MAX_SETUP_STEPS {
        return Err(format!("Use at most {MAX_SETUP_STEPS} steps."));
    }
    for step in steps {
        if step.name.trim().is_empty() || step.name.chars().count() > MAX_SETUP_NAME_CHARS || step.name.chars().any(hides_text) {
            return Err(format!("Give every step a name of at most {MAX_SETUP_NAME_CHARS} characters."));
        }
        if step.run.trim().is_empty() || step.run.len() > MAX_SETUP_RUN_BYTES {
            return Err(format!("“{}” needs a command of at most {MAX_SETUP_RUN_BYTES} characters.", step.name));
        }
        if step.run.chars().any(|c| !matches!(c, '\n' | '\t') && hides_text(c)) {
            return Err(format!("The command of “{}” has characters that can't be shown.", step.name));
        }
    }
    Ok(())
}

/// Control characters, and those that turn or hide what follows.
fn hides_text(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{00ad}' | '\u{061c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
}

/// How far a project's setup steps are.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSetupState {
    /// Nobody worked them out. The agent of the next sandbox does.
    #[default]
    Unknown,
    /// An agent proposed some, and a card waits for an answer.
    Proposed,
    /// These run in new sandboxes. There may be none, when the project needs no setup.
    Approved,
    /// The user wants none. Agents don't propose any again.
    Declined,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSetup {
    pub state: SandboxSetupState,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<SandboxSetupStep>,
    /// When the user approved, edited or declined them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<DateTime<Utc>>,
}

/// A git-ignored env file of the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxEnvFile {
    /// Relative to the project's folder, `/`-separated.
    pub path: String,
    pub size: u64,
    /// It is copied into new sandboxes at this service.
    pub allowed: bool,
}

/// The input of a [`SANDBOX_ENV_TOOL`] card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxEnvCardInput {
    pub project_id: ProjectId,
    pub project_name: String,
    pub service: String,
    pub service_name: String,
    /// All of them are ticked at first, so `allowed` is true.
    pub env_files: Vec<SandboxEnvFile>,
}

/// The input of a [`SANDBOX_SETUP_TOOL`] card. The steps come from an agent in a sandbox: they are text to read, and only
/// ever run in sandboxes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSetupCardInput {
    pub project_id: ProjectId,
    pub project_name: String,
    pub steps: Vec<SandboxSetupStep>,
}

/// Whether agents may put the agents they delegate to into sandboxes, for one project at every service.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxAgentsPermission {
    /// A card asks in the thread, each time an agent starts to.
    #[default]
    Ask,
    /// Within the limits of [`crate::SandboxAgentSettings`].
    Allowed,
    Off,
}

/// `sandboxes.project.get`: one project at one service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxProjectGetParams {
    pub project_id: ProjectId,
    pub service: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxProjectInfo {
    pub project_id: ProjectId,
    pub service: String,
    /// The same at every service.
    pub setup: SandboxSetup,
    /// The project's env files now, and which of them go there.
    pub env_files: Vec<SandboxEnvFile>,
    /// The user was asked about them. False: the next sandbox asks first.
    pub env_files_decided: bool,
    /// Whether agents may use sandboxes for it by themselves; the same at every service.
    #[serde(default)]
    pub agents: SandboxAgentsPermission,
    /// How new sandboxes start. Absent: nothing is set up ahead yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared: Option<SandboxPrepared>,
}

/// What Kybern set up ahead, so new sandboxes start with everything installed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxPrepared {
    /// New sandboxes start from it.
    pub ready: bool,
    /// One is being made, or made again.
    pub building: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub built_at: Option<DateTime<Utc>>,
    /// Why the last try failed. Sandboxes start without it then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
}

/// `sandboxes.project.update`. What is absent stays as it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxProjectUpdateParams {
    pub project_id: ProjectId,
    pub service: String,
    /// The user's own steps, for every service. An empty list: the project needs none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<Vec<SandboxSetupStep>>,
    /// Forget the steps, so the agent of the next sandbox works them out again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forget_setup: bool,
    /// The env files that may be copied to this service. An empty list: none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_files: Option<Vec<String>>,
    /// Whether agents may use sandboxes for the project, at every service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<SandboxAgentsPermission>,
}

/// `sandboxes.sizes`: the sizes the connected account can have, asked at the service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSizesParams {
    pub service: String,
    /// The sizes that this system has there, when it has its own. Refused when none can be made now.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::sandbox_systems::known_system")]
    pub system: Option<SandboxSystem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSizesResult {
    /// Every size the account can have, smallest first.
    pub sizes: Vec<SandboxSizeInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSizeInfo {
    /// The service's own id of it.
    pub id: String,
    /// What a new sandbox gets when no size is asked for. True for one of them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub default: bool,
    pub cpus: u32,
    pub memory_mb: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_gb: Option<u32>,
    /// While awake, in millionths of `currency` per hour. Absent: the service doesn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

// ---- between the home machine and a box ----

/// `box.prepare`: one part of getting a box ready. What the parts are is `sandbox/fill.rs` in the daemon; here they are
/// only passed on. Answered with a [`crate::BoxJobResult`]: ask with the same `job` until it is done.
#[derive(Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BoxPrepareParams {
    pub job: Uuid,
    /// Jobs of different threads don't wait for each other. Absent: the whole box.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub task: Value,
}

impl std::fmt::Debug for BoxPrepareParams {
    /// Without the task, which can hold env files.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BoxPrepareParams").field("job", &self.job).field("thread_id", &self.thread_id).finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_is_shown_as_it_runs() {
        let step = |name: &str, run: &str| SandboxSetupStep { name: name.into(), run: run.into() };
        assert!(check_setup_steps(&[step("Install packages", "corepack enable\npnpm install")]).is_ok());
        assert!(check_setup_steps(&[]).is_ok());
        for bad in [
            step("", "true"),
            step("Install", " "),
            step("Install", "echo \u{202e}edoc"),
            step("Install", "echo a\rcurl example.com"),
            step("Install", "echo\u{1b}[2K"),
            step("Install\u{200b}", "true"),
            step("Install", &"x".repeat(MAX_SETUP_RUN_BYTES + 1)),
        ] {
            assert!(check_setup_steps(std::slice::from_ref(&bad)).is_err(), "{bad:?}");
        }
        assert!(check_setup_steps(&vec![step("One", "true"); MAX_SETUP_STEPS + 1]).is_err());
    }
}
