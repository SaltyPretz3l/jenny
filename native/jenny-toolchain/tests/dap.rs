//! Row 224 slice C5: the debug host, driven through the built helper against the stand-in
//! adapter and debuggee in `tests/support/fake_dap.rs`.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(20);
const FAKE: &str = env!("CARGO_BIN_EXE_fake-dap");
const INSPECTOR_ID: &str = "0f0e0d0c-0b0a-4908-8706-050403020100";
const INSPECTOR_FLAG: &str = "--inspect-brk=127.0.0.1:0";

struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    kept: VecDeque<Value>,
    next: u64,
    root: PathBuf,
}

impl Helper {
    fn start(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("jenny-tc-dap-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
            .env("JT_HELPER_ONLY", "from-the-helper")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the helper starts");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        let (sender, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { return };
                let value: Value = serde_json::from_str(&line).expect("every line is JSON");
                if sender.send(value).is_err() {
                    return;
                }
            }
        });
        let mut helper = Self {
            child,
            stdin,
            lines,
            kept: VecDeque::new(),
            next: 0,
            root,
        };
        helper.wait_for("the ready event", |frame| frame["event"] == json!("ready"));
        helper
    }

    fn root(&self) -> String {
        self.root.display().to_string()
    }

    fn wait_for(&mut self, what: &str, wanted: impl Fn(&Value) -> bool) -> Value {
        if let Some(index) = self.kept.iter().position(&wanted) {
            return self.kept.remove(index).unwrap();
        }
        let deadline = Instant::now() + WAIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let frame = self
                .lines
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("timed out waiting for {what}; kept: {:?}", self.kept));
            if wanted(&frame) {
                return frame;
            }
            self.kept.push_back(frame);
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let frame = json!({ "v": 1, "id": self.next, "method": method, "params": params });
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(format!("{frame}\n").as_bytes()).unwrap();
        stdin.flush().unwrap();
        let id = self.next;
        self.wait_for("a reply", |frame| frame["id"] == json!(id))
    }

    fn ok(&mut self, method: &str, params: Value) -> Value {
        let reply = self.call(method, params);
        assert_eq!(reply["ok"], json!(true), "{method}: {reply}");
        reply["result"].clone()
    }

    fn code(&mut self, method: &str, params: Value) -> String {
        let reply = self.call(method, params);
        assert_eq!(reply["ok"], json!(false), "{method}: {reply}");
        reply["error"]["code"].as_str().unwrap().to_owned()
    }

    /// Starts a session; returns `(session, pid)`.
    fn start_session(&mut self, extra: Value) -> (String, u32) {
        let mut params = json!({ "root": self.root(), "program": FAKE, "env": process_env() });
        for (key, value) in extra.as_object().cloned().unwrap_or_default() {
            params[key] = value;
        }
        let result = self.ok("dap.start", params);
        (
            result["session"].as_str().unwrap().to_owned(),
            u32::try_from(result["pid"].as_u64().unwrap()).unwrap(),
        )
    }

    /// Sends a DAP request and returns the adapter's response.
    fn request(&mut self, session: &str, seq: u64, command: &str, arguments: Value) -> Value {
        let message =
            json!({ "seq": seq, "type": "request", "command": command, "arguments": arguments });
        self.ok(
            "dap.send",
            json!({ "session": session, "message": message }),
        );
        let event = self.wait_for("the adapter's response", |frame| {
            frame["event"] == json!("dap.message")
                && frame["params"]["session"] == json!(session)
                && frame["params"]["message"]["type"] == json!("response")
                && frame["params"]["message"]["request_seq"] == json!(seq)
        });
        event["params"]["message"].clone()
    }

    fn event(&mut self, name: &str, session: &str) -> Value {
        let event = self.wait_for(name, |frame| {
            frame["event"] == json!(name) && frame["params"]["session"] == json!(session)
        });
        event["params"].clone()
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// What a process is started with: one marker and, on Windows, what a process needs to load.
fn process_env() -> Value {
    let mut env = json!({ "JT_ADAPTER": "yes" });
    for name in ["SystemRoot", "PATH", "Path", "TEMP", "TMP"] {
        if let Ok(value) = std::env::var(name) {
            env[name] = json!(value);
        }
    }
    env
}

fn running(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let output = Command::new(system.join("tasklist.exe"))
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
    }
    #[cfg(not(windows))]
    {
        let output = Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&output.stdout);
        let stat = stat.trim();
        !stat.is_empty() && !stat.starts_with('Z')
    }
}

fn gone_within(pid: u32, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if !running(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    !running(pid)
}

fn same_folder(a: &str, b: &PathBuf) -> bool {
    std::fs::canonicalize(a).unwrap() == std::fs::canonicalize(b).unwrap()
}

#[test]
fn an_adapter_gets_exactly_its_environment_and_its_folder() {
    let mut helper = Helper::start("env");
    let (session, _) = helper.start_session(json!({}));
    let response = helper.request(&session, 1, "initialize", json!({ "adapterID": "fake" }));
    assert_eq!(response["success"], json!(true));
    assert_eq!(
        response["body"]["supportsConfigurationDoneRequest"],
        json!(true)
    );
    helper.wait_for("the initialized event", |frame| {
        frame["params"]["message"]["event"] == json!("initialized")
    });
    let echo = helper.request(&session, 2, "echo", json!({ "a": [1, "two"] }));
    assert_eq!(echo["body"], json!({ "a": [1, "two"] }));
    assert_eq!(
        helper.request(&session, 3, "env", json!({ "name": "JT_ADAPTER" }))["body"]["value"],
        json!("yes")
    );
    assert_eq!(
        helper.request(&session, 4, "env", json!({ "name": "JT_HELPER_ONLY" }))["body"]["value"],
        Value::Null,
        "the helper's own environment is not inherited"
    );
    let cwd = helper.request(&session, 5, "cwd", Value::Null)["body"]["cwd"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(same_folder(&cwd, &helper.root));
    helper.ok("dap.stop", json!({ "session": session }));
    helper.event("dap.exit", &session);

    let sub = helper.root.join("sub").display().to_string();
    let (session, _) = helper.start_session(json!({ "cwd": sub }));
    let cwd = helper.request(&session, 1, "cwd", Value::Null)["body"]["cwd"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(same_folder(&cwd, &helper.root.join("sub")));
    helper.ok("dap.stop", json!({ "session": session }));
    helper.event("dap.exit", &session);
    let outside = std::env::temp_dir().display().to_string();
    assert_eq!(
        helper.code(
            "dap.start",
            json!({ "root": helper.root(), "program": FAKE, "cwd": outside })
        ),
        "bad_cwd"
    );
}

#[test]
fn one_session_at_a_time() {
    let mut helper = Helper::start("one");
    let (first, _) = helper.start_session(json!({}));
    assert_eq!(
        helper.code(
            "dap.start",
            json!({ "root": helper.root(), "program": FAKE })
        ),
        "debug_busy"
    );
    helper.ok("dap.stop", json!({ "session": first }));
    helper.event("dap.exit", &first);
    let (second, _) = helper.start_session(json!({}));
    assert_ne!(first, second);
    assert_eq!(
        helper.code("dap.send", json!({ "session": first, "message": {} })),
        "unknown_session"
    );
}

#[test]
fn stop_closes_the_adapters_input_and_it_leaves_on_its_own() {
    let mut helper = Helper::start("stop");
    let (session, pid) = helper.start_session(json!({}));
    let started = Instant::now();
    assert_eq!(
        helper.request(&session, 1, "disconnect", json!({}))["success"],
        json!(true)
    );
    helper.ok("dap.stop", json!({ "session": session }));
    let exit = helper.event("dap.exit", &session);
    assert_eq!(exit["reason"], json!("closed"));
    assert_eq!(
        exit["code"],
        json!(0),
        "it left on its own, so its own code is reported"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "no grace was needed"
    );
    assert!(gone_within(pid, Duration::from_secs(5)));
}

#[test]
fn an_adapter_that_will_not_leave_is_ended_with_everything_it_started() {
    let mut helper = Helper::start("linger");
    let (session, pid) = helper.start_session(json!({ "args": ["--linger"] }));
    let grandchild = helper.request(&session, 1, "spawn", Value::Null)["body"]["pid"]
        .as_u64()
        .unwrap();
    let grandchild = u32::try_from(grandchild).unwrap();
    assert!(running(grandchild));
    helper.ok("dap.stop", json!({ "session": session }));
    let exit = helper.event("dap.exit", &session);
    assert_eq!(exit["reason"], json!("closed"));
    assert_eq!(exit["code"], Value::Null);
    assert!(gone_within(pid, Duration::from_secs(5)));
    assert!(
        gone_within(grandchild, Duration::from_secs(5)),
        "the adapter's child went with it"
    );
}

#[test]
fn a_crash_and_broken_framing_are_reported() {
    let mut helper = Helper::start("crash");
    let (session, _) = helper.start_session(json!({}));
    helper.ok("dap.send", json!({ "session": session, "message": { "seq": 1, "type": "request", "command": "crash" } }));
    let exit = helper.event("dap.exit", &session);
    assert_eq!(exit["reason"], json!("crashed"));
    assert_eq!(exit["code"], json!(3));

    let (session, _) = helper.start_session(json!({}));
    helper.ok("dap.send", json!({ "session": session, "message": { "seq": 1, "type": "request", "command": "garbage" } }));
    assert_eq!(
        helper.event("dap.exit", &session)["reason"],
        json!("protocol")
    );
}

#[test]
fn a_reverse_request_and_its_answer_pass_both_ways() {
    let mut helper = Helper::start("ask");
    let (session, _) = helper.start_session(json!({}));
    helper.ok(
        "dap.send",
        json!({ "session": session, "message": { "seq": 1, "type": "request", "command": "ask" } }),
    );
    let ask = helper.wait_for("the reverse request", |frame| {
        frame["params"]["message"]["command"] == json!("runInTerminal")
            && frame["params"]["message"]["type"] == json!("request")
    });
    let request_seq = ask["params"]["message"]["seq"].clone();
    let answer = json!({ "seq": 2, "type": "response", "request_seq": request_seq, "success": false, "command": "runInTerminal" });
    helper.ok("dap.send", json!({ "session": session, "message": answer }));
    let answered = helper.wait_for("the answer's arrival", |frame| {
        frame["params"]["message"]["event"] == json!("answered")
    });
    assert_eq!(
        answered["params"]["message"]["body"]["request_seq"],
        request_seq
    );
    assert_eq!(
        answered["params"]["message"]["body"]["success"],
        json!(false)
    );
}

#[test]
fn an_answer_too_large_to_carry_fails_its_request() {
    let mut helper = Helper::start("big");
    let (session, _) = helper.start_session(json!({}));
    let response = helper.request(&session, 7, "big", json!({ "bytes": 2 * 1024 * 1024 }));
    assert_eq!(response["success"], json!(false));
    assert_eq!(response["command"], json!("big"));
    assert_eq!(response["body"]["jenny"], json!("too_large"));
    assert_eq!(
        helper.request(&session, 8, "echo", json!({ "still": "here" }))["body"]["still"],
        json!("here")
    );
}

#[test]
fn a_program_under_the_debugger_is_passed_on_as_text() {
    let mut helper = Helper::start("program");
    let args = json!([INSPECTOR_FLAG, "script.js", "--program", "--exit", "4"]);
    let (session, _) = helper.start_session(json!({ "mode": "inspector", "args": args }));
    let inspector = helper.event("dap.inspector", &session);
    assert_eq!(inspector["port"], json!(43210));
    assert_eq!(inspector["id"], json!(INSPECTOR_ID));
    let exit = helper.event("dap.exit", &session);
    assert_eq!(
        exit["reason"],
        json!("exited"),
        "a program's own exit code is not a crash"
    );
    assert_eq!(exit["code"], json!(4));
    let mut stdout = String::new();
    let mut stderr = String::new();
    for frame in helper
        .kept
        .iter()
        .filter(|frame| frame["event"] == json!("dap.output"))
    {
        let text = frame["params"]["text"].as_str().unwrap();
        match frame["params"]["category"].as_str().unwrap() {
            "stdout" => stdout.push_str(text),
            _ => stderr.push_str(text),
        }
    }
    assert_eq!(
        stdout, "out 1\né\n",
        "a character split across writes arrives whole"
    );
    assert!(
        stderr.starts_with("Debugger listening on ws://127.0.0.1:43210/"),
        "{stderr}"
    );
}

#[test]
fn a_program_session_is_checked_and_takes_no_messages() {
    let mut helper = Helper::start("inspect");
    let root = helper.root();
    for args in [
        json!(["script.js"]),
        json!(["--inspect-brk=0.0.0.0:0", "script.js"]),
        json!([INSPECTOR_FLAG, "--inspect=0.0.0.0:9229", "script.js"]),
    ] {
        let params = json!({ "root": root, "program": FAKE, "mode": "inspector", "args": args });
        assert_eq!(helper.code("dap.start", params), "bad_inspector");
    }
    let mut env = process_env();
    env["NODE_OPTIONS"] = json!("--inspect=0.0.0.0:9229");
    let params = json!({ "root": root, "program": FAKE, "mode": "inspector", "args": [INSPECTOR_FLAG, "script.js"], "env": env });
    assert_eq!(helper.code("dap.start", params), "bad_inspector");

    let (session, pid) = helper.start_session(
        json!({ "mode": "inspector", "args": [INSPECTOR_FLAG, "script.js", "--program"] }),
    );
    helper.event("dap.inspector", &session);
    assert_eq!(
        helper.code("dap.send", json!({ "session": session, "message": {} })),
        "not_an_adapter"
    );
    helper.ok("dap.stop", json!({ "session": session }));
    let exit = helper.event("dap.exit", &session);
    assert_eq!(exit["reason"], json!("closed"));
    assert!(gone_within(pid, Duration::from_secs(5)));
}

#[test]
fn no_debug_session_outlives_the_helper() {
    let mut helper = Helper::start("outlive");
    let (session, pid) = helper.start_session(json!({ "args": ["--linger"] }));
    let grandchild = helper.request(&session, 1, "spawn", Value::Null)["body"]["pid"]
        .as_u64()
        .unwrap();
    drop(helper.stdin.take());
    let _ = helper.child.wait();
    assert!(gone_within(pid, Duration::from_secs(5)));
    assert!(gone_within(
        u32::try_from(grandchild).unwrap(),
        Duration::from_secs(5)
    ));
}

/// A real debugpy, when `JENNY_TEST_DEBUGPY_PYTHON` names a Python that can import it
/// (`JENNY_TEST_DEBUGPY_PATH`, if set, is put on its `PYTHONPATH`). Skips otherwise.
#[test]
fn a_real_debugpy_stops_at_a_breakpoint() {
    let Some(python) = std::env::var_os("JENNY_TEST_DEBUGPY_PYTHON") else {
        println!("skipped: JENNY_TEST_DEBUGPY_PYTHON is not set");
        return;
    };
    let mut helper = Helper::start("debugpy");
    let script = helper.root.join("app.py");
    std::fs::write(
        &script,
        "def add(a, b):\n    total = a + b\n    return total\n\nprint(add(2, 3))\n",
    )
    .unwrap();
    let mut env = process_env();
    if let Some(path) = std::env::var_os("JENNY_TEST_DEBUGPY_PATH") {
        env["PYTHONPATH"] = json!(path.to_string_lossy());
    }
    let params =
        json!({ "program": PathBuf::from(python), "args": ["-m", "debugpy.adapter"], "env": env });
    let (session, _) = helper.start_session(params);
    let script_path = script.display().to_string();
    assert_eq!(
        helper.request(
            &session,
            1,
            "initialize",
            json!({ "adapterID": "debugpy", "linesStartAt1": true, "pathFormat": "path" })
        )["success"],
        json!(true)
    );
    let launch = json!({ "seq": 2, "type": "request", "command": "launch", "arguments": { "program": script_path, "cwd": helper.root(), "console": "internalConsole" } });
    helper.ok("dap.send", json!({ "session": session, "message": launch }));
    helper.wait_for("initialized", |frame| {
        frame["params"]["message"]["event"] == json!("initialized")
    });
    let breakpoints = helper.request(
        &session,
        3,
        "setBreakpoints",
        json!({ "source": { "path": script_path }, "breakpoints": [{ "line": 3 }] }),
    );
    assert_eq!(
        breakpoints["body"]["breakpoints"][0]["verified"],
        json!(true)
    );
    helper.request(&session, 4, "configurationDone", json!({}));
    let stopped = helper.wait_for("stopped", |frame| {
        frame["params"]["message"]["event"] == json!("stopped")
    });
    assert_eq!(
        stopped["params"]["message"]["body"]["reason"],
        json!("breakpoint")
    );
    let thread = stopped["params"]["message"]["body"]["threadId"].clone();
    let stack = helper.request(&session, 5, "stackTrace", json!({ "threadId": thread }));
    assert_eq!(stack["body"]["stackFrames"][0]["line"], json!(3));
    helper.request(
        &session,
        6,
        "disconnect",
        json!({ "terminateDebuggee": true }),
    );
    helper.ok("dap.stop", json!({ "session": session }));
    helper.event("dap.exit", &session);
}
