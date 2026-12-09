//! Row 224 Track B: `targets.discover` over fixture projects, through the library and
//! through the real binary.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

use jenny_toolchain::targets::{self, discover_root};
use serde_json::{json, Value};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// A scratch project folder, removed on drop.
struct Project {
    dir: PathBuf,
}

impl Project {
    fn new() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "jenny-toolchain-targets-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self {
            dir: fs::canonicalize(dir).unwrap(),
        }
    }

    /// A copy of the committed fixture project.
    fn fixture() -> Self {
        Self::named("project")
    }

    /// A copy of one committed fixture folder under `tests/fixtures/targets/`.
    fn named(folder: &str) -> Self {
        let project = Self::new();
        let from = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/targets")
            .join(folder);
        copy_dir(&from, &project.dir);
        project
    }

    fn write(&self, relative: &str, text: &str) -> &Self {
        let path = self.dir.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
        self
    }

    fn root(&self) -> String {
        self.dir.to_string_lossy().into_owned()
    }

    fn discover(&self) -> Value {
        discover_root(&self.root()).expect("discovery answers")
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn ids(reply: &Value) -> Vec<String> {
    let all = reply["targets"].as_array().unwrap();
    all.iter()
        .map(|t| t["id"].as_str().unwrap().to_owned())
        .collect()
}

fn target<'a>(reply: &'a Value, id: &str) -> &'a Value {
    reply["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == json!(id))
        .unwrap_or_else(|| panic!("no target {id}; have {:?}", ids(reply)))
}

fn has(reply: &Value, id: &str) -> bool {
    ids(reply).iter().any(|have| have == id)
}

fn argv(target: &Value) -> Vec<&str> {
    target["argv"]
        .as_array()
        .unwrap()
        .iter()
        .map(|part| part.as_str().unwrap())
        .collect()
}

/// Whether a source entry with this source, file, status and reason exists.
fn entry(reply: &Value, source: &str, file: &str, status: &str, reason: Option<&str>) -> bool {
    reply["sources"].as_array().unwrap().iter().any(|e| {
        e["source"] == json!(source)
            && e["file"] == json!(file)
            && e["status"] == json!(status)
            && reason.is_none_or(|r| e["reason"] == json!(r))
    })
}

/// Each row is `source|file|status|reason?`; a source entry like it must exist.
fn entries(reply: &Value, rows: &[&str]) {
    for row in rows {
        let part: Vec<&str> = row.split('|').collect();
        assert!(
            entry(reply, part[0], part[1], part[2], part.get(3).copied()),
            "{row}"
        );
    }
}

fn skipped_name(reply: &Value, reason: &str, name: &str) -> bool {
    reply["sources"].as_array().unwrap().iter().any(|e| {
        e["status"] == json!("skipped") && e["reason"] == json!(reason) && e["name"] == json!(name)
    })
}

#[test]
fn the_bounds_are_the_documented_ones() {
    assert_eq!(targets::MAX_FILE_BYTES, 512 * 1024);
    assert_eq!(targets::MAX_FILES, 200);
    assert_eq!(targets::MAX_PACKAGES, 64);
    assert_eq!(targets::MAX_DEPTH, 3);
    assert_eq!(targets::MAX_TARGETS, 500);
    assert_eq!(targets::MAX_NAME_BYTES, 200);
    assert_eq!(targets::MAX_CMAKE_TARGET_FILES, 200);
}

/// Each row is `id|kind|cwd|argv words`; the target must exist with those fields.
fn expect(reply: &Value, rows: &[&str]) {
    for row in rows {
        let [id, kind, cwd, words] = row.split('|').collect::<Vec<_>>()[..] else {
            panic!("bad row {row}");
        };
        let found = target(reply, id);
        assert_eq!(found["kind"], json!(kind), "{id}");
        assert_eq!(found["cwd"], json!(cwd), "{id}");
        assert_eq!(argv(found), words.split(' ').collect::<Vec<_>>(), "{id}");
    }
}

#[test]
fn npm_pyproject_just_cargo_and_cmake_fixtures_give_their_targets() {
    let project = Project::fixture();
    let reply = project.discover();
    assert_eq!(reply["truncated"], json!(false));
    expect(
        &reply,
        &[
            "npm:package.json:build|build|.|npm run build",
            "npm:package.json:test|test|.|npm run test",
            "npm:package.json:test:unit|test|.|npm run test:unit",
            "npm:package.json:lint|build|.|npm run lint",
            "npm:package.json:typecheck:ci|build|.|npm run typecheck:ci",
            "npm:package.json:dev|run|.|npm run dev",
            "npm:packages/web/package.json:test|test|packages/web|npm run test",
            "npm:packages/api/package.json:build|build|packages/api|npm run build",
            "pyproject:pyproject.toml:demo|run|.|demo",
            "pyproject:pyproject.toml:gui/demo-gui|run|.|demo-gui",
            "pyproject:pyproject.toml:poetry/poetry-tool|run|.|poetry run poetry-tool",
            "pyproject:pyproject.toml:pdm/serve|run|.|pdm run serve",
            "pyproject:pyproject.toml:pdm/lint|run|.|pdm run lint",
            "just:justfile:build|build|.|just build",
            "just:justfile:build-all|build|.|just build-all",
            "just:justfile:test-unit|test|.|just test-unit",
            "just:justfile:serve|run|.|just serve",
            "just:justfile:fmt|run|.|just fmt",
            "cargo:crates/app/Cargo.toml:app:build|build|crates/app|cargo build -p app",
            "cargo:crates/app/Cargo.toml:app:test|test|crates/app|cargo test -p app",
            "cargo:crates/app/Cargo.toml:bin/app:run|run|crates/app|cargo run -p app --bin app",
            "cargo:crates/app/Cargo.toml:bin/app-extra:run|run|crates/app|cargo run -p app --bin app-extra",
            "cargo:crates/app/Cargo.toml:bin/tool:run|run|crates/app|cargo run -p app --bin tool",
            "cargo:crates/app/Cargo.toml:example/demo:run|run|crates/app|cargo run -p app --example demo",
            "cargo:crates/lib/Cargo.toml:mylib:build|build|crates/lib|cargo build -p mylib",
            "cargo:tools/cli/Cargo.toml:bin/cli:run|run|tools/cli|cargo run -p cli --bin cli",
            "cmake-presets:CMakePresets.json:dev:configure|configure|.|cmake --preset dev",
            "cmake-presets:CMakePresets.json:dev:build|build|.|cmake --build --preset dev",
            "cmake-presets:CMakePresets.json:dev:test|test|.|ctest --preset dev",
            "cmake-presets:CMakeUserPresets.json:mine:configure|configure|.|cmake --preset mine",
        ],
    );
    let build = target(&reply, "npm:package.json:build");
    assert_eq!(build["source"], json!("npm"));
    assert_eq!(build["file"], json!("package.json"));
    assert!(build.get("command").is_none());
    let app = target(&reply, "cargo:crates/app/Cargo.toml:app:build");
    assert_eq!(app["problemMatcher"], json!("rustc"));
    let preset = target(&reply, "cmake-presets:CMakePresets.json:dev:configure");
    assert!(preset.get("problemMatcher").is_none());
    assert!(skipped_name(&reply, "unsupported_form", "pdm/multi"));
    assert!(skipped_name(&reply, "needs_arguments", "deploy"));
    for hidden in ["_hidden", "secret", "version", "t", "set"] {
        assert!(!has(&reply, &format!("just:justfile:{hidden}")), "{hidden}");
    }
    assert!(!has(&reply, "cargo:crates/lib/Cargo.toml:bin/mylib:run"));
    assert!(!has(
        &reply,
        "cmake-presets:CMakePresets.json:base:configure"
    ));
    for (source, file) in [
        ("npm", "packages/web/package.json"),
        ("cargo", "Cargo.toml"),
        ("just", "justfile"),
        ("cmake-presets", "CMakeUserPresets.json"),
    ] {
        assert!(entry(&reply, source, file, "ok", None), "{file}");
    }
}

#[test]
fn a_package_manager_lock_file_picks_the_runner_and_pnpm_workspaces_are_read() {
    let project = Project::new();
    project
        .write("package.json", r#"{ "scripts": { "dev": "x" } }"#)
        .write(
            "pnpm-workspace.yaml",
            "# comment\npackages:\n  - 'apps/*'\n  - \"libs/core\"\n  - '!apps/old'\n  - 'a/**'\nother:\n  - nope\n",
        )
        .write("apps/site/package.json", r#"{ "scripts": { "build": "x" } }"#)
        .write("libs/core/package.json", r#"{ "scripts": { "test": "x" } }"#)
        .write("pnpm-lock.yaml", "");
    let reply = project.discover();
    assert_eq!(
        argv(target(&reply, "npm:package.json:dev")),
        ["pnpm", "run", "dev"]
    );
    assert_eq!(
        argv(target(&reply, "npm:apps/site/package.json:build")),
        ["pnpm", "run", "build"]
    );
    assert!(has(&reply, "npm:libs/core/package.json:test"));
    entries(
        &reply,
        &["npm|pnpm-workspace.yaml|skipped|unsupported_glob"],
    );
    assert!(!has(&reply, "npm:other:nope"));

    fs::remove_file(project.dir.join("pnpm-lock.yaml")).unwrap();
    project.write("yarn.lock", "");
    assert_eq!(
        argv(target(&project.discover(), "npm:package.json:dev")),
        ["yarn", "run", "dev"]
    );
    fs::remove_file(project.dir.join("yarn.lock")).unwrap();
    assert_eq!(
        argv(target(&project.discover(), "npm:package.json:dev")),
        ["npm", "run", "dev"]
    );
}

#[test]
fn npm_workspaces_may_be_an_object_and_bounds_apply() {
    let project = Project::new();
    project.write(
        "package.json",
        r#"{ "workspaces": { "packages": ["pkgs/*", "a/b/c/d", "../out", "x/*/y"] } }"#,
    );
    for n in 0..70 {
        project.write(
            &format!("pkgs/p{n:02}/package.json"),
            r#"{ "scripts": { "go": "x" } }"#,
        );
    }
    let reply = project.discover();
    let packages = ids(&reply)
        .iter()
        .filter(|id| id.starts_with("npm:pkgs/"))
        .count();
    assert_eq!(packages, targets::MAX_PACKAGES);
    entries(&reply, &["npm|package.json|skipped|package_limit"]);
    entries(&reply, &["npm|package.json|skipped|too_deep"]);
    entries(&reply, &["npm|package.json|skipped|outside_root"]);
    entries(&reply, &["npm|package.json|skipped|unsupported_glob"]);
}

#[test]
fn a_malformed_file_is_one_error_entry_and_the_other_providers_still_answer() {
    let project = Project::new();
    project
        .write("package.json", "{ not json")
        .write("pyproject.toml", "[project.scripts\nx = 1")
        .write("Cargo.toml", "[[")
        .write("CMakePresets.json", r#"{ "configurePresets": [ "#)
        .write(".vscode/tasks.json", "{ /* never closed")
        .write(".vscode/launch.json", "[1,")
        .write("justfile", "ok:\n    echo\n");
    let reply = project.discover();
    for (source, file) in [
        ("npm", "package.json"),
        ("pyproject", "pyproject.toml"),
        ("cargo", "Cargo.toml"),
        ("cmake-presets", "CMakePresets.json"),
        ("vscode-tasks", ".vscode/tasks.json"),
        ("vscode-launch", ".vscode/launch.json"),
    ] {
        assert!(
            entry(&reply, source, file, "error", Some("parse_error")),
            "{file}"
        );
    }
    assert_eq!(ids(&reply), ["just:justfile:ok"]);
}

#[test]
fn an_oversized_file_is_an_error_and_a_missing_file_gives_no_entry() {
    let project = Project::new();
    let filler = " ".repeat(targets::MAX_FILE_BYTES as usize);
    project.write(
        "package.json",
        &format!("{{ \"scripts\": {{ \"a\": \"b\" }} }}{filler}"),
    );
    let reply = project.discover();
    entries(&reply, &["npm|package.json|error|too_large"]);
    assert!(ids(&reply).is_empty());
    assert!(!reply["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["source"] == json!("just")));
}

#[test]
fn tasks_json_reads_comments_trailing_commas_and_the_supported_subset() {
    let project = Project::new();
    project.write(
        ".vscode/tasks.json",
        r#"{
  // tasks
  "version": "2.0.0",
  "tasks": [
    {
      "label": "build all", /* inline */
      "type": "shell",
      "command": "make",
      "args": ["-j4", "${workspaceFolder}/out", "${env:HOME}", "${file}"],
      "options": { "cwd": "${workspaceFolder}/sub", "env": { "A_B": "1", }, },
      "group": { "kind": "build", "isDefault": true },
      "problemMatcher": ["$gcc"],
      "dependsOn": ["prep", "lint"],
    },
    { "label": "prep", "type": "process", "command": "node", "args": ["-v", {"value": "x y", "quoting": "strong"}], "group": "test" },
    { "label": "mixed", "type": "shell", "command": "echo", "args": [{ "value": "a b" }], "problemMatcher": "$tsc" },
    { "label": "lint", "type": "shell", "command": "eslint ${fileBasenameNoExtension}", "dependsOn": "prep", "problemMatcher": "$unknown" },
    { "label": "ask", "type": "shell", "command": "echo ${input:what}" },
    { "label": "conf", "type": "shell", "command": "echo ${config:a.b}" },
    { "label": "cmd", "type": "shell", "command": "echo ${command:x}" },
    { "label": "up", "type": "shell", "command": "ls", "options": { "cwd": ".." } },
    { "label": "abs", "type": "shell", "command": "ls", "options": { "cwd": "/definitely/elsewhere" } },
    { "label": "npm task", "type": "npm", "script": "x" },
    { "label": "bad env", "type": "shell", "command": "x", "options": { "env": { "1bad": "v" } } },
  ]
}"#,
    );
    let reply = project.discover();
    let all = target(&reply, "vscode-tasks:.vscode/tasks.json:build all");
    assert_eq!(all["kind"], json!("build"));
    assert_eq!(all["group"], json!("build"));
    assert_eq!(
        all["command"],
        json!("make -j4 ${workspaceFolder}/out ${env:HOME} ${file}")
    );
    assert!(all.get("argv").is_none());
    assert_eq!(all["cwd"], json!("sub"));
    assert_eq!(all["env"], json!({ "A_B": "1" }));
    assert_eq!(all["problemMatcher"], json!("gcc"));
    assert_eq!(all["dependsOn"], json!(["prep", "lint"]));
    let prep = target(&reply, "vscode-tasks:.vscode/tasks.json:prep");
    assert_eq!(prep["kind"], json!("test"));
    assert_eq!(argv(prep), ["node", "-v", "x y"]);
    assert_eq!(prep["cwd"], json!("."));
    let mixed = target(&reply, "vscode-tasks:.vscode/tasks.json:mixed");
    assert_eq!(argv(mixed), ["echo", "a b"]);
    assert_eq!(mixed["problemMatcher"], json!("tsc"));
    let lint = target(&reply, "vscode-tasks:.vscode/tasks.json:lint");
    assert_eq!(lint["command"], json!("eslint ${fileBasenameNoExtension}"));
    assert_eq!(lint["dependsOn"], json!(["prep"]));
    assert!(lint.get("problemMatcher").is_none());
    assert_eq!(lint["kind"], json!("run"));
    for name in ["ask", "conf", "cmd"] {
        assert!(skipped_name(&reply, "unsupported_variable", name), "{name}");
    }
    assert!(skipped_name(&reply, "outside_root", "up"));
    assert!(skipped_name(&reply, "outside_root", "abs"));
    assert!(skipped_name(&reply, "unsupported_type", "npm task"));
    assert!(skipped_name(&reply, "invalid_env", "bad env"));
    entries(&reply, &["vscode-tasks|.vscode/tasks.json|ok"]);
}

#[test]
fn launch_json_configurations_become_run_targets() {
    let project = Project::new();
    project.write(
        ".vscode/launch.json",
        r#"{
  "version": "0.2.0",
  "configurations": [
    { "name": "Run app", "type": "node", "request": "launch", "program": "${workspaceFolder}/app.js",
      "args": ["--x", "${env:TOKEN}"], "cwd": "${workspaceFolder}/sub", "env": { "MODE": "dev" } },
    { "name": "Attach", "type": "node", "request": "attach", "port": 9229 },
    { "name": "Prompted", "type": "node", "request": "launch", "program": "${input:file}" },
    { "name": "Run app", "type": "node", "request": "launch", "program": "dup.js" },
    { "name": "No type", "type": "", "request": "launch", "program": "a.js" },
    { "name": "", "type": "node", "request": "launch", "program": "a.js" },
  ]
}"#,
    );
    let reply = project.discover();
    let run = target(&reply, "vscode-launch:.vscode/launch.json:Run app");
    assert_eq!(run["kind"], json!("run"));
    assert_eq!(run["label"], json!("Run app"));
    assert_eq!(
        argv(run),
        ["${workspaceFolder}/app.js", "--x", "${env:TOKEN}"]
    );
    assert_eq!(run["cwd"], json!("sub"));
    assert_eq!(run["env"], json!({ "MODE": "dev" }));
    assert_eq!(run["debug"], json!({ "type": "node", "request": "launch" }));
    assert!(skipped_name(&reply, "unsupported_form", "Attach"));
    assert!(skipped_name(&reply, "unsupported_variable", "Prompted"));
    assert!(skipped_name(&reply, "duplicate_id", "Run app"));
    // What the client would refuse is skipped here with a reason, not dropped there.
    assert!(skipped_name(&reply, "unsupported_form", "No type"));
    assert!(skipped_name(&reply, "unsupported_form", ""));
    assert_eq!(ids(&reply).len(), 1);
}

#[test]
fn names_that_are_too_long_unsafe_or_carry_control_characters_are_skipped() {
    let project = Project::new();
    let long = "x".repeat(targets::MAX_NAME_BYTES + 1);
    let text = format!(
        r#"{{ "scripts": {{ "{long}": "a", "bad\u0001name": "b", "--flag": "c", "fine": "d" }} }}"#
    );
    project.write("package.json", &text);
    let reply = project.discover();
    assert_eq!(ids(&reply), ["npm:package.json:fine"]);
    entries(&reply, &["npm|package.json|skipped|name_too_long"]);
    entries(&reply, &["npm|package.json|skipped|control_character"]);
    entries(&reply, &["npm|package.json|skipped|unsafe_name"]);
}

#[test]
fn a_project_file_cannot_ask_for_unbounded_disk_probes() {
    let project = Project::new();
    let members: Vec<String> = (0..targets::MAX_PROBES + 500)
        .map(|index| format!("\"m{index}\""))
        .collect();
    let text = format!(
        "[workspace]
members = [{}]
",
        members.join(", ")
    );
    project.write("Cargo.toml", &text);
    project.write(
        "m0/Cargo.toml",
        "[package]
name = \"m0\"
",
    );
    let reply = project.discover();
    // The first member is still found; the scan says it stopped early.
    assert!(ids(&reply).iter().any(|id| id.contains("m0/Cargo.toml")));
    assert_eq!(reply["truncated"], json!(true));
}

#[test]
fn names_and_arguments_a_runner_could_misread_are_not_offered() {
    let project = Project::new();
    project.write(
        "package.json",
        r#"{ "scripts": { "x&calc": "a", "two words": "b", "build:prod": "c" } }"#,
    );
    project.write(
        "pyproject.toml",
        "[project.scripts]\n\"/bin/sh\" = \"a:b\"\n'C:\\Windows\\cmd.exe' = \"a:b\"\nserve = \"a:b\"\n",
    );
    project.write(
        "Cargo.toml",
        "[package]\nname = \"--manifest-path=../x/Cargo.toml\"\n",
    );
    project.write("src/main.rs", "fn main() {}\n");
    project.write(
        ".vscode/tasks.json",
        r#"{ "tasks": [
  { "label": "split", "type": "shell", "command": "echo", "args": ["hello world; calc"] },
  { "label": "per system", "type": "shell", "command": "echo", "windows": { "command": "other" } },
  { "label": "own shell", "type": "shell", "command": "echo", "options": { "shell": { "executable": "x" } } },
  { "label": "plain", "type": "shell", "command": "echo", "args": ["--out=${workspaceFolder}/a.txt"] }
] }"#,
    );
    let reply = project.discover();
    let mut found = ids(&reply);
    found.sort();
    assert_eq!(
        found,
        [
            "npm:package.json:build:prod",
            "pyproject:pyproject.toml:serve",
            "vscode-tasks:.vscode/tasks.json:plain"
        ]
    );
    assert!(skipped_name(&reply, "unsafe_name", "x&calc"));
    assert!(skipped_name(&reply, "unsafe_name", "two words"));
    assert!(skipped_name(&reply, "unsafe_name", "/bin/sh"));
    assert!(skipped_name(
        &reply,
        "unsafe_name",
        "--manifest-path=../x/Cargo.toml"
    ));
    assert!(skipped_name(&reply, "unsupported_form", "split"));
    assert!(skipped_name(&reply, "unsupported_form", "per system"));
    assert!(skipped_name(&reply, "unsupported_form", "own shell"));
}

#[test]
fn more_than_the_target_cap_is_truncated() {
    let project = Project::new();
    let scripts: Vec<String> = (0..targets::MAX_TARGETS + 20)
        .map(|n| format!("\"s{n:04}\": \"x\""))
        .collect();
    project.write(
        "package.json",
        &format!("{{ \"scripts\": {{ {} }} }}", scripts.join(",")),
    );
    let reply = project.discover();
    assert_eq!(
        reply["targets"].as_array().unwrap().len(),
        targets::MAX_TARGETS
    );
    assert_eq!(reply["truncated"], json!(true));
    assert!(reply.to_string().len() < jenny_toolchain::protocol::MAX_FRAME_BYTES);
}

#[test]
fn a_large_reply_stays_under_the_frame_cap() {
    let project = Project::new();
    let long = "c".repeat(3000);
    let label = |n: usize| format!("{n:03}{}", "l".repeat(190));
    let tasks: Vec<String> = (0..120)
        .map(|n| {
            format!(
                r#"{{ "label": "{}", "type": "shell", "command": "{long}" }}"#,
                label(n)
            )
        })
        .collect();
    let launches: Vec<String> = (0..120)
        .map(|n| {
            let config = r#""type": "node", "request": "launch""#;
            format!(
                r#"{{ "name": "{}", {config}, "program": "{long}" }}"#,
                label(n)
            )
        })
        .collect();
    project.write(
        ".vscode/tasks.json",
        &format!("{{ \"tasks\": [{}] }}", tasks.join(",")),
    );
    project.write(
        ".vscode/launch.json",
        &format!("{{ \"configurations\": [{}] }}", launches.join(",")),
    );
    let reply = project.discover();
    assert!(reply.to_string().len() < jenny_toolchain::protocol::MAX_FRAME_BYTES);
    assert_eq!(reply["truncated"], json!(true));
    assert!(reply["targets"].as_array().unwrap().len() > 100);
}

#[test]
fn a_link_out_of_the_root_is_not_followed() {
    let project = Project::new();
    let outside = Project::new();
    outside.write("evil/package.json", r#"{ "scripts": { "owned": "x" } }"#);
    outside.write("package.json", r#"{ "scripts": { "owned": "x" } }"#);
    project.write(
        "package.json",
        r#"{ "workspaces": ["pkgs/*"], "scripts": { "ok": "x" } }"#,
    );
    project.write(
        "pkgs/real/package.json",
        r#"{ "scripts": { "fine": "x" } }"#,
    );
    fs::create_dir_all(project.dir.join("pkgs")).unwrap();
    if !make_dir_link(&project.dir.join("pkgs/evil"), &outside.dir.join("evil")) {
        println!("skipped: this platform cannot create a symlink or junction here");
        return;
    }
    // A file link to a package.json outside, too.
    let reply = project.discover();
    assert!(has(&reply, "npm:pkgs/real/package.json:fine"));
    assert!(!ids(&reply).iter().any(|id| id.contains("owned")));
    entries(&reply, &["npm|pkgs/evil/package.json|skipped|outside_root"]);
}

#[cfg(windows)]
fn make_dir_link(link: &Path, target: &Path) -> bool {
    Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn make_dir_link(link: &Path, target: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[test]
fn the_method_checks_its_params() {
    let project = Project::new();
    let missing = targets::discover(&serde_json::Map::new()).unwrap_err();
    assert_eq!(missing.code, "bad_params");
    let mut numeric = serde_json::Map::new();
    numeric.insert("root".into(), json!(7));
    assert_eq!(targets::discover(&numeric).unwrap_err().code, "bad_params");
    assert_eq!(discover_root("relative").unwrap_err().code, "bad_root");
    project.write("file.txt", "x");
    let file = project.dir.join("file.txt");
    assert_eq!(
        discover_root(&file.to_string_lossy()).unwrap_err().code,
        "bad_root"
    );
    let empty = project.discover();
    assert_eq!(
        empty,
        json!({ "targets": [], "sources": [], "truncated": false })
    );
}

#[test]
fn the_real_binary_answers_targets_discover() {
    let project = Project::fixture();
    let mut child = Command::new(env!("CARGO_BIN_EXE_jenny-toolchain"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the helper starts");
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    assert!(lines.next().unwrap().unwrap().contains("ready"));
    let mut send = |params: Value| -> Value {
        let frame = json!({ "v": 1, "id": 1, "method": "targets.discover", "params": params });
        writeln!(stdin, "{frame}").unwrap();
        stdin.flush().unwrap();
        serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap()
    };
    let reply = send(json!({ "root": project.root() }));
    assert_eq!(reply["ok"], json!(true), "{reply}");
    assert!(has(&reply["result"], "npm:package.json:build"));
    assert_eq!(send(json!({}))["error"]["code"], json!("bad_params"));
    drop(send);
    drop(stdin);
    assert!(child.wait().unwrap().success());
}

// ---- CMake File API (row 224 B2) ----

const NINJA_INDEX: &str = "build/.cmake/api/v1/reply/index-2026-01-01T00-00-00-0000.json";

fn api_id(index_file: &str, name: &str, kind: &str) -> String {
    // The id names the reply folder, not the index file: it must outlive a configure.
    let reply = index_file
        .rsplit_once('/')
        .map_or(index_file, |(folder, _)| folder);
    format!("cmake-file-api:{reply}:{name}:{kind}")
}

fn reply_dir(dir: &str) -> String {
    format!("{dir}/.cmake/api/v1/reply")
}

/// A target row `(name, type, first artifact path)` and a configuration with its rows.
type Row<'a> = (&'a str, &'a str, &'a str);
type Config<'a> = (&'a str, &'a [Row<'a>]);

/// Writes a reply tree: an index, one codemodel and one file per (configuration, target).
/// Each target row is `(name, type, first artifact path)`.
fn write_reply(
    project: &Project,
    dir: &str,
    index: &str,
    generator: (&str, bool),
    configs: &[Config],
) {
    let reply = reply_dir(dir);
    let model = format!("codemodel-v2-{index}.json");
    project.write(
        &format!("{reply}/index-{index}.json"),
        &json!({
            "cmake": { "generator": { "name": generator.0, "multiConfig": generator.1 } },
            "objects": [{ "kind": "codemodel", "version": { "major": 2, "minor": 6 }, "jsonFile": model }],
        })
        .to_string(),
    );
    let mut configurations = Vec::new();
    for (config, rows) in configs {
        let mut listed = Vec::new();
        for (name, kind, artifact) in *rows {
            let file = format!("target-{name}-{config}.json");
            let mut body = json!({ "name": name, "type": kind });
            if !artifact.is_empty() {
                body["artifacts"] = json!([{ "path": artifact }]);
            }
            project.write(&format!("{reply}/{file}"), &body.to_string());
            listed.push(json!({ "name": name, "jsonFile": file }));
        }
        configurations.push(json!({ "name": config, "targets": listed }));
    }
    project.write(
        &format!("{reply}/{model}"),
        &json!({ "kind": "codemodel", "configurations": configurations }).to_string(),
    );
}

fn api_targets(reply: &Value) -> Vec<&Value> {
    let all = reply["targets"].as_array().unwrap();
    all.iter()
        .filter(|t| t["source"] == json!("cmake-file-api"))
        .collect()
}

#[test]
fn a_single_config_reply_gives_build_targets_and_a_run_target_for_the_executable() {
    let project = Project::named("cmake-ninja");
    let reply = project.discover();
    let build_id = api_id(NINJA_INDEX, "build|app", "build");
    let build = target(&reply, &build_id);
    assert_eq!(build["kind"], json!("build"));
    assert_eq!(build["label"], json!("app"));
    assert_eq!(build["cwd"], json!("."));
    assert_eq!(build["file"], json!("build/.cmake/api/v1/reply"));
    assert_eq!(build["problemMatcher"], json!("gcc"));
    assert_eq!(
        argv(build),
        ["cmake", "--build", "build", "--target", "app"]
    );
    let run = target(&reply, &api_id(NINJA_INDEX, "build|app", "run"));
    assert_eq!(run["kind"], json!("run"));
    assert_eq!(argv(run), ["build/bin/app"]);
    assert_eq!(run["dependsOn"], json!([build_id]));
    assert_eq!(run["cwd"], json!("."));
    // A library and a utility are built but not run; an interface library is left out.
    for name in ["build|core", "build|docs"] {
        assert!(has(&reply, &api_id(NINJA_INDEX, name, "build")), "{name}");
        assert!(!has(&reply, &api_id(NINJA_INDEX, name, "run")), "{name}");
    }
    assert!(!ids(&reply).iter().any(|id| id.contains("headers")));
    assert_eq!(api_targets(&reply).len(), 4);
    assert!(entry(&reply, "cmake-file-api", NINJA_INDEX, "ok", None));
}

#[test]
fn a_multi_config_reply_adds_the_config_and_uses_the_msbuild_matcher() {
    let project = Project::named("cmake-vs");
    let reply = project.discover();
    let index = "vsbuild/vs/.cmake/api/v1/reply/index-2026-01-01T00-00-00-0000.json";
    for config in ["Debug", "Release"] {
        let name = format!("vsbuild/vs|app|{config}");
        let build = target(&reply, &api_id(index, &name, "build"));
        assert_eq!(
            argv(build),
            [
                "cmake",
                "--build",
                "vsbuild/vs",
                "--target",
                "app",
                "--config",
                config
            ]
        );
        assert_eq!(build["label"], json!(format!("app ({config})")));
        assert_eq!(build["problemMatcher"], json!("msCompile"));
        let run = target(&reply, &api_id(index, &name, "run"));
        assert_eq!(argv(run), [format!("vsbuild/vs/bin/{config}/app.exe")]);
        assert_eq!(run["dependsOn"], json!([api_id(index, &name, "build")]));
    }
    // ALL_BUILD and ZERO_CHECK are generator-provided and silently left out.
    assert_eq!(api_targets(&reply).len(), 4);
    let configure = target(&reply, "cmake-presets:CMakePresets.json:vs:configure");
    assert_eq!(configure["cmakeBuildDir"], json!("vsbuild/vs"));
}

#[test]
fn the_greatest_index_file_wins() {
    let project = Project::named("cmake-ninja");
    let reply_path = reply_dir("build");
    project.write(
        &format!("{reply_path}/index-2026-02-01T00-00-00-0000.json"),
        r#"{ "objects": [ { "kind": "codemodel", "version": { "major": 2 }, "jsonFile": "codemodel-v2-new.json" } ] }"#,
    );
    project.write(
        &format!("{reply_path}/codemodel-v2-new.json"),
        r#"{ "configurations": [ { "name": "Debug", "targets": [ { "name": "app", "jsonFile": "target-app-Debug-aaaa.json" } ] } ] }"#,
    );
    let reply = project.discover();
    let newer = format!("{reply_path}/index-2026-02-01T00-00-00-0000.json");
    let found = api_targets(&reply);
    assert_eq!(found.len(), 2, "{:?}", ids(&reply));
    // The newer index is the one read, and the ids are the ones the older reply gave.
    assert!(entry(&reply, "cmake-file-api", &newer, "ok", None));
    assert!(found.iter().all(|t| t["file"] == json!(reply_path)));
    assert!(ids(&reply).contains(&api_id(&newer, "build|app", "build")));
    assert_eq!(
        api_id(&newer, "build|app", "build"),
        api_id(NINJA_INDEX, "build|app", "build")
    );
}

#[test]
fn a_file_name_with_a_path_separator_is_refused() {
    let project = Project::named("cmake-ninja");
    let reply_path = reply_dir("build");
    // The codemodel name climbs out of the reply folder.
    project.write(
        &format!("{reply_path}/index-2026-03-01T00-00-00-0000.json"),
        r#"{ "objects": [ { "kind": "codemodel", "version": { "major": 2 }, "jsonFile": "../../../../../outside.json" } ] }"#,
    );
    let reply = project.discover();
    assert!(api_targets(&reply).is_empty());
    let newer = format!("{reply_path}/index-2026-03-01T00-00-00-0000.json");
    entries(
        &reply,
        &[&format!("cmake-file-api|{newer}|skipped|bad_file_name")],
    );
    // A target file name with a separator skips that target only.
    let project = Project::new();
    write_reply(
        &project,
        "build",
        "x",
        ("Ninja", false),
        &[("Debug", &[("good", "STATIC_LIBRARY", "")])],
    );
    let model = format!("{}/codemodel-v2-x.json", reply_dir("build"));
    project.write(
        &model,
        r#"{ "configurations": [ { "name": "Debug", "targets": [
            { "name": "evil", "jsonFile": "sub/target.json" },
            { "name": "evil2", "jsonFile": "..\\target.json" },
            { "name": "good", "jsonFile": "target-good-Debug.json" } ] } ] }"#,
    );
    let reply = project.discover();
    assert_eq!(api_targets(&reply).len(), 1);
    assert!(skipped_name(&reply, "bad_file_name", "evil"));
    assert!(skipped_name(&reply, "bad_file_name", "evil2"));
}

#[test]
fn an_artifact_outside_the_build_folder_gives_no_run_target() {
    let project = Project::new();
    write_reply(
        &project,
        "build",
        "x",
        ("Ninja", false),
        &[(
            "Debug",
            &[
                ("abs", "EXECUTABLE", "/usr/bin/app"),
                ("drive", "EXECUTABLE", "C:/tools/app.exe"),
                ("up", "EXECUTABLE", "../app"),
                ("fine", "EXECUTABLE", "sub\\fine.exe"),
            ],
        )],
    );
    let reply = project.discover();
    let index = "build/.cmake/api/v1/reply/index-x.json";
    for name in ["abs", "drive", "up", "fine"] {
        assert!(has(
            &reply,
            &api_id(index, &format!("build|{name}"), "build")
        ));
    }
    for name in ["abs", "drive", "up"] {
        assert!(!has(
            &reply,
            &api_id(index, &format!("build|{name}"), "run")
        ));
        assert!(
            skipped_name(&reply, "artifact_outside_build", name),
            "{name}"
        );
    }
    let run = target(&reply, &api_id(index, "build|fine", "run"));
    assert_eq!(argv(run), ["build/sub/fine.exe"]);
}

#[test]
fn no_reply_folder_records_nothing_and_the_presets_still_answer() {
    let project = Project::fixture();
    let reply = project.discover();
    assert!(reply["sources"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["source"] != json!("cmake-file-api")));
    assert!(has(&reply, "cmake-presets:CMakePresets.json:dev:configure"));
    // An empty reply folder is the same: not configured yet.
    project.write("build/.cmake/api/v1/reply/readme.txt", "x");
    let reply = project.discover();
    assert!(reply["sources"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["source"] != json!("cmake-file-api")));
}

#[test]
fn a_reply_that_is_too_large_to_read_in_full_is_cut_at_the_file_limit() {
    let project = Project::new();
    let rows: Vec<(String, &str, &str)> = (0..250)
        .map(|n| (format!("t{n}"), "STATIC_LIBRARY", ""))
        .collect();
    let rows: Vec<(&str, &str, &str)> = rows.iter().map(|r| (r.0.as_str(), r.1, r.2)).collect();
    write_reply(
        &project,
        "build",
        "x",
        ("Ninja", false),
        &[("Debug", &rows)],
    );
    let reply = project.discover();
    let found = api_targets(&reply).len();
    assert!(found > 150 && found <= targets::MAX_FILES, "{found}");
    let limits = reply["sources"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["source"] == json!("cmake-file-api") && e["status"] == json!("skipped"))
        .count();
    assert_eq!(limits, 1);
}

#[test]
fn a_build_folder_that_is_a_link_out_of_the_root_is_not_read() {
    let project = Project::new();
    let outside = Project::named("cmake-ninja");
    if !make_dir_link(&project.dir.join("build"), &outside.dir.join("build")) {
        println!("skipped: this platform cannot create a symlink or junction here");
        return;
    }
    let reply = project.discover();
    assert!(api_targets(&reply).is_empty());
    entries(
        &reply,
        &["cmake-file-api|build/.cmake/api/v1/reply|skipped|outside_root"],
    );
}

#[test]
fn a_configure_preset_carries_its_build_folder_when_it_is_known() {
    let project = Project::new();
    let root_name = project
        .dir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    project.write(
        "CMakePresets.json",
        &json!({ "version": 6, "configurePresets": [
            { "name": "own", "binaryDir": "${sourceDir}/build/own" },
            { "name": "base", "hidden": true, "binaryDir": "${sourceDir}/out/${presetName}" },
            { "name": "child", "inherits": "base" },
            { "name": "second", "inherits": ["missing", "base"] },
            { "name": "wins", "inherits": "base", "binaryDir": "${sourceDir}/mine" },
            { "name": "named", "binaryDir": "${sourceDir}/${sourceDirName}-b" },
            { "name": "money", "binaryDir": "${sourceDir}/c${dollar}d" },
            { "name": "plain", "binaryDir": "build/plain/" },
            { "name": "env", "binaryDir": "$env{HOME}/b" },
            { "name": "vendor", "binaryDir": "$vendor{x}/b" },
            { "name": "unknown", "binaryDir": "${sourceDir}/${generator}" },
            { "name": "up", "binaryDir": "${sourceDir}/../b" },
            { "name": "absolute", "binaryDir": "/tmp/b" },
            { "name": "drive", "binaryDir": "C:/b" },
            { "name": "root", "binaryDir": "${sourceDir}" },
            { "name": "cycle1", "inherits": "cycle2" },
            { "name": "cycle2", "inherits": "cycle1" },
            { "name": "none" },
        ] })
        .to_string(),
    );
    project.write(
        "CMakeUserPresets.json",
        r#"{ "version": 6, "configurePresets": [ { "name": "mine", "inherits": "base" } ] }"#,
    );
    let reply = project.discover();
    let dir_of = |file: &str, name: &str| {
        let id = format!("cmake-presets:{file}:{name}:configure");
        target(&reply, &id).get("cmakeBuildDir").cloned()
    };
    let known = [
        ("own", "build/own".to_owned()),
        ("child", "out/child".to_owned()),
        ("second", "out/second".to_owned()),
        ("wins", "mine".to_owned()),
        ("named", format!("{root_name}-b")),
        ("money", "c$d".to_owned()),
        ("plain", "build/plain".to_owned()),
    ];
    for (name, dir) in known {
        assert_eq!(
            dir_of("CMakePresets.json", name),
            Some(json!(dir)),
            "{name}"
        );
    }
    assert_eq!(
        dir_of("CMakeUserPresets.json", "mine"),
        Some(json!("out/mine"))
    );
    for name in [
        "env", "vendor", "unknown", "up", "absolute", "drive", "root", "cycle1", "cycle2", "none",
    ] {
        assert_eq!(dir_of("CMakePresets.json", name), None, "{name}");
    }
    // Ids, argv and the build and test presets do not change.
    let own = target(&reply, "cmake-presets:CMakePresets.json:own:configure");
    assert_eq!(argv(own), ["cmake", "--preset", "own"]);
    assert!(!reply["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["status"] != json!("ok")));
}
