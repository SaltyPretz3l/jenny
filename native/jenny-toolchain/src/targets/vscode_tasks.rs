//! Row 224 Track B: `shell` and `process` tasks from `.vscode/tasks.json`. Anything
//! else, and anything that needs a variable Jenny does not expand, is listed as skipped
//! with its reason. Operating-system overrides (`windows`, `linux`, `osx`) are not read.

use serde_json::Value;

use super::vscode::{args_list, env_table, problem_matcher, resolve_cwd, vars_ok};
use super::{Kind, Run, Scan, Target};

const SOURCE: &str = "vscode-tasks";
const FILE: &str = ".vscode/tasks.json";
const MAX_GROUP_BYTES: usize = 64;

pub(super) fn discover(scan: &mut Scan) {
    let Some(doc) = scan.read_json(SOURCE, FILE) else {
        return;
    };
    scan.ok(SOURCE, FILE);
    let Some(tasks) = doc.get("tasks").and_then(Value::as_array) else {
        return;
    };
    for task in tasks {
        let Some(label) = task.get("label").and_then(Value::as_str) else {
            scan.skip(SOURCE, FILE, "unsupported_form", None);
            continue;
        };
        match build(scan, label, task) {
            Ok(target) => scan.add(target),
            Err(reason) => scan.skip(SOURCE, FILE, reason, Some(label)),
        }
    }
}

/// Whether a shell reads `arg` as one plain word (variables are substituted later).
fn shell_plain(arg: &str) -> bool {
    !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_./:=@%+,-${}\\".contains(c))
}

fn build(scan: &Scan, label: &str, task: &Value) -> Result<Target, &'static str> {
    let shell = match task.get("type").and_then(Value::as_str) {
        Some("shell") => true,
        Some("process") => false,
        _ => return Err("unsupported_type"),
    };
    let command = task
        .get("command")
        .and_then(Value::as_str)
        .filter(|command| !command.is_empty())
        .ok_or("unsupported_form")?;
    if !vars_ok(command) {
        return Err("unsupported_variable");
    }
    // A per-system override or a custom shell changes what the task runs; only the plain
    // form is read, so a task that has one is not offered as something else.
    let custom_shell = task
        .get("options")
        .and_then(|options| options.get("shell"))
        .is_some();
    if custom_shell
        || ["windows", "linux", "osx"]
            .iter()
            .any(|key| task.get(*key).is_some())
    {
        return Err("unsupported_form");
    }
    let (args, plain) = args_list(task.get("args"))?;
    // The arguments of a shell task are joined into one line without quoting, so one
    // that the shell would split or act on is not offered.
    if shell && plain && !args.iter().all(|arg| shell_plain(arg)) {
        return Err("unsupported_form");
    }
    let run = if shell && plain {
        let mut text = command.to_owned();
        for arg in &args {
            text.push(' ');
            text.push_str(arg);
        }
        Run::Command(text)
    } else {
        let mut argv = vec![command.to_owned()];
        argv.extend(args);
        Run::Argv(argv)
    };
    let options = match task.get("options") {
        None => None,
        Some(Value::Object(options)) => Some(options),
        Some(_) => return Err("unsupported_form"),
    };
    let cwd = match options.and_then(|o| o.get("cwd")) {
        None => ".".to_owned(),
        Some(Value::String(cwd)) => resolve_cwd(scan, cwd)?,
        Some(_) => return Err("unsupported_form"),
    };
    let group = match task.get("group") {
        Some(Value::String(group)) => Some(group.as_str()),
        Some(Value::Object(group)) => group.get("kind").and_then(Value::as_str),
        _ => None,
    }
    .filter(|group| !group.is_empty() && group.len() <= MAX_GROUP_BYTES);
    let kind = match group {
        Some("build") => Kind::Build,
        Some("test") => Kind::Test,
        _ => Kind::Run,
    };
    let mut target = Target::new(SOURCE, FILE, label, kind, run, &cwd);
    if let Some(env) = options.and_then(|o| o.get("env")) {
        target.env = env_table(env)?;
    }
    target.depends_on = depends_on(task.get("dependsOn"))?;
    target.group = group.map(str::to_owned);
    target.problem_matcher = problem_matcher(task.get("problemMatcher"));
    Ok(target)
}

/// `dependsOn` as a label or an array of labels.
fn depends_on(value: Option<&Value>) -> Result<Vec<String>, &'static str> {
    match value {
        None => Ok(Vec::new()),
        Some(Value::String(label)) => Ok(vec![label.clone()]),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or("unsupported_form"))
            .collect(),
        Some(_) => Err("unsupported_form"),
    }
}
