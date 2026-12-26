"""``load_skill`` builtin: read a skill's SKILL.md body server-side.

The context builder's skill index (``sidecar/ai/context/builder_skills.py``)
advertises bundled/user/project skills the model may want to load. Those
scope roots live outside the tools workspace root -- bundled skills ship
under the app root (``services/main/runtime-service-composition.js``), and
user/project scope roots are resolved independently in
``sidecar.ai.container._resolve_skill_scopes``. ``WorkspaceGuard`` confines
every filesystem tool to the workspace root (``sidecar/ai/tools/workspace.py``),
so a model advertised an indexed skill has no tool that can actually reach
its SKILL.md. This module is the dedicated, workspace-guard-free read path
for exactly that file: it resolves strictly against the configured skill
scope roots, never against the tools workspace root or an arbitrary path.
An optional ``reference`` reads one ``references/<file>.md`` beside that
SKILL.md, bounded the same way and confined to the skill's own directory.
"""

from __future__ import annotations

import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

from sidecar.ai.context.context_io import (
    discover_skill_files,
    is_real_project_skills_root,
    read_bounded_context_text,
)
from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_SKILL_NOT_FOUND,
)
from sidecar.ai.tools.builtins.filesystem_common import refuse_sensitive_read
from sidecar.ai.tools.config_utils import config_value
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard

# Mirrors MAX_SKILL_FILE_BYTES in builder_shared.py: the tool's read bound
# should never be looser than what the context builder itself would load.
MAX_SKILL_FILE_BYTES = 15 * 1024
MAX_SKILL_FILES = 128
MAX_SKILL_DISCOVERY_ENTRIES = 2_048
MAX_SKILL_DEPTH = 8
MAX_SKILL_DISCOVERY_SECONDS = 0.5
MAX_AVAILABLE_SKILL_HINTS = 32
SKILL_FILENAME = "SKILL.md"
# Matches sidecar.ai.container._resolve_skill_scopes' candidate order exactly
# -- both the set of valid scope names and the precedence used when a caller
# omits `scope`.
SCOPE_PRECEDENCE: tuple[str, ...] = ("bundled", "user", "project")
# One or more safe directory segments, matching the bounded recursive catalog
# used by the context builder. Backslashes and dot-prefixed segments are not
# accepted, so the identifier is stable across platforms.
_SAFE_NAME_RE = re.compile(
    rf"^[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_][A-Za-z0-9._-]*){{0,{MAX_SKILL_DEPTH - 1}}}$"
)
# Exactly one file segment under the skill's ``references/`` directory; matched
# with ``fullmatch`` so a trailing newline cannot slip past the anchor.
_REFERENCE_RE = re.compile(r"references/[A-Za-z0-9_][A-Za-z0-9._-]{0,63}\.md")


@dataclass(frozen=True)
class _SkillScopeRoot:
    scope: str
    root: Path
    enabled: bool


_scope_roots: tuple[_SkillScopeRoot, ...] = ()
_disabled_skill_ids: frozenset[str] = frozenset()
_operation_skill_state: ContextVar[
    tuple[tuple[_SkillScopeRoot, ...], frozenset[str]] | None
] = ContextVar("operation_skill_state", default=None)


def _active_skill_state() -> tuple[tuple[_SkillScopeRoot, ...], frozenset[str]]:
    return _operation_skill_state.get() or (_scope_roots, _disabled_skill_ids)


def _scope_roots_from_config(config: Any | None) -> tuple[_SkillScopeRoot, ...]:
    """The one reading of the ``skills_<scope>_root`` / ``_enabled`` keys.

    A scope is enabled only on a literal ``True`` (a missing key defaults to
    enabled), exactly like ``sidecar.ai.context.builder_skills.resolve_skill_scopes``:
    a value the prompt side treats as disabled (``None``, ``"false"``, ``1``)
    must not leave the tool able to read that scope.
    """
    roots: list[_SkillScopeRoot] = []
    for scope_name in SCOPE_PRECEDENCE:
        raw_root = config_value(config, f"skills_{scope_name}_root")
        if not isinstance(raw_root, str) or not raw_root.strip():
            continue
        roots.append(
            _SkillScopeRoot(
                scope=scope_name,
                root=Path(raw_root).expanduser(),
                enabled=config_value(config, f"skills_{scope_name}_enabled", True) is True,
            )
        )
    return tuple(roots)


def _disabled_ids_from_config(config: Any | None) -> frozenset[str]:
    raw_disabled = config_value(config, "skills_disabled_ids", ())
    if not isinstance(raw_disabled, (list, tuple)):
        return frozenset()
    return frozenset(
        item.strip() for item in raw_disabled if isinstance(item, str) and item.strip()
    )


@contextmanager
def scoped_skill_tool(config: Any | None) -> Iterator[None]:
    """Bind trusted request-local skill roots without changing startup globals."""

    if config is None:
        roots = tuple(root for root in _scope_roots if root.scope != "project")
        disabled = _disabled_skill_ids
    else:
        roots = _scope_roots_from_config(config)
        disabled = _disabled_ids_from_config(config)
    token = _operation_skill_state.set((roots, disabled))
    try:
        yield
    finally:
        _operation_skill_state.reset(token)


def configure_skill_tool(config: Any | None) -> None:
    """Cache the load_skill scope roots from runtime config.

    Reads the same ``skills_<scope>_root`` / ``skills_<scope>_enabled`` keys
    ``sidecar.ai.container._resolve_skill_scopes`` reads, so this tool can
    only ever read a skill the context builder actually advertised.
    """
    global _disabled_skill_ids, _scope_roots  # noqa: PLW0603
    _scope_roots = _scope_roots_from_config(config)
    _disabled_skill_ids = _disabled_ids_from_config(config)


def _reset_skill_tool_state() -> None:
    """Test helper: clear module-level configuration between tests."""
    global _disabled_skill_ids, _scope_roots  # noqa: PLW0603
    _scope_roots = ()
    _disabled_skill_ids = frozenset()


def _candidate_scopes(requested_scope: str | None) -> tuple[_SkillScopeRoot, ...]:
    scope_roots, _disabled = _active_skill_state()
    if requested_scope is None:
        return scope_roots
    return tuple(scope_root for scope_root in scope_roots if scope_root.scope == requested_scope)


def _usable_root(scope_root: _SkillScopeRoot) -> bool:
    if not scope_root.enabled or not scope_root.root.exists():
        return False
    # JB-455: the project's folder comes with the repository, which may have made it a link.
    return scope_root.scope != "project" or is_real_project_skills_root(scope_root.root)


def _skill_dir_names(scope_root: _SkillScopeRoot) -> list[str]:
    if not _usable_root(scope_root):
        return []
    discovery = discover_skill_files(
        scope_root.root,
        max_depth=MAX_SKILL_DEPTH,
        max_entries=MAX_SKILL_DISCOVERY_ENTRIES,
        max_files=MAX_SKILL_FILES,
        max_seconds=MAX_SKILL_DISCOVERY_SECONDS,
    )
    names: list[str] = []
    _roots, disabled_ids = _active_skill_state()
    for skill_path in discovery.files:
        try:
            relative = skill_path.relative_to(scope_root.root.resolve(strict=True))
        except (OSError, ValueError):
            continue
        name = relative.parent.as_posix()
        if f"{scope_root.scope}/{name}" not in disabled_ids:
            names.append(name)
    return names


def _available_skill_labels() -> list[str]:
    scope_roots, disabled_ids = _active_skill_state()
    labels: list[str] = []
    for scope_root in scope_roots:
        for name in _skill_dir_names(scope_root):
            label = f"{scope_root.scope}/{name}"
            if label not in disabled_ids and label not in labels:
                labels.append(label)
            if len(labels) >= MAX_AVAILABLE_SKILL_HINTS:
                return labels
    return labels


def _resolve_skill_path(scope_root: _SkillScopeRoot, name: str) -> Path | None:
    """Resolve ``<scope_root>/<nested name>/SKILL.md`` within the scope root."""
    if not _usable_root(scope_root):
        return None
    try:
        resolved_root = scope_root.root.resolve(strict=True)
    except OSError:
        return None
    candidate_dir = scope_root.root / name
    try:
        resolved_dir = candidate_dir.resolve(strict=True)
    except OSError:
        return None
    try:
        relative_dir = resolved_dir.relative_to(resolved_root)
    except ValueError:
        return None
    if relative_dir.as_posix() != name:
        return None
    skill_path = resolved_dir / SKILL_FILENAME
    return skill_path if skill_path.is_file() else None


def _validated_reference(raw_reference: object) -> str | None:
    """Check the optional ``reference`` argument before any filesystem access."""
    if raw_reference is None or raw_reference == "":
        return None
    if not isinstance(raw_reference, str) or not _REFERENCE_RE.fullmatch(raw_reference):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=(
                f"invalid skill reference {raw_reference!r}: expected references/<file>.md "
                "(one file name of letters, digits, '.', '_' or '-' under the skill's "
                "references/ directory; no '..', subdirectory, backslash or absolute path)"
            ),
            retryable=False,
        )
    return raw_reference


def _resolve_reference_path(
    scope_root: _SkillScopeRoot, name: str, skill_path: Path, reference: str
) -> Path:
    """Resolve ``<skill dir>/<reference>`` and keep it inside the skill directory."""
    skill_dir = skill_path.parent  # already resolved by _resolve_skill_path
    missing = ToolExecutionFailure(
        code=CMP_TOOL_SKILL_NOT_FOUND,
        message=(
            f"unknown skill reference {reference!r} for {scope_root.scope}/{name}. "
            "Load only the references/<file>.md paths named in that skill's SKILL.md."
        ),
        retryable=False,
    )
    # The directory is checked before the file so a link pointing outside
    # the skill is refused without probing what exists at its target.
    for candidate in ((skill_dir / reference).parent, skill_dir / reference):
        try:
            resolved = candidate.resolve(strict=True)
        except (OSError, RuntimeError):
            raise missing from None
        if not resolved.is_relative_to(skill_dir):
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    f"skill reference {reference!r} for {scope_root.scope}/{name} "
                    "resolves outside the skill directory"
                ),
                retryable=False,
            )
    if not resolved.is_file():
        raise missing
    return resolved


def load_skill_tool(
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> ToolHandlerResult:
    # Skills live in scope roots outside the tools workspace root by design;
    # WorkspaceGuard has nothing to authorize here.

    raw_name = arguments.get("name")
    name = raw_name.strip() if isinstance(raw_name, str) else ""
    if not name or not _SAFE_NAME_RE.match(name):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=(
                f"invalid skill name {name!r}: expected the bounded relative skill id "
                "shown in the Available Skills index"
            ),
            retryable=False,
        )

    raw_scope = arguments.get("scope")
    stripped_scope = raw_scope.strip() if isinstance(raw_scope, str) else ""
    requested_scope: str | None = stripped_scope or None
    if requested_scope is not None and requested_scope not in SCOPE_PRECEDENCE:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"invalid scope {requested_scope!r}: expected one of {SCOPE_PRECEDENCE}",
            retryable=False,
        )
    reference = _validated_reference(arguments.get("reference"))

    _scope_roots_for_call, disabled_ids = _active_skill_state()
    for scope_root in _candidate_scopes(requested_scope):
        if f"{scope_root.scope}/{name}" in disabled_ids:
            continue
        skill_path = _resolve_skill_path(scope_root, name)
        if skill_path is None:
            continue
        if reference is not None:
            reference_path = _resolve_reference_path(scope_root, name, skill_path, reference)
            # The read re-checks containment against the skill directory, not the
            # whole scope, so a link swapped in after validation cannot reach a
            # sibling skill (Astra W2 F2).
            return _read_skill(
                scope_root, name, reference_path, reference=reference,
                authorized_root=skill_path.parent,
            )
        return _read_skill(scope_root, name, skill_path)

    # The failure below lists "scope/name" labels, so a label copied into name loads
    # too (row 129, B5). Only after the plain lookup: a nested skill id wins.
    label_scope, _, label_name = name.partition("/")
    if requested_scope is None and label_name and label_scope in SCOPE_PRECEDENCE:
        return load_skill_tool({**arguments, "name": label_name, "scope": label_scope}, workspace)

    available = _available_skill_labels()
    hint = (
        f" Available skills: {', '.join(available)}. Pass one of these as name."
        if available
        else " No skills are currently indexed."
    )
    raise ToolExecutionFailure(
        code=CMP_TOOL_SKILL_NOT_FOUND,
        message=f"unknown skill {name!r}.{hint}",
        retryable=False,
    )


def _read_skill(
    scope_root: _SkillScopeRoot,
    name: str,
    skill_path: Path,
    *,
    reference: str | None = None,
    authorized_root: Path | None = None,
) -> ToolHandlerResult:
    refuse_sensitive_read(skill_path, scope_root.root, reference or "")
    read_result = read_bounded_context_text(
        skill_path,
        authorized_root=scope_root.root if authorized_root is None else authorized_root,
        max_bytes=MAX_SKILL_FILE_BYTES,
        truncate=True,
    )
    if read_result.text is None:
        target = f"skill {name!r}"
        if reference is not None:
            target = f"skill reference {reference!r} of {name!r}"
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"failed to read {target}: {read_result.reason or 'unknown error'}",
            retryable=True,
        )
    output = read_result.text
    if read_result.truncated:
        output += f"\n\n[skill content truncated at {MAX_SKILL_FILE_BYTES} bytes]"
    metadata: dict[str, object] = {
        "scope": scope_root.scope,
        "name": name,
        "truncated": read_result.truncated,
    }
    if reference is not None:
        metadata["reference"] = reference
    return ToolHandlerResult(output=output, metadata=metadata)
