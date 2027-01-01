//! scrcpy's server on an Android phone, for its clipboard and for shortcuts: text of any script reaches an app only by being pasted,
//! what is copied there comes back the same way, and an emulator's own input knows no modifiers. It sends no picture, and it starts
//! with the first thing that needs it.
//!
//! It is scrcpy's own protocol (`control_msg.c`, `device_msg.c` of the pinned version).

use std::time::Duration;

use anyhow::{Context as _, Result, ensure};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::mpsc;

use super::install::{SCRCPY_VERSION, Tools};
use super::sdk::Sdk;

const KEY: u8 = 0;
const GET_CLIPBOARD: u8 = 8;
const SET_CLIPBOARD: u8 = 9;
/// More than scrcpy takes.
pub const LARGEST_TEXT: usize = 256 * 1024 - 14;
/// A slow emulator takes this long to start a program.
const STARTS: Duration = Duration::from_secs(20);

/// What the phone says.
#[derive(Debug)]
pub enum FromPhone {
    /// This was copied there.
    Copied(String),
    /// The text arrived.
    Pasted,
}

pub struct Scrcpy {
    to: OwnedWriteHalf,
    _program: tokio::process::Child,
}

/// What a key does with what is selected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Take {
    Copy = 1,
    Cut = 2,
}

impl Scrcpy {
    /// `said` gets what comes back, for as long as this lives.
    pub async fn start(sdk: &Sdk, tools: &Tools, serial: &str, said: mpsc::Sender<FromPhone>) -> Result<Self> {
        let number = format!("{:08x}", uuid::Uuid::new_v4().as_fields().0 & 0x7fff_ffff);
        // Not the name that serve-emu uses: each removes its own.
        let at = format!("/data/local/tmp/kybern-scrcpy-{SCRCPY_VERSION}.jar");
        let server = tools.scrcpy_server();
        sdk.adb(serial, &["push", &server.to_string_lossy(), &at]).await?;
        let port = sdk.adb(serial, &["forward", "tcp:0", &format!("localabstract:scrcpy_{number}")]).await?;
        let port: u16 = port.trim().parse().context("adb forwarded nothing")?;
        let adb = sdk.adb.as_ref().context("this machine has no adb")?;
        let mut command = sdk.command(adb);
        command.args([
            "-s",
            serial,
            "shell",
            &format!("CLASSPATH={at}"),
            "app_process",
            "/",
            "com.genymobile.scrcpy.Server",
            SCRCPY_VERSION,
        ]);
        command.args([&format!("scid={number}"), "log_level=warn", "tunnel_forward=true", "video=false", "audio=false", "control=true"]);
        command.args(["send_device_meta=false", "send_dummy_byte=true", "clipboard_autosync=false", "cleanup=false", "power_on=false"]);
        command.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        let program = command.spawn().context("start scrcpy's server")?;
        let connected = tokio::time::timeout(STARTS, connect(port)).await;
        // The connection stays, and nobody else finds the way.
        let _ = sdk.adb(serial, &["forward", "--remove", &format!("tcp:{port}")]).await;
        let (from, to) = connected.context("scrcpy's server didn't start")?.into_split();
        tokio::spawn(read(from, said));
        Ok(Self { to, _program: program })
    }

    pub async fn paste(&mut self, text: &str) -> Result<()> {
        ensure!(text.len() <= LARGEST_TEXT, "this text is too long");
        let mut message = vec![SET_CLIPBOARD];
        // Any number but zero: the phone answers with it.
        message.extend_from_slice(&1u64.to_be_bytes());
        message.push(1);
        message.extend_from_slice(&u32::try_from(text.len())?.to_be_bytes());
        message.extend_from_slice(text.as_bytes());
        Ok(self.to.write_all(&message).await?)
    }

    /// A key while others are held, which Android tells by `modifiers` alone.
    pub async fn key(&mut self, keycode: u16, down: bool, modifiers: u32) -> Result<()> {
        let mut message = vec![KEY, u8::from(!down)];
        for part in [u32::from(keycode), 0, modifiers] {
            message.extend_from_slice(&part.to_be_bytes());
        }
        Ok(self.to.write_all(&message).await?)
    }

    /// Copy or cut what is selected there. The text comes by itself.
    pub async fn take(&mut self, how: Take) -> Result<()> {
        Ok(self.to.write_all(&[GET_CLIPBOARD, how as u8]).await?)
    }
}

/// adb takes the connection before anybody listens on the phone, and closes it then. A first byte says that somebody does.
async fn connect(port: u16) -> TcpStream {
    loop {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)).await {
            let _ = stream.set_nodelay(true);
            if matches!(stream.read(&mut [0; 1]).await, Ok(1)) {
                return stream;
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn read(mut from: OwnedReadHalf, said: mpsc::Sender<FromPhone>) {
    while let Ok(kind) = from.read_u8().await {
        match kind {
            0 => {
                let Ok(length) = from.read_u32().await else { return };
                if length as usize > LARGEST_TEXT {
                    return;
                }
                let mut text = vec![0; length as usize];
                if from.read_exact(&mut text).await.is_err() {
                    return;
                }
                let _ = said.send(FromPhone::Copied(String::from_utf8_lossy(&text).into_owned())).await;
            }
            1 => {
                if from.read_u64().await.is_err() {
                    return;
                }
                let _ = said.send(FromPhone::Pasted).await;
            }
            _ => return,
        }
    }
}
