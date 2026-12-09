//! Row 224 Track B: console scripts from `pyproject.toml`: `[project.scripts]`,
//! `[project.gui-scripts]`, Poetry scripts and PDM scripts.

use toml::{Table, Value};

use super::{Kind, Read, Run, Scan, Target};

const SOURCE: &str = "pyproject";
const FILE: &str = "pyproject.toml";

pub(super) fn discover(scan: &mut Scan) {
    let Read::Text(text) = scan.read_text(SOURCE, FILE) else {
        return;
    };
    let Ok(doc) = text.parse::<Table>() else {
        scan.error(SOURCE, FILE, "parse_error");
        return;
    };
    scan.ok(SOURCE, FILE);
    let project = table(&doc, &["project"]);
    // (table, id prefix, argv prefix)
    let scripts: [(Option<&Table>, &str, &[&str]); 4] = [
        (project.and_then(|p| table(p, &["scripts"])), "", &[]),
        (
            project.and_then(|p| table(p, &["gui-scripts"])),
            "gui/",
            &[],
        ),
        (
            table(&doc, &["tool", "poetry", "scripts"]),
            "poetry/",
            &["poetry", "run"],
        ),
        (
            table(&doc, &["tool", "pdm", "scripts"]),
            "pdm/",
            &["pdm", "run"],
        ),
    ];
    for (entries, prefix, runner) in scripts {
        let Some(entries) = entries else { continue };
        for (name, value) in entries {
            let id_name = format!("{prefix}{name}");
            // PDM allows a command as text or as `{ cmd = ... }`; its other forms (a
            // composite, a call, a shell line) are not run from here.
            if prefix == "pdm/" && !pdm_command(value) {
                scan.skip(SOURCE, FILE, "unsupported_form", Some(&id_name));
                continue;
            }
            // With no runner the name itself is the program: it must be a bare command
            // name, never a path to some other program.
            if runner.is_empty() && name.contains(['/', '\\', ':']) {
                scan.skip(SOURCE, FILE, "unsafe_name", Some(&id_name));
                continue;
            }
            let mut argv: Vec<String> = runner.iter().map(|part| (*part).to_owned()).collect();
            argv.push(name.clone());
            scan.add(Target::new(
                SOURCE,
                FILE,
                &id_name,
                Kind::Run,
                Run::Argv(argv),
                ".",
            ));
        }
    }
}

fn table<'a>(from: &'a Table, path: &[&str]) -> Option<&'a Table> {
    let (first, rest) = path.split_first()?;
    let next = from.get(*first)?.as_table()?;
    if rest.is_empty() {
        Some(next)
    } else {
        table(next, rest)
    }
}

fn pdm_command(value: &Value) -> bool {
    match value {
        Value::String(_) => true,
        Value::Table(table) => table
            .get("cmd")
            .is_some_and(|cmd| cmd.is_str() || cmd.is_array()),
        _ => false,
    }
}
