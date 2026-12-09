//! A stand-in for the dev container CLI and for `docker`, for `tests/devcontainer.rs`.
//!
//! Which one it plays is read from its arguments: the first of `up`, `exec`, `ps`, `stop`
//! or `rm` (the CLI's own arguments come before the sub-command, docker's never do).
//! Every call appends its arguments, as one JSON array per line, to the file named by
//! `FDC_ARGV`; `FDC_PID` (when set) is overwritten with the process id.
//!
//! `up` writes to standard error by `FDC_MODE`: `flood` (about 3 MiB of 1000-byte lines)
//! or otherwise a few lines (plain, with ANSI sequences, 2500 characters long, and the
//! text `SECRET-STDERR`). Then `sleep` waits ten minutes, `rewrite` appends a line to the
//! file named by `FDC_REWRITE`, and `fail` prints an error outcome (holding `SECRET-REPLY`)
//! and exits 1. Otherwise standard output gets a progress line and `FDC_REPLY` (default: a
//! success outcome), and the process exits with `FDC_EXIT` (default 0).
//!
//! `exec` writes `FDC_OUT_BYTES` letters `o` to standard output and `FDC_ERR_BYTES`
//! letters `e` to standard error and exits with `FDC_EXIT`; mode `sleep` waits instead.
//! `ps` prints `FDC_PS` (nothing when unset) and exits with `FDC_PS_EXIT`; mode `sleep`
//! waits instead. `stop` and `rm` exit with `FDC_STOP_EXIT`.

use std::io::Write;
use std::time::Duration;

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn number(name: &str) -> usize {
    var(name).and_then(|text| text.parse().ok()).unwrap_or(0)
}

fn exit_with(name: &str) -> ! {
    std::process::exit(i32::try_from(number(name)).unwrap_or(0));
}

fn record(args: &[String]) {
    if let Some(path) = var("FDC_ARGV") {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let line = serde_json::to_string(args).unwrap_or_default();
            let _ = writeln!(file, "{line}");
        }
    }
    if let Some(path) = var("FDC_PID") {
        let _ = std::fs::write(path, std::process::id().to_string());
    }
}

/// Waits ten minutes, rewriting the `FDC_PID` file with a counter every 50 ms: a test sees
/// the process has ended when the file stops changing.
fn sleep_forever() -> ! {
    for beat in 0..12_000 {
        if let Some(path) = var("FDC_PID") {
            let _ = std::fs::write(path, format!("{} {beat}", std::process::id()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    std::process::exit(0);
}

fn up() {
    let mut err = std::io::stderr();
    if var("FDC_MODE").as_deref() == Some("flood") {
        let line = "x".repeat(999);
        for _ in 0..3200 {
            let _ = writeln!(err, "{line}");
        }
    } else {
        let _ = writeln!(err, "plain line");
        let _ = write!(err, "\x1b[31mred\x1b[0m \x1b]0;title\x07shown\r\n");
        let _ = writeln!(err, "{}", "L".repeat(2500));
        let _ = writeln!(err, "SECRET-STDERR");
    }
    match var("FDC_MODE").as_deref() {
        Some("sleep") => sleep_forever(),
        Some("rewrite") => {
            if let Some(path) = var("FDC_REWRITE") {
                if let Ok(mut file) = std::fs::OpenOptions::new().append(true).open(path) {
                    let _ = writeln!(file, "// changed during the run");
                }
            }
        }
        Some("fail") => {
            println!("{{\"outcome\":\"error\",\"message\":\"SECRET-REPLY\"}}");
            std::process::exit(1);
        }
        _ => {}
    }
    let reply = var("FDC_REPLY").unwrap_or_else(|| {
        let id = "ab".repeat(32);
        format!(
            "{{\"outcome\":\"success\",\"containerId\":\"{id}\",\"remoteUser\":\"vscode\",\"remoteWorkspaceFolder\":\"/workspaces/app\"}}"
        )
    });
    println!("Starting the dev container");
    println!();
    println!("{reply}");
    println!();
    exit_with("FDC_EXIT");
}

fn exec() {
    if var("FDC_MODE").as_deref() == Some("sleep") {
        sleep_forever();
    }
    let _ = std::io::stdout().write_all("o".repeat(number("FDC_OUT_BYTES")).as_bytes());
    let _ = std::io::stderr().write_all("e".repeat(number("FDC_ERR_BYTES")).as_bytes());
    exit_with("FDC_EXIT");
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    record(&args);
    let role = args
        .iter()
        .find(|arg| matches!(arg.as_str(), "up" | "exec" | "ps" | "stop" | "rm"));
    match role.map(String::as_str) {
        Some("up") => up(),
        Some("exec") => exec(),
        Some("ps") => {
            if var("FDC_MODE").as_deref() == Some("sleep") {
                sleep_forever();
            }
            if let Some(text) = var("FDC_PS") {
                println!("{text}");
            }
            exit_with("FDC_PS_EXIT");
        }
        Some(_) => exit_with("FDC_STOP_EXIT"),
        None => std::process::exit(64),
    }
}
