//! Command line, UTF-16, and environment block builders for `CreateProcessW`.
//!
//! Pure and platform independent so unit tests run on every OS.

/// Encode `text` as a NUL-terminated UTF-16 vector for Win32 `W` APIs.
pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Quote one argument vector exactly as CPython 3.11's `subprocess.list2cmdline`
/// does, including its habit of doubling trailing backslashes in a quoted
/// argument.
pub fn list2cmdline<S: AsRef<str>>(args: &[S]) -> String {
    let mut result = String::new();
    for (index, arg) in args.iter().enumerate() {
        let arg = arg.as_ref();
        if index > 0 {
            result.push(' ');
        }
        let need_quote = arg.contains(' ') || arg.contains('\t') || arg.is_empty();
        if need_quote {
            result.push('"');
        }
        let mut backslashes = 0usize;
        for c in arg.chars() {
            match c {
                '\\' => backslashes += 1,
                '"' => {
                    push_backslashes(&mut result, backslashes * 2);
                    backslashes = 0;
                    result.push_str("\\\"");
                }
                _ => {
                    push_backslashes(&mut result, backslashes);
                    backslashes = 0;
                    result.push(c);
                }
            }
        }
        push_backslashes(&mut result, backslashes);
        if need_quote {
            // CPython appends the pending backslashes a second time here.
            push_backslashes(&mut result, backslashes);
            result.push('"');
        }
    }
    result
}

fn push_backslashes(out: &mut String, count: usize) {
    out.extend(std::iter::repeat_n('\\', count));
}

/// The command line handed to `CreateProcessW` by `jenny-launch`: `list2cmdline`,
/// except for `cmd /d /s /c <string>`, whose command string is passed through
/// verbatim inside one pair of quotes, matching Python's bootstrap child.
pub fn target_command_line<S: AsRef<str>>(argv: &[S]) -> String {
    if let [program, d, s, c, command] = argv {
        let program_name = program
            .as_ref()
            .replace('\\', "/")
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_lowercase();
        let switches = [d, s, c].map(|flag| flag.as_ref().to_lowercase());
        if (program_name == "cmd" || program_name == "cmd.exe")
            && switches.iter().map(String::as_str).eq(["/d", "/s", "/c"])
        {
            let head = list2cmdline(&[program.as_ref(), d.as_ref(), s.as_ref(), c.as_ref()]);
            return format!("{head} \"{}\"", command.as_ref());
        }
    }
    list2cmdline(argv)
}

/// Build a Unicode environment block preserving pair order: `KEY=value` entries
/// separated by NUL, ending with an extra NUL. Returns `None` for a key
/// `CreateProcessW` would refuse: empty, or with `=` anywhere after the first
/// character (a leading `=` is legal, for entries such as `=C:`).
pub fn env_block_unsorted(pairs: &[(String, String)]) -> Option<Vec<u16>> {
    let mut block: Vec<u16> = Vec::new();
    for (key, value) in pairs {
        if key.is_empty() || key.chars().skip(1).any(|c| c == '=') {
            return None;
        }
        block.extend(key.encode_utf16());
        block.push(u16::from(b'='));
        block.extend(value.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Some(block)
}

/// Append one argument quoted by the rules the Microsoft C runtime parses back
/// into the same argument: quotes only when empty or containing space, tab,
/// line break, vertical tab, or quote; backslashes are doubled only before a
/// quote or the closing quote.
pub fn push_quoted_msvc(out: &mut String, arg: &str) {
    let plain = !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\u{b}', '"']);
    if plain {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                push_backslashes(out, backslashes * 2 + 1);
                out.push('"');
                backslashes = 0;
            }
            _ => {
                push_backslashes(out, backslashes);
                out.push(c);
                backslashes = 0;
            }
        }
    }
    push_backslashes(out, backslashes * 2);
    out.push('"');
}

/// Characters `cmd` reads as syntax in a script path.
pub const CMD_PATH_REFUSED: &[char] = &['"', '%', '^', '&', '|', '<', '>', '!', '(', ')'];

/// `^[A-Za-z0-9_.:=,/\\+-]+$`: the only arguments safe to hand a batch file, since
/// `cmd` has no reliable quoting.
pub fn cmd_safe_arg(arg: &str) -> bool {
    !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.:=,/\\+-".contains(c))
}

/// Build a command line using Microsoft C runtime quoting: program first, then
/// each argument separated by a single space.
pub fn command_line_msvc(program: &str, args: &[String]) -> String {
    let mut line = String::new();
    push_quoted_msvc(&mut line, program);
    for arg in args {
        line.push(' ');
        push_quoted_msvc(&mut line, arg);
    }
    line
}

/// Fold one environment key the way Windows compares them: per UTF-16 code unit,
/// with simple one-to-one uppercasing. A character whose full uppercase is more
/// than one character (`\u{df}` becomes `SS`) or changes its UTF-16 length stays as
/// it is, so `STRASSE` and `stra\u{df}e` remain different keys.
fn fold_env_key(key: &str) -> Vec<u16> {
    let mut folded = Vec::with_capacity(key.len());
    for c in key.chars() {
        let mut upper = c.to_uppercase();
        let mapped = match (upper.next(), upper.next()) {
            (Some(u), None) if u.len_utf16() == c.len_utf16() => u,
            _ => c,
        };
        let mut units = [0u16; 2];
        folded.extend_from_slice(mapped.encode_utf16(&mut units));
    }
    folded
}

/// Build a UTF-16 environment block sorted by key as `CreateProcessW` expects,
/// ended by a double NUL. Keys compare case-insensitively per UTF-16 code unit
/// with simple one-to-one uppercasing (see `fold_env_key`); the keys themselves
/// are written unchanged. Returns `None` when a key is empty or contains `=`
/// after its first character, any text holds a NUL, or two keys compare equal.
pub fn env_block_sorted(pairs: &[(String, String)]) -> Option<Vec<u16>> {
    let mut sorted: Vec<(Vec<u16>, &(String, String))> = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let (key, value) = pair;
        // By characters: a byte offset inside a wide first character would skip the whole check (JB-532).
        let key_ok = !key.is_empty() && !key.chars().skip(1).any(|c| c == '=');
        if !key_ok || key.contains('\0') || value.contains('\0') {
            return None;
        }
        sorted.push((fold_env_key(key), pair));
    }
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    if sorted
        .windows(2)
        .any(|pair| matches!(pair, [first, second] if first.0 == second.0))
    {
        return None;
    }
    let mut block: Vec<u16> = Vec::new();
    for (_, (key, value)) in sorted {
        block.extend(key.encode_utf16());
        block.push(u16::from(b'='));
        block.extend(value.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Some(block)
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
mod tests {
    use super::*;

    #[test]
    fn wide_appends_nul() {
        assert_eq!(wide("AB"), vec![b'A' as u16, b'B' as u16, 0]);
        assert_eq!(wide(""), vec![0]);
    }

    #[test]
    fn target_command_line_preserves_cmd_verbatim_quirk() {
        assert_eq!(
            target_command_line(&[
                "C:\\Windows\\System32\\cmd.exe",
                "/d",
                "/s",
                "/c",
                "echo \"a b\""
            ]),
            "C:\\Windows\\System32\\cmd.exe /d /s /c \"echo \"a b\"\""
        );
    }

    #[test]
    fn env_block_sorted_checks_keys_that_start_with_a_wide_character() {
        let pair = |k: &str, v: &str| (k.to_owned(), v.to_owned());
        // JB-532: the check must not skip by bytes, or "é=evil" passes and reads back as key "é".
        assert_eq!(env_block_sorted(&[pair("\u{e9}=evil", "v")]), None);
        assert_eq!(env_block_sorted(&[pair("\u{1f600}=x", "v")]), None);
        assert!(env_block_sorted(&[pair("\u{e9}", "v"), pair("=C:", "v")]).is_some());
    }

    #[test]
    fn env_block_unsorted_keeps_order_and_rejects_bad_keys() {
        let pairs = vec![
            ("Z".to_owned(), "1".to_owned()),
            ("A".to_owned(), "2".to_owned()),
        ];
        let text = String::from_utf16(&env_block_unsorted(&pairs).unwrap()).unwrap();
        assert_eq!(text, "Z=1\0A=2\0\0");
        assert!(env_block_unsorted(&[("".to_owned(), "v".to_owned())]).is_none());
        assert!(env_block_unsorted(&[("A=B".to_owned(), "v".to_owned())]).is_none());
        assert!(env_block_unsorted(&[("=C:".to_owned(), "C:\\".to_owned())]).is_some());
    }

    #[test]
    fn msvc_quoting_and_sorted_env_block() {
        let args = vec!["two words".to_owned(), r"C:\my dir\".to_owned()];
        assert_eq!(
            command_line_msvc(r"C:\Program Files\app.exe", &args),
            "\"C:\\Program Files\\app.exe\" \"two words\" \"C:\\my dir\\\\\""
        );
        let pairs = vec![
            ("zeta".to_owned(), "1".to_owned()),
            ("Alpha".to_owned(), "two".to_owned()),
        ];
        let text = String::from_utf16(&env_block_sorted(&pairs).unwrap()).unwrap();
        assert_eq!(text, "Alpha=two\0zeta=1\0\0");
        assert!(env_block_sorted(&[
            ("Path".to_owned(), "a".to_owned()),
            ("PATH".to_owned(), "b".to_owned()),
        ])
        .is_none());
    }

    #[test]
    fn env_keys_compare_per_code_unit_not_by_full_unicode_uppercase() {
        let pair = |k: &str, v: &str| (k.to_owned(), v.to_owned());
        let block = env_block_sorted(&[pair("STRASSE", "1"), pair("stra\u{df}e", "2")]).unwrap();
        assert_eq!(
            String::from_utf16(&block).unwrap(),
            "STRASSE=1\0stra\u{df}e=2\0\0"
        );
        assert!(env_block_sorted(&[pair("Path", "a"), pair("PATH", "b")]).is_none());
        assert!(
            env_block_sorted(&[pair("\u{e9}t\u{e9}", "a"), pair("\u{c9}T\u{c9}", "b")]).is_none()
        );
        let sorted = env_block_sorted(&[
            pair("\u{e9}t\u{e9}", "5"),
            pair("_under", "4"),
            pair("zeta", "3"),
            pair("beta", "2"),
            pair("Alpha", "1"),
        ])
        .unwrap();
        assert_eq!(
            String::from_utf16(&sorted).unwrap(),
            "Alpha=1\0beta=2\0zeta=3\0_under=4\0\u{e9}t\u{e9}=5\0\0"
        );
    }

    #[test]
    fn cmd_safe_arg_allows_only_the_plain_set() {
        for ok in ["--release", "out/dir", r"C:\x\y", "a=b,c+d-e_f.g:h"] {
            assert!(cmd_safe_arg(ok), "{ok}");
        }
        for bad in [
            "", "a&b", "%PATH%", "x y", "a^b", "a|b", "\"q\"", "a!b", "(a)", "<a>",
        ] {
            assert!(!cmd_safe_arg(bad), "{bad}");
        }
    }

    fn msvc_line(program: &str, args: &[&str]) -> String {
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        command_line_msvc(program, &args)
    }

    #[test]
    fn msvc_plain_arguments_are_left_alone() {
        assert_eq!(
            msvc_line(r"C:\g\game.exe", &["--fast", "a=b", r"C:\x\y"]),
            r"C:\g\game.exe --fast a=b C:\x\y"
        );
    }

    #[test]
    fn msvc_spaces_and_empty_arguments_are_quoted() {
        assert_eq!(
            msvc_line(r"C:\Program Files\g.exe", &["two words", "", "tab\there"]),
            "\"C:\\Program Files\\g.exe\" \"two words\" \"\" \"tab\there\""
        );
    }

    #[test]
    fn msvc_quotes_are_escaped_and_backslashes_doubled() {
        assert_eq!(msvc_line("p", &[r#"say "hi""#]), r#"p "say \"hi\"""#);
        assert_eq!(msvc_line("p", &[r#"a\"b"#]), r#"p "a\\\"b""#);
        assert_eq!(msvc_line("p", &[r#"\\"x"#]), r#"p "\\\\\"x""#);
    }

    #[test]
    fn msvc_trailing_backslashes_are_doubled_only_inside_quotes() {
        assert_eq!(msvc_line("p", &[r"C:\dir\"]), r"p C:\dir\");
        assert_eq!(msvc_line("p", &[r"C:\my dir\"]), r#"p "C:\my dir\\""#);
        assert_eq!(msvc_line("p", &[r"\\"]), r"p \\");
        assert_eq!(msvc_line("p", &["a b\\\\"]), "p \"a b\\\\\\\\\"");
    }

    #[test]
    fn sorted_env_block_handles_empty_invalid_duplicates_and_non_ascii() {
        let pairs = vec![
            ("zeta".to_owned(), "1".to_owned()),
            ("Alpha".to_owned(), "two".to_owned()),
            ("beta".to_owned(), "".to_owned()),
            ("ALPHA2".to_owned(), "x=y".to_owned()),
        ];
        let block = env_block_sorted(&pairs).unwrap();
        assert_eq!(
            String::from_utf16(&block).unwrap(),
            "Alpha=two\0ALPHA2=x=y\0beta=\0zeta=1\0\0"
        );
        assert_eq!(env_block_sorted(&[]).unwrap(), vec![0, 0]);
        let one = |k: &str, v: &str| env_block_sorted(&[(k.to_owned(), v.to_owned())]);
        assert!(one("", "v").is_none());
        assert!(one("A=B", "v").is_none());
        assert!(one("A\0B", "v").is_none());
        assert!(one("A", "v\0w").is_none());
        assert!(one("=C:", r"C:\x").is_some());
        let pair = |k: &str, v: &str| (k.to_owned(), v.to_owned());
        assert!(
            env_block_sorted(&[pair("zeta", "1"), pair("path", "a"), pair("Path", "b")]).is_none()
        );
        assert!(env_block_sorted(&[pair("Path", "a"), pair("PATHEXT", "b")]).is_some());
        let utf16 =
            env_block_sorted(&[("Pfad".to_owned(), "gr\u{fc}n \u{1f600}".to_owned())]).unwrap();
        assert_eq!(
            String::from_utf16(&utf16).unwrap(),
            "Pfad=gr\u{fc}n \u{1f600}\0\0"
        );
    }
}
