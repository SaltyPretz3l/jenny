//! Row 224 slice D1a: the dev container driver, through the built helper against the
//! stand-in CLI and docker in `tests/support/fake_devcontainer.rs`. The pure rules (what a
//! parameter or the CLI's answer may hold, what a configuration is summarised to) are also
//! tested next to their code in `src/devcontainer/`.
// new-test-file: a new surface (devcontainer.* methods) with its own stand-in program.
// Hand-formatted in rustfmt's `use_small_heuristics = "Max"` layout so the file stays under the
// 600-line cap; the default layout wraps every call longer than 60 characters (about 110 more lines).
#![cfg_attr(rustfmt, rustfmt::skip)]

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const FAKE: &str = env!("CARGO_BIN_EXE_fake-devcontainer");
const SECRET: &str = "hunter2-env-value";
const ID: &str = "abababababababababababababababababababababababababababababababab";
const CONFIG: &str = ".devcontainer/devcontainer.json";

struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    /// Every frame received so far, in order.
    frames: Vec<Value>,
    next: u64,
    root: PathBuf,
    argv: PathBuf,
}

impl Helper {
    fn start(name: &str) -> Self {
        let tag = format!("jenny-tc-dc-{name}-{}", std::process::id());
        let root = std::env::temp_dir().join(&tag);
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the helper starts");
        let (stdin, stdout) = (child.stdin.take(), child.stdout.take().unwrap());
        let (sender, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let value: Value = serde_json::from_str(&line.unwrap()).expect("JSON lines");
                if sender.send(value).is_err() {
                    return;
                }
            }
        });
        let argv = std::env::temp_dir().join(format!("{tag}.argv"));
        let _ = std::fs::remove_file(&argv);
        let frames = Vec::new();
        let mut me = Self { child, stdin, lines, frames, next: 0, root, argv };
        me.wait_for("ready", |frame| frame["event"] == json!("ready"));
        me
    }

    /// A helper whose project holds a plain dev container configuration.
    fn project(name: &str) -> Self {
        let helper = Self::start(name);
        helper.write(CONFIG, r#"{ "image": "base" }"#);
        helper
    }

    fn root(&self) -> String {
        self.root.display().to_string()
    }

    fn write(&self, relative: &str, bytes: impl AsRef<[u8]>) {
        let path = self.root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    /// The first frame (received now or earlier) that `wanted` accepts.
    fn wait_for(&mut self, what: &str, wanted: impl Fn(&Value) -> bool) -> Value {
        let mut index = 0;
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            while index < self.frames.len() {
                index += 1;
                if wanted(&self.frames[index - 1]) {
                    return self.frames[index - 1].clone();
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            let frame = self.lines.recv_timeout(left);
            self.frames.push(frame.unwrap_or_else(|_| panic!("timed out waiting for {what}")));
        }
    }

    fn send(&mut self, method: &str, params: Value) -> u64 {
        self.next += 1;
        let frame = json!({ "v": 1, "id": self.next, "method": method, "params": params });
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(format!("{frame}\n").as_bytes()).unwrap();
        stdin.flush().unwrap();
        self.next
    }

    fn reply(&mut self, id: u64) -> Value {
        self.wait_for("a reply", |frame| frame["id"] == json!(id))
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.send(method, params);
        self.reply(id)
    }

    /// The parameters of `up`, `exec` or `down`; `env` is added to the program's
    /// environment (a marker secret, the fake's recording file and what a process needs
    /// to load on Windows) and `extra` replaces whole parameters.
    fn params(&self, method: &str, env: &[(&str, &str)], extra: Value) -> Value {
        let mut vars = json!({ "JT_SECRET": SECRET, "FDC_ARGV": self.argv.display().to_string() });
        for name in ["SystemRoot", "PATH", "Path", "TEMP", "TMP"] {
            if let Ok(value) = std::env::var(name) {
                vars[name] = json!(value);
            }
        }
        for (name, value) in env {
            vars[*name] = json!(value);
        }
        let cli = json!({ "program": FAKE, "args": ["--cli-tag"] });
        let labels = ["jenny.project=abc", "jenny.kind=dev"];
        let mut params = match method {
            "up" => {
                let sha = std::fs::read(self.root.join(CONFIG)).unwrap_or_default();
                json!({ "root": self.root(), "config": CONFIG, "run": "run-1", "cli": cli,
                    "sha256": jenny_toolchain::sha256::hex(&sha), "idLabels": labels })
            }
            "exec" => json!({ "root": self.root(), "cli": cli, "command": ["which", "node"],
                "idLabels": &labels[..1] }),
            _ => json!({ "docker": { "program": FAKE }, "containerId": "abababababab",
                "idLabels": labels }),
        };
        params["env"] = vars;
        for (key, value) in extra.as_object().cloned().unwrap_or_default() {
            params[key] = value;
        }
        params
    }

    /// Calls `method` (`up`, `exec`, `down`) and returns its result.
    fn run(&mut self, method: &str, env: &[(&str, &str)], extra: Value) -> Value {
        let params = self.params(method, env, extra);
        let reply = self.call(&format!("devcontainer.{method}"), params);
        assert_eq!(reply["ok"], json!(true), "{method}: {reply}");
        reply["result"].clone()
    }

    /// Calls `method` and returns the code of its refusal.
    fn fails(&mut self, method: &str, env: &[(&str, &str)], extra: Value) -> String {
        let params = self.params(method, env, extra);
        let reply = self.call(&format!("devcontainer.{method}"), params);
        assert_eq!(reply["ok"], json!(false), "{method}: {reply}");
        reply["error"]["code"].as_str().unwrap().to_owned()
    }

    fn read(&mut self) -> Value {
        let params = json!({ "root": self.root() });
        let reply = self.call("devcontainer.read", params);
        assert_eq!(reply["ok"], json!(true), "{reply}");
        reply["result"].clone()
    }

    fn argv(&self) -> Vec<Vec<String>> {
        let text = std::fs::read_to_string(&self.argv).unwrap_or_default();
        text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    fn logs(&self) -> Vec<Value> {
        let logs = self.frames.iter().filter(|f| f["event"] == json!("devcontainer.log"));
        logs.map(|frame| frame["params"].clone()).collect()
    }

    /// Nothing the helper said carries the root, an environment value, or what the fake
    /// wrote outside a `devcontainer.log` event.
    fn assert_clean(&self) {
        let root = self.root();
        let escaped = Value::String(root.clone()).to_string();
        for frame in self.frames.iter().map(Value::to_string) {
            assert!(!frame.contains(&root) && !frame.contains(escaped.trim_matches('"')));
            assert!(!frame.contains(SECRET), "{frame}");
            let is_log = frame.contains("\"devcontainer.log\"");
            assert!(is_log || !frame.contains("SECRET-"), "{frame}");
        }
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
        let _ = std::fs::remove_file(&self.argv);
    }
}

fn plain(path: &Path) -> String {
    let text = std::fs::canonicalize(path).unwrap().display().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

/// A recorded argument list, from the words of `text`.
fn words(text: &str) -> Vec<String> {
    text.split_whitespace().map(str::to_owned).collect()
}

/// The file the fake counts into while it runs, named for one test's helper.
fn pid_file(helper: &Helper, name: &str) -> PathBuf {
    helper.argv.with_extension(format!("{name}.pid"))
}

/// The fake has ended when the file it counts into stops changing.
fn assert_gone(path: &Path) {
    let beat = || std::fs::read_to_string(path).unwrap_or_default();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let before = beat();
        std::thread::sleep(Duration::from_millis(400));
        if beat() == before {
            let _ = std::fs::remove_file(path);
            return;
        }
        assert!(Instant::now() < deadline, "the fake is still running");
    }
}

fn wait_for_file(path: &Path) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !path.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(path.exists(), "the fake never started");
}

// ---- devcontainer.read ----

#[test]
fn read_finds_nothing_and_prefers_the_folder_file() {
    let mut helper = Helper::start("read-order");
    assert_eq!(helper.read(), json!({ "found": false }));
    helper.write(".devcontainer.json", r#"{ "name": "second" }"#);
    let read = helper.read();
    assert_eq!((&read["path"], &read["name"]), (&json!(".devcontainer.json"), &json!("second")));
    helper.write(CONFIG, r#"{ "name": "first" }"#);
    let read = helper.read();
    assert_eq!((&read["path"], &read["name"]), (&json!(CONFIG), &json!("first")));
    let sha = jenny_toolchain::sha256::hex(br#"{ "name": "first" }"#);
    assert_eq!(read["sha256"], json!(sha));
}

#[test]
fn read_reports_every_field_and_never_a_value() {
    let mut helper = Helper::start("read-full");
    helper.write(
        CONFIG,
        r#"{
  // a comment
  "name": "My\u0007 app",
  "image": "mcr.microsoft.com/devcontainers/base:ubuntu",
  "workspaceFolder": "/workspaces/app",
  "initializeCommand": ["echo", "hi"],
  "onCreateCommand": "a", "postStartCommand": ["b"], "postCreateCommand": { "x": "y" },
  "mounts": ["source=a,target=/b,type=bind", { "type": "volume", "source": "v", "target": "/t" }],
  "runArgs": ["--init", "--privileged"],
  "forwardPorts": [3000, "db:5432", 0, 70000],
  /* block */ "containerEnv": { "TOKEN": "hunter2-config-secret", "A": "b" },
  "remoteEnv": { "R": "hunter2-remote-secret" },
  "features": { "ghcr.io/devcontainers/features/node:1": { "version": "20" } },
  "capAdd": ["SYS_PTRACE"],
}"#,
    );
    let read = helper.read();
    let expected = json!({
        "found": true, "path": CONFIG, "valid": true, "name": "My app", "kind": "image",
        "image": "mcr.microsoft.com/devcontainers/base:ubuntu",
        "workspaceFolder": "/workspaces/app", "initializeCommand": "echo hi",
        "containerCommands": ["onCreateCommand", "postCreateCommand", "postStartCommand"],
        "mounts": ["source=a,target=/b,type=bind", "type=volume,source=v,target=/t"],
        "runArgs": ["--init", "--privileged"], "forwardPorts": [3000, "db:5432"],
        "containerEnvNames": ["A", "TOKEN"], "remoteEnvNames": ["R"],
        "features": ["ghcr.io/devcontainers/features/node:1"], "privileged": true,
        "capAdd": ["SYS_PTRACE"], "truncated": false,
    });
    for (key, value) in expected.as_object().unwrap() {
        assert_eq!(&read[key], value, "{key}");
    }
    assert_eq!(read["sha256"].as_str().unwrap().len(), 64);
    assert!(!read.to_string().contains("hunter2"));
}

#[test]
fn read_explains_a_file_it_cannot_use() {
    let mut helper = Helper::start("read-invalid");
    let big = format!(r#"{{ "name": "{}" }}"#, "x".repeat(300 * 1024));
    let cases: [(&[u8], &str); 3] =
        [(b"[1, 2]", "not_an_object"), (b"\xff\xfe{}", "not_text"), (big.as_bytes(), "too_large")];
    for (bytes, reason) in cases {
        helper.write(CONFIG, bytes);
        let read = helper.read();
        assert_eq!((&read["found"], &read["valid"]), (&json!(true), &json!(false)));
        assert_eq!((&read["reason"], &read["path"]), (&json!(reason), &json!(CONFIG)));
        let sha = (reason != "too_large").then(|| jenny_toolchain::sha256::hex(bytes));
        assert_eq!(read["sha256"], json!(sha.unwrap_or_default()), "{reason}");
    }
    assert_eq!(helper.call("devcontainer.read", json!({}))["error"]["code"], "bad_params");
}

#[test]
fn read_does_not_follow_a_link_out_of_the_root() {
    let mut helper = Helper::start("read-link");
    let outside = std::env::temp_dir().join(format!("jenny-tc-dc-out-{}.json", std::process::id()));
    std::fs::write(&outside, r#"{ "name": "outside" }"#).unwrap();
    std::fs::create_dir_all(helper.root.join(".devcontainer")).unwrap();
    let at = helper.root.join(CONFIG);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_file(&outside, &at).or_else(|_| {
        // No right to make a symbolic link: a junction (a folder link) needs none.
        let (folder, link) = (outside.with_extension("dir"), helper.root.join(".devcontainer"));
        std::fs::create_dir_all(&folder)?;
        std::fs::write(folder.join("devcontainer.json"), r#"{ "name": "outside" }"#)?;
        std::fs::remove_dir(&link)?;
        let cmd = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32").join("cmd.exe");
        let made = Command::new(cmd).args(["/C", "mklink", "/J"]).arg(&link).arg(&folder).output()?;
        made.status.success().then_some(()).ok_or(std::io::Error::other("mklink"))
    });
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(&outside, &at);
    if made.is_ok() {
        assert_eq!(helper.read(), json!({ "found": false }));
        helper.write(".devcontainer.json", r#"{ "name": "inside" }"#);
        assert_eq!(helper.read()["name"], json!("inside"));
    } else {
        println!("skipped: this account cannot create a symbolic link");
    }
    let _ = std::fs::remove_dir_all(outside.with_extension("dir"));
    let _ = std::fs::remove_file(outside);
}

// ---- devcontainer.up ----

#[test]
fn up_runs_the_cli_with_exactly_these_arguments_and_streams_its_log() {
    let mut helper = Helper::project("up-ok");
    let result = helper.run("up", &[], json!({}));
    let expected = json!({ "run": "run-1", "containerId": ID, "remoteUser": "vscode",
        "remoteWorkspaceFolder": "/workspaces/app", "configChanged": false });
    assert_eq!(result, expected);
    let (root, config) = (plain(&helper.root), plain(&helper.root.join(CONFIG)));
    let mut argv = words("--cli-tag up --workspace-folder");
    argv.extend([root, "--config".to_owned(), config]);
    argv.extend(words("--id-label jenny.project=abc --id-label jenny.kind=dev"));
    assert_eq!(helper.argv(), vec![argv.clone()]);
    let logs = helper.logs();
    assert!(logs.iter().all(|log| log["run"] == json!("run-1")));
    let texts: Vec<&str> = logs.iter().map(|log| log["text"].as_str().unwrap()).collect();
    let long = "L".repeat(2000);
    assert_eq!(texts, ["plain line", "red shown", long.as_str(), "SECRET-STDERR"]);
    helper.assert_clean();

    helper.run("up", &[], json!({ "rebuild": true, "run": "run_2" }));
    argv.push("--remove-existing-container".to_owned());
    assert_eq!(helper.argv()[1], argv);
}

#[test]
fn up_stops_logging_after_two_mebibytes() {
    let mut helper = Helper::project("up-flood");
    helper.run("up", &[("FDC_MODE", "flood")], json!({}));
    let logs = helper.logs();
    let dropped = json!({ "run": "run-1", "text": "", "dropped": true });
    assert_eq!(logs.last().unwrap(), &dropped);
    assert_eq!(logs.iter().filter(|log| log["dropped"] == json!(true)).count(), 1);
    let kept: usize = logs.iter().map(|log| log["text"].as_str().unwrap().len()).sum();
    assert!((1_900_000..=2 * 1024 * 1024).contains(&kept), "{kept}");
}

#[test]
fn up_refuses_a_changed_file_before_starting_and_reports_a_change_during_the_run() {
    let mut helper = Helper::project("up-sha");
    let stale = json!({ "sha256": "0".repeat(64) });
    assert_eq!(helper.fails("up", &[], stale), "config_changed");
    assert!(!helper.argv.exists(), "the program must not start");
    let path = helper.root.join(CONFIG).display().to_string();
    let env = [("FDC_MODE", "rewrite"), ("FDC_REWRITE", path.as_str())];
    assert_eq!(helper.run("up", &env, json!({}))["configChanged"], json!(true));
    helper.assert_clean();
}

#[test]
fn up_fails_with_a_fixed_sentence_when_the_cli_does_or_answers_badly() {
    let mut helper = Helper::project("up-fail");
    let error = r#"{"outcome":"error","message":"SECRET-REPLY"}"#;
    for case in [("FDC_MODE", "fail"), ("FDC_REPLY", error), ("FDC_EXIT", "3")] {
        assert_eq!(helper.fails("up", &[case], json!({})), "up_failed", "{case:?}");
    }
    let upper = format!(r#"{{"outcome":"success","containerId":"{}"}}"#, ID.to_uppercase());
    for reply in ["not json at all", "[1, 2]", upper.as_str()] {
        assert_eq!(helper.fails("up", &[("FDC_REPLY", reply)], json!({})), "bad_reply", "{reply}");
    }
    helper.assert_clean();
}

#[test]
fn up_ends_the_cli_on_timeout() {
    let mut helper = Helper::project("up-timeout");
    let pids = pid_file(&helper, "timeout");
    let env = [("FDC_MODE", "sleep"), ("FDC_PID", pids.to_str().unwrap())];
    let started = Instant::now();
    assert_eq!(helper.fails("up", &env, json!({ "timeoutMs": 1 })), "timeout");
    assert!(started.elapsed() >= Duration::from_secs(9), "the timeout is clamped to 10 s");
    assert_gone(&pids);
}

#[test]
fn up_is_one_at_a_time_and_can_be_cancelled() {
    let mut helper = Helper::project("up-busy");
    let pids = pid_file(&helper, "busy");
    let env = [("FDC_MODE", "sleep"), ("FDC_PID", pids.to_str().unwrap())];
    let first = helper.params("up", &env, json!({}));
    let first = helper.send("devcontainer.up", first);
    wait_for_file(&pids);
    let other = helper.argv.with_extension("second");
    let env = [("FDC_ARGV", other.to_str().unwrap())];
    assert_eq!(helper.fails("up", &env, json!({ "run": "run-2" })), "busy");
    assert!(!other.exists(), "the second program must not start");
    let unknown = helper.call("devcontainer.down", json!({ "cancel": "run-9" }));
    assert_eq!(unknown["result"], json!({ "cancelled": false }));
    let cancelled = helper.call("devcontainer.down", json!({ "cancel": "run-1" }));
    assert_eq!(cancelled["result"], json!({ "cancelled": true }));
    assert_eq!(helper.reply(first)["error"]["code"], json!("cancelled"));
    assert_gone(&pids);
    helper.run("up", &[], json!({ "run": "run-3" }));
    helper.assert_clean();
}

/// Parameter sets, as text, each refused as `bad_params` before anything starts.
const REFUSED: &[(&str, &str)] = &[
    ("up", r#"{ "cli": { "program": "relative.exe" } }"#),
    (
        "up",
        r#"{ "cli": { "program": "<FAKE>", "args": ["1","2","3","4","5","6","7","8","9"] } }"#,
    ),
    ("up", r#"{ "idLabels": [] }"#),
    (
        "up",
        r#"{ "idLabels": ["a=b", "c=d", "e=f", "g=h", "i=j"] }"#,
    ),
    ("up", r#"{ "idLabels": ["Bad=value"] }"#),
    ("up", r#"{ "run": "a b" }"#),
    ("up", r#"{ "config": "other.json" }"#),
    ("up", r#"{ "config": "../.devcontainer.json" }"#),
    ("up", r#"{ "sha256": "xyz" }"#),
    ("up", r#"{ "rebuild": "yes" }"#),
    ("exec", r#"{ "command": [] }"#),
    ("exec", r#"{ "command": [""] }"#),
    ("exec", r#"{ "command": ["-x"] }"#),
    ("exec", r#"{ "command": ["a\u0000b"] }"#),
    ("exec", r#"{ "remoteEnv": ["1BAD=x"] }"#),
    ("exec", r#"{ "remoteEnv": ["NOEQUALS"] }"#),
    ("down", r#"{ "containerId": "ABABABABABAB" }"#),
    ("down", r#"{ "containerId": "abab" }"#),
    ("down", r#"{ "containerId": "abababababab --all" }"#),
    ("down", r#"{ "idLabels": ["bad label"] }"#),
    ("down", r#"{ "cancel": "a b" }"#),
];

#[test]
fn bad_parameters_and_programs_are_refused_before_anything_starts() {
    let mut helper = Helper::project("refused");
    let fake = Value::String(FAKE.to_owned()).to_string();
    for (method, text) in REFUSED {
        let extra = serde_json::from_str(&text.replace("\"<FAKE>\"", &fake)).unwrap();
        assert_eq!(helper.fails(method, &[], extra), "bad_params", "{method} {text}");
    }
    let (cmd, text) = (helper.root.join("tool.cmd"), helper.root.join("notexe.txt"));
    std::fs::write(&cmd, "@echo off").unwrap();
    std::fs::write(&text, "text").unwrap();
    let missing = helper.root.join("missing.exe");
    let programs = [(cmd, "unsupported_program"), (missing, "tool_unavailable")];
    for (program, code) in programs.into_iter().chain([(text, "tool_unavailable")]) {
        let cli = json!({ "cli": { "program": program.display().to_string() } });
        assert_eq!(helper.fails("up", &[], cli), code);
    }
    assert_eq!(helper.fails("exec", &[], json!({ "root": "rel" })), "bad_root");
    assert!(!helper.argv.exists(), "no refused call may start the program");
    helper.assert_clean();
}

#[test]
fn up_is_ended_when_the_helper_exits() {
    let mut helper = Helper::project("up-exit");
    let pids = pid_file(&helper, "exit");
    let env = [("FDC_MODE", "sleep"), ("FDC_PID", pids.to_str().unwrap())];
    let params = helper.params("up", &env, json!({}));
    helper.send("devcontainer.up", params);
    wait_for_file(&pids);
    drop(helper.stdin.take());
    let _ = helper.child.wait();
    assert_gone(&pids);
}

// ---- devcontainer.exec ----

#[test]
fn exec_runs_one_command_with_options_first_and_passes_the_exit_code_on() {
    let mut helper = Helper::start("exec-ok");
    let env = [("FDC_OUT_BYTES", "5"), ("FDC_ERR_BYTES", "2"), ("FDC_EXIT", "7")];
    let result = helper.run("exec", &env, json!({ "remoteEnv": ["A=1", "B=two words"] }));
    assert_eq!(result, json!({ "code": 7, "stdout": "ooooo", "stderr": "ee", "truncated": false }));
    let mut argv = words("--cli-tag exec --workspace-folder");
    argv.push(plain(&helper.root));
    argv.extend(words("--id-label jenny.project=abc --remote-env A=1 --remote-env"));
    argv.extend(["B=two words".to_owned(), "which".to_owned(), "node".to_owned()]);
    assert_eq!(helper.argv(), vec![argv]);
    helper.assert_clean();
}

#[test]
fn exec_bounds_what_the_command_wrote() {
    let mut helper = Helper::start("exec-caps");
    let env = [("FDC_OUT_BYTES", "70000"), ("FDC_ERR_BYTES", "20000")];
    let result = helper.run("exec", &env, json!({}));
    assert_eq!(result["stdout"].as_str().unwrap().len(), 64 * 1024);
    assert_eq!(result["stderr"].as_str().unwrap().len(), 16 * 1024);
    assert_eq!((&result["truncated"], &result["code"]), (&json!(true), &json!(0)));
}

#[test]
fn exec_ends_a_command_that_runs_too_long_and_refuses_a_missing_cli() {
    let mut helper = Helper::start("exec-timeout");
    let pids = pid_file(&helper, "exec");
    let env = [("FDC_MODE", "sleep"), ("FDC_PID", pids.to_str().unwrap())];
    let started = Instant::now();
    assert_eq!(helper.fails("exec", &env, json!({ "timeoutMs": 1 })), "timeout");
    assert!(started.elapsed() < Duration::from_secs(8));
    assert_gone(&pids);
    let missing = helper.root.join("missing.exe").display().to_string();
    let cli = json!({ "cli": { "program": missing } });
    assert_eq!(helper.fails("exec", &[], cli), "tool_unavailable");
}

// ---- devcontainer.down ----

#[test]
fn down_stops_only_a_container_that_carries_the_labels() {
    let mut helper = Helper::start("down-ok");
    let result = helper.run("down", &[], json!({}));
    assert_eq!(result, json!({ "stopped": false, "reason": "not_ours" }));
    let mut listing = words("ps -a -q --no-trunc --filter id=abababababab");
    listing.extend(words("--filter label=jenny.project=abc --filter label=jenny.kind=dev"));
    assert_eq!(helper.argv(), vec![listing.clone()], "nothing runs when ps lists nothing");

    let other = "cd".repeat(32);
    let result = helper.run("down", &[("FDC_PS", &other)], json!({}));
    assert_eq!(result["stopped"], json!(false));
    assert_eq!(helper.argv().len(), 2);

    let stopped = json!({ "stopped": true });
    assert_eq!(helper.run("down", &[("FDC_PS", ID)], json!({})), stopped);
    assert_eq!(helper.run("down", &[("FDC_PS", ID)], json!({ "remove": true })), stopped);
    let calls = helper.argv();
    assert_eq!(calls[3], words(&format!("stop -t 5 {ID}")));
    assert_eq!(calls[5], words(&format!("rm -f {ID}")));
    assert_eq!((&calls[2], &calls[4]), (&listing, &listing));
    // Without an id (an `up` that never reported one) the labels alone pick the container.
    assert_eq!(helper.run("down", &[("FDC_PS", ID)], json!({ "containerId": null })), stopped);
    let by_labels = words("ps -a -q --no-trunc --filter label=jenny.project=abc --filter label=jenny.kind=dev");
    assert_eq!(helper.argv()[6], by_labels);
    helper.assert_clean();
}

#[test]
fn down_reports_a_docker_that_fails_or_does_not_answer() {
    let mut helper = Helper::start("down-fail");
    let env = [("FDC_PS", ID), ("FDC_STOP_EXIT", "1")];
    assert_eq!(helper.fails("down", &env, json!({})), "down_failed");
    assert_eq!(helper.fails("down", &[("FDC_PS_EXIT", "2")], json!({})), "down_failed");
    let missing = helper.root.join("missing.exe").display().to_string();
    let docker = json!({ "docker": { "program": missing } });
    assert_eq!(helper.fails("down", &[], docker), "tool_unavailable");
    helper.assert_clean();
    let pids = pid_file(&helper, "down");
    let env = [("FDC_MODE", "sleep"), ("FDC_PID", pids.to_str().unwrap())];
    assert_eq!(helper.fails("down", &env, json!({})), "timeout");
    assert_gone(&pids);
}
