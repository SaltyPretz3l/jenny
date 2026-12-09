//! A stand-in debug adapter (and a stand-in debuggee) for `tests/dap.rs`.
//!
//! As an adapter it speaks Content-Length DAP frames on its standard streams. Arguments:
//! `--linger` (stays up after its input ends; a tree end is what stops it), `--sleep`
//! (does nothing for ten minutes; a grandchild for the tree tests).
//!
//! Requests by command: `initialize` (capabilities, then the `initialized` event),
//! `echo` (answers its arguments), `env` (`{ name }` -> its value and the number of
//! variables), `cwd`, `big` (`{ bytes }` -> a body that long), `ask` (a `runInTerminal`
//! request to the client before the answer), `spawn` (starts a sleeping copy of itself,
//! answers its pid), `crash` (exit code 3), `garbage` (bytes that are not a frame),
//! `disconnect` (answers; the adapter then leaves when its input ends). Anything else
//! answers `{ command }`.
//!
//! As a debuggee (`--program`): prints `out 1` and a split `é` to standard output, the
//! Node inspector line to standard error, then `--exit <code>` exits with that code and
//! anything else sleeps for ten minutes.

use std::io::{BufReader, Write};
use std::time::Duration;

use jenny_toolchain::lsp::frame::{self, Incoming};
use serde_json::{json, Value};

pub const INSPECTOR_ID: &str = "0f0e0d0c-0b0a-4908-8706-050403020100";

fn send(seq: &mut u64, message: Value) {
    *seq += 1;
    let mut message = message;
    message["seq"] = json!(*seq);
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(&frame::encode(message.to_string().as_bytes()));
    let _ = stdout.flush();
}

fn program(args: &[String]) {
    let mut stdout = std::io::stdout();
    let _ = stdout.write_all(b"out 1\n\xc3");
    let _ = stdout.flush();
    std::thread::sleep(Duration::from_millis(30));
    let _ = stdout.write_all(b"\xa9\n");
    let _ = stdout.flush();
    let mut stderr = std::io::stderr();
    let _ = writeln!(
        stderr,
        "Debugger listening on ws://127.0.0.1:43210/{INSPECTOR_ID}"
    );
    let _ = stderr.flush();
    if let Some(index) = args.iter().position(|arg| arg == "--exit") {
        let code = args
            .get(index + 1)
            .and_then(|text| text.parse().ok())
            .unwrap_or(0);
        std::process::exit(code);
    }
    std::thread::sleep(Duration::from_secs(600));
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |flag: &str| args.iter().any(|arg| arg == flag);
    if has("--sleep") {
        std::thread::sleep(Duration::from_secs(600));
        return;
    }
    // A debuggee is started as `<this> --inspect-brk=127.0.0.1:0 script --program ...`.
    if has("--program") {
        program(&args);
        return;
    }
    let mut seq = 0u64;
    let mut reader = BufReader::new(std::io::stdin().lock());
    while let Incoming::Body(body) = frame::read_frame(&mut reader) {
        let Ok(Value::Object(message)) = serde_json::from_slice::<Value>(&body) else {
            continue;
        };
        let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "response" {
            // The client's answer to `ask`: say that it arrived.
            let event = json!({ "type": "event", "event": "answered", "body": { "request_seq": message.get("request_seq"), "success": message.get("success") } });
            send(&mut seq, event);
            continue;
        }
        let command = message
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let request_seq = message.get("seq").cloned().unwrap_or(Value::Null);
        let arguments = message.get("arguments").cloned().unwrap_or(Value::Null);
        let number = |key: &str| arguments.get(key).and_then(Value::as_u64).unwrap_or(0) as usize;
        let body = match command.as_str() {
            "initialize" => json!({ "supportsConfigurationDoneRequest": true }),
            "echo" => arguments.clone(),
            "env" => {
                let name = arguments.get("name").and_then(Value::as_str).unwrap_or("");
                json!({ "value": std::env::var(name).ok(), "count": std::env::vars_os().count() })
            }
            "cwd" => {
                json!({ "cwd": std::env::current_dir().ok().map(|dir| dir.display().to_string()) })
            }
            "big" => json!({ "text": "x".repeat(number("bytes")) }),
            "ask" => {
                let ask = json!({ "type": "request", "command": "runInTerminal", "arguments": { "args": ["x"] } });
                send(&mut seq, ask);
                Value::Null
            }
            "spawn" => {
                let child = std::env::current_exe()
                    .ok()
                    .and_then(|exe| std::process::Command::new(exe).arg("--sleep").spawn().ok());
                json!({ "pid": child.map(|child| child.id()) })
            }
            "crash" => std::process::exit(3),
            "garbage" => {
                let mut stdout = std::io::stdout().lock();
                let _ = stdout.write_all(b"this is not a frame\r\n\r\n");
                let _ = stdout.flush();
                continue;
            }
            other => json!({ "command": other }),
        };
        send(
            &mut seq,
            json!({ "type": "response", "request_seq": request_seq, "success": true, "command": command, "body": body }),
        );
        if command == "initialize" {
            send(&mut seq, json!({ "type": "event", "event": "initialized" }));
        }
    }
    if has("--linger") {
        // Input ended; an adapter that will not leave is what the tree end is for.
        std::thread::sleep(Duration::from_secs(600));
    }
}
