"""Paths that file tools never change because git runs or reads programs from them.

``.git`` holds the config and the default hooks (JB-339). A repository can keep its hooks in an
ordinary folder instead, named by ``core.hooksPath`` (husky uses ``.husky``), and Jenny's own Commit
and Push run them (JB-362). The command sandbox refuses the same places when it writes back
(``services/execution/sandbox-protected-paths.js``). A hook manager installed as a hook reads its
commands from a tracked file, so that file is refused too, but only once the hook is there
(JB-380). The sandbox does not refuse those; its change review marks them as run on this PC.
What a hook runs from the project itself (``npm test``, a ``package.json`` script) stays writable:
refusing that would refuse ordinary work.
"""

from __future__ import annotations

import os
import re
from collections import deque
from collections.abc import Iterator
from pathlib import Path

from sidecar.ai.config import read_environment_value

_GIT_SEGMENT = re.compile(r"(?:\.git|git~\d+)", re.IGNORECASE)
_HUSKY_SEGMENT = re.compile(r"(?:\.husky|husky~\d+)", re.IGNORECASE)
_SECTION = re.compile(r'^\[\s*([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\]\s*(.*)$')
_PAIR = re.compile(r"^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$")
_MAX_CONFIG_BYTES = 1024 * 1024
_MAX_POINTER_BYTES = 4096
_MAX_CONFIG_FILES = 16
_MAX_HOOK_BYTES = 64 * 1024
_HOOK_NAMES = (
    "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-push", "pre-merge-commit",
    "post-merge", "post-checkout", "post-rewrite", "pre-rebase",
)
_EXTENSIONS = ("yml", "yaml", "toml", "json")
# What a manager's hook script says, and the files it takes its commands from.
_HOOK_MANAGERS: tuple[tuple[re.Pattern[str], tuple[str, ...]], ...] = (
    (
        re.compile(r"pre[-_]commit(?:\.com|\s+hook-impl|\s+run)|-m\s*pre_commit"),
        (".pre-commit-config.yaml", ".pre-commit-config.yml"),
    ),
    (
        re.compile(r"lefthook"),
        tuple(
            f"{folder}{dot}lefthook{local}.{extension}"
            for folder, dot in (("", ""), ("", "."), (".config/", ""))
            for local in ("", "-local") for extension in _EXTENSIONS
        ),
    ),
    (re.compile(r"overcommit"), (".overcommit.yml", ".local-overcommit.yml")),
    (
        re.compile(r"lint-staged"),
        (
            ".lintstagedrc",
            *(f".lintstagedrc.{end}" for end in (*_EXTENSIONS, "js", "mjs", "cjs")),
            *(f"lint-staged.config.{end}" for end in ("js", "mjs", "cjs", "ts", "mts", "cts")),
        ),
    ),
)

# A config of another name, as the installed hook says it: `hook-impl --config=ci/hooks.yaml`.
_HOOK_CONFIG = re.compile(r"""--config[=\s]+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"')]+))""")


def _parts(path: str) -> list[str]:
    """The path's parts as Windows reads them: no stream suffix, no trailing dot or space."""
    folded = (part.partition(":")[0].rstrip(" .") for part in path.replace("\\", "/").split("/"))
    return [part.casefold() for part in folded if part]


def _read_small(path: Path, limit: int) -> str:
    try:
        if not path.is_file() or path.stat().st_size > limit:
            return ""
        return path.read_text(encoding="utf-8-sig", errors="replace")  # git skips a BOM too
    except (OSError, ValueError):
        return ""


def _checkout(root: Path) -> tuple[Path, Path, Path] | None:
    """The checkout holding ``root``: its top folder, its git dir and the shared git dir."""
    for top in (root, *root.parents):
        entry = top / ".git"
        if entry.is_dir():
            return top, entry, entry
        pointer = _read_small(entry, _MAX_POINTER_BYTES).strip()
        if pointer.lower().startswith("gitdir:"):
            git_dir = top / pointer[len("gitdir:"):].strip()
            common = _read_small(git_dir / "commondir", _MAX_POINTER_BYTES).strip()
            return top, git_dir, git_dir / common if common else git_dir
    return None


def _value(raw: str, following: Iterator[str]) -> str:
    """A config value as git reads it: quotes open anywhere, ``;`` or ``#`` outside them ends it.

    A backslash at the end of the line carries the value onto the next of ``following``; one at the
    end of a comment does not.
    """
    out: list[str] = []
    quoted = False
    chars = iter(raw)
    while (char := next(chars, None)) is not None:
        if char == "\\":
            escaped = next(chars, None)
            if escaped is None:
                chars = iter(next(following, ""))
            else:
                out.append(escaped)
        elif char == '"':
            quoted = not quoted
        elif char in ";#" and not quoted:
            break
        else:
            out.append(char)
    return "".join(out).strip()


def _config_paths(text: str) -> tuple[list[str], list[str]]:
    """The ``core.hooksPath`` and include values of one config file; git itself is never run."""
    hooks: list[str] = []
    includes: list[str] = []
    section = ""
    lines = iter(text.splitlines())
    for raw in lines:
        line = raw.strip()
        header = _SECTION.match(line)
        if header:
            section, line = header[1].casefold(), header[2]
        pair = _PAIR.match(line)
        if not pair:
            continue
        key = pair[1].casefold()
        value = _value(pair[2], lines)
        if section == "core" and key == "hookspath":
            hooks.append(value)
        elif section in {"include", "includeif"} and key == "path":
            includes.append(value)
    return hooks, includes


def _below_root(root: Path, base: Path, value: str) -> list[str]:
    """``value`` as folded parts under ``root``; empty when it is the root itself or outside it."""
    try:
        target = Path(os.path.realpath(base / Path(value).expanduser()))
        relative = os.path.relpath(target, root)
    except (OSError, RuntimeError, ValueError):
        return []
    parts = _parts(relative)
    return [] if relative.split(os.sep)[0] == ".." else parts


def _hook_folder(top: Path, value: str) -> list[Path]:
    """The folder ``core.hooksPath`` names, unless reading it would sign in to another computer."""
    try:
        folder = top / Path(value).expanduser()
    except RuntimeError:  # `~name` with no such user
        return []
    elsewhere = str(folder).startswith(("\\\\", "//")) and not str(top).startswith(("\\\\", "//"))
    return [] if elsewhere else [folder]


def _manager_files(folders: list[Path]) -> set[str]:
    """The config files of the hook managers whose hooks are installed in ``folders``."""
    files: set[str] = set()
    for folder in dict.fromkeys(folders):
        for name in _HOOK_NAMES:
            script = _read_small(folder / name, _MAX_HOOK_BYTES)
            if script:
                managed = [names for says, names in _HOOK_MANAGERS if says.search(script)]
                files.update(*managed)
                if managed:
                    files.update("".join(found) for found in _HOOK_CONFIG.findall(script))
    return files


def configured_git_places(root: Path) -> list[list[str]]:
    """The folders and files below ``root`` that its git config names, as folded parts."""
    root = Path(os.path.realpath(root))
    checkout = _checkout(root)
    if checkout is None:
        return []
    top, git_dir, common_dir = checkout
    places = [_below_root(root, top, str(git_dir)), _below_root(root, top, str(common_dir))]
    home = Path(os.path.expanduser("~"))
    xdg = Path(read_environment_value("XDG_CONFIG_HOME") or home / ".config")
    queue = deque([
        xdg / "git" / "config", home / ".gitconfig", common_dir / "config",
        common_dir / "config.worktree", git_dir / "config.worktree",
    ])
    seen: set[Path] = set()
    hook_folders = [common_dir / "hooks", top / ".husky"]
    while queue and len(seen) < _MAX_CONFIG_FILES:
        file = queue.popleft()
        if file in seen:
            continue
        seen.add(file)
        hooks, includes = _config_paths(_read_small(file, _MAX_CONFIG_BYTES))
        places.extend(_below_root(root, top, value) for value in hooks if value)
        for value in filter(None, hooks):
            hook_folders.extend(_hook_folder(top, value))
        for value in filter(None, includes):
            places.append(_below_root(root, file.parent, value))
            queue.append(file.parent / Path(value).expanduser())
    places.extend(_below_root(root, top, name) for name in sorted(_manager_files(hook_folders)))
    return [place for place in places if place]


def git_protected_place(
    path: str,
    root: Path | None = None,
    *,
    places: list[list[str]] | None = None,
    or_holds_one: bool = False,
) -> str | None:
    """Where git would find ``path``, worded for a refusal; None when a file tool may change it.

    ``or_holds_one`` also refuses a folder above such a place: a move to ``tools`` brings
    ``tools/hooks`` with it. A batch reads ``places`` once (``configured_git_places``).
    """
    parts = _parts(path)
    if any(_GIT_SEGMENT.fullmatch(part) for part in parts):
        return "under .git"
    hooks = "in a folder Git runs hooks or reads settings from"
    if any(_HUSKY_SEGMENT.fullmatch(part) for part in parts):
        return hooks
    if places is None:
        places = configured_git_places(root) if root and parts else []
    for place in places:
        if parts[:len(place)] == place or (or_holds_one and place[:len(parts)] == parts):
            return hooks
    return None
