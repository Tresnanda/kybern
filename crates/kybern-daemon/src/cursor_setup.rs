//! `cursor.status` and `cursor.setup` for clients from before Cursor became Grok Build. They set up Cursor's SDK
//! with these calls and show the answer in Settings: it now describes `grok`, which the newer clients install,
//! update and sign in like any other agent.

use kybern_drivers::{account_auth, binary, grok, latest};
use kybern_protocol::methods::{AccountStatus, CursorAccount, CursorSetupAction, CursorSetupStatus};
use kybern_protocol::{ProviderInstance, ProviderKind};

use crate::state::AppState;

pub async fn status(state: &AppState) -> anyhow::Result<CursorSetupStatus> {
    let context = crate::provider_accounts::context(state, &ProviderInstance::default_for(ProviderKind::Cursor))?;
    let version = match binary::resolve(ProviderKind::Cursor, context.binary.as_ref()) {
        Ok(binary) => binary::version_of(&binary, &["--version"]).await,
        Err(_) => None,
    };
    let installed = version.as_deref().is_some_and(grok::runs);
    let problem = (!installed).then(|| {
        let what = if version.is_some() { "Cursor is now Grok Build. Update it" } else { "Cursor is now Grok Build. Install it" };
        format!("{what} on this machine: {}", latest::install_script(ProviderKind::Cursor, cfg!(windows)).unwrap_or_default())
    });
    let (account, email) = if !installed {
        (CursorAccount::Unknown, None)
    } else if [grok::ACCOUNT_KEY, grok::XAI_KEY].iter().any(|key| context.env.get(*key).is_some_and(|key| !key.is_empty())) {
        (CursorAccount::ApiKey, None)
    } else {
        let (status, identity) = account_auth::identity(ProviderKind::Cursor, &context).await;
        let account = match status {
            AccountStatus::SignedIn => CursorAccount::SignedIn,
            AccountStatus::SignedOut | AccountStatus::NeedsSignIn => CursorAccount::SignedOut,
            AccountStatus::Unknown => CursorAccount::Unknown,
        };
        (account, identity.and_then(|identity| identity.email))
    };
    Ok(CursorSetupStatus {
        sdk_version: "2".into(),
        installed,
        previous_version: version.filter(|_| !installed),
        node_version: None,
        problem,
        account,
        email,
        installing: false,
        signing_in: false,
        login_url: None,
        error: None,
    })
}

pub async fn setup(state: &AppState, action: CursorSetupAction) -> anyhow::Result<CursorSetupStatus> {
    match action {
        CursorSetupAction::CancelSignIn => {}
        CursorSetupAction::SignOut => {
            crate::provider_accounts::harness_sign_out(state, &ProviderInstance::default_for(ProviderKind::Cursor)).await?;
            state.provider_catalogs.invalidate().await;
        }
        CursorSetupAction::Install | CursorSetupAction::SignIn => {
            anyhow::bail!("Cursor is now Grok Build. Update Kybern on this device to set it up here.")
        }
    }
    status(state).await
}
