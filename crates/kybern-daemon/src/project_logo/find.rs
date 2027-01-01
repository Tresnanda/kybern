//! Looks through a project's own files for its logo: files named like one in the places projects keep them, and the
//! icons its pages name in `<head>` or in a route's `links`/`metadata`. Best first, a handful, none twice.
//!
//! The files belong to a repository, so nothing in them is trusted. The walk skips dependency, build and hidden
//! folders and never follows a linked folder; a linked file counts only when it ends up inside the same checkout.
//! Folders, files, bytes and time are all bounded, and what was found until then is what is shown.

use std::collections::{BTreeSet, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use super::MAX_BYTES;
use super::derive::{Derived, derive, looks_same};

/// Logos shown at most.
const SHOWN: usize = 8;
/// Pictures opened at most for them.
const OPENED: usize = 48;
const MAX_DEPTH: usize = 6;
const MAX_FOLDERS: usize = 4_000;
const MAX_ENTRIES: usize = 60_000;
/// Pages read for the icons they name, and how much of each.
const MAX_PAGES: usize = 16;
const PAGE_BYTES: u64 = 128 * 1024;
/// Time for walking the folders, and for everything.
const WALK_TIME: Duration = Duration::from_millis(1_500);
const TOTAL_TIME: Duration = Duration::from_secs(4);
/// Wider than this is lettering nobody can read at the size of a folder icon.
const WIDEST: f32 = 2.2;

/// Folders that hold other people's code or something built from this one's.
const SKIPPED: &[&str] = &[
    "node_modules",
    "bower_components",
    "vendor",
    "vendors",
    "third_party",
    "third-party",
    "pods",
    "carthage",
    "site-packages",
    "venv",
    "env",
    "virtualenv",
    "deps",
    "dist",
    "build",
    "out",
    "output",
    "target",
    "bin",
    "obj",
    "release",
    "debug",
    "coverage",
    "deriveddata",
    "__pycache__",
    "tmp",
    "temp",
    "cache",
    "logs",
    "worktrees",
];
/// Folders whose pictures are about something else than this project.
const ASIDE: &[&str] = &[
    "test",
    "tests",
    "__tests__",
    "fixtures",
    "fixture",
    "mocks",
    "__mocks__",
    "examples",
    "example",
    "samples",
    "sample",
    "demo",
    "demos",
    "templates",
    "template",
    "storybook",
    "stories",
    "docs",
    "providers",
    "partners",
    "sponsors",
    "integrations",
    "customers",
    "logos",
    "vendors",
    "flags",
    "emoji",
    "social",
    "archive",
];
const PICTURES: &[(&str, u32)] = &[("svg", 0), ("png", 1), ("webp", 2), ("ico", 4), ("jpg", 5), ("jpeg", 5)];
/// What a logo's file is called, best first.
const NAMES: &[(&str, u32)] = &[
    ("logomark", 0),
    ("logo", 1),
    ("icon", 1),
    ("appicon", 1),
    ("favicon", 2),
    ("mark", 3),
    ("brandmark", 0),
    ("symbol", 4),
    ("brand", 4),
    ("logotype", 8),
    ("wordmark", 10),
];
/// Words that may stand beside those without making it something else's: `icon-home` is not a logo, `icon-dark` is.
const WORDS: &[&str] = &[
    "app",
    "apple",
    "touch",
    "dark",
    "light",
    "white",
    "black",
    "color",
    "colour",
    "mono",
    "square",
    "round",
    "rounded",
    "circle",
    "small",
    "large",
    "big",
    "full",
    "transparent",
    "foreground",
    "maskable",
    "adaptive",
    "android",
    "chrome",
    "ios",
    "mac",
    "macos",
    "web",
    "site",
    "main",
    "primary",
    "new",
    "default",
    "final",
    "master",
    "only",
    "the",
    "launcher",
    "ic",
    "theme",
    "universal",
    "marketing",
    "safari",
    "pinned",
    "tab",
    "64x64",
];
/// Pages that name their icon.
const PAGES: &[&str] = &[
    "index.html",
    "app.html",
    "layout.tsx",
    "layout.jsx",
    "layout.js",
    "__root.tsx",
    "root.tsx",
    "root.jsx",
    "_document.tsx",
    "document.tsx",
];

/// One checkout to look in: the project's folder, or a member of a group.
#[derive(Debug, Clone)]
pub struct Root {
    /// What its paths start with, for a member of a group.
    pub label: String,
    pub dir: PathBuf,
    /// Look only at the folder's own files: the members are roots themselves.
    pub shallow: bool,
}

pub struct Found {
    /// From the project's folder, with `/` between the parts.
    pub path: String,
    pub derived: Derived,
}

struct Candidate {
    score: u32,
    label: String,
    /// The file, known to be inside its root.
    file: PathBuf,
}

/// The logos in `roots`, best first. Blocking.
pub fn find(roots: &[Root], project: &str) -> Vec<Found> {
    let started = Instant::now();
    let mut candidates = Vec::new();
    let mut budget = Budget { folders: MAX_FOLDERS, entries: MAX_ENTRIES, until: started + WALK_TIME };
    for root in roots {
        // Links in the path to the project itself are the person's own choice; from here on they are the project's.
        let Ok(dir) = root.dir.canonicalize() else { continue };
        walk(root, &dir, project, &mut budget, &mut candidates);
    }
    candidates.sort_by(|a, b| (a.score, a.label.len(), &a.label).cmp(&(b.score, b.label.len(), &b.label)));
    let mut seen = BTreeSet::new();
    candidates.retain(|candidate| seen.insert(candidate.file.clone()));

    let mut found: Vec<Found> = Vec::new();
    let mut wide = Vec::new();
    for candidate in candidates.into_iter().take(OPENED) {
        if found.len() == SHOWN || started.elapsed() > TOTAL_TIME {
            break;
        }
        let Some(derived) = read(&candidate.file, MAX_BYTES + 1).and_then(|bytes| derive(&bytes)) else { continue };
        if found.iter().any(|other| looks_same(&other.derived, &derived)) {
            continue;
        }
        let list = if derived.aspect > WIDEST { &mut wide } else { &mut found };
        list.push(Found { path: candidate.label, derived });
    }
    // Lettering is better than nothing.
    if found.is_empty() {
        for logo in wide {
            if found.len() < SHOWN && !found.iter().any(|other| looks_same(&other.derived, &logo.derived)) {
                found.push(logo);
            }
        }
    }
    found
}

struct Budget {
    folders: usize,
    entries: usize,
    until: Instant,
}

fn walk(root: &Root, dir: &Path, project: &str, budget: &mut Budget, out: &mut Vec<Candidate>) {
    let label = |relative: &Path| {
        let parts = relative.components().map(|part| part.as_os_str().to_string_lossy());
        Some(root.label.as_str()).filter(|l| !l.is_empty()).map(Into::into).into_iter().chain(parts).collect::<Vec<_>>().join("/")
    };
    let own: Vec<String> = words(project).into_iter().chain(words(&root.label)).filter(|word| word.len() > 1).collect();
    let mut pages = Vec::new();
    let mut queue = VecDeque::from([(PathBuf::new(), 0usize)]);
    while let Some((folder, depth)) = queue.pop_front() {
        if budget.folders == 0 || Instant::now() > budget.until {
            break;
        }
        budget.folders -= 1;
        let Ok(entries) = std::fs::read_dir(dir.join(&folder)) else { continue };
        let mut inner = Vec::new();
        for entry in entries.flatten() {
            if budget.entries == 0 {
                break;
            }
            budget.entries -= 1;
            let Ok(kind) = entry.file_type() else { continue };
            let Ok(name) = entry.file_name().into_string() else { continue };
            let lower = name.to_ascii_lowercase();
            if kind.is_dir() {
                if !root.shallow && depth < MAX_DEPTH && (!name.starts_with('.') || name == ".idea") && !SKIPPED.contains(&lower.as_str()) {
                    inner.push(folder.join(&name));
                }
                continue;
            }
            let relative = folder.join(&name);
            if PAGES.contains(&lower.as_str()) {
                pages.push(relative);
            } else if let Some(named) = name_score(&lower, &name, &own)
                && let Some(file) = inside(dir, &dir.join(&relative))
            {
                out.push(Candidate { score: named + place_score(&relative), label: label(&relative), file });
            }
        }
        // The same order on every file system.
        inner.sort();
        queue.extend(inner.into_iter().map(|folder| (folder, depth + 1)));
    }
    for page in pages.into_iter().take(MAX_PAGES) {
        let Some(source) = inside(dir, &dir.join(&page)).and_then(|file| read(&file, PAGE_BYTES)) else { continue };
        for href in named_icons(&String::from_utf8_lossy(&source)) {
            if let Some(file) = resolve(dir, &page, &href)
                && let Ok(relative) = file.strip_prefix(dir)
            {
                // What a page declares comes before anything merely named like a logo in the same kind of place.
                let ext = extension(&href).map_or(5, |(_, ext)| ext);
                out.push(Candidate { score: ext + place_score(relative), label: label(relative), file: file.clone() });
            }
        }
    }
}

/// The real file behind `path`, when it is an ordinary file inside `root`.
fn inside(root: &Path, path: &Path) -> Option<PathBuf> {
    let real = path.canonicalize().ok()?;
    // Never a pipe or a device: opening one could wait forever.
    (real.starts_with(root) && std::fs::symlink_metadata(&real).ok()?.is_file()).then_some(real)
}

/// The first `max` bytes of a file.
fn read(path: &Path, max: u64) -> Option<Vec<u8>> {
    let file = File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(max).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

fn extension(name: &str) -> Option<(&str, u32)> {
    let (stem, ext) = name.rsplit_once('.')?;
    let ext = ext.to_ascii_lowercase();
    PICTURES.iter().find(|(known, _)| *known == ext).map(|(_, score)| (stem, *score))
}

/// `AppIcon-dark@2x` as `app icon dark 2x`.
fn words(name: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut lower = false;
    for c in name.chars() {
        if !c.is_alphanumeric() {
            out.push(String::new());
        } else {
            if c.is_uppercase() && lower {
                out.push(String::new());
            }
            out.last_mut().expect("never empty").extend(c.to_lowercase());
        }
        lower = c.is_lowercase();
    }
    out.retain(|word| !word.is_empty());
    out
}

/// How well a file's name says "logo", or `None` when it doesn't.
fn name_score(lower: &str, name: &str, own: &[String]) -> Option<u32> {
    let (_, ext) = extension(lower)?;
    let words = words(&name[..name.rfind('.')?]);
    let best = words.iter().filter_map(|word| NAMES.iter().find(|(known, _)| known == word)).map(|(_, score)| *score).min();
    let size = |word: &str| word.trim_end_matches('x').split('x').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()));
    let others = words.iter().filter(|word| !NAMES.iter().any(|(known, _)| known == word));
    let mut extra = 0;
    let mut named = false;
    for word in others {
        if own.contains(word) {
            named = true;
        } else if WORDS.contains(&word.as_str()) || size(word) {
            extra += 1;
        } else {
            return None;
        }
    }
    // `kybern.svg` in kybern's own files is a logo too.
    let best = best.or((named && extra == 0).then_some(4))?;
    Some(best + ext + extra)
}

/// Farther down and in places about something else comes later.
fn place_score(relative: &Path) -> u32 {
    let folders: Vec<String> = relative
        .parent()
        .into_iter()
        .flat_map(Path::components)
        .map(|part| part.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    let aside = folders.iter().filter(|folder| ASIDE.contains(&folder.as_str())).count() as u32;
    folders.len() as u32 * 2 + aside * 12
}

/// The pictures a page names as its icon: `<link rel="icon">`, or in script `rel: "icon", href: "…"` and
/// `icons: { icon: "…" }`, which all put the word shortly before the quoted path.
fn named_icons(source: &str) -> Vec<String> {
    const NEAR: usize = 160;
    let mut out: Vec<String> = crate::link_icon::icon_links(source).into_iter().map(|link| link.href).collect();
    let mut from = 0;
    while let Some(open) = source[from..].find(['"', '\'']).map(|at| from + at) {
        let quote = source.as_bytes()[open] as char;
        let Some(close) = source[open + 1..].find([quote, '\n']).map(|at| open + 1 + at) else { break };
        let value = &source[open + 1..close];
        from = close + 1;
        if source.as_bytes()[close] as char != quote || extension(value.split(['?', '#']).next().unwrap_or_default()).is_none() {
            continue;
        }
        let mut start = open.saturating_sub(NEAR);
        while !source.is_char_boundary(start) {
            start += 1;
        }
        // Within the same object or tag.
        let before = source[start..open].rsplit(['}', '>', ';']).next().unwrap_or_default().to_ascii_lowercase();
        if words(&before).iter().any(|word| word == "icon" || word == "icons") {
            out.push(value.to_string());
        }
    }
    out.truncate(12);
    out
}

/// The file a page's address means: from the served folders of the packages around the page, or beside it.
fn resolve(root: &Path, page: &Path, href: &str) -> Option<PathBuf> {
    let href = href.split(['?', '#']).next()?;
    if href.contains("://") || href.starts_with("//") || href.contains('\\') || extension(href).is_none() {
        return None;
    }
    let served = href.trim_start_matches("%PUBLIC_URL%").trim_start_matches("%sveltekit.assets%");
    let relative = Path::new(served.trim_start_matches('/'));
    if relative.components().any(|part| !matches!(part, Component::Normal(_) | Component::CurDir | Component::ParentDir)) {
        return None;
    }
    let beside = page.parent().unwrap_or(Path::new(""));
    if !served.starts_with('/')
        && let Some(file) = inside(root, &root.join(beside).join(relative))
    {
        return Some(file);
    }
    beside
        .ancestors()
        .flat_map(|folder| ["public", "static", ""].map(|served| folder.join(served)))
        .find_map(|folder| inside(root, &root.join(folder).join(relative)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::testutil::TempDir;

    fn put(root: &Path, path: &str, bytes: impl AsRef<[u8]>) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, bytes).unwrap();
    }

    /// A different drawing for each `seed`.
    fn svg(seed: u32) -> String {
        let (x, y) = (seed % 3 * 30, seed / 3 % 3 * 30);
        let color = ["#e5484d", "#2f7cf6", "#30a46c", "#ad5cff"][seed as usize % 4];
        format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0H100V6H0ZM0 94H100V100H0Z" fill="{color}"/><rect x="{x}" y="{y}" width="40" height="40" fill="{color}"/></svg>"#
        )
    }

    fn paths(roots: &[Root]) -> Vec<String> {
        find(roots, "kybern").into_iter().map(|found| found.path).collect()
    }

    fn root(dir: &Path) -> Vec<Root> {
        vec![Root { label: String::new(), dir: dir.to_path_buf(), shallow: false }]
    }

    #[test]
    fn logos_in_the_usual_places_come_best_first_and_once() {
        let dir = TempDir::new("logo-find");
        put(dir.path(), "assets/icon.svg", svg(0));
        // The same drawing again, as a favicon.
        put(dir.path(), "public/favicon.svg", svg(0));
        put(dir.path(), "assets/brand/logo-dark.svg", svg(1));
        put(dir.path(), "apps/web/public/kybern-logo.svg", svg(2));
        put(dir.path(), "docs/logo.svg", svg(4));
        for (at, other) in
            ["src/icons/icon-home.svg", "public/google-logo.svg", "node_modules/x/logo.svg", "dist/logo.svg", ".cache/logo.svg"]
                .iter()
                .enumerate()
        {
            put(dir.path(), other, svg(5 + at as u32 % 4));
        }
        assert_eq!(
            paths(&root(dir.path())),
            ["assets/icon.svg", "assets/brand/logo-dark.svg", "apps/web/public/kybern-logo.svg", "docs/logo.svg"]
        );
    }

    #[test]
    fn an_icon_a_page_names_is_found_whatever_it_is_called() {
        let dir = TempDir::new("logo-pages");
        put(
            dir.path(),
            "site/index.html",
            r#"<head><link rel="stylesheet" href="/a.css"><link rel="icon" href="/brand/flame.svg?v=2"></head>"#,
        );
        put(dir.path(), "site/public/brand/flame.svg", svg(0));
        put(
            dir.path(),
            "app/src/routes/__root.tsx",
            r#"links: [{ rel: "preload", href: "/hero.png" }, { rel: "icon", href: "/spark.svg" }]"#,
        );
        put(dir.path(), "app/public/spark.svg", svg(1));
        put(dir.path(), "app/public/hero.png", svg(2));
        put(dir.path(), "next/app/layout.tsx", r#"export const metadata = { icons: { icon: '/moon.svg' } }"#);
        put(dir.path(), "next/public/moon.svg", svg(4));
        assert_eq!(paths(&root(dir.path())), ["app/public/spark.svg", "next/public/moon.svg", "site/public/brand/flame.svg"]);
    }

    #[test]
    fn a_group_looks_in_its_members_and_names_them() {
        let dir = TempDir::new("logo-group");
        put(dir.path(), "web/public/logo.svg", svg(0));
        put(dir.path(), "other/logo.svg", svg(1));
        let member = |name: &str| Root { label: name.into(), dir: dir.path().join(name), shallow: false };
        let folder = Root { label: String::new(), dir: dir.path().to_path_buf(), shallow: true };
        assert_eq!(paths(&[folder, member("web"), member("api")]), ["web/public/logo.svg"]);
    }

    #[cfg(unix)]
    #[test]
    fn the_search_stays_in_the_project_and_never_waits_on_a_pipe() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new("logo-bounds");
        let (project, outside) = (dir.path().join("project"), dir.path().join("outside"));
        put(&outside, "logo.svg", svg(0));
        put(&outside, "brand/icon.svg", svg(1));
        put(&project, "assets/real.svg", svg(2));
        symlink(outside.join("logo.svg"), project.join("logo.svg")).unwrap();
        symlink(&outside, project.join("public")).unwrap();
        symlink(&project, project.join("loop")).unwrap();
        symlink("assets/real.svg", project.join("icon.svg")).unwrap();
        // Addresses that climb out, or name a file by its full path.
        let full = outside.join("logo.svg").display().to_string();
        put(
            &project,
            "index.html",
            format!(
                r#"<link rel="icon" href="../outside/logo.svg"><link rel="icon" href="{full}"><link rel="icon" href="/../../outside/logo.svg">"#
            ),
        );
        assert!(std::process::Command::new("mkfifo").arg(project.join("favicon.png")).status().unwrap().success());
        put(&project, "logo.png", vec![0u8; MAX_BYTES as usize + 1]);
        put(&project, "logo.webp", b"not a picture");
        assert_eq!(paths(&root(&project)), ["icon.svg"]);
    }
}
