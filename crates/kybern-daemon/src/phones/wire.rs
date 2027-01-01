//! What the hub's helpers send and take, turned into what Kybern's page speaks (`screen::wire`), and back. Nothing here waits or
//! remembers anything.
//!
//! Pictures of both systems are H.264. serve-emu sends Annex B after a header of its own (`SEMU`), each key picture with its
//! parameters. serve-sim sends length-prefixed units after one description that holds the parameters, which go in front of each key
//! picture here.

use serde_json::{Value, json};

use crate::screen::wire::message;

/// A picture that isn't H.264 but a JPEG, for a page that can't decode what an iPhone sends. The rest is as in a picture.
pub const STILL: u8 = 20;
const FRAME: u8 = 1;

/// A picture for the page: the size, room that the page doesn't read, and the unit.
pub fn picture(still: bool, generation: u32, number: u32, (width, height): (u16, u16), unit: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(12 + unit.len());
    payload.extend_from_slice(&width.to_be_bytes());
    payload.extend_from_slice(&height.to_be_bytes());
    payload.extend_from_slice(&[0; 8]);
    payload.extend_from_slice(unit);
    let mut out = message(if still { STILL } else { FRAME }, generation, &payload);
    out[12..16].copy_from_slice(&number.to_be_bytes());
    out
}

/// A message of serve-emu: whether it is a key picture, and its unit.
pub fn android_unit(message: &[u8]) -> Option<(bool, &[u8])> {
    let header = match message.strip_prefix(b"SEMU")?.first()? {
        1 => 16,
        2 => 24,
        _ => return None,
    };
    let key = message.get(5)? & 1 == 1;
    Some((key, message.get(header..).filter(|unit| !unit.is_empty())?))
}

/// A part of serve-sim's stream.
#[derive(Debug, PartialEq, Eq)]
pub enum Part {
    Parameters(Vec<u8>),
    Unit { key: bool, unit: Vec<u8> },
    Jpeg(Vec<u8>),
}

/// Take the first whole part off the front.
pub fn iphone_part(buffer: &mut Vec<u8>) -> anyhow::Result<Option<Part>> {
    let Some(length) = buffer.get(..4).map(|bytes| u32::from_be_bytes(bytes.try_into().expect("four")) as usize) else { return Ok(None) };
    anyhow::ensure!((1..=16 * 1024 * 1024).contains(&length), "a picture of {length} bytes");
    if buffer.len() < 4 + length {
        return Ok(None);
    }
    let part: Vec<u8> = buffer.drain(..4 + length).skip(4).collect();
    Ok(Some(match part[0] {
        1 => Part::Parameters(parameters(&part[1..]).ok_or_else(|| anyhow::anyhow!("a description that can't be read"))?),
        tag @ (2 | 3) => Part::Unit { key: tag == 2, unit: annex_b(&part[1..]) },
        4 => Part::Jpeg(part[1..].to_vec()),
        other => anyhow::bail!("a part of an unknown kind, {other}"),
    }))
}

const START: [u8; 4] = [0, 0, 0, 1];

/// The parameters in an `avcC` box, as Annex B.
fn parameters(avcc: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut rest = avcc.get(5..)?;
    for mask in [0x1f, 0xff] {
        let count = rest.first()? & mask;
        rest = &rest[1..];
        for _ in 0..count {
            let length = usize::from(u16::from_be_bytes(rest.get(..2)?.try_into().ok()?));
            out.extend_from_slice(&START);
            out.extend_from_slice(rest.get(2..2 + length)?);
            rest = &rest[2 + length..];
        }
    }
    (!out.is_empty()).then_some(out)
}

fn annex_b(mut units: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(units.len() + 16);
    while let Some(length) = units.get(..4).map(|bytes| u32::from_be_bytes(bytes.try_into().expect("four")) as usize) {
        let Some(unit) = units.get(4..4 + length) else { break };
        out.extend_from_slice(&START);
        out.extend_from_slice(unit);
        units = &units[4 + length..];
    }
    out
}

/// The next whole JPEG of a multipart stream (`--frame`, `Content-Length`, an empty line, the picture, a line end).
pub fn next_jpeg(buffer: &mut Vec<u8>) -> anyhow::Result<Option<Vec<u8>>> {
    let Some(head) = buffer.windows(4).position(|four| four == b"\r\n\r\n") else {
        anyhow::ensure!(buffer.len() < 16 * 1024, "a stream that isn't one of JPEGs");
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&buffer[..head]).to_ascii_lowercase();
    let length = text.lines().find_map(|line| line.strip_prefix("content-length:")?.trim().parse::<usize>().ok());
    let length = length.filter(|length| *length <= 16 * 1024 * 1024).ok_or_else(|| anyhow::anyhow!("a JPEG of an unknown length"))?;
    if buffer.len() < head + 4 + length {
        return Ok(None);
    }
    Ok(Some(buffer.drain(..head + 4 + length).skip(head + 4).collect()))
}

/// The profile of the pictures that begin with these parameters.
pub fn profile(unit: &[u8]) -> Option<u8> {
    let start = unit.windows(4).position(|four| four[..3] == [0, 0, 1] && four[3] & 31 == 7)?;
    unit.get(start + 4).copied()
}

/// How large the pictures are that begin with these parameters.
pub fn size(unit: &[u8]) -> Option<(u16, u16)> {
    let start = unit.windows(4).position(|four| four[..3] == [0, 0, 1] && four[3] & 31 == 7)?;
    let end = unit[start + 4..].windows(3).position(|three| three == [0, 0, 1]).map_or(unit.len(), |at| start + 4 + at);
    // After two zeros a three is only there so that nothing looks like a start.
    let mut bytes: Vec<u8> = Vec::new();
    let mut zeros = 0;
    for &byte in &unit[start + 4..end] {
        if zeros >= 2 && byte == 3 {
            zeros = 0;
            continue;
        }
        zeros = if byte == 0 { zeros + 1 } else { 0 };
        bytes.push(byte);
    }
    let mut bits = Bits { bytes: &bytes, at: 24 };
    let profile = *bytes.first()?;
    bits.number()?;
    let mut chroma = 1;
    if [100, 110, 122, 244, 44, 83, 86, 118, 128].contains(&profile) {
        chroma = bits.number()?;
        if chroma == 3 {
            bits.bit()?;
        }
        bits.number()?;
        bits.number()?;
        bits.bit()?;
        if bits.bit()? == 1 {
            // Scaling lists: nobody who sends phones uses them.
            return None;
        }
    }
    bits.number()?;
    match bits.number()? {
        0 => drop(bits.number()?),
        1 => {
            bits.bit()?;
            bits.number()?;
            bits.number()?;
            for _ in 0..bits.number()? {
                bits.number()?;
            }
        }
        _ => {}
    }
    bits.number()?;
    bits.bit()?;
    let (across, down) = (bits.number()? + 1, bits.number()? + 1);
    let whole_frames = bits.bit()?;
    if whole_frames == 0 {
        bits.bit()?;
    }
    bits.bit()?;
    let (mut width, mut height) = (across * 16, down * 16 * (2 - whole_frames));
    if bits.bit()? == 1 {
        let (x, y) = (if chroma == 1 || chroma == 2 { 2 } else { 1 }, if chroma == 1 { 2 } else { 1 } * (2 - whole_frames));
        let (left, right, top, bottom) = (bits.number()?, bits.number()?, bits.number()?, bits.number()?);
        width = width.checked_sub((left + right) * x)?;
        height = height.checked_sub((top + bottom) * y)?;
    }
    Some((u16::try_from(width).ok()?, u16::try_from(height).ok()?))
}

struct Bits<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    fn bit(&mut self) -> Option<u32> {
        let byte = self.bytes.get(self.at / 8)?;
        let bit = byte >> (7 - self.at % 8) & 1;
        self.at += 1;
        Some(u32::from(bit))
    }

    /// Exp-Golomb.
    fn number(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 20 {
                return None;
            }
        }
        let mut number = 1;
        for _ in 0..zeros {
            number = number << 1 | self.bit()?;
        }
        Some(number - 1)
    }
}

// ---- input ----

/// Where a finger is: a share of the picture, from its upper left corner.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Finger {
    Down,
    Move,
    Up,
}

/// One thing that a person does on a phone.
#[derive(Debug, Clone, PartialEq)]
pub enum Act {
    Touch(Finger, Point),
    /// A key by its HID usage, as it is pressed or let go.
    Key {
        usage: u16,
        down: bool,
    },
    Write(char),
    /// Text that goes in as a whole, from the person's clipboard.
    Clipboard(String),
    Home,
    Back,
    Recents,
    /// A quarter to the left.
    Rotate,
    ReleaseAll,
}

/// An input record of the page ([`crate::screen::wire::Input`]). A phone has no pointer: what only moves one is nothing.
pub fn act(record: &[u8; 16]) -> Option<Act> {
    let number = |at: usize| u16::from_be_bytes([record[at], record[at + 1]]);
    let value = i32::from_be_bytes(record[4..8].try_into().expect("four"));
    let point = Point { x: f64::from(number(8)) / 65535.0, y: f64::from(number(10)) / 65535.0 };
    Some(match (record[0], number(2)) {
        (kind @ (1 | 2), usage) => Act::Key { usage, down: kind == 1 },
        (3, _) => Act::Touch(Finger::Move, point),
        (4, 1) => Act::Touch(Finger::Down, point),
        (5, 1) => Act::Touch(Finger::Up, point),
        (7, _) => Act::ReleaseAll,
        (8, _) => Act::Write(char::from_u32(u32::try_from(value).ok()?)?),
        _ => return None,
    })
}

pub const CONTROL: u16 = 224;
pub const COMMAND: u16 = 227;
const ESCAPE: u16 = 41;
pub const KEY_C: u16 = 6;
pub const KEY_V: u16 = 25;
pub const KEY_X: u16 = 27;
/// `KEYCODE_BACK`. There is no Escape on a phone, and this is what it means there.
const BACK: u16 = 4;

/// Android's own number of a key.
pub fn android_key(usage: u16) -> Option<u16> {
    Some(match usage {
        4..=29 => usage + 25,
        30..=38 => usage - 22,
        39 => 7,
        40 => 66,
        ESCAPE => BACK,
        42 => 67,
        43 => 61,
        44 => 62,
        45..=49 => usage + 24,
        51 => 74,
        52 => 75,
        53 => 68,
        54 => 55,
        55 => 56,
        56 => 76,
        58..=69 => usage + 73,
        73 => 124,
        74 => 122,
        75 => 92,
        76 => 112,
        77 => 123,
        78 => 93,
        79 => 22,
        80 => 21,
        81 => 20,
        82 => 19,
        101 => 82,
        _ => return None,
    })
}

/// Android's flags of the modifiers that are held, by their place in [`CONTROL`] and after.
pub fn android_modifiers(held: u8) -> u32 {
    [0x1000, 0x1, 0x2, 0x10000].into_iter().enumerate().filter(|(at, _)| held >> at & 1 == 1).map(|(_, flag)| flag).sum()
}

/// The key of a character on the keyboard that a simulator has, and whether Shift is held for it.
pub fn iphone_key(character: char) -> Option<(u16, bool)> {
    const PLAIN: &str = "abcdefghijklmnopqrstuvwxyz1234567890\n\u{1b}\u{8}\t -=[]\\\u{0};'`,./";
    const SHIFTED: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()\u{0}\u{0}\u{0}\u{0}\u{0}_+{}|\u{0}:\"~<>?";
    let at = |keys: &str| keys.chars().position(|key| key == character && key != '\0').and_then(|at| u16::try_from(at + 4).ok());
    at(PLAIN).map(|usage| (usage, false)).or_else(|| at(SHIFTED).map(|usage| (usage, true)))
}

/// A message to serve-sim: what it is, then JSON.
pub fn to_iphone(tag: u8, body: &Value) -> Vec<u8> {
    let mut out = vec![tag];
    out.extend_from_slice(body.to_string().as_bytes());
    out
}

pub fn finger_name(finger: Finger, iphone: bool) -> &'static str {
    match (finger, iphone) {
        (Finger::Down, false) => "down",
        (Finger::Up, false) => "up",
        (Finger::Down, true) => "begin",
        (Finger::Up, true) => "end",
        (Finger::Move, _) => "move",
    }
}

/// Which way up an iPhone is, as serve-sim says it. Its pictures always stand upright.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Turned {
    #[default]
    Upright,
    Left,
    Right,
    Over,
}

impl Turned {
    pub fn read(name: &str) -> Self {
        match name {
            "landscape_left" => Self::Left,
            "landscape_right" => Self::Right,
            "portrait_upside_down" => Self::Over,
            _ => Self::Upright,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Upright => "portrait",
            Self::Left => "landscape_left",
            Self::Right => "landscape_right",
            Self::Over => "portrait_upside_down",
        }
    }

    /// Quarters that the page turns the picture, clockwise.
    pub fn quarters(self) -> u8 {
        match self {
            Self::Upright => 0,
            Self::Right => 1,
            Self::Over => 2,
            Self::Left => 3,
        }
    }

    /// Where a point of the turned picture is on the upright one.
    pub fn upright(self, Point { x, y }: Point) -> Point {
        match self {
            Self::Upright => Point { x, y },
            Self::Left => Point { x: 1.0 - y, y: x },
            Self::Right => Point { x: y, y: 1.0 - x },
            Self::Over => Point { x: 1.0 - x, y: 1.0 - y },
        }
    }
}

pub fn android_touch(finger: Finger, Point { x, y }: Point) -> Value {
    json!({ "type": "touch", "action": finger_name(finger, false), "x": x, "y": y })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
    }

    #[test]
    fn an_iphones_pictures_become_what_every_decoder_takes() {
        // 1,2,3 and 4,5 stand for the parameters.
        let description = [1, 100, 0, 31, 0xff, 0xe1, 0, 3, 103, 2, 3, 1, 0, 2, 104, 5];
        let mut stream = Vec::new();
        for (tag, body) in [(1, description.as_slice()), (2, &[0, 0, 0, 2, 101, 9]), (3, &[0, 0, 0, 1, 65, 0, 0, 0, 1, 66]), (4, b"jpeg")] {
            stream.extend_from_slice(&u32::try_from(body.len() + 1).unwrap().to_be_bytes());
            stream.push(tag);
            stream.extend_from_slice(body);
        }
        let (mut buffer, mut parts) = (Vec::new(), Vec::new());
        // It comes in pieces of any size.
        for piece in stream.chunks(3) {
            buffer.extend_from_slice(piece);
            while let Some(part) = iphone_part(&mut buffer).unwrap() {
                parts.push(part);
            }
        }
        assert_eq!(
            parts,
            [
                Part::Parameters(vec![0, 0, 0, 1, 103, 2, 3, 0, 0, 0, 1, 104, 5]),
                Part::Unit { key: true, unit: vec![0, 0, 0, 1, 101, 9] },
                Part::Unit { key: false, unit: vec![0, 0, 0, 1, 65, 0, 0, 0, 1, 66] },
                Part::Jpeg(b"jpeg".to_vec()),
            ]
        );
        assert!(iphone_part(&mut vec![0xff; 8]).is_err());
    }

    #[test]
    fn a_point_on_a_turned_phone_is_where_the_finger_is() {
        let corner = Point { x: 0.1, y: 0.2 };
        for (turned, quarters, upright) in [
            (Turned::Upright, 0, Point { x: 0.1, y: 0.2 }),
            (Turned::Right, 1, Point { x: 0.2, y: 0.9 }),
            (Turned::Over, 2, Point { x: 0.9, y: 0.8 }),
            (Turned::Left, 3, Point { x: 0.8, y: 0.1 }),
        ] {
            assert_eq!(Turned::read(turned.name()), turned);
            assert_eq!(turned.quarters(), quarters);
            let found = turned.upright(corner);
            assert!((found.x - upright.x).abs() < 1e-9 && (found.y - upright.y).abs() < 1e-9, "{turned:?} {found:?}");
        }
    }

    #[test]
    fn keys_and_characters_are_those_of_the_phone() {
        for (usage, key) in [(4, 29), (29, 54), (30, 8), (39, 7), (40, 66), (41, 4), (42, 67), (82, 19), (58, 131)] {
            assert_eq!(android_key(usage), Some(key), "{usage}");
        }
        assert_eq!(android_key(500), None);
        assert_eq!(android_modifiers(0b0011), 0x1001);
        for (character, key) in [
            ('a', (4, false)),
            ('A', (4, true)),
            ('1', (30, false)),
            ('!', (30, true)),
            (' ', (44, false)),
            ('_', (45, true)),
            ('/', (56, false)),
            ('?', (56, true)),
        ] {
            assert_eq!(iphone_key(character), Some(key), "{character}");
        }
        assert_eq!(iphone_key('é'), None);
    }

    #[test]
    fn the_size_comes_with_the_picture() {
        // As x264 writes them: baseline, high and main.
        for (parameters, size) in [
            ("000000016742c01fd90088097efc0440000003004000000c83c60c9200", (540, 1200)),
            ("0000000167640032acd9404a0141e4bc0440000003004000000c83c60c658000", (1178, 2556)),
            ("00000001674d4028eca02201e3cbe022000003000200000300641e30632c00", (1080, 1920)),
        ] {
            assert_eq!(super::size(&hex(parameters)), Some(size));
        }
        assert_eq!(size(&[0, 0, 0, 1, 65, 1]), None);
        assert_eq!(profile(&hex("0000000167640032")), Some(100));
    }

    #[test]
    fn jpegs_come_out_of_a_stream_whole() {
        let part = |picture: &str| format!("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n{picture}\r\n", picture.len());
        let stream = part("first") + &part("second one");
        let (mut buffer, mut found) = (Vec::new(), Vec::new());
        for piece in stream.as_bytes().chunks(7) {
            buffer.extend_from_slice(piece);
            while let Some(jpeg) = next_jpeg(&mut buffer).unwrap() {
                found.push(String::from_utf8(jpeg).unwrap());
            }
        }
        assert_eq!(found, ["first", "second one"]);
    }
}
