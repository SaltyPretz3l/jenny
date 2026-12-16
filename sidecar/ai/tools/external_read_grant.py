"""Row 252: what outside the workspace one read call may read.

Electron answers the check of a read whose path is outside the chat's folder with
``external_read: {version: 1, kind, path}`` when a file access rule the owner saved in Settings
lets this chat's project read it (``services/backend/external-read-grant.js``). ``kind: "file"``
names the one file ``read_file`` may open; ``kind: "folder"`` names a folder that ``read_file``,
``list_dir``, ``glob_files`` and ``grep_search`` may read inside, through a guard rooted at it
(``builtins/filesystem_external.py``). Like the command overlay it is held for that one call
only: never part of the request's execution context, so it is not fingerprinted, stored with an
approval or a continuation, logged or returned in a tool result. Every other tool and every other
path keeps the workspace boundary. A hosted worker never takes one.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, NamedTuple

EXTERNAL_READ_KEY = "external_read"
EXTERNAL_READ_VERSION = 1
_FIELDS = frozenset({"version", "kind", "path"})
_KINDS = frozenset({"file", "folder"})
_MAX_PATH_CHARS = 4096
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

    def to_wire(self) -> dict[str, object]:
        return {"version": EXTERNAL_READ_VERSION, "kind": self.kind, "path": self.path}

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
    path = value.get("path")
    if (
        not isinstance(path, str) or not path or len(path) > _MAX_PATH_CHARS
        or "\x00" in path or not os.path.isabs(path)
        or (os.name == "nt" and path[:2] in {"\\\\", "//"})
    ):
        raise ValueError("external read grant is malformed")
    return ExternalReadGrant(kind=value["kind"], path=path)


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


def _bound(kind: str, requested: object) -> ExternalReadGrant | None:
    grant = _current.get()
    if grant is None or grant.kind != kind or not isinstance(requested, str):
        return None
    return grant if os.path.isabs(requested) else None


def granted_external_path(requested: str) -> str | None:
    """The bound file grant's path when ``requested`` names exactly that file, else None."""
    grant = _bound("file", requested)
    return grant.path if grant and folded_path(requested) == folded_path(grant.path) else None


def granted_external_folder(requested: str) -> str | None:
    """The bound folder grant's folder when ``requested`` is it or inside it, else None."""
    grant = _bound("folder", requested)
    return grant.path if grant and is_same_or_within(requested, grant.path) else None


__all__ = [
    "EXTERNAL_READ_KEY", "EXTERNAL_READ_TOOL_KINDS", "OUTSIDE_PROJECT_MESSAGE",
    "ExternalReadGrant", "expand_home", "folded_path", "granted_external_folder",
    "granted_external_path", "is_same_or_within", "scoped_external_read",
    "split_external_read", "validate_external_read",
]
