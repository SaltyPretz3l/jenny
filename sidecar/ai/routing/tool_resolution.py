"""Tool resolution helpers extracted from router.py."""

from __future__ import annotations

import logging
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

from sidecar.ai.context.builder import (
    looks_like_current_info_request,
    request_skill_config_fields,
)
from sidecar.ai.execution_policy import (
    ELECTRON_TOOL_BRIDGE_SERVER_NAME,
    desktop_policy_is_enforced,
)
from sidecar.ai.host_policy import host_execution_worker_enabled
from sidecar.ai.routing.request_safety import current_request_safety, resolve_safety_mode
from sidecar.ai.tools.assembly import (
    RUNTIME_UNAVAILABLE_REASON,
    AssembledToolEntry,
    ToolAssemblyContext,
    tool_preference_set,
)
from sidecar.ai.tools.assembly import (
    assemble_tool_contract as _assemble_tool_contract,
)
from sidecar.ai.tools.catalog import (
    BUILTIN_MCP_SERVER_NAME,
    MANAGED_SIDECAR_SURFACE,
    build_tool_catalog,
    electron_owned_manifest_entries,
    manifest_tool_entry,
)
from sidecar.ai.tools.tool_search import hidden_unexposed_tool_names, runtime_child_tools_offered
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)


def _request_scoped_config(config: Any, request_context: ChatRequestContext | None) -> Any:
    execution = getattr(request_context, "execution_context", None)
    if execution is None:
        return config
    scratch_root = (
        getattr(execution, "general_scratch_root", None)
        if execution.root_path is None
        else None
    )
    effective_root = execution.root_path or scratch_root
    changes: dict[str, Any] = {
        "tools_workspace_root": effective_root,
        "agent_workspace_root": effective_root,
        "tool_policy_snapshot": execution.tool_policy_snapshot,
        "tools_knowledge_enabled": bool(execution.knowledge_roots),
        "knowledge_roots": execution.knowledge_roots,
        **request_skill_config_fields(execution),
    }
    try:
        scoped = replace(config, **changes)
    except TypeError:
        scoped = SimpleNamespace(**{**vars(config), **changes})
    if scratch_root:
        try:
            object.__setattr__(scoped, "general_scratch_only", True)
        except (AttributeError, TypeError):
            scoped = SimpleNamespace(**{**vars(scoped), "general_scratch_only": True})
    return scoped


def _config_bool(config: Any, key: str) -> bool:
    value = getattr(config, key, None)
    if isinstance(value, bool):
        return value
    if isinstance(config, dict):
        raw_value = config.get(key)
        if isinstance(raw_value, bool):
            return raw_value
    return False


_RUNTIME_CHILD_TOOL_NAMES = frozenset({"session_spawn", "session_wait", "session_result"})
# Owner decision 2026-11-10 (tool review, row 129): no chat called these in a month and
# ``delegate`` does the same job in one call, so they are no longer offered. The runtime
# behind them stays; ``JENNY_ENABLE_RUNTIME_CHILD_TOOLS=1`` offers them again (the flag
# lives in ``tool_search.RUNTIME_CHILD_TOOLS_FLAG``).


def _electron_bridge_runtime_descriptors(
    config: Any, *, runtime_children_enabled: bool = False,
) -> tuple[Any, ...]:
    """Bridge descriptors for every Electron-owned tool the config enables.

    Derived from the manifest instead of a hand-maintained name list. A tool
    without a runtime descriptor keeps ``runtime_registered=False``, and
    assembly refuses that before any other gate -- so an omitted tool is
    invisible to the model even though Electron registers and executes it, with
    no error anywhere. ``ask_user`` fell through exactly that hole while the
    plan-mode prompt was instructing the model to call it.
    """
    sandbox = desktop_policy_is_enforced(config)
    if not _config_bool(config, "electron_tool_bridge_enabled") and not sandbox:
        return ()
    entries = list(electron_owned_manifest_entries())
    has_run_command = any(
        str(entry.get("name") or "").strip() == "run_command" for entry in entries
    )
    if sandbox and not has_run_command:
        run_command_entry = manifest_tool_entry("run_command")
        if run_command_entry is not None:
            entries.append(run_command_entry)
    descriptors: list[Any] = []
    for entry in entries:
        name = str(entry.get("name") or "").strip()
        if not name:
            continue
        if name in _RUNTIME_CHILD_TOOL_NAMES and not (
            runtime_children_enabled and runtime_child_tools_offered()
        ):
            continue
        availability = entry.get("availability")
        config_flag = (
            str(availability.get("config_flag") or "").strip()
            if isinstance(availability, dict)
            else ""
        )
        if config_flag and not _config_bool(config, config_flag):
            continue
        input_schema = entry.get("parameters")
        descriptors.append(
            SimpleNamespace(
                name=name,
                description=str(entry.get("description") or "").strip(),
                input_schema=input_schema
                if isinstance(input_schema, dict)
                else {"type": "object", "properties": {}},
                side_effecting=entry.get("side_effecting") is True,
                # Carried for fidelity, not load-bearing: the merge in
                # build_tool_catalog keeps only server_name/runtime_registered/
                # search_hint from a runtime descriptor, so the effective
                # read_only for a manifest-known tool comes from the manifest
                # descriptor (including its per-action side effects).
                read_only=entry.get("read_only", entry.get("side_effecting") is not True),
                server_name=ELECTRON_TOOL_BRIDGE_SERVER_NAME,
                source_kind="builtin",
                tool_family=str(entry.get("tool_family") or "runtime").strip() or "runtime",
                server_tool_name=name,
            )
        )
    # ``run_command`` remains sidecar-owned for desktop compatibility. In the
    # v2 hosted profile its descriptor is redirected to the Electron bridge;
    # the builtin MCP handler is kept disabled at the direct-dispatch seam.
    if host_execution_worker_enabled(config) and "run_command" not in {
        str(item.name or "").strip() for item in descriptors
    }:
        entry = manifest_tool_entry("run_command") or {}
        descriptors.append(
            SimpleNamespace(
                name="run_command",
                description=str(entry.get("description") or "").strip(),
                input_schema=entry.get("parameters")
                if isinstance(entry.get("parameters"), dict)
                else {"type": "object", "properties": {}},
                side_effecting=True,
                read_only=False,
                server_name=ELECTRON_TOOL_BRIDGE_SERVER_NAME,
                source_kind="builtin",
                tool_family="shell",
                server_tool_name="run_command",
            )
        )
    return tuple(descriptors)


def _catalog_for_kernel(
    kernel: Any, *, config: Any | None = None, runtime_children_enabled: bool = False,
) -> tuple[Any, ...]:
    effective_config = config if config is not None else kernel._config
    runtime_descriptors = tuple(getattr(kernel._mcp_client, "available_tools", ()) or ())
    return build_tool_catalog(
        config=effective_config,
        runtime_descriptors=(
            *runtime_descriptors,
            *_electron_bridge_runtime_descriptors(
                effective_config, runtime_children_enabled=runtime_children_enabled),
        ),
    )


def engine_supports_tool_calling(kernel: Any) -> bool:
    value = getattr(kernel._engine, "supports_tool_calling", None)
    if isinstance(value, bool):
        return value
    return True


def engine_takes_pictures(kernel: Any) -> bool:
    """vision_turn.engine_supports_vision, read without importing it (imports at limit)."""
    engine = getattr(kernel, "_engine", None)
    modalities = getattr(engine, "supported_modalities", None) or ()
    if any(getattr(item, "name", None) == "VISION" for item in modalities):
        return True
    capabilities = getattr(engine, "capabilities", {})
    return isinstance(capabilities, dict) and capabilities.get("vision") is True


def engine_supports_inband_tool_calling(kernel: Any) -> bool:
    value = getattr(kernel._engine, "supports_inband_tool_calling", None)
    if isinstance(value, bool):
        return value
    return False


def tool_has_workspace(kernel: Any) -> bool:
    workspace_root = getattr(kernel._config, "tools_workspace_root", None)
    agent_workspace_root = getattr(kernel._config, "agent_workspace_root", None)
    return bool(str(workspace_root or agent_workspace_root or "").strip())


def remaining_unexposed_tool_names(resolution_context: Any | None) -> frozenset[str]:
    return hidden_unexposed_tool_names(resolution_context)


def request_tool_set(
    tool_preferences: dict[str, tuple[str, ...]] | None,
    key: str,
) -> frozenset[str]:
    return tool_preference_set(tool_preferences, key)


def _context_from_request(
    kernel: Any,
    *,
    request_context: ChatRequestContext | None,
    resolution_context: Any | None,
    enforce_mode_policy: bool,
    enforce_request_preferences: bool,
    include_deferred_tools: bool,
    lockdown_disabled_tools: frozenset[str] = frozenset(),
) -> ToolAssemblyContext:
    scoped_config = _request_scoped_config(kernel._config, request_context)
    if request_context is None:
        return ToolAssemblyContext(
            surface=MANAGED_SIDECAR_SURFACE,
            config=scoped_config,
            engine_supports_tool_calling=engine_supports_tool_calling(kernel),
            engine_supports_inband_tool_calling=engine_supports_inband_tool_calling(kernel),
        engine_supports_vision=engine_takes_pictures(kernel),
            mode=getattr(kernel._config, "mode", None),
            plan_mode=False,
            read_only=False,
            tool_preferences=None,
            resolution_context=resolution_context,
            workspace_root_present=tool_has_workspace(kernel),
            enforce_mode_policy=enforce_mode_policy,
            enforce_request_preferences=enforce_request_preferences,
            include_deferred_tools=include_deferred_tools,
            safety_mode=resolve_safety_mode(current_request_safety(), kernel._config),
        )
    tool_preferences = request_context.tool_preferences
    if request_context.session_offline_lockdown:
        source = tool_preferences if isinstance(tool_preferences, dict) else {}
        tool_preferences = {
            **source,
            "disabled_tools": tuple(sorted(
                tool_preference_set(source, "disabled_tools") | lockdown_disabled_tools
            )),
        }
    return ToolAssemblyContext(
        surface=MANAGED_SIDECAR_SURFACE,
        config=scoped_config,
        engine_supports_tool_calling=engine_supports_tool_calling(kernel),
        engine_supports_inband_tool_calling=engine_supports_inband_tool_calling(kernel),
        engine_supports_vision=engine_takes_pictures(kernel),
        mode=request_context.mode,
        plan_mode=request_context.plan_mode,
        propose_mode=request_context.propose_mode,
        read_only=request_context.read_only,
        tool_preferences=tool_preferences,
        resolution_context=resolution_context,
        workspace_root_present=(
            request_context.workspace_root_present
            if isinstance(request_context.workspace_root_present, bool)
            else tool_has_workspace(kernel)
        ),
        enforce_mode_policy=enforce_mode_policy,
        enforce_request_preferences=enforce_request_preferences,
        include_deferred_tools=include_deferred_tools,
        safety_mode=resolve_safety_mode(current_request_safety(), kernel._config),
        probe_memo=getattr(request_context, "precondition_probes", None),
    )


def assemble_tool_contract(
    kernel: Any,
    *,
    resolution_context: Any | None = None,
    request_context: ChatRequestContext | None = None,
    enforce_mode_policy: bool = True,
    enforce_request_preferences: bool = True,
    include_deferred_tools: bool = True,
):
    scoped_config = _request_scoped_config(kernel._config, request_context)
    catalog = _catalog_for_kernel(kernel, config=scoped_config,
        runtime_children_enabled=(
            getattr(request_context, "runtime_children_enabled", False) is True))
    lockdown_disabled_tools = frozenset(
        descriptor.name
        for descriptor in catalog
        if descriptor.server_name not in {
            BUILTIN_MCP_SERVER_NAME,
            ELECTRON_TOOL_BRIDGE_SERVER_NAME,
        }
    )
    contract = _assemble_tool_contract(
        catalog,
        _context_from_request(
            kernel,
            request_context=request_context,
            resolution_context=resolution_context,
            enforce_mode_policy=enforce_mode_policy,
            enforce_request_preferences=enforce_request_preferences,
            include_deferred_tools=include_deferred_tools,
            lockdown_disabled_tools=lockdown_disabled_tools,
        ),
    )
    # The handoff-only posture (offer exactly complete_session_handoff, or never offer it).
    return contract if request_context is None else request_context.restrict_tool_contract(contract)


def get_tool_schemas(kernel: Any) -> list[dict[str, Any]]:
    contract = assemble_tool_contract(
        kernel,
        enforce_mode_policy=False,
        enforce_request_preferences=False,
        include_deferred_tools=False,
    )
    return [contract.full_schema_map[name] for name in sorted(contract.full_schema_map)]


def build_full_tool_schema_map(kernel: Any) -> dict[str, dict[str, Any]]:
    contract = assemble_tool_contract(
        kernel,
        enforce_mode_policy=False,
        enforce_request_preferences=False,
        include_deferred_tools=False,
    )
    return dict(contract.full_schema_map)


def build_tool_payload(
    kernel: Any,
    resolution_context: Any | None,
    *,
    plan_mode: bool = False,
    tool_preferences: dict[str, tuple[str, ...]] | None = None,
    request_context: ChatRequestContext | None = None,
) -> list[dict[str, Any]]:
    if request_context is None and (plan_mode or tool_preferences is not None):
        request_context = ChatRequestContext(
            request_id="",
            trace_id=None,
            session_id=None,
            mode=kernel._config.mode,
            approvals_pre_granted=True,
            plan_mode=plan_mode,
            read_only=plan_mode,
            tool_preferences=tool_preferences,
            workspace_root_present=tool_has_workspace(kernel),
        )
    contract = assemble_tool_contract(
        kernel,
        resolution_context=resolution_context,
        request_context=request_context,
    )
    return list(contract.prompt_schemas)


def tool_status_entries(
    kernel: Any,
    resolution_context: Any | None = None,
    plan_mode: bool = False,
    tool_preferences: dict[str, tuple[str, ...]] | None = None,
    request_context: ChatRequestContext | None = None,
) -> tuple[Any, ...]:
    if request_context is None and (plan_mode or tool_preferences is not None):
        request_context = ChatRequestContext(
            request_id="",
            trace_id=None,
            session_id=None,
            mode=kernel._config.mode,
            approvals_pre_granted=True,
            plan_mode=plan_mode,
            read_only=plan_mode,
            tool_preferences=tool_preferences,
            workspace_root_present=tool_has_workspace(kernel),
        )
    enforce_request_filters = request_context is not None
    contract = assemble_tool_contract(
        kernel,
        resolution_context=resolution_context,
        request_context=request_context,
        enforce_mode_policy=enforce_request_filters,
        enforce_request_preferences=enforce_request_filters,
        include_deferred_tools=enforce_request_filters,
    )
    return contract.status_entries


def available_tool_names(tool_statuses: tuple[Any, ...]) -> tuple[str, ...]:
    return tuple(status.name for status in tool_statuses if status.available is True)


def log_tool_contract(
    kernel: Any,
    *,
    request_id: str,
    tool_statuses: tuple[Any, ...],
    latest_user_content: str,
) -> None:
    available = [status.name for status in tool_statuses if status.available is True]
    unavailable = {
        status.name: status.reason
        for status in tool_statuses
        if status.available is not True and status.reason
    }
    log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.tool_contract_built",
        message="Built request-scoped executable tool contract.",
        status="success",
        data={
            "available_tools": available,
            "unavailable_tools": unavailable,
            "current_info_request": looks_like_current_info_request(latest_user_content),
        },
        request_id=request_id,
    )


def log_request_tool_preferences(
    kernel: Any,
    *,
    request_id: str,
    session_id: str | None,
    tool_preferences: dict[str, tuple[str, ...]] | None,
) -> None:
    _ = kernel
    enabled_tools = sorted(request_tool_set(tool_preferences, "enabled_tools"))
    disabled_tools = sorted(request_tool_set(tool_preferences, "disabled_tools"))
    disabled_tool_families = sorted(
        request_tool_set(tool_preferences, "disabled_tool_families")
    )
    if not enabled_tools and not disabled_tools and not disabled_tool_families:
        return
    log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.request_tool_preferences_applied",
        message="Applied request-scoped tool preferences.",
        status="success",
        data={
            "enabled_tools": enabled_tools,
            "disabled_tools": disabled_tools,
            "disabled_tool_families": disabled_tool_families,
        },
        request_id=request_id,
        session_id=session_id,
    )


def contract_entry_for_call(
    kernel: Any, tool_contract: Any | None, tool_id: str
) -> tuple[Any | None, Any | None]:
    """``(entry, descriptor)`` for a call, with legacy bare MCP names resolved.

    The MCP client resolves a bare server tool name (``lookup``) to its
    namespaced descriptor (``mcp__remote_docs__lookup``), but the request
    contract is keyed by the namespaced name only, so a bare-name call used
    to skip every contract gate (request preferences, Plan/read-only
    blocking, offline lockdown) and dispatch anyway (tool review C2 #1). The
    namespaced entry is authoritative; a bare name whose namespaced tool is
    absent from the contract gets an unavailable entry, so the call settles
    as blocked instead of reaching the transport.
    """
    entry = tool_contract.entry(tool_id) if tool_contract is not None else None
    if entry is not None:
        return entry, entry.descriptor
    client = getattr(kernel, "_mcp_client", None)
    descriptor = client.tool_descriptor(tool_id) if client is not None else None
    if tool_contract is None or descriptor is None:
        return None, descriptor
    resolved_name = str(getattr(descriptor, "name", "") or "")
    if resolved_name == str(tool_id):
        return None, descriptor
    entry = tool_contract.entry(resolved_name)
    if entry is None:
        entry = AssembledToolEntry(
            descriptor=descriptor, available=False, reason=RUNTIME_UNAVAILABLE_REASON
        )
    return entry, entry.descriptor
