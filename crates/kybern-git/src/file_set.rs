//! A bounded set of files in one file, for what git does not carry: small ignored files and an agent's
//! conversation files.
//!
//! The format is a list of records, each a path, a size, the contents and their SHA-256, then a closing count.
//! There are no links, folders, owners or times in it, so unpacking can only ever create plain files.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};

use crate::safe_path::is_safe_relative;

const MAGIC: &[u8; 8] = b"KYBSET1\n";
const FILE: u8 = 1;
const END: u8 = 0;

/// One file to pack: where it is, and the path it has in the set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFile {
    pub path: PathBuf,
    pub rel: String,
    pub size: u64,
}

/// One file that was packed or unpacked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedFile {
    pub rel: String,
    pub size: u64,
    pub executable: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub files: usize,
    pub bytes: u64,
}

/// Write `files` to `out`. A file that vanished or shrank while it was read is left out: the next save takes it.
/// Returns what the set holds.
pub fn pack(files: &[SourceFile], out: &Path) -> Result<Vec<PackedFile>> {
    let mut writer = BufWriter::new(create_private(out)?);
    writer.write_all(MAGIC)?;
    let mut packed = Vec::new();
    for source in files {
        ensure!(is_safe_relative(&source.rel), "{:?} cannot be packed", source.rel);
        // Opened without following a link the path may have become since it was listed.
        let Ok(mut file) = open_plain(&source.path) else { continue };
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() < source.size {
            continue;
        }
        // A conversation file may be growing: what was listed is what is taken.
        let size = source.size;
        // The record is only written once the whole file was read, so a file cut short leaves no half record.
        let mut spool = None;
        let mut contents = Vec::new();
        if size <= 8 * 1024 * 1024 {
            (&mut file).take(size).read_to_end(&mut contents)?;
            if (contents.len() as u64) < size {
                continue;
            }
        } else {
            spool = Some(file);
        }
        let executable = is_executable(&meta);
        writer.write_all(&[FILE])?;
        writer.write_all(&u16::try_from(source.rel.len()).context("path too long")?.to_be_bytes())?;
        writer.write_all(source.rel.as_bytes())?;
        writer.write_all(&[u8::from(executable)])?;
        writer.write_all(&size.to_be_bytes())?;
        let mut hasher = Sha256::new();
        match spool {
            None => {
                hasher.update(&contents);
                writer.write_all(&contents)?;
            }
            Some(file) => {
                let copied = copy_hashed(&mut file.take(size), &mut writer, &mut hasher)?;
                ensure!(copied == size, "{} changed while it was read", source.rel);
            }
        }
        writer.write_all(&hasher.finalize())?;
        packed.push(PackedFile { rel: source.rel.clone(), size, executable });
    }
    writer.write_all(&[END])?;
    writer.write_all(&u32::try_from(packed.len()).context("too many files")?.to_be_bytes())?;
    writer.into_inner().context("finish the file set")?.sync_all()?;
    Ok(packed)
}

/// Unpack `set` into `dir`, which is created and must not exist yet. Nothing in the set is trusted: the first path,
/// size, count or hash that is not in order fails the whole set and removes `dir`.
pub fn unpack(set: &Path, dir: &Path, limits: Limits) -> Result<Vec<PackedFile>> {
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::create_dir(dir).with_context(|| format!("create {}", dir.display()))?;
    let result = unpack_into(set, Some(dir), limits);
    if result.is_err() {
        let _ = std::fs::remove_dir_all(dir);
    }
    result
}

/// Read `set` whole and check it without writing anything.
pub fn check(set: &Path, limits: Limits) -> Result<Vec<PackedFile>> {
    unpack_into(set, None, limits)
}

fn unpack_into(set: &Path, dir: Option<&Path>, limits: Limits) -> Result<Vec<PackedFile>> {
    let mut reader = BufReader::new(open_plain(set)?);
    let mut magic = [0u8; 8];
    reader.read_exact(&mut magic).context("the file set is empty")?;
    ensure!(&magic == MAGIC, "this is not a file set");
    let mut files: Vec<PackedFile> = Vec::new();
    let mut seen = HashSet::new();
    let mut total = 0u64;
    loop {
        match read_array::<1>(&mut reader)?[0] {
            FILE => {}
            END => break,
            _ => bail!("the file set is damaged"),
        }
        ensure!(files.len() < limits.files, "the file set holds more than {} files", limits.files);
        let mut rel = vec![0u8; usize::from(u16::from_be_bytes(read_array(&mut reader)?))];
        reader.read_exact(&mut rel)?;
        let rel =
            String::from_utf8(rel).ok().filter(|rel| is_safe_relative(rel)).context("the file set names a path that is not allowed")?;
        // Two names that differ only in case are one file on some systems.
        ensure!(seen.insert(rel.to_lowercase()), "the file set names {rel} twice");
        let executable = match read_array::<1>(&mut reader)?[0] {
            0 => false,
            1 => true,
            _ => bail!("the file set is damaged"),
        };
        let size = u64::from_be_bytes(read_array(&mut reader)?);
        total = total
            .checked_add(size)
            .filter(|total| *total <= limits.bytes)
            .with_context(|| format!("the file set is over {} MiB", limits.bytes / (1024 * 1024)))?;
        let mut hasher = Sha256::new();
        let copied = match dir {
            Some(dir) => {
                let path = dir.join(&rel);
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let mut writer = BufWriter::new(create_private(&path)?);
                let copied = copy_hashed(&mut (&mut reader).take(size), &mut writer, &mut hasher)?;
                let file = writer.into_inner().context("write a file of the set")?;
                if executable {
                    make_executable(&file)?;
                }
                copied
            }
            None => copy_hashed(&mut (&mut reader).take(size), &mut std::io::sink(), &mut hasher)?,
        };
        ensure!(copied == size, "the file set ends early");
        ensure!(hasher.finalize().as_slice() == read_array::<32>(&mut reader)?, "{rel} arrived damaged");
        files.push(PackedFile { rel, size, executable });
    }
    ensure!(u32::from_be_bytes(read_array(&mut reader)?) as usize == files.len(), "the file set is damaged");
    ensure!(reader.read(&mut [0u8; 1])? == 0, "the file set has something after its end");
    Ok(files)
}

/// Copy an unpacked set into `root`. Existing files are kept, and no path is written through a symlink, so files in
/// a checkout that came with links still land inside it. Returns the paths that were kept as they were.
pub fn place(dir: &Path, files: &[PackedFile], root: &Path) -> Result<Vec<String>> {
    let mut kept = Vec::new();
    for file in files {
        ensure!(is_safe_relative(&file.rel), "{:?} is not allowed", file.rel);
        let mut target = root.to_path_buf();
        let mut parts = file.rel.split('/').peekable();
        let mut blocked = false;
        while let Some(part) = parts.next() {
            target.push(part);
            if parts.peek().is_none() {
                break;
            }
            match std::fs::symlink_metadata(&target) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => {
                    blocked = true;
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&target)?,
                Err(error) => return Err(error.into()),
            }
        }
        // `create_new` neither follows nor replaces a link at the last component.
        let created = (!blocked).then(|| std::fs::OpenOptions::new().write(true).create_new(true).open(&target));
        match created {
            Some(Ok(mut out)) => {
                std::io::copy(&mut open_plain(&dir.join(&file.rel))?, &mut out)?;
                if file.executable {
                    make_executable(&out)?;
                }
            }
            Some(Err(error)) if error.kind() != std::io::ErrorKind::AlreadyExists => return Err(error.into()),
            _ => kept.push(file.rel.clone()),
        }
    }
    Ok(kept)
}

fn read_array<const N: usize>(reader: &mut impl Read) -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    reader.read_exact(&mut bytes).context("the file set ends early")?;
    Ok(bytes)
}

fn copy_hashed(reader: &mut impl Read, writer: &mut impl Write, hasher: &mut Sha256) -> Result<u64> {
    let mut buffer = vec![0u8; 256 * 1024];
    let mut copied = 0u64;
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            return Ok(copied);
        }
        hasher.update(&buffer[..read]);
        writer.write_all(&buffer[..read])?;
        copied += read as u64;
    }
}

/// A new file only this user can read. Fails when something is already there.
pub(crate) fn create_private(path: &Path) -> Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).with_context(|| format!("create {}", path.display()))
}

/// Open a file for reading, refusing a symlink at its last component and never waiting on a pipe.
pub(crate) fn open_plain(path: &Path) -> Result<File> {
    #[cfg(not(unix))]
    ensure!(!std::fs::symlink_metadata(path)?.file_type().is_symlink(), "{} is a link", path.display());
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    options.open(path).with_context(|| format!("open {}", path.display()))
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o100 != 0
}

#[cfg(not(unix))]
fn is_executable(_meta: &std::fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn make_executable(file: &File) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = file.metadata()?.permissions();
    permissions.set_mode(permissions.mode() | ((permissions.mode() & 0o444) >> 2));
    Ok(file.set_permissions(permissions)?)
}

#[cfg(not(unix))]
fn make_executable(_file: &File) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits { files: 10, bytes: 1024 * 1024 };

    fn source(dir: &Path, rel: &str, contents: &[u8]) -> SourceFile {
        let path = dir.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, contents).unwrap();
        SourceFile { path, rel: rel.into(), size: contents.len() as u64 }
    }

    fn record(rel: &str, contents: &[u8]) -> Vec<u8> {
        let mut out = vec![FILE];
        out.extend((rel.len() as u16).to_be_bytes());
        out.extend(rel.as_bytes());
        out.push(0);
        out.extend((contents.len() as u64).to_be_bytes());
        out.extend(contents);
        out.extend(Sha256::digest(contents).as_slice());
        out
    }

    fn forged(records: &[Vec<u8>]) -> Vec<u8> {
        let mut out = MAGIC.to_vec();
        out.extend(records.concat());
        out.push(END);
        out.extend((records.len() as u32).to_be_bytes());
        out
    }

    #[test]
    fn a_set_comes_back_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let files = [
            source(dir.path(), "in/a.txt", b"hello"),
            source(dir.path(), "in/deep/b.bin", &[0u8; 5000]),
            source(dir.path(), "in/empty", b""),
        ];
        let set = dir.path().join("set");
        assert_eq!(pack(&files, &set).unwrap().len(), 3);
        let out = dir.path().join("out");
        let unpacked = unpack(&set, &out, LIMITS).unwrap();
        assert_eq!(unpacked, check(&set, LIMITS).unwrap());
        assert_eq!(std::fs::read(out.join("in/a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(out.join("in/deep/b.bin")).unwrap().len(), 5000);
        assert!(out.join("in/empty").is_file());
        assert!(unpack(&set, &out, LIMITS).is_err(), "never into a folder that is already there");
    }

    #[test]
    fn a_forged_set_is_refused_and_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let mut damaged = forged(&[record("a", b"hello")]);
        let at = damaged.len() - 40;
        damaged[at] ^= 1;
        let mut trailing = forged(&[record("a", b"hello")]);
        trailing.push(0);
        let mut huge = record("a", b"");
        let size_at = 1 + 2 + 1 + 1;
        huge[size_at..size_at + 8].copy_from_slice(&u64::MAX.to_be_bytes());
        for (what, bytes) in [
            ("leads out", forged(&[record("../a", b"x")])),
            ("absolute", forged(&[record("/etc/x", b"x")])),
            ("git hook", forged(&[record(".git/hooks/pre-push", b"x")])),
            ("twice", forged(&[record("a", b"x"), record("A", b"y")])),
            ("a file as a folder", forged(&[record("a", b"x"), record("a/b", b"y")])),
            ("too many", forged(&(0..11).map(|n| record(&n.to_string(), b"")).collect::<Vec<_>>())),
            ("too large", forged(&[record("a", &vec![0; 1024 * 1024 + 1])])),
            ("overflowing size", forged(&[record("b", b"x"), huge])),
            ("damaged", damaged),
            ("trailing bytes", trailing),
            ("cut short", forged(&[record("a", b"hello")])[..20].to_vec()),
            ("not a set", b"PK\x03\x04....".to_vec()),
        ] {
            let set = dir.path().join("set");
            std::fs::write(&set, bytes).unwrap();
            let out = dir.path().join("out");
            assert!(unpack(&set, &out, LIMITS).is_err(), "{what}");
            assert!(!out.exists(), "{what} leaves nothing");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_are_neither_packed_nor_written_through() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("secret"), "secret").unwrap();
        symlink(dir.path().join("secret"), dir.path().join("link")).unwrap();
        let mut run = source(dir.path(), "run.sh", b"#!/bin/sh\n");
        std::fs::set_permissions(&run.path, std::fs::Permissions::from_mode(0o755)).unwrap();
        run.rel = "out/run.sh".into();
        let set = dir.path().join("set");
        let packed = pack(&[SourceFile { path: dir.path().join("link"), rel: "link".into(), size: 6 }, run], &set).unwrap();
        assert_eq!(packed.iter().map(|file| file.rel.as_str()).collect::<Vec<_>>(), ["out/run.sh"]);

        let staged = dir.path().join("staged");
        let files = unpack(&set, &staged, LIMITS).unwrap();
        let outside = dir.path().join("outside");
        let root = dir.path().join("root");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        symlink(&outside, root.join("out")).unwrap();
        assert_eq!(place(&staged, &files, &root).unwrap(), ["out/run.sh"], "a linked folder is not entered");
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);

        std::fs::remove_file(root.join("out")).unwrap();
        assert!(place(&staged, &files, &root).unwrap().is_empty());
        assert_ne!(std::fs::metadata(root.join("out/run.sh")).unwrap().permissions().mode() & 0o100, 0);
        std::fs::write(root.join("out/run.sh"), "mine").unwrap();
        assert_eq!(place(&staged, &files, &root).unwrap(), ["out/run.sh"], "a file that is there is kept");
        assert_eq!(std::fs::read(root.join("out/run.sh")).unwrap(), b"mine");
    }
}
