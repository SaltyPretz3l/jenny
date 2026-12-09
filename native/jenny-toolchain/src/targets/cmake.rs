//! Row 224 Track B: configure, build and test presets from `CMakePresets.json` and
//! `CMakeUserPresets.json`. The files are read as plain JSON; CMake itself is never run.
//!
//! A configure preset also carries its build folder when the preset files name it with
//! nothing but the macros that can be resolved here; the CMake File API reader
//! (`cmake_file_api`) looks for a reply there.

use std::path::Path;

use serde_json::Value;

use super::{Kind, Run, Scan, Target, MAX_PATH_BYTES};

const SOURCE: &str = "cmake-presets";
const FILES: [&str; 2] = ["CMakePresets.json", "CMakeUserPresets.json"];
/// How many `inherits` steps a build folder is looked for through.
const MAX_INHERIT_DEPTH: usize = 8;

/// (key, kind, argv before the preset name)
const GROUPS: [(&str, Kind, &[&str]); 3] = [
    ("configurePresets", Kind::Configure, &["cmake", "--preset"]),
    (
        "buildPresets",
        Kind::Build,
        &["cmake", "--build", "--preset"],
    ),
    ("testPresets", Kind::Test, &["ctest", "--preset"]),
];

/// Adds the preset targets and returns the build folders the listed configure presets
/// name, in the order they were found.
pub(super) fn discover(scan: &mut Scan) -> Vec<String> {
    let docs: Vec<Option<Value>> = FILES
        .iter()
        .map(|file| scan.read_json(SOURCE, file))
        .collect();
    // Every configure preset of both files, hidden ones included: `inherits` may name any.
    let configure: Vec<&Value> = docs
        .iter()
        .flatten()
        .filter_map(|doc| doc.get("configurePresets").and_then(Value::as_array))
        .flatten()
        .collect();
    let root_name = scan
        .root_real
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut build_dirs = Vec::new();
    for (file, doc) in FILES.iter().zip(&docs) {
        let Some(doc) = doc else {
            continue;
        };
        scan.ok(SOURCE, file);
        for (key, kind, head) in GROUPS {
            let Some(presets) = doc.get(key).and_then(Value::as_array) else {
                continue;
            };
            for preset in presets {
                let hidden = preset
                    .get("hidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let Some(name) = preset.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if hidden {
                    continue;
                }
                let mut argv: Vec<String> = head.iter().map(|part| (*part).to_owned()).collect();
                argv.push(name.to_owned());
                let mut target = Target::new(SOURCE, file, name, kind, Run::Argv(argv), ".");
                target.kind_in_id = true;
                if kind == Kind::Configure {
                    target.cmake_build_dir = binary_dir(&configure, preset, name, &root_name);
                    build_dirs.extend(target.cmake_build_dir.clone());
                }
                scan.add(target);
            }
        }
    }
    build_dirs
}

/// The root-relative build folder of a configure preset: its own `binaryDir` or the first
/// one found through `inherits`, with the macros resolved. `None` when there is none or
/// it cannot be known without running CMake.
fn binary_dir<'a>(
    all: &[&'a Value],
    preset: &'a Value,
    name: &str,
    root_name: &str,
) -> Option<String> {
    let mut seen: Vec<&str> = Vec::new();
    let raw = find_binary_dir(all, preset, &mut seen, 0)?;
    clean_build_dir(&expand_macros(raw, name, root_name)?)
}

/// The raw `binaryDir` text of `preset` or of the first ancestor that has one, depth first
/// in the order `inherits` lists them. Each ancestor is visited once, so a cycle ends.
fn find_binary_dir<'a>(
    all: &[&'a Value],
    preset: &'a Value,
    seen: &mut Vec<&'a str>,
    depth: usize,
) -> Option<&'a str> {
    if let Some(own) = preset.get("binaryDir").and_then(Value::as_str) {
        return Some(own);
    }
    if depth >= MAX_INHERIT_DEPTH {
        return None;
    }
    let parents: Vec<&str> = match preset.get("inherits") {
        Some(Value::String(one)) => vec![one.as_str()],
        Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    for parent in parents {
        if seen.contains(&parent) {
            continue;
        }
        seen.push(parent);
        let found = all
            .iter()
            .find(|candidate| candidate.get("name").and_then(Value::as_str) == Some(parent));
        if let Some(found) = found {
            if let Some(dir) = find_binary_dir(all, found, seen, depth + 1) {
                return Some(dir);
            }
        }
    }
    None
}

/// Resolves `${sourceDir}`, `${sourceDirName}`, `${presetName}` and `${dollar}`. Any other
/// macro, or any `$env{}`, `$penv{}` or `$vendor{}`, makes the folder unknown.
fn expand_macros(raw: &str, preset_name: &str, root_name: &str) -> Option<String> {
    let mut out = String::new();
    let mut rest = raw;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        if let Some(body) = tail.strip_prefix("${") {
            let end = body.find('}')?;
            match &body[..end] {
                "sourceDir" => out.push('.'),
                "sourceDirName" if !root_name.is_empty() => out.push_str(root_name),
                "presetName" => out.push_str(preset_name),
                "dollar" => out.push('$'),
                _ => return None,
            }
            rest = &body[end + 1..];
        } else if has_other_macro(tail) {
            return None;
        } else {
            out.push('$');
            rest = &tail[1..];
        }
    }
    out.push_str(rest);
    // A `${dollar}` next to text must not build a macro the owner did not write.
    (!out.contains("${") && !has_other_macro(&out)).then_some(out)
}

/// Whether the text holds (or, for a tail, starts with) `$env{`, `$penv{` or `$vendor{`.
fn has_other_macro(text: &str) -> bool {
    ["$env{", "$penv{", "$vendor{"]
        .iter()
        .any(|prefix| text.contains(prefix))
}

/// A build folder as a root-relative path with `/` separators and no `.` or empty part, or
/// `None` when it is empty, absolute, climbs out with `..`, is too long or could be read as
/// an option or a drive by whatever receives it. Shared with `cmake.query`.
pub(super) fn clean_build_dir(path: &str) -> Option<String> {
    let bad_char = |c: char| c.is_control() || matches!(c, '\\' | ':' | '|');
    if path.starts_with('/') || path.chars().any(bad_char) || Path::new(path).is_absolute() {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            _ => parts.push(part),
        }
    }
    if parts.first()?.starts_with('-') {
        return None;
    }
    let joined = parts.join("/");
    (joined.len() <= MAX_PATH_BYTES).then_some(joined)
}
