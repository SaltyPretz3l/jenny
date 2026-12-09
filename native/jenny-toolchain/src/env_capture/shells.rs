//! How each shell runs a setup script between two environment snapshots, and how the
//! snapshots are read back from its output.
//!
//! Each snapshot sits between a start line `<marker>:SNAP<n>` and an end line
//! `<marker>:END<n>`, where the marker is unique to the call. Everything outside the two
//! marked regions, the script's own output included, is ignored.

use std::ffi::OsString;
use std::path::Path;

use super::run::Invocation;
use super::Shell;
use crate::protocol::Failure;

/// PowerShell and pwsh: reads the marker, script path and the numbered arguments from
/// the private variables (plain strings: nothing parses them, so a date-like or numeric
/// argument stays text), removes them, snapshots, dot-sources the script with the arguments
/// splatted, snapshots again. In a script file `exit 3` ends only the script and sets
/// `$LASTEXITCODE`, so a non-zero `$LASTEXITCODE` afterwards (from `exit` or from the
/// script's last native command) ends the shell with that code. Snapshots are written
/// as UTF-8 bytes straight to standard output, `NAME=value` records each ended by NUL.
/// The text holds no double quote, so the Windows command line carries it unchanged.
const POWERSHELL_TEXT: &str = concat!(
    "$__jt_m = $env:__JENNY_TC_MARK; $__jt_s = $env:__JENNY_TC_SCRIPT; $__jt_a = @(); ",
    "for ($__jt_i = 0; $__jt_i -lt [int]$env:__JENNY_TC_ARGC; $__jt_i++) { ",
    "$__jt_k = '__JENNY_TC_ARG_' + $__jt_i; ",
    "$__jt_a += [string][Environment]::GetEnvironmentVariable($__jt_k); ",
    "[Environment]::SetEnvironmentVariable($__jt_k, $null) }; ",
    "foreach ($__jt_k in @('__JENNY_TC_MARK', '__JENNY_TC_SCRIPT', '__JENNY_TC_ARGC')) { ",
    "[Environment]::SetEnvironmentVariable($__jt_k, $null) }; ",
    "$__jt_nl = [string][char]10; $__jt_z = [string][char]0; ",
    "$__jt_o = [Console]::OpenStandardOutput(); ",
    "function __jt_snap([string]$t) { ",
    "$b = New-Object System.Text.StringBuilder; ",
    "[void]$b.Append($__jt_nl + $__jt_m + ':SNAP' + $t + $__jt_nl); ",
    "$e = [Environment]::GetEnvironmentVariables(); ",
    "foreach ($k in @($e.Keys | Sort-Object)) { [void]$b.Append([string]$k + '=' + [string]$e[$k] + $__jt_z) }; ",
    "[void]$b.Append($__jt_nl + $__jt_m + ':END' + $t + $__jt_nl); ",
    "[Console]::Out.Flush(); ",
    "$y = [Text.Encoding]::UTF8.GetBytes($b.ToString()); $__jt_o.Write($y, 0, $y.Length); $__jt_o.Flush() }; ",
    "__jt_snap 1; ",
    "$global:LASTEXITCODE = 0; ",
    "try { $null = . $__jt_s @__jt_a } catch { exit 1 }; ",
    "if ($LASTEXITCODE) { exit $LASTEXITCODE }; ",
    "__jt_snap 2; exit 0",
);

/// bash and zsh, one line with `;` separators so it also survives the Windows form
/// below. Sources `"$__JENNY_TC_SCRIPT" "$@"` (copied to a shell variable first) between
/// two `env -0` snapshots. Under MSYS or Cygwin every path-like variable (a name ending
/// in `PATH`, `_HOME`, `_DIR` or `_ROOT`, and `HOME`, `TMP`, `TEMP`, `TMPDIR`) whose value
/// starts with `/` is written in its Windows form, the form the rest of Jenny reads. `PATH`
/// is always converted; any other variable only when every entry in it exists on disk and
/// none is `/` alone, so a URL path such as `PUBLIC_PATH=/` or `BASE_PATH=/api` is left as
/// written. The conversion runs in a subshell, so it changes nothing the script sees. A
/// failed first snapshot ends the shell with 0 and no
/// markers, which reads as `capture_failed`; the script does not run.
const POSIX_TEXT: &str = concat!(
    "set +f; ",
    "__jt_m=$__JENNY_TC_MARK; __jt_s=$__JENNY_TC_SCRIPT; ",
    "unset __JENNY_TC_MARK __JENNY_TC_SCRIPT __JENNY_TC_ARGS; ",
    "__jt_snap() { printf '\\n%s:SNAP%s\\n' \"$__jt_m\" \"$1\" || return 1; ",
    "case \"$OSTYPE\" in msys*|cygwin*) ( set --; ",
    "for __jt_n in $(/usr/bin/env | /usr/bin/sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=\\/.*/\\1/p'); do ",
    "case \"$__jt_n\" in *PATH|HOME|*_HOME|*_DIR|*_ROOT|TMP|TEMP|TMPDIR) ",
    "eval \"__jt_x=\\${$__jt_n+x}; __jt_v=\\$$__jt_n\"; test \"$__jt_x\" = x || continue; ",
    "if test \"$__jt_n\" != PATH; then __jt_ok=x; __jt_i=$IFS; IFS=:; set -f; ",
    "for __jt_p in $__jt_v; do ",
    "if test \"$__jt_p\" = / || ! test -e \"$__jt_p\"; then __jt_ok=; fi; done; ",
    "set +f; IFS=$__jt_i; test \"$__jt_ok\" = x || continue; fi; ",
    "set -- \"$@\" \"$__jt_n=$(/usr/bin/cygpath -w -p \"$__jt_v\")\" ;; esac; done; ",
    "exec /usr/bin/env -0 \"$@\" ) ;; ",
    "*) /usr/bin/env -0 ;; esac || return 1; ",
    "printf '\\n%s:END%s\\n' \"$__jt_m\" \"$1\"; }; ",
    "__jt_snap 1 || exit 0; ",
    ". \"$__jt_s\" \"$@\"; __jt_status=$?; ",
    "if test \"$__jt_status\" -ne 0; then exit \"$__jt_status\"; fi; ",
    "__jt_snap 2; exit 0",
);

/// On Windows the MSYS and Cygwin runtimes parse their own command line and treat single
/// quotes and globs specially, so only this short text is passed there. It turns off
/// globbing, and `eval` runs the code from `__JENNY_TC_CODE`; the arguments come from
/// `__JENNY_TC_ARG_<n>` variables, rebuilt into `"$@"`.
#[cfg(windows)]
const POSIX_WINDOWS_COMMAND: &str = "set -f;eval $__JENNY_TC_CODE";
#[cfg(windows)]
const POSIX_WINDOWS_ARGS: &str = concat!(
    "set --; __jt_i=0; ",
    "while test \"$__jt_i\" -lt \"$__JENNY_TC_ARGC\"; do ",
    "eval \"set -- \\\"\\$@\\\" \\\"\\$__JENNY_TC_ARG_$__jt_i\\\"\"; ",
    "unset \"__JENNY_TC_ARG_$__jt_i\"; __jt_i=$((__jt_i+1)); done; ",
    "unset __JENNY_TC_ARGC __JENNY_TC_CODE; ",
);

/// Characters `cmd` would read as syntax in a script path.
const CMD_PATH_REFUSED: &[char] = &['"', '%', '^', '&', '|', '<', '>', '!', '(', ')'];

/// `^[A-Za-z0-9_.:=,/\\+-]+$`: the only arguments `cmd` is given, since it has no safe
/// quoting.
fn cmd_safe_arg(arg: &str) -> bool {
    !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.:=,/\\+-".contains(c))
}

/// The invocation that runs `script` in `shell`.
pub fn build(
    shell: Shell,
    program: &Path,
    script: &Path,
    args: &[String],
    marker: &str,
) -> Result<Invocation, Failure> {
    let Some(script_text) = script.to_str() else {
        return Err(Failure::new(
            "bad_path",
            "The path cannot be handed to a shell.",
        ));
    };
    let mut env = vec![
        ("__JENNY_TC_MARK".to_owned(), marker.to_owned()),
        ("__JENNY_TC_SCRIPT".to_owned(), script_text.to_owned()),
    ];
    let invocation = match shell {
        Shell::PowerShell | Shell::Pwsh => {
            numbered_args(&mut env, args);
            Invocation {
                program: program.to_path_buf(),
                args: [
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    POWERSHELL_TEXT,
                ]
                .into_iter()
                .map(OsString::from)
                .collect(),
                raw: None,
                env,
                unset: &[],
                tree_mark: tree_mark(marker),
            }
        }
        Shell::Bash | Shell::Zsh => posix(shell, program, args, env, marker),
        Shell::Cmd => {
            if script_text
                .chars()
                .any(|c| CMD_PATH_REFUSED.contains(&c) || c.is_control())
            {
                return Err(Failure::new(
                    "bad_path",
                    "The script path holds characters cmd cannot quote.",
                ));
            }
            if !args.iter().all(|arg| cmd_safe_arg(arg)) {
                return Err(Failure::new(
                    "bad_args",
                    "An argument holds characters cmd cannot quote.",
                ));
            }
            let mut call = format!("call \"{script_text}\"");
            for arg in args {
                call.push(' ');
                call.push_str(arg);
            }
            // `/u` makes the internal commands (`echo`, `set`) write UTF-16LE, so values
            // outside the console code page survive. `&&` takes the second snapshot only
            // when the script left error level 0; otherwise cmd exits with that level.
            let line = format!(
                "echo {marker}:SNAP1&set&echo {marker}:END1&{call}&&(echo {marker}:SNAP2&set&echo {marker}:END2)"
            );
            Invocation {
                program: program.to_path_buf(),
                args: Vec::new(),
                raw: Some(format!("/d /u /s /c \"{line}\"")),
                env: Vec::new(),
                unset: &[],
                tree_mark: tree_mark(marker),
            }
        }
    };
    Ok(invocation)
}

/// The arguments as `__JENNY_TC_ARGC` and `__JENNY_TC_ARG_<n>`: data in the environment,
/// never text on a command line.
#[cfg_attr(not(windows), allow(dead_code))]
fn numbered_args(env: &mut Vec<(String, String)>, args: &[String]) {
    env.push(("__JENNY_TC_ARGC".to_owned(), args.len().to_string()));
    for (index, arg) in args.iter().enumerate() {
        env.push((format!("__JENNY_TC_ARG_{index}"), arg.clone()));
    }
}

/// The value a capture's processes carry: unique to the call like the marker, but not the
/// marker itself, which the wrappers keep out of the script's environment.
fn tree_mark(marker: &str) -> String {
    crate::sha256::hex(marker.as_bytes())
}

/// What keeps a POSIX shell from running a startup file before the first snapshot: bash
/// started with `-c` reads the file `BASH_ENV` names (and `ENV` when it runs as `sh`), so
/// those two are left out of its environment; zsh is started with `-f`, which skips its
/// own startup files.
fn quiet_start(shell: Shell) -> (&'static [&'static str], Vec<OsString>) {
    match shell {
        Shell::Zsh => (&[], vec!["-f".into()]),
        _ => (&["BASH_ENV", "ENV"], Vec::new()),
    }
}

#[cfg(not(windows))]
fn posix(
    shell: Shell,
    program: &Path,
    args: &[String],
    env: Vec<(String, String)>,
    marker: &str,
) -> Invocation {
    let (unset, mut argv) = quiet_start(shell);
    argv.extend(["-c".into(), POSIX_TEXT.into(), "jenny-toolchain".into()]);
    argv.extend(args.iter().map(OsString::from));
    Invocation {
        program: program.to_path_buf(),
        args: argv,
        raw: None,
        env,
        unset,
        tree_mark: tree_mark(marker),
    }
}

#[cfg(windows)]
fn posix(
    shell: Shell,
    program: &Path,
    args: &[String],
    mut env: Vec<(String, String)>,
    marker: &str,
) -> Invocation {
    env.push((
        "__JENNY_TC_CODE".to_owned(),
        format!("{POSIX_WINDOWS_ARGS}{POSIX_TEXT}"),
    ));
    numbered_args(&mut env, args);
    let (unset, mut argv) = quiet_start(shell);
    argv.extend(["-c".into(), POSIX_WINDOWS_COMMAND.into()]);
    Invocation {
        program: program.to_path_buf(),
        args: argv,
        raw: None,
        env,
        unset,
        tree_mark: tree_mark(marker),
    }
}

/// One snapshot: `(name, value)` in the order the shell listed them.
pub type Snapshot = Vec<(String, String)>;

/// The two snapshots in `output`, or `capture_failed`.
pub fn parse(shell: Shell, output: &[u8], marker: &str) -> Result<(Snapshot, Snapshot), Failure> {
    let parsed = match shell {
        Shell::Cmd => parse_cmd(output, marker),
        _ => parse_nul(output, marker),
    };
    parsed.ok_or_else(|| {
        Failure::new(
            "capture_failed",
            "The environment could not be read back from the shell.",
        )
    })
}

fn find(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() || from > haystack.len() {
        return None;
    }
    (from..=haystack.len() - needle.len()).find(|&at| &haystack[at..at + needle.len()] == needle)
}

fn rfind(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    (0..=haystack.len() - needle.len())
        .rev()
        .find(|&at| &haystack[at..at + needle.len()] == needle)
}

/// The bytes between the start and end lines of snapshot `n`. The first snapshot is
/// the first start line in the output; the second is the last one, since it is written
/// after the script has finished.
fn region<'a>(output: &'a [u8], start: &[u8], end: &[u8], last: bool) -> Option<&'a [u8]> {
    let begin = if last {
        rfind(output, start)?
    } else {
        find(output, start, 0)?
    } + start.len();
    let stop = find(output, end, begin)?;
    Some(&output[begin..stop])
}

fn record(text: &str) -> Option<(String, String)> {
    let (name, value) = text.split_once('=')?;
    (!name.is_empty()).then(|| (name.to_owned(), value.to_owned()))
}

/// PowerShell, pwsh, bash and zsh: UTF-8 `NAME=value` records each ended by NUL. A record
/// that is not UTF-8 is skipped.
fn parse_nul(output: &[u8], marker: &str) -> Option<(Snapshot, Snapshot)> {
    let snapshot = |n: u8, last: bool| -> Option<Snapshot> {
        let start = format!("\n{marker}:SNAP{n}\n");
        let end = format!("\n{marker}:END{n}\n");
        let bytes = region(output, start.as_bytes(), end.as_bytes(), last)?;
        Some(
            bytes
                .split(|&byte| byte == 0)
                .filter_map(|item| std::str::from_utf8(item).ok())
                .filter_map(record)
                .collect(),
        )
    };
    Some((snapshot(1, false)?, snapshot(2, true)?))
}

fn utf16le(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

/// cmd: `set` lines in UTF-16LE (`cmd /u`). The script's own output may be in another
/// encoding and of odd length, so the markers are searched at every byte offset.
fn parse_cmd(output: &[u8], marker: &str) -> Option<(Snapshot, Snapshot)> {
    let snapshot = |n: u8, last: bool| -> Option<Snapshot> {
        let start = utf16le(&format!("{marker}:SNAP{n}\r\n"));
        let end = utf16le(&format!("{marker}:END{n}\r\n"));
        let bytes = region(output, &start, &end, last)?;
        let (pairs, odd) = bytes.as_chunks::<2>();
        if !odd.is_empty() {
            return None;
        }
        let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
        let text = String::from_utf16(&units).ok()?;
        Some(text.split("\r\n").filter_map(record).collect())
    };
    Some((snapshot(1, false)?, snapshot(2, true)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MARK: &str = "JTCMARKabc";

    #[test]
    fn cmd_arguments_are_limited_to_a_safe_set() {
        for good in ["x64", "C:\\VS\\bin", "a=b,c", "--x", "1.2:3/4+5"] {
            assert!(cmd_safe_arg(good), "{good}");
        }
        for bad in [
            "", "a b", "a\"b", "a&b", "%PATH%", "a^b", "!x!", "(a)", "a|b", "a'b",
        ] {
            assert!(!cmd_safe_arg(bad), "{bad}");
        }
    }

    #[test]
    fn reads_nul_snapshots_and_ignores_text_around_them() {
        let output = format!(
            "noise A=1\n\n{MARK}:SNAP1\nA=1\0B=x=y\0\n{MARK}:END1\nchatter\n\n{MARK}:SNAP2\nA=2\0\n{MARK}:END2\ntail"
        );
        let (before, after) = parse(Shell::Bash, output.as_bytes(), MARK).unwrap();
        assert_eq!(
            before,
            vec![("A".into(), "1".into()), ("B".into(), "x=y".into())]
        );
        assert_eq!(after, vec![("A".into(), "2".into())]);
        let missing = format!("\n{MARK}:SNAP1\nA=1\0\n{MARK}:END1\n");
        assert_eq!(
            parse(Shell::Bash, missing.as_bytes(), MARK)
                .unwrap_err()
                .code,
            "capture_failed"
        );
    }

    #[test]
    fn reads_utf16_cmd_snapshots_at_any_offset() {
        let mut output = vec![b'x'];
        output.extend(utf16le(&format!("{MARK}:SNAP1\r\nA=1\r\n{MARK}:END1\r\n")));
        output.extend(b"odd");
        output.extend(utf16le(&format!(
            "{MARK}:SNAP2\r\nA=\u{e9}\r\nB=2\r\n{MARK}:END2\r\n"
        )));
        let (before, after) = parse(Shell::Cmd, &output, MARK).unwrap();
        assert_eq!(before, vec![("A".into(), "1".into())]);
        assert_eq!(
            after,
            vec![("A".into(), "\u{e9}".into()), ("B".into(), "2".into())]
        );
    }

    #[test]
    fn cmd_refuses_unquotable_paths_and_arguments() {
        let program = Path::new("cmd.exe");
        let bad_path = build(Shell::Cmd, program, Path::new("C:\\a&b\\s.bat"), &[], MARK);
        assert_eq!(bad_path.err().unwrap().code, "bad_path");
        let bad_args = build(
            Shell::Cmd,
            program,
            Path::new("C:\\a\\s.bat"),
            &["a b".to_owned()],
            MARK,
        );
        assert_eq!(bad_args.err().unwrap().code, "bad_args");
        let good = build(
            Shell::Cmd,
            program,
            Path::new("C:\\a b\\s.bat"),
            &["x64".to_owned()],
            MARK,
        )
        .unwrap();
        let raw = good.raw.unwrap();
        assert!(raw.starts_with("/d /u /s /c \""));
        assert!(raw.contains("call \"C:\\a b\\s.bat\" x64&&"));
    }
}
