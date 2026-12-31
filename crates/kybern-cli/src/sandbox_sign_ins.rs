//! `kybern sandboxes sign-ins`: the one sign-in per agent that every sandbox uses.
//!
//! A code or key is typed at a prompt or comes on standard input, never as an argument, where other programs and the
//! shell's history could see it.

use std::io::{BufRead, IsTerminal, Read, Write};
use std::time::Duration;

use anyhow::{Result, anyhow};
use clap::{Subcommand, ValueEnum};
use kybern_client::Client;
use kybern_protocol::methods::{DaemonInfoMethod, Empty};
use kybern_protocol::*;

/// `kybern new --sign-in`.
#[derive(Clone, Copy, ValueEnum)]
pub enum SignInFrom {
    /// Yours at the sandbox service.
    Service,
    /// The one Kybern keeps for sandboxes.
    Kybern,
}

impl From<SignInFrom> for SandboxSignInFrom {
    fn from(from: SignInFrom) -> Self {
        match from {
            SignInFrom::Service => Self::Service,
            SignInFrom::Kybern => Self::Kybern,
        }
    }
}

/// An older daemon would leave the choice out and use the other sign-in.
pub async fn ensure_choice(client: &Client) -> Result<()> {
    let info = client.call::<DaemonInfoMethod>(Empty {}).await?;
    let knows = info.features.iter().any(|feature| feature == features::SANDBOX_SIGN_IN_CHOICE_V1);
    anyhow::ensure!(knows, "This Kybern can't choose a sign-in for one sandbox yet. Update it, or leave out --sign-in.");
    Ok(())
}

#[derive(Subcommand)]
pub enum SignedInCmd {
    /// The agent sign-ins sandboxes use. Your normal sign-ins are separate and stay as they are.
    SignIns {
        #[command(subcommand)]
        cmd: SignInsCmd,
    },
    /// Your GitHub login in sandboxes, so git push and gh work there. Turning it off stops new use; only revoking the
    /// token at GitHub ends one that was handed out.
    Github {
        #[command(subcommand)]
        cmd: GithubCmd,
    },
}

#[derive(Subcommand)]
pub enum GithubCmd {
    /// Show whether sandboxes get it, and ask GitHub whether it still works.
    Status {
        /// A project id, to see what its sandboxes get.
        #[arg(long)]
        project: Option<ProjectId>,
    },
    /// Turn it on, off, or back to automatic (on when there is a login).
    Set {
        #[arg(value_parser = ["on", "off", "auto"])]
        value: String,
        /// Only for this project (id); auto then follows the switch for all.
        #[arg(long)]
        project: Option<ProjectId>,
    },
    /// Use a token of your own, read from standard input, instead of the GitHub CLI's login.
    SetToken,
    /// Forget that token.
    RemoveToken,
}

#[derive(Subcommand)]
pub enum SignInsCmd {
    /// Show which agents are signed in for sandboxes.
    List,
    /// Sign in with the browser: Claude Code, or Antigravity with Google.
    Start { agent: ProviderKind },
    /// Use an API key, or a token of `claude setup-token` for Claude Code, read from standard input.
    SetKey {
        agent: ProviderKind,
        /// The variable the key is for, such as OPENROUTER_API_KEY. Leave it out for the agent's usual one.
        #[arg(long)]
        variable: Option<String>,
    },
    /// Use an account of this machine (Codex).
    UseAccount {
        agent: ProviderKind,
        /// Leave it out for whichever is the default.
        account: Option<String>,
    },
    /// Choose which sign-in an agent uses: `automatic` is the sandbox service's own where it has one, else Kybern's.
    Prefer {
        agent: ProviderKind,
        #[arg(value_parser = ["automatic", "kybern"])]
        prefer: String,
    },
    /// Remove an agent's sign-in for sandboxes.
    Remove { agent: ProviderKind },
}

fn line(sign_in: &SandboxSignIn) -> String {
    let source = match &sign_in.source {
        Some(SandboxSignInSource::Browser { account: Some(account) }) => format!("  made for sandboxes ({account})"),
        Some(SandboxSignInSource::Browser { account: None }) => "  made for sandboxes".to_string(),
        Some(SandboxSignInSource::SetupToken) => "  pasted setup token, end unknown".to_string(),
        Some(SandboxSignInSource::ApiKey { variable }) => format!("  API key ({variable})"),
        Some(SandboxSignInSource::Account { account }) => format!("  account {account}"),
        None => String::new(),
    };
    let status = match sign_in.status {
        SandboxSignInStatus::SignedIn => "signed in",
        SandboxSignInStatus::Expired => "ended, sign in again",
        SandboxSignInStatus::SignedOut => "signed out",
    };
    let until = match (sign_in.status, sign_in.expires_at) {
        (SandboxSignInStatus::SignedIn, Some(at)) => format!("  until {}", at.format("%Y-%m-%d")),
        _ => String::new(),
    };
    let there = |at: &SandboxServiceSignIn| match (at.through, at.service_has) {
        (SandboxSignInThrough::Service, _) => format!("{}: its own", at.service),
        (SandboxSignInThrough::Kybern, _) => format!("{}: Kybern's", at.service),
        (SandboxSignInThrough::Nobody, None) => format!("{}: unknown", at.service),
        (SandboxSignInThrough::Nobody, _) => format!("{}: none", at.service),
    };
    let services: Vec<_> = sign_in.services.iter().map(there).collect();
    let services = if services.is_empty() { String::new() } else { format!("  [{}]", services.join(", ")) };
    let always = if sign_in.prefer == SandboxSignInPreference::Kybern { "  always Kybern's" } else { "" };
    format!("{:<12} {status}{source}{until}{always}{services}", sign_in.agent.display_name())
}

fn show(sign_in: &SandboxSignIn, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(sign_in)?);
    } else {
        println!("{}", line(sign_in));
    }
    Ok(())
}

async fn sign_in(client: &Client, agent: ProviderKind, json: bool) -> Result<()> {
    if !std::io::stdin().is_terminal() {
        return Err(anyhow!("Run this in a terminal: the sign-in page ends with a code to paste."));
    }
    let mut flow = client.call::<SandboxSignInStart>(SandboxSignInAgentParams { agent }).await?;
    let mut page_shown: Option<String> = None;
    let id = flow.id.clone();
    let get = || client.call::<SandboxSignInGet>(SandboxSignInFlowParams { id: id.clone() });
    loop {
        match flow.phase {
            SandboxSignInPhase::Starting | SandboxSignInPhase::Checking => {
                tokio::time::sleep(Duration::from_millis(300)).await;
                flow = get().await?;
            }
            SandboxSignInPhase::Waiting => {
                if flow.code_rejected {
                    eprintln!("That code didn't work.");
                }
                if flow.page.is_none() {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    flow = get().await?;
                    continue;
                }
                if page_shown != flow.page {
                    eprintln!("Open this page and sign in:\n\n{}\n", flow.page.as_deref().unwrap_or_default());
                    page_shown = flow.page.clone();
                }
                let Some(code) = typed("Paste the code it shows: ").await? else {
                    client.call::<SandboxSignInCancel>(SandboxSignInFlowParams { id: id.clone() }).await?;
                    eprintln!("Canceled.");
                    return Ok(());
                };
                flow = client.call::<SandboxSignInSubmitCode>(SandboxSignInCodeParams { id: id.clone(), code }).await?;
            }
            SandboxSignInPhase::Choosing => {
                eprintln!("\nYour account has several plans:");
                for (at, plan) in flow.plans.iter().enumerate() {
                    eprintln!("  {}. {plan}", at + 1);
                }
                let Some(plan) = typed(&format!("Use which one (1-{}): ", flow.plans.len())).await? else {
                    client.call::<SandboxSignInCancel>(SandboxSignInFlowParams { id: id.clone() }).await?;
                    eprintln!("Canceled.");
                    return Ok(());
                };
                let Some(plan) = plan.0.parse::<u32>().ok().and_then(|n| n.checked_sub(1)).filter(|at| (*at as usize) < flow.plans.len())
                else {
                    eprintln!("Type the number of a plan.");
                    continue;
                };
                flow = client.call::<SandboxSignInChoosePlan>(SandboxSignInPlanParams { id: id.clone(), plan }).await?;
            }
            SandboxSignInPhase::SignedIn => break,
            SandboxSignInPhase::Canceled => return Err(anyhow!("The sign-in was canceled.")),
            SandboxSignInPhase::Failed => {
                let problem = flow.problem.unwrap_or_else(|| Problem::new(ProblemKind::Internal, ""));
                let title = problem.title.unwrap_or_else(|| "Couldn't sign in".into());
                return Err(anyhow!("{title}. {}", problem.hint.unwrap_or_default()));
            }
        }
    }
    let all = client.call::<SandboxSignInsList>(Empty {}).await?.sign_ins;
    all.iter().find(|sign_in| sign_in.agent == agent).map_or(Ok(()), |sign_in| show(sign_in, json))
}

/// The line typed after `prompt`; `None` for an empty one.
async fn typed(prompt: &str) -> Result<Option<SecretText>> {
    eprint!("{prompt}");
    std::io::stderr().flush()?;
    let line = tokio::task::spawn_blocking(|| {
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line).map(|_| SecretText(line.trim().to_string()))
    })
    .await??;
    Ok(Some(line).filter(|line| !line.0.is_empty()))
}

/// A key or token from standard input.
fn secret(what: &str) -> Result<SecretText> {
    if std::io::stdin().is_terminal() {
        eprintln!("Paste the {what}, then press Enter and Ctrl+D.");
    }
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    Ok(SecretText(text.trim().to_string()))
}

async fn github(client: &Client, cmd: GithubCmd, json: bool) -> Result<()> {
    let view = match cmd {
        GithubCmd::Status { project } => {
            client.call::<SandboxGithubGet>(SandboxGithubGetParams { project_id: project, check: true }).await?
        }
        GithubCmd::Set { value, project } => {
            let enabled = match value.as_str() {
                "on" => Some(true),
                "off" => Some(false),
                _ => None,
            };
            client.call::<SandboxGithubSet>(SandboxGithubSetParams { project_id: project, enabled }).await?
        }
        GithubCmd::SetToken => client.call::<SandboxGithubSetToken>(SandboxGithubTokenParams { token: secret("token")? }).await?,
        GithubCmd::RemoveToken => client.call::<SandboxGithubRemoveToken>(Empty {}).await?,
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&view)?);
        return Ok(());
    }
    let source = match view.source {
        Some(SandboxGithubSource::Gh) => "  the GitHub CLI's login",
        Some(SandboxGithubSource::Token) => "  your own token",
        None => "",
    };
    match &view.host {
        Some(host) => println!("{host:<12} {}{source}", if view.enabled { "on" } else { "off" }),
        None => println!("This project's origin isn't on GitHub."),
    }
    if let Some(problem) = view.problem {
        println!("{}. {}", problem.title.unwrap_or_default(), problem.hint.unwrap_or_default());
    }
    Ok(())
}

pub async fn run(client: &Client, cmd: SignedInCmd, json: bool) -> Result<()> {
    let cmd = match cmd {
        SignedInCmd::SignIns { cmd } => cmd,
        SignedInCmd::Github { cmd } => return github(client, cmd, json).await,
    };
    let changed = match cmd {
        SignInsCmd::List => {
            let result = client.call::<SandboxSignInsList>(Empty {}).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                result.sign_ins.iter().for_each(|sign_in| println!("{}", line(sign_in)));
            }
            return Ok(());
        }
        SignInsCmd::Start { agent } => return sign_in(client, agent, json).await,
        SignInsCmd::SetKey { agent, variable } => {
            let key = secret(if agent == ProviderKind::ClaudeCode { "API key or setup token" } else { "key" })?;
            client.call::<SandboxSignInSetKey>(SandboxSignInKeyParams { agent, variable, key }).await?
        }
        SignInsCmd::UseAccount { agent, account } => {
            client.call::<SandboxSignInUseAccount>(SandboxSignInAccountParams { agent, account }).await?
        }
        SignInsCmd::Prefer { agent, prefer } => {
            let prefer = if prefer == "kybern" { SandboxSignInPreference::Kybern } else { SandboxSignInPreference::Automatic };
            client.call::<SandboxSignInPrefer>(SandboxSignInPreferParams { agent, prefer }).await?
        }
        SignInsCmd::Remove { agent } => client.call::<SandboxSignInRemove>(SandboxSignInAgentParams { agent }).await?,
    };
    show(&changed, json)
}
