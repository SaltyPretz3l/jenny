//! Row 224 Track B: cargo packages from the root `Cargo.toml` and the members of its
//! `[workspace]`: build and test per package, one run target per binary and per example.

use std::collections::BTreeSet;

use toml::{Table, Value};

use crate::paths::Spot;

use super::members;
use super::{plain_name, Kind, Read, Run, Scan, Target, MAX_PACKAGES};

const SOURCE: &str = "cargo";
const FILE: &str = "Cargo.toml";

pub(super) fn discover(scan: &mut Scan) {
    let Some(root) = read_manifest(scan, FILE) else {
        return;
    };
    add_package(scan, FILE, ".", &root);
    let patterns: Vec<String> = root
        .get("workspace")
        .and_then(Value::as_table)
        .and_then(|workspace| workspace.get("members"))
        .and_then(Value::as_array)
        .map(|members| {
            members
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    for dir in members::expand(scan, SOURCE, FILE, FILE, &patterns, MAX_PACKAGES) {
        let file = format!("{dir}/{FILE}");
        if let Some(manifest) = read_manifest(scan, &file) {
            add_package(scan, &file, &dir, &manifest);
        }
    }
}

fn read_manifest(scan: &mut Scan, file: &str) -> Option<Table> {
    let Read::Text(text) = scan.read_text(SOURCE, file) else {
        return None;
    };
    match text.parse::<Table>() {
        Ok(manifest) => {
            scan.ok(SOURCE, file);
            Some(manifest)
        }
        Err(_) => {
            scan.error(SOURCE, file, "parse_error");
            None
        }
    }
}

/// The package a manifest declares (a virtual workspace root declares none), as build,
/// test, binary and example targets.
fn add_package(scan: &mut Scan, file: &str, dir: &str, manifest: &Table) {
    let Some(package) = manifest.get("package").and_then(Value::as_table) else {
        return;
    };
    let Some(name) = package.get("name").and_then(Value::as_str) else {
        scan.skip(SOURCE, file, "unsupported_form", None);
        return;
    };
    // The package name is an argument of every command below (`cargo build -p <name>`).
    if !plain_name(name) || name.contains('/') {
        scan.skip(SOURCE, file, "unsafe_name", Some(name));
        return;
    }
    let prefix = if dir == "." {
        String::new()
    } else {
        format!("{dir}/")
    };
    let at = Place { file, dir };
    push(
        scan,
        &at,
        name,
        format!("build {name}"),
        Kind::Build,
        &["build", "-p", name],
    );
    push(
        scan,
        &at,
        name,
        format!("test {name}"),
        Kind::Test,
        &["test", "-p", name],
    );

    let mut bins: BTreeSet<String> = declared(manifest, "bin");
    if scan.spot(&format!("{prefix}src/main.rs")) == Spot::File {
        bins.insert(name.to_owned());
    }
    bins.extend(stems(scan, &format!("{prefix}src/bin")));
    for bin in &bins {
        let tail = ["run", "-p", name, "--bin", bin.as_str()];
        push(
            scan,
            &at,
            &format!("bin/{bin}"),
            format!("run {bin}"),
            Kind::Run,
            &tail,
        );
    }
    let mut examples: BTreeSet<String> = declared(manifest, "example");
    examples.extend(stems(scan, &format!("{prefix}examples")));
    for example in &examples {
        let tail = ["run", "-p", name, "--example", example.as_str()];
        let label = format!("run example {example}");
        push(
            scan,
            &at,
            &format!("example/{example}"),
            label,
            Kind::Run,
            &tail,
        );
    }
}

/// Where a package's manifest sits: its file and its folder, both root-relative.
struct Place<'a> {
    file: &'a str,
    dir: &'a str,
}

/// One `cargo <tail>` target for a package.
fn push(scan: &mut Scan, at: &Place, id: &str, label: String, kind: Kind, tail: &[&str]) {
    let mut argv = vec!["cargo".to_owned()];
    argv.extend(tail.iter().map(|part| (*part).to_owned()));
    let mut target = Target::new(SOURCE, at.file, id, kind, Run::Argv(argv), at.dir);
    target.label = label;
    target.kind_in_id = true;
    target.problem_matcher = Some("rustc");
    scan.add(target);
}

/// The `name` of each `[[bin]]` or `[[example]]` table.
fn declared(manifest: &Table, key: &str) -> BTreeSet<String> {
    manifest
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("name")?.as_str())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// The stems of the `.rs` files directly in a folder.
fn stems(scan: &Scan, dir: &str) -> Vec<String> {
    if scan.spot(dir) != Spot::Dir {
        return Vec::new();
    }
    scan.list(dir)
        .into_iter()
        .filter_map(|name| name.strip_suffix(".rs").map(str::to_owned))
        .filter(|stem| !stem.is_empty())
        .collect()
}
