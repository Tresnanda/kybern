//! The box's side: the sign-ins its home machine gave it, kept in memory only. Antigravity's Google sign-in is the one
//! exception, since `agy` reads it from a file ([`google`]).
//!
//! An agent process gets the sign-in of its own agent and no other, in its environment or over its own connection.
//! That keeps honest programs apart, no more: every process in a box can read the others, so whoever controls the box
//! has everything in it.
//!
//! After a restart nothing is left, and an agent's sign-in that is missing, refused or about to end is asked for at
//! home. The GitHub login comes again when the home machine connects.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use futures::future::BoxFuture;
use kybern_drivers::antigravity::google_login::GoogleLogin;
use kybern_drivers::login_lend::{self, BORROW_ENV, LoginSource, RenewReason};
use kybern_protocol::*;
use serde_json::Value;

use super::at_service::OPENCODE_KEY;
use super::{github, google, lock, signed_out};
use crate::network::broker::BorrowRefusal;

/// A login with less left than this is asked for again before a session starts on it.
const NEAR_END_MINUTES: i64 = 5;
/// How many past secrets are still kept out of events.
const REMEMBERED: usize = 32;
const HIDDEN: &str = "[sign-in removed by Kybern]";

/// Asks the home machine for one agent's sign-in, for a thread that uses it.
pub type AskHome = Box<dyn Fn(ThreadId, ProviderKind) -> BoxFuture<'static, Result<BoxAgentSignIn, RpcError>> + Send + Sync>;

pub struct BoxLogins {
    given: Mutex<HashMap<ProviderKind, BoxAgentSignIn>>,
    /// `box.git`: what git and `gh` work with, for agents and terminals alike.
    git: Mutex<BoxGitParams>,
    ask_home: AskHome,
    /// One question at a time: threads that share a box hit an ended login together.
    asking: tokio::sync::Mutex<()>,
    /// What must not show up in an event, the newest last.
    secrets: Mutex<Vec<String>>,
    /// Which Google sign-in was put into Antigravity's file last ([`google::put`]).
    placed: Mutex<Option<String>>,
}

impl BoxLogins {
    pub fn new(ask_home: AskHome) -> Arc<Self> {
        Arc::new(Self {
            given: Mutex::default(),
            git: Mutex::default(),
            ask_home,
            asking: tokio::sync::Mutex::default(),
            secrets: Mutex::default(),
            placed: Mutex::default(),
        })
    }

    /// `box.sign_in`. Whether it differs from what was there, so sessions on the old one should end.
    pub fn give(&self, agent: ProviderKind, sign_in: BoxAgentSignIn) -> bool {
        if let BoxAgentSignIn::Login { login } = &sign_in {
            self.remember_all(secrets_of(login));
        }
        let mut given = lock(&self.given);
        let before = match sign_in {
            BoxAgentSignIn::Gone => given.remove(&agent),
            ref now => given.insert(agent, now.clone()),
        };
        before.is_some_and(|before| before != sign_in)
    }

    /// Whether Antigravity is signed in with Google here.
    pub fn has_google(&self) -> bool {
        let google = |sign_in: &BoxAgentSignIn| matches!(sign_in, BoxAgentSignIn::Login { login: SandboxAgentLogin::Google { .. } });
        lock(&self.given).get(&ProviderKind::Antigravity).is_some_and(google)
    }

    pub fn remember_all(&self, secrets: Vec<String>) {
        secrets.iter().for_each(|secret| self.remember(secret));
    }

    fn remember(&self, secret: &str) {
        let mut secrets = lock(&self.secrets);
        if !secret.is_empty() && !secrets.iter().any(|known| known == secret) {
            if secrets.len() == REMEMBERED {
                secrets.remove(0);
            }
            secrets.push(secret.to_string());
        }
    }

    /// `box.git`. Whether it differs from what was there. What already runs keeps what it was started with.
    pub fn give_git(&self, git: BoxGitParams) -> bool {
        if let Some(github) = &git.github {
            self.remember(&github.token.0);
        }
        let before = std::mem::replace(&mut *lock(&self.git), git.clone());
        before != git
    }

    /// Add the git identity and the GitHub login to the environment of an agent or a terminal.
    pub fn add_git(&self, env: &mut BTreeMap<String, String>) {
        github::add_to_environment(&lock(&self.git), env);
    }

    fn given(&self, agent: ProviderKind) -> Option<BoxAgentSignIn> {
        lock(&self.given).get(&agent).cloned()
    }

    /// Ask at home, unless another session got a new one while this one waited. `had` is what no longer works.
    async fn ask(&self, thread: ThreadId, agent: ProviderKind, had: Option<&BoxAgentSignIn>) -> Result<BoxAgentSignIn, RpcError> {
        let _one = self.asking.lock().await;
        if let Some(now) = self.given(agent).filter(|now| had != Some(now)) {
            return Ok(now);
        }
        let new = (self.ask_home)(thread, agent).await?;
        self.give(agent, new.clone());
        Ok(new)
    }

    /// Put `agent`'s sign-in into the environment of a session of `thread` that is about to start. A returned handle is
    /// unregistered once the driver has spawned.
    pub async fn into_session(
        self: &Arc<Self>,
        thread: ThreadId,
        agent: ProviderKind,
        env: &mut BTreeMap<String, String>,
    ) -> anyhow::Result<Option<String>> {
        let refusal = |problem: Problem| {
            let message = format!("{}. {}", problem.title.as_deref().unwrap_or_default(), problem.hint.as_deref().unwrap_or_default());
            anyhow::Error::new(BorrowRefusal { message, problem: Box::new(problem) })
        };
        let sign_in = match self.given(agent) {
            Some(given) if !near_end(&given, Utc::now()) => given,
            given => self
                .ask(thread, agent, given.as_ref())
                .await
                .map_err(|error| refusal(error.problem().unwrap_or_else(|| signed_out(agent, error.message.clone(), None))))?,
        };
        let login = match sign_in {
            BoxAgentSignIn::Service => return Ok(None),
            BoxAgentSignIn::Gone => return Err(refusal(signed_out(agent, "the home machine has no sign-in for this agent", None))),
            BoxAgentSignIn::Login { login } => login,
        };
        // One the service put into the box must not win over it.
        let own = (agent == ProviderKind::Opencode).then_some(OPENCODE_KEY);
        for variable in crate::provider_accounts::credential_keys(agent).iter().copied().chain(own) {
            env.insert(variable.to_string(), String::new());
        }
        match login {
            SandboxAgentLogin::ApiKey { variable, key } => {
                // Codex reads no variable: its driver signs it in, so no command it runs finds the key in its environment.
                if agent == ProviderKind::Codex {
                    env.insert(kybern_drivers::codex::KEY_LOGIN_ENV.into(), key.0);
                    return Ok(None);
                }
                env.insert(variable, key.0);
                // agy uses a key only when told to; else it asks for a Google sign-in nobody can give in a box.
                if agent == ProviderKind::Antigravity {
                    env.insert(kybern_drivers::antigravity::KEY_LOGIN_ENV.into(), "1".into());
                }
                Ok(None)
            }
            SandboxAgentLogin::Google { login } => {
                env.insert(kybern_drivers::antigravity::account::FILE_STORAGE_ENV.into(), "1".into());
                google::put(&login.0, env, &mut lock(&self.placed))?;
                Ok(None)
            }
            SandboxAgentLogin::Token { .. } => {
                let handle = login_lend::register(Arc::new(InSession { logins: self.clone(), thread, agent, used: Mutex::default() }));
                env.insert(BORROW_ENV.into(), handle.clone());
                Ok(Some(handle))
            }
        }
    }

    /// An event without the sign-ins of this box: an agent that prints its environment would otherwise put its own into
    /// the conversation. It stops accidents. An agent that wants to hide one in its output can.
    pub fn without_secrets(&self, payload: EventPayload) -> EventPayload {
        let secrets = lock(&self.secrets).clone();
        if secrets.is_empty() {
            return payload;
        }
        let Ok(mut value) = serde_json::to_value(&payload) else { return payload };
        // Each hour has another access token, and only `agy` knows it. All of them look alike.
        let google = self.has_google();
        if !remove(&mut value, &secrets, google) {
            return payload;
        }
        // Texts are only replaced by texts, so it reads back.
        serde_json::from_value(value).unwrap_or_else(|_| EventPayload::ProviderNotice {
            level: NoticeLevel::Warning,
            text: "Kybern left out a part that held a sign-in.".into(),
            data: None,
            problem: None,
        })
    }
}

fn secrets_of(login: &SandboxAgentLogin) -> Vec<String> {
    match login {
        SandboxAgentLogin::ApiKey { key, .. } => vec![key.0.clone()],
        SandboxAgentLogin::Google { login } => GoogleLogin::parse(&login.0).map(|login| login.secrets()).unwrap_or_default(),
        SandboxAgentLogin::Token { login, .. } => match login {
            BorrowedLogin::Claude { access_token, .. } | BorrowedLogin::Codex { access_token, .. } => vec![access_token.clone()],
            BorrowedLogin::Omp { token, .. } => vec![token.clone()],
        },
    }
}

fn near_end(sign_in: &BoxAgentSignIn, now: DateTime<Utc>) -> bool {
    matches!(sign_in, BoxAgentSignIn::Login { login: SandboxAgentLogin::Token { expires_at: Some(at), .. } }
        if *at <= now + chrono::Duration::minutes(NEAR_END_MINUTES))
}

fn remove(value: &mut Value, secrets: &[String], google: bool) -> bool {
    match value {
        Value::String(text) => {
            let mut found = false;
            for secret in secrets.iter().filter(|secret| text.contains(secret.as_str())).collect::<Vec<_>>() {
                *text = text.replace(secret.as_str(), HIDDEN);
                found = true;
            }
            if let Some(hidden) = google.then(|| crate::sandbox::leave_out::hide_google_tokens(text, HIDDEN)).flatten() {
                *text = hidden;
                found = true;
            }
            found
        }
        Value::Array(items) => items.iter_mut().fold(false, |found, item| remove(item, secrets, google) | found),
        Value::Object(fields) => fields.values_mut().fold(false, |found, item| remove(item, secrets, google) | found),
        _ => false,
    }
}

/// The login of one running session. Codex asks it again when its token is refused; Claude Code gets it once.
struct InSession {
    logins: Arc<BoxLogins>,
    thread: ThreadId,
    agent: ProviderKind,
    /// What this session was told last. Another thread may have got a newer one since.
    used: Mutex<Option<BoxAgentSignIn>>,
}

fn token_of(sign_in: BoxAgentSignIn) -> Result<BorrowedLogin, String> {
    match sign_in {
        BoxAgentSignIn::Login { login: SandboxAgentLogin::Token { login, .. } } => Ok(login),
        _ => Err("Its sign-in for sandboxes was changed. Send your message again.".into()),
    }
}

#[async_trait]
impl LoginSource for InSession {
    async fn current(&self) -> Result<BorrowedLogin, String> {
        let now = self.logins.given(self.agent).unwrap_or(BoxAgentSignIn::Gone);
        *lock(&self.used) = Some(now.clone());
        token_of(now)
    }

    async fn renew(&self, _: RenewReason) -> Result<BorrowedLogin, String> {
        let had = lock(&self.used).clone();
        let now = self.logins.ask(self.thread, self.agent, had.as_ref()).await.map_err(|error| error.message)?;
        *lock(&self.used) = Some(now.clone());
        token_of(now)
    }
}
