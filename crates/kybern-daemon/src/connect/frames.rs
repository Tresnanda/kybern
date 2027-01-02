//! Frames and records: what a channel's bytes mean once they are decrypted, and how they are cut for encryption.
//!
//! A relay message is one or more records, `length (u16 BE) ‖ ciphertext`. The plaintext of the records, one after the
//! other, is a run of frames, `type (u8) ‖ stream (u32 BE) ‖ length (u32 BE) ‖ body`; a frame may span records.

use bytes::{Buf, Bytes, BytesMut};
use serde::{Deserialize, Serialize};

use super::noise::{MAX_RECORD, NoiseError, TAG, Transport};

/// The largest relay message either side sends or takes.
pub const MAX_MESSAGE: usize = 1024 * 1024;
/// The plaintext of a record sent from here. A phone can't pause inside a record, so they are kept short.
const RECORD: usize = 16 * 1024;
/// The plaintext that fits one relay message, its records' lengths and tags and the link's channel number taken off.
pub const MAX_MESSAGE_PLAIN: usize = MAX_MESSAGE - 4 - MAX_MESSAGE.div_ceil(RECORD) * (2 + TAG);
const HEADER: usize = 9;
/// The largest WebSocket message a frame carries: what the daemon's own socket takes.
const MAX_BODY: usize = 64 * 1024 * 1024;
/// The largest JSON of an open, a head or a reset.
const MAX_JSON: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Open = 1,
    Head = 2,
    Binary = 3,
    Text = 4,
    End = 5,
    Reset = 6,
    Credit = 7,
}

impl Kind {
    fn read(byte: u8) -> Option<Self> {
        Some(match byte {
            1 => Self::Open,
            2 => Self::Head,
            3 => Self::Binary,
            4 => Self::Text,
            5 => Self::End,
            6 => Self::Reset,
            7 => Self::Credit,
            _ => return None,
        })
    }

    /// The longest body a frame of this kind may have.
    fn longest(self) -> usize {
        match self {
            Self::Open | Self::Head | Self::Reset => MAX_JSON,
            Self::Binary | Self::Text => MAX_BODY,
            Self::End => 0,
            Self::Credit => 4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    pub stream: u32,
    pub body: Bytes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamKind {
    Ws,
    Http,
}

/// The body of an open frame: what the peer wants from the host's own listener.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Open {
    pub kind: StreamKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

/// The body of a head frame: the answer to an HTTP stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Head {
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

/// The body of a reset frame. `status` is the HTTP status a WebSocket was refused with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reset {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

impl Reset {
    pub fn new(code: &str) -> Self {
        Self { code: code.into(), status: None }
    }
}

/// Why what the other side sent cannot be read. The channel ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the other side sent something that cannot be read")]
pub struct Malformed;

impl From<NoiseError> for Malformed {
    fn from(_: NoiseError) -> Self {
        Self
    }
}

/// Add a frame to the plaintext waiting to be sent.
pub fn encode(kind: Kind, stream: u32, body: &[u8], out: &mut BytesMut) {
    out.reserve(HEADER + body.len());
    out.extend_from_slice(&[kind as u8]);
    out.extend_from_slice(&stream.to_be_bytes());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(body);
}

/// Take up to one relay message's worth of plaintext off the front of `plain` and encrypt it as records after `message`.
pub fn seal(transport: &mut Transport, plain: &mut BytesMut, message: &mut Vec<u8>) -> Result<(), NoiseError> {
    let taken = plain.split_to(plain.len().min(MAX_MESSAGE_PLAIN));
    message.reserve(taken.len() + taken.len().div_ceil(RECORD) * (2 + TAG));
    for piece in taken.chunks(RECORD) {
        message.extend_from_slice(&((piece.len() + TAG) as u16).to_be_bytes());
        transport.seal(piece, message)?;
    }
    Ok(())
}

/// Puts frames back together from relay messages.
#[derive(Default)]
pub struct Reader {
    plain: BytesMut,
}

impl Reader {
    /// Decrypt the records of one relay message. Any record that does not open spoils the channel.
    pub fn open(&mut self, transport: &mut Transport, mut message: &[u8]) -> Result<(), Malformed> {
        if message.is_empty() || message.len() > MAX_MESSAGE {
            return Err(Malformed);
        }
        while !message.is_empty() {
            let (length, rest) = message.split_first_chunk::<2>().ok_or(Malformed)?;
            let length = usize::from(u16::from_be_bytes(*length));
            if !(TAG..=MAX_RECORD).contains(&length) || rest.len() < length {
                return Err(Malformed);
            }
            let (record, rest) = rest.split_at(length);
            self.plain.extend_from_slice(&transport.open(record)?);
            message = rest;
        }
        Ok(())
    }

    /// The next whole frame, `None` while the rest of it is still to come.
    pub fn next(&mut self) -> Result<Option<Frame>, Malformed> {
        let Some(header) = self.plain.first_chunk::<HEADER>() else { return Ok(None) };
        let [kind, a, b, c, d, e, f, g, h] = *header;
        let kind = Kind::read(kind).ok_or(Malformed)?;
        let (stream, length) = (u32::from_be_bytes([a, b, c, d]), u32::from_be_bytes([e, f, g, h]) as usize);
        if length > kind.longest() || (kind == Kind::Credit && length != 4) {
            return Err(Malformed);
        }
        if self.plain.len() < HEADER + length {
            return Ok(None);
        }
        self.plain.advance(HEADER);
        Ok(Some(Frame { kind, stream, body: self.plain.split_to(length).freeze() }))
    }
}

#[cfg(test)]
mod tests {
    use super::super::noise::{Initiator, Responder, prologue, public_key};
    use super::*;

    fn pair() -> (Transport, Transport) {
        let (host, named) = ([7; 32], prologue("host", "phone"));
        let (start, one) = Initiator::start(&[9; 32], &public_key(&host), &named, b"{}").unwrap();
        let (two, at_host) = Responder::read(&host, &named, &one).unwrap().answer(b"{}").unwrap();
        (start.finish(&two).ok().unwrap().1, at_host)
    }

    #[test]
    fn a_frame_larger_than_a_relay_message_arrives_whole_among_small_ones() {
        let (mut from, mut to) = pair();
        let large: Vec<u8> = (0..2_500_000u32).map(|i| (i % 251) as u8).collect();
        let mut plain = BytesMut::new();
        encode(Kind::Text, 1, b"first", &mut plain);
        encode(Kind::Binary, 3, &large, &mut plain);
        encode(Kind::End, 3, b"", &mut plain);
        let (mut reader, mut frames, mut messages) = (Reader::default(), Vec::new(), 0);
        while !plain.is_empty() {
            let mut message = Vec::new();
            seal(&mut from, &mut plain, &mut message).unwrap();
            assert!(message.len() + 4 <= MAX_MESSAGE, "{} bytes", message.len());
            assert!(usize::from(u16::from_be_bytes([message[0], message[1]])) <= RECORD + TAG);
            reader.open(&mut to, &message).unwrap();
            messages += 1;
            while let Some(frame) = reader.next().unwrap() {
                frames.push(frame);
            }
        }
        assert_eq!(messages, 3);
        assert_eq!(
            frames.iter().map(|frame| (frame.kind, frame.stream)).collect::<Vec<_>>(),
            [(Kind::Text, 1), (Kind::Binary, 3), (Kind::End, 3)]
        );
        assert!(frames[1].body == large);
    }

    #[test]
    fn what_no_sender_writes_is_refused() {
        let (mut from, mut to) = pair();
        assert!(Reader::default().open(&mut to, b"").is_err(), "no record");
        assert!(Reader::default().open(&mut to, &[0]).is_err(), "half a length");
        assert!(Reader::default().open(&mut to, &[0, 16, 1]).is_err(), "less than it says");
        assert!(Reader::default().open(&mut to, &[0, 3, 1, 2, 3]).is_err(), "no room for a tag");
        for (kind, length) in [(0u8, 0u32), (8, 0), (1, MAX_JSON as u32 + 1), (3, MAX_BODY as u32 + 1), (5, 1), (7, 3), (7, 5)] {
            let mut plain = BytesMut::new();
            plain.extend_from_slice(&[kind, 0, 0, 0, 1]);
            plain.extend_from_slice(&length.to_be_bytes());
            let (mut message, mut reader) = (Vec::new(), Reader::default());
            seal(&mut from, &mut plain, &mut message).unwrap();
            reader.open(&mut to, &message).unwrap();
            assert!(reader.next().is_err(), "type {kind}, {length} bytes");
        }
    }
}
