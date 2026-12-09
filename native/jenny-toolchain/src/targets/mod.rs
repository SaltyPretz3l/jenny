//! Row 224 Track B: `targets.discover { root }`, the read-only discovery of build, run
//! and test targets from a project's own files. Discovery opens and reads files only: it
//! never starts a process, never writes and keeps nothing between requests.
//!
//! Every provider walks its files through [`Scan`], which owns the bounds (file size and
//! count, target and source counts, the reply size) and the containment of every path
//! (a link or junction out of the root is never followed). A provider adds targets and
//! source entries to the scan; a malformed file becomes one `error` entry and the other
//! providers still answer. Project files are untrusted: strings are bounded and checked
//! as targets are added, and no error carries a file's content.

mod cargo;
mod cmake;
mod cmake_file_api;
pub mod cmake_query;
mod just;
mod members;
mod npm;
mod pyproject;
mod vscode;
mod vscode_launch;
mod vscode_tasks;

use std::cell::Cell;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;

use serde_json::{json, Map, Value};

use crate::dispatch::string_param;
use crate::jsonc;
use crate::paths::{self, Spot};
use crate::protocol::{Failure, MAX_FRAME_BYTES};

/// The largest project file discovery reads; a larger one is an `error` entry.
pub const MAX_FILE_BYTES: u64 = 512 * 1024;
/// Files opened in one discovery.
pub const MAX_FILES: usize = 200;
/// Workspace packages per ecosystem (npm, cargo).
pub const MAX_PACKAGES: usize = 64;
/// Folder levels below the root a workspace member may sit at.
pub const MAX_DEPTH: usize = 3;
/// Targets in one reply; the rest are dropped and `truncated` is true.
pub const MAX_TARGETS: usize = 500;
/// The longest label or name, in bytes.
pub const MAX_NAME_BYTES: usize = 200;
/// Target files read from one CMake File API reply folder.
pub const MAX_CMAKE_TARGET_FILES: usize = 200;

/// The longest argument, environment value or working directory, in bytes.
const MAX_STRING_BYTES: usize = 4096;
/// The longest shell command, in bytes.
const MAX_COMMAND_BYTES: usize = 8192;
/// Arguments in one target.
const MAX_ARGV: usize = 128;
/// Environment entries and `dependsOn` labels in one target.
const MAX_LIST: usize = 64;
/// The longest root-relative file path, in bytes.
const MAX_PATH_BYTES: usize = 260;
/// Source entries in one reply.
const MAX_SOURCES: usize = 400;
/// Serialized source-entry bytes in one reply.
const MAX_SOURCE_BYTES: usize = 256 * 1024;
/// Path checks and folder listings in one discovery. Each one touches the disk, and the
/// helper answers one request at a time, so a project file cannot ask for more.
pub const MAX_PROBES: usize = 2000;
/// Folder entries read from one folder.
const MAX_DIR_ENTRIES: usize = 512;
/// Serialized target bytes in one reply. With the source entries this keeps the reply
/// under the 1 MiB frame cap, over which the protocol would refuse it.
const MAX_TARGET_BYTES: usize = 640 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Build,
    Run,
    Test,
    Configure,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Build => "build",
            Kind::Run => "run",
            Kind::Test => "test",
            Kind::Configure => "configure",
        }
    }
}

/// What a target runs: a program and arguments with no shell, or shell text.
pub(crate) enum Run {
    Argv(Vec<String>),
    Command(String),
}

/// One discovered target, before it is checked and serialized.
pub(crate) struct Target {
    pub source: &'static str,
    /// The root-relative file it came from.
    pub file: String,
    /// The name that makes its id unique within the file.
    pub name: String,
    /// Whether the id ends with the kind (presets and cargo reuse one name per kind).
    pub kind_in_id: bool,
    pub label: String,
    pub kind: Kind,
    pub run: Run,
    pub cwd: String,
    pub problem_matcher: Option<&'static str>,
    pub env: BTreeMap<String, String>,
    pub depends_on: Vec<String>,
    pub group: Option<String>,
    pub debug: Option<(String, String)>,
    /// The root-relative build folder a CMake configure preset names, when it is known.
    pub cmake_build_dir: Option<String>,
}

impl Target {
    pub fn new(
        source: &'static str,
        file: &str,
        name: &str,
        kind: Kind,
        run: Run,
        cwd: &str,
    ) -> Self {
        Self {
            source,
            file: file.to_owned(),
            name: name.to_owned(),
            kind_in_id: false,
            label: name.to_owned(),
            kind,
            run,
            cwd: cwd.to_owned(),
            problem_matcher: None,
            env: BTreeMap::new(),
            depends_on: Vec::new(),
            group: None,
            debug: None,
            cmake_build_dir: None,
        }
    }

    fn id(&self) -> String {
        let base = format!("{}:{}:{}", self.source, self.file, self.name);
        if self.kind_in_id {
            format!("{base}:{}", self.kind.as_str())
        } else {
            base
        }
    }

    /// The reason this target must not be offered, if any.
    fn refusal(&self) -> Option<&'static str> {
        // The client refuses an empty name, so an empty one is skipped here with a reason
        // instead of being dropped there without one.
        if self.name.is_empty() || self.depends_on.iter().any(String::is_empty) {
            return Some("unsupported_form");
        }
        let long_name = self.name.len() > MAX_NAME_BYTES || self.label.len() > MAX_NAME_BYTES;
        if long_name || self.file.len() > MAX_PATH_BYTES || self.cwd.len() > MAX_PATH_BYTES {
            return Some("name_too_long");
        }
        let (argv_ok, command_ok) = match &self.run {
            Run::Argv(argv) => (
                !argv.is_empty()
                    && argv.len() <= MAX_ARGV
                    && argv.iter().all(|arg| arg.len() <= MAX_STRING_BYTES),
                true,
            ),
            Run::Command(command) => (true, command.len() <= MAX_COMMAND_BYTES),
        };
        let env_ok = self.env.len() <= MAX_LIST
            && self
                .env
                .iter()
                .all(|(_, value)| value.len() <= MAX_STRING_BYTES);
        let depends_ok = self.depends_on.len() <= MAX_LIST
            && self
                .depends_on
                .iter()
                .all(|item| item.len() <= MAX_NAME_BYTES);
        if !(argv_ok && command_ok && env_ok && depends_ok) {
            return Some("value_too_long");
        }
        let mut strings: Vec<&str> = vec![&self.name, &self.label, &self.file, &self.cwd];
        match &self.run {
            Run::Argv(argv) => strings.extend(argv.iter().map(String::as_str)),
            Run::Command(command) => strings.push(command),
        }
        for (key, value) in &self.env {
            strings.push(key);
            strings.push(value);
        }
        strings.extend(self.depends_on.iter().map(String::as_str));
        strings.extend(self.group.iter().map(String::as_str));
        strings.extend(self.cmake_build_dir.iter().map(String::as_str));
        if let Some((kind, request)) = &self.debug {
            strings.push(kind);
            strings.push(request);
        }
        if strings.iter().any(|item| has_control(item)) {
            return Some("control_character");
        }
        // A project name reaches a command line (`npm run <name>`), and on Windows the
        // runner may be a `.cmd` shim: only a plain name is offered.
        let unsafe_name = if self.source == cmake_file_api::SOURCE {
            !cmake_file_api::plain_id_name(&self.name)
        } else {
            !self.source.starts_with("vscode") && !plain_name(&self.name)
        };
        unsafe_name.then_some("unsafe_name")
    }

    fn to_json(&self, id: &str) -> Value {
        let mut map = Map::new();
        map.insert("id".into(), json!(id));
        map.insert("label".into(), json!(self.label));
        map.insert("kind".into(), json!(self.kind.as_str()));
        match &self.run {
            Run::Argv(argv) => map.insert("argv".into(), json!(argv)),
            Run::Command(command) => map.insert("command".into(), json!(command)),
        };
        map.insert("cwd".into(), json!(self.cwd));
        map.insert("source".into(), json!(self.source));
        map.insert("file".into(), json!(self.file));
        if let Some(matcher) = self.problem_matcher {
            map.insert("problemMatcher".into(), json!(matcher));
        }
        if !self.env.is_empty() {
            map.insert("env".into(), json!(self.env));
        }
        if !self.depends_on.is_empty() {
            map.insert("dependsOn".into(), json!(self.depends_on));
        }
        if let Some(group) = &self.group {
            map.insert("group".into(), json!(group));
        }
        if let Some((kind, request)) = &self.debug {
            map.insert("debug".into(), json!({ "type": kind, "request": request }));
        }
        if let Some(dir) = &self.cmake_build_dir {
            map.insert("cmakeBuildDir".into(), json!(dir));
        }
        Value::Object(map)
    }
}

/// Whether a name from a project file may be handed to a runner as one argument: letters,
/// digits and `_ . : @ + / -` only, and no part that starts like an option.
pub(crate) fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "_.:@+/-".contains(c))
        && !name.split('/').any(|part| part.starts_with('-'))
}

pub(crate) fn has_control(text: &str) -> bool {
    text.chars().any(char::is_control)
}

/// The result of reading one project file.
pub(crate) enum Read {
    /// Nothing is there (no source entry is made).
    Missing,
    /// It could not be used; the entry that says why is already recorded.
    Failed,
    Text(String),
}

/// One discovery: the root, the counters and what the providers found.
pub(crate) struct Scan {
    root: String,
    pub root_real: PathBuf,
    files_read: usize,
    ids: HashSet<String>,
    targets: Vec<Value>,
    target_bytes: usize,
    sources: Vec<Value>,
    source_bytes: usize,
    probes: Cell<usize>,
    truncated: bool,
}

impl Scan {
    fn new(root: &str) -> Result<Self, Failure> {
        let path = std::path::Path::new(root);
        if root.is_empty() || !path.is_absolute() {
            return Err(Failure::new(
                "bad_root",
                "The root is not an absolute path.",
            ));
        }
        let root_real = fs::canonicalize(path)
            .map_err(|_| Failure::new("bad_root", "The root cannot be read."))?;
        if !root_real.is_dir() {
            return Err(Failure::new("bad_root", "The root is not a folder."));
        }
        Ok(Self {
            root: root.to_owned(),
            root_real,
            files_read: 0,
            ids: HashSet::new(),
            targets: Vec::new(),
            target_bytes: 0,
            sources: Vec::new(),
            source_bytes: 0,
            probes: Cell::new(0),
            truncated: false,
        })
    }

    /// The root as it was handed in and as its real path, both with `/` separators, for
    /// reading an absolute working directory back as a root-relative one.
    pub fn root_forms(&self) -> [String; 2] {
        let plain = |text: &str| {
            let text = text.replace('\\', "/");
            let text = text.strip_prefix("//?/").unwrap_or(&text).to_owned();
            text.trim_end_matches('/').to_owned()
        };
        [plain(&self.root), plain(&self.root_real.to_string_lossy())]
    }

    /// Counts one disk probe; false once the discovery has used its share.
    fn probe(&self) -> bool {
        self.probes.set(self.probes.get().saturating_add(1));
        !self.spent()
    }

    /// Whether the probe budget is used up. From then on `spot` answers `Missing` and
    /// `list` nothing, so a caller that must know a path is inside the root checks this.
    pub fn spent(&self) -> bool {
        self.probes.get() >= MAX_PROBES
    }

    /// How many more files this discovery may open.
    pub fn files_left(&self) -> usize {
        MAX_FILES.saturating_sub(self.files_read)
    }

    /// Whether the reply already holds every target it may.
    pub fn full(&self) -> bool {
        self.targets.len() >= MAX_TARGETS
    }

    pub fn spot(&self, relative: &str) -> Spot {
        if !self.probe() {
            return Spot::Missing;
        }
        paths::classify(&self.root_real, relative)
    }

    /// The names in a folder that [`Scan::spot`] reported as one.
    pub fn list(&self, relative: &str) -> Vec<String> {
        if !self.probe() {
            return Vec::new();
        }
        paths::list_names(&self.root_real, relative, MAX_DIR_ENTRIES)
    }

    fn entry(
        &mut self,
        source: &str,
        file: &str,
        status: &str,
        reason: Option<&str>,
        name: Option<&str>,
    ) {
        if self.sources.len() >= MAX_SOURCES {
            self.truncated = true;
            return;
        }
        let mut map = Map::new();
        map.insert("source".into(), json!(source));
        map.insert("file".into(), json!(file));
        map.insert("status".into(), json!(status));
        if let Some(reason) = reason {
            map.insert("reason".into(), json!(reason));
        }
        // A name from a project file is shown only when it is short and plain.
        if let Some(name) = name.filter(|n| n.len() <= MAX_NAME_BYTES && !has_control(n)) {
            map.insert("name".into(), json!(name));
        }
        let value = Value::Object(map);
        let size = value.to_string().len() + 1;
        if self.source_bytes + size > MAX_SOURCE_BYTES {
            self.truncated = true;
            return;
        }
        self.source_bytes += size;
        self.sources.push(value);
    }

    pub fn ok(&mut self, source: &str, file: &str) {
        self.entry(source, file, "ok", None, None);
    }

    pub fn error(&mut self, source: &str, file: &str, reason: &str) {
        self.entry(source, file, "error", Some(reason), None);
    }

    pub fn skip(&mut self, source: &str, file: &str, reason: &str, name: Option<&str>) {
        let file = if file.len() > MAX_PATH_BYTES {
            ""
        } else {
            file
        };
        self.entry(source, file, "skipped", Some(reason), name);
    }

    /// Reads one project file as text, within the size, count and containment bounds.
    pub fn read_text(&mut self, source: &str, file: &str) -> Read {
        // Not a counted probe: file reads have their own limit below.
        match paths::classify(&self.root_real, file) {
            Spot::Missing | Spot::Dir => return Read::Missing,
            Spot::Outside => {
                self.skip(source, file, "outside_root", None);
                return Read::Failed;
            }
            Spot::File => {}
        }
        if file.len() > MAX_PATH_BYTES {
            self.skip(source, file, "name_too_long", None);
            return Read::Failed;
        }
        if self.files_read >= MAX_FILES {
            self.skip(source, file, "file_limit", None);
            return Read::Failed;
        }
        self.files_read += 1;
        let held =
            match paths::hold_contained(&self.root_real.to_string_lossy(), file, MAX_FILE_BYTES) {
                Ok(held) => held,
                Err(failure) if failure.code == "too_large" => {
                    self.error(source, file, "too_large");
                    return Read::Failed;
                }
                Err(failure) if failure.code == "outside_root" => {
                    self.skip(source, file, "outside_root", None);
                    return Read::Failed;
                }
                Err(_) => {
                    self.error(source, file, "unreadable");
                    return Read::Failed;
                }
            };
        match String::from_utf8(held.bytes) {
            Ok(text) => Read::Text(
                text.strip_prefix('\u{feff}')
                    .map(str::to_owned)
                    .unwrap_or(text),
            ),
            Err(_) => {
                self.error(source, file, "parse_error");
                Read::Failed
            }
        }
    }

    /// Reads a JSON-with-comments file; an unparseable one is a `parse_error` entry.
    pub fn read_json(&mut self, source: &str, file: &str) -> Option<Value> {
        let Read::Text(text) = self.read_text(source, file) else {
            return None;
        };
        match jsonc::parse(&text) {
            Ok(value) => Some(value),
            Err(_) => {
                self.error(source, file, "parse_error");
                None
            }
        }
    }

    /// Adds a target: checked, kept once per id, and within the reply bounds. A refused
    /// target becomes a `skipped` source entry with its reason.
    pub fn add(&mut self, target: Target) {
        if self.full() {
            self.truncated = true;
            return;
        }
        if let Some(reason) = target.refusal() {
            self.skip(target.source, &target.file, reason, Some(&target.name));
            return;
        }
        let id = target.id();
        if self.ids.contains(&id) {
            self.skip(
                target.source,
                &target.file,
                "duplicate_id",
                Some(&target.name),
            );
            return;
        }
        let value = target.to_json(&id);
        let size = value.to_string().len() + 1;
        if self.target_bytes + size > MAX_TARGET_BYTES {
            self.truncated = true;
            return;
        }
        self.target_bytes += size;
        self.ids.insert(id);
        self.targets.push(value);
    }

    fn finish(self) -> Value {
        let truncated = self.truncated || self.spent();
        json!({ "targets": self.targets, "sources": self.sources, "truncated": truncated })
    }
}

/// `targets.discover { root }` -> `{ targets, sources, truncated }`.
pub fn discover(params: &Map<String, Value>) -> Result<Value, Failure> {
    discover_root(string_param(params, "root")?)
}

/// Discovery for one root path.
pub fn discover_root(root: &str) -> Result<Value, Failure> {
    let mut scan = Scan::new(root)?;
    npm::discover(&mut scan);
    pyproject::discover(&mut scan);
    just::discover(&mut scan);
    cargo::discover(&mut scan);
    let build_dirs = cmake::discover(&mut scan);
    cmake_file_api::discover(&mut scan, &build_dirs);
    vscode_tasks::discover(&mut scan);
    vscode_launch::discover(&mut scan);
    let reply = scan.finish();
    debug_assert!(reply.to_string().len() < MAX_FRAME_BYTES);
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_past_the_read_limit_is_skipped_with_its_reason() {
        let dir =
            std::env::temp_dir().join(format!("jenny-toolchain-limit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("package.json"), "{}").unwrap();
        let mut scan = Scan::new(&dir.to_string_lossy()).unwrap();
        scan.files_read = MAX_FILES;
        assert!(matches!(
            scan.read_text("npm", "package.json"),
            Read::Failed
        ));
        let reply = scan.finish();
        assert_eq!(reply["sources"][0]["reason"], json!("file_limit"));
        assert_eq!(reply["sources"][0]["status"], json!("skipped"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_duplicate_id_keeps_the_first() {
        let dir = std::env::temp_dir().join(format!("jenny-toolchain-dup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut scan = Scan::new(&dir.to_string_lossy()).unwrap();
        for label in ["first", "second"] {
            let mut target = Target::new(
                "just",
                "justfile",
                "t",
                Kind::Run,
                Run::Argv(vec!["just".into()]),
                ".",
            );
            target.label = label.into();
            scan.add(target);
        }
        let reply = scan.finish();
        assert_eq!(reply["targets"].as_array().unwrap().len(), 1);
        assert_eq!(reply["targets"][0]["label"], json!("first"));
        assert_eq!(reply["sources"][0]["reason"], json!("duplicate_id"));
        let _ = fs::remove_dir_all(dir);
    }
}
