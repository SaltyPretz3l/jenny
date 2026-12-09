//! Turns one message a language server or a debug adapter wrote into the event line
//! Electron reads.
//!
//! A message is passed on as parsed JSON, never as the process's own bytes: the line
//! channel is one JSON object per line, and a process may write newlines between tokens.
//! What the line channel cannot carry (over 1 MiB) is not passed on. If it was the answer
//! to a request, the asker gets an error answer for the same request, so it never waits
//! for one that will not come; anything else is reported as dropped with its size.

use serde_json::{json, Map, Value};

use super::session::Protocol;
use crate::protocol::{self, MAX_FRAME_BYTES};

/// The id of the `shutdown` request the helper itself sends when it stops a server. Its
/// answer is the helper's business and is not passed on.
pub const SHUTDOWN_ID: &str = "jenny-toolchain-shutdown";

/// JSON-RPC's code for a request the server could not complete.
const REQUEST_FAILED: i64 = -32803;

/// The event line for one message body, or `None` when nothing is passed on.
pub fn event_line(protocol: Protocol, session: &str, body: &[u8]) -> Option<String> {
    let prefix = protocol.prefix();
    let message = match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(message)) => message,
        _ => return Some(dropped(prefix, session, "bad_json", body.len(), None)),
    };
    let shape = match protocol {
        Protocol::Dap => Shape::dap(&message),
        Protocol::Lsp | Protocol::Program => Shape::json_rpc(&message),
    };
    if shape.own_shutdown_answer {
        return None;
    }
    let line = protocol::event(
        &format!("{prefix}.message"),
        json!({ "session": session, "message": Value::Object(message) }),
    );
    if line.len() <= MAX_FRAME_BYTES {
        return Some(line);
    }
    if let Some(answer) = shape.too_large_answer(protocol, body.len()) {
        return Some(protocol::event(
            &format!("{prefix}.message"),
            json!({ "session": session, "message": answer }),
        ));
    }
    Some(dropped(
        prefix,
        session,
        "too_large",
        body.len(),
        shape.name,
    ))
}

/// What the relay needs to know about a message before it is moved.
struct Shape {
    /// For an answer: what identifies the request it answers (a JSON-RPC `id`; a DAP
    /// `request_seq` with its `command`).
    answers: Option<(Value, Option<String>)>,
    /// The method, command or event name, as plain text.
    name: Option<String>,
    own_shutdown_answer: bool,
}

impl Shape {
    fn json_rpc(message: &Map<String, Value>) -> Self {
        let is_answer = message.contains_key("id") && !message.contains_key("method");
        let id = message.get("id").cloned();
        Self {
            own_shutdown_answer: is_answer
                && message.get("id").and_then(Value::as_str) == Some(SHUTDOWN_ID),
            answers: if is_answer {
                id.map(|id| (id, None))
            } else {
                None
            },
            name: message.get("method").and_then(Value::as_str).map(plain),
        }
    }

    fn dap(message: &Map<String, Value>) -> Self {
        let kind = message.get("type").and_then(Value::as_str);
        let command = message.get("command").and_then(Value::as_str).map(plain);
        let name = match kind {
            Some("event") => message.get("event").and_then(Value::as_str).map(plain),
            _ => command.clone(),
        };
        let answers = match (kind, message.get("request_seq")) {
            (Some("response"), Some(seq)) if seq.is_u64() => Some((seq.clone(), command)),
            _ => None,
        };
        Self {
            answers,
            name,
            own_shutdown_answer: false,
        }
    }

    /// The error answer that stands in for an answer too large to pass on.
    fn too_large_answer(&self, protocol: Protocol, bytes: usize) -> Option<Value> {
        let (id, command) = self.answers.clone()?;
        Some(match protocol {
            Protocol::Dap => json!({
                "seq": 0,
                "type": "response",
                "request_seq": id,
                "success": false,
                "command": command.unwrap_or_default(),
                "message": "The debug adapter's answer was too large to pass on.",
                "body": { "jenny": "too_large", "bytes": bytes },
            }),
            Protocol::Lsp | Protocol::Program => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": REQUEST_FAILED,
                    "message": "The language server's answer was too large to pass on.",
                    "data": { "jenny": "too_large", "bytes": bytes },
                },
            }),
        })
    }
}

fn dropped(
    prefix: &str,
    session: &str,
    reason: &str,
    bytes: usize,
    name: Option<String>,
) -> String {
    protocol::event(
        &format!("{prefix}.dropped"),
        json!({ "session": session, "reason": reason, "bytes": bytes, "method": name }),
    )
}

/// A method name as plain text: at most 64 characters of letters, digits and `/ $ _ . -`.
fn plain(method: &str) -> String {
    method
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '/' | '$' | '_' | '.' | '-'))
        .take(64)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str) -> Value {
        assert!(!line.contains('\n'));
        serde_json::from_str(line).unwrap()
    }

    fn lsp(session: &str, body: &[u8]) -> Option<String> {
        event_line(Protocol::Lsp, session, body)
    }

    #[test]
    fn passes_a_message_on_as_one_line() {
        let body = b"{\n  \"jsonrpc\": \"2.0\",\n  \"method\": \"window/logMessage\",\n  \"params\": {\"message\": \"a\\nb\"}\n}";
        let event = parse(&lsp("lsp-1", body).unwrap());
        assert_eq!(event["event"], json!("lsp.message"));
        assert_eq!(event["params"]["session"], json!("lsp-1"));
        assert_eq!(
            event["params"]["message"]["params"]["message"],
            json!("a\nb")
        );
    }

    #[test]
    fn reports_what_is_not_a_json_object() {
        for body in [&b"nope"[..], b"[1]", b"\"text\"", b""] {
            let event = parse(&lsp("lsp-1", body).unwrap());
            assert_eq!(event["event"], json!("lsp.dropped"));
            assert_eq!(event["params"]["reason"], json!("bad_json"));
            assert_eq!(event["params"]["bytes"], json!(body.len()));
            let event = parse(&event_line(Protocol::Dap, "dap-1", body).unwrap());
            assert_eq!(event["event"], json!("dap.dropped"));
        }
    }

    #[test]
    fn keeps_the_answer_to_its_own_shutdown() {
        let body = format!(r#"{{"jsonrpc":"2.0","id":"{SHUTDOWN_ID}","result":null}}"#);
        assert_eq!(lsp("lsp-1", body.as_bytes()), None);
        // A request the server sends with that id is a request, and is passed on.
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":"{SHUTDOWN_ID}","method":"workspace/configuration"}}"#
        );
        assert!(lsp("lsp-1", body.as_bytes()).is_some());
        // A debug adapter has no such answer: everything it says is passed on.
        let body = format!(r#"{{"type":"response","id":"{SHUTDOWN_ID}","request_seq":1}}"#);
        assert!(event_line(Protocol::Dap, "dap-1", body.as_bytes()).is_some());
    }

    #[test]
    fn an_oversized_answer_becomes_an_error_answer_with_its_id() {
        let big = "x".repeat(MAX_FRAME_BYTES);
        let body = format!(r#"{{"jsonrpc":"2.0","id":41,"result":{{"items":"{big}"}}}}"#);
        let line = lsp("lsp-2", body.as_bytes()).unwrap();
        assert!(line.len() < 1024);
        let event = parse(&line);
        assert_eq!(event["event"], json!("lsp.message"));
        assert_eq!(event["params"]["message"]["id"], json!(41));
        assert_eq!(
            event["params"]["message"]["error"]["code"],
            json!(REQUEST_FAILED)
        );
        assert_eq!(
            event["params"]["message"]["error"]["data"]["bytes"],
            json!(body.len())
        );
        assert!(event["params"]["message"].get("result").is_none());
    }

    #[test]
    fn an_oversized_notification_or_request_is_dropped_by_name() {
        let big = "x".repeat(MAX_FRAME_BYTES);
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":7,"method":"textDocument/publish Diagnostics<b>","params":"{big}"}}"#
        );
        let event = parse(&lsp("lsp-3", body.as_bytes()).unwrap());
        assert_eq!(event["event"], json!("lsp.dropped"));
        assert_eq!(event["params"]["reason"], json!("too_large"));
        assert_eq!(
            event["params"]["method"],
            json!("textDocument/publishDiagnosticsb")
        );
        assert_eq!(event["params"]["bytes"], json!(body.len()));
    }

    #[test]
    fn a_debug_adapter_message_is_named_dap_message() {
        let body = br#"{"seq":3,"type":"event","event":"stopped","body":{"threadId":1}}"#;
        let event = parse(&event_line(Protocol::Dap, "dap-1", body).unwrap());
        assert_eq!(event["event"], json!("dap.message"));
        assert_eq!(event["params"]["session"], json!("dap-1"));
        assert_eq!(event["params"]["message"]["event"], json!("stopped"));
    }

    #[test]
    fn an_oversized_dap_response_fails_its_request() {
        let big = "x".repeat(MAX_FRAME_BYTES);
        let body = format!(
            r#"{{"seq":9,"type":"response","request_seq":12,"success":true,"command":"variables","body":{{"v":"{big}"}}}}"#
        );
        let line = event_line(Protocol::Dap, "dap-1", body.as_bytes()).unwrap();
        assert!(line.len() < 1024);
        let message = &parse(&line)["params"]["message"];
        assert_eq!(message["type"], json!("response"));
        assert_eq!(message["request_seq"], json!(12));
        assert_eq!(message["command"], json!("variables"));
        assert_eq!(message["success"], json!(false));
        assert_eq!(message["body"]["bytes"], json!(body.len()));
    }

    #[test]
    fn an_oversized_dap_event_or_reverse_request_is_dropped_by_name() {
        let big = "x".repeat(MAX_FRAME_BYTES);
        for (body, name) in [
            (
                format!(
                    r#"{{"seq":1,"type":"event","event":"output","body":{{"output":"{big}"}}}}"#
                ),
                "output",
            ),
            (
                format!(
                    r#"{{"seq":2,"type":"request","command":"runInTerminal","arguments":{{"a":"{big}"}}}}"#
                ),
                "runInTerminal",
            ),
        ] {
            let event = parse(&event_line(Protocol::Dap, "dap-1", body.as_bytes()).unwrap());
            assert_eq!(event["event"], json!("dap.dropped"));
            assert_eq!(event["params"]["reason"], json!("too_large"));
            assert_eq!(event["params"]["method"], json!(name));
        }
    }
}
