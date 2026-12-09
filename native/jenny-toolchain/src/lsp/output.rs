//! What a program started under a debugger prints, passed on as text (row 224 C5).
//!
//! Each read becomes one `dap.output { session, category, text }` event: `category` is
//! `stdout` or `stderr`, `text` the bytes read as UTF-8 (a character split across two
//! reads is joined; bytes that are not UTF-8 become U+FFFD). The text is the owner's own
//! program output, shown in their debug console: it is passed on, never logged.
//!
//! On standard error the relay also looks for the line Node's inspector prints when it
//! starts, `Debugger listening on ws://127.0.0.1:<port>/<uuid>`, and reports it once as
//! `dap.inspector { session, port, id }`. Only a loopback address is reported; the
//! helper also refuses to start Node with any other inspector address (`dap.rs`).

use std::io::Read;

use serde_json::json;

use super::Outbox;
use crate::protocol;

/// The most bytes read (and so passed on) at once.
const CHUNK: usize = 16 * 1024;
/// How much of standard error is searched for the inspector line.
const INSPECTOR_SCAN: usize = 8 * 1024;
const INSPECTOR_PREFIX: &str = "ws://127.0.0.1:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    Stdout,
    Stderr,
}

impl Category {
    fn name(self) -> &'static str {
        match self {
            Category::Stdout => "stdout",
            Category::Stderr => "stderr",
        }
    }
}

/// Reads `stream` to its end, passing each read on. Returns when the stream ends or the
/// outbox is gone.
pub fn relay(mut stream: impl Read, session: &str, category: Category, outbox: &Outbox) {
    let mut chunk = vec![0u8; CHUNK];
    let mut decoder = Utf8Carry::default();
    let mut scan = (category == Category::Stderr).then(String::new);
    loop {
        let read = match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        let text = decoder.push(&chunk[..read]);
        if text.is_empty() {
            continue;
        }
        if let Some(found) = scan.as_mut().and_then(|seen| watch(seen, &text)) {
            let (port, id) = found;
            scan = None;
            let line = protocol::event(
                "dap.inspector",
                json!({ "session": session, "port": port, "id": id }),
            );
            if outbox.blocking_send(line).is_err() {
                return;
            }
        }
        if !send_text(outbox, session, category, text) {
            return;
        }
    }
    let rest = decoder.finish();
    if !rest.is_empty() {
        send_text(outbox, session, category, rest);
    }
}

fn send_text(outbox: &Outbox, session: &str, category: Category, text: String) -> bool {
    let line = protocol::event(
        "dap.output",
        json!({ "session": session, "category": category.name(), "text": text }),
    );
    // A full outbox holds this thread, and so the program's output pipe.
    outbox.blocking_send(line).is_ok()
}

/// Adds `text` to what was seen of standard error and looks for the inspector address.
/// Stops looking once [`INSPECTOR_SCAN`] bytes have gone by without one.
fn watch(seen: &mut String, text: &str) -> Option<(u16, String)> {
    if seen.len() >= INSPECTOR_SCAN {
        return None;
    }
    seen.push_str(text);
    let found = inspector_address(seen);
    if found.is_none() && seen.len() >= INSPECTOR_SCAN {
        seen.clear();
        seen.push_str(&"-".repeat(INSPECTOR_SCAN));
    }
    found
}

/// `ws://127.0.0.1:<port>/<uuid>` in `text`: the port (1-65535) and the uuid (36 of
/// hex digits and `-`), or `None` while the line is not all there.
pub fn inspector_address(text: &str) -> Option<(u16, String)> {
    let start = text.find(INSPECTOR_PREFIX)? + INSPECTOR_PREFIX.len();
    let rest = &text[start..];
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 || digits > 5 || !rest[digits..].starts_with('/') {
        return None;
    }
    let port: u16 = rest[..digits].parse().ok().filter(|port| *port > 0)?;
    let id: String = rest[digits + 1..].chars().take(37).collect();
    let uuid: String = id.chars().take(36).collect();
    let well_formed = uuid.len() == 36
        && uuid.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-')
        && !id
            .chars()
            .nth(36)
            .is_some_and(|ch| ch.is_ascii_hexdigit() || ch == '-');
    well_formed.then_some((port, uuid))
}

/// Decodes UTF-8 across reads: an incomplete character at the end of one read waits for
/// the next.
#[derive(Default)]
struct Utf8Carry {
    pending: Vec<u8>,
}

impl Utf8Carry {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let keep = incomplete_tail(&self.pending);
        let ready = self.pending.len() - keep;
        let text = String::from_utf8_lossy(&self.pending[..ready]).into_owned();
        self.pending.drain(..ready);
        text
    }

    fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

/// How many bytes at the end of `bytes` begin a character that is not complete yet.
fn incomplete_tail(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(3) {
        let byte = bytes[bytes.len() - back];
        if byte & 0b1100_0000 == 0b1000_0000 {
            continue; // a continuation byte: look further back for the lead
        }
        let width = match byte {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => return 0,
        };
        return if width > back { back } else { 0 };
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_inspector_address_only_when_whole_and_loopback() {
        let id = "0f0e0d0c-0b0a-4908-8706-050403020100";
        let line = format!("Debugger listening on ws://127.0.0.1:43210/{id}\nFor help");
        assert_eq!(inspector_address(&line), Some((43210, id.to_owned())));
        assert_eq!(
            inspector_address(&format!("ws://127.0.0.1:9229/{id}")),
            Some((9229, id.to_owned()))
        );
        for text in [
            "Debugger listening on ws://127.0.0.1:432".to_owned(),
            format!("ws://127.0.0.1:43210/{}", &id[..20]),
            format!("ws://0.0.0.0:43210/{id}"),
            format!("ws://127.0.0.1:0/{id}"),
            format!("ws://127.0.0.1:99999/{id}"),
            format!("ws://127.0.0.1:123456/{id}"),
            format!("ws://127.0.0.1:43210/{id}0"),
            format!("ws://127.0.0.1:43210/{}", id.replace('0', "g")),
        ] {
            assert_eq!(inspector_address(&text), None, "{text}");
        }
    }

    #[test]
    fn joins_a_character_split_across_reads() {
        let mut carry = Utf8Carry::default();
        let bytes = "é✓🙂".as_bytes();
        let mut text = String::new();
        for byte in bytes {
            text.push_str(&carry.push(std::slice::from_ref(byte)));
        }
        text.push_str(&carry.finish());
        assert_eq!(text, "é✓🙂");
        assert_eq!(carry.push(b"a\xff b"), "a\u{fffd} b");
        assert_eq!(carry.push(b"\xe2\x9c"), "");
        assert_eq!(carry.finish(), "\u{fffd}");
    }

    #[test]
    fn relays_each_read_and_the_inspector_line_once() {
        let id = "0f0e0d0c-0b0a-4908-8706-050403020100";
        let text = format!(
            "Debugger listening on ws://127.0.0.1:5000/{id}\nagain ws://127.0.0.1:6000/{id}\n"
        );
        let (outbox, mut lines) = tokio::sync::mpsc::channel(16);
        relay(text.as_bytes(), "dap-1", Category::Stderr, &outbox);
        drop(outbox);
        let mut events = Vec::new();
        while let Ok(line) = lines.try_recv() {
            events.push(serde_json::from_str::<serde_json::Value>(&line).unwrap());
        }
        assert_eq!(events.len(), 2, "{events:?}");
        assert_eq!(events[0]["event"], json!("dap.inspector"));
        assert_eq!(events[0]["params"]["port"], json!(5000));
        assert_eq!(events[1]["event"], json!("dap.output"));
        assert_eq!(events[1]["params"]["category"], json!("stderr"));
        assert_eq!(events[1]["params"]["text"], json!(text));
        let (outbox, mut lines) = tokio::sync::mpsc::channel(16);
        relay(text.as_bytes(), "dap-1", Category::Stdout, &outbox);
        drop(outbox);
        let only = serde_json::from_str::<serde_json::Value>(&lines.try_recv().unwrap()).unwrap();
        assert_eq!(
            only["event"],
            json!("dap.output"),
            "standard output is not searched"
        );
        assert!(lines.try_recv().is_err());
    }

    #[test]
    fn stops_looking_after_the_scan_limit() {
        let mut seen = String::new();
        assert_eq!(watch(&mut seen, &"x".repeat(INSPECTOR_SCAN)), None);
        let id = "0f0e0d0c-0b0a-4908-8706-050403020100";
        assert_eq!(watch(&mut seen, &format!("ws://127.0.0.1:5000/{id}")), None);
    }
}
