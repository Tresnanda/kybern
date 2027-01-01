//! Where the pictures of a phone come from, each way in a task of its own that ends with its receiver.
//!
//! Android's are H.264 from serve-emu. An iPhone's are H.264 too, but of a kind (High) that the decoder of Kybern's page on Linux
//! doesn't read, so such a page gets JPEGs. It gets them also of an Android phone that sends more than the page reads.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context as _, Result, bail, ensure};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::json;
use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::tungstenite::Message;

use super::hub::Hub;
use super::lock;
use super::sdk::{At, Sdk};
use super::wire::{self, Part};

/// How often a phone is photographed for a page that reads nothing else of it.
const STILLS: Duration = Duration::from_millis(400);
/// The profile that every decoder reads.
const BASELINE: u8 = 66;

#[derive(Debug)]
pub struct Picture {
    /// The pictures after it need no other.
    pub key: bool,
    /// A JPEG.
    pub still: bool,
    pub size: (u16, u16),
    pub unit: Vec<u8>,
}

/// Pictures on their way. What ends them is the last thing that comes.
pub struct Pictures {
    pub next: mpsc::Receiver<Result<Picture>>,
    again: Arc<Notify>,
}

impl Pictures {
    /// Ask for a key picture, because some were left out.
    pub fn begin_again(&self) {
        self.again.notify_one();
    }

    pub fn of(hub: Arc<Hub>, sdk: Sdk, at: At, reads_all: bool) -> Self {
        // A few: what a client is too slow for should wait here, where it is noticed.
        let (to, next) = mpsc::channel(4);
        let again = Arc::new(Notify::new());
        let asked = again.clone();
        tokio::spawn(async move {
            let send = Send { to: to.clone(), reads_all };
            let done = async {
                match &at {
                    At::Android(serial) => match android(&hub, &sdk, serial, &send, &asked).await {
                        Err(Ended::Unreadable) => photographs(&sdk, serial, &send).await,
                        Err(Ended::Because(why)) => Err(why),
                        Ok(()) => Ok(()),
                    },
                    At::Simulator(udid) if reads_all => iphone(&hub, udid, &send, &asked).await,
                    At::Simulator(udid) => iphone_stills(&hub, udid, &send).await,
                    At::Avd(_) => Err(anyhow::anyhow!("the phone is off")),
                }
            };
            let ended = tokio::select! {
                done = done => done,
                () = to.closed() => return,
            };
            let why = ended.err().unwrap_or_else(|| anyhow::anyhow!("the pictures ended"));
            let _ = to.send(Err(why)).await;
        });
        Self { next, again }
    }
}

struct Send {
    to: mpsc::Sender<Result<Picture>>,
    reads_all: bool,
}

impl Send {
    async fn picture(&self, picture: Picture) -> Result<()> {
        self.to.send(Ok(picture)).await.map_err(|_| anyhow::anyhow!("nobody looks any more"))
    }
}

enum Ended {
    /// The page can't read these.
    Unreadable,
    Because(anyhow::Error),
}

impl<E: Into<anyhow::Error>> From<E> for Ended {
    fn from(error: E) -> Self {
        Self::Because(error.into())
    }
}

// ---- Android ----

/// How serve-emu gets the pictures of an emulator. From the emulator itself is faster, and needs ffmpeg with x264. Everything else
/// goes through scrcpy, which every Android has an encoder for.
async fn choose_source(hub: &Hub, sdk: &Sdk, serial: &str) {
    static CHOSEN: Mutex<Option<HashSet<(u16, String)>>> = Mutex::new(None);
    let key = (hub.port(), serial.to_owned());
    if !serial.starts_with("emulator-") || lock(&CHOSEN).get_or_insert_default().contains(&key) {
        return;
    }
    if !sdk.has_x264().await {
        lock(&CHOSEN).get_or_insert_default().insert(key);
        return;
    }
    let path = format!("/vendor/serve-emu/api/stream-mode?device={serial}");
    let body = json!({ "mode": "grpc-screenshot", "inputSource": "grpc" });
    for _ in 0..3 {
        match hub.ask(reqwest::Method::PUT, &path, Some(body.clone()), Duration::from_secs(40)).await {
            Ok(_) => {
                lock(&CHOSEN).get_or_insert_default().insert(key);
                return;
            }
            // After a try that failed the hub wants to be left alone for five seconds.
            Err(error) => {
                tracing::info!(target: "kybern::phones", error = %format!("{error:#}"), "an emulator doesn't send its own pictures yet");
                tokio::time::sleep(Duration::from_secs(6)).await;
            }
        }
    }
}

async fn android(hub: &Hub, sdk: &Sdk, serial: &str, send: &Send, again: &Notify) -> Result<(), Ended> {
    choose_source(hub, sdk, serial).await;
    let (mut to, mut from) = hub.socket(&format!("/vendor/serve-emu/ws?device={serial}&frame-meta=1")).await?.split();
    let mut size = None;
    loop {
        tokio::select! {
            message = from.next() => {
                let message = match message.context("serve-emu closed the connection")?? {
                    Message::Binary(message) => message,
                    Message::Close(why) => return Err(anyhow::anyhow!("serve-emu: {}", why.map(|why| why.reason.to_string()).unwrap_or_default()).into()),
                    _ => continue,
                };
                let Some((key, unit)) = wire::android_unit(&message) else { continue };
                if key {
                    size = wire::size(unit).or(size);
                    if !send.reads_all && wire::profile(unit).is_some_and(|profile| profile != BASELINE) {
                        return Err(Ended::Unreadable);
                    }
                }
                let Some(size) = size else { continue };
                send.picture(Picture { key, still: false, size, unit: unit.to_vec() }).await?;
            }
            () = again.notified() => to.send(Message::text(r#"{"type":"reset-video"}"#)).await?,
        }
    }
}

/// One picture after the other, as Android's own screenshots.
async fn photographs(sdk: &Sdk, serial: &str, send: &Send) -> Result<()> {
    let adb = sdk.adb.as_ref().context("this machine has no adb")?;
    let mut last = Vec::new();
    loop {
        let began = tokio::time::Instant::now();
        let mut command = sdk.command(adb);
        let taken = tokio::time::timeout(Duration::from_secs(20), command.args(["-s", serial, "exec-out", "screencap", "-p"]).output());
        let png = taken.await.context("the phone didn't answer")??.stdout;
        ensure!(png.starts_with(b"\x89PNG"), "the phone sent no picture");
        if png != last {
            let (size, unit) = tokio::task::spawn_blocking({
                let png = png.clone();
                move || jpeg(&png)
            })
            .await??;
            send.picture(Picture { key: true, still: true, size, unit }).await?;
            last = png;
        }
        tokio::time::sleep_until(began + STILLS).await;
    }
}

/// No page shows one larger than this beside a chat.
const LARGEST_STILL: u32 = 1600;
/// A phone is read well at this size, and a model pays for every pixel.
const FOR_AGENT: u32 = 1100;

pub fn for_agent(png: &[u8]) -> Result<Vec<u8>> {
    jpeg_of(png, FOR_AGENT).map(|(_, jpeg)| jpeg)
}

fn jpeg(png: &[u8]) -> Result<((u16, u16), Vec<u8>)> {
    jpeg_of(png, LARGEST_STILL)
}

fn jpeg_of(png: &[u8], largest: u32) -> Result<((u16, u16), Vec<u8>)> {
    let picture = image::load_from_memory(png)?;
    let picture = if picture.height().max(picture.width()) > largest { picture.thumbnail(largest, largest) } else { picture };
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 75).encode_image(&picture.to_rgb8())?;
    Ok(((u16::try_from(picture.width())?, u16::try_from(picture.height())?), out))
}

// ---- iPhone simulators ----

/// serve-sim has to know the simulator before it shows it.
pub async fn attach(hub: &Hub, udid: &str) -> Result<()> {
    hub.ask(reqwest::Method::POST, "/vendor/serve-sim/grid/api/start", Some(json!({ "udid": udid })), Duration::from_secs(120))
        .await
        .map(drop)
}

async fn iphone(hub: &Hub, udid: &str, send: &Send, again: &Notify) -> Result<()> {
    attach(hub, udid).await?;
    loop {
        let answer = hub.request(reqwest::Method::GET, &format!("/vendor/serve-sim/helper/{udid}/stream.avcc")).send().await?;
        let mut stream = answer.error_for_status()?.bytes_stream();
        let (mut buffer, mut parameters, mut size) = (Vec::new(), Vec::new(), None);
        loop {
            let bytes = tokio::select! {
                bytes = stream.next() => bytes.context("serve-sim ended the pictures")??,
                // Every new request begins with a key picture.
                () = again.notified() => break,
            };
            buffer.extend_from_slice(&bytes);
            while let Some(part) = wire::iphone_part(&mut buffer)? {
                match part {
                    Part::Parameters(new) => (size, parameters) = (wire::size(&new), new),
                    Part::Unit { key, unit } => {
                        let Some(size) = size else { bail!("the size of an iPhone's pictures can't be read") };
                        let unit = if key { [parameters.as_slice(), &unit].concat() } else { unit };
                        send.picture(Picture { key, still: false, size, unit }).await?;
                    }
                    // What a page shows until its decoder is ready, which takes no longer here.
                    Part::Jpeg(_) => {}
                }
            }
        }
    }
}

async fn iphone_stills(hub: &Hub, udid: &str, send: &Send) -> Result<()> {
    attach(hub, udid).await?;
    let answer = hub.request(reqwest::Method::GET, &format!("/vendor/serve-sim/helper/{udid}/stream.mjpeg")).send().await?;
    let mut stream = answer.error_for_status()?.bytes_stream();
    let mut buffer = Vec::new();
    while let Some(bytes) = stream.next().await {
        buffer.extend_from_slice(&bytes?);
        // Only the newest of those that came together.
        let mut newest = None;
        while let Some(jpeg) = wire::next_jpeg(&mut buffer)? {
            newest = Some(jpeg);
        }
        if let Some(unit) = newest {
            let size = image::ImageReader::with_format(std::io::Cursor::new(&unit), image::ImageFormat::Jpeg).into_dimensions()?;
            let size = (u16::try_from(size.0)?, u16::try_from(size.1)?);
            send.picture(Picture { key: true, still: true, size, unit }).await?;
        }
    }
    bail!("serve-sim ended the pictures")
}
