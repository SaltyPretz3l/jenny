//! Row 224 Track B: workspace member patterns (npm `workspaces`, `pnpm-workspace.yaml`,
//! cargo `members`) turned into package folders. A pattern is a literal folder or one
//! trailing `/*`; anything else is listed as skipped, never guessed.

use std::collections::HashSet;

use crate::paths::Spot;

use super::{Scan, MAX_DEPTH};

/// Folders that are never packages when a pattern ends in `/*`.
const IGNORED_DIRS: &[&str] = &["node_modules", "target"];

/// The package folders `patterns` name, root-relative with `/`, in order and without
/// repeats, at most `room` of them. Problems become `skipped` entries for `source` under
/// `origin` (the file the patterns came from); a folder's own file is `<dir>/<manifest>`.
pub(super) fn expand(
    scan: &mut Scan,
    source: &'static str,
    origin: &str,
    manifest: &str,
    patterns: &[String],
    room: usize,
) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    // Once full, later patterns are still checked for their form but never touch the disk.
    let mut full = false;
    for pattern in patterns {
        let text = pattern
            .trim()
            .trim_start_matches("./")
            .trim_end_matches('/');
        if text.is_empty() {
            continue;
        }
        let (base, glob) = match text.strip_suffix("/*") {
            Some(base) => (base, true),
            None => (text, false),
        };
        let wild = |part: &str| part.contains(['*', '?', '[', ']', '{', '}', '!', '\\']);
        if wild(base) || (!glob && wild(text)) {
            scan.skip(source, origin, "unsupported_glob", Some(pattern));
            continue;
        }
        let parts: Vec<&str> = base.split('/').collect();
        let climbs =
            base.starts_with('/') || parts.iter().any(|part| *part == ".." || part.contains(':'));
        if climbs {
            scan.skip(source, origin, "outside_root", Some(pattern));
            continue;
        }
        if parts.iter().any(|part| part.is_empty() || *part == ".") {
            scan.skip(source, origin, "unsupported_glob", Some(pattern));
            continue;
        }
        let depth = parts.len() + usize::from(glob);
        if depth > MAX_DEPTH {
            scan.skip(source, origin, "too_deep", Some(pattern));
            continue;
        }
        if full || scan.spent() {
            continue;
        }
        let candidates: Vec<String> = if glob {
            match scan.spot(base) {
                Spot::Dir => scan
                    .list(base)
                    .into_iter()
                    .filter(|name| !name.starts_with('.') && !IGNORED_DIRS.contains(&name.as_str()))
                    .map(|name| format!("{base}/{name}"))
                    .collect(),
                Spot::Outside => {
                    scan.skip(source, origin, "outside_root", Some(pattern));
                    continue;
                }
                _ => continue,
            }
        } else {
            vec![base.to_owned()]
        };
        for dir in candidates {
            match scan.spot(&dir) {
                Spot::Dir => {}
                Spot::Outside => {
                    scan.skip(source, &format!("{dir}/{manifest}"), "outside_root", None);
                    continue;
                }
                _ => continue,
            }
            if !seen.insert(dir.clone()) {
                continue;
            }
            if found.len() >= room {
                scan.skip(source, origin, "package_limit", None);
                full = true;
                break;
            }
            found.push(dir);
        }
    }
    found
}
