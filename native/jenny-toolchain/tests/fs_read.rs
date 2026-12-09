//! Row 224 C8d: `fs.read`, a contained file read through a held handle whose own path is
//! checked inside the root (the agent's documents for the shared language servers).

use std::fs;
use std::path::PathBuf;

use jenny_toolchain::dispatch::{handle, Context, METHODS};
use jenny_toolchain::paths::{read_held_text, MAX_READ_BYTES};
use jenny_toolchain::protocol::Request;
use serde_json::{json, Map, Value};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "jenny-toolchain-fs-read-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("project").join("src")).unwrap();
    fs::write(dir.join("outside.py"), "secret = 1\n").unwrap();
    dir
}

fn params(root: &std::path::Path, path: &str) -> Map<String, Value> {
    json!({ "root": root.to_str().unwrap(), "path": path })
        .as_object()
        .unwrap()
        .clone()
}

#[test]
fn reads_a_contained_file_as_text_without_its_byte_order_mark() {
    let dir = scratch("text");
    let root = dir.join("project");
    fs::write(
        root.join("src").join("app.py"),
        "\u{feff}x = 1\r\nprint(x)\n",
    )
    .unwrap();
    // On Windows this also proves the handle's final path and `canonicalize` agree on form.
    let answer = read_held_text(&params(&root, "src/app.py")).unwrap();
    assert_eq!(answer["text"], "x = 1\r\nprint(x)\n");
    assert_eq!(answer["bytes"], 19);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn refuses_escapes_folders_binary_and_large_files() {
    let dir = scratch("refuse");
    let root = dir.join("project");
    let code = |path: &str| read_held_text(&params(&root, path)).unwrap_err().code;
    assert_eq!(code("../outside.py"), "outside_root");
    assert_eq!(
        code(dir.join("outside.py").to_str().unwrap()),
        "outside_root"
    );
    assert_eq!(code("src"), "not_a_file");
    assert_eq!(code("missing.py"), "not_found");
    fs::write(root.join("bin.dat"), [0xff, 0xfe, 0x00, 0x80]).unwrap();
    assert_eq!(code("bin.dat"), "not_utf8");
    fs::write(
        root.join("big.py"),
        vec![b'a'; (MAX_READ_BYTES + 1) as usize],
    )
    .unwrap();
    assert_eq!(code("big.py"), "too_large");
    let missing_root = json!({ "path": "src/app.py" }).as_object().unwrap().clone();
    assert_eq!(
        read_held_text(&missing_root).unwrap_err().code,
        "bad_params"
    );
    let _ = fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[test]
fn refuses_a_link_that_leaves_the_root() {
    let dir = scratch("link");
    let root = dir.join("project");
    std::os::unix::fs::symlink(dir.join("outside.py"), root.join("link.py")).unwrap();
    assert_eq!(
        read_held_text(&params(&root, "link.py")).unwrap_err().code,
        "outside_root"
    );
    let _ = fs::remove_dir_all(dir);
}

#[cfg(windows)]
#[test]
fn refuses_a_junction_that_leaves_the_root() {
    let dir = scratch("junction");
    let root = dir.join("project");
    fs::create_dir_all(dir.join("away")).unwrap();
    fs::write(dir.join("away").join("x.py"), "secret = 1\n").unwrap();
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(root.join("link"))
        .arg(dir.join("away"))
        .output()
        .unwrap();
    assert!(made.status.success(), "mklink /J failed");
    assert_eq!(
        read_held_text(&params(&root, "link/x.py"))
            .unwrap_err()
            .code,
        "outside_root"
    );
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn the_method_is_listed_and_dispatched() {
    assert!(METHODS.contains(&"fs.read"));
    let dir = scratch("dispatch");
    let root = dir.join("project");
    fs::write(root.join("a.txt"), "hi").unwrap();
    let request = Request {
        id: json!(1),
        method: "fs.read".into(),
        params: params(&root, "a.txt"),
    };
    let context = Context {
        contained: false,
        lsp: None,
        dap: None,
    };
    let (result, _) = handle(&request, &context);
    assert_eq!(result.unwrap()["text"], "hi");
    let _ = fs::remove_dir_all(dir);
}
