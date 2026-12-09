//! Row 224 slice C5: the debug host.
//!
//! Like the language-server host ([`crate::lsp`]) the helper supervises and does not speak
//! for the editor: Electron sends each Debug Adapter Protocol message as it is
//! (`dap.send`) and receives each of the adapter's as an event (`dap.message`), so
//! `initialize`, `launch`, breakpoints and stepping stay where the debugger's state
//! lives. One debug session runs at a time.
//!
//! Two kinds of session (`mode`):
//! - `adapter`: a DAP adapter on standard input and output (debugpy, lldb-dap, gdb's DAP
//!   mode). It starts the program it debugs itself, inside the session's process tree.
//! - `inspector`: Node.js started as `node --inspect-brk=127.0.0.1:0 <script> ...` with no
//!   adapter; Electron speaks the inspector's own protocol to it over a loopback
//!   WebSocket. The helper passes the program's output on as `dap.output` and the
//!   inspector's address as `dap.inspector`. The inspector flag must be exactly that,
//!   first, and the only one, and `NODE_OPTIONS` is refused, so no other address can be
//!   opened.
//!
//! Methods:
//! - `dap.start { root, program, args?, env?, mode?, cwd?, memoryLimitMb? }` ->
//!   `{ session, pid }`. `cwd` (default `root`) must lie inside `root` once links are
//!   resolved. No memory limit unless one is given: the program under the debugger is in
//!   the tree.
//! - `dap.send { session, message }` -> `{}` (an adapter session only).
//! - `dap.stop { session }` -> `{}`. An adapter's standard input is closed (the editor has
//!   sent `disconnect`), it is given a short grace, then its tree is ended; a program's
//!   tree is ended at once. `dap.exit` follows.
//!
//! Events: `dap.message { session, message }`, `dap.dropped { session, reason, bytes,
//! method }`, `dap.output { session, category, text }`, `dap.inspector { session, port,
//! id }` and, once per session and last, `dap.exit { session, reason, code, memoryMb }`
//! with reason `closed`, `memory`, `protocol`, `exited` or `crashed` (a program's own
//! exit, whatever its code, is `exited`).
//!
//! No error message here carries a path, an argument or an environment value.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::dispatch::string_param;
use crate::lsp::session::{self, Handle, Protocol, SendError, Spec, Stop};
use crate::lsp::{bad, env_param, program_param, root_param, Outbox};
use crate::protocol::Failure;

/// The only inspector flag an `inspector` session may start Node with.
pub const INSPECTOR_FLAG: &str = "--inspect-brk=127.0.0.1:0";
const MAX_ARGS: usize = 256;
const MAX_ARG_BYTES: usize = 4096;
const MEMORY_MB_RANGE: (u64, u64) = (32, 256 * 1024);

#[derive(Default)]
struct Inner {
    next: u64,
    session: Option<Handle>,
    closing: bool,
}

/// The debug session of one helper process.
pub struct Host {
    outbox: Outbox,
    inner: Arc<Mutex<Inner>>,
}

fn unknown_session() -> Failure {
    Failure::new("unknown_session", "That debug session is not running.")
}

fn mode_param(params: &Map<String, Value>) -> Result<Protocol, Failure> {
    match params.get("mode") {
        None | Some(Value::Null) => Ok(Protocol::Dap),
        Some(Value::String(mode)) if mode == "adapter" => Ok(Protocol::Dap),
        Some(Value::String(mode)) if mode == "inspector" => Ok(Protocol::Program),
        Some(_) => Err(bad("`mode` must be `adapter` or `inspector`.")),
    }
}

fn args_param(params: &Map<String, Value>) -> Result<Vec<String>, Failure> {
    let items = match params.get("args") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) if items.len() <= MAX_ARGS => items,
        Some(_) => return Err(bad("`args` must be a short list of strings.")),
    };
    items
        .iter()
        .map(|item| match item.as_str() {
            Some(text) if text.len() <= MAX_ARG_BYTES && !text.contains('\0') => {
                Ok(text.to_owned())
            }
            _ => Err(bad("`args` must be a short list of strings.")),
        })
        .collect()
}

/// An inspector session starts Node with exactly [`INSPECTOR_FLAG`] and then the script:
/// no other Node option (so no second inspector address) and no `NODE_OPTIONS`.
fn check_inspector(args: &[String], env: &[(String, String)]) -> Result<(), Failure> {
    let refused = || {
        Failure::new(
            "bad_inspector",
            "A Node.js debug session starts Node with its debugger on this computer only.",
        )
    };
    let script_follows = args.get(1).is_some_and(|script| !script.starts_with('-'));
    if args.first().map(String::as_str) != Some(INSPECTOR_FLAG) || !script_follows {
        return Err(refused());
    }
    if env
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("NODE_OPTIONS"))
    {
        return Err(refused());
    }
    Ok(())
}

/// The working folder: `root` itself, or a folder inside it once links are resolved.
fn cwd_param(params: &Map<String, Value>, root: &PathBuf) -> Result<PathBuf, Failure> {
    let outside = || Failure::new("bad_cwd", "The working folder must be inside the project.");
    match params.get("cwd") {
        None | Some(Value::Null) => Ok(root.clone()),
        Some(Value::String(cwd)) if !cwd.contains('\0') && PathBuf::from(cwd).is_absolute() => {
            match std::fs::canonicalize(cwd) {
                Ok(real) if real.is_dir() && real.starts_with(root) => Ok(real),
                _ => Err(outside()),
            }
        }
        Some(_) => Err(outside()),
    }
}

fn memory_param(params: &Map<String, Value>) -> Result<Option<u64>, Failure> {
    match params.get("memoryLimitMb") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(|mb| Some(mb.clamp(MEMORY_MB_RANGE.0, MEMORY_MB_RANGE.1) * 1024 * 1024))
            .ok_or_else(|| bad("A limit must be a whole number.")),
    }
}

impl Host {
    pub fn new(outbox: Outbox) -> Self {
        Self {
            outbox,
            inner: Arc::new(Mutex::new(Inner::default())),
        }
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>, Failure> {
        self.inner
            .lock()
            .map_err(|_| Failure::new("server_unavailable", "The debug host has failed."))
    }

    pub fn start(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let protocol = mode_param(params)?;
        let noun = protocol.noun();
        let root = root_param(params)?;
        let program = program_param(
            params,
            if protocol == Protocol::Program {
                "Node.js"
            } else {
                noun
            },
        )?;
        let args = args_param(params)?;
        let env = env_param(params)?;
        if protocol == Protocol::Program {
            check_inspector(&args, &env)?;
        }
        let cwd = crate::paths::shell_path(&cwd_param(params, &root)?)?;
        let memory_limit_bytes = memory_param(params)?;

        let mut inner = self.lock()?;
        if inner.closing {
            return Err(Failure::new(
                "server_unavailable",
                "The helper is shutting down.",
            ));
        }
        if inner.session.is_some() {
            return Err(Failure::new(
                "debug_busy",
                "A debug session is already running.",
            ));
        }
        inner.next += 1;
        let id = format!("dap-{}", inner.next);
        let spec = Spec {
            protocol,
            program,
            args,
            env,
            root: cwd,
            idle: None,
            memory_limit_bytes,
        };
        let registry = Arc::clone(&self.inner);
        let gone = id.clone();
        let on_exit = Box::new(move || {
            if let Ok(mut inner) = registry.lock() {
                if inner
                    .session
                    .as_ref()
                    .is_some_and(|session| session.id == gone)
                {
                    inner.session = None;
                }
            }
        });
        // Started under the lock: the supervisor's `on_exit` waits for it, so a process
        // that dies at once is still cleared after it was set.
        let handle = session::start(spec, id.clone(), id.clone(), self.outbox.clone(), on_exit)?;
        let pid = handle.pid;
        inner.session = Some(handle);
        Ok(json!({ "session": id, "pid": pid }))
    }

    pub fn send(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let id = string_param(params, "session")?;
        let Some(Value::Object(message)) = params.get("message") else {
            return Err(bad("`message` must be an object."));
        };
        let body = Value::Object(message.clone()).to_string();
        let inner = self.lock()?;
        let session = inner
            .session
            .as_ref()
            .filter(|session| session.id == id)
            .ok_or_else(unknown_session)?;
        if session.protocol == Protocol::Program {
            return Err(Failure::new(
                "not_an_adapter",
                "A Node.js session takes no adapter messages.",
            ));
        }
        match session.send(body.as_bytes()) {
            Ok(()) => Ok(json!({})),
            Err(SendError::Busy) => Err(Failure::new(
                "server_busy",
                "The debug adapter is not reading; try again shortly.",
            )),
            Err(SendError::Gone) => Err(unknown_session()),
        }
    }

    pub fn stop(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let id = string_param(params, "session")?;
        let inner = self.lock()?;
        let session = inner
            .session
            .as_ref()
            .filter(|session| session.id == id)
            .ok_or_else(unknown_session)?;
        session.request_stop(Stop::Closed);
        Ok(json!({}))
    }

    /// Ends the session at once and waits, within `limit`, for its tree to be gone.
    /// Called when the helper is about to exit; no new session starts afterwards.
    pub fn stop_all(&self, limit: Duration) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.closing = true;
            if let Some(session) = &inner.session {
                session.request_stop(Stop::HelperExit);
            }
        }
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            match self.inner.lock() {
                Ok(inner) if inner.session.is_some() => {}
                _ => return,
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap()
    }

    fn host() -> Host {
        let (outbox, _events) = tokio::sync::mpsc::channel(8);
        Host::new(outbox)
    }

    fn here() -> String {
        std::env::current_dir().unwrap().display().to_string()
    }

    fn exe() -> String {
        std::env::current_exe().unwrap().display().to_string()
    }

    #[test]
    fn start_checks_every_part_before_anything_starts() {
        let host = host();
        let code = |value: Value| host.start(&params(value)).unwrap_err().code;
        let (root, program) = (here(), exe());
        assert_eq!(code(json!({})), "bad_params");
        assert_eq!(
            code(json!({ "root": "rel", "program": program })),
            "bad_root"
        );
        assert_eq!(
            code(json!({ "root": root, "program": "adapter" })),
            "bad_params"
        );
        assert_eq!(
            code(json!({ "root": root, "program": program, "mode": "attach" })),
            "bad_params"
        );
        for batch in ["adapter.cmd", "adapter.BAT"] {
            let path = std::env::temp_dir().join(batch);
            assert_eq!(
                code(json!({ "root": root, "program": path })),
                "unsupported_program"
            );
        }
        let base = json!({ "root": root, "program": program });
        let with = |key: &str, value: Value| {
            let mut all = params(base.clone());
            all.insert(key.to_owned(), value);
            host.start(&all).unwrap_err().code
        };
        assert_eq!(with("args", json!(vec!["x"; MAX_ARGS + 1])), "bad_params");
        assert_eq!(with("args", json!([1])), "bad_params");
        assert_eq!(with("env", json!({ "A=B": "1" })), "bad_params");
        assert_eq!(with("cwd", json!("relative")), "bad_cwd");
        assert_eq!(with("cwd", json!(std::env::temp_dir())), "bad_cwd");
        assert_eq!(with("memoryLimitMb", json!("lots")), "bad_params");
        assert!(host.inner.lock().unwrap().session.is_none());
    }

    #[test]
    fn an_inspector_session_opens_only_a_loopback_debugger() {
        let env = |pairs: &[(&str, &str)]| -> Vec<(String, String)> {
            pairs
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                .collect()
        };
        let args = |items: &[&str]| -> Vec<String> {
            items.iter().map(|item| (*item).to_owned()).collect()
        };
        assert!(check_inspector(
            &args(&[INSPECTOR_FLAG, "app.js", "--inspect=0.0.0.0"]),
            &env(&[("PATH", "x")])
        )
        .is_ok());
        for refused in [
            args(&[]),
            args(&["app.js"]),
            args(&[INSPECTOR_FLAG]),
            args(&["--inspect-brk=0.0.0.0:0", "app.js"]),
            args(&["--inspect=127.0.0.1:9229", "app.js"]),
            args(&[INSPECTOR_FLAG, "--inspect=0.0.0.0:9229", "app.js"]),
            args(&["--require=x", INSPECTOR_FLAG, "app.js"]),
        ] {
            assert_eq!(
                check_inspector(&refused, &[]).unwrap_err().code,
                "bad_inspector",
                "{refused:?}"
            );
        }
        let flagged = args(&[INSPECTOR_FLAG, "app.js"]);
        for name in ["NODE_OPTIONS", "node_options"] {
            assert_eq!(
                check_inspector(&flagged, &env(&[(name, "--inspect=0.0.0.0")]))
                    .unwrap_err()
                    .code,
                "bad_inspector"
            );
        }
    }

    #[test]
    fn send_and_stop_name_an_unknown_session() {
        let host = host();
        let send = host.send(&params(json!({ "session": "dap-9", "message": {} })));
        assert_eq!(send.unwrap_err().code, "unknown_session");
        let send = host.send(&params(json!({ "session": "dap-9", "message": [] })));
        assert_eq!(send.unwrap_err().code, "bad_params");
        let stop = host.stop(&params(json!({ "session": "dap-9" })));
        assert_eq!(stop.unwrap_err().code, "unknown_session");
    }

    #[test]
    fn memory_is_unlimited_unless_given_and_clamped_when_given() {
        assert_eq!(memory_param(&params(json!({}))).unwrap(), None);
        assert_eq!(
            memory_param(&params(json!({ "memoryLimitMb": 1 }))).unwrap(),
            Some(32 * 1024 * 1024)
        );
    }

    #[test]
    fn nothing_starts_once_the_host_is_stopping() {
        let host = host();
        host.stop_all(Duration::from_millis(50));
        let start = host.start(&params(json!({ "root": here(), "program": exe() })));
        assert_eq!(start.unwrap_err().code, "server_unavailable");
    }
}
