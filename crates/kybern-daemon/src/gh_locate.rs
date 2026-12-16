//! Finding a `gh` installed after the daemon started (Windows).
//!
//! The daemon reads the registry Path once at startup (`widen_path`), and it outlives desktop
//! windows, so a `winget install GitHub.cli` made later stays invisible to it: every `gh` call
//! fails with "program not found" until a restart. When a spawn of the bare `gh` reports
//! NotFound, `refresh` reads the registry Path again, adds the folders the GitHub CLI installers
//! use, and widens the process PATH when that finds `gh.exe`. Terminals the daemon opens later
//! inherit the wider PATH too. The look-up is the one agent CLIs use (`windows_path::look_again`),
//! throttled the same way; macOS and Linux never do any of this.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The folders the GitHub CLI's MSI (machine and per-user), winget and Scoop put `gh.exe` in.
pub(crate) fn install_dirs(lookup: impl Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let var = |name: &str| lookup(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    let mut dirs = Vec::new();
    dirs.extend(var("ProgramFiles").map(|programs| programs.join("GitHub CLI")));
    dirs.extend(var("ProgramFiles(x86)").map(|programs| programs.join("GitHub CLI")));
    if let Some(local) = var("LOCALAPPDATA") {
        dirs.push(local.join("Programs").join("GitHub CLI"));
        dirs.push(local.join("Microsoft").join("WinGet").join("Links"));
    }
    if let Some(scoop) = var("SCOOP").or_else(|| var("USERPROFILE").map(|home| home.join("scoop"))) {
        dirs.push(scoop.join("shims"));
    }
    dirs
}

/// The first `<dir>\gh.exe` that `exists`.
pub(crate) fn find_gh(dirs: &[PathBuf], exists: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    dirs.iter().map(|dir| dir.join("gh.exe")).find(|path| exists(path))
}

/// Whether `program` is the bare `gh` this module looks for (not a path a test or setting names).
fn is_bare_gh(program: &str) -> bool {
    program.eq_ignore_ascii_case("gh") || program.eq_ignore_ascii_case("gh.exe")
}

/// After a spawn of `program` reported NotFound: widen the process PATH from the registry and the
/// GitHub CLI's install folders (`windows_path::look_again`), and say whether `gh.exe` is on it now,
/// so the caller retries once. Always `false` off Windows and for any program but the bare `gh`.
pub(crate) fn refresh(program: &str) -> bool {
    if !cfg!(windows) || !is_bare_gh(program) {
        return false;
    }
    let install_dirs = install_dirs(|name| std::env::var_os(name));
    kybern_drivers::windows_path::look_again("gh", &install_dirs, |entries| find_gh(entries, Path::is_file)).is_some()
}
