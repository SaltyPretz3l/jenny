//! `devcontainer.exec`: one bounded, non-interactive command in the container.

use std::ffi::OsString;

use serde_json::{json, Map, Value};

use super::params::{cli_param, command_param, labels_param, remote_env_param, timeout_param};
use super::process::{self, Ended, Job, Stderr};
use super::text::clean_output;
use super::Host;
use crate::lsp::{env_param, root_param};
use crate::paths::shell_path;
use crate::protocol::Failure;

const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const TIMEOUT_MS: (u64, u64) = (1_000, 120_000);
const STDOUT_BYTES: usize = 64 * 1024;
const STDERR_BYTES: usize = 16 * 1024;

impl Host {
    /// `devcontainer.exec`
    pub fn exec(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let root = shell_path(&root_param(params)?)?;
        let cli = cli_param(params)?;
        let labels = labels_param(params)?;
        let env = env_param(params)?;
        let command = command_param(params)?;
        let remote_env = remote_env_param(params)?;
        let timeout = timeout_param(params, DEFAULT_TIMEOUT_MS, TIMEOUT_MS)?;

        let _active = self.begin()?;
        // Options first: the CLI stops reading options at the first word that is not one.
        let mut args: Vec<OsString> = cli.args.iter().map(OsString::from).collect();
        args.extend(["exec", "--workspace-folder"].map(OsString::from));
        args.push(root.clone().into_os_string());
        for label in &labels {
            args.extend(["--id-label".into(), label.into()]);
        }
        for entry in &remote_env {
            args.extend(["--remote-env".into(), entry.into()]);
        }
        args.extend(command.iter().map(OsString::from));
        let job = Job {
            program: &cli.program,
            args: &args,
            env: &env,
            cwd: &root,
            timeout,
            stdout_cap: STDOUT_BYTES,
            stderr: Stderr::Capture(STDERR_BYTES),
        };
        let output = process::run(job, &[&self.closing])?;
        let code = match output.ended {
            Ended::Exited(code) => code.unwrap_or(-1),
            Ended::TimedOut => {
                return Err(Failure::new(
                    "timeout",
                    "The command did not finish in time.",
                ))
            }
            Ended::Stopped => return Err(Failure::new("cancelled", "The command was cancelled.")),
        };
        Ok(json!({
            "code": code,
            "stdout": clean_output(&output.stdout.bytes),
            "stderr": clean_output(&output.stderr.bytes),
            "truncated": output.stdout.overflow || output.stderr.overflow,
        }))
    }
}
