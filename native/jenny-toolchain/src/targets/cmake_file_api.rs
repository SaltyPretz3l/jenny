//! Row 224 B2: build and run targets from the CMake File API reply. After the owner's
//! configure, CMake leaves a codemodel under `<build folder>/.cmake/api/v1/reply/` (asked
//! for by `cmake.query`); this provider reads it as plain JSON. CMake is never run, and
//! every read goes through [`Scan`], so its size, count and containment bounds apply.

use serde_json::Value;

use super::cmake::clean_build_dir;
use super::{plain_name, Kind, Run, Scan, Target, MAX_CMAKE_TARGET_FILES};
use crate::paths::{self, Spot};

pub(super) const SOURCE: &str = "cmake-file-api";
const REPLY: &str = ".cmake/api/v1/reply";
/// The folder looked in when no preset names one.
const DEFAULT_DIR: &str = "build";
/// Build folders looked at in one discovery.
const MAX_BUILD_DIRS: usize = 8;

/// Reads the reply of every candidate build folder: the preset ones first, then `build`.
pub(super) fn discover(scan: &mut Scan, preset_dirs: &[String]) {
    let mut dirs: Vec<&str> = Vec::new();
    for dir in preset_dirs.iter().map(String::as_str).chain([DEFAULT_DIR]) {
        if dirs.len() < MAX_BUILD_DIRS && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    for dir in dirs {
        read_build_dir(scan, dir, MAX_CMAKE_TARGET_FILES);
    }
}

/// What the id name of a target from this source must look like: `<dir>|<target>` or
/// `<dir>|<target>|<config>`, where the target and the configuration are plain names (they
/// become arguments of `cmake --build`). The folder was checked when it was resolved.
pub(super) fn plain_id_name(name: &str) -> bool {
    let mut parts = name.split('|');
    let folder = parts.next().unwrap_or("");
    !folder.is_empty() && parts.all(plain_name)
}

/// A file name from a reply: one plain name, never a path.
fn file_name_ok(name: &str) -> bool {
    !name.is_empty()
        && !name.contains(['/', '\\', ':'])
        && !name.contains("..")
        && !name.chars().any(char::is_control)
}

/// What one reply folder's targets are built from.
struct Shape<'a> {
    dir: &'a str,
    /// The reply folder: the `file` of every target, so an id outlives a configure (the
    /// index file gets a new name each time CMake writes a reply).
    reply: &'a str,
    index_file: &'a str,
    matcher: &'static str,
    multi: bool,
}

fn read_build_dir(scan: &mut Scan, dir: &str, file_cap: usize) {
    let reply = format!("{dir}/{REPLY}");
    match scan.spot(&reply) {
        Spot::Dir => {}
        Spot::Outside => {
            scan.skip(SOURCE, &reply, "outside_root", None);
            return;
        }
        // Not configured yet is the normal case: nothing is recorded.
        Spot::Missing | Spot::File => return,
    }
    // CMake's own rule: the index file with the greatest name is the current reply.
    let Some(index_name) = paths::greatest_name(&scan.root_real, &reply, "index-", ".json") else {
        return;
    };
    let index_file = format!("{reply}/{index_name}");
    let Some(index) = scan.read_json(SOURCE, &index_file) else {
        return;
    };
    let model = index
        .get("objects")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|object| {
            object.get("kind").and_then(Value::as_str) == Some("codemodel")
                && object.pointer("/version/major").and_then(Value::as_u64) == Some(2)
        })
        .and_then(|object| object.get("jsonFile"));
    let Some(model) = model else {
        scan.skip(SOURCE, &index_file, "no_codemodel", None);
        return;
    };
    let Some(model_name) = model.as_str().filter(|name| file_name_ok(name)) else {
        scan.skip(SOURCE, &index_file, "bad_file_name", None);
        return;
    };
    let Some(model) = scan.read_json(SOURCE, &format!("{reply}/{model_name}")) else {
        return;
    };
    scan.ok(SOURCE, &index_file);
    let generator = index.pointer("/cmake/generator");
    let name = generator
        .and_then(|g| g.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let configs: &[Value] = model
        .get("configurations")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let shape = Shape {
        dir,
        reply: &reply,
        index_file: &index_file,
        matcher: if name.starts_with("Visual Studio") {
            "msCompile"
        } else {
            "gcc"
        },
        multi: configs.len() > 1
            || generator
                .and_then(|g| g.get("multiConfig"))
                .and_then(Value::as_bool)
                == Some(true),
    };
    let mut read = 0;
    for config in configs {
        let config_name = config.get("name").and_then(Value::as_str).unwrap_or("");
        let listed = config.get("targets").and_then(Value::as_array);
        for entry in listed.into_iter().flatten() {
            let Some(target_name) = entry.get("name").and_then(Value::as_str) else {
                continue;
            };
            let file = entry.get("jsonFile").and_then(Value::as_str);
            let Some(file) = file.filter(|file| file_name_ok(file)) else {
                scan.skip(SOURCE, shape.index_file, "bad_file_name", Some(target_name));
                continue;
            };
            if scan.full() {
                scan.truncated = true;
                return;
            }
            if read >= file_cap {
                scan.skip(SOURCE, shape.index_file, "too_many_targets", None);
                return;
            }
            if scan.files_left() == 0 {
                scan.skip(SOURCE, shape.index_file, "file_limit", None);
                return;
            }
            read += 1;
            if let Some(doc) = scan.read_json(SOURCE, &format!("{reply}/{file}")) {
                add_targets(scan, &shape, config_name, target_name, &doc);
            }
        }
    }
}

/// The build target of one CMake target and, for an executable, its run target.
fn add_targets(scan: &mut Scan, shape: &Shape, config: &str, name: &str, doc: &Value) {
    // `ALL_BUILD`, `ZERO_CHECK` and friends are the generator's own.
    if doc.get("isGeneratorProvided").and_then(Value::as_bool) == Some(true) {
        return;
    }
    let Some(kind) = doc.get("type").and_then(Value::as_str) else {
        scan.skip(SOURCE, shape.index_file, "unsupported_form", Some(name));
        return;
    };
    if kind == "INTERFACE_LIBRARY" {
        return;
    }
    if shape.multi && config.is_empty() {
        scan.skip(SOURCE, shape.index_file, "unsupported_form", Some(name));
        return;
    }
    let (id_name, label) = if shape.multi {
        (
            format!("{}|{name}|{config}", shape.dir),
            format!("{name} ({config})"),
        )
    } else {
        (format!("{}|{name}", shape.dir), name.to_owned())
    };
    let mut argv: Vec<String> = ["cmake", "--build", shape.dir, "--target", name]
        .iter()
        .map(|part| (*part).to_owned())
        .collect();
    if shape.multi {
        argv.extend(["--config".to_owned(), config.to_owned()]);
    }
    let mut build = Target::new(
        SOURCE,
        shape.reply,
        &id_name,
        Kind::Build,
        Run::Argv(argv),
        ".",
    );
    build.kind_in_id = true;
    build.label = label.clone();
    build.problem_matcher = Some(shape.matcher);
    let build_id = build.id();
    scan.add(build);
    if kind != "EXECUTABLE" {
        return;
    }
    let artifact = doc
        .pointer("/artifacts/0/path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty());
    let Some(artifact) = artifact else {
        return;
    };
    let Some(relative) = relative_artifact(artifact) else {
        scan.skip(
            SOURCE,
            shape.index_file,
            "artifact_outside_build",
            Some(name),
        );
        return;
    };
    let program = format!("{}/{relative}", shape.dir);
    let mut run = Target::new(
        SOURCE,
        shape.reply,
        &id_name,
        Kind::Run,
        Run::Argv(vec![program]),
        ".",
    );
    run.kind_in_id = true;
    run.label = label;
    run.depends_on = vec![build_id];
    scan.add(run);
}

/// An artifact path inside the build folder, with `/` separators, under the same rule as
/// the build folder itself; `None` for an absolute path, one with a `..` part, or one
/// that could be read as an option or a drive (it becomes the program of a run target).
fn relative_artifact(path: &str) -> Option<String> {
    clean_build_dir(&path.replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::*;

    #[test]
    fn a_reply_folder_is_read_up_to_its_file_cap() {
        let dir =
            std::env::temp_dir().join(format!("jenny-toolchain-api-cap-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let reply = dir.join("build/.cmake/api/v1/reply");
        fs::create_dir_all(&reply).unwrap();
        let object =
            json!({ "kind": "codemodel", "version": { "major": 2 }, "jsonFile": "m.json" });
        fs::write(
            reply.join("index-1.json"),
            json!({ "objects": [object] }).to_string(),
        )
        .unwrap();
        let mut listed = Vec::new();
        for n in 0..5 {
            let file = format!("t{n}.json");
            fs::write(reply.join(&file), r#"{ "type": "STATIC_LIBRARY" }"#).unwrap();
            listed.push(json!({ "name": format!("t{n}"), "jsonFile": file }));
        }
        let model = json!({ "configurations": [{ "name": "Debug", "targets": listed }] });
        fs::write(reply.join("m.json"), model.to_string()).unwrap();
        let mut scan = Scan::new(&dir.to_string_lossy()).unwrap();
        read_build_dir(&mut scan, "build", 3);
        let reply = scan.finish();
        assert_eq!(reply["targets"].as_array().unwrap().len(), 3);
        let skipped: Vec<&Value> = reply["sources"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["status"] == json!("skipped"))
            .collect();
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0]["reason"], json!("too_many_targets"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn names_and_artifacts_are_checked() {
        assert!(plain_id_name("build|app"));
        assert!(plain_id_name("out/vs|app|Debug"));
        assert!(!plain_id_name("build|-app"));
        assert!(!plain_id_name("build|a b"));
        assert!(!plain_id_name("|app"));
        assert!(file_name_ok("target-app-Debug-1.json"));
        for bad in ["", "a/b", "a\\b", "..", "a..b", "C:x", "a\nb"] {
            assert!(!file_name_ok(bad), "{bad:?}");
        }
        assert_eq!(
            relative_artifact("bin\\app.exe").as_deref(),
            Some("bin/app.exe")
        );
        assert_eq!(relative_artifact("./app").as_deref(), Some("app"));
        for bad in ["/usr/app", "C:/app", "../app", "a/../../app", "", "."] {
            assert_eq!(relative_artifact(bad), None, "{bad:?}");
        }
    }
}
