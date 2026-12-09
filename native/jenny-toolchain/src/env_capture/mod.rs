//! `env.capture` with `kind: "script"`: runs a project setup script the owner confirmed
//! (its SHA-256, shell and arguments) once in the chosen shell and returns the
//! environment variables it set.
//!
//! The helper makes no trust decision and keeps nothing between requests: it checks that
//! the file is still the confirmed content, starts the shell with exactly the base
//! environment, and diffs two snapshots taken around the script. Script output and values
//! are never logged and never placed in an error message. A capture blocks the request
//! loop while it runs (a known limit, repaid by the language-server slice).

mod run;
mod shells;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::dispatch::{base_param, string_param};
use crate::protocol::Failure;
use crate::{paths, sha256};

pub use run::MAX_OUTPUT_BYTES;

/// The wall-clock limit a request gets; tests pass a shorter one to [`capture`].
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// The largest setup script read; Electron's trust store has the same cap.
pub const MAX_SCRIPT_BYTES: u64 = 256 * 1024;
const MAX_ARGS: usize = 16;
const MAX_ARG_BYTES: usize = 256;
const MAX_VALUE_BYTES: usize = 32 * 1024;
const MAX_VARS: usize = 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shell {
    /// Windows PowerShell (`powershell.exe` from the system directory).
    PowerShell,
    Pwsh,
    Cmd,
    Bash,
    Zsh,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Choice {
    Auto,
    Named(Shell),
}

struct ScriptRequest {
    root: String,
    path: String,
    choice: Choice,
    args: Vec<String>,
    sha256: String,
    base: BTreeMap<String, String>,
}

fn bad(message: &str) -> Failure {
    Failure::new("bad_params", message)
}

impl ScriptRequest {
    fn parse(params: &Map<String, Value>) -> Result<Self, Failure> {
        let root = string_param(params, "root")?.to_owned();
        let path = string_param(params, "path")?.to_owned();
        let sha256 = string_param(params, "sha256")?;
        if sha256.len() != 64
            || !sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(bad("`sha256` must be 64 lowercase hex characters."));
        }
        let choice = match params.get("shell") {
            None | Some(Value::Null) => Choice::Auto,
            Some(Value::String(name)) => match name.as_str() {
                "auto" => Choice::Auto,
                "powershell" => Choice::Named(Shell::PowerShell),
                "pwsh" => Choice::Named(Shell::Pwsh),
                "cmd" => Choice::Named(Shell::Cmd),
                "bash" => Choice::Named(Shell::Bash),
                "zsh" => Choice::Named(Shell::Zsh),
                _ => return Err(bad("`shell` is not a known shell.")),
            },
            Some(_) => return Err(bad("`shell` must be a string.")),
        };
        let args = match params.get("args") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) if items.len() <= MAX_ARGS => items
                .iter()
                .map(|item| match item.as_str() {
                    Some(arg) if arg.len() <= MAX_ARG_BYTES && !arg.chars().any(|c| c < ' ') => {
                        Ok(arg.to_owned())
                    }
                    _ => Err(bad(
                        "Each argument must be a string of at most 256 bytes without control characters.",
                    )),
                })
                .collect::<Result<_, _>>()?,
            Some(_) => return Err(bad("`args` must be an array of at most 16 strings.")),
        };
        Ok(Self {
            root,
            path,
            choice,
            args,
            sha256: sha256.to_owned(),
            base: base_param(params)?,
        })
    }
}

fn not_confirmed() -> Failure {
    Failure::new(
        "hash_mismatch",
        "The setup script is not the confirmed file.",
    )
}

/// Runs the capture with `timeout` as the wall-clock limit.
pub fn capture(params: &Map<String, Value>, timeout: Duration) -> Result<Value, Failure> {
    let request = ScriptRequest::parse(params)?;
    // Held open until the shell has finished: on Windows nobody can change the file
    // between the hash check and the shell reading it.
    let held = paths::hold_contained(&request.root, &request.path, MAX_SCRIPT_BYTES)?;
    if sha256::hex(&held.bytes) != request.sha256 {
        return Err(not_confirmed());
    }
    let shell = choose(request.choice, &held.path)?;
    let program = locate(shell, &request.base, &held.root)?;
    let script = paths::shell_path(&held.path)?;
    let cwd = paths::shell_path(&held.root)?;
    let marker = new_marker();
    let invocation = shells::build(shell, &program, &script, &request.args, &marker)?;
    let stamp_before = stamp(&held.path);
    let output = run::run(&invocation, &cwd, &request.base, timeout)?;
    drop(held);
    // Off Windows nothing stops the file changing while the shell runs, so it is read
    // again: what a file that is no longer the confirmed one set is thrown away. A swap
    // of the file that was put back before this read still moves the file's change time
    // or its identity, which the stamp compares. A swap of a folder above the file, put
    // back in time, is not seen (a known limit: the shell is given a path, not the bytes).
    let after_run = paths::hold_contained(&request.root, &request.path, MAX_SCRIPT_BYTES)?;
    if sha256::hex(&after_run.bytes) != request.sha256
        || stamp_before.is_none()
        || stamp(&after_run.path) != stamp_before
    {
        return Err(not_confirmed());
    }
    drop(after_run);
    let (before, after) = shells::parse(shell, &output, &marker)?;
    let vars = diff(&before, &after, cfg!(windows));
    let removed = removed(&before, &after, cfg!(windows));
    let names: Vec<&str> = vars.iter().map(|(name, _)| name.as_str()).collect();
    let map: Map<String, Value> = vars
        .iter()
        .map(|(name, value)| (name.clone(), Value::String(value.clone())))
        .collect();
    Ok(json!({
        "kind": "script", "vars": map, "names": names, "removed": removed, "warnings": [],
    }))
}

/// What identifies the file and its last change: device, inode, change time and size. A
/// file written and written back, or replaced and replaced back, differs in at least one.
/// Windows holds the file open against writers instead, so there is nothing to compare.
#[cfg(unix)]
fn stamp(path: &Path) -> Option<(u64, u64, i64, i64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::metadata(path).ok()?;
    Some((
        metadata.dev(),
        metadata.ino(),
        metadata.ctime(),
        metadata.ctime_nsec(),
        metadata.size(),
    ))
}

#[cfg(not(unix))]
fn stamp(_path: &Path) -> Option<()> {
    Some(())
}

/// The shell for a request: `auto` goes by the file extension.
fn choose(choice: Choice, script: &Path) -> Result<Shell, Failure> {
    let shell = match choice {
        Choice::Named(shell) => shell,
        Choice::Auto => {
            let extension = script
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            match extension.as_str() {
                "ps1" => Shell::PowerShell,
                "bat" | "cmd" => Shell::Cmd,
                _ => Shell::Bash,
            }
        }
    };
    // Windows PowerShell exists only on Windows; elsewhere PowerShell is pwsh.
    if !cfg!(windows) && shell == Shell::PowerShell {
        return Ok(Shell::Pwsh);
    }
    if !cfg!(windows) && shell == Shell::Cmd {
        return Err(Failure::new(
            "unsupported_shell",
            "cmd is available only on Windows.",
        ));
    }
    Ok(shell)
}

fn unavailable() -> Failure {
    Failure::new("shell_unavailable", "The shell was not found.")
}

/// `%SystemRoot%\System32`, read from the helper's own environment, never from `base`.
fn system_dir() -> Option<PathBuf> {
    let root = PathBuf::from(std::env::var_os("SystemRoot")?);
    root.is_absolute().then(|| root.join("System32"))
}

/// The absolute path of the shell's executable, never inside the project folder and
/// never from the current directory.
fn locate(shell: Shell, base: &BTreeMap<String, String>, root: &Path) -> Result<PathBuf, Failure> {
    let fixed = |relative: &str| -> Result<PathBuf, Failure> {
        let path = system_dir().ok_or_else(unavailable)?.join(relative);
        if path.is_file() {
            Ok(path)
        } else {
            Err(unavailable())
        }
    };
    match shell {
        Shell::PowerShell => fixed(r"WindowsPowerShell\v1.0\powershell.exe"),
        Shell::Cmd => fixed("cmd.exe"),
        Shell::Pwsh => search_path("pwsh", base, root),
        Shell::Bash => search_path("bash", base, root),
        Shell::Zsh => search_path("zsh", base, root),
    }
}

/// The `PATH` in `base` (any case on Windows).
fn base_path(base: &BTreeMap<String, String>) -> Option<&str> {
    base.iter()
        .find(|(name, _)| {
            if cfg!(windows) {
                name.eq_ignore_ascii_case("PATH")
            } else {
                name.as_str() == "PATH"
            }
        })
        .map(|(_, value)| value.as_str())
}

/// Searches the absolute entries of the base `PATH`. Skipped: relative entries, anything
/// whose real path is inside the project folder, an empty file (a Windows app execution
/// alias), and on Windows `System32\bash.exe`, the WSL launcher.
fn search_path(
    stem: &str,
    base: &BTreeMap<String, String>,
    root: &Path,
) -> Result<PathBuf, Failure> {
    let name = if cfg!(windows) {
        format!("{stem}.exe")
    } else {
        stem.to_owned()
    };
    let wsl = if cfg!(windows) {
        system_dir().and_then(|dir| std::fs::canonicalize(dir.join("bash.exe")).ok())
    } else {
        None
    };
    let entries = base_path(base).ok_or_else(unavailable)?;
    for dir in std::env::split_paths(entries) {
        if !dir.is_absolute() {
            continue;
        }
        let candidate = dir.join(&name);
        let Ok(real) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if real.starts_with(root) || wsl.as_ref() == Some(&real) {
            continue;
        }
        let Ok(metadata) = std::fs::metadata(&real) else {
            continue;
        };
        if metadata.is_file() && metadata.len() > 0 && executable(&metadata) {
            return Ok(candidate);
        }
    }
    Err(unavailable())
}

#[cfg(unix)]
fn executable(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable(_metadata: &std::fs::Metadata) -> bool {
    true
}

/// A marker line unique to the call: the time, the process id and a counter through
/// SHA-256 (no random-number crate).
fn new_marker() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let seed = format!("{nanos}:{}:{count}", std::process::id());
    format!("JTCMARK{}", &sha256::hex(seed.as_bytes())[..32])
}

/// A name the reply may carry: `^[A-Za-z_][A-Za-z0-9_]*$`, not `JENNY_*` and not a
/// helper-private `__JENNY_TC_*` name, in any case.
fn reportable(name: &str) -> bool {
    let mut chars = name.chars();
    let shaped = chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    let upper = name.to_ascii_uppercase();
    shaped && !upper.starts_with("JENNY_") && !upper.starts_with("__JENNY_TC_")
}

/// Every reportable variable that is new after the script or whose value changed, in the
/// after-snapshot's order and spelling. `fold_case` compares names case-insensitively
/// (Windows). Variables the script removed come back from [`removed`]. Values over
/// 32 KiB are skipped; at most 1,000 variables come back.
fn diff(
    before: &[(String, String)],
    after: &[(String, String)],
    fold_case: bool,
) -> Vec<(String, String)> {
    let key = |name: &str| {
        if fold_case {
            name.to_ascii_uppercase()
        } else {
            name.to_owned()
        }
    };
    let mut earlier: HashMap<String, &str> = HashMap::new();
    for (name, value) in before {
        earlier.entry(key(name)).or_insert(value.as_str());
    }
    let mut seen = HashSet::new();
    let mut vars = Vec::new();
    for (name, value) in after {
        if vars.len() >= MAX_VARS {
            break;
        }
        if !reportable(name) || value.len() > MAX_VALUE_BYTES || !seen.insert(key(name)) {
            continue;
        }
        if earlier.get(&key(name)) != Some(&value.as_str()) {
            vars.push((name.clone(), value.clone()));
        }
    }
    vars
}

/// The reportable names the script removed: present before, absent after, in the
/// before-snapshot's order and spelling, at most 1,000.
fn removed(
    before: &[(String, String)],
    after: &[(String, String)],
    fold_case: bool,
) -> Vec<String> {
    let key = |name: &str| {
        if fold_case {
            name.to_ascii_uppercase()
        } else {
            name.to_owned()
        }
    };
    let kept: HashSet<String> = after.iter().map(|(name, _)| key(name)).collect();
    let mut seen = HashSet::new();
    before
        .iter()
        .map(|(name, _)| name)
        .filter(|name| reportable(name) && !kept.contains(&key(name)) && seen.insert(key(name)))
        .take(MAX_VARS)
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removed_lists_reportable_names_that_are_gone() {
        let before = pairs(&[("A", "1"), ("Path", "p"), ("JENNY_X", "1"), ("B", "2")]);
        let after = pairs(&[("PATH", "p"), ("B", "3")]);
        assert_eq!(removed(&before, &after, true), ["A"]);
        assert_eq!(removed(&before, &after, false), ["A", "Path"]);
        assert!(removed(&before, &before, false).is_empty());
    }

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    fn params(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap()
    }

    #[test]
    fn refuses_malformed_params() {
        let good = json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64) });
        assert!(ScriptRequest::parse(&params(good.clone())).is_ok());
        let cases = [
            json!({ "root": "/", "path": "s.sh" }),
            json!({ "root": "/", "path": "s.sh", "sha256": "A".repeat(64) }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(63) }),
            json!({ "root": "/", "path": "s.sh", "sha256": "g".repeat(64) }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "shell": "fish" }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "shell": 1 }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "args": "x" }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "args": [1] }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "args": vec!["a"; 17] }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "args": ["x".repeat(257)] }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "args": ["a\nb"] }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "args": ["a\0b"] }),
            json!({ "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "base": [1] }),
        ];
        for case in cases {
            let failure = ScriptRequest::parse(&params(case.clone())).err().unwrap();
            assert_eq!(failure.code, "bad_params", "{case}");
        }
        let full = json!({
            "root": "/", "path": "s.sh", "sha256": "a".repeat(64), "shell": "zsh",
            "args": vec!["x".repeat(256); 16],
        });
        let request = ScriptRequest::parse(&params(full)).unwrap();
        assert_eq!(request.choice, Choice::Named(Shell::Zsh));
        assert_eq!(request.args.len(), 16);
    }

    #[test]
    fn auto_goes_by_extension() {
        let auto = |name: &str| choose(Choice::Auto, Path::new(name));
        assert_eq!(auto("env.sh").unwrap(), Shell::Bash);
        assert_eq!(auto("noext").unwrap(), Shell::Bash);
        if cfg!(windows) {
            assert_eq!(auto("setup.PS1").unwrap(), Shell::PowerShell);
            assert_eq!(auto("vcvars.bat").unwrap(), Shell::Cmd);
            assert_eq!(auto("env.CMD").unwrap(), Shell::Cmd);
        } else {
            assert_eq!(auto("setup.ps1").unwrap(), Shell::Pwsh);
            assert_eq!(auto("vcvars.bat").unwrap_err().code, "unsupported_shell");
            assert_eq!(
                choose(Choice::Named(Shell::Cmd), Path::new("x.sh"))
                    .unwrap_err()
                    .code,
                "unsupported_shell"
            );
        }
    }

    #[test]
    fn the_shell_is_never_found_in_the_project_or_a_relative_entry() {
        let dir = std::env::temp_dir().join(format!("jenny-tc-locate-{}", std::process::id()));
        let project = dir.join("project");
        let bin = project.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let name = if cfg!(windows) { "zsh.exe" } else { "zsh" };
        std::fs::write(bin.join(name), b"not a shell").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        let root = std::fs::canonicalize(&project).unwrap();
        let joined = std::env::join_paths([bin.clone(), PathBuf::from("bin")]).unwrap();
        let base = BTreeMap::from([("PATH".to_owned(), joined.to_string_lossy().into_owned())]);
        assert_eq!(
            search_path("zsh", &base, &root).unwrap_err().code,
            "shell_unavailable"
        );
        // The same file outside the project is found.
        let elsewhere = std::fs::canonicalize(&dir).unwrap().join("other");
        assert_eq!(
            search_path("zsh", &base, &elsewhere).unwrap(),
            bin.join(name)
        );
        assert_eq!(
            search_path("zsh", &BTreeMap::new(), &root)
                .unwrap_err()
                .code,
            "shell_unavailable"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn markers_differ_per_call() {
        let first = new_marker();
        assert!(first.starts_with("JTCMARK") && first.len() == 39);
        assert_ne!(first, new_marker());
    }

    #[test]
    fn diff_reports_new_and_changed_reportable_names_in_after_order() {
        let before = pairs(&[("KEEP", "1"), ("CHANGE", "a"), ("GONE", "x"), ("Path", "p")]);
        let big = "v".repeat(MAX_VALUE_BYTES + 1);
        let after = pairs(&[
            ("NEW", "n"),
            ("KEEP", "1"),
            ("CHANGE", "b"),
            ("PATH", "q;p"),
            ("JENNY_X", "1"),
            ("jenny_y", "1"),
            ("__JENNY_TC_MARK", "m"),
            ("__jenny_tc_args", "m"),
            ("1BAD", "1"),
            ("BAD-NAME", "1"),
            ("HUGE", big.as_str()),
            ("NEW", "dup"),
        ]);
        assert_eq!(
            diff(&before, &after, true),
            pairs(&[("NEW", "n"), ("CHANGE", "b"), ("PATH", "q;p")])
        );
        // The same value under another spelling: unchanged where names fold (Windows),
        // a new name where they do not.
        let respelled = pairs(&[("PATH", "p")]);
        assert_eq!(diff(&before, &respelled, true), pairs(&[]));
        assert_eq!(diff(&before, &respelled, false), pairs(&[("PATH", "p")]));
        let many: Vec<(String, String)> = (0..MAX_VARS + 5)
            .map(|index| (format!("V{index}"), "1".to_owned()))
            .collect();
        assert_eq!(diff(&[], &many, false).len(), MAX_VARS);
    }
}
