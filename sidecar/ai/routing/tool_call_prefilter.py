"""Pre-dispatch filter for a model tool-call batch.

Split from ``tool_call_execution.py``, which re-exports ``pre_filter_tool_calls``
and ``preparation_refusal``. Settles every call blocked before dispatch (handoff
preparation, unavailable or deferred contract entries, read-only side effects,
request-disabled tools, coerced side-effecting arguments, schema-example
placeholders) with a paired ``tool.executing``/``tool.result`` row, in model
order, and returns the calls left to execute.
"""

from __future__ import annotations

import logging
from typing import Any

from sidecar.ai.error_codes import (
    CMP_MODE_TOOL_BLOCKED,
    CMP_TOOL_COERCED_ARGS_REJECTED,
    CMP_TOOL_COMPUTER_LOOK_FIRST,
    CMP_TOOL_DISABLED,
    CMP_TOOL_PLACEHOLDER_ARGUMENTS_REJECTED,
)
from sidecar.ai.routing import loop_event_emit
from sidecar.ai.routing import router as _router
from sidecar.ai.routing.tool_resolution import contract_entry_for_call
from sidecar.ai.tools import assembly as _tool_assembly
from sidecar.ai.tools import read_only_command_grant as _read_only
from sidecar.ai.tools import schema_examples as _tools_schema_examples
from sidecar.ai.tools.plan_artifact_policy import is_plan_artifact_write_eligible
from sidecar.ai.tools.tool_actions import effective_side_effecting
from sidecar.runtime.diagnostics import log_event

# Logs under the dispatcher logger it was split from.
logger = logging.getLogger("sidecar.ai.routing.tool_call_execution")
TOOL_NOT_EXPOSED_REASON = _tool_assembly.TOOL_NOT_EXPOSED_REASON
TOOL_SEARCH_TOOL_NAME = _tool_assembly.TOOL_SEARCH_TOOL_NAME



def _remaining_deferred_names(
    kernel: Any,
    tool_resolution_context: Any | None,
) -> frozenset[str]:
    resolver = getattr(kernel, "_remaining_deferred_names", None)
    if not callable(resolver):
        return frozenset()
    names = resolver(tool_resolution_context)
    if isinstance(names, frozenset):
        return names
    if isinstance(names, (set, list, tuple)):
        return frozenset(str(name) for name in names if name)
    return frozenset()


def _is_deferred_tool_call(
    kernel: Any,
    call: Any,
    tool_resolution_context: Any | None,
    *,
    remaining_hidden_names: frozenset[str],
) -> bool:
    if call.tool_id in remaining_hidden_names:
        return True
    checker = getattr(kernel, "_is_direct_deferred_tool_call", None)
    if not callable(checker):
        return False
    return bool(checker(call, tool_resolution_context))


# Placeholder markers invented by ``schema_examples.schema_placeholder_value``
# when it has nothing real to show: ``<string>`` for an unconstrained string and
# ``<value>`` for a type-less schema.  Only these two are matched.  The
# generator's other candidates ("value", "x", runs of "0"/"a") are ordinary
# strings a model could legitimately send, so they are deliberately NOT markers.
_PLACEHOLDER_ARGUMENT_MARKERS = frozenset({"<string>", "<value>"})


def _contains_placeholder_marker(value: object) -> bool:
    """True when ``value`` (or anything nested inside it) is a marker literal."""
    if isinstance(value, str):
        return value in _PLACEHOLDER_ARGUMENT_MARKERS
    if isinstance(value, dict):
        return any(_contains_placeholder_marker(item) for item in value.values())
    if isinstance(value, (list, tuple)):
        return any(_contains_placeholder_marker(item) for item in value)
    return False


def _placeholder_arguments_reason(call: Any, descriptor: Any | None) -> str | None:
    """Classify a call whose arguments are the tool-prompt example, not real data.

    The tool-use nudge and the schema repair hints both show the model a worked
    example built by ``schema_examples``; a small local model can copy it back
    verbatim as a real, structurally valid tool call.  Left alone that call
    creates a pre-mutation auto-checkpoint and then executes, so it is settled
    here, before dispatch.

    Two signals, in order of specificity:

    * ``schema_example_echo`` -- the arguments are byte-identical to the
      example this process would have generated for the tool's own schema.
      Applies to every tool, read-only ones included.
    * ``placeholder_literal`` -- any argument value is a marker literal.
      Applies ONLY to side-effecting tools and to calls with no descriptor at
      all, because a marker literal is a perfectly ordinary value to send a
      read-only search tool: ``grep_search {"pattern": "<string>", "path":
      "Info.plist"}`` is a real search over a plist/XML/Obj-C tree, and a
      blanket rule would leave it unexecutable with no escape.  The incident
      call was side-effecting, which is where the damage lives.

    The echo rule additionally requires the generated example to contain a
    marker.  A bare equality test is unsafe: several real tools have examples
    built entirely from their schema's ``enum``/``default``/``minItems``
    values, which is exactly what a legitimate call looks like -- measured on
    the live catalog, ``home {"action": "calendar_list"}``,
    ``knowledge_exec {"op": "ls"}``, ``workspace_present {"view": "preview"}``
    and ``todo_write {"todos": []}`` would all have been rejected, and for
    an enum-only tool the model could never escape the rejection.

    Returns the reason tag, or ``None`` when the call carries real arguments.
    ``descriptor`` may be ``None`` (no request contract and no MCP descriptor);
    the tool is then treated as unknown, so the literal rule applies.
    """
    arguments = dict(call.arguments or {})
    if not arguments:
        return None
    input_schema = getattr(descriptor, "input_schema", None) if descriptor is not None else None
    if isinstance(input_schema, dict):
        example = _tools_schema_examples.minimal_valid_arguments(input_schema)
        if example and arguments == example and _contains_placeholder_marker(example):
            return "schema_example_echo"
    if descriptor is not None and not effective_side_effecting(descriptor, call.arguments):
        return None
    if any(_contains_placeholder_marker(value) for value in arguments.values()):
        return "placeholder_literal"
    return None


def _blocked_outcome(
    call: Any,
    *,
    output: str,
    error_code: str,
    metadata: dict[str, object],
) -> Any:
    return _router.ToolExecutionOutcome(
        tool_name=call.tool_id,
        output=output,
        success=False,
        tool_input={str(key): value for key, value in call.arguments.items()},
        error_code=error_code,
        metadata=metadata,
        call_id=call.call_id,
    )


def _record_filtered_outcome(  # noqa: PLR0913
    *,
    kernel: Any,
    runtime: Any,
    result: Any,
    request_id: str,
    call: Any,
    outcome_index: int,
    tool_result: Any,
    outcomes: list[Any],
    working_messages: list[dict[str, object]],
    iteration_calls: list[Any],
    streamed_event_types: set[str],
) -> None:
    outcomes.append(tool_result)
    call_id = loop_event_emit.emit_tool_executing(
        runtime,
        call,
        request_id,
        outcome_index,
    )
    loop_event_emit.emit_tool_result(runtime, tool_result, call_id)
    if runtime.streaming:
        streamed_event_types.update(("tool.executing", "tool.result"))
    working_messages.append(kernel._assistant_tool_call_message(result, call))
    working_messages.append(kernel._tool_result_message(call, tool_result))
    iteration_calls.append(call)


def preparation_refusal(request_context: Any, tool_id: str) -> str | None:
    """The request's deny-by-default reason for a handoff preparation turn, or None."""
    refusal = getattr(request_context, "preparation_refusal", None)
    return refusal(tool_id) if callable(refusal) else None


def _preparation_blocked(call: Any, request_context: Any) -> Any | None:
    """Deny-by-default outcome of a handoff preparation turn, or None."""
    reason = preparation_refusal(request_context, call.tool_id)
    if reason is None:
        return None
    return _blocked_outcome(
        call,
        output=_tool_assembly.blocked_tool_message(call.tool_id, reason),
        error_code=_tool_assembly.blocked_tool_error_code(reason),
        metadata=_tool_assembly.blocked_tool_metadata(reason),
    )


# The computer tool (iteration_limits.COMPUTER_USE_TOOL_ID, named here to keep this leaf's imports
# within their limit) and its actions that only look; every other action changes the screen.
COMPUTER_USE_TOOL_ID = "computer"
_COMPUTER_LOOK_ACTIONS = frozenset({"screenshot", "windows", "wait"})


def _computer_changes(call: Any) -> bool:
    return call.tool_id == COMPUTER_USE_TOOL_ID and (
        not isinstance(call.arguments, dict)
        or call.arguments.get("action") not in _COMPUTER_LOOK_ACTIONS
    )


def _computer_look_first(call: Any, tool_result: Any, changed: bool) -> tuple[Any, bool]:
    """Settle a second changing `computer` call of one message; return (result, changed so far)."""
    if tool_result is not None or not _computer_changes(call):
        return tool_result, changed
    if not changed:
        return None, True
    action = call.arguments.get("action") if isinstance(call.arguments, dict) else None
    if action in {"open", "focus"}:
        message = (
            "Tool 'computer' was not executed: send one open or focus step at a time "
            "and check the result first."
        )
    else:
        message = (
            "Tool 'computer' was not executed: look at the new picture before acting again. "
            "Send one changing step at a time."
        )
    return _blocked_outcome(
        call,
        output=message,
        error_code=CMP_TOOL_COMPUTER_LOOK_FIRST,
        metadata={"computer_look_first": True},
    ), True


def pre_filter_tool_calls(  # noqa: PLR0913
    tool_calls: tuple[Any, ...] | list[Any],
    *,
    kernel: Any,
    runtime: Any,
    result: Any,
    request_id: str,
    tool_resolution_context: Any | None,
    outcomes: list[Any],
    working_messages: list[dict[str, object]],
    iteration_calls: list[Any],
    streamed_event_types: set[str],
    outcome_index: int,
    tool_contract: Any | None = None,
    plan_mode: bool = False,
    read_only: bool = False,
    request_disabled_tools: frozenset[str] = frozenset(),
    session_id: str | None = None,
) -> tuple[list[tuple[Any, int]], int]:
    """Settle calls blocked before dispatch and return executable calls in order.

    An assembled request ``tool_contract`` entry is authoritative when supplied.
    When the contract has no entry, fall back to the MCP client descriptor.
    """
    remaining: list[tuple[Any, int]] = []
    remaining_hidden_names = _remaining_deferred_names(kernel, tool_resolution_context)
    # One changing `computer` step a model message: the second would be aimed at an unseen screen.
    computer_changed = False
    for call in tool_calls:
        kernel._assert_valid_tool_call(call)
        outcome_index += 1
        entry, descriptor = (
            contract_entry_for_call(kernel, tool_contract, call.tool_id)
            if tool_contract is not None
            else (None, None)
        )

        tool_result = _preparation_blocked(call, getattr(runtime, "request_context", None))
        if (
            tool_result is None
            and entry is not None
            and not entry.available
            and call.tool_id != TOOL_SEARCH_TOOL_NAME
        ):
            if entry.reason == TOOL_NOT_EXPOSED_REASON and entry.deferred:
                tool_result = kernel._build_deferred_outcome(call)
            else:
                tool_result = _blocked_outcome(
                    call,
                    output=_tool_assembly.blocked_tool_message(call.tool_id, entry.reason),
                    error_code=_tool_assembly.blocked_tool_error_code(entry.reason),
                    metadata=_tool_assembly.blocked_tool_metadata(entry.reason),
                )

        if descriptor is None and (read_only or call.coerced):
            descriptor = kernel._mcp_client.tool_descriptor(call.tool_id)

        if (
            tool_result is None
            and read_only
            and descriptor is not None
            and effective_side_effecting(descriptor, call.arguments)
            and not is_plan_artifact_write_eligible(
                descriptor,
                call.tool_id,
                call.arguments,
                plan_mode=plan_mode,
                read_only=read_only,
            )
            and not _read_only.is_allowed_verdict(
                (ro_pair := _read_only.read_only_command_verdict_and_reason(
                    kernel, call, descriptor, runtime
                ))[0]
            )
        ):
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.read_only_tool_call_rejected",
                message=(
                    "Rejected side-effecting tool call during a read-only "
                    f"request: {call.tool_id}"
                ),
                status="failure",
                data={"tool": call.tool_id, "code": CMP_MODE_TOOL_BLOCKED},
                request_id=request_id,
                session_id=session_id,
            )
            tool_result = _blocked_outcome(
                call,
                output=_read_only.read_only_command_refusal(ro_pair[0], reason=ro_pair[1]) or (
                    f"Tool '{call.tool_id}' is unavailable because this request "
                    "is read-only."
                ),
                error_code=CMP_MODE_TOOL_BLOCKED,
                metadata={"read_only_blocked": True},
            )

        if (
            tool_result is None
            and entry is None
            and tool_contract is None
            and call.tool_id in request_disabled_tools
        ):
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.request_disabled_tool_call_rejected",
                message=f"Rejected model tool call disabled by request preferences: {call.tool_id}",
                status="failure",
                data={"tool": call.tool_id, "code": CMP_TOOL_DISABLED},
                request_id=request_id,
                session_id=session_id,
            )
            tool_result = _blocked_outcome(
                call,
                output=f"Tool '{call.tool_id}' is disabled for this request by tool preferences.",
                error_code=CMP_TOOL_DISABLED,
                metadata={"request_preference_disabled": True},
            )

        if (
            tool_result is None
            and entry is None
            and tool_contract is None
            and call.tool_id != TOOL_SEARCH_TOOL_NAME
            and _is_deferred_tool_call(
                kernel,
                call,
                tool_resolution_context,
                remaining_hidden_names=remaining_hidden_names,
            )
        ):
            tool_result = kernel._build_deferred_outcome(call)

        if (
            tool_result is None
            and call.coerced
            and descriptor is not None
            and effective_side_effecting(descriptor, call.arguments)
        ):
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.coerced_args_rejected",
                message=f"Rejected side-effecting tool '{call.tool_id}' with coerced arguments",
                status="failure",
                data={"tool": call.tool_id, "code": CMP_TOOL_COERCED_ARGS_REJECTED},
                request_id=request_id,
                session_id=session_id,
            )
            tool_result = _blocked_outcome(
                call,
                output=(
                    f"Tool '{call.tool_id}' rejected: provider emitted malformed arguments "
                    "for a side-effecting tool."
                ),
                error_code=CMP_TOOL_COERCED_ARGS_REJECTED,
                metadata={
                    "coerced_arguments_rejected": True,
                    "reason": "malformed_side_effecting_arguments",
                },
            )

        if tool_result is None:
            placeholder_reason = _placeholder_arguments_reason(call, descriptor)
            if placeholder_reason is not None:
                log_event(
                    logger,
                    logging.WARNING,
                    component="ai.router",
                    event="ai.router.placeholder_tool_call_rejected",
                    message=(
                        "Rejected tool call whose arguments are the schema example "
                        f"placeholders: {call.tool_id}"
                    ),
                    status="failure",
                    data={
                        "tool": call.tool_id,
                        "reason": placeholder_reason,
                        "code": CMP_TOOL_PLACEHOLDER_ARGUMENTS_REJECTED,
                    },
                    request_id=request_id,
                    session_id=session_id,
                )
                tool_result = _blocked_outcome(
                    call,
                    output=(
                        f"Tool '{call.tool_id}' was not executed: the arguments are the "
                        "schema example placeholders, not real values. Supply real "
                        "arguments, or if no tool is needed, answer the user directly."
                    ),
                    error_code=CMP_TOOL_PLACEHOLDER_ARGUMENTS_REJECTED,
                    metadata={
                        "placeholder_arguments_rejected": True,
                        "reason": placeholder_reason,
                    },
                )

        tool_result, computer_changed = _computer_look_first(call, tool_result, computer_changed)

        if tool_result is None:
            remaining.append((call, outcome_index))
            continue

        _record_filtered_outcome(
            kernel=kernel,
            runtime=runtime,
            result=result,
            request_id=request_id,
            call=call,
            outcome_index=outcome_index,
            tool_result=tool_result,
            outcomes=outcomes,
            working_messages=working_messages,
            iteration_calls=iteration_calls,
            streamed_event_types=streamed_event_types,
        )
    return remaining, outcome_index
