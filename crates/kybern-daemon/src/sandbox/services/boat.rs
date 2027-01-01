//! Boat (`https://boat.dev/api/v1`).
//!
//! What this client relies on, from real runs: a stop keeps the disk and, for about ten minutes, the memory;
//! after that programs are gone and the private link has a new address, so a link is only ever asked for, never
//! remembered. Saved snapshots need a bigger plan, so a copy is a fork of a sleeping box. A box made with
//! `noEnv` gets none of the account's own agent sign-ins, and so does every fork of it, for good. One made without it
//! gets all of them, with the account's other variables and its GitHub login: there is nothing in between.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use kybern_protocol::{ProviderKind, SandboxBoxState};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::Instant;

use super::http::{ApiKey, Call, Dialect, Failure, FailureKind, Http, segment};
use super::{
    ALL_SIGN_INS, Input, Ours, SIGN_INS_LABEL, command_status, label_of, labels_for, plan_text, shell_input, sign_ins_of, too_long,
};
use crate::sandbox::service::{
    Account, BOX_LABEL, BoxCommand, BoxInfo, BoxSpec, Capabilities, CommandOutput, PrivateLink, Result as ServiceResult, SandboxService,
    SandboxServiceKind, ServiceError, ServiceErrorKind, SizeFacts,
};

pub const BASE: &str = "https://boat.dev/api/v1";
const ID: &str = "boat";
/// The box user's home, and the only place besides `/tmp` that Boat's file calls reach.
const WORK_DIR: &str = "/home/user";
/// The most a command reads on its standard input.
const LONGEST_INPUT: usize = 5_000_000;
/// Has Boat add `awakeSince` to a box.
const AWAKE_SINCE: (&str, &str) = ("include", "awakeSince");
/// Asked for between polls of a box that is changing.
pub const PAUSE: Duration = Duration::from_millis(500);

/// The longest stop timer a paid plan takes, and the trial's.
const LONGEST_TIMER: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const LONGEST_TRIAL_TIMER: Duration = Duration::from_secs(2 * 60 * 60);
/// When a box stops by itself if nobody asks for more time: the most a trial allows, so every account can start one.
const STOP_AFTER: Duration = LONGEST_TRIAL_TIMER;
/// The longest a command may run while its caller waits.
pub const LONGEST_COMMAND: Duration = Duration::from_secs(600);
/// How long a box may take to start or stop before Kybern gives up waiting.
const CHANGE_DEADLINE: Duration = Duration::from_secs(300);

/// How many tries at one box can end without a machine before Boat's answers for it are taken as final.
const MOST_KEYS: u32 = 6;

/// What a key needs for everything Kybern does with a box. `sandbox.delete-own` is enough to delete, since
/// Kybern deletes only what it made.
const NEEDED_ACTIONS: [&str; 8] =
    ["sandbox.create", "sandbox.read", "sandbox.update", "sandbox.stop", "sandbox.resume", "sandbox.fork", "exec", "host"];

const DIALECT: Dialect = Dialect { label: "Boat", read_error };

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Sandbox {
    pub id: String,
    pub name: String,
    pub state: String,
    /// Why it is stopped, failed or cancelled.
    pub error: Option<String>,
    pub labels: BTreeMap<String, String>,
    pub archive_after: Option<DateTime<Utc>>,
    /// The start of the wake it is in. Only told when asked for ([`AWAKE_SINCE`]), and only while it is up.
    pub awake_since: Option<DateTime<Utc>>,
    pub data_expired_at: Option<DateTime<Utc>>,
    #[serde(rename = "type")]
    pub size: Option<String>,
    pub stop: Option<Stop>,
    /// `shared` when every member of the organization that pays for it can use it.
    pub visibility: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Stop {
    pub status: String,
    pub error: Option<String>,
}

impl Sandbox {
    pub fn is_up(&self) -> bool {
        matches!(self.state.as_str(), "ready" | "idle" | "running")
    }

    pub fn is_asleep(&self) -> bool {
        self.state == "archived" && self.data_expired_at.is_none()
    }

    /// Nothing is left of it to wake.
    pub fn is_gone(&self) -> bool {
        self.state == "cancelled" || self.data_expired_at.is_some()
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct User {
    pub login: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Limits {
    pub sandbox_plan_key: Option<String>,
    pub max_active_sandboxes: Option<u32>,
    pub overage_prices: Option<OveragePrices>,
    pub machine_types: Vec<MachineType>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OveragePrices {
    pub vm_hour_dollars: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct MachineType {
    #[serde(rename = "type")]
    pub name: String,
    pub available: bool,
}

/// A size: its disk, and its price as a multiple of the account's price for an hour of the default one.
struct Size {
    name: &'static str,
    cpus: u32,
    memory_mb: u32,
    disk_gb: u32,
    hours: f64,
}

/// Boat's list price of an hour of the default size (docs, 2026-12).
const DOLLARS_PER_HOUR: f64 = 0.036;
const SIZES: [Size; 4] = [
    Size { name: "small", cpus: 2, memory_mb: 4096, disk_gb: 51, hours: 0.5 },
    Size { name: "default", cpus: 4, memory_mb: 8192, disk_gb: 51, hours: 1.0 },
    Size { name: "large", cpus: 8, memory_mb: 16384, disk_gb: 111, hours: 2.0 },
    Size { name: "xlarge", cpus: 16, memory_mb: 32768, disk_gb: 251, hours: 5.556 },
];

/// A new box, or a copy's own settings.
#[derive(Debug, Clone, Default)]
pub struct NewSandbox {
    pub name: String,
    pub labels: BTreeMap<String, String>,
    /// `None` for the source's size on a fork, the service's default on a create.
    pub size: Option<String>,
    /// Let the account's own agent sign-ins and secrets in, all of them.
    pub with_account_sign_ins: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Command {
    pub command: String,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    /// `None` for Boat's own 30 seconds.
    pub timeout: Option<Duration>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

/// A private link: the address without its token, and the token apart.
#[derive(Clone, PartialEq, Eq)]
pub struct Link {
    pub url: String,
    pub token: String,
}

impl std::fmt::Debug for Link {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Link").field("url", &self.url).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct BoatClient {
    http: Http,
}

impl BoatClient {
    pub fn new(base: &str, key: ApiKey, pause: Duration) -> Self {
        Self { http: Http::new(base, key, DIALECT, pause) }
    }

    /// Text for a person, without this key or any link token.
    pub fn clean(&self, text: &str) -> String {
        self.http.clean(text)
    }

    fn read<T: serde::de::DeserializeOwned>(&self, value: &Value) -> Result<T, Failure> {
        serde_json::from_value(value.clone()).map_err(|error| {
            Failure::new(FailureKind::Unreachable, "", self.clean(&format!("Boat sent an answer Kybern can't read: {error}")))
        })
    }

    fn sandbox_in(&self, answer: &Value) -> Result<Sandbox, Failure> {
        let mut sandbox: Sandbox = match answer.get("sandbox") {
            Some(sandbox) if sandbox.is_object() => self.read(sandbox)?,
            _ => Sandbox::default(),
        };
        // A fork's answer names the new box beside `sandbox`, which may be null.
        if sandbox.id.is_empty() {
            sandbox.id = answer.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        }
        if sandbox.id.is_empty() {
            return Err(Failure::new(FailureKind::Unreachable, "", "Boat's answer names no sandbox."));
        }
        Ok(sandbox)
    }

    pub async fn me(&self) -> Result<User, Failure> {
        let answer = self.http.send(Call::get("/me")).await?;
        self.read(&answer["user"])
    }

    pub async fn limits(&self) -> Result<Limits, Failure> {
        let answer = self.http.send(Call::get("/limits")).await?;
        self.read(&answer)
    }

    /// Refuse a key that is known to lack something Kybern needs. Boat lists the scopes of the account's keys;
    /// this key is the one whose start and last four characters match. A key that can't read the list, or isn't
    /// in it, passes: what it lacks then shows as [`FailureKind::KeyLimited`] on first use.
    pub async fn check_scope(&self) -> Result<(), Failure> {
        #[derive(Default, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        struct Entry {
            key_prefix: String,
            key_last_four: String,
            scope: Option<Scope>,
        }
        #[derive(Default, Deserialize)]
        #[serde(default)]
        struct Scope {
            actions: Vec<String>,
            restriction: Option<String>,
            grandfathered: bool,
        }
        let answer = match self.http.send(Call::get("/api-keys")).await {
            Ok(answer) => answer,
            Err(failure) if matches!(failure.kind, FailureKind::KeyLimited | FailureKind::Rejected | FailureKind::BoxGone) => {
                return Ok(());
            }
            Err(failure) => return Err(failure),
        };
        let entries: Vec<Entry> = serde_json::from_value(answer["apiKeys"].clone()).unwrap_or_default();
        let text = self.http.key().expose();
        let mut own = entries
            .into_iter()
            .filter(|entry| entry.key_last_four.len() == 4 && text.starts_with(&entry.key_prefix) && text.ends_with(&entry.key_last_four));
        let (Some(entry), None) = (own.next(), own.next()) else { return Ok(()) };
        let Some(scope) = entry.scope.filter(|scope| !scope.grandfathered) else { return Ok(()) };
        let has = |action: &str| scope.actions.iter().any(|held| held == action || held == "*");
        let mut missing: Vec<&str> = NEEDED_ACTIONS.into_iter().filter(|action| !has(action)).collect();
        if !has("sandbox.delete") && !has("sandbox.delete-own") {
            missing.push("sandbox.delete-own");
        }
        if !scope.actions.is_empty() && !missing.is_empty() {
            return Err(Failure::new(
                FailureKind::KeyLimited,
                "api_key_action_forbidden",
                format!("Boat: this API key lacks {}.", missing.join(", ")),
            ));
        }
        if scope.restriction.as_deref() == Some("limited") {
            return Err(Failure::new(
                FailureKind::KeyLimited,
                "api_key_sandbox_forbidden",
                "Boat: this API key only reaches the sandboxes or environments it lists.",
            ));
        }
        Ok(())
    }

    /// The sign-ins and keys that a new box of this account gets, by Boat's names for their kinds. `None`: this key may
    /// not see them, or the account's own profile and its organization's differ, and which one counts isn't said.
    pub async fn connected_credentials(&self) -> Result<Option<Vec<String>>, Failure> {
        #[derive(Default, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        struct Profile {
            is_default: bool,
            connected: Vec<String>,
        }
        let answer = match self.http.send(Call::get("/credential-profiles")).await {
            Ok(answer) => answer,
            Err(failure) if matches!(failure.kind, FailureKind::KeyLimited | FailureKind::Rejected | FailureKind::BoxGone) => {
                return Ok(None);
            }
            Err(failure) => return Err(failure),
        };
        let mut used: Vec<_> = self.read::<Vec<Profile>>(&answer["profiles"])?.into_iter().filter(|profile| profile.is_default).collect();
        used.iter_mut().for_each(|profile| profile.connected.sort());
        used.dedup_by(|one, other| one.connected == other.connected);
        Ok(match used.as_mut_slice() {
            [] => Some(Vec::new()),
            [one] => Some(std::mem::take(&mut one.connected)),
            _ => None,
        })
    }

    pub async fn get(&self, id: &str) -> Result<Sandbox, Failure> {
        let call = Call::get(format!("/sandboxes/{}", segment(id)?)).query(AWAKE_SINCE.0, AWAKE_SINCE.1);
        let answer = self.http.send(call).await?;
        self.sandbox_in(&answer)
    }

    /// Every box of the account, sleeping ones too; only those with the label when one is given.
    pub async fn list(&self, label: Option<(&str, &str)>) -> Result<Vec<Sandbox>, Failure> {
        let mut found = vec![];
        let mut cursor: Option<String> = None;
        loop {
            let mut call = Call::get("/sandboxes").query("limit", "200").query(AWAKE_SINCE.0, AWAKE_SINCE.1);
            if let Some((key, value)) = label {
                call = call.query("label", format!("{key}={value}"));
            }
            if let Some(cursor) = &cursor {
                call = call.query("cursor", cursor.clone());
            }
            let answer = self.http.send(call).await?;
            let page: Vec<Sandbox> = self.read(&answer["sandboxes"])?;
            found.extend(page);
            let next = answer["pageInfo"]["nextCursor"].as_str().map(str::to_string);
            if answer["pageInfo"]["hasMore"].as_bool() != Some(true) || next.is_none() || next == cursor {
                return Ok(found);
            }
            cursor = next;
        }
    }

    /// Ask for a new box. It is still starting when this returns; its id is already good. The same `repeat_key`
    /// and box answers with the one the first call made, for a day.
    pub async fn create(&self, new: &NewSandbox, repeat_key: &str) -> Result<Sandbox, Failure> {
        let mut body = Self::settings(new);
        body["name"] = json!(new.name);
        body["visibility"] = json!("private");
        let call = Call::post("/sandboxes", body).idempotent(repeat_key).timeout(Duration::from_secs(90));
        self.sandbox_in(&self.http.send(call).await?)
    }

    fn settings(new: &NewSandbox) -> Value {
        let mut body = json!({ "labels": new.labels, "ttlSeconds": STOP_AFTER.as_secs(), "noEnv": !new.with_account_sign_ins });
        if let Some(size) = &new.size {
            body["type"] = json!(size);
        }
        body
    }

    /// Ask for a copy of `source`, best one that sleeps: a running box is copied as it was up to a minute ago.
    /// Of a box made without the account's sign-ins, every copy is without them too.
    pub async fn fork(&self, source: &str, new: &NewSandbox, repeat_key: &str) -> Result<Sandbox, Failure> {
        let path = format!("/sandboxes/{}/fork", segment(source)?);
        let call = Call::post(path, Self::settings(new)).idempotent(repeat_key).timeout(Duration::from_secs(90));
        let mut sandbox = self.sandbox_in(&self.http.send(call).await?)?;
        if sandbox.id == source {
            return Err(Failure::new(FailureKind::Unreachable, "", "Boat answered a fork with the box it was made from."));
        }
        // Only a rename gives a fork its name.
        self.rename(&mut sandbox, &new.name).await;
        Ok(sandbox)
    }

    /// Give a new box its name. The labels say whose it is, so a failure costs nothing.
    async fn rename(&self, sandbox: &mut Sandbox, name: &str) {
        let Ok(id) = segment(&sandbox.id) else { return };
        let rename = Call::new(Method::PATCH, format!("/sandboxes/{id}")).json(json!({ "name": name }));
        match self.http.send(rename.repeatable()).await {
            Ok(_) => sandbox.name = name.into(),
            Err(failure) => tracing::debug!(target: "kybern::sandbox", %failure, "could not name a copied sandbox"),
        }
    }

    /// Poll `id` until `done` answers.
    async fn until<T>(&self, id: &str, mut done: impl FnMut(Sandbox) -> Option<Result<T, Failure>>) -> Result<T, Failure> {
        let deadline = Instant::now() + CHANGE_DEADLINE;
        loop {
            if let Some(result) = done(self.get(id).await?) {
                return result;
            }
            if Instant::now() >= deadline {
                return Err(Failure::new(FailureKind::Unreachable, "", "Boat: the sandbox didn't finish changing in time."));
            }
            tokio::time::sleep(self.http.pause()).await;
        }
    }

    fn reason(&self, sandbox: &Sandbox) -> String {
        self.clean(sandbox.error.as_deref().unwrap_or("no reason given"))
    }

    /// A create or fork that never got a machine is `cancelled`; any other box that is gone lost its disk.
    fn gone(&self, sandbox: &Sandbox) -> Failure {
        let kind = if sandbox.state == "cancelled" { FailureKind::NoCapacity } else { FailureKind::BoxGone };
        Failure::new(kind, &sandbox.state, format!("Boat: the sandbox is gone ({}).", self.reason(sandbox)))
    }

    fn broken(&self, sandbox: &Sandbox) -> Option<Failure> {
        if sandbox.is_gone() {
            return Some(self.gone(sandbox));
        }
        let failed = || Failure::new(FailureKind::Unreachable, "error", format!("Boat: the sandbox failed ({}).", self.reason(sandbox)));
        (sandbox.state == "error").then(failed)
    }

    /// Bring a box back, whatever it is doing, and wait until it takes commands. Its programs may be gone and its
    /// private link is a new one.
    pub async fn wake(&self, id: &str) -> Result<Sandbox, Failure> {
        let sandbox = self.get(id).await?;
        if sandbox.is_up() {
            return Ok(sandbox);
        }
        if sandbox.is_gone() {
            return Err(self.gone(&sandbox));
        }
        // `error` also resumes, from its newest snapshot; so does a box that is still stopping.
        if matches!(sandbox.state.as_str(), "archived" | "archiving" | "error") {
            let path = format!("/sandboxes/{}/resume", segment(id)?);
            let deadline = Instant::now() + CHANGE_DEADLINE;
            loop {
                let body = json!({ "ttlSeconds": STOP_AFTER.as_secs() });
                let sent = self.http.send(Call::post(path.clone(), body).timeout(Duration::from_secs(90))).await;
                match sent {
                    Ok(_) => break,
                    // A stop still holds the machine and can't hand it back: wait it out.
                    Err(failure) if failure.code == "sandbox_stopping" && Instant::now() < deadline => {
                        tokio::time::sleep(failure.retry_after.unwrap_or(self.http.pause()).min(Duration::from_secs(30))).await;
                    }
                    Err(failure) if failure.code == "sandbox_resuming" => break,
                    Err(failure) => return Err(failure),
                }
            }
        }
        self.ready(id).await
    }

    /// Wait for a box that was just made or resumed to take commands. The state read right after a resume may still
    /// be the old one.
    async fn ready(&self, id: &str) -> Result<Sandbox, Failure> {
        let mut unchanged = 0;
        self.until(id, |sandbox| {
            if sandbox.is_up() {
                return Some(Ok(sandbox));
            }
            if sandbox.is_gone() {
                return Some(Err(self.gone(&sandbox)));
            }
            if !matches!(sandbox.state.as_str(), "archived" | "archiving" | "error") {
                unchanged = 0;
                return None;
            }
            unchanged += 1;
            // The old state for this many polls in a row is no lag any more: the resume failed.
            (unchanged >= 20).then(|| {
                Err(self.broken(&sandbox).unwrap_or_else(|| {
                    Failure::new(FailureKind::Conflict, &sandbox.state, "Boat: the sandbox stayed asleep after a resume.")
                }))
            })
        })
        .await
    }

    /// Stop a box and wait until its disk is saved. A stop Boat gives up on leaves it running with all its data.
    pub async fn stop(&self, id: &str) -> Result<Sandbox, Failure> {
        self.http.send(Call::post(format!("/sandboxes/{}/stop", segment(id)?), json!({})).repeatable()).await?;
        self.until(id, |sandbox| {
            if sandbox.is_asleep() {
                return Some(Ok(sandbox));
            }
            if let Some(failure) = self.broken(&sandbox) {
                return Some(Err(failure));
            }
            let stop = sandbox.stop.as_ref()?;
            let reason = self.clean(stop.error.as_deref().unwrap_or("no reason given"));
            match stop.status.as_str() {
                "failed" => Some(Err(Failure::new(
                    FailureKind::Conflict,
                    "stop_failed",
                    format!("Boat couldn't save the sandbox, so it is still running ({reason})."),
                ))),
                "superseded" => {
                    Some(Err(Failure::new(FailureKind::Conflict, "stop_superseded", "Boat: the sandbox was woken again before it slept.")))
                }
                _ => None,
            }
        })
        .await
    }

    /// Keep the organization's other members out of a box. A copy can't ask for that when it is made.
    pub async fn make_private(&self, id: &str) -> Result<(), Failure> {
        self.http.send(Call::new(Method::POST, format!("/sandboxes/{}/unshare", segment(id)?)).repeatable()).await.map(drop)
    }

    /// Erase a box. It is gone from every list once Boat accepts; one that is already gone is no error.
    pub async fn delete(&self, id: &str) -> Result<(), Failure> {
        let call = Call::new(Method::DELETE, format!("/sandboxes/{}", segment(id)?)).header("x-ascii-confirm-delete", id).repeatable();
        match self.http.send(call).await {
            Err(failure) if failure.kind != FailureKind::BoxGone => Err(failure),
            _ => Ok(()),
        }
    }

    /// Run a command and wait for it, [`LONGEST_COMMAND`] at most. `env` and `stdin` are not kept by Boat.
    pub async fn command(&self, id: &str, command: &Command) -> Result<CommandResult, Failure> {
        let mut body = json!({ "command": command.command });
        if let Some(timeout) = command.timeout {
            body["timeoutSeconds"] = json!(timeout.as_secs().max(1));
        }
        if !command.env.is_empty() {
            body["env"] = json!(command.env);
        }
        if let Some(stdin) = &command.stdin {
            body["stdin"] = json!(stdin);
        }
        // Boat first holds a command for up to a minute while the box starts.
        let call = Call::post(format!("/sandboxes/{}/commands", segment(id)?), body)
            .timeout(command.timeout.unwrap_or(LONGEST_COMMAND) + Duration::from_secs(90));
        self.read(&self.http.send(call).await?)
    }

    /// Open `port` on a link only its token opens. Ask again after every wake: the address can change. The program
    /// has to listen on every address of the box, not on localhost only.
    pub async fn link(&self, id: &str, port: u16) -> Result<Link, Failure> {
        let body = json!({ "port": port, "public": false, "title": "Kybern" });
        let answer = self.http.send(Call::post(format!("/sandboxes/{}/host", segment(id)?), body).repeatable()).await?;
        private_link(answer["url"].as_str().unwrap_or_default())
            .ok_or_else(|| Failure::new(FailureKind::Rejected, "", "Boat opened a link without a token, so Kybern didn't use it."))
    }

    /// Move the stop timer to at least `lasting` from now, never closer; on trial, as far as that allows. Returns
    /// when the box now stops.
    pub async fn extend(&self, id: &str, lasting: Duration) -> Result<Option<DateTime<Utc>>, Failure> {
        let path = format!("/sandboxes/{}", segment(id)?);
        let send = |lasting: Duration| {
            let body = json!({ "ttlSeconds": lasting.as_secs(), "extendOnly": true });
            self.http.send(Call::new(Method::PATCH, path.clone()).json(body).repeatable())
        };
        let lasting = lasting.clamp(Duration::from_secs(60), LONGEST_TIMER);
        let answer = match send(lasting).await {
            Err(failure) if failure.code == "trial_auto_stop_required" && lasting > LONGEST_TRIAL_TIMER => send(LONGEST_TRIAL_TIMER).await,
            other => other,
        }?;
        Ok(self.sandbox_in(&answer)?.archive_after)
    }
}

/// `https://host/?_token=…` taken apart, or `None` when it isn't a private `https` link.
fn private_link(url: &str) -> Option<Link> {
    let mut url = reqwest::Url::parse(url).ok().filter(|url| url.scheme() == "https" && url.host_str().is_some())?;
    let token = url.query_pairs().find(|(name, _)| name == "_token").map(|(_, value)| value.into_owned()).filter(|t| !t.is_empty())?;
    url.set_query(None);
    Some(Link { url: url.as_str().trim_end_matches('/').to_string(), token })
}

/// Boat's error envelope. `error` is an object there and the bare code in the plan answers, and the numbers
/// beside it sit at the top or in `error.details`.
fn read_error(status: StatusCode, body: &Value) -> Failure {
    let error = &body["error"];
    let details = &error["details"];
    let code = [&body["code"], &error["code"], error].into_iter().find_map(Value::as_str).unwrap_or_default();
    let message = [&body["message"], &error["message"]].into_iter().find_map(Value::as_str).unwrap_or_default();
    let kind = match code {
        "api_key_expired" => FailureKind::KeyExpired,
        "api_key_action_forbidden" | "api_key_sandbox_forbidden" | "api_key_org_forbidden" | "api_key_org_mismatch" | "sandbox_bound" => {
            FailureKind::KeyLimited
        }
        "billing_required" | "team_member_cap_reached" | "org_suspended" | "trial_compute_limit_reached" | "trial_blocked" => {
            FailureKind::OutOfCredit
        }
        "plan_required" | "machine_class_plan_required" | "limit_reached" | "member_limit_reached" => FailureKind::PlanLimit,
        code if code.starts_with("trial_") => FailureKind::PlanLimit,
        "rate_limited" | "IP_RATE_LIMIT_EXCEEDED" => FailureKind::RateLimited,
        "no_ready_machine" | "service_unavailable" => FailureKind::NoCapacity,
        "not_found" | "snapshot_not_found" | "snapshot_data_expired" => FailureKind::BoxGone,
        _ => match status.as_u16() {
            401 => FailureKind::KeyRefused,
            402 => FailureKind::OutOfCredit,
            403 => FailureKind::KeyLimited,
            409 => FailureKind::Conflict,
            429 => FailureKind::RateLimited,
            500.. => FailureKind::Unreachable,
            _ => FailureKind::Rejected,
        },
    };
    let seconds = [&body["retryAfterSeconds"], &body["retryAfter"], &details["retryAfterSeconds"], &details["retryAfter"]];
    let promised = details["retryable"].as_bool();
    let not_run = matches!(code, "idempotency_in_progress" | "sandbox_starting" | "sandbox_restoring" | "sandbox_stopping");
    let mut text = if message.is_empty() { format!("HTTP {status}") } else { message.to_string() };
    if !code.is_empty() {
        text = format!("{text} ({code})");
    }
    if let Some(request) = body["requestId"].as_str() {
        text = format!("{text} [{request}]");
    }
    let mut failure = Failure::new(kind, code, text);
    failure.retry_after = seconds.into_iter().find_map(Value::as_u64).map(Duration::from_secs);
    failure.retryable = promised.unwrap_or(not_run);
    failure
}

/// The agents Boat can sign in that sandboxes run.
const SIGN_INS: [ProviderKind; 4] = [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Opencode, ProviderKind::Pi];

/// Whether `agent` can work with a credential of this kind, by Boat's name for it. Settings for another cloud's models
/// (`claude-bedrock`, `codex-bedrock`) don't count: a look into the box can't tell that they are there.
fn takes(agent: ProviderKind, credential: &str) -> bool {
    match agent {
        ProviderKind::ClaudeCode => matches!(credential, "claude-subscription" | "anthropic-api-key"),
        ProviderKind::Codex => matches!(credential, "chatgpt-subscription" | "openai-api-key"),
        ProviderKind::Opencode | ProviderKind::Pi => matches!(
            credential,
            "opencode-api-key"
                | "openrouter-api-key"
                | "anthropic-api-key"
                | "openai-api-key"
                | "mistral-api-key"
                | "xai-api-key"
                | "gemini-api-key"
                | "deepseek-api-key"
        ),
        // Boat has no sign-in of its own for these. Oh My Pi doesn't read pi's or OpenCode's.
        ProviderKind::Omp | ProviderKind::Cursor | ProviderKind::Antigravity | ProviderKind::Acp => false,
    }
}

/// Boat, before an account is connected.
pub struct BoatKind {
    base: String,
    pause: Duration,
}

impl Default for BoatKind {
    fn default() -> Self {
        Self { base: BASE.into(), pause: PAUSE }
    }
}

impl BoatKind {
    /// Boat played by a local server.
    #[cfg(test)]
    pub fn at(base: &str) -> Self {
        Self { base: base.into(), pause: Duration::ZERO }
    }
}

impl SandboxServiceKind for BoatKind {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        DIALECT.label
    }

    fn connect(&self, api_key: &str) -> Arc<dyn SandboxService> {
        Arc::new(Boat { client: BoatClient::new(&self.base, ApiKey::new(api_key), self.pause), ours: Ours::default() })
    }
}

/// One Boat account.
struct Boat {
    client: BoatClient,
    ours: Ours,
}

impl Boat {
    /// Read a box, and refuse it when it isn't Kybern's.
    async fn own(&self, id: &str) -> ServiceResult<Sandbox> {
        let sandbox = self.client.get(id).await?;
        self.ours.check(id, &sandbox.labels)?;
        Ok(sandbox)
    }

    /// Like [`Boat::own`] without asking again about a box this account already showed to be Kybern's.
    async fn known(&self, id: &str) -> ServiceResult<()> {
        if !self.ours.has(id) {
            self.own(id).await?;
        }
        Ok(())
    }

    /// The box an earlier call made for `spec`, which Boat itself remembers for a day only.
    async fn made_before(&self, spec: &BoxSpec) -> ServiceResult<Option<BoxInfo>> {
        let found = self.client.list(Some((BOX_LABEL, &spec.id.to_string()))).await?;
        let Some(mut made) = found.into_iter().find(|sandbox| !sandbox.is_gone() && label_of(&sandbox.labels) == Some(spec.id)) else {
            return Ok(None);
        };
        if made.name != spec.name {
            // The answer to its copy was lost, and with it the rename that follows.
            self.client.rename(&mut made, &spec.name).await;
        }
        Ok(Some(info(made)))
    }

    /// Make a box for `spec`, a copy of `source` when there is one, with a key that stays the same over repeated calls.
    /// Boat answers a repeat with the box of the first call even when that one got no machine and is gone, so such a
    /// key is passed over.
    async fn make(&self, source: Option<&str>, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        let new = Self::new_box(spec);
        let mut key = spec.id.to_string();
        let mut attempt = 1;
        loop {
            let made = match source {
                Some(source) => self.client.fork(source, &new, &key).await?,
                None => self.client.create(&new, &key).await?,
            };
            if !made.is_gone() {
                return Ok(info(made));
            }
            if attempt == MOST_KEYS {
                return Err(self.client.gone(&made).into());
            }
            attempt += 1;
            key = format!("{}-{attempt}", spec.id);
        }
    }

    fn new_box(spec: &BoxSpec) -> NewSandbox {
        let with_account_sign_ins = !spec.service_sign_ins.is_empty();
        let mut labels = labels_for(spec);
        if with_account_sign_ins {
            labels.insert(SIGN_INS_LABEL.into(), ALL_SIGN_INS.into());
        }
        NewSandbox { name: spec.name.clone(), labels, size: spec.size.clone(), with_account_sign_ins }
    }
}

fn info(sandbox: Sandbox) -> BoxInfo {
    let state = match sandbox.state.as_str() {
        _ if sandbox.is_gone() => SandboxBoxState::Gone,
        _ if sandbox.is_up() => SandboxBoxState::Awake,
        // A failed box has its last saved disk: waking it is the way back, as for a sleeping one.
        "archived" | "archiving" | "error" => SandboxBoxState::Asleep,
        _ => SandboxBoxState::Starting,
    };
    BoxInfo {
        kybern_id: label_of(&sandbox.labels),
        service_sign_ins: sign_ins_of(&sandbox.labels),
        id: sandbox.id,
        name: sandbox.name,
        running_since: sandbox.awake_since.filter(|_| state == SandboxBoxState::Awake),
        state,
        size: sandbox.size,
        work_dir: WORK_DIR.into(),
    }
}

#[async_trait]
impl SandboxService for Boat {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        DIALECT.label
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            copy: true,
            sleep: true,
            keep_awake: Some(LONGEST_TIMER),
            // They did after a short sleep, and were gone after twelve minutes. So was the link's address.
            programs_survive_sleep: false,
            link_survives_sleep: false,
            service_sign_ins: &SIGN_INS,
            names_sign_ins: false,
            sign_ins_bring_others: true,
            // Only the stop timer counts, and the token in a box may not move it.
            activity_probe: None,
            // A size, disk and all, changes only from stopped to resumed (docs: machines/change-size), and the smallest
            // has 51 GB.
            grow_disk: None,
            systems: &[],
        }
    }

    async fn check_account(&self) -> ServiceResult<Account> {
        let (user, limits, ()) = tokio::try_join!(self.client.me(), self.client.limits(), self.client.check_scope())?;
        Ok(Account {
            label: user.email.or(user.login).unwrap_or_else(|| "Boat account".into()),
            plan: plan_text(limits.sandbox_plan_key.as_deref(), limits.max_active_sandboxes, "at once"),
        })
    }

    async fn sizes(&self) -> ServiceResult<Vec<SizeFacts>> {
        let limits = self.client.limits().await?;
        let hour = limits.overage_prices.and_then(|prices| prices.vm_hour_dollars).unwrap_or(DOLLARS_PER_HOUR);
        let offered = |size: &Size| limits.machine_types.iter().find(|kind| kind.name == size.name).is_none_or(|kind| kind.available);
        Ok(SIZES
            .iter()
            .filter(|size| offered(size))
            .map(|size| SizeFacts {
                id: size.name.into(),
                cpus: size.cpus,
                memory_mb: size.memory_mb,
                disk_gb: Some(size.disk_gb),
                price_micros_per_hour: Some((hour * size.hours * 1e6).round() as i64),
                currency: Some("USD".into()),
                default: size.name == "default",
                mac: false,
            })
            .collect())
    }

    async fn agent_sign_ins(&self) -> ServiceResult<Option<BTreeSet<ProviderKind>>> {
        let connected = self.client.connected_credentials().await?;
        let has = |agent: &ProviderKind, there: &[String]| there.iter().any(|credential| takes(*agent, credential));
        Ok(connected.map(|there| SIGN_INS.into_iter().filter(|agent| has(agent, &there)).collect()))
    }

    async fn create(&self, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        if let Some(made) = self.made_before(spec).await? {
            return Ok(made);
        }
        self.make(None, spec).await
    }

    async fn copy(&self, source: &str, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        self.known(source).await?;
        if let Some(made) = self.made_before(spec).await? {
            return Ok(made);
        }
        self.make(Some(source), spec).await
    }

    async fn state(&self, id: &str) -> ServiceResult<BoxInfo> {
        match self.client.get(id).await {
            Ok(sandbox) => Ok(info(sandbox)),
            Err(failure) if failure.kind == FailureKind::BoxGone => Ok(super::gone(id, WORK_DIR)),
            Err(failure) => Err(failure.into()),
        }
    }

    /// Boat names no reason in a form to rely on, and doesn't say who stopped a box. Only its own stop timer is certain
    /// (https://docs.boat.dev/troubleshooting.md): then `archiveAfter` is in the past.
    async fn paused(&self, id: &str) -> ServiceResult<Option<ServiceError>> {
        let sandbox = self.client.get(id).await?;
        let by_timer =
            matches!(sandbox.state.as_str(), "archived" | "archiving") && sandbox.archive_after.is_some_and(|at| at <= Utc::now());
        Ok(by_timer.then(|| ServiceError::new(ServiceErrorKind::Paused, "Boat: the sandbox's stop timer ran out.")))
    }

    async fn list(&self) -> ServiceResult<Vec<BoxInfo>> {
        // Boat finds a label by its value only, and each box has its own.
        Ok(self.client.list(None).await?.into_iter().map(info).filter(|found| found.kybern_id.is_some()).collect())
    }

    async fn wake(&self, id: &str) -> ServiceResult<BoxInfo> {
        self.known(id).await?;
        let sandbox = self.client.wake(id).await?;
        // Sign-ins go into it next, and an organization may share boxes made without its members' own.
        if sandbox.visibility.as_deref() == Some("shared") {
            self.client.make_private(id).await?;
        }
        Ok(info(sandbox))
    }

    async fn sleep(&self, id: &str) -> ServiceResult<()> {
        self.known(id).await?;
        self.client.stop(id).await?;
        Ok(())
    }

    async fn delete(&self, id: &str) -> ServiceResult<()> {
        match self.client.get(id).await {
            Ok(sandbox) => self.ours.check(id, &sandbox.labels)?,
            Err(failure) if failure.kind == FailureKind::BoxGone => return Ok(()),
            Err(failure) => return Err(failure.into()),
        }
        Ok(self.client.delete(id).await?)
    }

    async fn run(&self, id: &str, command: &BoxCommand) -> ServiceResult<CommandOutput> {
        too_long(DIALECT.label, command, LONGEST_COMMAND)?;
        let Input { text, encoded } = shell_input(DIALECT.label, &command.stdin, LONGEST_INPUT)?;
        // Boat takes a shell line, and a folder only below the home one.
        let mut line = command.shell_line();
        if encoded {
            line = format!("base64 -d | {line}");
        }
        if let Some(cwd) = &command.cwd {
            line = format!("cd {} && {line}", BoxCommand::new([cwd.as_str()]).shell_line());
        }
        self.known(id).await?;
        let command = Command { command: line, env: command.env.clone(), stdin: text, timeout: command.timeout };
        let result = self.client.command(id, &command).await?;
        let cut = result.stdout_truncated || result.stderr_truncated;
        Ok(command_status(result.exit_code, result.timed_out, cut, result.stdout, result.stderr))
    }

    async fn open_link(&self, id: &str, port: u16) -> ServiceResult<PrivateLink> {
        self.known(id).await?;
        let link = self.client.link(id, port).await?;
        Ok(PrivateLink { url: link.url, cookies: vec![("_port_auth".into(), link.token)], headers: vec![] })
    }

    async fn keep_awake(&self, id: &str, wanted: Duration) -> ServiceResult<DateTime<Utc>> {
        self.known(id).await?;
        let until = self.client.extend(id, wanted).await?;
        // No stop time at all: it stays awake for as long as was asked.
        Ok(until.unwrap_or_else(|| Utc::now() + wanted))
    }

    async fn grow_disk(&self, _: &str, _: u32) -> ServiceResult<()> {
        Err(ServiceError::new(ServiceErrorKind::Unsupported, "Boat can't grow a disk."))
    }
}
