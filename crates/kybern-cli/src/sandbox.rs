//! `kybern sandbox`: the cloud box a thread runs in.

use std::collections::BTreeSet;
use std::io::{IsTerminal as _, Write as _};

use anyhow::{Result, bail};
use clap::Subcommand;
use kybern_client::Client;
use kybern_protocol::methods::*;
use kybern_protocol::*;
use uuid::Uuid;

#[derive(Subcommand)]
pub enum SandboxCmd {
    /// Show what is saved on this computer and which threads share the sandbox.
    Show {
        /// A thread id.
        thread: String,
    },
    /// Save unsaved work, then put the sandbox to sleep.
    Sleep {
        /// A thread id.
        thread: String,
    },
    /// Save every thread in the sandbox, then delete it. The threads stay.
    Delete {
        /// A thread id.
        thread: String,
        /// Also when other threads use the sandbox.
        #[arg(long)]
        shared: bool,
        /// Delete it even though work in it can't be saved. Shows what would be lost and asks you at the terminal.
        #[arg(long)]
        without_saving: bool,
    },
    /// Put a thread's saved work into a new worktree on this computer.
    CheckOut {
        /// A thread id.
        thread: String,
    },
    /// Try a sandbox that failed again, with the messages that wait.
    Retry {
        /// A thread id.
        thread: String,
    },
    /// Continue a thread whose sandbox failed or is gone on this computer.
    RunHere {
        /// A thread id.
        thread: String,
        /// Work in a new worktree, also when nothing was saved.
        #[arg(long)]
        worktree: bool,
        /// Leave behind what the sandbox has and this computer doesn't. It is deleted with the sandbox.
        #[arg(long)]
        leave_unsaved: bool,
    },
}

/// The sandbox of `project` at `service` that a person means: its id, or its name.
pub async fn find(client: &Client, project: ProjectId, service: &str, wanted: &str) -> Result<Uuid> {
    if let Ok(id) = wanted.parse() {
        return Ok(id);
    }
    let ahead = made_ahead(client, Some(project)).await;
    if let Some(one) = ahead.iter().find(|one| one.service == service && one.name.to_lowercase() == wanted.to_lowercase()) {
        return Ok(one.box_id);
    }
    let threads = there(client, Some(project)).await?;
    named(&threads, service, wanted)
}

/// The threads that are in a sandbox now, the ones of agents included: often nobody else works there.
async fn there(client: &Client, project_id: Option<ProjectId>) -> Result<Vec<Thread>> {
    let mut threads = client.call::<ThreadsList>(ThreadsListParams { project_id, in_sandbox: true, ..Default::default() }).await?.threads;
    threads.retain(|thread| thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.stage != SandboxStage::Deleted));
    Ok(threads)
}

/// The sandboxes made before a thread needed them. An older daemon has none.
pub async fn made_ahead(client: &Client, project_id: Option<ProjectId>) -> Vec<SandboxAhead> {
    client.call::<SandboxesAhead>(SandboxesAheadParams { project_id }).await.map(|result| result.sandboxes).unwrap_or_default()
}

/// The sandbox a person means by its id or its name, of any project: one that was made ahead or that a thread is in.
pub async fn any(client: &Client, wanted: &str) -> Result<Uuid> {
    if let Ok(id) = wanted.parse() {
        return Ok(id);
    }
    let mut called: BTreeSet<Uuid> = made_ahead(client, None)
        .await
        .into_iter()
        .filter(|one| one.name.to_lowercase() == wanted.to_lowercase())
        .map(|one| one.box_id)
        .collect();
    let threads = there(client, None).await?;
    called.extend(threads.iter().filter_map(|thread| thread.sandbox.as_deref()).filter_map(|sandbox| {
        sandbox.box_id.filter(|_| sandbox.name.as_ref().is_some_and(|name| name.to_lowercase() == wanted.to_lowercase()))
    }));
    match called.len() {
        1 => Ok(called.into_iter().next().unwrap_or_default()),
        0 => bail!("No sandbox is called {wanted}. `kybern sandboxes ahead` and `kybern threads` show the ones there are."),
        _ => {
            let ids = called.iter().map(ToString::to_string).collect::<Vec<_>>().join(", ");
            bail!("Several sandboxes are called {wanted}. Use an id instead: {ids}.")
        }
    }
}

fn named(threads: &[Thread], service: &str, wanted: &str) -> Result<Uuid> {
    let sandboxes = || threads.iter().filter_map(|thread| thread.sandbox.as_deref()).filter(|sandbox| sandbox.service == service);
    let called = |sandbox: &&ThreadSandbox| sandbox.name.as_ref().is_some_and(|name| name.to_lowercase() == wanted.to_lowercase());
    let found: BTreeSet<Uuid> = sandboxes().filter(called).filter_map(|sandbox| sandbox.box_id).collect();
    if found.len() > 1 {
        let ids = found.iter().map(ToString::to_string).collect::<Vec<_>>().join(", ");
        bail!("Several sandboxes are called {wanted}. Use an id instead: {ids}.");
    }
    if let Some(id) = found.first() {
        return Ok(*id);
    }
    let there: BTreeSet<&str> =
        sandboxes().filter(|sandbox| sandbox.box_id.is_some()).filter_map(|sandbox| sandbox.name.as_deref()).collect();
    match there.is_empty() {
        true => bail!("The project has no sandbox called {wanted} at {service}. Leave out --box to start a new one."),
        false => {
            bail!("The project has no sandbox called {wanted} at {service}. It has {}.", there.into_iter().collect::<Vec<_>>().join(", "))
        }
    }
}

fn print(value: &impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

/// Only a person at a terminal gives up work: never a script, and never an agent, whose commands run with its thread's id.
fn accept_loss(lost: &[SandboxUnsavedWork]) -> Result<()> {
    if std::env::var_os("KYBERN_THREAD_ID").is_some() || !std::io::stdin().is_terminal() {
        bail!("Deleting without saving needs your own answer at a terminal. Leave out --without-saving to save first.");
    }
    println!("This work is only in the sandbox and will be lost for good:");
    for work in lost {
        match work.saved_at {
            Some(at) => println!("  {}  everything since {}", work.thread_id, at.to_rfc3339()),
            None => println!("  {}  everything, nothing was ever saved", work.thread_id),
        }
    }
    print!("Type \"delete\" to go on: ");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer)?;
    if answer.trim() != "delete" {
        bail!("Nothing was deleted.");
    }
    Ok(())
}

pub async fn run(client: &Client, cmd: SandboxCmd, json: bool) -> Result<()> {
    match cmd {
        SandboxCmd::Show { thread } => {
            let thread_id = thread.parse()?;
            let info = client.call::<SandboxGet>(SandboxGetParams { thread_id }).await?;
            if json {
                return print(&info);
            }
            match info.saved_at {
                Some(at) => println!("Saved {}{}", at.to_rfc3339(), info.branch.map(|name| format!(" on {name}")).unwrap_or_default()),
                None => println!("Nothing is saved yet."),
            }
            for thread in &info.threads {
                println!("{thread}{}", if info.unsaved.contains(thread) { "  (not saved yet)" } else { "" });
            }
            for entry in &info.left_out {
                // Files in the sandbox can have any name, also one that writes to a terminal.
                println!("Left out: {} ({})", entry.path.escape_debug(), entry.reason);
            }
        }
        SandboxCmd::Sleep { thread } => {
            client.call::<SandboxSleep>(SandboxSleepParams { thread_id: thread.parse()? }).await?;
            println!("The sandbox sleeps once its work is saved.");
        }
        SandboxCmd::Delete { thread, shared, without_saving } => {
            let thread_id = thread.parse()?;
            let info = client.call::<SandboxGet>(SandboxGetParams { thread_id }).await?;
            let threads = info.threads;
            let others: Vec<_> = threads.iter().filter(|id| **id != thread_id).map(ToString::to_string).collect();
            if !others.is_empty() && !shared {
                bail!("Other threads use this sandbox: {}. Add --shared to delete it for them too.", others.join(", "));
            }
            let lost = if without_saving { info.unsaved_work } else { Vec::new() };
            if !lost.is_empty() {
                accept_loss(&lost)?;
            }
            let saves = lost.is_empty();
            client.call::<SandboxDelete>(SandboxDeleteParams { thread_id, threads, without_saving: lost }).await?;
            println!("{}", if saves { "The sandbox is deleted once everything in it is saved." } else { "The sandbox is being deleted." });
        }
        SandboxCmd::CheckOut { thread } => {
            let made = client.call::<SandboxCheckOut>(SandboxCheckOutParams { thread_id: thread.parse()? }).await?;
            if json {
                return print(&made);
            }
            println!("{}  {}", made.path, made.branch);
        }
        SandboxCmd::Retry { thread } => {
            let thread = client.call::<SandboxRetry>(SandboxRetryParams { thread_id: thread.parse()? }).await?;
            if json {
                return print(&thread);
            }
            println!("Trying again. `kybern sandbox show {}` tells how far it is.", thread.id);
        }
        SandboxCmd::RunHere { thread, worktree, leave_unsaved } => {
            let params = SandboxRunHereParams {
                thread_id: thread.parse()?,
                use_worktree: worktree.then_some(true),
                permission_mode: None,
                leave_unsaved,
            };
            let moved = client.call::<SandboxRunHere>(params).await?;
            if json {
                return print(&moved);
            }
            println!("The thread runs in {} now.", moved.thread.cwd);
            if moved.work_left_behind {
                println!("Some of what the agent did in the sandbox isn't here.");
            }
            for entry in &moved.left_out {
                println!("Left out: {} ({})", entry.path.escape_debug(), entry.reason);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn thread(service: &str, box_id: Option<u128>, name: Option<&str>) -> Thread {
        let now = chrono::Utc::now();
        let mut sandbox = ThreadSandbox::starting(service, now);
        (sandbox.box_id, sandbox.name) = (box_id.map(Uuid::from_u128), name.map(str::to_string));
        serde_json::from_value(json!({
            "id": Uuid::nil(), "project_id": Uuid::nil(), "title": "t", "model": null, "permission_mode": "supervised",
            "provider": { "kind": "claude-code", "instance": "default" }, "status": "idle", "worktree": null, "cwd": "/", "last_seq": 0,
            "provider_session_id": null, "pinned": false, "created_at": now, "updated_at": now, "parent_thread_id": null, "sandbox": sandbox,
        }))
        .unwrap()
    }

    #[test]
    fn a_sandbox_is_found_by_its_name_at_its_service() {
        let threads = [
            thread("boat", Some(1), Some("acme-web-1")),
            thread("boat", Some(1), Some("acme-web-1")),
            thread("boat", Some(2), Some("Builder")),
            thread("boat", Some(3), Some("builder")),
            thread("instabox", Some(4), Some("acme-web-2")),
            thread("boat", None, None),
        ];
        assert_eq!(named(&threads, "boat", "ACME-web-1").unwrap(), Uuid::from_u128(1));
        let refused = |wanted| named(&threads, "boat", wanted).unwrap_err().to_string();
        assert!(refused("builder").contains(&Uuid::from_u128(3).to_string()));
        assert!(refused("acme-web-2").contains("It has Builder, acme-web-1, builder."), "{}", refused("acme-web-2"));
    }
}
