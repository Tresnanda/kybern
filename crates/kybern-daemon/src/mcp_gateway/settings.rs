//! The gateway's part of `settings.json`: checks, secret values, and the one-time carry-over of the
//! Coordinator's old allow-list (D13).
use std::collections::BTreeMap;

use anyhow::{Result, bail, ensure};
use kybern_protocol::{
    MCP_MAX_SERVERS, McpGatewaySettings, McpOAuthConfig, McpProcessMode, McpSelection, McpServer, McpTransport, McpVariable, ProviderKind,
    valid_mcp_server_name,
};

use super::resolve::SecretKey;

/// What the secret store does for a save: put these, delete these. Applied only once the save is valid.
#[derive(Debug, Default)]
pub struct SecretChanges {
    pub put: Vec<(String, String)>,
    pub delete: Vec<String>,
}

impl SecretChanges {
    pub fn apply(&self) -> Result<()> {
        if self.put.is_empty() && self.delete.is_empty() {
            return Ok(());
        }
        let store = crate::secret_store::current()
            .ok_or_else(|| anyhow::anyhow!("Kybern's secret store isn't available, so it can't keep this value."))?;
        for (name, value) in &self.put {
            store.put(name, value, &crate::secret_store::SecretSource::Local)?;
        }
        for name in &self.delete {
            store.delete(name)?;
        }
        Ok(())
    }
}

/// Whether a command name is one that drives a browser: those start as "One per session" (D4).
pub fn drives_a_browser(transport: &McpTransport) -> bool {
    let McpTransport::Stdio { command, args, .. } = transport else { return false };
    std::iter::once(command).chain(args).any(|part| {
        let part = part.to_ascii_lowercase();
        ["playwright", "puppeteer", "chrome-devtools"].iter().any(|name| part.contains(name))
    })
}

/// A server's settings must make sense before they are saved.
pub fn check_server(name: &str, server: &McpServer) -> Result<()> {
    ensure!(
        valid_mcp_server_name(name),
        "Name a server with a lowercase letter first, then lowercase letters, digits, - and _, up to 48 characters. Names can't start with kybern."
    );
    let names = |variables: &[McpVariable], what: &str| -> Result<()> {
        for variable in variables {
            ensure!(!variable.name.trim().is_empty(), "Give every {what} a name.");
            ensure!(variable.value.len() <= 64 * 1024, "A value can be at most 64 KiB.");
        }
        let mut seen: Vec<String> = Vec::new();
        for variable in variables {
            let key = if what == "header" { variable.name.to_ascii_lowercase() } else { variable.name.clone() };
            ensure!(!seen.contains(&key), "{} is there twice. Keep one.", variable.name);
            seen.push(key);
        }
        Ok(())
    };
    match &server.transport {
        McpTransport::Stdio { command, env, .. } => {
            ensure!(!command.trim().is_empty(), "Enter the command that starts the server.");
            names(env, "variable")?;
        }
        McpTransport::Http { url, headers } => {
            let parsed =
                reqwest::Url::parse(url).map_err(|_| anyhow::anyhow!("Enter the server's full address, starting with https://."))?;
            ensure!(matches!(parsed.scheme(), "https" | "http"), "Enter the server's full address, starting with https://.");
            names(headers, "header")?;
            for header in headers {
                ensure!(
                    reqwest::header::HeaderName::from_bytes(header.name.as_bytes()).is_ok(),
                    "{} isn't a header name. Use letters, digits and -.",
                    header.name
                );
            }
            // A key sent in the clear could be read on the way, as OAuth refuses too: plain HTTP only to this machine.
            let credential = headers.iter().any(|header| header.secret || header.name.eq_ignore_ascii_case("authorization"));
            ensure!(
                !credential || super::oauth::parse_credential_destination(url).is_some(),
                "Use an https:// address to send a key or token. Plain http:// works only for a server on this computer."
            );
        }
    }
    if let Some(McpOAuthConfig::Manual { client_id, .. }) = &server.oauth {
        ensure!(!client_id.trim().is_empty(), "Enter the OAuth client's ID, or turn the OAuth client off.");
        ensure!(matches!(server.transport, McpTransport::Http { .. }), "Only a server with an address signs in with OAuth.");
    }
    Ok(())
}

fn keep_or_store(
    variable: &mut McpVariable,
    key: SecretKey,
    previous_key: Option<SecretKey>,
    previous: Option<&McpVariable>,
    changes: &mut SecretChanges,
) -> Result<()> {
    let name = key.store_name();
    if variable.secret {
        if !variable.value.is_empty() {
            // A new value: it goes to the store, settings keep the mark.
            changes.put.push((name, std::mem::take(&mut variable.value)));
            variable.value_redacted = true;
        } else if variable.value_redacted {
            // Kept as saved. A rename moves it to the new name.
            ensure!(previous.is_some_and(|previous| previous.value_redacted), "Enter the value of {} again.", variable.name);
            if let Some(previous_key) = previous_key.filter(|previous_key| previous_key.store_name() != name) {
                let value =
                    super::secret_lookup(&previous_key).ok_or_else(|| anyhow::anyhow!("Enter the value of {} again.", variable.name))?;
                changes.put.push((name, value));
                changes.delete.push(previous_key.store_name());
            }
        }
    } else {
        if variable.value_redacted {
            bail!("Enter the value of {} again, or keep it secret.", variable.name);
        }
        if previous.is_some_and(|previous| previous.value_redacted) {
            changes.delete.push(previous_key.unwrap_or(key).store_name());
        }
    }
    Ok(())
}

/// Move the secret values of a server a client saves into the secret store: a value marked secret is
/// stored and blanked; a saved one sent back blank is kept. Returns what to change in the store.
pub fn externalize(name: &str, server: &mut McpServer, previous_name: &str, previous: Option<&McpServer>) -> Result<SecretChanges> {
    let mut changes = SecretChanges::default();
    let previous_transport = previous.map(|previous| &previous.transport);
    match &mut server.transport {
        McpTransport::Stdio { env, .. } => {
            let old = match previous_transport {
                Some(McpTransport::Stdio { env, .. }) => env.as_slice(),
                _ => &[],
            };
            for variable in env.iter_mut() {
                let before = old.iter().find(|candidate| candidate.name == variable.name);
                let variable_name = variable.name.clone();
                keep_or_store(
                    variable,
                    SecretKey::Env { server: name, name: &variable_name },
                    before.map(|_| SecretKey::Env { server: previous_name, name: &variable_name }),
                    before,
                    &mut changes,
                )?;
            }
        }
        McpTransport::Http { headers, .. } => {
            let old = match previous_transport {
                Some(McpTransport::Http { headers, .. }) => headers.as_slice(),
                _ => &[],
            };
            for header in headers.iter_mut() {
                let before = old.iter().find(|candidate| candidate.name.eq_ignore_ascii_case(&header.name));
                let header_name = header.name.clone();
                keep_or_store(
                    header,
                    SecretKey::Header { server: name, name: &header_name, account: None },
                    before.map(|_| SecretKey::Header { server: previous_name, name: &header_name, account: None }),
                    before,
                    &mut changes,
                )?;
            }
        }
    }
    if let Some(McpOAuthConfig::Manual { client_secret: Some(secret), .. }) = &mut server.oauth {
        let had = matches!(previous.and_then(|previous| previous.oauth.as_ref()), Some(McpOAuthConfig::Manual { client_secret: Some(saved), .. }) if saved.value_redacted);
        let key = SecretKey::ClientSecret { server: name }.store_name();
        if !secret.value.is_empty() {
            changes.put.push((key, std::mem::take(&mut secret.value)));
            secret.value_redacted = true;
        } else if secret.value_redacted {
            ensure!(had, "Enter the OAuth client secret again.");
            let old = SecretKey::ClientSecret { server: previous_name }.store_name();
            if old != key {
                let value = super::secret_lookup(&SecretKey::ClientSecret { server: previous_name })
                    .ok_or_else(|| anyhow::anyhow!("Enter the OAuth client secret again."))?;
                changes.put.push((key, value));
                changes.delete.push(old);
            }
        }
    }
    // A rename moves each account's own values to the new name.
    if let (Some(previous), McpTransport::Http { headers, .. }) = (previous, &server.transport)
        && previous_name != name
    {
        for account in previous.accounts.iter().filter(|account| account.values) {
            for header in headers.iter().filter(|header| header.value_redacted) {
                let account = Some(account.id.as_str());
                let old = SecretKey::Header { server: previous_name, name: &header.name, account };
                let new = SecretKey::Header { server: name, name: &header.name, account };
                if old.store_name() != new.store_name()
                    && let Some(value) = super::secret_lookup(&old)
                {
                    changes.put.push((new.store_name(), value));
                }
            }
        }
    }
    // Values a later save no longer has, or the old name's after a rename, leave the store.
    if let Some(previous) = previous {
        for stale in secret_names(previous_name, previous) {
            let kept = secret_names(name, server).contains(&stale) || changes.put.iter().any(|(put, _)| put == &stale);
            if !kept && !changes.delete.contains(&stale) {
                changes.delete.push(stale);
            }
        }
    }
    Ok(changes)
}

/// The store names of a server's saved secret values.
pub fn secret_names(name: &str, server: &McpServer) -> Vec<String> {
    let mut names = Vec::new();
    match &server.transport {
        McpTransport::Stdio { env, .. } => names.extend(
            env.iter()
                .filter(|variable| variable.value_redacted)
                .map(|variable| SecretKey::Env { server: name, name: &variable.name }.store_name()),
        ),
        McpTransport::Http { headers, .. } => {
            // The server's own values (its first account's), then each other account's.
            let own = server.accounts.iter().filter(|account| account.values && account.id != kybern_protocol::MCP_FIRST_ACCOUNT);
            let accounts = std::iter::once(None).chain(own.map(|account| Some(account.id.as_str())));
            for account in accounts {
                names.extend(
                    headers
                        .iter()
                        .filter(|header| header.value_redacted)
                        .map(|header| SecretKey::Header { server: name, name: &header.name, account }.store_name()),
                );
            }
        }
    }
    if let Some(McpOAuthConfig::Manual { client_secret: Some(secret), .. }) = &server.oauth
        && secret.value_redacted
    {
        names.push(SecretKey::ClientSecret { server: name }.store_name());
    }
    names
}

/// A list a client saves holds at most [`MCP_MAX_SERVERS`] servers.
pub fn check_count(gateway: &McpGatewaySettings) -> Result<()> {
    ensure!(
        gateway.servers.len() <= MCP_MAX_SERVERS,
        "This machine has {MCP_MAX_SERVERS} servers, the most it can keep. Remove one first."
    );
    Ok(())
}

/// A server new to the list starts as "One per session" when it drives a browser (D4).
pub fn with_defaults(mut server: McpServer, is_new: bool) -> McpServer {
    if is_new && server.process == McpProcessMode::Shared && drives_a_browser(&server.transport) {
        server.process = McpProcessMode::PerSession;
    }
    server
}

/// D13: the first time the gateway is on, each server the Coordinator was allowed (`coordinator_mcp_servers`,
/// `*` for all) becomes a switch turned on in each project's Coordinator thread. A name the gateway's list
/// doesn't hold is added from the user's own harness configs (never a repository's `.mcp.json` or a
/// project-scoped entry, never a disabled one) when it needs no values entered. It is added switched off
/// in the list, so only the Coordinator threads get it. Afterwards the old setting is no longer read.
pub fn fold_coordinator(
    settings: &kybern_protocol::Settings,
    coordinators: &[String],
    found: &dyn Fn() -> Vec<kybern_protocol::McpFoundServer>,
) -> Option<McpGatewaySettings> {
    let gateway = &settings.mcp_gateway;
    if !gateway.enabled || gateway.coordinator_folded {
        return None;
    }
    let mut next = gateway.clone();
    next.coordinator_folded = true;
    let allowed: Vec<(ProviderKind, &String)> =
        settings.coordinator_mcp_servers.iter().flat_map(|(kind, names)| names.iter().map(move |name| (*kind, name))).collect();
    if allowed.is_empty() || coordinators.is_empty() {
        return Some(next);
    }
    let everything = allowed.iter().any(|(_, name)| name.as_str() == "*");
    let mut wanted: Vec<String> = if everything { next.servers.keys().cloned().collect() } else { Vec::new() };
    let found =
        if allowed.iter().any(|(_, name)| !next.servers.contains_key(name.as_str()) && name.as_str() != "*") { found() } else { vec![] };
    for (_, name) in &allowed {
        if name.as_str() == "*" || wanted.contains(name) {
            continue;
        }
        if !next.servers.contains_key(name.as_str()) {
            let candidate = found.iter().find(|server| {
                &server.name == *name
                    && server.values_to_enter.is_empty()
                    && server.unsupported.is_none()
                    && server.sources.iter().any(|source| source.project.is_none() && !source.disabled)
            });
            match candidate.and_then(|server| server.transport.clone()) {
                Some(transport) if valid_mcp_server_name(name) && next.servers.len() < MCP_MAX_SERVERS => {
                    let server = McpServer {
                        transport,
                        enabled: false,
                        share_with_machines: true,
                        in_sandboxes: None,
                        process: McpProcessMode::Shared,
                        oauth: None,
                        default_account: None,
                        accounts: vec![],
                    };
                    next.servers.insert(name.to_string(), with_defaults(server, true));
                }
                _ => {
                    tracing::info!(target: "kybern::mcp", server = %name, "the Coordinator's allowed server isn't one the gateway can add; skipped");
                    continue;
                }
            }
        }
        wanted.push(name.to_string());
    }
    for thread in coordinators {
        let choices: &mut BTreeMap<String, McpSelection> = next.threads.entry(thread.clone()).or_default();
        for name in &wanted {
            choices.entry(name.clone()).or_default().enabled = Some(true);
        }
    }
    Some(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stdio(command: &str) -> McpServer {
        McpServer {
            transport: McpTransport::Stdio { command: command.into(), args: vec![], cwd: None, env: vec![] },
            enabled: true,
            share_with_machines: true,
            in_sandboxes: None,
            process: McpProcessMode::Shared,
            oauth: None,
            default_account: None,
            accounts: vec![],
        }
    }

    #[test]
    fn a_new_secret_goes_to_the_store_and_a_kept_one_stays() {
        let mut server = McpServer {
            transport: McpTransport::Http {
                url: "https://x/mcp".into(),
                headers: vec![
                    McpVariable { name: "Authorization".into(), value: "Bearer abc".into(), secret: true, value_redacted: false },
                    McpVariable { name: "X-Team".into(), value: "core".into(), secret: false, value_redacted: false },
                ],
            },
            ..stdio("x")
        };
        let changes = externalize("linear", &mut server, "linear", None).unwrap();
        let McpTransport::Http { headers, .. } = &server.transport else { panic!() };
        assert_eq!((headers[0].value.as_str(), headers[0].value_redacted), ("", true));
        assert_eq!(headers[1].value, "core");
        assert_eq!(
            changes.put,
            vec![(SecretKey::Header { server: "linear", name: "Authorization", account: None }.store_name(), "Bearer abc".to_string())]
        );
        // Saved again as it came back: nothing changes in the store.
        let previous = server.clone();
        let changes = externalize("linear", &mut server, "linear", Some(&previous)).unwrap();
        assert!(changes.put.is_empty() && changes.delete.is_empty());
        // Turning secret off without a value can't keep the hidden one.
        let mut cleared = previous.clone();
        if let McpTransport::Http { headers, .. } = &mut cleared.transport {
            headers[0].secret = false;
        }
        assert!(externalize("linear", &mut cleared, "linear", Some(&previous)).is_err());
        // Removing the header deletes its stored value.
        let mut fewer = previous.clone();
        if let McpTransport::Http { headers, .. } = &mut fewer.transport {
            headers.remove(0);
        }
        let changes = externalize("linear", &mut fewer, "linear", Some(&previous)).unwrap();
        assert_eq!(changes.delete, vec![SecretKey::Header { server: "linear", name: "Authorization", account: None }.store_name()]);
    }

    #[test]
    fn checks_reject_names_and_addresses_people_would_regret() {
        assert!(check_server("github", &stdio("gh-mcp")).is_ok());
        assert!(check_server("GitHub", &stdio("gh-mcp")).is_err());
        assert!(check_server("kybern-x", &stdio("gh-mcp")).is_err());
        assert!(check_server("x", &stdio(" ")).is_err());
        let http = |url: &str| McpServer { transport: McpTransport::Http { url: url.into(), headers: vec![] }, ..stdio("x") };
        assert!(check_server("x", &http("ftp://x")).is_err());
        assert!(check_server("x", &http("https://x/mcp")).is_ok());
        let keyed = |url: &str| McpServer {
            transport: McpTransport::Http {
                url: url.into(),
                headers: vec![McpVariable { name: "X-Api-Key".into(), value: String::new(), secret: true, value_redacted: true }],
            },
            ..stdio("x")
        };
        assert!(check_server("x", &keyed("http://mcp.example.com/mcp")).is_err());
        assert!(check_server("x", &keyed("http://127.0.0.1:3000/mcp")).is_ok());
        assert!(check_server("x", &keyed("https://mcp.example.com/mcp")).is_ok());
        assert!(check_server("x", &http("http://mcp.example.com/mcp")).is_ok(), "no key: nothing to protect");
    }

    #[test]
    fn browser_servers_start_as_one_per_session() {
        let mut playwright = stdio("npx");
        if let McpTransport::Stdio { args, .. } = &mut playwright.transport {
            args.push("@playwright/mcp@latest".into());
        }
        assert_eq!(with_defaults(playwright.clone(), true).process, McpProcessMode::PerSession);
        assert_eq!(with_defaults(playwright, false).process, McpProcessMode::Shared);
        assert_eq!(with_defaults(stdio("memory"), true).process, McpProcessMode::Shared);
    }

    /// D13: only the user's own enabled configs can add a server, it stays off in the list, and only the
    /// Coordinator threads turn it on. A cloned repository's `.mcp.json` never adds one.
    #[test]
    fn the_coordinator_allow_list_carries_over_once() {
        let mut settings = kybern_protocol::Settings::default();
        settings.mcp_gateway.enabled = true;
        settings.mcp_gateway.servers.insert("memory".into(), stdio("mem"));
        settings.mcp_gateway.servers.insert("github".into(), stdio("gh"));
        settings
            .coordinator_mcp_servers
            .insert(ProviderKind::ClaudeCode, vec!["memory".into(), "docs".into(), "missing".into(), "repo".into(), "off".into()]);
        let source = |project: Option<&str>, disabled: bool| kybern_protocol::McpFoundSource {
            agent: "Claude".into(),
            provider: Some(ProviderKind::ClaudeCode),
            file: project.map_or("~/.claude.json".into(), |folder| format!("{folder}/.mcp.json")),
            project: project.map(str::to_string),
            disabled,
        };
        let server = |name: &str, values_to_enter: Vec<String>, sources| kybern_protocol::McpFoundServer {
            name: name.into(),
            transport: Some(McpTransport::Http { url: format!("https://{name}/mcp"), headers: vec![] }),
            unsupported: None,
            values_to_enter,
            dropped: vec![],
            sources,
            added: false,
        };
        let found = || {
            vec![
                // A repository's server comes first and has the user-level name: never the candidate.
                server("docs", vec![], vec![source(Some("~/src/cloned"), false)]),
                server("docs", vec![], vec![source(None, false)]),
                server("missing", vec!["Authorization header".into()], vec![source(None, false)]),
                server("repo", vec![], vec![source(Some("~/src/cloned"), false)]),
                server("off", vec![], vec![source(None, true)]),
            ]
        };
        let next = fold_coordinator(&settings, &["lead".into()], &found).unwrap();
        assert!(next.coordinator_folded);
        let lead = &next.threads["lead"];
        assert_eq!(lead.keys().collect::<Vec<_>>(), vec!["docs", "memory"]);
        assert!(lead.values().all(|choice| choice.enabled == Some(true)));
        let docs = &next.servers["docs"];
        assert_eq!(docs.transport, McpTransport::Http { url: "https://docs/mcp".into(), headers: vec![] });
        assert!(!docs.enabled, "an added server is on only in the Coordinator threads");
        assert!(next.servers["memory"].enabled, "a server already in the list keeps its switch");
        for skipped in ["missing", "repo", "off"] {
            assert!(!next.servers.contains_key(skipped), "{skipped}");
        }
        assert!(next.projects.is_empty());
        settings.mcp_gateway = next;
        assert!(fold_coordinator(&settings, &["lead".into()], &found).is_none());
    }
}
