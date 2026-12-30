//! The settings of this machine that an agent in a sandbox runs with as well. A box asks for them with each session it
//! starts ([`crate::mcp_gateway::boxed::Request::Session`]).
//!
//! Only what is named here goes there: when to compact and what to answer an offer to, the project's brief, the cache
//! length of a delegated Claude agent, and the variables in [`travels`]. Credentials have their own way
//! (`sandbox/sign_in`), and a path or a program of this machine means nothing in a box.

use std::collections::BTreeMap;

use kybern_drivers::claude_context;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::*;
use crate::mcp_gateway::boxed::on_the_internet;

/// What a session in a box starts with.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct SandboxAgentSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_compaction: Option<IdleCompaction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_compact_tokens: Option<u64>,
    /// The project's brief and the list of its notes, for a thread that gets them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

/// Where Claude Code and Codex send their requests.
const ADDRESSES: [&str; 2] = ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"];

/// The variables that change how an agent works and say nothing about this machine. One that isn't here stays here.
fn travels(kind: ProviderKind) -> &'static [&'static str] {
    match kind {
        ProviderKind::ClaudeCode => &[
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_MODEL",
            "ANTHROPIC_SMALL_FAST_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_DEFAULT_FABLE_MODEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
            "CLAUDE_CODE_EFFORT_LEVEL",
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
            "MAX_THINKING_TOKENS",
            "CLAUDE_CODE_DISABLE_1M_CONTEXT",
            claude_context::CACHE_TTL_ENV,
            "DISABLE_PROMPT_CACHING",
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
            "DISABLE_AUTO_COMPACT",
            "BASH_DEFAULT_TIMEOUT_MS",
            "BASH_MAX_TIMEOUT_MS",
            "BASH_MAX_OUTPUT_LENGTH",
            "MCP_TIMEOUT",
            "MCP_TOOL_TIMEOUT",
            "MAX_MCP_OUTPUT_TOKENS",
            "ENABLE_TOOL_SEARCH",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
            "DISABLE_TELEMETRY",
            "DISABLE_ERROR_REPORTING",
            "KYBERN_CLAUDE_TOOL_PLUGIN",
        ],
        ProviderKind::Codex => &["OPENAI_BASE_URL"],
        ProviderKind::Opencode => {
            &["OPENCODE_DISABLE_AUTOCOMPACT", "OPENCODE_DISABLE_PRUNE", "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"]
        }
        _ => &[],
    }
}

/// Whether `value` of a variable that travels means the same in a box and gives nothing away: a number, a switch, a
/// model's name, or the address of a server on the internet.
fn means_the_same(name: &str, value: &str) -> bool {
    if ADDRESSES.contains(&name) {
        return reqwest::Url::parse(value).is_ok_and(|url| {
            matches!(url.scheme(), "https" | "http")
                && url.host_str().is_some_and(on_the_internet)
                && (url.username(), url.password(), url.query(), url.fragment()) == ("", None, None, None)
        });
    }
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '/' | '[' | ']' | '@');
    !value.is_empty()
        && value.len() <= 200
        && value.starts_with(|c: char| c.is_ascii_alphanumeric())
        && value.chars().all(plain)
        && !value.starts_with(crate::secret_store::REFERENCE_PREFIX)
        && kybern_drivers::account_auth::redact(value) == value
}

impl Orchestrator {
    /// The variables of this machine for `kind`'s sessions in boxes: the account's, else the daemon's own, as here.
    fn sandbox_env(&self, kind: ProviderKind, account: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        let value = |name: &str| account.get(name).cloned().or_else(|| std::env::var(name).ok());
        travels(kind)
            .iter()
            .filter_map(|name| Some((name.to_string(), value(name)?.trim().to_string())))
            .filter(|(name, value)| means_the_same(name, value))
            .collect()
    }

    /// The address that `kind` sends its requests to instead of its maker's, when boxes use it as well.
    pub(crate) fn sandbox_address(&self, kind: ProviderKind) -> Option<String> {
        let provider = self.inner.settings.get().providers.get(&kind).cloned().unwrap_or_default();
        let env = self.sandbox_env(kind, &provider.env);
        ADDRESSES.iter().find_map(|name| env.get(*name).cloned())
    }

    /// What a session of `thread` in its box starts with. `own_key`: it signs in with an API key the user gave Kybern
    /// for sandboxes. Any other sign-in is only for the agent's maker, so it is never sent to another address.
    pub(crate) async fn sandbox_settings(&self, thread: &Thread, own_key: bool) -> Result<SandboxAgentSettings> {
        let kind = thread.provider.kind;
        let settings = self.inner.settings.get();
        let account = self.account_environment(thread)?;
        let mut env = self.sandbox_env(kind, &account);
        if !own_key {
            env.retain(|name, _| !ADDRESSES.contains(&name.as_str()));
        }
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("Project not found"))?;
        if kind == ProviderKind::ClaudeCode
            && thread.delegation.is_some()
            && let Some(ttl) = claude_context::delegated_child_cache_ttl(&account, Path::new(&project.path))
        {
            env.insert(claude_context::CACHE_TTL_ENV.into(), ttl.into());
        }
        self.warm_stale_flags(thread.project_id).await;
        Ok(SandboxAgentSettings {
            idle_compaction: Some(settings.idle_compaction_for(&thread.provider)),
            auto_compact_tokens: settings.compaction.auto_compact_tokens.get(&kind).copied(),
            instructions: self.session_instructions(thread)?.map(|instructions| instructions.text),
            env,
        })
    }

    /// Changes when a session in a box would start with other variables: one that runs is then started anew, as here.
    pub(crate) fn sandbox_settings_mark(&self, thread: &Thread) -> Result<String> {
        let env = self.sandbox_env(thread.provider.kind, &self.account_environment(thread)?);
        let bytes = Sha256::digest(serde_json::to_vec(&env)?);
        Ok(bytes[..8].iter().map(|byte| format!("{byte:02x}")).collect())
    }

    /// In a box: what the home machine said about compaction becomes this daemon's own setting for the agent.
    pub(super) fn take_sandbox_compaction(&self, provider: &ProviderInstance, given: &SandboxAgentSettings) -> Result<()> {
        // A home machine that is older says nothing.
        let Some(idle) = given.idle_compaction else { return Ok(()) };
        let tokens = given.auto_compact_tokens.filter(|tokens| (MIN_AUTO_COMPACT_TOKENS..=MAX_AUTO_COMPACT_TOKENS).contains(tokens));
        self.inner.settings.update(|settings| {
            let mut settings = settings.clone();
            settings.providers.entry(provider.kind).or_default().idle_compaction.insert(provider.instance.clone(), idle);
            match tokens {
                Some(tokens) => settings.compaction.auto_compact_tokens.insert(provider.kind, tokens),
                None => settings.compaction.auto_compact_tokens.remove(&provider.kind),
            };
            Some((settings, ()))
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_values_that_mean_the_same_in_a_box_leave_this_machine() {
        for (name, value) in [
            ("ANTHROPIC_BASE_URL", "https://gateway.example.com/anthropic"),
            ("ANTHROPIC_MODEL", "claude-opus-5-6[1m]"),
            ("CLAUDE_CODE_SUBAGENT_MODEL", "anthropic/claude-haiku-5-5"),
            ("KYBERN_CLAUDE_TOOL_PLUGIN", "0"),
        ] {
            assert!(means_the_same(name, value), "{name}={value}");
        }
        for (name, value) in [
            ("ANTHROPIC_BASE_URL", "http://localhost:4000"),
            ("ANTHROPIC_BASE_URL", "http://10.0.0.4"),
            ("ANTHROPIC_BASE_URL", "https://me:made-up@gateway.example.com"),
            ("ANTHROPIC_BASE_URL", "https://gateway.example.com/?key=made-up"),
            ("ANTHROPIC_BASE_URL", "unix:///run/gateway.sock"),
            ("ANTHROPIC_MODEL", "/Users/me/models/one"),
            ("ANTHROPIC_MODEL", "~/one"),
            ("ANTHROPIC_MODEL", "kybern-secret:provider.claude-code.ANTHROPIC_MODEL"),
            ("ANTHROPIC_MODEL", "sk-ant-api03-made-up-made-up-made-up"),
            ("ANTHROPIC_MODEL", ""),
        ] {
            assert!(!means_the_same(name, value), "{name}={value}");
        }
        for kind in ProviderKind::ALL {
            for name in travels(kind) {
                let secret = ["KEY", "SECRET", "PASSWORD", "AUTH", "HEADERS"].iter().any(|word| name.contains(word));
                assert!(!secret && !crate::provider_accounts::credential_keys(kind).contains(name), "{name}");
            }
        }
    }
}
