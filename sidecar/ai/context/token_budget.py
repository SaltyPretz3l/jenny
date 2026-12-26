"""Token counting and budget calculation.

Provider-agnostic context budget management with pluggable tokenizer
backends.  The default ``CharEstimationBackend`` uses a 4-chars-per-token
heuristic that works across all providers without external dependencies.

Feature-flag gated via ``FEATURE_TOKEN_BUDGET``.
"""

from __future__ import annotations

import json
import logging
import math
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, Iterable, Mapping, Protocol, runtime_checkable

from sidecar.ai.config_models import (  # noqa: F401 - the resolvers are re-exported
    API_PROVIDER_DEFAULT_COMPACT_TOKENS,
    AUTO_COMPACT_RATIO_CAP,
    AUTO_COMPACT_RATIO_DEFAULT,
    resolve_auto_compact_ratio,
    resolve_auto_compact_tokens,
)
from sidecar.ai.context.context_rows import CONTEXT_ROLE, render_context_content

if TYPE_CHECKING:
    from sidecar.ai.config_models import RuntimeConfig
    from sidecar.ai.engines.base import BaseEngine

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Tokenizer backend protocol
# ---------------------------------------------------------------------------

_CHARS_PER_TOKEN = 4
# Measured ~1.37x undercount on digit-heavy CSV/code (HB-028), plus margin.
CHAR_ESTIMATION_HEADROOM = 0.30
_MESSAGE_OVERHEAD_TOKENS = 4  # role / separator / framing per message

# Last-resort window when neither the engine nor the config knows one. Matches
# the CharEstimationBackend fallback so budgeting is self-consistent.
DEFAULT_CONTEXT_WINDOW = 200_000


@runtime_checkable
class TokenizerBackend(Protocol):
    """Provider-agnostic interface for token estimation."""

    def count_tokens(self, text: str) -> int: ...
    def get_context_window(self, model: str) -> int: ...
    def get_max_output_tokens(self, model: str) -> int: ...


class CharEstimationBackend:
    """Default backend using the ~4 chars/token heuristic."""

    @property
    def headroom_factor(self) -> float:
        return CHAR_ESTIMATION_HEADROOM

    @property
    def is_exact_match(self) -> bool:
        return False

    def count_tokens(self, text: str) -> int:
        if not text:
            return 0
        return max(1, len(text) // _CHARS_PER_TOKEN)

    def get_context_window(self, model: str) -> int:
        return 200_000

    def get_max_output_tokens(self, model: str) -> int:
        return 16_384


# ---------------------------------------------------------------------------
# Token budget
# ---------------------------------------------------------------------------

# Defaults are applied when RuntimeConfig leaves the corresponding override
# field as None. See docs/operations/resource-budgets.md § "Token budget
# constants" for the rationale and per-knob semantics. The error-ratio is
# intentionally *not* exposed as an override — it is the non-negotiable
# backstop that marks a context as unrecoverable.
_DEFAULT_RESERVED_FOR_SUMMARY = 8_192
_DEFAULT_TOOL_OVERHEAD = 500

# Smallest output headroom we ever reserve when budgeting, so a usably-small
# window (e.g. a 2K-4K model) still plans for *some* generation room.
_MIN_OUTPUT_RESERVATION = 1_024

# Most of a window that budgeting holds back for the answer. A model's advertised
# answer + thinking allowance (Qwen3.8: 32k + 32k) is generation headroom, not
# prompt headroom: engines shrink the request's ``max_tokens`` to the room left,
# so reserving all of it made a 262k window compact at ~122k. This floor is a
# ~20k summary-sized buffer.
_ANSWER_RESERVATION_FLOOR = 20_480

# Chat templates wrap each schema in framing text the JSON size does not show.
# Measured on llama-server (Qwen3.8 template, 29 Jenny tools): the provider
# prompt exceeded the message estimate by ~1.2x the schemas' chars//4 size.
_TOOL_SCHEMA_FRAMING_FACTOR = 1.25

_WARNING_RATIO = 0.80
_AUTO_COMPACT_RATIO = AUTO_COMPACT_RATIO_DEFAULT
# Auto-compact never reaches the error threshold, however high the ratio is set.
_MAX_AUTO_COMPACT_RATIO = AUTO_COMPACT_RATIO_CAP


# A new turn that starts this close to the trigger compacts first, while the person waits
# anyway (row 183 D2, owner O1 of row 230): the trigger times this share is the point the
# context table's tick shows. A turn already running goes on to the trigger itself.
NEW_TURN_COMPACT_SHARE = 0.9
# The summary request minus its history, at its largest (the five-section prompt, the
# system context at its cap, the end instruction and one retry reminder: about 1.1k,
# pinned under this bound by test_token_budget_generation_reserve.py).
SUMMARIZER_PROMPT_TOKENS = 1_200
# Which term of the trigger formula binds (row 230 C9): the owner's ratio, the API cost
# point, or the room the reply needs.
TRIGGER_REASON_SETTING = "setting"
TRIGGER_REASON_COST_CAP = "cost_cap"
TRIGGER_REASON_REPLY_RESERVE = "reply_reserve"


@dataclass(frozen=True)
class TokenBudget:
    """Per-request context budget derived from engine/config values."""

    context_window: int
    max_output_tokens: int
    output_reservation_tokens: int | None = None
    reserved_for_summary: int = _DEFAULT_RESERVED_FOR_SUMMARY
    tool_overhead_per_tool: int = _DEFAULT_TOOL_OVERHEAD
    warning_ratio: float = _WARNING_RATIO
    auto_compact_ratio: float = _AUTO_COMPACT_RATIO
    # The engine clamps the wire max_tokens to the room the prompt leaves, so
    # the budget need not hold the whole answer + thinking allowance back.
    fitted_output: bool = False
    # Row 166 D3: a compaction point in whole-prompt tokens (the provider's units). The lower of
    # it and the ratio's point wins; None leaves every number as the ratio alone gives it.
    auto_compact_tokens: int | None = None
    # The measured size of the request's tool schemas, in this budget's units (0 when
    # unmeasured). The quarter-window cap on the tool reserve guards a flat or framing-inflated
    # estimate; it never holds back less than the schemas really take, or the prompt the
    # provider receives lands past the trigger (gate 2026-12-12: 17-20k of schemas on 32k).
    tool_schema_tokens: int = 0

    def _output_reservation(self) -> int:
        # Cap the output reservation used for budgeting so a model's advertised
        # final + thinking allowance cannot consume nearly the whole prompt
        # window: never more than a quarter of the window, and for an engine
        # that fits max_tokens to the room the prompt leaves
        # (``fitted_output``), at most the larger of the summary share and the
        # answer floor. Budgeting only: the generation max_tokens sent to the
        # model is computed independently and is NOT reduced here.
        quarter = self.context_window // 4
        output_reservation_cap = min(
            self.context_window,
            max(quarter, _MIN_OUTPUT_RESERVATION),
        )
        requested = max(
            int(
                self.output_reservation_tokens
                if self.output_reservation_tokens is not None
                else self.max_output_tokens
            ),
            0,
        )
        if self.fitted_output:
            requested = min(requested, max(self.summary_reservation(), _ANSWER_RESERVATION_FLOOR))
        return min(requested, output_reservation_cap)

    def tool_overhead(self, num_tools: int = 0) -> int:
        """Tokens reserved for the request's tool schemas (capped at a quarter of the window,
        or at the measured schemas when those are larger, within the room the reply leaves)."""
        cap = self.context_window // 4
        if self.tool_schema_tokens > cap:
            cap = min(self.tool_schema_tokens, max(0, self.context_window - self.reply_floor()))
        return min(self.tool_overhead_per_tool * max(0, int(num_tools)), cap)

    def summary_reservation(self) -> int:
        """Budgeting share for the compaction summary (capped at an eighth)."""
        return min(self.reserved_for_summary, max(self.context_window // 8, 1_024))

    def effective_context(self, num_tools: int = 0) -> int:
        """Room for the messages: the window less the larger generation
        reservation and the tool schemas.

        The answer and the compaction summary are generated by different
        requests, never together, so only the larger of the two is held back
        (TR-006: summing them compacted a 64k / 42-tool window at 26k). The
        transcript-form summary request sends no tool schemas (the shared-prefix
        form sends the live ones, which this room already excludes), and the headroom
        above the compaction thresholds covers its ~1k-token prompt, so history up to
        the error threshold plus the prompt plus the summary share still fits
        the window (pinned in test_token_budget_generation_reserve.py).
        """
        generation_reservation = max(self._output_reservation(), self.summary_reservation())
        raw = self.context_window - generation_reservation - self.tool_overhead(num_tools)
        return max(0, raw)

    def hard_prompt_limit(self) -> int:
        return self.context_window - self._output_reservation()

    def with_reserved_tokens(self, tokens: int) -> "TokenBudget":
        """A budget whose window already carries ``tokens`` the message
        estimator cannot see (current-turn image tiles), so admission and
        compaction judge the prompt the provider will actually receive."""
        reserved = int(tokens or 0)
        if reserved <= 0:
            return self
        point = self.auto_compact_tokens
        return replace(
            self,
            context_window=max(self.context_window - reserved, 1),
            auto_compact_tokens=None if point is None else max(point - reserved, 1),
        )

    def _summary_room(self) -> int:
        # The summary request carries the history, its prompt and the summary share.
        return self.summary_reservation() + SUMMARIZER_PROMPT_TOKENS

    def reply_floor(self) -> int:
        """Room the trigger always leaves: the larger of the reply and the summary request.

        The answer and the compaction summary are generated by different requests, never
        together, so only the larger is held back. A fitted engine's reply is capped at the
        ~20k answer floor (its ``max_tokens`` shrinks to the room left); either way it is at
        most a quarter of the window.
        """
        return max(self._output_reservation(), self._summary_room())

    def _trigger_terms(self) -> list[tuple[int, str]]:
        terms = [
            (int(self.context_window * self.auto_compact_ratio), TRIGGER_REASON_SETTING),
            (self.context_window - self.reply_floor(), TRIGGER_REASON_REPLY_RESERVE),
            # Strictly below the error line, so the two levels stay distinct. Compaction runs
            # before the loop's budget stop, so the error level means it could not make room.
            (self.error_line() - 1, TRIGGER_REASON_REPLY_RESERVE),
        ]
        if self.auto_compact_tokens is not None:
            terms.append((self.auto_compact_tokens, TRIGGER_REASON_COST_CAP))
        return terms

    def trigger(self) -> int:
        """Whole-prompt compaction point, one formula for every engine (row 230 Pillar 2).

        ``min(ratio * window, window - reply_floor, cost point)``. The count's error is not
        a second margin here: an estimated count already judges a window shrunk by its
        headroom (see ``apply_budget_check``), a calibrated one by a small one, an exact one
        by none.
        """
        return max(0, min(point for point, _ in self._trigger_terms()))

    def trigger_reason(self) -> str:
        """Which term sets ``trigger()``; the setting wins a tie."""
        point = self.trigger()
        for value, reason in self._trigger_terms():
            if max(0, value) == point:
                return reason
        return TRIGGER_REASON_SETTING

    def error_line(self) -> int:
        """Whole-prompt point past which the prompt is unrecoverable: the summary request must
        still fit, and so must the reply. A fitted engine's reply keeps half its reservation
        (``max_tokens`` shrinks to the room left); any other engine sends its whole limit, so
        it keeps all of it."""
        output = self._output_reservation()
        answer_room = output // 2 if self.fitted_output else output
        return max(1, self.context_window - max(answer_room, self._summary_room()))

    def _provider_share(self, whole: int, num_tools: int) -> int:
        # Message-estimate thresholds sit below the whole-prompt figure by the tool reserve.
        return max(0, whole - self.tool_overhead(num_tools))

    def warning_threshold(self, num_tools: int = 0) -> int:
        ratio = self.warning_ratio / max(self.auto_compact_ratio, 1e-6)
        return self._provider_share(int(self.trigger() * min(ratio, 1.0)), num_tools)

    def auto_compact_threshold(self, num_tools: int = 0) -> int:
        return self._provider_share(self.trigger(), num_tools)

    def new_turn_threshold(self, num_tools: int = 0) -> int:
        """Message-estimate point at which a new turn compacts before its first call (O1)."""
        return int(self.auto_compact_threshold(num_tools) * NEW_TURN_COMPACT_SHARE)

    def new_turn_tick(self, whole_prompt_point: int, num_tools: int = 0) -> int:
        """The meter's tick (row 230 D2 A): a whole-prompt trigger moved to where a new turn
        compacts. The share applies to the message part, as ``new_turn_threshold`` does, and
        the tool reserve rides on top unchanged."""
        if whole_prompt_point <= 0:
            return 0
        tools = min(self.tool_overhead(num_tools), whole_prompt_point)
        return int((whole_prompt_point - tools) * NEW_TURN_COMPACT_SHARE) + tools

    def meter_compact_threshold(self, num_tools: int = 0) -> int:
        """The compaction trigger in whole-prompt tokens, for the context meter.

        Compaction compares the MESSAGE estimate against a threshold that
        already set the tool schemas aside, while the meter's used figure is
        the provider's whole-prompt count, which includes them. Adding the tool
        reserve back puts both sides of the meter in the same units.
        """
        # The message share plus the tool reserve is the trigger itself; stated so when the
        # schemas fill the trigger and no message share is left (a provider count still
        # compares against the whole figure).
        return self.trigger()

    def error_threshold(self, num_tools: int = 0) -> int:
        return self._provider_share(self.error_line(), num_tools)


# ---------------------------------------------------------------------------
# Message token estimation
# ---------------------------------------------------------------------------


def estimate_messages_tokens(
    messages: Iterable[Mapping[str, Any]],
    backend: TokenizerBackend | None = None,
) -> int:
    """Estimate total token consumption for a message list."""
    if backend is None:
        backend = CharEstimationBackend()
    total = 0
    for message in messages:
        content = message.get("content")
        if message.get("role") == CONTEXT_ROLE:
            # Count the form the model actually receives (preamble + JSON
            # envelope), not the bare body.
            rendered = render_context_content(message)
            if rendered is not None:
                content = rendered
        if isinstance(content, str) and content:
            total += backend.count_tokens(content)
        tool_calls = message.get("tool_calls")
        if isinstance(tool_calls, list):
            for call in tool_calls:
                if isinstance(call, dict):
                    args_text = str(call.get("arguments", ""))
                    total += backend.count_tokens(args_text)
        total += _MESSAGE_OVERHEAD_TOKENS
    return total


# ---------------------------------------------------------------------------
# Budget status
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BudgetStatus:
    """Result of checking current token usage against a budget."""

    level: str  # "ok" | "warning" | "auto_compact" | "error"
    tokens_used: int
    tokens_available: int
    utilization_pct: float

    @property
    def should_compact(self) -> bool:
        return self.level in ("auto_compact", "error")


def check_budget(
    token_count: int,
    budget: TokenBudget,
    *,
    num_tools: int = 0,
) -> BudgetStatus:
    """Compare current token usage against the budget thresholds."""
    effective = budget.effective_context(num_tools)
    if effective <= 0:
        return BudgetStatus(
            level="error",
            tokens_used=token_count,
            tokens_available=0,
            utilization_pct=1.0,
        )
    utilization = token_count / effective
    if token_count >= budget.error_threshold(num_tools):
        level = "error"
    elif token_count >= budget.auto_compact_threshold(num_tools):
        level = "auto_compact"
    elif token_count >= budget.warning_threshold(num_tools):
        level = "warning"
    else:
        level = "ok"
    return BudgetStatus(
        level=level,
        tokens_used=token_count,
        tokens_available=max(0, effective - token_count),
        utilization_pct=min(utilization, 1.0),
    )


# ---------------------------------------------------------------------------
# Budget tracker (per-request, stateful across agent-loop iterations)
# ---------------------------------------------------------------------------

_DIMINISHING_RETURNS_THRESHOLD = 500
_DIMINISHING_RETURNS_WINDOW = 3
_ITER_HISTORY_LIMIT = 64


@dataclass
class BudgetTracker:
    """Tracks token usage across agent-loop iterations for a single request."""

    budget: TokenBudget | None = None
    num_tools: int = 0
    # The tokenizer backend apply_budget_check already built and paid for.
    # Carried here so every downstream comparison counts with the SAME backend
    # the window headroom was derived from, instead of silently re-defaulting to
    # the chars//4 estimator. TokenBudget stays frozen; this is the mutable
    # per-request companion, so the field belongs on the tracker.
    backend: TokenizerBackend | None = None
    # The served window before the estimator's headroom was taken off. A
    # provider's own prompt count needs no headroom, so the tool loop judges
    # it against this (0 when unknown: the estimate path only).
    raw_context_window: int = 0
    # True while the last request's provider count is the meter's used figure (it is at
    # least the whole-prompt estimate; note_request_measurement): compaction then judges
    # that count against ``raw_context_window``, and so must the meter's threshold.
    provider_counted: bool = False
    # Where ``backend``'s counts come from: "estimate" (the plain estimator) or
    # "exact" / "calibrated" (an estimator rescaled to the provider's own count).
    count_source: str = "estimate"
    # The request's full tool schemas counted with ``backend`` (0 when unmeasured).
    # The context meter's whole-prompt figures add these real tokens, the way
    # ``context.preview`` counts them; the budget keeps its per-tool reserve.
    tool_schema_tokens: int = 0
    # The last model request's provider-vs-estimate pair ({provider_tokens,
    # estimate_tokens, estimator}), the calibration the terminal usage block
    # carries to the next turn (tool_loop_compaction.note_request_measurement).
    calibration_reading: dict[str, Any] | None = None
    _progress_tokens: list[int | None] = field(default_factory=list)
    _made_tool_progress: list[bool] = field(default_factory=list)
    _cumulative_progress_tokens: int = 0
    _current_context_tokens: int = 0
    _iteration_total_count: int = 0

    def charge_tool_schemas(
        self, tool_payload: Iterable[Mapping[str, Any]], num_tools: int
    ) -> None:
        """Record the request's full tool schemas: their count and their size."""
        self.num_tools = max(0, int(num_tools or 0))
        self.tool_schema_tokens = (
            estimate_tool_schema_tokens(tool_payload, self.backend) if self.num_tools else 0
        )

    def meter_tool_tokens(self) -> int:
        """Tool tokens inside the meter's whole-prompt figures: the measured
        schemas, else the budget's reserve for them."""
        if self.tool_schema_tokens > 0:
            return self.tool_schema_tokens
        return self.budget.tool_overhead(self.num_tools) if self.budget is not None else 0

    def provider_compact_threshold(self, num_tools: int | None = None) -> int:
        """The compaction trigger for a provider-counted prompt (see the module function)."""
        tools = self.num_tools if num_tools is None else num_tools
        return provider_compact_threshold(self.budget, self.raw_context_window, tools)

    def meter_compact_threshold(self) -> int:
        """The meter's tick in whole-prompt tokens: where a new turn compacts (row 230 D2 A,
        the same point as ``context.preview``'s ``compact_at_tokens``). A turn already
        running goes on to the trigger itself. Once the provider counts the prompt,
        compaction compares that count against the served window, so the tick follows that
        trigger (a 350k window read 163k from the estimate's headroom while compaction
        fired at 238k)."""
        if self.budget is None:
            return 0
        if self.provider_counted:
            provider = self.provider_compact_threshold()
            if provider > 0:
                return self.budget.new_turn_tick(provider, self.num_tools)
        # Estimate, exact or calibrated: the message point plus the tool tokens the whole-prompt
        # figure holds, exactly as context.preview adds them (the measured schemas, not the
        # 1.25x reserve), so the idle and live ticks agree.
        threshold = self.budget.new_turn_threshold(self.num_tools)
        if threshold <= 0:
            return 0
        # Never past the whole-prompt trigger: tools promoted mid-turn (tool_search) can be
        # measured larger than the budget's reserve was.
        return min(threshold + self.meter_tool_tokens(), self.budget.trigger())

    def record_iteration(
        self,
        progress_tokens: int | None,
        current_context_tokens: int,
        *,
        made_tool_progress: bool = False,
    ) -> None:
        safe_progress: int | None = None
        if progress_tokens is not None:
            safe_progress = max(0, int(progress_tokens))
        safe_context = max(0, int(current_context_tokens))
        self._iteration_total_count += 1
        self._progress_tokens.append(safe_progress)
        self._made_tool_progress.append(made_tool_progress)
        if len(self._progress_tokens) > _ITER_HISTORY_LIMIT:
            self._progress_tokens = self._progress_tokens[-_ITER_HISTORY_LIMIT:]
            self._made_tool_progress = self._made_tool_progress[-_ITER_HISTORY_LIMIT:]
        if safe_progress is not None:
            self._cumulative_progress_tokens += safe_progress
        self._current_context_tokens = safe_context

    def stop_reason(self) -> str | None:
        """Which rule says the loop must stop: context_budget, diminishing_returns, or None."""
        if self.budget is not None:
            threshold = self.budget.error_threshold(self.num_tools)
            if threshold > 0 and self._current_context_tokens >= threshold:
                return "context_budget"
        window = self._progress_tokens[-_DIMINISHING_RETURNS_WINDOW:]
        tool_progress_window = self._made_tool_progress[-_DIMINISHING_RETURNS_WINDOW:]
        if len(window) >= _DIMINISHING_RETURNS_WINDOW:
            known_window = [t for t in window if t is not None]
            if (
                len(known_window) == len(window)
                and all(t < _DIMINISHING_RETURNS_THRESHOLD for t in known_window)
                and not any(tool_progress_window)
            ):
                return "diminishing_returns"
        return None

    def restart_progress_window(self) -> None:
        """Judge progress afresh, once the loop has spent its one safe recovery step."""
        self._progress_tokens = []
        self._made_tool_progress = []

    def check_should_continue(self) -> bool:
        return self.stop_reason() is None

    @property
    def total_tokens(self) -> int:
        return self._cumulative_progress_tokens

    @property
    def cumulative_progress_tokens(self) -> int:
        return self._cumulative_progress_tokens

    @property
    def current_context_tokens(self) -> int:
        return self._current_context_tokens

    @property
    def iteration_count(self) -> int:
        return self._iteration_total_count

    @property
    def iter_history_limit(self) -> int:
        return _ITER_HISTORY_LIMIT

    @property
    def iter_history(self) -> tuple[int | None, ...]:
        return tuple(self._progress_tokens)

    def snapshot(self) -> dict[str, Any]:
        effective = 0
        if self.budget is not None:
            effective = self.budget.effective_context(self.num_tools)
        return {
            "total_tokens": self._cumulative_progress_tokens,
            "cumulative_progress_tokens": self._cumulative_progress_tokens,
            "current_context_tokens": self._current_context_tokens,
            "iterations": self._iteration_total_count,
            "iteration_history_retained": len(self._progress_tokens),
            "iteration_history_limit": _ITER_HISTORY_LIMIT,
            "effective_context": effective,
            "utilization_pct": (
                min(self._current_context_tokens / effective, 1.0) if effective > 0 else 0.0
            ),
        }


# ---------------------------------------------------------------------------
# Integration helper (keeps router.py changes minimal)
# ---------------------------------------------------------------------------


def _positive_int(value: Any) -> int | None:
    """Coerce *value* to a positive int, or ``None``.

    Deliberately the same shape as
    ``sidecar.runtime.local_engine.snapshot._positive_int`` so the budgeting
    clamp below and the ``context_metadata_payload`` the app surfaces to the
    renderer cannot drift apart.
    """
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _engine_window(engine: Any, getter_name: str) -> int | None:
    """Read a positive window from ``engine.<getter_name>()`` if it exists.

    Duck-typed on purpose: only ``OllamaEngine`` defines
    ``get_configured_context_length`` today, and a budget read must never fail a
    turn because a provider engine does not expose one.
    """
    getter = getattr(engine, getter_name, None)
    if not callable(getter):
        return None
    try:
        return _positive_int(getter())
    except Exception:  # noqa: BLE001 — a window read must never break a turn
        return None


def resolve_context_window_hint(engine: Any, config: Any = None) -> int | None:
    """Resolve the window every request is ACTUALLY served with, or ``None``.

    ``get_model_context_length()`` returns the model's NATIVE window (read off
    ``/api/show`` for Ollama). But every Ollama request is stamped with
    ``options['num_ctx']`` from the CONFIGURED context length
    (``_apply_configured_num_ctx``), so the runner's real window is the
    configured clamp — typically 32768 against a 131072-262144 native value, and
    up to 15x smaller on an app profile. Budgeting off the native number means
    auto-compaction and the error threshold cannot fire before the runner's real
    window is blown.

    Semantics mirror ``local_engine/snapshot.py::context_metadata_payload``:
    ``min(configured, native)`` when both are known, else whichever one is.
    When the engine exposes NO configured getter we deliberately do NOT clamp by
    ``config.context_length``: chatgpt / vLLM / provider_http do not stamp a
    per-request num_ctx, so their budgeting stays byte-identical to before.

    Returns ``None`` when nothing is known, so hint-only callers (the renderer's
    context-meter fields) can leave their key unset instead of publishing a
    fabricated default.
    """
    native = _engine_window(engine, "get_model_context_length")
    configured = _engine_window(engine, "get_configured_context_length")
    if native is not None and configured is not None:
        if configured < native:
            logger.debug(
                "Clamping context budget to the configured num_ctx window.",
                extra={
                    "event": "ai.context.token_budget.context_window_clamped",
                    "native_context_length": native,
                    "configured_context_length": configured,
                },
            )
        return min(native, configured)
    if native is not None:
        return native
    if configured is not None:
        return configured
    return _positive_int(getattr(config, "context_length", None))


def resolve_effective_context_window(engine: Any, config: Any = None) -> int:
    """``resolve_context_window_hint`` with the module's last-resort default.

    Every budgeting read of "how big is the window" goes through here so the
    native/configured clamp can never be bypassed by an OR-chain at a call site.
    """
    return resolve_context_window_hint(engine, config) or DEFAULT_CONTEXT_WINDOW


def resolve_request_output_reservation(
    engine: Any,
    *,
    reasoning_effort: str | None,
    max_output_tokens: int,
) -> int | None:
    """Return a request-specific reservation only when it exceeds the final allowance."""

    reservation_getter = getattr(engine, "get_request_output_reservation", None)
    request_reservation = (
        reservation_getter(reasoning_effort) if callable(reservation_getter) else None
    )
    if request_reservation is None:
        return None
    normalized = int(request_reservation)
    return normalized if normalized != int(max_output_tokens) else None


def measured_tool_overhead_per_tool(
    tool_schema_tokens: int | None,
    num_tools: int,
) -> int | None:
    """Per-tool reserve from a measured schema size, or ``None`` if unmeasured."""
    count = max(0, int(num_tools or 0))
    measured = _positive_int(tool_schema_tokens)
    if count <= 0 or measured is None:
        return None
    return max(1, math.ceil(measured * _TOOL_SCHEMA_FRAMING_FACTOR / count))


def estimate_tool_schema_tokens(
    tool_payload: Iterable[Mapping[str, Any]] | None,
    backend: TokenizerBackend | None = None,
) -> int:
    """Estimated tokens of the full (``parameters``-carrying) tool schemas."""
    counter = backend or CharEstimationBackend()
    total = 0
    for schema in tool_payload or ():
        if isinstance(schema, Mapping) and "parameters" in schema:
            total += counter.count_tokens(json.dumps(schema, ensure_ascii=False, default=str))
    return total


def apply_budget_check(  # noqa: PLR0913 - keyword-only budget inputs.
    working_messages: list[dict[str, Any]],
    config: "RuntimeConfig",
    engine: "BaseEngine",
    *,
    num_tools: int = 0,
    reasoning_effort: str | None = None,
    tool_schema_tokens: int | None = None,
    token_scale: float | None = None,
    scale_source: str = "estimate",
    tool_payload: Iterable[Mapping[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], TokenBudget | None, BudgetTracker | None]:
    """Construct a budget from engine/config and check the current context.

    Returns the (possibly unchanged) message list, the computed budget,
    and a tracker ready for the agent loop.  Called from ``router.py``
    when the ``token_budget`` feature flag is enabled.

    ``tool_schema_tokens`` is the measured size of the request's tool schemas.
    When given (and no config override is set), the per-tool reserve is that
    measurement plus a framing margin instead of the flat default, which was
    about 2.5x Jenny's real schema cost and took ~14.5k of a 64k window.
    ``tool_payload``, when given, is measured here with the budget's own backend
    (scaled for an exact or calibrated count), the units every message count uses;
    the plain estimator under-reserved on a model whose scale is above 1.25 (row 230
    audit M1).

    ``token_scale`` / ``scale_source`` carry a count-source ladder result
    (``context_count.resolve_token_scale``). For an "exact" or "calibrated"
    scale the estimator is rescaled to the provider's own units, so the window
    is judged without the estimator's 30% headroom.
    """
    # NOT engine.get_model_context_length(): that is the model's NATIVE window,
    # while every request is served with the configured num_ctx clamp. See
    # resolve_effective_context_window.
    context_window = resolve_effective_context_window(engine, config)
    max_output = (
        engine.get_model_max_output_tokens() or getattr(config, "max_tokens", 16_384) or 16_384
    )
    explicit_output_reservation = resolve_request_output_reservation(
        engine,
        reasoning_effort=reasoning_effort,
        max_output_tokens=int(max_output),
    )
    backend = _create_best_backend(config)
    count_source = "estimate"
    if token_scale is not None and scale_source in ("exact", "calibrated"):
        from sidecar.ai.context.context_count import ScaledTokenizerBackend

        backend = ScaledTokenizerBackend(backend, token_scale, exact=scale_source == "exact")
        count_source = scale_source
    headroom = getattr(backend, "headroom_factor", 0.0)
    if tool_payload is not None and num_tools:
        tool_schema_tokens = estimate_tool_schema_tokens(tool_payload, backend)
    # Optional per-config overrides (None => fall back to module defaults).
    budget_kwargs: dict[str, Any] = {}
    reserved_for_summary = getattr(config, "token_budget_reserved_for_summary", None)
    tool_overhead = getattr(config, "token_budget_tool_overhead", None)
    warning_ratio = getattr(config, "token_budget_warning_ratio", None)
    if reserved_for_summary is not None:
        budget_kwargs["reserved_for_summary"] = int(reserved_for_summary)
    if tool_overhead is not None:
        budget_kwargs["tool_overhead_per_tool"] = int(tool_overhead)
    else:
        measured_per_tool = measured_tool_overhead_per_tool(tool_schema_tokens, num_tools)
        if measured_per_tool is not None:
            budget_kwargs["tool_overhead_per_tool"] = measured_per_tool
            budget_kwargs["tool_schema_tokens"] = int(tool_schema_tokens or 0)
    if warning_ratio is not None:
        budget_kwargs["warning_ratio"] = float(warning_ratio)
    budget_kwargs["auto_compact_ratio"] = resolve_auto_compact_ratio(
        config,
        model_id=str(getattr(config, "model", "") or ""),
    )
    window = int(context_window)
    if headroom > 0:
        window = int(context_window * (1.0 - headroom))
    # Row 166 P2b: a cost point in provider tokens, not a window guard, so the estimator's
    # headroom (which the ratio's point keeps) does not scale it.
    budget_kwargs["auto_compact_tokens"] = resolve_auto_compact_tokens(
        config, model_id=str(getattr(config, "model", "") or "")
    )
    fitted = engine_fits_output_to_window(engine)
    budget = TokenBudget(
        context_window=window,
        max_output_tokens=int(max_output),
        output_reservation_tokens=explicit_output_reservation,
        fitted_output=fitted,
        **budget_kwargs,
    )
    tracker = BudgetTracker(
        budget=budget,
        num_tools=num_tools,
        backend=backend,
        raw_context_window=int(context_window),
        count_source=count_source,
    )
    return working_messages, budget, tracker


def provider_compact_threshold(budget: TokenBudget | None, raw_window: int, num_tools: int) -> int:
    """The compaction trigger for a provider-counted prompt, in whole-prompt tokens.

    A provider's own count needs none of the estimator's headroom, so it is judged against
    the served window (0 when that window or the budget is unknown).
    """
    if budget is None or int(raw_window or 0) <= 0:
        return 0
    raw = replace(budget, context_window=int(raw_window))
    return raw.meter_compact_threshold(num_tools)


def engine_fits_output_to_window(engine: Any) -> bool:
    """True when the engine clamps max_tokens to the prompt's leftover room."""
    return getattr(engine, "fits_output_to_window", False) is True


def resolve_tokenizer_backend(config: Any) -> "TokenizerBackend":
    """Public entry point to the config-aware tokenizer backend factory.

    Callers outside the ``apply_budget_check`` lane (notably the router's
    context-token estimate) went through the bare ``create_tokenizer_backend()``
    and so skipped the Ollama model-family resolution that ``_create_best_backend``
    performs. Routing both through here keeps a single family-resolution rule, so
    the "tokens used" figure cannot depend on which call site produced it.
    """
    return _create_best_backend(config)


def _create_best_backend(config: "RuntimeConfig") -> "TokenizerBackend":
    """Create the best available tokenizer backend for the current config."""
    model_family = ""
    try:
        engine_type = str(getattr(config, "engine_type", "") or "").strip().lower()
        if engine_type == "ollama":
            from sidecar.ai.engines.ollama_templates import resolve_template

            model = str(getattr(config, "model", "") or "")
            entry = resolve_template(family=model.split(":", maxsplit=1)[0].lower())
            if entry:
                model_family = entry.family
    except Exception:  # noqa: BLE001
        pass

    try:
        from sidecar.ai.context.tokenizers import create_tokenizer_backend

        return create_tokenizer_backend(model_family=model_family)
    except Exception:  # noqa: BLE001
        return CharEstimationBackend()
