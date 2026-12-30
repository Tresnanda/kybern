//! What a message refers to on the home machine, made readable for an agent in a box.
//!
//! Notes, tasks and other threads are on the home machine only, so its copy of the message carries what an agent at home
//! would get. The thread keeps what the person wrote: the box repeats every message it takes in its events, and
//! [`as_written`] puts the original back. A skill is named by where it belongs, and [`skills_here`] finds it in the box.

use std::path::{Component, Path, PathBuf};

use kybern_protocol::*;

use crate::network::skill_sync;
use crate::state::AppState;

const SKILL_PREFIX: &str = "kybern://skill/";
/// A skill of the project itself, below its folder.
const PROJECT: &str = "project";

fn written_key(id: MessageId) -> String {
    format!("sandbox_written:{id}")
}

/// Change `message` into the copy that the box gets.
pub fn for_box(state: &AppState, thread_id: ThreadId, id: MessageId, message: &mut UserMessage) -> anyhow::Result<()> {
    let key = written_key(id);
    let copy = state.orchestrator.message_for_sandbox(message);
    let copy = name_skills(state, thread_id, copy.as_ref().unwrap_or(message))?.or(copy);
    match copy {
        Some(copy) => {
            state.store.meta_set(&key, &serde_json::to_string(message)?)?;
            *message = copy;
        }
        // Edited, and nothing in it needs a copy any more.
        None if state.store.meta_get(&key)?.is_some_and(|written| !written.is_empty()) => state.store.meta_set(&key, "")?,
        None => {}
    }
    Ok(())
}

/// The message that the person wrote, where the box got a changed copy of it.
pub fn as_written(state: &AppState, payload: &mut EventPayload) -> anyhow::Result<()> {
    let (id, message) = match payload {
        EventPayload::TurnStarted { message_id, message } | EventPayload::MessageSteered { message_id, message } => (*message_id, message),
        EventPayload::MessageQueued { message } | EventPayload::MessageQueueUpdated { message } => (message.id, &mut message.message),
        _ => return Ok(()),
    };
    if let Some(written) = state.store.meta_get(&written_key(id))?.filter(|written| !written.is_empty()) {
        *message = serde_json::from_str(&written)?;
    }
    Ok(())
}

fn name_skills(state: &AppState, thread_id: ThreadId, message: &UserMessage) -> anyhow::Result<Option<UserMessage>> {
    if !message.parts.iter().any(|part| matches!(part, ContentPart::Skill { .. })) {
        return Ok(None);
    }
    let Some(thread) = state.store.thread_get(thread_id)? else { return Ok(None) };
    let project = state.store.project_get(thread.project_id)?.map(|project| PathBuf::from(project.path));
    let homes = state.skill_homes.resolve();
    let mut message = message.clone();
    for part in &mut message.parts {
        let ContentPart::Skill { path, .. } = part else { continue };
        if let Some(place) = skill_place(Path::new(path), thread.provider.kind, project.as_deref(), &homes) {
            *path = place;
        }
    }
    Ok(Some(message))
}

/// Which skill folder the `SKILL.md` at `path` belongs to: the project's, or one of the user's, which a box has too.
fn skill_place(path: &Path, provider: ProviderKind, project: Option<&Path>, homes: &[(SkillHome, PathBuf)]) -> Option<String> {
    let file = std::fs::canonicalize(path).ok()?;
    // The same skill is often linked into several folders, and an agent finds it in one of its own.
    let (own, others): (Vec<_>, Vec<_>) = homes.iter().partition(|(home, _)| home.readers().contains(&provider));
    for (home, root) in own.into_iter().chain(others) {
        let same = |dir: &Path| std::fs::canonicalize(dir.join("SKILL.md")).is_ok_and(|there| there == file);
        if let Some((name, _)) = skill_sync::find_skills(root).into_iter().find(|(_, dir)| same(dir)) {
            return Some(format!("{SKILL_PREFIX}{}/{name}/SKILL.md", home.as_str()));
        }
    }
    let project = std::fs::canonicalize(project?).ok()?;
    let below = file.strip_prefix(project).ok()?.to_str()?.replace('\\', "/");
    Some(format!("{SKILL_PREFIX}{PROJECT}/{below}"))
}

/// In a box: the message with each skill at its place in this box.
pub fn skills_here(message: &UserMessage, cwd: &Path, homes: &[(SkillHome, PathBuf)]) -> Option<UserMessage> {
    let named = |part: &ContentPart| matches!(part, ContentPart::Skill { path, .. } if path.starts_with(SKILL_PREFIX));
    if !message.parts.iter().any(named) {
        return None;
    }
    let mut message = message.clone();
    for part in &mut message.parts {
        let ContentPart::Skill { path, .. } = part else { continue };
        let Some((place, below)) = path.strip_prefix(SKILL_PREFIX).and_then(|rest| rest.split_once('/')) else { continue };
        let below = Path::new(below);
        if !below.components().all(|part| matches!(part, Component::Normal(_))) {
            continue;
        }
        let root = match place {
            PROJECT => Some(cwd),
            home => homes.iter().find(|(kind, _)| kind.as_str() == home).map(|(_, root)| root.as_path()),
        };
        if let Some(root) = root {
            *path = root.join(below).to_string_lossy().into_owned();
        }
    }
    Some(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_skill_is_found_again_in_the_box() {
        let folder = std::env::temp_dir().join(format!("kybern-skill-chips-{}", uuid::Uuid::new_v4()));
        let (home, there) = (folder.join("home"), folder.join("box"));
        let skill = |dir: PathBuf| {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("SKILL.md"), "Be brief.").unwrap();
            dir.join("SKILL.md")
        };
        let project = home.join("app");
        let (own, shared) = (skill(project.join(".agents/skills/ship")), skill(home.join("agents/brief")));
        let homes = |root: &Path| vec![(SkillHome::Claude, root.join("claude")), (SkillHome::Agents, root.join("agents"))];
        let place = |path: &Path| skill_place(path, ProviderKind::Codex, Some(&project), &homes(&home));
        assert_eq!(place(&own).as_deref(), Some("kybern://skill/project/.agents/skills/ship/SKILL.md"));
        assert_eq!(place(&shared).as_deref(), Some("kybern://skill/agents/brief/SKILL.md"));
        let elsewhere = skill(home.join("elsewhere/x"));
        assert_eq!(place(&elsewhere), None);

        let here = |path: &str| {
            let message = UserMessage { parts: vec![ContentPart::Skill { name: "x".into(), path: path.into() }] };
            match skills_here(&message, Path::new("/work/app"), &homes(&there)).unwrap().parts.remove(0) {
                ContentPart::Skill { path, .. } => path,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(here("kybern://skill/project/.agents/skills/ship/SKILL.md"), "/work/app/.agents/skills/ship/SKILL.md");
        assert_eq!(Path::new(&here("kybern://skill/agents/brief/SKILL.md")), there.join("agents/brief/SKILL.md"));
        let out = "kybern://skill/project/../../etc/passwd";
        assert_eq!(here(out), out);
        std::fs::remove_dir_all(folder).unwrap();
    }
}
