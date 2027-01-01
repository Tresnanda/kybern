//! The messages of screen-relay's stream (`nsl1`): a header of 20 bytes, then a payload. Kybern passes pictures, sound and
//! acknowledgements on as they are and looks into nothing but the header, and the kind of an input record.
//!
//! The engine numbers its connections, and a screen gets a new engine with a new size. A client has one connection through all
//! of that, so it sees a number of ours ([`renumber`]), and an acknowledgement for an older picture is dropped here.

pub const HEADER: usize = 20;
pub const RECORD: usize = 16;

pub const ACK: u8 = 2;
pub const INPUT: u8 = 3;
pub const CURSOR: u8 = 6;
pub const CLIPBOARD: u8 = 7;
pub const TRACKS: u8 = 11;

/// A picture is at most this large, by the engine's own limit.
pub const MAX_MESSAGE: usize = 8 * 1024 * 1024 + 64;

/// Only whole, current messages are looked at: `NSL1`, version 1, and a payload as long as the header says.
pub fn kind(message: &[u8]) -> Option<u8> {
    let whole = message.len() >= HEADER && message.starts_with(b"NSL1\x01") && number(message, 16)? as usize == message.len() - HEADER;
    whole.then(|| message[5])
}

fn number(message: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(message.get(at..at + 4)?.try_into().ok()?))
}

pub fn generation(message: &[u8]) -> Option<u32> {
    number(message, 8)
}

pub fn renumber(message: &mut [u8], generation: u32) {
    if let Some(at) = message.get_mut(8..12) {
        at.copy_from_slice(&generation.to_be_bytes());
    }
}

/// One message to the engine.
pub fn message(kind: u8, generation: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(b"NSL1\x01");
    out.push(kind);
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(&generation.to_be_bytes());
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(&u32::try_from(payload.len()).unwrap_or(u32::MAX).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Every held key and button up.
pub const RELEASE_ALL: [u8; RECORD] = [7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/// What an input record does, as far as control cares.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input {
    Move,
    /// A key, a button, the wheel or a character.
    Press,
    /// Letting go, which must always arrive.
    Release,
}

impl Input {
    pub fn is_deliberate(self) -> bool {
        self == Self::Press
    }

    /// The record in an input message of a client. `None`: it isn't one.
    pub fn read(message: &[u8]) -> Option<(Self, [u8; RECORD])> {
        let record: [u8; RECORD] = message.get(HEADER..)?.try_into().ok()?;
        Some((
            match record[0] {
                1 | 4 | 6 | 8 => Self::Press,
                2 | 5 | 7 => Self::Release,
                3 => Self::Move,
                _ => return None,
            },
            record,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_whole_messages_count_and_only_the_number_changes() {
        let mut sent = message(ACK, 7, &[1, 2, 3, 4]);
        assert_eq!((kind(&sent), generation(&sent)), (Some(ACK), Some(7)));
        let before = sent.clone();
        renumber(&mut sent, 9);
        assert_eq!(generation(&sent), Some(9));
        assert_eq!((&sent[..8], &sent[12..]), (&before[..8], &before[12..]));
        assert_eq!(kind(&sent[..sent.len() - 1]), None, "cut short");
        assert_eq!(kind(b"GET / HTTP/1.1\r\nHost: x"), None);
    }

    #[test]
    fn an_input_record_is_one_the_engine_knows() {
        let press = |kind: u8| Input::read(&message(INPUT, 1, &[kind, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
        assert_eq!(press(3).map(|(input, _)| input), Some(Input::Move));
        assert_eq!(press(8).map(|(input, _)| input), Some(Input::Press));
        assert_eq!(press(7).map(|(_, record)| record), Some(RELEASE_ALL));
        assert_eq!(press(9), None);
        assert_eq!(Input::read(&message(INPUT, 1, &[1; 15])), None);
    }
}
