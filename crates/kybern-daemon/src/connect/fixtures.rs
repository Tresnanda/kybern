//! The handshakes and records both languages must read the same way: `fixtures/connect/channel.json` is written here,
//! `channel-ts.json` by the TypeScript client, and each side reads both.
//!
//! `KYBERN_WRITE_FIXTURES=1 cargo test -p kybern-daemon connect::fixtures` writes the file again. A record may be cut
//! anywhere, so a message in it need not be one this side would send.

use bytes::{Bytes, BytesMut};
use serde::{Deserialize, Serialize};

use super::frames::{self, Kind, Reader};
use super::noise::{Transport, fixed, prologue, public_key};
use super::testing::{hex, unhex};

#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct File {
    cases: Vec<Case>,
}

#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct Case {
    name: String,
    host_id: String,
    peer_id: String,
    host_static_private: String,
    peer_static_private: String,
    host_ephemeral_private: String,
    peer_ephemeral_private: String,
    payload1: String,
    payload2: String,
    message1: String,
    message2: String,
    peer_to_host: Vec<Sent>,
    host_to_peer: Vec<Sent>,
}

/// One relay message and the frames that are whole once it is read.
#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct Sent {
    frames: Vec<WireFrame>,
    message: String,
}

#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct WireFrame {
    r#type: u8,
    stream: u32,
    body: String,
}

fn path(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/connect").join(name)
}

fn key(text: &str) -> [u8; 32] {
    unhex(text).try_into().unwrap()
}

/// What a case is made from. A message is its frames and the size its records are cut to, 0 for as few as possible.
struct Plan {
    name: &'static str,
    ids: (&'static str, &'static str),
    seed: u8,
    payloads: (&'static str, &'static str),
    peer_to_host: Vec<(Vec<(Kind, u32, Vec<u8>)>, usize)>,
    host_to_peer: Vec<(Vec<(Kind, u32, Vec<u8>)>, usize)>,
}

fn plans() -> Vec<Plan> {
    let pattern = |len: usize| (0..len).map(|at| (at * 7 % 251) as u8).collect::<Vec<u8>>();
    let open = |json: &str| json.as_bytes().to_vec();
    vec![
        Plan {
            name: "one request and its answer",
            ids: ("018f2f6e-0000-7000-8000-00000000000a", "phone-1"),
            seed: 1,
            payloads: (r#"{"v":1}"#, r#"{"v":1}"#),
            peer_to_host: vec![(
                vec![
                    (Kind::Open, 1, open(r#"{"kind":"http","method":"POST","path":"/connect/session","headers":[]}"#)),
                    (Kind::Binary, 1, open(r#"{"device_id":"phone-1","label":"Pixel 9"}"#)),
                    (Kind::End, 1, vec![]),
                ],
                0,
            )],
            host_to_peer: vec![(
                vec![
                    (Kind::Head, 1, open(r#"{"status":202,"headers":[["content-type","application/json"]]}"#)),
                    (Kind::Binary, 1, open(r#"{"waiting":true,"code":"1234"}"#)),
                    (Kind::End, 1, vec![]),
                ],
                0,
            )],
        },
        Plan {
            name: "records that split a frame, its header included",
            ids: ("machine.b", "machine:a"),
            seed: 2,
            payloads: (r#"{"v":1,"invite":"c2VjcmV0"}"#, r#"{"v":1}"#),
            peer_to_host: vec![
                (
                    vec![
                        (Kind::Open, 1, open(r#"{"kind":"ws","path":"/ws","headers":[["authorization","Bearer kyb_x"]]}"#)),
                        (Kind::Text, 1, "a key: é, 語, 🙂".as_bytes().to_vec()),
                    ],
                    5,
                ),
                (vec![(Kind::Credit, 1, vec![0, 32, 0, 0])], 1),
            ],
            host_to_peer: vec![(vec![(Kind::Text, 1, pattern(40)), (Kind::Text, 1, vec![]), (Kind::End, 1, vec![])], 7)],
        },
        Plan {
            name: "a frame larger than a record, and several messages each way",
            ids: ("host", "peer"),
            seed: 3,
            payloads: (r#"{"v":1}"#, r#"{"v":1}"#),
            peer_to_host: vec![
                (
                    vec![
                        (Kind::Open, 1, open(r#"{"kind":"http","method":"GET","path":"/assets/1","headers":[]}"#)),
                        (Kind::End, 1, vec![]),
                    ],
                    0,
                ),
                (vec![(Kind::Open, 3, open(r#"{"kind":"ws","path":"/ws","headers":[]}"#))], 0),
                (vec![(Kind::Reset, 1, open(r#"{"code":"cancelled"}"#))], 0),
            ],
            host_to_peer: vec![
                (vec![(Kind::Head, 1, open(r#"{"status":200,"headers":[]}"#)), (Kind::Binary, 1, pattern(70_000))], 0),
                (vec![(Kind::Binary, 1, pattern(3)), (Kind::End, 1, vec![]), (Kind::Reset, 3, open(r#"{"code":"refused"}"#))], 0),
            ],
        },
        Plan {
            name: "a peer the host does not know",
            ids: ("host", "stranger"),
            seed: 4,
            payloads: (r#"{"v":1}"#, r#"{"v":1,"error":"unknown_peer"}"#),
            peer_to_host: vec![],
            host_to_peer: vec![],
        },
    ]
}

fn write(transport: &mut Transport, plan: &[(Vec<(Kind, u32, Vec<u8>)>, usize)]) -> Vec<Sent> {
    plan.iter()
        .map(|(frames, cut)| {
            let (mut plain, mut message) = (BytesMut::new(), Vec::new());
            for (kind, stream, body) in frames {
                frames::encode(*kind, *stream, body, &mut plain);
            }
            while !plain.is_empty() {
                let mut record = if *cut == 0 { plain.split() } else { plain.split_to(plain.len().min(*cut)) };
                frames::seal(transport, &mut record, &mut message).unwrap();
            }
            let frames =
                frames.iter().map(|(kind, stream, body)| WireFrame { r#type: *kind as u8, stream: *stream, body: hex(body) }).collect();
            Sent { frames, message: hex(&message) }
        })
        .collect()
}

fn made() -> File {
    let cases = plans()
        .into_iter()
        .map(|plan| {
            let private = |which: u8| [plan.seed * 16 + which; 32];
            let (host, peer, host_ephemeral, peer_ephemeral) = (private(1), private(2), private(3), private(4));
            let named = prologue(plan.ids.0, plan.ids.1);
            let (start, one) = fixed::start(&peer, &peer_ephemeral, &public_key(&host), &named, plan.payloads.0.as_bytes()).unwrap();
            let (two, mut at_host) = fixed::read(&host, &host_ephemeral, &named, &one).unwrap().answer(plan.payloads.1.as_bytes()).unwrap();
            let mut at_peer = start.finish(&two).ok().unwrap().1;
            Case {
                name: plan.name.into(),
                host_id: plan.ids.0.into(),
                peer_id: plan.ids.1.into(),
                host_static_private: hex(&host),
                peer_static_private: hex(&peer),
                host_ephemeral_private: hex(&host_ephemeral),
                peer_ephemeral_private: hex(&peer_ephemeral),
                payload1: plan.payloads.0.into(),
                payload2: plan.payloads.1.into(),
                message1: hex(&one),
                message2: hex(&two),
                peer_to_host: write(&mut at_peer, &plan.peer_to_host),
                host_to_peer: write(&mut at_host, &plan.host_to_peer),
            }
        })
        .collect();
    File { cases }
}

fn check(file: &File) {
    assert!(!file.cases.is_empty());
    for case in &file.cases {
        let named = prologue(&case.host_id, &case.peer_id);
        let (host, peer) = (key(&case.host_static_private), key(&case.peer_static_private));
        let (start, one) =
            fixed::start(&peer, &key(&case.peer_ephemeral_private), &public_key(&host), &named, case.payload1.as_bytes()).unwrap();
        assert_eq!(hex(&one), case.message1, "{}: message 1", case.name);
        let read = fixed::read(&host, &key(&case.host_ephemeral_private), &named, &one).unwrap();
        assert_eq!((read.payload.as_slice(), read.peer_key), (case.payload1.as_bytes(), public_key(&peer)), "{}", case.name);
        let (two, mut at_host) = read.answer(case.payload2.as_bytes()).unwrap();
        assert_eq!(hex(&two), case.message2, "{}: message 2", case.name);
        let (payload, mut at_peer) = start.finish(&two).ok().unwrap();
        assert_eq!(payload, case.payload2.as_bytes(), "{}", case.name);
        for (transport, messages) in [(&mut at_host, &case.peer_to_host), (&mut at_peer, &case.host_to_peer)] {
            let mut reader = Reader::default();
            for sent in messages {
                reader.open(transport, &unhex(&sent.message)).unwrap();
                let mut frames = Vec::new();
                while let Some(frame) = reader.next().unwrap() {
                    frames.push((frame.kind as u8, frame.stream, frame.body));
                }
                let expected: Vec<_> =
                    sent.frames.iter().map(|frame| (frame.r#type, frame.stream, Bytes::from(unhex(&frame.body)))).collect();
                assert!(frames == expected, "{}: the frames of a message", case.name);
            }
        }
    }
}

#[test]
fn the_shared_fixture_is_what_this_side_writes_and_reads() {
    let made = made();
    if std::env::var_os("KYBERN_WRITE_FIXTURES").is_some() {
        std::fs::write(path("channel.json"), serde_json::to_string_pretty(&made).unwrap() + "\n").unwrap();
    }
    let kept: File = serde_json::from_str(&std::fs::read_to_string(path("channel.json")).unwrap()).unwrap();
    assert!(kept == made, "fixtures/connect/channel.json is not what this code writes");
    check(&kept);
}

#[test]
fn what_the_typescript_client_writes_is_read_here() {
    // Written with the client, so it may not be in this checkout yet.
    let Ok(text) = std::fs::read_to_string(path("channel-ts.json")) else { return };
    check(&serde_json::from_str(&text).unwrap());
}
