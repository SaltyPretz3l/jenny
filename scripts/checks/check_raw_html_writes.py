"""Fail on a new raw HTML write in the renderer.

A raw write is an ``.innerHTML =`` or ``.outerHTML =`` assignment (also ``+=`` and
the bracket form ``el['innerHTML'] =``), an ``innerHTML`` or ``outerHTML`` object
property (``Object.assign(el, { innerHTML })``), or an ``insertAdjacentHTML`` call,
a ``setHTMLUnsafe`` call, or ``Reflect.set(el, 'innerHTML', x)``, whose markup is not
a clear (an empty literal) or a static string literal. Code after a ``/* ... */``
comment, or after the ``*/`` that ends one, is still scanned, and an inline block
comment inside a write (``el.innerHTML /* note */ = x``) does not hide it. A
destructuring read (``const { innerHTML: html } = el``) and a ``${innerHTML}`` template
read are not writes. Such a write relies on its
author escaping by hand, and a script injected into the main window can reach every
preload API (row 263).

New code writes markup through the helpers in ``shared/string-utils.js``:
``clearHtml`` (or the native ``replaceChildren()``), ``setStaticHtml`` with a string
literal, and ``setSanitizedHtml`` (DOMPurify). A ``setStaticHtml`` call whose markup
is not a literal counts as raw.

The per-file counts in ``raw_html_write_baseline.json`` go down only: a file over its
count fails, a file under it fails until the baseline is lowered in the same change
(``--write-baseline`` lowers and never raises), and the total is the
``raw_html_write_budget`` ratchet in ``check_complexity_ratchets.py``.
"""
from __future__ import annotations

import argparse
import json
import re
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RENDERER_RELATIVE = Path("renderer")
BASELINE_RELATIVE_PATH = Path("scripts/checks/raw_html_write_baseline.json")
JS_SUFFIXES = {".js", ".mjs"}
_HTML_PROPERTY = r"(?:innerHTML|outerHTML)"
ASSIGN_RE = re.compile(
    rf"(?:\.{_HTML_PROPERTY}|\[\s*(['\"`]){_HTML_PROPERTY}\1\s*\])\s*\+?=(?!=)"
)
# An object key (`{ innerHTML: x }`, `'innerHTML': x`) or shorthand (`{ innerHTML }`).
PROPERTY_RE = re.compile(rf"(?:^|[{{,])\s*(['\"]?){_HTML_PROPERTY}\1\s*:")
SHORTHAND_RE = re.compile(rf"[{{,]\s*{_HTML_PROPERTY}\s*(?=[,}}])")
# A shorthand inside a destructuring pattern (`const { innerHTML } = el`,
# `({ innerHTML }) =>`) is a read.
DESTRUCTURE_REST_RE = re.compile(r"[^{}]*\}\s*(?:=(?![=>])|\)\s*=>)")
COMMENT_BLOCK_RE = re.compile(r"/\*.*?\*/")
CALL_RE = re.compile(r"\b(?:insertAdjacentHTML|setStaticHtml)\s*\(")
# The markup is the first argument of setHTMLUnsafe and the third of Reflect.set.
UNSAFE_CALL_RE = re.compile(r"\bsetHTMLUnsafe\s*\(")
REFLECT_SET_RE = re.compile(r"\bReflect\s*\.\s*set\s*\(")
REFLECT_KEY_RE = re.compile(rf"\s*(['\"`]){_HTML_PROPERTY}\1\s*,")
TERMINATORS = {";", ",", ")", "}"}
# A line that ends right after the literal continues the expression when the next line
# opens with an operator (`+ escapeHtml(x)`, `? a : b`, `.trim()`).
CONTINUATION_RE = re.compile(r"^\s*(?:[-+*/%?:.,|&^<>=!]|\binstanceof\b|\bin\b)")


def _literal_end(text: str) -> int | None:
    """Index just past a string literal that opens ``text``, or None.

    A template literal with ``${`` is not a literal; neither is one that does not close
    on this line.
    """
    if not text or text[0] not in "'\"`":
        return None
    quote = text[0]
    index = 1
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if quote == "`" and text.startswith("${", index):
            return None
        if char == quote:
            return index + 1
        index += 1
    return None


def _is_literal_operand(text: str, closers: str, next_line: str) -> bool:
    """True when ``text`` is one string literal followed by a terminator."""
    text = text.strip()
    end = _literal_end(text)
    if end is None:
        return False
    rest = text[end:].lstrip()
    if not rest or rest.startswith("//"):
        return not CONTINUATION_RE.match(next_line)
    return rest[:1] in TERMINATORS or rest[:1] in closers


def _second_argument(text: str) -> str | None:
    """Text of the second argument of a call whose argument list opens ``text``."""
    depth = 0
    quote = ""
    index = 0
    while index < len(text):
        char = text[index]
        if quote:
            if char == "\\":
                index += 2
                continue
            if char == quote:
                quote = ""
        elif char in "'\"`":
            quote = char
        elif char in "([{":
            depth += 1
        elif char in ")]}":
            if depth == 0:
                return None
            depth -= 1
        elif char == "," and depth == 0:
            return text[index + 1:]
        index += 1
    return None


def _reflect_write_is_raw(text: str, next_line: str) -> bool:
    """True for ``Reflect.set(target, 'innerHTML', markup)`` whose markup is not a literal."""
    key_and_value = _second_argument(text)
    key = REFLECT_KEY_RE.match(key_and_value) if key_and_value is not None else None
    if key is None:
        return False
    return not _is_literal_operand(key_and_value[key.end():], ")", next_line)


def _code_of(line: str) -> str:
    """The code on ``line``: empty for a comment line, one-line block comments removed.

    A line that opens with ``/*`` and closes it on the same line keeps the code
    after it, so ``/* note */ el.innerHTML = x`` is still scanned; so is the code
    after a leading ``*/``. One-line block comments inside the code are blanked.
    """
    stripped = line.lstrip()
    if stripped.startswith("/*"):
        stripped = COMMENT_BLOCK_RE.sub(" ", stripped)
        if stripped.lstrip().startswith("/*"):
            return ""
        return stripped
    if stripped.startswith("*"):
        # A block-comment body line; code after the `*/` that closes it is still code.
        end = stripped.find("*/")
        if end < 0:
            return ""
        line = stripped[end + 2:]
    elif stripped.startswith("//"):
        return ""
    return COMMENT_BLOCK_RE.sub(" ", line) if "/*" in line else line


def _property_writes(line: str, next_line: str) -> int:
    """Raw assignments, object properties and shorthands of innerHTML/outerHTML on ``line``."""
    count = 0
    for match in ASSIGN_RE.finditer(line):
        if not _is_literal_operand(line[match.end():], "", next_line):
            count += 1
    for match in PROPERTY_RE.finditer(line):
        rest = line[match.end():]
        if DESTRUCTURE_REST_RE.match(rest):
            continue  # `const { innerHTML: html } = el` reads
        if not _is_literal_operand(rest, "}", next_line):
            count += 1
    for match in SHORTHAND_RE.finditer(line):
        if line[match.start() - 1:match.start() + 1] == "${":
            continue  # a template-literal read
        if not DESTRUCTURE_REST_RE.match(line[match.end():]):
            count += 1
    return count


def _call_writes(line: str, next_line: str) -> int:
    """Raw insertAdjacentHTML, setStaticHtml, setHTMLUnsafe and Reflect.set calls on ``line``."""
    count = 0
    for match in CALL_RE.finditer(line):
        argument = _second_argument(line[match.end():])
        if argument is None or not _is_literal_operand(argument, ")", next_line):
            count += 1
    for match in UNSAFE_CALL_RE.finditer(line):
        if not _is_literal_operand(line[match.end():], ")", next_line):
            count += 1
    for match in REFLECT_SET_RE.finditer(line):
        if _reflect_write_is_raw(line[match.end():], next_line):
            count += 1
    return count


def raw_writes_in_text(text: str) -> list[int]:
    """1-based line numbers of raw HTML writes in one source file."""
    lines: list[int] = []
    source = text.splitlines()
    for index, raw_line in enumerate(source):
        line = _code_of(raw_line)
        # Every pattern below names innerHTML, outerHTML, insertAdjacentHTML or setStaticHtml.
        if "HTML" not in line and "Html" not in line:
            continue
        next_line = next((later for later in source[index + 1:] if later.strip()), "")
        found = _property_writes(line, next_line) + _call_writes(line, next_line)
        lines.extend([index + 1] * found)
    return lines


def iter_renderer_files() -> Iterator[Path]:
    renderer = ROOT / RENDERER_RELATIVE
    for path in sorted(renderer.rglob("*")):
        if path.is_file() and path.suffix in JS_SUFFIXES and "node_modules" not in path.parts:
            yield path


def measure() -> dict[str, list[int]]:
    found: dict[str, list[int]] = {}
    for path in iter_renderer_files():
        writes = raw_writes_in_text(path.read_text(encoding="utf-8"))
        if writes:
            found[path.relative_to(ROOT).as_posix()] = writes
    return found


def load_baseline() -> dict[str, int]:
    payload = json.loads((ROOT / BASELINE_RELATIVE_PATH).read_text(encoding="utf-8"))
    files = payload.get("files") if isinstance(payload, dict) else None
    if not isinstance(files, dict):
        raise ValueError(f"{BASELINE_RELATIVE_PATH.as_posix()}: files must be an object")
    for name, count in files.items():
        if isinstance(count, bool) or not isinstance(count, int) or count < 1:
            raise ValueError(f"{BASELINE_RELATIVE_PATH.as_posix()}: {name} must be a positive int")
    return files


def baseline_total() -> int:
    return sum(load_baseline().values())


def write_baseline(found: dict[str, list[int]], previous: dict[str, int] | None) -> list[str]:
    """Write the measured counts; refuse any file that would rise."""
    counts = {name: len(lines) for name, lines in sorted(found.items())}
    if previous is not None:
        risen = [
            f"{name}: {count} > {previous.get(name, 0)}"
            for name, count in counts.items()
            if count > previous.get(name, 0)
        ]
        if risen:
            return risen
    payload = {
        "version": 1,
        "note": "Raw HTML writes per renderer file; down only (check_raw_html_writes.py).",
        "files": counts,
    }
    (ROOT / BASELINE_RELATIVE_PATH).write_text(
        json.dumps(payload, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    return []


def check(found: dict[str, list[int]], baseline: dict[str, int]) -> list[str]:
    failures: list[str] = []
    for name in sorted(set(found) | set(baseline)):
        current = len(found.get(name, []))
        allowed = baseline.get(name, 0)
        if current > allowed:
            where = ", ".join(str(line) for line in found[name])
            failures.append(
                f"{name}: {current} raw HTML writes, baseline {allowed} (lines {where}); "
                "use replaceChildren()/clearHtml, setStaticHtml with a literal, or "
                "setSanitizedHtml (shared/string-utils.js)"
            )
        elif current < allowed:
            failures.append(
                f"{name}: {current} raw HTML writes, below baseline {allowed}; lower it in "
                "this change (python scripts/checks/check_raw_html_writes.py --write-baseline) "
                "and lower raw_html_write_budget to match"
            )
    return failures


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="rewrite the per-file baseline from the tree; refuses any rise",
    )
    args = parser.parse_args(argv)
    found = measure()

    if args.write_baseline:
        try:
            previous = load_baseline()
        except FileNotFoundError:
            previous = None
        risen = write_baseline(found, previous)
        if risen:
            print("FAIL: the raw HTML write baseline goes down only")
            for item in risen:
                print(f"  - {item}")
            return 1
        print(f"Wrote {BASELINE_RELATIVE_PATH.as_posix()}: {sum(map(len, found.values()))} writes")
        return 0

    try:
        baseline = load_baseline()
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"FAIL: unable to read the raw HTML write baseline: {error}")
        return 1
    failures = check(found, baseline)
    if failures:
        print("FAIL: raw HTML writes changed")
        for item in failures:
            print(f"  - {item}")
        return 1
    print(f"PASS: raw HTML writes at baseline ({sum(baseline.values())} in {len(baseline)} files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
