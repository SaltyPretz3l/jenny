//! Drives the built binary over standard input and output.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};

use serde_json::{json, Value};

struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: std::io::Lines<BufReader<std::process::ChildStdout>>,
}

impl Helper {
    fn start() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the helper starts");
        let stdin = child.stdin.take();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut helper = Self {
            child,
            stdin,
            lines,
        };
        let ready = helper.read();
        assert_eq!(ready["event"], json!("ready"));
        assert_eq!(ready["params"]["protocol"], json!(1));
        helper
    }

    fn send_raw(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(bytes).unwrap();
        stdin.flush().unwrap();
    }

    fn send(&mut self, frame: Value) -> Value {
        self.send_raw(format!("{frame}\n").as_bytes());
        self.read()
    }

    fn read(&mut self) -> Value {
        let line = self.lines.next().expect("a line").expect("readable");
        serde_json::from_str(&line).expect("JSON")
    }

    fn wait(mut self) -> (i32, String) {
        let status = self.child.wait().unwrap();
        let mut stderr = String::new();
        std::io::Read::read_to_string(&mut self.child.stderr.take().unwrap(), &mut stderr).unwrap();
        (status.code().unwrap_or(-1), stderr)
    }
}

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "jenny-toolchain-stdio-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn version_prints_one_line() {
    let output = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
        .arg("--version")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("{}\n", jenny_toolchain::VERSION_LINE)
    );
}

#[test]
fn answers_ping_refuses_the_rest_and_exits_on_shutdown() {
    let mut helper = Helper::start();
    let pong = helper.send(json!({ "v": 1, "id": 1, "method": "ping" }));
    assert_eq!(pong["ok"], json!(true));
    assert_eq!(pong["id"], json!(1));
    assert_eq!(pong["result"]["protocol"], json!(1));
    #[cfg(windows)]
    assert_eq!(pong["result"]["contained"], json!(true));

    let refused = helper.send(json!({ "v": 1, "id": "x", "method": "run" }));
    assert_eq!(refused["error"]["code"], json!("unknown_method"));
    assert_eq!(refused["id"], json!("x"));
    let built = helper.send(json!({ "v": 1, "id": 2, "method": "devcontainer.up" }));
    assert_eq!(built["error"]["code"], json!("bad_params"));
    let built = helper.send(json!({ "v": 1, "id": 5, "method": "lsp.open" }));
    assert_eq!(built["error"]["code"], json!("bad_params"));

    helper.send_raw(b"not json\n");
    assert_eq!(helper.read()["error"]["code"], json!("bad_json"));
    let mut big = vec![b'x'; jenny_toolchain::protocol::MAX_FRAME_BYTES + 1];
    big.push(b'\n');
    helper.send_raw(&big);
    assert_eq!(helper.read()["error"]["code"], json!("frame_too_large"));
    let after = helper.send(json!({ "v": 1, "id": 3, "method": "ping" }));
    assert_eq!(after["ok"], json!(true));

    let bye = helper.send(json!({ "v": 1, "id": 4, "method": "shutdown" }));
    assert_eq!(bye["ok"], json!(true));
    let (code, stderr) = helper.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
}

#[test]
fn exits_when_standard_input_closes() {
    let mut helper = Helper::start();
    helper.stdin.take();
    let (code, stderr) = helper.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
}

#[test]
fn captures_a_dotenv_file_inside_the_root() {
    let dir = scratch("dotenv");
    std::fs::write(
        dir.join(".env"),
        "DATABASE_URL=postgres://${DB_HOST}/app\nbad line\nDB_PORT=5432\n",
    )
    .unwrap();
    let mut helper = Helper::start();
    let reply = helper.send(json!({
        "v": 1, "id": 1, "method": "env.capture",
        "params": {
            "root": dir.to_str().unwrap(), "kind": "dotenv", "path": ".env",
            "base": { "DB_HOST": "localhost" },
        },
    }));
    assert_eq!(reply["ok"], json!(true), "{reply}");
    let result = &reply["result"];
    assert_eq!(result["names"], json!(["DATABASE_URL", "DB_PORT"]));
    assert_eq!(
        result["vars"]["DATABASE_URL"],
        json!("postgres://localhost/app")
    );
    assert_eq!(
        result["warnings"],
        json!([{ "line": 2, "reason": "no_equals" }])
    );

    let outside = helper.send(json!({
        "v": 1, "id": 2, "method": "env.capture",
        "params": { "root": dir.to_str().unwrap(), "kind": "dotenv", "path": "../x.env" },
    }));
    assert_eq!(outside["error"]["code"], json!("outside_root"));
    helper.stdin.take();
    helper.wait();
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn refuses_a_setup_script_that_is_not_the_confirmed_file() {
    let dir = scratch("script-refusal");
    std::fs::write(dir.join("setup.sh"), "export A=1\n").unwrap();
    let mut helper = Helper::start();
    let mut params = json!({
        "root": dir.to_str().unwrap(), "kind": "script", "path": "setup.sh",
        "sha256": "0".repeat(64), "base": {},
    });
    let refused =
        helper.send(json!({ "v": 1, "id": 1, "method": "env.capture", "params": params.clone() }));
    assert_eq!(refused["error"]["code"], json!("hash_mismatch"));
    params["shell"] = json!("fish");
    let refused =
        helper.send(json!({ "v": 1, "id": 2, "method": "env.capture", "params": params }));
    assert_eq!(refused["error"]["code"], json!("bad_params"));
    helper.stdin.take();
    helper.wait();
    let _ = std::fs::remove_dir_all(dir);
}

/// A PowerShell setup script. Its SHA-256 was computed outside the crate (`sha256sum`), so
/// the test also cross-checks the crate's own digest.
#[cfg(windows)]
const SETUP_PS1: &str = "$env:JT_NEW = 'one'\n$env:JT_CHANGED = 'after'\n$env:Path = 'C:\\jt-first;' + $env:Path\nWrite-Output 'chatter JT_FAKE=1'\n";
#[cfg(windows)]
const SETUP_PS1_SHA256: &str = "d9f5e1748feadc568632c33243ebf5c64f4b2fb08b2b71c88521c945b66bc7ce";

#[cfg(windows)]
#[test]
fn captures_a_powershell_setup_script_and_refuses_a_changed_one() {
    let dir = scratch("script");
    std::fs::write(dir.join("setup.ps1"), SETUP_PS1).unwrap();
    let mut base: serde_json::Map<String, Value> = std::env::vars()
        .filter(|(name, _)| !name.to_ascii_uppercase().starts_with("JT_"))
        .map(|(name, value)| (name, Value::String(value)))
        .collect();
    base.insert("JT_CHANGED".into(), json!("before"));
    base.insert("JT_SAME".into(), json!("same"));
    let mut helper = Helper::start();
    let params = json!({
        "root": dir.to_str().unwrap(), "kind": "script", "path": "setup.ps1",
        "shell": "auto", "args": [], "sha256": SETUP_PS1_SHA256, "base": base,
    });
    let reply = helper.send(json!({
        "v": 1, "id": 1, "method": "env.capture", "params": params.clone(),
    }));
    assert_eq!(reply["ok"], json!(true), "{reply}");
    let result = &reply["result"];
    assert_eq!(result["kind"], json!("script"));
    assert_eq!(result["warnings"], json!([]));
    let names: Vec<String> = result["names"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| name.as_str().unwrap().to_ascii_uppercase())
        .collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(sorted, ["JT_CHANGED", "JT_NEW", "PATH"], "{result}");
    assert_eq!(result["vars"]["JT_NEW"], json!("one"));
    assert_eq!(result["vars"]["JT_CHANGED"], json!("after"));
    let path_name = result["vars"]
        .as_object()
        .unwrap()
        .keys()
        .find(|name| name.eq_ignore_ascii_case("PATH"))
        .unwrap()
        .clone();
    assert!(result["vars"][&path_name]
        .as_str()
        .unwrap()
        .starts_with("C:\\jt-first;"));

    let mut changed = params.clone();
    changed["sha256"] = json!("0".repeat(64));
    let refused = helper.send(json!({
        "v": 1, "id": 2, "method": "env.capture", "params": changed,
    }));
    assert_eq!(refused["error"]["code"], json!("hash_mismatch"));

    // Forty values of 30,000 characters each fit the capture limits but not one reply
    // frame: the reply cap still applies to a script capture.
    let big = b"1..40 | ForEach-Object { Set-Item -Path \"env:JT_BIG_$_\" -Value ('x' * 30000) }\n";
    std::fs::write(dir.join("big.ps1"), big).unwrap();
    let mut large = params;
    large["path"] = json!("big.ps1");
    large["sha256"] = json!(jenny_toolchain::sha256::hex(big));
    let too_large = helper.send(json!({
        "v": 1, "id": 3, "method": "env.capture", "params": large,
    }));
    assert_eq!(too_large["error"]["code"], json!("result_too_large"));
    assert_eq!(too_large["id"], json!(3));
    helper.stdin.take();
    helper.wait();
    let _ = std::fs::remove_dir_all(dir);
}
