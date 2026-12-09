//! Frames: one JSON object per line, UTF-8, at most [`MAX_FRAME_BYTES`].
//!
//! Request:  `{"v":1,"id":<number|string>,"method":"<name>","params":{...}}`
//! Reply:    `{"v":1,"id":<id>,"ok":true,"result":{...}}`
//!           `{"v":1,"id":<id|null>,"ok":false,"error":{"code":"<code>","message":"<text>"}}`
//! Event:    `{"v":1,"event":"<name>","params":{...}}`
//!
//! Error messages never carry a value read from a file or the environment.

use serde_json::{json, Map, Value};

use crate::PROTOCOL;

/// The largest frame accepted or sent, newline excluded.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
/// The longest string id accepted.
pub const MAX_ID_CHARS: usize = 128;

/// A request that passed the frame checks.
#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub id: Value,
    pub method: String,
    pub params: Map<String, Value>,
}

/// A refusal with a stable code and a short message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

impl Failure {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

fn valid_id(id: &Value) -> bool {
    match id {
        Value::Number(number) => number.is_u64() || number.is_i64(),
        Value::String(text) => !text.is_empty() && text.chars().count() <= MAX_ID_CHARS,
        _ => false,
    }
}

/// Parses one line. `Err` carries the id when one could be read, so the reply can name it.
pub fn parse_request(line: &str) -> Result<Request, (Value, Failure)> {
    let value: Value = serde_json::from_str(line).map_err(|_| {
        (
            Value::Null,
            Failure::new("bad_json", "The frame is not JSON."),
        )
    })?;
    let Value::Object(mut frame) = value else {
        return Err((
            Value::Null,
            Failure::new("bad_request", "The frame is not an object."),
        ));
    };
    let id = frame.remove("id").unwrap_or(Value::Null);
    if !valid_id(&id) {
        return Err((
            Value::Null,
            Failure::new(
                "bad_request",
                "The id is missing or not a number or short string.",
            ),
        ));
    }
    match frame.get("v") {
        Some(Value::Number(number)) if number.as_u64() == Some(PROTOCOL) => {}
        _ => {
            return Err((
                id,
                Failure::new(
                    "unsupported_version",
                    "The protocol version is not supported.",
                ),
            ))
        }
    }
    let method = match frame.remove("method") {
        Some(Value::String(method)) if !method.is_empty() && method.len() <= 64 => method,
        _ => return Err((id, Failure::new("bad_request", "The method is missing."))),
    };
    let params = match frame.remove("params") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(params)) => params,
        Some(_) => {
            return Err((
                id,
                Failure::new("bad_request", "The params are not an object."),
            ))
        }
    };
    Ok(Request { id, method, params })
}

/// A success reply, or a `result_too_large` refusal when the reply would pass the frame
/// cap: the client treats an oversized line as a broken helper, so one is never sent.
pub fn reply_ok(id: &Value, result: Value) -> String {
    let line = json!({ "v": PROTOCOL, "id": id, "ok": true, "result": result }).to_string();
    if line.len() > MAX_FRAME_BYTES {
        let failure = Failure::new("result_too_large", "The result is larger than 1 MiB.");
        return reply_err(id, &failure);
    }
    line
}

pub fn reply_err(id: &Value, failure: &Failure) -> String {
    json!({
        "v": PROTOCOL,
        "id": id,
        "ok": false,
        "error": { "code": failure.code, "message": failure.message },
    })
    .to_string()
}

pub fn event(name: &str, params: Value) -> String {
    json!({ "v": PROTOCOL, "event": name, "params": params }).to_string()
}

/// Splits a byte stream into frames, refusing any line longer than [`MAX_FRAME_BYTES`].
///
/// An oversized line yields one [`Frame::TooLarge`] and the rest of that line is dropped.
#[derive(Default)]
pub struct LineSplitter {
    buffer: Vec<u8>,
    discarding: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    Line(String),
    NotUtf8,
    TooLarge,
}

impl LineSplitter {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Frame> {
        let mut frames = Vec::new();
        for &byte in chunk {
            if byte == b'\n' {
                if self.discarding {
                    self.discarding = false;
                } else {
                    let mut line = std::mem::take(&mut self.buffer);
                    if line.last() == Some(&b'\r') {
                        line.pop();
                    }
                    if !line.is_empty() {
                        frames.push(match String::from_utf8(line) {
                            Ok(text) => Frame::Line(text),
                            Err(_) => Frame::NotUtf8,
                        });
                    }
                }
                continue;
            }
            if self.discarding {
                continue;
            }
            if self.buffer.len() >= MAX_FRAME_BYTES {
                self.buffer.clear();
                self.discarding = true;
                frames.push(Frame::TooLarge);
                continue;
            }
            self.buffer.push(byte);
        }
        frames
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_request() {
        let request = parse_request(r#"{"v":1,"id":7,"method":"ping"}"#).unwrap();
        assert_eq!(request.id, json!(7));
        assert_eq!(request.method, "ping");
        assert!(request.params.is_empty());
    }

    #[test]
    fn refuses_bad_frames_with_the_id_when_known() {
        assert_eq!(parse_request("nope").unwrap_err().1.code, "bad_json");
        assert_eq!(parse_request("[1]").unwrap_err().1.code, "bad_request");
        assert_eq!(
            parse_request(r#"{"v":1,"method":"ping"}"#).unwrap_err().0,
            Value::Null
        );
        let (id, failure) = parse_request(r#"{"v":2,"id":"a","method":"ping"}"#).unwrap_err();
        assert_eq!((id, failure.code), (json!("a"), "unsupported_version"));
        let (_, failure) =
            parse_request(r#"{"v":1,"id":1,"method":"ping","params":[]}"#).unwrap_err();
        assert_eq!(failure.code, "bad_request");
        let long_id = "x".repeat(MAX_ID_CHARS + 1);
        let frame = format!(r#"{{"v":1,"id":"{long_id}","method":"ping"}}"#);
        assert_eq!(parse_request(&frame).unwrap_err().1.code, "bad_request");
    }

    #[test]
    fn an_oversized_result_becomes_a_refusal_with_the_id() {
        let small = reply_ok(&json!(4), json!({ "a": 1 }));
        assert!(small.contains("\"ok\":true"));
        let control = "\u{1}".repeat(MAX_FRAME_BYTES / 4);
        let big = reply_ok(&json!(5), json!({ "a": control }));
        let parsed: Value = serde_json::from_str(&big).unwrap();
        assert_eq!(parsed["id"], json!(5));
        assert_eq!(parsed["error"]["code"], json!("result_too_large"));
        assert!(big.len() < MAX_FRAME_BYTES);
    }

    #[test]
    fn splits_lines_across_chunks_and_drops_oversized_ones() {
        let mut splitter = LineSplitter::default();
        assert!(splitter.push(b"{\"a\":").is_empty());
        assert_eq!(
            splitter.push(b"1}\r\n\n"),
            vec![Frame::Line("{\"a\":1}".into())]
        );
        let big = vec![b'x'; MAX_FRAME_BYTES + 10];
        assert_eq!(splitter.push(&big), vec![Frame::TooLarge]);
        assert_eq!(
            splitter.push(b"tail\nnext\n"),
            vec![Frame::Line("next".into())]
        );
        assert_eq!(splitter.push(&[0xff, b'\n']), vec![Frame::NotUtf8]);
    }
}
