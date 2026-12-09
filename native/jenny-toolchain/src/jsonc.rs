//! Row 224 Track B: JSON with comments. VS Code and CMake files allow `//` and `/* */`
//! comments and (in practice) trailing commas; `serde_json` allows neither. The text is
//! cleaned in one pass that leaves strings alone, then handed to `serde_json`, whose own
//! nesting limit keeps a hostile file from overflowing the stack.

use serde_json::Value;

/// The text is not JSON, even after comments and trailing commas are removed. It says
/// nothing more: the file's content never appears in a message.
#[derive(Debug, PartialEq, Eq)]
pub struct Invalid;

/// Parses JSON that may carry comments and trailing commas.
pub fn parse(text: &str) -> Result<Value, Invalid> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let cleaned = clean(text)?;
    serde_json::from_slice(&cleaned).map_err(|_| Invalid)
}

/// The text with comments blanked and trailing commas removed. A block comment that is
/// never closed is an error.
fn clean(text: &str) -> Result<Vec<u8>, Invalid> {
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    // Where the last comma sits in `out`, while nothing but blanks followed it.
    let mut last_comma: Option<usize> = None;
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        if in_string {
            out.push(byte);
            if byte == b'\\' {
                if let Some(&next) = bytes.get(i + 1) {
                    out.push(next);
                    i += 1;
                }
            } else if byte == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        match (byte, bytes.get(i + 1)) {
            (b'/', Some(b'/')) => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            (b'/', Some(b'*')) => {
                let rest = &bytes[i + 2..];
                let end = rest
                    .windows(2)
                    .position(|pair| pair == b"*/")
                    .ok_or(Invalid)?;
                out.push(b' ');
                i += 2 + end + 2;
                continue;
            }
            (b'"', _) => {
                in_string = true;
                last_comma = None;
                out.push(byte);
            }
            (b',', _) => {
                last_comma = Some(out.len());
                out.push(byte);
            }
            (b'}' | b']', _) => {
                if let Some(at) = last_comma.take() {
                    out[at] = b' ';
                }
                out.push(byte);
            }
            _ if byte.is_ascii_whitespace() => out.push(byte),
            _ => {
                last_comma = None;
                out.push(byte);
            }
        }
        i += 1;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_comments_and_trailing_commas() {
        let text = "\u{feff}{ // line\n \"a\": [1, 2, /* x */ ],\n \"b\": { \"c\": \"//not\", }, /* end */ }";
        assert_eq!(
            parse(text).unwrap(),
            json!({ "a": [1, 2], "b": { "c": "//not" } })
        );
    }

    #[test]
    fn leaves_strings_with_escapes_and_unicode_alone() {
        let text = r#"{ "a": "q\" /* no */ , ]", "é": "ü," }"#;
        assert_eq!(
            parse(text).unwrap(),
            json!({ "a": "q\" /* no */ , ]", "é": "ü," })
        );
    }

    #[test]
    fn refuses_what_is_not_json() {
        for text in ["", "{", "{ /* open", "[1,,]", "{ \"a\": 1 } x", "/"] {
            assert!(parse(text).is_err(), "{text}");
        }
        assert!(parse(&"[".repeat(5000)).is_err());
    }
}
