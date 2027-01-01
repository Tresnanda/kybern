//! What an agent may do on a phone: a list of agent-device's commands, each read and checked here before it runs.
//!
//! agent-device runs on the machine of the phone and can do far more than use one: read and write files there, reach other machines,
//! start programs. An agent may be in a sandbox or on another machine, so only what is named here is passed on, and everything that
//! says which phone it is comes from Kybern.

use anyhow::{Result, bail, ensure};

/// One command, read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Command {
    /// As the agent wrote it.
    pub text: String,
    pub name: String,
    pub words: Vec<String>,
    pub kind: Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Looks,
    /// It changes the phone, and doesn't depend on what the agent saw.
    Opens,
    /// It is aimed at what the agent saw.
    Acts,
    Screenshot,
    Install,
    /// The last lines of the app's log.
    Logs,
}

const COMMANDS: &[(&str, Kind)] = &[
    ("snapshot", Kind::Looks),
    ("get", Kind::Looks),
    ("is", Kind::Looks),
    ("wait", Kind::Looks),
    ("apps", Kind::Looks),
    ("appstate", Kind::Looks),
    ("network", Kind::Looks),
    ("screenshot", Kind::Screenshot),
    ("logs", Kind::Logs),
    ("open", Kind::Opens),
    ("close", Kind::Opens),
    ("home", Kind::Opens),
    ("settings", Kind::Opens),
    ("orientation", Kind::Opens),
    ("install", Kind::Install),
    ("reinstall", Kind::Install),
    ("uninstall", Kind::Opens),
    ("clipboard", Kind::Opens),
    ("press", Kind::Acts),
    ("click", Kind::Acts),
    ("longpress", Kind::Acts),
    ("fill", Kind::Acts),
    ("type", Kind::Acts),
    ("find", Kind::Acts),
    ("scroll", Kind::Acts),
    ("swipe", Kind::Acts),
    ("gesture", Kind::Acts),
    ("back", Kind::Acts),
    ("app-switcher", Kind::Acts),
    ("keyboard", Kind::Acts),
    ("alert", Kind::Acts),
    ("shake", Kind::Acts),
];

/// Flags that stand alone, then those that take a value.
const FLAGS: &[&str] = &[
    "-i",
    "--diff",
    "--raw",
    "--actions",
    "--force-full",
    "--settle",
    "--verify",
    "--double-tap",
    "--first",
    "--last",
    "--all",
    "--in-app",
    "--system",
    "--relaunch",
    "--no-snapshot",
    "--restart",
];
const FLAGS_WITH_VALUE: &[&str] = &[
    "-d",
    "--depth",
    "-s",
    "--scope",
    "--timeout",
    "--settle-quiet",
    "--count",
    "--interval-ms",
    "--hold-ms",
    "--duration-ms",
    "--delay-ms",
    "--pixels",
    "--until",
    "--max-passes",
    "--activity",
    "--launch-args",
    "--launch-url",
    "--metro-port",
    "--bundle-url",
    "--include",
];
/// In one call.
pub const MOST: usize = 20;
const LONGEST: usize = 8 * 1024;

pub fn read(text: &str) -> Result<Command> {
    ensure!(text.len() <= LONGEST, "This command is too long.");
    let mut words = words(text)?;
    if words.first().is_some_and(|word| word == "agent-device") {
        words.remove(0);
    }
    ensure!(!words.is_empty(), "A command is empty.");
    let name = words.remove(0);
    let Some((_, kind)) = COMMANDS.iter().find(|(known, _)| *known == name) else {
        let known: Vec<&str> = COMMANDS.iter().map(|(name, _)| *name).collect();
        bail!("There is no command {name:?} here. You can use: {}.", known.join(", "));
    };
    let mut kind = *kind;
    // What is typed is the person's text, also where it looks like a flag.
    let mut at = 0;
    while let Some(word) = words.get(at) {
        at += 1;
        if !word.starts_with('-') || word.parse::<f64>().is_ok() {
            continue;
        }
        let (flag, value) = word.split_once('=').map_or((word.as_str(), None), |(flag, value)| (flag, Some(value)));
        if FLAGS_WITH_VALUE.contains(&flag) {
            at += usize::from(value.is_none());
        } else {
            ensure!(
                FLAGS.contains(&flag) && value.is_none(),
                "{name} doesn't take {flag} here. Put text that begins with - in another command."
            );
        }
    }
    match (name.as_str(), words.first().map(String::as_str)) {
        ("open", _) => {
            let forbidden =
                |word: &String| ["file:", "content:", "data:", "javascript:"].iter().any(|scheme| word.to_lowercase().starts_with(scheme));
            ensure!(
                !words.iter().any(forbidden),
                "Files of the computer can't be opened on the phone. Install an app, or serve a page on localhost."
            );
        }
        ("logs", Some("start" | "stop" | "clear" | "mark")) => kind = Kind::Looks,
        ("logs", None | Some("show")) => {}
        ("logs", Some(other)) => bail!("logs {other:?} isn't there. You can use logs start, show, mark, clear and stop."),
        ("find", Some(_)) if words.iter().any(|word| word == "exists") => kind = Kind::Looks,
        ("alert", None | Some("get" | "wait")) | ("keyboard", None | Some("status" | "get")) => kind = Kind::Looks,
        ("clipboard", Some("read")) => kind = Kind::Looks,
        ("settings", Some("reset-keychain")) => bail!("This setting can't be changed from here."),
        ("install" | "reinstall", None) => bail!("Say which file to install."),
        _ => {}
    }
    Ok(Command { text: text.trim().to_owned(), name, words, kind })
}

/// The ports of the agent's own machine that these commands need on the phone.
pub fn ports(commands: &[Command]) -> Vec<u16> {
    let mut ports = Vec::new();
    for command in commands.iter().filter(|command| command.name == "open") {
        let metro = command.words.iter().position(|word| word == "--metro-port").and_then(|at| command.words.get(at + 1));
        let metro = metro.or_else(|| command.words.iter().find(|word| word.starts_with("--metro-port=")));
        ports.extend(metro.and_then(|word| word.trim_start_matches("--metro-port=").parse::<u16>().ok()));
        ports.extend(command.words.iter().flat_map(|word| local_ports(word)));
    }
    ports.sort_unstable();
    ports.dedup();
    ports
}

const LOCAL: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// The ports after `localhost` and its like in an address, also where one address is part of another.
fn local_ports(address: &str) -> Vec<u16> {
    let plain = address.replace("%3A", ":").replace("%3a", ":").replace("%2F", "/").replace("%2f", "/");
    let mut ports = Vec::new();
    for host in LOCAL {
        for (at, _) in plain.match_indices(&format!("//{host}")) {
            let rest = &plain[at + 2 + host.len()..];
            let digits: String = rest.strip_prefix(':').unwrap_or_default().chars().take_while(char::is_ascii_digit).collect();
            match digits.parse() {
                Ok(port) => ports.push(port),
                Err(_) if rest.is_empty() || rest.starts_with(['/', '?', '#']) => {
                    ports.push(if plain[..at].ends_with("https:") { 443 } else { 80 })
                }
                Err(_) => {}
            }
        }
    }
    ports
}

/// The command with one port for another, where a phone reaches the agent's machine by another one.
pub fn with_port(command: &mut Command, from: u16, to: u16) {
    let mut metro = false;
    for word in &mut command.words {
        if metro || word.starts_with("--metro-port=") {
            *word = word.replace(&from.to_string(), &to.to_string());
        } else {
            for host in LOCAL {
                for colon in [":", "%3A", "%3a"] {
                    let old = format!("{host}{colon}{from}");
                    if let Some(at) = word.find(&old).filter(|at| !word[at + old.len()..].starts_with(|c: char| c.is_ascii_digit())) {
                        word.replace_range(at..at + old.len(), &format!("{host}{colon}{to}"));
                    }
                }
            }
        }
        metro = word == "--metro-port";
    }
}

/// As a shell splits them: quotes keep what is in them together, a backslash keeps the next character.
fn words(text: &str) -> Result<Vec<String>> {
    let (mut words, mut word, mut quote) = (Vec::new(), None::<String>, None::<char>);
    let mut characters = text.chars();
    while let Some(character) = characters.next() {
        match (quote, character) {
            (Some(end), _) if character == end => quote = None,
            (Some('"') | None, '\\') => word.get_or_insert_default().extend(characters.next()),
            (Some(_), _) => word.get_or_insert_default().push(character),
            (None, '"' | '\'') => {
                quote = Some(character);
                word.get_or_insert_default();
            }
            (None, _) if character.is_whitespace() => words.extend(word.take()),
            (None, _) => word.get_or_insert_default().push(character),
        }
    }
    ensure!(quote.is_none(), "A quote isn't closed in: {text}");
    words.extend(word);
    Ok(words)
}

/// Where a command says it touched: "Tapped @e3 (200, 400)".
pub fn touched(said: &str) -> Option<(f64, f64)> {
    for (at, _) in said.match_indices('(') {
        let Some((inside, _)) = said[at + 1..].split_once(')') else { continue };
        if let Some((x, y)) = inside.split_once(',')
            && let (Ok(x), Ok(y)) = (x.trim().parse(), y.trim().parse())
        {
            return Some((x, y));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_is_read_as_a_shell_would() {
        let command = read(r#"agent-device fill 'label="Email"' "me@example.com" --settle"#).unwrap();
        assert_eq!((command.name.as_str(), command.kind), ("fill", Kind::Acts));
        assert_eq!(command.words, [r#"label="Email""#, "me@example.com", "--settle"]);
        assert_eq!(read("press -12 40").unwrap().words, ["-12", "40"]);
        assert!(read("type 'not closed").is_err());
        for (text, kind) in [
            ("find text Cart exists", Kind::Looks),
            ("find Cart", Kind::Acts),
            ("alert", Kind::Looks),
            ("alert accept", Kind::Acts),
            ("logs", Kind::Logs),
            ("logs start", Kind::Looks),
        ] {
            assert_eq!(read(text).unwrap().kind, kind, "{text}");
        }
    }

    #[test]
    fn nothing_reaches_the_computer_or_another_phone() {
        for text in [
            "replay /etc/passwd",
            "daemon stop",
            "batch --steps '[]'",
            "record start /tmp/x.mp4",
            "connect",
            "mcp",
            "snapshot --serial other",
            "snapshot --udid=other",
            "snapshot --session other",
            "press @e1 --config /tmp/x.json",
            "press @e1 --state-dir /tmp",
            "open com.acme --save-script /tmp/x",
            "open com.acme --launch-console /tmp/x",
            "open file:///etc/passwd",
            "fill @e1 --text-stdin",
            "logs path",
            "",
        ] {
            assert!(read(text).is_err(), "{text}");
        }
    }

    #[test]
    fn a_dev_server_is_found_and_moved_to_the_port_the_phone_reaches() {
        let commands: Vec<Command> = [
            "open http://localhost:5173/cart?next=http://localhost:5173",
            "open com.acme --metro-port 8082",
            "open 'exp+acme://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081'",
            "open https://example.com:9000",
            "press @e1 http://localhost:1",
            "open http://localhost",
        ]
        .map(|text| read(text).unwrap())
        .into();
        assert_eq!(ports(&commands), [80, 5173, 8081, 8082]);
        let moved = |at: usize, from, to| {
            let mut command = commands[at].clone();
            with_port(&mut command, from, to);
            command.words
        };
        assert_eq!(moved(0, 5173, 60001), ["http://localhost:60001/cart?next=http://localhost:5173"]);
        assert_eq!(moved(1, 8082, 60001), ["com.acme", "--metro-port", "60001"]);
        assert!(moved(2, 8081, 60001)[0].ends_with("127.0.0.1%3A60001"));
        assert_eq!(moved(0, 517, 1), commands[0].words, "another port that begins alike");
    }

    #[test]
    fn a_touch_is_read_from_what_was_said() {
        assert_eq!(touched("Tapped @e14 (270, 312)\n+ @e1 [text] \"x (1)\""), Some((270.0, 312.0)));
        assert_eq!(touched("Opened com.acme (Acme)"), None);
    }
}
