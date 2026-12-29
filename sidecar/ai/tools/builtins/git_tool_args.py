"""Argument handling shared by the git tools: booleans, the `git_log` count, ref and path,
and the `git_show` path-mode line window.

Kept apart from `git_ops.py`, which owns the validation of a ref and of a literal path
filter; the caller passes the already-validated values in.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH
from sidecar.ai.tools.argument_coercion import BoolArgumentError, extract_bool_argument
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_path_identity import link_leads_to_other_pc

DEFAULT_LOG_COUNT = 20
MAX_LOG_COUNT = 100
# Short hash, ISO commit date (YYYY-MM-DD), and subject: ~11 extra bytes per
# line so date questions resolve without falling back to a shell git log call.
GIT_LOG_ONELINE_FORMAT = "--format=%h %cs %s"


def extract_boolean(arguments: dict[str, object], key: str, *, default: bool = False) -> bool:
    try:
        return extract_bool_argument(arguments, key, default=default)
    except BoolArgumentError as exc:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=str(exc),
            retryable=False,
        ) from exc


def parse_max_count(arguments: dict[str, object]) -> int:
    """The commit count, clamped to 1..MAX_LOG_COUNT; an integer or integer string."""
    raw = arguments.get("max_count", DEFAULT_LOG_COUNT)
    try:
        if not isinstance(raw, (int, str)):
            raise ValueError(raw)
        count = int(raw)
    except ValueError:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'max_count' must be an integer",
            retryable=False,
        ) from None
    return max(1, min(count, MAX_LOG_COUNT))


def parse_line_window(arguments: dict[str, object]) -> tuple[int | None, int | None]:
    """`git_show`'s optional 0-based ``offset`` (>= 0) and ``limit`` (>= 1), as `read_file`."""
    window: list[int | None] = []
    for key, minimum in (("offset", 0), ("limit", 1)):
        raw = arguments.get(key)
        if raw is None:
            window.append(None)
            continue
        try:
            if isinstance(raw, bool) or not isinstance(raw, (int, str)):
                raise ValueError(raw)
            value = int(raw)
        except ValueError:
            value = minimum - 1
        if value < minimum:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=f"tool argument '{key}' must be an integer of at least {minimum}",
                retryable=False,
            )
        window.append(value)
    return window[0], window[1]


def build_git_log_arguments(
    *, max_count: int, ref: str | None, path_filter: str | None
) -> list[str]:
    """`git log` arguments; with neither a ref nor a path this is a compact dated log."""
    arguments = [
        "log",
        "--no-show-signature",
        f"--max-count={max_count}",
        GIT_LOG_ONELINE_FORMAT,
    ]
    if ref is not None:
        arguments.append(ref)
    if path_filter is not None:
        # Literal, like git_diff: a model path is a file name, not a glob.
        arguments.extend(["--", f":(literal){path_filter}"])
    elif ref is not None:
        # The ref is always a revision, never a path that happens to match.
        arguments.append("--")
    return arguments


# --- Sensitive-path guards for git_diff / git_show (row 214 S7) --------------

_DIFF_HEADER_PREFIXES = ("diff --git ", "diff --cc ", "diff --combined ")
_GIT_META_PATH_PREFIXES = ("rename from ", "rename to ", "copy from ", "copy to ")
_GIT_ESCAPE_BYTES = {
    "n": b"\n", "r": b"\r", "t": b"\t", '"': b'"', "\\": b"\\",
    "a": b"\a", "b": b"\b", "f": b"\f", "v": b"\v",
}
_MIN_QUOTED_LEN = 2
_DIFF_PREFIX_LEN = 2
_PAIR_LEN = 2
_GIT_DIFF_TWO_QUOTED = re.compile(r'^"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"$')
_GIT_DIFF_LEFT_QUOTED = re.compile(r'^"((?:[^"\\]|\\.)*)"\s+(\S.*)$')
_GIT_DIFF_RIGHT_QUOTED = re.compile(r'^(\S.*?)\s+"((?:[^"\\]|\\.)*)"$')
_OMITTED_DIFF_LINE = "[diff omitted: credentials or key file (sensitive_path)]\n"


def _unquote_git_path(raw: str) -> str:
    token = raw.strip()
    if len(token) >= _MIN_QUOTED_LEN and token[0] == '"' and token[-1] == '"':
        inner = token[1:-1]
        out = bytearray()
        index = 0
        length = len(inner)
        while index < length:
            ch = inner[index]
            if ch != "\\" or index + 1 >= length:
                out.extend(ch.encode("utf-8", errors="replace"))
                index += 1
                continue
            nxt = inner[index + 1]
            if nxt in _GIT_ESCAPE_BYTES:
                out.extend(_GIT_ESCAPE_BYTES[nxt])
                index += 2
            elif (
                index + 3 < length
                and inner[index + 1] in "0123"
                and all(c in "01234567" for c in inner[index + 2 : index + 4])
            ):
                out.append(int(inner[index + 1 : index + 4], 8))
                index += 4
            else:
                out.extend(nxt.encode("utf-8", errors="replace"))
                index += 2
        return out.decode("utf-8", errors="replace")
    return token


def _strip_diff_prefix(path: str) -> str:
    cleaned = _unquote_git_path(path)
    if cleaned in ("", "/dev/null"):
        return ""
    if len(cleaned) > _DIFF_PREFIX_LEN and cleaned[1] == "/" and cleaned[0] in "abciow":
        return cleaned[_DIFF_PREFIX_LEN:]
    return cleaned


def _extract_git_header_paths(header: str) -> list[str]:
    line = header.rstrip("\r\n")
    if line.startswith("diff --cc "):
        path = _unquote_git_path(line[len("diff --cc ") :])
        return [path] if path else []
    if line.startswith("diff --combined "):
        path = _unquote_git_path(line[len("diff --combined ") :])
        return [path] if path else []
    rest = line[len("diff --git ") :].strip()
    for pattern in (_GIT_DIFF_TWO_QUOTED, _GIT_DIFF_LEFT_QUOTED, _GIT_DIFF_RIGHT_QUOTED):
        match = pattern.match(rest)
        if match:
            pair = (_strip_diff_prefix(match.group(1)), _strip_diff_prefix(match.group(2)))
            return [p for p in pair if p]
    parts = rest.split(" b/")
    if len(parts) == _PAIR_LEN and parts[0].startswith("a/"):
        return [parts[0][_DIFF_PREFIX_LEN:], parts[1]]
    tokens = rest.split()
    return [p for p in (_strip_diff_prefix(tok) for tok in tokens) if p]


def _block_candidate_paths(block: list[str]) -> list[str]:
    paths = _extract_git_header_paths(block[0])
    for line in block[1:]:
        if line.startswith("@@"):
            break
        stripped = line.rstrip("\r\n")
        if stripped.startswith("--- ") or stripped.startswith("+++ "):
            # Git appends a tab + timestamp only in non-standard formats; trim trailing tab if any.
            candidate = _strip_diff_prefix(stripped[4:].split("\t", 1)[0])
            if candidate:
                paths.append(candidate)
        else:
            for prefix in _GIT_META_PATH_PREFIXES:
                if stripped.startswith(prefix):
                    candidate = _unquote_git_path(stripped[len(prefix) :])
                    if candidate:
                        paths.append(candidate)
                    break
    return paths


def _extract_ref_blob_path(ref: str) -> str | None:
    """Return the path portion of a git ``<rev>:<path>`` or ``:<stage>:<path>`` spec, if any."""
    if not ref or ref.startswith(":/"):
        return None
    depth = 0
    for index, ch in enumerate(ref):
        if ch == "{":
            depth += 1
        elif ch == "}" and depth > 0:
            depth -= 1
        elif ch == ":" and depth == 0:
            after = ref[index + 1 :]
            if (
                index == 0
                and len(after) >= _DIFF_PREFIX_LEN
                and after[0] in "0123"
                and after[1] == ":"
            ):
                after = after[_DIFF_PREFIX_LEN:]
            return after or None
    return None


def _where(target: Path, root: Path) -> tuple[Path, bool]:
    """Where *target* really is, and whether a link takes it to another PC.

    Such a path stays as written: looking it up would sign in there (JB-635). Git never follows it
    either, so what it shows is the link's own text or what the project has under that name.
    """
    if link_leads_to_other_pc(target, root):
        return Path(os.path.abspath(target)), True
    return target.resolve(strict=False), False


def refuse_sensitive_git_path(
    path_filter: str, *, base: Path, workspace_root: Path, requested: str = ""
) -> None:
    from sidecar.ai.tools.builtins.filesystem_common import guard_enabled, refuse_sensitive_read

    if not guard_enabled():
        return
    target, elsewhere = _where(base / path_filter, workspace_root)
    shown = requested or path_filter
    refuse_sensitive_read(target, workspace_root, shown)
    if elsewhere or target.is_dir():
        refuse_sensitive_read(target / "x", workspace_root, f"{shown.rstrip('/')}/x")


def refuse_sensitive_git_ref_path(
    ref: str, *, cwd: Path, repo_root: Path | None, workspace_root: Path
) -> None:
    """Block ``git_show`` blob/tree specs like ``HEAD:.env`` or ``:0:.env`` (row 214 S7)."""
    from sidecar.ai.tools.builtins.filesystem_common import guard_enabled, refuse_sensitive_read

    if not guard_enabled():
        return
    raw_path = _extract_ref_blob_path(ref)
    if raw_path is None:
        return
    normalized = raw_path.replace("\\", "/")
    cleaned = normalized.lstrip("/")
    bases: list[Path] = []
    if normalized.startswith(("./", "../")):
        bases.append(cwd)
    if repo_root is not None and repo_root not in bases:
        bases.append(repo_root)
    if cwd not in bases:
        bases.append(cwd)
    for base in bases:
        target, _elsewhere = _where(base / cleaned, workspace_root)
        refuse_sensitive_read(target, workspace_root, raw_path)
        refuse_sensitive_read(target / "x", workspace_root, f"{raw_path.rstrip('/')}/x")


def filter_sensitive_untracked_names(
    names: list[str], *, cwd: Path, workspace_root: Path
) -> list[str]:
    from sidecar.ai.tools.builtins.filesystem_common import guard_enabled, is_sensitive_read

    if not guard_enabled():
        return names
    return [
        name
        for name in names
        if not is_sensitive_read(_where(cwd / name, workspace_root)[0], workspace_root, name)
    ]


def ref_has_explicit_path(ref: str) -> bool:
    """Whether a git ``show`` ref carries an explicit ``<rev>:<path>`` or ``:<stage>:<path>``."""
    return _extract_ref_blob_path(ref) is not None


def git_sensitive_guard_enabled() -> bool:
    from sidecar.ai.tools.builtins.filesystem_common import guard_enabled

    return guard_enabled()


def _split_lf_lines(text: str) -> list[str]:
    """Split on LF only so form-feed/NEL/Unicode line separators cannot forge a diff header."""
    if not text:
        return []
    parts = text.split("\n")
    lines = [f"{part}\n" for part in parts[:-1]]
    if parts[-1]:
        lines.append(parts[-1])
    return lines


def redact_sensitive_git_patch(
    text: str, *, repo_root: Path | None, workspace_root: Path | None
) -> str:
    from sidecar.ai.tools.builtins.filesystem_common import guard_enabled, is_sensitive_read

    if not guard_enabled() or not any(marker in text for marker in _DIFF_HEADER_PREFIXES):
        return text
    lines = _split_lf_lines(text)
    out: list[str] = []
    block: list[str] | None = None

    def is_sensitive(rel: str) -> bool:
        target = Path(rel)
        if repo_root is not None:
            target, _elsewhere = _where(repo_root / rel, workspace_root or repo_root)
        return is_sensitive_read(target, workspace_root, rel)

    def flush(current: list[str]) -> None:
        if any(is_sensitive(rel) for rel in _block_candidate_paths(current)):
            header = current[0]
            if not header.endswith("\n"):
                header += "\n"
            out.append(header)
            out.append(_OMITTED_DIFF_LINE)
        else:
            out.extend(current)

    for line in lines:
        if line.startswith(_DIFF_HEADER_PREFIXES):
            if block is not None:
                flush(block)
            block = [line]
        elif block is not None:
            block.append(line)
        else:
            out.append(line)
    if block is not None:
        flush(block)
    return "".join(out)
