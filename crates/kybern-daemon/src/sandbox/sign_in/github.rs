//! The user's GitHub login in sandboxes, so `git push` and `gh` work there directly.
//!
//! * **Source:** a token pasted for sandboxes (sealed in the secret store), else the GitHub CLI's login on this machine,
//!   read with `gh auth token` for the host of the project's origin each time and kept nowhere else.
//! * **Switch:** one for all sandboxes and one per project that wins (`Settings.sandboxes`). Left alone it is on when
//!   there is a login.
//! * **Delivery:** [`for_box`] says what a box gets each time the home machine connects to it. It goes out with
//!   `box.git`, stays in the box daemon's memory, and reaches agents and terminals in their environment
//!   ([`add_to_environment`]). It is never part of a prepared box or of what is saved home, because neither step asks
//!   for it.
//!
//! **What can't be promised:** a token that was handed out can't be taken back. Turning the switch off, signing out or
//! deleting the box stops new use, but what already runs keeps its environment, and a program in the box may have
//! copied the token somewhere. Only revoking it at GitHub ends it. A token limited to some repositories bounds that.

use std::collections::BTreeMap;
use std::path::PathBuf;

use anyhow::Result;
use kybern_protocol::methods::Method;
use kybern_protocol::*;
use serde_json::{Value, json};

use super::super::push;
use super::{GithubSwitch, answer, not_saved, parse, refused_key};
use crate::github::GhErrorKind;
use crate::secret_store::SecretSource;
use crate::state::AppState;

const TOKEN: &str = "sandbox.github.token";
const SUBJECT: &str = "sandbox_github";
const HOST: &str = "github.com";
/// `ProblemAction.id`: open the GitHub login for sandboxes.
const SET_UP: &str = "sandbox_github";

/// How this machine's GitHub login is read.
#[derive(Default)]
pub struct Source {
    /// The tests' stand-in for `gh`.
    #[cfg(test)]
    pub program: std::sync::Mutex<Option<String>>,
    /// The tests' folder of `gh`'s own files.
    #[cfg(test)]
    pub folder: std::sync::Mutex<Option<PathBuf>>,
}

impl Source {
    #[cfg(not(test))]
    pub fn program(&self) -> String {
        "gh".into()
    }

    /// Tests never run the real `gh`, which could find a real login.
    #[cfg(test)]
    pub fn program(&self) -> String {
        super::lock(&self.program).clone().unwrap_or_else(|| "kybern-test-has-no-gh".into())
    }

    /// Where `gh` keeps its files.
    #[cfg(not(test))]
    fn folder(&self) -> Option<PathBuf> {
        let named = |name| std::env::var_os(name).filter(|path| !path.is_empty()).map(PathBuf::from);
        if let Some(folder) = named("GH_CONFIG_DIR") {
            return Some(folder);
        }
        if let Some(folder) = named("XDG_CONFIG_HOME") {
            return Some(folder.join("gh"));
        }
        #[cfg(windows)]
        if let Some(folder) = named("AppData") {
            return Some(folder.join("GitHub CLI"));
        }
        Some(directories::BaseDirs::new()?.home_dir().join(".config/gh"))
    }

    #[cfg(test)]
    fn folder(&self) -> Option<PathBuf> {
        super::lock(&self.folder).clone()
    }

    /// Changes when somebody signs in or out with `gh`, which writes this file then, wherever it keeps the token.
    pub fn logins_mark(&self) -> Option<(std::time::SystemTime, u64)> {
        let file = std::fs::metadata(self.folder()?.join("hosts.yml")).ok()?;
        Some((file.modified().ok()?, file.len()))
    }
}

/// A login, or why there is none.
enum Login {
    Found(SandboxGithubSource, SecretText),
    /// `origin` is on a host GitHub's CLI doesn't know, so it isn't GitHub.
    NotGithub,
    Missing(Box<Problem>),
}

fn problem(kind: ProblemKind, title: &str, hint: &str, detail: impl Into<String>, action: ProblemAction) -> Problem {
    Problem::new(kind, detail).with_subject(SUBJECT).with_copy(title, hint).with_action(action)
}

fn missing(kind: GhErrorKind, detail: String) -> Problem {
    let theirs = crate::github::gh_problem(kind, detail.clone());
    let hint = "Until then, sandboxes can't push or use gh, but everything else in them works.";
    let title = if theirs.kind == ProblemKind::ToolMissing {
        "Install GitHub CLI to use GitHub in sandboxes"
    } else {
        "Sign in to GitHub for sandboxes"
    };
    let action = theirs.action.unwrap_or_else(|| ProblemAction::new(SET_UP, "Set up GitHub"));
    problem(theirs.kind, title, hint, detail, action)
}

fn refused(source: SandboxGithubSource) -> Problem {
    let (hint, action) = match source {
        SandboxGithubSource::Token => ("Add a new token, then try again.", ProblemAction::new(SET_UP, "Add a new token")),
        SandboxGithubSource::Gh => (
            "Sign in to the GitHub CLI again, then try again.",
            ProblemAction::new("sign_in", "Sign in to GitHub").with_params(json!({ "provider": "gh" })),
        ),
    };
    problem(ProblemKind::SignedOut, "GitHub refused the login for sandboxes", hint, "GitHub answered 401", action)
}

/// A host name and nothing else: it becomes part of git settings.
fn is_host(host: &str) -> bool {
    !host.is_empty() && host.len() <= 253 && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
}

async fn login(state: &AppState, host: &str) -> Login {
    if host == HOST {
        match crate::secret_store::store_of(state).and_then(|store| store.get(TOKEN)) {
            Ok(Some(token)) => return Login::Found(SandboxGithubSource::Token, SecretText(token.expose().to_string())),
            Ok(None) => {}
            Err(error) => tracing::warn!(target: "kybern::sandbox", %error, "could not read the GitHub token for sandboxes"),
        }
    }
    let folder = state.settings.dir().to_path_buf();
    // Its answer is the token, so only a failure's own words are ever kept.
    match crate::github::run(&folder, &state.sandbox_sign_ins.github.program(), &["auth", "token", "--hostname", host]).await {
        Ok(token) if token.len() >= 8 && token.chars().all(|c| c.is_ascii_graphic()) => {
            Login::Found(SandboxGithubSource::Gh, SecretText(token))
        }
        Ok(_) => Login::Missing(Box::new(missing(GhErrorKind::GhAuth, "gh auth token gave no token".into()))),
        Err(_) if host != HOST => Login::NotGithub,
        Err(error) => {
            let no_program = error.chain().any(|cause| cause.is::<kybern_protocol::process::SpawnError>());
            {
                let kind = if no_program { GhErrorKind::GhMissing } else { GhErrorKind::GhAuth };
                Login::Missing(Box::new(missing(kind, format!("{error:#}"))))
            }
        }
    }
}

struct Project {
    path: PathBuf,
    origin: Option<String>,
    /// The host of `origin`.
    host: Option<String>,
    /// The origins of a group's repositories, by member path. `path` is then the first of them, and `host` GitHub's when
    /// one of them is there.
    members: Vec<(String, Option<String>)>,
}

async fn project(state: &AppState, id: ProjectId) -> Result<Option<Project>> {
    let Some(project) = state.store.project_get(id)? else { return Ok(None) };
    let path = PathBuf::from(&project.path);
    if project.kind != ProjectKind::Group {
        let origin = kybern_git::Repo::new(&path).config_get("remote.origin.url").await;
        let host = host_of(origin.as_deref());
        return Ok(Some(Project { path, origin, host, members: Vec::new() }));
    }
    let mut members = Vec::new();
    for member in &project.members {
        let folder = crate::orchestrator::group_git::member_dir(&path, &member.path);
        if folder.join(".git").exists() {
            members.push((member.path.clone(), kybern_git::Repo::new(&folder).config_get("remote.origin.url").await));
        }
    }
    let hosts: Vec<String> = members.iter().filter_map(|(_, origin)| host_of(origin.as_deref())).collect();
    let host = hosts.iter().find(|host| *host == HOST).or(hosts.first()).cloned();
    let first = members.first().map(|(member, _)| crate::orchestrator::group_git::member_dir(&path, member));
    Ok(Some(Project { path: first.unwrap_or(path), origin: None, host, members }))
}

fn host_of(origin: Option<&str>) -> Option<String> {
    let remote = crate::network::git_transfer::normalize_remote(origin?)?;
    remote.split_once('/').map(|(host, _)| host.to_string()).filter(|host| is_host(host))
}

/// What git and `gh` in a box of this project work with, asked each time the home machine connects to it.
///
/// Without a login the box starts all the same. The problem is only given when the user turned the switch on by hand,
/// so somebody who doesn't use GitHub isn't told about it in every thread.
pub async fn for_box(state: &AppState, project_id: ProjectId) -> (BoxGitParams, Option<Problem>) {
    let project = match project(state, project_id).await {
        Ok(Some(project)) => project,
        Ok(None) => return Default::default(),
        Err(error) => {
            tracing::warn!(target: "kybern::sandbox", %error, "could not read a sandbox's project");
            return Default::default();
        }
    };
    let (author_name, author_email) = kybern_git::Repo::new(&project.path).identity().await;
    let switch = switches(state, Some(project_id));
    let wanted = switch.1.or(switch.0);
    let (github, problem) = match project.host.filter(|_| wanted != Some(false)) {
        None => (None, None),
        Some(host) => match login(state, &host).await {
            Login::Found(_, token) => (Some(BoxGithubLogin { host, token }), None),
            Login::NotGithub => (None, None),
            Login::Missing(problem) => (None, wanted.map(|_| *problem)),
        },
    };
    let through_home = |origin: Option<&str>| push::path(github.is_some(), origin) == push::PushPath::ThroughHome;
    let members_through_home: Vec<String> =
        project.members.iter().filter(|(_, origin)| through_home(origin.as_deref())).map(|(path, _)| path.clone()).collect();
    let push_through_home = match project.members.is_empty() {
        true => through_home(project.origin.as_deref()),
        false => !members_through_home.is_empty(),
    };
    (BoxGitParams { author_name, author_email, github, push_through_home, members_through_home, sessions: None }, problem)
}

/// Whether the user turned the GitHub login off: for `project`, or for all sandboxes.
pub fn turned_off(state: &AppState, project: Option<ProjectId>) -> bool {
    let (all, own) = switches(state, project);
    own.or(all) == Some(false)
}

/// The switch that turned it off for `project`.
pub fn switch_that_is_off(state: &AppState, project: ProjectId) -> GithubSwitch {
    match switches(state, Some(project)).1 {
        Some(_) => GithubSwitch::Project,
        None => GithubSwitch::All,
    }
}

/// The switch for all sandboxes and the project's own.
fn switches(state: &AppState, project: Option<ProjectId>) -> (Option<bool>, Option<bool>) {
    let sandboxes = state.settings.get().sandboxes;
    (sandboxes.github, project.and_then(|id| sandboxes.github_projects.get(&id).copied()))
}

async fn view(state: &AppState, params: SandboxGithubGetParams) -> Result<SandboxGithub, RpcError> {
    let host = match params.project_id {
        None => Some(HOST.to_string()),
        Some(id) => project(state, id).await.map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))?.host,
    };
    let (setting, project_setting) = switches(state, params.project_id);
    let mut view = SandboxGithub { enabled: false, setting, project_setting, host, source: None, problem: None };
    let Some(host) = view.host.clone() else { return Ok(view) };
    match login(state, &host).await {
        Login::NotGithub => view.host = None,
        Login::Missing(problem) => view.problem = Some(*problem),
        Login::Found(source, token) => {
            view.enabled = project_setting.or(setting).unwrap_or(true);
            view.source = Some(source);
            if params.check && host == HOST && state.sandbox_sign_ins.keys.refused("GH_TOKEN", &token.0).await {
                view.problem = Some(refused(source));
            }
        }
    }
    Ok(view)
}

/// Answer a `sandbox.github.*` call.
pub async fn dispatch(state: &AppState, method: &str, params: Value) -> Result<Value, RpcError> {
    let all = SandboxGithubGetParams::default;
    match method {
        SandboxGithubGet::NAME => answer::<SandboxGithubGet>(view(state, parse::<SandboxGithubGet>(params)?).await?),
        SandboxGithubSet::NAME => {
            let SandboxGithubSetParams { project_id, enabled } = parse::<SandboxGithubSet>(params)?;
            if let Some(id) = project_id
                && state.store.project_get(id).map_err(RpcError::internal)?.is_none()
            {
                return Err(RpcError::not_found("project"));
            }
            state
                .settings
                .update(|settings| {
                    let mut settings = settings.clone();
                    let sandboxes = &mut settings.sandboxes;
                    match (project_id, enabled) {
                        (None, enabled) => sandboxes.github = enabled,
                        (Some(id), Some(enabled)) => drop(sandboxes.github_projects.insert(id, enabled)),
                        (Some(id), None) => drop(sandboxes.github_projects.remove(&id)),
                    }
                    Some((settings, ()))
                })
                .map_err(not_saved)?;
            state.sandboxes.sign_ins_changed();
            answer::<SandboxGithubSet>(view(state, SandboxGithubGetParams { project_id, check: false }).await?)
        }
        SandboxGithubSetToken::NAME => {
            let params = parse::<SandboxGithubSetToken>(params)?;
            let token = params.token.0.trim();
            if token.len() < 20 || token.len() > 4096 || !token.chars().all(|c| c.is_ascii_graphic()) {
                return Err(refused_key("That doesn't look like a GitHub token".into(), "Copy the whole token and paste it again."));
            }
            if state.sandbox_sign_ins.keys.refused("GH_TOKEN", token).await {
                return Err(refused_key("GitHub refused that token".into(), "Check that it is still active, or make a new one."));
            }
            crate::secret_store::store_of(state).and_then(|store| store.put(TOKEN, token, &SecretSource::Local)).map_err(not_saved)?;
            state.sandboxes.sign_ins_changed();
            answer::<SandboxGithubSetToken>(view(state, all()).await?)
        }
        SandboxGithubRemoveToken::NAME => {
            crate::secret_store::store_of(state).and_then(|store| store.delete(TOKEN)).map_err(not_saved)?;
            state.sandboxes.sign_ins_changed();
            answer::<SandboxGithubRemoveToken>(view(state, all()).await?)
        }
        _ => Err(RpcError::method_not_found(method)),
    }
}

// ---- in the box ----

/// Set `env` up for git and `gh`. The token is only in one variable: git's own settings, which travel in the environment
/// too and touch no file, say where to read it and only for that host.
pub fn add_to_environment(git: &BoxGitParams, env: &mut BTreeMap<String, String>) {
    let mut settings: Vec<(String, String)> = Vec::new();
    for (key, value) in [("user.name", &git.author_name), ("user.email", &git.author_email)] {
        if let Some(value) = value {
            settings.push((key.into(), value.clone()));
        }
    }
    if let Some(BoxGithubLogin { host, token }) = git.github.as_ref().filter(|github| is_host(&github.host)) {
        // `gh` reads one variable for GitHub's own hosts and another for a company's server.
        let own = host == HOST || host.ends_with(".ghe.com");
        let variable = if own { "GH_TOKEN" } else { "GH_ENTERPRISE_TOKEN" };
        env.insert(variable.into(), token.0.clone());
        if host != HOST {
            env.insert("GH_HOST".into(), host.clone());
        }
        let helper = format!("!f() {{ test \"$1\" = get && printf 'username=x-access-token\\npassword=%s\\n' \"${variable}\"; }}; f");
        // The empty one first: helpers the box has for this host are not asked, and are not told the token to keep it.
        settings.push((format!("credential.https://{host}.helper"), String::new()));
        settings.push((format!("credential.https://{host}.helper"), helper));
        // An origin that uses SSH has no key here.
        settings.push((format!("url.https://{host}/.insteadOf"), format!("git@{host}:")));
        settings.push((format!("url.https://{host}/.insteadOf"), format!("ssh://git@{host}/")));
    }
    if settings.is_empty() {
        return;
    }
    let first: usize = env.get("GIT_CONFIG_COUNT").and_then(|count| count.parse().ok()).unwrap_or(0);
    env.insert("GIT_CONFIG_COUNT".into(), (first + settings.len()).to_string());
    for (index, (key, value)) in settings.into_iter().enumerate() {
        env.insert(format!("GIT_CONFIG_KEY_{}", first + index), key);
        env.insert(format!("GIT_CONFIG_VALUE_{}", first + index), value);
    }
}
