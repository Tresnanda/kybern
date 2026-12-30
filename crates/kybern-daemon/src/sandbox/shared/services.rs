//! Which sandbox services are connected, for all of the user's machines. Connecting sends the key to each of them
//! (`services::connect::share`); this keeps the answer: a machine that was offline when a service was disconnected drops
//! its key when it is back, and one that joined later gets the key.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use kybern_protocol::methods::{Method as _, PeerSecretsPut};
use kybern_protocol::*;
use serde_json::json;

use super::{REGISTERS, Registers, Setting, active, lock, registers, set_name, stamp, value_of, write};
use crate::network::peers::PeerLink;
use crate::sandbox::services::connect;
use crate::secret_store::store_of;
use crate::state::AppState;

/// The keys sent to a machine, for the session they were sent in.
#[derive(Default)]
pub struct Sent(Mutex<HashMap<(MachineId, String), Instant>>);

async fn note(state: &AppState, service: &str, connected: bool) {
    let _one = state.network.spaces_lock.lock().await;
    let Some(membership) = active(state) else { return };
    let noted = registers(state).and_then(|mut all| {
        write(membership, &mut all, set_name(&Setting::Service(service.into())), json!(connected))?;
        state.store.meta_set(REGISTERS, &serde_json::to_string(&all)?)
    });
    if let Err(error) = noted {
        tracing::warn!(target: "kybern::sandbox", service, error = format!("{error:#}"), "could not tell the other machines about a service");
    }
    state.sandboxes.shared.changed.notify_one();
}

/// The user connected `service` here.
pub async fn note_connected(state: &AppState, service: &str) {
    lock(&state.sandboxes.shared.keys_sent.0).retain(|(_, sent), _| sent != service);
    note(state, service, true).await;
}

/// The user disconnected `service` here: a key still on its way to a machine that is offline stays here.
pub async fn disconnected(state: &AppState, service: &str) {
    let name = connect::secret_name(service);
    for item in state.store.outbox_list(None, Some(OutboxState::Queued)).unwrap_or_default() {
        if item.kind == OutboxKind::SecretsPut && item.payload["name"] == name.as_str() {
            let _ = crate::network::outbox::cancel(state, OutboxIdParams { id: item.id });
        }
    }
    note(state, service, false).await;
}

/// The services that were connected on this machine by a Kybern that shares them. A key from before stays where it is:
/// that another machine doesn't have it can be what the user wanted.
pub(super) fn unsaid(state: &AppState) -> anyhow::Result<Vec<String>> {
    let rows = state.store.sandbox_services()?.into_iter();
    Ok(rows.filter(|row| row.data[connect::SHARED] == true && key_since(state, &row.service).is_some()).map(|row| row.service).collect())
}

/// The services with an answer, and whether it is that they are connected.
fn said(all: &Registers) -> impl Iterator<Item = (String, bool, chrono::DateTime<chrono::Utc>)> {
    all.iter().filter_map(|(name, register)| {
        let Setting::Service(service) = Setting::parse(name.strip_prefix("set|")?)? else { return None };
        Some((service, value_of(all, name)?.as_bool()?, stamp(register)?.0))
    })
}

/// When this machine got the key it has.
fn key_since(state: &AppState, service: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    state.store.secret_get(&connect::secret_name(service)).ok().flatten().map(|row| row.updated_at)
}

/// Drop the key of each service that was disconnected on another machine since it came here.
pub(super) fn follow(state: &AppState, all: &Registers) {
    for (service, connected, at) in said(all) {
        if !connected && key_since(state, &service).is_some_and(|since| since < at) {
            if let Err(error) = connect::forget(state, &service) {
                tracing::warn!(target: "kybern::sandbox", service, error = %error.message, "could not drop the key of a service that was disconnected");
            }
        }
    }
}

/// Give `link`'s machine the keys it lacks.
pub(super) async fn send_missing(state: &AppState, link: &Arc<PeerLink>, all: &Registers, connected: &[String]) {
    let Some(membership) = state.network.membership() else { return };
    let projection = membership.projection();
    let Some(entry) = projection.entry(&link.machine_id).filter(|entry| entry.removed.is_none()) else { return };
    let Ok(store) = store_of(state) else { return };
    for (service, _, at) in said(all).filter(|(service, on, _)| *on && !connected.contains(service)) {
        // An older key than the connected one is on its way out here too.
        let set_here = all.get(&set_name(&Setting::Service(service.clone()))).is_some_and(|set| set.signer == membership.machine_id());
        let current = key_since(state, &service).is_some_and(|since| set_here || since + chrono::Duration::minutes(1) >= at);
        let to = (link.machine_id.clone(), service.clone());
        if !current || lock(&state.sandboxes.shared.keys_sent.0).get(&to) == Some(&link.opened_at) {
            continue;
        }
        let name = connect::secret_name(&service);
        let Ok(sealed) = store.seal_for_machine(&name, &entry.descriptor.sealing_key, &membership.machine_id(), &link.machine_id) else {
            continue;
        };
        match link.call::<PeerSecretsPut>(PeerSecretsPutParams { name: sealed.name, sealed: sealed.sealed }).await {
            Ok(_) => drop(lock(&state.sandboxes.shared.keys_sent.0).insert(to, link.opened_at)),
            Err(error) => {
                tracing::debug!(target: "kybern::sandbox", machine = %link.machine_id, method = PeerSecretsPut::NAME, code = error.code, "a machine didn't take a service's key")
            }
        }
    }
}
