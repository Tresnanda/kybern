//! A sign-in for sandboxes while the user finishes it in the browser: Claude Code's, or Antigravity's with Google.
//!
//! [`kybern_drivers::claude_setup_token`] and [`kybern_drivers::antigravity::google_login`] run the commands; this gives
//! clients something to follow and keeps what comes out. One runs at a time for each agent: a second start joins it. The
//! command gets an empty folder that is deleted afterwards. No page opens here, because the browser belongs to the client
//! and may be on another computer.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use kybern_drivers::antigravity::google_login::{self, GoogleLoginError};
use kybern_drivers::claude_setup_token::{self as setup_token, PastedCode, SetupTokenError};
use kybern_protocol::*;
use tokio::sync::{broadcast, mpsc, watch};
use tokio_util::sync::CancellationToken;

use super::{lock, refused_key, worded};
use crate::state::AppState;

const TIME_LIMIT: Duration = Duration::from_secs(15 * 60);
const SETTLE: Duration = Duration::from_secs(3);
/// How long one that ended can still be read.
const RETAIN: Duration = Duration::from_secs(10 * 60);

struct Flow {
    view: watch::Sender<SandboxSignInFlow>,
    codes: mpsc::Sender<PastedCode>,
    plans: mpsc::Sender<usize>,
    cancel: CancellationToken,
    ended_at: Option<Instant>,
}

pub struct Flows {
    flows: Arc<Mutex<HashMap<String, Flow>>>,
    changed: broadcast::Sender<SandboxSignInFlow>,
}

impl Default for Flows {
    fn default() -> Self {
        Self { flows: Default::default(), changed: broadcast::channel(64).0 }
    }
}

fn over() -> RpcError {
    let text = "This sign-in has ended. Start again.";
    RpcError::not_found("sign-in").with_problem(&worded(ProblemKind::NotFound, "This sign-in has ended", "Start again.", text))
}

fn ended(phase: SandboxSignInPhase) -> bool {
    matches!(phase, SandboxSignInPhase::SignedIn | SandboxSignInPhase::Failed | SandboxSignInPhase::Canceled)
}

impl Flows {
    pub fn subscribe(&self) -> broadcast::Receiver<SandboxSignInFlow> {
        self.changed.subscribe()
    }

    /// Sign-ins a restart would lose.
    pub fn running(&self) -> usize {
        lock(&self.flows).values().filter(|flow| flow.ended_at.is_none()).count()
    }

    pub fn get(&self, id: &str) -> Result<SandboxSignInFlow, RpcError> {
        lock(&self.flows).get(id).map(|flow| flow.view.borrow().clone()).ok_or_else(over)
    }

    pub fn submit(&self, id: &str, code: &SecretText) -> Result<SandboxSignInFlow, RpcError> {
        let not_a_code =
            || refused_key("That doesn't look like the code".into(), "Copy the whole code from the sign-in page and paste it again.");
        let code = PastedCode::new(&code.0).ok_or_else(not_a_code)?;
        let flows = lock(&self.flows);
        let flow = flows.get(id).filter(|flow| flow.ended_at.is_none()).ok_or_else(over)?;
        if flow.view.borrow().page.is_none() {
            return Err(RpcError::new(codes::NOT_AVAILABLE, "The sign-in page isn't ready yet. Try again in a moment."));
        }
        let place = flow
            .codes
            .try_reserve()
            .map_err(|_| RpcError::new(codes::NOT_AVAILABLE, "The last code is still being checked. Wait a moment, then try again."))?;
        // Said at once and before the command hears of the code, so the answer is never older than what comes next.
        flow.view.send_modify(|view| (view.phase, view.code_rejected) = (SandboxSignInPhase::Checking, false));
        place.send(code);
        Ok(flow.view.borrow().clone())
    }

    pub fn choose_plan(&self, id: &str, plan: u32) -> Result<SandboxSignInFlow, RpcError> {
        let flows = lock(&self.flows);
        let flow = flows.get(id).filter(|flow| flow.ended_at.is_none()).ok_or_else(over)?;
        let offered = flow.view.borrow().plans.len();
        let place = flow.plans.try_reserve().ok().filter(|_| (plan as usize) < offered);
        let Some(place) = place else {
            return Err(RpcError::invalid_params("That plan isn't one of those to choose from. Choose another one."));
        };
        flow.view.send_modify(|view| {
            view.phase = SandboxSignInPhase::Checking;
            view.plans.clear();
        });
        place.send(plan as usize);
        Ok(flow.view.borrow().clone())
    }

    /// Stop a sign-in and wait until it has. One that already ended stays as it is.
    pub async fn cancel(&self, id: &str) -> Result<SandboxSignInFlow, RpcError> {
        let mut view = {
            let flows = lock(&self.flows);
            let flow = flows.get(id).ok_or_else(over)?;
            flow.cancel.cancel();
            flow.view.subscribe()
        };
        let view = view.wait_for(|view| ended(view.phase)).await.map_err(|_| over())?;
        Ok(view.clone())
    }

    fn update(&self, id: &str, edit: impl FnOnce(&mut SandboxSignInFlow)) {
        let view = {
            let mut flows = lock(&self.flows);
            let Some(flow) = flows.get_mut(id) else { return };
            flow.view.send_modify(edit);
            let view = flow.view.borrow().clone();
            if ended(view.phase) {
                flow.ended_at = Some(Instant::now());
            }
            view
        };
        let _ = self.changed.send(view);
    }

    fn claude(&self, id: &str, progress: setup_token::Progress) {
        self.update(id, |view| {
            view.phase = match progress.phase {
                setup_token::Phase::Starting => SandboxSignInPhase::Starting,
                setup_token::Phase::Waiting => SandboxSignInPhase::Waiting,
                setup_token::Phase::Checking => SandboxSignInPhase::Checking,
            };
            view.page = progress.page;
            view.local_page = progress.local_page;
            view.code_rejected = progress.code_rejected;
        });
    }

    fn google(&self, id: &str, progress: google_login::Progress) {
        self.update(id, |view| {
            view.phase = match progress.phase {
                google_login::Phase::Starting => SandboxSignInPhase::Starting,
                google_login::Phase::Waiting => SandboxSignInPhase::Waiting,
                google_login::Phase::Checking => SandboxSignInPhase::Checking,
                google_login::Phase::Choosing => SandboxSignInPhase::Choosing,
            };
            view.page = progress.page;
            view.code_rejected = progress.code_rejected;
            view.plans = progress.plans;
        });
    }

    fn finish(&self, id: &str, phase: SandboxSignInPhase, problem: Option<Problem>) {
        self.update(id, |view| {
            view.phase = phase;
            // Used up, and nothing to show again.
            view.page = None;
            view.local_page = None;
            view.code_rejected = false;
            view.plans.clear();
            view.problem = problem;
        });
    }
}

/// The folder of one sign-in, deleted when it is dropped.
pub(super) struct Scratch(PathBuf);

impl Scratch {
    pub(super) fn home(&self) -> PathBuf {
        self.0.join("home")
    }

    pub(super) fn new(parent: PathBuf, id: &str) -> std::io::Result<Self> {
        let folder = parent.join(id);
        std::fs::create_dir_all(folder.join("home"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self(folder))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Start signing `agent` in with the browser, or join the sign-in that is already running.
pub fn start(state: &AppState, agent: ProviderKind) -> Result<SandboxSignInFlow, RpcError> {
    if !super::methods(agent).contains(&SandboxSignInMethod::Browser) {
        let hint = if agent == ProviderKind::Codex { "Choose a ChatGPT account instead." } else { "Add an API key instead." };
        return Err(refused_key(format!("{} has no browser sign-in for sandboxes", agent.display_name()), hint));
    }
    let flows = &state.sandbox_sign_ins.flows;
    let id = uuid::Uuid::now_v7().to_string();
    let (codes, received) = mpsc::channel(1);
    let (plans, chosen) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let view = SandboxSignInFlow {
        id: id.clone(),
        agent,
        phase: SandboxSignInPhase::Starting,
        page: None,
        local_page: None,
        code_rejected: false,
        plans: Vec::new(),
        expires_at: Utc::now() + TIME_LIMIT,
        problem: None,
    };
    let first = {
        let mut all = lock(&flows.flows);
        all.retain(|_, flow| flow.ended_at.is_none_or(|at| at.elapsed() < RETAIN));
        if let Some(running) = all.values().find(|flow| flow.ended_at.is_none() && flow.view.borrow().agent == agent) {
            return Ok(running.view.borrow().clone());
        }
        let flow = Flow { view: watch::channel(view.clone()).0, codes, plans, cancel: cancel.clone(), ended_at: None };
        all.insert(id.clone(), flow);
        view
    };
    let _ = flows.changed.send(first.clone());
    let ready = match agent {
        ProviderKind::Antigravity => prepare_google(state, &id).map(Ready::Google),
        _ => prepare_claude(state, &id).map(|(options, scratch)| Ready::Claude(options, scratch)),
    };
    let ready = match ready {
        Ok(ready) => ready,
        Err(error) => {
            lock(&flows.flows).remove(&id);
            return Err(crate::problem::rpc_error(codes::NOT_AVAILABLE, &error));
        }
    };
    let state = state.clone();
    tokio::spawn(async move {
        let flows = &state.sandbox_sign_ins.flows;
        let follow = (state.clone(), id.clone());
        let ended = match ready {
            Ready::Claude(options, _scratch) => {
                let show = move |progress| follow.0.sandbox_sign_ins.flows.claude(&follow.1, progress);
                match setup_token::run(options, received, cancel, show).await {
                    Ok(token) => Ok(super::keep_setup_token(&state, &token)),
                    Err(SetupTokenError::Canceled) => Err(None),
                    Err(error) => Err(Some(claude_problem(error))),
                }
            }
            Ready::Google((options, _scratch)) => {
                let show = move |progress| follow.0.sandbox_sign_ins.flows.google(&follow.1, progress);
                match with_google(options, received, chosen, cancel, show).await {
                    Ok(login) => Ok(super::keep_google_login(&state, &login)),
                    Err(problem) => Err(problem),
                }
            }
        };
        match ended {
            Ok(Ok(())) => flows.finish(&id, SandboxSignInPhase::SignedIn, None),
            Ok(Err(error)) => flows.finish(&id, SandboxSignInPhase::Failed, super::not_saved(error).problem()),
            Err(None) => flows.finish(&id, SandboxSignInPhase::Canceled, None),
            Err(problem) => flows.finish(&id, SandboxSignInPhase::Failed, problem),
        }
    });
    Ok(first)
}

enum Ready {
    Claude(setup_token::Options, Scratch),
    Google((google_login::Options, Scratch)),
}

/// `Err(None)`: canceled.
async fn with_google(
    options: google_login::Options,
    codes: mpsc::Receiver<PastedCode>,
    plans: mpsc::Receiver<usize>,
    cancel: CancellationToken,
    show: impl FnMut(google_login::Progress) + Send,
) -> Result<google_login::GoogleLogin, Option<Problem>> {
    let version = kybern_drivers::binary::version_of(&options.binary, &["--version"]).await;
    if let Some(version) = version.filter(|version| !kybern_drivers::binary::at_least(version, google_login::MIN_VERSION)) {
        let (major, minor, patch) = google_login::MIN_VERSION;
        let detail = format!("agy {version} has no agy login, which came with {major}.{minor}.{patch}");
        return Err(Some(kybern_drivers::failure::update_needed_problem(ProviderKind::Antigravity, &detail)));
    }
    google_login::run(options, codes, plans, cancel, show).await.map_err(|error| match error {
        GoogleLoginError::Canceled => None,
        error => Some(google_problem(error)),
    })
}

fn scratch_folder(state: &AppState) -> PathBuf {
    state.settings.dir().join("run").join("sandbox-sign-in")
}

/// Where a sign-in that came from a box is tried ([`super::google`]).
pub(super) fn renewing_folder(state: &AppState) -> PathBuf {
    state.settings.dir().join("run").join("sandbox-renewal")
}

/// Before anything runs: what a daemon left that stopped in the middle, which can be a login.
pub fn clean_up(state: &AppState) {
    for folder in [scratch_folder(state), renewing_folder(state)] {
        if let Err(error) = std::fs::remove_dir_all(&folder)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(target: "kybern::sandbox", %error, folder = %folder.display(), "could not remove what is left of a sign-in");
        }
    }
}

/// The user's own environment for an agent, without the keys that are in the secret store: they have no business here.
pub(super) fn plain(mut env: BTreeMap<String, String>) -> BTreeMap<String, String> {
    env.retain(|_, value| crate::secret_store::parse_reference(value).is_none());
    env
}

fn prepare_google(state: &AppState, id: &str) -> anyhow::Result<(google_login::Options, Scratch)> {
    let provider = state.settings.get().providers.get(&ProviderKind::Antigravity).cloned().unwrap_or_default();
    let binary = kybern_drivers::binary::resolve(ProviderKind::Antigravity, provider.binary.clone().map(PathBuf::from).as_ref())?;
    let scratch = Scratch::new(scratch_folder(state), id)?;
    let options = google_login::Options { binary, folder: scratch.home(), env: plain(provider.env), time_limit: TIME_LIMIT };
    Ok((options, scratch))
}

fn prepare_claude(state: &AppState, id: &str) -> anyhow::Result<(setup_token::Options, Scratch)> {
    let provider = state.settings.get().providers.get(&ProviderKind::ClaudeCode).cloned().unwrap_or_default();
    let binary = kybern_drivers::binary::resolve(ProviderKind::ClaudeCode, provider.binary.clone().map(PathBuf::from).as_ref())?;
    let scratch = Scratch::new(scratch_folder(state), id)?;
    let shim = crate::account_login::install_shim(state.settings.dir())?;
    let opened = scratch.0.join("page");
    let mut env = plain(provider.env);
    let path = env.get("PATH").cloned().or_else(|| std::env::var("PATH").ok()).unwrap_or_default();
    let paths = std::iter::once(shim.clone()).chain(std::env::split_paths(&path));
    env.insert("PATH".into(), std::env::join_paths(paths)?.to_string_lossy().into_owned());
    env.insert("BROWSER".into(), shim.join(if cfg!(windows) { "open.cmd" } else { "open" }).to_string_lossy().into_owned());
    env.insert("KYBERN_LOGIN_URL_FILE".into(), opened.to_string_lossy().into_owned());
    let options =
        setup_token::Options { binary, home: scratch.home(), env, opened_file: Some(opened), time_limit: TIME_LIMIT, settle: SETTLE };
    Ok((options, scratch))
}

fn too_long(detail: String) -> Problem {
    let hint = "Start again and finish it in the browser within 15 minutes.";
    worded(ProblemKind::SignedOut, "The sign-in took too long", hint, detail).with_action(ProblemAction::retry("Try again"))
}

fn google_problem(error: GoogleLoginError) -> Problem {
    let detail = error.to_string();
    let (kind, title, hint) = match error {
        GoogleLoginError::TimedOut => return too_long(detail),
        GoogleLoginError::NoPlan(_) => (
            ProblemKind::Permission,
            "This Google account has no Antigravity plan",
            "Try again with another account, or use a Gemini API key instead.",
        ),
        GoogleLoginError::Unreachable(_) => {
            (ProblemKind::Offline, "Couldn't reach Google", "Check the internet connection of the computer Kybern runs on, then try again.")
        }
        _ => (ProblemKind::Internal, "Couldn't sign in to Antigravity", "Try again. If it keeps happening, use a Gemini API key instead."),
    };
    worded(kind, title, hint, detail).with_action(ProblemAction::retry("Try again"))
}

fn claude_problem(error: SetupTokenError) -> Problem {
    let retry = ProblemAction::retry("Try again");
    let detail = error.to_string();
    match error {
        SetupTokenError::TimedOut => too_long(detail),
        SetupTokenError::NotAllowed(_) => worded(
            ProblemKind::Permission,
            "Your organization doesn't allow this sign-in",
            "Ask whoever manages your Claude account, or use an API key instead.",
            detail,
        ),
        _ => worded(
            ProblemKind::Internal,
            "Couldn't sign in to Claude Code",
            "Try again. If it keeps happening, use an API key instead.",
            detail,
        )
        .with_action(retry),
    }
}
