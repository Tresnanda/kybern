//! The system a box runs ([`SandboxSystem`]): what is noted of it, which boxes a thread may get for it, and how the ones that
//! aren't the service's usual one get what Kybern needs.
//!
//! ```text
//! standard  a copy of the prepared box. Everything is there.
//! others    made from nothing each time, since a prepared box of each would cost money: create ─> the daemon ─> `tools.sh`
//!           ─> the agent's own installer ─> the setup steps, as far as the system can run them
//! ```
//!
//! A box is never used for another system than the one its row names, and a name this version doesn't know matches none.

use std::time::Duration;

use kybern_protocol::*;
use kybern_store::SandboxBoxRow;

use super::agent_apps::{NODE_SUMS, NODE_VERSION};
use super::service::BoxCommand;

/// In a box row's `data`. Absent for the standard system.
const SYSTEM: &str = "system";
/// In a box row's `data`: which tools it was given.
pub const TOOLS_MARK: &str = "tools";

pub fn of(row: &SandboxBoxRow) -> SandboxSystem {
    row.data[SYSTEM].as_str().and_then(SandboxSystem::parse).unwrap_or_default()
}

/// Whether the box runs this one. Compared as it is stored, so one of a newer Kybern isn't taken for the standard one.
pub fn is(row: &SandboxBoxRow, system: SandboxSystem) -> bool {
    row.data[SYSTEM].as_str().unwrap_or(SandboxSystem::Standard.id()) == system.id()
}

pub fn is_standard(row: &SandboxBoxRow) -> bool {
    is(row, SandboxSystem::Standard)
}

pub fn set(row: &mut SandboxBoxRow, system: Option<SandboxSystem>) {
    if let Some(system) = system.and_then(SandboxSystem::unusual) {
        row.data[SYSTEM] = system.id().into();
    }
}

/// The systems that a thread can have.
pub fn for_threads() -> impl Iterator<Item = SandboxSystem> {
    SandboxSystem::ALL.into_iter().filter(|system| system.holds_threads())
}

pub fn no_place_to_work() -> Problem {
    super::unsupported("a Mac that runs iPhones takes no threads")
        .with_copy("No thread can work in an iPhone sandbox", "Start it somewhere else. Its agent can use the iPhone from there.")
}

/// A thread's next box runs what its last one did.
pub fn go_on(from: &SandboxBoxRow, to: &mut SandboxBoxRow) {
    if !from.data[SYSTEM].is_null() {
        to.data[SYSTEM] = from.data[SYSTEM].clone();
    }
}

/// Whether the service's own agent sign-ins can be asked for in this box.
pub fn takes_service_sign_ins(offered: &[SandboxSystemInfo], row: &SandboxBoxRow) -> bool {
    !offered.iter().any(|one| is(row, one.system) && one.without_service_sign_ins)
}

/// Why no box with this system, size and sign-in can be made at `service`, which offers these. `size`: when one was asked for.
pub fn refusal(
    service: &str,
    offered: &[SandboxSystemInfo],
    request: &SandboxRequest,
    size: Option<&SandboxSizeInfo>,
) -> Result<(), Problem> {
    let Some(system) = request.system else { return Ok(()) };
    let refuse = |detail: String, title: String, hint: String| Err(super::unsupported(detail).with_copy(title, hint));
    if request.box_id.is_some() {
        return refuse(
            "a system is for a new sandbox, not for one that exists".into(),
            "This sandbox already has a system".into(),
            "Leave the system out, or start a new sandbox.".into(),
        );
    }
    if !system.holds_threads() {
        return Err(no_place_to_work());
    }
    let name = system.name();
    let Some(facts) = offered.iter().find(|one| one.system == system) else {
        if system == SandboxSystem::Standard {
            return Ok(());
        }
        return refuse(
            format!("{service} has no system {:?}", system.id()),
            format!("{service} has no {name} sandboxes"),
            "Choose another service or another system.".into(),
        );
    };
    let small = |size: &SandboxSizeInfo| {
        facts.min_cpus.is_some_and(|least| size.cpus < least) || facts.min_memory_mb.is_some_and(|least| size.memory_mb < least)
    };
    if size.is_some_and(small) {
        let (cpus, memory) = (facts.min_cpus.unwrap_or_default(), facts.min_memory_mb.unwrap_or_default() / 1024);
        return refuse(
            format!("{name} needs {cpus} CPUs and {memory} GB, and size {:?} has less", request.size.as_deref().unwrap_or_default()),
            format!("{name} doesn't run on this size"),
            format!("Choose one with at least {cpus} CPUs and {memory} GB."),
        );
    }
    if facts.without_service_sign_ins && request.sign_in == Some(SandboxSignInFrom::Service) {
        return refuse(
            format!("{service} signs no agent in on {name}"),
            format!("{name} can't use your sign-in at {service}"),
            "Choose the one in Kybern, or another system.".into(),
        );
    }
    Ok(())
}

// ---- what a system lacks ----

const TOOLS: &str = include_str!("tools.sh");
const GH_VERSION: &str = "2.106.1";
/// Of GitHub's archives for x86_64 and arm64.
const GH_SUMS: [&str; 2] = [
    "1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d",
    "b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024",
];

/// What brings the tools that Kybern and agents expect into a box, and what marks one that has them. `None`: its system comes
/// with them. t3os should too; there this mostly finds that nothing is missing.
pub fn tools_command(system: SandboxSystem) -> Option<(String, BoxCommand)> {
    if matches!(system, SandboxSystem::Standard | SandboxSystem::Android | SandboxSystem::Iphone) {
        return None;
    }
    let args = [NODE_VERSION, NODE_SUMS[0], NODE_SUMS[1], GH_VERSION, GH_SUMS[0], GH_SUMS[1]];
    let mut command = BoxCommand::new(["sh", "-c", TOOLS, "kybern"].into_iter().chain(args));
    command.timeout = Some(Duration::from_secs(590));
    Some((format!("1 node {NODE_VERSION} gh {GH_VERSION}"), command))
}

/// Whether a command is what [`tools_command`] gives, for the fake service.
#[cfg(test)]
pub fn brings_tools(command: &BoxCommand) -> bool {
    command.argv.get(2).is_some_and(|text| text == TOOLS)
}

// ---- the project's setup steps ----

/// Whether the system installs packages like the one the project's setup steps are worked out in. One set of steps serves
/// every box of a project, and they are written where most boxes are: on Debian.
pub fn has_apt(system: SandboxSystem) -> bool {
    system != SandboxSystem::Omarchy
}

/// The steps that can run there, and the ones from the first that wants apt on. Later steps can build on that one.
pub fn runnable(steps: &[SandboxSetupStep], system: SandboxSystem) -> (&[SandboxSetupStep], &[SandboxSetupStep]) {
    let wants_apt = |step: &SandboxSetupStep| {
        let mut words = step.run.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_')));
        // Playwright installs a browser's libraries with apt.
        words.any(|word| matches!(word, "apt" | "apt-get" | "dpkg" | "add-apt-repository" | "--with-deps"))
    };
    let at = if has_apt(system) { None } else { steps.iter().position(wants_apt) };
    steps.split_at(at.unwrap_or(steps.len()))
}

/// What an agent has to know about the system before it works there. `left`: setup steps that didn't run.
pub fn told(system: SandboxSystem, left: &[SandboxSetupStep]) -> Option<String> {
    let mut text = String::from("This is a message from Kybern, not from the user. ");
    match system {
        // Its agents read `/etc/t3os/AGENTS.md`.
        SandboxSystem::Standard | SandboxSystem::T3os | SandboxSystem::Iphone => return None,
        SandboxSystem::Omarchy => text.push_str(
            "This sandbox runs Omarchy: Arch Linux with the Hyprland desktop. There is no apt. Install packages with \
             `sudo pacman -S --needed --noconfirm <package>`. A full upgrade (`pacman -Syu`) is blocked here.",
        ),
        SandboxSystem::Android => text.push_str(
            "Android 14 runs in this sandbox, and `adb` reaches it. After a start it takes about 20 seconds until \
             `docker exec instabox-android getprop sys.boot_completed` prints 1. If `adb devices` is still empty then, run \
             `adb connect 127.0.0.1:5555` once. It has no Google Play services and runs x86_64 apps only.",
        ),
    }
    if !left.is_empty() {
        text.push_str(
            "\n\nThese setup steps of the project are written for Debian and did not run. Do what they are for in this system's way, \
             as far as your task needs it:",
        );
        for step in left {
            text.push_str(&format!("\n- {}: `{}`", step.name, step.run));
        }
    }
    text.push_str("\n\nDon't mention this in your reply. The user's message:");
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(run: &str) -> SandboxSetupStep {
        SandboxSetupStep { name: "Step".into(), run: run.into() }
    }

    #[test]
    fn steps_for_debian_stop_where_a_system_has_no_apt() {
        let steps = [step("pnpm install"), step("sudo apt-get update && sudo apt-get install -y ffmpeg"), step("pnpm build")];
        let (run, left) = runnable(&steps, SandboxSystem::Omarchy);
        assert_eq!((run.len(), left.len()), (1, 2), "what follows can need it");
        assert!(told(SandboxSystem::Omarchy, left).unwrap().contains("install -y ffmpeg"));
        for system in [SandboxSystem::Standard, SandboxSystem::T3os, SandboxSystem::Android] {
            assert_eq!(runnable(&steps, system).1.len(), 0, "{}", system.id());
        }
        assert_eq!(runnable(&[step("pnpm run adapt && ./apt.sh/x")], SandboxSystem::Omarchy).0.len(), 0, "a doubt is left to the agent");
        assert_eq!(runnable(&[step("pnpm run adapt")], SandboxSystem::Omarchy).1.len(), 0);
        assert_eq!(runnable(&[step("npx playwright install --with-deps chromium")], SandboxSystem::Omarchy).0.len(), 0);
    }

    #[test]
    fn a_box_of_a_system_this_version_does_not_know_is_no_standard_one() {
        let mut row = SandboxBoxRow::new("fake", uuid::Uuid::now_v7(), "kybern", chrono::Utc::now());
        assert!(is_standard(&row));
        set(&mut row, Some(SandboxSystem::Standard));
        assert!(row.data[SYSTEM].is_null() && is_standard(&row), "as every row from before");
        row.data[SYSTEM] = "templeos".into();
        assert!(SandboxSystem::ALL.into_iter().all(|system| !is(&row, system)));
    }
}
