//! Connecting a service in the browser (`sandboxes.connect.*`), for one whose kind has a
//! [`BrowserConnect`](crate::sandbox::service::BrowserConnect).
//!
//! ```text
//! start ── ask the service ── page and code to the client ── ask for the answer until there is one
//!       └─ a key from last time that couldn't be checked ─┐        │ approved
//!                                                         ├────────┴─ sealed ── account checked ── kept and shared
//! ```
//!
//! The daemon does all of it; a client only follows. One runs per service: a second start joins it. The new key waits
//! under a name of its own ([`waiting_name`]) until the account answered, so the key in use stays until then, and an
//! approval outlives a service that can't be reached. Whatever ends the flow, no secret is in its view, its errors or a
//! log.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use kybern_protocol::{
    Problem, ProblemAction, ProblemKind, RpcError, SandboxConnectFlow, SandboxConnectPhase as Phase, SandboxConnectStartParams,
    SandboxServiceInfo, SecretText,
};
use tokio::sync::{broadcast, watch};
use tokio_util::sync::CancellationToken;

use super::connect;
use crate::sandbox::service::{Account, BrowserAnswer, BrowserConnect, BrowserRequest, SandboxServiceKind, ServiceError, ServiceErrorKind};
use crate::sandbox::shared;
use crate::secret_store::SecretSource;
use crate::state::AppState;

/// The daemon words these problems, and clients show them as they are.
const SUBJECT: &str = "sandbox_sign_in";

/// How long one that ended can still be read.
const RETAIN: Duration = Duration::from_secs(10 * 60);
/// One that waits longer than this no longer keeps the daemon from restarting: whoever started it is likely gone.
const COUNTS: Duration = Duration::from_secs(60 * 60);
/// The longest wait between two questions, however often the service asks for a slower pace.
const SLOWEST: Duration = Duration::from_secs(5 * 60);
/// Added to the service's own pace: a question that is a moment early counts as too fast.
const MARGIN: Duration = Duration::from_secs(1);
/// What a service adds to its pace each time it was asked too early (RFC 8628).
const SLOWER: Duration = Duration::from_secs(5);
/// How long the service may be out of reach while the person is in the browser.
const OUT_OF_REACH: Duration = Duration::from_secs(5 * 60);
/// How long to go on trying to check an account that was just approved.
const CHECKING: Duration = Duration::from_secs(10 * 60);
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LONGEST_RETRY: Duration = Duration::from_secs(30);
/// How often to ask for a page before saying that the service can't be reached.
const ASKS: u32 = 3;

/// Time as a flow sees it, so that tests can move it.
#[async_trait]
pub(super) trait Clock: Send + Sync {
    /// Since some fixed moment.
    fn now(&self) -> Duration;
    async fn pause(&self, wait: Duration);
}

struct RealClock(Instant);

#[async_trait]
impl Clock for RealClock {
    fn now(&self) -> Duration {
        self.0.elapsed()
    }

    async fn pause(&self, wait: Duration) {
        tokio::time::sleep(wait).await;
    }
}

struct Flow {
    view: watch::Sender<SandboxConnectFlow>,
    cancel: CancellationToken,
    started: Instant,
    ended_at: Option<Instant>,
}

pub struct Connects {
    flows: Mutex<HashMap<String, Flow>>,
    changed: broadcast::Sender<SandboxConnectFlow>,
}

impl Default for Connects {
    fn default() -> Self {
        Self { flows: Default::default(), changed: broadcast::channel(64).0 }
    }
}

fn waiting_name(service: &str) -> String {
    format!("sandbox.approved_key.{service}")
}

fn ended(phase: Phase) -> bool {
    matches!(phase, Phase::Connected | Phase::Failed | Phase::Canceled)
}

fn over() -> RpcError {
    let text = "This connection has ended. Start again.";
    let problem = Problem::new(ProblemKind::NotFound, text).with_subject(SUBJECT).with_copy("This connection has ended", "Start again.");
    RpcError::not_found("connection").with_problem(&problem)
}

impl Connects {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Flow>> {
        self.flows.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SandboxConnectFlow> {
        self.changed.subscribe()
    }

    /// Connections a restart would lose.
    pub fn running(&self) -> usize {
        self.lock().values().filter(|flow| flow.ended_at.is_none() && flow.started.elapsed() < COUNTS).count()
    }

    pub fn get(&self, id: &str) -> Result<SandboxConnectFlow, RpcError> {
        self.lock().get(id).map(|flow| flow.view.borrow().clone()).ok_or_else(over)
    }

    /// Stop one and wait until it has. One that already ended, or whose key is already in use, stays as it is.
    pub async fn cancel(&self, id: &str) -> Result<SandboxConnectFlow, RpcError> {
        let mut view = {
            let flows = self.lock();
            let flow = flows.get(id).ok_or_else(over)?;
            flow.cancel.cancel();
            flow.view.subscribe()
        };
        let view = view.wait_for(|view| ended(view.phase)).await.map_err(|_| over())?;
        Ok(view.clone())
    }

    /// The person gave another key for `service`: end what runs, and drop an approved key that still waits.
    pub(super) async fn replaced(&self, state: &AppState, service: &str) {
        let running = {
            let flows = self.lock();
            flows.iter().find(|(_, flow)| flow.ended_at.is_none() && flow.view.borrow().service == service).map(|(id, _)| id.clone())
        };
        if let Some(id) = running {
            let _ = self.cancel(&id).await;
        }
        drop_waiting(state, service);
    }

    /// The service is being disconnected. Once this returns, no flow puts a key back.
    pub(super) fn forget(&self, state: &AppState, service: &str) {
        for flow in self.lock().values().filter(|flow| flow.view.borrow().service == service) {
            flow.cancel.cancel();
        }
        drop_waiting(state, service);
    }

    fn update(&self, id: &str, edit: impl FnOnce(&mut SandboxConnectFlow)) {
        let view = {
            let mut flows = self.lock();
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

    fn finish(&self, id: &str, phase: Phase, edit: impl FnOnce(&mut SandboxConnectFlow)) {
        self.update(id, |view| {
            view.phase = phase;
            // Used up, and nothing to open again.
            view.page = None;
            view.code = None;
            edit(view);
        });
    }
}

fn drop_waiting(state: &AppState, service: &str) {
    let dropped = connect::secrets(state).and_then(|secrets| secrets.delete(&waiting_name(service)).map_err(RpcError::internal));
    if let Err(error) = dropped {
        tracing::warn!(target: "kybern::sandbox", service, error = %error.message, "could not remove an approved key that is not used");
    }
}

pub fn start(state: &AppState, params: SandboxConnectStartParams) -> Result<SandboxConnectFlow, RpcError> {
    start_with(state, super::kinds(), params, Arc::new(RealClock(Instant::now())))
}

/// Start connecting a service in the browser, or join the connection that is already being made.
pub(super) fn start_with(
    state: &AppState,
    kinds: Vec<Box<dyn SandboxServiceKind>>,
    params: SandboxConnectStartParams,
    clock: Arc<dyn Clock>,
) -> Result<SandboxConnectFlow, RpcError> {
    let kind = kinds.into_iter().find(|kind| kind.id() == params.service).ok_or_else(|| RpcError::not_found("sandbox service"))?;
    let Some(browser) = kind.browser_connect() else {
        let title = format!("{} needs an API key", kind.name());
        let problem = Problem::new(ProblemKind::InvalidInput, "The service has no page to approve Kybern on.");
        return Err(RpcError::invalid_params(title.clone())
            .with_problem(&problem.with_subject(SUBJECT).with_copy(title, "Make one there and paste it.")));
    };
    let id = uuid::Uuid::now_v7().to_string();
    let cancel = state.shutdown.child_token();
    let view = SandboxConnectFlow {
        id: id.clone(),
        service: params.service,
        phase: Phase::Starting,
        page: None,
        code: None,
        expires_at: Utc::now() + chrono::Duration::days(1),
        problem: None,
        connected: None,
        machines: vec![],
    };
    {
        let mut flows = state.sandbox_connects.lock();
        flows.retain(|_, flow| flow.ended_at.is_none_or(|at| at.elapsed() < RETAIN));
        let running = flows.values().find(|flow| flow.ended_at.is_none() && flow.view.borrow().service == view.service);
        // One that was just cancelled is about to end, and must not be what this person waits for.
        if let Some(running) = running.filter(|flow| !flow.cancel.is_cancelled()) {
            return Ok(running.view.borrow().clone());
        }
        let flow = Flow { view: watch::channel(view.clone()).0, cancel: cancel.clone(), started: Instant::now(), ended_at: None };
        flows.insert(id.clone(), flow);
    }
    let _ = state.sandbox_connects.changed.send(view.clone());
    let run = Run { state: state.clone(), kind, browser, clock, id, cancel };
    tokio::spawn(run.run());
    Ok(view)
}

/// Why a flow ended without a connection.
enum End {
    Canceled,
    Failed(Box<Problem>),
}

impl From<Problem> for End {
    fn from(problem: Problem) -> Self {
        Self::Failed(Box::new(problem))
    }
}

struct Run {
    state: AppState,
    kind: Box<dyn SandboxServiceKind>,
    browser: Arc<dyn BrowserConnect>,
    clock: Arc<dyn Clock>,
    id: String,
    cancel: CancellationToken,
}

impl Run {
    async fn run(self) {
        let connects = &self.state.sandbox_connects;
        let approved = tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(End::Canceled),
            approved = self.approved() => approved,
        };
        match approved.and_then(|(key, account)| self.keep(&key, account)) {
            Ok(service) => {
                let service = connect::with_sign_ins(&self.state, self.kind.as_ref(), service).await;
                shared::note_connected(&self.state, self.kind.id()).await;
                let machines = connect::share(&self.state, self.kind.id()).await;
                connects.finish(&self.id, Phase::Connected, |view| (view.connected, view.machines) = (Some(service), machines));
            }
            Err(End::Failed(problem)) => connects.finish(&self.id, Phase::Failed, |view| view.problem = Some(*problem)),
            Err(End::Canceled) => {
                // A daemon that stops keeps an approved key for the next start. A person who cancels doesn't want it.
                if !self.state.shutdown.is_cancelled() {
                    drop_waiting(&self.state, self.kind.id());
                }
                connects.finish(&self.id, Phase::Canceled, |_| {});
            }
        }
    }

    fn set_phase(&self, phase: Phase) {
        self.state.sandbox_connects.update(&self.id, |view| (view.phase, view.page, view.code) = (phase, None, None));
    }

    /// A key whose account answered.
    async fn approved(&self) -> Result<(SecretText, Account), End> {
        if let Some(key) = self.waiting()? {
            self.set_phase(Phase::Checking);
            match self.check(&key, OUT_OF_REACH).await {
                Ok(account) => return Ok((key, account)),
                Err(error) if error.kind.passes() => return Err(self.unreachable(&error, true).into()),
                // Not worth keeping. The person approves again, maybe with another account.
                Err(_) => drop_waiting(&self.state, self.kind.id()),
            }
            self.set_phase(Phase::Starting);
        }
        let request = self.ask().await?;
        let lasts = chrono::Duration::from_std(request.lasts()).unwrap_or_else(|_| chrono::Duration::days(1));
        self.state.sandbox_connects.update(&self.id, |view| {
            view.phase = Phase::Waiting;
            view.page = Some(request.page().into());
            view.code = Some(request.code().into());
            view.expires_at = Utc::now() + lasts;
        });
        let key = self.wait(request.as_ref()).await?;
        // Before anything that can fail: the service hands it out for a few minutes only.
        self.put_waiting(&key)?;
        self.set_phase(Phase::Checking);
        match self.check(&key, CHECKING).await {
            Ok(account) => Ok((key, account)),
            Err(error) if error.kind.passes() => Err(self.unreachable(&error, true).into()),
            Err(error) => {
                use ServiceErrorKind as K;
                if matches!(error.kind, K::KeyRefused | K::KeyExpired | K::KeyLimited) {
                    drop_waiting(&self.state, self.kind.id());
                }
                Err(match error.kind {
                    K::KeyLimited => self.too_little(&[], error.message),
                    K::KeyRefused | K::KeyExpired => self.worded(
                        ProblemKind::SignedOut,
                        format!("{} didn't accept its new key", self.kind.name()),
                        "Start again and approve Kybern in the browser.",
                        error.message,
                    ),
                    _ => error.problem(self.kind.name()),
                }
                .into())
            }
        }
    }

    async fn ask(&self) -> Result<Box<dyn BrowserRequest>, End> {
        let hub = self.state.orchestrator.remote_hub().map(|hub| hub.self_name());
        let machine = hub.unwrap_or_else(crate::rpc::hostname);
        let mut wait = FIRST_RETRY;
        for attempt in 1.. {
            let error = match self.browser.ask(&format!("Kybern on {machine}")).await {
                Ok(request) => return Ok(request),
                Err(error) => error,
            };
            if error.kind != ServiceErrorKind::Unreachable || attempt == ASKS {
                return Err(self.refused(&error).into());
            }
            self.clock.pause(wait).await;
            wait *= 2;
        }
        unreachable!("the last attempt returns")
    }

    /// Ask until the person decided, at the service's pace.
    async fn wait(&self, request: &dyn BrowserRequest) -> Result<SecretText, End> {
        let name = self.kind.name();
        let mut interval = request.interval() + MARGIN;
        let mut told_before = false;
        let ends = self.clock.now() + request.lasts();
        let mut silent_since: Option<Duration> = None;
        let mut longer = Duration::ZERO;
        loop {
            self.clock.pause(interval.max(longer)).await;
            longer = Duration::ZERO;
            let answer = request.answer().await;
            let told_twice = told_before && matches!(answer, Ok(BrowserAnswer::SlowDown));
            told_before = matches!(answer, Ok(BrowserAnswer::SlowDown));
            match answer {
                Ok(BrowserAnswer::Approved { key, missing }) if missing.is_empty() => return Ok(key),
                // Never used, so the service takes it back by itself.
                Ok(BrowserAnswer::Approved { missing, .. }) => {
                    return Err(self.too_little(&missing, format!("The approved key can't {}.", missing.join(", "))).into());
                }
                Ok(BrowserAnswer::Denied) => {
                    let hint = "Start again and choose Approve on the page.";
                    return Err(self.worded(ProblemKind::Permission, format!("Access was denied at {name}"), hint, "access_denied").into());
                }
                Ok(BrowserAnswer::Expired) => return Err(self.expired().into()),
                Ok(BrowserAnswer::Pending) => silent_since = None,
                Ok(BrowserAnswer::SlowDown) => {
                    silent_since = None;
                    // As much slower as the service is now, so that an approval is still seen within seconds. Told again at
                    // once, this side is behind by more than that, and only doubling catches up.
                    interval = if told_twice { interval * 2 } else { interval + SLOWER }.min(SLOWEST);
                }
                Err(error) if error.kind.passes() => {
                    let since = *silent_since.get_or_insert(self.clock.now());
                    if self.clock.now() - since >= OUT_OF_REACH {
                        return Err(self.unreachable(&error, false).into());
                    }
                    longer = error.retry_after.unwrap_or_default().min(SLOWEST);
                }
                Err(error) => return Err(self.refused(&error).into()),
            }
            if self.clock.now() >= ends {
                return Err(self.expired().into());
            }
        }
    }

    /// Whose account `key` is of, asked again for as long as `patience` while the service can't be reached.
    async fn check(&self, key: &SecretText, patience: Duration) -> Result<Account, ServiceError> {
        let service = self.kind.connect(&key.0);
        let until = self.clock.now() + patience;
        let mut wait = FIRST_RETRY;
        loop {
            match service.check_account().await {
                Err(error) if error.kind.passes() && self.clock.now() < until => {
                    self.clock.pause(error.retry_after.unwrap_or(wait).min(LONGEST_RETRY)).await;
                    wait = (wait * 2).min(LONGEST_RETRY);
                }
                checked => return checked,
            }
        }
    }

    /// Use the key from now on. A person who cancelled or disconnected before this gets their way; after it, it is done.
    fn keep(&self, key: &SecretText, account: Account) -> Result<SandboxServiceInfo, End> {
        let _flows = self.state.sandbox_connects.lock();
        if self.cancel.is_cancelled() {
            return Err(End::Canceled);
        }
        let service = connect::keep(&self.state, self.kind.as_ref(), &key.0, account).map_err(|error| self.unsaved(error))?;
        drop_waiting(&self.state, self.kind.id());
        Ok(service)
    }

    fn waiting(&self) -> Result<Option<SecretText>, End> {
        let secrets = connect::secrets(&self.state).map_err(|error| self.unsaved(error))?;
        // One that can't be read is as good as none.
        Ok(secrets.get(&waiting_name(self.kind.id())).ok().flatten().map(|key| SecretText(key.expose().into())))
    }

    fn put_waiting(&self, key: &SecretText) -> Result<(), End> {
        let put = connect::secrets(&self.state)
            .and_then(|secrets| secrets.put(&waiting_name(self.kind.id()), &key.0, &SecretSource::Local).map_err(RpcError::internal));
        put.map_err(|error| self.unsaved(error).into())
    }

    // ---- what went wrong ----

    fn worded(&self, kind: ProblemKind, title: String, hint: &str, detail: impl Into<String>) -> Problem {
        Problem::new(kind, detail).with_subject(SUBJECT).with_copy(title, hint).with_action(ProblemAction::retry("Try again"))
    }

    fn expired(&self) -> Problem {
        let title = format!("The request at {} expired", self.kind.name());
        self.worded(ProblemKind::SignedOut, title, "Start again and approve it in the browser.", "expired_token")
    }

    fn too_little(&self, missing: &[&str], detail: String) -> Problem {
        let hint = match missing {
            [] => "Start again and leave every permission on the page ticked.".to_string(),
            [all @ .., last] => {
                let list = if all.is_empty() { last.to_string() } else { format!("{} and {last}", all.join(", ")) };
                format!("It has to be allowed to {list}. Start again and leave every permission on the page ticked.")
            }
        };
        self.worded(ProblemKind::Permission, format!("Kybern needs more access at {}", self.kind.name()), &hint, detail)
    }

    fn unreachable(&self, error: &ServiceError, kept: bool) -> Problem {
        let hint = match kept {
            true => "Your approval is kept. Check your connection, then try again.",
            false => "Check your connection, then try again.",
        };
        self.worded(ProblemKind::Offline, format!("{} can't be reached", self.kind.name()), hint, error.message.clone())
    }

    /// The service won't take the request, or won't say what became of it.
    fn refused(&self, error: &ServiceError) -> Problem {
        use ServiceErrorKind as K;
        let name = self.kind.name();
        match error.kind {
            K::Unreachable => self.unreachable(error, false),
            K::RateLimited | K::NoCapacity => self.worded(
                ProblemKind::Offline,
                format!("{name} takes no more requests right now"),
                "Try again in a few minutes, or paste an API key.",
                error.message.clone(),
            ),
            K::PlanLimit => self.worded(
                ProblemKind::Permission,
                format!("Your {name} account has too many API keys"),
                &format!("Remove one you don't need at {name}, then try again."),
                error.message.clone(),
            ),
            _ => self.worded(
                ProblemKind::Internal,
                format!("Couldn't connect {name} in the browser"),
                "Try again, or paste an API key instead.",
                error.message.clone(),
            ),
        }
    }

    fn unsaved(&self, error: RpcError) -> Problem {
        let title = "Couldn't save the connection".to_string();
        self.worded(ProblemKind::Internal, title, "Make sure this computer has free disk space, then try again.", error.message)
    }
}
