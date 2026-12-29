//! `kybern sandboxes connect instabox` without a key: the person approves Kybern in a browser on any computer.

use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use kybern_client::Client;
use kybern_protocol::*;

/// How often the daemon is asked. It has its own pace with the service.
const EVERY: Duration = Duration::from_secs(1);

/// Whether `service` has a page to approve on.
pub async fn offered(client: &Client, service: &str) -> Result<bool> {
    let listed = client.call::<methods::SandboxServicesList>(SandboxServicesListParams::default()).await?.services;
    Ok(listed.iter().any(|info| info.id == service && info.connects_in_browser))
}

/// Show the page and its code, and wait until the person decided.
pub async fn connect(client: &Client, service: &str) -> Result<SandboxServiceConnectResult> {
    let mut flow = client.call::<SandboxConnectStart>(SandboxConnectStartParams { service: service.into() }).await?;
    let params = SandboxConnectFlowParams { id: flow.id.clone() };
    let mut shown = false;
    let mut checking = false;
    loop {
        match flow.phase {
            SandboxConnectPhase::Starting => {}
            SandboxConnectPhase::Waiting => {
                if let (false, Some(page), Some(code)) = (shown, &flow.page, &flow.code) {
                    eprintln!("Open this page in a browser and approve Kybern:\n\n  {page}\n");
                    eprintln!("The page shows the code {code}. Waiting for you to approve. Ctrl+C cancels.");
                    shown = true;
                }
            }
            SandboxConnectPhase::Checking => {
                if !checking {
                    eprintln!("Approved. Checking the account.");
                    checking = true;
                }
            }
            SandboxConnectPhase::Connected => {
                let service = flow.connected.ok_or_else(|| anyhow!("The daemon didn't say which account was connected."))?;
                return Ok(SandboxServiceConnectResult { service, machines: flow.machines });
            }
            SandboxConnectPhase::Canceled => bail!("The connection was canceled."),
            SandboxConnectPhase::Failed => {
                let problem = flow.problem.unwrap_or_else(|| Problem::new(ProblemKind::Internal, ""));
                let title = problem.title.unwrap_or_else(|| format!("Couldn't connect {service}"));
                bail!("{title}. {}", problem.hint.unwrap_or_default());
            }
        }
        tokio::select! {
            () = tokio::time::sleep(EVERY) => flow = client.call::<SandboxConnectGet>(params.clone()).await?,
            _ = tokio::signal::ctrl_c() => {
                let ended = client.call::<SandboxConnectCancel>(params.clone()).await?;
                // It was approved a moment before.
                if ended.phase != SandboxConnectPhase::Connected {
                    bail!("The connection was canceled.");
                }
                flow = ended;
            }
        }
    }
}
