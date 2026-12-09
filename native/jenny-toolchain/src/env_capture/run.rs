//! Runs one capture child: working directory the project root, environment exactly the
//! base plus the helper-private `__JENNY_TC_*` names, standard input empty, standard
//! error discarded, standard output read up to a cap. The child and everything it starts
//! are ended by handle or group id: a Job Object of the capture's own on Windows, a new
//! process group on other platforms. No process the capture started outlives the call.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::protocol::Failure;

/// The most standard output a capture may write.
pub const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

/// How long the output reader gets to finish once the tree has been ended. A process
/// that left the tree (a daemon in its own session, off Windows) can keep the pipe open;
/// the capture then fails instead of holding the helper's request loop.
const READER_GRACE: Duration = Duration::from_secs(2);

/// How often the wait loop looks at the child.
const POLL: Duration = Duration::from_millis(10);

/// What to start. The script path and its arguments travel as separate arguments or in
/// `env`, never spliced into command text; `raw` is the one exception, the `cmd` command
/// line, which the caller builds from checked parts.
pub struct Invocation {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub raw: Option<String>,
    pub env: Vec<(String, String)>,
    /// Base variables the shell is started without (the ones that would make it run a
    /// startup file before the first snapshot).
    pub unset: &'static [&'static str],
    /// A value unique to the call, set as [`TREE_VAR`] for the child: every process the
    /// script starts carries it, which is how one that left the group is still found.
    pub tree_mark: String,
}

/// The private variable that marks a capture's processes.
pub const TREE_VAR: &str = "__JENNY_TC_TREE";

fn same_name(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

/// Starts the child and returns its standard output once it exits 0.
pub fn run(
    invocation: &Invocation,
    cwd: &Path,
    base: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<Vec<u8>, Failure> {
    let mut command = Command::new(&invocation.program);
    command
        .args(&invocation.args)
        .current_dir(cwd)
        .env_clear()
        .envs(base.iter().filter(|(name, _)| {
            !invocation
                .unset
                .iter()
                .any(|dropped| same_name(name, dropped))
        }))
        .envs(invocation.env.iter().map(|(key, value)| (key, value)))
        .env(TREE_VAR, &invocation.tree_mark)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        if let Some(raw) = &invocation.raw {
            command.raw_arg(raw);
        }
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        // The shell ends with the helper even when the helper is killed outright. The
        // signal follows the thread that started the child: a capture starts on a
        // worker thread that stays inside this call until the shell has been reaped.
        #[cfg(target_os = "linux")]
        // SAFETY: the closure runs in the child between fork and exec and makes one
        // async-signal-safe system call; it allocates nothing and takes no lock.
        unsafe {
            command.pre_exec(|| {
                crate::containment::die_with_parent();
                Ok(())
            });
        }
    }
    // A raw command line exists only for cmd, which is refused before this off Windows.
    #[cfg(not(windows))]
    let _ = &invocation.raw;
    let tree = Tree::start(&mut command, &invocation.tree_mark)?;
    tree.finish(timeout)
}

/// The started child, the means to end its tree, and the reader of its output.
struct Tree {
    child: Child,
    #[cfg(windows)]
    job: crate::containment::CaptureJob,
    overflow: Arc<AtomicBool>,
    reader: Option<Receiver<Vec<u8>>>,
    #[cfg(target_os = "linux")]
    tree_mark: String,
}

impl Tree {
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    fn start(command: &mut Command, tree_mark: &str) -> Result<Self, Failure> {
        #[cfg(windows)]
        let job = crate::containment::CaptureJob::new().ok_or_else(uncontained)?;
        let mut child = command
            .spawn()
            .map_err(|_| Failure::new("shell_unavailable", "The shell could not be started."))?;
        #[cfg(windows)]
        if !job.assign(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(uncontained());
        }
        let overflow = Arc::new(AtomicBool::new(false));
        let reader = child.stdout.take().map(|stdout| {
            let overflow = Arc::clone(&overflow);
            let (sender, receiver) = mpsc::channel();
            std::thread::spawn(move || {
                let _ = sender.send(read_capped(stdout, &overflow));
            });
            receiver
        });
        Ok(Self {
            child,
            #[cfg(windows)]
            job,
            overflow,
            reader,
            #[cfg(target_os = "linux")]
            tree_mark: tree_mark.to_owned(),
        })
    }

    /// Ends the tree and waits for the shell. On Linux a process that left the group
    /// (`setsid`) is handed to the helper when its parent ends, and is ended here by the
    /// mark it carries. On macOS such a process is not found (a known limit).
    fn end(&mut self) {
        self.kill();
        let _ = self.child.wait();
        #[cfg(target_os = "linux")]
        crate::containment::kill_marked_orphans(TREE_VAR, &self.tree_mark, self.child.id());
    }

    /// Ends every process still in the tree.
    fn kill(&mut self) {
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        crate::containment::kill_process_group(self.child.id());
        #[cfg(not(any(windows, unix)))]
        let _ = self.child.kill();
    }

    /// What the reader kept, or `None` when the pipe was still open after the grace.
    fn output(&mut self) -> Option<Vec<u8>> {
        self.reader
            .take()
            .and_then(|reader| reader.recv_timeout(READER_GRACE).ok())
    }

    /// Waits for the child within `timeout`, then ends whatever it left running.
    fn finish(mut self, timeout: Duration) -> Result<Vec<u8>, Failure> {
        let deadline = Instant::now() + timeout;
        let status = loop {
            match self.child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => {}
                Err(_) => break Err(Failure::new("capture_failed", "The shell was lost.")),
            }
            if self.overflow.load(Ordering::SeqCst) {
                break Err(too_much());
            }
            if Instant::now() >= deadline {
                break Err(Failure::new(
                    "timeout",
                    "The setup script did not finish in time.",
                ));
            }
            std::thread::sleep(POLL);
        };
        // Whatever the outcome, nothing the script started may keep running: this also
        // closes the last copies of the output pipe, so the reader ends.
        self.end();
        let output = self.output();
        let status: ExitStatus = status?;
        if self.overflow.load(Ordering::SeqCst) {
            return Err(too_much());
        }
        if !status.success() {
            let message = match status.code() {
                Some(code) => format!("The setup script exited with code {code}."),
                None => "The setup script was ended by a signal.".to_owned(),
            };
            return Err(Failure::new("script_failed", message));
        }
        output.ok_or_else(|| {
            Failure::new(
                "capture_failed",
                "A process the setup script started kept its output open.",
            )
        })
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        // Reached only on an early return; `finish` has already done this otherwise.
        if self.reader.is_some() {
            self.end();
            let _ = self.output();
        }
    }
}

#[cfg(windows)]
fn uncontained() -> Failure {
    Failure::new("capture_failed", "The setup script could not be contained.")
}

fn too_much() -> Failure {
    Failure::new(
        "output_too_large",
        "The setup script wrote more than 4 MiB.",
    )
}

/// Reads to the end, keeping at most [`MAX_OUTPUT_BYTES`]. Past the cap it raises
/// `overflow`, drops what it kept and keeps draining so the child never blocks on a full
/// pipe before it is ended.
fn read_capped(mut stdout: ChildStdout, overflow: &AtomicBool) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let read = match stdout.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        if overflow.load(Ordering::SeqCst) {
            continue;
        }
        if kept.len() + read > MAX_OUTPUT_BYTES {
            overflow.store(true, Ordering::SeqCst);
            kept = Vec::new();
            continue;
        }
        kept.extend_from_slice(&chunk[..read]);
    }
    kept
}
