//! Row 224 B2: `cmake.query { root, buildDir }`, the one write the helper makes in a
//! project. It leaves an empty `codemodel-v2` query file in the build folder's File API
//! query folder; CMake answers it with a reply the next time the owner configures, and
//! `cmake_file_api` reads that reply. Nothing is run, deleted or overwritten.

use std::path::Path;

use serde_json::{json, Map, Value};

use super::cmake::clean_build_dir;
use crate::dispatch::string_param;
use crate::paths;
use crate::protocol::Failure;

const QUERY_DIR: &str = ".cmake/api/v1/query";
const QUERY_FILE: &str = "codemodel-v2";

/// `cmake.query { root, buildDir }` -> `{ created, file }`. `buildDir` is root-relative with
/// `/` separators; a path that is empty, absolute or climbs out of the root is `bad_params`
/// and a build folder that resolves outside the root is `outside_root`.
pub fn query(params: &Map<String, Value>) -> Result<Value, Failure> {
    let root = string_param(params, "root")?;
    let build_dir = string_param(params, "buildDir")?;
    if root.is_empty() || !Path::new(root).is_absolute() {
        return Err(Failure::new(
            "bad_params",
            "`root` must be an absolute path.",
        ));
    }
    let dir = clean_build_dir(build_dir).ok_or_else(|| {
        Failure::new(
            "bad_params",
            "`buildDir` must be a path inside the project folder.",
        )
    })?;
    let folder = format!("{dir}/{QUERY_DIR}");
    let created = paths::create_empty_file_contained(root, &folder, QUERY_FILE)?;
    Ok(json!({ "created": created, "file": format!("{folder}/{QUERY_FILE}") }))
}
