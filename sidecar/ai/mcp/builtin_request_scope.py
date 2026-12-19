"""Trusted per-call authority binding for the reusable builtin MCP process."""

from __future__ import annotations

import hashlib
import os
import threading
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from types import TracebackType
from typing import Any

from sidecar.ai.error_codes import CMP_TOOL_COMMAND_ABORTED, CMP_TOOL_INVALID_PATH
from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
from sidecar.ai.tools import contracts as _contracts
from sidecar.ai.tools import hosted_file_io as _hosted_file_io
from sidecar.ai.tools import workspace_mutation_journal_store as _workspace_mutation_journal_store
from sidecar.ai.tools import workspace_retention as _workspace_retention
from sidecar.ai.tools.builtins.knowledge.roots import scoped_knowledge_tools
from sidecar.ai.tools.builtins.skills import scoped_skill_tool
from sidecar.ai.tools.workspace import WorkspaceGuard

TRUSTED_EXECUTION_CONTEXT_KEY = "_jenny_execution_context"
_REQUIRED_FIELDS = frozenset({
    "schema_version", "authority_revision", "project_id", "root_path", "root_id",
    "root_revision", "device_id", "inode", "tool_policy_snapshot", "knowledge_roots",
})
# ``spill_tag``: the chat's 12-hex tag, added by the sidecar after admission so the tool
# process names its spills for that chat (JB-038); never the chat id itself.
_OPTIONAL_FIELDS = frozenset({"skills_config", "spill_tag", "general_scratch_root"})
_MAX_KNOWLEDGE_ROOTS = 32
_SPILL_TAG_CHARS = 12
# One journal store per (recovery root, workspace root): its commit hook is bound
# to that workspace, so a store is never shared across project roots.
_JOURNAL_STORES: dict[tuple[str, str], Any] = {}
_JOURNAL_STORES_LOCK = threading.Lock()
_MAX_JOURNAL_STORES = 32


def _is_spill_tag(value: str) -> bool:
    """12 lowercase hex: the form ``tool_result_files.session_spill_tag`` makes."""
    return len(value) == _SPILL_TAG_CHARS and all(ch in "0123456789abcdef" for ch in value)


def _invalid() -> _contracts.ToolExecutionFailure:
    return _contracts.ToolExecutionFailure(
        code=CMP_TOOL_INVALID_PATH,
        message="trusted tool execution context is malformed",
        retryable=False,
    )


def split_call_overlay(carrier: dict[str, object], host_config: Any, split: Any) -> Any:
    """Take the per-call command overlay off the trusted envelope in ``carrier``.

    ``split(envelope, hosted=...)`` returns the envelope without it and the overlay, or
    raises ``ValueError``; the envelope left behind has the shape this module checks.
    """
    if TRUSTED_EXECUTION_CONTEXT_KEY not in carrier:
        return None
    try:
        envelope, overlay = split(
            carrier[TRUSTED_EXECUTION_CONTEXT_KEY], hosted=_hosted(host_config),
        )
    except ValueError:
        raise _invalid() from None
    carrier[TRUSTED_EXECUTION_CONTEXT_KEY] = envelope
    return overlay


def _hosted(host_config: Any) -> bool:
    mode = host_config.get("host_mode") if isinstance(host_config, dict) else getattr(
        host_config, "host_mode", None
    )
    return mode == "server"


@dataclass
class BuiltinRequestScope:
    workspace: WorkspaceGuard
    workspace_device_id: str | None
    workspace_inode: str | None
    knowledge_roots: tuple[str, ...]
    skills_config: dict[str, Any] | None
    hosted: bool
    # Bound for the call by builtin_server.py (tool_result_files.bind_spill_tag).
    spill_tag: str = ""
    _stack: ExitStack = field(default_factory=ExitStack, init=False, repr=False)

    def __enter__(self) -> "BuiltinRequestScope":
        try:
            self._stack.enter_context(scoped_knowledge_tools(self.knowledge_roots))
            self._stack.enter_context(scoped_skill_tool(self.skills_config))
            self._stack.enter_context(_hosted_file_io.scoped_hosted_file_io(
                str(self.workspace.root) if self.workspace.root is not None else None,
                enabled=self.hosted,
                expected_device_id=self.workspace_device_id,
                expected_inode=self.workspace_inode,
            ))
        except BaseException:
            # A failed enter never reaches __exit__, so the ContextVars already
            # pushed would leak into the next request (tool review C6 #4).
            self._stack.close()
            raise
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self._stack.__exit__(exc_type, exc_value, traceback)


def normalized_path(path: Path) -> str:
    """The one normalizer for request roots and the root boundary."""
    return os.path.normcase(os.path.normpath(str(path)))


def _root_id(path: Path) -> str:
    identity = str(path).lower() if os.name == "nt" else str(path)
    return "root_" + hashlib.sha256(identity.encode()).hexdigest()[:24]


def _boundary(host_config: Any) -> tuple[bool, str | None]:
    """(whether a root boundary is set, the boundary resolved at worker start)."""
    if not isinstance(host_config, dict) or host_config.get("hosted_root_boundary") is None:
        return False, None
    resolved = host_config.get("hosted_root_boundary_resolved")
    return True, resolved if isinstance(resolved, str) and resolved else None


def _bound_workspace(
    value: dict[str, Any], host_config: Any = None,
) -> tuple[WorkspaceGuard, str | None, str | None]:
    root_path = value.get("root_path")
    root_id = value.get("root_id")
    device_id = value.get("device_id")
    inode = value.get("inode")
    if root_path is None:
        if any(item is not None for item in (root_id, device_id, inode)):
            raise _invalid()
        return WorkspaceGuard(None), None, None
    boundary_set, boundary = _boundary(host_config)
    if boundary_set and (boundary is None or device_id is None):
        # I2: with a boundary, every request root carries its pair, on every platform.
        raise _invalid()
    if (
        not isinstance(root_path, str)
        or not root_path.strip()
        or not Path(root_path).is_absolute()
        or not isinstance(root_id, str)
        or not root_id.strip()
        or ((device_id is None) != (inode is None))
        or (
            device_id is not None
            and (not isinstance(device_id, str) or not device_id.isdigit() or int(device_id) < 1)
        )
        or (
            inode is not None
            and (not isinstance(inode, str) or not inode.isdigit() or int(inode) < 1)
        )
    ):
        raise _invalid()
    try:
        raw_root = Path(root_path)
        resolved_root = raw_root.resolve(strict=True)
        status = resolved_root.stat()
    except (OSError, RuntimeError):
        raise _invalid() from None
    if (
        not resolved_root.is_dir()
        or normalized_path(raw_root) != normalized_path(resolved_root)
        or root_id != _root_id(resolved_root)
        or (
            device_id is not None
            and (str(status.st_dev) != device_id or str(status.st_ino) != inode)
        )
    ):
        raise _invalid()
    if boundary is not None and normalized_path(resolved_root.parent) != normalized_path(
        Path(boundary)
    ):
        raise _invalid()  # I2: only a direct child of the boundary.
    workspace = WorkspaceGuard(str(resolved_root))
    if (
        workspace.root is None
        or normalized_path(workspace.root) != normalized_path(resolved_root)
    ):
        raise _invalid()
    return workspace, device_id, inode


def _attach_recovery_owner(workspace: WorkspaceGuard, host_config: Any) -> None:
    """Rebind trusted profile services to the verified per-call workspace."""
    if workspace.root is None or not isinstance(host_config, dict):
        return
    snapshot_root = host_config.get("pre_change_snapshot_root")
    workspace.pre_change_snapshot_root = snapshot_root if isinstance(snapshot_root, str) else None
    recovery_root = host_config.get("workspace_recovery_root")
    if not isinstance(recovery_root, str) or not recovery_root.strip():
        return
    root = workspace.root
    store = _journal_store(recovery_root, root)
    # A reusable process can interleave live turns across project roots. Never
    # reconcile on call admission: that would interrupt another active journal.
    workspace.mutation_journal = MutationChangeSetLifecycle(store, root)


def _journal_store(recovery_root: str, root: Path) -> Any:
    """Reuse the store for this recovery/workspace root pair (built on first use)."""
    key = (recovery_root, str(root))
    with _JOURNAL_STORES_LOCK:
        store = _JOURNAL_STORES.get(key)
        if store is not None:
            return store
    store = _workspace_mutation_journal_store.WorkspaceMutationJournalStore.from_version_root(
        recovery_root
    )
    store.on_commit = lambda *_ids: _workspace_retention.run_recovery_maintenance(store, root)
    with _JOURNAL_STORES_LOCK:
        if len(_JOURNAL_STORES) >= _MAX_JOURNAL_STORES:
            _JOURNAL_STORES.clear()
        return _JOURNAL_STORES.setdefault(key, store)


def builtin_request_scope(
    arguments: object, *, legacy_workspace: WorkspaceGuard, host_config: Any,
    scratch_file_tool: bool = False,
) -> BuiltinRequestScope | None:
    if not isinstance(arguments, dict) or TRUSTED_EXECUTION_CONTEXT_KEY not in arguments:
        return None
    value = arguments.get(TRUSTED_EXECUTION_CONTEXT_KEY)
    if (
        not isinstance(value, dict)
        or not _REQUIRED_FIELDS.issubset(value)
        or set(value) - _REQUIRED_FIELDS - _OPTIONAL_FIELDS
        or value.get("schema_version") != 1
    ):
        raise _invalid()
    workspace, device_id, inode = _bound_workspace(value, host_config)
    scratch = value.get("general_scratch_root")
    if scratch is not None:
        if (
            _hosted(host_config) or _boundary(host_config)[0] or workspace.root is not None
            or value.get("project_id") != "project_general" or not isinstance(scratch, str)
            or not Path(scratch).is_absolute() or Path(scratch).parent.name != "general-scratch"
            or Path(scratch).name in {"", ".", ".."}
        ):
            raise _invalid()
        # Electron creates the directory only after admitting a typed file operation.
        if scratch_file_tool:
            workspace, device_id, inode = _bound_workspace(
                {**value, "root_path": scratch, "root_id": _root_id(Path(scratch))}, host_config,
            )
    _attach_recovery_owner(workspace, host_config)
    raw_roots = value.get("knowledge_roots")
    if (
        not isinstance(raw_roots, list)
        or len(raw_roots) > _MAX_KNOWLEDGE_ROOTS
        or any(not isinstance(item, str) or not item.strip() for item in raw_roots)
    ):
        raise _invalid()
    skills_config = value.get("skills_config")
    if skills_config is not None and not isinstance(skills_config, dict):
        raise _invalid()
    spill_tag = value.get("spill_tag", "")
    if not isinstance(spill_tag, str) or (spill_tag and not _is_spill_tag(spill_tag)):
        raise _invalid()
    return BuiltinRequestScope(
        workspace=workspace,
        workspace_device_id=device_id,
        workspace_inode=inode,
        knowledge_roots=tuple(item.strip() for item in raw_roots),
        skills_config=dict(skills_config) if isinstance(skills_config, dict) else None,
        hosted=_hosted(host_config),
        spill_tag=spill_tag,
    )


_WORKSPACE_MUTATION_LOCKS_GUARD = threading.Lock()
_WORKSPACE_MUTATION_LOCKS: dict[str, threading.RLock] = {}


@contextmanager
def acquire_mutation_lock_interruptible(
    workspace: WorkspaceGuard, *, abort_event: threading.Event | None = None
):
    """Serialize workspace mutations while honoring cancellation."""
    if workspace.root is None:
        yield
        return
    key = normalized_path(workspace.root.resolve())
    with _WORKSPACE_MUTATION_LOCKS_GUARD:
        lock = _WORKSPACE_MUTATION_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _WORKSPACE_MUTATION_LOCKS[key] = lock
    while True:
        if abort_event is not None and abort_event.is_set():
            raise _contracts.ToolExecutionFailure(
                code=CMP_TOOL_COMMAND_ABORTED,
                message=(
                    "Tool call was cancelled while waiting for another "
                    "workspace edit to finish."
                ),
                retryable=False,
            )
        if lock.acquire(timeout=0.1):
            break
    try:
        if abort_event is not None and abort_event.is_set():
            raise _contracts.ToolExecutionFailure(
                code=CMP_TOOL_COMMAND_ABORTED,
                message=(
                    "Tool call was cancelled while waiting for another "
                    "workspace edit to finish."
                ),
                retryable=False,
            )
        yield
    finally:
        lock.release()


__all__ = [
    "TRUSTED_EXECUTION_CONTEXT_KEY", "acquire_mutation_lock_interruptible",
    "builtin_request_scope", "normalized_path", "split_call_overlay",
]
