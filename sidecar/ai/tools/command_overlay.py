"""The project environment one agent command receives (row 224 slice 0.2).

Electron answers each command's ``runtime.operation`` check with an optional
``command_overlay: {version: 1, env, unset?}``. It is held for that one call only: it is never
part of the chat request's execution context, so it is not fingerprinted, stored with
an approval or a continuation, logged or returned in a tool result.

Electron already dropped credential-shaped and code-steering names (``PATH`` included).
This module checks the shape again and refuses to let an overlay replace a name the
shell harness sets for safety, whatever the sender did. ``unset`` names variables a
project setup script removed: they leave the command's base environment, under the
same protected-name rule.

``container`` (row 224 Track D) is present when the owner's setting sends agent commands
into the project's open dev container: ``{program, args, root, folder}``, the start of the
owner's ``devcontainer exec`` command, the project folder on this PC and the same folder
inside. The command then runs under the container's ``sh``; nothing of this PC's
environment goes in with it.
"""

from __future__ import annotations

import ntpath
import os
import posixpath
import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

COMMAND_OVERLAY_KEY = "command_overlay"
COMMAND_OVERLAY_VERSION = 1
MAX_OVERLAY_VARS = 256
MAX_VALUE_BYTES = 8 * 1024
MAX_OVERLAY_BYTES = 64 * 1024
_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}\Z")
_REQUIRED_FIELDS = frozenset({"version", "env"})
_FIELDS = _REQUIRED_FIELDS | {"unset", "container"}
_CONTAINER_FIELDS = frozenset({"program", "args", "root", "folder"})
MAX_CONTAINER_ARGS = 600
MAX_CONTAINER_ARG_CHARS = 16 * 1024
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_CD_SCRIPT = 'cd "$1" && shift && exec "$@"'
# Names a command's environment keeps from the harness or the base, compared without
# case: the search path, the loader and interpreter hooks, and the profile locations.
_PROTECTED = frozenset({
    "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "SHELL", "IFS", "ENV",
    "BASH_ENV", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR",
    "NODEFAULTCURRENTDIRECTORYINEXEPATH", "PAGER", "GIT_PAGER", "GIT_EDITOR",
    "GIT_SEQUENCE_EDITOR", "GIT_TERMINAL_PROMPT", "GIT_EXTERNAL_DIFF", "GCM_INTERACTIVE",
    "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "NODE_OPTIONS", "NODE_PATH",
    # The rest mirrors Electron's code-steering list (services/workspace-exec-context.js),
    # so a name it would drop is dropped here too.
    "ZDOTDIR", "PROMPT_COMMAND", "PSMODULEPATH", "PYTHONINSPECT", "PERL5OPT", "PERL5LIB",
    "PERLLIB", "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS",
    "CLASSPATH", "LUA_INIT", "EDITOR", "VISUAL", "BROWSER", "HOMEDRIVE", "HOMEPATH",
    "GNUPGHOME", "SSH_ASKPASS", "PYTHONUSERBASE", "PYTHONSAFEPATH", "SSL_CERT_FILE",
    "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "GCONV_PATH", "LOCPATH", "DOTNET_STARTUP_HOOKS",
})
_PROTECTED_PREFIXES = (
    "JENNY_", "LD_", "DYLD_", "GIT_", "XDG_", "NPM_CONFIG_", "PIP_", "CARGO_",
    "RUSTC_WRAPPER", "RUSTFLAGS", "OPENSSL_", "CORECLR_", "COR_",
)


class CommandOverlay(dict[str, str]):
    """The variables to set, plus the names to remove from the base (``unset``)."""

    unset: tuple[str, ...] = ()
    container: dict[str, Any] | None = None

    def __init__(
        self, env: Mapping[str, str] | None = None, unset: tuple[str, ...] = (),
        container: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(env or {})
        self.unset = tuple(unset)
        self.container = dict(container) if container else None

    def __bool__(self) -> bool:
        return len(self) > 0 or bool(self.unset) or self.container is not None

    def to_wire(self) -> dict[str, Any]:
        wire: dict[str, Any] = {"version": COMMAND_OVERLAY_VERSION, "env": dict(self)}
        if self.unset:
            wire["unset"] = list(self.unset)
        if self.container is not None:
            wire["container"] = {**self.container, "args": list(self.container["args"])}
        return wire


_current: ContextVar[CommandOverlay | None] = ContextVar("command_overlay", default=None)


def _protected(name: str) -> bool:
    upper = name.upper()
    return upper in _PROTECTED or upper.startswith(_PROTECTED_PREFIXES)


def _validated_unset(value: Any, kept: Mapping[str, str]) -> tuple[str, ...]:
    if not isinstance(value, list) or len(value) > MAX_OVERLAY_VARS:
        raise ValueError("command overlay is malformed")
    if any(not isinstance(name, str) or _NAME.match(name) is None for name in value):
        raise ValueError("command overlay is malformed")
    # A name the overlay also sets is set; a protected name is never removed.
    fold = str.upper if os.name == "nt" else str
    taken = {fold(name) for name in kept}
    names: list[str] = []
    for name in value:
        if _protected(name) or fold(name) in taken:
            continue
        taken.add(fold(name))
        names.append(name)
    return tuple(names)


def _plain(value: Any, limit: int) -> bool:
    return (
        isinstance(value, str) and 0 < len(value) <= limit
        and _CONTROL.search(value) is None
    )


def _validated_container(value: Any) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != _CONTAINER_FIELDS:
        raise ValueError("command overlay is malformed")
    args = value["args"]
    folder = value["folder"]
    if (
        not _plain(value["program"], MAX_CONTAINER_ARG_CHARS)
        or not os.path.isabs(value["program"])
        or not isinstance(args, list)
        or not 1 <= len(args) <= MAX_CONTAINER_ARGS
        or any(
            not isinstance(arg, str) or len(arg) > MAX_CONTAINER_ARG_CHARS or "\0" in arg
            for arg in args
        )
        or not _plain(value["root"], 4096)
        or not os.path.isabs(value["root"])
        or not _plain(folder, 1024)
        or not folder.startswith("/")
        or ".." in folder.split("/")
    ):
        raise ValueError("command overlay is malformed")
    return {
        "program": value["program"], "args": tuple(args), "root": value["root"], "folder": folder,
    }


def validate_command_overlay(value: Any) -> CommandOverlay:
    """Return the overlay's variables, or raise ``ValueError`` for any other shape."""

    if (
        not isinstance(value, dict)
        or not _REQUIRED_FIELDS <= set(value) <= _FIELDS
        or value.get("version") != COMMAND_OVERLAY_VERSION
        or isinstance(value.get("version"), bool)
    ):
        raise ValueError("command overlay is malformed")
    env = value.get("env")
    if not isinstance(env, dict) or len(env) > MAX_OVERLAY_VARS:
        raise ValueError("command overlay is malformed")
    total = 0
    for name, item in env.items():
        if (
            not isinstance(name, str)
            or not isinstance(item, str)
            or _NAME.match(name) is None
            or "\0" in item
        ):
            raise ValueError("command overlay is malformed")
        size = len(item.encode("utf-8", "surrogatepass"))
        total += len(name) + size
        if size > MAX_VALUE_BYTES or total > MAX_OVERLAY_BYTES:
            raise ValueError("command overlay is malformed")
    kept = {name: item for name, item in env.items() if not _protected(name)}
    if os.name == "nt":
        # Windows names are case-insensitive: of two spellings the later one is the value.
        by_upper = {name.upper(): name for name in kept}
        kept = {name: item for name, item in kept.items() if by_upper[name.upper()] == name}
    return CommandOverlay(
        kept, _validated_unset(value.get("unset", []), kept),
        _validated_container(value.get("container")),
    )


def split_command_overlay(
    envelope: object, *, hosted: bool,
) -> tuple[object, CommandOverlay | None]:
    """Split a call's trusted envelope into the context and its validated overlay.

    Raises ``ValueError`` for a malformed overlay, and for any overlay on a hosted
    worker, which never takes a host environment for a command.
    """
    if not isinstance(envelope, dict) or COMMAND_OVERLAY_KEY not in envelope:
        return envelope, None
    if hosted:
        raise ValueError("a hosted worker takes no command overlay")
    rest = {key: item for key, item in envelope.items() if key != COMMAND_OVERLAY_KEY}
    return rest, validate_command_overlay(envelope[COMMAND_OVERLAY_KEY]) or None


@contextmanager
def scoped_command_overlay(env: Mapping[str, str] | None) -> Iterator[None]:
    """Bind the overlay to the current tool call."""

    overlay = env if isinstance(env, CommandOverlay) else CommandOverlay(env)
    token = _current.set(overlay if overlay else None)
    try:
        yield
    finally:
        _current.reset(token)


def has_command_overlay() -> bool:
    return bool(_current.get())


def container_command_argv(command: str, cwd: object) -> list[str] | None:
    """The program and arguments that run ``command`` in the open dev container, or None.

    ``cwd`` is the command's folder on this PC. Inside the project it becomes the same
    folder in the container; anywhere else the command starts in the workspace folder.
    """

    overlay = _current.get()
    container = overlay.container if overlay else None
    if container is None:
        return None
    head = [container["program"], *container["args"]]
    inner = ["sh", "-c", command]
    paths = ntpath if os.name == "nt" else posixpath
    try:
        relative = paths.relpath(paths.normcase(str(cwd)), paths.normcase(container["root"]))
    except ValueError:  # another drive
        return [*head, *inner]
    parts = [part for part in relative.replace("\\", "/").split("/") if part not in ("", ".")]
    if not parts or ".." in parts:
        return [*head, *inner]
    # The folder's own spelling, not the case-folded one: the container's names keep their case.
    spelled = str(cwd).replace("\\", "/").rstrip("/").split("/")[-len(parts):]
    folder = container["folder"].rstrip("/") + "/" + "/".join(spelled)
    return [*head, "sh", "-c", _CD_SCRIPT, "sh", folder, *inner]


def in_container() -> bool:
    overlay = _current.get()
    return overlay is not None and overlay.container is not None


def apply_command_overlay(env: dict[str, str]) -> dict[str, str]:
    """Apply the current call's overlay to ``env`` in place and return it.

    Names the project's setup script removed leave first; then its variables are set.
    """

    overlay = _current.get()
    if not overlay:
        return env
    if os.name == "nt":
        # Windows names are case-insensitive: the overlay's spelling replaces any other.
        spellings = {name.upper(): name for name in env}
        for name in (*overlay.unset, *overlay):
            existing = spellings.get(name.upper())
            if existing is not None and (existing != name or name in overlay.unset):
                del env[existing]
    else:
        for name in overlay.unset:
            env.pop(name, None)
    env.update(overlay)
    return env


__all__ = [
    "COMMAND_OVERLAY_KEY", "CommandOverlay", "apply_command_overlay", "container_command_argv",
    "has_command_overlay", "in_container",
    "scoped_command_overlay", "split_command_overlay", "validate_command_overlay",
]
