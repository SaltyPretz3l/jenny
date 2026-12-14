"""Row 220: say in an edit result when the file just written no longer parses.

``edit_file`` and ``write_file`` call :func:`syntax_check_note` with the text they
saved. Python is parsed with ``ast`` and JSON with ``json``: both build a tree and
nothing else (no compile to running code, no import, no subprocess, no other file).
A parse failure adds one line with the position; a clean parse adds nothing and only
records metadata. The check never blocks, reverts or changes the write, and it never
raises. Flag ``edit_syntax_check`` (default on, ``JENNY_ENABLE_EDIT_SYNTAX_CHECK=0``).
"""

from __future__ import annotations

import ast
import json
import sys
import warnings

from sidecar.ai.feature_flags import FEATURE_EDIT_SYNTAX_CHECK
from sidecar.ai.tools.builtins.settings import default_on_feature_enabled

MAX_CHECKED_BYTES = 1_048_576
MAX_MESSAGE_CHARS = 200
_METADATA_KEY = "syntax_check"
_PYTHON_SUFFIXES = (".py", ".pyi", ".pyw")
# JSON files whose tools accept comments or trailing commas: a strict parse would be wrong.
_JSON_COMMENT_NAMES = frozenset({"devcontainer.json", ".devcontainer.json", ".eslintrc.json"})
_JSON_COMMENT_PREFIXES = ("tsconfig", "jsconfig")


def _clip(value: object, limit: int = MAX_MESSAGE_CHARS) -> str:
    text = " ".join(str(value or "").split())
    return text if len(text) <= limit else text[: limit - 3].rstrip() + "..."


def _language(relative_path: str) -> str | None:
    lowered = relative_path.replace("\\", "/").lower()
    if lowered.endswith(_PYTHON_SUFFIXES):
        return "python"
    if lowered.endswith((".json", ".jsonc")):
        return "json"
    return None


def _json_allows_comments(relative_path: str) -> bool:
    lowered = relative_path.replace("\\", "/").lower()
    name = lowered.rsplit("/", 1)[-1]
    return (
        lowered.endswith(".jsonc")
        or name in _JSON_COMMENT_NAMES
        or name.startswith(_JSON_COMMENT_PREFIXES)
        or lowered.startswith(".vscode/")
        or "/.vscode/" in lowered
    )


def _parse_python(text: str, relative_path: str) -> None:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        ast.parse(text, filename=relative_path)


def _parse_json(text: str) -> None:
    json.loads(text)


def _position(error: BaseException) -> tuple[int | None, int | None, str]:
    if isinstance(error, SyntaxError):
        return error.lineno, error.offset, str(error.msg)
    if isinstance(error, json.JSONDecodeError):
        return error.lineno, error.colno, str(error.msg)
    return None, None, str(error)


def _skipped(language: str, reason: str) -> dict[str, object]:
    return {"status": "skipped", "language": language, "reason": reason}


def _outcome(relative_path: str, text: str, size: int) -> tuple[dict[str, object] | None, str]:
    """The metadata (None for an unchecked file type) and the result line for one file."""
    language = _language(relative_path)
    if language is None:
        return None, ""
    if language == "json" and _json_allows_comments(relative_path):
        return _skipped(language, "comments_allowed"), ""
    if size > MAX_CHECKED_BYTES:
        return _skipped(language, "too_large"), ""
    try:
        if language == "python":
            _parse_python(text, relative_path)
        else:
            _parse_json(text)
    except (SyntaxError, json.JSONDecodeError) as error:
        line, column, message = _position(error)
        metadata: dict[str, object] = {"status": "error", "language": language}
        place = relative_path
        if line is not None:
            metadata["line"] = line
            place = f"{relative_path} line {line}"
            if column is not None:
                metadata["column"] = column
                place = f"{place}, column {column}"
        label = (
            f"Python {sys.version_info.major}.{sys.version_info.minor}"
            if language == "python"
            else "JSON"
        )
        note = f"Syntax check ({label}): {place}: {_clip(message)}. The file was saved as written."
        return metadata, f"\n\n{note}"
    return {"status": "ok", "language": language}, ""


def syntax_check_note(
    relative_path: str, text: str, size: int, metadata: dict[str, object]
) -> str:
    """Parse the saved ``text`` of a changed file; return the line to append to the result.

    Records the outcome in ``metadata["syntax_check"]`` (nothing for an unchecked file type
    or when the flag is off) and returns ``""`` unless the file failed to parse.
    """
    if not default_on_feature_enabled(FEATURE_EDIT_SYNTAX_CHECK):
        return ""
    try:
        outcome, note = _outcome(relative_path, text, size)
    except Exception:  # noqa: BLE001 - a parser crash must never lose the write result.
        # Deep nesting (RecursionError), memory, a null byte: say nothing, keep the write.
        language = _language(relative_path)
        outcome, note = (_skipped(language, "parser_failed") if language else None), ""
    if outcome is not None:
        metadata[_METADATA_KEY] = outcome
    return note
