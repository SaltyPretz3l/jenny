//! Row 224 Track B: what `.vscode/tasks.json` and `.vscode/launch.json` share: the
//! variable rules, the working directory, environment tables and argument lists.
//!
//! Only `${workspaceFolder}`, `${file}`, `${fileBasenameNoExtension}` and `${env:NAME}`
//! are understood. They stay in the returned text as written (the client expands the
//! first three; `${env:NAME}` is replaced only when a process starts, so a view or a log
//! never shows a value). Any other variable makes the entry unsupported.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::paths::Spot;

use super::Scan;

/// Environment variables in one table, and the longest accepted name.
const MAX_ENV_ENTRIES: usize = 64;
const MAX_ENV_NAME: usize = 128;

pub(super) fn env_name_ok(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= MAX_ENV_NAME
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Whether every `${...}` in the text is one of the supported variables.
pub(super) fn vars_ok(text: &str) -> bool {
    let mut rest = text;
    while let Some(at) = rest.find("${") {
        let after = &rest[at + 2..];
        let Some(end) = after.find('}') else {
            return false;
        };
        let token = &after[..end];
        let known = matches!(
            token,
            "workspaceFolder" | "file" | "fileBasenameNoExtension"
        ) || token.strip_prefix("env:").is_some_and(env_name_ok);
        if !known {
            return false;
        }
        rest = &after[end + 1..];
    }
    true
}

fn is_absolute(text: &str) -> bool {
    let bytes = text.as_bytes();
    text.starts_with(['/', '\\'])
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// `path` (with `/` separators) below `root`, as the part after the root, or nothing when
/// it is not below it. A Windows drive path compares without regard to case.
fn below_root(path: &str, root: &str) -> Option<String> {
    let windows = root.as_bytes().get(1) == Some(&b':');
    let (p, r) = if windows {
        (path.to_ascii_lowercase(), root.to_ascii_lowercase())
    } else {
        (path.to_owned(), root.to_owned())
    };
    if p == r {
        return Some(String::new());
    }
    p.starts_with(&format!("{r}/"))
        .then(|| path[r.len() + 1..].to_owned())
}

/// A task or launch `cwd` as a root-relative path with `/`, or the reason it is refused:
/// `unsupported_variable` for anything but a leading `${workspaceFolder}`, `outside_root`
/// for a path that leaves the root (written out, or by a link in it).
pub(super) fn resolve_cwd(scan: &Scan, raw: &str) -> Result<String, &'static str> {
    let raw = raw.trim();
    let rest = if raw.contains("${") {
        let after = raw
            .strip_prefix("${workspaceFolder}")
            .ok_or("unsupported_variable")?;
        if after.contains("${") || !(after.is_empty() || after.starts_with(['/', '\\'])) {
            return Err("unsupported_variable");
        }
        after.to_owned()
    } else if is_absolute(raw) {
        let written = raw.replace('\\', "/");
        let forms = scan.root_forms();
        forms
            .iter()
            .find_map(|root| below_root(&written, root))
            .ok_or("outside_root")?
    } else {
        raw.to_owned()
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop().ok_or("outside_root")?;
            }
            other => parts.push(other),
        }
    }
    let joined = if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    };
    if scan.spot(&joined) == Spot::Outside {
        return Err("outside_root");
    }
    // Past the probe budget the folder was not checked, so it is not offered.
    if scan.spent() {
        return Err("scan_limit");
    }
    Ok(joined)
}

/// `options.env` / `env`: text values under valid names, at most 64 of them.
pub(super) fn env_table(value: &Value) -> Result<BTreeMap<String, String>, &'static str> {
    let table = value.as_object().ok_or("invalid_env")?;
    if table.len() > MAX_ENV_ENTRIES {
        return Err("invalid_env");
    }
    let mut env = BTreeMap::new();
    for (name, value) in table {
        let text = value
            .as_str()
            .filter(|_| env_name_ok(name))
            .ok_or("invalid_env")?;
        if !vars_ok(text) {
            return Err("unsupported_variable");
        }
        env.insert(name.clone(), text.to_owned());
    }
    Ok(env)
}

/// An `args` array: each item as text, and whether every item was plain text (the other
/// form is `{ value, quoting }`). A missing `args` is an empty list.
pub(super) fn args_list(value: Option<&Value>) -> Result<(Vec<String>, bool), &'static str> {
    let Some(value) = value else {
        return Ok((Vec::new(), true));
    };
    let items = value.as_array().ok_or("unsupported_form")?;
    let mut args = Vec::new();
    let mut plain = true;
    for item in items {
        let text = match item {
            Value::String(text) => text,
            Value::Object(object) => {
                plain = false;
                object
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or("unsupported_form")?
            }
            _ => return Err("unsupported_form"),
        };
        if !vars_ok(text) {
            return Err("unsupported_variable");
        }
        args.push(text.to_owned());
    }
    Ok((args, plain))
}

/// The problem matcher Jenny ships, if the task names one (a string, or the first known
/// string of an array).
pub(super) fn problem_matcher(value: Option<&Value>) -> Option<&'static str> {
    let known = |text: &str| match text {
        "$gcc" => Some("gcc"),
        "$msCompile" => Some("msCompile"),
        "$rustc" => Some("rustc"),
        "$tsc" => Some("tsc"),
        "$eslint-stylish" => Some("eslint-stylish"),
        _ => None,
    };
    match value? {
        Value::String(text) => known(text),
        Value::Array(items) => items.iter().filter_map(Value::as_str).find_map(known),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_supported_variables_pass() {
        for ok in [
            "a",
            "${workspaceFolder}/x",
            "${file} ${fileBasenameNoExtension}",
            "${env:A_1}",
            "$x {y}",
        ] {
            assert!(vars_ok(ok), "{ok}");
        }
        for bad in [
            "${config:a}",
            "${input:a}",
            "${command:a}",
            "${env:}",
            "${env:1a}",
            "${nope}",
            "${file",
            "${env:${x}}",
        ] {
            assert!(!vars_ok(bad), "{bad}");
        }
    }

    #[test]
    fn a_written_out_root_reads_back_as_relative() {
        assert_eq!(
            below_root("C:/Work/App/src", "c:/work/app").as_deref(),
            Some("src")
        );
        assert_eq!(below_root("/w/app", "/w/app").as_deref(), Some(""));
        assert_eq!(below_root("/w/app2", "/w/app"), None);
        assert_eq!(below_root("/W/app/x", "/w/app"), None);
    }
}
