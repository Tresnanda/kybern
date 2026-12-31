//! Connecting a sandbox service with an API key (`browser` gets one without pasting): `sandboxes.services.list`,
//! `.connect` and `.disconnect`, and [`open`], through which the rest of the daemon reaches a connected one.
//!
//! The key is in the secret store under [`secret_name`] and nowhere else. It goes to the person's other machines the way
//! `secrets.push` sends every key, sealed for each, so a machine can have a key without having checked it yet.

use std::path::Path;
use std::sync::Arc;

use chrono::Utc;
use futures::future::join_all;
use kybern_protocol::{
    ProblemKind, RpcError, SandboxAccount, SandboxServiceConnectParams, SandboxServiceConnectResult, SandboxServiceDisconnectParams,
    SandboxServiceDisconnectResult, SandboxServiceInfo, SandboxServicesListParams, SandboxServicesListResult, SecretsPushMachine,
    SecretsPushParams, ThreadId, codes,
};
use kybern_store::{SandboxServiceRow, Store};
use serde_json::json;

use super::http::ApiKey;
use super::known::KnownBoxes;
use crate::sandbox::service::{Account, SandboxService, SandboxServiceKind, ServiceError, ServiceErrorKind};
use crate::sandbox::sign_in::at_service;
use crate::sandbox::{left, shared};
use crate::secret_store::{SecretSource, SecretStore, store_of};
use crate::state::AppState;

/// In a service's data: the user connected it on this machine, for all of theirs.
pub const SHARED: &str = "for_every_machine";

/// Where the API key of `service` is in the secret store.
pub fn secret_name(service: &str) -> String {
    format!("sandbox.service.{service}")
}

/// The connected account at `service`, for a daemon with its data in `root`. Its boxes can only be changed when this machine's store has them.
pub fn open(store: &Store, root: &Path, service: &str) -> Result<Arc<dyn SandboxService>, ServiceError> {
    let kind = super::kinds().into_iter().find(|kind| kind.id() == service);
    let kind = kind.ok_or_else(|| ServiceError::new(ServiceErrorKind::Unsupported, format!("Kybern has no service {service}.")))?;
    open_kind(store, root, kind.as_ref())
}

pub(super) fn open_kind(store: &Store, root: &Path, kind: &dyn SandboxServiceKind) -> Result<Arc<dyn SandboxService>, ServiceError> {
    let key = SecretStore::open(store.clone(), &root.join(crate::network::keys::NETWORK_DIR))
        .and_then(|secrets| secrets.get(&secret_name(kind.id())))
        .map_err(|error| ServiceError::new(ServiceErrorKind::Other, format!("{error:#}")))?
        .ok_or_else(|| ServiceError::new(ServiceErrorKind::NotConnected, format!("There is no API key for {}.", kind.name())))?;
    Ok(Arc::new(KnownBoxes::new(kind.connect(key.expose()), store.clone())))
}

pub(super) fn secrets(state: &AppState) -> Result<SecretStore, RpcError> {
    store_of(state).map_err(|error| RpcError::new(codes::NOT_AVAILABLE, format!("This machine's secret store is not available: {error:#}")))
}

fn kind_of<'a>(kinds: &'a [Box<dyn SandboxServiceKind>], service: &str) -> Result<&'a dyn SandboxServiceKind, RpcError> {
    let known = kinds.iter().find(|kind| kind.id() == service);
    known.map(|kind| kind.as_ref()).ok_or_else(|| RpcError::not_found("sandbox service"))
}

fn refused(service: &str, error: &ServiceError) -> RpcError {
    let problem = error.problem_of_pasted_key(service);
    let code = match problem.kind {
        ProblemKind::SignedOut | ProblemKind::InvalidInput => codes::INVALID_PARAMS,
        _ => codes::NOT_AVAILABLE,
    };
    RpcError::new(code, problem.title.clone().unwrap_or_else(|| error.message.clone())).with_problem(&problem)
}

/// The threads with a sandbox at `service`, and how many stand ready there, on all of the user's machines.
fn at(state: &AppState, service: &str) -> Result<(Vec<ThreadId>, u32), RpcError> {
    let (mut threads, prepared) = shared::heard::at_service(&state.store, service);
    threads.extend(threads_at(state, service)?);
    Ok((threads, prepared + prepared_at(state, service)?))
}

fn threads_at(state: &AppState, service: &str) -> Result<Vec<ThreadId>, RpcError> {
    let boxes = state.store.sandbox_boxes().map_err(RpcError::internal)?;
    let mut threads = Vec::new();
    for row in boxes.iter().filter(|row| row.service == service) {
        threads.extend(state.store.sandbox_box_threads(row.id).map_err(RpcError::internal)?.iter().map(|place| place.thread_id));
    }
    Ok(threads)
}

fn prepared_at(state: &AppState, service: &str) -> Result<u32, RpcError> {
    let prepared = state.store.sandbox_prepared(None).map_err(RpcError::internal)?;
    let ahead = super::super::ahead::unused_at(&state.store, service).map_err(RpcError::internal)?;
    Ok(prepared.iter().filter(|row| row.service == service).count() as u32 + ahead)
}

fn describe(state: &AppState, kind: &dyn SandboxServiceKind) -> Result<SandboxServiceInfo, RpcError> {
    let connected = state.sandboxes.is_connected(kind.id());
    let service = state.sandboxes.service(kind.id()).ok().filter(|_| connected);
    let row = state.store.sandbox_service(kind.id()).map_err(RpcError::internal)?.filter(|_| connected);
    let (threads, prepared) = at(state, kind.id())?;
    Ok(SandboxServiceInfo {
        id: kind.id().into(),
        name: kind.name().into(),
        connected,
        connects_in_browser: kind.browser_connect().is_some(),
        account: row.as_ref().and_then(|row| serde_json::from_value(row.account.clone()?).ok()),
        problem: match row.as_ref().and_then(|row| row.problem.clone()) {
            Some(problem) => Some(problem),
            // Boxes nobody can reach with the key that is here now cost money all the same.
            None => left::left_behind(state, kind.id(), connected).map_err(RpcError::internal)?,
        },
        checked_at: row.and_then(|row| row.checked_at),
        threads,
        prepared,
        sign_ins_bring_others: service.as_ref().is_some_and(|service| service.capabilities().sign_ins_bring_others),
        systems: service.as_ref().map(|service| service.capabilities().systems.to_vec()).unwrap_or_default(),
        start: service.and_then(|service| at_service::start(state, service.as_ref())),
    })
}

/// Ask the service about the key this machine has, and keep what it says. The last known account stays through a
/// failure.
async fn check(state: &AppState, kind: &dyn SandboxServiceKind) -> Result<(), RpcError> {
    let before = secrets(state)?.get(&secret_name(kind.id())).map_err(RpcError::internal)?;
    let Some(key) = before else { return Ok(()) };
    let service = kind.connect(key.expose());
    let answer = service.check_account().await;
    let now = Utc::now();
    // It was disconnected or replaced meanwhile: this answer is about another key.
    let after = secrets(state)?.get(&secret_name(kind.id())).map_err(RpcError::internal)?;
    if after.is_none_or(|after| after.expose() != key.expose()) {
        return Ok(());
    }
    let row = state.store.sandbox_service(kind.id()).map_err(RpcError::internal)?;
    let mut row = row.unwrap_or_else(|| new_row(kind.id()));
    row.checked_at = Some(now);
    match answer {
        Ok(account) => {
            row.account = Some(account_json(account));
            row.problem = None;
        }
        Err(error) => row.problem = Some(error.problem(kind.name())),
    }
    state.store.sandbox_service_put(&row).map_err(RpcError::internal)?;
    if row.problem.is_none() {
        at_service::refresh(state, service.as_ref()).await;
    }
    Ok(())
}

/// A key for a service arrived from another machine (`peer.secrets.put`): it counts from now on, boxes that waited for
/// it carry on, and whose account it is becomes known without anyone opening a page.
pub fn arrived(state: &AppState, name: &str) {
    let Some(kind) = kinds_here(state).into_iter().find(|kind| secret_name(kind.id()) == name) else { return };
    state.sandboxes.look_again();
    check_in_background(state, kind);
}

/// Once, when the daemon starts: check the account of every service whose key is here but was never checked on this
/// machine (a key that came from another machine), and ask the others again which agent sign-ins they have, so that an
/// answer an earlier version kept wrongly doesn't last.
pub fn check_at_start(state: &AppState) {
    for kind in kinds_here(state) {
        if !state.sandboxes.is_connected(kind.id()) {
            continue;
        }
        let unchecked = state.store.sandbox_service(kind.id()).ok().flatten().is_none_or(|row| row.checked_at.is_none());
        if unchecked {
            check_in_background(state, kind);
        } else if let Ok(service) = state.sandboxes.service(kind.id()) {
            let state = state.clone();
            tokio::spawn(async move { at_service::refresh(&state, service.as_ref()).await });
        }
    }
}

/// [`check`] once, without making anyone wait. A key that arrives during the check is checked once more after it;
/// nothing is tried again on its own, so a service that is down isn't asked over and over.
fn check_in_background(state: &AppState, kind: Box<dyn SandboxServiceKind>) {
    if !state.sandboxes.start_check(kind.id()) {
        return;
    }
    let state = state.clone();
    tokio::spawn(async move {
        loop {
            if let Err(error) = check(&state, kind.as_ref()).await {
                tracing::info!(target: "kybern::sandbox", service = kind.id(), error = %error.message, "could not check a sandbox service's key");
            }
            if !state.sandboxes.check_again(kind.id()) {
                break;
            }
        }
    });
}

/// The services this daemon knows: in tests, the fakes it was given.
fn kinds_here(state: &AppState) -> Vec<Box<dyn SandboxServiceKind>> {
    #[cfg(test)]
    if let Some(kinds) = state.sandboxes.test_kinds() {
        return kinds;
    }
    let _ = state;
    super::kinds()
}

pub fn new_row(service: &str) -> SandboxServiceRow {
    SandboxServiceRow { service: service.into(), account: None, problem: None, connected_at: Utc::now(), checked_at: None, data: json!({}) }
}

fn account_json(account: Account) -> serde_json::Value {
    json!(SandboxAccount { label: account.label, plan: account.plan })
}

pub async fn list(state: &AppState, params: SandboxServicesListParams) -> Result<SandboxServicesListResult, RpcError> {
    list_of(state, &super::kinds(), params).await
}

pub(super) async fn list_of(
    state: &AppState,
    kinds: &[Box<dyn SandboxServiceKind>],
    params: SandboxServicesListParams,
) -> Result<SandboxServicesListResult, RpcError> {
    if params.check {
        for checked in join_all(kinds.iter().map(|kind| check(state, kind.as_ref()))).await {
            checked?;
        }
    }
    let services = kinds.iter().map(|kind| describe(state, kind.as_ref())).collect::<Result<_, _>>()?;
    Ok(SandboxServicesListResult { services })
}

pub async fn connect(state: &AppState, params: SandboxServiceConnectParams) -> Result<SandboxServiceConnectResult, RpcError> {
    connect_of(state, &super::kinds(), params).await
}

pub(super) async fn connect_of(
    state: &AppState,
    kinds: &[Box<dyn SandboxServiceKind>],
    params: SandboxServiceConnectParams,
) -> Result<SandboxServiceConnectResult, RpcError> {
    let kind = kind_of(kinds, &params.service)?;
    let key = ApiKey::new(&params.api_key);
    let account = kind.connect(key.expose()).check_account().await.map_err(|error| refused(kind.name(), &error))?;
    // The person pasted a key instead of approving in the browser: nothing may put another one over it later.
    state.sandbox_connects.replaced(state, kind.id()).await;
    let service = keep(state, kind, key.expose(), account)?;
    let service = with_sign_ins(state, kind, service).await;
    shared::note_connected(state, kind.id()).await;
    Ok(SandboxServiceConnectResult { service, machines: share(state, kind.id()).await })
}

/// Keep a key that was checked, in place of the service's earlier one.
pub(super) fn keep(state: &AppState, kind: &dyn SandboxServiceKind, key: &str, account: Account) -> Result<SandboxServiceInfo, RpcError> {
    let secrets = secrets(state)?;
    secrets.put(&secret_name(kind.id()), key, &SecretSource::Local).map_err(RpcError::internal)?;
    let mut row = new_row(kind.id());
    row.checked_at = Some(row.connected_at);
    row.account = Some(account_json(account));
    row.data[SHARED] = true.into();
    state.store.sandbox_service_put(&row).map_err(RpcError::internal)?;
    state.sandboxes.look_again();
    describe(state, kind)
}

/// `service` once more, after its new account was asked for its agent sign-ins: what was known went with the last one.
pub(super) async fn with_sign_ins(state: &AppState, kind: &dyn SandboxServiceKind, service: SandboxServiceInfo) -> SandboxServiceInfo {
    let Ok(secrets) = secrets(state) else { return service };
    if let Ok(Some(key)) = secrets.get(&secret_name(kind.id())) {
        at_service::refresh(state, kind.connect(key.expose()).as_ref()).await;
    }
    describe(state, kind).unwrap_or(service)
}

/// Send the key to the person's other machines. It works here whatever becomes of that.
pub(super) async fn share(state: &AppState, service: &str) -> Vec<SecretsPushMachine> {
    if state.network.membership().is_none() {
        return vec![];
    }
    let params = SecretsPushParams { name: secret_name(service), machines: vec![] };
    match crate::network::broker::push_secret(state, params).await {
        Ok(pushed) => pushed.machines,
        Err(error) => {
            tracing::warn!(target: "kybern::sandbox", service, error = %error.message, "could not share a service's key");
            vec![]
        }
    }
}

/// Disconnect a service on all of the user's machines. One that is offline does it when it is back.
pub async fn disconnect(state: &AppState, params: SandboxServiceDisconnectParams) -> Result<SandboxServiceDisconnectResult, RpcError> {
    let kinds = super::kinds();
    let service = kind_of(&kinds, &params.service)?.id();
    // The other machines' sandboxes at the service would be left there too.
    shared::refresh(state).await;
    let (threads, prepared) = at(state, service)?;
    let disconnected = params.leave_boxes || (threads.is_empty() && prepared == 0);
    if disconnected {
        forget(state, service)?;
        shared::disconnected(state, service).await;
    }
    Ok(SandboxServiceDisconnectResult { disconnected, threads, prepared })
}

/// The key of `service` goes from this machine.
pub fn forget(state: &AppState, service: &str) -> Result<(), RpcError> {
    state.sandbox_connects.forget(state, service);
    secrets(state)?.delete(&secret_name(service)).map_err(RpcError::internal)?;
    state.store.sandbox_service_remove(service).map(drop).map_err(RpcError::internal)
}
