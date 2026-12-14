//! The method allowlist. A name not listed here is refused with `unknown_method`; a name
//! listed for a later slice answers `not_implemented`, so later slices touch only their
//! own module and one line here.

use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

use crate::protocol::{Failure, Request};
use crate::{devcontainer, dotenv, env_capture, paths, targets, PROTOCOL, VERSION};

/// Methods this build answers. With [`PLANNED_METHODS`] it is the whole allowlist; `ping`
/// reports both, so the client's own list is checked against it in both directions.
pub const METHODS: &[&str] = &[
    "ping",
    "shutdown",
    "env.capture",
    "targets.discover",
    "cmake.query",
    "lsp.open",
    "lsp.send",
    "lsp.close",
    "dap.start",
    "dap.send",
    "dap.stop",
    "fs.read",
    "devcontainer.read",
    "devcontainer.up",
    "devcontainer.exec",
    "devcontainer.down",
];

/// Methods the plan names for later slices (row 224, plan section 4a); none are left.
pub const PLANNED_METHODS: &[&str] = &[];

/// What the main loop does after a reply.
#[derive(Debug, PartialEq, Eq)]
pub enum After {
    Continue,
    Exit,
}

/// State the main loop knows: what `ping` reports, the language-server host and the
/// debug host.
pub struct Context {
    pub contained: bool,
    /// `None` only where no server can run (unit tests of the other methods).
    pub lsp: Option<std::sync::Arc<crate::lsp::Host>>,
    /// `None` only where no debugger can run (unit tests of the other methods).
    pub dap: Option<std::sync::Arc<crate::dap::Host>>,
}

/// Methods that read files, start a process or wait for one. The main loop runs them off its own
/// thread, so a language server's messages keep moving meanwhile.
pub fn is_slow(method: &str) -> bool {
    matches!(
        method,
        "env.capture"
            | "targets.discover"
            | "cmake.query"
            | "fs.read"
            | "lsp.open"
            | "dap.start"
            | "devcontainer.read"
            | "devcontainer.up"
            | "devcontainer.exec"
            | "devcontainer.down"
    )
}

fn lsp(
    context: &Context,
    call: impl FnOnce(&crate::lsp::Host) -> Result<Value, Failure>,
) -> Result<Value, Failure> {
    match &context.lsp {
        Some(host) => call(host),
        None => Err(Failure::new(
            "server_unavailable",
            "Language servers are not available here.",
        )),
    }
}

fn dap(
    context: &Context,
    call: impl FnOnce(&crate::dap::Host) -> Result<Value, Failure>,
) -> Result<Value, Failure> {
    match &context.dap {
        Some(host) => call(host),
        None => Err(Failure::new(
            "server_unavailable",
            "Debugging is not available here.",
        )),
    }
}

pub fn handle(request: &Request, context: &Context) -> (Result<Value, Failure>, After) {
    match request.method.as_str() {
        "ping" => (
            Ok(json!({
                "protocol": PROTOCOL,
                "version": VERSION,
                "pid": std::process::id(),
                "contained": context.contained,
                "methods": METHODS.iter().chain(PLANNED_METHODS).collect::<Vec<_>>(),
            })),
            After::Continue,
        ),
        "shutdown" => (Ok(json!({})), After::Exit),
        "env.capture" => (env_capture(&request.params), After::Continue),
        "targets.discover" => (targets::discover(&request.params), After::Continue),
        "cmake.query" => (
            targets::cmake_query::query(&request.params),
            After::Continue,
        ),
        "lsp.open" => (
            lsp(context, |host| host.open(&request.params)),
            After::Continue,
        ),
        "lsp.send" => (
            lsp(context, |host| host.send(&request.params)),
            After::Continue,
        ),
        "lsp.close" => (
            lsp(context, |host| host.close(&request.params)),
            After::Continue,
        ),
        "dap.start" => (
            dap(context, |host| host.start(&request.params)),
            After::Continue,
        ),
        "dap.send" => (
            dap(context, |host| host.send(&request.params)),
            After::Continue,
        ),
        "dap.stop" => (
            dap(context, |host| host.stop(&request.params)),
            After::Continue,
        ),
        "fs.read" => (paths::read_held_text(&request.params), After::Continue),
        "devcontainer.read" => (devcontainer::read(&request.params), After::Continue),
        "devcontainer.up" => (devcontainer::up(&request.params), After::Continue),
        "devcontainer.exec" => (devcontainer::exec(&request.params), After::Continue),
        "devcontainer.down" => (devcontainer::down(&request.params), After::Continue),
        name if PLANNED_METHODS.contains(&name) => (
            Err(Failure::new(
                "not_implemented",
                "This method is not built yet.",
            )),
            After::Continue,
        ),
        _ => (
            Err(Failure::new("unknown_method", "The method is not allowed.")),
            After::Continue,
        ),
    }
}

pub(crate) fn string_param<'a>(
    params: &'a Map<String, Value>,
    key: &str,
) -> Result<&'a str, Failure> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Failure::new("bad_params", format!("`{key}` must be a string.")))
}

/// The base environment for `${NAME}`: string values only, at most 4,096 entries.
pub(crate) fn base_param(params: &Map<String, Value>) -> Result<BTreeMap<String, String>, Failure> {
    match params.get("base") {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(base)) if base.len() <= 4096 => Ok(base
            .iter()
            .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_owned())))
            .collect()),
        Some(_) => Err(Failure::new(
            "bad_params",
            "`base` must be an object of strings.",
        )),
    }
}

/// `env.capture { root, kind, path, base?, ...script fields }` -> `{ kind, vars, names, warnings }`.
fn env_capture(params: &Map<String, Value>) -> Result<Value, Failure> {
    let root = string_param(params, "root")?;
    let path = string_param(params, "path")?;
    match string_param(params, "kind")? {
        "dotenv" => {
            let base = base_param(params)?;
            let text = paths::read_contained_text(root, path)?;
            let parsed = dotenv::parse(&text, &base);
            let names: Vec<&str> = parsed.vars.iter().map(|(key, _)| key.as_str()).collect();
            let vars: Map<String, Value> = parsed
                .vars
                .iter()
                .map(|(key, value)| (key.clone(), Value::String(value.clone())))
                .collect();
            let warnings: Vec<Value> = parsed
                .warnings
                .iter()
                .map(|warning| json!({ "line": warning.line, "reason": warning.reason }))
                .collect();
            Ok(json!({ "kind": "dotenv", "vars": vars, "names": names, "warnings": warnings }))
        }
        "script" => env_capture::capture(params, env_capture::DEFAULT_TIMEOUT),
        _ => Err(Failure::new(
            "bad_params",
            "`kind` must be `dotenv` or `script`.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(method: &str, params: Value) -> Request {
        Request {
            id: json!(1),
            method: method.into(),
            params: params.as_object().cloned().unwrap_or_default(),
        }
    }

    const CONTEXT: Context = Context {
        contained: false,
        lsp: None,
        dap: None,
    };

    #[test]
    fn ping_reports_the_protocol() {
        let (result, after) = handle(&request("ping", json!({})), &CONTEXT);
        let result = result.unwrap();
        assert_eq!(result["protocol"], json!(PROTOCOL));
        assert_eq!(result["contained"], json!(false));
        assert_eq!(after, After::Continue);
    }

    #[test]
    fn shutdown_exits_and_unknown_or_planned_methods_are_refused() {
        assert_eq!(
            handle(&request("shutdown", json!({})), &CONTEXT).1,
            After::Exit
        );
        let (result, _) = handle(&request("exec", json!({})), &CONTEXT);
        assert_eq!(result.unwrap_err().code, "unknown_method");
        for name in PLANNED_METHODS {
            let (result, _) = handle(&request(name, json!({})), &CONTEXT);
            assert_eq!(result.unwrap_err().code, "not_implemented", "{name}");
        }
        // Every name `ping` lists as built is really routed.
        for name in METHODS {
            if let (Err(failure), _) = handle(&request(name, json!({})), &CONTEXT) {
                assert_ne!(failure.code, "unknown_method", "{name}");
                assert_ne!(failure.code, "not_implemented", "{name}");
            }
        }
        let (pong, _) = handle(&request("ping", json!({})), &CONTEXT);
        let listed = pong.unwrap()["methods"].as_array().unwrap().len();
        assert_eq!(listed, METHODS.len() + PLANNED_METHODS.len());
    }

    #[test]
    fn starting_a_server_or_debugger_leaves_the_read_loop_but_messages_to_it_stay_on_it() {
        // `open` and `start` canonicalize, stat and spawn: they run on a worker. A session's
        // `send`, `close` and `stop` need the id their reply names, so they never overtake it,
        // and they stay on the loop in arrival order.
        for method in ["lsp.open", "dap.start"] {
            assert!(is_slow(method), "{method}");
        }
        for method in [
            "lsp.send",
            "lsp.close",
            "dap.send",
            "dap.stop",
            "ping",
            "shutdown",
        ] {
            assert!(!is_slow(method), "{method}");
        }
    }

    #[test]
    fn targets_discover_checks_its_root() {
        let (result, _) = handle(&request("targets.discover", json!({})), &CONTEXT);
        assert_eq!(result.unwrap_err().code, "bad_params");
        let (result, _) = handle(&request("targets.discover", json!({ "root": 5 })), &CONTEXT);
        assert_eq!(result.unwrap_err().code, "bad_params");
        let (result, _) = handle(
            &request("targets.discover", json!({ "root": "rel" })),
            &CONTEXT,
        );
        assert_eq!(result.unwrap_err().code, "bad_root");
    }

    #[test]
    fn env_capture_checks_its_params() {
        let (result, _) = handle(
            &request("env.capture", json!({ "kind": "dotenv" })),
            &CONTEXT,
        );
        assert_eq!(result.unwrap_err().code, "bad_params");
        let params = json!({ "root": "/", "path": ".env", "kind": "script" });
        let (result, _) = handle(&request("env.capture", params), &CONTEXT);
        assert_eq!(result.unwrap_err().code, "bad_params");
        let params = json!({ "root": "/", "path": ".env", "kind": "other" });
        let (result, _) = handle(&request("env.capture", params), &CONTEXT);
        assert_eq!(result.unwrap_err().code, "bad_params");
        let params = json!({ "root": "/", "path": ".env", "kind": "dotenv", "base": [1] });
        let (result, _) = handle(&request("env.capture", params), &CONTEXT);
        assert_eq!(result.unwrap_err().code, "bad_params");
    }
}
