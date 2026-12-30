//! The models an agent offers in a sandbox. The home machine's own list is the wrong one there: the agent may not be
//! installed here, or be signed in with another key. So a box says what its agent's driver lists with the sign-in it was
//! given ([`in_box`]), and the home machine keeps the last answer for each agent ([`keep`]) for
//! `sandboxes.sign_ins.list`. Reading it never wakes or makes a box.
//!
//! ```text
//! home: give the box an agent's sign-in ─> box.prepare Models ─> box: the driver's list ─> home: bound it, keep it
//! ```
//!
//! What a box says is untrusted: the list is cut to [`MOST_MODELS`] and [`MOST_BYTES`], every text to a short line.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use kybern_protocol::*;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::fill::BoxTask;
use super::link::Link;
use super::project_files::Target;
use crate::state::AppState;

/// The most models kept for one agent. OpenCode and Oh My Pi list every model of OpenRouter, a few hundred.
pub const MOST_MODELS: usize = 1_000;
/// The most bytes the kept list of one agent takes, as JSON.
pub const MOST_BYTES: usize = 1024 * 1024;
const MOST_ID: usize = 200;
const MOST_NAME: usize = 200;
const MOST_DESCRIPTION: usize = 500;
const MOST_VALUES: usize = 32;
const MOST_PARAMETERS: usize = 8;
const MOST_VARIANTS: usize = 128;
/// How long the home machine waits for a box's list.
const WAIT: Duration = Duration::from_secs(120);

/// A box's answer to [`BoxTask::Models`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BoxModels {
    pub models: Vec<ProviderModel>,
}

/// What the home machine keeps for one agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Known {
    pub models: Vec<ProviderModel>,
    pub default_model: Option<String>,
    /// The service of the box that said it.
    pub service: String,
    /// Whether the agent used its sign-in at that service rather than Kybern's.
    pub service_sign_in: bool,
    /// The version of the agent's sign-in record then: another sign-in can have other models.
    pub version: i64,
    pub at: DateTime<Utc>,
}

fn key(agent: ProviderKind) -> String {
    format!("sandbox_models:{}", agent.as_str())
}

/// The last answer with one sign-in: the one at `service`, or Kybern's.
fn key_by(agent: ProviderKind, service: Option<&str>) -> String {
    format!("{}:{}", key(agent), service.map_or("kybern".into(), |service| format!("at:{service}")))
}

// ---- at home ----

/// The models of `agent` from the last box that said, while the sign-in it said them with is the one here. `version`
/// is that of the agent's record now.
pub fn known(state: &AppState, agent: ProviderKind, version: i64) -> Option<Known> {
    read(state, &key(agent), version)
}

/// What is known for each sign-in of `agent`: Kybern's, and those at `services`.
pub fn by_sign_in(state: &AppState, agent: ProviderKind, version: i64, services: &[&str]) -> Vec<SandboxSignInModels> {
    let from = std::iter::once(None).chain(services.iter().copied().map(Some));
    let known = from.filter_map(|service| {
        let Known { models, default_model, .. } = read(state, &key_by(agent, service), version)?;
        Some(SandboxSignInModels { service: service.map(str::to_string), models, default_model })
    });
    known.collect()
}

fn read(state: &AppState, key: &str, version: i64) -> Option<Known> {
    let text = state.store.meta_get(key).ok()??;
    let known: Known = serde_json::from_str(&text).ok()?;
    let same_sign_in = known.version == version && (!known.service_sign_in || state.sandboxes.is_connected(&known.service));
    same_sign_in.then_some(known)
}

/// Keep what a box of `service` said about `agent`'s models.
pub fn keep(state: &AppState, agent: ProviderKind, service: &str, service_sign_in: bool, version: i64, said: BoxModels) -> Result<()> {
    let models = bounded(said.models);
    let default_model = models.iter().find(|model| model.is_default).map(|model| model.id.clone());
    let known = Known { models, default_model, service: service.into(), service_sign_in, version, at: Utc::now() };
    let text = serde_json::to_string(&known)?;
    state.store.meta_set(&key_by(agent, service_sign_in.then_some(service)), &text)?;
    state.store.meta_set(&key(agent), &text)
}

/// Ask the box for `agent`'s models in the background, now that it has `sign_in`, and keep the answer. A box too old to
/// know the question, or one that doesn't answer, leaves what was known as it was.
pub fn ask_soon(state: &AppState, link: &Arc<Link>, box_id: Uuid, thread: ThreadId, agent: ProviderKind, sign_in: &BoxAgentSignIn) {
    let service_sign_in = match sign_in {
        BoxAgentSignIn::Service => true,
        BoxAgentSignIn::Login { .. } => false,
        BoxAgentSignIn::Gone => return,
    };
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    // Before the box answers: a sign-in changed meanwhile is another one.
    let version = super::sign_in::version_of(state, agent);
    let (state, link) = (state.clone(), link.clone());
    tokio::spawn(async move {
        let target = Target { link, box_id, thread: Some(thread), project_dir: String::new() };
        let asked = tokio::time::timeout(WAIT, target.ask::<BoxModels>(&state, BoxTask::Models { thread, agent })).await;
        let said = match asked {
            Ok(Ok(said)) => said,
            Ok(Err(error)) => {
                tracing::debug!(target: "kybern::sandbox", %box_id, agent = agent.as_str(), ?error, "a box didn't say which models its agent has");
                return;
            }
            Err(_) => return,
        };
        if let Err(error) = keep(&state, agent, &row.service, service_sign_in, version, said) {
            tracing::warn!(target: "kybern::sandbox", agent = agent.as_str(), error = format!("{error:#}"), "could not keep a sandbox's models");
        }
    });
}

/// At most [`MOST_MODELS`] in at most [`MOST_BYTES`], each with short texts and lists and nothing that controls a
/// terminal.
pub fn bounded(models: Vec<ProviderModel>) -> Vec<ProviderModel> {
    let mut kept = Vec::new();
    let mut bytes = 2;
    for model in models.into_iter().take(MOST_MODELS) {
        let model = bound_model(model);
        if model.id.is_empty() {
            continue;
        }
        bytes += serde_json::to_vec(&model).map_or(usize::MAX, |json| json.len()) + 1;
        if bytes > MOST_BYTES {
            break;
        }
        kept.push(model);
    }
    kept
}

fn bound_model(model: ProviderModel) -> ProviderModel {
    let values = |list: Vec<String>| list.into_iter().take(MOST_VALUES).map(|value| line(value, MOST_ID)).collect::<Vec<_>>();
    ProviderModel {
        id: line(model.id, MOST_ID),
        display_name: line(model.display_name, MOST_NAME),
        resolved_id: model.resolved_id.map(|id| line(id, MOST_ID)),
        description: model.description.map(|text| line(text, MOST_DESCRIPTION)),
        provider: model.provider.map(|text| line(text, MOST_NAME)),
        efforts: values(model.efforts),
        default_effort: model.default_effort.map(|effort| line(effort, MOST_ID)),
        is_default: model.is_default,
        parameters: model
            .parameters
            .into_iter()
            .take(MOST_PARAMETERS)
            .map(|parameter| ModelParameter {
                id: line(parameter.id, MOST_ID),
                label: line(parameter.label, MOST_NAME),
                values: parameter
                    .values
                    .into_iter()
                    .take(MOST_VALUES)
                    .map(|value| ModelParameterValue { value: line(value.value, MOST_ID), label: line(value.label, MOST_NAME) })
                    .collect(),
                default: line(parameter.default, MOST_ID),
            })
            .collect(),
        variants: model
            .variants
            .into_iter()
            .take(MOST_VARIANTS)
            .map(|variant| ModelVariant {
                id: line(variant.id, MOST_ID),
                params: variant
                    .params
                    .into_iter()
                    .take(MOST_PARAMETERS)
                    .map(|(key, value)| (line(key, MOST_ID), line(value, MOST_ID)))
                    .collect(),
                efforts: values(variant.efforts),
                default_effort: variant.default_effort.map(|effort| line(effort, MOST_ID)),
            })
            .collect(),
    }
}

/// One line of at most `most` bytes, without control characters.
fn line(text: String, most: usize) -> String {
    let mut out = String::with_capacity(text.len().min(most));
    for char in text.chars().filter(|char| !char.is_control()) {
        if out.len() + char.len_utf8() > most {
            break;
        }
        out.push(char);
    }
    out
}

// ---- in the box ----

/// [`BoxTask::Models`]: what `agent`'s driver lists here, signed in as its sessions for `thread` are.
pub async fn in_box(state: &AppState, thread: ThreadId, agent: ProviderKind) -> Result<BoxModels> {
    anyhow::ensure!(SANDBOX_AGENTS.contains(&agent), "{agent} doesn't run in sandboxes");
    let driver = state.drivers.get(agent).context("this box has no driver for the agent")?;
    let mut context = crate::provider_accounts::context(state, &ProviderInstance::default_for(agent))?;
    let handle = match state.orchestrator.box_logins() {
        Some(logins) => logins.into_session(thread, agent, &mut context.env).await?,
        None => None,
    };
    let status = driver.probe_with_context(&context).await;
    if let Some(handle) = handle {
        kybern_drivers::login_lend::unregister(&handle);
    }
    Ok(BoxModels { models: status.models })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str) -> ProviderModel {
        ProviderModel {
            id: id.into(),
            display_name: id.into(),
            resolved_id: None,
            description: None,
            provider: None,
            efforts: vec![],
            default_effort: None,
            is_default: false,
            parameters: vec![],
            variants: vec![],
        }
    }

    #[test]
    fn a_sandboxs_model_list_is_bounded_in_count_size_and_text() {
        let many: Vec<_> = (0..MOST_MODELS + 50).map(|n| model(&format!("model-{n}"))).collect();
        assert_eq!(bounded(many).len(), MOST_MODELS);

        let mut wild = model(&format!("{}\u{1b}[31m{}", "a".repeat(10), "é".repeat(500)));
        wild.description = Some("line one\nline two\u{7}".repeat(100));
        wild.efforts = (0..1_000).map(|n| n.to_string()).collect();
        wild.variants = (0..1_000)
            .map(|n| ModelVariant { id: n.to_string(), params: Default::default(), efforts: vec![], default_effort: None })
            .collect();
        let wild = bounded(vec![wild, model("\u{0}\u{1}")]);
        // Nothing is left of an id that was only control characters.
        assert_eq!(wild.len(), 1);
        let wild = &wild[0];
        assert!(wild.id.len() <= MOST_ID && wild.id.starts_with("aaaaaaaaaa[31m") && !wild.id.contains('\u{1b}'));
        let description = wild.description.as_deref().unwrap();
        assert!(description.len() <= MOST_DESCRIPTION && !description.chars().any(char::is_control));
        assert_eq!((wild.efforts.len(), wild.variants.len()), (MOST_VALUES, MOST_VARIANTS));

        // Large models stop at the size limit.
        let large: Vec<_> = (0..MOST_MODELS)
            .map(|n| {
                let mut one = model(&n.to_string());
                one.variants = (0..MOST_VARIANTS)
                    .map(|v| ModelVariant {
                        id: "v".repeat(MOST_ID) + &v.to_string(),
                        params: Default::default(),
                        efforts: vec![],
                        default_effort: None,
                    })
                    .collect();
                one
            })
            .collect();
        let large = bounded(large);
        assert!(!large.is_empty() && large.len() < MOST_MODELS);
        assert!(serde_json::to_vec(&large).unwrap().len() <= MOST_BYTES);
    }
}
