//! Where agent CLIs live on Windows.
//!
//! A Windows process keeps the Path its parent had when it started. The desktop app, and the
//! daemon it starts, can hold one from before Node, Scoop or an npm global was installed, or one
//! that never had the user's own entries. The registry holds the Path a new terminal gets, so the
//! daemon reads it at startup and adds the folders the usual Node installs put global commands in.
//!
//! The daemon outlives desktop windows, so an agent CLI or `gh` installed later is still missing
//! from that Path. [`look_again`] reads the registry and those folders once more after a look-up
//! misses, widens the process PATH, and retries. Agents and terminals started afterwards inherit
//! the wider PATH. macOS and Linux never do any of this.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long a look-up that found nothing stands before the next miss of the same program reads
/// again. Provider probes and usage reads resolve every harness often, and most are not installed.
#[cfg_attr(not(windows), allow(dead_code))]
const THROTTLE: Duration = Duration::from_secs(5);

/// The system Path, then the user's, with `%VAR%` references expanded. Empty off Windows or when
/// the registry cannot be read.
pub fn registry_path() -> Vec<PathBuf> {
    // Plays a daemon started before an install changed the registry Path (end-to-end checks in
    // debug builds only; a shipped daemon always reads the registry).
    if cfg!(debug_assertions) && std::env::var_os("KYBERN_NO_REGISTRY_PATH").is_some() {
        return Vec::new();
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        let lookup = |name: &str| std::env::var(name).ok();
        [(HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"), (HKEY_CURRENT_USER, "Environment")]
            .into_iter()
            .filter_map(|(root, key)| read_path_value(root, key))
            .flat_map(|value| split(&expand(&value, lookup)))
            .collect()
    }
    #[cfg(not(windows))]
    Vec::new()
}

/// The raw `Path` value under `key`, unexpanded.
#[cfg(windows)]
fn read_path_value(root: windows_sys::Win32::System::Registry::HKEY, key: &str) -> Option<String> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegGetValueW};
    let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (key, name) = (wide(key), wide("Path"));
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    let mut bytes = 0u32;
    // SAFETY: both strings are NUL-terminated and outlive the call; a null data pointer asks for the size only.
    let status = unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), std::ptr::null_mut(), &mut bytes) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let mut buffer = vec![0u16; (bytes as usize).div_ceil(2)];
    // SAFETY: `buffer` holds `bytes` bytes, and `bytes` tells the call so.
    let status =
        unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), buffer.as_mut_ptr().cast(), &mut bytes) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let end = buffer.iter().position(|&unit| unit == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..end]))
}

/// Replace each `%NAME%` that `lookup` knows. Unknown names stay as written, as Windows leaves them.
#[cfg_attr(not(windows), allow(dead_code))]
fn expand(value: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => match lookup(&after[..end]).filter(|_| end > 0) {
                Some(found) => {
                    out.push_str(&found);
                    rest = &after[end + 1..];
                }
                None => {
                    out.push('%');
                    rest = after;
                }
            },
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// A Path value's entries, without empty ones or the quotes some installers add.
#[cfg_attr(not(windows), allow(dead_code))]
fn split(value: &str) -> Vec<PathBuf> {
    value.split(';').map(|entry| entry.trim().trim_matches('"')).filter(|entry| !entry.is_empty()).map(PathBuf::from).collect()
}

/// The folders npm, pnpm, Volta, Scoop, nvm-windows and the Node installer put commands in.
pub fn tool_dirs(lookup: impl Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let var = |name: &str| lookup(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    let mut dirs = Vec::new();
    if let Some(roaming) = var("APPDATA") {
        dirs.push(roaming.join("npm"));
    }
    let local = var("LOCALAPPDATA");
    dirs.extend(var("PNPM_HOME").or_else(|| local.as_ref().map(|local| local.join("pnpm"))));
    dirs.extend(var("VOLTA_HOME").or_else(|| local.as_ref().map(|local| local.join("Volta"))).map(|volta| volta.join("bin")));
    if let Some(scoop) = var("SCOOP").or_else(|| var("USERPROFILE").map(|home| home.join("scoop"))) {
        dirs.push(scoop.join("shims"));
        // Scoop's Node keeps npm's global commands in the app's own folder, not in shims.
        for app in ["nodejs-lts", "nodejs"] {
            let current = scoop.join("apps").join(app).join("current");
            dirs.extend([current.join("bin"), current]);
        }
    }
    dirs.extend(var("NVM_SYMLINK"));
    dirs.extend(var("ProgramFiles").map(|programs| programs.join("nodejs")));
    dirs
}

/// `current` with each of `candidates` that `is_dir` and is not on it yet appended, or `None` when
/// nothing is new.
pub fn widened(current: &[PathBuf], candidates: &[PathBuf], is_dir: impl Fn(&Path) -> bool) -> Option<Vec<PathBuf>> {
    let mut seen: std::collections::HashSet<String> = current.iter().map(|dir| dedupe_key(dir)).collect();
    let added: Vec<PathBuf> = candidates.iter().filter(|dir| is_dir(dir) && seen.insert(dedupe_key(dir))).cloned().collect();
    (!added.is_empty()).then(|| current.iter().cloned().chain(added).collect())
}

/// The key two Path entries share when they name the same folder: Windows paths ignore case, a
/// trailing separator, and which separator is used (startup joins `.local/bin` onto the home folder).
pub fn dedupe_key(dir: &Path) -> String {
    let text = dir.to_string_lossy();
    let text = text.trim_end_matches(['\\', '/']);
    if cfg!(windows) { text.replace('/', "\\").to_lowercase() } else { text.to_string() }
}

/// After `program` was not found on PATH: on Windows, read the registry Path, the usual tool
/// folders and `extra` again, widen the process PATH with any that are new, and return what `find`
/// sees on the result. A miss stops `program` from reading again for [`THROTTLE`]; other programs
/// keep their own clock, so one missing harness never hides another that was just installed.
/// Always `None` off Windows, where the PATH is never changed after startup.
pub fn look_again<T>(program: &str, extra: &[PathBuf], find: impl FnOnce(&[PathBuf]) -> Option<T>) -> Option<T> {
    #[cfg(windows)]
    {
        static MISSES: std::sync::Mutex<Option<Misses>> = std::sync::Mutex::new(None);
        let mut misses = MISSES.lock().unwrap_or_else(|error| error.into_inner());
        let current: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
        let candidates = || {
            let mut candidates = registry_path();
            candidates.extend(home_dirs(|name| std::env::var_os(name)));
            candidates.extend(tool_dirs(|name| std::env::var_os(name)));
            candidates.extend_from_slice(extra);
            candidates
        };
        let widen = |entries: &[PathBuf]| {
            if let Ok(joined) = std::env::join_paths(entries) {
                tracing::info!(program, "not on PATH; added the folders a new terminal would have");
                // SAFETY: Windows keeps the environment behind its own lock, so setting it while other threads
                // run is sound there (std documents `set_var` as always safe on Windows).
                unsafe { std::env::set_var("PATH", joined) };
            }
        };
        misses.get_or_insert_default().look(program, Instant::now(), &current, candidates, Path::is_dir, widen, find)
    }
    #[cfg(not(windows))]
    {
        let _ = (program, extra, find);
        None
    }
}

/// The folders under the user's home that the daemon adds at startup (`~\.local\bin`, where
/// Claude Code's installer puts `claude.exe`, and Cargo's and Bun's).
#[cfg_attr(not(windows), allow(dead_code))]
fn home_dirs(lookup: impl Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let home = lookup("USERPROFILE").or_else(|| lookup("HOME")).filter(|value| !value.is_empty()).map(PathBuf::from);
    home.map(|home| [".local", ".cargo", ".bun"].map(|dir| home.join(dir).join("bin")).to_vec()).unwrap_or_default()
}

/// When each program last missed after a look-up, for [`look_again`]'s throttle.
#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
struct Misses(HashMap<String, Instant>);

#[cfg_attr(not(windows), allow(dead_code))]
impl Misses {
    /// [`look_again`] with its inputs passed in: `current` is the PATH now, `candidates` the folders
    /// to add, `widen` sets a wider PATH.
    #[allow(clippy::too_many_arguments)]
    fn look<T>(
        &mut self,
        program: &str,
        now: Instant,
        current: &[PathBuf],
        candidates: impl FnOnce() -> Vec<PathBuf>,
        is_dir: impl Fn(&Path) -> bool,
        widen: impl FnOnce(&[PathBuf]),
        find: impl FnOnce(&[PathBuf]) -> Option<T>,
    ) -> Option<T> {
        let key = program.to_ascii_lowercase();
        if self.0.get(&key).is_some_and(|at| now.saturating_duration_since(*at) < THROTTLE) {
            return None;
        }
        let found = match widened(current, &candidates(), is_dir) {
            Some(entries) => {
                widen(&entries);
                find(&entries)
            }
            None => find(current),
        };
        match found {
            Some(_) => self.0.remove(&key),
            None => self.0.insert(key, now),
        };
        found
    }
}

#[cfg(test)]
mod tests {
    use super::{Misses, THROTTLE, expand, split, widened};
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::collections::HashSet;
    use std::path::Path;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    #[test]
    fn expands_known_names_and_keeps_unknown_ones() {
        let vars = HashMap::from([("USERPROFILE", r"C:\Users\Mesha"), ("SystemRoot", r"C:\Windows")]);
        let lookup = |name: &str| vars.get(name).map(|value| value.to_string());
        assert_eq!(expand(r"%USERPROFILE%\scoop\shims;%SystemRoot%\system32", lookup), r"C:\Users\Mesha\scoop\shims;C:\Windows\system32");
        assert_eq!(expand(r"%NOPE%\bin;100%;%%", lookup), r"%NOPE%\bin;100%;%%");
        assert_eq!(expand("plain", lookup), "plain");
    }

    #[test]
    fn splits_a_path_value() {
        assert_eq!(split(r#"C:\a; ;"C:\Program Files\b";;C:\c"#), [r"C:\a", r"C:\Program Files\b", r"C:\c"].map(PathBuf::from));
    }

    #[test]
    fn widening_adds_only_new_folders_that_exist() {
        let current = vec![PathBuf::from("/bin"), PathBuf::from("/usr/bin")];
        let existing: HashSet<PathBuf> = ["/bin", "/gh", "/winget"].into_iter().map(PathBuf::from).collect();
        let candidates = ["/bin", "/gh", "/missing", "/winget", "/gh"].map(PathBuf::from);
        let wide = widened(&current, &candidates, |dir| existing.contains(dir)).unwrap();
        assert_eq!(wide, ["/bin", "/usr/bin", "/gh", "/winget"].map(PathBuf::from));
        assert!(widened(&current, &[PathBuf::from("/bin"), PathBuf::from("/missing")], |dir| existing.contains(dir)).is_none());
    }

    #[test]
    fn each_program_looks_again_on_its_own_throttle() {
        // A machine whose registry Path gains a folder when a CLI is installed.
        let installed: RefCell<Vec<(PathBuf, &str)>> = RefCell::new(Vec::new());
        let path = RefCell::new(vec![PathBuf::from("/bin")]);
        let reads = Cell::new(0);
        let mut misses = Misses::default();
        let mut look = |program: &str, now: Instant| {
            let current = path.borrow().clone();
            let candidates = || {
                reads.set(reads.get() + 1);
                installed.borrow().iter().map(|(dir, _)| dir.clone()).collect()
            };
            let is_dir = |dir: &Path| installed.borrow().iter().any(|(installed, _)| installed == dir);
            let find = |entries: &[PathBuf]| {
                entries.iter().find(|dir| installed.borrow().iter().any(|(at, name)| at == *dir && *name == program)).cloned()
            };
            misses.look(program, now, &current, candidates, is_dir, |wide| *path.borrow_mut() = wide.to_vec(), find)
        };
        let start = Instant::now();
        let at = |seconds: u64| start + Duration::from_secs(seconds);

        assert_eq!(look("codex", at(0)), None);
        installed.borrow_mut().push((PathBuf::from("/claude"), "claude"));
        assert_eq!(look("claude", at(1)), Some(PathBuf::from("/claude")), "codex's miss does not hold claude back");
        installed.borrow_mut().push((PathBuf::from("/codex"), "codex"));
        assert_eq!(look("codex", at(2)), None, "codex's own miss holds it back");
        assert_eq!(reads.get(), 2);
        assert_eq!(look("codex", at(THROTTLE.as_secs())), Some(PathBuf::from("/codex")), "found once its throttle passes");
        assert_eq!(*path.borrow(), ["/bin", "/claude", "/codex"].map(PathBuf::from), "the PATH gains each new folder");
        assert_eq!(look("codex", at(THROTTLE.as_secs())), Some(PathBuf::from("/codex")), "a hit is not held back");
    }
}
