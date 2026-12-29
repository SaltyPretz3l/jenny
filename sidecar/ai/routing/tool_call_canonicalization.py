"""Tool-call normalization shared before dispatch emits."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from sidecar.ai.error_codes import CMP_LOOP_INVALID_TOOL_CALL
from sidecar.ai.routing.provider_tool_limits import (
    MAX_PROVIDER_TOOL_CALLS,
    MAX_TOOL_CALL_AGGREGATE_ARGUMENT_BYTES,
    safe_unique_tool_call_id,
    serialized_tool_arguments,
    tool_argument_byte_cap,
    tool_call_id_diagnostic_label,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, canonicalize_tool_arguments
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest, provider_tool_name
from sidecar.ai.tools.plan_artifact_policy import strip_plan_artifact_write_arg

MODEL_TOOL_ID_ALIASES: dict[str, str] = {
    "list_files": "list_dir",
    "web:web_search": "web_search",
    "web:fetch_url": "fetch_url",
}
COALESCIBLE_TOOL_IDS: frozenset[str] = frozenset()
# Tag on a web_search call whose empty query was filled from the user's prompt.
WEB_SEARCH_QUERY_FROM_PROMPT = "query_from_prompt"
_WEB_SEARCH_FALLBACK_QUERY_CHARS = 200


def _canonical_tool_call_key(call: ToolCallRequest) -> tuple[str, str]:
    return (
        str(call.tool_id or "").strip(),
        json.dumps(call.arguments, sort_keys=True, separators=(",", ":"), default=str),
    )


def _strip_self_prefixed_tool_id(raw_tool_id: str) -> str:
    left, separator, right = raw_tool_id.partition(":")
    normalized_left = left.strip().lower()
    normalized_right = right.strip().lower()
    if separator and normalized_left and normalized_right and normalized_left == normalized_right:
        return right.strip()
    return raw_tool_id


def canonical_model_tool_id(raw_tool_id: str) -> str:
    """The tool id dispatch runs for a model-emitted tool name."""

    normalized_tool_id = _strip_self_prefixed_tool_id(raw_tool_id)
    return MODEL_TOOL_ID_ALIASES.get(normalized_tool_id, normalized_tool_id)


def restore_offered_tool_names(
    tool_calls: tuple[ToolCallRequest, ...], tool_payload: Any
) -> tuple[ToolCallRequest, ...]:
    """Give a call back the full name of an offered tool whose name was shortened for the provider.

    Runs before any gate, so permission rules and the request contract match the
    name they are keyed by. A short name two offered tools share stays unresolved.
    """
    full_names: dict[str, str] = {}
    for tool in tool_payload or ():
        name = str(tool.get("name") or "").strip()
        short = provider_tool_name(name)
        if short != name:
            full_names[short] = "" if full_names.get(short, name) != name else name
    if not full_names:
        return tool_calls
    return tuple(
        replace(call, tool_id=full_names.get(call.tool_id) or call.tool_id) for call in tool_calls
    )


def canonicalize_tool_calls(
    tool_calls: tuple[ToolCallRequest, ...],
    *,
    used_call_ids: set[str] | None = None,
) -> tuple[tuple[ToolCallRequest, ...], list[dict[str, str]], int]:
    """Return canonicalized calls, alias records, and coalesced duplicate count.

    ``used_call_ids`` is the caller-owned de-collision namespace. Callers that
    span more than one generation (the tool loop, which reuses a TURN-scoped
    set) pass their own set so an id-less provider cannot mint the same
    synthetic id on two consecutive iterations. Omitting it keeps the legacy
    per-batch behavior for single-generation callers and tests.
    """

    canonical_calls: list[ToolCallRequest] = []
    aliases: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    used_call_ids = used_call_ids if used_call_ids is not None else set()
    coalesced_count = 0
    raw_count_exceeded = len(tool_calls) > MAX_PROVIDER_TOOL_CALLS
    bounded_calls = tool_calls[: MAX_PROVIDER_TOOL_CALLS + 1]
    for ordinal, call in enumerate(bounded_calls, start=1):
        raw_call_id = str(call.call_id or "").strip()
        canonical_call_id = safe_unique_tool_call_id(
            raw_call_id,
            ordinal=ordinal,
            used_ids=used_call_ids,
        )
        raw_tool_id = str(call.tool_id or "").strip()
        canonical_tool_id = canonical_model_tool_id(raw_tool_id)
        canonical_call = call
        sanitized_arguments = strip_plan_artifact_write_arg(call.arguments)
        if sanitized_arguments != call.arguments:
            canonical_call = replace(canonical_call, arguments=sanitized_arguments)
        if canonical_call_id != raw_call_id:
            # Synthesizing an id keeps blank/duplicate/id-less calls distinct
            # (H17) but is pure bookkeeping: arguments and target are untouched,
            # so it must NOT mark the call coerced — that rule rejects every
            # side-effecting call from providers that omit call ids.
            canonical_call = replace(
                canonical_call,
                call_id=canonical_call_id,
            )
            aliases.append(
                {
                    "call_id": canonical_call_id,
                    "field": "call_id",
                    "from": tool_call_id_diagnostic_label(raw_call_id),
                    "to": canonical_call_id,
                }
            )
        if canonical_tool_id != raw_tool_id:
            canonical_call = replace(
                canonical_call,
                tool_id=canonical_tool_id,
                coerced=True,
            )
            aliases.append(
                {
                    "call_id": canonical_call_id,
                    "from": raw_tool_id,
                    "to": canonical_tool_id,
                }
            )
        if canonical_tool_id in COALESCIBLE_TOOL_IDS:
            key = _canonical_tool_call_key(canonical_call)
            if not raw_count_exceeded and key in seen:
                coalesced_count += 1
                continue
            seen.add(key)
        canonical_calls.append(canonical_call)
    return tuple(canonical_calls), aliases, coalesced_count


def validate_provider_tool_call_limits(
    tool_calls: tuple[ToolCallRequest, ...],
) -> tuple[
    tuple[ToolCallRequest, ...],
    tuple[tuple[ToolCallRequest, ToolExecutionFailure], ...],
]:
    """Reject over-count and over-byte provider calls before policy or approval."""

    accepted: list[ToolCallRequest] = []
    rejected: list[tuple[ToolCallRequest, ToolExecutionFailure]] = []
    aggregate_bytes = 0
    for ordinal, call in enumerate(tool_calls, start=1):
        if ordinal > MAX_PROVIDER_TOOL_CALLS:
            reason = f"provider tool-call batch exceeds {MAX_PROVIDER_TOOL_CALLS} calls"
        else:
            argument_bytes = len(serialized_tool_arguments(call.arguments))
            # The per-tool cap (smaller for path-only builtins) is enforced here
            # for every engine; only the vLLM stream also stops generating on it.
            call_cap = tool_argument_byte_cap(call.tool_id)
            if argument_bytes > call_cap:
                reason = (
                    "provider tool-call arguments exceed the "
                    f"{call_cap}-byte per-call limit"
                )
            elif aggregate_bytes + argument_bytes > MAX_TOOL_CALL_AGGREGATE_ARGUMENT_BYTES:
                reason = (
                    "provider tool-call arguments exceed the "
                    f"{MAX_TOOL_CALL_AGGREGATE_ARGUMENT_BYTES}-byte aggregate limit"
                )
            else:
                aggregate_bytes += argument_bytes
                accepted.append(call)
                continue
        rejected.append(
            (
                call,
                ToolExecutionFailure(
                    code=CMP_LOOP_INVALID_TOOL_CALL,
                    message=reason,
                    retryable=False,
                ),
            )
        )
        if ordinal > MAX_PROVIDER_TOOL_CALLS:
            break
    return tuple(accepted), tuple(rejected)


def canonicalize_tool_call_arguments(
    tool_calls: tuple[ToolCallRequest, ...],
    *,
    workspace_root: str | os.PathLike[str] | None = None,
) -> tuple[
    tuple[ToolCallRequest, ...],
    list[dict[str, str]],
    tuple[tuple[ToolCallRequest, ToolExecutionFailure], ...],
]:
    """Canonicalize per-tool argument aliases and isolate conflicting calls.

    Runs after ``canonicalize_tool_calls``, which already stripped the
    sidecar-only plan-artifact capability from every call's arguments.

    ``workspace_root`` is the request's bound root. A simple git path operand
    is pinned behind ``--`` only when it exists under that root (and the call's
    ``cwd``); without a root nothing is pinned.
    """

    canonical_calls: list[ToolCallRequest] = []
    aliases: list[dict[str, str]] = []
    conflicts: list[tuple[ToolCallRequest, ToolExecutionFailure]] = []
    for call in tool_calls:
        if not isinstance(call.arguments, dict):
            canonical_calls.append(call)
            continue
        try:
            arguments, call_aliases = canonicalize_tool_arguments(
                tool_name=str(call.tool_id or "").strip(),
                arguments=call.arguments,
            )
        except ToolExecutionFailure as error:
            conflicts.append((call, error))
            continue
        # Pin simple implicit paths before policy, approval and dispatch see the call.
        command = arguments.get("command")
        if call.tool_id == "run_command" and isinstance(command, str):
            from sidecar.ai.tools.builtins.shell_git_security import explicit_git_read_paths

            cwd = arguments.get("cwd")
            arguments = {
                **arguments,
                "command": explicit_git_read_paths(
                    command,
                    root=workspace_root,
                    cwd=cwd if isinstance(cwd, str) else None,
                ),
            }
        canonical_call = call
        if arguments != call.arguments:
            canonical_call = replace(call, arguments=arguments)
        canonical_calls.append(canonical_call)
        call_id = str(call.call_id or "").strip()
        aliases.extend({"call_id": call_id, **alias} for alias in call_aliases)
    return tuple(canonical_calls), aliases, tuple(conflicts)


def repair_web_search_query_arguments(
    tool_calls: tuple[ToolCallRequest, ...],
    *,
    latest_user_content: str,
) -> tuple[tuple[ToolCallRequest, ...], list[dict[str, str]]]:
    """Repair empty `web_search` query arguments from the triggering prompt.

    Some local tool-call parsers can emit the correct read-only tool name but
    drop its argument object. For `web_search`, the user's latest request is
    already the intended search query, so repair that narrow shape before
    schema validation rejects it. The query is the prompt's first non-blank
    line, capped, and the call carries the ``query_from_prompt`` repair tag.
    """

    first_line = next(
        (line.strip() for line in str(latest_user_content or "").splitlines() if line.strip()),
        "",
    )
    fallback_query = first_line[:_WEB_SEARCH_FALLBACK_QUERY_CHARS].rstrip()
    if not fallback_query:
        return tool_calls, []

    repaired_calls: list[ToolCallRequest] = []
    repairs: list[dict[str, str]] = []
    for call in tool_calls:
        if str(call.tool_id or "").strip() != "web_search":
            repaired_calls.append(call)
            continue
        arguments = dict(call.arguments or {})
        existing_query = arguments.get("query")
        if isinstance(existing_query, str) and existing_query.strip():
            repaired_calls.append(call)
            continue
        arguments["query"] = fallback_query
        repaired_calls.append(
            replace(
                call,
                arguments=arguments,
                argument_repairs=(*call.argument_repairs, WEB_SEARCH_QUERY_FROM_PROMPT),
            )
        )
        repairs.append(
            {
                "call_id": str(call.call_id or "").strip(),
                "tool": "web_search",
                "field": "query",
            }
        )
    return tuple(repaired_calls), repairs


def canonicalize_generation_result(
    result: GenerationResult, *, request_id: str,
    log_event: Callable[..., Any], logger: logging.Logger,
) -> GenerationResult:
    """Normalize a completed stream's calls and retain the existing diagnostic record."""
    if result.tool_calls:
        canonical_calls, coerced_aliases, coalesced_count = (
            canonicalize_tool_calls(
                result.tool_calls
            )
        )
        if canonical_calls != result.tool_calls:
            result = replace(
                result,
                tool_calls=canonical_calls,
            )
        if coerced_aliases or coalesced_count:
            log_event(
                logger,
                logging.INFO,
                component="ai.router",
                event="ai.router.tool_calls_canonicalized",
                message="Canonicalized model tool calls before dispatch.",
                status="recovered",
                data={
                    "aliases": coerced_aliases,
                    "coalesced_count": coalesced_count,
                    "remaining_count": len(result.tool_calls),
                },
                request_id=request_id,
            )
    return result


__all__ = [
    "COALESCIBLE_TOOL_IDS",
    "MODEL_TOOL_ID_ALIASES",
    "WEB_SEARCH_QUERY_FROM_PROMPT",
    "canonical_model_tool_id",
    "canonicalize_generation_result",
    "canonicalize_tool_call_arguments",
    "canonicalize_tool_calls",
    "repair_web_search_query_arguments",
    "restore_offered_tool_names",
    "validate_provider_tool_call_limits",
]
