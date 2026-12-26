//! One supervised process: a language server, a debug adapter or a program under a
//! debugger. The process, the threads that move its output, and the supervisor that ends
//! it. (Row 224 C1 wrote it for language servers; C5 added the two debug kinds, which
//! differ only in what they say and how they are asked to leave: see [`Protocol`].)
//!
//! Threads per framed session (a language server or a debug adapter): a writer (frames
//! to the process's standard input, so a process that stops reading never blocks the
//! helper's request loop), a reader (frames from its standard output to event lines), a
//! drain for standard error (read and discarded: it may hold paths or values, and is
//! never passed on) and the supervisor. A program under a debugger has no writer (its
//! standard input is empty) and two output relays instead of the reader and the drain:
//! what it prints is its owner's console. The supervisor starts nothing; it watches for
//! the exit, the idle limit and the memory limit, and on any stop asks the process to
//! leave, waits a short grace and then ends the whole process tree: a Job Object of the
//! session's own on Windows, the session's process group elsewhere. A process that exits
//! on its own gets the same tree end, so nothing it started is left behind.

use std::io::{BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;

use super::frame::{self, Incoming};
use super::output;
use super::relay::{self, SHUTDOWN_ID};
use super::Outbox;
use crate::protocol::{self, Failure};

/// Frames waiting for a process that is slow to read. Past this, a send is refused.
const SEND_QUEUE: usize = 256;
/// How often the supervisor looks at the child and the stop request.
const POLL: Duration = Duration::from_millis(50);
/// How often the memory of the process tree is summed.
const MEMORY_POLL: Duration = Duration::from_secs(2);
/// How long a process gets to leave after it was asked before its tree is ended.
const EXIT_GRACE: Duration = Duration::from_secs(2);
/// How long the supervisor waits for the readers once the tree has been ended.
const READER_GRACE: Duration = Duration::from_secs(2);

/// What a session's process speaks, which names its events and decides how it is asked
/// to leave.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    /// A language server: JSON-RPC frames; asked to leave with `shutdown` and `exit`.
    Lsp,
    /// A debug adapter: DAP frames; asked to leave by closing its standard input (the
    /// editor has already sent `disconnect`).
    Dap,
    /// A program started under a debugger: its output is passed on as text; it is not
    /// asked, its tree is ended.
    Program,
}

impl Protocol {
    /// The prefix of the session's event names.
    pub fn prefix(self) -> &'static str {
        match self {
            Protocol::Lsp => "lsp",
            Protocol::Dap | Protocol::Program => "dap",
        }
    }

    /// What the owner would call the process, for error messages.
    pub fn noun(self) -> &'static str {
        match self {
            Protocol::Lsp => "language server",
            Protocol::Dap => "debug adapter",
            Protocol::Program => "program",
        }
    }
}

/// What to start. Electron resolved every part; the helper checked them.
pub struct Spec {
    pub protocol: Protocol,
    pub program: PathBuf,
    pub args: Vec<String>,
    /// The whole environment of the process; nothing is inherited from the helper.
    pub env: Vec<(String, String)>,
    /// The working folder.
    pub root: PathBuf,
    /// Stop after this long with nothing sent; `None` never.
    pub idle: Option<Duration>,
    /// Stop when the tree holds more than this; `None` never.
    pub memory_limit_bytes: Option<u64>,
}

/// Why a session is being stopped. The first request wins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// Electron asked (`lsp.close`, `dap.stop`).
    Closed,
    /// Nothing was sent to the process for its idle limit.
    Idle,
    /// The process tree passed its memory limit (megabytes at the time).
    Memory(u64),
    /// The process broke the framing rules.
    Protocol,
    /// The helper is exiting: no grace, the tree is ended at once.
    HelperExit,
}

impl Stop {
    fn reason(self) -> &'static str {
        match self {
            Stop::Closed | Stop::HelperExit => "closed",
            Stop::Idle => "idle",
            Stop::Memory(_) => "memory",
            Stop::Protocol => "protocol",
        }
    }
}

/// What the host keeps for a running session.
pub struct Handle {
    pub id: String,
    pub key: String,
    pub pid: u32,
    pub protocol: Protocol,
    to_process: SyncSender<Vec<u8>>,
    stop: Arc<Mutex<Option<Stop>>>,
    last_send: Arc<Mutex<Instant>>,
}

pub enum SendError {
    Busy,
    Gone,
}

impl Handle {
    /// Queues one message body for the process.
    pub fn send(&self, body: &[u8]) -> Result<(), SendError> {
        match self.to_process.try_send(frame::encode(body)) {
            Ok(()) => {
                if let Ok(mut last) = self.last_send.lock() {
                    *last = Instant::now();
                }
                Ok(())
            }
            Err(TrySendError::Full(_)) => Err(SendError::Busy),
            Err(TrySendError::Disconnected(_)) => Err(SendError::Gone),
        }
    }

    pub fn request_stop(&self, stop: Stop) {
        request_stop(&self.stop, stop);
    }
}

fn request_stop(slot: &Mutex<Option<Stop>>, stop: Stop) {
    if let Ok(mut current) = slot.lock() {
        // An exiting helper overrides a stop that is still in its grace.
        if current.is_none() || stop == Stop::HelperExit {
            *current = Some(stop);
        }
    }
}

/// The means to end and to measure everything the process started.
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

    /// The working set of every process in the tree, when the platform can say.
    fn memory_bytes(&self) -> Option<u64> {
        #[cfg(windows)]
        return self.job.memory_bytes();
        #[cfg(target_os = "linux")]
        return crate::containment::group_memory_bytes(self.group);
        #[cfg(not(any(windows, target_os = "linux")))]
        None
    }
}

fn spawn_failed(protocol: Protocol) -> Failure {
    Failure::new(
        "server_unavailable",
        format!("The {} could not be started.", protocol.noun()),
    )
}

#[cfg(windows)]
fn not_contained(protocol: Protocol) -> Failure {
    Failure::new(
        "server_unavailable",
        format!("The {} could not be contained.", protocol.noun()),
    )
}

/// The command for `spec`, with the platform's containment set up before it starts.
fn command(spec: &Spec) -> Command {
    let mut command = Command::new(&spec.program);
    let input = if spec.protocol == Protocol::Program {
        Stdio::null()
    } else {
        Stdio::piped()
    };
    command
        .args(&spec.args)
        .current_dir(&spec.root)
        .env_clear()
        .envs(spec.env.iter().map(|(name, value)| (name, value)))
        .stdin(input)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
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
        // The process ends with the helper even when the helper is killed outright. The
        // signal follows the thread that started the child: processes are started on
        // the helper's request thread, which lives as long as the process.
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

/// Starts the process and its threads. `on_exit` runs once, on the supervisor thread,
/// after the last event of the session has been queued.
pub fn start(
    spec: Spec,
    id: String,
    key: String,
    outbox: Outbox,
    on_exit: Box<dyn FnOnce() + Send>,
) -> Result<Handle, Failure> {
    let protocol = spec.protocol;
    let mut command = command(&spec);
    #[cfg(windows)]
    let job = crate::containment::CaptureJob::new().ok_or_else(|| not_contained(protocol))?;
    let mut child = command.spawn().map_err(|_| spawn_failed(protocol))?;
    #[cfg(windows)]
    if !job.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(not_contained(protocol));
    }
    let tree = Tree {
        #[cfg(windows)]
        job,
        #[cfg(unix)]
        group: child.id(),
    };
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        tree.kill(&mut child);
        let _ = child.wait();
        return Err(spawn_failed(protocol));
    };
    let stdin = child.stdin.take();
    if stdin.is_none() && protocol != Protocol::Program {
        tree.kill(&mut child);
        let _ = child.wait();
        return Err(spawn_failed(protocol));
    }

    let pid = child.id();
    let (to_process, from_host) = mpsc::sync_channel::<Vec<u8>>(SEND_QUEUE);
    let stop = Arc::new(Mutex::new(None));
    let last_send = Arc::new(Mutex::new(Instant::now()));
    let violation = Arc::new(AtomicBool::new(false));
    let (reader_done, reader_ended) = mpsc::channel::<()>();
    start_streams(
        Streams {
            stdin,
            stdout,
            stderr,
            from_host,
        },
        protocol,
        &id,
        &outbox,
        &violation,
        &reader_done,
    );
    drop(reader_done);

    let supervisor = Supervisor {
        child,
        tree,
        protocol,
        id: id.clone(),
        outbox,
        to_process: to_process.clone(),
        stop: Arc::clone(&stop),
        last_send: Arc::clone(&last_send),
        violation,
        reader_ended,
        idle: spec.idle,
        memory_limit_bytes: spec.memory_limit_bytes,
    };
    std::thread::spawn(move || {
        supervisor.run();
        on_exit();
    });
    Ok(Handle {
        id,
        key,
        pid,
        protocol,
        to_process,
        stop,
        last_send,
    })
}

struct Streams {
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    stderr: ChildStderr,
    from_host: Receiver<Vec<u8>>,
}

/// Starts the threads that move the process's streams. Each reader holds a clone of
/// `reader_done` and drops it when its stream ends.
fn start_streams(
    streams: Streams,
    protocol: Protocol,
    id: &str,
    outbox: &Outbox,
    violation: &Arc<AtomicBool>,
    reader_done: &Sender<()>,
) {
    let Streams {
        stdin,
        stdout,
        stderr,
        from_host,
    } = streams;
    if protocol == Protocol::Program {
        // No writer: `from_host` goes, so a send to a program reads as gone.
        drop(from_host);
        let relays: [(Box<dyn Read + Send>, output::Category); 2] = [
            (Box::new(stdout), output::Category::Stdout),
            (Box::new(stderr), output::Category::Stderr),
        ];
        for (stream, category) in relays {
            let (id, outbox, done) = (id.to_owned(), outbox.clone(), reader_done.clone());
            std::thread::spawn(move || {
                output::relay(stream, &id, category, &outbox);
                drop(done);
            });
        }
        return;
    }
    if let Some(stdin) = stdin {
        std::thread::spawn(move || write_loop(stdin, &from_host));
    }
    std::thread::spawn(move || drain(stderr));
    let (id, outbox, violation, done) = (
        id.to_owned(),
        outbox.clone(),
        Arc::clone(violation),
        reader_done.clone(),
    );
    std::thread::spawn(move || {
        read_loop(protocol, stdout, &id, &outbox, &violation);
        drop(done);
    });
}

/// Writes queued frames. An empty item is the supervisor's request to close the
/// process's standard input (a frame is never empty).
fn write_loop(mut stdin: ChildStdin, from_host: &Receiver<Vec<u8>>) {
    while let Ok(bytes) = from_host.recv() {
        if bytes.is_empty() || frame::write_frame(&mut stdin, &bytes).is_err() {
            return;
        }
    }
}

fn drain(mut stderr: ChildStderr) {
    let mut chunk = vec![0u8; 16 * 1024];
    while matches!(stderr.read(&mut chunk), Ok(read) if read > 0) {}
}

fn read_loop(
    protocol: Protocol,
    stdout: ChildStdout,
    id: &str,
    outbox: &Outbox,
    violation: &AtomicBool,
) {
    let mut reader = BufReader::with_capacity(64 * 1024, stdout);
    loop {
        match frame::read_frame(&mut reader) {
            Incoming::Body(body) => {
                if let Some(line) = relay::event_line(protocol, id, &body) {
                    // A full outbox holds this thread, and so the process's output pipe.
                    if outbox.blocking_send(line).is_err() {
                        return;
                    }
                }
            }
            Incoming::End => return,
            Incoming::Violation => {
                violation.store(true, Ordering::SeqCst);
                return;
            }
        }
    }
}

struct Supervisor {
    child: Child,
    tree: Tree,
    protocol: Protocol,
    id: String,
    outbox: Outbox,
    to_process: SyncSender<Vec<u8>>,
    stop: Arc<Mutex<Option<Stop>>>,
    last_send: Arc<Mutex<Instant>>,
    violation: Arc<AtomicBool>,
    reader_ended: Receiver<()>,
    idle: Option<Duration>,
    memory_limit_bytes: Option<u64>,
}

impl Supervisor {
    fn stop_requested(&self) -> Option<Stop> {
        self.stop.lock().ok().and_then(|stop| *stop)
    }

    fn idle_for(&self) -> Duration {
        self.last_send
            .lock()
            .map_or(Duration::ZERO, |last| last.elapsed())
    }

    /// Waits for the child within `limit`. `None` when it is still running.
    fn wait_exit(&mut self, limit: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + limit;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return Some(status),
                Ok(None) => {}
                Err(_) => return None,
            }
            if Instant::now() >= deadline || self.stop_requested() == Some(Stop::HelperExit) {
                return None;
            }
            std::thread::sleep(POLL.min(Duration::from_millis(20)));
        }
    }

    /// Asks the process to leave in its protocol's way and waits the grace. `None` when
    /// it is still running afterwards (or was not asked).
    fn ask_to_leave(&mut self) -> Option<ExitStatus> {
        match self.protocol {
            Protocol::Lsp => {
                let shutdown = json!({ "jsonrpc": "2.0", "id": SHUTDOWN_ID, "method": "shutdown" });
                let exit = json!({ "jsonrpc": "2.0", "method": "exit" });
                for message in [shutdown, exit] {
                    let _ = self
                        .to_process
                        .try_send(frame::encode(message.to_string().as_bytes()));
                }
            }
            // Closing standard input is how a debug adapter is told nothing more comes.
            Protocol::Dap => {
                let _ = self.to_process.try_send(Vec::new());
            }
            Protocol::Program => return None,
        }
        self.wait_exit(EXIT_GRACE)
    }

    fn run(mut self) {
        let mut next_memory = Instant::now() + MEMORY_POLL;
        let mut status: Option<ExitStatus> = None;
        let stop = loop {
            match self.child.try_wait() {
                Ok(Some(found)) => {
                    status = Some(found);
                    break self.stop_requested();
                }
                Ok(None) => {}
                Err(_) => break self.stop_requested(),
            }
            if self.violation.load(Ordering::SeqCst) {
                request_stop(&self.stop, Stop::Protocol);
            }
            if self.idle.is_some_and(|idle| self.idle_for() >= idle) {
                request_stop(&self.stop, Stop::Idle);
            }
            if let Some(limit) = self.memory_limit_bytes {
                if Instant::now() >= next_memory {
                    next_memory = Instant::now() + MEMORY_POLL;
                    if let Some(bytes) = self.tree.memory_bytes() {
                        if bytes > limit {
                            request_stop(&self.stop, Stop::Memory(bytes / (1024 * 1024)));
                        }
                    }
                }
            }
            if let Some(stop) = self.stop_requested() {
                if stop != Stop::HelperExit && stop != Stop::Protocol {
                    // Ask first; a process that leaves on its own leaves cleanly.
                    status = self.ask_to_leave();
                }
                break Some(stop);
            }
            std::thread::sleep(POLL);
        };
        // Whatever the outcome, nothing the process started keeps running. This also
        // closes the last copies of its output pipes, so the readers end.
        self.tree.kill(&mut self.child);
        let waited = self.child.wait().ok();
        let helper_exit = self.stop_requested() == Some(Stop::HelperExit);
        if !helper_exit {
            match self.reader_ended.recv_timeout(READER_GRACE) {
                Ok(()) | Err(RecvTimeoutError::Disconnected | RecvTimeoutError::Timeout) => {}
            }
        }
        let code = status.or(waited).and_then(|status| status.code());
        let (reason, memory_mb) = match stop {
            Some(Stop::Memory(megabytes)) => ("memory", Some(megabytes)),
            Some(stop) => (stop.reason(), None),
            None if status.is_some_and(|status| status.success()) => ("exited", None),
            // A program's exit code is its own business, not a crash of the debugger.
            None if self.protocol == Protocol::Program && status.is_some() => ("exited", None),
            None => ("crashed", None),
        };
        // A stop that had to end the tree has no exit code of the process's own to report.
        let code = if stop.is_some() && status.is_none() {
            None
        } else {
            code
        };
        let line = protocol::event(
            &format!("{}.exit", self.protocol.prefix()),
            json!({ "session": self.id, "reason": reason, "code": code, "memoryMb": memory_mb }),
        );
        let _ = self.outbox.blocking_send(line);
    }
}
