//! `kybern connect`: reach this computer from anywhere, signed in with GitHub (`docs/design/connect.md`).
//!
//! The sign-in shows a link and a code, and the browser may be on any computer, so it works over SSH too. Whoever opens the
//! link first is the one that signs in, so nothing goes on before the person here says that it was them.

use std::io::{BufRead, IsTerminal, Write};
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
    /// Let in the device or computer that shows this code.
    Allow { code: String },
    /// Take a device or computer off the account. It can't get in any more, on any of your computers.
    Remove {
        /// Its name or id.
        name: String,
    },
    /// Take this computer off the account.
    SignOut,
}

pub async fn run(client: &Client, cmd: Option<ConnectCmd>, name: Option<String>, json: bool) -> Result<()> {
    act(client, cmd, name, json).await.map_err(plain)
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

async fn act(client: &Client, cmd: Option<ConnectCmd>, name: Option<String>, json: bool) -> Result<()> {
    let Some(cmd) = cmd else {
        let status = sign_in(client, name).await?;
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
            match waiting.kind {
                ConnectWaitingKind::Connect => format!("{} can connect to your computers now.", waiting.name),
                ConnectWaitingKind::Join => format!("{} is added to your account.", waiting.name),
            }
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

/// Show the link and the code, ask whether it was this person that signed in, and wait until a computer of the account
/// allowed this one if it has to. What a person reads on the way goes to stderr.
async fn sign_in(client: &Client, name: Option<String>) -> Result<ConnectStatus> {
    let before = status(client).await?;
    if before.account.is_some() {
        return Ok(before);
    }
    if name.is_none() && !std::io::stdin().is_terminal() {
        bail!(
            "Without a terminal nobody can say whether it was you that signed in. \
             Run kybern connect --as <your GitHub name>, or run kybern connect in a terminal."
        );
    }
    let shown = client.call::<ConnectSignInStart>(ConnectSignInParams { by_link: true }).await?;
    eprintln!("Open this page in a browser on any computer and continue with GitHub:\n\n  {}\n", shown.url);
    eprintln!("The page shows the code {}. Waiting for you to sign in. Ctrl+C cancels.", shown.code);
    let (mut answered, mut waits) = (false, false);
    let mut asked = None;
    loop {
        tokio::select! {
            () = tokio::time::sleep(EVERY) => {}
            yes = answer(&mut asked) => {
                answered = true;
                let Some((account, yes)) = yes else { continue };
                say(client, &account, yes).await?;
                if !yes {
                    bail!("Nothing was added. Run kybern connect again for a new link, and open it yourself.");
                }
            }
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
        let Some(shown) = &status.sign_in else { bail!("The sign-in was canceled. Nothing changed.") };
        if let Some(allow) = shown.allow.as_ref().filter(|_| !waits) {
            waits = true;
            eprintln!("{}\nWaiting. Ctrl+C cancels.", allow_line(allow));
        }
        let Some(account) = shown.signed_in.clone().filter(|_| !answered && asked.is_none() && shown.allow.is_none()) else { continue };
        match &name {
            Some(name) => {
                answered = true;
                let yes = same_login(name, &account.login);
                say(client, &account, yes).await?;
                if !yes {
                    bail!("@{} signed in, not @{}. Nothing was added.", account.login, name.trim().trim_start_matches('@'));
                }
            }
            None => asked = Some(ask(account)),
        }
    }
}

async fn say(client: &Client, account: &ConnectAccount, yes: bool) -> Result<()> {
    client.call::<ConnectSignInAnswer>(ConnectSignInAnswerParams { account_id: account.id.clone(), yes }).await.map(|_| ())
}

/// GitHub's names don't tell upper from lower case.
fn same_login(given: &str, login: &str) -> bool {
    given.trim().trim_start_matches('@').eq_ignore_ascii_case(login)
}

type Asked = tokio::sync::oneshot::Receiver<(ConnectAccount, bool)>;

/// Ask in the terminal. The answer is read on a thread of its own, which nobody waits for when the sign-in ends first.
fn ask(account: ConnectAccount) -> Asked {
    let (tell, asked) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        loop {
            eprint!("\nSigned in as @{}. Is this you? [y/n] ", account.login);
            let _ = std::io::stderr().flush();
            let mut line = String::new();
            let read = std::io::stdin().lock().read_line(&mut line).unwrap_or(0);
            let yes = match yes_or_no(&line) {
                Some(yes) => yes,
                None if read > 0 => continue,
                // The terminal is gone, which is no yes.
                None => false,
            };
            let _ = tell.send((account, yes));
            return;
        }
    });
    asked
}

fn yes_or_no(line: &str) -> Option<bool> {
    match line.trim().to_lowercase().as_str() {
        "y" | "yes" => Some(true),
        "n" | "no" => Some(false),
        _ => None,
    }
}

/// The answer once there is one, and never when nothing was asked.
async fn answer(asked: &mut Option<Asked>) -> Option<(ConnectAccount, bool)> {
    let Some(waiting) = asked else { return std::future::pending().await };
    let answer = waiting.await.ok();
    *asked = None;
    answer
}

fn allow_line(allow: &ConnectAllow) -> String {
    let on = match allow.machines.as_slice() {
        [one] => format!("on {one}"),
        many => format!("on one of your computers ({})", many.join(", ")),
    };
    format!(
        "Allow this computer {on}: open Kybern there, or run kybern connect allow {} there. It shows the code {}.",
        allow.code, allow.code
    )
}

fn problem_line(problem: &Problem) -> String {
    let title = problem.title.as_deref().unwrap_or("Kybern Connect isn't working right now");
    format!("{title}. {}", problem.hint.as_deref().unwrap_or_default()).trim().to_string()
}

fn signed_in_line(status: &ConnectStatus) -> String {
    let login = status.account.as_ref().map_or("your account", |account| account.login.as_str());
    let mut line =
        format!("Signed in as {login}. Sign in on your phone with the same GitHub account to reach this computer from anywhere.");
    if status.machines.iter().any(|machine| machine.this_machine && machine.unconfirmed) {
        line.push_str("\nIt can't connect to your other computers until you allow it on one of them.");
    }
    line
}

fn by_code<'a>(waiting: &'a [ConnectWaiting], code: &str) -> Result<&'a ConnectWaiting> {
    let shown: Vec<_> = waiting.iter().filter(|waiting| waiting.code == code.trim()).collect();
    match shown.as_slice() {
        [one] => Ok(one),
        [] => bail!("Nothing that waits shows the code {code}. Run kybern connect devices to see what waits."),
        _ => bail!("More than one shows the code {code}. Ask again on the one you want to allow, for another code."),
    }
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
            Some(ConnectSignIn { allow: Some(allow), .. }) => format!("{}\n", allow_line(allow)),
            Some(ConnectSignIn { signed_in: Some(account), .. }) => {
                format!("@{} signed in. This computer waits for somebody to say whether that is you. Run kybern connect.\n", account.login)
            }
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
        let note = match (machine.this_machine, machine.unconfirmed) {
            (true, _) => "  (this computer)",
            (false, true) => "  (not allowed by another computer yet)",
            (false, false) => "",
        };
        out.push_str(&format!("  {:<24} {:<8} {state}{note}\n", machine.name, machine.os));
    }
    if status.account.is_some() {
        out.push('\n');
        out.push_str(&render_devices(status));
    }
    if !status.joined.is_empty() {
        out.push_str("\nNew on your account\n");
    }
    for joined in &status.joined {
        let at = joined.at.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M");
        out.push_str(&format!("  {} signed in {at}. Not yours? Run kybern connect remove {}\n", joined.name, joined.id));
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
            "waiting": [{ "kind": "connect", "device_id": "d2", "name": "iPhone", "os": "ios", "code": "0427", "asked_at": at }]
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
        let twice = [status.waiting[0].clone(), status.waiting[0].clone()];
        assert!(by_code(&twice, "0427").unwrap_err().to_string().starts_with("More than one"));
    }

    #[test]
    fn only_a_yes_is_one_and_a_name_is_compared_as_github_does() {
        assert_eq!(["y\n", " YES ", "n", "No\n"].map(yes_or_no), [Some(true), Some(true), Some(false), Some(false)]);
        assert_eq!(["", "\n", "yep", "octocat"].map(yes_or_no), [None; 4]);
        assert!(same_login("@OctoCat ", "octocat") && same_login("octocat", "Octocat"));
        assert!(!same_login("octocat2", "octocat") && !same_login("", "octocat"));
    }

    #[test]
    fn the_overview_says_what_to_do_next() {
        let text = render(&account());
        assert!(text.starts_with("Signed in as octo. This computer can be reached from anywhere.\n"), "{text}");
        assert!(text.contains("(this computer)") && text.contains("kybern connect allow 0427"), "{text}");
        assert!(render(&ConnectStatus { allowed: true, ..Default::default() }).contains("Run kybern connect to sign in"));
        let mut news = account();
        let at = news.devices[0].added_at;
        news.joined.push(ConnectJoined { kind: ConnectKind::Device, id: "d1".into(), name: "Pixel 9".into(), at });
        let text = render(&news);
        assert!(text.contains("Pixel 9 signed in 20") && text.contains("kybern connect remove d1"), "{text}");
        let allow = ConnectAllow { code: "4821".into(), machines: vec!["Studio".into(), "Mini".into()] };
        assert!(allow_line(&allow).contains("(Studio, Mini)") && allow_line(&allow).contains("kybern connect allow 4821"));
    }

    #[test]
    fn errors_are_the_sentence_alone() {
        assert_eq!(plain(anyhow!("Sign in first. Then try again. (code -32004)")).to_string(), "Sign in first. Then try again.");
        assert_eq!(plain(anyhow!("connection closed")).to_string(), "connection closed");
    }
}
