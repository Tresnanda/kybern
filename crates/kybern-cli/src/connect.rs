//! `kybern connect`: reach this computer from anywhere, signed in with GitHub (`docs/design/connect.md`).
//!
//! The sign-in shows a link and a code, and the browser may be on any computer, so it works over SSH too.

use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use clap::Subcommand;
use futures::StreamExt;
use kybern_client::Client;
use kybern_protocol::methods::*;
use kybern_protocol::*;

/// How often the daemon is asked while the person signs in.
const EVERY: Duration = Duration::from_secs(1);
/// How long a command waits for news of the account.
const LOOK_FOR: Duration = Duration::from_millis(1500);

#[derive(Subcommand)]
pub enum ConnectCmd {
    /// Show the account, and the computers and devices on it.
    Status,
    /// List the devices, and those that wait to be let in.
    Devices,
    /// Let in the device that shows this code.
    Allow { code: String },
    /// Take a device or computer off the account. It can't get in any more, on any of your computers.
    Remove {
        /// Its name or id.
        name: String,
    },
    /// Take this computer off the account.
    SignOut,
}

pub async fn run(client: &Client, cmd: Option<ConnectCmd>, json: bool) -> Result<()> {
    act(client, cmd, json).await.map_err(plain)
}

/// The daemon's sentence without the protocol's number behind it.
fn plain(error: anyhow::Error) -> anyhow::Error {
    let text = format!("{error:#}");
    match text.rsplit_once(" (code -") {
        Some((sentence, rest)) if rest.ends_with(')') => anyhow!("{sentence}"),
        _ => error,
    }
}

async fn status(client: &Client) -> Result<ConnectStatus> {
    client.call::<ConnectStatusMethod>(Empty {}).await
}

/// The status after the daemon looked again. It answers at once with what it knows, and what is different follows as
/// `connect.changed`.
async fn fresh(client: &Client) -> Result<ConnectStatus> {
    let known = status(client).await?;
    if known.account.is_none() {
        return Ok(known);
    }
    let changed = async {
        let mut heard = client.notifications.lock().await;
        while let Some(notification) = heard.next().await {
            if notification.method == CONNECT_CHANGED_NOTIFICATION {
                return serde_json::from_value(notification.params).ok();
            }
        }
        None
    };
    Ok(tokio::time::timeout(LOOK_FOR, changed).await.ok().flatten().unwrap_or(known))
}

async fn act(client: &Client, cmd: Option<ConnectCmd>, json: bool) -> Result<()> {
    let Some(cmd) = cmd else {
        let status = sign_in(client).await?;
        if json {
            println!("{}", serde_json::to_string_pretty(&status)?);
        } else {
            println!("{}", signed_in_line(&status));
        }
        return Ok(());
    };
    let done = match cmd {
        ConnectCmd::Status => {
            let status = fresh(client).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&status)?)
            } else {
                print!("{}", render(&status))
            }
            return Ok(());
        }
        ConnectCmd::Devices => {
            let status = fresh(client).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&serde_json::json!({ "devices": status.devices, "waiting": status.waiting }))?);
            } else {
                print!("{}", render_devices(&status));
            }
            return Ok(());
        }
        ConnectCmd::Allow { code } => {
            let status = fresh(client).await?;
            let waiting = by_code(&status.waiting, &code)?;
            let decision = ConnectDecideParams { device_id: waiting.device_id.clone(), allow: true, code: Some(waiting.code.clone()) };
            client.call::<ConnectDecide>(decision).await?;
            format!("{} can connect to your computers now.", waiting.name)
        }
        ConnectCmd::Remove { name } => {
            let status = fresh(client).await?;
            let (kind, id, name) = resolve(&status, &name)?;
            client.call::<ConnectRemove>(ConnectRemoveParams { kind, id }).await?;
            format!("Removed {name}. It can't connect to your computers any more.")
        }
        ConnectCmd::SignOut => {
            let before = status(client).await?;
            client.call::<ConnectSignOut>(Empty {}).await?;
            match before.account {
                Some(account) => format!("Signed out of {}. Your threads stay on this computer.", account.login),
                None => "This computer isn't signed in to Kybern Connect.".into(),
            }
        }
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&status(client).await?)?);
    } else {
        println!("{done}");
    }
    Ok(())
}

/// Show the link and the code, and wait until the browser is done. What a person reads on the way goes to stderr.
async fn sign_in(client: &Client) -> Result<ConnectStatus> {
    let before = status(client).await?;
    if before.account.is_some() {
        return Ok(before);
    }
    let shown = client.call::<ConnectSignInStart>(Empty {}).await?;
    eprintln!("Open this page in a browser on any computer and continue with GitHub:\n\n  {}\n", shown.url);
    eprintln!("The page shows the code {}. Waiting for you to sign in. Ctrl+C cancels.", shown.code);
    loop {
        tokio::select! {
            () = tokio::time::sleep(EVERY) => {}
            _ = tokio::signal::ctrl_c() => {
                client.call::<ConnectSignInCancel>(Empty {}).await?;
                // It was done a moment before.
                let status = status(client).await?;
                if status.account.is_none() {
                    bail!("The sign-in was canceled. Nothing changed.");
                }
                return Ok(status);
            }
        }
        let status = status(client).await?;
        if status.account.is_some() {
            return Ok(status);
        }
        if let Some(problem) = &status.problem {
            bail!("{}", problem_line(problem));
        }
        if status.sign_in.is_none() {
            bail!("The sign-in was canceled. Nothing changed.");
        }
    }
}

fn problem_line(problem: &Problem) -> String {
    let title = problem.title.as_deref().unwrap_or("Kybern Connect isn't working right now");
    format!("{title}. {}", problem.hint.as_deref().unwrap_or_default()).trim().to_string()
}

fn signed_in_line(status: &ConnectStatus) -> String {
    let login = status.account.as_ref().map_or("your account", |account| account.login.as_str());
    format!("Signed in as {login}. Sign in on your phone with the same GitHub account to reach this computer from anywhere.")
}

fn by_code<'a>(waiting: &'a [ConnectWaiting], code: &str) -> Result<&'a ConnectWaiting> {
    waiting
        .iter()
        .find(|waiting| waiting.code == code.trim())
        .ok_or_else(|| anyhow!("No device shows the code {code}. Run kybern connect devices to see which ones wait."))
}

/// A device or computer by its name or id. Of several with one name, only an id says which.
fn resolve(status: &ConnectStatus, key: &str) -> Result<(ConnectKind, String, String)> {
    let machines = status.machines.iter().map(|machine| (ConnectKind::Machine, &machine.id, &machine.name));
    let devices = status.devices.iter().map(|device| (ConnectKind::Device, &device.id, &device.name));
    let all: Vec<_> = machines.chain(devices).collect();
    for matches in [
        all.iter().filter(|(_, id, _)| id.as_str() == key).collect::<Vec<_>>(),
        all.iter().filter(|(_, _, name)| name.to_lowercase() == key.trim().to_lowercase()).collect(),
    ] {
        match matches.as_slice() {
            [] => {}
            [(ConnectKind::Machine, id, _)] if status.machines.iter().any(|machine| machine.this_machine && machine.id == **id) => {
                bail!("{key} is this computer. Run kybern connect sign-out to take it off the account.")
            }
            [(kind, id, name)] => return Ok((*kind, id.to_string(), name.to_string())),
            _ => bail!("More than one is named \"{key}\". Use its id from kybern connect status --json."),
        }
    }
    bail!("Nothing on your account is named \"{key}\". Run kybern connect status to see what is.")
}

fn day(at: chrono::DateTime<chrono::Utc>) -> String {
    at.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string()
}

fn render(status: &ConnectStatus) -> String {
    let login = status.account.as_ref().map_or("your account", |account| account.login.as_str());
    let mut out = match status.state {
        ConnectState::Off => "Kybern Connect is turned off on this computer.\n".to_string(),
        ConnectState::SignedOut => "This computer isn't signed in. Run kybern connect to sign in.\n".to_string(),
        ConnectState::SigningIn => match &status.sign_in {
            Some(shown) => format!("Waiting for a sign-in at {} with the code {}.\n", shown.url, shown.code),
            None => "Signing in.\n".to_string(),
        },
        ConnectState::Connecting => format!("Signed in as {login}, connecting.\n"),
        ConnectState::Online => format!("Signed in as {login}. This computer can be reached from anywhere.\n"),
        ConnectState::Stopped => format!("Signed in as {login}. This computer can't be reached from anywhere right now.\n"),
    };
    if let Some(problem) = &status.problem {
        out.push_str(&format!("{}\n", problem_line(problem)));
    }
    if !status.machines.is_empty() {
        out.push_str("\nComputers\n");
    }
    for machine in &status.machines {
        let state = if machine.online { "online".to_string() } else { format!("last here {}", day(machine.last_active_at)) };
        let note = if machine.this_machine { "  (this computer)" } else { "" };
        out.push_str(&format!("  {:<24} {:<8} {state}{note}\n", machine.name, machine.os));
    }
    if status.account.is_some() {
        out.push('\n');
        out.push_str(&render_devices(status));
    }
    out
}

fn render_devices(status: &ConnectStatus) -> String {
    let mut out = String::new();
    if status.devices.is_empty() {
        out.push_str("No devices yet. Sign in on your phone with the same GitHub account.\n");
    } else {
        out.push_str("Devices\n");
    }
    for device in &status.devices {
        out.push_str(&format!("  {:<24} {:<8} last here {}\n", device.name, device.os, day(device.last_active_at)));
    }
    if !status.waiting.is_empty() {
        out.push_str("\nWaiting to be let in\n");
    }
    for waiting in &status.waiting {
        out.push_str(&format!("  {:<24} {:<8} kybern connect allow {}\n", waiting.name, waiting.os, waiting.code));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account() -> ConnectStatus {
        let at = "2027-01-02T12:00:00Z";
        serde_json::from_value(serde_json::json!({
            "state": "online", "account": { "id": "1", "login": "octo" }, "require_approval": true, "allowed": true,
            "machines": [
                { "id": "m1", "name": "Studio", "os": "macos", "online": true, "last_active_at": at, "this_machine": true, "member": true },
                { "id": "m2", "name": "Pixel", "os": "linux", "online": false, "last_active_at": at, "this_machine": false, "member": false }
            ],
            "devices": [{ "id": "d1", "name": "Pixel", "os": "android", "added_at": at, "last_active_at": at }],
            "waiting": [{ "device_id": "d2", "name": "iPhone", "os": "ios", "code": "0427", "asked_at": at }]
        }))
        .unwrap()
    }

    #[test]
    fn a_name_that_two_have_is_never_guessed() {
        let status = account();
        assert!(resolve(&status, "studio").unwrap_err().to_string().contains("sign-out"), "this computer isn't removed by its name");
        assert!(resolve(&status, "m1").unwrap_err().to_string().contains("sign-out"));
        assert_eq!(resolve(&status, "m2").unwrap(), (ConnectKind::Machine, "m2".into(), "Pixel".into()));
        assert!(resolve(&status, "pixel").unwrap_err().to_string().starts_with("More than one"));
        assert_eq!(resolve(&status, "d1").unwrap(), (ConnectKind::Device, "d1".into(), "Pixel".into()));
        assert!(resolve(&status, "tablet").is_err());
        assert_eq!(by_code(&status.waiting, " 0427 ").unwrap().device_id, "d2");
        assert!(by_code(&status.waiting, "427").is_err());
    }

    #[test]
    fn the_overview_says_what_to_do_next() {
        let text = render(&account());
        assert!(text.starts_with("Signed in as octo. This computer can be reached from anywhere.\n"), "{text}");
        assert!(text.contains("(this computer)") && text.contains("kybern connect allow 0427"), "{text}");
        assert!(render(&ConnectStatus { allowed: true, ..Default::default() }).contains("Run kybern connect to sign in"));
    }

    #[test]
    fn errors_are_the_sentence_alone() {
        assert_eq!(plain(anyhow!("Sign in first. Then try again. (code -32004)")).to_string(), "Sign in first. Then try again.");
        assert_eq!(plain(anyhow!("connection closed")).to_string(), "connection closed");
    }
}
