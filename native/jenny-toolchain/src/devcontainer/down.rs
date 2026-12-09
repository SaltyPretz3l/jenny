//! `devcontainer.down`: stops one container, and only one that carries every label the
//! caller names; or ends a running `up`.

use std::ffi::OsString;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::params::{
    container_id_ok, container_id_param, docker_param, flag_param, labels_param, run_ok,
};
use super::process::{self, Ended, Job, Stderr};
use super::Host;
use crate::lsp::{bad, env_param};
use crate::protocol::Failure;

const LIST_TIMEOUT: Duration = Duration::from_secs(15);
const STOP_TIMEOUT: Duration = Duration::from_secs(30);
/// Most bytes of docker's answer kept.
const OUTPUT_BYTES: usize = 64 * 1024;
/// How long a cancel waits for the run's tree to be gone before it answers.
const CANCEL_WAIT: Duration = Duration::from_secs(5);

fn down_failed() -> Failure {
    Failure::new("down_failed", "The container could not be stopped.")
}

/// The first line of `listing` that is a full container id starting with `prefix`.
fn full_id(listing: &[u8], prefix: &str) -> Option<String> {
    let text = String::from_utf8_lossy(listing);
    text.lines()
        .map(str::trim)
        .find(|line| container_id_ok(line) && line.starts_with(prefix))
        .map(str::to_owned)
}

impl Host {
    /// `devcontainer.down`
    pub fn down(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        if let Some(run) = params.get("cancel") {
            let run = run.as_str().filter(|run| run_ok(run));
            return Ok(self.cancel(run.ok_or_else(|| bad("`cancel` must be a run name."))?));
        }
        let docker = docker_param(params)?;
        let env = env_param(params)?;
        // Without an id (an `up` that ended before it reported one) the labels alone pick the container.
        let id = match params.get("containerId").filter(|id| !id.is_null()) {
            Some(_) => container_id_param(params)?,
            None => "",
        };
        let labels = labels_param(params)?;
        let remove = flag_param(params, "remove")?;

        let _active = self.begin()?;
        let cwd = std::env::temp_dir();
        let mut list: Vec<OsString> = ["ps", "-a", "-q", "--no-trunc"]
            .map(OsString::from)
            .to_vec();
        if !id.is_empty() {
            list.extend(["--filter".into(), format!("id={id}").into()]);
        }
        for label in &labels {
            list.extend(["--filter".into(), format!("label={label}").into()]);
        }
        let listing = self.docker(&docker, &list, &env, &cwd, LIST_TIMEOUT)?;
        let Some(full) = full_id(&listing, id) else {
            return Ok(json!({ "stopped": false, "reason": "not_ours" }));
        };
        let mut stop: Vec<OsString> = if remove {
            ["rm", "-f"].map(OsString::from).to_vec()
        } else {
            ["stop", "-t", "5"].map(OsString::from).to_vec()
        };
        stop.push(full.into());
        self.docker(&docker, &stop, &env, &cwd, STOP_TIMEOUT)?;
        Ok(json!({ "stopped": true }))
    }

    /// Runs docker once; its standard output when it exits 0.
    fn docker(
        &self,
        program: &std::path::Path,
        args: &[OsString],
        env: &[(String, String)],
        cwd: &std::path::Path,
        timeout: Duration,
    ) -> Result<Vec<u8>, Failure> {
        let job = Job {
            program,
            args,
            env,
            cwd,
            timeout,
            stdout_cap: OUTPUT_BYTES,
            stderr: Stderr::Discard,
        };
        let output = process::run(job, &[&self.closing])?;
        match output.ended {
            Ended::Exited(Some(0)) => Ok(output.stdout.bytes),
            Ended::TimedOut => Err(Failure::new("timeout", "Docker did not answer in time.")),
            Ended::Stopped => Err(Failure::new("cancelled", "The request was cancelled.")),
            Ended::Exited(_) => Err(down_failed()),
        }
    }

    /// Ends the tree of the running `up` named `run`, and waits briefly for it to be gone.
    fn cancel(&self, run: &str) -> Value {
        let cancel = match self.running.lock() {
            Ok(running) => running
                .as_ref()
                .filter(|current| current.run == run)
                .map(|current| current.cancel.clone()),
            Err(_) => None,
        };
        let Some(cancel) = cancel else {
            return json!({ "cancelled": false });
        };
        cancel.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + CANCEL_WAIT;
        while Instant::now() < deadline {
            let over = self.running.lock().map_or(true, |running| {
                running.as_ref().is_none_or(|current| current.run != run)
            });
            if over {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        json!({ "cancelled": true })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_full_id_is_the_listed_line_that_starts_with_the_one_given() {
        let full = "ab".repeat(32);
        let other = "cd".repeat(32);
        let listing = format!("garbage\n{other}\n  {full} \n");
        assert_eq!(
            full_id(listing.as_bytes(), "abababababab"),
            Some(full.clone())
        );
        assert_eq!(full_id(listing.as_bytes(), &full), Some(full));
        assert_eq!(full_id(b"", "abababababab"), None);
        assert_eq!(full_id(other.as_bytes(), "abababababab"), None);
        // A line that is not a plain id is never handed to docker.
        assert_eq!(
            full_id(b"abababababab --all\nABABABABABAB", "abababababab"),
            None
        );
        assert_eq!(
            full_id(b"abababababab", "abababababab"),
            Some("abababababab".into())
        );
    }
}
