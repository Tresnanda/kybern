//! Signing this machine in (`docs/design/connect.md`, "Signing in").
//!
//! GitHub asks nothing of somebody who used Kybern Connect before, so its answer alone is worth nothing: anybody can send a
//! link to their own sign-in, or open one of ours. It only makes a code, and there are two ways to it:
//!
//! * The browser on this computer brings it to a listener on loopback ([`on_this_computer`]). Opened anywhere else, the
//!   link leads to a computer where nobody waits for it.
//! * By link the service sends it here with who signed in ([`by_link`]), and a person here has to say that this is them
//!   ([`answer`]). Then a computer of the account may have to allow this one.
//!
//! Only [`finish`] puts this machine on an account.

use std::time::Duration;

use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::{DateTime, Utc};
use kybern_protocol::*;
use rand::RngExt;
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};

use super::account::{self, after, complete, identity, own_name, problem_for, refusal, simple, usable};
use super::api::{Finished, Join, Login, Said, Way};
use super::noise::public_key;
use super::{ConnectError, TARGET, directory};
use crate::state::AppState;

/// Whatever the service says.
const LONGEST: Duration = Duration::from_secs(15 * 60);
/// How long a computer of the account has to allow this one, from the yes here.
const ALLOW_WITHIN: Duration = Duration::from_secs(10 * 60);
/// Where the service sends the browser on this computer.
const BACK: &str = "/connect/back";

/// A sign-in under way.
pub struct SignIn {
    login: Login,
    service: String,
    key: [u8; 32],
    join: Join,
    by_link: bool,
    expires_at: DateTime<Utc>,
    /// By link, once GitHub answered: who it was, and the code that finishes it with them.
    signed_in: Option<(ConnectAccount, String)>,
    /// The person here said yes, and a computer of the account is asked.
    allow: Option<ConnectAllow>,
    task: Option<tokio::task::AbortHandle>,
}

impl SignIn {
    pub fn shown(&self) -> ConnectSignIn {
        ConnectSignIn {
            url: self.login.url.clone(),
            code: self.login.code.clone(),
            expires_at: self.expires_at,
            by_link: self.by_link,
            signed_in: self.signed_in.as_ref().map(|(account, _)| account.clone()),
            allow: self.allow.clone(),
        }
    }
}

/// With the sign-in go its listener and its socket. The task may drop it itself: it then ends at the next thing it waits for.
impl Drop for SignIn {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

/// `connect.sign_in`: a page for a browser on this computer, or with `by_link` on any.
pub async fn start(state: &AppState, params: ConnectSignInParams) -> Result<ConnectSignIn, RpcError> {
    let connect = &state.connect;
    if !usable(state) {
        let hint = "Turn it on in Settings, then sign in.";
        return Err(refusal(simple(ProblemKind::Permission, "Kybern Connect is turned off on this computer", hint)));
    }
    let _one = connect.one.lock().await;
    if let Some(login) = connect.signed_in_as() {
        let title = format!("This computer is signed in as {login} already");
        return Err(refusal(simple(ProblemKind::Conflict, &title, "Sign out first to use another account.")));
    }
    let same = |pending: &&SignIn| pending.by_link == params.by_link && pending.expires_at > connect.now();
    if let Some(shown) = connect.lock().sign_in.as_ref().filter(same).map(SignIn::shown) {
        return Ok(shown);
    }
    give_up(state).await;

    let (machine_id, keys) = identity(state)?;
    let mut key = [0u8; 32];
    rand::rng().fill(&mut key);
    let service = account::service(connect);
    let join = Join::machine(&keys, &machine_id, &own_name(state).await, &public_key(&key));
    let listener = if params.by_link { None } else { Some(listen().await?) };
    let way = listener.as_ref().map_or(Way::Link, |(_, port)| Way::Desktop { port: *port });
    let login = connect.api.login(&service, &join.name, way).await.map_err(|error| refusal(problem_for(&error.code, connect.now())))?;
    let pending = SignIn {
        expires_at: login.expires_at.min(after(connect.now(), LONGEST)),
        login: login.clone(),
        service: service.clone(),
        key,
        join,
        by_link: params.by_link,
        signed_in: None,
        allow: None,
        task: None,
    };
    let shown = pending.shown();
    {
        let mut inner = connect.lock();
        inner.problem = None;
        inner.sign_in = Some(pending);
    }
    let waiting = state.clone();
    let task = tokio::spawn(async move {
        let ended = async {
            match listener {
                Some((listener, _)) => on_this_computer(&waiting, &login, &service, listener).await,
                None => by_link(&waiting, &login, &service).await,
            }
        };
        let error = tokio::select! {
            error = ended => error,
            error = run_out(&waiting, &login) => error,
        };
        let _one = waiting.connect.one.lock().await;
        over(&waiting, &login, &error);
    });
    if let Some(pending) = connect.lock().sign_in.as_mut() {
        pending.task = Some(task.abort_handle());
    }
    connect.announce(state);
    Ok(shown)
}

async fn listen() -> Result<(TcpListener, u16), RpcError> {
    let bound = async {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        std::io::Result::Ok((listener, port))
    };
    bound.await.map_err(|error| {
        let hint = "Try again. If that doesn't help, run kybern connect in a terminal.";
        let mut problem = simple(ProblemKind::Internal, "Kybern couldn't get ready for your browser", hint);
        problem.detail = Some(format!("{error}"));
        refusal(problem)
    })
}

/// Ends when the time of the sign-in is over. A yes to it gives it more.
async fn run_out(state: &AppState, login: &Login) -> ConnectError {
    let connect = &state.connect;
    loop {
        let left = connect.lock().sign_in.as_ref().filter(|pending| pending.login.id == login.id).map(|pending| pending.expires_at);
        match left.and_then(|until| (until - connect.now()).to_std().ok()).filter(|left| !left.is_zero()) {
            Some(left) => tokio::time::sleep(left).await,
            None => return ConnectError::new("expired"),
        }
    }
}

/// The sign-in ended without an account, and the clients hear why. `Connect::one` is held.
fn over(state: &AppState, login: &Login, error: &ConnectError) {
    let connect = &state.connect;
    {
        let mut inner = connect.lock();
        // Canceled, done, or another sign-in by now.
        let Some(ended) = inner.sign_in.take_if(|pending| pending.login.id == login.id) else { return };
        let code = match error.code.as_str() {
            "expired" if ended.allow.is_some() => "nobody_allowed",
            // The sign-in itself is gone when the service doesn't know it any more.
            "not_found" => "expired",
            code => code,
        };
        tracing::info!(target: TARGET, code, "the sign-in ended without an account");
        inner.problem = Some(problem_for(code, connect.now()));
    }
    connect.bump();
    connect.announce(state);
}

/// Join with the code. `Ok(false)`: a computer of the account has to allow it first. With `offline` the sign-in goes on, and the
/// same code can be used again.
async fn finish(state: &AppState, login: &Login, code: &str) -> Result<bool, ConnectError> {
    let connect = &state.connect;
    let _one = connect.one.lock().await;
    let pending = {
        let inner = connect.lock();
        let pending = inner.sign_in.as_ref().filter(|pending| pending.login.id == login.id);
        pending.map(|pending| (pending.service.clone(), pending.key, pending.join.clone(), pending.shown().signed_in))
    };
    let Some((service, key, join, confirmed)) = pending else { return Err(ConnectError::new("expired")) };
    let mut answered = connect.api.finish(&service, login, code, &join).await;
    if answered.as_ref().is_err_and(|error| error.code == "offline") {
        // It may have been done and only its answer lost. Asking again tells.
        tokio::time::sleep(Duration::from_secs(1)).await;
        answered = connect.api.finish(&service, login, code, &join).await;
    }
    let ended = match answered {
        // The person said yes to one account, and not to another.
        Ok(Finished::Joined(joined)) if confirmed.is_some_and(|account| joined.account["id"] != account.id.as_str()) => {
            Err(ConnectError::new("unexpected_answer"))
        }
        Ok(Finished::Joined(joined)) => complete(state, &service, key, joined, true).await,
        Ok(Finished::Waiting { code, machines }) => {
            if let Some(pending) = connect.lock().sign_in.as_mut() {
                if pending.allow.is_none() {
                    pending.expires_at = after(connect.now(), ALLOW_WITHIN);
                }
                pending.allow = Some(ConnectAllow { code, machines });
            }
            connect.announce(state);
            return Ok(false);
        }
        Err(error) => Err(error),
    };
    match ended {
        Ok(()) => {
            connect.lock().sign_in = None;
            connect.bump();
            connect.announce(state);
            Ok(true)
        }
        // A wrong code says nothing about the right one.
        Err(error) if matches!(error.code.as_str(), "offline" | "unavailable" | "rate_limited" | "bad_request") => Err(error),
        Err(error) => {
            over(state, login, &error);
            Err(error)
        }
    }
}

// ---- the browser on this computer ----

#[derive(Deserialize)]
struct Back {
    login: String,
    code: String,
}

/// A browser that came back with a code, and where it hears what to show.
type Returned = (String, oneshot::Sender<Result<bool, ConnectError>>);

#[derive(Clone)]
struct Door {
    login: String,
    service: String,
    returned: mpsc::Sender<Returned>,
}

/// Wait for the browser on a port of its own, for this sign-in alone.
async fn on_this_computer(state: &AppState, login: &Login, service: &str, listener: TcpListener) -> ConnectError {
    let (returned, mut codes) = mpsc::channel::<Returned>(1);
    let door = Door { login: login.id.clone(), service: service.to_string(), returned };
    let app = axum::Router::new().route(BACK, get(back)).with_state(door);
    let serving = async { axum::serve(listener, app).await };
    let finishing = async {
        while let Some((code, tell)) = codes.recv().await {
            let finished = finish(state, login, &code).await;
            let error = finished.as_ref().err().filter(|error| error.code != "bad_request").cloned();
            let _ = tell.send(finished);
            if let Some(error) = error {
                return error;
            }
        }
        ConnectError::new("expired")
    };
    tokio::select! {
        _ = serving => ConnectError::new("expired"),
        error = finishing => error,
    }
}

async fn back(State(door): State<Door>, back: Result<Query<Back>, QueryRejection>) -> Response {
    let Some(Query(back)) = back.ok().filter(|back| back.login == door.login) else {
        // Somebody else's sign-in. The service isn't told.
        return (StatusCode::NOT_FOUND, "This sign-in didn't start here. Open Kybern and sign in again.\n").into_response();
    };
    let (tell, told) = oneshot::channel();
    let finished = match door.returned.try_send((back.code, tell)) {
        Ok(()) => told.await.unwrap_or_else(|_| Err(ConnectError::new("expired"))),
        // Opened twice: the first one counts.
        Err(_) => Err(ConnectError::new("used")),
    };
    let page = match finished {
        Ok(_) => format!("{}/login/done", door.service),
        Err(error) => format!("{}/login/done?problem={}", door.service, error.code),
    };
    (StatusCode::SEE_OTHER, [("location", page), ("cache-control", "no-store".into())]).into_response()
}

// ---- by link ----

/// Hear who signed in, and when somebody decided about this computer. The socket may end at any time and is opened again.
async fn by_link(state: &AppState, login: &Login, service: &str) -> ConnectError {
    let connect = &state.connect;
    let mut pause = Duration::from_secs(1);
    loop {
        let error = match connect.api.wait(service, login).await {
            Ok(mut socket) => {
                // Whatever was decided while nobody listened.
                let mut ask = true;
                loop {
                    if std::mem::take(&mut ask) && ask_again(state, login).await {
                        return ConnectError::new("expired");
                    }
                    match socket.next().await {
                        Ok(Said::SignedIn { account, code }) => heard(state, login, &account, code),
                        Ok(Said::Decided) => ask = true,
                        Ok(Said::Failed(error)) => return error,
                        Err(error) => break error,
                    }
                }
            }
            Err(error) => error,
        };
        if !matches!(error.code.as_str(), "offline" | "unavailable" | "rate_limited") {
            return error;
        }
        tokio::select! {
            _ = state.shutdown.cancelled() => return error,
            _ = tokio::time::sleep(pause) => pause = (pause * 2).min(Duration::from_secs(15)),
        }
    }
}

/// The browser is done. Who it was is shown here, and the first one counts.
fn heard(state: &AppState, login: &Login, account: &serde_json::Value, code: String) {
    let Ok(account) = directory::account(account) else { return };
    {
        let mut inner = state.connect.lock();
        let Some(pending) = inner.sign_in.as_mut().filter(|pending| pending.login.id == login.id && pending.signed_in.is_none()) else {
            return;
        };
        pending.signed_in = Some((account, code));
    }
    state.connect.announce(state);
}

/// While a computer of the account is asked: has it answered? True when the sign-in is over.
async fn ask_again(state: &AppState, login: &Login) -> bool {
    let code = {
        let inner = state.connect.lock();
        let asked = inner.sign_in.as_ref().filter(|pending| pending.login.id == login.id && pending.allow.is_some());
        asked.and_then(|pending| pending.signed_in.as_ref()).map(|(_, code)| code.clone())
    };
    let Some(code) = code else { return false };
    loop {
        match finish(state, login, &code).await {
            Ok(done) => return done,
            Err(error) if !matches!(error.code.as_str(), "offline" | "unavailable" | "rate_limited") => return true,
            Err(_) => tokio::time::sleep(Duration::from_secs(5)).await,
        }
    }
}

/// `connect.sign_in.answer`: the person here says whether the one in the browser was them.
pub async fn answer(state: &AppState, params: ConnectSignInAnswerParams) -> Result<(), RpcError> {
    let connect = &state.connect;
    let asked = {
        let inner = connect.lock();
        let asked = inner.sign_in.as_ref().filter(|pending| pending.allow.is_none());
        let asked = asked.and_then(|pending| Some((pending.login.clone(), pending.signed_in.clone()?)));
        asked.filter(|(_, (account, _))| account.id == params.account_id).map(|(login, (_, code))| (login, code))
    };
    let Some((login, code)) = asked else {
        let hint = "Nothing was added. Sign in again to get a new link.";
        return Err(refusal(simple(ProblemKind::NotFound, "This sign-in is over", hint)));
    };
    if !params.yes {
        cancel(state).await;
        return Ok(());
    }
    match finish(state, &login, &code).await {
        // The question stays, so the person can say yes again.
        Err(error) if matches!(error.code.as_str(), "offline" | "unavailable" | "rate_limited") => {
            Err(refusal(problem_for(&error.code, connect.now())))
        }
        // Any other end is in the status, for everybody who looks.
        _ => Ok(()),
    }
}

/// `connect.sign_in.cancel`. One that is being finished right now is finished first.
pub async fn cancel(state: &AppState) {
    let _one = state.connect.one.lock().await;
    give_up(state).await;
    state.connect.announce(state);
}

/// Drop the sign-in under way. By link the service is told, which takes the question off the other computers.
async fn give_up(state: &AppState) {
    let connect = &state.connect;
    let Some(ended) = connect.lock().sign_in.take() else { return };
    connect.announce(state);
    if ended.by_link {
        let _ = connect.api.cancel_login(&ended.service, &ended.login).await;
    }
}
