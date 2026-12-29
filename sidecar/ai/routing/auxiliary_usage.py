"""Usage of the model calls a chat makes beside its own replies (row 166).

Three kinds: ``helper`` (every call of an in-process sub-agent, its own summaries included),
``summary`` (the requests that summarize a chat, its reasoning or a handoff) and ``assist`` (the
one-shot suggestion, prompt-improvement and commit-message calls). None belongs in
the parent's usage totals: another model may have served them, and the parent's block feeds the
context ring. One ledger per request keeps one growing record per (kind, provider, model). Each
report is the whole record so far under a stable id, so a receiver keeps the latest and a repeat
or a lost report never counts twice.
"""

from __future__ import annotations

import logging
import threading
import uuid
from dataclasses import dataclass
from typing import Any, Callable, ClassVar

from sidecar.ai.engines.base import collect_generate_usage
from sidecar.ai.routing.loop_events import LoopEvent
from sidecar.ai.tools.models import GenerationUsage
from sidecar.protocol import AUXILIARY_USAGE_METHOD

logger = logging.getLogger(__name__)


@dataclass
class AuxiliaryUsageEvent(LoopEvent):
    """One record as it stands; ephemeral, never a canonical turn event or model input."""

    row: dict[str, Any]
    method: ClassVar[str] = AUXILIARY_USAGE_METHOD

    def notification_params(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {**ctx, **self.row}


@dataclass
class _Record:
    auxiliary_id: str
    kind: str
    provider: str
    model: str
    calls: int = 0
    unreported_calls: int = 0
    usage: GenerationUsage | None = None

    def add(self, usage: GenerationUsage | None) -> None:
        self.calls += 1
        if usage is None:
            self.unreported_calls += 1
            return
        from sidecar.ai.routing.tool_loop import _merge_generation_usage

        self.usage = _merge_generation_usage(self.usage, usage)

    def to_row(self) -> dict[str, Any]:
        from sidecar.ai.routing.tool_loop import _SUMMED_RAW_USAGE_KEYS, _raw_count

        usage = self.usage or GenerationUsage()
        row: dict[str, Any] = {
            "auxiliary_id": self.auxiliary_id,
            "kind": self.kind,
            "provider": self.provider,
            "model": self.model,
            "calls": self.calls,
            "unreported_calls": self.unreported_calls,
            "input_tokens": max(int(usage.input_tokens), 0),
            "output_tokens": max(int(usage.output_tokens), 0),
            "total_tokens": max(
                int(usage.total_tokens), int(usage.input_tokens) + int(usage.output_tokens), 0
            ),
        }
        raw = usage.raw_usage or {}
        for key in _SUMMED_RAW_USAGE_KEYS:
            count = _raw_count(raw.get(key))
            if count:
                row[key] = count
        if usage.provider_cost_usd is not None:
            row["cost_source"] = "provider"
            row["cost_usd"] = usage.provider_cost_usd
        return row


def _reported(usage: Any) -> GenerationUsage | None:
    """The call's usage, or None when the provider gave no token count."""
    if usage is None:
        return None
    counts = (usage.input_tokens, usage.output_tokens, usage.total_tokens)
    return usage if any(int(count or 0) > 0 for count in counts) else None


class AuxiliaryUsageLedger:
    """Thread-safe: parallel helpers share their parent's ledger."""

    def __init__(self, emit: Callable[[LoopEvent], None] | None = None) -> None:
        self._emit = emit
        self._lock = threading.Lock()
        # Random, not the request id: a resumed turn's records add to the first attempt's.
        self._id = uuid.uuid4().hex
        self._records: dict[tuple[str, str, str], _Record] = {}

    def note(self, kind: str, usage: Any, config: Any = None) -> None:
        """Count one finished model call; ``config`` names the route a silent provider ran on."""
        provider = str(
            getattr(usage, "provider", "") or getattr(config, "engine_type", "") or ""
        )
        model = str(getattr(usage, "model", "") or getattr(config, "model", "") or "")
        key = (kind, provider, model)
        with self._lock:
            record = self._records.get(key)
            if record is None:
                auxiliary_id = f"{self._id}:{len(self._records)}"
                record = self._records[key] = _Record(auxiliary_id, kind, provider, model)
            record.add(_reported(usage))
            if self._emit is None:
                return
            try:  # under the lock, so a later report never overtakes an earlier one
                self._emit(AuxiliaryUsageEvent(record.to_row()))
            except Exception:  # noqa: BLE001 - accounting cannot fail the call it counts.
                logger.warning("An auxiliary usage report could not be sent.", exc_info=True)

    def rows(self) -> list[dict[str, Any]]:
        with self._lock:
            return [record.to_row() for record in self._records.values()]


def counted_generate(
    ledger: AuxiliaryUsageLedger | None, engine: Any, config: Any, **request: Any
) -> str:
    """``engine.generate(**request)``, counted on ``ledger`` as one ``assist`` call."""
    with collect_generate_usage() as reports:
        answered = False
        try:
            text = engine.generate(**request)
            answered = True
            return text
        finally:
            # Usage reported before a later failure was paid for; a silent answer is unreported.
            if ledger is not None:
                for usage in reports or ([None] if answered else []):
                    ledger.note("assist", usage, config)


def attach_auxiliary_usage(outcome: Any, ledger: AuxiliaryUsageLedger) -> Any:
    """Put a request/response method's records on its result, failed or not."""
    rows = ledger.rows()
    result = (outcome.response or {}).get("result") if outcome is not None else None
    if rows and isinstance(result, dict):
        result["auxiliary_usage"] = rows
    return outcome
