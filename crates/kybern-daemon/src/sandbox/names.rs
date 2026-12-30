//! What sandboxes are called. A new one gets its project's name and the lowest number no other box of this machine has,
//! such as `acme-web-2`, and the service shows the same name. A person can rename it there: the service's name wins, and
//! Kybern takes it over whenever it reads the box's state ([`note`]). A name that a person gave it in Kybern stays
//! ([`rename`]), whatever the service calls the box.

use std::collections::HashSet;

use anyhow::{Context as _, Result};
use kybern_protocol::*;
use kybern_store::{SandboxBoxRow, Store};
use uuid::Uuid;

use crate::state::AppState;

/// The part before the number. With one it fits every service: instabox takes 63 characters, Boat 120.
const LONGEST_BASE: usize = 40;
/// The most of a name that is kept and shown.
const LONGEST: usize = 80;
/// What stood in front of the id of a prepared box, and of every box before they had names.
const PREPARED: &str = "kybern-prepared-";
/// What follows the project's name in the name of its prepared box, which new sandboxes are copies of.
const TEMPLATE: &str = "-template";
const UNNAMED: &str = "kybern-";
/// In `SandboxBoxRow::data`: a person named it, so its service doesn't.
const GIVEN: &str = "renamed";
/// In `SandboxBoxRow::data`: what the service calls a box that a person named, when that is another name.
const THERE: &str = "service_name";

/// Letters that names of projects often have, and the plain ones they are read as.
const PLAIN: [(&str, char); 11] = [
    ("àáâãäåāăą", 'a'),
    ("çćč", 'c'),
    ("èéêëēėęě", 'e'),
    ("ìíîïīıį", 'i'),
    ("łľ", 'l'),
    ("ñńň", 'n'),
    ("òóôõöøōő", 'o'),
    ("śšşșß", 's'),
    ("ùúûüūůűų", 'u'),
    ("ýÿ", 'y'),
    ("źżž", 'z'),
];

/// `text` in lowercase ASCII letters, digits and single `-`, at most `most` of them. `kybern` when nothing is left.
pub fn slug(text: &str, most: usize) -> String {
    let plain = |c| PLAIN.iter().find(|(letters, _)| letters.contains(c)).map_or(c, |(_, plain)| *plain);
    let mut out = String::new();
    for c in text.chars().flat_map(char::to_lowercase).map(plain) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() == most {
            break;
        }
    }
    let out = out.trim_end_matches('-');
    if out.is_empty() { "kybern".into() } else { out.into() }
}

/// The names of all boxes that still exist, at every service: a name says which box is meant.
fn used(store: &Store) -> Result<HashSet<String>> {
    Ok(store.sandbox_boxes()?.into_iter().map(|row| row.name.to_lowercase()).collect())
}

fn numbered(base: &str, after: u32, used: &HashSet<String>) -> String {
    (after.saturating_add(1)..).map(|number| format!("{base}-{number}")).find(|name| !used.contains(name)).expect("numbers don't run out")
}

/// The name of a new box of `project`. Hold [`super::Sandboxes::naming`] until its row is stored.
pub fn for_new(store: &Store, project: &str) -> Result<String> {
    Ok(numbered(&slug(project, LONGEST_BASE), 0, &used(store)?))
}

/// The names of all boxes and prepared boxes that still exist.
fn used_with_templates(store: &Store) -> Result<HashSet<String>> {
    let mut used = used(store)?;
    used.extend(store.sandbox_prepared(None)?.into_iter().map(|row| row.name.to_lowercase()));
    Ok(used)
}

/// The name of a new prepared box of `project`, as people see it at the service: `acme-web-template`, numbered only when
/// that is taken. Hold [`super::Sandboxes::naming`] until its row is stored.
pub fn for_template(store: &Store, project: &str) -> Result<String> {
    let base = format!("{}{TEMPLATE}", slug(project, LONGEST_BASE));
    let used = used_with_templates(store)?;
    Ok(if used.contains(&base) { numbered(&base, 1, &used) } else { base })
}

/// The service has a box of another owner called `taken`: the next name for the prepared box.
pub fn next_template(store: &Store, taken: &str) -> Result<String> {
    let (base, number) = split_number(taken);
    let mut used = used_with_templates(store)?;
    used.insert(taken.to_lowercase());
    Ok(numbered(base, number.max(1), &used))
}

/// Whether a box at a service is called like a prepared box: a copy is, until the service renames it.
pub fn is_template(store: &Store, name: &str) -> bool {
    id_in(name, PREPARED).is_some() || store.sandbox_prepared(None).is_ok_and(|rows| rows.iter().any(|row| row.name == name))
}

/// `acme-web-2` is `acme-web` and 2; a name without a number has 0.
fn split_number(name: &str) -> (&str, u32) {
    match name.rsplit_once('-') {
        Some((base, number)) if number.len() <= 4 && number.parse::<u32>().is_ok() => (base, number.parse().unwrap_or(0)),
        _ => (name, 0),
    }
}

/// The name of the box that takes the place of the deleted `old` one: the same, unless another box has it now.
pub fn for_replacement(store: &Store, old: &SandboxBoxRow) -> Result<String> {
    if !old.name.is_empty() && id_in(&old.name, UNNAMED).is_none() && !used(store)?.contains(&old.name.to_lowercase()) {
        return Ok(old.name.clone());
    }
    let project = store.project_get(old.project_id)?.map(|project| project.name).unwrap_or_default();
    for_new(store, &project)
}

/// The service has a box of another name owner called like `row`: give it the next free name, or with `last` one that
/// nobody has. The name is stored before the service hears it, so that a repeated call asks for the same box.
pub fn take_next(state: &AppState, row: &SandboxBoxRow, last: bool) -> Result<String> {
    let _naming = state.sandboxes.naming();
    let row = state.store.sandbox_box(row.id)?.context("the box is gone")?;
    let there = at_service(&row);
    let (base, number) = split_number(&there);
    let base = slug(base, LONGEST_BASE);
    let name = match last {
        true => format!("{base}-{}", tail(&row.id.simple().to_string())),
        false => numbered(&base, number, &used(&state.store)?),
    };
    match row.data[GIVEN] == true {
        true => drop(state.store.sandbox_box_update(row.id, |row| row.data[THERE] = name.clone().into())?),
        false => store(state, row.id, &name)?,
    }
    Ok(name)
}

/// What a box is asked for as at its service, which takes no other letters than these in a name.
pub fn at_service(row: &SandboxBoxRow) -> String {
    match row.data[THERE].as_str() {
        Some(name) => name.to_string(),
        None if row.data[GIVEN] == true => slug(&row.name, LONGEST_BASE),
        None => row.name.clone(),
    }
}

/// The name a person typed for a box, or what is wrong with it. `of`: the box that has it already, if there is one. Hold
/// [`super::Sandboxes::naming`] until it is stored.
pub fn given(store: &Store, name: &str, of: Option<Uuid>) -> Result<Result<String, Box<Problem>>> {
    let refuse = |detail: &str, title: &str, hint: &str| {
        let problem = Problem::new(ProblemKind::InvalidInput, detail).with_subject(sandbox_subjects::UNSUPPORTED);
        Ok(Err(Box::new(problem.with_copy(title, hint))))
    };
    let Some(name) = clean(name) else {
        return refuse("the name is empty", "A sandbox needs a name", "Type a name, then try again.");
    };
    if store.sandbox_boxes()?.iter().any(|row| Some(row.id) != of && row.name.to_lowercase() == name.to_lowercase()) {
        return refuse("another sandbox has this name", "Another sandbox has this name", "Choose another name.");
    }
    Ok(Ok(name))
}

/// Keep `name` as the one a person gave.
pub fn give(row: &mut SandboxBoxRow, name: String) {
    if row.data[GIVEN] != true && row.data[THERE].is_null() && row.service_box_id.is_none() && row.data["asked"] == true {
        // The service may be making it under its first name just now.
        row.data[THERE] = row.name.clone().into();
    }
    row.data[GIVEN] = true.into();
    row.name = name;
}

/// The box that takes the place of `old` keeps the name a person gave that one.
pub fn go_on(old: &SandboxBoxRow, new: &mut SandboxBoxRow) {
    if new.name == old.name {
        new.data[GIVEN] = old.data[GIVEN].clone();
    }
}

/// `sandboxes.rename`.
pub fn rename(state: &AppState, params: SandboxesRenameParams) -> Result<SandboxesRenameResult, RpcError> {
    let _naming = state.sandboxes.naming();
    let there = state.store.sandbox_box(params.box_id).map_err(RpcError::internal)?.filter(|row| row.deleted_at.is_none());
    if there.is_none() {
        return Err(super::refusal(&super::ahead::no_such_box()));
    }
    let name = given(&state.store, &params.name, Some(params.box_id)).map_err(RpcError::internal)?;
    let name = name.map_err(|problem| super::refusal(&problem))?;
    state.store.sandbox_box_update(params.box_id, |row| give(row, name.clone())).map_err(RpcError::internal)?;
    show(state, params.box_id, &name).map_err(RpcError::internal)?;
    super::ahead::changed(&state.orchestrator, params.box_id);
    Ok(SandboxesRenameResult { name })
}

fn tail(id: &str) -> &str {
    &id[id.len().saturating_sub(8)..]
}

/// The box is called this at its service. Nothing changes for a name that says nothing, or when a person named the box
/// here.
pub fn note(state: &AppState, box_id: Uuid, name: &str) -> Result<()> {
    let _naming = state.sandboxes.naming();
    if state.store.sandbox_box(box_id)?.is_some_and(|row| row.data[GIVEN] == true) {
        return Ok(());
    }
    match clean(name) {
        // A copy the service has not renamed yet is still called like the prepared box it comes from.
        Some(name) if !is_template(&state.store, &name) => store(state, box_id, &name),
        _ => Ok(()),
    }
}

/// Keep the name of a box, and show it at every thread that is in it.
fn store(state: &AppState, box_id: Uuid, name: &str) -> Result<()> {
    if state.store.sandbox_box(box_id)?.is_some_and(|row| row.name != name) {
        state.store.sandbox_box_update(box_id, |row| row.name = name.to_string())?;
    }
    show(state, box_id, name)
}

fn show(state: &AppState, box_id: Uuid, name: &str) -> Result<()> {
    let name = shown(name);
    for place in state.store.sandbox_box_threads(box_id)? {
        state.orchestrator.update_sandbox(place.thread_id, |thread| match thread.sandbox.as_mut() {
            Some(sandbox) if sandbox.box_id == Some(box_id) && sandbox.name != name => {
                sandbox.name = name.clone();
                true
            }
            _ => false,
        })?;
    }
    Ok(())
}

/// Threads from before boxes had names get to know theirs. The ones that know it are left alone.
pub fn fill_in(state: &AppState, row: &SandboxBoxRow) {
    if let Err(error) = show(state, row.id, &row.name) {
        tracing::warn!(target: "kybern::sandbox", box_id = %row.id, %error, "could not show the name of a sandbox");
    }
}

/// The name as clients get it. One that is only an id, as all were before, is cut to a part that can be read.
pub fn shown(name: &str) -> Option<String> {
    let name = clean(name)?;
    let short = id_in(&name, UNNAMED).map(|id| format!("{UNNAMED}{}", tail(id)));
    Some(short.unwrap_or(name))
}

/// The id in `<prefix><32 hex digits>`; instabox had eight of them once more at the end.
fn id_in<'a>(name: &'a str, prefix: &str) -> Option<&'a str> {
    let hex = |text: &str, length| text.len() == length && text.bytes().all(|byte| byte.is_ascii_hexdigit());
    let rest = name.strip_prefix(prefix)?;
    let (id, again) = rest.split_once('-').unwrap_or((rest, "00000000"));
    (hex(id, 32) && hex(again, 8)).then_some(id)
}

/// A name from a service, which anyone with the account can type: one line of bounded length, without characters that
/// change how the text around it reads.
pub fn clean(name: &str) -> Option<String> {
    let hidden = |c: char| {
        matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}'
            | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
    };
    let line: String = name.chars().filter(|c| !hidden(*c)).map(|c| if c.is_control() { ' ' } else { c }).take(LONGEST * 8).collect();
    let mut line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > LONGEST {
        line = line.chars().take(LONGEST - 1).collect::<String>().trim_end().to_string() + "…";
    }
    (!line.is_empty()).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_projects_name_becomes_a_short_plain_one() {
        assert_eq!(slug("Acme Web: Shop — v2", 40), "acme-web-shop-v2");
        assert_eq!(slug("--修复 #!", 40), "kybern");
        assert_eq!(slug("Übersicht", 40), "ubersicht");
        assert_eq!(slug(&format!("{} b", "a".repeat(39)), 40), "a".repeat(39));
        let used = ["acme-web-1", "acme-web-3"].map(String::from).into();
        assert_eq!(numbered("acme-web", 0, &used), "acme-web-2");
        assert_eq!(numbered("acme-web", 2, &used), "acme-web-4");
        assert_eq!(split_number("acme-web-template-2"), ("acme-web-template", 2));
        assert_eq!(split_number("acme-web-template"), ("acme-web-template", 0));
        // Fits instabox's 63 characters, with the end of an id as well.
        assert!(slug(&"a".repeat(80), LONGEST_BASE).len() + 9 <= 63);
    }

    #[test]
    fn a_name_that_is_only_an_id_is_shown_short() {
        let id = "01a2c1c121ac74a3a79fbcca194063d0";
        assert_eq!(shown(&format!("kybern-{id}")).as_deref(), Some("kybern-194063d0"));
        assert_eq!(shown(&format!("kybern-{id}-194063d0")).as_deref(), Some("kybern-194063d0"));
        assert_eq!(shown("kybern-tools").as_deref(), Some("kybern-tools"));
        assert_eq!(shown("kybern-1").as_deref(), Some("kybern-1"));
        assert_eq!(id_in(&format!("kybern-prepared-{id}"), PREPARED), Some(id));
    }

    #[test]
    fn a_name_from_a_service_is_one_plain_line() {
        assert_eq!(clean(" build\r\n\tbox \u{2028}two ").as_deref(), Some("build box two"));
        assert_eq!(clean("a\u{202e}b\u{200b}c\u{2066}d\u{7}").as_deref(), Some("abcd"));
        assert_eq!(clean("Überbox 修复").as_deref(), Some("Überbox 修复"));
        assert_eq!(clean(&"é".repeat(5000)).unwrap().chars().count(), LONGEST);
        assert_eq!(clean("\u{200b}\n "), None);
    }
}
