"""Row 252: what outside the workspace one read call may read.

Electron answers the check of a read whose path is outside the chat's folder with ``external_read:
{version: 2, kind, path, excluded}`` when a file access rule the owner saved in Settings lets this
chat's project read it (``services/backend/external-read-grant.js``). ``kind: "file"`` names the
one file ``read_file`` may open; ``kind: "folder"`` names a folder that ``read_file``,
``list_dir``, ``glob_files`` and ``grep_search`` may read inside, through a guard rooted at it
(``builtins/filesystem_external.py``). ``excluded`` lists what the owner left out of that folder:
those tools refuse or drop it, and results never name or count it. Like the command overlay it is
held for that one call only: never part of the request's execution context, so it is not
fingerprinted, stored with an approval or a continuation, logged or returned in a tool result.
Every other tool and every other path keeps the workspace boundary. A hosted worker never takes
one.
"""

from __future__ import annotations

import os
import unicodedata
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from typing import Any, NamedTuple

from sidecar.ai.tools.workspace_path_identity import is_network_path

EXTERNAL_READ_KEY = "external_read"
EXTERNAL_READ_VERSION = 2
_FIELDS = frozenset({"version", "kind", "path", "excluded"})
_KINDS = frozenset({"file", "folder"})
_MAX_PATH_CHARS = 4096
_MAX_EXCLUDED = 500  # MAX_EXCLUSIONS_TOTAL in services/tools/file-access-exclusions.js
# The tools a grant may ride on, and the kinds each may use: a listing or search needs a folder.
EXTERNAL_READ_TOOL_KINDS: dict[str, frozenset[str]] = {
    "read_file": _KINDS,
    "list_dir": frozenset({"folder"}),
    "glob_files": frozenset({"folder"}),
    "grep_search": frozenset({"folder"}),
}


class ExternalReadGrant(NamedTuple):
    kind: str
    path: str
    excluded: tuple[str, ...] = ()

    def to_wire(self) -> dict[str, object]:
        return {
            "version": EXTERNAL_READ_VERSION, "kind": self.kind, "path": self.path,
            "excluded": list(self.excluded),
        }


# The refusal for an absolute path outside the folder that no grant covers. Its first line is
# what the chat's tool row shows; the rest is for the model.
OUTSIDE_PROJECT_MESSAGE = (
    "Outside the project folder.\n"
    "This path is outside the project's folder. Jenny reads outside it only what the user "
    "allows in Settings > Permissions > File access: a file, or a folder (which a listing or "
    "search needs). Do not retry it: tell the user, and ask again after they allow it."
)

_current: ContextVar[ExternalReadGrant | None] = ContextVar("external_read", default=None)


def validate_external_read(value: Any) -> ExternalReadGrant:
    """The grant; raises ``ValueError`` for any other shape."""
    if (
        not isinstance(value, dict) or set(value) != _FIELDS
        or value.get("version") != EXTERNAL_READ_VERSION or value.get("kind") not in _KINDS
    ):
        raise ValueError("external read grant is malformed")
    path, excluded = value.get("path"), value.get("excluded")
    if (
        not isinstance(path, str) or not _is_local_absolute(path)
        or not isinstance(excluded, list) or len(excluded) > _MAX_EXCLUDED
        or not all(_is_local_absolute(item) for item in excluded)
        or (excluded and value["kind"] != "folder")
    ):
        raise ValueError("external read grant is malformed")
    return ExternalReadGrant(kind=value["kind"], path=path, excluded=tuple(excluded))


def _is_local_absolute(path: object) -> bool:
    return (
        isinstance(path, str) and 0 < len(path) <= _MAX_PATH_CHARS
        and "\x00" not in path and os.path.isabs(path)
        and not is_network_path(path)
    )


def split_external_read(
    envelope: object, *, hosted: bool,
) -> tuple[object, ExternalReadGrant | None]:
    """Split a call's trusted envelope into the context and its grant."""
    if not isinstance(envelope, dict) or EXTERNAL_READ_KEY not in envelope:
        return envelope, None
    if hosted:
        raise ValueError("a hosted worker takes no external read grant")
    rest = {key: item for key, item in envelope.items() if key != EXTERNAL_READ_KEY}
    return rest, validate_external_read(envelope[EXTERNAL_READ_KEY])


@contextmanager
def scoped_external_read(grant: ExternalReadGrant | None) -> Iterator[None]:
    token = _current.set(grant)
    try:
        yield
    finally:
        _current.reset(token)


def folded_path(value: str) -> str:
    """The comparable form of a path: normalized, and case-folded where the OS folds case."""
    return os.path.normcase(os.path.normpath(value))


def expand_home(path: str) -> str:
    """``~``, ``~/x`` and ``~\\x`` name the user's home folder, as Electron reads them."""
    if path == "~" or path[:2] in {"~/", "~\\"}:
        return os.path.expanduser(path)
    return path


def is_same_or_within(path: str, folder: str) -> bool:
    """Is ``path`` the folder or under it, by whole path components?"""
    wanted, base = folded_path(path), folded_path(folder)
    return wanted == base or wanted.startswith(base.rstrip(os.sep) + os.sep)


def _exclusion_form(path: str) -> str:
    # Case and composition are folded on every OS: a name that only differs there may be the same
    # item on this disk, and an exclusion may refuse too much but never too little.
    return folded_name(os.path.normpath(path))


@lru_cache(maxsize=8)
def left_out_forms(excluded: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(_exclusion_form(path) for path in excluded)


def left_out_names(folder: str, excluded: tuple[str, ...]) -> frozenset[str]:
    """The folded names of the items left out directly inside ``folder``."""
    parent = _exclusion_form(folder)
    split = map(os.path.split, left_out_forms(excluded))
    return frozenset(name for base, name in split if base == parent)


def folded_name(name: str) -> str:
    return unicodedata.normalize("NFC", name).casefold()


def is_left_out(path: str, excluded: tuple[str, ...]) -> bool:
    """Is ``path`` one of the items the owner left out, or inside one?"""
    if not excluded:
        return False
    wanted = _exclusion_form(path)
    return any(
        wanted == base or wanted.startswith(base.rstrip(os.sep) + os.sep)
        for base in left_out_forms(excluded)
    )


def _bound(kind: str, requested: object) -> ExternalReadGrant | None:
    grant = _current.get()
    if grant is None or grant.kind != kind or not isinstance(requested, str):
        return None
    return grant if os.path.isabs(requested) else None


def granted_external_path(requested: str) -> str | None:
    """The bound file grant's path when ``requested`` names exactly that file, else None."""
    grant = _bound("file", requested)
    return grant.path if grant and folded_path(requested) == folded_path(grant.path) else None


def granted_external_folder(requested: str) -> ExternalReadGrant | None:
    """The bound folder grant when ``requested`` is its folder or inside it, else None."""
    grant = _bound("folder", requested)
    return grant if grant and is_same_or_within(requested, grant.path) else None


__all__ = [
    "EXTERNAL_READ_KEY", "EXTERNAL_READ_TOOL_KINDS", "OUTSIDE_PROJECT_MESSAGE",
    "ExternalReadGrant", "expand_home", "folded_path", "granted_external_folder",
    "granted_external_path", "is_left_out", "is_same_or_within", "scoped_external_read",
    "split_external_read", "validate_external_read",
]
