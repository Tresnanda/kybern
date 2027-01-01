//! Sharing the sign-ins for sandboxes between the user's own machines, so any of them can own a sandbox thread.
//!
//! It uses the way pushed keys travel: a record is sealed to the other machine's key and sent with `peer.secrets.put`.
//! Every session with a machine gets each record once, and again when it changes, so a machine that was offline or
//! joined later catches up by itself. The highest [`Record::version`](super::Record) wins, removals included. A box is
//! no member of the network and never sees any of this.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use kybern_protocol::methods::PeerSecretsPut;
use kybern_protocol::*;

use super::{Credential, NAME_PREFIX, Record, lock, read, secret_name, write};
use crate::network::peers::PeerLink;
use crate::secret_store::{SealedSecret, SecretSource, store_of};
use crate::state::AppState;

/// The version of each agent's record that a machine has, for the session it was learned in.
#[derive(Default)]
pub struct Sent(Mutex<HashMap<(String, ProviderKind), (Instant, i64)>>);

impl Sent {
    fn has(&self, link: &PeerLink, agent: ProviderKind, version: i64) -> bool {
        lock(&self.0).get(&(link.machine_id.clone(), agent)) == Some(&(link.opened_at, version))
    }

    fn note(&self, link: &PeerLink, agent: ProviderKind, version: i64) {
        lock(&self.0).insert((link.machine_id.clone(), agent), (link.opened_at, version));
    }
}

/// Whether `name` is one of these records rather than a pushed key.
pub fn is_record(name: &str) -> bool {
    name.starts_with(NAME_PREFIX)
}

/// Send what changed to every machine that is online now. The others get it when their session opens.
pub(super) fn send_soon(state: &AppState) {
    let state = state.clone();
    tokio::spawn(async move {
        for link in state.network.peers.links() {
            sync(&state, &link).await;
        }
    });
}

/// Send `link`'s machine the records it doesn't have.
pub async fn sync(state: &AppState, link: &Arc<PeerLink>) {
    let Some(membership) = state.network.membership() else { return };
    let Some(hub) = state.orchestrator.remote_hub() else { return };
    let has =
        |feature: &str| hub.members().iter().any(|member| member.id == link.machine_id && member.features.iter().any(|f| f == feature));
    if !has(features::SANDBOX_SIGN_INS_V1) {
        return;
    }
    // One without it keeps the record it has, and gets this one in the first session after its update.
    let google = has(features::SANDBOX_GOOGLE_SIGN_IN_V1);
    let Some(sealing_key) = membership
        .projection()
        .entry(&link.machine_id)
        .filter(|entry| entry.removed.is_none())
        .map(|entry| entry.descriptor.sealing_key.clone())
    else {
        return;
    };
    let Ok(store) = store_of(state) else { return };
    for agent in SANDBOX_AGENTS {
        let Ok(record) = read(&store, agent) else { continue };
        let too_new = matches!(record.credential, Some(Credential::Google { .. })) && !google;
        if record.version == 0 || too_new || state.sandbox_sign_ins.sent.has(link, agent, record.version) {
            continue;
        }
        let Ok(sealed) = store.seal_for_machine(&secret_name(agent), &sealing_key, &membership.machine_id(), &link.machine_id) else {
            continue;
        };
        match link.call::<PeerSecretsPut>(PeerSecretsPutParams { name: sealed.name, sealed: sealed.sealed }).await {
            Ok(_) => state.sandbox_sign_ins.sent.note(link, agent, record.version),
            Err(error) => {
                tracing::debug!(target: "kybern::sandbox", machine = %link.machine_id, agent = agent.as_str(), code = error.code, "a machine didn't take a sign-in for sandboxes");
            }
        }
    }
}

/// `peer.secrets.put` of one of these records: keep it when it is newer than the one here.
pub fn accept(state: &AppState, link: &PeerLink, params: PeerSecretsPutParams) -> Result<(), RpcError> {
    let invalid = || RpcError::invalid_params("that isn't a sign-in for sandboxes this machine understands");
    let agent = SANDBOX_AGENTS.into_iter().find(|agent| secret_name(*agent) == params.name).ok_or_else(invalid)?;
    let membership = state.network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
    let store = store_of(state).map_err(|error| RpcError::new(codes::NOT_AVAILABLE, format!("{error:#}")))?;
    let sealed = SealedSecret { name: params.name, sealed: params.sealed };
    let text = store
        .open_sealed(&membership.keys(), &sealed, &link.machine_id, &membership.machine_id())
        .map_err(|error| RpcError::invalid_params(format!("{error:#}")))?;
    let record: Record = serde_json::from_str(text.expose()).map_err(|_| invalid())?;
    if !record.credential.as_ref().is_none_or(|credential| credential.fits(agent)) {
        return Err(invalid());
    }
    {
        let _one = lock(&state.sandbox_sign_ins.write);
        let here = read(&store, agent).map(|record| record.version).unwrap_or_default();
        if record.version > here {
            write(&store, agent, &record, &SecretSource::Pushed(link.machine_id.clone())).map_err(RpcError::internal)?;
            // A thread that waits for this sign-in goes on, and awake boxes get it.
            state.sandboxes.sign_ins_changed();
        }
    }
    state.sandbox_sign_ins.sent.note(link, agent, record.version);
    Ok(())
}
