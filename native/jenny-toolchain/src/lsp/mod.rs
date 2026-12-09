//! Row 224 slice C1: the language-server host.
//!
//! The helper supervises; it does not speak for the editor. Electron sends each JSON-RPC
//! message as it is (`lsp.send`) and receives each of the server's as an event
//! (`lsp.message`), so `initialize`, document sync and every request stay where the
//! editor's state lives. What the helper owns is the process: start it with exactly the
//! environment it was handed, frame its streams, bound them, watch its idle time and the
//! memory of its whole process tree, and end that tree.
//!
//! Methods:
//! - `lsp.open { root, language, program, args?, env?, idleMs?, memoryLimitMb? }` ->
//!   `{ session, pid, existing }`. One server per root and language: a second open
//!   answers with the running session. At most [`MAX_SESSIONS`] run at once.
//! - `lsp.send { session, message }` -> `{}`. `message` is one JSON-RPC object.
//! - `lsp.close { session }` -> `{}`. The server is asked to shut down, given a short
//!   grace, then its tree is ended; `lsp.exit` follows.
//!
//! Events: `lsp.message { session, message }`, `lsp.dropped { session, reason, bytes,
//! method }` and, once per session and after its last message, `lsp.exit { session,
//! reason, code, memoryMb }` with reason `closed`, `idle`, `memory`, `protocol`, `exited`
//! or `crashed`. Restarting a crashed server is Electron's call: it holds the state a
//! restart has to replay.
//!
//! Nothing a server writes to standard error is passed on, and no error message here
//! carries a path, an argument or an environment value.

pub mod frame;
mod output;
pub mod relay;
pub(crate) mod session;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::dispatch::{base_param, string_param};
use crate::protocol::Failure;
use session::{Handle, Protocol, SendError, Spec, Stop};

/// Where event lines go: the helper's one writer of standard output.
pub type Outbox = tokio::sync::mpsc::Sender<String>;

/// The most servers running at once.
pub const MAX_SESSIONS: usize = 4;
const MAX_ARGS: usize = 256; // a server in a dev container starts through the CLI, with its arguments
const MAX_ARG_BYTES: usize = 4096;
const MAX_LANGUAGE_CHARS: usize = 64;
const DEFAULT_IDLE_MS: u64 = 10 * 60 * 1000;
const IDLE_MS_RANGE: (u64, u64) = (1000, 60 * 60 * 1000);
const DEFAULT_MEMORY_MB: u64 = 2048;
const MEMORY_MB_RANGE: (u64, u64) = (32, 64 * 1024);

#[derive(Default)]
struct Inner {
    next: u64,
    sessions: Vec<Handle>,
    closing: bool,
}

/// The sessions of one helper process.
pub struct Host {
    outbox: Outbox,
    inner: Arc<Mutex<Inner>>,
}

pub(crate) fn bad(message: &str) -> Failure {
    Failure::new("bad_params", message)
}

fn unknown_session() -> Failure {
    Failure::new("unknown_session", "That language server is not running.")
}

/// An optional whole number within `range`, or the default.
pub(crate) fn bounded(
    params: &Map<String, Value>,
    key: &str,
    default: u64,
    range: (u64, u64),
) -> Result<u64, Failure> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_u64()
            .map(|number| number.clamp(range.0, range.1))
            .ok_or_else(|| bad("A limit must be a whole number.")),
    }
}

/// A language name used in the session key: short, lower-case letters, digits, `+ - _ .`.
fn language_param(params: &Map<String, Value>) -> Result<&str, Failure> {
    let language = string_param(params, "language")?;
    let plain = !language.is_empty()
        && language.chars().count() <= MAX_LANGUAGE_CHARS
        && language.chars().all(|ch| {
            ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '+' | '-' | '_' | '.')
        });
    if plain {
        Ok(language)
    } else {
        Err(bad("`language` must be a short plain name."))
    }
}

/// The project folder: absolute, and a folder once links are resolved.
pub(crate) fn root_param(params: &Map<String, Value>) -> Result<PathBuf, Failure> {
    let root = string_param(params, "root")?;
    if !Path::new(root).is_absolute() {
        return Err(Failure::new(
            "bad_root",
            "The root must be an absolute path.",
        ));
    }
    match std::fs::canonicalize(root) {
        Ok(real) if real.is_dir() => Ok(real),
        _ => Err(Failure::new("bad_root", "The root is not a folder.")),
    }
}

/// The process's program: an absolute path to a file. A batch file is refused, because
/// starting one hands its arguments to `cmd.exe` to parse; Electron names the program a
/// shim would start instead. `noun` names the process in the errors.
pub(crate) fn program_param(params: &Map<String, Value>, noun: &str) -> Result<PathBuf, Failure> {
    let program = string_param(params, "program")?;
    let path = Path::new(program);
    if program.contains('\0') || !path.is_absolute() {
        return Err(bad("`program` must be an absolute path."));
    }
    let batch = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
        });
    if batch {
        return Err(Failure::new(
            "unsupported_program",
            format!("A batch file cannot be started as a {noun}."),
        ));
    }
    if !path.is_file() {
        return Err(Failure::new(
            "server_unavailable",
            format!("The {noun}'s program was not found."),
        ));
    }
    Ok(path.to_path_buf())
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

/// The server's whole environment. A name the system could not carry is refused.
pub(crate) fn env_param(params: &Map<String, Value>) -> Result<Vec<(String, String)>, Failure> {
    let mut renamed = params.clone();
    if let Some(env) = renamed.remove("env") {
        renamed.insert("base".to_owned(), env);
    } else {
        renamed.remove("base");
    }
    let env = base_param(&renamed).map_err(|_| bad("`env` must be an object of strings."))?;
    let valid = env.iter().all(|(name, value)| {
        !name.is_empty() && !name.contains(['=', '\0']) && !value.contains('\0')
    });
    if !valid {
        return Err(bad("`env` holds a name or value that cannot be passed."));
    }
    Ok(env.into_iter().collect())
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
            .map_err(|_| Failure::new("server_unavailable", "The language-server host has failed."))
    }

    pub fn open(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let language = language_param(params)?;
        let root = root_param(params)?;
        let program = program_param(params, "language server")?;
        let args = args_param(params)?;
        let env = env_param(params)?;
        let idle =
            Duration::from_millis(bounded(params, "idleMs", DEFAULT_IDLE_MS, IDLE_MS_RANGE)?);
        let memory_mb = bounded(params, "memoryLimitMb", DEFAULT_MEMORY_MB, MEMORY_MB_RANGE)?;
        let key = format!("{}\n{language}", root.display());
        let cwd = crate::paths::shell_path(&root)?;

        let mut inner = self.lock()?;
        if inner.closing {
            return Err(Failure::new(
                "server_unavailable",
                "The helper is shutting down.",
            ));
        }
        if let Some(running) = inner.sessions.iter().find(|session| session.key == key) {
            return Ok(json!({ "session": running.id, "pid": running.pid, "existing": true }));
        }
        if inner.sessions.len() >= MAX_SESSIONS {
            return Err(Failure::new(
                "too_many_servers",
                "Four language servers are already running.",
            ));
        }
        inner.next += 1;
        let id = format!("lsp-{}", inner.next);
        let spec = Spec {
            protocol: Protocol::Lsp,
            program,
            args,
            env,
            root: cwd,
            idle: Some(idle),
            memory_limit_bytes: Some(memory_mb.saturating_mul(1024 * 1024)),
        };
        let registry = Arc::clone(&self.inner);
        let gone = id.clone();
        let on_exit = Box::new(move || {
            if let Ok(mut inner) = registry.lock() {
                inner.sessions.retain(|session| session.id != gone);
            }
        });
        // Started under the lock: the supervisor's `on_exit` waits for it, so a server
        // that dies at once is still removed after it was added.
        let handle = session::start(spec, id.clone(), key, self.outbox.clone(), on_exit)?;
        let pid = handle.pid;
        inner.sessions.push(handle);
        Ok(json!({ "session": id, "pid": pid, "existing": false }))
    }

    pub fn send(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let id = string_param(params, "session")?;
        let Some(Value::Object(message)) = params.get("message") else {
            return Err(bad("`message` must be an object."));
        };
        let body = Value::Object(message.clone()).to_string();
        let inner = self.lock()?;
        let session = inner
            .sessions
            .iter()
            .find(|session| session.id == id)
            .ok_or_else(unknown_session)?;
        match session.send(body.as_bytes()) {
            Ok(()) => Ok(json!({})),
            Err(SendError::Busy) => Err(Failure::new(
                "server_busy",
                "The language server is not reading; try again shortly.",
            )),
            Err(SendError::Gone) => Err(unknown_session()),
        }
    }

    pub fn close(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let id = string_param(params, "session")?;
        let inner = self.lock()?;
        let session = inner
            .sessions
            .iter()
            .find(|session| session.id == id)
            .ok_or_else(unknown_session)?;
        session.request_stop(Stop::Closed);
        Ok(json!({}))
    }

    /// Ends every server at once and waits, within `limit`, for their trees to be gone.
    /// Called when the helper is about to exit; no new server starts afterwards.
    pub fn stop_all(&self, limit: Duration) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.closing = true;
            for session in &inner.sessions {
                session.request_stop(Stop::HelperExit);
            }
        }
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            match self.inner.lock() {
                Ok(inner) if !inner.sessions.is_empty() => {}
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
    fn open_checks_every_part_before_anything_starts() {
        let host = host();
        let code = |value: Value| host.open(&params(value)).unwrap_err().code;
        let (root, program) = (here(), exe());
        assert_eq!(code(json!({})), "bad_params");
        assert_eq!(
            code(json!({ "language": "Rust", "root": root, "program": program })),
            "bad_params"
        );
        assert_eq!(
            code(json!({ "language": "a b", "root": root, "program": program })),
            "bad_params"
        );
        assert_eq!(
            code(json!({ "language": "rust", "root": "rel", "program": program })),
            "bad_root"
        );
        assert_eq!(
            code(json!({ "language": "rust", "root": program, "program": program })),
            "bad_root"
        );
        assert_eq!(
            code(json!({ "language": "rust", "root": root, "program": "server" })),
            "bad_params"
        );
        let missing = std::env::temp_dir().join("jenny-tc-no-such-server");
        assert_eq!(
            code(json!({ "language": "rust", "root": root, "program": missing })),
            "server_unavailable"
        );
        for batch in ["server.cmd", "server.BAT"] {
            let path = std::env::temp_dir().join(batch);
            assert_eq!(
                code(json!({ "language": "rust", "root": root, "program": path })),
                "unsupported_program"
            );
        }
        let base = json!({ "language": "rust", "root": root, "program": program });
        let with = |key: &str, value: Value| {
            let mut all = params(base.clone());
            all.insert(key.to_owned(), value);
            host.open(&all).unwrap_err().code
        };
        assert_eq!(with("args", json!("one")), "bad_params");
        assert_eq!(with("args", json!([1])), "bad_params");
        assert_eq!(with("args", json!(["a\u{0}b"])), "bad_params");
        assert_eq!(with("args", json!(vec!["x"; MAX_ARGS + 1])), "bad_params");
        assert_eq!(with("env", json!([1])), "bad_params");
        assert_eq!(with("env", json!({ "A=B": "1" })), "bad_params");
        assert_eq!(with("env", json!({ "": "1" })), "bad_params");
        assert_eq!(with("env", json!({ "A": "x\u{0}" })), "bad_params");
        assert_eq!(with("idleMs", json!("soon")), "bad_params");
        assert_eq!(with("memoryLimitMb", json!(-1)), "bad_params");
        assert!(host.inner.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn send_and_close_name_an_unknown_session() {
        let host = host();
        let send = host.send(&params(json!({ "session": "lsp-9", "message": {} })));
        assert_eq!(send.unwrap_err().code, "unknown_session");
        let send = host.send(&params(json!({ "session": "lsp-9", "message": [] })));
        assert_eq!(send.unwrap_err().code, "bad_params");
        assert_eq!(
            host.close(&params(json!({ "session": "lsp-9" })))
                .unwrap_err()
                .code,
            "unknown_session"
        );
        assert_eq!(
            host.close(&params(json!({}))).unwrap_err().code,
            "bad_params"
        );
    }

    #[test]
    fn limits_are_clamped_not_refused() {
        let all = params(json!({ "idleMs": 1, "memoryLimitMb": 10_000_000 }));
        assert_eq!(
            bounded(&all, "idleMs", DEFAULT_IDLE_MS, IDLE_MS_RANGE).unwrap(),
            1000
        );
        assert_eq!(
            bounded(&all, "memoryLimitMb", DEFAULT_MEMORY_MB, MEMORY_MB_RANGE).unwrap(),
            64 * 1024
        );
        assert_eq!(bounded(&all, "absent", 7, (1, 9)).unwrap(), 7);
    }

    #[test]
    fn nothing_opens_once_the_host_is_stopping() {
        let host = host();
        host.stop_all(Duration::from_millis(50));
        let open = host.open(&params(
            json!({ "language": "rust", "root": here(), "program": exe() }),
        ));
        assert_eq!(open.unwrap_err().code, "server_unavailable");
    }
}
