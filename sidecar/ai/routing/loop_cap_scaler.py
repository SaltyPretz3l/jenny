"""Per-run slow-model loop-cap scaling (TR-005 / TR-013).

Extracted from ``iteration_limits`` to keep that module cohesive and within the
repo's modularity cap; re-exported from ``iteration_limits`` for callers.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass, field
from typing import Any, Callable

SLOW_STEP_SECONDS = 30.0
MAX_SCALE_FACTOR = 4


def scaled_cap(base: int, mean_seconds: float) -> int:
    """Step cap for a measured mean generation time (never below ``base``)."""

    if mean_seconds < SLOW_STEP_SECONDS:
        return base
    factor = min(MAX_SCALE_FACTOR, math.ceil(mean_seconds / SLOW_STEP_SECONDS))
    return base * max(1, factor)


@dataclass
class LoopCapScaler:
    """Per-run state: generation timings and the step cap granted so far."""

    base: int | None
    allowed_total: int
    durations: list[float] = field(default_factory=list)

    @classmethod
    def for_run_with_base(
        cls,
        base: int | None,
        *,
        iteration_base: int,
        max_iterations: int,
    ) -> LoopCapScaler:
        return cls(base=base, allowed_total=int(iteration_base) + int(max_iterations))

    @classmethod
    def for_run(
        cls,
        config: Any,
        *,
        request_context: Any | None,
        iteration_base: int,
        max_iterations: int,
        resolve_base: Callable[..., int | None] | None = None,
    ) -> LoopCapScaler:
        if resolve_base is None:
            from sidecar.ai.routing.iteration_limits import scalable_task_loop_base as _resolve
            resolve_base = _resolve
        base = resolve_base(
            config,
            mode=getattr(request_context, "mode", None),
            agent_surface=getattr(request_context, "agent_surface", None),
        )
        return cls(base=base, allowed_total=int(iteration_base) + int(max_iterations))

    def record_generation(self, seconds: float) -> None:
        if self.base is not None and seconds >= 0:
            self.durations.append(float(seconds))

    def mean_seconds(self) -> float | None:
        return statistics.fmean(self.durations) if self.durations else None

    def pending_extension(self) -> int:
        """Steps the current timings would add to ``allowed_total`` (never negative)."""

        mean = self.mean_seconds()
        if self.base is None or mean is None or mean < SLOW_STEP_SECONDS:
            return 0
        return max(0, scaled_cap(self.base, mean) - self.allowed_total)

    def claim_extension(self) -> int:
        """Grant the pending extension; returns the number of steps added."""

        delta = self.pending_extension()
        self.allowed_total += delta
        return delta
