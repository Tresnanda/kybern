//! Several accounts per server (design §10, D10). An account is an OAuth sign-in, or a set of the server's
//! secret header values (`McpAccount::values`). Agents always see one name; a project or thread picks the
//! account, else the server's default, else its first. Use both gives each account `<name>-<label>`.
//!
//! The first account (`a1`) keeps its sign-in and values where a server without accounts kept them, so a
//! server signed in before accounts existed becomes that account without moving anything ([`adopt_first`]).
use std::time::Duration;

use anyhow::{Result, ensure};
use kybern_protocol::{MCP_FIRST_ACCOUNT, McpAccount, McpGatewaySettings, McpServer, McpTransport, McpVariable};

use super::oauth::Identity;
use super::resolve::SecretKey;
use crate::state::AppState;

/// The longest label.
const LABEL_MAX: usize = 64;
/// How long asking the issuer who a saved sign-in belongs to may take.
const IDENTITY_WAIT: Duration = Duration::from_secs(5);

/// The first free id: `a1`, `a2`, …
pub fn next_id(server: &McpServer) -> String {
    (1..).map(|n| format!("a{n}")).find(|id| !server.accounts.iter().any(|account| &account.id == id)).expect("a free id")
}

/// The account a server's sessions use when nothing picks one: its default, else its first.
pub fn default_of(server: &McpServer) -> Option<String> {
    server
        .default_account
        .clone()
        .filter(|id| server.accounts.iter().any(|account| &account.id == id))
        .or_else(|| server.accounts.first().map(|account| account.id.clone()))
}

/// A label people can tell apart: what the issuer said, else "Account N".
fn label_for(server: &McpServer, id: &str, identity: Option<&Identity>) -> String {
    identity.and_then(Identity::label).unwrap_or_else(|| {
        let n = id.trim_start_matches('a').parse::<usize>().unwrap_or(server.accounts.len() + 1);
        format!("Account {n}")
    })
}

fn clean_label(label: &str) -> Result<String> {
    let label = label.trim();
    ensure!(!label.is_empty(), "Give the account a name.");
    ensure!(label.chars().count() <= LABEL_MAX, "Keep the account's name to {LABEL_MAX} characters.");
    Ok(label.to_string())
}

/// Whether the server's accounts are sets of header values: it sends secret headers.
pub fn takes_values(server: &McpServer) -> bool {
    matches!(&server.transport, McpTransport::Http { headers, .. } if headers.iter().any(|header| header.secret))
}

/// After a sign-in of `account` finished: the account is listed (labelled from `identity`), or, when the same
/// person already has an account on this server, that one keeps the new grant and `account` is not added.
/// Returns the account that holds the sign-in now.
pub async fn signed_in_as(state: &AppState, name: &str, account: &str, identity: Option<Identity>) -> Result<String> {
    let settings = state.settings.get();
    let Some(server) = settings.mcp_gateway.servers.get(name) else { return Ok(account.to_string()) };
    let who = identity.as_ref().and_then(|identity| identity.email.clone().or_else(|| identity.name.clone()));
    let same_person = who.as_ref().and_then(|who| {
        server
            .accounts
            .iter()
            .find(|held| held.id != account && !held.values && held.identity.as_ref() == Some(who))
            .map(|held| held.id.clone())
    });
    if let Some(existing) = same_person {
        let target = super::signin::oauth_target(state, name).map_err(|error| anyhow::anyhow!(error.message))?;
        let runtime = state.native_tools.mcp();
        runtime.oauth.move_grant(&target.for_account(Some(account)), &target.for_account(Some(&existing))).await?;
        return Ok(existing);
    }
    let account = account.to_string();
    state.settings.update_with(|settings, _| {
        let mut next = settings.clone();
        let Some(server) = next.mcp_gateway.servers.get_mut(name) else { return Ok(None) };
        match server.accounts.iter_mut().find(|held| held.id == account) {
            Some(held) => {
                if who.is_some() {
                    held.identity = who.clone();
                }
            }
            None => {
                let label = label_for(server, &account, identity.as_ref());
                server.accounts.push(McpAccount { id: account.clone(), label, identity: who.clone(), values: false });
            }
        }
        Ok(Some((next, ())))
    })?;
    Ok(account)
}

/// A server signed in before accounts existed has no account listed but holds the first account's grant: list
/// it, labelled with who the issuer says it is. Runs once at start for every server, and before an account
/// is added (so the new one never takes the first's place).
pub async fn adopt_first(state: &AppState, name: &str) {
    let settings = state.settings.get();
    let Some(server) = settings.mcp_gateway.servers.get(name) else { return };
    if !server.accounts.is_empty() || !matches!(server.transport, McpTransport::Http { .. }) {
        return;
    }
    let Ok(target) = super::signin::oauth_target(state, name) else { return };
    let runtime = state.native_tools.mcp();
    let first = target.for_account(Some(MCP_FIRST_ACCOUNT));
    if !runtime.oauth.holds_token(&first) {
        return;
    }
    let identity = tokio::time::timeout(IDENTITY_WAIT, runtime.oauth.identity(&first)).await.ok().flatten();
    let who = identity.as_ref().and_then(|identity| identity.email.clone().or_else(|| identity.name.clone()));
    let result = state.settings.update(|settings| {
        let mut next = settings.clone();
        let server = next.mcp_gateway.servers.get_mut(name)?;
        if !server.accounts.is_empty() {
            return None;
        }
        let label = label_for(server, MCP_FIRST_ACCOUNT, identity.as_ref());
        server.accounts.push(McpAccount { id: MCP_FIRST_ACCOUNT.into(), label, identity: who.clone(), values: false });
        Some((next, ()))
    });
    if let Err(error) = result {
        tracing::warn!(target: "kybern::mcp", server = %name, %error, "could not list a saved sign-in as the server's first account");
    }
}

/// Every server's saved sign-in becomes its first account (once; later starts find the account listed).
pub fn adopt_all(state: &AppState) {
    let state = state.clone();
    tokio::spawn(async move {
        let names: Vec<String> = state.settings.get().mcp_gateway.servers.keys().cloned().collect();
        for name in names {
            adopt_first(&state, &name).await;
        }
    });
}

/// `mcp.accounts.add`: another set of the server's secret header values. The values the server was saved with
/// become its first account if it had none listed.
pub fn add_values(state: &AppState, name: &str, label: &str, values: &[McpVariable]) -> Result<String> {
    let label = clean_label(label)?;
    let settings = state.settings.get();
    let server = settings.mcp_gateway.servers.get(name).ok_or_else(|| anyhow::anyhow!("{name} isn't in Settings → Tools anymore."))?;
    ensure!(takes_values(server), "{name} has no secret headers, so its accounts are sign-ins. Use Add account to sign in again.");
    let McpTransport::Http { headers, .. } = &server.transport else { unreachable!("takes_values") };
    let mut put = Vec::new();
    let mut probe = server.clone();
    if probe.accounts.is_empty() {
        probe.accounts.push(McpAccount { id: MCP_FIRST_ACCOUNT.into(), label: String::new(), identity: None, values: true });
    }
    let id = next_id(&probe);
    for header in headers.iter().filter(|header| header.secret) {
        let value = values
            .iter()
            .find(|value| value.name.eq_ignore_ascii_case(&header.name))
            .map(|value| value.value.trim())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Enter {} for this account.", header.name))?;
        ensure!(value.len() <= 64 * 1024, "A value can be at most 64 KiB.");
        put.push((SecretKey::Header { server: name, name: &header.name, account: Some(&id) }.store_name(), value.to_string()));
    }
    super::settings::SecretChanges { put, delete: vec![] }.apply()?;
    let added = id.clone();
    state.settings.update_with(|settings, _| {
        let mut next = settings.clone();
        let Some(server) = next.mcp_gateway.servers.get_mut(name) else { return Ok(None) };
        if server.accounts.is_empty() {
            server.accounts.push(McpAccount { id: MCP_FIRST_ACCOUNT.into(), label: "Account 1".into(), identity: None, values: true });
        }
        server.accounts.push(McpAccount { id: added.clone(), label: label.clone(), identity: None, values: true });
        Ok(Some((next, ())))
    })?;
    Ok(id)
}

/// `mcp.accounts.update`: a new label, or this account as the default.
pub fn update(state: &AppState, name: &str, account: &str, label: Option<&str>, make_default: bool) -> Result<()> {
    let label = label.map(clean_label).transpose()?;
    state
        .settings
        .update_with(|settings, _| {
            let mut next = settings.clone();
            let server =
                next.mcp_gateway.servers.get_mut(name).ok_or_else(|| anyhow::anyhow!("{name} isn't in Settings → Tools anymore."))?;
            let held =
                server.accounts.iter_mut().find(|held| held.id == account).ok_or_else(|| anyhow::anyhow!("That account was removed."))?;
            if let Some(label) = &label {
                held.label = label.clone();
            }
            if make_default {
                server.default_account = Some(account.to_string());
            }
            Ok(Some((next, ())))
        })
        .map(|_| ())
}

/// What removing an account changes in settings: it leaves the list, the default and every project's and
/// thread's choice of it (they use the default then).
pub fn without_account(gateway: &mut McpGatewaySettings, name: &str, account: &str) {
    if let Some(server) = gateway.servers.get_mut(name) {
        server.accounts.retain(|held| held.id != account);
        if server.default_account.as_deref() == Some(account) {
            server.default_account = None;
        }
    }
    for choices in gateway.projects.values_mut().chain(gateway.threads.values_mut()) {
        if let Some(choice) = choices.get_mut(name)
            && choice.account.as_deref() == Some(account)
        {
            choice.account = None;
        }
        choices.retain(|_, choice| choice != &kybern_protocol::McpSelection::default());
    }
    gateway.projects.retain(|_, choices| !choices.is_empty());
    gateway.threads.retain(|_, choices| !choices.is_empty());
}

/// `mcp.accounts.remove`: the account's sign-in or values are forgotten. The server's own values (the first
/// account of values) are changed by editing the server instead.
pub async fn remove(state: &AppState, name: &str, account: &str) -> Result<()> {
    let settings = state.settings.get();
    let server = settings.mcp_gateway.servers.get(name).ok_or_else(|| anyhow::anyhow!("{name} isn't in Settings → Tools anymore."))?;
    let Some(held) = server.accounts.iter().find(|held| held.id == account) else { return Ok(()) };
    if held.values {
        ensure!(account != MCP_FIRST_ACCOUNT, "These are the values {name} was saved with. Edit the server to change them.");
        let McpTransport::Http { headers, .. } = &server.transport else { return Ok(()) };
        let delete = headers
            .iter()
            .filter(|header| header.value_redacted)
            .map(|header| SecretKey::Header { server: name, name: &header.name, account: Some(account) }.store_name())
            .collect();
        super::settings::SecretChanges { put: vec![], delete }.apply()?;
    } else if let Ok(target) = super::signin::oauth_target(state, name) {
        let runtime = state.native_tools.mcp();
        runtime.oauth.sign_out(&target.for_account(Some(account))).await.map_err(|error| anyhow::anyhow!(error.detail))?;
    }
    state.settings.update(|settings| {
        let mut next = settings.clone();
        without_account(&mut next.mcp_gateway, name, account);
        Some((next, ()))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use kybern_protocol::{McpProcessMode, McpSelection};

    fn server(accounts: &[&str]) -> McpServer {
        McpServer {
            transport: McpTransport::Http { url: "https://l".into(), headers: vec![] },
            enabled: true,
            share_with_machines: true,
            in_sandboxes: None,
            process: McpProcessMode::Shared,
            oauth: None,
            default_account: None,
            accounts: accounts
                .iter()
                .map(|id| McpAccount { id: id.to_string(), label: id.to_string(), identity: None, values: false })
                .collect(),
        }
    }

    #[test]
    fn ids_fill_the_first_gap_and_the_default_falls_back_to_the_first() {
        assert_eq!(next_id(&server(&[])), "a1");
        assert_eq!(next_id(&server(&["a1", "a3"])), "a2");
        let mut held = server(&["a2", "a3"]);
        assert_eq!(default_of(&held).as_deref(), Some("a2"));
        held.default_account = Some("a3".into());
        assert_eq!(default_of(&held).as_deref(), Some("a3"));
        held.default_account = Some("gone".into());
        assert_eq!(default_of(&held).as_deref(), Some("a2"));
        assert_eq!(label_for(&held, "a4", None), "Account 4");
        let identity = Identity { email: Some("ana@example.test".into()), name: Some("Ana".into()) };
        assert_eq!(label_for(&held, "a4", Some(&identity)), "ana@example.test");
    }

    #[test]
    fn removing_an_account_clears_the_default_and_the_choices_of_it() {
        let mut gateway = McpGatewaySettings { enabled: true, ..Default::default() };
        gateway.servers.insert("linear".into(), McpServer { default_account: Some("a2".into()), ..server(&["a1", "a2"]) });
        let pick = |account: &str, use_both| McpSelection { account: Some(account.into()), use_both, ..Default::default() };
        gateway.projects.insert("p".into(), [("linear".to_string(), pick("a2", false))].into());
        gateway.threads.insert("t".into(), [("linear".to_string(), pick("a2", true))].into());
        gateway.threads.insert("u".into(), [("linear".to_string(), pick("a1", false))].into());
        without_account(&mut gateway, "linear", "a2");
        assert_eq!(gateway.servers["linear"].accounts.len(), 1);
        assert_eq!(gateway.servers["linear"].default_account, None);
        assert!(gateway.projects.is_empty(), "a choice of nothing else goes");
        assert_eq!(gateway.threads["t"]["linear"], McpSelection { use_both: true, ..Default::default() });
        assert_eq!(gateway.threads["u"]["linear"].account.as_deref(), Some("a1"));
    }
}
