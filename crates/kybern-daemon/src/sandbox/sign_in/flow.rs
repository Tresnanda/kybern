//! A Claude sign-in for sandboxes while the user finishes it in the browser.
//!
//! [`kybern_drivers::claude_setup_token`] runs the command; this gives clients something to follow and keeps the token
//! when it comes. One runs at a time: a second start joins it. The command gets an empty configuration folder that is
//! deleted afterwards, and a stand-in for the browser that only notes the page, because the browser belongs to the
//! client and may be on another computer.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use kybern_drivers::claude_setup_token::{self as setup_token, PastedCode, Phase, Progress, SetupTokenError};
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

    fn progress(&self, id: &str, progress: Progress) {
        self.update(id, |view| {
            view.phase = match progress.phase {
                Phase::Starting => SandboxSignInPhase::Starting,
                Phase::Waiting => SandboxSignInPhase::Waiting,
                Phase::Checking => SandboxSignInPhase::Checking,
            };
            view.page = progress.page;
            view.local_page = progress.local_page;
            view.code_rejected = progress.code_rejected;
        });
    }

    fn finish(&self, id: &str, phase: SandboxSignInPhase, problem: Option<Problem>) {
        self.update(id, |view| {
            view.phase = phase;
            // Used up, and nothing to show again.
            view.page = None;
            view.local_page = None;
            view.code_rejected = false;
            view.problem = problem;
        });
    }
}

/// The folder of one sign-in, deleted when it is dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(parent: PathBuf, id: &str) -> std::io::Result<Self> {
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
    if agent != ProviderKind::ClaudeCode {
        let hint =
            if agent == ProviderKind::Codex { "Sandboxes use the ChatGPT account on this computer." } else { "Add an API key instead." };
        return Err(refused_key(format!("{} has no browser sign-in for sandboxes", agent.display_name()), hint));
    }
    let flows = &state.sandbox_sign_ins.flows;
    let id = uuid::Uuid::now_v7().to_string();
    let (codes, received) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let view = SandboxSignInFlow {
        id: id.clone(),
        agent,
        phase: SandboxSignInPhase::Starting,
        page: None,
        local_page: None,
        code_rejected: false,
        expires_at: Utc::now() + TIME_LIMIT,
        problem: None,
    };
    let first = {
        let mut all = lock(&flows.flows);
        all.retain(|_, flow| flow.ended_at.is_none_or(|at| at.elapsed() < RETAIN));
        if let Some(running) = all.values().find(|flow| flow.ended_at.is_none()) {
            return Ok(running.view.borrow().clone());
        }
        let flow = Flow { view: watch::channel(view.clone()).0, codes, cancel: cancel.clone(), ended_at: None };
        all.insert(id.clone(), flow);
        // Nothing runs, so what is left in the folder is from a daemon that stopped in the middle.
        let _ = std::fs::remove_dir_all(scratch_folder(state));
        view
    };
    let _ = flows.changed.send(first.clone());
    let (options, scratch) = match prepare(state, &id) {
        Ok(ready) => ready,
        Err(error) => {
            lock(&flows.flows).remove(&id);
            return Err(crate::problem::rpc_error(codes::NOT_AVAILABLE, &error));
        }
    };
    let state = state.clone();
    tokio::spawn(async move {
        let _scratch = scratch;
        let flows = &state.sandbox_sign_ins.flows;
        let result = {
            let (state, id) = (state.clone(), id.clone());
            setup_token::run(options, received, cancel, move |progress| state.sandbox_sign_ins.flows.progress(&id, progress)).await
        };
        match result {
            Ok(token) => match super::keep_setup_token(&state, &token) {
                Ok(()) => flows.finish(&id, SandboxSignInPhase::SignedIn, None),
                Err(error) => flows.finish(&id, SandboxSignInPhase::Failed, super::not_saved(error).problem()),
            },
            Err(SetupTokenError::Canceled) => flows.finish(&id, SandboxSignInPhase::Canceled, None),
            Err(error) => flows.finish(&id, SandboxSignInPhase::Failed, Some(problem(error))),
        }
    });
    Ok(first)
}

fn scratch_folder(state: &AppState) -> PathBuf {
    state.settings.dir().join("run").join("sandbox-sign-in")
}

fn prepare(state: &AppState, id: &str) -> anyhow::Result<(setup_token::Options, Scratch)> {
    let provider = state.settings.get().providers.get(&ProviderKind::ClaudeCode).cloned().unwrap_or_default();
    let binary = kybern_drivers::binary::resolve(ProviderKind::ClaudeCode, provider.binary.clone().map(PathBuf::from).as_ref())?;
    let scratch = Scratch::new(scratch_folder(state), id)?;
    let shim = crate::account_login::install_shim(state.settings.dir())?;
    let opened = scratch.0.join("page");
    let mut env = provider.env.clone();
    // A key kept in the secret store has no business here.
    env.retain(|_, value| crate::secret_store::parse_reference(value).is_none());
    let path = env.get("PATH").cloned().or_else(|| std::env::var("PATH").ok()).unwrap_or_default();
    let paths = std::iter::once(shim.clone()).chain(std::env::split_paths(&path));
    env.insert("PATH".into(), std::env::join_paths(paths)?.to_string_lossy().into_owned());
    env.insert("BROWSER".into(), shim.join(if cfg!(windows) { "open.cmd" } else { "open" }).to_string_lossy().into_owned());
    env.insert("KYBERN_LOGIN_URL_FILE".into(), opened.to_string_lossy().into_owned());
    let options = setup_token::Options {
        binary,
        home: scratch.0.join("home"),
        env,
        opened_file: Some(opened),
        time_limit: TIME_LIMIT,
        settle: SETTLE,
    };
    Ok((options, scratch))
}

fn problem(error: SetupTokenError) -> Problem {
    let retry = ProblemAction::retry("Try again");
    let detail = error.to_string();
    match error {
        SetupTokenError::TimedOut => worded(
            ProblemKind::SignedOut,
            "The sign-in took too long",
            "Start again and finish it in the browser within 15 minutes.",
            detail,
        )
        .with_action(retry),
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
