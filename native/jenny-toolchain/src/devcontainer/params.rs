//! The parameters the dev container methods share, each checked here once. A refusal is
//! `bad_params` (or `bad_root` for the project folder) with a fixed sentence: it never
//! carries the value that was refused.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Map, Value};

use crate::dispatch::string_param;
use crate::lsp::{bad, bounded, program_param};
use crate::protocol::Failure;

const MAX_CLI_ARGS: usize = 8;
const MAX_ARG_BYTES: usize = 4096;
const MAX_LABELS: usize = 4;
const MAX_COMMAND_WORDS: usize = 64;
const MAX_REMOTE_ENV: usize = 64;

/// The only configuration files `up` accepts: the two places `devcontainer.read` looks.
pub const CONFIG_PATHS: [&str; 2] = [".devcontainer/devcontainer.json", ".devcontainer.json"];

/// The dev container CLI: a program and the arguments that come before its sub-command.
pub struct Cli {
    pub program: PathBuf,
    pub args: Vec<String>,
}

/// `^[A-Za-z0-9_-]{1,64}$`
pub fn run_ok(run: &str) -> bool {
    (1..=64).contains(&run.len())
        && run
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// `^[a-z0-9.-]{1,64}=[A-Za-z0-9._-]{1,128}$`
pub fn label_ok(label: &str) -> bool {
    let Some((name, value)) = label.split_once('=') else {
        return false;
    };
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte))
        && (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

/// `^[0-9a-f]{12,64}$`
pub fn container_id_ok(id: &str) -> bool {
    (12..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// `NAME=value`: a name of letters, digits and `_` that does not start with a digit.
fn remote_env_ok(entry: &str) -> bool {
    let Some((name, value)) = entry.split_once('=') else {
        return false;
    };
    let mut bytes = name.bytes();
    let first = bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_');
    first && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') && !value.contains('\0')
}

fn strings<'a>(
    params: &'a Map<String, Value>,
    key: &str,
    limit: usize,
    what: &str,
) -> Result<Vec<&'a str>, Failure> {
    let refused = || bad(&format!("`{key}` must be {what}."));
    match params.get(key) {
        Some(Value::Array(items)) if items.len() <= limit => items
            .iter()
            .map(|item| item.as_str().ok_or_else(refused))
            .collect(),
        _ => Err(refused()),
    }
}

/// The program of `owner` (`cli` or `docker`): the language-server program rules, except
/// that a program that is not there is `tool_unavailable`.
fn program(params: &Map<String, Value>, owner: &str, noun: &str) -> Result<PathBuf, Failure> {
    let Some(Value::Object(map)) = params.get(owner) else {
        return Err(bad(&format!("`{owner}` must be an object.")));
    };
    program_param(map, noun).map_err(|failure| {
        if failure.code == "server_unavailable" {
            Failure::new("tool_unavailable", format!("The {noun} was not found."))
        } else {
            failure
        }
    })
}

/// `cli: { program, args? }`, at most 8 arguments of at most 4096 bytes.
pub fn cli_param(params: &Map<String, Value>) -> Result<Cli, Failure> {
    let program = program(params, "cli", "dev container CLI")?;
    let args = match params.get("cli").and_then(|cli| cli.get("args")) {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) if items.len() <= MAX_CLI_ARGS => items
            .iter()
            .map(|item| match item.as_str() {
                Some(text) if text.len() <= MAX_ARG_BYTES && !text.contains('\0') => {
                    Ok(text.to_owned())
                }
                _ => Err(bad("`cli.args` must be a short list of strings.")),
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err(bad("`cli.args` must be a short list of strings.")),
    };
    Ok(Cli { program, args })
}

/// `docker: { program }`
pub fn docker_param(params: &Map<String, Value>) -> Result<PathBuf, Failure> {
    program(params, "docker", "docker program")
}

/// `idLabels`: 1 to 4 labels.
pub fn labels_param(params: &Map<String, Value>) -> Result<Vec<String>, Failure> {
    let labels = strings(
        params,
        "idLabels",
        MAX_LABELS,
        "one to four `name=value` labels",
    )?;
    if labels.is_empty() || !labels.iter().all(|label| label_ok(label)) {
        return Err(bad("`idLabels` must be one to four `name=value` labels."));
    }
    Ok(labels.into_iter().map(str::to_owned).collect())
}

pub fn run_param(params: &Map<String, Value>) -> Result<String, Failure> {
    let run = string_param(params, "run")?;
    if run_ok(run) {
        Ok(run.to_owned())
    } else {
        Err(bad("`run` must be a short plain name."))
    }
}

/// `config`: one of [`CONFIG_PATHS`], as `devcontainer.read` names it.
pub fn config_param(params: &Map<String, Value>) -> Result<&'static str, Failure> {
    let config = string_param(params, "config")?;
    CONFIG_PATHS
        .into_iter()
        .find(|allowed| *allowed == config)
        .ok_or_else(|| bad("`config` must be a dev container configuration file."))
}

/// `sha256`: 64 lowercase hex characters.
pub fn sha_param(params: &Map<String, Value>) -> Result<&str, Failure> {
    let sha = string_param(params, "sha256")?;
    let hex = sha.len() == 64
        && sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if hex {
        Ok(sha)
    } else {
        Err(bad("`sha256` must be 64 lowercase hex characters."))
    }
}

pub fn container_id_param(params: &Map<String, Value>) -> Result<&str, Failure> {
    let id = string_param(params, "containerId")?;
    if container_id_ok(id) {
        Ok(id)
    } else {
        Err(bad(
            "`containerId` must be 12 to 64 lowercase hex characters.",
        ))
    }
}

/// An optional boolean, `false` when absent.
pub fn flag_param(params: &Map<String, Value>, key: &str) -> Result<bool, Failure> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(bad(&format!("`{key}` must be true or false."))),
    }
}

/// `timeoutMs`, clamped to `range`, or `default` when absent.
pub fn timeout_param(
    params: &Map<String, Value>,
    default: u64,
    range: (u64, u64),
) -> Result<Duration, Failure> {
    bounded(params, "timeoutMs", default, range).map(Duration::from_millis)
}

/// `command`: 1 to 64 words. The first is a program name: not empty, and not an option the
/// CLI would take for its own.
pub fn command_param(params: &Map<String, Value>) -> Result<Vec<String>, Failure> {
    let words = strings(
        params,
        "command",
        MAX_COMMAND_WORDS,
        "a short list of strings",
    )?;
    let refused = || bad("`command` must be a short list of strings that starts with a program.");
    let sound = words
        .iter()
        .all(|word| word.len() <= MAX_ARG_BYTES && !word.contains('\0'));
    match words.first() {
        Some(first) if sound && !first.is_empty() && !first.starts_with('-') => {
            Ok(words.into_iter().map(str::to_owned).collect())
        }
        _ => Err(refused()),
    }
}

/// `remoteEnv`: at most 64 `NAME=value` strings; absent is none.
pub fn remote_env_param(params: &Map<String, Value>) -> Result<Vec<String>, Failure> {
    if matches!(params.get("remoteEnv"), None | Some(Value::Null)) {
        return Ok(Vec::new());
    }
    let entries = strings(
        params,
        "remoteEnv",
        MAX_REMOTE_ENV,
        "a short list of `NAME=value`",
    )?;
    if !entries.iter().all(|entry| remote_env_ok(entry)) {
        return Err(bad("`remoteEnv` must be a short list of `NAME=value`."));
    }
    Ok(entries.into_iter().map(str::to_owned).collect())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn object(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap()
    }

    #[test]
    fn names_follow_their_patterns() {
        assert!(run_ok("run-1_A") && !run_ok("") && !run_ok("a b") && !run_ok(&"a".repeat(65)));
        assert!(label_ok("jenny.project=abc-1") && label_ok(&format!("{}=v", "a".repeat(64))));
        let bad_labels = ["Bad=v", "a=", "=v", "a=b c", "a", "a=b=c", "a_b=v", "é=v"];
        assert!(bad_labels.iter().all(|label| !label_ok(label)));
        assert!(!label_ok(&format!("{}=v", "a".repeat(65))));
        assert!(!label_ok(&format!("a={}", "v".repeat(129))));
        assert!(container_id_ok("abababababab") && container_id_ok(&"f".repeat(64)));
        let bad_ids = ["abab", "ABABABABABAB", "abababababab ", "gggggggggggg"];
        assert!(bad_ids.iter().all(|id| !container_id_ok(id)));
        assert!(!container_id_ok(&"a".repeat(65)));
        assert!(remote_env_ok("A_1=x y") && remote_env_ok("_=") && remote_env_ok("A=b=c"));
        assert!(!remote_env_ok("1A=x") && !remote_env_ok("A") && !remote_env_ok("A-B=x"));
        assert!(!remote_env_ok("A=a\0b") && !remote_env_ok("=x"));
    }

    #[test]
    fn labels_need_one_to_four_valid_entries() {
        let labels = |value: Value| labels_param(&object(json!({ "idLabels": value })));
        assert_eq!(labels(json!(["a=b"])).unwrap(), ["a=b"]);
        assert!(labels(json!(["a=b", "c=d", "e=f", "g=h"])).is_ok());
        for refused in [
            json!([]),
            json!(["a=b", "c=d", "e=f", "g=h", "i=j"]),
            json!([1]),
            json!("a=b"),
        ] {
            assert_eq!(labels(refused).unwrap_err().code, "bad_params");
        }
        assert_eq!(
            labels_param(&object(json!({}))).unwrap_err().code,
            "bad_params"
        );
    }

    #[test]
    fn commands_are_bounded_and_start_with_a_program() {
        let command = |value: Value| command_param(&object(json!({ "command": value })));
        assert_eq!(command(json!(["which", ""])).unwrap(), ["which", ""]);
        assert!(command(json!(vec!["a"; 64])).is_ok());
        let long = "x".repeat(4097);
        let refused = [
            json!([]),
            json!([""]),
            json!(["-x"]),
            json!(vec!["a"; 65]),
            json!(["a\u{0}b"]),
            json!([long]),
            json!(["a", 1]),
            json!("a"),
        ];
        for value in refused {
            assert_eq!(command(value).unwrap_err().code, "bad_params");
        }
    }

    #[test]
    fn remote_env_is_optional_and_bounded() {
        let env = |value: Value| remote_env_param(&object(json!({ "remoteEnv": value })));
        assert_eq!(
            remote_env_param(&object(json!({}))).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(env(json!(["A=1"])).unwrap(), ["A=1"]);
        assert!(env(json!(vec!["A=1"; 64])).is_ok());
        for refused in [
            json!(vec!["A=1"; 65]),
            json!(["1A=x"]),
            json!(["NOEQUALS"]),
            json!([1]),
        ] {
            assert_eq!(env(refused).unwrap_err().code, "bad_params");
        }
    }

    #[test]
    fn config_sha_and_flags_are_checked() {
        let config = |text: &str| config_param(&object(json!({ "config": text })));
        assert_eq!(config(".devcontainer.json").unwrap(), ".devcontainer.json");
        assert!(config(".devcontainer/devcontainer.json").is_ok());
        for refused in [
            "other.json",
            "../.devcontainer.json",
            ".devcontainer\\devcontainer.json",
            "",
        ] {
            assert_eq!(config(refused).unwrap_err().code, "bad_params");
        }
        let sha = |text: &str| sha_param(&object(json!({ "sha256": text }))).is_ok();
        assert!(sha(&"a".repeat(64)) && !sha(&"A".repeat(64)) && !sha("abc"));
        assert!(!flag_param(&object(json!({})), "rebuild").unwrap());
        assert!(flag_param(&object(json!({ "rebuild": true })), "rebuild").unwrap());
        assert!(flag_param(&object(json!({ "rebuild": "yes" })), "rebuild").is_err());
    }

    #[test]
    fn programs_follow_the_language_server_rules() {
        let cli = |value: Value| {
            cli_param(&object(json!({ "cli": value })))
                .err()
                .map(|f| f.code)
        };
        assert_eq!(cli(json!(5)), Some("bad_params"));
        assert_eq!(
            cli(json!({ "program": "relative.exe" })),
            Some("bad_params")
        );
        let here = std::env::current_exe().unwrap().display().to_string();
        assert_eq!(cli(json!({ "program": here })), None);
        let nine = json!({ "program": here, "args": vec!["a"; 9] });
        assert_eq!(cli(nine), Some("bad_params"));
        assert_eq!(
            cli(json!({ "program": here, "args": [1] })),
            Some("bad_params")
        );
        let missing = std::env::temp_dir().join("jenny-tc-dc-missing-program");
        let missing = json!({ "program": missing.display().to_string() });
        let failure = docker_param(&object(json!({ "docker": missing })));
        assert_eq!(failure.unwrap_err().code, "tool_unavailable");
    }
}
