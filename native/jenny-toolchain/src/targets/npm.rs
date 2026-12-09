//! Row 224 Track B: npm, pnpm and yarn scripts from the root `package.json` and its
//! workspace packages.

use serde_json::Value;

use crate::paths::Spot;

use super::members;
use super::{Kind, Read, Run, Scan, Target, MAX_PACKAGES};

const SOURCE: &str = "npm";
/// The most workspace patterns read from one file.
const MAX_PATTERNS: usize = 256;

pub(super) fn discover(scan: &mut Scan) {
    let runner = if scan.spot("pnpm-lock.yaml") == Spot::File {
        "pnpm"
    } else if scan.spot("yarn.lock") == Spot::File {
        "yarn"
    } else {
        "npm"
    };
    let mut dirs: Vec<String> = Vec::new();
    if let Some(doc) = scan.read_json(SOURCE, "package.json") {
        add_scripts(scan, runner, "package.json", ".", &doc);
        scan.ok(SOURCE, "package.json");
        let patterns = json_patterns(&doc);
        dirs = members::expand(
            scan,
            SOURCE,
            "package.json",
            "package.json",
            &patterns,
            MAX_PACKAGES,
        );
    }
    if let Read::Text(yaml) = scan.read_text(SOURCE, "pnpm-workspace.yaml") {
        scan.ok(SOURCE, "pnpm-workspace.yaml");
        let room = MAX_PACKAGES - dirs.len();
        let more = members::expand(
            scan,
            SOURCE,
            "pnpm-workspace.yaml",
            "package.json",
            &pnpm_patterns(&yaml),
            room,
        );
        for dir in more {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    for dir in dirs {
        let file = format!("{dir}/package.json");
        if let Some(doc) = scan.read_json(SOURCE, &file) {
            add_scripts(scan, runner, &file, &dir, &doc);
            scan.ok(SOURCE, &file);
        }
    }
}

/// `workspaces` as an array of patterns, or as `{ packages: [...] }`.
fn json_patterns(doc: &Value) -> Vec<String> {
    let list = match doc.get("workspaces") {
        Some(Value::Array(list)) => Some(list),
        Some(Value::Object(object)) => object.get("packages").and_then(Value::as_array),
        _ => None,
    };
    list.map(|list| {
        list.iter()
            .filter_map(Value::as_str)
            .take(MAX_PATTERNS)
            .map(str::to_owned)
            .collect()
    })
    .unwrap_or_default()
}

/// The `packages:` list of `pnpm-workspace.yaml`, read line by line: a block list or a
/// one-line `[a, b]` list. Nothing else in the file is looked at.
fn pnpm_patterns(yaml: &str) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut in_list = false;
    for line in yaml.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let top_level = !line.starts_with([' ', '\t']);
        if let Some(rest) = line.strip_prefix("packages:") {
            in_list = false;
            let rest = strip_comment(rest).trim();
            if let Some(flow) = rest.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
                patterns.extend(flow.split(',').map(unquote).filter(|item| !item.is_empty()));
            } else if rest.is_empty() {
                in_list = true;
            }
        } else if in_list && trimmed.starts_with('-') {
            let item = unquote(strip_comment(trimmed[1..].trim()));
            if !item.is_empty() {
                patterns.push(item);
            }
        } else if top_level {
            in_list = false;
        }
        if patterns.len() >= MAX_PATTERNS {
            break;
        }
    }
    patterns
}

fn strip_comment(text: &str) -> &str {
    match text.find(" #") {
        Some(at) => &text[..at],
        None => text,
    }
}

fn unquote(text: &str) -> String {
    let text = text.trim();
    for quote in ['\'', '"'] {
        if let Some(inner) = text.strip_prefix(quote).and_then(|t| t.strip_suffix(quote)) {
            return inner.to_owned();
        }
    }
    text.to_owned()
}

fn add_scripts(scan: &mut Scan, runner: &str, file: &str, dir: &str, doc: &Value) {
    let Some(scripts) = doc.get("scripts").and_then(Value::as_object) else {
        return;
    };
    for (name, body) in scripts {
        if !body.is_string() {
            scan.skip(SOURCE, file, "unsupported_form", Some(name));
            continue;
        }
        let argv = vec![runner.to_owned(), "run".to_owned(), name.clone()];
        scan.add(Target::new(
            SOURCE,
            file,
            name,
            script_kind(name),
            Run::Argv(argv),
            dir,
        ));
    }
}

fn script_kind(name: &str) -> Kind {
    let family = |stem: &str| {
        name == stem
            || name
                .strip_prefix(stem)
                .is_some_and(|rest| rest.starts_with(':'))
    };
    if family("test") {
        Kind::Test
    } else if ["build", "compile", "typecheck", "lint"]
        .into_iter()
        .any(family)
    {
        Kind::Build
    } else {
        Kind::Run
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_names_map_to_kinds() {
        assert_eq!(script_kind("test"), Kind::Test);
        assert_eq!(script_kind("test:unit"), Kind::Test);
        assert_eq!(script_kind("testing"), Kind::Run);
        assert_eq!(script_kind("build:prod"), Kind::Build);
        assert_eq!(script_kind("prebuild"), Kind::Run);
        assert_eq!(script_kind("lint"), Kind::Build);
        assert_eq!(script_kind("dev"), Kind::Run);
    }

    #[test]
    fn pnpm_lists_are_read_by_line() {
        let yaml = "packages:\n  # c\n  - 'a/*'\n  - \"b\" # why\n- c\nother:\n  - x\n";
        assert_eq!(pnpm_patterns(yaml), ["a/*", "b", "c"]);
        assert_eq!(pnpm_patterns("packages: ['a', \"b/*\"]\n"), ["a", "b/*"]);
        assert!(pnpm_patterns("name: x\n").is_empty());
    }
}
