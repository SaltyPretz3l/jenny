"""Keep the project's Git settings as they were while a helper's command runs (JB-618).

A helper's worktree shares ``config`` and ``hooks`` with the project. ``helper_command_guard``
refuses Git commands that change something, but a script the helper starts can still write those
files, and Git would later run what they name for the user, long after the worktree is gone. So they
are read before the command and compared after it. What changed is put back, and the changed file
stays beside it as ``<name>.from-helper``, which Git never runs: the user may have changed it in the
same minutes.
Settings that only say which branch follows which (``git push -u``) may change.
The Git folder itself, the folders above it and the submodules' Git folders are watched too: a link
in the place of one would lead Git, and what is put back here, somewhere else (JB-656, JB-658).
A submodule's Git folder that was not there before is set aside whole: Git would use it, with its
config and hooks, when the user sets that submodule up (JB-685).
A link to another PC is told from its text and never followed, which would sign in there (JB-691).

This is no sandbox: a command runs as the user and can write anywhere else.
"""

from __future__ import annotations

import glob
import logging
import os
import re
import stat
import threading
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field, replace
from functools import partial
from pathlib import Path
from typing import Any

from sidecar.ai.tools.builtins.git_process import _git_dirs
from sidecar.ai.tools.workspace_path_identity import link_leads_to_other_pc
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)

ASIDE = ".from-helper"
_MAX_FILE_BYTES = 16 * 1024 * 1024  # a hook can be a program
_MAX_KEPT_BYTES = 4 * _MAX_FILE_BYTES
_MAX_MODULE_FOLDERS = 1024
_SECTION = re.compile(r'^\[([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]$')
_SETTING = re.compile(r"^([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$")
# branch.<name>.<key> that names no program, server or option of another command.
_FOLLOWS = {"remote": re.compile(r"[\w.-]+"), "merge": re.compile(r"refs/[\w./-]+")}

_Spot = tuple[str, tuple[int, int] | None]  # where a folder leads, and which folder that is


@dataclass
class _Modules:
    """What stood in the project's ``modules`` folder before the command."""

    git_dirs: list[Path] = field(default_factory=list)  # their insides are Git's, but for `modules`
    folders: list[Path] = field(default_factory=list)  # every folder looked into, these included
    seen: set[Path] = field(default_factory=set)  # every folder and link, looked into or not
    whole: bool = True  # all of it was read, so one that is not in `seen` is new


@dataclass
class _Kept:
    files: dict[Path, bytes | None]
    unread: set[Path]  # there, but it could not be read, so it cannot be put back either
    base: Path  # the Git folder they belong to: without it nothing is written
    hooks: list[Path] = field(default_factory=list)
    # Where each file really is, so one swapped for a link is noticed, whatever it holds.
    at: dict[Path, tuple[str, bool]] = field(default_factory=dict)
    folders: dict[Path, _Spot] = field(default_factory=dict)  # the outer ones first
    modules: _Modules | None = None
    users: int = 0


_LOCK = threading.Lock()
# One reading per project folder while any helper command runs there, so that a command that starts
# while another one's change is in place does not take that change for the user's.
_KEPT: dict[str, _Kept] = {}


def _read(path: Path) -> bytes | None:
    try:
        with path.open("rb") as handle:
            data = handle.read(_MAX_FILE_BYTES + 1)
    except (FileNotFoundError, NotADirectoryError):
        return None
    if len(data) > _MAX_FILE_BYTES:
        raise OSError("file is too large to keep")
    return data


# Folders that no link takes to another PC, found in one pass over the kept files. Used under
# `_LOCK`.
_ON_THIS_PC: set[Path] = set()


def _is_link(path: Path) -> bool:
    try:
        found = os.lstat(path)
    except FileNotFoundError:
        return False
    except OSError:
        return True  # unknown: the full look decides
    return stat.S_ISLNK(found.st_mode) or bool(getattr(found, "st_reparse_tag", 0))


def _off_this_pc(path: Path) -> str:
    """What stands for *path* when a link takes it to another PC, else ''. A project that is itself
    on a share stays readable."""
    anchor = Path(path.anchor)
    if path.parent not in _ON_THIS_PC and not link_leads_to_other_pc(path.parent, anchor):
        _ON_THIS_PC.add(path.parent)
    if path.parent in _ON_THIS_PC and not _is_link(path):
        return ""
    if not link_leads_to_other_pc(path, anchor):
        return ""
    try:
        return f"another PC: {os.readlink(path)}"
    except OSError:
        return "another PC"  # by a link above it


def _place(path: Path) -> tuple[str, bool]:
    """Where *path* leads, and whether the same file also has another name.

    A link to a file with the same bytes would let the helper change them later, with its file
    tools, which nothing here watches (JB-638).
    """
    if elsewhere := _off_this_pc(path):
        return elsewhere, False
    try:
        shared = path.is_file() and path.stat().st_nlink > 1
    except OSError:
        shared = False
    return os.path.normcase(os.path.realpath(path)), shared


def _node(path: Path, *, follow: bool = True) -> tuple[int, int] | None:
    try:
        found = os.stat(path, follow_symlinks=follow)
    except OSError:
        return None
    return found.st_dev, found.st_ino


def _spot(folder: Path) -> _Spot:
    if elsewhere := _off_this_pc(folder):
        return elsewhere, None
    return os.path.normcase(os.path.realpath(folder)), _node(folder)


def _hook_files(hooks: Path) -> list[Path]:
    if _off_this_pc(hooks):
        return []
    try:
        with os.scandir(hooks) as entries:
            names = sorted(
                entry.name for entry in entries if not entry.is_dir(follow_symlinks=False))
    except (FileNotFoundError, NotADirectoryError):
        return []
    return [hooks / name for name in names if not name.endswith((".sample", ASIDE))]


def _keep(
    base: Path, paths: list[Path], hooks: list[Path], folders: list[Path],
    modules: _Modules | None = None,
) -> _Kept:
    kept = _Kept({}, set(), base, hooks, folders={folder: _spot(folder) for folder in folders},
                 modules=modules)
    size = 0
    for path in paths:
        if _off_this_pc(path):
            kept.at[path] = _place(path)
            kept.unread.add(path)
            continue
        if path.is_dir():
            continue
        kept.at[path] = _place(path)
        try:
            data = _read(path)
            size += len(data or b"")
            if size > _MAX_KEPT_BYTES:
                raise OSError("too many bytes to keep")
            kept.files[path] = data
        except OSError as error:
            kept.unread.add(path)
            _warn("helper_git_not_kept", error)
    return kept


def _warn(event: str, error: Exception) -> None:
    logger.warning("%s error_type=%s", event, type(error).__name__)


def _folders_in(folder: Path) -> tuple[list[Path], list[Path]]:
    """The folders in *folder* and the links there. What was set aside before is neither."""
    folders: list[Path] = []
    links: list[Path] = []
    with os.scandir(folder) as entries:
        for entry in entries:
            if entry.name.endswith(ASIDE):
                continue
            if entry.is_symlink():
                links.append(folder / entry.name)
            elif entry.is_dir(follow_symlinks=False):
                folders.append(folder / entry.name)
    return folders, links


def _modules(common: Path) -> _Modules:
    """The Git folders of the submodules, and every folder on the way to them. A ``git status`` in
    the project starts a Git in each submodule, which reads that one's config and hooks."""
    found = _Modules()
    top = common / "modules"
    if _off_this_pc(top):
        found.seen.add(top)
        return found
    waiting = [top] if top.is_dir() else []
    while waiting:
        folder = waiting.pop()
        found.seen.add(folder)
        if len(found.folders) >= _MAX_MODULE_FOLDERS:
            _warn("helper_git_modules_not_kept", OSError("too many submodules to keep"))
            found.whole = False
            break
        try:
            inside, links = _folders_in(folder)
        except OSError as error:
            _warn("helper_git_module_not_read", error)
            found.whole = False
            continue
        found.folders.append(folder)
        if os.path.lexists(folder / "HEAD"):
            found.git_dirs.append(folder)
            # a submodule's own submodules
            inside, links = ([path for path in paths if path.name == "modules"]
                             for paths in (inside, links))
        found.seen.update(links)
        waiting += inside
    return found


def _new_modules(kept: _Kept, stuck: set[Path]) -> list[Path]:
    """The outermost folders and links in ``modules`` that were not there before the command."""
    before = kept.modules
    if before is None or not before.whole:
        return []
    new: list[Path] = []
    top = kept.base / "modules"
    waiting = [top] if os.path.lexists(top) else []
    looked_into, git_dirs = set(before.folders), set(before.git_dirs)
    while waiting:
        folder = waiting.pop()
        if folder not in before.seen:
            new.append(folder)
        elif folder in looked_into and folder not in stuck:
            try:
                inside = [path for paths in _folders_in(folder) for path in paths]
            except OSError as error:
                _warn("helper_git_module_not_read", error)
                continue
            waiting += [path for path in inside
                        if folder not in git_dirs or path.name == "modules"]
    return new


def _take(git_dir: Path, common: Path, root: Path) -> tuple[_Kept, _Kept]:
    """What the project shares with every worktree, and what is this worktree's own."""
    _ON_THIS_PC.clear()
    modules = _modules(common)
    # Also the folders that are no Git folder yet: a few files would make one of any of them.
    git_dirs = [common, *modules.folders]
    # A submodule may itself be called `hooks`: its Git folder holds a HEAD and an index, no hooks.
    hooks = [one / "hooks" for one in git_dirs if one / "hooks" not in modules.git_dirs]
    # A `commondir` in the project's own Git folder would make Git read another folder's config.
    names = ("config", "config.worktree", "commondir", "info/attributes")
    files = [one / name for one in git_dirs for name in names]
    files += [file for folder in hooks for file in _hook_files(folder)]
    infos = [one / "info" for one in git_dirs]
    watched = [*reversed(common.parents), common, *modules.folders, *hooks, *infos]
    own = [git_dir / name for name in ("config.worktree", "commondir", "gitdir")]
    return (
        _keep(common, files, hooks, watched, modules),
        _keep(git_dir, [*own, root / ".git"], [], [git_dir.parent, git_dir]),
    )


def _settings(data: bytes | None) -> set[tuple[str, str, str, str]] | None:
    """Every setting of a plainly written config file, or None for one written any other way."""
    found: set[tuple[str, str, str, str]] = set()
    section = ("", "")
    try:
        lines = (data or b"").decode("utf-8").splitlines()
    except UnicodeDecodeError:
        return None
    for line in map(str.strip, lines):
        if not line or line[0] in "#;":
            continue
        if header := _SECTION.match(line):
            section = (header[1].lower(), header[2] or "")
        elif (setting := _SETTING.match(line)) and not line.endswith("\\"):
            found.add((*section, setting[1].lower(), setting[2] or ""))
        else:
            return None
    return found


def _only_follows(before: bytes | None, after: bytes | None) -> bool:
    old, new = _settings(before), _settings(after)
    if old is None or new is None:
        return False
    # Git reads the name of no remote as a folder, and a push there runs that folder's hooks.
    remotes = {".", *(name for section, name, _key, _value in new if section == "remote")}
    return all(
        section == "branch" and key in _FOLLOWS and _FOLLOWS[key].fullmatch(value)
        and (key != "remote" or value in remotes)
        for section, _name, key, value in old ^ new
    )


def _plain_bytes(path: Path) -> bytes | None:
    """What an ordinary file holds; None for anything else. No link is followed."""
    try:
        if not stat.S_ISREG(os.lstat(path).st_mode) or _is_link(path):
            return None
        return _read(path)
    except OSError:
        return None


def _set_aside(path: Path) -> None:
    """Move *path* beside itself. What was set aside before may be the user's own version, so only
    the same bytes are written over."""
    aside = path.with_name(path.name + ASIDE)
    if os.path.lexists(aside):
        data = _plain_bytes(path)
        kept = [aside, *path.parent.glob(f"{glob.escape(path.name)}.????????{ASIDE}")]
        aside = next((one for one in kept if data is not None and _plain_bytes(one) == data),
                     path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}{ASIDE}"))
    os.replace(path, aside)


def _restore(path: Path, before: bytes | None) -> None:
    if before is None:
        _set_aside(path)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fresh = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    fresh.write_bytes(before)
    program = os.name != "nt" and path.parent.name == "hooks"
    if program:
        fresh.chmod(0o755)
    if os.path.lexists(path):
        _set_aside(path)
    try:
        os.replace(fresh, path)
    except OSError:  # a scanner holds the new file: never leave the project without its config
        with path.open("xb") as handle:
            handle.write(before)
        if program:
            path.chmod(0o755)
        with suppress(OSError):
            fresh.unlink()


def _elsewhere(kept: _Kept, folder: Path) -> bool:
    """Whether something else stands where *folder* was. One that is only gone is no such thing,
    except the Git folder: a new one with nothing but a config would be no repository."""
    now, before = _spot(folder), kept.folders[folder]
    return now[0] != before[0] or (folder == kept.base and now[1] != before[1])


def _return_folder(folder: Path, node: tuple[int, int] | None) -> None:
    """Set aside what stands in the folder's place, and move the real one back when it is still
    beside it or where the link led. No other link is followed: one may lead to another PC."""
    led_to = [] if _off_this_pc(folder) else [Path(os.path.realpath(folder))]
    if os.path.lexists(folder):
        _set_aside(folder)
    with os.scandir(folder.parent) as entries:
        beside = [Path(entry.path) for entry in entries]
    real = next((path for path in (*beside, *led_to)
                 if node is not None and _node(path, follow=False) == node), None)
    if real is not None:
        os.replace(real, folder)


def _return_folders(kept: _Kept) -> tuple[list[str], set[Path]]:
    """The names of the folders put back, and the folders where nothing may be written now."""
    changed: list[str] = []
    for folder, (_led_to, node) in kept.folders.items():
        if _elsewhere(kept, folder):
            changed.append(_tried(folder.name, partial(_return_folder, folder, node)))
    return changed, {folder for folder in kept.folders if _elsewhere(kept, folder)}


def _put_back(kept: _Kept) -> list[str]:
    _ON_THIS_PC.clear()  # the command may have put links there
    changed, stuck = _return_folders(kept)
    if kept.base in stuck:
        return [*changed, f"{kept.base.name}, which could not be put back"]
    changed += [_tried(folder.name, partial(_set_aside, folder))
                for folder in _new_modules(kept, stuck)]
    hooks = [file for folder in kept.hooks if folder not in stuck for file in _hook_files(folder)]
    for path in dict.fromkeys([*kept.files, *hooks]):
        if path in kept.unread or path.parent in stuck:
            continue
        before = kept.files.get(path)
        if path not in kept.at:  # a new hook: there is nothing to compare it with (JB-637)
            changed.append(_tried(path.name, partial(_set_aside, path)))
            continue
        moved = _place(path) != kept.at[path]
        try:
            after = b"" if _off_this_pc(path) else _read(path)
        except OSError:
            after = b""
        if after == before and not moved:
            continue
        if path.name == "config" and not moved and _only_follows(before, after):
            kept.files[path] = after
            continue
        changed.append(_tried(path.name, partial(_restore, path, before)))
    return changed


def _tried(name: str, put_back: Callable[[], None]) -> str:
    """One file that cannot be put back must not keep the others as they are."""
    try:
        put_back()
    except OSError as error:
        _warn("helper_git_put_back_failed", error)
        return f"{name}, which could not be put back"
    return name


@contextmanager
def _watching(root: Path) -> Iterator[list[str]]:
    """Yields the names of what was put back, filled in at the end."""
    changed: list[str] = []
    try:
        git_dir, common = (Path(os.path.abspath(path)) for path in _git_dirs(root))
    except (OSError, UnicodeDecodeError, ValueError) as error:
        _warn("helper_git_not_found", error)
        yield changed
        return
    key = os.path.normcase(str(common))
    with _LOCK:
        shared, own = _take(git_dir, common, root)
        shared = _KEPT.setdefault(key, shared)
        shared.users += 1
    try:
        yield changed
    finally:
        with _LOCK:
            try:
                changed += _put_back(shared)
                if git_dir.is_dir():  # else the worktree is gone, and stays gone
                    changed += _put_back(own)
            except OSError as error:
                changed.append("a file that could not be put back")
                _warn("helper_git_put_back_failed", error)
            finally:
                shared.users -= 1
                if not shared.users:
                    _KEPT.pop(key, None)


def _worktree_command(request_context: Any, tool_id: str) -> bool:
    write = getattr(getattr(request_context, "runtime_helper", None), "write", None)
    return tool_id == "run_command" and getattr(write, "kind", "") == "worktree"


def run_with_git_kept(request_context: Any, tool_id: str, dispatch: Any) -> Any:
    """``dispatch()``; for a helper's command, with the project's Git settings put back after it."""
    root = getattr(getattr(request_context, "execution_context", None), "root_path", None)
    if not root or not _worktree_command(request_context, tool_id):
        return dispatch()
    with _watching(Path(root)) as changed:
        result = dispatch()
    names = ", ".join(dict.fromkeys(changed))
    if not names:
        return result
    log_event(
        logger, logging.WARNING, component="ai.router", event="ai.router.helper_git_put_back",
        message="A helper's command changed the project's Git settings; they were put back.",
        status="recovered", data={"files": names},
    )
    return replace(result, output=(
        f"{result.output}\n\nThis command changed the project's own Git settings or hooks "
        f"({names}). They were put back, and the changed files kept as *{ASIDE}. "
        "Say so in your report."
    ))


__all__ = ["ASIDE", "run_with_git_kept"]
