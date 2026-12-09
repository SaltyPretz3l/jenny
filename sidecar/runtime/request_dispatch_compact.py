"""Manual ``chat.compact`` method dispatch helper extracted from request_dispatch.py.

Handles the ``chat.compact`` JSON-RPC request/response method: a user-initiated
"compact now" trigger that runs the SAME ``compact_context()`` the auto path in
``chat_decision.py`` uses — no forked compaction logic. Electron owns canonical
history, so the request carries the session's message list in params; the
handler compacts it, replies with a structured result, and re-emits the
EXISTING ``context.compacted`` notification on success.

Fail-closed contract (never raises across the sidecar boundary):
- circuit breaker open            -> ``{"status": "error", "reason": "circuit_breaker_open"}``
- no messages to compact          -> ``{"status": "error", "reason": "no_active_turn"}``
- nothing older than the latest round to fold
  -> ``{"status": "ok", "compacted": false, "reason": "single_round" | "no_user_round"}``
- compaction raised / insufficient / no summary
  -> ``{"status": "error", "reason": "compaction_failed"}``

Token figures are on the next ``chat.send``'s basis: Electron sends the same
prepared history that send would carry (snapshot applied, full tool output),
and the estimate uses the budget tracker's tokenizer backend like the send
path. ``conversation_tokens`` is that history's size and ``foldable_tokens``
the part older than the latest round, which a summary would replace. The live
request's prompt block and tool schemas are not part of this request.

Manual and automatic compaction share the router's per-session breaker
registry (row 230): one breaker per session, reset after its five-minute
cooldown, so a manual failure and an automatic one count against the same
session and never against another session's.
"""

from __future__ import annotations

import logging
import sys
from dataclasses import dataclass
from typing import Any, Callable

from sidecar.ai.config import resolve_effective_max_tokens
from sidecar.ai.container import BrainContainer
from sidecar.ai.context.compaction import (
    CompactionResult,
    _split_leading_system_run,
    compact_context,
    compaction_policy,
)
from sidecar.ai.context.compaction_prompts import resolve_compaction_prompt
from sidecar.ai.context.compaction_window import split_for_compaction
from sidecar.ai.context.context_count import normalize_context_calibration, resolve_token_scale
from sidecar.ai.context.token_budget import (
    apply_budget_check,
    check_budget,
    estimate_messages_tokens,
)
from sidecar.ai.engines.admitted import InferenceAdmissionError
from sidecar.ai.error_codes import CMP_PROTO_VERSION_MISMATCH
from sidecar.ai.feature_flags import (
    FEATURE_PROMPT_CACHE,
    is_feature_flag_enabled,
)
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.protocol import CHAT_COMPACT_METHOD, CONTEXT_COMPACTED_METHOD
from sidecar.runtime.chat_helpers import notification_context
from sidecar.runtime.diagnostics import log_event, sanitize_diagnostic_text
from sidecar.runtime.inference_admission import (
    build_auxiliary_inference_admission_callback,
    inference_context_from_params,
)
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.rpc import (
    error_response,
    notification,
    result_response,
    validate_accept_version,
)

INVALID_PARAMS_CODE = -32602
NOT_INITIALIZED_CODE = -32002
PROTOCOL_VERSION_MISMATCH = CMP_PROTO_VERSION_MISMATCH

_ERROR_DETAIL_MAX_CHARS = 300

@dataclass(frozen=True)
class _ManualCompaction:
    result: CompactionResult
    foldable_tokens: int
    not_needed_reason: str


@dataclass(frozen=True)
class _CompactRequestContext:
    initialized: bool
    message_id: Any
    params: dict[str, Any]
    brain_container: BrainContainer
    logger: logging.Logger
    session_id: str | None
    request_id: str
    inference_admission: Any | None


def _emit_log_event(logger: logging.Logger, level: int, **kwargs: Any) -> None:
    # Route through request_dispatch's ``log_event`` symbol when present so a test
    # that monkeypatches the parent module's logger also captures this helper's
    # events; fall back to the directly-imported ``log_event`` otherwise. Mirrors
    # the sibling request_dispatch_* dispatchers.
    request_dispatch_module = sys.modules.get("sidecar.runtime.request_dispatch")
    log_event_fn = getattr(request_dispatch_module, "log_event", log_event)
    log_event_fn(logger, level, **kwargs)


def _outcome(
    initialized: bool,
    response: dict[str, Any] | None,
    notifications: list[dict[str, Any]] | None = None,
) -> ProcessOutcome:
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=response,
        notifications=notifications or [],
    )


def _error_result(
    initialized: bool,
    message_id: Any,
    reason: str,
    **extra: Any,
) -> ProcessOutcome:
    return _outcome(
        initialized,
        result_response(message_id, {"status": "error", "reason": reason, **extra}),
    )


def _compactable_messages(params: dict[str, Any]) -> list[dict[str, Any]]:
    raw = params.get("messages")
    if not isinstance(raw, list):
        return []
    return [entry for entry in raw if isinstance(entry, dict)]


def _split_rounds(
    messages: list[dict[str, Any]],
    budget: Any,
    backend: Any,
    reserved_tokens: int = 0,
) -> tuple[list[dict[str, Any]], str]:
    """The rows a summary would fold, and why there are none.

    The same manual cut ``compact_context`` makes (compaction_split): the tail
    starts on a user row and keeps about six recent messages, so only what
    precedes it (after any leading system run) folds.
    """
    leading_system, conversation = _split_leading_system_run(messages)
    split = split_for_compaction(
        conversation,
        budget,
        backend,
        mode="manual",
        num_tools=0,
        threshold=budget.auto_compact_threshold(0),
        fixed_tokens=estimate_messages_tokens(leading_system, backend) + reserved_tokens,
    )
    if not split.tail:
        return split.summary_source, "no_user_round"
    return split.summary_source, "" if split.summary_source else "single_round"


def _session_breaker(context: _CompactRequestContext) -> Any:
    """The session's breaker from the router's registry (shared with the auto path)."""
    return context.brain_container.stack.router._compaction_breakers.for_key(context.session_id)


def process_compact_method(  # noqa: PLR0911, PLR0913 -- uniform dispatch hook contract
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    *,
    write_message: Callable[[dict[str, Any]], None] | None = None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None = None,
) -> ProcessOutcome | None:
    """Dispatch the manual ``chat.compact`` JSON-RPC method.

    Returns ``None`` if ``method`` is not ``chat.compact``.
    """
    if method != CHAT_COMPACT_METHOD:
        return None

    version_error = validate_accept_version(
        method=method,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is not None:
        return _outcome(initialized, version_error)

    if message_id is None:
        return _outcome(initialized, None)

    if not initialized:
        return _outcome(
            initialized,
            error_response(
                message_id,
                code=NOT_INITIALIZED_CODE,
                message="Sidecar not initialized — engine unavailable.",
            ),
        )

    safe_params = params if isinstance(params, dict) else {}
    try:
        inference_context = inference_context_from_params(safe_params)
    except ValueError as error:
        return _outcome(
            initialized,
            error_response(
                message_id,
                code=INVALID_PARAMS_CODE,
                message="invalid inference_context",
                data={"detail": str(error)},
            ),
        )
    legacy_session_id = str(safe_params.get("session_id") or "").strip() or None
    legacy_request_id = str(safe_params.get("request_id") or "").strip() or None
    if inference_context is not None and (
        inference_context.session_id != legacy_session_id
        or inference_context.request_id != legacy_request_id
    ):
        return _outcome(
            initialized,
            error_response(
                message_id,
                code=INVALID_PARAMS_CODE,
                message="invalid inference_context",
                data={"detail": "inference_context must match compact request identity"},
            ),
        )
    session_id = (
        inference_context.session_id
        if inference_context is not None
        else legacy_session_id
    )
    request_id = (
        inference_context.request_id
        if inference_context is not None
        else legacy_request_id
        or f"manual_compact_{session_id or 'unknown'}"
    )

    return _process_compact_request(
        _CompactRequestContext(
            initialized=initialized,
            message_id=message_id,
            params=safe_params,
            brain_container=brain_container,
            logger=logger,
            session_id=session_id,
            request_id=request_id,
            inference_admission=build_auxiliary_inference_admission_callback(
                context=inference_context,
                write_message=write_message,
                response_reader_factory=response_reader_factory,
            ),
        )
    )


def _process_compact_request(context: _CompactRequestContext) -> ProcessOutcome:
    initialized = context.initialized
    message_id = context.message_id
    safe_params = context.params
    brain_container = context.brain_container
    logger = context.logger
    session_id = context.session_id
    request_id = context.request_id

    stack = brain_container.stack
    config = stack.config
    feature_flags = getattr(config, "feature_flags", None) or {}

    # "no_active_turn" is the wire reason for "nothing to compact": empty,
    # missing, or all-non-dict message lists all funnel here. The renderer
    # surfaces it as a benign "nothing to compact" note.
    messages = _compactable_messages(safe_params)
    if not messages:
        return _error_result(initialized, message_id, "no_active_turn")

    # Single evaluation: seconds_until_reset() auto-closes an elapsed window
    # via its internal is_open() and returns > 0 iff the breaker is open, so
    # the guard and the reported retry window can never disagree.
    retry_after_seconds = _session_breaker(context).seconds_until_reset()
    if retry_after_seconds > 0:
        return _error_result(
            initialized,
            message_id,
            "circuit_breaker_open",
            retry_after_seconds=round(retry_after_seconds, 1),
        )

    _emit_log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch_compact",
        event="sidecar.runtime.chat_compact",
        message="Processing manual chat.compact request",
        status="start",
        data={"session_id": session_id, "message_count": len(messages)},
        request_id=request_id,
    )

    manual = _run_manual_compaction(context, messages, feature_flags)
    if isinstance(manual, ProcessOutcome):
        return manual
    compaction_result = manual.result
    not_needed_reason = "" if compaction_result.compacted else (
        manual.not_needed_reason or "not_needed"
    )

    _emit_log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch_compact",
        event="sidecar.runtime.chat_compact",
        message="Manual chat.compact completed",
        status="success",
        data={
            "strategy": compaction_result.strategy,
            "tokens_before": compaction_result.tokens_before,
            "tokens_after": compaction_result.tokens_after,
            "foldable_tokens": manual.foldable_tokens,
            "reason": not_needed_reason,
        },
        request_id=request_id,
    )

    summary_source_dropped = (
        max(0, int(compaction_result.summary_input_dropped_messages or 0))
        if compaction_result.compacted
        else 0
    )
    notifications: list[dict[str, Any]] = []
    if compaction_result.compacted:
        # Reuse the EXISTING context.compacted notification — same payload shape
        # the auto path produces via ContextCompactedEvent serialization. Guarded
        # so the never-raises contract covers emission too: a raise here (e.g.
        # a method constant dropping off ALLOWED_NOTIFICATION_METHODS) must
        # degrade to result-without-notification, not kill the main loop.
        try:
            notifications.append(
                notification(
                    CONTEXT_COMPACTED_METHOD,
                    {
                        **notification_context(request_id, trace_id=None, session_id=session_id),
                        "strategy": compaction_result.strategy,
                        "tokens_before": compaction_result.tokens_before,
                        "tokens_after": compaction_result.tokens_after,
                        "summary_source_dropped_messages": summary_source_dropped,
                        "target_met": compaction_result.target_met,
                    },
                )
            )
        except Exception:  # never raise across the boundary
            logger.exception("manual chat.compact notification emission failed")
            notifications = []

    return _outcome(
        initialized,
        result_response(
            message_id,
            {
                "status": "ok",
                "compacted": compaction_result.compacted,
                "strategy": compaction_result.strategy,
                "tokens_before": compaction_result.tokens_before,
                "tokens_after": compaction_result.tokens_after,
                "conversation_tokens": compaction_result.tokens_before,
                "foldable_tokens": manual.foldable_tokens,
                "summary_source_dropped_messages": summary_source_dropped,
                "target_met": compaction_result.target_met,
                **({"reason": not_needed_reason} if not_needed_reason else {}),
                # JCA-003: the compacted replacement history. Electron owns
                # canonical history, so the result must carry the messages or
                # the pass is spent and discarded. Omitted when nothing was
                # compacted (strategy "none") — there is nothing to persist.
                **(
                    {"messages": list(compaction_result.messages)}
                    if compaction_result.compacted
                    else {}
                ),
            },
        ),
        notifications,
    )


def _next_request_overhead(params: dict[str, Any], budget: Any) -> int:
    """What the next chat.send adds to these messages: system prompt and tool schemas.

    Canonical history carries neither, so a tail sized without them can leave the
    next turn over its own compaction point (row 230 audit M6). Electron sends the
    figure from the content-free context preview; without it a quarter of the window
    is held back, the cap the tool reserve itself takes.
    """
    window = int(budget.context_window)
    raw = params.get("fixed_overhead_tokens")
    if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 0:
        return min(raw, window // 2)  # a client figure claims at most half the window
    return window // 4


def _run_manual_compaction(
    context: _CompactRequestContext,
    messages: list[dict[str, Any]],
    feature_flags: Any,
) -> _ManualCompaction | ProcessOutcome:
    """Run compaction and map every failure to the dispatcher result contract."""
    stack = context.brain_container.stack
    config = stack.config
    try:
        # The session's last calibration counts in the provider's units, as chat.send does.
        token_scale, scale_source = resolve_token_scale(
            engine=stack.engine,
            config=config,
            messages=messages,
            tool_payload=(),
            calibration=normalize_context_calibration(context.params.get("context_calibration")),
            allow_exact=False,
        )
        _messages, budget, tracker = apply_budget_check(
            messages,
            config,
            stack.engine,
            num_tools=0,
            token_scale=token_scale,
            scale_source=scale_source,
        )
        # Reserved for the kept tail and target only: the summariser's own request
        # carries no system prompt or tools, so its input limit keeps the whole window.
        overhead = _next_request_overhead(context.params, budget) if budget is not None else 0
        if budget is None or tracker is None or tracker.backend is None:
            return _error_result(
                context.initialized,
                context.message_id,
                "compaction_failed",
                detail="token budget unavailable",
            )
        generate_fn = stack.router._build_compaction_generate_fn(
            request_id=context.request_id,
            max_tokens=min(
                budget.reserved_for_summary,
                resolve_effective_max_tokens(
                    config.max_tokens,
                    stack.engine.get_model_max_output_tokens(),
                    user_override=getattr(config, "resolved_user_max_output_tokens", None),
                ),
            ),
            prompt_cache_enabled=is_feature_flag_enabled(
                feature_flags,
                FEATURE_PROMPT_CACHE,
            ),
            runtime=LoopRuntime(
                request_id=context.request_id,
                session_id=str(context.session_id or ""),
                inference_admission=context.inference_admission,
            ),
        )
        # Manual requests carry no live system preamble: the figures count the
        # conversation only. The compacted replacement messages are returned in
        # the result (JCA-003): Electron persists them as a session-owned
        # compaction snapshot and substitutes them for the summarized prefix on
        # future chat.send calls.
        foldable, not_needed_reason = _split_rounds(messages, budget, tracker.backend, overhead)
        result = compact_context(
            messages,
            budget,
            backend=tracker.backend,
            generate_fn=generate_fn,
            num_tools=0,
            base_prompt=resolve_compaction_prompt(config),
            circuit_breaker=_session_breaker(context),
            force=True,
            mode="manual",
            # The summary prompt says the touched-files list is appended after it (row
            # 230 audit): manual compaction carries the policy that appends it, as preflight.
            policy=compaction_policy(feature_flags),
            reserved_tokens=overhead,
        )
        if result.error is None and result.compacted:
            post_compaction_tokens = estimate_messages_tokens(result.messages, tracker.backend)
            post_compaction_status = check_budget(
                post_compaction_tokens,
                budget,
                num_tools=0,
            )
            if post_compaction_status.level == "error":
                return _error_result(
                    context.initialized,
                    context.message_id,
                    "compaction_failed",
                    detail=(
                        f"post-compaction token count {post_compaction_tokens} vs "
                        f"budget error threshold {budget.error_threshold(0)}"
                    ),
                )
    except InferenceAdmissionError:
        raise
    except Exception as error:  # never raise across the boundary
        context.logger.exception("manual chat.compact failed")
        return _error_result(
            context.initialized,
            context.message_id,
            "compaction_failed",
            # result_response does not sanitize; redact before the wire.
            detail=sanitize_diagnostic_text(str(error), limit=_ERROR_DETAIL_MAX_CHARS),
        )

    if not_needed_reason and result.strategy == "micro" and result.error is None:
        # Only the latest round is present and a summary keeps it verbatim, so a
        # forced pass past the threshold can only clear tool output in place,
        # which the manual path never persists. Nothing to compact. (A round
        # too long even after that still reports its compaction_failed.)
        result = CompactionResult(
            messages=list(messages),
            strategy="none",
            tokens_before=result.tokens_before,
            tokens_after=result.tokens_before,
        )
    if result.error is not None:
        return _error_result(
            context.initialized,
            context.message_id,
            "compaction_failed",
            detail=sanitize_diagnostic_text(str(result.error), limit=_ERROR_DETAIL_MAX_CHARS),
        )
    if result.strategy == "micro":
        _emit_log_event(
            context.logger,
            logging.WARNING,
            component="runtime.request_dispatch_compact",
            event="sidecar.runtime.chat_compact",
            message="Manual chat.compact produced no summary",
            status="failure",
            data={
                "summary_failure_code": result.summary_failure_code,
                "tokens_before": result.tokens_before,
                "tokens_after": result.tokens_after,
            },
            request_id=context.request_id,
        )
        return _error_result(
            context.initialized,
            context.message_id,
            "compaction_failed",
            detail=result.summary_failure_code or "summary_not_created",
        )
    return _ManualCompaction(
        result=result,
        foldable_tokens=estimate_messages_tokens(foldable, tracker.backend),
        not_needed_reason=not_needed_reason,
    )
