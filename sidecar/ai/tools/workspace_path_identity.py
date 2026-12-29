"""Canonical and leaf-preserving workspace path identities.

The ordinary filesystem tools usually want a resolved target.  Destructive
leaf operations are different: resolving the final component dereferences a
symlink or junction and silently changes what the user asked to mutate.  This
module keeps those two identity models explicit and provides deterministic
revalidation immediately before a mutation.
"""

from __future__ import annotations

import os
import re
import stat as stat_module
from dataclasses import dataclass, replace
from pathlib import Path, PurePosixPath
from typing import Sequence

from sidecar.ai.error_codes import (
    CMP_TOOL_CAP_EXCEEDED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_OUTSIDE_WORKSPACE,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure

_WINDOWS_REPARSE_POINT_ATTRIBUTE = 0x400
# Two separators in any mix (a share, or a \\?\ or \\.\ device path, which can name one), or the
# \??\ that Windows reads as \\?\.
_NETWORK_PATH_RE = re.compile(r"\s*[\\/](?:[\\/]|\?\?(?:[\\/]|$))")
# How Windows writes a local link's target; without it the target is an ordinary path.
_LOCAL_LONG_PATH_RE = re.compile(r"^\\\\\?\\(?=[A-Za-z]:)")
_MAX_LINK_HOPS = 64  # Windows follows 63
_MAX_STORE_PATH_DEPTH = 64
_MAX_STORE_PATH_CHARS = 4_096
_MAX_STORE_COMPONENT_CHARS = 180


def is_network_path(path: str) -> bool:
    """A share or device path as Windows reads it, told from its text; never one on another OS.

    Looking such a path up (``Path.resolve``, ``exists``) already connects to the PC it names and
    offers it the user's sign-in, so a path a model wrote is judged here first (JB-603).
    """
    return os.name == "nt" and _NETWORK_PATH_RE.match(path) is not None


def lexically_outside(target: Path, root: Path) -> bool:
    """True when the absolute *target*, normalized as written, is not under *root*."""
    normalized = os.path.normcase(os.path.normpath(str(target)))
    root_text = os.path.normcase(os.path.normpath(str(root)))
    return not (normalized == root_text or normalized.startswith(root_text.rstrip(os.sep) + os.sep))


def is_outside_network_path(path: str, root: str | os.PathLike[str]) -> bool:
    """A path on another PC, unless the project *root* is itself on that share and holds it."""
    return is_network_path(path) and lexically_outside(Path(path), Path(root))


def _first_link(path: Path) -> tuple[Path, str, tuple[str, ...]] | None:
    """The first link on the way to *path*, what it names, and the parts after it."""
    current = Path(path.anchor)
    parts = path.parts[1:]
    for index, part in enumerate(parts):
        current = current / part
        try:
            attributes = getattr(os.lstat(current), "st_file_attributes", 0)
            if attributes & _WINDOWS_REPARSE_POINT_ATTRIBUTE:
                return current, os.readlink(current), parts[index + 1:]
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            continue  # a cloud placeholder and the like: not a link
    return None


def link_leads_to_other_pc(target: Path, root: Path) -> bool:
    """Whether a link on the way to *target* leads to another PC, read without following it.

    A cloned project can hold such a link, and resolving it would sign in to that PC (JB-603).
    """
    if os.name != "nt":
        return False
    current = Path(os.path.abspath(target))
    for _ in range(_MAX_LINK_HOPS):
        if is_outside_network_path(str(current), root):
            return True
        link = _first_link(current)
        if link is None:
            return False
        at, named, rest = link
        named = _LOCAL_LONG_PATH_RE.sub("", named)
        current = Path(os.path.normpath(os.path.join(at.parent, named, *rest)))
    return True  # a link to itself, or more links than Windows follows: never looked up (JB-640)


def leads_to_other_pc(root: str | os.PathLike[str], path: str) -> bool:
    """Whether *path*, read from the project *root*, names another PC or links to one."""
    return is_outside_network_path(path, root) or link_leads_to_other_pc(
        Path(root, path), Path(root))


@dataclass(frozen=True)
class NodeIdentity:
    """An ``lstat`` identity suitable for late-swap detection."""

    device: int
    inode: int
    mode: int
    size: int
    mtime_ns: int

    @classmethod
    def from_stat(cls, value: os.stat_result) -> NodeIdentity:
        return cls(
            device=int(value.st_dev),
            inode=int(value.st_ino),
            mode=int(value.st_mode),
            size=int(value.st_size),
            mtime_ns=int(value.st_mtime_ns),
        )

    def same_object(self, other: NodeIdentity | None) -> bool:
        """Compare stable filesystem identity without mutable size/timestamps."""

        return other is not None and (
            self.device,
            self.inode,
            stat_module.S_IFMT(self.mode),
        ) == (
            other.device,
            other.inode,
            stat_module.S_IFMT(other.mode),
        )

    def matches_open_stat(self, value: os.stat_result) -> bool:
        """Compare a handle with lstat without Windows' filename-derived x bits."""
        opened = NodeIdentity.from_stat(value)
        if os.name == "nt":
            # Windows lstat infers execute bits from .exe/.bat/.cmd extensions;
            # fstat has no filename. Preserve every other mode/identity field.
            execute_bits = stat_module.S_IXUSR | stat_module.S_IXGRP | stat_module.S_IXOTH
            return replace(self, mode=self.mode & ~execute_bits) == replace(
                opened, mode=opened.mode & ~execute_bits
            )
        return self == opened


@dataclass(frozen=True)
class CanonicalPathIdentity:
    """Case-normalized canonical identity used for de-duplication/locking."""

    key: str
    canonical_path: Path


@dataclass(frozen=True)
class WorkspaceLeafIdentity:
    """A lexical leaf plus captured parent/object identities.

    ``leaf_path`` deliberately has a canonical real parent and an unresolved
    final component.  Moving it therefore moves the link/junction object, not
    the object it points at.
    """

    root: Path
    leaf_path: Path
    relative_path: str
    parent_identity: NodeIdentity
    leaf_identity: NodeIdentity
    is_link_object: bool
    is_directory: bool


def is_link_object(path: Path) -> bool:
    """Return whether ``path`` is a symlink or Windows reparse object."""

    try:
        if path.is_symlink():
            return True
        if os.name != "nt":
            return False
        attributes = getattr(path.stat(follow_symlinks=False), "st_file_attributes", 0)
        return bool(int(attributes) & _WINDOWS_REPARSE_POINT_ATTRIBUTE)
    except OSError as error:
        raise _identity_failure("failed to inspect workspace path identity") from error


def canonical_workspace_path_identity(
    path: Path,
    workspace_root: Path,
) -> CanonicalPathIdentity:
    """Resolve ``path`` and return one case-normalized workspace identity."""

    try:
        root = workspace_root.resolve(strict=True)
        canonical = path.resolve(strict=False)
    except OSError as error:
        raise _identity_failure("failed to resolve canonical workspace path") from error
    if not _is_within(canonical, root):
        raise ToolExecutionFailure(
            code=CMP_TOOL_OUTSIDE_WORKSPACE,
            message="canonical path identity escapes tools workspace root",
            retryable=False,
        )
    return CanonicalPathIdentity(
        key=os.path.normcase(os.path.normpath(str(canonical))),
        canonical_path=canonical,
    )


def resolve_workspace_leaf(
    workspace_root: Path,
    requested_path: str,
) -> WorkspaceLeafIdentity:
    """Resolve parents while preserving and ``lstat``-ing the lexical leaf."""

    candidate_text = str(requested_path or "").strip()
    if not candidate_text or "\x00" in candidate_text:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="path must be a non-empty string without null bytes",
            retryable=False,
        )
    try:
        root = workspace_root.resolve(strict=True)
    except OSError as error:
        raise _identity_failure("failed to resolve tools workspace root") from error

    requested = Path(candidate_text)
    candidate = requested if requested.is_absolute() else root / requested
    normalized = Path(os.path.abspath(os.path.normpath(str(candidate))))
    if normalized == root or not _is_within(normalized, root):
        raise ToolExecutionFailure(
            code=CMP_TOOL_OUTSIDE_WORKSPACE,
            message="resolved path escapes tools workspace root",
            retryable=False,
        )

    lexical_parent = normalized.parent
    _reject_link_ancestors(lexical_parent, root)
    try:
        real_parent = lexical_parent.resolve(strict=True)
    except FileNotFoundError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=(
                f"path does not exist: {candidate_text}. "
                "Check the exact path with list_dir or glob_files."
            ),
            retryable=False,
        ) from error
    except OSError as error:
        raise _identity_failure("failed to resolve workspace path parent") from error
    if not _is_within(real_parent, root):
        raise ToolExecutionFailure(
            code=CMP_TOOL_OUTSIDE_WORKSPACE,
            message="workspace path parent escapes tools workspace root",
            retryable=False,
        )

    leaf_path = real_parent / normalized.name
    try:
        parent_stat = real_parent.stat(follow_symlinks=False)
        leaf_stat = leaf_path.lstat()
        # Judge and mutate the on-disk name: an 8.3 alias such as JENNY~1 must
        # not reach the reserved-path checks as a different spelling.
        leaf_path = real_parent / _on_disk_leaf_name(real_parent, normalized.name, leaf_stat)
    except FileNotFoundError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=(
                f"path does not exist: {candidate_text}. "
                "Check the exact path with list_dir or glob_files."
            ),
            retryable=False,
        ) from error
    except OSError as error:
        raise _identity_failure("failed to inspect workspace mutation leaf") from error

    link_object = is_link_object(leaf_path)
    return WorkspaceLeafIdentity(
        root=root,
        leaf_path=leaf_path,
        relative_path=leaf_path.relative_to(root).as_posix(),
        parent_identity=NodeIdentity.from_stat(parent_stat),
        leaf_identity=NodeIdentity.from_stat(leaf_stat),
        is_link_object=link_object,
        is_directory=not link_object and stat_module.S_ISDIR(leaf_stat.st_mode),
    )


def revalidate_workspace_leaf(identity: WorkspaceLeafIdentity) -> None:
    """Fail closed if the captured parent or leaf object changed."""

    _reject_link_ancestors(identity.leaf_path.parent, identity.root)
    try:
        parent_now = NodeIdentity.from_stat(
            identity.leaf_path.parent.stat(follow_symlinks=False)
        )
        leaf_now = NodeIdentity.from_stat(identity.leaf_path.lstat())
    except OSError as error:
        raise _identity_failure("workspace mutation leaf changed before use") from error
    leaf_matches = (
        leaf_now.same_object(identity.leaf_identity)
        if identity.is_directory
        else leaf_now == identity.leaf_identity
    )
    if not parent_now.same_object(identity.parent_identity) or not leaf_matches:
        raise _identity_failure("workspace mutation leaf changed before use")
    if is_link_object(identity.leaf_path) != identity.is_link_object:
        raise _identity_failure("workspace mutation leaf type changed before use")


def normalize_workspace_store_parts(
    value: str | Path | Sequence[str] | None,
) -> tuple[str, ...]:
    """Normalize an opaque store reference without touching the filesystem."""

    if value is None:
        return ()
    raw_values = (str(value),) if isinstance(value, (str, Path)) else tuple(map(str, value))
    parts: list[str] = []
    for raw in raw_values:
        normalized = raw.replace("\\", "/")
        pure = PurePosixPath(normalized)
        if pure.is_absolute() or normalized.startswith("//"):
            raise _store_name_failure("workspace store name must be relative")
        for part in pure.parts:
            if part in {"", "."}:
                continue
            if part == ".." or "\x00" in part:
                raise _store_name_failure("workspace store name contains traversal")
            if _unsafe_store_component(part):
                raise _store_name_failure("workspace store name contains an unsafe component")
            parts.append(part)
    if len(parts) > _MAX_STORE_PATH_DEPTH or sum(
        len(part.encode("utf-8")) for part in parts
    ) > _MAX_STORE_PATH_CHARS:
        raise _store_cap_failure("workspace store reference exceeds path bounds")
    return tuple(parts)


def bounded_workspace_store_limit(value: int, ceiling: int) -> int:
    """Validate a store operation cap without accepting coercive values."""

    if not isinstance(value, int) or isinstance(value, bool):
        raise _store_cap_failure("workspace store limit is invalid")
    if value < 0 or value > ceiling:
        raise _store_cap_failure("workspace store limit exceeds configured bound")
    return value


def _reject_link_ancestors(parent: Path, root: Path) -> None:
    try:
        relative = parent.relative_to(root)
    except ValueError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_OUTSIDE_WORKSPACE,
            message="workspace path parent escapes tools workspace root",
            retryable=False,
        ) from error
    current = root
    for part in relative.parts:
        current = current / part
        try:
            if is_link_object(current):
                raise _identity_failure(
                    "workspace mutation path contains a symlink or reparse point"
                )
        except FileNotFoundError as error:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="workspace mutation path parent does not exist",
                retryable=False,
            ) from error


def _on_disk_leaf_name(real_parent: Path, name: str, leaf_stat: os.stat_result) -> str:
    """Return an existing leaf's on-disk spelling without dereferencing it.

    Windows accepts 8.3 aliases (``JENNY~1`` for ``.jenny``, or any short name
    set with ``fsutil file setshortname``), so every leaf is expanded rather
    than only names containing ``~``.  Neither lookup follows a reparse point
    at the leaf: a link keeps its own name.  POSIX has no aliases.
    """

    if os.name != "nt":
        return name
    expected = NodeIdentity.from_stat(leaf_stat)
    long_path = _windows_long_path(real_parent / name)
    if long_path is not None:
        candidate = os.path.basename(long_path)
        if candidate and _is_same_leaf(real_parent / candidate, expected):
            return candidate
    # GetLongPathNameW can fail past MAX_PATH; fall back to the directory
    # listing and fail closed unless exactly one entry is the captured object.
    try:
        with os.scandir(real_parent) as entries:
            matches = [
                entry.name
                for entry in entries
                if _is_same_leaf(Path(entry.path), expected)
            ]
    except OSError as error:
        raise _identity_failure("failed to read workspace mutation leaf name") from error
    exact = [match for match in matches if match.casefold() == name.casefold()]
    if len(exact) == 1:
        return exact[0]
    if len(matches) == 1:
        return matches[0]
    raise _identity_failure("failed to read workspace mutation leaf name")


def _is_same_leaf(path: Path, expected: NodeIdentity) -> bool:
    try:
        return NodeIdentity.from_stat(os.lstat(path)).same_object(expected)
    except OSError:
        return False


def _windows_long_path(path: Path) -> str | None:
    import ctypes  # Windows-only API, loaded only on Windows.
    from ctypes import wintypes  # Windows-only definitions.

    get_long_path = ctypes.WinDLL("kernel32", use_last_error=True).GetLongPathNameW
    get_long_path.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
    get_long_path.restype = wintypes.DWORD
    capacity = 1_024
    for _attempt in range(2):
        buffer = ctypes.create_unicode_buffer(capacity)
        length = get_long_path(str(path), buffer, capacity)
        if length == 0:
            return None
        if length < capacity:
            return buffer.value
        capacity = length + 1
    return None


def _unsafe_store_component(part: str) -> bool:
    try:
        encoded = part.encode("utf-8")
    except UnicodeEncodeError:
        return True
    if len(encoded) > _MAX_STORE_COMPONENT_CHARS or part.rstrip(" .") != part:
        return True
    if any(not character.isprintable() or character in '<>:"|?*' for character in part):
        return True
    stem = part.split(".", 1)[0].casefold()
    return stem in {"con", "prn", "aux", "nul"} or (
        stem[:-1] in {"com", "lpt"} and stem[-1:] in "123456789"
    )


def _is_within(path: Path, root: Path) -> bool:
    try:
        return os.path.commonpath(
            (os.path.normcase(str(path)), os.path.normcase(str(root)))
        ) == os.path.normcase(str(root))
    except ValueError:
        return False


def _identity_failure(message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_IO_FAILED, message=message, retryable=True)


def _store_name_failure(message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_IO_FAILED, message=message, retryable=False)


def _store_cap_failure(message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_CAP_EXCEEDED, message=message, retryable=False)


__all__ = [
    "CanonicalPathIdentity",
    "NodeIdentity",
    "WorkspaceLeafIdentity",
    "bounded_workspace_store_limit",
    "canonical_workspace_path_identity",
    "is_link_object",
    "is_network_path",
    "is_outside_network_path",
    "leads_to_other_pc",
    "lexically_outside",
    "link_leads_to_other_pc",
    "normalize_workspace_store_parts",
    "resolve_workspace_leaf",
    "revalidate_workspace_leaf",
]
