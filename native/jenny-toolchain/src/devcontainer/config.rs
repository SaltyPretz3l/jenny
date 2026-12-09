//! `devcontainer.read`: finds the project's dev container configuration and summarises it.
//! Nothing runs. The file is held open and read through the handle, so what is hashed and
//! summarised is what was inside the project folder when it was opened.

use std::path::Path;

use serde_json::{json, Map, Value};

use super::params::CONFIG_PATHS;
use super::summary::{invalid, summarize};
use crate::dispatch::string_param;
use crate::paths::{hold_contained, MAX_FILE_BYTES};
use crate::protocol::Failure;
use crate::{jsonc, sha256};

/// What a configuration file's bytes are: a summary, or the reason they cannot be used.
fn describe(path: &str, bytes: &[u8]) -> Value {
    let sha = sha256::hex(bytes);
    let Ok(text) = std::str::from_utf8(bytes) else {
        return invalid(path, &sha, "not_text");
    };
    match jsonc::parse(text) {
        Ok(Value::Object(config)) => summarize(path, &sha, &config),
        _ => invalid(path, &sha, "not_an_object"),
    }
}

/// `devcontainer.read { root }`
pub fn read(params: &Map<String, Value>) -> Result<Value, Failure> {
    let root = string_param(params, "root")?;
    for path in CONFIG_PATHS {
        match hold_contained(root, path, MAX_FILE_BYTES) {
            Ok(held) => return Ok(describe(path, &held.bytes)),
            Err(failure) => match failure.code {
                "too_large" => return Ok(invalid(path, "", "too_large")),
                // Not there, a folder, or a link that leaves the project: the next place.
                "outside_root" | "not_a_file" => {}
                "not_found" => {
                    // A file that is there but could not be opened is reported, not skipped.
                    let there = std::fs::metadata(Path::new(root).join(path));
                    if there.is_ok_and(|metadata| metadata.is_file()) {
                        return Ok(invalid(path, "", "unreadable"));
                    }
                }
                _ => return Err(failure),
            },
        }
    }
    Ok(json!({ "found": false }))
}
