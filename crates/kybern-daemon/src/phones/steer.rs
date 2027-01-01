//! What a person does on a phone, on its way there: one line for each phone, so that everything arrives in the order it was done.
//!
//! Plain characters go as keys, by serve-emu or serve-sim. Everything else that is written is pasted, because neither has keys for it.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use anyhow::{Context as _, Result, bail};
use futures::{FutureExt as _, SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use super::hub::{Hub, Socket};
use super::scrcpy::{FromPhone, Scrcpy, Take};
use super::sdk::{At, Sdk};
use super::stream::Watched;
use super::wire::{self, Act, Finger, Point, Turned};
use super::{Phones, actions};

/// Not a thing serve-emu knows. See [`listens`].
const LISTENS: &str = "listens";
/// What serve-emu takes at once.
const LONGEST_TEXT: usize = 200;
/// For text on its way to the phone by one path before the next goes by another.
const ARRIVES: Duration = Duration::from_secs(3);
/// Between two tries to reach the phone.
const AGAIN: Duration = Duration::from_secs(1);

pub async fn run(phones: Arc<Phones>, watched: Arc<Watched>, mut acts: mpsc::Receiver<Act>) {
    loop {
        // An iPhone also says here which way up it is, so somebody listens from the start.
        let ended = match &watched.at {
            At::Android(serial) => android(&phones, &watched, serial, &mut acts).await,
            At::Simulator(udid) => iphone(&phones, &watched, udid, &mut acts).await,
            At::Avd(_) => return,
        };
        match ended {
            Ok(()) => return,
            Err(error) => tracing::info!(target: "kybern::phones", error = %format!("{error:#}"), "the way to a phone ended"),
        }
        tokio::time::sleep(AGAIN).await;
        // What was done meanwhile was aimed at something else.
        while acts.try_recv().is_ok() {}
    }
}

/// The next act, and what belongs to it: characters become one text, and of a finger's way only its end counts.
async fn next(acts: &mut mpsc::Receiver<Act>, left: &mut Option<Act>) -> Option<(Act, String)> {
    let mut act = match left.take() {
        Some(act) => act,
        None => acts.recv().await?,
    };
    let mut text = String::new();
    if let Act::Write(first) = act {
        text.push(first);
    }
    while matches!(act, Act::Write(_) | Act::Touch(Finger::Move, _)) {
        let Some(Some(more)) = acts.recv().now_or_never() else { break };
        match (&act, more) {
            (Act::Write(_), Act::Write(character)) => text.push(character),
            (Act::Touch(..), more @ Act::Touch(Finger::Move, _)) => act = more,
            (_, other) => {
                *left = Some(other);
                break;
            }
        }
    }
    Some((act, text))
}

/// The modifiers that are held, one bit each from Control on.
#[derive(Default)]
struct Held(u8);

impl Held {
    fn key(&mut self, usage: u16, down: bool) {
        if let Some(bit) = usage.checked_sub(wire::CONTROL).filter(|bit| *bit < 8) {
            self.0 = if down { self.0 | 1 << bit } else { self.0 & !(1 << bit) };
        }
    }

    fn shortcut(&self) -> bool {
        self.0 & 0b1001_1001 != 0
    }
}

// ---- Android ----

struct Android<'a> {
    socket: Socket,
    /// What was sent and not yet answered.
    unanswered: usize,
    sdk: Sdk,
    phones: &'a Arc<Phones>,
    watched: &'a Arc<Watched>,
    serial: &'a str,
    scrcpy: Option<(Scrcpy, mpsc::Receiver<FromPhone>)>,
}

async fn android(phones: &Arc<Phones>, watched: &Arc<Watched>, serial: &str, acts: &mut mpsc::Receiver<Act>) -> Result<()> {
    // Nothing is said before the first act, and a phone that is only looked at needs no second connection.
    let mut left = acts.recv().await;
    if left.is_none() {
        return Ok(());
    }
    let hub = phones.hub().await.map_err(|problem| anyhow::anyhow!(problem.detail.unwrap_or_default()))?;
    let mut socket = hub.socket(&format!("/vendor/serve-emu/ws?device={serial}&video=0")).await?;
    listens(&mut socket).await?;
    let mut to = Android { socket, unanswered: 0, sdk: phones.sdk().await, phones, watched, serial, scrcpy: None };
    let (mut held, mut pasted, mut finger) = (Held::default(), false, None);
    loop {
        let next = tokio::select! {
            next = next(acts, &mut left) => next,
            answer = to.socket.next() => { to.hear(answer)?; continue }
            Some(said) = async { match &mut to.scrcpy { Some((_, said)) => said.recv().await, None => std::future::pending().await } } => {
                if let FromPhone::Copied(text) = said { to.watched.copied(text); }
                continue;
            }
        };
        let Some((act, text)) = next else { return Ok(()) };
        match act {
            Act::Touch(what, at) => {
                // A move without a finger on the glass is only a mouse that passes by.
                if what == Finger::Move && finger.is_none() {
                    continue;
                }
                finger = (what != Finger::Up).then_some(at);
                to.send(wire::android_touch(what, at)).await?;
            }
            Act::Write(_) if text.chars().all(|c| matches!(c, ' '..='~')) => {
                for part in text.as_bytes().chunks(LONGEST_TEXT) {
                    to.send(json!({ "type": "text", "text": String::from_utf8_lossy(part) })).await?;
                }
            }
            Act::Write(_) => to.paste(&text).await,
            Act::Clipboard(text) => {
                to.paste(&text).await;
                pasted = true;
            }
            Act::Key { usage, down } => {
                held.key(usage, down);
                match usage {
                    wire::KEY_V if held.shortcut() && pasted => {}
                    wire::KEY_C | wire::KEY_X if held.shortcut() => {
                        if down {
                            to.copy(if usage == wire::KEY_C { Take::Copy } else { Take::Cut }).await;
                        }
                    }
                    wire::CONTROL..=231 => pasted &= down,
                    _ => {
                        if let Some(keycode) = wire::android_key(usage) {
                            let action = if down { "down" } else { "up" };
                            if held.0 == 0 {
                                to.send(json!({ "type": "key", "keycode": keycode, "action": action })).await?;
                            } else {
                                to.shortcut(keycode, down, wire::android_modifiers(held.0)).await;
                            }
                        }
                    }
                }
            }
            Act::Home => to.send(json!({ "type": "home" })).await?,
            Act::Back => to.send(json!({ "type": "back" })).await?,
            Act::Recents => to.send(json!({ "type": "recents" })).await?,
            Act::Rotate => {
                if let Err(error) = actions::rotate_android(&to.sdk, serial).await {
                    tracing::info!(target: "kybern::phones", error = %format!("{error:#}"), "a phone stayed as it is");
                }
            }
            Act::ReleaseAll => {
                held = Held::default();
                if let Some(at) = finger.take() {
                    to.send(wire::android_touch(Finger::Up, at)).await?;
                }
            }
        }
    }
}

/// serve-emu opens a connection before it listens to it, and what comes in between is lost. So it is asked something it has to refuse
/// until it does.
async fn listens(socket: &mut Socket) -> Result<()> {
    for _ in 0..100 {
        socket.send(Message::text(json!({ "type": LISTENS }).to_string())).await?;
        match tokio::time::timeout(Duration::from_millis(50), socket.next()).await {
            Err(_) | Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Ok(Some(Ok(Message::Text(_)))) => return Ok(()),
            Ok(_) => break,
        }
    }
    bail!("serve-emu doesn't listen")
}

impl Android<'_> {
    async fn send(&mut self, mut body: Value) -> Result<()> {
        body["ack"] = true.into();
        self.unanswered += 1;
        Ok(self.socket.send(Message::text(body.to_string())).await?)
    }

    fn hear(&mut self, message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>) -> Result<()> {
        match message.context("serve-emu closed the connection")?? {
            Message::Text(text) => {
                let said: Value = serde_json::from_str(&text).unwrap_or_default();
                if said.get("ok").is_some() && !said["error"].as_str().is_some_and(|error| error.ends_with(LISTENS)) {
                    self.unanswered = self.unanswered.saturating_sub(1);
                    if said["ok"] == false {
                        tracing::info!(target: "kybern::phones", error = said["error"].as_str(), "a phone didn't take what was done");
                    }
                }
            }
            Message::Close(_) => bail!("serve-emu closed the connection"),
            _ => {}
        }
        Ok(())
    }

    /// Until everything that was sent is there.
    async fn settle(&mut self) {
        let _ = tokio::time::timeout(ARRIVES, async {
            while self.unanswered > 0 {
                let next = self.socket.next().await;
                if self.hear(next).is_err() {
                    break;
                }
            }
        })
        .await;
        self.unanswered = 0;
    }

    async fn scrcpy(&mut self) -> Result<&mut (Scrcpy, mpsc::Receiver<FromPhone>)> {
        if self.scrcpy.is_none() {
            let tools = self.phones.tools().await.map_err(|problem| anyhow::anyhow!(problem.detail.unwrap_or_default()))?;
            let (said, hears) = mpsc::channel(4);
            self.scrcpy = Some((Scrcpy::start(&self.sdk, &tools, self.serial, said).await?, hears));
        }
        self.scrcpy.as_mut().context("just made")
    }

    async fn paste(&mut self, text: &str) {
        self.settle().await;
        let pasted = async {
            let (scrcpy, said) = self.scrcpy().await?;
            scrcpy.paste(text).await?;
            let _ = tokio::time::timeout(ARRIVES, async { while !matches!(said.recv().await, None | Some(FromPhone::Pasted)) {} }).await;
            anyhow::Ok(())
        };
        if let Err(error) = pasted.await {
            self.scrcpy = None;
            tracing::warn!(target: "kybern::phones", error = %format!("{error:#}"), "text didn't reach a phone");
        }
    }

    async fn shortcut(&mut self, keycode: u16, down: bool, modifiers: u32) {
        self.settle().await;
        let pressed = async { self.scrcpy().await?.0.key(keycode, down, modifiers).await };
        if let Err(error) = pressed.await {
            self.scrcpy = None;
            tracing::warn!(target: "kybern::phones", error = %format!("{error:#}"), "a shortcut didn't reach a phone");
        }
    }

    async fn copy(&mut self, how: Take) {
        self.settle().await;
        let asked = async { self.scrcpy().await?.0.take(how).await };
        if let Err(error) = asked.await {
            self.scrcpy = None;
            tracing::warn!(target: "kybern::phones", error = %format!("{error:#}"), "nothing was copied from a phone");
        }
    }
}

// ---- iPhone simulators ----

async fn iphone(phones: &Arc<Phones>, watched: &Arc<Watched>, udid: &str, acts: &mut mpsc::Receiver<Act>) -> Result<()> {
    let hub = phones.hub().await.map_err(|problem| anyhow::anyhow!(problem.detail.unwrap_or_default()))?;
    let (mut to, mut from) = iphone_socket(&hub, udid).await?.split();
    let (mut left, mut held, mut pasted, mut finger) = (None, Held::default(), false, None);
    loop {
        let next = tokio::select! {
            next = next(acts, &mut left) => next,
            message = from.next() => {
                match message.context("serve-sim closed the connection")?? {
                    Message::Binary(bytes) if bytes.first() == Some(&0x82) => {
                        let config: Value = serde_json::from_slice(&bytes[1..]).unwrap_or_default();
                        if let Some(name) = config["orientation"].as_str() {
                            watched.turned(Turned::read(name));
                        }
                    }
                    Message::Binary(bytes) if bytes.first() == Some(&0x92) => {
                        let said: Value = serde_json::from_slice(&bytes[1..]).unwrap_or_default();
                        if said["ok"] != true {
                            tracing::warn!(target: "kybern::phones", error = said["error"].as_str(), "an iphone took no text");
                        }
                    }
                    Message::Close(_) => bail!("serve-sim closed the connection"),
                    _ => {}
                }
                continue;
            }
        };
        let Some((act, text)) = next else { return Ok(()) };
        let mut messages = Vec::new();
        let mut key = |usage: u16, down: bool| {
            messages.push(wire::to_iphone(0x06, &json!({ "type": if down { "down" } else { "up" }, "usage": usage })))
        };
        match act {
            Act::Touch(what, at) => {
                if what == Finger::Move && finger.is_none() {
                    continue;
                }
                finger = (what != Finger::Up).then_some(at);
                messages.push(touch(watched, what, at));
            }
            Act::Write(_) => {
                let keys: Option<Vec<_>> = text.chars().map(wire::iphone_key).collect();
                match keys {
                    Some(keys) => {
                        for (usage, shift) in keys {
                            if shift {
                                key(wire::CONTROL + 1, true);
                            }
                            key(usage, true);
                            key(usage, false);
                            if shift {
                                key(wire::CONTROL + 1, false);
                            }
                        }
                    }
                    None => messages.push(paste(&text)),
                }
            }
            Act::Clipboard(text) => {
                messages.push(paste(&text));
                pasted = true;
            }
            Act::Key { usage, down } => {
                // What is Ctrl elsewhere is ⌘ there.
                let usage = if usage == wire::CONTROL { wire::COMMAND } else { usage };
                held.key(usage, down);
                if usage == wire::KEY_V && held.shortcut() && pasted {
                    continue;
                }
                if usage >= wire::CONTROL {
                    pasted &= down;
                }
                key(usage, down);
                if down && held.shortcut() && matches!(usage, wire::KEY_C | wire::KEY_X) {
                    let (sdk, watched, udid) = (phones.sdk().await, watched.clone(), udid.to_owned());
                    tokio::spawn(async move {
                        // The app copies it first.
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        if let Ok(text) = sdk.simctl(&["pbpaste", &udid]).await {
                            watched.copied(text);
                        }
                    });
                }
            }
            Act::Home | Act::Back => messages.push(wire::to_iphone(0x04, &json!({ "button": "home" }))),
            Act::Recents => messages.push(wire::to_iphone(0x04, &json!({ "button": "app_switcher" }))),
            Act::Rotate => {
                let turned = actions::next_turn(watched.turned_now());
                messages.push(wire::to_iphone(0x07, &json!({ "orientation": turned.name() })));
            }
            Act::ReleaseAll => {
                for bit in 0..8 {
                    if held.0 >> bit & 1 == 1 {
                        key(wire::CONTROL + bit, false);
                    }
                }
                held = Held::default();
                if let Some(at) = finger.take() {
                    messages.push(touch(watched, Finger::Up, at));
                }
            }
        }
        for message in messages {
            to.send(Message::binary(message)).await?;
        }
    }
}

fn touch(watched: &Watched, what: Finger, at: Point) -> Vec<u8> {
    let Point { x, y } = watched.turned_now().upright(at);
    wire::to_iphone(0x03, &json!({ "type": wire::finger_name(what, true), "x": x, "y": y }))
}

fn paste(text: &str) -> Vec<u8> {
    // serve-sim takes nothing but a whole number.
    static NUMBER: AtomicU32 = AtomicU32::new(1);
    wire::to_iphone(0x12, &json!({ "requestId": NUMBER.fetch_add(1, Ordering::Relaxed), "text": text }))
}

/// serve-sim takes input for a simulator only once somebody has asked for its pictures.
async fn iphone_socket(hub: &Arc<Hub>, udid: &str) -> Result<Socket> {
    hub.attach(udid).await?;
    let prime = hub.request(reqwest::Method::GET, &format!("/vendor/serve-sim/helper/{udid}/stream.mjpeg")).send().await?;
    drop(prime);
    hub.socket(&format!("/vendor/serve-sim/helper/ws?device={udid}")).await
}
