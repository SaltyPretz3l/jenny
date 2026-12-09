//! What the owner is shown of a dev container configuration before anything is started:
//! the parts that decide what runs and with what reach, each bounded. Environment variables
//! are shown by name only; no value is ever copied out.

use serde_json::{json, Map, Value};

use super::text::{cut, strip};

const NAME_CHARS: usize = 80;
const IMAGE_CHARS: usize = 200;
const WORKSPACE_CHARS: usize = 1024;
const INITIALIZE_CHARS: usize = 2000;
const MOUNTS: (usize, usize) = (32, 300);
const RUN_ARGS: (usize, usize) = (64, 300);
const PORTS: (usize, usize) = (64, 100);
const ENV_NAMES: (usize, usize) = (200, 128);
const FEATURES: (usize, usize) = (32, 200);
const CAP_ADD: (usize, usize) = (16, 64);
/// The container commands that run inside, in the order the specification runs them.
/// Keys that change what the container reaches or who runs in it, named in the prompt.
const OTHER_KEYS: [&str; 6] = [
    "securityOpt",
    "containerUser",
    "remoteUser",
    "appPort",
    "overrideCommand",
    "init",
];
const CONTAINER_COMMANDS: [&str; 5] = [
    "onCreateCommand",
    "updateContentCommand",
    "postCreateCommand",
    "postStartCommand",
    "postAttachCommand",
];

/// Remembers whether anything was cut.
#[derive(Default)]
struct Cuts {
    any: bool,
}

impl Cuts {
    /// `text` without control characters, at most `max` characters.
    fn text(&mut self, text: &str, max: usize) -> String {
        self.keeping(text, &[], max)
    }

    fn keeping(&mut self, text: &str, keep: &[char], max: usize) -> String {
        let (text, cut_short) = cut(&strip(text, keep), max);
        self.any |= cut_short;
        text
    }

    /// At most `max` items; cutting an item list short is noted.
    fn list<T>(&mut self, items: impl Iterator<Item = T>, max: usize) -> Vec<T> {
        let mut items = items;
        let kept: Vec<T> = items.by_ref().take(max).collect();
        self.any |= items.next().is_some();
        kept
    }
}

fn present(config: &Map<String, Value>, key: &str) -> bool {
    config.get(key).is_some_and(|value| !value.is_null())
}

fn strings(value: Option<&Value>) -> impl Iterator<Item = &str> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn keys(value: Option<&Value>) -> impl Iterator<Item = &str> {
    value
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|object| object.keys().map(String::as_str))
}

/// One command as the host would run it: a string as it is, an array joined with spaces.
fn one_command(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(_) => strings(Some(value)).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

/// `initializeCommand` as one display string: a string as it is, an array joined with
/// spaces, an object as `name: command` lines.
fn command_text(value: &Value) -> String {
    match value {
        Value::Object(parallel) => parallel
            .iter()
            .map(|(name, command)| format!("{name}: {}", one_command(command)))
            .collect::<Vec<_>>()
            .join("\n"),
        other => one_command(other),
    }
}

/// A mount as one string: a string as it is, an object as `type=..,source=..,target=..`.
fn mount_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Object(parts) => {
            let shown: Vec<String> = ["type", "source", "target"]
                .into_iter()
                .filter_map(|key| Some(format!("{key}={}", parts.get(key)?.as_str()?)))
                .collect();
            (!shown.is_empty()).then(|| shown.join(","))
        }
        _ => None,
    }
}

fn limited<'a>(
    cuts: &mut Cuts,
    items: impl Iterator<Item = &'a str>,
    (count, chars): (usize, usize),
) -> Vec<String> {
    let kept = cuts.list(items, count);
    kept.into_iter()
        .map(|item| cuts.text(item, chars))
        .collect()
}

fn str_of<'a>(config: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    config.get(key).and_then(Value::as_str)
}

/// The reply for a configuration that is a JSON object.
pub fn summarize(path: &str, sha256: &str, config: &Map<String, Value>) -> Value {
    let mut cuts = Cuts::default();
    let image = str_of(config, "image");
    let kind = if image.is_some() {
        "image"
    } else if present(config, "dockerFile") || present(config, "build") {
        "dockerfile"
    } else if present(config, "dockerComposeFile") {
        "compose"
    } else {
        "unknown"
    };
    let name = cuts.text(str_of(config, "name").unwrap_or(""), NAME_CHARS);
    let image = cuts.text(image.filter(|_| kind == "image").unwrap_or(""), IMAGE_CHARS);
    let workspace = cuts.text(
        str_of(config, "workspaceFolder").unwrap_or(""),
        WORKSPACE_CHARS,
    );
    let initialize = config
        .get("initializeCommand")
        .map(command_text)
        .unwrap_or_default();
    let initialize = cuts.keeping(&initialize, &['\n', '\t'], INITIALIZE_CHARS);
    let commands: Vec<&str> = CONTAINER_COMMANDS
        .into_iter()
        .filter(|key| present(config, key))
        .collect();
    let mounts = config.get("mounts").and_then(Value::as_array);
    // `workspaceMount` decides what folder of this PC is the project inside: it is a mount.
    let mounts: Vec<String> = config
        .get("workspaceMount")
        .into_iter()
        .chain(mounts.into_iter().flatten())
        .filter_map(mount_text)
        .collect();
    let other: Vec<&str> = OTHER_KEYS
        .into_iter()
        .filter(|key| present(config, key))
        .collect();
    let mounts = limited(&mut cuts, mounts.iter().map(String::as_str), MOUNTS);
    let run_args = limited(&mut cuts, strings(config.get("runArgs")), RUN_ARGS);
    let ports = config.get("forwardPorts").and_then(Value::as_array);
    let ports: Vec<Value> = ports.into_iter().flatten().filter_map(port).collect();
    let ports = cuts.list(ports.into_iter(), PORTS.0);
    let ports: Vec<Value> = ports
        .into_iter()
        .map(|port| short_port(&mut cuts, port))
        .collect();
    let container_env = limited(&mut cuts, keys(config.get("containerEnv")), ENV_NAMES);
    let remote_env = limited(&mut cuts, keys(config.get("remoteEnv")), ENV_NAMES);
    let features = limited(&mut cuts, keys(config.get("features")), FEATURES);
    let cap_add = limited(&mut cuts, strings(config.get("capAdd")), CAP_ADD);
    // The whole list is looked at, not the part that is shown.
    let hands_privileged = strings(config.get("runArgs"))
        .any(|arg| arg == "--privileged" || arg == "--privileged=true");
    let privileged = config.get("privileged") == Some(&Value::Bool(true)) || hands_privileged;
    json!({
        "found": true, "path": path, "sha256": sha256, "valid": true, "name": name,
        "kind": kind, "image": image, "workspaceFolder": workspace,
        "initializeCommand": initialize, "containerCommands": commands, "mounts": mounts,
        "runArgs": run_args, "forwardPorts": ports, "containerEnvNames": container_env,
        "remoteEnvNames": remote_env, "features": features, "privileged": privileged,
        "capAdd": cap_add, "otherKeys": other, "truncated": cuts.any,
    })
}

/// A forwarded port: a number 1 to 65535 or a string; anything else is not one.
fn port(value: &Value) -> Option<Value> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .filter(|port| (1..=65535).contains(port))
            .map(|port| json!(port)),
        Value::String(_) => Some(value.clone()),
        _ => None,
    }
}

fn short_port(cuts: &mut Cuts, port: Value) -> Value {
    match port {
        Value::String(text) => json!(cuts.text(&text, PORTS.1)),
        other => other,
    }
}

/// The reply for a configuration that cannot be used.
pub fn invalid(path: &str, sha256: &str, reason: &str) -> Value {
    json!({ "found": true, "path": path, "sha256": sha256, "valid": false, "reason": reason })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(text: &str) -> Value {
        let config: Value = serde_json::from_str(text).unwrap();
        summarize("p", "s", config.as_object().unwrap())
    }

    #[test]
    fn the_kind_is_the_first_that_applies() {
        let kind = |text: &str| summary(text)["kind"].as_str().unwrap().to_owned();
        assert_eq!(
            kind(r#"{ "image": "a", "build": {}, "dockerComposeFile": "c" }"#),
            "image"
        );
        assert_eq!(kind(r#"{ "build": { "dockerfile": "D" } }"#), "dockerfile");
        assert_eq!(kind(r#"{ "dockerFile": "D" }"#), "dockerfile");
        assert_eq!(kind(r#"{ "dockerComposeFile": ["a.yml"] }"#), "compose");
        assert_eq!(kind(r#"{ "image": 5, "name": "x" }"#), "unknown");
        let build = summary(r#"{ "build": {}, "image": null }"#);
        assert_eq!(
            (&build["kind"], &build["image"]),
            (&json!("dockerfile"), &json!(""))
        );
    }

    #[test]
    fn initialize_commands_render_as_display_text() {
        let shown = |command: &str| {
            summary(&format!(r#"{{ "initializeCommand": {command} }}"#))["initializeCommand"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        assert_eq!(shown(r#""make\tsetup""#), "make\tsetup");
        assert_eq!(shown(r#"["a", "b c", 1]"#), "a b c");
        assert_eq!(
            shown(r#"{ "b": ["x", "y"], "a": "echo a" }"#),
            "a: echo a\nb: x y"
        );
        assert_eq!(shown(r#""a\u001b[31mb\nc""#), "ab\nc");
        assert_eq!(summary("{}")["initializeCommand"], "");
    }

    #[test]
    fn privileged_looks_at_every_run_argument() {
        let privileged = |text: &str| summary(text)["privileged"] == json!(true);
        assert!(privileged(r#"{ "privileged": true }"#));
        assert!(privileged(r#"{ "runArgs": ["--init", "--privileged"] }"#));
        assert!(privileged(r#"{ "runArgs": ["--privileged=true"] }"#));
        assert!(!privileged(
            r#"{ "privileged": false, "runArgs": ["--init"] }"#
        ));
        let mut args: Vec<&str> = vec!["--init"; 70];
        args.push("--privileged");
        let late = json!({ "runArgs": args });
        assert!(privileged(&late.to_string()));
    }

    #[test]
    fn lists_and_strings_are_cut_and_the_cut_is_reported() {
        let numbered = |count: usize, prefix: &str| {
            (0..count)
                .map(|i| json!(format!("{prefix}{i}")))
                .collect::<Vec<_>>()
        };
        let object = |count: usize| -> Map<String, Value> {
            (0..count)
                .map(|i| (format!("V{i:03}"), json!("secret")))
                .collect()
        };
        let config = json!({
            "name": "n".repeat(100), "image": "i".repeat(250), "workspaceFolder": "w".repeat(1100),
            "initializeCommand": "c".repeat(2100), "mounts": numbered(40, "m"),
            "runArgs": numbered(70, "--a"), "capAdd": numbered(20, "C"),
            "forwardPorts": (0..70).map(|i| json!(1000 + i)).collect::<Vec<_>>(),
            "containerEnv": object(250), "remoteEnv": object(201), "features": object(40),
        });
        let read = summary(&config.to_string());
        for (key, size) in [("name", 80), ("image", 200), ("workspaceFolder", 1024)] {
            assert_eq!(read[key].as_str().unwrap().len(), size, "{key}");
        }
        assert_eq!(read["initializeCommand"].as_str().unwrap().len(), 2000);
        let counts = [
            ("mounts", 32),
            ("runArgs", 64),
            ("capAdd", 16),
            ("forwardPorts", 64),
        ];
        for (key, count) in counts.into_iter().chain([("containerEnvNames", 200)]) {
            assert_eq!(read[key].as_array().unwrap().len(), count, "{key}");
        }
        assert_eq!(read["remoteEnvNames"].as_array().unwrap().len(), 200);
        assert_eq!(read["features"].as_array().unwrap().len(), 32);
        assert_eq!(read["truncated"], json!(true));
        assert!(!read.to_string().contains("secret"));
    }

    #[test]
    fn nothing_cut_means_truncated_is_false() {
        let read = summary(
            r#"{ "name": "app", "mounts": ["a"], "forwardPorts": [80, "h:81", 0, 70000, true] }"#,
        );
        assert_eq!(read["forwardPorts"], json!([80, "h:81"]));
        assert_eq!(read["truncated"], json!(false));
        let long_port = summary(&json!({ "forwardPorts": ["p".repeat(120)] }).to_string());
        assert_eq!(long_port["forwardPorts"][0].as_str().unwrap().len(), 100);
        assert_eq!(long_port["truncated"], json!(true));
    }

    #[test]
    fn mounts_render_as_strings_and_objects() {
        let read = summary(
            r#"{ "mounts": ["a=b", { "source": "s", "type": "bind" }, { "x": 1 }, 5, { "target": "/t" }] }"#,
        );
        assert_eq!(
            read["mounts"],
            json!(["a=b", "type=bind,source=s", "target=/t"])
        );
        let wide = summary(
            r#"{ "workspaceMount": "source=/home,target=/w,type=bind", "mounts": ["a=b"], "securityOpt": ["seccomp=unconfined"], "remoteUser": "root", "init": null }"#,
        );
        assert_eq!(
            wide["mounts"],
            json!(["source=/home,target=/w,type=bind", "a=b"])
        );
        assert_eq!(wide["otherKeys"], json!(["securityOpt", "remoteUser"]));
        let names = summary(
            r#"{ "onCreateCommand": "a", "postAttachCommand": [], "updateContentCommand": null }"#,
        );
        assert_eq!(
            names["containerCommands"],
            json!(["onCreateCommand", "postAttachCommand"])
        );
    }
}
