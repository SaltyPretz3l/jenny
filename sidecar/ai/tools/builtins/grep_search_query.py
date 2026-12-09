"""Query shaping and grouped rendering for ``grep_search`` (row 108).

The ``definitions`` search, the file tiers, and the one-path-line-per-file form.
Nothing here reads a file or runs the model's pattern: the definition pattern is
compiled here and matched in the regex worker like any other.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH
from sidecar.ai.tools.builtins.grep_search_file import FileSearchResult
from sidecar.ai.tools.builtins.regex_safety import compile_safe_pattern

# Words that may come before a definition keyword or a typed member.
_MODIFIERS = (
    "export|default|declare|abstract|async|pub|public|private|protected|internal|static|"
    "final|open|data|sealed|override|inline|unsafe|extern|virtual|readonly|get|set"
)
_KEYWORDS = (
    r"def|class|function\*?|interface|enum|type|namespace|struct|trait|impl|mod|module|"
    r"fn|fun|func|object|record|const|let|var|val|static|macro_rules!|#define"
)
_INDENT = r"[ \t]*"
_GAP = r"[ \t]+"
_MODIFIER_RUN = rf"(?:(?:{_MODIFIERS})(?:\([\w:]*\))?{_GAP})"


# A name pattern is wrapped four times between runs of optional whitespace and
# modifiers, so it must not be able to match whitespace or nothing: that would
# backtrack polynomially on a long indented line in an untrusted file. Groups
# are plain (no ``(?``), so there are no flags, lookarounds or backreferences.
_NAME_PATTERN_RE = re.compile(
    r"(?:[A-Za-z0-9_$|+*]|\\[wd]|\[[A-Za-z0-9_$-]+\]|\((?!\?)|\)|\?)+"
)


# What a model tends to wrap a name in when it asks for a definition.
_LEADING_KEYWORDS_RE = re.compile(
    rf"\^?(?:(?:{_MODIFIERS}|{_KEYWORDS})(?:[ \t]+|\\s[+*]?))*"
)
_TRAILING_PUNCTUATION_RE = re.compile(r"(?:\\?\(|:|\\b|[ \t])*$")


def is_definition_name(name_pattern: str) -> bool:
    """True when ``name_pattern`` is built only from name characters and simple wildcards."""
    return _NAME_PATTERN_RE.fullmatch(name_pattern) is not None


def definition_name(pattern: str) -> str | None:
    """The name a ``definitions`` search asks for, or None when the pattern is not one.

    ``class Runner`` and ``def run_turn\\(`` are read as their names. The result
    never matches whitespace or nothing (see ``_NAME_PATTERN_RE``).
    """
    name = _LEADING_KEYWORDS_RE.sub("", pattern.strip(), count=1)
    name = _TRAILING_PUNCTUATION_RE.sub("", name, count=1)
    if not is_definition_name(name):
        return None
    try:
        matches_nothing = re.fullmatch(name, "") is not None
    except re.error:
        return None
    return None if matches_nothing else name


def definition_pattern(name_pattern: str) -> str:
    """A line pattern for "this line defines a name matching ``name_pattern``".

    Four shapes, each anchored at the start of the line:

    - a definition keyword, then the name (``def run``, ``export class Run``,
      ``pub fn run``, a Go method ``func (r *T) Run``);
    - an unindented assignment (``RUN = 1``, ``RUN: int = 1``);
    - an indented member (``run() {``, ``static run = (``, ``run: function``);
    - modifiers, a type, then the name and an opening parenthesis
      (``public void Run(``).

    The caller validates ``name_pattern`` first; it is wrapped in a group so an
    alternation stays inside the name.
    """
    name = rf"(?:{name_pattern})"
    keyword = (
        rf"^{_INDENT}{_MODIFIER_RUN}*(?:{_KEYWORDS}){_GAP}"
        rf"(?:\([^)]*\){_INDENT})?{name}\b"
    )
    assignment = rf"^{name}{_INDENT}(?::[^=]*)?=(?!=)"
    member = (
        rf"^{_GAP}{_MODIFIER_RUN}*{name}{_INDENT}"
        rf"(?:[:=]{_INDENT}(?:async{_GAP})?(?:function\b|\()|\([^)]*\){_INDENT}(?::[^{{;]*)?\{{)"
    )
    typed = rf"^{_INDENT}{_MODIFIER_RUN}+[\w<>\[\],.?]+{_GAP}{name}{_INDENT}\("
    return f"{keyword}|{assignment}|{member}|{typed}"


# Lower tiers are searched first, so tests and generated files only take what
# output budget the source files left.
TIER_SOURCE = 0
TIER_TEST = 1
TIER_GENERATED = 2

_TEST_DIRECTORIES = frozenset(
    {"test", "tests", "__tests__", "spec", "specs", "testing", "fixtures", "e2e", "__mocks__"}
)
_GENERATED_DIRECTORIES = frozenset(
    {
        "dist", "build", "out", "vendor", "third_party", "generated", "__generated__",
        "snapshots", "__snapshots__",
    }
)
_GENERATED_NAMES = frozenset(
    {"package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"}
)
_GENERATED_SUFFIXES = (".min.js", ".min.css", ".map", ".lock", ".snap")
_TEST_NAME_RE = re.compile(r"^(?:test_|conftest\.)|[._-](?:test|spec)\.[^.]+$|_test\.[^.]+$")


def candidate_tier(relative_path: str) -> int:
    """The tier of a file from its path below the search root (``/`` separated).

    Only the path below the search root counts, so a search inside ``tests/``
    is not all one tier because of where it started.
    """
    *directories, name = relative_path.lower().split("/")
    if (
        name in _GENERATED_NAMES
        or name.endswith(_GENERATED_SUFFIXES)
        or not _GENERATED_DIRECTORIES.isdisjoint(directories)
    ):
        return TIER_GENERATED
    if not _TEST_DIRECTORIES.isdisjoint(directories) or _TEST_NAME_RE.search(name):
        return TIER_TEST
    return TIER_SOURCE


@dataclass(frozen=True)
class Query:
    compiled: re.Pattern[str]
    shown_pattern: str  # the pattern as the model wrote it, for the result text
    definitions: bool = False
    prefilter_pattern: str = ""
    # ``definitions`` was asked for but the pattern is not a name: a plain search ran.
    definitions_ignored: bool = False


def compile_query(arguments: dict[str, object]) -> Query:
    ignore_case = arguments.get("ignore_case")
    compiled = compile_safe_pattern(
        arguments.get("pattern"),
        ignore_case=isinstance(ignore_case, bool) and ignore_case,
        error_code=CMP_TOOL_INVALID_PATH,
    )
    if arguments.get("definitions") is not True:
        return Query(compiled, compiled.pattern)
    # The pattern was validated above; the wrapper around its name is ours. A file
    # that does not hold the name cannot define it, so the name is the prefilter.
    # A pattern that is not a name is searched as written, with a note: a refusal
    # would cost the model a step for nothing.
    name = definition_name(compiled.pattern)
    if name is None:
        return Query(compiled, compiled.pattern, definitions_ignored=True)
    wrapped = re.compile(definition_pattern(name), compiled.flags)
    return Query(wrapped, compiled.pattern, True, name)


def grouped_file_lines(display_path: str, result: FileSearchResult) -> list[str]:
    """One file's rendered lines as a path line, its matches, then a blank line.

    The worker renders ``path:12:text``; here the path moves to its own line, as
    ripgrep prints with a heading. A file's context blocks are separated by ``--``
    so a blank line only ever ends a file.
    """
    prefix = f"{display_path}:"
    body = [line[len(prefix):] if line.startswith(prefix) else line for line in result.lines]
    while body and not body[-1]:
        body.pop()
    if not body:
        return []
    shown, total = result.returned_match_count, result.total_match_count
    heading = display_path if shown >= total else f"{display_path} ({shown} of {total} matches)"
    return [heading, *(line or "--" for line in body), ""]


MAX_UNSHOWN_FILES_LISTED = 10


def unshown_files_kept() -> int:
    """How many cut files a search keeps while it runs, before naming the top few."""
    return 4 * MAX_UNSHOWN_FILES_LISTED


def most_matches(files: list[tuple[str, int]]) -> list[tuple[str, int]]:
    """The files to name, most matches first; ties keep scan order."""
    return sorted(files, key=lambda entry: -entry[1])[:MAX_UNSHOWN_FILES_LISTED]
