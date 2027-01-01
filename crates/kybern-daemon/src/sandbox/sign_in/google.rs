//! Antigravity's Google sign-in in boxes. `agy` takes nothing else than a login that renews itself, so this one is in a
//! file of the box ([`put`]) from the first session of an Antigravity thread there until the last such thread is archived.
//! Everything in the box can read it: the box is the boundary.
//!
//! Each `agy` renews it for itself and saves the new access token into that file. The part that renews it normally stays
//! the same. Should Google ever hand out another one, `agy` saves that too, and the one kept at home would be the old one,
//! with which the next box could fail. So home asks the box after a turn ([`bring_home`]). A box can say anything, and one
//! that puts its own account into all others would read what they do, so home first lets its own `agy` renew what it got
//! and asks Google whose it is.

use std::path::Path;

use kybern_drivers::antigravity::{account, google_login as agy, google_login::GoogleLogin};
use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use serde_json::Value;
use uuid::Uuid;

use super::super::link::{Link, LinkError};
use super::{Credential, change, parse, record_of};
use crate::state::AppState;

const AGENT: ProviderKind = ProviderKind::Antigravity;
/// `sandbox_boxes.data`: [`GoogleLogin::mark`] of the sign-in the box was given. Absent: it has none.
const GIVEN: &str = "google_given";

pub fn given(row: &SandboxBoxRow) -> Option<&str> {
    row.data[GIVEN].as_str()
}

/// The box was given `sign_in` for Antigravity.
pub fn note_given(state: &AppState, row: &SandboxBoxRow, sign_in: &BoxAgentSignIn) -> anyhow::Result<()> {
    let mark = match sign_in {
        BoxAgentSignIn::Login { login: SandboxAgentLogin::Google { login } } => GoogleLogin::parse(&login.0).map(|login| login.mark()),
        _ => None,
    };
    if mark.as_deref() != given(row) {
        state.store.sandbox_box_update(row.id, |row| row.data[GIVEN] = mark.into())?;
    }
    Ok(())
}

/// [`bring_home`] after a turn, while the box's events go on.
pub fn bring_home_soon(state: &AppState, box_id: Uuid) {
    let Some(link) = state.sandboxes.open_link(box_id) else { return };
    let state = state.clone();
    tokio::spawn(async move {
        if let Err(LinkError::Lost(reason)) = bring_home(&state, box_id, &link).await {
            tracing::debug!(target: "kybern::sandbox", %box_id, reason, "could not ask a sandbox for Antigravity's sign-in");
        }
    });
}

/// Take home what `agy` in this box renewed the sign-in to, if that is another one now.
pub async fn bring_home(state: &AppState, box_id: Uuid, link: &Link) -> Result<(), LinkError> {
    let _one = state.sandbox_sign_ins.bringing.lock().await;
    let local = |error: anyhow::Error| LinkError::Lost(format!("{error:#}"));
    let Some(row) = state.store.sandbox_box(box_id).map_err(local)? else { return Ok(()) };
    let Some(known) = given(&row) else { return Ok(()) };
    let before = record_of(state, AGENT).map_err(local)?.credential;
    let Some(Credential::Google { login, .. }) = &before else { return Ok(()) };
    // Signed in anew here since: what the box has doesn't count any more.
    let Some(ours) = GoogleLogin::parse(&login.0).filter(|ours| ours.mark() == known) else { return Ok(()) };
    let asked = BoxSignInNowParams { agent: AGENT, known: known.into() };
    let theirs = match link.call_typed::<BoxSignInNow>(&asked).await {
        Ok(BoxSignInNowResult { login: Some(theirs) }) => GoogleLogin::parse(&theirs.0),
        Ok(_) | Err(LinkError::Refused(_)) => None,
        Err(lost) => return Err(lost),
    };
    let Some(new) = theirs.and_then(|theirs| ours.renewed_as(&theirs)).filter(|new| new.mark() != known) else { return Ok(()) };
    if !state.sandbox_sign_ins.renewals.allow((box_id, AGENT), std::time::Instant::now()) {
        return Ok(());
    }
    let Some(new) = proved(state, &ours, &new).await else {
        tracing::warn!(target: "kybern::sandbox", %box_id, "a sandbox has another Google sign-in than it was given, and it isn't the same account's");
        return Ok(());
    };
    tracing::info!(target: "kybern::sandbox", %box_id, "Antigravity's sign-in for sandboxes was renewed in a sandbox");
    let credential = Credential::Google { login: SecretText(new.expose().to_string()), email: ours.email() };
    change(state, AGENT, |record| {
        if record.credential == before {
            record.credential = Some(credential);
        }
    })
    .map_err(local)
}

/// `new` as this machine's `agy` renews it, when Google says that it is the account of `ours`.
async fn proved(state: &AppState, ours: &GoogleLogin, new: &GoogleLogin) -> Option<GoogleLogin> {
    let email = ours.email()?;
    let provider = state.settings.get().providers.get(&AGENT).cloned().unwrap_or_default();
    let binary = kybern_drivers::binary::resolve(AGENT, provider.binary.map(Into::into).as_ref()).ok()?;
    let scratch = super::flow::Scratch::new(super::flow::renewing_folder(state), &Uuid::now_v7().to_string()).ok()?;
    let renewed = agy::renewed(&binary, &super::flow::plain(provider.env), &scratch.home(), new).await?;
    let theirs = state.sandbox_sign_ins.keys.google_email(&renewed.access_token()?).await?;
    theirs.eq_ignore_ascii_case(&email).then(|| ours.renewed_as(&renewed)).flatten()
}

// ---- in the box ----

/// Put the sign-in where the `agy` of a session with `env` looks. `placed` is the mark of the one put there last: what
/// `agy` renewed that one to stays.
pub fn put(login: &str, env: &std::collections::BTreeMap<String, String>, placed: &mut Option<String>) -> anyhow::Result<()> {
    use anyhow::Context as _;
    let login = GoogleLogin::parse(login).context("the home machine gave an unreadable sign-in")?;
    let home = account::agy_home(env).context("there is no home folder for Antigravity's sign-in")?;
    let mark = login.mark();
    let there = agy::read_from(&home).map(|there| there.mark());
    let its_own = there.is_some() && *placed == Some(mark.clone());
    if !its_own && there.as_ref() != Some(&mark) {
        agy::put_into(&home, &login).context("couldn't write Antigravity's sign-in")?;
    }
    *placed = Some(mark);
    Ok(())
}

fn home_here(state: &AppState) -> Option<std::path::PathBuf> {
    let env = crate::provider_accounts::context(state, &ProviderInstance::default_for(AGENT)).ok()?.env;
    account::agy_home(&env)
}

/// No thread here uses it any more, or the agent signs in some other way.
pub fn forget(state: &AppState) {
    let removed = home_here(state).map_or(Ok(()), |home| agy::remove_from(Path::new(&home)));
    if let Err(error) = removed {
        tracing::warn!(target: "kybern::sandbox", %error, "could not remove Antigravity's sign-in");
    }
}

/// `box.sign_in_now`.
pub async fn now(state: &AppState, params: Value) -> Result<BoxSignInNowResult, RpcError> {
    let params = parse::<BoxSignInNow>(params)?;
    let logins = state.orchestrator.box_logins().ok_or_else(|| RpcError::method_not_found("box.sign_in_now"))?;
    // Only the file counts: a daemon that just started knows of no sign-in yet, and home asks before it gives one.
    let there = (params.agent == AGENT).then(|| home_here(state).and_then(|home| agy::read_from(&home))).flatten();
    let changed = there.filter(|there| there.mark() != params.known);
    if let Some(login) = &changed {
        logins.remember_all(login.secrets());
    }
    Ok(BoxSignInNowResult { login: changed.map(|login| SecretText(login.expose().to_string())) })
}
