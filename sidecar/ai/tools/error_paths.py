"""Absolute paths in builtin tool error text (HB-017).

The model and the timeline see a path the call's own arguments name verbatim
or one inside the call's bound workspace root; every other absolute path (a
resolved link target outside the workspace, a profile or system path from an
exception) becomes ``<path>``. Logs get no exceptions: call
``redact_error_paths`` without a keeper.
"""

from __future__ import annotations

import ntpath
import posixpath
import re
from collections.abc import Callable, Mapping

PATH_PLACEHOLDER = "<path>"
_ERROR_PATH_RE = re.compile(
    r"""(?P<quote>["'])(?P<quoted>(?:[A-Za-z]:\\|/|\\\\)[^"'\r\n]+)(?P=quote)"""
    r"|\((?P<parenthesized>(?:[A-Za-z]:\\|/|\\\\)[^)\r\n]+)\)"
    r"|\[(?P<bracketed>(?:[A-Za-z]:\\|/|\\\\)[^\]\r\n]+)\]"
    r"|(?P<bare>\b[A-Za-z]:\\[^\s:<>|?*\"'()\[\],;]+"
    # Extended-length (\\?\C:\..., \\?\UNC\...) and UNC (\\server\share\...) paths.
    r"|\\\\\?\\[^\s<>|?*\"'()\[\],;]+"
    r"|\\\\[^\s\\/:<>|?*\"'()\[\],;]+\\[^\s:<>|?*\"'()\[\],;]+"
    r"|(?<!\w)/(?:[^\s:/]+/)*[^\s:/\"'()\[\],;]+)"
)
# A bare path followed by more path text may have been cut at a space
# (``...\safe dir\..\..\x``): its prefix must never vouch for the tail.
_PATH_CONTINUATION_RE = re.compile(r"[ \t]+\S*[\\/]")
_WINDOWS_DRIVE_RE = re.compile(r"[A-Za-z]:[\\/]")
_HARNESS_ARGUMENT_PREFIX = "_jenny_"
_MAX_ARGUMENT_DEPTH = 4

PathKeeper = Callable[[str], bool]

# A root the bare pattern would cut at its whitespace ("...\\Incremental Base2") is
# found literally instead: what follows it up to the next space, quote or bracket is
# its tail, and the whole path is still judged by the keeper (session review
# 2026-12-14, F3). The left guard stops a root matching inside a longer path.
_ROOT_LEFT_GUARD = r"(?<![\w\\/.~-])"
# The root ends where a path segment would: not inside "Base22" or "Base2.d".
_ROOT_RIGHT_GUARD = r"(?![\w~-]|\.\w)"
_ROOT_TAIL = r"(?P<tail>(?:[\\/][^\s\"'<>|?*()\[\],;:]*)*)"


class _Keeper:
    """A keeper that also names the roots ``redact_error_paths`` must find literally."""

    def __init__(self, keep: PathKeeper, literal_roots: tuple[str, ...]) -> None:
        self._keep = keep
        self.literal_roots = literal_roots

    def __call__(self, path: str) -> bool:
        return self._keep(path)


def _literal_roots(keep: PathKeeper | None) -> tuple[str, ...]:
    roots = getattr(keep, "literal_roots", ())
    return tuple(root for root in roots if isinstance(root, str) and root)


def _root_pattern(root: str) -> str:
    parts = [part for part in re.split(r"[\\/]+", root) if part]
    lead = r"[\\/]{2}" if root.startswith(("\\\\", "//")) else (
        "[\\\\/]" if root.startswith(("/", "\\")) else ""
    )
    pattern = lead + r"[\\/]+".join(re.escape(part) for part in parts)
    return f"(?i:{pattern})" if _is_windows_path(root) else pattern


def combine_keepers(*keepers: PathKeeper) -> PathKeeper:
    """One keeper that allows what any of ``keepers`` allows, with all their literal roots."""
    roots = tuple(dict.fromkeys(root for keep in keepers for root in _literal_roots(keep)))
    return _Keeper(lambda path: any(keep(path) for keep in keepers), roots)


def redact_error_paths(message: str, *, keep: PathKeeper | None = None) -> str:
    """Replace absolute paths in ``message`` with ``<path>`` unless ``keep`` allows them."""
    text = str(message)
    roots = _literal_roots(keep)
    if keep is None or not roots:
        return _redact_bare(text, keep)
    pattern = re.compile(
        _ROOT_LEFT_GUARD
        + "(?:"
        + "|".join(_root_pattern(root) for root in sorted(roots, key=len, reverse=True))
        + ")"
        + _ROOT_RIGHT_GUARD
        + _ROOT_TAIL
    )
    parts: list[str] = []
    last = 0
    for match in pattern.finditer(text):
        span = match.group(0)
        path = span.rstrip(".")
        cut_at_space = _PATH_CONTINUATION_RE.match(text, match.start() + len(path)) is not None
        parts.append(_redact_bare(text[last : match.start()], keep))
        kept = not cut_at_space and keep(path)
        parts.append(span if kept else PATH_PLACEHOLDER + span[len(path):])
        last = match.end()
    parts.append(_redact_bare(text[last:], keep))
    return "".join(parts)


def _redact_bare(message: str, keep: PathKeeper | None) -> str:
    def _replace(match: re.Match[str]) -> str:
        bare = match.group("bare")
        # A bare path's trailing dots end the sentence, not the path.
        path = bare.rstrip(".") if bare else next(
            match.group(name)
            for name in ("quoted", "parenthesized", "bracketed")
            if match.group(name) is not None
        )
        cut_at_space = (
            bool(bare) and _PATH_CONTINUATION_RE.match(match.string, match.end()) is not None
        )
        if keep is not None and not cut_at_space and keep(path):
            return match.group(0)
        if bare:
            return PATH_PLACEHOLDER + bare[len(path):]
        text = match.group(0)
        return f"{text[0]}{PATH_PLACEHOLDER}{text[-1]}"

    return _ERROR_PATH_RE.sub(_replace, message)


def _is_windows_path(text: str) -> bool:
    return bool(_WINDOWS_DRIVE_RE.match(text))


_SEPARATOR_RUN_RE = re.compile(r"\\{2,}")


def _fold_windows_path(text: str) -> str:
    r"""Case- and separator-insensitive form; a separator run is one, past a leading UNC pair.

    A path the call's code names in a normal string literal ("C:\\Windows") and the same
    path printed with repr() both carry doubled separators that the real path lacks, so
    without the collapse the model's own path came back as ``<path>``.
    """
    folded = text.replace("/", "\\")
    lead = "\\\\" if folded.startswith("\\\\") else ""
    return (lead + _SEPARATOR_RUN_RE.sub(r"\\", folded[len(lead):])).casefold()


def _argument_strings(value: object, depth: int = 0) -> list[str]:
    if isinstance(value, str):
        return [value]
    if depth >= _MAX_ARGUMENT_DEPTH:
        return []
    if isinstance(value, Mapping):
        return [
            text
            for key, entry in value.items()
            if not str(key).startswith(_HARNESS_ARGUMENT_PREFIX)
            for text in _argument_strings(entry, depth + 1)
        ]
    if isinstance(value, (list, tuple)):
        return [text for entry in value for text in _argument_strings(entry, depth + 1)]
    return []


def _within_root(path: str, root: str) -> bool:
    windows = _is_windows_path(path)
    if windows != _is_windows_path(root):
        return False
    flavor = ntpath if windows else posixpath
    candidate = flavor.normcase(flavor.normpath(path))
    base = flavor.normcase(flavor.normpath(root))
    if candidate == base:
        return True
    prefix = base if base.endswith(flavor.sep) else base + flavor.sep
    return candidate.startswith(prefix)


def error_path_keeper(*, arguments: object, workspace_root: object) -> PathKeeper:
    """Keep paths the call's own arguments name verbatim or that sit inside its workspace root.

    Harness-injected ``_jenny_*`` argument keys never vouch for a path: the model
    did not write them. Windows paths compare case- and separator-insensitively;
    POSIX paths compare exactly. Containment is lexical after ``..`` folding.
    """
    argument_texts = _argument_strings(arguments)
    folded_texts = [_fold_windows_path(text) for text in argument_texts]
    root_text = str(workspace_root) if workspace_root else ""
    literal_roots = (root_text,) if re.search(r"\s", root_text) else ()

    def _keep(path: str) -> bool:
        if _is_windows_path(path):
            folded = _fold_windows_path(path)
            if any(folded in text for text in folded_texts):
                return True
        elif any(path in text for text in argument_texts):
            return True
        return bool(root_text) and _within_root(path, root_text)

    return _Keeper(_keep, literal_roots)
