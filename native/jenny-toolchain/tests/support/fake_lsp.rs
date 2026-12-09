//! A stand-in language server for `tests/lsp.rs`. It speaks Content-Length frames on its
//! standard streams and misbehaves on request, so the host's bounds can be tested without
//! a real server.
//!
//! Arguments: `--hello` (a notification at start), `--ignore-exit` (stays up after
//! `shutdown`, `exit` and the end of input), `--die <code>` (exits at once), `--trickle`
//! (writes every frame a few bytes at a time), `--sleep` (does nothing for ten minutes; a
//! grandchild for the tree tests).
//!
//! Requests by method: `echo` (answers its params), `env` (`{ name }` -> its value and the
//! number of variables), `cwd`, `big` (`{ bytes }` -> a string that long), `pretty` (an
//! answer spread over lines), `notify` (a notification before the answer), `ask` (a
//! request to the client before the answer), `alloc` (`{ mb }`, held until exit),
//! `spawn` (starts a sleeping copy of itself, answers its pid), `stderr` (`{ bytes }` to
//! standard error), `flood` (`{ count }` notifications), `crash` (exit code 3),
//! `garbage` (bytes that are not a frame). Anything else answers `{ method }`.

use std::io::{BufReader, Write};
use std::time::Duration;

use jenny_toolchain::lsp::frame::{self, Incoming};
use serde_json::{json, Value};

struct Out {
    trickle: bool,
}

impl Out {
    fn raw(&self, bytes: &[u8]) {
        let mut stdout = std::io::stdout().lock();
        if self.trickle {
            for piece in bytes.chunks(3) {
                let _ = stdout.write_all(piece);
                let _ = stdout.flush();
                std::thread::sleep(Duration::from_micros(200));
            }
        } else {
            let _ = stdout.write_all(bytes);
            let _ = stdout.flush();
        }
    }

    fn message(&self, message: &Value) {
        self.raw(&frame::encode(message.to_string().as_bytes()));
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |flag: &str| args.iter().any(|arg| arg == flag);
    if has("--sleep") {
        std::thread::sleep(Duration::from_secs(600));
        return;
    }
    if let Some(index) = args.iter().position(|arg| arg == "--die") {
        let code = args
            .get(index + 1)
            .and_then(|text| text.parse().ok())
            .unwrap_or(1);
        std::process::exit(code);
    }
    let ignore_exit = has("--ignore-exit");
    let out = Out {
        trickle: has("--trickle"),
    };
    if has("--hello") {
        out.message(&json!({ "jsonrpc": "2.0", "method": "test/hello", "params": { "pid": std::process::id() } }));
    }
    let mut held: Vec<Vec<u8>> = Vec::new();
    let mut reader = BufReader::new(std::io::stdin().lock());
    while let Incoming::Body(body) = frame::read_frame(&mut reader) {
        let Ok(Value::Object(message)) = serde_json::from_slice::<Value>(&body) else {
            continue;
        };
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let Some(id) = message.get("id").cloned() else {
            if method == "exit" && !ignore_exit {
                std::process::exit(0);
            }
            continue;
        };
        if method.is_empty() {
            // An answer from the client to `ask`: say that it arrived.
            out.message(&json!({ "jsonrpc": "2.0", "method": "test/answered", "params": { "id": id, "result": message.get("result") } }));
            continue;
        }
        let number = |key: &str| params.get(key).and_then(Value::as_u64).unwrap_or(0) as usize;
        let result = match method {
            "echo" => params.clone(),
            "env" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                json!({ "value": std::env::var(name).ok(), "count": std::env::vars_os().count() })
            }
            "cwd" => json!(std::env::current_dir()
                .ok()
                .map(|dir| dir.display().to_string())),
            "big" => json!("x".repeat(number("bytes"))),
            "pretty" => {
                let answer = json!({ "jsonrpc": "2.0", "id": id, "result": { "lines": "a\nb" } });
                let text = serde_json::to_string_pretty(&answer).unwrap_or_default();
                out.raw(&frame::encode(text.as_bytes()));
                continue;
            }
            "notify" => {
                out.message(&json!({ "jsonrpc": "2.0", "method": "test/note", "params": params }));
                Value::Null
            }
            "ask" => {
                out.message(&json!({ "jsonrpc": "2.0", "id": "srv-1", "method": "workspace/configuration", "params": { "items": [{}] } }));
                Value::Null
            }
            "alloc" => {
                // Written to, so the pages are really resident.
                held.push(vec![7u8; number("mb") * 1024 * 1024]);
                json!({ "held": held.len() })
            }
            "spawn" => {
                let child = std::env::current_exe()
                    .ok()
                    .and_then(|exe| std::process::Command::new(exe).arg("--sleep").spawn().ok());
                json!({ "pid": child.map(|child| child.id()) })
            }
            "stderr" => {
                let _ = std::io::stderr().write_all(&vec![b'e'; number("bytes")]);
                Value::Null
            }
            "flood" => {
                for index in 0..number("count") {
                    out.message(&json!({ "jsonrpc": "2.0", "method": "test/flood", "params": { "index": index } }));
                }
                Value::Null
            }
            "crash" => std::process::exit(3),
            "garbage" => {
                out.raw(b"this is not a frame\r\n\r\n");
                continue;
            }
            other => json!({ "method": other }),
        };
        out.message(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }
    if ignore_exit {
        // Input ended; a server that will not leave is what the tree end is for.
        std::thread::sleep(Duration::from_secs(600));
    }
}
