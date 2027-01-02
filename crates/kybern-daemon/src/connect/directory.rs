//! What the service says is on the account. It is checked before anything uses it: sizes, ids and names, that each
//! machine signed the Connect key it is listed with, and that the key it signed with is the one this machine knows it by.

use std::collections::BTreeSet;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{DateTime, Utc};
use kybern_protocol::ConnectAccount;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{PeerId, PeerKind};
use crate::network::keys;

/// Well over the service's own limits (10 machines, 32 devices), which can grow without an update of Kybern.
const MAX_ENTRIES: usize = 256;
const MAX_NAME: usize = 80;
const CERT_DOMAIN: &[u8] = b"kybern-connect-key-v1\0";
const PASS_DOMAIN: &[u8] = b"kybern-connect-pass-v1\0";

/// The bytes a machine signs to say that `connect_key` is its own.
pub fn cert_message(machine_id: &str, connect_key: &[u8; 32]) -> Vec<u8> {
    [CERT_DOMAIN, machine_id.as_bytes(), b"\0", connect_key].concat()
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// A name or label from outside, fit to show: no control or direction characters, one line, not long.
pub fn clean_name(text: &str, otherwise: &str) -> String {
    let hidden =
        |c: char| c.is_control() || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}');
    let text: String = text.chars().take(1000).map(|c| if hidden(c) { ' ' } else { c }).collect();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let text: String = text.chars().take(MAX_NAME).collect();
    if text.is_empty() { otherwise.to_string() } else { text }
}

fn key(text: &str) -> Option<[u8; 32]> {
    B64.decode(text).ok()?.try_into().ok()
}

/// A machine or device on the account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub kind: PeerKind,
    pub id: String,
    pub name: String,
    pub os: String,
    /// Standard base64, 32 bytes.
    pub signing_key: String,
    /// Standard base64, 32 bytes.
    pub connect_key: String,
    pub added_at: DateTime<Utc>,
    pub last_active_at: DateTime<Utc>,
    #[serde(default)]
    pub online: bool,
    /// A machine listed with a key that isn't the one it is known by, or with a Connect key that it didn't sign.
    #[serde(default)]
    pub key_changed: bool,
    /// It came by link and no computer of the account allowed it yet, or one like that brought it.
    #[serde(default)]
    pub unconfirmed: bool,
}

/// A computer that waits to be added to the account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asking {
    pub id: String,
    pub name: String,
    pub os: String,
    pub code: String,
    pub asked_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    signing_key: [u8; 32],
    connect_key: [u8; 32],
}

impl Asking {
    /// Whether `entry` has the keys that somebody said yes to, and not others under the same id.
    pub fn is(&self, entry: &Entry) -> bool {
        entry.kind == PeerKind::Machine
            && entry.id == self.id
            && key(&entry.signing_key) == Some(self.signing_key)
            && entry.connect_key() == Some(self.connect_key)
    }
}

impl Entry {
    pub fn peer(&self) -> PeerId {
        PeerId { kind: self.kind, id: self.id.clone() }
    }

    pub fn connect_key(&self) -> Option<[u8; 32]> {
        key(&self.connect_key)
    }

    /// What approvals, revocations and tokens are tied to: this entry with this key, as it was added at that time. An id
    /// that comes back with another key, or that was removed and signs in again, is another one, on every machine alike.
    pub fn pass(&self) -> String {
        let kind: &[u8] = match self.kind {
            PeerKind::Device => b"device",
            PeerKind::Machine => b"machine",
        };
        let mut hash = Sha256::new();
        hash.update(PASS_DOMAIN);
        for part in [kind, self.id.as_bytes(), self.connect_key.as_bytes(), self.added_at.timestamp().to_string().as_bytes()] {
            hash.update(part);
            hash.update(b"\0");
        }
        let hex: String = hash.finalize().iter().take(20).map(|byte| format!("{byte:02x}")).collect();
        format!("connect.{hex}")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Directory {
    pub revision: u64,
    pub account: ConnectAccount,
    pub entries: Vec<Entry>,
    /// Entries that are listed and couldn't be read: nobody gets in as one, and it doesn't count as removed either.
    #[serde(default)]
    pub unreadable: Vec<String>,
}

impl Directory {
    pub fn entry(&self, kind: PeerKind, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.kind == kind && entry.id == id)
    }

    pub fn machine(&self, id: &str) -> Option<&Entry> {
        self.entry(PeerKind::Machine, id)
    }

    /// The ids of the machines.
    pub fn machines(&self) -> impl Iterator<Item = &String> {
        self.entries.iter().filter(|entry| entry.kind == PeerKind::Machine).map(|entry| &entry.id)
    }

    /// The entries of `before` that are gone, or that are someone else by now.
    pub fn gone_since<'a>(&self, before: &'a Directory) -> Vec<&'a Entry> {
        let here: BTreeSet<String> = self.entries.iter().map(Entry::pass).collect();
        let gone = |entry: &&Entry| {
            let doubtful = self.unreadable.contains(&entry.id) || self.entry(entry.kind, &entry.id).is_some_and(|now| now.key_changed);
            !doubtful && !entry.key_changed && !here.contains(&entry.pass())
        };
        before.entries.iter().filter(gone).collect()
    }
}

pub fn account(raw: &Value) -> Result<ConnectAccount, &'static str> {
    let account: ConnectAccount = serde_json::from_value(raw.clone()).map_err(|_| "no account")?;
    if account.id.len() > 16
        || account.id.starts_with('0')
        || account.id.is_empty()
        || !account.id.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("an account id that isn't a number");
    }
    Ok(ConnectAccount { id: account.id, login: clean_name(&account.login, "GitHub") })
}

#[derive(Deserialize)]
struct Listed {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    os: String,
    signing_key: String,
    connect_key: String,
    #[serde(default)]
    cert: String,
    added_at: DateTime<Utc>,
    last_active_at: DateTime<Utc>,
    #[serde(default)]
    online: bool,
    #[serde(default)]
    unconfirmed: bool,
}

/// The computers that wait to be added, from the same answer. One that can't be read is left out.
pub fn waiting(raw: &Value, now: DateTime<Utc>) -> Vec<Asking> {
    #[derive(Deserialize)]
    struct Listed {
        id: String,
        name: String,
        os: String,
        signing_key: String,
        connect_key: String,
        code: String,
        asked_at: DateTime<Utc>,
        expires_at: DateTime<Utc>,
    }
    let listed = raw.get("waiting").and_then(Value::as_array).into_iter().flatten().take(MAX_ENTRIES);
    let read = |listed: Listed| {
        let fine = valid_id(&listed.id) && listed.code.len() == 4 && listed.code.bytes().all(|byte| byte.is_ascii_digit());
        fine.then_some(())?;
        Some(Asking {
            name: clean_name(&listed.name, "Computer"),
            os: clean_name(&listed.os, ""),
            signing_key: key(&listed.signing_key)?,
            connect_key: key(&listed.connect_key)?,
            asked_at: listed.asked_at,
            // By this computer's clock, which may be another.
            expires_at: now + (listed.expires_at - listed.asked_at).clamp(chrono::Duration::zero(), chrono::Duration::minutes(10)),
            code: listed.code,
            id: listed.id,
        })
    };
    listed.filter_map(|raw| Listed::deserialize(raw).ok().and_then(read)).collect()
}

/// Read and check a directory. `known_key` is the signing key this machine knows a machine by, if any: the network's,
/// else the one it was pinned with.
pub fn read(raw: &Value, known_key: impl Fn(&str) -> Option<String>) -> Result<Directory, &'static str> {
    let revision = raw.get("revision").and_then(Value::as_u64).ok_or("no revision")?;
    let account = account(raw.get("account").unwrap_or(&Value::Null))?;
    let mut entries: Vec<Entry> = Vec::new();
    let mut unreadable = Vec::new();
    for (kind, list) in [(PeerKind::Machine, "machines"), (PeerKind::Device, "devices")] {
        let listed = raw.get(list).and_then(Value::as_array).ok_or("a list is missing")?;
        if listed.len() > MAX_ENTRIES {
            return Err("too many entries");
        }
        for raw in listed {
            let Some(id) = raw.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) else { continue };
            let Some(entry) = Listed::deserialize(raw).ok().and_then(|listed| check(kind, listed, &known_key)) else {
                unreadable.push(id.to_string());
                continue;
            };
            // Machines and devices share one set of ids.
            if entries.iter().any(|other| other.id == entry.id) {
                return Err("an id that is listed twice");
            }
            entries.push(entry);
        }
    }
    Ok(Directory { revision, account, entries, unreadable })
}

fn check(kind: PeerKind, listed: Listed, known_key: &impl Fn(&str) -> Option<String>) -> Option<Entry> {
    let connect_key = key(&listed.connect_key)?;
    let signing_key = key(&listed.signing_key)?;
    let key_changed = kind == PeerKind::Machine && {
        let known = known_key(&listed.id).and_then(|text| key(&text));
        let signed = B64
            .decode(&listed.cert)
            .is_ok_and(|cert| keys::verify_signature(&listed.signing_key, &cert_message(&listed.id, &connect_key), &cert).is_ok());
        known.is_some_and(|known| known != signing_key) || !signed
    };
    let otherwise = match kind {
        PeerKind::Machine => "Computer",
        PeerKind::Device => "Device",
    };
    Some(Entry {
        kind,
        name: clean_name(&listed.name, otherwise),
        os: clean_name(&listed.os, ""),
        // Written out again, so one key has one spelling.
        signing_key: B64.encode(signing_key),
        connect_key: B64.encode(connect_key),
        added_at: listed.added_at,
        last_active_at: listed.last_active_at,
        online: listed.online,
        unconfirmed: listed.unconfirmed,
        key_changed,
        id: listed.id,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::network::MachineKeys;

    fn machine(keys: &MachineKeys, id: &str, connect_key: [u8; 32]) -> Value {
        json!({ "id": id, "name": id, "os": "linux", "signing_key": keys.signing_public_b64(), "connect_key": B64.encode(connect_key),
            "cert": B64.encode(keys.sign(&cert_message(id, &connect_key))), "online": true,
            "added_at": "2027-01-02T00:00:00Z", "last_active_at": "2027-01-02T00:00:00Z" })
    }

    fn device(id: &str, key: u8) -> Value {
        json!({ "id": id, "name": "Pixel 9", "os": "android", "signing_key": B64.encode([key; 32]), "connect_key": B64.encode([key; 32]),
            "added_at": "2027-01-02T00:00:00Z", "last_active_at": "2027-01-02T00:00:00Z" })
    }

    fn listing(machines: Vec<Value>, devices: Vec<Value>) -> Value {
        json!({ "revision": 3, "account": { "id": "42", "login": "octo" }, "machines": machines, "devices": devices })
    }

    fn nobody(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn a_machine_must_have_signed_its_connect_key_with_the_key_it_is_known_by() {
        let (keys, other) = (MachineKeys::generate(), MachineKeys::generate());
        let changed =
            |raw: Value, known: Option<String>| read(&listing(vec![raw], vec![]), |_| known.clone()).unwrap().entries[0].key_changed;
        assert!(!changed(machine(&keys, "m1", [7; 32]), None));
        assert!(!changed(machine(&keys, "m1", [7; 32]), Some(keys.signing_public_b64())));
        assert!(changed(machine(&other, "m1", [7; 32]), Some(keys.signing_public_b64())), "another signing key");
        let mut swapped = machine(&keys, "m1", [7; 32]);
        swapped["connect_key"] = json!(B64.encode([8; 32]));
        assert!(changed(swapped, None), "a Connect key it didn't sign");
        let mut borrowed = machine(&keys, "m1", [7; 32]);
        borrowed["id"] = json!("m2");
        assert!(changed(borrowed, None), "a certificate of another machine");
        let mut bare = machine(&keys, "m1", [7; 32]);
        bare.as_object_mut().unwrap().remove("cert");
        assert!(changed(bare, None));
    }

    #[test]
    fn what_cannot_be_read_is_left_out_and_never_counts_as_removed() {
        let keys = MachineKeys::generate();
        let before = read(&listing(vec![machine(&keys, "m1", [7; 32])], vec![device("d1", 1), device("d2", 2)]), nobody).unwrap();
        let mut broken = device("d1", 1);
        broken["connect_key"] = json!("short");
        let mut forged = machine(&keys, "m1", [7; 32]);
        forged["cert"] = json!("");
        let after = read(&listing(vec![forged], vec![broken, device("../x", 3), json!(7)]), nobody).unwrap();
        assert!(after.entry(PeerKind::Device, "d1").is_none());
        let gone: Vec<&str> = after.gone_since(&before).into_iter().map(|entry| entry.id.as_str()).collect();
        assert_eq!(gone, ["d2"], "only the one that is really not listed any more");
    }

    #[test]
    fn a_device_with_another_key_or_added_again_is_another_one() {
        let one = |raw: Value| read(&listing(vec![], vec![raw]), nobody).unwrap();
        let first = one(device("d1", 1));
        let other_key = one(device("d1", 2));
        let mut again = device("d1", 1);
        again["added_at"] = json!("2027-01-03T00:00:00Z");
        let again = one(again);
        let mut same = device("d1", 1);
        same["added_at"] = json!("2027-01-02T00:00:00.000+00:00");
        same["name"] = json!("Another name");
        assert_eq!(first.entries[0].pass(), one(same).entries[0].pass());
        assert_ne!(first.entries[0].pass(), other_key.entries[0].pass());
        assert_ne!(first.entries[0].pass(), again.entries[0].pass());
        assert_eq!(other_key.gone_since(&first).len(), 1);
    }

    #[test]
    fn nonsense_is_refused_whole() {
        assert!(read(&json!(null), nobody).is_err());
        assert!(read(&listing(vec![], vec![device("d1", 1), device("d1", 2)]), nobody).is_err());
        assert!(read(&listing(vec![machine(&MachineKeys::generate(), "d1", [7; 32])], vec![device("d1", 1)]), nobody).is_err());
        assert!(read(&listing(vec![], (0..300).map(|n| device(&format!("d{n}"), 1)).collect()), nobody).is_err());
        let mut odd = listing(vec![], vec![]);
        odd["account"]["id"] = json!("42.evil");
        assert!(read(&odd, nobody).is_err());
    }

    #[test]
    fn names_are_one_plain_line() {
        assert_eq!(clean_name("  Pixel\n9 \u{1b}[31m\u{202e}", "x"), "Pixel 9 [31m");
        assert_eq!(clean_name("\u{200b}\n", "Device"), "Device");
        assert_eq!(clean_name(&"é".repeat(500), "x").chars().count(), MAX_NAME);
    }
}
