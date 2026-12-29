//! Which relative paths and symlinks may come from a machine nobody trusts.
//!
//! The same rules run on both sides: the sending side leaves a refused path out (and says so), so an honest
//! sender is never refused by the receiving side, which checks everything again.

/// The longest path accepted, in bytes.
pub const MAX_PATH_BYTES: usize = 1024;
/// The deepest path accepted, in components.
pub const MAX_PATH_DEPTH: usize = 64;

/// Whether `path` (relative, `/`-separated) can be written below a folder on any of the systems Kybern runs on
/// without leaving it, reaching git's own files or naming something else there.
pub fn is_safe_relative(path: &str) -> bool {
    if path.is_empty() || path.len() > MAX_PATH_BYTES {
        return false;
    }
    let mut depth = 0;
    path.split('/').all(|part| {
        depth += 1;
        depth <= MAX_PATH_DEPTH && is_safe_component(part)
    })
}

fn is_safe_component(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 255
        && part != "."
        && part != ".."
        // A replacement character means the name was not UTF-8, so it no longer names the file it came from.
        && !part.chars().any(|c| c.is_control() || matches!(c, '\\' | ':' | '\u{fffd}'))
        // Windows drops these, so `.git.` would open `.git`.
        && !part.ends_with(['.', ' '])
        && !is_git_dir(part)
        && !is_windows_device(part)
}

/// `.git` under any of the spellings a file system folds into it (git's CVE-2014-9390 list).
pub fn is_git_dir(part: &str) -> bool {
    let folded = folded(part);
    folded == ".git" || folded == "git~1"
}

/// The name that the file systems which fold names would find a file by: without case, without the characters HFS+ leaves
/// out and without what Windows drops at the end. Two different names can have the same one.
pub fn folded(part: &str) -> String {
    let name: String = part.chars().filter(|c| !ignored_by_hfs(*c)).flat_map(char::to_uppercase).flat_map(char::to_lowercase).collect();
    name.trim_end_matches(['.', ' ']).to_string()
}

/// Code points HFS+ leaves out when it compares names.
fn ignored_by_hfs(c: char) -> bool {
    matches!(c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}')
}

fn is_windows_device(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or(part).trim_end().to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

/// Whether a symlink at `path` pointing at `target` stays inside the folder `path` is relative to.
///
/// `..` is only accepted at the start of the target: after another component it is resolved through whatever that
/// component links to, so a target that looks inside could still lead out.
pub fn link_stays_inside(path: &str, target: &str) -> bool {
    if target.is_empty() || target.len() > MAX_PATH_BYTES || target.starts_with('/') {
        return false;
    }
    let mut parts = target.trim_end_matches('/').split('/').peekable();
    let mut ups = 0;
    while let Some(part) = parts.peek() {
        match *part {
            "." => {}
            ".." => ups += 1,
            _ => break,
        }
        parts.next();
    }
    // The link's own folder is `depth - 1` levels below the root.
    ups < path.split('/').count() && parts.all(is_safe_component)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_paths_below_the_folder_are_safe() {
        for good in ["a", "src/main.rs", ".github/workflows/ci.yml", ".gitignore", "a/.gitkeep", "ünï/cødé", "com10/x", "..a/b"] {
            assert!(is_safe_relative(good), "{good}");
        }
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../../x",
            "a//b",
            "./a",
            "a/",
            ".git/hooks/pre-push",
            "sub/.GIT/config",
            ".git./config",
            ".git /config",
            "GIT~1/config",
            ".g\u{200c}it/config",
            "a\\..\\b",
            "C:/x",
            "a:stream",
            "a\0b",
            "a\nb",
            "aux.txt",
            "bad\u{fffd}name",
        ] {
            assert!(!is_safe_relative(bad), "{bad:?}");
        }
        assert!(!is_safe_relative(&"a/".repeat(100)));
        assert!(!is_safe_relative(&"a".repeat(2000)));
    }

    #[test]
    fn links_may_not_lead_out_or_into_git() {
        for (path, target) in [("a", "b"), ("a/b", "../c"), ("a/b/c", "../../d/e"), ("a", "."), ("a/b", "./c"), ("a/b", "..")] {
            assert!(link_stays_inside(path, target), "{path} -> {target}");
        }
        for (path, target) in [
            ("a", "/etc/passwd"),
            ("a", ".."),
            ("a", "../x"),
            ("a/b", "../../x"),
            // `deep/l` may itself be a link to the root, so `deep/l/..` may lead out.
            ("a", "deep/l/.."),
            ("a", ".git/config"),
            ("a/b", "../.git/hooks"),
            ("a", "C:\\x"),
            ("a", ""),
        ] {
            assert!(!link_stays_inside(path, target), "{path} -> {target}");
        }
    }
}
