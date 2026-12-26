// new-test-file: a new surface (setup-script capture); it runs real shells through the
// library entry point with a short time limit, which `tests/stdio.rs` cannot set.
//
// Each shell case runs where that shell exists and otherwise prints why it skipped.
// PowerShell and cmd always exist on Windows, so their cases never skip there.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use jenny_toolchain::env_capture::{capture, MAX_OUTPUT_BYTES};
use jenny_toolchain::protocol::Failure;
use jenny_toolchain::sha256;
use serde_json::{json, Map, Value};

const LIMIT: Duration = Duration::from_secs(20);
const HOSTILE: &str = "a b 'c' \"d\" $(whoami); e";
// A date-shaped argument: a shell that parsed its arguments as JSON would hand the
// script a date object, not this text.
const DATE_LIKE: &str = "2026-12-07T10:00:00Z";
const UNICODE: &str = "h\u{e9}llo \u{2713} \u{65e5}\u{672c}";

/// A temporary folder with a `project` root inside it, removed on drop.
struct Project {
    dir: PathBuf,
}

impl Project {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("jenny-tc-capture-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("project")).unwrap();
        Self { dir }
    }

    fn root(&self) -> PathBuf {
        self.dir.join("project")
    }

    /// A path outside the project for marker and process-id files.
    fn outside(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn write(&self, name: &str, bytes: &[u8]) -> String {
        std::fs::write(self.root().join(name), bytes).unwrap();
        sha256::hex(bytes)
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The test's own environment without `JT_*`, plus one variable a script changes and one
/// it leaves alone. `extra_path` goes first on PATH (Git's tools for bash on Windows).
fn base(extra_path: Option<&Path>) -> Map<String, Value> {
    let mut base: Map<String, Value> = std::env::vars()
        .filter(|(name, _)| !name.to_ascii_uppercase().starts_with("JT_"))
        .map(|(name, value)| (name, Value::String(value)))
        .collect();
    if let Some(extra) = extra_path {
        let key = base
            .keys()
            .find(|name| name.eq_ignore_ascii_case("PATH"))
            .cloned()
            .unwrap_or_else(|| "PATH".to_owned());
        let old = base.get(&key).and_then(Value::as_str).unwrap_or("");
        let joined = std::env::join_paths(
            std::iter::once(extra.to_path_buf()).chain(std::env::split_paths(old)),
        )
        .unwrap();
        base.insert(key, json!(joined.to_string_lossy()));
    }
    base.insert("JT_CHANGED".into(), json!("before"));
    base.insert("JT_SAME".into(), json!("same"));
    base
}

#[derive(Clone, Copy, PartialEq)]
enum Sh {
    PowerShell,
    Cmd,
    Bash,
}

/// Where a shell can run here, as `(shell name, extra PATH entry)`, or the skip reason.
fn available(sh: Sh) -> Result<(&'static str, Option<PathBuf>), String> {
    match sh {
        Sh::PowerShell if cfg!(windows) => Ok(("powershell", None)),
        Sh::PowerShell => on_path("pwsh").map(|_| ("pwsh", None)),
        Sh::Cmd if cfg!(windows) => Ok(("cmd", None)),
        Sh::Cmd => Err("cmd exists only on Windows".into()),
        Sh::Bash if cfg!(windows) => {
            let git = PathBuf::from(r"C:\Program Files\Git\usr\bin");
            if git.join("bash.exe").is_file() {
                Ok(("bash", Some(git)))
            } else {
                Err("Git for Windows bash is not installed".into())
            }
        }
        Sh::Bash => on_path("bash").map(|_| ("bash", None)),
    }
}

fn on_path(name: &str) -> Result<PathBuf, String> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| format!("{name} is not on PATH"))
}

macro_rules! need {
    ($sh:expr, $what:expr) => {
        match available($sh) {
            Ok(found) => found,
            Err(reason) => {
                println!("skipped: {}: {reason}", $what);
                return;
            }
        }
    };
}

fn params(
    project: &Project,
    file: &str,
    shell: &str,
    args: &[&str],
    sha: &str,
    base: Map<String, Value>,
) -> Map<String, Value> {
    json!({
        "root": project.root().to_str().unwrap(), "kind": "script", "path": file,
        "shell": shell, "args": args, "sha256": sha, "base": base,
    })
    .as_object()
    .cloned()
    .unwrap()
}

/// Writes `script` as `file` and captures it with the shell's defaults.
fn run(
    project: &Project,
    sh: Sh,
    file: &str,
    script: &[u8],
    args: &[&str],
    limit: Duration,
) -> Result<Value, Failure> {
    let (shell, extra) = available(sh).unwrap();
    let sha = project.write(file, script);
    capture(
        &params(project, file, shell, args, &sha, base(extra.as_deref())),
        limit,
    )
}

fn upper_names(result: &Value) -> Vec<String> {
    let mut names: Vec<String> = result["names"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| name.as_str().unwrap().to_ascii_uppercase())
        .collect();
    names.sort();
    names
}

fn value<'a>(result: &'a Value, name: &str) -> &'a str {
    result["vars"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .and_then(|(_, value)| value.as_str())
        .unwrap_or_else(|| panic!("{name} missing from {result}"))
}

fn code(result: Result<Value, Failure>) -> &'static str {
    match result {
        Ok(value) => panic!("expected a refusal, got {value}"),
        Err(failure) => failure.code,
    }
}

/// A file with a UTF-8 byte-order mark, so Windows PowerShell reads it as UTF-8.
fn bom(text: &str) -> Vec<u8> {
    let mut bytes = b"\xef\xbb\xbf".to_vec();
    bytes.extend_from_slice(text.as_bytes());
    bytes
}

/// A batch file: CRLF line endings, written at run time.
fn batch(lines: &[&str]) -> Vec<u8> {
    let mut text = lines.join("\r\n");
    text.push_str("\r\n");
    text.into_bytes()
}

const PS_FIRST: &str = if cfg!(windows) {
    r"C:\jt-first"
} else {
    "/opt/jt-first"
};
/// What a bash script prepends, and the PATH entry it reads back as: under MSYS PATH is
/// returned in its Windows form.
const BASH_FIRST: (&str, &str) = if cfg!(windows) {
    ("/c/jt-first", r"C:\jt-first")
} else {
    ("/opt/jt-first", "/opt/jt-first")
};
const SEP: char = if cfg!(windows) { ';' } else { ':' };

fn assert_three(result: &Value, first: &str) {
    assert_eq!(
        upper_names(result),
        ["JT_CHANGED", "JT_NEW", "PATH"],
        "{result}"
    );
    assert_eq!(value(result, "JT_NEW"), "one");
    assert_eq!(value(result, "JT_CHANGED"), "after");
    assert!(
        value(result, "PATH").starts_with(&format!("{first}{SEP}")),
        "{result}"
    );
    assert_eq!(result["kind"], json!("script"));
    assert_eq!(result["warnings"], json!([]));
}

#[test]
fn powershell_reports_new_changed_and_path() {
    need!(Sh::PowerShell, "powershell set");
    let project = Project::new("ps-set");
    let script = format!(
        "$env:JT_NEW = 'one'\n$env:JT_CHANGED = 'after'\n$env:PATH = '{PS_FIRST}' + [IO.Path]::PathSeparator + $env:PATH\nWrite-Host 'chatter'\n"
    );
    let result = run(
        &project,
        Sh::PowerShell,
        "setup.ps1",
        script.as_bytes(),
        &[],
        LIMIT,
    )
    .unwrap();
    assert_three(&result, PS_FIRST);
}

#[test]
fn cmd_reports_new_changed_and_path() {
    need!(Sh::Cmd, "cmd set");
    let project = Project::new("cmd-set");
    let script = batch(&[
        "@echo off",
        "echo chatter JT_FAKE=1",
        "set \"JT_NEW=one\"",
        "set \"JT_CHANGED=after\"",
        "set \"PATH=C:\\jt-first;%PATH%\"",
    ]);
    let result = run(&project, Sh::Cmd, "setup.bat", &script, &[], LIMIT).unwrap();
    assert_three(&result, r"C:\jt-first");
}

#[test]
fn bash_reports_new_changed_and_path() {
    need!(Sh::Bash, "bash set");
    let project = Project::new("bash-set");
    let script = format!(
        "export JT_NEW=one\nexport JT_CHANGED=after\nexport PATH=\"{}:$PATH\"\necho chatter\n",
        BASH_FIRST.0
    );
    let result = run(
        &project,
        Sh::Bash,
        "setup.sh",
        script.as_bytes(),
        &[],
        LIMIT,
    )
    .unwrap();
    assert_three(&result, BASH_FIRST.1);
}

#[test]
fn powershell_and_bash_receive_arguments_byte_for_byte() {
    let cases: [(Sh, &str, &str); 2] = [
        (
            Sh::PowerShell,
            "args.ps1",
            "$env:JT_ARG = $args[0]\n$env:JT_ARG2 = $args[1]\n",
        ),
        (
            Sh::Bash,
            "args.sh",
            "export JT_ARG=\"$1\"\nexport JT_ARG2=\"$2\"\n",
        ),
    ];
    for (sh, file, script) in cases {
        if let Err(reason) = available(sh) {
            println!("skipped: arguments for {file}: {reason}");
            continue;
        }
        let project = Project::new(&format!("args-{file}"));
        let result = run(
            &project,
            sh,
            file,
            script.as_bytes(),
            &[HOSTILE, DATE_LIKE],
            LIMIT,
        )
        .unwrap();
        assert_eq!(value(&result, "JT_ARG"), HOSTILE, "{file}");
        assert_eq!(value(&result, "JT_ARG2"), DATE_LIKE, "{file}");
    }
}

#[test]
fn cmd_refuses_unquotable_arguments_and_passes_allowed_ones() {
    need!(Sh::Cmd, "cmd arguments");
    let project = Project::new("cmd-args");
    let script = batch(&["@echo off", "set \"JT_ARG=%~1\"", "set \"JT_ARG2=%~2\""]);
    assert_eq!(
        code(run(
            &project,
            Sh::Cmd,
            "args.cmd",
            &script,
            &[HOSTILE],
            LIMIT
        )),
        "bad_args"
    );
    let result = run(
        &project,
        Sh::Cmd,
        "args.cmd",
        &script,
        &["x64", r"C:\VS\bin"],
        LIMIT,
    )
    .unwrap();
    assert_eq!(value(&result, "JT_ARG"), "x64");
    assert_eq!(value(&result, "JT_ARG2"), r"C:\VS\bin");
}

#[test]
fn a_changed_file_is_refused_before_anything_runs() {
    let project = Project::new("hash");
    let touched = project.outside("ran.txt");
    let (file, shell, original) = if cfg!(windows) {
        (
            "setup.ps1",
            "powershell",
            format!(
                "Set-Content -LiteralPath '{}' -Value x # 0\n",
                touched.display()
            ),
        )
    } else {
        (
            "setup.sh",
            "bash",
            format!("echo x > '{}' # 0\n", touched.display()),
        )
    };
    let confirmed = sha256::hex(original.as_bytes());
    let changed = original.replace("# 0", "# 1");
    project.write(file, changed.as_bytes());
    let result = capture(
        &params(&project, file, shell, &[], &confirmed, base(None)),
        LIMIT,
    );
    assert_eq!(code(result), "hash_mismatch");
    assert!(!touched.exists(), "the script ran");
}

#[test]
fn paths_that_leave_the_root_are_refused() {
    let project = Project::new("escape");
    std::fs::create_dir_all(project.outside("elsewhere")).unwrap();
    let script = b"exit 0\n";
    std::fs::write(project.outside("elsewhere").join("setup.ps1"), script).unwrap();
    std::fs::write(project.outside("setup.ps1"), script).unwrap();
    let sha = sha256::hex(script);
    let refuse = |path: &str| {
        capture(
            &params(&project, path, "auto", &[], &sha, base(None)),
            LIMIT,
        )
    };
    assert_eq!(code(refuse("../setup.ps1")), "outside_root");
    let link = project.root().join("link");
    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let made = std::process::Command::new(system.join("cmd.exe"))
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(project.outside("elsewhere"))
            .output()
            .unwrap();
        assert!(made.status.success(), "mklink /J failed");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(project.outside("elsewhere"), &link).unwrap();
    assert_eq!(code(refuse("link/setup.ps1")), "outside_root");
}

#[test]
fn a_nonzero_exit_is_a_script_failure() {
    let cases: [(Sh, &str, Vec<u8>); 3] = [
        (
            Sh::PowerShell,
            "fail.ps1",
            b"$env:JT_NEW = 'one'\nexit 3\n".to_vec(),
        ),
        (
            Sh::Cmd,
            "fail.bat",
            batch(&["@echo off", "set JT_NEW=one", "exit /b 3"]),
        ),
        (Sh::Bash, "fail.sh", b"export JT_NEW=one\nexit 3\n".to_vec()),
    ];
    for (sh, file, script) in cases {
        if let Err(reason) = available(sh) {
            println!("skipped: exit code for {file}: {reason}");
            continue;
        }
        let project = Project::new(&format!("fail-{file}"));
        match run(&project, sh, file, &script, &[], LIMIT) {
            Err(failure) => {
                assert_eq!(failure.code, "script_failed", "{file}");
                assert!(failure.message.contains('3'), "{file}: {}", failure.message);
            }
            Ok(value) => panic!("{file}: expected script_failed, got {value}"),
        }
    }
}

/// Whether a process id is still running, asked of the system's own tools.
fn running(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let output = std::process::Command::new(system.join("tasklist.exe"))
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
    }
    #[cfg(not(windows))]
    {
        let output = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&output.stdout);
        let stat = stat.trim();
        !stat.is_empty() && !stat.starts_with('Z')
    }
}

#[test]
fn a_slow_script_times_out_and_its_whole_tree_ends() {
    let project = Project::new("timeout");
    let pid_file = project.outside("child.pid");
    let (sh, file, script) = if cfg!(windows) {
        (
            Sh::PowerShell,
            "slow.ps1",
            format!(
                "$p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\PING.EXE') -ArgumentList '-n','120','127.0.0.1' -NoNewWindow -PassThru\nSet-Content -LiteralPath '{}' -Value $p.Id\nStart-Sleep -Seconds 60\n",
                pid_file.display()
            ),
        )
    } else {
        (
            Sh::Bash,
            "slow.sh",
            format!("sleep 60 &\necho $! > '{}'\nsleep 60\n", pid_file.display()),
        )
    };
    need!(sh, "timeout");
    // A slow machine can reach the limit before the shell has started the child; then the
    // same script gets a longer limit. Every attempt must still end as a timeout.
    for seconds in [3, 10, 30] {
        let limit = Duration::from_secs(seconds);
        let started = Instant::now();
        let result = run(&project, sh, file, script.as_bytes(), &[], limit);
        assert_eq!(code(result), "timeout");
        assert!(started.elapsed() < limit + Duration::from_secs(12));
        if std::fs::read_to_string(&pid_file).is_ok_and(|text| !text.trim().is_empty()) {
            break;
        }
    }
    let pid: u32 = std::fs::read_to_string(&pid_file)
        .expect("the script reported its child")
        .trim()
        .parse()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while running(pid) {
        assert!(
            Instant::now() < deadline,
            "process {pid} outlived the capture"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn output_over_the_cap_is_refused() {
    let over = MAX_OUTPUT_BYTES + 1024 * 1024;
    let cases: [(Sh, &str, String); 2] = [
        (
            Sh::PowerShell,
            "loud.ps1",
            format!("[Console]::Out.Write('x' * {over})\n"),
        ),
        (Sh::Bash, "loud.sh", format!("head -c {over} /dev/zero\n")),
    ];
    for (sh, file, script) in cases {
        if let Err(reason) = available(sh) {
            println!("skipped: output cap for {file}: {reason}");
            continue;
        }
        let project = Project::new(&format!("loud-{file}"));
        assert_eq!(
            code(run(&project, sh, file, script.as_bytes(), &[], LIMIT)),
            "output_too_large",
            "{file}"
        );
    }
}

#[test]
fn lookalike_markers_and_assignments_in_output_change_nothing() {
    let fake = "\nJTCMARK00000000000000000000000000000000:SNAP2\nJT_FAKE=1\0\nJTCMARK00000000000000000000000000000000:END2\nJT_OTHER=2\n";
    let ps_fake = fake.replace('\n', "`n").replace('\0', "`0");
    let cases: [(Sh, &str, String); 2] = [
        (
            Sh::PowerShell,
            "noisy.ps1",
            format!("[Console]::Out.Write(\"{ps_fake}\")\n$env:JT_NEW = 'one'\n[Console]::Out.Write(\"{ps_fake}\")\n"),
        ),
        (
            Sh::Bash,
            "noisy.sh",
            format!("printf '{0}'\nexport JT_NEW=one\nprintf '{0}'\n", fake.replace('\n', "\\n").replace('\0', "\\0")),
        ),
    ];
    for (sh, file, script) in cases {
        if let Err(reason) = available(sh) {
            println!("skipped: lookalike output for {file}: {reason}");
            continue;
        }
        let project = Project::new(&format!("noisy-{file}"));
        let result = run(&project, sh, file, script.as_bytes(), &[], LIMIT).unwrap();
        assert_eq!(upper_names(&result), ["JT_NEW"], "{file}: {result}");
    }
}

#[test]
fn jenny_and_private_names_never_come_back_and_unicode_round_trips() {
    let cases: [(Sh, &str, Vec<u8>); 2] = [
        (
            Sh::PowerShell,
            "names.ps1",
            bom(&format!(
                "$env:JENNY_X = '1'\n$env:jenny_lower = '1'\n$env:__JENNY_TC_FAKE = '1'\n$env:JT_UNI = '{UNICODE}'\n"
            )),
        ),
        (
            Sh::Bash,
            "names.sh",
            format!("export JENNY_X=1 jenny_lower=1 __JENNY_TC_FAKE=1\nexport JT_UNI='{UNICODE}'\n").into_bytes(),
        ),
    ];
    for (sh, file, script) in cases {
        if let Err(reason) = available(sh) {
            println!("skipped: names for {file}: {reason}");
            continue;
        }
        let project = Project::new(&format!("names-{file}"));
        let result = run(&project, sh, file, &script, &[], LIMIT).unwrap();
        assert_eq!(upper_names(&result), ["JT_UNI"], "{file}: {result}");
        assert_eq!(value(&result, "JT_UNI"), UNICODE, "{file}");
    }
}

#[test]
fn names_a_script_removes_are_reported_as_removed() {
    let cases: [(Sh, &str, &str); 2] = [
        (
            Sh::PowerShell,
            "drop.ps1",
            "Remove-Item Env:JT_SAME\n$env:JT_NEW = 'one'\n",
        ),
        (Sh::Bash, "drop.sh", "unset JT_SAME\nexport JT_NEW=one\n"),
    ];
    for (sh, file, script) in cases {
        if let Err(reason) = available(sh) {
            println!("skipped: removed names for {file}: {reason}");
            continue;
        }
        let project = Project::new(&format!("drop-{file}"));
        let result = run(&project, sh, file, script.as_bytes(), &[], LIMIT).unwrap();
        assert_eq!(upper_names(&result), ["JT_NEW"], "{file}: {result}");
        assert_eq!(result["removed"], json!(["JT_SAME"]), "{file}: {result}");
    }
}

/// `BASH_ENV` names a file bash would run before the project's script. The capture takes
/// it out of the shell's environment, so that file never runs.
#[test]
fn bash_does_not_run_a_startup_file_named_in_the_base_environment() {
    let (shell, extra) = need!(Sh::Bash, "bash startup file");
    let project = Project::new("bash-env");
    let ran = project.outside("startup-ran.txt");
    let startup = project.outside("startup.sh");
    std::fs::write(
        &startup,
        format!(
            "echo ran > '{}'\n",
            ran.to_string_lossy().replace('\\', "/")
        ),
    )
    .unwrap();
    let sha = project.write("setup.sh", b"export JT_NEW=one\n");
    let mut base = base(extra.as_deref());
    base.insert("BASH_ENV".into(), json!(startup.to_string_lossy()));
    base.insert("ENV".into(), json!(startup.to_string_lossy()));
    let result = capture(&params(&project, "setup.sh", shell, &[], &sha, base), LIMIT).unwrap();
    assert_eq!(upper_names(&result), ["JT_NEW"], "{result}");
    assert!(!ran.exists(), "the startup file ran");
}

/// Git Bash hands back PATH in Windows form; the capture does the same for every other
/// variable that holds a folder, and leaves a value that only looks like one alone.
#[cfg(windows)]
#[test]
fn git_bash_returns_folder_variables_in_windows_form() {
    need!(Sh::Bash, "git bash folder variables");
    let project = Project::new("bash-folders");
    let script = "export JT_HOME=/c/Windows\nexport JT_LIB_PATH=/c/Windows:/c/Users\nexport JT_URL=/c/Windows\n\
        export JT_PUBLIC_PATH=/\nexport JT_BASE_PATH=/jt-no-such-folder/api\nexport JT_MIXED_PATH=/c/Windows:/jt-no-such-folder\n";
    let result = run(
        &project,
        Sh::Bash,
        "folders.sh",
        script.as_bytes(),
        &[],
        LIMIT,
    )
    .unwrap();
    assert_eq!(value(&result, "JT_HOME"), r"C:\Windows", "{result}");
    assert_eq!(
        value(&result, "JT_LIB_PATH"),
        r"C:\Windows;C:\Users",
        "{result}"
    );
    assert_eq!(value(&result, "JT_URL"), "/c/Windows", "{result}");
    // A value that is a URL path, or names a folder that is not there, stays as written.
    assert_eq!(value(&result, "JT_PUBLIC_PATH"), "/", "{result}");
    assert_eq!(
        value(&result, "JT_BASE_PATH"),
        "/jt-no-such-folder/api",
        "{result}"
    );
    assert_eq!(
        value(&result, "JT_MIXED_PATH"),
        "/c/Windows:/jt-no-such-folder",
        "{result}"
    );
}

/// A process that left the script's process group (`setsid`) still ends with the capture:
/// the helper adopts orphans and ends the ones carrying this capture's mark.
#[cfg(target_os = "linux")]
#[test]
fn a_process_that_left_the_group_still_ends_on_linux() {
    need!(Sh::Bash, "setsid escape");
    if on_path("setsid").is_err() {
        println!("skipped: setsid escape: setsid is not on PATH");
        return;
    }
    assert!(jenny_toolchain::containment::contain_children());
    let project = Project::new("setsid");
    let pid_file = project.outside("escaped.pid");
    let script = format!(
        "setsid sleep 60 &\necho $! > '{}'\nsleep 60\n",
        pid_file.display()
    );
    let result = run(
        &project,
        Sh::Bash,
        "escape.sh",
        script.as_bytes(),
        &[],
        Duration::from_secs(3),
    );
    assert_eq!(code(result), "timeout");
    let pid: u32 = std::fs::read_to_string(&pid_file)
        .expect("the script reported its child")
        .trim()
        .parse()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while running(pid) {
        assert!(
            Instant::now() < deadline,
            "process {pid} outlived the capture"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}
