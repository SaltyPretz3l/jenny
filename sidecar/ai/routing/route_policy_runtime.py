"""Phase 5 route-policy runtime helpers (impure side of route_policy).

The pure decision function lives in :mod:`sidecar.ai.routing.route_policy`.
This module wraps that function in the kernel-state lookups (profile store,
in-band parser, synthetic-outcome emit) used by
:func:`sidecar.ai.routing.tool_loop.run_tool_loop`. Splitting the impure
side keeps :mod:`route_policy` purely functional and keeps the additions to
the already-oversized :mod:`tool_loop` thin.

Defensive posture: every helper here swallows internal errors and returns a
safe default so a diagnostic-side failure never fails a turn.
"""

from __future__ import annotations

import logging
import os
import re
import sys
from dataclasses import dataclass
from dataclasses import replace as _replace
from typing import Any, TypeAlias

from sidecar.ai.error_codes import (
    CMP_ROUTE_FAIL_CLOSED,
    CMP_ROUTE_TOOL_DISABLED,
    CMP_TOOL_POLICY_DENIED,
    CMP_TOOL_READ_SNAPSHOT_REQUIRED,
    CMP_TOOL_STALE_READ_SNAPSHOT,
)
from sidecar.ai.execution_policy import (
    BUILTIN_MCP_SERVER_NAME,
    DESKTOP_POLICY_INVALID_REASON,
    desktop_tool_decision,
)
from sidecar.ai.host_policy import (
    HOST_POLICY_INVALID_REASON,
    host_policy_is_enforced,
    host_tool_decision,
    host_tool_requires_one_off_approval,
)
from sidecar.ai.routing import loop_runtime as _loop_runtime
from sidecar.ai.routing import request_safety as _request_safety
from sidecar.ai.routing import route_policy as _route_policy
from sidecar.ai.routing.tool_call_canonicalization import restore_offered_tool_names
from sidecar.ai.tools import contracts as _tools_contracts
from sidecar.ai.tools import inband_parser as _tools_inband_parser
from sidecar.ai.tools import models as _tools_models
from sidecar.ai.tools import policy as _tools_policy
from sidecar.ai.tools import schema_roundtrip as _tools_schema_roundtrip
from sidecar.runtime.provider_capability_profile import (
    derive_endpoint_id,
    derive_model_id,
    derive_profile_id,
)

logger = logging.getLogger(__name__)

LoopRuntime: TypeAlias = _loop_runtime.LoopRuntime
BLOCK_FAIL_CLOSED = _route_policy.BLOCK_FAIL_CLOSED
BLOCK_TOOL_DISABLED = _route_policy.BLOCK_TOOL_DISABLED
DISPATCH_IN_BAND = _route_policy.DISPATCH_IN_BAND
DOWNGRADE_TO_IN_BAND = _route_policy.DOWNGRADE_TO_IN_BAND
RouteDecision: TypeAlias = _route_policy.RouteDecision
decide_dispatch_route = _route_policy.decide_dispatch_route
ToolExecutionFailure = _tools_contracts.ToolExecutionFailure
extract_inband_tool_calls = _tools_inband_parser.extract_inband_tool_calls
ToolSchema: TypeAlias = _tools_models.ToolSchema
schema_roundtrip_check = _tools_schema_roundtrip.schema_roundtrip_check

_BLOCK_MESSAGE = (
    "Tool '{tool_id}' was not executed: route policy "
    "blocks tool dispatch for this provider/model."
)


# Row 88: a settings change applies only through the card the app builds for that call, so it asks
# in Auto too and no AUTO rule skips it (the main-side port refuses a call that had no card).
# Rows 94 P1 / 85 Q2 / 94 P2 / 94 P4: chat_configure, schedule_change, project_create,
# session_export and terminal_run also ask in Auto (moved here from tool_execution.py, which keeps
# the approval path itself).
_ALWAYS_ASK_CARD_REASON = "App settings change only with your approval."
_ALWAYS_ASK_CARD_REASONS = {
    "chat_configure": (
        "A chat's project, model, effort or run mode changes only with your approval."
    ),
    "schedule_change": "A scheduled check changes only with your approval.",
    "project_create": "A new project gets a folder only with your approval.",
    "session_export": "A copy of a chat is saved to your Downloads folder only with your approval.",
    "terminal_run": "A command runs in your terminal only with your approval.",
}
ALWAYS_ASK_CARD_TOOLS = frozenset({"settings_change", *_ALWAYS_ASK_CARD_REASONS})


def always_ask_card_reason(tool_name: str) -> str:
    return _ALWAYS_ASK_CARD_REASONS.get(tool_name, _ALWAYS_ASK_CARD_REASON)


def destructive_tool_approval_reason(tool_name: str, arguments: dict[str, Any]) -> str:
    if tool_name == "delete_file":
        target = str(arguments.get("path") or arguments.get("file_path") or "this path").strip()
        tree = ", with everything under it" if arguments.get("recursive") is True else ""
        return (
            f"Moves {target} into the workspace's .jenny/trash folder{tree}; "
            "move_file can restore it. Approve to continue."
        )
    if tool_name == "move_file":
        clobber = (
            " and overwrites any existing destination" if arguments.get("overwrite") is True else ""
        )
        return f"Renames or moves workspace files{clobber}. Approve to continue."
    return "Deletes the registered git worktree directory. Approve to continue."


def build_approval_request(  # noqa: PLR0913 - router-owned value factory seam
    approval_request_type: Any,
    call: Any,
    descriptor: Any,
    *,
    mode: str,
    reason: str,
    policy_decision: Any | None,
) -> Any:
    """Build the router-owned approval value without importing the router here."""

    presentation = _tools_policy.approval_presentation_for_call(
        descriptor, call.arguments
    )
    call_id = str(call.call_id or "").strip() or _tools_policy.tool_policy_call_key(call)
    return approval_request_type(
        tool_name=descriptor.name,
        reason=reason,
        # Signed on approval; must equal what admission later checks (CMP-TOOL-0039).
        tool_input=_tools_contracts.strip_private_arguments(call.arguments),
        mode=mode,
        tool_call_id=call_id,
        policy_decision_id=(
            policy_decision.id if policy_decision is not None else None
        ),
        policy_scope=presentation.policy_scope,
        policy_consequence=presentation.policy_consequence,
    )


# Per-request safety fields (owner decision D3) live in request_safety.py so this
# module stays at the leaf import budget; tool_execution and the chat dispatcher
# read them through here.
RequestSafety = _request_safety.RequestSafety
request_safety_from_params = _request_safety.request_safety_from_params
with_request_safety = _request_safety.with_request_safety
current_request_safety = _request_safety.current_request_safety
resolve_safety_mode = _request_safety.resolve_safety_mode
resolve_streak_cap = _request_safety.resolve_streak_cap


def record_auto_approval(live_run_mode: Any | None) -> None:
    if live_run_mode is not None:
        live_run_mode.record_auto_approval()


def streak_cap_request(
    live_run_mode: Any | None,
    cap: int,
    call: Any,
    descriptor: Any,
    mode: str,
) -> Any | None:
    if live_run_mode is None:
        return None
    if cap > 0 and live_run_mode.auto_approvals >= cap:
        from sidecar.ai.routing.router import ApprovalRequest

        return _replace(
            build_approval_request(
                ApprovalRequest,
                call,
                descriptor,
                mode=mode,
                reason=f"{cap} consecutive automatic approvals in this turn. Approve to continue.",
                policy_decision=None,
            ),
            one_off_only=True,
        )
    live_run_mode.record_auto_approval()
    return None


def paused_unattended_approval_request(
    live_run_mode: Any | None,
    call_side_effecting: bool | None,
    call: Any,
    descriptor: Any,
    mode: str,
) -> Any | None:
    if (
        live_run_mode is None
        or live_run_mode.snapshot()[0] != "prompt"
        or not live_run_mode.is_paused_unattended()
        or call_side_effecting is not True
    ):
        return None
    from sidecar.ai.routing.router import ApprovalRequest

    return build_approval_request(
        ApprovalRequest,
        call,
        descriptor,
        mode=mode,
        reason="The model requested a side-effecting MCP tool call.",
        policy_decision=None,
    )


@dataclass(frozen=True)
class RouteApplyResult:
    """Outcome of :func:`apply_route_policy_pre_dispatch`.

    ``decision`` is the underlying :class:`RouteDecision` for diagnostic
    correlation. ``result`` is the (possibly recovered) generation result
    that the caller should continue dispatch with. ``blocked`` is True when
    the caller must skip the dispatch branch (the policy blocked all
    requested calls and synthetic outcomes were already emitted).
    """

    decision: RouteDecision
    result: Any
    blocked: bool


def _resolve_store(kernel: Any) -> Any:
    engine = getattr(kernel, "_engine", None)
    return getattr(engine, "_provider_capability_profile_store", None)


def resolve_capability_profile(kernel: Any) -> Any:
    """Best-effort lookup of the active ProviderCapabilityProfile for *kernel*.

    Returns ``None`` if any link in the chain is missing (no engine, no
    store, no profile) so the caller falls back to the safe default ladder
    branch.
    """
    try:
        store = _resolve_store(kernel)
        if store is None:
            return None
        engine_type = str(getattr(kernel._config, "engine_type", "") or "")
        api_url = getattr(kernel._config, "api_url", None)
        model = getattr(kernel._config, "model", None)
        profile_id = derive_profile_id(
            derive_endpoint_id(engine_type, api_url),
            derive_model_id(model),
        )
        return store.get_profile(profile_id)
    except Exception:  # noqa: BLE001 — diagnostic-only.
        return None


def record_route_outcome(kernel: Any, profile: Any, decision: RouteDecision) -> None:
    """Increment the reliability counter named by *decision* if possible."""
    if profile is None or decision.counter_kind is None:
        return
    try:
        store = _resolve_store(kernel)
        if store is None:
            return
        store.record_tool_call_outcome(
            profile_id=profile.profile_id,
            kind=decision.counter_kind,
        )
    except Exception:  # noqa: BLE001 — diagnostic-only.
        pass


def known_tool_names_for_kernel(
    kernel: Any,
    *,
    tool_contract: Any | None = None,
) -> frozenset[str]:
    """Build the in-band recovery allowlist from the effective contract.

    When the request has an assembled contract it is authoritative, including
    an explicitly empty offer.  The MCP-only fallback remains solely for older
    direct callers that do not yet own a request contract.
    """
    try:
        if tool_contract is not None:
            contract_names = {
                str(schema.get("name") or "").strip()
                for schema in (getattr(tool_contract, "prompt_schemas", ()) or ())
                if isinstance(schema, dict)
            }
            return frozenset(name for name in contract_names if name)
        descriptors = getattr(kernel._mcp_client, "available_tools", None) or ()
        names: set[str] = set()
        for descriptor in descriptors:
            name = str(getattr(descriptor, "name", "") or "").strip()
            if name:
                names.add(name)
        return frozenset(names)
    except Exception:  # noqa: BLE001
        return frozenset()


def attempt_in_band_recovery(
    *,
    result: Any,
    kernel: Any,
    tool_contract: Any | None = None,
) -> tuple[Any, bool]:
    """Re-derive ``tool_calls`` from in-band parsing of the visible content.

    Returns ``(updated_result, recovered)``. When recovery succeeds, the
    returned result has ``tool_calls`` replaced with the parsed list and
    ``content`` reduced to the remaining text. When recovery fails the
    original result is returned unchanged.
    """
    try:
        known_names = known_tool_names_for_kernel(
            kernel,
            tool_contract=tool_contract,
        )
        if not known_names:
            return result, False
        text = str(getattr(result, "content", "") or "")
        if not text:
            return result, False
        # The model may write a long name in the short form it was sent.
        short_names = {_tools_models.provider_tool_name(name) for name in known_names}
        recovered_calls, remaining_text = extract_inband_tool_calls(text, known_names | short_names)
        if not recovered_calls:
            return result, False
        full_calls = restore_offered_tool_names(
            tuple(recovered_calls), [{"name": name} for name in known_names]
        )
        return (
            _replace(
                result,
                tool_calls=full_calls,
                content=remaining_text,
            ),
            True,
        )
    except Exception:  # noqa: BLE001 - diagnostic
        # Best-effort, but a crash silently turns a tool call into plain text.
        logger.warning("in-band tool-call recovery failed", exc_info=True)
        return result, False


def emit_synthetic_blocked_outcomes(  # noqa: PLR0913 - loop-state adapter seam.
    *,
    runtime: LoopRuntime,
    kernel: Any,
    result: Any,
    outcomes: list[Any],
    working_messages: list[dict[str, Any]],
    streamed_event_types: set[str],
    request_id: str,
    outcome_index: int,
    error_code: str,
    message_template: str,
    emit_tool_executing: Any,
    emit_tool_result: Any,
) -> int:
    """Emit a synthetic ``tool.result`` outcome per blocked tool call.

    Used when route policy decides ``BLOCK_TOOL_DISABLED`` (the model asked
    for tools but the active route forbids dispatch). Each outcome rides the
    existing ``tool.executing`` + ``tool.result`` notifications so the
    renderer's contract is preserved.

    The two emitter callables (``emit_tool_executing`` /
    ``emit_tool_result``) are passed in to avoid an import cycle with
    :mod:`tool_loop`.
    """
    from sidecar.ai.routing.router import ToolExecutionOutcome

    for call in result.tool_calls:
        outcome_index += 1
        synthetic = ToolExecutionOutcome(
            tool_name=call.tool_id,
            output=message_template.format(tool_id=call.tool_id),
            success=False,
            tool_input={str(k): v for k, v in call.arguments.items()},
            error_code=error_code,
            call_id=call.call_id,
        )
        outcomes.append(synthetic)
        call_id = emit_tool_executing(runtime, call, request_id, outcome_index)
        emit_tool_result(runtime, synthetic, call_id)
        if runtime.streaming:
            streamed_event_types.add("tool.executing")
            streamed_event_types.add("tool.result")
        working_messages.append(kernel._assistant_tool_call_message(result, call))
        working_messages.append(kernel._tool_result_message(call, synthetic))
    return outcome_index


def apply_route_policy_pre_dispatch(  # noqa: PLR0913 - called by tool_loop seam.
    *,
    kernel: Any,
    runtime: LoopRuntime,
    result: Any,
    request_id: str,
    outcome_index: int,
    outcomes: list[Any],
    working_messages: list[dict[str, Any]],
    streamed_event_types: set[str],
    emit_tool_executing: Any,
    emit_tool_result: Any,
    tool_payload: list[dict[str, Any]] | None = None,
    tool_contract: Any | None = None,
) -> tuple[RouteApplyResult, int]:
    """One-call wrapper executing the Phase 5 policy ladder for the loop.

    Returns ``(RouteApplyResult, updated_outcome_index)``. The caller must:

    * raise on ``BLOCK_FAIL_CLOSED`` (already raised inside this helper).
    * skip the dispatch branch when ``RouteApplyResult.blocked`` is True.
    * use ``RouteApplyResult.result`` (in-band recovery may have replaced
      ``result.tool_calls``).
    """
    profile = resolve_capability_profile(kernel)
    schema_roundtrip_passed = evaluate_schema_roundtrip(
        kernel=kernel,
        profile=profile,
        tool_payload=tool_payload,
    )
    decision = decide_dispatch_route(
        profile=profile,
        tool_calls_present=True,
        coerced_arguments_present=any(
            bool(getattr(call, "coerced", False)) for call in result.tool_calls
        ),
        schema_roundtrip_passed=schema_roundtrip_passed,
    )
    record_route_outcome(kernel, profile, decision)

    if decision.action == BLOCK_FAIL_CLOSED:
        raise ToolExecutionFailure(
            code=CMP_ROUTE_FAIL_CLOSED,
            message="Route policy blocked tool dispatch (fail-closed).",
            retryable=False,
        )

    if decision.action == BLOCK_TOOL_DISABLED:
        outcome_index = emit_synthetic_blocked_outcomes(
            runtime=runtime,
            kernel=kernel,
            result=result,
            outcomes=outcomes,
            working_messages=working_messages,
            streamed_event_types=streamed_event_types,
            request_id=request_id,
            outcome_index=outcome_index,
            error_code=CMP_ROUTE_TOOL_DISABLED,
            message_template=_BLOCK_MESSAGE,
            emit_tool_executing=emit_tool_executing,
            emit_tool_result=emit_tool_result,
        )
        return RouteApplyResult(decision=decision, result=result, blocked=True), outcome_index

    if decision.action in (DOWNGRADE_TO_IN_BAND, DISPATCH_IN_BAND):
        recovered_result, ok = attempt_in_band_recovery(
            result=result,
            kernel=kernel,
            tool_contract=tool_contract,
        )
        if ok:
            result = recovered_result

    return RouteApplyResult(decision=decision, result=result, blocked=False), outcome_index


def increment_counter_for_kernel(kernel: Any, kind: str) -> None:
    """Best-effort reliability-counter increment from non-routing call sites.

    Used by :mod:`tool_execution` to record validation failures and retry
    events without taking a hard dependency on the routing layer's
    ``RouteDecision``.
    """
    try:
        profile = resolve_capability_profile(kernel)
        if profile is None:
            return
        store = _resolve_store(kernel)
        if store is None:
            return
        store.record_tool_call_outcome(profile_id=profile.profile_id, kind=kind)
    except Exception:  # noqa: BLE001 — diagnostic-only.
        pass


_PROVIDER_ALIASES: dict[str, str] = {
    "openai-compatible": "openai",
}


def _resolve_provider_for_roundtrip(kernel: Any) -> str:
    engine_type = str(getattr(kernel._config, "engine_type", "") or "").strip().lower()
    return _PROVIDER_ALIASES.get(engine_type, engine_type)


def _build_tool_schemas_from_payload(
    tool_payload: list[dict[str, Any]] | None,
) -> list[ToolSchema]:
    """Adapt the runtime ``tool_payload`` (dicts) into ``ToolSchema`` instances.

    The kernel passes prompt-shape dicts (``{"name", "description",
    "parameters", "side_effecting"}``) around at runtime; the pure
    :func:`schema_roundtrip_check` operates on the canonical
    :class:`ToolSchema` dataclass. This adapter is the only place the two
    representations meet.
    """
    schemas: list[ToolSchema] = []
    for entry in tool_payload or ():
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "").strip()
        if not name:
            continue
        parameters = entry.get("parameters")
        schemas.append(
            ToolSchema(
                tool_id=name,
                name=name,
                description=str(entry.get("description") or ""),
                parameters=parameters if isinstance(parameters, dict) else {},
                source="runtime",
                version=1,
            )
        )
    return schemas


def evaluate_schema_roundtrip(
    *,
    kernel: Any,
    profile: Any,
    tool_payload: list[dict[str, Any]] | None,
) -> bool:
    """Return whether the active provider/profile passes the schema roundtrip.

    Caches the result on the profile via
    :py:meth:`ProviderCapabilityProfileStore.record_schema_roundtrip_result`
    so subsequent dispatches reuse the prior outcome. Defensive: any
    failure or missing input returns ``True`` so a diagnostic-side error
    never downgrades a turn that would otherwise have dispatched cleanly.
    """
    if profile is None:
        return True
    cached = getattr(profile, "roundtrip", None)
    if cached is not None:
        return bool(getattr(cached, "passed", True))
    try:
        provider = _resolve_provider_for_roundtrip(kernel)
        if not provider:
            return True
        schemas = _build_tool_schemas_from_payload(tool_payload)
        if not schemas:
            return True
        result = schema_roundtrip_check(schemas, provider=provider)
        store = _resolve_store(kernel)
        if store is not None:
            try:
                store.record_schema_roundtrip_result(
                    profile_id=profile.profile_id,
                    result=result,
                )
            except Exception:  # noqa: BLE001 — diagnostic-only.
                logger.debug("schema roundtrip result was not cached", exc_info=True)
        return bool(result.passed)
    except Exception:  # noqa: BLE001 — diagnostic-only.
        # Our own check crashing says nothing about the provider: stay a pass
        # (False would downgrade every native turn and count a false repair).
        logger.warning("schema roundtrip check crashed; treating as pass", exc_info=True)
        return True


__all__ = [
    "RouteApplyResult",
    "apply_route_policy_pre_dispatch",
    "attempt_in_band_recovery",
    "emit_synthetic_blocked_outcomes",
    "evaluate_schema_roundtrip",
    "increment_counter_for_kernel",
    "known_tool_names_for_kernel",
    "record_route_outcome",
    "resolve_capability_profile",
    "desktop_tool_dispatch_decision",
]


def hosted_approval_request(  # noqa: PLR0913 - explicit approval boundary.
    config: Any, pre_granted: bool, request_type: Any, call: Any, descriptor: Any, mode: str
) -> Any:
    """Hosted file mutations cannot inherit desktop auto-run/persisted grants."""
    if not host_policy_is_enforced(config):
        return None
    if not host_tool_requires_one_off_approval(descriptor.name):
        return None
    # Worker commands always require a fresh approval. A desktop persisted
    # grant or one-send auto grant cannot authorize a new disposable worker.
    if descriptor.name == "run_command":
        return build_approval_request(
            request_type, call, descriptor, mode=mode,
            reason="Hosted execution commands require one-off approval.", policy_decision=None,
        )
    if pre_granted:
        return None
    return build_approval_request(
        request_type, call, descriptor, mode=mode,
        reason="Hosted filesystem mutations require one-off approval.", policy_decision=None,
    )


def hosted_tool_search_denied(config: Any) -> bool:
    """Hosted requests cannot expand the operator-selected closed tool set."""
    return host_policy_is_enforced(config)


def hosted_tool_dispatch_decision(tool: Any, config: Any) -> tuple[bool, str | None]:
    """Apply the canonical hosted allowlist at the final dispatch seam."""

    if config is None:
        return False, HOST_POLICY_INVALID_REASON
    return host_tool_decision(tool, config)


def desktop_tool_dispatch_decision(tool: Any, config: Any) -> tuple[bool, str | None]:
    """Apply the desktop command-sandbox allowlist at final dispatch."""

    if config is None:
        return False, DESKTOP_POLICY_INVALID_REASON
    return desktop_tool_decision(tool, config)


# Row 184 W3: a writing helper keeps one in-process tool (it reads its own earlier output),
# and never names a path under .git: a rewritten .git pointer would repoint its worktree.
# Row 257 Wave 6: and it may message the helpers of its run, when Electron lets it.
_HELPER_SYNTHETIC_ALLOWED = frozenset({"recall_tool_output", "message_helper"})
_HELPER_PATH_KEYS = frozenset({"path", "file_path", "source", "destination", "moves"})
_GIT_SEGMENT = re.compile(r"^(?:\.git|git~\d+)$", re.IGNORECASE)


def _renames_only_case(tool_id: str, arguments: dict[str, Any]) -> bool:
    """Git on Windows and macOS does not notice such a rename, so it would never be merged."""
    if tool_id != "move_file" or sys.platform not in ("win32", "darwin"):
        return False
    moves = arguments.get("moves")
    for pair in moves if isinstance(moves, list) else [arguments]:
        if not isinstance(pair, dict):
            continue
        old, new = (os.path.normpath(str(pair.get(key) or "")) for key in ("source", "destination"))
        if old != new and old.lower() == new.lower():
            return True
    return False


def require_helper_write_dispatch(
    request_context: Any, descriptor: Any, tool_id: str, arguments: dict[str, Any],
    *, synthetic: bool,
) -> None:
    """A writing helper dispatches builtin tools only (they bind to its worktree root), and
    never writes under ``.git``. ``synthetic``: the tool runs in-process in the sidecar.
    ``require_helper_command`` has its say first."""
    if not getattr(request_context, "sub_agent_write_mode", False):
        return
    from sidecar.ai.routing.helper_command_policy import require_helper_command

    require_helper_command(request_context, tool_id, arguments)
    if tool_id in _HELPER_SYNTHETIC_ALLOWED:
        return
    specialist = getattr(getattr(request_context, "runtime_helper", None), "specialist", None)
    if tool_id == "memory" and getattr(specialist, "memory", None) is not None:
        return  # row 257 Wave 5: its own notes, never a file
    if synthetic or getattr(descriptor, "server_name", "") != BUILTIN_MCP_SERVER_NAME:
        raise ToolExecutionFailure(
            code=CMP_TOOL_POLICY_DENIED,
            message="a writing helper can use only file and git tools",
            retryable=False,
        )
    if any(_names_git_metadata(value) for key, value in arguments.items()
           if key in _HELPER_PATH_KEYS):
        raise ToolExecutionFailure(
            code=CMP_TOOL_POLICY_DENIED,
            message="a writing helper cannot change files under .git",
            retryable=False,
        )
    if _renames_only_case(tool_id, arguments):
        raise ToolExecutionFailure(
            code=CMP_TOOL_POLICY_DENIED,
            message=(
                "Git on this PC does not notice a rename that changes only upper and lower case, "
                "so it would not reach the project. Say in your report that the user must rename it"
            ),
            retryable=False,
        )
    if (
        tool_id == "edit_file" and writes_shared_folder(request_context)
        and "expected_read_snapshot" not in arguments
    ):
        # Row 257 Wave 4: with other writers in the folder, a matching text is not enough.
        raise ToolExecutionFailure(
            code=CMP_TOOL_READ_SNAPSHOT_REQUIRED,
            message=(
                "other writers may change this folder, so read the whole file with read_file "
                "(no offset or limit) before editing it, then retry"
            ),
            retryable=False,
        )


def writes_shared_folder(request_context: Any) -> bool:
    """True for a helper session that edits the project folder itself (row 257 Wave 4, D8)."""
    write = getattr(getattr(request_context, "runtime_helper", None), "write", None)
    return getattr(write, "kind", "") == "shared"


def note_shared_conflict(
    request_context: Any, error_code: Any, metadata: dict[str, Any]
) -> None:
    """A shared-folder edit refused because the file changed since it was read is a conflict."""
    if error_code == CMP_TOOL_STALE_READ_SNAPSHOT and writes_shared_folder(request_context):
        metadata["outcome"] = "conflict"


def _names_git_metadata(value: Any) -> bool:
    if isinstance(value, (list, tuple)):
        return any(_names_git_metadata(item) for item in value)
    if isinstance(value, dict):
        return any(_names_git_metadata(item) for item in value.values())
    if not isinstance(value, str):
        return False
    # Windows ignores trailing dots and spaces in a name, so ".git." is ".git".
    return any(_GIT_SEGMENT.match(part.rstrip(" .")) for part in re.split(r"[\\/]", value))


def require_desktop_tool_dispatch(tool: Any, config: Any) -> None:
    allowed, reason = desktop_tool_dispatch_decision(tool, config)
    if not allowed:
        raise ToolExecutionFailure(
            code=CMP_TOOL_POLICY_DENIED,
            message=reason or "tool denied by desktop execution policy",
            retryable=False,
        )
