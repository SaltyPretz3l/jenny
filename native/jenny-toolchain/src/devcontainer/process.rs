//! Runs one program of the dev container driver: the environment exactly what Electron
//! passed, standard input empty, standard output kept up to a cap, standard error discarded,
//! kept up to a cap or handed to a [`Tap`] as it arrives. The program and everything it
//! starts are ended by handle or group id (a Job Object of its own on Windows, its own
//! process group elsewhere) on timeout, on a stop request, and once it has exited.

use std::ffi::OsString;
use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use crate::protocol::Failure;

/// How often the wait loop looks at the child and the stop flags.
const POLL: Duration = Duration::from_millis(10);
/// How long the readers get to finish once the tree has been ended.
const READER_GRACE: Duration = Duration::from_secs(2);

/// Receives what the program writes to standard error, chunk by chunk, on the reader's
/// thread. Dropping it marks the end of the stream.
pub trait Tap: Send {
    fn push(&mut self, chunk: &[u8]);
}

/// What to do with the program's standard error.
pub enum Stderr {
    Discard,
    /// Keep at most this many bytes.
    Capture(usize),
    Tap(Box<dyn Tap>),
}

pub struct Job<'a> {
    pub program: &'a Path,
    pub args: &'a [OsString],
    /// The whole environment of the program; nothing is inherited from the helper.
    pub env: &'a [(String, String)],
    pub cwd: &'a Path,
    pub timeout: Duration,
    /// Most bytes of standard output kept.
    pub stdout_cap: usize,
    pub stderr: Stderr,
}

/// What a stream held, up to its cap.
#[derive(Default)]
pub struct Captured {
    pub bytes: Vec<u8>,
    /// More was written than the cap allowed; the rest was dropped.
    pub overflow: bool,
}

pub enum Ended {
    /// The program exited; `None` when it was ended by a signal.
    Exited(Option<i32>),
    TimedOut,
    /// A stop flag was raised.
    Stopped,
}

pub struct Output {
    pub ended: Ended,
    pub stdout: Captured,
    pub stderr: Captured,
}

fn unavailable() -> Failure {
    Failure::new("tool_unavailable", "The program could not be started.")
}

fn command(job: &Job<'_>) -> Command {
    let mut command = Command::new(job.program);
    let stderr = match job.stderr {
        Stderr::Discard => Stdio::null(),
        _ => Stdio::piped(),
    };
    command
        .args(job.args)
        .current_dir(job.cwd)
        .env_clear()
        .envs(job.env.iter().map(|(name, value)| (name, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(stderr);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        // The program ends with the helper even when the helper is killed outright.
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
    command
}

/// The means to end everything the program started.
struct Tree {
    #[cfg(windows)]
    job: crate::containment::CaptureJob,
    #[cfg(unix)]
    group: u32,
}

impl Tree {
    fn kill(&self, child: &mut Child) {
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        crate::containment::kill_process_group(self.group);
        let _ = child.kill();
    }
}

/// Reads `stream` to its end on a thread of its own, keeping at most `cap` bytes and
/// showing every chunk to `tap`. The result arrives once the stream has closed and the tap
/// has been dropped.
fn read_stream(
    mut stream: Box<dyn Read + Send>,
    cap: usize,
    mut tap: Option<Box<dyn Tap>>,
) -> Receiver<Captured> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut kept = Captured::default();
        let mut chunk = vec![0u8; 16 * 1024];
        loop {
            let read = match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            if let Some(tap) = tap.as_mut() {
                tap.push(&chunk[..read]);
            }
            let room = cap.saturating_sub(kept.bytes.len());
            kept.bytes.extend_from_slice(&chunk[..read.min(room)]);
            kept.overflow |= read > room;
        }
        drop(tap);
        let _ = sender.send(kept);
    });
    receiver
}

/// Starts the program and waits for it, for `job.timeout` at most, or until one of `stops`
/// is raised. `Err` only when the program could not be started or contained.
pub fn run(job: Job<'_>, stops: &[&AtomicBool]) -> Result<Output, Failure> {
    let mut command = command(&job);
    #[cfg(windows)]
    let tree_job = crate::containment::CaptureJob::new().ok_or_else(unavailable)?;
    let mut child = command.spawn().map_err(|_| unavailable())?;
    #[cfg(windows)]
    if !tree_job.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(unavailable());
    }
    let tree = Tree {
        #[cfg(windows)]
        job: tree_job,
        #[cfg(unix)]
        group: child.id(),
    };
    let stdout = child.stdout.take().map(|pipe| {
        let pipe: Box<dyn Read + Send> = Box::new(pipe);
        read_stream(pipe, job.stdout_cap, None)
    });
    let stderr = child.stderr.take().map(|pipe| {
        let pipe: Box<dyn Read + Send> = Box::new(pipe);
        match job.stderr {
            Stderr::Capture(cap) => read_stream(pipe, cap, None),
            Stderr::Tap(tap) => read_stream(pipe, 0, Some(tap)),
            Stderr::Discard => read_stream(pipe, 0, None),
        }
    });

    let deadline = Instant::now() + job.timeout;
    let ended = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ended::Exited(status.code()),
            Ok(None) => {}
            Err(_) => break Ended::Exited(None),
        }
        if stops.iter().any(|stop| stop.load(Ordering::SeqCst)) {
            break Ended::Stopped;
        }
        if Instant::now() >= deadline {
            break Ended::TimedOut;
        }
        std::thread::sleep(POLL);
    };
    // Whatever the outcome, nothing the program started may keep running: this also closes
    // the last copies of the pipes, so the readers end.
    tree.kill(&mut child);
    let _ = child.wait();
    let collect = |reader: Option<Receiver<Captured>>| {
        reader
            .and_then(|reader| reader.recv_timeout(READER_GRACE).ok())
            .unwrap_or_default()
    };
    Ok(Output {
        ended,
        stdout: collect(stdout),
        stderr: collect(stderr),
    })
}
