//! Row 224 Track B: recipes from a `justfile` at the root. Only the recipe header lines
//! are read; settings, assignments, aliases, imports, private recipes and recipes that
//! need an argument are not offered as targets.

use super::{Kind, Read, Run, Scan, Target};

const SOURCE: &str = "just";
const FILES: [&str; 3] = ["justfile", "Justfile", ".justfile"];

pub(super) fn discover(scan: &mut Scan) {
    for file in FILES {
        let Read::Text(text) = scan.read_text(SOURCE, file) else {
            continue;
        };
        scan.ok(SOURCE, file);
        let mut private = false;
        for line in text.lines() {
            if line.starts_with('[') {
                // `[private]` (or `[private, ...]`) applies to the recipe after it.
                private |= line.contains("private");
                continue;
            }
            let Some(recipe) = parse_recipe(line) else {
                if !line.trim().is_empty()
                    && !line.trim_start().starts_with('#')
                    && !line.starts_with([' ', '\t'])
                {
                    private = false;
                }
                continue;
            };
            let hidden = private || recipe.name.starts_with('_');
            private = false;
            if hidden {
                continue;
            }
            if recipe.needs_arguments {
                scan.skip(SOURCE, file, "needs_arguments", Some(&recipe.name));
                continue;
            }
            let argv = vec!["just".to_owned(), recipe.name.clone()];
            let kind = recipe_kind(&recipe.name);
            scan.add(Target::new(
                SOURCE,
                file,
                &recipe.name,
                kind,
                Run::Argv(argv),
                ".",
            ));
        }
        // Only the first justfile counts, as `just` itself picks one.
        return;
    }
}

struct Recipe {
    name: String,
    needs_arguments: bool,
}

/// A recipe header (`name:` or `name arg...:`) at column 0, or nothing for any other line.
fn parse_recipe(line: &str) -> Option<Recipe> {
    if line.starts_with([' ', '\t', '#']) || line.is_empty() {
        return None;
    }
    let body = line.strip_prefix('@').unwrap_or(line);
    let name_len = body
        .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(body.len());
    if name_len == 0 {
        return None;
    }
    let (name, rest) = body.split_at(name_len);
    // The first colon outside quotes ends the header; `:=` makes it an assignment.
    let mut quote: Option<char> = None;
    let mut colon = None;
    for (at, c) in rest.char_indices() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"' | '`') => quote = Some(c),
            (None, ':') => {
                colon = Some(at);
                break;
            }
            _ => {}
        }
    }
    let colon = colon?;
    if rest[colon..].starts_with(":=") {
        return None;
    }
    let params = &rest[..colon];
    if !params.is_empty() && !params.starts_with([' ', '\t']) {
        return None;
    }
    Some(Recipe {
        name: name.to_owned(),
        needs_arguments: required_parameters(params),
    })
}

/// Whether any parameter lacks a default and is not a `*` (zero or more) parameter.
fn required_parameters(params: &str) -> bool {
    let mut quote: Option<char> = None;
    let mut word = String::new();
    let mut words: Vec<String> = Vec::new();
    for c in params.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => {
                quote = None;
                word.push(c);
            }
            (Some(_), _) => word.push(c),
            (None, '\'' | '"' | '`') => {
                quote = Some(c);
                word.push(c);
            }
            (None, c) if c.is_whitespace() => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                }
            }
            _ => word.push(c),
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
        .iter()
        .any(|word| !word.contains('=') && !word.starts_with('*'))
}

fn recipe_kind(name: &str) -> Kind {
    let family = |stem: &str| {
        name == stem
            || name
                .strip_prefix(stem)
                .is_some_and(|rest| rest.starts_with('-'))
    };
    if family("test") {
        Kind::Test
    } else if family("build") {
        Kind::Build
    } else {
        Kind::Run
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(line: &str) -> Option<(String, bool)> {
        parse_recipe(line).map(|recipe| (recipe.name, recipe.needs_arguments))
    }

    #[test]
    fn recipe_headers_and_other_lines() {
        assert_eq!(header("build:"), Some(("build".into(), false)));
        assert_eq!(header("@quiet: dep"), Some(("quiet".into(), false)));
        assert_eq!(header("t arg='a b:c' *rest:"), Some(("t".into(), false)));
        assert_eq!(header("t arg:"), Some(("t".into(), true)));
        assert_eq!(header("t +many:"), Some(("t".into(), true)));
        assert_eq!(header("x := 'y'"), None);
        assert_eq!(header("set shell := ['sh']"), None);
        assert_eq!(header("alias a := b"), None);
        assert_eq!(header("import 'x.just'"), None);
        assert_eq!(header("    indented:"), None);
        assert_eq!(header("# note: here"), None);
        assert_eq!(header("name=1: x"), None);
    }

    #[test]
    fn recipe_names_map_to_kinds() {
        assert_eq!(recipe_kind("test-unit"), Kind::Test);
        assert_eq!(recipe_kind("build"), Kind::Build);
        assert_eq!(recipe_kind("builder"), Kind::Run);
    }
}
