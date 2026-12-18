"""Mode-aware loop-cap, wind-down, and engine-keyed loop-profile helpers.

Jenny's resource-discipline limits are engine-keyed. A cloud frontier engine can
sustain a far longer agentic loop than a single local GPU, so when the ACTIVE
engine is one of ``CLOUD_ENGINE_TYPES`` (``config_models``) the widened ``cloud_*`` config values
are selected; every other engine keeps the historical local values.

``config.engine_type`` is the POST-FALLBACK actual engine: a signed-out
``chatgpt`` boot lands on ``mock``, which correctly degrades to the local
profile. Never resolve the profile from the *requested* engine.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass, field
from typing import Any

from sidecar.ai.config_models import is_cloud_engine_type
from sidecar.ai.engines.response_format import ResponseFormat
from sidecar.ai.feature_flags import is_resource_discipline_enabled
from sidecar.ai.host_policy import HOST_EXECUTION_POLICY_VERSION
from sidecar.ai.routing import subagent_finalization as _subagent_finalization
from sidecar.runtime.chat_models import TerminalChatStateError
from sidecar.runtime.turn_state import TERMINAL_SUBCODE_TIMEOUT_TOOL, TURN_STATE_TIMEOUT

AGENT_SURFACE_MAIN = "main"
AGENT_SURFACE_SUB_AGENT = "sub_agent"
AGENT_SURFACE_AUTOMATION = "automation"


def is_sub_agent_surface(request_context: object | None) -> bool:
    """True for delegated sub-agent turns; False for main chat and automation.

    Automation runs (``agent_surface == "automation"``) keep the main-chat
    prompt (Diagrams, Mockups, Personality) because their output reaches the
    owner like a chat reply.
    """
    if request_context is None:
        return False
    surface = str(
        getattr(request_context, "agent_surface", AGENT_SURFACE_MAIN) or AGENT_SURFACE_MAIN
    ).strip().lower()
    if surface == AGENT_SURFACE_SUB_AGENT:
        return True
    try:
        depth = int(getattr(request_context, "agent_depth", 0) or 0)
    except (TypeError, ValueError):
        depth = 0
    return depth > 0
SUB_AGENT_REPORT_MODE_PLAIN_TEXT = _subagent_finalization.SUB_AGENT_REPORT_MODE_PLAIN_TEXT
SUB_AGENT_REPORT_MODE_STRUCTURED = _subagent_finalization.SUB_AGENT_REPORT_MODE_STRUCTURED
parse_sub_agent_report_object = _subagent_finalization.parse_structured_report
_append_sub_agent_finalization_message = _subagent_finalization.append_finalization_message
_sub_agent_response_format = _subagent_finalization.response_format

# Render budget from which the Electron tool derives its deadline.
# The tool reserves the last 160 s for the chat-engine restore.
IMAGE_GENERATE_TIMEOUT_SECONDS = 900.0

# Row 197: the Live tab's tools. A restart waits for a build (10 min limit in
# services/run-view/build-step.js), the stop before it and the start after it.
RUN_VIEW_LOOK_TOOL_ID = "run_view_look"
RUN_VIEW_RESTART_TOOL_ID = "run_view_restart"
RUN_VIEW_RESTART_TIMEOUT_SECONDS = 720.0

# The Electron-owned browsing tool. MCP tools merely named *browser* are not it.
BROWSER_USE_TOOL_ID = "browser"
BROWSER_USE_TURN_STEPS = 30  # maxStepsPerTurn in services/browser-use/browser-use-service.js
# Row 196 / Row 258: fixed 60-step compatibility headroom for `computer` (separate from
# Electron's optional `computerUseMaxStepsPerTurn`, unlimited by default; never add N here).
COMPUTER_USE_TOOL_ID = "computer"
COMPUTER_USE_TURN_HEADROOM_STEPS = 60
COMPUTER_USE_TURN_STEPS = COMPUTER_USE_TURN_HEADROOM_STEPS  # compatibility alias
# 1000 tools-per-turn max + BROWSER_USE_TURN_STEPS + COMPUTER_USE_TURN_HEADROOM_STEPS;
# continuation_checkpoint refuses a larger limit.
_MAX_CHECKPOINTED_TOOL_CALLS = 1090

LOOP_PROFILE_CLOUD = "cloud"
LOOP_PROFILE_LOCAL = "local"

_CLOUD_CHUNK_INACTIVITY_FLOOR_SECONDS = 300.0

_CHAT_MODE = "chat"
_WIND_DOWN_RATIO = 0.75
# High caps should not be told to wrap up hundreds of rounds early.
_WIND_DOWN_MIN_HEADROOM = 20
_WIND_DOWN_MESSAGE = (
    "System status: you are nearing the iteration limit for this turn. "
    "Prioritize finishing the user's request with the information already gathered."
)
_MODE_DEFAULTS = {
    _CHAT_MODE: ("max_chat_loop_iterations", 300),
    "task": ("max_task_loop_iterations", 300),
}
_CLOUD_MODE_DEFAULTS = {
    _CHAT_MODE: ("cloud_max_chat_loop_iterations", 300),
    "task": ("cloud_max_task_loop_iterations", 300),
}


def loop_profile_name(config: Any) -> str:
    """Public name of the active profile — ``"cloud"`` or ``"local"``."""

    return LOOP_PROFILE_CLOUD if _is_cloud_profile_active(config) else LOOP_PROFILE_LOCAL


def effective_sub_agent_concurrency_budget(config: Any) -> int:
    """Return concurrency capacity for the active post-fallback engine profile."""

    if _is_cloud_profile_active(config):
        return min(
            3,
            _safe_iteration_limit(
                getattr(config, "max_cloud_sub_agent_concurrency", 3),
                default=3,
            ),
        )
    return _safe_iteration_limit(
        getattr(config, "max_sub_agent_concurrency", 1),
        default=1,
    )


def max_iterations_for_mode(config: Any, *, mode: str) -> int:
    cloud = _is_cloud_profile_active(config)
    if not _resource_discipline_enabled(config):
        # Legacy single-cap path. A cloud engine still gets the cloud chat cap
        # so turning resource discipline off never pins it to the local 8.
        if cloud:
            return _safe_iteration_limit(
                getattr(config, "cloud_max_chat_loop_iterations", 300),
                default=300,
            )
        return _safe_iteration_limit(getattr(config, "max_loop_iterations", 8), default=8)
    normalized_mode = str(mode or "").strip().lower()
    table = _CLOUD_MODE_DEFAULTS if cloud else _MODE_DEFAULTS
    attr_name, default = table.get(normalized_mode, table["task"])
    value = getattr(config, attr_name, None)
    if value is None:
        value = default if cloud else getattr(config, "max_loop_iterations", default)
    return _safe_iteration_limit(value, default=default)


def max_iterations_for_agent_surface(config: Any, *, mode: str, agent_surface: str) -> int:
    normalized_surface = str(agent_surface or "").strip().lower()
    if normalized_surface == AGENT_SURFACE_SUB_AGENT:
        return effective_sub_agent_iteration_budget(config)
    return max_iterations_for_mode(config, mode=mode)


def effective_sub_agent_iteration_budget(config: Any) -> int:
    """Steps one helper may take: one setting (default 60), shared by local and cloud helpers."""
    if not _resource_discipline_enabled(config):
        return _safe_iteration_limit(getattr(config, "max_loop_iterations", 8), default=8)
    return local_sub_agent_iteration_budget(config)


def local_sub_agent_iteration_budget(config: Any) -> int:
    """The helper-rounds setting, also for a local helper under a cloud parent (row 179)."""
    value = getattr(config, "max_sub_agent_loop_iterations", None)
    if value is None:
        value = getattr(config, "max_loop_iterations", 60)
    return _safe_iteration_limit(value, default=60)


def effective_max_loop_wall_seconds(config: Any) -> float:
    return _profiled_float(
        config,
        cloud_attr="cloud_max_loop_wall_seconds",
        local_attr="max_loop_wall_seconds",
        cloud_default=28_800.0,
        local_default=7_200.0,
    )


def effective_tools_execution_timeout_seconds(config: Any) -> float:
    return _profiled_float(
        config,
        cloud_attr="cloud_tools_execution_timeout_seconds",
        local_attr="tools_execution_timeout_seconds",
        cloud_default=1_800.0,
        local_default=120.0,
    )


def effective_chunk_inactivity_seconds(config: Any) -> float:
    """Return the between-chunk timeout for the active engine profile.

    Cloud reasoning can legitimately remain silent longer than a local decode.
    Preserve the configured value for local engines while applying a bounded
    five-minute floor to the default-on cloud loop profile.
    """

    configured = _safe_positive_float(
        getattr(config, "chunk_inactivity_seconds", 120.0),
        120.0,
    )
    if _is_cloud_profile_active(config) and not bool(
        getattr(config, "chunk_inactivity_seconds_is_override", False)
    ):
        return max(configured, _CLOUD_CHUNK_INACTIVITY_FLOOR_SECONDS)
    return configured


def effective_max_tools_per_turn(config: Any) -> int:
    return _profiled_int(
        config,
        cloud_attr="cloud_max_tools_per_turn",
        local_attr="max_tools_per_turn",
        cloud_default=500,
        local_default=500,
    )


def turn_tool_call_limit(config: Any, tool_contract: Any) -> int:
    """Cumulative tool budget for one turn (browser +30, computer +60 compatibility headroom).

    Separate from Electron's optional per-turn computer step limit (never added here). Every
    call still counts: checkpoints and approval plans require the counter to match calls made.
    """
    limit = effective_max_tools_per_turn(config)
    lookup = getattr(tool_contract, "executable_descriptor", None)
    if not callable(lookup):
        return limit
    extra = (BROWSER_USE_TURN_STEPS if lookup(BROWSER_USE_TOOL_ID) is not None else 0) + (
        COMPUTER_USE_TURN_HEADROOM_STEPS if lookup(COMPUTER_USE_TOOL_ID) is not None else 0
    )
    if not extra:
        return limit
    return max(limit, min(limit + extra, _MAX_CHECKPOINTED_TOOL_CALLS))


def widen_turn_tool_budget(runtime: Any, config: Any, tool_contract: Any) -> None:
    """Follow the turn's tools when they grow mid-turn (Plan Mode exit offers the browser).

    The budget is fixed when the loop starts; an approval plan records it and the resume check
    recomputes it from the plan's tools, so a budget left at the read-only Plan Mode figure reads
    as drift on the next approval.
    """
    raise_limit = getattr(runtime, "raise_tool_call_limit", None)
    if callable(raise_limit):
        raise_limit(turn_tool_call_limit(config, tool_contract))


def effective_max_tool_calls_per_session(config: Any) -> int:
    return _profiled_int(
        config,
        cloud_attr="cloud_max_tool_calls_per_session",
        local_attr="max_tool_calls_per_session",
        cloud_default=10_000,
        local_default=10_000,
    )


def effective_max_web_tool_calls_per_turn(config: Any) -> int:
    return _profiled_int(
        config,
        cloud_attr="cloud_max_web_tool_calls_per_turn",
        local_attr="max_web_tool_calls_per_turn",
        cloud_default=100,
        local_default=100,
    )


def wind_down_threshold(max_iterations: int) -> int:
    cap = max(1, int(max_iterations))
    return max(1, int(cap * _WIND_DOWN_RATIO), cap - _WIND_DOWN_MIN_HEADROOM)


def should_emit_wind_down(
    *,
    iteration: int,
    max_iterations: int,
    already_emitted: bool,
) -> bool:
    if already_emitted:
        return False
    return int(iteration) >= wind_down_threshold(max_iterations)


def wind_down_enabled(config: Any) -> bool:
    return _resource_discipline_enabled(config)


def append_wind_down_system_message(messages: list[dict[str, object]]) -> None:
    messages.append({"role": "system", "content": _WIND_DOWN_MESSAGE})


def has_wind_down_system_message(messages: list[dict[str, object]]) -> bool:
    """True when an earlier leg of this turn already appended the wind-down row.

    Matched on content alone: a replayed history may carry the row re-labelled.
    """
    return any(
        isinstance(message, dict) and message.get("content") == _WIND_DOWN_MESSAGE
        for message in messages
    )


def is_sub_agent_final_iteration(
    *,
    iteration: int,
    max_iterations: int,
    request_context: Any | None,
) -> bool:
    return is_sub_agent_request_context(request_context) and int(iteration) >= max(
        1, int(max_iterations)
    )


def is_sub_agent_request_context(request_context: Any | None) -> bool:
    return (
        str(getattr(request_context, "agent_surface", "") or "").strip().lower()
        == AGENT_SURFACE_SUB_AGENT
    )


def sub_agent_report_response_format(
    request_context: Any | None = None,
) -> ResponseFormat | None:
    """Constrain a tools-stripped child finalization to its report contract."""

    return _sub_agent_response_format(request_context)


def append_sub_agent_finalization_message(
    messages: list[dict[str, object]],
    request_context: Any | None = None,
) -> None:
    _append_sub_agent_finalization_message(messages, request_context)


def _resource_discipline_enabled(config: Any) -> bool:
    flags = getattr(config, "feature_flags", {}) if config is not None else {}
    return is_resource_discipline_enabled(flags)


def _is_cloud_profile_active(config: Any) -> bool:
    return is_cloud_engine_type(getattr(config, "engine_type", ""))


def _profiled_int(
    config: Any,
    *,
    cloud_attr: str,
    local_attr: str,
    cloud_default: int,
    local_default: int,
) -> int:
    if _is_cloud_profile_active(config):
        return _safe_iteration_limit(
            getattr(config, cloud_attr, cloud_default),
            default=cloud_default,
        )
    return _safe_iteration_limit(getattr(config, local_attr, local_default), default=local_default)


def _profiled_float(
    config: Any,
    *,
    cloud_attr: str,
    local_attr: str,
    cloud_default: float,
    local_default: float,
) -> float:
    if _is_cloud_profile_active(config):
        return _safe_positive_float(getattr(config, cloud_attr, cloud_default), cloud_default)
    return _safe_positive_float(getattr(config, local_attr, local_default), local_default)


def _safe_iteration_limit(value: Any, *, default: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        parsed = default
    return max(1, parsed)


def _safe_positive_float(value: Any, default: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return float(default)
    if math.isnan(parsed) or parsed <= 0.0:
        return float(default)
    return parsed


def _mcp_row_request_timeout(config: Any, tool_id: str) -> float:
    """Return the explicit ``request_timeout_seconds`` of the external row owning ``tool_id``.

    A row left at the dataclass default is treated as unset (0.0), so it never
    raises a lower global tool timeout. The builtin server is never a row match.
    """
    from sidecar.ai.config_models import MCPServerConfig
    from sidecar.ai.mcp.tool_namespace import is_external_mcp_tool_of_server

    timeout = 0.0
    for row in getattr(config, "mcp_servers", None) or ():
        if (is_external_mcp_tool_of_server(row.name, tool_id)
                and row.request_timeout_seconds != MCPServerConfig.request_timeout_seconds):
            timeout = max(timeout, float(row.request_timeout_seconds))
    return timeout


def tool_timeout_for_runtime(config: Any, runtime: Any | None, call: Any | None) -> float | None:
    configured_timeout = effective_tools_execution_timeout_seconds(
        config
    )
    if call is not None and call.tool_id == "run_command":
        hosted_worker = (
            str(getattr(config, "host_mode", "") or "") == "server"
            and (
                int(getattr(config, "host_execution_policy_version", 0) or 0)
                == HOST_EXECUTION_POLICY_VERSION
            )
        )
        requested = call.arguments.get("timeout_seconds")
        if (call.arguments.get("run_in_background") is not True
                and isinstance(requested, (int, float)) and not isinstance(requested, bool)):
            # The outer transport deadline must not preempt the handler's
            # advertised timeout before it can terminate and report the child.
            requested_limit = 120.0 if hosted_worker else 600.0
            settle_margin = 55.0 if hosted_worker else 5.0
            configured_timeout = max(
                configured_timeout,
                min(requested_limit, float(requested)) + settle_margin,
            )
    if call is not None and call.tool_id == "check_background_job":
        wait_ms = call.arguments.get("wait_ms")
        if isinstance(wait_ms, (int, float)) and not isinstance(wait_ms, bool) and wait_ms > 0:
            # The handler returns at wait_ms; the transport must not cut it off first.
            wait_seconds = min(float(wait_ms), 600_000.0) / 1000
            configured_timeout = max(configured_timeout, wait_seconds + 5.0)
    if call is not None and call.tool_id == "image_generate":
        configured_timeout = max(configured_timeout, IMAGE_GENERATE_TIMEOUT_SECONDS)
    if call is not None and call.tool_id == RUN_VIEW_RESTART_TOOL_ID:
        configured_timeout = max(configured_timeout, RUN_VIEW_RESTART_TIMEOUT_SECONDS)
    if call is not None and str(call.tool_id).startswith("mcp__"):
        configured_timeout = max(configured_timeout, _mcp_row_request_timeout(config, call.tool_id))
    if runtime is None:
        return configured_timeout
    remaining = runtime.remaining_wall_clock_seconds()
    if remaining is not None and remaining <= 0:
        raise TerminalChatStateError(
            status=TURN_STATE_TIMEOUT,
            terminal_subcode=TERMINAL_SUBCODE_TIMEOUT_TOOL,
            message="Tool execution skipped because the loop wall-clock budget is exhausted.",
        )
    if call is not None and call.tool_id == "ask_user" and remaining is not None:
        return remaining
    if call is not None and call.tool_id == RUN_VIEW_RESTART_TOOL_ID:
        # The turn's clocks stop while the Live tab rebuilds (the wait is credited back afterwards),
        # so the remaining working time must not cut the restart off; its own bounded limit applies.
        return configured_timeout
    return runtime.tool_timeout_seconds(configured_timeout)


# -- Speed-scaled local task step limit (TR-005 follow-up, owner decision 2026-09-28)
#
# A slow local thinker (Bonsai 2 27B: ~60-230 s of reasoning per step) spent the
# then local task cap of 30 steps long before the turn's working-time limit, so the
# turn ended on the step count while most of its time budget was unused. The cap
# is 300 since 2026-11-11, where the working-time limit usually ends a slow turn
# first; the rule is kept for a raised working-time limit. When the
# local task cap is left at its default, reaching it therefore re-evaluates the
# cap from the measured model-generation wall time of this run:
#
#     mean >= 30 s  ->  cap = min(4 x base, base x ceil(mean / 30))
#
# re-evaluated each time an extended cap is reached. The mean, not the median
# (TR-013): Bonsai 2 answers most tool steps in ~5 s and spends its time in a few
# multi-minute thinks, which a median hides. The working-time limit stays
# the hard bound; an explicit user value, a cloud engine, chat mode, sub-agents
# and the legacy (resource discipline off) path never scale.
#
# "Left at default" is the configured value equal to the schema default: the
# Settings store never persists a value equal to the default as an override
# (renderer/shared/engine-tuning-schema.js ``normalizeEngineTuningValue``), so an
# override of exactly the default cannot exist.

DEFAULT_LOCAL_TASK_LOOP_ITERATIONS = _MODE_DEFAULTS["task"][1]
SLOW_STEP_SECONDS = 30.0
MAX_SCALE_FACTOR = 4


def scalable_task_loop_base(
    config: Any,
    *,
    mode: str | None,
    agent_surface: str | None,
) -> int | None:
    """Return the base cap when this run's step limit may scale, else ``None``."""

    eligible = (
        loop_profile_name(config) == LOOP_PROFILE_LOCAL
        # Resource discipline off selects the legacy single cap.
        and _resource_discipline_enabled(config)
        and str(agent_surface or "").strip().lower() != AGENT_SURFACE_SUB_AGENT
        and str(mode or "").strip().lower() != "chat"
    )
    if not eligible:
        return None
    try:
        value = int(getattr(config, "max_task_loop_iterations", None))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return value if value == DEFAULT_LOCAL_TASK_LOOP_ITERATIONS else None


def resume_iteration_ceiling(runtime: Any, config: Any, request_context: Any) -> int:
    """Most steps a paused turn may have left when it resumes.

    The fresh runtime carries the configured cap, but a slow local model at the
    default task cap may have earned an extension (``LoopCapScaler``) before it
    paused, so its checkpoint can hold more remaining steps than the base cap
    (Fable B2 review). Anything above the scaler's ceiling still means the
    budget changed.
    """

    ceiling = int(getattr(runtime, "max_iterations", 0) or 0)
    base = scalable_task_loop_base(
        config,
        mode=getattr(request_context, "mode", None),
        agent_surface=getattr(request_context, "agent_surface", None),
    )
    return ceiling if base is None else max(ceiling, base * MAX_SCALE_FACTOR)


def scaled_cap(base: int, mean_seconds: float) -> int:
    """Step cap for a measured mean generation time (never below ``base``)."""

    if mean_seconds < SLOW_STEP_SECONDS:
        return base
    factor = min(MAX_SCALE_FACTOR, math.ceil(mean_seconds / SLOW_STEP_SECONDS))
    return base * max(1, factor)


@dataclass
class LoopCapScaler:
    """Per-run state: generation timings and the step cap granted so far.

    ``allowed_total`` is the turn-absolute step cap this run may reach: for a
    fresh run the base cap, for an approval-resumed run the previous leg's
    total (``iteration_base + remaining``), which already includes any
    extension that leg granted. After a plan approval the build leg resumes
    with at least a full task cap remaining (TR-013), so its total starts from
    that fresh budget. It deliberately ignores the uncounted
    checkpoint/gate grants, which widen the loop's own counters separately.
    """

    base: int | None
    allowed_total: int
    durations: list[float] = field(default_factory=list)

    @classmethod
    def for_run(
        cls,
        config: Any,
        *,
        request_context: Any | None,
        iteration_base: int,
        max_iterations: int,
    ) -> LoopCapScaler:
        base = scalable_task_loop_base(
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
        # A fast model never extends, even when this run's own cap sits below
        # the base (a caller-supplied runtime budget).
        if self.base is None or mean is None or mean < SLOW_STEP_SECONDS:
            return 0
        return max(0, scaled_cap(self.base, mean) - self.allowed_total)

    def claim_extension(self) -> int:
        """Grant the pending extension; returns the number of steps added."""

        delta = self.pending_extension()
        self.allowed_total += delta
        return delta
