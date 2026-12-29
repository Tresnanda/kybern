//! The user's skills in a box: what this machine has is compared by content, and only what a box lacks is sent.
//!
//! The box remembers what it was given in `.kybern/skills.json`, which a prepared box keeps, so its copies start with
//! the skills in place. Files that look like a login or key stay on this machine, as when a skill is copied between
//! machines ([`skill_sync`]).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use kybern_git::file_set::{self, SourceFile};
use kybern_protocol::SkillHome;
use serde::{Deserialize, Serialize};

use crate::network::skill_sync;

/// Skills go up to a box once, so one may be larger than between machines.
const LIMITS: file_set::Limits = file_set::Limits { files: 10_000, bytes: 200 * 1024 * 1024 };
/// What a box was given, beside its daemon's data.
pub const MANIFEST: &str = "skills.json";

/// One skill folder in one harness's skill folder.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SkillEntry {
    pub home: SkillHome,
    /// Relative to the harness's skill folder.
    pub name: String,
    /// Of its paths and contents ([`skill_sync::digest`]).
    pub hash: String,
}

/// The user's skills on this machine.
#[derive(Debug, Default)]
pub struct Skills {
    pub entries: Vec<SkillEntry>,
    /// The files of each version, by hash. Two harnesses often link to the same folder.
    folders: BTreeMap<String, Vec<SourceFile>>,
    /// Skills that can't travel, and why.
    pub problems: Vec<String>,
}

/// Read the skill folders of this machine. Hashing them takes a while the first time.
pub fn at_home(roots: &[(SkillHome, PathBuf)]) -> Skills {
    let mut skills = Skills::default();
    for (home, root) in roots {
        for (name, dir) in skill_sync::find_skills(root) {
            let scan = skill_sync::scan_skill_within(&dir, LIMITS.bytes, LIMITS.files);
            let hash = match (&scan.problem, std::fs::canonicalize(&dir)) {
                (None, Ok(canonical)) => skill_sync::cached_hash(&canonical, &scan).map_err(|error| error.to_string()),
                (Some(problem), _) => Err(problem.clone()),
                (None, Err(error)) => Err(error.to_string()),
            };
            match hash {
                Ok(hash) => {
                    let files = scan.files.into_iter().map(|file| SourceFile { path: file.path, rel: file.rel, size: file.size });
                    skills.folders.entry(hash.clone()).or_insert_with(|| files.collect());
                    skills.entries.push(SkillEntry { home: *home, name, hash });
                }
                Err(problem) => skills.problems.push(format!("{name}: {problem}")),
            }
        }
    }
    skills
}

impl Skills {
    /// Write the version `hash` to `out`. A box can only ask for what is on the list.
    pub fn pack(&self, hash: &str, out: &Path) -> Result<()> {
        let files = self.folders.get(hash).context("the sandbox asked for a skill it wasn't offered")?;
        let _ = std::fs::remove_file(out);
        let packed = file_set::pack(files, out)?;
        ensure!(packed.len() == files.len(), "a skill changed while it was read");
        Ok(())
    }
}

/// In a box: make its skill folders hold `wanted`. `upload` says where a version that was sent lies. Returns the
/// versions that are missing; the rest is in place. A skill the box wasn't given by Kybern is left alone.
pub fn put(
    kybern_dir: &Path,
    roots: &[(SkillHome, PathBuf)],
    wanted: &[SkillEntry],
    upload: impl Fn(&str) -> PathBuf,
) -> Result<BTreeSet<String>> {
    let manifest = kybern_dir.join(MANIFEST);
    let mut there: BTreeSet<SkillEntry> =
        std::fs::read(&manifest).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let place = |entry: &SkillEntry| -> Result<Option<PathBuf>> {
        skill_sync::check_name(&entry.name).map_err(|error| anyhow::anyhow!(error.message))?;
        Ok(roots.iter().find(|(home, _)| *home == entry.home).map(|(_, root)| root.join(&entry.name)))
    };
    let save = |there: &BTreeSet<SkillEntry>| -> Result<()> {
        let temporary = manifest.with_extension("tmp");
        std::fs::write(&temporary, serde_json::to_vec(there)?)?;
        Ok(std::fs::rename(&temporary, &manifest)?)
    };
    let mut missing = BTreeSet::new();
    let mut used = BTreeSet::new();
    let same_place = |a: &SkillEntry, b: &SkillEntry| a.home == b.home && a.name == b.name;
    for entry in wanted {
        let Some(folder) = place(entry)? else { continue };
        if there.contains(entry) && folder.join("SKILL.md").is_file() {
            continue;
        }
        if folder.exists() && !there.iter().any(|known| same_place(known, entry)) {
            continue;
        }
        let set = upload(&entry.hash);
        if !set.is_file() {
            missing.insert(entry.hash.clone());
            continue;
        }
        let staged = kybern_dir.join(format!("skill-{}", uuid::Uuid::now_v7()));
        if let Err(error) = file_set::unpack(&set, &staged, LIMITS) {
            tracing::warn!(target: "kybern::sandbox", %error, "a skill arrived damaged");
            let _ = std::fs::remove_file(&set);
            missing.insert(entry.hash.clone());
            continue;
        }
        if folder.exists() {
            std::fs::remove_dir_all(&folder)?;
        }
        std::fs::create_dir_all(folder.parent().context("a skill needs a parent folder")?)?;
        std::fs::rename(&staged, &folder).context("put a skill in its place")?;
        there.retain(|known| !same_place(known, entry));
        there.insert(entry.clone());
        save(&there)?;
        used.insert(entry.hash.clone());
    }
    let gone: Vec<SkillEntry> = there.iter().filter(|known| !wanted.iter().any(|entry| same_place(known, entry))).cloned().collect();
    for entry in gone {
        if let Some(folder) = place(&entry)? {
            let _ = std::fs::remove_dir_all(folder);
        }
        there.remove(&entry);
    }
    save(&there)?;
    for hash in used.difference(&missing) {
        let _ = std::fs::remove_file(upload(hash));
    }
    Ok(missing)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn skills_go_up_once_then_only_changes_and_secrets_stay() {
        let folder = crate::network::testutil::TempDir::new("sandbox-skills");
        let (home, in_box) = (folder.path().join("home"), folder.path().join("box"));
        let roots = |base: &Path| vec![(SkillHome::Agents, base.join("agents")), (SkillHome::Claude, base.join("claude"))];
        write(&home.join("agents/review/SKILL.md"), "review");
        write(&home.join("agents/review/scripts/run.sh"), "echo review");
        write(&home.join("agents/review/.env"), "TOKEN=made-up");
        write(&home.join("agents/review/certs/client.pem"), "made-up");
        write(&home.join("claude/review/SKILL.md"), "review");
        write(&home.join("claude/review/scripts/run.sh"), "echo review");
        write(&home.join("claude/draw/SKILL.md"), "draw");
        write(&in_box.join("claude/own/SKILL.md"), "made in the box");
        let kybern = in_box.join(".kybern");
        std::fs::create_dir_all(&kybern).unwrap();
        let upload = |hash: &str| kybern.join(format!("upload-{hash}"));
        // One round as the two sides do it; returns how many versions went up.
        let round = || {
            let skills = at_home(&roots(&home));
            let missing = put(&kybern, &roots(&in_box), &skills.entries, upload).unwrap();
            for hash in &missing {
                skills.pack(hash, &upload(hash)).unwrap();
            }
            assert!(put(&kybern, &roots(&in_box), &skills.entries, upload).unwrap().is_empty());
            missing.len()
        };

        assert_eq!(round(), 2, "the same skill in two folders goes up once");
        assert_eq!(std::fs::read_to_string(in_box.join("agents/review/scripts/run.sh")).unwrap(), "echo review");
        assert!(in_box.join("claude/draw/SKILL.md").is_file() && in_box.join("claude/review/SKILL.md").is_file());
        assert!(!in_box.join("agents/review/.env").exists() && !in_box.join("agents/review/certs").exists());
        assert_eq!(round(), 0);

        write(&home.join("claude/draw/SKILL.md"), "draw better");
        std::fs::remove_dir_all(home.join("agents/review")).unwrap();
        assert_eq!(round(), 1);
        assert_eq!(std::fs::read_to_string(in_box.join("claude/draw/SKILL.md")).unwrap(), "draw better");
        assert!(!in_box.join("agents/review").exists(), "removed here, removed there");
        assert!(in_box.join("claude/own/SKILL.md").is_file(), "what the box made is its own");

        assert!(at_home(&roots(&home)).pack(&"0".repeat(64), &upload("x")).is_err(), "only what was offered can be asked for");
    }
}
