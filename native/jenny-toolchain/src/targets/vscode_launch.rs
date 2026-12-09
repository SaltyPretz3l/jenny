//! Row 224 Track B: launch configurations from `.vscode/launch.json` as `run` targets
//! that carry the debug type and request for the debugger slice. Only a `launch` request
//! with a `program` can be offered; the program and its arguments become the argv.

use serde_json::Value;

use super::vscode::{args_list, env_table, resolve_cwd, vars_ok};
use super::{Kind, Run, Scan, Target};

const SOURCE: &str = "vscode-launch";
const FILE: &str = ".vscode/launch.json";
const MAX_DEBUG_TYPE_BYTES: usize = 64;

pub(super) fn discover(scan: &mut Scan) {
    let Some(doc) = scan.read_json(SOURCE, FILE) else {
        return;
    };
    scan.ok(SOURCE, FILE);
    let Some(configurations) = doc.get("configurations").and_then(Value::as_array) else {
        return;
    };
    for configuration in configurations {
        let Some(name) = configuration.get("name").and_then(Value::as_str) else {
            scan.skip(SOURCE, FILE, "unsupported_form", None);
            continue;
        };
        match build(scan, name, configuration) {
            Ok(target) => scan.add(target),
            Err(reason) => scan.skip(SOURCE, FILE, reason, Some(name)),
        }
    }
}

fn build(scan: &Scan, name: &str, configuration: &Value) -> Result<Target, &'static str> {
    let text = |key: &str| configuration.get(key).and_then(Value::as_str);
    let (Some(kind), Some("launch"), Some(program)) =
        (text("type"), text("request"), text("program"))
    else {
        return Err("unsupported_form");
    };
    // The debug type is shown and matched by name: an empty or very long one is not one.
    if program.is_empty() || kind.is_empty() || kind.len() > MAX_DEBUG_TYPE_BYTES {
        return Err("unsupported_form");
    }
    if !vars_ok(program) {
        return Err("unsupported_variable");
    }
    let (args, _) = args_list(configuration.get("args"))?;
    let mut argv = vec![program.to_owned()];
    argv.extend(args);
    let cwd = match configuration.get("cwd") {
        None => ".".to_owned(),
        Some(Value::String(cwd)) => resolve_cwd(scan, cwd)?,
        Some(_) => return Err("unsupported_form"),
    };
    let mut target = Target::new(SOURCE, FILE, name, Kind::Run, Run::Argv(argv), &cwd);
    if let Some(env) = configuration.get("env") {
        target.env = env_table(env)?;
    }
    target.debug = Some((kind.to_owned(), "launch".to_owned()));
    Ok(target)
}
