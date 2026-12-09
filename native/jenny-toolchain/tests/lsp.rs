//! Row 224 slice C1: the language-server host, driven through the built helper against
//! the stand-in server in `tests/support/fake_lsp.rs`.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(20);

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
        let root = std::env::temp_dir().join(format!("jenny-tc-lsp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
            // A name of the helper's own that no server may see.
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
        let ready = helper.wait_for("the ready event", |frame| frame["event"] == json!("ready"));
        assert_eq!(ready["params"]["protocol"], json!(1));
        helper
    }

    fn root(&self) -> String {
        self.root.display().to_string()
    }

    /// The first frame, kept or new, that `wanted` accepts; the rest stay kept in order.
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

    fn post(&mut self, method: &str, params: Value) -> u64 {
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
        let id = self.post(method, params);
        self.reply(id)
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

    /// Opens a stand-in server for `language` with `flags`; returns `(session, pid)`.
    fn open(&mut self, language: &str, flags: &[&str], extra: Value) -> (String, u32) {
        let mut params = json!({
            "root": self.root(), "language": language,
            "program": env!("CARGO_BIN_EXE_fake-lsp"), "args": flags,
            "env": server_env(),
        });
        for (key, value) in extra.as_object().cloned().unwrap_or_default() {
            params[key] = value;
        }
        let result = self.ok("lsp.open", params);
        (
            result["session"].as_str().unwrap().to_owned(),
            u32::try_from(result["pid"].as_u64().unwrap()).unwrap(),
        )
    }

    fn tell(&mut self, session: &str, message: Value) {
        self.ok(
            "lsp.send",
            json!({ "session": session, "message": message }),
        );
    }

    /// Sends a request to the server and returns its answer message.
    fn ask(&mut self, session: &str, id: u64, method: &str, params: Value) -> Value {
        self.tell(
            session,
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        );
        self.answer(session, id)
    }

    fn answer(&mut self, session: &str, id: u64) -> Value {
        let event = self.wait_for("the server's answer", |frame| {
            frame["event"] == json!("lsp.message")
                && frame["params"]["session"] == json!(session)
                && frame["params"]["message"]["id"] == json!(id)
                && frame["params"]["message"].get("method").is_none()
        });
        event["params"]["message"].clone()
    }

    fn event(&mut self, name: &str, session: &str) -> Value {
        let event = self.wait_for(name, |frame| {
            frame["event"] == json!(name) && frame["params"]["session"] == json!(session)
        });
        event["params"].clone()
    }

    fn kept_messages(&self, session: &str) -> Vec<Value> {
        self.kept
            .iter()
            .filter(|frame| {
                frame["event"] == json!("lsp.message")
                    && frame["params"]["session"] == json!(session)
            })
            .map(|frame| frame["params"]["message"].clone())
            .collect()
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// What a server is started with: one marker and, on Windows, what a process needs to load.
fn server_env() -> Value {
    let mut env = json!({ "JT_SERVER": "yes" });
    for name in ["SystemRoot", "PATH", "Path", "TEMP", "TMP"] {
        if let Ok(value) = std::env::var(name) {
            env[name] = json!(value);
        }
    }
    env
}

/// Whether a process id is still running, asked of the system's own tools.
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

#[test]
fn a_server_gets_exactly_its_environment_and_the_root_as_its_folder() {
    let mut helper = Helper::start("env");
    let (session, pid) = helper.open("fake", &["--hello"], json!({}));
    let hello = helper.wait_for("the hello notification", |frame| {
        frame["params"]["message"]["method"] == json!("test/hello")
    });
    assert_eq!(hello["params"]["message"]["params"]["pid"], json!(pid));
    assert_eq!(
        helper.ask(&session, 1, "echo", json!({ "a": [1, "two"] }))["result"],
        json!({ "a": [1, "two"] })
    );
    assert_eq!(
        helper.ask(&session, 2, "env", json!({ "name": "JT_SERVER" }))["result"]["value"],
        json!("yes")
    );
    let foreign = helper.ask(&session, 3, "env", json!({ "name": "JT_HELPER_ONLY" }));
    assert_eq!(
        foreign["result"]["value"],
        Value::Null,
        "the helper's own environment is not inherited"
    );
    let cwd = helper.ask(&session, 4, "cwd", Value::Null)["result"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        std::fs::canonicalize(cwd).unwrap(),
        std::fs::canonicalize(&helper.root).unwrap()
    );
    assert!(!helper.ask(&session, 5, "cwd", Value::Null)["result"]
        .as_str()
        .unwrap()
        .starts_with(r"\\?\"));
}

#[test]
fn one_server_per_root_and_language_and_four_at_most() {
    let mut helper = Helper::start("limit");
    let (first, pid) = helper.open("one", &[], json!({}));
    let again = helper.ok(
        "lsp.open",
        json!({ "root": helper.root(), "language": "one", "program": env!("CARGO_BIN_EXE_fake-lsp") }),
    );
    assert_eq!(
        again,
        json!({ "session": first, "pid": pid, "existing": true })
    );
    let mut sessions = vec![first];
    for language in ["two", "three", "four"] {
        sessions.push(helper.open(language, &[], json!({})).0);
    }
    sessions.dedup();
    assert_eq!(sessions.len(), 4);
    let fifth = json!({ "root": helper.root(), "language": "five", "program": env!("CARGO_BIN_EXE_fake-lsp"), "env": server_env() });
    assert_eq!(helper.code("lsp.open", fifth.clone()), "too_many_servers");
    // A closed server makes room.
    helper.ok("lsp.close", json!({ "session": sessions[1] }));
    assert_eq!(
        helper.event("lsp.exit", &sessions[1])["reason"],
        json!("closed")
    );
    assert_eq!(helper.ok("lsp.open", fifth)["existing"], json!(false));
}

#[test]
fn close_asks_first_and_the_shutdown_answer_stays_with_the_helper() {
    let mut helper = Helper::start("close");
    let (session, pid) = helper.open("fake", &[], json!({}));
    helper.ask(&session, 1, "echo", json!(1));
    let started = Instant::now();
    helper.ok("lsp.close", json!({ "session": session }));
    let exit = helper.event("lsp.exit", &session);
    assert_eq!(exit["reason"], json!("closed"));
    assert_eq!(exit["code"], json!(0), "the server left on `exit`");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "no grace was needed"
    );
    assert!(
        helper.kept_messages(&session).is_empty(),
        "{:?}",
        helper.kept_messages(&session)
    );
    assert!(gone_within(pid, Duration::from_secs(3)));
    assert_eq!(
        helper.code("lsp.send", json!({ "session": session, "message": {} })),
        "unknown_session"
    );
    assert_eq!(
        helper.code("lsp.close", json!({ "session": session })),
        "unknown_session"
    );
}

#[test]
fn a_server_that_will_not_leave_is_ended_with_everything_it_started() {
    let mut helper = Helper::start("stubborn");
    let (session, pid) = helper.open("fake", &["--ignore-exit"], json!({}));
    let child = helper.ask(&session, 1, "spawn", Value::Null)["result"]["pid"]
        .as_u64()
        .unwrap();
    let child = u32::try_from(child).unwrap();
    assert!(running(child));
    let started = Instant::now();
    helper.ok("lsp.close", json!({ "session": session }));
    let exit = helper.event("lsp.exit", &session);
    assert_eq!(exit["reason"], json!("closed"));
    assert_eq!(exit["code"], Value::Null, "it was ended, it did not exit");
    assert!(
        started.elapsed() >= Duration::from_millis(1500),
        "the grace was given"
    );
    assert!(gone_within(pid, Duration::from_secs(3)));
    assert!(
        gone_within(child, Duration::from_secs(3)),
        "the grandchild went with it"
    );
}

#[test]
fn an_exit_is_reported_once_with_its_reason() {
    let mut helper = Helper::start("exit");
    let (crashing, _) = helper.open("crash", &[], json!({}));
    helper.tell(
        &crashing,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "crash" }),
    );
    let exit = helper.event("lsp.exit", &crashing);
    assert_eq!(
        (exit["reason"].clone(), exit["code"].clone()),
        (json!("crashed"), json!(3))
    );

    let (clean, _) = helper.open("clean", &["--die", "0"], json!({}));
    let exit = helper.event("lsp.exit", &clean);
    assert_eq!(
        (exit["reason"].clone(), exit["code"].clone()),
        (json!("exited"), json!(0))
    );

    // The same root and language can be opened again afterwards, as a new session.
    let (reopened, _) = helper.open("crash", &[], json!({}));
    assert_ne!(reopened, crashing);
    assert_eq!(
        helper.ask(&reopened, 1, "echo", json!("back"))["result"],
        json!("back")
    );
    assert!(
        helper
            .kept
            .iter()
            .all(|frame| frame["event"] != json!("lsp.exit")),
        "{:?}",
        helper.kept
    );
}

#[test]
fn an_idle_server_is_stopped() {
    let mut helper = Helper::start("idle");
    let (session, pid) = helper.open("fake", &[], json!({ "idleMs": 1000 }));
    let started = Instant::now();
    let exit = helper.event("lsp.exit", &session);
    assert_eq!(exit["reason"], json!("idle"));
    assert!(started.elapsed() >= Duration::from_millis(900));
    assert!(gone_within(pid, Duration::from_secs(3)));
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn a_server_over_its_memory_limit_is_stopped_with_the_figure() {
    let mut helper = Helper::start("memory");
    let (session, pid) = helper.open("fake", &[], json!({ "memoryLimitMb": 64 }));
    assert_eq!(
        helper.ask(&session, 1, "alloc", json!({ "mb": 200 }))["result"]["held"],
        json!(1)
    );
    let exit = helper.event("lsp.exit", &session);
    assert_eq!(exit["reason"], json!("memory"));
    assert!(exit["memoryMb"].as_u64().unwrap() >= 64, "{exit}");
    assert!(gone_within(pid, Duration::from_secs(3)));
    // A server under its limit is left alone for longer than one look.
    let (calm, _) = helper.open("calm", &[], json!({ "memoryLimitMb": 512 }));
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(
        helper.ask(&calm, 1, "echo", json!("still here"))["result"],
        json!("still here")
    );
}

#[test]
fn messages_survive_slow_pipes_line_breaks_and_a_flood() {
    let mut helper = Helper::start("frames");
    let (session, _) = helper.open("fake", &["--trickle"], json!({}));
    assert_eq!(
        helper.ask(&session, 1, "pretty", Value::Null)["result"]["lines"],
        json!("a\nb")
    );
    assert_eq!(
        helper.ask(&session, 2, "echo", json!("é ☃"))["result"],
        json!("é ☃")
    );
    helper.tell(
        &session,
        json!({ "jsonrpc": "2.0", "id": 3, "method": "notify", "params": { "n": 1 } }),
    );
    let note = helper.wait_for("the notification", |frame| {
        frame["params"]["message"]["method"] == json!("test/note")
    });
    assert_eq!(note["params"]["message"]["params"], json!({ "n": 1 }));
    helper.answer(&session, 3);

    // More lines than the helper's output queue holds, with standard error filling too.
    let (fast, _) = helper.open("fast", &[], json!({}));
    helper.tell(
        &fast,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "stderr", "params": { "bytes": 1_048_576 } }),
    );
    helper.answer(&fast, 1);
    helper.tell(
        &fast,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "flood", "params": { "count": 2000 } }),
    );
    helper.answer(&fast, 2);
    let flood: Vec<u64> = helper
        .kept_messages(&fast)
        .iter()
        .filter(|message| message["method"] == json!("test/flood"))
        .map(|message| message["params"]["index"].as_u64().unwrap())
        .collect();
    assert_eq!(
        flood,
        (0..2000).collect::<Vec<u64>>(),
        "every message, in order"
    );
}

#[test]
fn a_request_from_the_server_and_its_answer_pass_both_ways() {
    let mut helper = Helper::start("ask");
    let (session, _) = helper.open("fake", &[], json!({}));
    helper.tell(
        &session,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "ask" }),
    );
    let asked = helper.wait_for("the server's request", |frame| {
        frame["params"]["message"]["method"] == json!("workspace/configuration")
    });
    assert_eq!(asked["params"]["message"]["id"], json!("srv-1"));
    helper.tell(
        &session,
        json!({ "jsonrpc": "2.0", "id": "srv-1", "result": [null] }),
    );
    let heard = helper.wait_for("the server's word that it got the answer", |frame| {
        frame["params"]["message"]["method"] == json!("test/answered")
    });
    assert_eq!(
        heard["params"]["message"]["params"],
        json!({ "id": "srv-1", "result": [null] })
    );
}

#[test]
fn what_the_line_channel_cannot_carry_is_answered_or_reported_not_passed() {
    let mut helper = Helper::start("big");
    let (session, _) = helper.open("fake", &[], json!({}));
    let answer = helper.ask(&session, 1, "big", json!({ "bytes": 1_200_000 }));
    assert_eq!(answer["error"]["data"]["jenny"], json!("too_large"));
    assert!(answer.get("result").is_none());
    // Under the cap it passes whole, and the stream is still in step afterwards.
    let answer = helper.ask(&session, 2, "big", json!({ "bytes": 900_000 }));
    assert_eq!(answer["result"].as_str().unwrap().len(), 900_000);
    assert_eq!(
        helper.ask(&session, 3, "echo", json!(3))["result"],
        json!(3)
    );
}

#[test]
fn a_server_that_breaks_the_framing_is_stopped() {
    let mut helper = Helper::start("garbage");
    let (session, pid) = helper.open("fake", &[], json!({}));
    helper.tell(
        &session,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "garbage" }),
    );
    let exit = helper.event("lsp.exit", &session);
    assert_eq!(exit["reason"], json!("protocol"));
    assert!(gone_within(pid, Duration::from_secs(3)));
}

#[test]
fn a_slow_method_does_not_hold_a_servers_messages() {
    // A setup script that sleeps: the capture is the slow method.
    let (shell, file, script) = if cfg!(windows) {
        (
            "powershell",
            "slow.ps1",
            "Start-Sleep -Milliseconds 2500\n$env:JT_SLOW = 'done'\n",
        )
    } else {
        ("bash", "slow.sh", "sleep 2.5\nexport JT_SLOW=done\n")
    };
    let mut helper = Helper::start("slow");
    std::fs::write(helper.root.join(file), script).unwrap();
    let base: serde_json::Map<String, Value> = std::env::vars()
        .map(|(name, value)| (name, json!(value)))
        .collect();
    let (session, _) = helper.open("fake", &[], json!({}));
    let capture = helper.post(
        "env.capture",
        json!({
            "root": helper.root(), "kind": "script", "path": file, "shell": shell, "args": [],
            "sha256": jenny_toolchain::sha256::hex(script.as_bytes()), "base": base,
        }),
    );
    let started = Instant::now();
    for id in 1..=3u64 {
        assert_eq!(
            helper.ask(&session, id, "echo", json!(id))["result"],
            json!(id)
        );
    }
    assert_eq!(helper.ok("ping", json!({}))["protocol"], json!(1));
    assert!(
        started.elapsed() < Duration::from_millis(2000),
        "answered while the script slept"
    );
    assert!(
        helper
            .kept
            .iter()
            .all(|frame| frame["id"] != json!(capture)),
        "the capture has not answered yet"
    );
    let reply = helper.reply(capture);
    if reply["ok"] == json!(true) {
        assert!(reply["result"]["names"]
            .as_array()
            .unwrap()
            .contains(&json!("JT_SLOW")));
    } else {
        // No such shell here: the point above (nothing waited on it) still held.
        println!(
            "skipped the capture's own result: {}",
            reply["error"]["code"]
        );
    }
}

#[test]
fn no_server_outlives_the_helper() {
    for how in ["end of input", "shutdown"] {
        let mut helper = Helper::start("outlive");
        let (session, pid) = helper.open("fake", &["--ignore-exit"], json!({}));
        let child = helper.ask(&session, 1, "spawn", Value::Null)["result"]["pid"]
            .as_u64()
            .unwrap();
        let child = u32::try_from(child).unwrap();
        if how == "shutdown" {
            assert_eq!(helper.call("shutdown", json!({}))["ok"], json!(true));
        }
        drop(helper.stdin.take());
        let status = helper.child.wait().unwrap();
        assert_eq!(status.code(), Some(0), "{how}");
        assert!(
            gone_within(pid, Duration::from_secs(3)),
            "{how}: the server"
        );
        assert!(
            gone_within(child, Duration::from_secs(3)),
            "{how}: its child"
        );
    }
}

/// A real clangd, when one is named by `JENNY_TEST_CLANGD` or found on PATH.
fn clangd() -> Result<PathBuf, String> {
    if let Some(named) = std::env::var_os("JENNY_TEST_CLANGD") {
        let path = PathBuf::from(named);
        return if path.is_file() {
            Ok(path)
        } else {
            Err("JENNY_TEST_CLANGD does not name a file".into())
        };
    }
    let name = if cfg!(windows) {
        "clangd.exe"
    } else {
        "clangd"
    };
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| "clangd is not on PATH and JENNY_TEST_CLANGD is not set".into())
}

#[test]
fn a_real_clangd_initializes_and_reports_a_type_error() {
    let program = match clangd() {
        Ok(program) => program,
        Err(reason) => {
            println!("skipped: {reason}");
            return;
        }
    };
    let mut helper = Helper::start("clangd");
    let source = "int main() {\n  int broken = \"text\";\n  return broken;\n}\n";
    std::fs::write(helper.root.join("main.cpp"), source).unwrap();
    let env: serde_json::Map<String, Value> = std::env::vars()
        .map(|(name, value)| (name, json!(value)))
        .collect();
    let opened = helper.ok(
        "lsp.open",
        json!({ "root": helper.root(), "language": "cpp", "program": program, "args": ["--log=error"], "env": env }),
    );
    let session = opened["session"].as_str().unwrap().to_owned();
    let initialized = helper.ask(
        &session,
        1,
        "initialize",
        json!({ "processId": null, "rootUri": null, "capabilities": {} }),
    );
    assert!(
        initialized["result"]["capabilities"]["hoverProvider"].is_boolean()
            || initialized["result"]["capabilities"]["hoverProvider"].is_object()
    );
    helper.tell(
        &session,
        json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
    );
    let uri = format!(
        "file:///{}",
        helper
            .root
            .join("main.cpp")
            .display()
            .to_string()
            .replace('\\', "/")
            .trim_start_matches('/')
    );
    helper.tell(
        &session,
        json!({ "jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
            "textDocument": { "uri": uri, "languageId": "cpp", "version": 1, "text": source },
        } }),
    );
    let diagnostics = helper.wait_for("clangd's diagnostics", |frame| {
        frame["params"]["message"]["method"] == json!("textDocument/publishDiagnostics")
            && frame["params"]["message"]["params"]["diagnostics"]
                .as_array()
                .is_some_and(|list| !list.is_empty())
    });
    let first = &diagnostics["params"]["message"]["params"]["diagnostics"][0];
    assert_eq!(first["range"]["start"]["line"], json!(1));
    helper.ok("lsp.close", json!({ "session": session }));
    assert_eq!(
        helper.event("lsp.exit", &session)["reason"],
        json!("closed")
    );
}
