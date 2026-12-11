//! `mcp.*`: Settings → Tools, the Sign in card, and the handoff of a sign-in to the computer with the browser.
use kybern_protocol::methods::{AccountLoginHandoffResult, Empty};
use kybern_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use kybern_protocol::{
    McpFoundResult, McpServerEntry, McpServerSaveParams, McpServerScope, McpServerStatus, McpServersListParams, McpServersListResult,
    McpSignInDismissParams, McpSignInHandoffParams, McpSignInParams, McpSignInResult, McpTransport, RpcError,
};

use super::oauth::OAuthStatus;
use super::resolve::{Scope, effective};
use crate::state::AppState;

fn invalid(error: anyhow::Error) -> RpcError {
    let message = format!("{error:#}");
    let problem = Problem::new(ProblemKind::InvalidInput, message.clone())
        .with_subject("mcp_server")
        .with_copy("Check the server and save again", message.clone());
    RpcError::invalid_params(message).with_problem(&problem)
}

fn internal(error: anyhow::Error) -> RpcError {
    RpcError::internal(format!("{error:#}"))
}

/// Where a server can't be used before anything is sent: a variable that isn't set, a value that's gone.
fn configuration_problem(gateway: &kybern_protocol::McpGatewaySettings, name: &str) -> Option<Problem> {
    let server = gateway.servers.get(name)?;
    let mut only = gateway.clone();
    only.enabled = true;
    only.servers = [(name.to_string(), kybern_protocol::McpServer { enabled: true, ..server.clone() })].into();
    only.projects.clear();
    only.threads.clear();
    super::resolve::resolve(&only, &Scope::default(), &super::env_lookup, &super::secret_lookup)
        .left_out
        .into_iter()
        .next()
        .map(|left| left.problem)
}

fn failed_problem(name: &str, detail: &str) -> Problem {
    Problem::new(ProblemKind::McpServerFailed, detail.to_string())
        .with_subject(name)
        .with_copy(format!("{name} isn't working"), "Check its command or address, then try again.")
        .with_action(ProblemAction::new("open_tools_settings", "Open Settings").with_params(serde_json::json!({ "server": name })))
}

/// A probe's finding as Settings shows it: a server that answers without a sign-in is connected, even when it
/// offers one.
fn probe_status(found: OAuthStatus) -> McpServerStatus {
    match found {
        OAuthStatus::SignedIn | OAuthStatus::Anonymous => McpServerStatus::Connected,
        OAuthStatus::SignedOut => McpServerStatus::NeedsSignIn,
        OAuthStatus::Refused | OAuthStatus::Unreachable => McpServerStatus::Failed,
    }
}

/// One server's card: its status, sign-in and problem. `probe` checks an HTTP server's address and sign-in
/// (at most every 10 s); without it only what is known is reported. Servers that are off are never contacted.
pub(super) async fn entry(state: &AppState, name: &str, probe: bool, fresh: bool) -> Option<McpServerEntry> {
    let settings = state.settings.get();
    let gateway = &settings.mcp_gateway;
    let server = gateway.servers.get(name)?.clone();
    let runtime = state.native_tools.mcp();
    let mut entry = McpServerEntry {
        name: name.to_string(),
        server: server.clone(),
        status: McpServerStatus::Unknown,
        signed_in: false,
        can_sign_in: false,
        signed_out_accounts: vec![],
        problem: None,
        scope: None,
    };
    if let Some(problem) = configuration_problem(gateway, name) {
        entry.status = McpServerStatus::Failed;
        entry.problem = Some(problem);
        return Some(entry);
    }
    match &server.transport {
        McpTransport::Stdio { .. } => {
            entry.status = if let Some(failure) = runtime.pool.failure(name) {
                entry.problem = Some(failed_problem(name, &failure.detail));
                McpServerStatus::Failed
            } else if runtime.pool.running(name).await {
                McpServerStatus::Connected
            } else {
                McpServerStatus::NotRunning
            };
        }
        McpTransport::Http { .. } => {
            let target = super::signin::oauth_target(state, name).ok();
            entry.signed_in = target.as_ref().is_some_and(|target| runtime.oauth.holds_token(target));
            let static_key = matches!(&server.transport, McpTransport::Http { headers, .. } if headers.iter().any(|header| header.name.eq_ignore_ascii_case("authorization")));
            let contact = probe && gateway.enabled && server.enabled;
            entry.status = match (contact, runtime.cached_probe(name).filter(|_| !fresh)) {
                (_, Some(status)) => status,
                (false, None) if entry.signed_in => McpServerStatus::Connected,
                (false, None) => McpServerStatus::Unknown,
                (true, None) => {
                    let status = match &target {
                        None => McpServerStatus::Failed,
                        Some(target) => {
                            if static_key {
                                if runtime.oauth.reachable(&target.url).await {
                                    McpServerStatus::Connected
                                } else {
                                    McpServerStatus::Failed
                                }
                            } else {
                                probe_status(runtime.oauth.status(target).await)
                            }
                        }
                    };
                    runtime.remember_probe(name, status);
                    status
                }
            };
            entry.signed_in = target.as_ref().is_some_and(|target| runtime.oauth.holds_token(target));
            entry.can_sign_in = !static_key && target.as_ref().is_some_and(|target| runtime.oauth.offered_sign_in(&target.url));
            if let Some(target) = &target {
                entry.signed_out_accounts = server
                    .accounts
                    .iter()
                    .filter(|account| !account.values && !runtime.oauth.holds_token(&target.for_account(Some(&account.id))))
                    .map(|account| account.id.clone())
                    .collect();
            }
            match entry.status {
                McpServerStatus::Failed => entry.problem = Some(failed_problem(name, &format!("{name} couldn't be reached."))),
                McpServerStatus::NeedsSignIn => {
                    entry.problem = Some(
                        Problem::new(ProblemKind::McpSignInRequired, format!("{name} needs a sign-in."))
                            .with_subject(name)
                            .with_action(ProblemAction::new("mcp_sign_in", "Sign in").with_params(serde_json::json!({ "server": name }))),
                    )
                }
                _ => {}
            }
        }
    }
    if !server.enabled {
        entry.status = McpServerStatus::Off;
    }
    Some(entry)
}

/// `mcp.servers.list`.
pub async fn list(state: &AppState, params: McpServersListParams) -> Result<McpServersListResult, RpcError> {
    let settings = state.settings.get();
    let gateway = settings.mcp_gateway.clone();
    let coordinator = match params.thread_id {
        Some(thread) => state.store.thread_get(thread).map_err(internal)?.is_some_and(|thread| thread.coordinator_project_id.is_some()),
        None => false,
    };
    let project_id = match (params.project_id, params.thread_id) {
        (Some(project), _) => Some(project.to_string()),
        (None, Some(thread)) => state.store.thread_get(thread).map_err(internal)?.map(|thread| thread.project_id.to_string()),
        _ => None,
    };
    let thread_key = params.thread_id.map(|thread| thread.to_string());
    let runtime = state.native_tools.mcp();
    // Asked to check: what the other machines share is read again too.
    if params.probe
        && let Some(network) = runtime.network()
    {
        futures::future::join_all(network.peers.links().iter().map(|link| super::peers::refresh(&runtime, link))).await;
    }
    let names: Vec<String> = gateway.servers.keys().cloned().collect();
    let entries = futures::future::join_all(names.iter().map(|name| entry(state, name, params.probe, false))).await;
    let mut servers = Vec::new();
    for mut entry in entries.into_iter().flatten() {
        if project_id.is_some() || thread_key.is_some() {
            let scope = Scope { project_id: project_id.as_deref(), thread_id: thread_key.as_deref(), coordinator };
            let effective = effective(&gateway, &scope, &entry.name, &gateway.servers[&entry.name]);
            entry.scope = Some(McpServerScope {
                enabled: effective.enabled,
                inherited: effective.inherited,
                selection: effective.selection,
                account: effective.account,
            });
        }
        servers.push(entry);
    }
    let scope = (project_id.is_some() || thread_key.is_some()).then_some(Scope {
        project_id: project_id.as_deref(),
        thread_id: thread_key.as_deref(),
        coordinator,
    });
    let peers = super::peers::list_entries(state, scope.as_ref());
    Ok(McpServersListResult { enabled: gateway.enabled, servers, machine_name: super::peers::this_machine_name(state), peers })
}

fn rename_choices(
    choices: &mut std::collections::BTreeMap<String, std::collections::BTreeMap<String, kybern_protocol::McpSelection>>,
    from: &str,
    to: Option<&str>,
) {
    for servers in choices.values_mut() {
        if let Some(choice) = servers.remove(from)
            && let Some(to) = to
        {
            servers.insert(to.to_string(), choice);
        }
    }
    choices.retain(|_, servers| !servers.is_empty());
}

/// `mcp.servers.save`.
pub async fn save(state: &AppState, params: McpServerSaveParams) -> Result<McpServersListResult, RpcError> {
    let McpServerSaveParams { name, server, previous_name } = params;
    let previous_name = previous_name.unwrap_or_else(|| name.clone());
    super::settings::check_server(&name, &server).map_err(invalid)?;
    let current = state.settings.get();
    let previous = current.mcp_gateway.servers.get(&previous_name).cloned();
    if name != previous_name && current.mcp_gateway.servers.contains_key(&name) {
        return Err(invalid(anyhow::anyhow!("A server named {name} is already in the list. Choose another name.")));
    }
    let mut server = super::settings::with_defaults(server, previous.is_none());
    // Accounts change only through sign-ins and `mcp.accounts.*`.
    server.accounts = previous.as_ref().map(|previous| previous.accounts.clone()).unwrap_or_default();
    server.default_account = previous.as_ref().and_then(|previous| previous.default_account.clone());
    let changes = super::settings::externalize(&name, &mut server, &previous_name, previous.as_ref()).map_err(invalid)?;
    changes.apply().map_err(internal)?;
    state
        .settings
        .update_with(|settings, _| {
            let mut next = settings.clone();
            let gateway = &mut next.mcp_gateway;
            if previous_name != name {
                gateway.servers.remove(&previous_name);
                rename_choices(&mut gateway.projects, &previous_name, Some(&name));
                rename_choices(&mut gateway.threads, &previous_name, Some(&name));
            }
            gateway.servers.insert(name.clone(), server.clone());
            super::settings::check_count(gateway)?;
            Ok(Some((next, ())))
        })
        .map_err(invalid)?;
    let runtime = state.native_tools.mcp();
    for changed in [&name, &previous_name] {
        runtime.server_changed(changed);
        runtime.pool.stop_server(changed).await;
    }
    list(state, McpServersListParams { probe: false, ..Default::default() }).await
}

/// `mcp.servers.remove`.
pub async fn remove(state: &AppState, name: &str) -> Result<McpServersListResult, RpcError> {
    let current = state.settings.get();
    let Some(server) = current.mcp_gateway.servers.get(name).cloned() else {
        return list(state, McpServersListParams::default()).await;
    };
    // Every account's sign-in goes with it, and the client registered for it.
    if let Ok(target) = super::signin::oauth_target(state, name) {
        let oauth = &state.native_tools.mcp().oauth;
        let accounts = std::iter::once(None).chain(server.accounts.iter().map(|account| Some(account.id.as_str())));
        for account in accounts {
            let _ = oauth.sign_out(&target.for_account(account)).await;
        }
        oauth.forget_registration(&target);
    }
    state
        .settings
        .update(|settings| {
            let mut next = settings.clone();
            next.mcp_gateway.servers.remove(name);
            rename_choices(&mut next.mcp_gateway.projects, name, None);
            rename_choices(&mut next.mcp_gateway.threads, name, None);
            Some((next, ()))
        })
        .map_err(internal)?;
    let deletions = super::settings::SecretChanges { put: vec![], delete: super::settings::secret_names(name, &server) };
    if let Err(error) = deletions.apply() {
        tracing::warn!(target: "kybern::mcp", server = %name, %error, "could not delete a removed server's saved values");
    }
    let runtime = state.native_tools.mcp();
    runtime.server_changed(name);
    runtime.pool.stop_server(name).await;
    list(state, McpServersListParams::default()).await
}

/// `mcp.found`.
pub fn found(state: &AppState) -> Result<McpFoundResult, RpcError> {
    let settings = state.settings.get();
    let projects: Vec<(String, std::path::PathBuf)> = state
        .store
        .projects_list()
        .map_err(internal)?
        .into_iter()
        .map(|project| (project.id.to_string(), std::path::PathBuf::from(project.path)))
        .collect();
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()).unwrap_or_default();
    let listed = |name: &str| settings.mcp_gateway.servers.contains_key(name);
    let accounts = super::found::account_dirs(&settings);
    Ok(McpFoundResult { servers: super::found::list(&super::env_lookup, &home, &projects, &accounts, &listed) })
}

/// `mcp.signin`.
pub async fn sign_in(state: &AppState, params: McpSignInParams) -> Result<McpSignInResult, RpcError> {
    match params.callback {
        Some(callback) => {
            let account = super::signin::finish(state, &params.name, params.account.as_deref(), &callback).await?;
            Ok(McpSignInResult { authorization_url: None, login_id: None, listening: false, signed_in: true, account: Some(account) })
        }
        None => super::signin::start(state, &params.name, params.account.as_deref(), params.add_account).await,
    }
}

fn account_error(name: &str, action: &str, error: anyhow::Error) -> RpcError {
    let message = format!("{error:#}");
    let problem = Problem::new(ProblemKind::InvalidInput, message.clone())
        .with_subject(name)
        .with_copy(format!("Couldn't {action}"), message.clone());
    RpcError::invalid_params(message).with_problem(&problem)
}

/// An account changed: sessions using the server reconnect with what they get now.
async fn accounts_changed(state: &AppState, name: &str) -> Result<McpServersListResult, RpcError> {
    let runtime = state.native_tools.mcp();
    runtime.server_changed(name);
    for thread in runtime.threads_routing(name) {
        state.orchestrator.mcp_reconnect(thread, name).await;
    }
    list(state, McpServersListParams::default()).await
}

/// `mcp.accounts.add`.
pub async fn accounts_add(state: &AppState, params: kybern_protocol::McpAccountAddParams) -> Result<McpServersListResult, RpcError> {
    super::accounts::add_values(state, &params.name, &params.label, &params.values)
        .map_err(|error| account_error(&params.name, &format!("add an account to {}", params.name), error))?;
    accounts_changed(state, &params.name).await
}

/// `mcp.accounts.update`.
pub async fn accounts_update(state: &AppState, params: kybern_protocol::McpAccountUpdateParams) -> Result<McpServersListResult, RpcError> {
    super::accounts::update(state, &params.name, &params.account, params.label.as_deref(), params.make_default)
        .map_err(|error| account_error(&params.name, &format!("change the account of {}", params.name), error))?;
    // A new default changes what sessions without a choice get; a new label only what Use both names it.
    accounts_changed(state, &params.name).await
}

/// `mcp.accounts.remove`.
pub async fn accounts_remove(state: &AppState, params: kybern_protocol::McpAccountRemoveParams) -> Result<McpServersListResult, RpcError> {
    super::accounts::remove(state, &params.name, &params.account)
        .await
        .map_err(|error| account_error(&params.name, &format!("remove the account from {}", params.name), error))?;
    accounts_changed(state, &params.name).await
}

/// `mcp.signin.handoff`.
pub async fn handoff(state: &AppState, params: McpSignInHandoffParams) -> Result<AccountLoginHandoffResult, RpcError> {
    crate::login_handoff::start_mcp(state, params).await
}

/// `mcp.signin.dismiss`.
pub fn dismiss(state: &AppState, params: McpSignInDismissParams) -> Result<Empty, RpcError> {
    state.native_tools.mcp().forget_card(params.thread_id, params.request_id);
    state.orchestrator.mcp_sign_in_resolved(params.thread_id, params.request_id, kybern_protocol::McpSignInResolution::Dismissed);
    Ok(Empty {})
}

/// `mcp.signout`: every account's sign-in is forgotten, and those accounts leave the list.
pub async fn sign_out(state: &AppState, name: &str) -> Result<McpServersListResult, RpcError> {
    let target = super::signin::oauth_target(state, name)?;
    let runtime = state.native_tools.mcp();
    let signed: Vec<String> = state
        .settings
        .get()
        .mcp_gateway
        .servers
        .get(name)
        .map(|server| server.accounts.iter().filter(|account| !account.values).map(|account| account.id.clone()).collect())
        .unwrap_or_default();
    runtime.oauth.sign_out(&target.for_account(None)).await.map_err(super::signin::oauth_error)?;
    for account in &signed {
        runtime.oauth.sign_out(&target.for_account(Some(account))).await.map_err(super::signin::oauth_error)?;
    }
    if !signed.is_empty() {
        state
            .settings
            .update(|settings| {
                let mut next = settings.clone();
                for account in &signed {
                    super::accounts::without_account(&mut next.mcp_gateway, name, account);
                }
                Some((next, ()))
            })
            .map_err(internal)?;
    }
    runtime.server_changed(name);
    list(state, McpServersListParams::default()).await
}

/// `mcp.check`: check one server now.
pub async fn check(state: &AppState, name: &str) -> Result<McpServerEntry, RpcError> {
    entry(state, name, true, true).await.ok_or_else(|| RpcError::not_found("MCP server"))
}

/// Every settings change ends open relays (they are checked again on their next request), and the first
/// time the gateway is on, the Coordinator's old allow-list carries over (D13).
pub fn watch_settings(state: AppState) {
    let changes = state.settings.subscribe();
    tokio::spawn(async move {
        fold(&state);
        settle_cards_signed_in(&state);
        super::accounts::adopt_all(&state);
        super::peers::settings_changed(&state);
        follow_settings(changes, || {
            state.native_tools.mcp().policy_changed();
            super::peers::settings_changed(&state);
            let settings = state.settings.get();
            if settings.mcp_gateway.enabled && !settings.mcp_gateway.coordinator_folded {
                fold(&state);
            }
        })
        .await;
    });
}

/// Calls `changed` for each settings change until the store closes. Changes missed while the channel
/// lagged count as one: the handler reads the current settings, so nothing is lost by skipping them.
async fn follow_settings<T: Clone>(mut changes: tokio::sync::broadcast::Receiver<T>, mut changed: impl FnMut()) {
    use tokio::sync::broadcast::error::RecvError;
    loop {
        match changes.recv().await {
            Ok(_) => changed(),
            Err(RecvError::Lagged(missed)) => {
                tracing::debug!(target: "kybern::mcp", missed, "settings changes lagged; checking the current settings");
                changed();
            }
            Err(RecvError::Closed) => break,
        }
    }
}

/// Cards left open by the last run: those whose server has been signed in to since settle at once.
fn settle_cards_signed_in(state: &AppState) {
    let runtime = state.native_tools.mcp();
    for (thread, card, server) in state.orchestrator.mcp_load_cards() {
        let signed_in = super::signin::oauth_target(state, &server).is_ok_and(|target| runtime.oauth.holds_token(&target));
        if signed_in {
            runtime.forget_card(thread, card);
            state.orchestrator.mcp_sign_in_resolved(thread, card, kybern_protocol::McpSignInResolution::SignedIn);
        }
    }
}

fn fold(state: &AppState) {
    let coordinators: Vec<String> = state
        .store
        .projects_list()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|project| state.store.project_coordinator_thread(project.id).ok().flatten())
        .map(|thread| thread.id.to_string())
        .collect();
    let found = || found(state).map(|found| found.servers).unwrap_or_default();
    let result = state.settings.update(|settings| {
        let next = super::settings::fold_coordinator(settings, &coordinators, &found)?;
        let mut settings = settings.clone();
        settings.mcp_gateway = next;
        Some((settings, ()))
    });
    if let Err(error) = result {
        tracing::warn!(target: "kybern::mcp", %error, "could not carry the Coordinator's MCP servers over to the gateway");
    }
}

#[cfg(test)]
mod tests {
    /// A burst past the channel's capacity must not stop the watcher: open relays would otherwise keep
    /// running after later settings changes turned their server off.
    #[tokio::test]
    async fn the_settings_watcher_survives_a_lag() {
        let (sender, receiver) = tokio::sync::broadcast::channel::<u32>(2);
        for change in 0..5 {
            sender.send(change).unwrap();
        }
        let (seen, seen_out) = tokio::sync::mpsc::unbounded_channel();
        let watcher = tokio::spawn(super::follow_settings(receiver, move || seen.send(()).unwrap()));
        let mut seen_out = seen_out;
        // The lag, then the two changes still buffered.
        for _ in 0..3 {
            seen_out.recv().await.unwrap();
        }
        sender.send(5).unwrap();
        seen_out.recv().await.unwrap();
        drop(sender);
        watcher.await.unwrap();
        assert!(seen_out.recv().await.is_none(), "the watcher ends only when the store closes");
    }
}
