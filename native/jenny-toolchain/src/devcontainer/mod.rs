//! Row 224 slice D1a: the dev container driver.
//!
//! The helper reads a project's `devcontainer.json` and drives the owner's own installed
//! `devcontainer` CLI and `docker` program; it never downloads either. Electron decides what
//! is trusted and finds the programs (absolute paths); the helper checks again what it is
//! handed. Four methods, all slow (they run off the read loop):
//!
//! - `devcontainer.read { root }`: the configuration, summarised for the owner to confirm.
//!   Runs nothing ([`config`], [`summary`]).
//! - `devcontainer.up { root, config, sha256, cli, idLabels, env, run, rebuild?,
//!   timeoutMs? }`: starts the container. The file is hashed first and a change since the
//!   owner confirmed it is `config_changed` before anything starts. The CLI's standard error
//!   becomes `devcontainer.log { run, text }` events; its last line of standard output is
//!   the result ([`up`]). One `up` at a time.
//! - `devcontainer.exec { root, cli, idLabels, env, command, remoteEnv?, timeoutMs? }`: one
//!   bounded, non-interactive command in the container ([`exec`]).
//! - `devcontainer.down { docker, env, containerId, idLabels, remove? }` stops one container,
//!   and only one that carries every label; `{ cancel: run }` ends a running `up` ([`down`]).
//!
//! No error message carries a path, an argument, an environment value or program output.
//! Everything a program prints is bounded, cleaned ([`text`]) and validated before it is
//! returned. Each program runs in a tree of its own that is ended on timeout, on cancel and
//! when the helper exits ([`process`]).
//!
//! The host is process-global (installed once by `main`), not a field of
//! [`crate::dispatch::Context`]: it holds one run slot and the helper's closing flag.

mod config;
mod down;
mod exec;
mod params;
mod process;
mod summary;
mod text;
mod up;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

pub use config::read;

use crate::lsp::Outbox;
use crate::protocol::Failure;

static HOST: OnceLock<Host> = OnceLock::new();

/// The `up` that is running, if any.
struct UpRun {
    run: String,
    cancel: Arc<AtomicBool>,
}

/// The dev container work of one helper process.
pub struct Host {
    outbox: Outbox,
    running: Mutex<Option<UpRun>>,
    closing: AtomicBool,
    /// Calls inside `up`, `exec` and `down`, so an exit can wait for their trees to end.
    active: AtomicUsize,
}

/// Counts one call as active until it ends.
struct Active<'a>(&'a Host);

impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Holds the `up` slot until the run ends.
struct Slot<'a> {
    host: &'a Host,
    cancel: Arc<AtomicBool>,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        if let Ok(mut running) = self.host.running.lock() {
            *running = None;
        }
    }
}

fn unavailable() -> Failure {
    Failure::new(
        "server_unavailable",
        "Dev containers are not available here.",
    )
}

/// Installs the host that [`up`], [`exec`] and [`down`] use; the first call wins.
pub fn install(outbox: Outbox) {
    let _ = HOST.set(Host::new(outbox));
}

/// Ends every run still going and waits for their trees, up to `limit`.
pub fn stop_all(limit: Duration) {
    if let Some(host) = HOST.get() {
        host.stop_all(limit);
    }
}

pub fn up(params: &Map<String, Value>) -> Result<Value, Failure> {
    HOST.get().ok_or_else(unavailable)?.up(params)
}

pub fn exec(params: &Map<String, Value>) -> Result<Value, Failure> {
    HOST.get().ok_or_else(unavailable)?.exec(params)
}

pub fn down(params: &Map<String, Value>) -> Result<Value, Failure> {
    HOST.get().ok_or_else(unavailable)?.down(params)
}

impl Host {
    fn new(outbox: Outbox) -> Self {
        Self {
            outbox,
            running: Mutex::new(None),
            closing: AtomicBool::new(false),
            active: AtomicUsize::new(0),
        }
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Option<UpRun>>, Failure> {
        self.running
            .lock()
            .map_err(|_| Failure::new("server_unavailable", "The dev container host has failed."))
    }

    /// Registers a call, unless the helper is shutting down.
    fn begin(&self) -> Result<Active<'_>, Failure> {
        self.active.fetch_add(1, Ordering::SeqCst);
        let active = Active(self);
        if self.closing.load(Ordering::SeqCst) {
            return Err(Failure::new(
                "server_unavailable",
                "The helper is shutting down.",
            ));
        }
        Ok(active)
    }

    /// Takes the one `up` slot for `run`, or `busy`.
    fn claim(&self, run: &str) -> Result<Slot<'_>, Failure> {
        let mut running = self.lock()?;
        if running.is_some() {
            return Err(Failure::new(
                "busy",
                "A dev container is already being started.",
            ));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *running = Some(UpRun {
            run: run.to_owned(),
            cancel: Arc::clone(&cancel),
        });
        Ok(Slot { host: self, cancel })
    }

    fn stop_all(&self, limit: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + limit;
        while self.active.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
