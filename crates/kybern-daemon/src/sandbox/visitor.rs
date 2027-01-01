//! Whether a person uses the box by another way than Kybern: a terminal at the service, SSH or the service's own command
//! line. Only then does an idle box stay on for longer ([`super::life::VISITOR_IDLE`]).
//!
//! The services don't tell this, so the box reads what Linux writes down anyway:
//! - logins. systemd counts them. An open one says nothing: a service can keep a connection open that nobody uses.
//! - programs that run over SSH without a terminal, for the first [`LONGEST`].
//! - terminals that Kybern didn't open. What is typed counts, and what a program prints for [`LONGEST`] after that.
//!
//! Someone who only uses the service's desktop leaves none of these.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use crate::settle::procs::marker_in;

/// How long something goes on counting that nobody has touched since.
const LONGEST: Duration = Duration::from_secs(60 * 60);

/// How long ago a person did something here. `None`: there is no sign of one, or this system can't tell.
pub fn idle() -> Option<Duration> {
    static LOGINS: Mutex<Option<(u64, SystemTime)>> = Mutex::new(None);
    if !cfg!(target_os = "linux") {
        return None;
    }
    let now = SystemTime::now();
    // SAFETY: getuid has no arguments and cannot fail.
    #[cfg(unix)]
    let user = unsafe { libc::getuid() };
    #[cfg(not(unix))]
    let user = 0;
    let file = Path::new("/run/systemd/users").join(user.to_string());
    let by_itself = |id: &str| {
        let record = std::fs::read_to_string(Path::new("/run/systemd/sessions").join(id));
        record.is_ok_and(|record| at_the_screen(&record))
    };
    let read = || Some((newest(&std::fs::read_to_string(&file).ok()?, by_itself)?, file.metadata().ok()?.modified().ok()?));
    let login = {
        let mut known = super::lock(&LOGINS);
        *known = read().map(|read| login(*known, read));
        known.map(|(_, at)| at)
    };
    let procs = procs(Path::new("/proc"));
    let runs = runs_over_ssh(&procs, uptime()).then_some(now);
    let typed = terminals(&procs, std::process::id(), marked).into_iter().filter_map(|number| {
        let of = Path::new("/dev/pts").join(number.to_string()).metadata().ok()?;
        Some(used(of.accessed().ok()?, of.modified().ok()?))
    });
    let last = typed.chain(login).chain(runs).max()?;
    // One in the future is as good as now.
    Some(now.duration_since(last).unwrap_or_default())
}

/// Whether systemd's record of a login says that it is at the box's own screen. A system with a desktop of its own (Omarchy)
/// logs itself in there at each start, and nobody can sit in front of it.
fn at_the_screen(session: &str) -> bool {
    session.lines().filter_map(|line| line.strip_prefix("SEAT=")).any(|seat| !seat.is_empty())
}

/// The number of the newest login that systemd's record of a user names, without those that `skip` means. They only go up;
/// some have a letter in front.
fn newest(record: &str, skip: impl Fn(&str) -> bool) -> Option<u64> {
    let sessions = record.lines().find_map(|line| line.strip_prefix("SESSIONS="))?;
    sessions
        .split_whitespace()
        .filter(|id| !skip(id))
        .filter_map(|id| id.trim_start_matches(|c: char| !c.is_ascii_digit()).parse().ok())
        .max()
}

/// The last login: `read` when it is a new one. The record also changes when an old one ends.
fn login(known: Option<(u64, SystemTime)>, read: (u64, SystemTime)) -> (u64, SystemTime) {
    known.filter(|known| known.0 >= read.0).unwrap_or(read)
}

/// When a terminal was used last, from when it was typed in and when something was printed.
fn used(typed: SystemTime, printed: SystemTime) -> SystemTime {
    typed.max(printed.min(typed + LONGEST))
}

struct Proc {
    name: String,
    parent: u32,
    /// The number of its terminal, as in `/dev/pts`.
    terminal: Option<u32>,
    /// When it started, in hundredths of a second since the box did.
    start: u64,
}

fn procs(at: &Path) -> HashMap<u32, Proc> {
    let entries = std::fs::read_dir(at).into_iter().flatten().flatten();
    let pids = entries.filter_map(|entry| entry.file_name().to_str()?.parse().ok());
    pids.filter_map(|pid: u32| Some((pid, proc(&std::fs::read_to_string(at.join(pid.to_string()).join("stat")).ok()?)?))).collect()
}

/// From `/proc/<pid>/stat`. The name can hold spaces and brackets.
fn proc(stat: &str) -> Option<Proc> {
    let (from, to) = (stat.find('(')?, stat.rfind(')')?);
    let fields: Vec<&str> = stat.get(to + 1..)?.split_whitespace().collect();
    // Terminals opened by programs have the major numbers 136 to 143.
    let terminal: u32 = fields.get(4)?.parse::<i32>().ok()? as u32;
    let (major, minor) = ((terminal >> 8) & 0xfff, (terminal & 0xff) | ((terminal >> 12) & 0xfff00));
    Some(Proc {
        name: stat.get(from + 1..to)?.into(),
        parent: fields.get(1)?.parse().ok()?,
        terminal: (136..144).contains(&major).then(|| ((major - 136) << 20) | minor),
        start: fields.get(19)?.parse().ok()?,
    })
}

fn uptime() -> u64 {
    let read = std::fs::read_to_string("/proc/uptime").ok();
    read.and_then(|text| text.split_whitespace().next()?.parse::<f64>().ok()).map_or(0, |seconds| (seconds * 100.0) as u64)
}

/// Whether one of the processes above `pid` is one that `is` means.
fn below(procs: &HashMap<u32, Proc>, mut pid: u32, is: impl Fn(u32, &Proc) -> bool) -> bool {
    for _ in 0..64 {
        let Some(proc) = procs.get(&pid) else { return false };
        pid = proc.parent;
        if procs.get(&pid).is_some_and(|parent| is(pid, parent)) {
            return true;
        }
    }
    false
}

fn runs_over_ssh(procs: &HashMap<u32, Proc>, uptime: u64) -> bool {
    let ssh = |proc: &Proc| proc.name.starts_with("sshd");
    procs.iter().any(|(pid, proc)| {
        let new = uptime.saturating_sub(proc.start) < LONGEST.as_secs() * 100;
        !ssh(proc) && proc.terminal.is_none() && new && below(procs, *pid, |_, parent| ssh(parent))
    })
}

/// The terminals in use that Kybern, the process `own`, has nothing to do with. What its agents and terminals start is
/// below it, or carries its mark after it broke away.
fn terminals(procs: &HashMap<u32, Proc>, own: u32, marked: impl Fn(u32) -> bool) -> Vec<u32> {
    let mut theirs: HashMap<u32, bool> = HashMap::new();
    for (pid, proc) in procs {
        if let Some(terminal) = proc.terminal {
            *theirs.entry(terminal).or_insert(true) &= !below(procs, *pid, |parent, _| parent == own) && !marked(*pid);
        }
    }
    theirs.into_iter().filter(|(_, theirs)| *theirs).map(|(terminal, _)| terminal).collect()
}

fn marked(pid: u32) -> bool {
    std::fs::read(format!("/proc/{pid}/environ")).is_ok_and(|environ| marker_in(&environ).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(minutes: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(minutes * 60)
    }

    fn table(rows: &[(u32, &str, u32, u32, u64)]) -> HashMap<u32, Proc> {
        let line = |(pid, name, parent, terminal, start): &(u32, &str, u32, u32, u64)| {
            let line = format!("{pid} ({name}) S {parent} {pid} {pid} {terminal} -1 0 0 0 0 0 0 0 0 0 20 0 1 0 {start} 0 0");
            (*pid, proc(&line).unwrap())
        };
        rows.iter().map(line).collect()
    }

    /// `/dev/pts/<number>` as the kernel writes it.
    fn pts(number: u32) -> u32 {
        (136 << 8) | number
    }

    #[test]
    fn a_login_counts_when_it_begins_and_not_when_it_ends() {
        assert_eq!(newest("NAME=user\nSESSIONS=289 288 c301 2 1\nACTIVE_SESSIONS=999\n", |_| false), Some(301));
        // Omarchy's desktop logs itself in at each start.
        assert_eq!(newest("SESSIONS=c301 2 1\n", |id| id == "c301"), Some(2));
        assert!(at_the_screen("UID=1000\nSEAT=seat0\nVTNR=1\n") && !at_the_screen("UID=1000\nREMOTE=1\nSEAT=\n"));
        assert_eq!(newest("NAME=user\n", |_| false), None);
        let first = login(None, (288, at(0)));
        assert_eq!(login(Some(first), (288, at(40))), (288, at(0)), "an old one ended");
        assert_eq!(login(Some(first), (289, at(40))), (289, at(40)));
    }

    #[test]
    fn a_program_that_only_prints_stops_counting() {
        assert_eq!(used(at(10), at(5)), at(10));
        assert_eq!(used(at(10), at(30)), at(30));
        assert_eq!(used(at(10), at(500)), at(70));
    }

    #[test]
    fn an_open_connection_is_nobody_and_a_command_over_it_is_somebody() {
        let mut rows = vec![(1, "init", 0, 0, 0), (10, "sshd", 1, 0, 0), (11, "sshd-session", 10, 0, 0), (12, "sshd-session", 11, 0, 0)];
        // What Kybern's own start command left behind has another parent by now.
        rows.push((20, "kybernd", 1, 0, 50));
        assert!(!runs_over_ssh(&table(&rows), 100));
        rows.push((13, "make (all) x", 12, 0, 100));
        assert!(runs_over_ssh(&table(&rows), 200));
        assert!(!runs_over_ssh(&table(&rows), 100 + 60 * 60 * 100), "it has run for an hour");
    }

    #[test]
    fn terminals_of_kybern_and_its_agents_are_nobodys() {
        let rows = [
            (1, "init", 0, 0, 0),
            (20, "kybernd", 1, 0, 0),
            (21, "bash", 20, pts(0), 0),
            (30, "term", 1, 0, 0),
            (31, "bash", 30, pts(1), 0),
            (32, "vim", 31, pts(1), 0),
            // An agent's own, which broke away from it.
            (40, "tmux", 1, 1_083_436, 0),
        ];
        let rows = table(&rows);
        assert_eq!(rows[&40].terminal, Some(300), "as the kernel writes large numbers");
        assert_eq!(terminals(&rows, 20, |pid| pid == 40), [1]);
    }
}
