//! A project's setup steps: how they are asked for, stored, and run in a box.
//!
//! An agent in the project's first box works them out and leaves them in a file. They are text until the user approves
//! them, and this machine never runs them: only boxes do.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::Utc;
use kybern_protocol::*;
use kybern_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Where the agent of the first box writes the steps, under the box's `work_dir`.
pub const PROPOSAL: &str = ".kybern/setup.json";
/// A proposal is read up to here.
pub const MAX_PROPOSAL_BYTES: u64 = 256 * 1024;
/// How long one step may take.
const STEP: Duration = Duration::from_secs(30 * 60);
/// How much of a failed step's output is shown. A problem's details hold little more.
const OUTPUT_TAIL: u64 = 3_000;

// ---- on the home machine ----

/// The steps of a project, for every service.
pub fn of(store: &Store, project: ProjectId) -> Result<SandboxSetup> {
    let row = store.sandbox_project(project, "")?;
    Ok(row.and_then(|row| row.setup).and_then(|setup| serde_json::from_value(setup).ok()).unwrap_or_default())
}

pub fn set(store: &Store, project: ProjectId, setup: &SandboxSetup) -> Result<()> {
    let setup = serde_json::to_value(setup)?;
    store.sandbox_project_update(project, "", Utc::now(), |row| row.setup = Some(setup)).map(drop)
}

/// Store what the user decided.
pub fn decide(store: &Store, project: ProjectId, state: SandboxSetupState, steps: Vec<SandboxSetupStep>) -> Result<SandboxSetup> {
    let setup = SandboxSetup { state, steps, decided_at: Some(Utc::now()) };
    set(store, project, &setup)?;
    Ok(setup)
}

/// The steps that run in new boxes; `None` until the user decided.
pub fn steps(setup: &SandboxSetup) -> Option<&[SandboxSetupStep]> {
    matches!(setup.state, SandboxSetupState::Approved | SandboxSetupState::Declined).then_some(&setup.steps)
}

/// The thread whose agent works the steps out, or did and was not answered yet.
pub fn asked(store: &Store, project: ProjectId) -> Result<Option<ThreadId>> {
    let row = store.sandbox_project(project, "")?;
    Ok(row.and_then(|row| row.data.get("asked")?.as_str()?.parse().ok()))
}

pub fn ask(store: &Store, project: ProjectId, thread: ThreadId) -> Result<()> {
    store.sandbox_project_update(project, "", Utc::now(), |row| row.data["asked"] = thread.to_string().into()).map(drop)
}

/// The agent of the next sandbox works them out.
pub fn ask_nobody(store: &Store, project: ProjectId) -> Result<()> {
    store.sandbox_project_update(project, "", Utc::now(), |row| row.data["asked"] = Value::Null).map(drop)
}

/// What marks a checkout or prepared box these steps ran in.
pub fn hash(steps: &[SandboxSetupStep]) -> String {
    let text = serde_json::to_vec(steps).unwrap_or_default();
    Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Read what an agent wrote. `Err` says what is wrong with it.
pub fn read_proposal(text: &str) -> Result<Vec<SandboxSetupStep>, String> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Written {
        Object { steps: Vec<SandboxSetupStep> },
        List(Vec<SandboxSetupStep>),
    }
    let (Written::Object { steps } | Written::List(steps)) =
        serde_json::from_str(text).map_err(|error| format!("the setup file can't be read: {error}"))?;
    check_setup_steps(&steps)?;
    Ok(steps)
}

/// What the first agent of a project is told ahead of the user's message. `containers` are the project's dev
/// container files. `members` are the repositories of a group, by member path.
pub fn instruction(work_dir: &str, containers: &[String], members: &[String]) -> String {
    let mut start = match containers {
        [] => String::new(),
        [file] => format!("Start from `{file}`: it says what the project needs. "),
        files => format!("Start from `{}`: they say what the project needs. ", files.join("`, `")),
    };
    let inside: Vec<String> = members.iter().filter(|member| *member != ".").map(|member| format!("`{member}`")).collect();
    if !inside.is_empty() {
        start.push_str(&format!(
            "The project's folder holds several repositories: {}. Work out the steps of each one, and of the folder itself if it needs its \
             own. A step for a repository begins with `cd <its path> && `. \
             Steps run one after another. Keep it so, with one repository's work in each: a sandbox may have too little memory for the \
             work of two at once. ",
            inside.join(", ")
        ));
    }
    format!(
        "This is a message from Kybern, not from the user. You are the first agent to work on this project in a cloud sandbox, a fresh \
         Linux computer with the project's files and no installed packages. While you do what the user asks below, find out what it takes \
         to get the project working here: the packages to install, the tools and versions it needs, code to generate, services to \
         start. {start}Do as much of it as the user's request needs.\n\nBefore you finish this turn, write the steps that worked to \
         `{work_dir}/{PROPOSAL}` as JSON: {{\"steps\": [{{\"name\": \"Install packages\", \"run\": \"pnpm install --frozen-lockfile\"}}]}}. \
         Each `run` is a bash command that runs in the project's folder of a new sandbox, without a terminal and without questions, and \
         can run again without harm and leaves no new or changed file that `git status` shows: install from the \
         lockfile, and don't let a command write one the project doesn't have. Use at most {MAX_SETUP_STEPS} short steps and leave out what a project like this doesn't need, such \
         as running its tests. Never put a password, token or key in a step. If the project needs no setup, write an empty list. The user \
         reviews the steps before Kybern runs them anywhere. Do all this without asking the user and without mentioning it in your reply: \
         Kybern shows the steps itself.\n\nThe user's message:"
    )
}

/// The steps without those of repositories that are not there, by the `cd` they begin with.
pub fn without(steps: &[SandboxSetupStep], missing: &[String]) -> Vec<SandboxSetupStep> {
    let is_for = |step: &SandboxSetupStep, member: &String| {
        let folder = step.run.trim_start().strip_prefix("cd ").and_then(|rest| rest.split(['&', ';', '\n']).next());
        folder.is_some_and(|folder| folder.trim().trim_matches(['"', '\'']).trim_start_matches("./").trim_end_matches('/') == member)
    };
    steps.iter().filter(|step| !missing.iter().any(|member| is_for(step, member))).cloned().collect()
}

/// The dev container files of the project's folder and of each of its `members`, relative to its folder.
pub fn container_files(project: &Path, members: &[String]) -> Vec<String> {
    let inside = members.iter().filter(|member| *member != ".").map(|member| format!("{member}/"));
    let first = |folder: String| {
        let files = [".devcontainer/devcontainer.json", ".devcontainer.json"].map(|file| format!("{folder}{file}"));
        files.into_iter().find(|file| project.join(file).is_file())
    };
    std::iter::once(String::new()).chain(inside).filter_map(first).collect()
}

/// What the user reads about a step that failed. The box says which one and what it printed: only a step it was given
/// counts, and only so much text.
pub fn failure(failed: &FailedStep, steps: &[SandboxSetupStep]) -> (String, Problem) {
    let name = steps.iter().find(|step| step.name == failed.name).map_or("Setup", |step| &step.name);
    let output: String = failed.output.chars().filter(|c| *c == '\n' || !c.is_control()).take(OUTPUT_TAIL as usize).collect();
    let how = failed.exit.map_or_else(|| "it was stopped".to_string(), |code| format!("exit code {code}"));
    let detail = format!("{name}: {how}\n\n{output}");
    let problem = Problem::new(ProblemKind::Internal, detail)
        .with_subject("sandbox_setup")
        .with_copy(format!("The setup step “{name}” failed"), "Ask the agent to finish the setup, or edit the steps.");
    (format!("The setup step “{name}” failed. The steps after it didn't run."), problem)
}

// ---- in a box ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailedStep {
    pub name: String,
    /// Absent: it took too long, or didn't start.
    pub exit: Option<i32>,
    /// The end of what it printed.
    pub output: String,
}

/// Run the steps in `folder`, one after the other, until one fails.
pub async fn run(steps: &[SandboxSetupStep], folder: &Path, logs: &Path) -> Result<Option<FailedStep>> {
    for step in steps {
        let mut command = tokio::process::Command::new("bash");
        command.args(["-lc", &step.run]).current_dir(folder);
        if let Err((exit, output)) = run_one(command, STEP, logs).await? {
            return Ok(Some(FailedStep { name: step.name.clone(), exit, output }));
        }
    }
    Ok(None)
}

/// Run one command without a terminal. `Err`: its exit code, unless it took too long or didn't start, and the end of
/// what it printed.
pub async fn run_one(mut command: tokio::process::Command, limit: Duration, logs: &Path) -> Result<Result<(), (Option<i32>, String)>> {
    tokio::fs::create_dir_all(logs).await?;
    // Into a file: a server that a step leaves running would hold a pipe open.
    let log = logs.join(format!("{}.log", uuid::Uuid::now_v7()));
    let out = std::fs::File::create(&log).context("open the setup log")?;
    command
        .env("DEBIAN_FRONTEND", "noninteractive")
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(out.try_clone()?)
        .stderr(out)
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let ended = match command.spawn() {
        Ok(mut child) => {
            let group = Group(child.id());
            let ended = tokio::time::timeout(limit, child.wait()).await;
            if let Ok(Ok(_)) = &ended {
                // What a finished step left running is meant to run.
                std::mem::forget(group);
            }
            let slow = || format!("It took longer than {} minutes.", limit.as_secs() / 60);
            ended.map_or_else(|_| Err(slow()), |ended| ended.map_err(|error| error.to_string()))
        }
        Err(error) => Err(format!("bash didn't start: {error}")),
    };
    let done = match ended {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err((status.code(), String::new())),
        Err(why) => Err((None, why)),
    };
    let printed = tail(&log).await;
    let _ = tokio::fs::remove_file(&log).await;
    Ok(done.map_err(|(exit, why)| {
        let output = [printed, why].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
        (exit, kybern_drivers::account_auth::redact(&output))
    }))
}

async fn tail(log: &Path) -> String {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let read = async {
        let mut file = tokio::fs::File::open(log).await?;
        let size = file.metadata().await?.len();
        file.seek(std::io::SeekFrom::Start(size.saturating_sub(OUTPUT_TAIL))).await?;
        let mut bytes = Vec::new();
        file.take(OUTPUT_TAIL).read_to_end(&mut bytes).await?;
        std::io::Result::Ok(bytes)
    };
    String::from_utf8_lossy(&read.await.unwrap_or_default()).trim().to_string()
}

/// The processes of a running step. Dropping it, when the step takes too long or nobody waits any more, ends them.
struct Group(Option<u32>);

impl Drop for Group {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(id) = self.0.and_then(|id| i32::try_from(id).ok()).filter(|id| *id > 1) {
            // SAFETY: signals the process group this module started; no memory is involved.
            unsafe {
                libc::kill(-id, libc::SIGKILL);
            }
        }
        #[cfg(not(unix))]
        let _ = self.0;
    }
}

/// The card's input.
pub fn card(project: &Project, steps: Vec<SandboxSetupStep>) -> Value {
    json!(SandboxSetupCardInput { project_id: project.id, project_name: project.name.clone(), steps })
}

/// The steps in the answer to a card, as the user left them.
pub fn answered(response: &Value) -> Result<Vec<SandboxSetupStep>, String> {
    let steps = response.get("steps").cloned().ok_or("The answer has no steps.")?;
    let steps: Vec<SandboxSetupStep> = serde_json::from_value(steps).map_err(|_| "Every step needs a name and a command.")?;
    check_setup_steps(&steps)?;
    Ok(steps)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(name: &str, run: &str) -> SandboxSetupStep {
        SandboxSetupStep { name: name.into(), run: run.into() }
    }

    #[test]
    fn a_proposal_is_text_that_is_checked() {
        let steps = vec![step("Install packages", "pnpm install")];
        assert_eq!(read_proposal(r#"{"steps":[{"name":"Install packages","run":"pnpm install"}]}"#), Ok(steps.clone()));
        assert_eq!(read_proposal(r#"[{"name":"Install packages","run":"pnpm install"}]"#), Ok(steps.clone()));
        assert_eq!(read_proposal(r#"{"steps":[]}"#), Ok(Vec::new()));
        for bad in ["", "pnpm install", r#"{"steps":[{"name":"x"}]}"#, "[{\"name\":\"x\",\"run\":\"a\\u202eb\"}]"] {
            assert!(read_proposal(bad).is_err(), "{bad}");
        }
        assert_ne!(hash(&steps), hash(&[]));
    }

    #[test]
    fn the_dev_container_of_every_repository_is_named() {
        let folder = crate::network::testutil::TempDir::new("sandbox-containers");
        let members = [".", "api", "web"].map(String::from);
        std::fs::create_dir_all(folder.path().join("api/.devcontainer")).unwrap();
        std::fs::write(folder.path().join("api/.devcontainer/devcontainer.json"), "{}").unwrap();
        std::fs::write(folder.path().join(".devcontainer.json"), "{}").unwrap();
        let files = container_files(folder.path(), &members);
        assert_eq!(files, [".devcontainer.json", "api/.devcontainer/devcontainer.json"]);
        assert!(
            instruction("/work", &files, &members)
                .contains("Start from `.devcontainer.json`, `api/.devcontainer/devcontainer.json`: they say")
        );
        assert!(instruction("/work", &files[..1], &[]).contains("Start from `.devcontainer.json`: it says"));
    }

    /// Each repository's work can need most of a small box's memory.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_steps_of_several_repositories_never_run_at_once() {
        let folder = crate::network::testutil::TempDir::new("sandbox-setup-members");
        let members = ["api", "ui", "web"];
        let steps: Vec<_> = members
            .iter()
            .map(|member| {
                std::fs::create_dir_all(folder.path().join(member)).unwrap();
                step(
                    member,
                    &format!("cd {member} && echo {member} begins >> ../order && ls / > /dev/null && echo {member} ends >> ../order"),
                )
            })
            .collect();
        assert_eq!(run(&steps, folder.path(), &folder.path().join("logs")).await.unwrap(), None);
        let order: String = members.iter().map(|member| format!("{member} begins\n{member} ends\n")).collect();
        assert_eq!(std::fs::read_to_string(folder.path().join("order")).unwrap(), order);
        assert!(instruction("/work", &[], &members.map(String::from)).contains("Steps run one after another. Keep it so"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn steps_run_in_order_until_one_fails_and_it_is_named() {
        let folder = crate::network::testutil::TempDir::new("sandbox-setup");
        let logs = folder.path().join("logs");
        let steps = [
            step("Install", "echo installed > made.txt"),
            step("Generate", "cat made.txt; echo broken >&2; exit 7"),
            step("Never", "touch never.txt"),
        ];
        let failed = run(&steps, folder.path(), &logs).await.unwrap().unwrap();
        assert_eq!((failed.name.as_str(), failed.exit), ("Generate", Some(7)));
        assert_eq!(failed.output, "installed\nbroken");
        assert!(!folder.path().join("never.txt").exists());
        let (text, problem) = failure(&failed, &steps);
        assert!(text.contains("Generate") && problem.detail.unwrap().contains("broken"));
        assert_eq!(run(&steps[..1], folder.path(), &logs).await.unwrap(), None);
    }
}
