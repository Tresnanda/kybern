//! Keeps the desktop of TigerVNC's Xvnc, which instabox's Standard has, at its full speed.
//!
//! Xvnc paces everything that is drawn on its screen, and without a viewer of its own it does so about twice a second. Kybern's
//! pictures don't come through it, so it knows of nobody: a page that moves came at 2 pictures a second instead of 60, and what an
//! agent did showed half a second late. So Kybern connects as a viewer that asks for no pictures and sends no input.

use std::time::Duration;

use anyhow::{Result, ensure};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;

const AGAIN: Duration = Duration::from_secs(5);

/// The screen has its full speed for as long as this is kept.
pub struct Awake(Option<JoinHandle<()>>);

impl Awake {
    /// `key` is the screen's own ([`super::display::Target::key`]). Wayland needs nothing of the kind.
    pub fn of(key: &str) -> Self {
        let display = key.strip_prefix(':').and_then(|number| number.parse::<u16>().ok());
        // Where a VNC server for a display listens by custom. Whatever else is there says no hello, and is left alone.
        let port = display.and_then(|number| number.checked_add(5900)).filter(|_| cfg!(target_os = "linux") && !super::display::in_tests());
        Self(port.map(|port| {
            tokio::spawn(async move {
                loop {
                    let _ = watch(port).await;
                    tokio::time::sleep(AGAIN).await;
                }
            })
        }))
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        if let Some(task) = self.0.take() {
            task.abort();
        }
    }
}

/// Be a viewer until the server ends it.
async fn watch(port: u16) -> Result<()> {
    let mut server = TcpStream::connect(("127.0.0.1", port)).await?;
    tokio::time::timeout(Duration::from_secs(5), greet(&mut server)).await??;
    tokio::io::copy(&mut server, &mut tokio::io::sink()).await?;
    Ok(())
}

/// The hello of RFB 3.8 (RFC 6143, 7.1 to 7.3), for a server that asks for no password.
async fn greet(server: &mut TcpStream) -> Result<()> {
    let mut version = [0; 12];
    server.read_exact(&mut version).await?;
    ensure!(version.starts_with(b"RFB 003."), "it isn't a VNC server");
    server.write_all(b"RFB 003.008\n").await?;
    let mut ways = vec![0; server.read_u8().await?.into()];
    server.read_exact(&mut ways).await?;
    ensure!(ways.contains(&1), "it wants a password");
    server.write_all(&[1]).await?;
    ensure!(server.read_u32().await? == 0, "it refuses");
    // The other viewers stay.
    server.write_all(&[1]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn it_says_hello_beside_other_viewers_and_then_nothing() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let viewer = tokio::spawn(watch(listener.local_addr().unwrap().port()));
        let (mut server, _) = listener.accept().await.unwrap();
        let mut heard = [0; 12];
        server.write_all(b"RFB 003.008\n").await.unwrap();
        server.read_exact(&mut heard).await.unwrap();
        assert_eq!(&heard, b"RFB 003.008\n");
        server.write_all(&[2, 2, 1]).await.unwrap();
        assert_eq!(server.read_u8().await.unwrap(), 1, "without a password");
        server.write_all(&[0; 4]).await.unwrap();
        assert_eq!(server.read_u8().await.unwrap(), 1, "shared");
        server.write_all(&[0; 64]).await.unwrap();
        server.shutdown().await.unwrap();
        viewer.await.unwrap().unwrap();
        assert_eq!(server.read(&mut heard).await.unwrap(), 0, "no input and no wish for pictures");
    }
}
