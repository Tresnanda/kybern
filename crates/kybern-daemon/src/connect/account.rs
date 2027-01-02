//! The account side of Kybern Connect: who is signed in, what is on the account, who gets in, and removal.
//!
//! What this machine relies on, and where each part lives:
//!
//! | What | Where | Who decides |
//! | --- | --- | --- |
//! | The account and the last checked directory | `meta` `connect.account.v1` | the service, as far as [`directory`] believes it |
//! | Pinned signing keys, approvals, revocations | `meta` `connect.keep.v1`, kept across sign-ins | this machine and its network |
//! | The Connect key | `<data dir>/network/connect.key`, protected like `machine.key` | this machine |
//! | Approvals, removals, the approval switch | registers of the membership set | any member |
//!
//! Approvals, revocations and tokens belong to an [`Entry::pass`], never to a bare id: the service can name any id, but
//! it can't make a device with another key pass for one that was approved.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use kybern_protocol::methods::{
    ConnectAccountDelete, ConnectDecide, ConnectInvite, ConnectRemove, ConnectSet, ConnectSignInAnswer, ConnectSignInCancel,
    ConnectSignInStart, ConnectSignOut, ConnectStatusMethod, Empty, Method as _, PeerConnectOffer, TokenConnect, TokenInfo,
};
use kybern_protocol::*;
use kybern_store::Store;
use rand::RngExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, broadcast, watch};
use uuid::Uuid;

use super::api::{Api, Caller, Join, Joined};
use super::directory::{self, Asking, Directory, Entry};
use super::noise::public_key;
use super::sign_in::{self, SignIn};
use super::{Accounts, Admission, ConnectError, HostKey, Link, LinkState, PeerId, PeerKind, SessionToken, TARGET, Ticket};
use crate::network::peers::PeerLink;
use crate::network::{MachineKeys, Membership, Network, client_grant, keys};
use crate::state::AppState;

/// Where the service is when nothing says otherwise.
const SERVICE: &str = "https://connect.usekybern.dev";
const SERVICE_ENV: &str = "KYBERN_CONNECT_URL";
/// The service's page a QR code opens. Everything after `#` stays in the browser.
const INVITE_PAGE: &str = "/c";

const KEY_FILE: &str = "connect.key";
const SAVED: &str = "connect.account.v1";
const KEEP: &str = "connect.keep.v1";

/// How long a code for approval stays the same, and how long a "no" counts.
const WAITING_FOR: Duration = Duration::from_secs(10 * 60);
const INVITE_FOR: Duration = Duration::from_secs(5 * 60);
/// How old the list may be when somebody looks at it. Without the link nobody tells this machine what changed.
const LIST_FRESH: Duration = Duration::from_secs(60);
const LIST_FRESH_UNLINKED: Duration = Duration::from_secs(3);
const MAX_WAITING: usize = 64;
/// New codes in [`WAITING_FOR`]. A code has four digits, and the service can put another key under a waiting device's name:
/// without an end to it, it would do so until the code is the one on the device's screen.
const MAX_CODES: usize = 32;
const MAX_INVITES: usize = 8;
const MAX_JOINED: usize = 20;
/// Pins, approvals and revocations kept of each kind; far more than an account can have at once.
const MAX_KEPT: usize = 2048;
/// A member that turned an offer down, or for which it failed, is asked again after this.
const OFFER_AGAIN: Duration = Duration::from_secs(24 * 60 * 60);
const OFFER_RETRY: Duration = Duration::from_secs(10 * 60);
const DAY: Duration = Duration::from_secs(24 * 60 * 60);
const LEAVE_RETRY: Duration = Duration::from_secs(5 * 60);

/// "New devices wait until someone allows them", for every member.
const APPROVAL_REGISTER: &str = "connect.require_approval";

fn approved_register(pass: &str) -> String {
    format!("connect.approved.{pass}")
}

/// A person removed this entry. Unlike a revocation, which also follows when the service just stops listing it, this
/// lets a machine come back with a new key.
fn removed_register(pass: &str) -> String {
    format!("connect.removed.{pass}")
}

/// The machine left the account on purpose, or was removed from it: nobody offers it the account.
fn closed_register(machine_id: &str) -> String {
    format!("connect.closed.{machine_id}")
}

/// What the link to the service does for the account side.
pub trait LinkControl: Send + Sync {
    /// End every channel of this peer.
    fn end_peer(&self, peer: &PeerId);
    /// Signed in or out, or switched: look again at whether and where to connect.
    fn refresh(&self);
}

impl LinkControl for Link {
    fn end_peer(&self, peer: &PeerId) {
        self.end_peer(peer);
    }

    fn refresh(&self) {
        self.refresh();
    }
}

// ---- what is kept ----

#[derive(Debug, Clone, Serialize, Deserialize)]
struct NewEntry {
    joined: ConnectJoined,
    pass: String,
    /// It may be the device that a link made here was for: nobody is told until that is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    held_until: Option<DateTime<Utc>>,
}

/// The account this machine is on.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Saved {
    service: String,
    account: ConnectAccount,
    /// The identity it signed in with. A machine with another one (Rejoin) isn't on the account.
    machine_id: String,
    signing_key: String,
    directory: Directory,
    #[serde(default)]
    joined: Vec<NewEntry>,
    /// The name last sent to the service.
    #[serde(default)]
    named: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Pin {
    signing_key: String,
    /// The entry it was pinned with.
    pass: String,
}

/// A sign-out the service hasn't heard of yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Leaving {
    service: String,
    account: String,
    machine_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Keep {
    pins: BTreeMap<String, Pin>,
    /// Decided here. Members learn of them through registers, a machine without a network has only these.
    approved: BTreeSet<String>,
    revoked: BTreeSet<String>,
    removed: BTreeSet<String>,
    /// The token each entry holds, so that asking again replaces it.
    tokens: BTreeMap<String, Uuid>,
    /// Signed out on purpose, or removed: an offer of another machine is turned down.
    left: bool,
    leaving: Vec<Leaving>,
    /// The approval register this machine follows already.
    approval_seen: Option<String>,
}

struct Waiting {
    pass: String,
    name: String,
    os: String,
    label: String,
    code: String,
    asked_at: DateTime<Utc>,
    /// How many requests are open that wait for the answer.
    open: usize,
}

struct InviteSecret {
    hash: [u8; 32],
    expires_at: DateTime<Utc>,
}

/// A computer that somebody here allowed to be added. It is let in here as well once it is on the account.
struct Allowed {
    asking: Asking,
    until: DateTime<Utc>,
}

pub(super) struct Inner {
    saved: Option<Saved>,
    keep: Keep,
    key: Option<[u8; 32]>,
    link: LinkState,
    pub(super) sign_in: Option<SignIn>,
    waiting: BTreeMap<PeerId, Waiting>,
    /// Computers that wait to be added to the account, as the service says.
    joining: Vec<Asking>,
    allowed: Vec<Allowed>,
    /// When the last codes were made.
    codes: VecDeque<DateTime<Utc>>,
    denied: HashMap<String, DateTime<Utc>>,
    invites: Vec<InviteSecret>,
    /// Members whose sign-in this machine is causing right now: their arrival is no news here.
    expected: BTreeSet<String>,
    /// When each member may be offered the account again.
    offered: HashMap<String, DateTime<Utc>>,
    /// Peers that are listed and may not connect; their channels were ended.
    barred: BTreeSet<PeerId>,
    pub(super) problem: Option<Problem>,
    told: Option<ConnectStatus>,
    leave_again: Option<DateTime<Utc>>,
    /// When the list was last asked for.
    looked_at: Option<DateTime<Utc>>,
}

pub struct Connect {
    inner: Mutex<Inner>,
    pub(super) api: Api,
    store: Store,
    network_dir: PathBuf,
    /// `KYBERN_CONNECT_URL`, or a test's own service.
    fixed_service: Mutex<Option<String>>,
    link: Mutex<Option<Weak<dyn LinkControl>>>,
    changed: broadcast::Sender<ConnectStatus>,
    /// Moves whenever the answer to "may this peer in?" may have changed.
    decided: watch::Sender<u64>,
    wake: Notify,
    /// Signing in and out, one at a time.
    pub(super) one: tokio::sync::Mutex<()>,
    applying: tokio::sync::Mutex<()>,
    offering: tokio::sync::Mutex<()>,
    #[cfg(test)]
    ahead: std::sync::atomic::AtomicI64,
}

fn read_meta<T: serde::de::DeserializeOwned>(store: &Store, key: &str) -> Option<T> {
    serde_json::from_str(&store.meta_get(key).ok().flatten().filter(|text| !text.is_empty())?)
        .map_err(|error| tracing::warn!(target: TARGET, key, %error, "could not read what was saved"))
        .ok()
}

fn write_meta<T: Serialize>(store: &Store, key: &str, value: &T) {
    let text = serde_json::to_string(value).unwrap_or_default();
    if let Err(error) = store.meta_set(key, &text) {
        tracing::warn!(target: TARGET, key, %error, "could not save");
    }
}

fn load_key(network_dir: &Path) -> anyhow::Result<Option<[u8; 32]>> {
    let stored = match std::fs::read(network_dir.join(KEY_FILE)) {
        Ok(stored) => stored,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let key = keys::platform_protector().unprotect(&stored)?;
    Ok(Some(key.as_slice().try_into().map_err(|_| anyhow::anyhow!("{KEY_FILE} is not 32 bytes"))?))
}

fn insert_bounded(set: &mut BTreeSet<String>, value: &str) -> bool {
    if set.len() >= MAX_KEPT {
        // A hash, so this drops any one of them; only a service gone mad gets here.
        set.pop_first();
    }
    set.insert(value.to_string())
}

/// Compared without telling how much of it was right. Both are hashes, so the time says nothing about the secret either.
fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |all, (a, b)| all | (a ^ b)) == 0
}

pub(super) fn after(now: DateTime<Utc>, by: Duration) -> DateTime<Utc> {
    now + chrono::Duration::from_std(by).unwrap_or_default()
}

// ---- words ----

/// The next 00:00 UTC, when the service counts from zero again.
fn next_day(now: DateTime<Utc>) -> DateTime<Utc> {
    (now.date_naive() + chrono::Days::new(1)).and_time(chrono::NaiveTime::MIN).and_utc()
}

/// The problem behind an error code of the service. Clients have their own words for the kinds (`problems.ts`); these
/// are for the command line and for what has no kind of its own.
pub fn problem_for(code: &str, now: DateTime<Utc>) -> Problem {
    use ProblemKind as Kind;
    let starts = next_day(now);
    let again = starts.with_timezone(&chrono::Local).format("%H:%M");
    let limit = || ProblemAction::retry("Try again").with_params(json!({ "at": starts }));
    let keeps = "Your threads keep running, and your devices still connect on the same network.";
    let (kind, title, hint) = match code {
        "offline" | "unavailable" => (
            Kind::ConnectOffline,
            "Kybern Connect can't be reached",
            "Check your connection. Kybern keeps trying, and your threads keep running.".into(),
        ),
        "person_limit" => {
            (Kind::ConnectPersonLimit, "You've reached today's limit of Kybern Connect", format!("It starts again at {again}. {keeps}"))
        }
        "service_limit" => (Kind::ConnectServiceLimit, "Kybern Connect is full for today", format!("It starts again at {again}. {keeps}")),
        "relay_off" => (Kind::ConnectRelayOff, "Kybern Connect is paused for everyone", format!("Try again later. {keeps}")),
        "too_many_machines" => (
            Kind::ConnectTooManyMachines,
            "Your account has no room for another computer",
            "Remove a computer you no longer use from Kybern Connect, then sign in again.".into(),
        ),
        "expired" => (Kind::SignInExpired, "The sign-in took too long", "Nothing changed. Sign in again to get a new link.".into()),
        "unauthorized" | "removed" => (
            Kind::ConnectRemoved,
            "This computer was removed from Kybern Connect",
            "Your threads are still on it. Sign in again to reach it from anywhere.".into(),
        ),
        "sign_up_off" => (
            Kind::Permission,
            "Kybern Connect doesn't take new accounts right now",
            "Try again later. Nothing changed on this computer.".into(),
        ),
        "too_many_devices" => {
            (Kind::Conflict, "Your account has no room for another device", "Remove a device you no longer use, then try again.".into())
        }
        "id_taken" => (
            Kind::Conflict,
            "Your account already lists this computer with another key",
            "Remove it from Kybern Connect on another device, then sign in again.".into(),
        ),
        "clock" => (
            Kind::Internal,
            "This computer's clock is wrong",
            "Turn on automatic date and time in its settings, then try again. Your threads are safe.".into(),
        ),
        "key_not_saved" => {
            (Kind::Internal, "Kybern couldn't save its key on this computer", "Check that the disk isn't full, then sign in again.".into())
        }
        "rate_limited" => (Kind::Conflict, "Too many tries in a short time", "Wait a minute, then try again.".into()),
        "used" => (Kind::Conflict, "This link was used already", "Make a new one and try again.".into()),
        "refused" => (
            Kind::Permission,
            "This computer wasn't allowed",
            "Nothing was added. If that was a mistake, sign in again and allow it on a computer that is on your account.".into(),
        ),
        "nobody_allowed" => (
            Kind::Permission,
            "Nobody allowed this computer in time",
            "Nothing was added. Sign in again, then allow it within ten minutes on a computer that is on your account.".into(),
        ),
        "too_many_waiting" => (
            Kind::Conflict,
            "Too many computers wait to be added to your account",
            "Allow or refuse them in Kybern on a computer that is on your account, or wait ten minutes. Then sign in again.".into(),
        ),
        _ => (
            Kind::Internal,
            "Kybern Connect gave an answer Kybern didn't expect",
            "Try again. If it keeps happening, report the details.".into(),
        ),
    };
    let problem = Problem::new(kind, format!("connect: {code}")).with_subject(CONNECT_SUBJECT).with_copy(title, hint);
    match kind {
        Kind::ConnectPersonLimit | Kind::ConnectServiceLimit => problem.with_action(limit()),
        _ if matches!(code, "refused" | "nobody_allowed" | "too_many_waiting") => {
            problem.with_action(ProblemAction::new("connect_sign_in", "Sign in again"))
        }
        _ => problem,
    }
}

fn key_changed_problem(name: &str) -> Problem {
    Problem::new(ProblemKind::MachineKeyChanged, format!("connect: machine_key_changed ({name})"))
        .with_subject(CONNECT_SUBJECT)
        .with_copy(
            format!("{name} doesn't have the key Kybern knows it by"),
            format!("Kybern won't connect to it. If you set {name} up again, remove it from Kybern Connect, then sign in on it."),
        )
        .with_action(ProblemAction::new("connect_settings", "Open Settings").with_params(json!({ "name": name })))
}

/// Why the app on this computer gets no token for another one through Connect. `code` is the number both show while
/// somebody has to allow it there.
pub fn no_grant(state: &AppState, machine_id: &str, error: &ConnectError, code: Option<&str>) -> RpcError {
    let connect = &state.connect;
    let (name, online) = {
        let inner = connect.lock();
        let listed = inner.saved.as_ref().and_then(|saved| saved.directory.machine(machine_id));
        (listed.map_or_else(|| "That computer".to_string(), |listed| listed.name.clone()), inner.link == LinkState::Online)
    };
    let problem = match error.code.as_str() {
        "waiting" => {
            let code = code.unwrap_or_default();
            let hint = format!("Open Kybern there and check that it shows {code}.");
            simple(ProblemKind::WaitingForApproval, &format!("Allow this computer on {name}"), &hint)
                .with_action(ProblemAction::retry("Try again").with_params(json!({ "code": code, "name": name })))
        }
        "key_changed" => key_changed_problem(&name),
        "refused" | "unknown_peer" => simple(
            ProblemKind::Permission,
            &format!("{name} doesn't let this computer in"),
            "Try again in ten minutes and allow it there. If that doesn't help, sign out of Kybern Connect here, then sign in again.",
        ),
        // With the link up it is the other one that doesn't answer.
        "offline" | "too_many" if online => simple(
            ProblemKind::Offline,
            &format!("{name} can't be reached right now"),
            "Check that it's on and connected to the internet, then try again. Your threads there are safe.",
        ),
        "version" => simple(
            ProblemKind::UpdateNeeded,
            &format!("{name} runs another version of Kybern"),
            "Update Kybern on both computers, then try again.",
        ),
        "too_many" => problem_for("offline", connect.now()),
        code => problem_for(code, connect.now()),
    };
    let refused = refusal(problem.clone());
    match code {
        Some(code) => refused.with_data(json!({ "code": code })).with_problem(&problem),
        None => refused,
    }
}

pub(super) fn simple(kind: ProblemKind, title: &str, hint: &str) -> Problem {
    Problem::new(kind, format!("connect: {title}")).with_subject(CONNECT_SUBJECT).with_copy(title, hint)
}

pub(super) fn refusal(problem: Problem) -> RpcError {
    let code = match problem.kind {
        ProblemKind::ConnectOffline => codes::NOT_AVAILABLE,
        ProblemKind::NotFound => codes::NOT_FOUND,
        ProblemKind::Permission => codes::FORBIDDEN,
        ProblemKind::Internal => codes::INTERNAL_ERROR,
        _ => codes::CONFLICT,
    };
    let text = format!("{}. {}", problem.title.as_deref().unwrap_or_default(), problem.hint.as_deref().unwrap_or_default());
    RpcError::new(code, text.trim()).with_problem(&problem)
}

fn signed_out() -> RpcError {
    refusal(simple(ProblemKind::SignedOut, "Sign in to Kybern Connect first", "Then you can add devices and see what is on your account."))
}

/// What a signed call needs.
struct SignedIn {
    service: String,
    account: String,
    machine_id: String,
    keys: Arc<MachineKeys>,
}

impl SignedIn {
    fn caller(&self) -> Caller<'_> {
        Caller { base: &self.service, account: &self.account, machine_id: &self.machine_id, keys: &self.keys }
    }
}

enum Verdict {
    Allow(Entry),
    Wait(Entry),
    Refuse,
}

/// The membership, while this machine is a working member.
fn active(network: &Network) -> Option<&Arc<Membership>> {
    network.membership().filter(|membership| membership.self_is_member() && !membership.key_mismatch())
}

impl Connect {
    pub fn open(data_dir: &Path, store: &Store, network: &Network) -> Self {
        let network_dir = data_dir.join(keys::NETWORK_DIR);
        let mut saved: Option<Saved> = read_meta(store, SAVED);
        let key = load_key(&network_dir).unwrap_or_else(|error| {
            tracing::error!(target: TARGET, %error, "the Connect key can't be read; this machine has to sign in again");
            None
        });
        // Another identity than the one that signed in (Rejoin, or a lost key file): that account isn't this machine's.
        let mine = |saved: &Saved| {
            network.membership().is_some_and(|m| m.machine_id() == saved.machine_id && m.keys().signing_public_b64() == saved.signing_key)
        };
        if saved.as_ref().is_some_and(|saved| key.is_none() || !mine(saved)) {
            tracing::warn!(target: TARGET, "this machine's identity changed since it signed in; it is signed out of Kybern Connect");
            saved = None;
            let _ = store.meta_set(SAVED, "");
        }
        let fixed = std::env::var(SERVICE_ENV).ok().filter(|address| !address.is_empty()).and_then(|address| {
            let base = super::api::base(&address, true);
            if base.is_none() {
                tracing::warn!(target: TARGET, "{SERVICE_ENV} isn't an address Kybern can use; it is ignored");
            }
            base
        });
        let key = key.filter(|_| saved.is_some());
        Self {
            inner: Mutex::new(Inner {
                key,
                saved,
                keep: read_meta(store, KEEP).unwrap_or_default(),
                link: LinkState::Off,
                sign_in: None,
                waiting: Default::default(),
                joining: Vec::new(),
                allowed: Vec::new(),
                codes: Default::default(),
                denied: Default::default(),
                invites: Vec::new(),
                expected: Default::default(),
                offered: Default::default(),
                barred: Default::default(),
                problem: None,
                told: None,
                leave_again: None,
                looked_at: None,
            }),
            api: Api::default(),
            store: store.clone(),
            network_dir,
            fixed_service: Mutex::new(fixed),
            link: Mutex::new(None),
            changed: broadcast::channel(16).0,
            decided: watch::channel(0).0,
            wake: Notify::new(),
            one: Default::default(),
            applying: Default::default(),
            offering: Default::default(),
            #[cfg(test)]
            ahead: Default::default(),
        }
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn now(&self) -> DateTime<Utc> {
        #[cfg(test)]
        return Utc::now() + chrono::Duration::seconds(self.ahead.load(std::sync::atomic::Ordering::SeqCst));
        #[cfg(not(test))]
        Utc::now()
    }

    /// The whole [`ConnectStatus`], whenever it changed.
    pub fn subscribe(&self) -> broadcast::Receiver<ConnectStatus> {
        self.changed.subscribe()
    }

    /// Give the account side the link to the service. The link holds the daemon's state, so it isn't held here.
    pub fn attach_link<L: LinkControl + 'static>(&self, link: &Arc<L>) {
        let link: Weak<L> = Arc::downgrade(link);
        *self.link.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(link);
    }

    fn with_link(&self, act: impl FnOnce(&dyn LinkControl)) {
        let link = self.link.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_ref().and_then(Weak::upgrade);
        if let Some(link) = link {
            act(&*link);
        }
    }

    fn save(&self, inner: &Inner) {
        match &inner.saved {
            Some(saved) => write_meta(&self.store, SAVED, saved),
            None => {
                let _ = self.store.meta_set(SAVED, "");
            }
        }
    }

    fn save_keep(&self, inner: &Inner) {
        write_meta(&self.store, KEEP, &inner.keep);
    }

    pub(super) fn signed_in_as(&self) -> Option<String> {
        self.lock().saved.as_ref().map(|saved| saved.account.login.clone())
    }

    fn signed_in(&self, state: &AppState) -> Option<SignedIn> {
        let keys = state.network.membership()?.keys();
        let inner = self.lock();
        let saved = inner.saved.as_ref()?;
        Some(SignedIn { service: saved.service.clone(), account: saved.account.id.clone(), machine_id: saved.machine_id.clone(), keys })
    }

    pub(super) fn bump(&self) {
        self.decided.send_modify(|count| *count = count.wrapping_add(1));
    }

    /// Tell the clients, when anything they see is different.
    pub(super) fn announce(&self, state: &AppState) {
        let status = status(state);
        {
            let mut inner = self.lock();
            if inner.told.as_ref() == Some(&status) {
                return;
            }
            inner.told = Some(status.clone());
        }
        let _ = self.changed.send(status);
    }

    // ---- who an entry is ----

    fn register_is_true(&self, state: &AppState, key: &str) -> bool {
        state.network.membership().is_some_and(|membership| membership.projection().register(key).is_some_and(|r| r.value == json!(true)))
    }

    fn is_revoked(&self, state: &AppState, pass: &str) -> bool {
        self.lock().keep.revoked.contains(pass)
            || state.network.membership().is_some_and(|membership| membership.projection().is_device_revoked(pass))
    }

    /// Approved here or on any member. An approval by a machine that was reported stolen doesn't count.
    fn is_approved(&self, state: &AppState, pass: &str) -> bool {
        if self.lock().keep.approved.contains(pass) {
            return true;
        }
        let Some(membership) = state.network.membership() else { return false };
        let projection = membership.projection();
        projection.register(&approved_register(pass)).filter(|register| register.value == json!(true)).is_some_and(|register| {
            let signer = projection.entry(&register.signer);
            signer.is_some_and(|signer| signer.removed.as_ref().is_none_or(|removal| removal.reason != RemoveReason::Stolen))
        })
    }

    /// The signing key this machine knows a machine by: the network's, else the one it was pinned with, unless a person
    /// removed the entry that it was pinned with.
    pub fn known_key(&self, state: &AppState, machine_id: &str) -> Option<String> {
        if let Some(membership) = state.network.membership()
            && let Some(entry) = membership.projection().entry(machine_id)
        {
            return Some(entry.descriptor.signing_key.clone());
        }
        let pin = {
            let inner = self.lock();
            let pin = inner.keep.pins.get(machine_id)?.clone();
            if inner.keep.removed.contains(&pin.pass) {
                return None;
            }
            pin
        };
        (!self.register_is_true(state, &removed_register(&pin.pass))).then_some(pin.signing_key)
    }

    /// The listed entry of a peer that may have a channel at all: one whose key is right, that nobody removed here, and
    /// that the network has nothing against.
    fn standing(&self, state: &AppState, peer: &PeerId) -> Option<Entry> {
        if !usable(state) {
            return None;
        }
        let (entry, me) = {
            let inner = self.lock();
            let saved = inner.saved.as_ref()?;
            (saved.directory.entry(peer.kind, &peer.id)?.clone(), saved.machine_id.clone())
        };
        if entry.key_changed || self.is_revoked(state, &entry.pass()) {
            return None;
        }
        if entry.kind == PeerKind::Machine {
            if entry.id == me {
                return None;
            }
            if let Some(membership) = state.network.membership() {
                let projection = membership.projection();
                let known = projection.entry(&entry.id);
                if projection.is_removed(&entry.id)
                    || projection.is_key_tombstoned(&entry.signing_key)
                    || known.is_some_and(|known| known.paused || known.descriptor.signing_key != entry.signing_key)
                {
                    return None;
                }
            }
        }
        Some(entry)
    }

    // ---- who gets in ----

    fn require_approval(&self, state: &AppState) -> bool {
        // The register counts before it reached the settings, and "off" only once it did.
        state.settings.get().connect.require_approval || self.register_is_true(state, APPROVAL_REGISTER)
    }

    fn verdict(&self, state: &AppState, peer: &PeerId, invite: Option<&str>) -> Verdict {
        let Some(entry) = self.standing(state, peer) else { return Verdict::Refuse };
        let pass = entry.pass();
        if entry.kind == PeerKind::Device
            && let Some(secret) = invite
            && self.spend_invite(secret, &pass)
        {
            self.approve(state, &pass);
            return Verdict::Allow(entry);
        }
        // `standing` compared its key with the network's.
        let member = entry.kind == PeerKind::Machine && active(&state.network).is_some_and(|membership| membership.is_member(&entry.id));
        if member || (!self.require_approval(state) && !entry.unconfirmed) || self.is_approved(state, &pass) {
            return Verdict::Allow(entry);
        }
        if self.lock().denied.get(&pass).is_some_and(|until| *until > self.now()) {
            return Verdict::Refuse;
        }
        Verdict::Wait(entry)
    }

    /// Whether `secret` is from a link made here in the last five minutes that nobody used. It is used up by this.
    fn spend_invite(&self, secret: &str, pass: &str) -> bool {
        let hash: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
        let now = self.now();
        let mut inner = self.lock();
        inner.invites.retain(|invite| invite.expires_at > now);
        // Every one is compared, so the time doesn't tell which was close.
        let found =
            inner.invites.iter().enumerate().fold(None, |found, (at, invite)| if same(&invite.hash, &hash) { Some(at) } else { found });
        let Some(at) = found else { return false };
        inner.invites.remove(at);
        let others = inner.invites.iter().map(|invite| invite.expires_at).max();
        if let Some(saved) = inner.saved.as_mut() {
            // The person who showed the code knows. Whoever else signed in meanwhile is news.
            saved.joined.retain(|new| new.pass != pass);
            saved.joined.iter_mut().filter(|new| new.held_until.is_some()).for_each(|new| new.held_until = others);
        }
        self.save(&inner);
        true
    }

    fn approve(&self, state: &AppState, pass: &str) {
        {
            let mut inner = self.lock();
            if insert_bounded(&mut inner.keep.approved, pass) {
                self.save_keep(&inner);
            }
        }
        write_register(state, &approved_register(pass), true);
    }

    /// An ordinary device token for an entry. It replaces the one this machine gave it before.
    fn give_token(&self, state: &AppState, entry: &Entry, label: &str) -> Admission {
        let pass = entry.pass();
        let label = directory::clean_name(label, &entry.name);
        // A machine's token dies with the machine when it is removed from the network, as any token it asked for does.
        let via = (entry.kind == PeerKind::Machine).then_some(entry.id.as_str());
        let (token, scopes, id) = match client_grant::mint_local(state, &pass, &label, via, &[]) {
            Ok(minted) => minted,
            Err(error) => {
                tracing::warn!(target: TARGET, error = %error.message, "could not make a token for a device");
                return Admission::Refused;
            }
        };
        let before = {
            let mut inner = self.lock();
            let before = inner.keep.tokens.insert(pass.clone(), id);
            self.save_keep(&inner);
            before
        };
        if let Some(before) = before {
            let _ = self.store.token_revoke(before);
            let _ = state.revoked_tokens.send(before);
        }
        // It may have been removed while the token was made: removal marks the entry first and then revokes its tokens, so
        // one of the two sees the other.
        if self.standing(state, &entry.peer()).is_none_or(|now| now.pass() != pass) {
            client_grant::revoke_device_local(state, &pass);
            return Admission::Refused;
        }
        tracing::info!(target: TARGET, kind = ?entry.kind, id = %entry.id, "let in through Kybern Connect");
        Admission::Token(SessionToken { token, scopes, machine_id: state.connect_machine_id() })
    }

    fn ask(&self, state: &AppState, entry: &Entry, label: &str) -> Admission {
        let now = self.now();
        let pass = entry.pass();
        let code = {
            let mut inner = self.lock();
            inner.codes.retain(|made| after(*made, WAITING_FOR) > now);
            let current = |waiting: &Waiting| waiting.pass == pass && (waiting.open > 0 || after(waiting.asked_at, WAITING_FOR) > now);
            match inner.waiting.get(&entry.peer()).filter(|waiting| current(waiting)) {
                Some(waiting) => waiting.code.clone(),
                None if inner.waiting.len() >= MAX_WAITING || inner.codes.len() >= MAX_CODES => return Admission::Refused,
                None => {
                    let code = loop {
                        let code = format!("{:04}", rand::rng().random_range(0..10_000));
                        if inner.waiting.values().all(|waiting| waiting.code != code) {
                            break code;
                        }
                    };
                    let (name, os) = (entry.name.clone(), entry.os.clone());
                    let label = label.to_string();
                    let waiting = Waiting { pass, name, os, label, code: code.clone(), asked_at: now, open: 0 };
                    inner.waiting.insert(entry.peer(), waiting);
                    inner.codes.push_back(now);
                    code
                }
            }
        };
        self.announce(state);
        self.wake.notify_one();
        Admission::Waiting { code }
    }

    /// A person removed or revoked an entry, so it is no news any more that it signed in.
    pub fn seen(&self, pass: &str) {
        let mut inner = self.lock();
        let Some(saved) = inner.saved.as_mut().filter(|saved| saved.joined.iter().any(|new| new.pass == pass)) else { return };
        saved.joined.retain(|new| new.pass != pass);
        self.save(&inner);
    }

    /// Record that an entry may not come in any more, before its tokens are revoked. Also called when its token is revoked
    /// under Settings → Devices.
    pub fn bar(&self, state: &AppState, pass: &str) {
        let peers: Vec<PeerId> = {
            let mut inner = self.lock();
            if insert_bounded(&mut inner.keep.revoked, pass) {
                self.save_keep(&inner);
            }
            inner.waiting.retain(|_, waiting| waiting.pass != pass);
            let listed = inner.saved.iter().flat_map(|saved| &saved.directory.entries);
            listed.filter(|entry| entry.pass() == pass).map(Entry::peer).collect()
        };
        for peer in peers {
            self.with_link(|link| link.end_peer(&peer));
        }
        self.bump();
        self.announce(state);
    }

    fn drop_key(&self) {
        if let Err(error) = std::fs::remove_file(self.network_dir.join(KEY_FILE))
            && error.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(target: TARGET, %error, "could not delete the Connect key");
        }
    }
}

/// Whether a device id names an entry of an account ([`Entry::pass`]).
pub fn is_pass(device_id: &str) -> bool {
    device_id.strip_prefix("connect.").is_some_and(|hash| hash.len() == 40 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// Connect may be used here: allowed, and not in a sandbox, whose home machine has the account.
pub(super) fn usable(state: &AppState) -> bool {
    state.box_home.is_none() && state.settings.get().connect.allowed
}

/// Write a register when this machine is in a network and it says something else.
fn write_register(state: &AppState, key: &str, value: bool) {
    let Some(membership) = active(&state.network) else { return };
    if membership.projection().register(key).is_some_and(|held| held.value == json!(value)) {
        return;
    }
    match membership.set(key, json!(value)) {
        Ok(op) => state.network.publish_ops(vec![op]),
        Err(error) => tracing::warn!(target: TARGET, %error, "could not record a decision for the other machines"),
    }
}

// ---- status ----

pub fn status(state: &AppState) -> ConnectStatus {
    let connect = &state.connect;
    let allowed = usable(state);
    let require_approval = connect.require_approval(state);
    let projection = active(&state.network).map(|membership| membership.projection());
    let now = connect.now();
    let inner = connect.lock();
    let mut status = ConnectStatus { require_approval, allowed, ..Default::default() };
    status.sign_in = inner.sign_in.as_ref().map(SignIn::shown);
    status.state = match (&inner.saved, inner.link) {
        _ if !allowed => ConnectState::Off,
        (None, _) if status.sign_in.is_some() => ConnectState::SigningIn,
        (None, _) => ConnectState::SignedOut,
        (Some(_), LinkState::Online) => ConnectState::Online,
        (Some(_), LinkState::Stopped { .. }) => ConnectState::Stopped,
        (Some(_), LinkState::Off | LinkState::Connecting) => ConnectState::Connecting,
    };
    status.problem = inner.problem.clone();
    let Some(saved) = &inner.saved else { return status };
    status.account = Some(saved.account.clone());
    for entry in &saved.directory.entries {
        let (id, name, os) = (entry.id.clone(), entry.name.clone(), entry.os.clone());
        match entry.kind {
            PeerKind::Machine => {
                let known = projection.as_ref().and_then(|projection| projection.entry(&entry.id)).filter(|known| known.removed.is_none());
                let member = known.is_some_and(|known| known.descriptor.signing_key == entry.signing_key);
                let this_machine = entry.id == saved.machine_id;
                let online = if this_machine { inner.link == LinkState::Online } else { entry.online };
                // A member is called what it is called everywhere else.
                let name = known.filter(|_| member).map(|known| known.descriptor.name.clone()).unwrap_or(name);
                let (last_active_at, unconfirmed) = (entry.last_active_at, entry.unconfirmed);
                status.machines.push(ConnectMachine { id, name, os, online, last_active_at, this_machine, member, unconfirmed });
            }
            PeerKind::Device => {
                let (last_active_at, added_at) = (entry.last_active_at, entry.added_at);
                status.devices.push(ConnectDevice { id, name, os, last_active_at, added_at });
            }
        }
    }
    status.waiting = inner
        .waiting
        .iter()
        .filter(|(_, waiting)| waiting.open > 0 || after(waiting.asked_at, WAITING_FOR) > now)
        .map(|(peer, waiting)| ConnectWaiting {
            kind: ConnectWaitingKind::Connect,
            device_id: peer.id.clone(),
            name: waiting.name.clone(),
            os: waiting.os.clone(),
            code: waiting.code.clone(),
            asked_at: waiting.asked_at,
        })
        .chain(inner.joining.iter().filter(|asking| asking.expires_at > now).map(|asking| ConnectWaiting {
            kind: ConnectWaitingKind::Join,
            device_id: asking.id.clone(),
            name: asking.name.clone(),
            os: asking.os.clone(),
            code: asking.code.clone(),
            asked_at: asking.asked_at,
        }))
        .collect();
    status.joined =
        saved.joined.iter().filter(|new| new.held_until.is_none_or(|until| until <= now)).map(|new| new.joined.clone()).collect();
    if status.problem.is_none() {
        status.problem = saved.directory.entries.iter().find(|entry| entry.key_changed).map(|entry| key_changed_problem(&entry.name));
    }
    status
}

/// The paired devices, each with the entry of the account it belongs to: a name is no proof of that.
pub fn paired(state: &AppState) -> anyhow::Result<Vec<TokenInfo>> {
    let mut tokens = state.store.tokens_list()?;
    let entries: HashMap<String, TokenConnect> = match &state.connect.lock().saved {
        Some(saved) => saved
            .directory
            .entries
            .iter()
            .map(|entry| (entry.pass(), TokenConnect { kind: entry.kind.into(), id: entry.id.clone() }))
            .collect(),
        None => return Ok(tokens),
    };
    let devices = state.store.token_devices()?;
    for token in &mut tokens {
        token.connect = devices.get(&token.id).and_then(|pass| entries.get(pass)).cloned();
    }
    Ok(tokens)
}

// ---- the directory ----

/// Take in what the service says is on the account. Returns whether it was believed.
pub async fn apply(state: &AppState, raw: &Value) -> bool {
    let connect = &state.connect;
    let _applying = connect.applying.lock().await;
    let new = match directory::read(raw, |id| connect.known_key(state, id)) {
        Ok(new) => new,
        Err(reason) => {
            tracing::warn!(target: TARGET, reason, "the service sent a list that can't be right; keeping the last one");
            return false;
        }
    };
    let (gone, welcome): (Vec<Entry>, Vec<String>) = {
        let mut inner = connect.lock();
        let own_key = inner.key.as_ref().map(|key| B64.encode(public_key(key)));
        let live_invites = inner.invites.iter().map(|invite| invite.expires_at).filter(|at| *at > connect.now()).max();
        let (expected, revoked) = (inner.expected.clone(), inner.keep.revoked.clone());
        inner.allowed.retain(|allowed| allowed.until > connect.now());
        let welcome: Vec<String> =
            new.entries.iter().filter(|entry| inner.allowed.iter().any(|allowed| allowed.asking.is(entry))).map(Entry::pass).collect();
        let let_in: BTreeSet<String> = inner.keep.tokens.keys().cloned().collect();
        let Some(saved) = inner.saved.as_mut() else { return false };
        let own = new.machine(&saved.machine_id);
        if new.account.id != saved.account.id
            || new.revision < saved.directory.revision
            || own.is_none_or(|own| own.key_changed || Some(&own.connect_key) != own_key.as_ref())
        {
            tracing::warn!(target: TARGET, revision = new.revision, "the service sent a list that isn't this machine's, or an older one; keeping the last one");
            return false;
        }
        let before: BTreeSet<String> = saved.directory.entries.iter().map(Entry::pass).collect();
        let gone: Vec<Entry> = new.gone_since(&saved.directory).into_iter().cloned().collect();
        let mut pins = Vec::new();
        for entry in new.entries.iter().filter(|entry| !entry.key_changed) {
            let pass = entry.pass();
            if entry.kind == PeerKind::Machine {
                pins.push((entry.id.clone(), Pin { signing_key: entry.signing_key.clone(), pass: pass.clone() }));
            }
            let offered = entry.kind == PeerKind::Machine && expected.contains(&entry.id);
            let news =
                !before.contains(&pass) && entry.id != saved.machine_id && !offered && !revoked.contains(&pass) && !welcome.contains(&pass);
            if news && !saved.joined.iter().any(|new| new.pass == pass) {
                let kind = entry.kind.into();
                let joined = ConnectJoined { kind, id: entry.id.clone(), name: entry.name.clone(), at: entry.added_at };
                let held_until = live_invites.filter(|_| entry.kind == PeerKind::Device);
                saved.joined.push(NewEntry { joined, pass, held_until });
            }
        }
        let listed: BTreeSet<String> = new.entries.iter().map(Entry::pass).collect();
        // Whoever got in here is told about also when it is gone again: it may have left so that nobody would see.
        saved.joined.retain(|new| listed.contains(&new.pass) || let_in.contains(&new.pass));
        let extra = saved.joined.len().saturating_sub(MAX_JOINED);
        saved.joined.drain(..extra);
        saved.account = new.account.clone();
        saved.directory = new.clone();
        for (id, pin) in pins {
            if inner.keep.pins.len() < MAX_KEPT || inner.keep.pins.contains_key(&id) {
                inner.keep.pins.insert(id, pin);
            }
        }
        // A device that changed its key while it waited asks again.
        inner.waiting.retain(|_, waiting| listed.contains(&waiting.pass));
        inner.allowed.retain(|allowed| !new.entries.iter().any(|entry| allowed.asking.is(entry)));
        let mut joining = directory::waiting(raw, connect.now());
        for asking in &mut joining {
            // The same question again runs out when it would have.
            if let Some(known) = inner.joining.iter().find(|known| known.id == asking.id && known.code == asking.code) {
                asking.expires_at = known.expires_at;
            }
        }
        inner.joining = joining;
        connect.save(&inner);
        connect.save_keep(&inner);
        (gone, welcome)
    };
    for pass in welcome {
        connect.approve(state, &pass);
    }
    for entry in gone {
        tracing::info!(target: TARGET, kind = ?entry.kind, id = %entry.id, "no longer on the account");
        // Whoever took it off the account, and from where, meant it.
        let member = active(&state.network).is_some_and(|membership| membership.is_member(&entry.id));
        if entry.kind == PeerKind::Machine && member && new.machine(&entry.id).is_none() {
            write_register(state, &closed_register(&entry.id), true);
        }
        client_grant::revoke_device_everywhere(state, &entry.pass()).await;
        connect.with_link(|link| link.end_peer(&entry.peer()));
    }
    connect.bump();
    connect.announce(state);
    connect.wake.notify_one();
    true
}

/// Somebody looks at the list. The service sends it when somebody joins or leaves, and not when one comes online, so an old
/// one is asked for again; what is different arrives as `connect.changed`.
fn look_again(state: &AppState) {
    let connect = &state.connect;
    if !usable(state) {
        return;
    }
    let Some(signed_in) = connect.signed_in(state) else { return };
    {
        let mut inner = connect.lock();
        let now = connect.now();
        let fresh = if inner.link == LinkState::Online { LIST_FRESH } else { LIST_FRESH_UNLINKED };
        if inner.looked_at.is_some_and(|at| after(at, fresh) > now && at <= now) {
            return;
        }
        inner.looked_at = Some(now);
    }
    let state = state.clone();
    tokio::spawn(async move {
        match state.connect.api.directory(&signed_in.caller()).await {
            Ok(directory) => {
                apply(&state, &directory).await;
            }
            Err(error) => {
                state.ticket_failed(error);
            }
        }
    });
}

// ---- signing in ----

pub(super) async fn own_name(state: &AppState) -> String {
    static HOSTNAME: OnceLock<String> = OnceLock::new();
    let named = active(&state.network).and_then(|membership| {
        let projection = membership.projection();
        projection.entry(&membership.machine_id()).map(|entry| entry.descriptor.name.clone())
    });
    let name = named.unwrap_or_else(|| HOSTNAME.get_or_init(crate::rpc::hostname).clone());
    directory::clean_name(&name, "Computer")
}

/// The service's address for a new sign-in. A machine that signed in keeps the one it signed in at.
pub(super) fn service(connect: &Connect) -> String {
    let fixed = connect.fixed_service.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    fixed.unwrap_or_else(|| SERVICE.to_string())
}

pub(super) fn identity(state: &AppState) -> Result<(String, Arc<MachineKeys>), RpcError> {
    let membership = state.network.membership().filter(|membership| !membership.key_mismatch()).ok_or_else(|| {
        let hint = "Restart Kybern. If that doesn't help, open Settings, then Machines, and run the check there.";
        refusal(simple(ProblemKind::Internal, "Kybern couldn't open this computer's key", hint))
    })?;
    Ok((membership.machine_id(), membership.keys()))
}

/// This machine is on an account now. `by_hand` when somebody signed in on it.
pub(super) async fn complete(state: &AppState, service: &str, key: [u8; 32], joined: Joined, by_hand: bool) -> Result<(), ConnectError> {
    let connect = &state.connect;
    let unexpected = || ConnectError::new("unexpected_answer");
    let membership = state.network.membership().ok_or_else(unexpected)?;
    let (machine_id, keys) = (membership.machine_id(), membership.keys());
    let account = directory::account(&joined.account).map_err(|_| unexpected())?;
    let directory = directory::read(&joined.directory, |id| connect.known_key(state, id)).map_err(|reason| {
        tracing::warn!(target: TARGET, reason, "the service signed this machine in with a list that can't be right");
        unexpected()
    })?;
    let own = directory.machine(&machine_id).filter(|own| !own.key_changed && own.connect_key() == Some(public_key(&key)));
    if directory.account.id != account.id || own.is_none_or(|own| own.signing_key != keys.signing_public_b64()) {
        return Err(unexpected());
    }
    let stored =
        keys::platform_protector().protect(&key).and_then(|stored| keys::write_private_file(&connect.network_dir, KEY_FILE, &stored));
    if let Err(error) = stored {
        tracing::error!(target: TARGET, %error, "could not save the Connect key");
        // The account lists a machine that can't use it: take it off again.
        let mut inner = connect.lock();
        inner.keep.leaving.push(Leaving { service: service.to_string(), account: account.id.clone(), machine_id: machine_id.clone() });
        connect.save_keep(&inner);
        return Err(ConnectError::new("key_not_saved"));
    }
    {
        let mut inner = connect.lock();
        for entry in directory.entries.iter().filter(|entry| entry.kind == PeerKind::Machine && !entry.key_changed) {
            let pin = Pin { signing_key: entry.signing_key.clone(), pass: entry.pass() };
            inner.keep.pins.insert(entry.id.clone(), pin);
        }
        inner.keep.left = false;
        inner.keep.leaving.retain(|leaving| leaving.account != account.id || leaving.machine_id != machine_id);
        inner.saved = Some(Saved {
            service: service.to_string(),
            account: account.clone(),
            machine_id: machine_id.clone(),
            signing_key: keys.signing_public_b64(),
            directory,
            // Whoever is there at the first sign-in is no news.
            joined: Vec::new(),
            named: None,
        });
        inner.key = Some(key);
        inner.link = LinkState::Connecting;
        inner.problem = None;
        inner.offered.clear();
        connect.save(&inner);
        connect.save_keep(&inner);
    }
    if by_hand && connect.register_is_true(state, &closed_register(&machine_id)) {
        write_register(state, &closed_register(&machine_id), false);
    }
    tracing::info!(target: TARGET, account = %account.id, "signed in to Kybern Connect");
    connect.with_link(|link| link.refresh());
    connect.bump();
    connect.announce(state);
    connect.wake.notify_one();
    Ok(())
}

// ---- leaving ----

/// Forget the account on this machine: nobody gets in through it, and the tokens it gave are over.
fn forget(state: &AppState, problem: Option<Problem>) {
    let connect = &state.connect;
    let passes: Vec<String> = {
        let mut inner = connect.lock();
        let Some(saved) = inner.saved.take() else { return };
        inner.key = None;
        inner.link = LinkState::Off;
        inner.waiting.clear();
        inner.joining.clear();
        inner.allowed.clear();
        inner.invites.clear();
        inner.offered.clear();
        inner.barred.clear();
        inner.problem = problem;
        inner.keep.left = true;
        let passes: BTreeSet<String> =
            saved.directory.entries.iter().map(Entry::pass).chain(std::mem::take(&mut inner.keep.tokens).into_keys()).collect();
        connect.save(&inner);
        connect.save_keep(&inner);
        passes.into_iter().collect()
    };
    connect.drop_key();
    for pass in passes {
        client_grant::revoke_device_local(state, &pass);
    }
    connect.with_link(|link| link.refresh());
    connect.bump();
    connect.announce(state);
}

/// The service says this machine isn't on the account any more.
fn lost(state: &AppState) {
    if state.connect.lock().saved.is_none() {
        return;
    }
    tracing::warn!(target: TARGET, "this machine was removed from its Kybern Connect account");
    forget(state, Some(problem_for("removed", state.connect.now())));
}

/// `connect.sign_out`. It always works here; the service hears of it as soon as it can be reached.
pub async fn sign_out(state: &AppState) {
    let connect = &state.connect;
    sign_in::cancel(state).await;
    let _one = connect.one.lock().await;
    let Some(signed_in) = connect.signed_in(state) else {
        connect.lock().problem = None;
        connect.announce(state);
        return;
    };
    write_register(state, &closed_register(&signed_in.machine_id), true);
    let leaving =
        Leaving { service: signed_in.service.clone(), account: signed_in.account.clone(), machine_id: signed_in.machine_id.clone() };
    {
        let mut inner = connect.lock();
        inner.keep.leaving.push(leaving.clone());
        inner.leave_again = Some(after(connect.now(), LEAVE_RETRY));
        connect.save_keep(&inner);
    }
    // Here first: the service ends the link of a machine that leaves, which would read as a removal by somebody else.
    forget(state, None);
    let told = connect.api.remove(&signed_in.caller(), "machines", &signed_in.machine_id).await;
    if let Err(error) = told
        && !matches!(error.code.as_str(), "unauthorized" | "not_found")
    {
        tracing::info!(target: TARGET, code = %error.code, "signed out here; the service is told later");
        return;
    }
    let mut inner = connect.lock();
    inner.keep.leaving.retain(|other| *other != leaving);
    connect.save_keep(&inner);
}

/// Before this machine gets another identity: only the one it has now can take it off the account.
pub async fn before_new_identity(state: &AppState) {
    if state.connect.lock().saved.is_some() {
        sign_out(state).await;
    }
}

/// `connect.account.delete`.
async fn delete_account(state: &AppState) -> Result<(), RpcError> {
    let connect = &state.connect;
    let _one = connect.one.lock().await;
    let signed_in = connect.signed_in(state).ok_or_else(signed_out)?;
    connect.api.delete_account(&signed_in.caller()).await.map_err(|error| refusal(problem_for(&error.code, connect.now())))?;
    write_register(state, &closed_register(&signed_in.machine_id), true);
    forget(state, None);
    // The link may have heard of it first, as of a removal.
    connect.lock().problem = None;
    connect.announce(state);
    Ok(())
}

// ---- devices ----

/// `connect.invite`: the link for a QR code. The secret in it is known to this daemon alone.
async fn invite(state: &AppState) -> Result<ConnectInviteResult, RpcError> {
    let connect = &state.connect;
    let signed_in = connect.signed_in(state).filter(|_| usable(state)).ok_or_else(signed_out)?;
    let made = connect.api.invite(&signed_in.caller(), "device").await.map_err(|error| refusal(problem_for(&error.code, connect.now())))?;
    let mut secret = [0u8; 16];
    rand::rng().fill(&mut secret);
    let secret = URL_SAFE_NO_PAD.encode(secret);
    let expires_at = made.expires_at.min(after(connect.now(), INVITE_FOR));
    // Every character makes the code finer and harder to scan, so these are bare fields, and the address names the service.
    let key = URL_SAFE_NO_PAD.encode(B64.decode(signed_in.keys.signing_public_b64()).unwrap_or_default());
    let name = URL_SAFE_NO_PAD.encode(own_name(state).await);
    let url = format!("{}{INVITE_PAGE}#1,{},{secret},{},{key},{name}", signed_in.service, made.invite, signed_in.machine_id);
    {
        let mut inner = connect.lock();
        let now = connect.now();
        inner.invites.retain(|invite| invite.expires_at > now);
        if inner.invites.len() >= MAX_INVITES {
            inner.invites.remove(0);
        }
        inner.invites.push(InviteSecret { hash: Sha256::digest(secret.as_bytes()).into(), expires_at });
    }
    Ok(ConnectInviteResult { url, expires_at })
}

/// `connect.remove`. It can't get in any more from this moment, on any machine, also when the service can't be told.
async fn remove(state: &AppState, params: ConnectRemoveParams) -> Result<(), RpcError> {
    let connect = &state.connect;
    let signed_in = connect.signed_in(state).ok_or_else(signed_out)?;
    if params.kind == ConnectKind::Machine && params.id == signed_in.machine_id {
        sign_out(state).await;
        return Ok(());
    }
    let (kind, list) = match params.kind {
        ConnectKind::Machine => (PeerKind::Machine, "machines"),
        ConnectKind::Device => (PeerKind::Device, "devices"),
    };
    let entry = connect.lock().saved.as_ref().and_then(|saved| saved.directory.entry(kind, &params.id).cloned());
    let Some(entry) = entry else {
        return Err(refusal(simple(ProblemKind::NotFound, "That's no longer on your account", "There is nothing left to remove.")));
    };
    let pass = entry.pass();
    {
        let mut inner = connect.lock();
        insert_bounded(&mut inner.keep.removed, &pass);
        // The machine may come back with a new key: a person said so.
        inner.keep.pins.remove(&entry.id);
        connect.save_keep(&inner);
    }
    connect.seen(&pass);
    write_register(state, &removed_register(&pass), true);
    if kind == PeerKind::Machine && active(&state.network).is_some_and(|membership| membership.is_member(&entry.id)) {
        write_register(state, &closed_register(&entry.id), true);
    }
    client_grant::revoke_device_everywhere(state, &pass).await;
    match connect.api.remove(&signed_in.caller(), list, &entry.id).await {
        Ok(()) => {}
        Err(error) if error.code == "not_found" => {}
        Err(error) => return Err(refusal(problem_for(&error.code, connect.now()))),
    }
    {
        let mut inner = connect.lock();
        if let Some(saved) = inner.saved.as_mut() {
            saved.directory.entries.retain(|listed| listed.pass() != pass);
        }
        connect.save(&inner);
    }
    connect.bump();
    connect.announce(state);
    Ok(())
}

/// `connect.decide`.
async fn decide(state: &AppState, params: ConnectDecideParams) -> Result<(), RpcError> {
    let connect = &state.connect;
    let gone = || {
        let hint = "Open Kybern on it to ask again.";
        refusal(simple(ProblemKind::NotFound, "Nobody waits with this code any more", hint))
    };
    let meant = |id: &str, code: &str| id == params.device_id && params.code.as_ref().is_none_or(|compared| compared == code);
    let joining = connect.lock().joining.iter().find(|asking| meant(&asking.id, &asking.code)).cloned();
    if let Some(asking) = joining {
        return decide_joining(state, asking, params.allow).await.map_err(|error| match error.code.as_str() {
            "not_found" => gone(),
            code => refusal(problem_for(code, connect.now())),
        });
    }
    let (peer, pass) = {
        let mut inner = connect.lock();
        // Everything on an account has an id of its own.
        // With the code the person compared: the service can put another device in its place at that very moment.
        let asked = inner.waiting.iter().find(|(peer, waiting)| meant(&peer.id, &waiting.code));
        let peer = asked.map(|(peer, _)| peer.clone()).ok_or_else(gone)?;
        let pass = inner.waiting.remove(&peer).ok_or_else(gone)?.pass;
        if !params.allow {
            inner.denied.insert(pass.clone(), after(connect.now(), WAITING_FOR));
        }
        (peer, pass)
    };
    if params.allow {
        connect.approve(state, &pass);
        vouch(state, peer, pass);
    }
    connect.bump();
    connect.announce(state);
    Ok(())
}

/// A computer waits to be added to the account. The service does it; this one only remembers whom it said yes to.
async fn decide_joining(state: &AppState, asking: Asking, allow: bool) -> Result<(), ConnectError> {
    let connect = &state.connect;
    let signed_in = connect.signed_in(state).ok_or_else(|| ConnectError::new("not_found"))?;
    let (id, code) = (asking.id.clone(), asking.code.clone());
    let same = |other: &Asking| other.id == id && other.code == code;
    if allow {
        // Before the call: the computer may be on the account before the call is answered.
        let until = after(connect.now(), WAITING_FOR);
        connect.lock().allowed.push(Allowed { asking, until });
    }
    let decided = connect.api.decide(&signed_in.caller(), &id, &code, allow).await;
    {
        let mut inner = connect.lock();
        let gone = decided.as_ref().is_err_and(|error| error.code == "not_found");
        if decided.is_ok() || gone {
            inner.joining.retain(|other| !same(other));
        }
        if decided.is_err() {
            inner.allowed.retain(|allowed| !same(&allowed.asking));
        }
    }
    connect.announce(state);
    decided
}

/// Somebody here allowed an entry that came by link with nobody to allow it. Told once, the others needn't ask again. If that
/// fails they do.
fn vouch(state: &AppState, peer: PeerId, pass: String) {
    let connect = &state.connect;
    let Some(signed_in) = connect.signed_in(state) else { return };
    let worth = connect.lock().saved.as_ref().is_some_and(|saved| {
        let mine = saved.directory.machine(&saved.machine_id).is_some_and(|own| !own.unconfirmed);
        mine && saved.directory.entry(peer.kind, &peer.id).is_some_and(|entry| entry.unconfirmed && entry.pass() == pass)
    });
    if !worth {
        return;
    }
    let state = state.clone();
    tokio::spawn(async move {
        let list = if peer.kind == PeerKind::Machine { "machines" } else { "devices" };
        if let Err(error) = state.connect.api.confirm(&signed_in.caller(), list, &peer.id).await {
            tracing::info!(target: TARGET, code = %error.code, "could not tell the service who was allowed here");
        }
    });
}

/// `connect.set`.
fn set(state: &AppState, params: ConnectSetParams) -> Result<(), RpcError> {
    let connect = &state.connect;
    let before = state.settings.get().connect;
    let mut next = before.clone();
    next.allowed = params.allowed.unwrap_or(before.allowed);
    next.require_approval = params.require_approval.unwrap_or(before.require_approval);
    save_settings(state, &next)?;
    if let Some(on) = params.require_approval {
        write_register(state, APPROVAL_REGISTER, on);
        follow_register(state);
    }
    if params.try_again {
        connect.lock().problem = None;
    }
    if params.try_again || next.allowed != before.allowed {
        connect.with_link(|link| link.refresh());
    }
    if !params.seen.is_empty() {
        let mut inner = connect.lock();
        if let Some(saved) = inner.saved.as_mut() {
            saved.joined.retain(|new| !params.seen.contains(&new.joined.id));
        }
        connect.save(&inner);
    }
    connect.bump();
    connect.announce(state);
    connect.wake.notify_one();
    Ok(())
}

fn save_settings(state: &AppState, next: &ConnectSettings) -> Result<(), RpcError> {
    let saved = state.settings.update(|settings| {
        (settings.connect != *next).then(|| {
            let mut settings = settings.clone();
            settings.connect = next.clone();
            (settings, ())
        })
    });
    saved.map(|_| ()).map_err(|error| {
        let mut problem = simple(ProblemKind::Internal, "Kybern couldn't save this setting", "Try again. Nothing changed.");
        problem.detail = Some(format!("{error:#}"));
        refusal(problem)
    })
}

/// The approval switch is one for all members. Where two machines meet that said different things, the stricter one counts
/// at first; from then on, whoever changes it last.
fn follow_register(state: &AppState) {
    let connect = &state.connect;
    let Some(membership) = active(&state.network) else {
        let mut inner = connect.lock();
        if inner.keep.approval_seen.take().is_some() {
            connect.save_keep(&inner);
        }
        return;
    };
    let here = state.settings.get().connect;
    let held = membership.projection().register(APPROVAL_REGISTER).cloned();
    let seen = connect.lock().keep.approval_seen.clone();
    if held.as_ref().map(|held| &held.op_id) == seen.as_ref() && held.is_some() {
        return;
    }
    let on = held.as_ref().is_some_and(|held| held.value == json!(true));
    if seen.is_none() && here.require_approval && !on {
        write_register(state, APPROVAL_REGISTER, true);
    } else if held.is_some()
        && here.require_approval != on
        && save_settings(state, &ConnectSettings { require_approval: on, ..here }).is_err()
    {
        return;
    }
    let now = membership.projection().register(APPROVAL_REGISTER).map(|register| register.op_id.clone());
    let mut inner = connect.lock();
    inner.keep.approval_seen = now;
    connect.save_keep(&inner);
}

// ---- offers between members ----

fn offer_context(from: &str, to: &str) -> Vec<u8> {
    format!("kybern-connect-offer-v1\0{from}\0{to}").into_bytes()
}

/// Offer the account to every connected member that isn't on it.
pub async fn offer_to_members(state: &AppState) {
    let connect = &state.connect;
    let Ok(_offering) = connect.offering.try_lock() else { return };
    let Some(membership) = active(&state.network).filter(|_| usable(state)) else { return };
    for link in state.network.peers.links() {
        let Some(signed_in) = connect.signed_in(state) else { return };
        let id = link.machine_id.clone();
        let projection = membership.projection();
        let Some(member) = projection.entry(&id).filter(|member| member.removed.is_none() && !member.paused) else { continue };
        let presence = state.network.peers.status(&id).presence;
        if !presence.is_some_and(|presence| presence.features.iter().any(|feature| feature == features::CONNECT_V1))
            || projection.register(&closed_register(&id)).is_some_and(|closed| closed.value == json!(true))
        {
            continue;
        }
        let due = {
            let inner = connect.lock();
            let listed = inner
                .saved
                .as_ref()
                .is_some_and(|saved| saved.directory.machine(&id).is_some() || saved.directory.unreadable.contains(&id));
            !listed && inner.offered.get(&id).is_none_or(|again| *again <= connect.now())
        };
        let Some(sealing_key) = B64.decode(&member.descriptor.sealing_key).ok().and_then(|key| <[u8; 32]>::try_from(key).ok()) else {
            continue;
        };
        if !due {
            continue;
        }
        connect.lock().expected.insert(id.clone());
        let outcome = offer(connect, &signed_in, &link, &sealing_key).await;
        let again = match outcome {
            Some(ConnectOfferOutcome::Joined | ConnectOfferOutcome::SignedIn) => OFFER_RETRY,
            Some(ConnectOfferOutcome::Left | ConnectOfferOutcome::NotAllowed) => OFFER_AGAIN,
            Some(ConnectOfferOutcome::Failed) | None => OFFER_RETRY,
        };
        tracing::info!(target: TARGET, machine = %id, ?outcome, "offered the account to a member");
        let mut inner = connect.lock();
        if outcome != Some(ConnectOfferOutcome::Joined) {
            inner.expected.remove(&id);
        }
        inner.offered.insert(id, after(connect.now(), again));
    }
}

async fn offer(connect: &Connect, from: &SignedIn, link: &PeerLink, sealing_key: &[u8; 32]) -> Option<ConnectOfferOutcome> {
    let made = connect.api.invite(&from.caller(), "machine").await.ok()?;
    let plain = json!({ "invite": made.invite, "service": from.service }).to_string();
    let sealed = crate::secret_store::seal(sealing_key, &offer_context(&from.machine_id, &link.machine_id), plain.as_bytes()).ok()?;
    let params = PeerConnectOfferParams { sealed: B64.encode(sealed) };
    match link.call::<PeerConnectOffer>(params).await {
        Ok(answer) => Some(answer.outcome),
        Err(error) => {
            tracing::debug!(target: TARGET, machine = %link.machine_id, error = %error.message, "an offer wasn't answered");
            None
        }
    }
}

/// `peer.connect.offer`: a member offers its account. The member could already mint tokens for this machine, so joining its
/// account lets nobody in that it couldn't let in before; a paused one gets nowhere with either.
pub async fn take_offer(state: &AppState, from: &str, params: PeerConnectOfferParams) -> Result<PeerConnectOfferResult, RpcError> {
    #[derive(Deserialize)]
    struct Offer {
        invite: String,
        service: String,
    }
    let connect = &state.connect;
    let answer = |outcome| Ok(PeerConnectOfferResult { outcome });
    let membership = active(&state.network).ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
    if membership.projection().entry(from).is_none_or(|entry| entry.removed.is_some() || entry.paused) {
        return Err(RpcError::forbidden("machine:peer"));
    }
    if !usable(state) {
        return answer(ConnectOfferOutcome::NotAllowed);
    }
    let _one = connect.one.lock().await;
    {
        let inner = connect.lock();
        if inner.saved.is_some() || inner.sign_in.is_some() {
            return answer(ConnectOfferOutcome::SignedIn);
        }
        if inner.keep.left {
            return answer(ConnectOfferOutcome::Left);
        }
    }
    let (machine_id, keys) = (membership.machine_id(), membership.keys());
    let bad = || RpcError::invalid_params("the offer can't be opened");
    let sealed = B64.decode(&params.sealed).map_err(|_| bad())?;
    let plain = crate::secret_store::open(&keys, &offer_context(from, &machine_id), &sealed).map_err(|_| bad())?;
    let offer: Offer = serde_json::from_slice(&plain).map_err(|_| bad())?;
    let local = connect.fixed_service.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_some();
    let service = super::api::base(&offer.service, local).filter(|_| offer.invite.len() <= 2048).ok_or_else(bad)?;
    let mut key = [0u8; 32];
    rand::rng().fill(&mut key);
    let join = Join::machine(&keys, &machine_id, &own_name(state).await, &public_key(&key));
    let joined = match connect.api.redeem(&service, &offer.invite, &join).await {
        Ok(joined) => complete(state, &service, key, joined, false).await,
        Err(error) => Err(error),
    };
    let Err(error) = joined else {
        tracing::info!(target: TARGET, machine = from, "signed in with the account of another machine");
        return answer(ConnectOfferOutcome::Joined);
    };
    tracing::info!(target: TARGET, machine = from, code = %error.code, "could not take the account another machine offered");
    if matches!(error.code.as_str(), "too_many_machines" | "id_taken") {
        // Only a person can do something about these, and nothing else would tell them.
        connect.lock().problem = Some(problem_for(&error.code, connect.now()));
        connect.announce(state);
    }
    answer(ConnectOfferOutcome::Failed)
}

// ---- the worker ----

/// Keep up with the network, with time, and with what the service wasn't told yet.
pub async fn run(state: AppState) {
    if state.box_home.is_some() {
        return;
    }
    let mut network = state.network.subscribe_changes();
    let link = super::start(state.clone(), Arc::new(state.clone()));
    state.connect.attach_link(&link);
    loop {
        let wait = tick(&state).await;
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = network.recv() => while network.try_recv().is_ok() {},
            _ = state.connect.wake.notified() => {}
            _ = tokio::time::sleep(wait) => {}
        }
    }
    state.network.connect.clear();
}

/// One look at everything, and how long until the next is due at the latest.
pub async fn tick(state: &AppState) -> Duration {
    let connect = &state.connect;
    follow_register(state);
    let now = connect.now();
    let (mut next, unheard) = {
        let mut inner = connect.lock();
        let inner = &mut *inner;
        let mut next = after(now, DAY);
        inner.waiting.retain(|_, waiting| waiting.open > 0 || after(waiting.asked_at, WAITING_FOR) > now);
        inner.denied.retain(|_, until| *until > now);
        inner.invites.retain(|invite| invite.expires_at > now);
        inner.joining.retain(|asking| asking.expires_at > now);
        for asking in &inner.joining {
            next = next.min(asking.expires_at);
        }
        let mut released = false;
        for new in inner.saved.iter_mut().flat_map(|saved| &mut saved.joined) {
            match new.held_until {
                Some(until) if until <= now => {
                    new.held_until = None;
                    released = true;
                }
                Some(until) => next = next.min(until),
                None => {}
            }
        }
        if released {
            connect.save(inner);
        }
        for waiting in inner.waiting.values().filter(|waiting| waiting.open == 0) {
            next = next.min(after(waiting.asked_at, WAITING_FOR));
        }
        let listed: BTreeSet<&String> = inner.saved.iter().flat_map(|saved| saved.directory.machines()).collect();
        inner.expected.retain(|id| !listed.contains(id));
        (next, (inner.keep.approved.clone(), inner.keep.revoked.clone(), inner.keep.removed.clone()))
    };
    // What was decided here before this machine had a network, or while it couldn't write to it.
    let entries: Vec<Entry> = connect.lock().saved.iter().flat_map(|saved| saved.directory.entries.clone()).collect();
    let (approved, revoked, removed) = unheard;
    for pass in entries.iter().map(Entry::pass) {
        if revoked.contains(&pass) {
            write_register(state, &crate::network::ops::revoked_device_register(&pass), true);
        } else if approved.contains(&pass) {
            write_register(state, &approved_register(&pass), true);
        }
        if removed.contains(&pass) {
            write_register(state, &removed_register(&pass), true);
        }
    }
    // What a person removed on another member is no news here either.
    let told: Vec<String> = connect.lock().saved.iter().flat_map(|saved| saved.joined.iter().map(|new| new.pass.clone())).collect();
    for pass in told.iter().filter(|pass| connect.register_is_true(state, &removed_register(pass))) {
        connect.seen(pass);
    }
    // Whoever another member removed, and a machine that left the network in between, loses its channel now.
    let me = connect.lock().saved.as_ref().map(|saved| saved.machine_id.clone());
    let barred: BTreeSet<PeerId> = entries
        .iter()
        .filter(|entry| Some(&entry.id) != me.as_ref() && connect.standing(state, &entry.peer()).is_none())
        .map(Entry::peer)
        .collect();
    let newly: Vec<PeerId> = barred.difference(&connect.lock().barred).cloned().collect();
    connect.lock().barred = barred;
    for peer in newly {
        connect.with_link(|link| link.end_peer(&peer));
    }
    connect.bump();
    connect.announce(state);
    if usable(state) {
        if let Some(again) = leave_for_good(state).await {
            next = next.min(again);
        }
        keep_name(state).await;
        if let Some(again) = connect.lock().offered.values().filter(|again| **again > now).min() {
            next = next.min(*again);
        }
        let state = state.clone();
        tokio::spawn(async move { offer_to_members(&state).await });
    }
    (next - connect.now()).to_std().unwrap_or_default().max(Duration::from_secs(1))
}

/// Tell the service about sign-outs it couldn't be told about then. Returns when to try again.
async fn leave_for_good(state: &AppState) -> Option<DateTime<Utc>> {
    let connect = &state.connect;
    let leaving = connect.lock().keep.leaving.clone();
    if leaving.is_empty() {
        return None;
    }
    if let Some(again) = connect.lock().leave_again.filter(|again| *again > connect.now()) {
        return Some(again);
    }
    let membership = state.network.membership()?;
    let (machine_id, keys) = (membership.machine_id(), membership.keys());
    for one in leaving {
        // Only the identity that signed in can sign out.
        let done = one.machine_id != machine_id || {
            let caller = Caller { base: &one.service, account: &one.account, machine_id: &one.machine_id, keys: &keys };
            match connect.api.remove(&caller, "machines", &one.machine_id).await {
                Ok(()) => true,
                Err(error) => matches!(error.code.as_str(), "unauthorized" | "not_found"),
            }
        };
        if done {
            let mut inner = connect.lock();
            inner.keep.leaving.retain(|other| *other != one);
            connect.save_keep(&inner);
        }
    }
    let mut inner = connect.lock();
    inner.leave_again = (!inner.keep.leaving.is_empty()).then(|| after(connect.now(), LEAVE_RETRY));
    inner.leave_again
}

/// Call this machine on the account what it is called here.
async fn keep_name(state: &AppState) {
    let connect = &state.connect;
    let Some(signed_in) = connect.signed_in(state) else { return };
    let name = own_name(state).await;
    let known = {
        let inner = connect.lock();
        let saved = inner.saved.as_ref();
        saved.is_none_or(|saved| {
            saved.named.as_ref() == Some(&name) || saved.directory.machine(&saved.machine_id).is_some_and(|own| own.name == name)
        })
    };
    if known || connect.api.rename(&signed_in.caller(), &name).await.is_err() {
        return;
    }
    let mut inner = connect.lock();
    if let Some(saved) = inner.saved.as_mut() {
        saved.named = Some(name);
    }
    connect.save(&inner);
}

// ---- the seam to the channel ----

/// One open request that waits for a person. While there is one, its code stays as it is.
struct OpenWait<'a> {
    connect: &'a Connect,
    peer: &'a PeerId,
}

impl<'a> OpenWait<'a> {
    fn new(connect: &'a Connect, peer: &'a PeerId) -> Self {
        if let Some(waiting) = connect.lock().waiting.get_mut(peer) {
            waiting.open += 1;
        }
        Self { connect, peer }
    }
}

impl Drop for OpenWait<'_> {
    fn drop(&mut self) {
        if let Some(waiting) = self.connect.lock().waiting.get_mut(self.peer) {
            waiting.open = waiting.open.saturating_sub(1);
        }
        self.connect.wake.notify_one();
    }
}

impl AppState {
    fn connect_machine_id(&self) -> String {
        self.network.machine_id().unwrap_or_else(|| self.environment_id.clone())
    }

    /// What a failed ticket says about the account.
    fn ticket_failed(&self, error: ConnectError) -> ConnectError {
        match error.code.as_str() {
            "unauthorized" => lost(self),
            // One call that failed while the link holds says nothing about the connection.
            "offline" | "unavailable" | "clock" if self.connect.lock().link == LinkState::Online => {}
            "offline" | "unavailable" | "clock" | "person_limit" | "service_limit" | "relay_off" => {
                self.connect.lock().problem = Some(problem_for(&error.code, self.connect.now()));
                self.connect.announce(self);
            }
            _ => {}
        }
        error
    }
}

#[async_trait::async_trait]
impl Accounts for AppState {
    fn own_key(&self) -> Option<[u8; 32]> {
        usable(self).then(|| self.connect.lock().key).flatten()
    }

    fn machine_id(&self) -> String {
        self.connect_machine_id()
    }

    async fn link_ticket(&self) -> Result<Ticket, ConnectError> {
        let signed_in = self.connect.signed_in(self).ok_or_else(|| ConnectError::new("signed_out"))?;
        let ticket = self.connect.api.ticket(&signed_in.caller(), None).await.map_err(|error| self.ticket_failed(error))?;
        if let Some(directory) = &ticket.directory {
            apply(self, directory).await;
        }
        Ok(ticket)
    }

    async fn host_ticket(&self, machine_id: &str) -> Result<Ticket, ConnectError> {
        self.host_key(machine_id)?;
        let signed_in = self.connect.signed_in(self).ok_or_else(|| ConnectError::new("signed_out"))?;
        self.connect.api.ticket(&signed_in.caller(), Some(machine_id)).await.map_err(|error| self.ticket_failed(error))
    }

    async fn directory(&self, directory: Value) {
        apply(self, &directory).await;
    }

    fn peer_key(&self, peer: &PeerId) -> Option<[u8; 32]> {
        self.connect.standing(self, peer)?.connect_key()
    }

    fn host_key(&self, machine_id: &str) -> Result<HostKey, ConnectError> {
        let listed = {
            let inner = self.connect.lock();
            inner.saved.as_ref().and_then(|saved| saved.directory.machine(machine_id).cloned())
        };
        let listed = listed.ok_or_else(|| ConnectError::new("not_found"))?;
        // Looked at again: the network may have learned the machine's key after the list came.
        if listed.key_changed || self.connect.known_key(self, machine_id).is_some_and(|known| known != listed.signing_key) {
            return Err(ConnectError::new("key_changed"));
        }
        let peer = PeerId { kind: PeerKind::Machine, id: machine_id.to_string() };
        let entry = self.connect.standing(self, &peer).ok_or_else(|| ConnectError::new("not_found"))?;
        entry.connect_key().map(|connect_key| HostKey { connect_key }).ok_or_else(|| ConnectError::new("not_found"))
    }

    async fn admit(&self, peer: &PeerId, label: &str, invite: Option<&str>) -> Admission {
        match self.connect.verdict(self, peer, invite) {
            Verdict::Allow(entry) => {
                let admission = self.connect.give_token(self, &entry, label);
                self.connect.announce(self);
                admission
            }
            Verdict::Wait(entry) => self.connect.ask(self, &entry, label),
            Verdict::Refuse => Admission::Refused,
        }
    }

    async fn wait_admission(&self, peer: &PeerId) -> Admission {
        let connect = &self.connect;
        let mut decided = connect.decided.subscribe();
        let label = connect.lock().waiting.get(peer).map(|waiting| waiting.label.clone());
        let _open = OpenWait::new(connect, peer);
        loop {
            match connect.verdict(self, peer, None) {
                Verdict::Allow(entry) => return connect.give_token(self, &entry, label.as_deref().unwrap_or_default()),
                Verdict::Refuse => return Admission::Refused,
                // Nobody was asked, or the question ran out: the device starts again.
                Verdict::Wait(_) if !connect.lock().waiting.contains_key(peer) => return Admission::Refused,
                Verdict::Wait(_) => {}
            }
            if decided.changed().await.is_err() {
                return Admission::Refused;
            }
        }
    }

    fn link_state(&self, state: LinkState) {
        let problem = match state {
            LinkState::Stopped { code: 4003 } => return lost(self),
            LinkState::Stopped { code: 4004 } => Some("person_limit"),
            LinkState::Stopped { code: 4005 } => Some("service_limit"),
            LinkState::Stopped { code: 4006 } => Some("relay_off"),
            _ => None,
        };
        {
            let mut inner = self.connect.lock();
            if inner.saved.is_none() {
                return;
            }
            inner.link = state;
            match problem {
                Some(code) => inner.problem = Some(problem_for(code, self.connect.now())),
                None if state == LinkState::Online => inner.problem = None,
                None => {}
            }
        }
        self.connect.announce(self);
    }
}

// ---- the methods ----

pub fn is_method(method: &str) -> bool {
    method.starts_with("connect.")
}

pub async fn answer(state: &AppState, method: &str, params: Value) -> Result<Value, RpcError> {
    use crate::rpc::{ok, parse};
    match method {
        ConnectStatusMethod::NAME => {
            look_again(state);
            ok(status(state))
        }
        ConnectSignInStart::NAME => ok(sign_in::start(state, parse(params)?).await?),
        ConnectSignInAnswer::NAME => {
            sign_in::answer(state, parse(params)?).await?;
            ok(Empty {})
        }
        ConnectSignInCancel::NAME => {
            sign_in::cancel(state).await;
            ok(Empty {})
        }
        ConnectSignOut::NAME => {
            sign_out(state).await;
            ok(Empty {})
        }
        ConnectInvite::NAME => ok(invite(state).await?),
        ConnectRemove::NAME => {
            remove(state, parse(params)?).await?;
            ok(Empty {})
        }
        ConnectDecide::NAME => {
            decide(state, parse(params)?).await?;
            ok(Empty {})
        }
        ConnectSet::NAME => {
            let params: ConnectSetParams = parse(params)?;
            if params.allowed == Some(false) {
                sign_in::cancel(state).await;
            }
            set(state, params)?;
            ok(Empty {})
        }
        ConnectAccountDelete::NAME => {
            delete_account(state).await?;
            ok(Empty {})
        }
        _ => Err(RpcError::method_not_found(method)),
    }
}

#[cfg(test)]
impl Connect {
    /// Use a test's own service.
    pub fn use_service(&self, address: &str) {
        *self.fixed_service.lock().unwrap() = super::api::base(address, true);
    }

    /// Put this daemon's clock ahead.
    pub fn advance(&self, by: Duration) {
        self.ahead.fetch_add(by.as_secs() as i64, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn is_signed_in(&self) -> bool {
        let inner = self.lock();
        inner.saved.is_some() && inner.key.is_some()
    }

    pub fn open_waits(&self) -> usize {
        self.lock().waiting.values().map(|waiting| waiting.open).sum()
    }
}
