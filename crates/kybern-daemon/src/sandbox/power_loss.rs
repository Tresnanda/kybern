//! A box can stop without warning: the service ends it, or its machine fails. Then nothing says goodbye, and what the
//! system had not written to the disk yet is gone. These keep that from costing more than the last moments.

use std::path::Path;
use std::time::SystemTime;

use kybern_git::Repo;

/// Have git write commits to the disk as they are made. By default the newest ones can come back as empty files with a
/// branch that names them, and then nothing in the repository works any more.
pub async fn keep_commits(project: &Repo) {
    for (key, value) in [("core.fsync", "committed"), ("core.fsyncMethod", "batch")] {
        if let Err(error) = project.output(&["config", key, value]).await {
            tracing::warn!(target: "kybern::sandbox", %error, "could not change how git writes");
        }
    }
}

/// Write everything under `path` to the disk. What the home machine takes as saved is then in the box as well, so a box
/// that comes back is never older than its last save.
pub async fn write_out(path: &Path) {
    // Tests share a disk with everything else that runs, and none of them cuts its power.
    #[cfg(all(target_os = "linux", not(test)))]
    {
        let path = path.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || {
            use std::os::fd::AsRawFd as _;
            let folder = std::fs::File::open(path)?;
            // SAFETY: the descriptor is open for as long as `folder` lives.
            if unsafe { libc::syncfs(folder.as_raw_fd()) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
        })
        .await;
    }
    #[cfg(not(all(target_os = "linux", not(test))))]
    let _ = path;
}

/// Remove the locks of git commands that ended with the machine. Git never does, and would refuse every change.
pub fn remove_stale_locks(project: &Path) {
    if let Some(booted) = booted() {
        remove_locks_before(&project.join(".git"), booted);
    }
}

#[cfg(target_os = "linux")]
fn booted() -> Option<SystemTime> {
    let stat = std::fs::read_to_string("/proc/stat").ok()?;
    let seconds = stat.lines().find_map(|line| line.strip_prefix("btime "))?.trim().parse().ok()?;
    Some(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds))
}

#[cfg(not(target_os = "linux"))]
fn booted() -> Option<SystemTime> {
    None
}

/// A lock from before the machine started has nobody behind it.
fn remove_locks_before(git: &Path, booted: SystemTime) {
    let mut folders = vec![git.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let (path, Ok(meta)) = (entry.path(), entry.metadata()) else { continue };
            if meta.is_dir() {
                // Thousands of folders, and git keeps no locks in them.
                if path != git.join("objects") {
                    folders.push(path);
                }
            } else if path.extension().is_some_and(|extension| extension == "lock") && meta.modified().is_ok_and(|at| at < booted) {
                tracing::info!(target: "kybern::sandbox", path = %path.display(), "removing the lock of a git command that was cut off");
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn only_locks_from_before_the_machine_started_are_removed() {
        let dir = crate::network::testutil::TempDir::new("stale-locks");
        let refs = dir.path().join("refs/heads/kybern");
        std::fs::create_dir_all(&refs).unwrap();
        let (old, new, branch) = (refs.join("one.lock"), dir.path().join("index.lock"), refs.join("one"));
        for file in [&old, &new, &branch] {
            std::fs::write(file, "").unwrap();
        }
        let now = SystemTime::now();
        for file in [&old, &branch] {
            std::fs::File::options().write(true).open(file).unwrap().set_modified(now - Duration::from_secs(600)).unwrap();
        }
        remove_locks_before(dir.path(), now - Duration::from_secs(60));
        assert_eq!((old.exists(), new.exists(), branch.exists()), (false, true, true));
    }
}
