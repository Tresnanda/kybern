//! What a client sees of a phone and does on it, against a Mac that is only pretended.

use std::time::Duration;

use futures::{SinkExt as _, StreamExt as _};
use kybern_client::{Client, Endpoint};
use kybern_protocol::methods::{PhonesList, PhonesScreenControl, PhonesScreenOpen};
use kybern_protocol::{PhoneParams, PhoneState, PhonesListParams, PhonesScreenControlParams, Scope};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use super::pretend::{Mac, PHONE, UDID};
use crate::network::harness::{Cluster, Node, WAIT, eventually};
use crate::screen::wire::{ACK, INPUT, TRACKS, generation, kind, message};

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A client at the phone.
struct Page {
    socket: Socket,
    generation: u32,
}

impl Page {
    async fn open(node: &Node, client: &Client, may_use: bool) -> Self {
        let opened = client.call::<PhonesScreenOpen>(PhoneParams { phone: PHONE.into() }).await.unwrap();
        if may_use {
            client.call::<PhonesScreenControl>(PhonesScreenControlParams { ticket: opened.ticket }).await.unwrap();
        }
        let url = format!("{}{}/stream?high=1", node.http_url().replace("http", "ws"), opened.path);
        let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        Self { socket, generation: 0 }
    }

    /// Read on until `found` says something. Pictures are drawn meanwhile, as a page does.
    async fn until<T>(&mut self, what: &str, mut found: impl FnMut(Option<&Value>, Option<&[u8]>) -> Option<T>) -> T {
        let reading = async {
            loop {
                match self.socket.next().await.unwrap().unwrap() {
                    Message::Text(text) => {
                        if let Some(found) = found(Some(&serde_json::from_str(&text).unwrap()), None) {
                            return found;
                        }
                    }
                    Message::Binary(bytes) => {
                        self.generation = generation(&bytes).unwrap();
                        if kind(&bytes) == Some(10) {
                            self.socket.send(Message::Binary(message(TRACKS, self.generation, &[1]).into())).await.unwrap();
                        }
                        if kind(&bytes) != Some(1) {
                            continue;
                        }
                        let mut drawn = message(ACK, self.generation, &[0; 4]);
                        drawn[12..16].copy_from_slice(&bytes[12..16]);
                        self.socket.send(Message::Binary(drawn.into())).await.unwrap();
                        if let Some(found) = found(None, Some(&bytes)) {
                            return found;
                        }
                    }
                    _ => {}
                }
            }
        };
        tokio::time::timeout(WAIT, reading).await.unwrap_or_else(|_| panic!("nothing came of: {what}"))
    }

    async fn says(&mut self, said: Value) {
        self.socket.send(Message::text(said.to_string())).await.unwrap();
    }

    async fn record(&mut self, what: u8, code: u16, value: i32, at: (f64, f64)) {
        let mut record = [0u8; 16];
        record[0] = what;
        record[2..4].copy_from_slice(&code.to_be_bytes());
        record[4..8].copy_from_slice(&value.to_be_bytes());
        for (place, share) in [(8, at.0), (10, at.1)] {
            record[place..place + 2].copy_from_slice(&((share * 65535.0) as u16).to_be_bytes());
        }
        self.socket.send(Message::Binary(message(INPUT, self.generation, &record).into())).await.unwrap();
    }

    async fn tap(&mut self, at: (f64, f64)) {
        self.record(4, 1, 0, at).await;
        self.record(5, 1, 0, at).await;
    }
}

async fn mac() -> (Cluster, Node, Mac, Client) {
    let cluster = Cluster::alone("mac");
    let node = cluster.start("mac", false).await;
    let mac = Mac::for_daemon(&node.state.phones).await;
    let client = Client::connect(&Endpoint { url: node.ws_url(), token: node.device_token(&Scope::ALL) }).await.unwrap();
    (cluster, node, mac, client)
}

#[tokio::test]
async fn the_picture_and_the_touches_of_an_iphone_attach_one_after_the_other() {
    let (_cluster, node, _mac, _client) = mac().await;
    let hub = node.state.phones.hub().await.unwrap();
    let (picture, touches) = tokio::join!(hub.attach(UDID), hub.attach(UDID));
    picture.unwrap();
    touches.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_iphone_is_listed_shown_and_used_the_way_serve_sim_speaks() {
    let (_cluster, node, mac, client) = mac().await;
    let listed = loop {
        let listed = client.call::<PhonesList>(PhonesListParams { open: true }).await.unwrap();
        if !listed.phones.is_empty() {
            break listed;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!((listed.phones[0].id.as_str(), listed.phones[0].version.as_str()), (PHONE, "iOS 27.1"));
    assert_eq!(listed.phones[0].state, PhoneState::On);

    let mut page = Page::open(&node, &client, true).await;
    let (mut first, mut app) = (None, None);
    let (first, app) = page
        .until("a picture, and the app in front", |said, picture| {
            first = first.take().or(picture.map(<[u8]>::to_vec));
            let settings = said.filter(|said| said["type"] == "settings");
            app = app.take().or(settings.map(|said| said["settings"]["app"]["name"].clone()));
            first.clone().zip(app.clone())
        })
        .await;
    assert_eq!((&first[20..24], &first[32..37]), (&[1, 0x92, 3, 0x6a][..], &[0, 0, 0, 1, 0x67][..]), "402 x 874, with its parameters");
    assert!(first.windows(5).any(|five| five == [0, 0, 0, 1, 0x65]), "and it is a key picture");
    assert_eq!(app, "Acme Shop");

    page.tap((0.25, 0.5)).await;
    for character in "Hé".chars() {
        page.record(8, 0, character as i32, (0.0, 0.0)).await;
    }
    eventually("the text arrives", WAIT, || !mac.got.of(0x12).is_empty()).await;
    let touches = mac.got.of(0x03);
    assert_eq!((touches[0]["type"].clone(), touches.len()), (json!("begin"), 2));
    assert!((touches[0]["x"].as_f64().unwrap() - 0.25).abs() < 0.001, "{touches:?}");
    assert_eq!(mac.got.of(0x12)[0]["text"], "Hé", "no key writes it, so it is pasted");

    // Ctrl is ⌘ there.
    page.record(1, 224, 0, (0.0, 0.0)).await;
    page.record(1, 4, 0, (0.0, 0.0)).await;
    eventually("the shortcut arrives", WAIT, || mac.got.of(0x06).len() >= 2).await;
    assert_eq!(mac.got.of(0x06)[0], json!({ "type": "down", "usage": 227 }));

    // It turns, its pictures don't: the page is told how far, and a finger is where the person sees it.
    page.says(json!({ "type": "press", "button": "rotate" })).await;
    let quarters =
        page.until("it turned", |said, _| said.filter(|said| said["type"] == "turn" && said["quarters"] != 0)?["quarters"].as_u64()).await;
    let before = mac.got.of(0x03).len();
    page.tap((0.1, 0.2)).await;
    eventually("the finger arrives", WAIT, || mac.got.of(0x03).len() > before).await;
    let touch = &mac.got.of(0x03)[before];
    assert_eq!(quarters, 3);
    assert!((touch["x"].as_f64().unwrap() - 0.8).abs() < 0.001 && (touch["y"].as_f64().unwrap() - 0.1).abs() < 0.001, "{touch}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_that_may_only_look_touches_nothing() {
    let (_cluster, node, mac, client) = mac().await;
    let mut page = Page::open(&node, &client, false).await;
    page.until("a picture", |_, picture| picture.map(drop)).await;
    page.says(json!({ "type": "take" })).await;
    page.tap((0.5, 0.5)).await;
    page.says(json!({ "type": "press", "button": "home" })).await;
    // Another one that may is served after it, so the first one's would be there by now.
    let mut other = Page::open(&node, &client, true).await;
    other.until("a picture", |_, picture| picture.map(drop)).await;
    other.says(json!({ "type": "press", "button": "recents" })).await;
    eventually("the other one's arrives", WAIT, || !mac.got.of(0x04).is_empty()).await;
    assert_eq!(mac.got.of(0x04), [json!({ "button": "app_switcher" })]);
    assert!(mac.got.of(0x03).is_empty());
}
