//! A Mac with one simulator, for tests anywhere: `xcrun`, serve-sim and agent-device answer as the real ones do. Their shapes are
//! those of the pinned versions (`expo-device-hub/vendor/serve-sim`, `agent-device`).

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use futures::StreamExt as _;
use kybern_protocol::process::write_executable;
use serde_json::{Value, json};

use super::hub::Hub;
use super::install::Tools;
use super::sdk::Sdk;
use super::{Phones, lock};
use crate::network::testutil::TempDir;

pub const UDID: &str = "A1B2C3D4-0000-4000-8000-00000000ABCD";
pub const PHONE: &str = "sim:A1B2C3D4-0000-4000-8000-00000000ABCD";
const TOKEN: &str = "a-token-that-only-the-hub-knows";
/// Parameters of a picture of 402 x 874 in High profile, as x264 wrote them.
const SPS: &[u8] =
    &[0x67, 0x64, 0, 0x16, 0xac, 0xd9, 0x41, 0xa0, 0x6f, 0xe2, 0x24, 0xc0, 0x44, 0, 0, 3, 0, 4, 0, 0, 3, 0, 0x28, 0x3c, 0x58, 0xb6, 0x58];
const PPS: &[u8] = &[0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0];

/// What a person's or an agent's doing became, as the phone got it.
#[derive(Clone, Default)]
pub struct Got(Arc<Mutex<Vec<(u8, Value)>>>);

impl Got {
    /// Every message of this kind so far.
    pub fn of(&self, tag: u8) -> Vec<Value> {
        lock(&self.0).iter().filter(|(one, _)| *one == tag).map(|(_, body)| body.clone()).collect()
    }
}

pub struct Mac {
    pub got: Got,
    folder: TempDir,
}

impl Mac {
    /// This daemon's computer becomes a Mac with a simulator that is on.
    pub async fn for_daemon(phones: &Phones) -> Self {
        let folder = TempDir::new("pretend-mac");
        let list = json!({
            "runtimes": [{ "identifier": "com.apple.CoreSimulator.SimRuntime.iOS-27-1", "name": "iOS 27.1", "isAvailable": true, "platform": "iOS" }],
            "devices": { "com.apple.CoreSimulator.SimRuntime.iOS-27-1": [{
                "udid": UDID, "name": "iPhone 17 Pro", "state": "Booted", "isAvailable": true, "lastBootedAt": "2026-12-30T10:00:00Z",
                "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
            }] },
        });
        let at = |name: &str| folder.path().join(name);
        std::fs::write(at("list.json"), list.to_string()).unwrap();
        image::RgbImage::new(40, 87).save(at("screen.png")).unwrap();
        // A "-" isn't the standard output for the real one, so it gets no picture.
        let listed = at("list.json").display().to_string();
        let xcrun = format!(
            "#!/bin/sh\n[ \"$2\" = list ] && exec cat '{listed}'\n\
             [ \"$2\" = shutdown ] && sed 's/Booted/Shutdown/' '{listed}' > '{listed}.new' && exec mv '{listed}.new' '{listed}'\n[ \"$2 $4\" = 'io screenshot' ] && [ \"$6\" != - ] && exec cp '{}' \"$6\"\nexit 0\n",
            at("screen.png").display()
        );
        write_executable(&at("xcrun"), &xcrun).unwrap();
        // agent-device is started as `node agent-device.mjs <command> <words…> --session …`.
        let node = "#!/bin/sh\nshift; case \"$1 $2\" in *http://*) echo \"Opened $2\"; exec curl -sf \"$2\";; esac\n\
                    [ \"$1\" = install ] && exec cat \"$2\"\necho \"$@\"\n";
        write_executable(&at("node"), node).unwrap();
        let got = Got::default();
        let busy = Arc::new(tokio::sync::Mutex::new(()));
        let app = Router::new()
            .route("/readyz", get(|| async { "ok" }))
            .route("/api/devices/boot", post(move || boot(listed.clone().into())))
            .route("/vendor/serve-sim/grid/api/start", post(move || start(busy.clone())))
            .route("/vendor/serve-sim/appstate", get(|| async { "data: {\"bundleId\":\"com.acme.shop\",\"label\":\"Acme Shop\"}\n\n" }))
            .route("/vendor/serve-sim/helper/{udid}/stream.mjpeg", get(|| async { "" }))
            .route("/vendor/serve-sim/helper/{udid}/stream.avcc", get(|| async { Body::from_stream(pictures()) }))
            .route("/vendor/serve-sim/helper/ws", get(control))
            .with_state(got.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await });
        *lock(&phones.sdk) = Some((Sdk::with_xcrun(at("xcrun")), Instant::now() + std::time::Duration::from_secs(3600)));
        *lock(&phones.tools) = Some(Tools::at(at("node"), PathBuf::from("/nowhere")));
        *phones.hub.lock().await = Some(Arc::new(Hub::at(port, TOKEN)));
        Self { got, folder }
    }

    /// Its simulator is off.
    pub fn is_off(&self) {
        let list = self.folder().join("list.json");
        std::fs::write(&list, std::fs::read_to_string(&list).unwrap().replace("Booted", "Shutdown")).unwrap();
    }

    /// Its Xcode has nothing to run.
    pub fn has_no_ios(&self) {
        std::fs::write(self.folder().join("list.json"), r#"{"runtimes":[],"devices":{}}"#).unwrap();
    }

    pub fn folder(&self) -> &std::path::Path {
        self.folder.path()
    }
}

async fn boot(list: PathBuf) -> axum::Json<Value> {
    std::fs::write(&list, std::fs::read_to_string(&list).unwrap().replace("Shutdown", "Booted")).unwrap();
    axum::Json(json!({ "ok": true }))
}

/// It refuses one of two at a time, as the real one does.
async fn start(busy: Arc<tokio::sync::Mutex<()>>) -> (StatusCode, axum::Json<Value>) {
    let Ok(_busy) = busy.try_lock() else {
        let why = "Cannot release launch state while this process is updating it.";
        return (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(json!({ "ok": false, "error": why })));
    };
    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    (StatusCode::OK, axum::Json(json!({ "ok": true })))
}

/// serve-sim's stream: the parameters, a key picture, then others.
fn pictures() -> impl futures::Stream<Item = Result<Bytes, std::io::Error>> {
    let part = |tag: u8, body: &[u8]| Bytes::from([&u32::try_from(body.len() + 1).unwrap().to_be_bytes()[..], &[tag], body].concat());
    let unit = |unit: &[u8]| [&u32::try_from(unit.len()).unwrap().to_be_bytes()[..], unit].concat();
    let sized = |unit: &[u8]| [&u16::try_from(unit.len()).unwrap().to_be_bytes()[..], unit].concat();
    let description = [&[1, 0x64, 0, 0x16, 0xff, 0xe1][..], &sized(SPS), &[1], &sized(PPS)].concat();
    let first = [part(1, &description), part(2, &unit(&[0x65, 1, 2, 3]))];
    futures::stream::iter(first.map(Ok)).chain(futures::stream::unfold(0u8, move |n| async move {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        Some((Ok(part(3, &unit(&[0x41, n]))), n.wrapping_add(1)))
    }))
}

async fn control(State(got): State<Got>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> axum::response::Response {
    assert_eq!(headers["authorization"], format!("Bearer {TOKEN}"));
    upgrade.on_upgrade(|mut socket| async move {
        let config = |way: &str| {
            let body = json!({ "width": 402, "height": 874, "orientation": way }).to_string();
            Message::Binary([&[0x82], body.as_bytes()].concat().into())
        };
        let _ = socket.send(config("portrait")).await;
        while let Some(Ok(message)) = socket.recv().await {
            let Message::Binary(bytes) = message else { continue };
            let body: Value = serde_json::from_slice(&bytes[1..]).unwrap();
            // What the real one refuses.
            if bytes[0] == 0x12 && !body["requestId"].as_u64().is_some_and(|number| number > 0) {
                continue;
            }
            let way = body["orientation"].as_str().map(str::to_owned);
            lock(&got.0).push((bytes[0], body));
            if let Some(way) = way {
                let _ = socket.send(config(&way)).await;
            }
        }
    })
}
