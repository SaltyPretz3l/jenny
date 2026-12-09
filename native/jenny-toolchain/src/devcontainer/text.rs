//! What the dev container programs print is untrusted: it is cut, stripped of terminal
//! control sequences and control characters, and only then passed on. [`LogSink`] turns the
//! CLI's standard error into `devcontainer.log` events.

use std::iter::Peekable;
use std::str::Chars;

use serde_json::json;

use super::process::Tap;
use crate::lsp::Outbox;
use crate::protocol;

/// Most characters in one log event.
pub const LOG_TEXT_CHARS: usize = 2000;
/// Most bytes of log one run may send; past it one `dropped` event ends the log.
pub const LOG_LIMIT_BYTES: usize = 2 * 1024 * 1024;
/// Bytes of one line kept before it is cleaned; the rest of a longer line is dropped.
const LINE_KEEP_BYTES: usize = 8 * 1024;

/// `text` without terminal escape sequences (CSI, OSC and the other string and two-character
/// forms) and without control characters other than those in `keep`.
pub fn strip(text: &str, keep: &[char]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\u{1b}' => skip_escape(&mut chars),
            '\u{9b}' => skip_csi(&mut chars),
            other if other.is_control() && !keep.contains(&other) => {}
            other => out.push(other),
        }
    }
    out
}

/// After `ESC [`: parameters and intermediates up to the final byte `@` to `~`.
fn skip_csi(chars: &mut Peekable<Chars<'_>>) {
    for ch in chars.by_ref() {
        if ('@'..='~').contains(&ch) {
            return;
        }
    }
}

/// After `ESC`: the rest of one escape sequence.
fn skip_escape(chars: &mut Peekable<Chars<'_>>) {
    match chars.next() {
        Some('[') => skip_csi(chars),
        // A string (OSC, DCS, SOS, PM, APC) ends at BEL, ST or `ESC \`.
        Some(']' | 'P' | 'X' | '^' | '_') => {
            while let Some(ch) = chars.next() {
                match ch {
                    '\u{7}' | '\u{9c}' => return,
                    '\u{1b}' => {
                        if chars.peek() == Some(&'\\') {
                            chars.next();
                        }
                        return;
                    }
                    _ => {}
                }
            }
        }
        // Intermediate bytes, then one final byte.
        Some(' '..='/') => {
            for ch in chars.by_ref() {
                if !(' '..='/').contains(&ch) {
                    return;
                }
            }
        }
        _ => {}
    }
}

/// At most `max` characters of `text`, and whether anything was cut.
pub fn cut(text: &str, max: usize) -> (String, bool) {
    match text.char_indices().nth(max) {
        Some((end, _)) => (text[..end].to_owned(), true),
        None => (text.to_owned(), false),
    }
}

/// Lossy UTF-8 of `bytes` as one clean log line.
fn clean_line(bytes: &[u8]) -> String {
    let line = strip(&String::from_utf8_lossy(bytes), &['\t']);
    cut(&line, LOG_TEXT_CHARS).0
}

/// Output text for a reply: lossy UTF-8 without escape sequences; line breaks and tabs stay.
pub fn clean_output(bytes: &[u8]) -> String {
    strip(&String::from_utf8_lossy(bytes), &['\n', '\r', '\t'])
}

/// Splits what the CLI writes to standard error into lines and sends each as an event.
pub struct LogSink {
    outbox: Outbox,
    run: String,
    /// Bytes of log (with their line ends) counted against the limit so far.
    used: usize,
    /// Bytes of the line being read, kept or not.
    raw: usize,
    line: Vec<u8>,
    stopped: bool,
}

impl LogSink {
    pub fn new(outbox: Outbox, run: String) -> Self {
        Self {
            outbox,
            run,
            used: 0,
            raw: 0,
            line: Vec::new(),
            stopped: false,
        }
    }

    fn add(&mut self, bytes: &[u8]) {
        self.raw += bytes.len();
        let room = LINE_KEEP_BYTES.saturating_sub(self.line.len());
        self.line.extend_from_slice(&bytes[..bytes.len().min(room)]);
    }

    fn emit(&self, params: serde_json::Value) {
        let _ = self
            .outbox
            .blocking_send(protocol::event("devcontainer.log", params));
    }

    /// Ends the line being read; `ended` is whether a line break followed it.
    fn end_line(&mut self, ended: bool) {
        let size = self.raw + usize::from(ended);
        self.raw = 0;
        let line = std::mem::take(&mut self.line);
        if self.stopped {
            return;
        }
        if self.used + size > LOG_LIMIT_BYTES {
            self.stopped = true;
            self.emit(json!({ "run": self.run, "text": "", "dropped": true }));
            return;
        }
        self.used += size;
        let text = clean_line(&line);
        if !text.is_empty() {
            self.emit(json!({ "run": self.run, "text": text }));
        }
    }
}

impl Tap for LogSink {
    fn push(&mut self, chunk: &[u8]) {
        let mut rest = chunk;
        while let Some(end) = rest.iter().position(|byte| *byte == b'\n') {
            self.add(&rest[..end]);
            self.end_line(true);
            rest = &rest[end + 1..];
        }
        self.add(rest);
    }
}

impl Drop for LogSink {
    fn drop(&mut self) {
        // The last line may have no line break.
        if self.raw > 0 {
            self.end_line(false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_sequences_and_controls_are_removed() {
        let text = "\u{1b}[31mred\u{1b}[0m \u{1b}]0;title\u{7}ok\u{1b}]8;;x\u{1b}\\!\r\u{0}\t.";
        assert_eq!(strip(text, &['\t']), "red ok!\t.");
        assert_eq!(strip("a\u{1b}(Bb\u{9b}1mc\u{1b}", &[]), "abc");
        assert_eq!(strip("a\nb\u{7}", &['\n']), "a\nb");
        assert_eq!(strip("é日本", &[]), "é日本");
    }

    #[test]
    fn cut_counts_characters() {
        assert_eq!(cut("日本語", 2), ("日本".to_owned(), true));
        assert_eq!(cut("abc", 3), ("abc".to_owned(), false));
    }

    fn texts(sink_input: &[&[u8]]) -> Vec<serde_json::Value> {
        let (outbox, mut lines) = tokio::sync::mpsc::channel(4096);
        let mut sink = LogSink::new(outbox, "r1".into());
        for chunk in sink_input {
            sink.push(chunk);
        }
        drop(sink);
        let mut events = Vec::new();
        while let Ok(line) = lines.try_recv() {
            let event: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(event["event"], "devcontainer.log");
            assert_eq!(event["params"]["run"], "r1");
            events.push(event["params"]["text"].clone());
        }
        events
    }

    #[test]
    fn lines_are_split_across_chunks_cleaned_and_a_last_partial_line_is_kept() {
        let events = texts(&[b"one\r\ntw", b"o\n\n\x1b[1mthree", b"\x1b[0m"]);
        assert_eq!(events, ["one", "two", "three"]);
    }

    #[test]
    fn a_long_line_is_cut_and_still_counted() {
        let long = vec![b'x'; 100_000];
        let events = texts(&[&long, b"\nafter\n"]);
        assert_eq!(events[0].as_str().unwrap().len(), LOG_TEXT_CHARS);
        assert_eq!(events[1], "after");
    }

    #[test]
    fn the_log_ends_with_one_dropped_event_after_the_limit() {
        let line = [b"y".repeat(999), b"\n".to_vec()].concat();
        let chunks: Vec<&[u8]> = (0..2200).map(|_| line.as_slice()).collect();
        let (outbox, mut lines) = tokio::sync::mpsc::channel(4096);
        let mut sink = LogSink::new(outbox, "r1".into());
        for chunk in chunks {
            sink.push(chunk);
        }
        drop(sink);
        let mut all = Vec::new();
        while let Ok(line) = lines.try_recv() {
            all.push(serde_json::from_str::<serde_json::Value>(&line).unwrap());
        }
        let last = all.pop().unwrap();
        assert_eq!(last["params"]["dropped"], true);
        assert_eq!(last["params"]["text"], "");
        assert!(all.iter().all(|event| event["params"]["dropped"].is_null()));
        assert_eq!(all.len(), LOG_LIMIT_BYTES / 1000);
    }
}
