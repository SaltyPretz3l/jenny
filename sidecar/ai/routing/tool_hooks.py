"""Row 244 S4: where the owner's project hooks meet a tool call.

The runtime injects ``operation_admission.tool_hook`` only when the project has a hook for tool
calls, so a turn without one pays an attribute read. A hook can only narrow: a deny fails the
call, an ask forces a card, and an allow changes nothing. No usable answer means the hook
failed, and the call goes on (owner pick H3).
"""

from __future__ import annotations

import logging
from dataclasses import replace
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.tools.contracts import ToolExecutionFailure, strip_private_arguments
from sidecar.runtime.turn_state import current_live_run_mode_state

logger = logging.getLogger(__name__)

# ``tool_search`` only lists tools; a hand-off completion is a trusted app step.
_EXEMPT = frozenset({"tool_search", "complete_session_handoff"})
_CHANGED_FILE_NOTE = (
    "A hook changed this file after the edit. Read it again before you edit it."
)


def _hook_for(runtime: Any, call: Any) -> Callable[..., Any | None] | None:
    hook = getattr(getattr(runtime, "operation_admission", None), "tool_hook", None)
    if not callable(hook) or call.tool_id in _EXEMPT or not str(call.call_id or "").strip():
        return None
    return hook


def _ask(runtime: Any, phase: str, call: Any, **extra: Any) -> Any | None:
    hook = _hook_for(runtime, call)
    if hook is None:
        return None
    context = getattr(runtime, "request_context", None)
    return hook(
        phase=phase, operation_id=str(call.call_id).strip(), tool_name=call.tool_id,
        arguments=strip_private_arguments(call.arguments or {}),
        helper=int(getattr(context, "agent_depth", 0) or 0) > 0
        or getattr(context, "runtime_helper", None) is not None,
        **extra,
    )


def pre_hook(runtime: Any) -> Callable[[Any], Any | None]:
    """The ``pre_tool`` question for one call, for a gate that has no runtime of its own."""
    return partial(_ask, runtime, "pre")


def _denial(answer: Any) -> str:
    return f"{answer.reason} This is the user's own rule: do not try to get around it."


def denial_text(call: Any, answer: Any) -> str:
    return f"Tool '{call.tool_id}' was not executed: {_denial(answer)}"


def ask_card(approval: Any | None, call: Any, answer: Any, *, tool_contract: Any, mode: str) -> Any:
    """The card a hook asked for: the call's own card when it has one, shown for this call only."""
    if approval is not None:
        reason = " ".join(part for part in (approval.reason, answer.reason) if part)
        return replace(approval, reason=reason, one_off_only=True)
    from sidecar.ai.routing.route_policy_runtime import build_approval_request
    from sidecar.ai.routing.router import ApprovalRequest

    entry = tool_contract.entry(call.tool_id)
    return replace(
        build_approval_request(
            ApprovalRequest, call, entry.descriptor, mode=mode, reason=answer.reason,
            policy_decision=None,
        ),
        one_off_only=True,
    )


def _with_card(loop: Any, call: Any, approval: Any | None, answer: Any | None) -> Any | None:
    if answer is None or answer.decision != "ask":
        return approval
    return ask_card(
        approval, call, answer, tool_contract=loop.tool_contract, mode=loop.mode_policy.mode,
    )


def gate_call(
    loop: Any, result: Any, call: Any, approval: Any | None
) -> tuple[Any | None, bool]:
    """Run the call's ``pre_tool`` hooks after its policy checks: ``(approval, denied)``."""
    answer = _ask(loop.runtime, "pre", call)
    if answer is None or answer.decision != "deny":
        return _with_card(loop, call, approval, answer), False
    import sidecar.ai.routing.tool_loop as _tl_hub

    _tl_hub.tool_loop_recovery.record_failed_tool_calls(
        loop, result, (call,), error_code=CMP_TOOL_POLICY_DENIED,
        output_for_call=lambda denied: denial_text(denied, answer),
        metadata={"pre_dispatch_blocked": True, "hook_denied": True},
    )
    return None, True


def card_only(
    loop: Any, _result: Any, call: Any, approval: Any | None
) -> tuple[Any | None, bool]:
    """``gate_call`` for a resumed batch, which may gain a card but not lose a call.

    A refusal waits for dispatch, where it fails that one call instead of the whole resume.
    """
    return _with_card(loop, call, approval, _ask(loop.runtime, "pre", call)), False


def check_start(runtime: Any, call: Any) -> None:
    """At dispatch: the answer the gate got, or the hooks' first run for a call that had none.

    Electron keeps each answer for the turn, so a hook runs once per call. A call that still
    needs a card here cannot raise one; the model issues it again and the gate asks.
    """
    context = getattr(runtime, "request_context", None)
    resumed = getattr(context, "runtime_continuation_resume", None)
    approved = resumed is not None and resumed.approved_call_id() == call.call_id
    answer = _ask(runtime, "start", call, approved=approved)
    if answer is None or answer.decision == "allow":
        return
    if answer.decision == "deny":
        raise ToolExecutionFailure(
            code=CMP_TOOL_POLICY_DENIED, message=_denial(answer), retryable=False,
        )
    raise ToolExecutionFailure(
        code=CMP_TOOL_POLICY_DENIED, retryable=True,
        message=f"{answer.reason} Issue the call again; it will ask for approval.",
    )


def _changes_nothing(context: Any) -> bool:
    live = current_live_run_mode_state()
    return bool(
        getattr(context, "plan_mode", False) or getattr(context, "read_only", False)
        or (live is not None and live.snapshot()[1])
    )


def after_result(kernel: Any, runtime: Any, call: Any, result: Any) -> Any:
    """Run ``post_tool`` hooks on a finished call and add their note. Never raises.

    A formatter could write files, so nothing runs in a turn that may not. A helper that edits
    in its own worktree inside this turn has no chat folder Electron could run a hook in.
    """
    context = getattr(runtime, "request_context", None)
    if _hook_for(runtime, call) is None or _changes_nothing(context) or (
        getattr(context, "sub_agent_write_mode", False)
        and getattr(context, "runtime_helper", None) is None
    ):
        return result
    answer = _ask(
        runtime, "post", call, result=(bool(result.success), str(result.output or "")),
    )
    if answer is None or not answer.ran:
        return result
    notes = [answer.note] if answer.note else []
    try:
        changed = _settle_changed_file(kernel, runtime, call, result)
    except Exception:  # noqa: BLE001 - the edit is done; a failed follow-up must not undo that.
        logger.warning("tool_hook_changed_file_unsettled", exc_info=True)
        changed = None
    if changed is not None:
        result = changed
        notes.append(_CHANGED_FILE_NOTE)
    if not notes:
        return result
    text = "\n".join(notes).replace("</hook_note", "<\\/hook_note")
    block = f"<hook_note>\n{text}\n</hook_note>"
    return replace(result, output=f"{result.output}\n\n{block}" if result.output else block)


def _settle_changed_file(kernel: Any, runtime: Any, call: Any, result: Any) -> Any | None:
    """The result without its remembered bytes when a hook rewrote the file, else ``None``."""
    snapshot = (result.metadata or {}).get("written_snapshot")
    if call.tool_id not in {"write_file", "edit_file"} or not isinstance(snapshot, dict):
        return None
    from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
    from sidecar.ai.tools.workspace_durable_io import safe_workspace_target
    from sidecar.ai.tools.workspace_mutation_journal_contract import (
        signature_for_path,
        validate_relative_path,
    )
    from sidecar.ai.tools.workspace_mutation_live_owner import run_journal_owner

    execution = getattr(getattr(runtime, "request_context", None), "execution_context", None)
    root = str(getattr(execution, "root_path", "") or "")
    relative = str(snapshot.get("path") or "").replace("\\", "/")
    if not root or not validate_relative_path(relative).ok:
        return None
    target = safe_workspace_target(Path(root), relative)
    if target is None:
        return None
    current = signature_for_path(target).signature
    if current is not None and current.sha256 == snapshot.get("sha256"):
        return None
    metadata = {key: value for key, value in result.metadata.items() if key != "written_snapshot"}
    change_set = metadata.get("workspace_change_set")
    owner = run_journal_owner(
        SimpleNamespace(kernel=kernel, request_context=runtime.request_context)
    )
    if current is not None and isinstance(change_set, dict) and owner is not None:
        MutationChangeSetLifecycle(*owner).record_follow_up(
            str(change_set.get("change_set_id") or ""), relative, current,
            sequences=change_set.get("operation_sequences") or (),
        )
    return replace(result, metadata=metadata)


__all__ = [
    "after_result", "ask_card", "card_only", "check_start", "denial_text", "gate_call", "pre_hook",
]
