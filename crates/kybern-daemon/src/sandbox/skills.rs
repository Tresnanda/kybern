//! The user's skills in a box: what this machine has is compared by content, and only what a box lacks is sent.
//!
//! The box remembers what it was given in `.kybern/skills.json`, which a prepared box keeps, so its copies start with
//! the skills in place. Files that look like a login or key stay on this machine, as when a skill is copied between
//! machines ([`skill_sync`]).
//!
//! Most skills are a few KB, and a request to a box costs a round trip through the service, so the small ones travel
//! together, compressed, in one bundle ([`Skills::pack_bundle`]); only large ones go up one by one. Either way a skill is
//! moved into its folder whole, never file by file.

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
/// One bundle unpacked: many small skills, or one large one.
pub const BUNDLE_LIMITS: file_set::Limits = file_set::Limits { files: 20_000, bytes: LIMITS.bytes };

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
    /// Write the version `hash` to `out`, as a home machine of 0.36.0 sent each skill.
    #[cfg(test)]
    pub fn pack(&self, hash: &str, out: &Path) -> Result<()> {
        let files = self.folders.get(hash).context("the sandbox asked for a skill it wasn't offered")?;
        let _ = std::fs::remove_file(out);
        let packed = file_set::pack(files, out)?;
        ensure!(packed.len() == files.len(), "a skill changed while it was read");
        Ok(())
    }

    /// The bytes of a version's files.
    pub fn size(&self, hash: &str) -> u64 {
        self.folders.get(hash).map_or(0, |files| files.iter().map(|file| file.size).sum())
    }

    /// Write these versions to `out` as one compressed set, each in a folder named by its hash.
    pub fn pack_bundle(&self, hashes: &[String], out: &Path) -> Result<()> {
        use std::io::Write as _;
        let mut files = Vec::new();
        for hash in hashes {
            let folder = self.folders.get(hash).context("the sandbox asked for a skill it wasn't offered")?;
            files.extend(folder.iter().map(|file| SourceFile {
                path: file.path.clone(),
                rel: format!("{hash}/{}", file.rel),
                size: file.size,
            }));
        }
        let set = out.with_extension("set");
        let _ = std::fs::remove_file(&set);
        let packed = file_set::pack(&files, &set);
        let written = packed.and_then(|packed| {
            ensure!(packed.len() == files.len(), "a skill changed while it was read");
            let mut out = flate2::write::GzEncoder::new(std::fs::File::create(out)?, flate2::Compression::default());
            std::io::copy(&mut std::fs::File::open(&set)?, &mut out)?;
            out.finish()?.flush()?;
            Ok(())
        });
        let _ = std::fs::remove_file(&set);
        written
    }
}

/// A bundle unpacked in a box, removed with this.
pub struct Unpacked(PathBuf);

impl Unpacked {
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Unpacked {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// In a box: unpack a bundle of small skills next to `kybern_dir`'s manifest. Nothing in it is trusted: it is as bounded
/// as [`file_set::unpack`] makes it, and can't grow larger than that while it is uncompressed.
pub fn unpack_bundle(bundle: &Path, kybern_dir: &Path) -> Result<Unpacked> {
    use std::io::Read as _;
    let id = uuid::Uuid::now_v7();
    let set = kybern_dir.join(format!("skills-{id}.set"));
    let dir = Unpacked(kybern_dir.join(format!("skills-{id}")));
    // Each file's record adds its path, its size and its hash.
    let most = BUNDLE_LIMITS.bytes + BUNDLE_LIMITS.files as u64 * 512;
    let unpacked = (|| -> Result<()> {
        let mut input = flate2::read::GzDecoder::new(std::fs::File::open(bundle)?).take(most + 1);
        let copied = std::io::copy(&mut input, &mut std::fs::File::create(&set)?)?;
        ensure!(copied <= most, "the skills arrived larger than they may be");
        file_set::unpack(&set, &dir.0, BUNDLE_LIMITS)?;
        Ok(())
    })();
    let _ = std::fs::remove_file(&set);
    unpacked.map(|()| dir)
}

/// What [`put`] did.
pub struct Placed {
    /// The versions that weren't sent yet.
    pub missing: BTreeSet<String>,
    /// How many skills are in their folders now that weren't before.
    pub placed: usize,
}

/// A copy of a folder that [`file_set::unpack`] made: folders and plain files only.
fn copy_folder(from: &Path, to: &Path) -> Result<()> {
    std::fs::create_dir(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_folder(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// In a box: make its skill folders hold `wanted`. `upload` says where a version that was sent alone lies, `bundle` is
/// where a bundle of them was unpacked. A skill the box wasn't given by Kybern is left alone.
pub fn put(
    kybern_dir: &Path,
    roots: &[(SkillHome, PathBuf)],
    wanted: &[SkillEntry],
    bundle: Option<&Path>,
    upload: impl Fn(&str) -> PathBuf,
) -> Result<Placed> {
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
    let mut placed = 0;
    let same_place = |a: &SkillEntry, b: &SkillEntry| a.home == b.home && a.name == b.name;
    for entry in wanted {
        let Some(folder) = place(entry)? else { continue };
        if there.contains(entry) && folder.join("SKILL.md").is_file() {
            continue;
        }
        if folder.exists() && !there.iter().any(|known| same_place(known, entry)) {
            continue;
        }
        ensure!(entry.hash.bytes().all(|byte| byte.is_ascii_hexdigit()), "a skill has a version that is not allowed");
        let staged = kybern_dir.join(format!("skill-{}", uuid::Uuid::now_v7()));
        let set = upload(&entry.hash);
        let bundled = bundle.map(|bundle| bundle.join(&entry.hash)).filter(|folder| folder.is_dir());
        if let Some(bundled) = bundled {
            if let Err(error) = copy_folder(&bundled, &staged) {
                let _ = std::fs::remove_dir_all(&staged);
                return Err(error);
            }
        } else if !set.is_file() {
            missing.insert(entry.hash.clone());
            continue;
        } else if let Err(error) = file_set::unpack(&set, &staged, LIMITS) {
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
        placed += 1;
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
    Ok(Placed { missing, placed })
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
            let missing = put(&kybern, &roots(&in_box), &skills.entries, None, upload).unwrap().missing;
            for hash in &missing {
                skills.pack(hash, &upload(hash)).unwrap();
            }
            assert!(put(&kybern, &roots(&in_box), &skills.entries, None, upload).unwrap().missing.is_empty());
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

    #[test]
    fn many_skills_go_in_one_bundle_and_what_is_left_out_stays_out() {
        let folder = crate::network::testutil::TempDir::new("sandbox-skill-bundle");
        let (home, in_box) = (folder.path().join("home"), folder.path().join("box"));
        let roots = |base: &Path| vec![(SkillHome::Claude, base.join("claude"))];
        for n in 0..30 {
            write(&home.join(format!("claude/skill-{n}/SKILL.md")), &format!("skill {n}"));
        }
        write(&home.join("claude/skill-0/.env"), "TOKEN=made-up");
        write(&home.join("claude/skill-1/certs/client.pem"), "made-up");
        write(&home.join("claude/skill-2/id_ed25519"), "made-up");
        let kybern = in_box.join(".kybern");
        std::fs::create_dir_all(&kybern).unwrap();
        let skills = at_home(&roots(&home));
        let nowhere = |hash: &str| kybern.join(format!("upload-{hash}"));
        let missing: Vec<String> = put(&kybern, &roots(&in_box), &skills.entries, None, nowhere).unwrap().missing.into_iter().collect();
        assert_eq!(missing.len(), 30);

        let bundle = folder.path().join("skills.gz");
        skills.pack_bundle(&missing, &bundle).unwrap();
        let mut packed = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(std::fs::File::open(&bundle).unwrap()), &mut packed).unwrap();
        assert!(packed.windows(8).any(|part| part == b"skill 29"));
        assert!(!packed.windows(7).any(|part| part == b"made-up"), "nothing left out is in it");
        let unpacked = unpack_bundle(&bundle, &kybern).unwrap();
        let placed = put(&kybern, &roots(&in_box), &skills.entries, Some(unpacked.path()), nowhere).unwrap();
        assert_eq!((placed.placed, placed.missing.len()), (30, 0));
        let gone = unpacked.path().to_path_buf();
        drop(unpacked);
        assert!(!gone.exists(), "the unpacked bundle doesn't stay");
        assert_eq!(std::fs::read_to_string(in_box.join("claude/skill-29/SKILL.md")).unwrap(), "skill 29");
        for left_out in ["skill-0/.env", "skill-1/certs", "skill-2/id_ed25519"] {
            assert!(!in_box.join("claude").join(left_out).exists(), "{left_out}");
        }

        // A bundle that unpacks larger than a box takes is refused before it fills the disk.
        let huge = folder.path().join("huge.gz");
        let mut out = flate2::write::GzEncoder::new(std::fs::File::create(&huge).unwrap(), flate2::Compression::fast());
        let zeros = vec![0u8; 1 << 20];
        for _ in 0..(BUNDLE_LIMITS.bytes >> 20) + 16 {
            std::io::Write::write_all(&mut out, &zeros).unwrap();
        }
        out.finish().unwrap();
        assert!(unpack_bundle(&huge, &kybern).is_err());
        assert!(std::fs::read_dir(&kybern).unwrap().flatten().all(|entry| !entry.file_name().to_string_lossy().starts_with("skills-")));
    }
}
