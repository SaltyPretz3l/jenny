//! `devcontainer.up`: starts the CLI's `up` for the project, streams its log and checks its
//! answer.

use std::ffi::OsString;

use serde_json::{json, Map, Value};

use super::params::{
    cli_param, config_param, container_id_ok, flag_param, labels_param, run_param, sha_param,
    timeout_param,
};
use super::process::{self, Ended, Job, Stderr};
use super::text::LogSink;
use super::Host;
use crate::dispatch::string_param;
use crate::lsp::{env_param, root_param};
use crate::paths::{hold_contained, shell_path, MAX_FILE_BYTES};
use crate::protocol::Failure;
use crate::sha256;

const DEFAULT_TIMEOUT_MS: u64 = 20 * 60 * 1000;
const TIMEOUT_MS: (u64, u64) = (10_000, 60 * 60 * 1000);
/// Most bytes of the CLI's standard output kept: its last line is the answer.
const STDOUT_BYTES: usize = 1024 * 1024;

fn up_failed() -> Failure {
    Failure::new("up_failed", "The dev container could not be started.")
}

fn bad_reply() -> Failure {
    Failure::new(
        "bad_reply",
        "The dev container program gave an answer that cannot be used.",
    )
}

/// A successful `up`, as the CLI reported it and the helper accepted it.
#[derive(Debug, PartialEq, Eq)]
pub struct Started {
    pub container_id: String,
    pub remote_user: String,
    pub remote_workspace_folder: String,
}

/// `^[A-Za-z0-9._-]{1,64}$`; an empty name stands for none.
fn user_ok(user: &str) -> bool {
    user.len() <= 64
        && user
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

/// An absolute POSIX path of at most 1024 bytes with no `.` or `..` segment, no NUL and no
/// control character.
fn workspace_ok(path: &str) -> bool {
    path.len() <= 1024
        && path.starts_with('/')
        && !path.chars().any(char::is_control)
        && !path
            .split('/')
            .any(|segment| segment == "." || segment == "..")
}

/// The CLI's answer: the last non-empty line of its standard output, a JSON object. Another
/// outcome than `success` is `up_failed`; a missing or invalid field is `bad_reply`.
pub fn parse_reply(stdout: &[u8]) -> Result<Started, Failure> {
    let text = std::str::from_utf8(stdout).map_err(|_| bad_reply())?;
    let last = text
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty());
    let Some(Value::Object(reply)) = last.and_then(|line| serde_json::from_str(line).ok()) else {
        return Err(bad_reply());
    };
    match reply.get("outcome").and_then(Value::as_str) {
        Some("success") => {}
        Some(_) => return Err(up_failed()),
        None => return Err(bad_reply()),
    }
    let field = |name: &str| reply.get(name).and_then(Value::as_str);
    let container_id = field("containerId").filter(|id| container_id_ok(id));
    let folder = field("remoteWorkspaceFolder").filter(|path| workspace_ok(path));
    let user = match reply.get("remoteUser") {
        None | Some(Value::Null) => Some(""),
        Some(value) => value.as_str().filter(|user| user_ok(user)),
    };
    match (container_id, user, folder) {
        (Some(id), Some(user), Some(folder)) => Ok(Started {
            container_id: id.to_owned(),
            remote_user: user.to_owned(),
            remote_workspace_folder: folder.to_owned(),
        }),
        _ => Err(bad_reply()),
    }
}

impl Host {
    /// `devcontainer.up`
    pub fn up(&self, params: &Map<String, Value>) -> Result<Value, Failure> {
        let root_text = string_param(params, "root")?;
        let root = shell_path(&root_param(params)?)?;
        let config = config_param(params)?;
        let confirmed = sha_param(params)?;
        let cli = cli_param(params)?;
        let labels = labels_param(params)?;
        let env = env_param(params)?;
        let run = run_param(params)?;
        let rebuild = flag_param(params, "rebuild")?;
        let timeout = timeout_param(params, DEFAULT_TIMEOUT_MS, TIMEOUT_MS)?;

        let _active = self.begin()?;
        let slot = self.claim(&run)?;
        let held = hold_contained(root_text, config, MAX_FILE_BYTES)?;
        if sha256::hex(&held.bytes) != confirmed {
            return Err(Failure::new(
                "config_changed",
                "The dev container configuration changed since it was reviewed.",
            ));
        }
        let config_path = shell_path(&held.path)?;
        // Released before the CLI starts: it may read the file, and a change made while it
        // runs is reported afterwards, not prevented.
        drop(held);

        let mut args: Vec<OsString> = cli.args.iter().map(OsString::from).collect();
        args.extend(["up", "--workspace-folder"].map(OsString::from));
        args.push(root.clone().into_os_string());
        args.push("--config".into());
        args.push(config_path.into_os_string());
        for label in &labels {
            args.extend(["--id-label".into(), label.into()]);
        }
        if rebuild {
            args.push("--remove-existing-container".into());
        }
        let sink = LogSink::new(self.outbox.clone(), run.clone());
        let job = Job {
            program: &cli.program,
            args: &args,
            env: &env,
            cwd: &root,
            timeout,
            stdout_cap: STDOUT_BYTES,
            stderr: Stderr::Tap(Box::new(sink)),
        };
        let output = process::run(job, &[&slot.cancel, &self.closing])?;
        match output.ended {
            Ended::TimedOut => {
                return Err(Failure::new(
                    "timeout",
                    "The dev container did not start in time.",
                ))
            }
            Ended::Stopped => {
                return Err(Failure::new(
                    "cancelled",
                    "The dev container start was cancelled.",
                ))
            }
            Ended::Exited(Some(0)) => {}
            Ended::Exited(_) => return Err(up_failed()),
        }
        if output.stdout.overflow {
            return Err(bad_reply());
        }
        let started = parse_reply(&output.stdout.bytes)?;
        let after = hold_contained(root_text, config, MAX_FILE_BYTES);
        let changed = after.map_or(true, |held| sha256::hex(&held.bytes) != confirmed);
        Ok(json!({
            "run": run,
            "containerId": started.container_id,
            "remoteUser": started.remote_user,
            "remoteWorkspaceFolder": started.remote_workspace_folder,
            "configChanged": changed,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(fields: &str) -> Vec<u8> {
        format!("starting\n\n{{{fields}}}\n\n").into_bytes()
    }

    const ID: &str = r#""containerId":"abababababab""#;

    #[test]
    fn a_success_reply_is_read_from_the_last_line() {
        let fields = format!(
            r#""outcome":"success",{ID},"remoteUser":"vscode","remoteWorkspaceFolder":"/workspaces/a b""#
        );
        let started = parse_reply(&reply(&fields)).unwrap();
        assert_eq!(started.container_id, "abababababab");
        assert_eq!(started.remote_user, "vscode");
        assert_eq!(started.remote_workspace_folder, "/workspaces/a b");
        let bare = format!(r#""outcome":"success",{ID},"remoteWorkspaceFolder":"/w""#);
        assert_eq!(parse_reply(&reply(&bare)).unwrap().remote_user, "");
        let null_user =
            format!(r#""outcome":"success",{ID},"remoteUser":null,"remoteWorkspaceFolder":"/""#);
        assert_eq!(parse_reply(&reply(&null_user)).unwrap().remote_user, "");
    }

    #[test]
    fn another_outcome_is_a_failure_and_the_rest_is_a_bad_reply() {
        let code = |bytes: &[u8]| parse_reply(bytes).unwrap_err().code;
        assert_eq!(
            code(&reply(r#""outcome":"error","message":"x""#)),
            "up_failed"
        );
        let refused = [
            b"".to_vec(),
            b"garbage".to_vec(),
            b"[1]".to_vec(),
            b"\xff\xfe".to_vec(),
            reply(ID),
            reply(r#""outcome":5"#),
        ];
        for bytes in refused {
            assert_eq!(
                code(&bytes),
                "bad_reply",
                "{}",
                String::from_utf8_lossy(&bytes)
            );
        }
    }

    #[test]
    fn fields_outside_the_rules_are_refused() {
        let with = |id: &str, user: &str, folder: &str| {
            let fields = format!(
                r#""outcome":"success","containerId":"{id}","remoteUser":"{user}","remoteWorkspaceFolder":"{folder}""#
            );
            parse_reply(&reply(&fields)).is_ok()
        };
        assert!(with("abababababab", "v", "/w") && with("abababababab", "", "/w"));
        let long_folder = format!("/{}", "w".repeat(1100));
        let refused = [
            ("ABABABABABAB", "v", "/w"),
            ("abab", "v", "/w"),
            ("abababababab", "a b", "/w"),
            ("abababababab", "v", ""),
            ("abababababab", "v", "w/x"),
            ("abababababab", "v", "/w/../x"),
            ("abababababab", "v", "/w/./x"),
            ("abababababab", "v", r"C:\\w"),
            ("abababababab", "v", "/w\\u0007x"),
            ("abababababab", "v", long_folder.as_str()),
        ];
        for (id, user, folder) in refused {
            assert!(!with(id, user, folder), "{id} {user} {folder}");
        }
        assert!(!with(&"a".repeat(65), "v", "/w") && with(&"a".repeat(64), "v", "/w"));
    }
}
