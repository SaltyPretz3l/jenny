//! A strict `.env` reader. Nothing in the file is ever run.
//!
//! - `KEY=value`, optionally after `export `; keys are `[A-Za-z_][A-Za-z0-9_]*`.
//! - Blank lines and lines starting with `#` are skipped.
//! - Unquoted values end at ` #` (a comment) and are trimmed.
//! - `'single quoted'` values are literal.
//! - `"double quoted"` values understand `\n \r \t \\ \" \$`.
//! - `${NAME}` in unquoted and double-quoted values expands from earlier keys in the same
//!   file, then from the base environment the caller passed (by any spelling of the name
//!   on Windows, where `Path` and `PATH` are one variable); an unknown name expands to
//!   nothing. `$NAME`, `$(...)` and backticks stay literal text.
//! - A later duplicate key wins.
//!
//! Every value and the file's total are bounded while they are built, so a hostile file
//! cannot make the helper allocate more than a few times [`MAX_TOTAL_BYTES`].
//! Warnings name the line number and a reason, never the value.

use std::collections::{BTreeMap, HashMap};

/// The most variables one file may set.
pub const MAX_VARS: usize = 1000;
/// The longest value kept, in UTF-8 bytes.
pub const MAX_VALUE_BYTES: usize = 32 * 1024;
/// The most key and value bytes one file may set in total.
pub const MAX_TOTAL_BYTES: usize = 128 * 1024;
/// The longest key kept.
pub const MAX_KEY_CHARS: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Warning {
    pub line: usize,
    pub reason: &'static str,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Parsed {
    /// Keys and values in the order each key was last set.
    pub vars: Vec<(String, String)>,
    pub warnings: Vec<Warning>,
}

/// The variables while the file is read: a map for lookups, each entry stamped with the
/// order it was last set, and the running byte total.
#[derive(Default)]
struct Vars {
    values: HashMap<String, (usize, String)>,
    next: usize,
    total_bytes: usize,
}

impl Vars {
    fn get(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(|(_, value)| value.as_str())
    }

    /// Sets `key`, or answers the reason it cannot.
    fn set(&mut self, key: &str, value: String) -> Result<(), &'static str> {
        let old = self.values.get(key).map(|(_, old)| key.len() + old.len());
        if old.is_none() && self.values.len() >= MAX_VARS {
            return Err("too_many");
        }
        let total = self.total_bytes - old.unwrap_or(0) + key.len() + value.len();
        if total > MAX_TOTAL_BYTES {
            return Err("total_too_large");
        }
        self.total_bytes = total;
        self.values.insert(key.to_owned(), (self.next, value));
        self.next += 1;
        Ok(())
    }

    fn into_ordered(self) -> Vec<(String, String)> {
        let mut entries: Vec<_> = self.values.into_iter().collect();
        entries.sort_by_key(|(_, (order, _))| *order);
        entries
            .into_iter()
            .map(|(key, (_, value))| (key, value))
            .collect()
    }
}

fn valid_key(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(first) if first == '_' || first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    key.len() <= MAX_KEY_CHARS && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

/// A base variable by name; on Windows any spelling of the name matches.
fn base_get<'a>(base: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    if let Some(value) = base.get(name) {
        return Some(value);
    }
    if cfg!(windows) {
        return base
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str());
    }
    None
}

/// Expands `${NAME}` references in `text`, or `None` once the result passes
/// [`MAX_VALUE_BYTES`] (checked as it grows, never after).
fn expand(text: &str, vars: &Vars, base: &BTreeMap<String, String>) -> Option<String> {
    let mut out = String::with_capacity(text.len().min(MAX_VALUE_BYTES));
    let mut rest = text;
    let push = |out: &mut String, piece: &str| -> Option<()> {
        if out.len() + piece.len() > MAX_VALUE_BYTES {
            return None;
        }
        out.push_str(piece);
        Some(())
    };
    while let Some(start) = rest.find("${") {
        push(&mut out, &rest[..start])?;
        let after = &rest[start + 2..];
        match after.find('}') {
            Some(end) if valid_key(&after[..end]) => {
                let name = &after[..end];
                let value = vars
                    .get(name)
                    .or_else(|| base_get(base, name))
                    .unwrap_or("");
                push(&mut out, value)?;
                rest = &after[end + 1..];
            }
            _ => {
                push(&mut out, "${")?;
                rest = after;
            }
        }
    }
    push(&mut out, rest)?;
    Some(out)
}

/// What follows a closing quote: only blank space or a comment is allowed.
fn tail_is_clean(tail: &str) -> bool {
    let trimmed = tail.trim_start();
    trimmed.is_empty() || (trimmed.starts_with('#') && tail.len() > trimmed.len())
}

type Value = Result<String, &'static str>;

fn double_quoted(body: &str, vars: &Vars, base: &BTreeMap<String, String>) -> Value {
    let mut raw = String::new();
    let mut chars = body.char_indices();
    while let Some((index, c)) = chars.next() {
        match c {
            '"' => {
                if !tail_is_clean(&body[index + 1..]) {
                    return Err("trailing_text");
                }
                // Escaped dollars were turned into a placeholder so expansion skips them.
                let expanded = expand(&raw, vars, base).ok_or("too_long")?;
                return Ok(expanded.replace('\u{0}', "$"));
            }
            '\\' => match chars.next() {
                Some((_, 'n')) => raw.push('\n'),
                Some((_, 'r')) => raw.push('\r'),
                Some((_, 't')) => raw.push('\t'),
                Some((_, '\\')) => raw.push('\\'),
                Some((_, '"')) => raw.push('"'),
                Some((_, '$')) => raw.push('\u{0}'),
                Some((_, other)) => {
                    raw.push('\\');
                    raw.push(other);
                }
                None => return Err("unterminated_quote"),
            },
            other => raw.push(other),
        }
    }
    Err("unterminated_quote")
}

fn read_value(raw: &str, vars: &Vars, base: &BTreeMap<String, String>) -> Value {
    let value = if let Some(body) = raw.strip_prefix('\'') {
        match body.find('\'') {
            Some(end) if tail_is_clean(&body[end + 1..]) => body[..end].to_owned(),
            Some(_) => return Err("trailing_text"),
            None => return Err("unterminated_quote"),
        }
    } else if let Some(body) = raw.strip_prefix('"') {
        double_quoted(body, vars, base)?
    } else {
        let without_comment = match raw.find(" #").or_else(|| raw.find("\t#")) {
            Some(at) => &raw[..at],
            None => raw,
        };
        expand(without_comment.trim_end(), vars, base).ok_or("too_long")?
    };
    if value.len() > MAX_VALUE_BYTES {
        return Err("too_long");
    }
    Ok(value)
}

/// Parses `.env` text. `base` is the already-scrubbed environment used for `${NAME}`.
pub fn parse(text: &str, base: &BTreeMap<String, String>) -> Parsed {
    let mut vars = Vars::default();
    let mut warnings = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        let number = index + 1;
        let mut warn = |reason| {
            warnings.push(Warning {
                line: number,
                reason,
            })
        };
        let line = line.strip_suffix('\r').unwrap_or(line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if line.contains('\0') {
            warn("nul");
            continue;
        }
        let body = trimmed
            .strip_prefix("export")
            .filter(|rest| rest.starts_with([' ', '\t']))
            .map(str::trim_start)
            .unwrap_or(trimmed);
        let Some(equals) = body.find('=') else {
            warn("no_equals");
            continue;
        };
        let key = body[..equals].trim();
        if !valid_key(key) {
            warn("bad_key");
            continue;
        }
        let value = match read_value(body[equals + 1..].trim_start(), &vars, base) {
            Ok(value) => value,
            Err(reason) => {
                warn(reason);
                continue;
            }
        };
        if let Err(reason) = vars.set(key, value) {
            warn(reason);
            break;
        }
    }
    Parsed {
        vars: vars.into_ordered(),
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str) -> Parsed {
        let mut base = BTreeMap::new();
        base.insert("HOME".to_owned(), "/home/me".to_owned());
        parse(text, &base)
    }

    fn value(parsed: &Parsed, key: &str) -> String {
        parsed
            .vars
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.clone())
            .unwrap_or_else(|| panic!("{key} missing"))
    }

    #[test]
    fn reads_the_common_shapes() {
        let parsed = run(concat!(
            "# a comment\n",
            "\n",
            "PLAIN=hello world   # trailing comment\n",
            "export EXPORTED=yes\r\n",
            "SINGLE='literal ${HOME} $(whoami) # not a comment'\n",
            "DOUBLE=\"line\\nnext \\\"q\\\" \\$HOME\"\n",
            "EMPTY=\n",
            "  INDENTED = spaced\n",
        ));
        assert_eq!(value(&parsed, "PLAIN"), "hello world");
        assert_eq!(value(&parsed, "EXPORTED"), "yes");
        assert_eq!(
            value(&parsed, "SINGLE"),
            "literal ${HOME} $(whoami) # not a comment"
        );
        assert_eq!(value(&parsed, "DOUBLE"), "line\nnext \"q\" $HOME");
        assert_eq!(value(&parsed, "EMPTY"), "");
        assert_eq!(value(&parsed, "INDENTED"), "spaced");
        assert!(parsed.warnings.is_empty(), "{:?}", parsed.warnings);
    }

    #[test]
    fn expands_braced_names_from_the_file_then_the_base() {
        let parsed = run("A=one\nB=${A}-${HOME}-${MISSING}\nC=\"${B}!\"\nD=$A `id` $(id)\n");
        assert_eq!(value(&parsed, "B"), "one-/home/me-");
        assert_eq!(value(&parsed, "C"), "one-/home/me-!");
        assert_eq!(value(&parsed, "D"), "$A `id` $(id)");
    }

    #[cfg(windows)]
    #[test]
    fn base_names_match_any_spelling_on_windows() {
        let mut base = BTreeMap::new();
        base.insert("Path".to_owned(), "C:\\Windows".to_owned());
        let parsed = parse("PATH=C:\\tools;${PATH}\n", &base);
        assert_eq!(value(&parsed, "PATH"), "C:\\tools;C:\\Windows");
    }

    #[test]
    fn an_escaped_dollar_does_not_expand() {
        let parsed = run("A=x\nB=\"\\${A}\"\n");
        assert_eq!(value(&parsed, "B"), "${A}");
    }

    #[test]
    fn later_duplicates_win_and_order_follows_the_last_set() {
        let parsed = run("A=1\nB=2\nA=3\n");
        assert_eq!(
            parsed.vars,
            vec![("B".into(), "2".into()), ("A".into(), "3".into())]
        );
    }

    #[test]
    fn refuses_bad_lines_without_their_values() {
        let parsed = run(concat!(
            "no equals here\n",
            "1BAD=x\n",
            "BAD-KEY=x\n",
            "OPEN=\"never closed\n",
            "OPEN2='never closed\n",
            "TAIL='a' b\n",
            "NUL=a\0b\n",
            "GOOD=ok\n",
        ));
        let reasons: Vec<_> = parsed.warnings.iter().map(|w| (w.line, w.reason)).collect();
        assert_eq!(
            reasons,
            vec![
                (1, "no_equals"),
                (2, "bad_key"),
                (3, "bad_key"),
                (4, "unterminated_quote"),
                (5, "unterminated_quote"),
                (6, "trailing_text"),
                (7, "nul"),
            ]
        );
        assert_eq!(parsed.vars, vec![("GOOD".into(), "ok".into())]);
    }

    #[test]
    fn caps_values_and_counts() {
        let long = format!("BIG={}\nSMALL=1\n", "x".repeat(MAX_VALUE_BYTES + 1));
        let parsed = run(&long);
        assert_eq!(
            parsed.warnings,
            vec![Warning {
                line: 1,
                reason: "too_long"
            }]
        );
        assert_eq!(parsed.vars, vec![("SMALL".into(), "1".into())]);
        let many: String = (0..=MAX_VARS).map(|i| format!("K{i}=v\n")).collect();
        let parsed = run(&many);
        assert_eq!(parsed.vars.len(), MAX_VARS);
        assert_eq!(parsed.warnings.last().map(|w| w.reason), Some("too_many"));
    }

    #[test]
    fn expansion_is_bounded_while_it_grows() {
        // A value just under the cap, referenced twice, would pass the cap on expansion.
        let half = "x".repeat(MAX_VALUE_BYTES / 2 + 1);
        let bomb = format!("A={half}\nB=${{A}}${{A}}\nC=\"${{A}}${{A}}\"\nOK=${{A}}\n");
        let parsed = run(&bomb);
        let reasons: Vec<_> = parsed.warnings.iter().map(|w| (w.line, w.reason)).collect();
        assert_eq!(reasons, vec![(2, "too_long"), (3, "too_long")]);
        assert_eq!(value(&parsed, "OK"), half);
    }

    #[test]
    fn the_file_total_is_bounded() {
        let chunk = "y".repeat(MAX_VALUE_BYTES - 16);
        let text: String = (0..10).map(|i| format!("V{i}={chunk}\n")).collect();
        let parsed = run(&text);
        assert!(parsed.vars.len() < 10);
        let total: usize = parsed.vars.iter().map(|(k, v)| k.len() + v.len()).sum();
        assert!(total <= MAX_TOTAL_BYTES);
        assert_eq!(
            parsed.warnings.last().map(|w| w.reason),
            Some("total_too_large")
        );
    }

    #[test]
    fn many_duplicates_stay_cheap() {
        let mut text: String = (0..MAX_VARS).map(|i| format!("K{i}=v\n")).collect();
        text.push_str(&"K0=1\n".repeat(20_000));
        let started = std::time::Instant::now();
        let parsed = run(&text);
        assert_eq!(parsed.vars.len(), MAX_VARS);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }
}
