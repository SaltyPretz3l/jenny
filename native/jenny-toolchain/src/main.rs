//! `jenny-toolchain | jenny-toolchain --version`. Standard input and output carry the
//! line-JSON channel; nothing is written to standard error. The process exits when its
//! standard input closes or on `shutdown`, and ends every language server first.
//!
//! One task writes standard output; replies and events reach it through a bounded queue.
//! Quick methods are answered on the read loop. Methods that read files or wait for a
//! process run on a worker thread and answer when they finish, so replies can arrive out
//! of order (the client matches them by id) and a language server's messages keep moving
//! while a setup script is captured. Setup-script captures still run one at a time.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use jenny_toolchain::dispatch::{self, After, Context};
use jenny_toolchain::protocol::{self, Failure, Frame, LineSplitter, Request};
use jenny_toolchain::{dap, devcontainer, lsp};
use jenny_toolchain::{PROTOCOL, VERSION, VERSION_LINE};

/// Lines waiting for standard output. A full queue holds the language-server readers, and
/// so the servers' own output pipes, until Electron reads again.
const OUTBOX_LINES: usize = 256;
/// How long an exiting helper waits for its language servers' process trees to be gone.
const STOP_LIMIT: Duration = Duration::from_secs(3);
/// How long an exiting helper gives its writer to put out what is queued.
const FLUSH_LIMIT: Duration = Duration::from_millis(500);

/// One capture at a time, as before requests ran off the read loop.
static CAPTURE: Mutex<()> = Mutex::new(());

async fn write_lines(mut lines: mpsc::Receiver<String>) {
    let mut stdout = tokio::io::stdout();
    while let Some(line) = lines.recv().await {
        // An empty line is the read loop's word that nothing more is to be written.
        if line.is_empty() {
            return;
        }
        let written = async {
            stdout.write_all(line.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await
        };
        if written.await.is_err() {
            return;
        }
    }
}

fn reply_line(request: &Request, result: Result<Value, Failure>) -> String {
    match result {
        Ok(value) => protocol::reply_ok(&request.id, value),
        Err(failure) => protocol::reply_err(&request.id, &failure),
    }
}

/// The request in a frame, or the refusal line for a frame that holds none.
fn parse(frame: Frame) -> Result<Request, String> {
    let line = match frame {
        Frame::Line(line) => line,
        Frame::NotUtf8 => {
            let failure = Failure::new("bad_json", "The frame is not UTF-8.");
            return Err(protocol::reply_err(&Value::Null, &failure));
        }
        Frame::TooLarge => {
            let failure = Failure::new("frame_too_large", "The frame is larger than 1 MiB.");
            return Err(protocol::reply_err(&Value::Null, &failure));
        }
    };
    protocol::parse_request(&line).map_err(|(id, failure)| protocol::reply_err(&id, &failure))
}

/// Runs one slow method on a worker thread; its reply is queued when it finishes.
fn run_slow(request: Request, context: Arc<Context>, outbox: mpsc::Sender<String>) {
    tokio::task::spawn_blocking(move || {
        let _one_capture = (request.method == "env.capture").then(|| {
            CAPTURE
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        });
        let (result, _) = dispatch::handle(&request, &context);
        let _ = outbox.blocking_send(reply_line(&request, result));
    });
}

async fn serve(contained: bool) {
    let (outbox, lines) = mpsc::channel::<String>(OUTBOX_LINES);
    let writer = tokio::spawn(write_lines(lines));
    let host = Arc::new(lsp::Host::new(outbox.clone()));
    let debug = Arc::new(dap::Host::new(outbox.clone()));
    devcontainer::install(outbox.clone());
    let context = Arc::new(Context {
        contained,
        lsp: Some(Arc::clone(&host)),
        dap: Some(Arc::clone(&debug)),
    });
    let ready = protocol::event(
        "ready",
        json!({ "protocol": PROTOCOL, "version": VERSION, "contained": contained }),
    );
    let mut open = outbox.send(ready).await.is_ok();
    let mut stdin = tokio::io::stdin();
    let mut splitter = LineSplitter::default();
    let mut chunk = vec![0u8; 64 * 1024];
    while open {
        let read = match stdin.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        for frame in splitter.push(&chunk[..read]) {
            let request = match parse(frame) {
                Ok(request) => request,
                Err(refusal) => {
                    open = outbox.send(refusal).await.is_ok();
                    continue;
                }
            };
            if dispatch::is_slow(&request.method) {
                run_slow(request, Arc::clone(&context), outbox.clone());
                continue;
            }
            let (result, after) = dispatch::handle(&request, &context);
            open = outbox.send(reply_line(&request, result)).await.is_ok() && after != After::Exit;
            if !open {
                break;
            }
        }
    }
    // No server, debug session or dev container program outlives the helper: their trees are ended here, and on
    // Windows the helper's own Job Object ends whatever is left when the process goes.
    let servers = tokio::task::spawn_blocking(move || host.stop_all(STOP_LIMIT));
    let debugger = tokio::task::spawn_blocking(move || debug.stop_all(STOP_LIMIT));
    let containers = tokio::task::spawn_blocking(|| devcontainer::stop_all(STOP_LIMIT));
    // All run at once on the blocking pool; each wait is bounded by STOP_LIMIT.
    let _ = servers.await;
    let _ = debugger.await;
    let _ = containers.await;
    // Let the writer put out what is queued (the `shutdown` reply), then leave. Worker
    // threads may still hold a sender, so the writer is told to stop rather than left to
    // see the queue close, and the wait is bounded.
    let _ = tokio::time::timeout(FLUSH_LIMIT, outbox.send(String::new())).await;
    let _ = tokio::time::timeout(FLUSH_LIMIT, writer).await;
}

fn main() {
    let args: Vec<Option<String>> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string().ok())
        .collect();
    match args.as_slice() {
        [] => {}
        [Some(only)] if only == "--version" => {
            println!("{VERSION_LINE}");
            std::process::exit(0);
        }
        _ => std::process::exit(2),
    }
    let contained = jenny_toolchain::containment::contain_children();
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_) => std::process::exit(1),
    };
    runtime.block_on(serve(contained));
    // A worker thread still inside a slow method does not hold the exit.
    std::process::exit(0);
}
