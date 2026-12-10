//! Agents proposing MCP servers for the gateway (design `mcp-gateway` section 11, D14):
//! `kybern_mcp_propose` raises a daemon-owned card ([`MCP_PROPOSAL_TOOL`]) built like `kybern_schedule`'s, and
//! `kybern_mcp_found` lists the servers the harness configs name, read only.
//!
//! **Only the user approves.** The card is answered through `approvals.respond` alone, in every permission
//! mode, Full access included: Full access allows only a provider's own pending permission requests
//! (`allow_waiting_permissions`), never a daemon card, and no agent can answer it for the user
//! (`ApprovalRequest::agent_answerable`). Approving adds the server to this machine's list, turns it on for
//! the thread, and asks for a sign-in in a Sign in card where the server wants one. The thread's session
//! picks it up at its next turn (the gateway's routes are part of its identity). A card left open when the
//! turn ends closes unanswered, as a schedule proposal does; a retry with the same arguments in the same
//! turn finds the same card.
//!
//! Both tools exist only while the gateway is on, for agent threads (not provider subagents or inbound
//! threads), at most [`PER_TURN`] proposals a turn.

use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use kybern_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use kybern_protocol::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{DaemonAnswer, LiveSession, Orchestrator};
use crate::app_tools::parse;
use crate::mcp_gateway::catalog;
use crate::mcp_gateway::propose::{self, Added, Plan, ProposeArgs};

pub(crate) const PROPOSE_TOOL: &str = "kybern_mcp_propose";
pub(crate) const FOUND_TOOL: &str = "kybern_mcp_found";
pub(crate) const TOOLS: [&str; 2] = [PROPOSE_TOOL, FOUND_TOOL];
/// Distinct proposals one turn may make.
const PER_TURN: usize = 3;
/// How long a check of a new server's sign-in may take before the tool answers.
const SIGN_IN_CHECK: Duration = Duration::from_secs(8);
const KEY_PREFIX: &str = "mcp-proposal:";

pub(crate) fn is_tool(name: &str) -> bool {
    TOOLS.contains(&name)
}

/// Whether `thread`'s agent gets the tools while the gateway is on: not a provider subagent's thread, not an
/// inbound thread.
pub(crate) fn offered_to(thread: &Thread) -> bool {
    thread.subagent.is_none() && thread.inbound.is_none()
}

/// The proposal waits for the user, as `kybern_schedule` does.
pub(crate) fn call_budget(name: &str) -> Option<Duration> {
    (name == PROPOSE_TOOL).then_some(Duration::from_secs(65))
}

pub(crate) fn tool_definitions() -> Vec<kybern_drivers::NativeToolDefinition> {
    use kybern_drivers::NativeToolDefinition;
    let mut ids: Vec<Value> = catalog::CATALOG.iter().map(|entry| json!(entry.id)).collect();
    ids.push(Value::Null);
    let references = json!({"type": ["object", "null"], "additionalProperties": {"type": "string"}});
    vec![
        NativeToolDefinition {
            name: PROPOSE_TOOL.into(),
            description: concat!(
                "Propose an MCP server for the user's MCP gateway, so agents in Kybern can use its tools. The user sees exactly what would be added in a card and approves or dismisses it; the call waits for them. ",
                "For a known service pass catalog_id: Kybern uses the catalog's verified address, so never guess a URL. found adds a server from kybern_mcp_found. Otherwise pass name with url (Streamable HTTP) or command, args and env. ",
                "Never put a key or token in a value: headers and env take ${NAME} references the user sets, and services that sign in do so after approval. ",
                "Result: {status: added, dismissed or already_listed, name}. Its tools reach agents from the next turn. If the call says it is still waiting, call again with exactly the same arguments."
            )
            .into(),
            input_schema: json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "catalog_id": {"type": ["string", "null"], "enum": ids, "description": "A service from Kybern's catalog."},
                    "found": {"type": ["string", "null"], "description": "The name of a server kybern_mcp_found lists."},
                    "name": {"type": ["string", "null"], "maxLength": 48, "description": "Its name in the list: lowercase letters, digits, - and _. Default for catalog_id and found: theirs."},
                    "url": {"type": ["string", "null"], "description": "A Streamable HTTP server's full https:// address."},
                    "headers": references.clone(),
                    "command": {"type": ["string", "null"], "description": "The program that starts a stdio server, such as npx."},
                    "args": {"type": ["array", "null"], "items": {"type": "string"}},
                    "env": references,
                    "reason": {"type": "string", "maxLength": 280, "description": "One line on why the user needs it, shown in the card."}
                },
                "required": ["reason"]
            }),
        },
        NativeToolDefinition {
            name: FOUND_TOOL.into(),
            description: concat!(
                "List the MCP servers configured in the user's agents on this computer (Claude, Codex, Cursor and others), read only: name, where it is configured, its address or command, and the names of what it reads, never their values. ",
                "Propose one for the gateway with kybern_mcp_propose and found."
            )
            .into(),
            input_schema: json!({"type": "object", "additionalProperties": false, "properties": {}, "required": []}),
        },
    ]
}

fn digest(value: &Value) -> String {
    let bytes = Sha256::digest(serde_json::to_vec(value).unwrap_or_default());
    bytes.iter().take(12).map(|byte| format!("{byte:02x}")).collect()
}

/// What the card's title calls the server: the catalog's name, else the list name.
fn display_name(input: &McpProposalInput) -> &str {
    input.catalog.as_ref().map(|entry| entry.name.as_str()).unwrap_or(&input.name)
}

impl Orchestrator {
    /// Run one of the MCP gateway tools for the agent of `thread`.
    pub(super) async fn execute_mcp_proposal_tool(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &std::sync::Arc<LiveSession>,
        name: &str,
        arguments: Value,
    ) -> Result<Value> {
        ensure!(offered_to(thread), "MCP servers can't be proposed from this thread.");
        ensure!(self.mcp_gateway_on(), "The MCP gateway is off. Ask the user to turn it on in Settings → Tools.");
        match name {
            FOUND_TOOL => {
                let _: serde_json::Map<String, Value> = parse(arguments)?;
                let gateway = self.inner.settings.get().mcp_gateway;
                let store = self.inner.store.clone();
                let servers = tokio::task::spawn_blocking(move || propose::found_here(&store, &gateway)).await?;
                Ok(json!({ "servers": servers.iter().map(propose::found_row).collect::<Vec<_>>() }))
            }
            PROPOSE_TOOL => self.propose_mcp_server(thread, turn_id, live, parse(arguments)?).await,
            _ => bail!("unknown Kybern MCP tool: {name}"),
        }
    }

    async fn propose_mcp_server(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &std::sync::Arc<LiveSession>,
        args: ProposeArgs,
    ) -> Result<Value> {
        let gateway = self.inner.settings.get().mcp_gateway;
        let reads_configs = args.found.is_some();
        let store = self.inner.store.clone();
        let listed = gateway.clone();
        let plan = tokio::task::spawn_blocking(move || {
            propose::plan(args, &listed, || if reads_configs { propose::found_here(&store, &listed) } else { Vec::new() })
        })
        .await??;
        let input = match plan {
            Plan::Listed { name } => {
                return Ok(json!({
                    "status": "already_listed",
                    "name": name,
                    "message": format!("{name} is already in the gateway's list. If its tools don't reach you, ask the user to turn it on for this thread."),
                }));
            }
            Plan::Ask(input) => *input,
        };
        let key = format!("{KEY_PREFIX}{}", digest(&json!([&input.name, &input.server])));
        {
            let approvals = live.daemon_approvals.lock().await;
            let others =
                approvals.values().filter(|card| card.turn_id == turn_id && card.key.starts_with(KEY_PREFIX) && card.key != key).count();
            ensure!(
                others < PER_TURN,
                "You proposed {PER_TURN} servers this turn, the most one turn may. Wait for the user's next message."
            );
        }
        let summary = format!("Add {} to the MCP gateway?", display_name(&input));
        let (_, answer) = self
            .ask_daemon_approval(thread.id, turn_id, live, key, MCP_PROPOSAL_TOOL, serde_json::to_value(&input)?, summary, None)
            .await?;
        match answer {
            DaemonAnswer::Decided(ApprovalDecision::Deny { .. }) => Ok(json!({
                "status": "dismissed",
                "name": input.name,
                "note": "The user dismissed it. Don't propose it again unless they ask."
            })),
            DaemonAnswer::Decided(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => {
                self.approve_mcp_server(thread, &input).await
            }
            DaemonAnswer::Decided(ApprovalDecision::Submit { .. }) => {
                bail!("The card's answer couldn't be read. Nothing was added; propose it again.")
            }
            DaemonAnswer::TurnEnded => bail!("The turn ended before the user answered. Nothing was added."),
            DaemonAnswer::Pending => bail!(
                "Still waiting for the user to answer the card. It stays open; call kybern_mcp_propose again with exactly the same arguments after they answer."
            ),
        }
    }

    /// The user approved the card: add the server, turn it on for the thread, and ask for a sign-in where it needs one.
    async fn approve_mcp_server(&self, thread: &Thread, input: &McpProposalInput) -> Result<Value> {
        let thread_key = thread.id.to_string();
        let saved = self.inner.settings.update_with(|settings, _| {
            let mut next = settings.clone();
            let added = propose::add(&mut next.mcp_gateway, &thread_key, input)?;
            Ok(Some((next, added)))
        });
        let added = match saved {
            Ok(Some((_, added))) => added,
            Ok(None) => Added::AlreadyListed,
            Err(error) => {
                // The card already reads as approved, so the thread says what happened and what to do.
                let message = format!("{error:#}");
                let problem = Problem::new(ProblemKind::InvalidInput, message.clone())
                    .with_subject("mcp_server")
                    .with_copy(format!("{} wasn't added", display_name(input)), message.clone())
                    .with_action(ProblemAction::new("open_tools_settings", "Open Settings").with_params(json!({ "server": input.name })));
                let _ = self.emit(
                    thread.id,
                    None,
                    EventPayload::ProviderNotice {
                        level: NoticeLevel::Warning,
                        text: format!("{} wasn't added", display_name(input)),
                        data: None,
                        problem: Some(problem),
                    },
                );
                return Err(anyhow!("The user approved, but {} couldn't be added: {message}", input.name));
            }
        };
        let signing_in = match self.inner.native_tools.as_ref() {
            Some(native) => {
                let runtime = native.mcp();
                runtime.server_changed(&input.name);
                let wants_sign_in = self.mcp_wants_sign_in(&runtime, input).await;
                if wants_sign_in {
                    self.mcp_sign_in_card(thread.id, &input.name);
                }
                wants_sign_in
            }
            None => false,
        };
        let already = if added == Added::AlreadyListed { " (it was already in the list)" } else { "" };
        let next = if signing_in {
            "It needs a sign-in first: the user signs in from the card in this thread. Its tools reach agents from the next turn after that."
        } else {
            "Its tools reach agents from the next turn."
        };
        Ok(json!({
            "status": "added",
            "name": input.name,
            "message": format!("Added {} to the MCP gateway and turned it on for this thread{already}. {next}", input.name),
        }))
    }

    /// Whether a server just added needs a sign-in Kybern doesn't hold, as Settings → Tools decides it: its
    /// `initialize` is refused and it offers an OAuth sign-in. One that answers anonymously never asks, even when it
    /// offers a sign-in; a server with its own key never does.
    async fn mcp_wants_sign_in(&self, runtime: &crate::mcp_gateway::McpRuntime, input: &McpProposalInput) -> bool {
        let McpTransport::Http { headers, .. } = &input.server.transport else { return false };
        if headers.iter().any(|header| header.name.eq_ignore_ascii_case("authorization")) {
            return false;
        }
        let Ok(target) = crate::mcp_gateway::signin::oauth_target_in(&self.inner.settings.get(), &input.name) else { return false };
        if runtime.oauth.holds_token(&target) {
            return false;
        }
        matches!(
            tokio::time::timeout(SIGN_IN_CHECK, runtime.oauth.status(&target)).await,
            Ok(crate::mcp_gateway::oauth::OAuthStatus::SignedOut)
        )
    }
}
