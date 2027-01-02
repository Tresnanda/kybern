//! The handshake and the transport keys of a channel: `Noise_IK_25519_ChaChaPoly_SHA256`, all of it done by `snow`.
//!
//! The peer starts and knows the host's key beforehand. The host learns the peer's key from message 1 and must compare it
//! with its directory before it answers. Message 1 can be replayed by whoever forwards it, so nothing in it may be acted
//! on until the first transport message decrypts: only then has the other side shown that it holds its key now.

use snow::{Builder, HandshakeState, TransportState};

pub const PROTOCOL: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
/// The largest Noise message, and so the largest record.
pub const MAX_RECORD: usize = 65_535;
/// What the authentication tag adds to a record.
pub const TAG: usize = 16;
/// The most plaintext one record holds.
#[cfg(test)]
pub const MAX_PLAIN: usize = MAX_RECORD - TAG;

/// Why a handshake or a record failed. It says no more, on purpose: the channel ends either way.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the encrypted channel failed")]
pub struct NoiseError;

impl From<snow::Error> for NoiseError {
    fn from(_: snow::Error) -> Self {
        Self
    }
}

/// What both sides mix into the handshake, so it only completes between the two machines it names.
pub fn prologue(host_id: &str, peer_id: &str) -> Vec<u8> {
    [b"kybern-connect-v1\0", host_id.as_bytes(), b"\0", peer_id.as_bytes()].concat()
}

/// The public half of an X25519 key.
pub fn public_key(private: &[u8; 32]) -> [u8; 32] {
    x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(*private)).to_bytes()
}

/// A key pair's private half, its own static key and, in tests that must produce fixed bytes, the ephemeral one.
struct Keys<'a> {
    own: &'a [u8; 32],
    ephemeral: Option<&'a [u8; 32]>,
}

fn builder<'a>(keys: &Keys<'a>, prologue: &'a [u8]) -> Result<Builder<'a>, NoiseError> {
    let mut builder = Builder::new(PROTOCOL.parse().map_err(NoiseError::from)?).local_private_key(keys.own)?.prologue(prologue)?;
    if let Some(ephemeral) = keys.ephemeral {
        builder = builder.fixed_ephemeral_key_for_testing_only(ephemeral);
    }
    Ok(builder)
}

fn write(state: &mut HandshakeState, payload: &[u8]) -> Result<Vec<u8>, NoiseError> {
    let mut message = vec![0; MAX_RECORD];
    let len = state.write_message(payload, &mut message)?;
    message.truncate(len);
    Ok(message)
}

fn read(state: &mut HandshakeState, message: &[u8]) -> Result<Vec<u8>, NoiseError> {
    let mut payload = vec![0; message.len()];
    let len = state.read_message(message, &mut payload)?;
    payload.truncate(len);
    Ok(payload)
}

/// The peer, between message 1 and message 2.
pub struct Initiator(HandshakeState);

impl Initiator {
    /// Message 1 to the host whose key is `host_key`.
    pub fn start(own: &[u8; 32], host_key: &[u8; 32], prologue: &[u8], payload: &[u8]) -> Result<(Self, Vec<u8>), NoiseError> {
        Self::start_with(&Keys { own, ephemeral: None }, host_key, prologue, payload)
    }

    fn start_with(keys: &Keys<'_>, host_key: &[u8; 32], prologue: &[u8], payload: &[u8]) -> Result<(Self, Vec<u8>), NoiseError> {
        let mut state = builder(keys, prologue)?.remote_public_key(host_key)?.build_initiator()?;
        let message = write(&mut state, payload)?;
        Ok((Self(state), message))
    }

    /// The host's message 2: its payload and the keys of the channel. One that can't be read changes nothing, and the
    /// handshake is given back to wait for the right one.
    #[allow(clippy::result_large_err)]
    pub fn finish(mut self, message: &[u8]) -> Result<(Vec<u8>, Transport), Self> {
        let Ok(payload) = read(&mut self.0, message) else { return Err(self) };
        // Reading message 2 is the last step of this pattern, so the keys are there.
        let Ok(transport) = self.0.into_transport_mode() else { unreachable!("the handshake is complete") };
        Ok((payload, Transport(transport)))
    }
}

/// The host, between message 1 and message 2.
pub struct Responder {
    state: HandshakeState,
    /// The key message 1 was made with. Compare it with the directory before [`Responder::answer`].
    pub peer_key: [u8; 32],
    /// What message 1 says. Not to be acted on yet: see the module's first comment.
    pub payload: Vec<u8>,
}

impl Responder {
    pub fn read(own: &[u8; 32], prologue: &[u8], message: &[u8]) -> Result<Self, NoiseError> {
        Self::read_with(&Keys { own, ephemeral: None }, prologue, message)
    }

    fn read_with(keys: &Keys<'_>, prologue: &[u8], message: &[u8]) -> Result<Self, NoiseError> {
        let mut state = builder(keys, prologue)?.build_responder()?;
        let payload = read(&mut state, message)?;
        let peer_key = state.get_remote_static().and_then(|key| key.try_into().ok()).ok_or(NoiseError)?;
        Ok(Self { state, peer_key, payload })
    }

    /// Message 2 and the keys of the channel.
    pub fn answer(mut self, payload: &[u8]) -> Result<(Vec<u8>, Transport), NoiseError> {
        let message = write(&mut self.state, payload)?;
        Ok((message, Transport(self.state.into_transport_mode()?)))
    }
}

/// The keys of a channel whose handshake is done. Records are numbered, so one that is changed, left out, repeated or out
/// of order does not open.
pub struct Transport(TransportState);

impl Transport {
    /// Encrypt one record of at most `MAX_RECORD - TAG` bytes onto the end of `out`.
    pub fn seal(&mut self, plain: &[u8], out: &mut Vec<u8>) -> Result<(), NoiseError> {
        let start = out.len();
        out.resize(start + plain.len() + TAG, 0);
        let len = self.0.write_message(plain, &mut out[start..])?;
        out.truncate(start + len);
        Ok(())
    }

    /// Decrypt one record.
    pub fn open(&mut self, record: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let mut plain = vec![0; record.len()];
        let len = self.0.read_message(record, &mut plain)?;
        plain.truncate(len);
        Ok(plain)
    }
}

#[cfg(test)]
pub mod fixed {
    //! Handshakes with chosen ephemeral keys, for the fixtures both languages must reproduce byte for byte.
    use super::*;

    pub fn start(
        own: &[u8; 32],
        ephemeral: &[u8; 32],
        host_key: &[u8; 32],
        prologue: &[u8],
        payload: &[u8],
    ) -> Result<(Initiator, Vec<u8>), NoiseError> {
        Initiator::start_with(&Keys { own, ephemeral: Some(ephemeral) }, host_key, prologue, payload)
    }

    pub fn read(own: &[u8; 32], ephemeral: &[u8; 32], prologue: &[u8], message: &[u8]) -> Result<Responder, NoiseError> {
        Responder::read_with(&Keys { own, ephemeral: Some(ephemeral) }, prologue, message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(value: &serde_json::Value) -> Vec<u8> {
        super::super::testing::unhex(value.as_str().unwrap())
    }

    fn key(value: &serde_json::Value) -> [u8; 32] {
        bytes(value).try_into().unwrap()
    }

    /// The published vectors for this pattern (cacophony's and snow's): every message, both ways, in order.
    #[test]
    fn the_published_vectors_come_out_byte_for_byte() {
        let file = include_str!("../../../../fixtures/connect/noise-ik-vectors.json");
        let vectors: serde_json::Value = serde_json::from_str(file).unwrap();
        let vectors = vectors["vectors"].as_array().unwrap();
        assert_eq!(vectors.len(), 2);
        for vector in vectors {
            assert_eq!(vector["protocol_name"], PROTOCOL);
            let messages = vector["messages"].as_array().unwrap();
            let prologue = bytes(&vector["init_prologue"]);
            let (peer, one) = fixed::start(
                &key(&vector["init_static"]),
                &key(&vector["init_ephemeral"]),
                &key(&vector["init_remote_static"]),
                &prologue,
                &bytes(&messages[0]["payload"]),
            )
            .unwrap();
            assert_eq!(one, bytes(&messages[0]["ciphertext"]));
            let host =
                fixed::read(&key(&vector["resp_static"]), &key(&vector["resp_ephemeral"]), &bytes(&vector["resp_prologue"]), &one).unwrap();
            assert_eq!(host.payload, bytes(&messages[0]["payload"]));
            assert_eq!(host.peer_key, public_key(&key(&vector["init_static"])));
            let (two, mut host) = host.answer(&bytes(&messages[1]["payload"])).unwrap();
            assert_eq!(two, bytes(&messages[1]["ciphertext"]));
            let (payload, mut peer) = peer.finish(&two).ok().unwrap();
            assert_eq!(payload, bytes(&messages[1]["payload"]));
            for (index, message) in messages.iter().enumerate().skip(2) {
                let (from, to) = if index % 2 == 0 { (&mut peer, &mut host) } else { (&mut host, &mut peer) };
                let mut sealed = Vec::new();
                from.seal(&bytes(&message["payload"]), &mut sealed).unwrap();
                assert_eq!(sealed, bytes(&message["ciphertext"]));
                assert_eq!(to.open(&sealed).unwrap(), bytes(&message["payload"]));
            }
        }
    }

    #[test]
    fn a_handshake_completes_only_between_the_machines_it_names() {
        let (host, peer) = ([7; 32], [9; 32]);
        let named = prologue("host", "phone");
        let (_, one) = Initiator::start(&peer, &public_key(&host), &named, b"{}").unwrap();
        assert!(Responder::read(&host, &named, &one).is_ok());
        assert!(Responder::read(&host, &prologue("host", "tablet"), &one).is_err(), "another peer's name");
        assert!(Responder::read(&host, &prologue("other", "phone"), &one).is_err(), "another host's name");
        assert!(Responder::read(&[8; 32], &named, &one).is_err(), "another host's key");
    }

    #[test]
    fn an_answer_that_cannot_be_read_leaves_the_handshake_as_it_was() {
        let (host, named) = ([7; 32], prologue("host", "phone"));
        let (start, one) = Initiator::start(&[9; 32], &public_key(&host), &named, b"{}").unwrap();
        let (two, _) = Responder::read(&host, &named, &one).unwrap().answer(b"hello").unwrap();
        let mut changed = two.clone();
        *changed.last_mut().unwrap() ^= 1;
        let start = start.finish(b"late bytes of another channel").err().unwrap();
        let start = start.finish(&changed).err().unwrap();
        assert_eq!(start.finish(&two).ok().unwrap().0, b"hello");
    }

    #[test]
    fn a_record_opens_once_in_order_and_unchanged() {
        let (host, peer) = ([7; 32], [9; 32]);
        let named = prologue("host", "phone");
        let connect = || {
            let (start, one) = Initiator::start(&peer, &public_key(&host), &named, b"{}").unwrap();
            let (two, at_host) = Responder::read(&host, &named, &one).unwrap().answer(b"{}").unwrap();
            (start.finish(&two).ok().unwrap().1, at_host)
        };
        let (mut from, mut to) = connect();
        let (mut first, mut second) = (Vec::new(), Vec::new());
        from.seal(b"one", &mut first).unwrap();
        from.seal(b"two", &mut second).unwrap();
        assert!(to.open(&second).is_err(), "out of order");
        assert_eq!(to.open(&first).unwrap(), b"one");
        assert!(to.open(&first).is_err(), "repeated");
        let mut changed = second.clone();
        changed[1] ^= 1;
        assert!(to.open(&changed).is_err(), "changed");
        assert!(connect().1.open(&second).is_err(), "from another channel");
        assert!(from.seal(&vec![0; MAX_PLAIN], &mut Vec::new()).is_ok());
        assert!(from.seal(&vec![0; MAX_PLAIN + 1], &mut Vec::new()).is_err());
    }
}
