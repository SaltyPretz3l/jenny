//! Row 224 B2: `cmake.query { root, buildDir }`, the empty File API query file, through the
//! method dispatcher.
// new-test-file: the writer is a new surface (the only write the helper makes in a project);
// discovery's own tests live in targets.rs.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

use jenny_toolchain::dispatch::{handle, Context};
use jenny_toolchain::protocol::{Failure, Request};
use serde_json::{json, Value};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// A scratch folder, removed on drop.
struct Scratch {
    dir: PathBuf,
}

impl Scratch {
    fn new() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "jenny-toolchain-cmake-query-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self {
            dir: fs::canonicalize(dir).unwrap(),
        }
    }

    fn root(&self) -> String {
        self.dir.to_string_lossy().into_owned()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn query(params: Value) -> Result<Value, Failure> {
    let request = Request {
        id: json!(1),
        method: "cmake.query".into(),
        params: params.as_object().cloned().unwrap_or_default(),
    };
    handle(
        &request,
        &Context {
            contained: false,
            lsp: None,
            dap: None,
        },
    )
    .0
}

fn code(params: Value) -> &'static str {
    query(params).unwrap_err().code
}

#[test]
fn the_file_is_created_with_its_folders_and_a_second_call_leaves_it_alone() {
    let project = Scratch::new();
    let params = json!({ "root": project.root(), "buildDir": "build/dev" });
    let first = query(params.clone()).unwrap();
    let file = "build/dev/.cmake/api/v1/query/codemodel-v2";
    assert_eq!(first, json!({ "created": true, "file": file }));
    let path = project.dir.join(file);
    assert!(path.is_file());
    assert_eq!(fs::metadata(&path).unwrap().len(), 0);
    // The owner's own content in the file is never touched.
    fs::write(&path, "kept").unwrap();
    let second = query(params).unwrap();
    assert_eq!(second, json!({ "created": false, "file": file }));
    assert_eq!(fs::read_to_string(&path).unwrap(), "kept");
}

#[test]
fn a_build_folder_that_is_already_there_is_used() {
    let project = Scratch::new();
    fs::create_dir_all(project.dir.join("out/ci/.cmake")).unwrap();
    fs::write(project.dir.join("out/ci/CMakeCache.txt"), "x").unwrap();
    let result = query(json!({ "root": project.root(), "buildDir": "out/ci" })).unwrap();
    assert_eq!(result["created"], json!(true));
    assert!(project
        .dir
        .join("out/ci/.cmake/api/v1/query/codemodel-v2")
        .is_file());
    assert_eq!(
        fs::read_to_string(project.dir.join("out/ci/CMakeCache.txt")).unwrap(),
        "x"
    );
}

#[test]
fn params_that_name_nothing_inside_the_root_are_refused() {
    let project = Scratch::new();
    let root = project.root();
    for build in [
        "../x",
        "a/../../x",
        "/abs/path",
        "C:/abs",
        "",
        ".",
        "a\\b",
        "a/b\0c",
    ] {
        assert_eq!(
            code(json!({ "root": root, "buildDir": build })),
            "bad_params",
            "{build:?}"
        );
    }
    assert_eq!(code(json!({ "root": root })), "bad_params");
    assert_eq!(code(json!({ "buildDir": "build" })), "bad_params");
    assert_eq!(
        code(json!({ "root": 7, "buildDir": "build" })),
        "bad_params"
    );
    assert_eq!(
        code(json!({ "root": "relative", "buildDir": "build" })),
        "bad_params"
    );
    assert_eq!(
        fs::read_dir(&project.dir).unwrap().count(),
        0,
        "nothing was created"
    );
}

#[test]
fn a_file_where_a_folder_is_needed_is_a_write_failure() {
    let project = Scratch::new();
    fs::write(project.dir.join("build"), "not a folder").unwrap();
    assert_eq!(
        code(json!({ "root": project.root(), "buildDir": "build" })),
        "write_failed"
    );
}

#[cfg(windows)]
fn make_dir_link(link: &Path, target: &Path) -> bool {
    Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn make_dir_link(link: &Path, target: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[test]
fn a_build_folder_that_is_a_link_out_of_the_root_is_refused_and_nothing_is_written() {
    let project = Scratch::new();
    let outside = Scratch::new();
    fs::create_dir_all(outside.dir.join("target")).unwrap();
    if !make_dir_link(&project.dir.join("build"), &outside.dir.join("target")) {
        println!("skipped: this platform cannot create a symlink or junction here");
        return;
    }
    assert_eq!(
        code(json!({ "root": project.root(), "buildDir": "build" })),
        "outside_root"
    );
    assert_eq!(
        code(json!({ "root": project.root(), "buildDir": "build/deeper/still" })),
        "outside_root"
    );
    assert_eq!(fs::read_dir(outside.dir.join("target")).unwrap().count(), 0);
}

#[test]
fn a_link_deeper_in_the_path_is_refused_too() {
    let project = Scratch::new();
    let outside = Scratch::new();
    fs::create_dir_all(project.dir.join("build/.cmake")).unwrap();
    fs::create_dir_all(outside.dir.join("api")).unwrap();
    if !make_dir_link(
        &project.dir.join("build/.cmake/api"),
        &outside.dir.join("api"),
    ) {
        println!("skipped: this platform cannot create a symlink or junction here");
        return;
    }
    assert_eq!(
        code(json!({ "root": project.root(), "buildDir": "build" })),
        "outside_root"
    );
    assert_eq!(fs::read_dir(outside.dir.join("api")).unwrap().count(), 0);
}

#[test]
fn the_helper_answers_cmake_query_over_the_wire() {
    use std::io::{BufRead, BufReader, Write};

    let project = Scratch::new();
    let mut child = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the helper starts");
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    assert!(lines.next().unwrap().unwrap().contains("ready"));
    let params = json!({ "root": project.root(), "buildDir": "build" });
    let frame = json!({ "v": 1, "id": 1, "method": "cmake.query", "params": params });
    writeln!(stdin, "{frame}").unwrap();
    stdin.flush().unwrap();
    let reply: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(reply["ok"], json!(true), "{reply}");
    assert_eq!(reply["result"]["created"], json!(true));
    drop(stdin);
    assert!(child.wait().unwrap().success());
    assert!(Path::new(&project.dir)
        .join("build/.cmake/api/v1/query/codemodel-v2")
        .is_file());
}
