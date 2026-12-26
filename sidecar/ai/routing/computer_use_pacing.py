"""Per-turn Computer Use reasoning effort pacing and post-call progress tracking (row 258).

Imported lazily from the tool loop so turns that never use the `computer` tool pay zero
startup or import cost. Never mutates saved chat settings or switches providers.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from sidecar.ai.config_models import is_cloud_engine_type
from sidecar.ai.context.turn_context import TURN_CONTEXT_HEADER
from sidecar.ai.routing.iteration_limits import COMPUTER_USE_TOOL_ID

EFFORT_ORDER: tuple[str, ...] = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
_EFFORT_RANK: dict[str, int] = {name: idx for idx, name in enumerate(EFFORT_ORDER)}
_EFFORT_ALIASES: dict[str, str] = {
    "off": "none",
    "disabled": "none",
    "false": "none",
    "x-high": "xhigh",
    "extra_high": "xhigh",
}
_SCREEN_CHANGED_RE = re.compile(r"screen changed:\s*(yes|no)\b", re.IGNORECASE)
_NO_CHANGE_PACING_NUDGE = (
    "System pacing note: two equivalent computer attempts produced no relevant screen change "
    "(ignoring cosmetic animation). Do not repeat the same input: test a different hypothesis, "
    "consult the controls, or ask the owner a focused question. Repeated productive actions "
    "(such as mining or drilling while damage, progress, or depth changes) remain fine."
)


def normalize_effort_name(value: object) -> str | None:
    """Normalize a reasoning effort token into ``EFFORT_ORDER`` or ``None``."""
    raw = str(value or "").strip().lower()
    if not raw or raw == "default":
        return None
    mapped = _EFFORT_ALIASES.get(raw, raw)
    return mapped if mapped in _EFFORT_RANK else None


_SAME_CLICK_RADIUS_PX = 24.0
_NO_CHANGE_REASSESS_STREAK = 2
_MAX_VERIFIED_STEPS = 12
_PREFIX_SENSITIVE_LOCAL_ENGINES = frozenset(
    {"openai-compatible", "llama-server", "ollama", "vllm", "ninfer"}
)


def is_prefix_sensitive_local_engine(config: Any) -> bool:
    """True for local engines (e.g. llama-server) where mid-turn effort flips wipe KV cache."""
    engine_type = str(getattr(config, "engine_type", "") or "").strip().lower()
    return engine_type in _PREFIX_SENSITIVE_LOCAL_ENGINES


def _row_tool_names(row: dict[str, Any]) -> tuple[str, ...]:
    role = str(row.get("role") or "").strip().lower()
    if role == "tool":
        name = str(row.get("name") or "").strip().lower()
        return (name,) if name else ()
    if role == "assistant" and isinstance(row.get("tool_calls"), (list, tuple)):
        names: list[str] = []
        for call in row["tool_calls"]:
            if isinstance(call, dict):
                fn = call.get("function")
                raw = fn.get("name") if isinstance(fn, dict) else call.get("name")
                name = str(raw or "").strip().lower()
                if name:
                    names.append(name)
        return tuple(names)
    return ()


# A whole message that only asks Jenny to go on, or one that ends by asking it.
_CONTINUE_RE = re.compile(
    r"(?:(?:ok(?:ay)?|yes|please|now)[,.!]?\s+)*(?:continue|go|go on|go ahead|keep going|carry on|"
    r"resume|proceed)(?:\s+(?:please|from where you (?:stopped|left off)))?[.!]*"
    r"|.*\bplease continue[.!]*",
    re.IGNORECASE | re.DOTALL,
)


def _latest_tools_used_computer(rows: list[dict[str, Any]]) -> bool:
    for row in reversed(rows):
        if names := _row_tool_names(row):
            return COMPUTER_USE_TOOL_ID in names
    return False


def computer_continuation(messages: list[dict[str, object]] | tuple[Any, ...]) -> str:
    """How this turn carries on computer work (JB-551).

    ``"running"``: this turn already called ``computer`` (resumed after an approval).
    ``"continued"``: the turn right before did, and either stopped mid-work or the new
    message asks to go on. ``""``: anything else, so an unrelated follow-up is left alone.
    """
    rows = [
        row
        for row in messages or ()
        if isinstance(row, dict)
        and str(row.get("role") or "").strip().lower() not in {"system", "context"}
        and not str(row.get("content") or "").startswith(TURN_CONTEXT_HEADER)
    ]
    users = [i for i, row in enumerate(rows) if str(row.get("role")).strip().lower() == "user"]
    if not users:
        return "running" if _latest_tools_used_computer(rows) else ""
    if current := rows[users[-1] + 1 :]:
        return "running" if _latest_tools_used_computer(current) else ""
    previous = rows[users[-2] + 1 if len(users) > 1 else 0 : users[-1]]
    if not _latest_tools_used_computer(previous):
        return ""
    last = previous[-1]
    stopped_midway = str(last.get("role")).strip().lower() == "tool" or bool(last.get("tool_calls"))
    text = str(rows[users[-1]].get("content") or "").strip()
    return "continued" if stopped_midway or _CONTINUE_RE.fullmatch(text) else ""


def _extend_efforts(target: list[object], raw: object) -> None:
    if isinstance(raw, (list, tuple, set, frozenset)):
        target.extend(raw)


def _engine_ladder_efforts(engine: Any) -> list[object]:
    thinking_ctrl = getattr(engine, "_thinking_control", None)
    if not callable(thinking_ctrl):
        return []
    try:
        control = thinking_ctrl()
        if control is None:
            return []
        from sidecar.ai.engines.local_server_props import thinking_ladder

        ladder = thinking_ladder(control)
        efforts = ladder.get("reasoning_efforts") if isinstance(ladder, dict) else None
        return list(efforts) if isinstance(efforts, (list, tuple, set, frozenset)) else []
    except Exception:  # noqa: BLE001
        return []


def _collect_engine_efforts(engine: Any) -> list[object]:
    candidates: list[object] = []
    caps = getattr(engine, "capabilities", None)
    if isinstance(caps, dict):
        _extend_efforts(candidates, caps.get("reasoning_efforts"))
    direct = getattr(engine, "supported_reasoning_efforts", None)
    if callable(direct):
        try:
            _extend_efforts(candidates, direct())
        except Exception:  # noqa: BLE001
            pass
    else:
        _extend_efforts(candidates, direct)
    if not candidates:
        candidates.extend(_engine_ladder_efforts(engine))
    return candidates


def supported_efforts_for_engine(engine: Any, config: Any = None) -> tuple[str, ...]:
    """Return the engine's supported reasoning effort levels in ascending order, if known."""
    candidates = _collect_engine_efforts(engine) if engine is not None else []
    if not candidates and config is not None:
        engine_type = str(getattr(config, "engine_type", "") or "").strip().lower()
        # Local managed servers (llama-server / openai-compatible / ollama / vllm) expose
        # ``capabilities["thinking"]`` (or ``"reasoning"`` in synthetic tests).
        caps = getattr(engine, "capabilities", None) if engine is not None else None
        if (
            engine_type in {"openai-compatible", "llama-server", "ollama", "vllm", "ninfer"}
            and isinstance(caps, dict)
            and (caps.get("thinking") is True or caps.get("reasoning") is True)
        ):
            candidates.extend(("none", "low", "medium", "high"))
    seen = {
        norm for item in candidates if (norm := normalize_effort_name(item)) is not None
    }
    return tuple(name for name in EFFORT_ORDER if name in seen)


def minimal_supported_effort(
    *,
    owner_effort: str | None,
    engine: Any,
    config: Any = None,
) -> str | None:
    """Lowest supported effort suitable for a one-shot repetition retry, within owner ceiling."""
    supported = supported_efforts_for_engine(engine, config)
    # If the engine advertises no effort levels at all, never invent an unsupported level.
    if not supported:
        return None
    owner = normalize_effort_name(owner_effort)
    ceiling = _EFFORT_RANK[owner] if owner is not None else _EFFORT_RANK["max"]
    for preferred in ("none", "minimal", "low"):
        if preferred in supported and _EFFORT_RANK[preferred] <= ceiling:
            return preferred
    below = [name for name in supported if _EFFORT_RANK[name] <= ceiling]
    return below[0] if below else owner


def _computer_attempt_info(call: Any, outcome: Any) -> dict[str, Any]:
    args = getattr(call, "arguments", None) if call is not None else None
    if not isinstance(args, dict):
        return {"action": str(getattr(outcome, "tool_name", "") or "computer")}
    action = str(args.get("action") or "").strip().lower() or "computer"
    info: dict[str, Any] = {"action": action}
    if action in {"click", "move", "scroll"}:
        info["button"] = str(args.get("button", "left"))
        info["count"] = int(args.get("count", 1) or 1)
        info["x"] = float(args["x"]) if isinstance(args.get("x"), (int, float)) else None
        info["y"] = float(args["y"]) if isinstance(args.get("y"), (int, float)) else None
        if action == "click":
            info["hold_ms"] = int(args.get("hold_ms", 0) or 0)
        elif action == "scroll":
            info["dx"] = int(args.get("dx", 0) or 0)
            info["dy"] = int(args.get("dy", 0) or 0)
    elif action == "key":
        info["chord"] = str(args.get("chord") or "").strip().lower()
        info["hold_ms"] = int(args.get("hold_ms", 0) or 0)
    elif action == "type":
        info["text"] = str(args.get("text") or "")
    elif action == "drag":
        info["coords"] = (args.get("x"), args.get("y"), args.get("to_x"), args.get("to_y"))
    elif action in {"focus", "open"}:
        info["name"] = str(args.get("name") or "").strip().lower()
    return info


def _same_computer_attempt(prev: dict[str, Any] | None, curr: dict[str, Any]) -> bool:
    if not prev or prev.get("action") != curr.get("action"):
        return False
    action = curr.get("action")
    if action not in {"click", "move", "scroll"}:
        return prev == curr
    same_shape = (
        prev.get("button") == curr.get("button")
        and prev.get("count") == curr.get("count")
        and (action != "click" or prev.get("hold_ms", 0) == curr.get("hold_ms", 0))
        and (
            action != "scroll"
            or (
                prev.get("dx", 0) == curr.get("dx", 0)
                and prev.get("dy", 0) == curr.get("dy", 0)
            )
        )
    )
    if not same_shape:
        return False
    px, py, cx, cy = prev.get("x"), prev.get("y"), curr.get("x"), curr.get("y")
    if px is None or py is None or cx is None or cy is None:
        return px == cx and py == cy
    return (
        abs(px - cx) <= _SAME_CLICK_RADIUS_PX
        and abs(py - cy) <= _SAME_CLICK_RADIUS_PX
    )


def _parse_screen_changed(output: str) -> bool | None:
    match = _SCREEN_CHANGED_RE.search(str(output or ""))
    if not match:
        return None
    return match.group(1).lower() == "yes"


@dataclass
class ComputerUsePacingState:
    """Mutable per-turn Computer Use pacing state owned by ``_ToolLoopRun``."""

    has_computer_result: bool = False  # a `computer` call ran in this turn
    seeded_continuation: bool = False  # this turn carries on the turn before (effort only)
    last_tool_was_computer: bool = False
    after_takeover: bool = False
    reassessment_pending: bool = False
    reassessment_used_in_episode: bool = False
    pending_retry_effort: str | None = None
    last_no_change_attempt: dict[str, Any] | None = None
    no_change_streak: int = 0
    latest_observation: str = ""
    verified_steps: list[str] = field(default_factory=list)

    def _select_reassessment_level(
        self, supported: tuple[str, ...], ceiling: int
    ) -> str | None:
        if not self.reassessment_pending or self.reassessment_used_in_episode:
            return None
        if "medium" in supported and _EFFORT_RANK["medium"] <= ceiling:
            return "medium"
        higher = [
            lvl for lvl in supported if _EFFORT_RANK["low"] < _EFFORT_RANK[lvl] <= ceiling
        ]
        return higher[0] if higher else None

    def resolve_effort(
        self,
        *,
        owner_effort: str | None,
        engine: Any,
        config: Any,
    ) -> tuple[str | None, str]:
        """Choose this iteration's reasoning effort without mutating saved chat settings."""
        if self.pending_retry_effort is not None:
            retry_effort = self.pending_retry_effort
            self.pending_retry_effort = None
            return retry_effort, "repetition_retry"

        computer_turn = self.has_computer_result or self.seeded_continuation
        if not computer_turn or not self.last_tool_was_computer:
            return owner_effort, "owner_selected"

        engine_type = str(getattr(config, "engine_type", "") or "").strip().lower()
        if is_cloud_engine_type(engine_type):
            return owner_effort, "cloud_unchanged"

        owner = normalize_effort_name(owner_effort)
        # Respect lower or disabled thinking (none / minimal / low).
        supported = (
            ()
            if (owner is not None and _EFFORT_RANK[owner] <= _EFFORT_RANK["low"])
            else supported_efforts_for_engine(engine, config)
        )
        if not supported:
            reason = (
                "owner_floor"
                if (owner is not None and _EFFORT_RANK[owner] <= _EFFORT_RANK["low"])
                else "unsupported_effort"
            )
            return owner_effort, reason

        ceiling = _EFFORT_RANK[owner] if owner is not None else _EFFORT_RANK["max"]
        # Local prefix-sensitive servers (llama-server / vLLM / Ollama) bake reasoning effort into
        # the prompt template prefix; flipping low -> medium mid-turn wipes the entire KV cache.
        # Hold steady Low for the turn instead (the append-only pacing nudge still guides retries).
        if not is_prefix_sensitive_local_engine(config):
            reassess_level = self._select_reassessment_level(supported, ceiling)
            if reassess_level is not None:
                self.reassessment_pending = False
                self.reassessment_used_in_episode = True
                return reassess_level, "computer_reassessment"

        return (
            ("low", "computer_routine")
            if ("low" in supported and _EFFORT_RANK["low"] <= ceiling)
            else (owner_effort, "owner_selected")
        )

    def stage_repetition_retry_effort(
        self, *, owner_effort: str | None, engine: Any, config: Any
    ) -> str | None:
        """Stage a one-shot minimal supported effort for the next repetition retry."""
        effort = minimal_supported_effort(owner_effort=owner_effort, engine=engine, config=config)
        self.pending_retry_effort = effort
        return effort

    def _record_done_outcome(
        self,
        *,
        outcome: Any,
        call_by_id: dict[str, Any],
        output: str,
        summary: str,
        working_messages: list[dict[str, object]] | None,
    ) -> bool:
        if "Picture:" in output:
            self.after_takeover = False
        screen_changed = _parse_screen_changed(output)
        call = call_by_id.get(str(getattr(outcome, "call_id", "") or ""))
        attempt = _computer_attempt_info(call, outcome)
        if attempt["action"] in {"screenshot", "windows"}:
            # Pure observation steps are neutral: they clear after_takeover via has_picture
            # above, but do not reset a stall/repetition streak or count as verified progress.
            return False
        if screen_changed is False:
            if _same_computer_attempt(self.last_no_change_attempt, attempt):
                self.no_change_streak += 1
            else:
                self.last_no_change_attempt = attempt
                self.no_change_streak = 1
            if self.no_change_streak == _NO_CHANGE_REASSESS_STREAK:
                self.reassessment_pending = not self.reassessment_used_in_episode
                if working_messages is not None:
                    working_messages.append(
                        {"role": "system", "content": _NO_CHANGE_PACING_NUDGE}
                    )
            return False
        if screen_changed is True:
            # Productive change (including repeated drilling while state changes).
            self.no_change_streak = 0
            self.last_no_change_attempt = None
            self.reassessment_used_in_episode = False
            self.reassessment_pending = False
            if summary:
                self.verified_steps.append(summary)
                if len(self.verified_steps) > _MAX_VERIFIED_STEPS:
                    del self.verified_steps[:-_MAX_VERIFIED_STEPS]
            return True
        return False

    def _observe_computer_outcome(
        self,
        outcome: Any,
        call_by_id: dict[str, Any],
        working_messages: list[dict[str, object]] | None,
    ) -> bool:
        self.has_computer_result = True
        self.last_tool_was_computer = True
        meta = getattr(outcome, "metadata", None)
        meta = meta if isinstance(meta, dict) else {}
        default_status = "done" if getattr(outcome, "success", False) else "failed"
        status = str(meta.get("status") or default_status)
        summary = str(meta.get("step_summary") or "").strip()
        output = str(getattr(outcome, "output", "") or "")
        screen_changed = _parse_screen_changed(output)

        obs_parts = [summary or f"Computer: {status}"]
        if screen_changed is not None:
            obs_parts.append(f"screen changed: {'yes' if screen_changed else 'no'}")
        self.latest_observation = "; ".join(obs_parts)

        if status in {"paused_by_user", "stopped_by_user", "resumed"}:
            if status in {"paused_by_user", "resumed"}:
                self.after_takeover = True
            # Never request an effort bump on pause, stop, or resume: keep pacing steady so
            # local servers never pay a full KV-cache re-prefill right after owner handoff.
            self.no_change_streak = 0
            self.last_no_change_attempt = None
            return False
        if status in {"refused", "declined"}:
            self.reassessment_pending = not self.reassessment_used_in_episode
            self.no_change_streak = 0
            self.last_no_change_attempt = None
            return False
        if status == "done":
            return self._record_done_outcome(
                outcome=outcome,
                call_by_id=call_by_id,
                output=output,
                summary=summary,
                working_messages=working_messages,
            )
        return False

    def observe_round(
        self,
        *,
        outcomes: list[Any],
        calls: list[Any] | tuple[Any, ...] = (),
        working_messages: list[dict[str, object]] | None = None,
    ) -> bool:
        """Update pacing state after a tool round; returns True if verified progress occurred."""
        if not outcomes:
            return False
        call_by_id = {
            str(getattr(c, "call_id", "") or ""): c for c in (calls or ()) if c is not None
        }
        verified_progress = False
        for outcome in outcomes:
            tool_name = str(getattr(outcome, "tool_name", "") or "")
            if tool_name != COMPUTER_USE_TOOL_ID:
                self.last_tool_was_computer = False
                if getattr(outcome, "success", False) is True:
                    verified_progress = True
            elif self._observe_computer_outcome(outcome, call_by_id, working_messages):
                verified_progress = True
        return verified_progress

    def verified_progress_text(self) -> str:
        """Compact summary of verified steps so far for repetition recovery."""
        if not self.verified_steps:
            return (
                "No verified computer steps completed yet."
                if self.has_computer_result
                else "No verified steps completed yet."
            )
        recent = self.verified_steps[-8:]
        return "\n".join(f"- {step}" for step in recent)


def is_repetition_checkpoint(result: Any) -> bool:
    """True when a thinking-budget abort tripped specifically on reasoning repetition (row 258)."""
    finish_reason = str(getattr(result, "finish_reason", None) or "").strip().lower()
    guard_reason = str(getattr(result, "thinking_guard_reason", None) or "").strip().lower()
    return finish_reason == "thinking_budget" and guard_reason == "repetition"


def strip_repetitive_tail(reasoning_text: str, onset_chars: int | None = None) -> str:
    """Drop the repetitive tail from reasoning text so retries never replay a spiral."""
    text = str(reasoning_text or "")
    if not text.strip():
        return ""
    if isinstance(onset_chars, int) and 0 <= onset_chars <= len(text):
        return text[:onset_chars].strip()
    parts = [part.strip() for part in re.split(r"(?<=[.!?\n])\s+", text.strip()) if part.strip()]
    seen: set[str] = set()
    kept: list[str] = []
    for part in parts:
        key = " ".join(re.findall(r"\b\w+\b", part.lower()))
        if key and key in seen:
            break
        if key:
            seen.add(key)
        kept.append(part)
    return " ".join(kept).strip()


def build_repetition_recovery_messages(
    *,
    objective: str,
    verified_progress: str,
    latest_observation: str,
    after_takeover: bool = False,
    pre_loop_note: str = "",
) -> list[dict[str, object]]:
    """Build a compact repetition-recovery prompt that omits the repetitive tail (row 258)."""
    takeover_rule = (
        " The owner recently took control: take a fresh screenshot before sending any input."
        if after_takeover
        else ""
    )
    sections = [
        f"Objective: {str(objective or '').strip()[:600] or '(see user request)'}",
        f"Verified progress:\n{str(verified_progress or '').strip() or 'None verified yet.'}",
    ]
    if str(latest_observation or "").strip():
        sections.append(f"Latest valid observation: {str(latest_observation).strip()[:400]}")
    if str(pre_loop_note or "").strip():
        sections.append(f"Brief note before repetition: {str(pre_loop_note).strip()[:240]}")
    nudge = (
        "Your previous reasoning entered a repetition loop and was stopped; the repetitive tail "
        "was omitted. Do not repeat earlier thoughts, do not execute raw reasoning text, and do "
        "not replay uncertain input." + takeover_rule + " Using only the objective, verified "
        "progress, and latest valid observation below, emit either one structured tool call for "
        "the next concrete action or a concise, honest blocker explaining what stopped you.\n\n"
        + "\n\n".join(sections)
    )
    return [{"role": "system", "content": nudge}]


def handle_repetition_checkpoint(loop: Any, result: Any, *, limit: int, iteration: int) -> Any:
    """Retry once at minimal supported effort without the repetitive tail, or wind down."""
    import logging

    import sidecar.ai.routing.tool_loop as _tl_hub
    from sidecar.ai.routing.thinking_checkpoint import (
        CHECKPOINT_CONTINUATION_BUDGET_SCALE,
        checkpoint_phase_summary,
        thinking_budget_exhausted_wind_down,
    )
    from sidecar.runtime.local_engine.request_context import set_next_provider_call_purpose

    consec = getattr(loop, "consecutive_repetition_recoveries", 0)
    total = getattr(loop, "total_repetition_recoveries", 0)
    if consec >= 1 or total >= limit or loop.thinking_budget_checkpoints >= limit:
        return thinking_budget_exhausted_wind_down(loop, result, reason="repetition_exhausted")
    loop.consecutive_repetition_recoveries = consec + 1
    loop.total_repetition_recoveries = total + 1
    loop.thinking_budget_checkpoints += 1
    pacing = getattr(loop, "computer_pacing", None)
    if pacing is None:
        pacing = ComputerUsePacingState()
        loop.computer_pacing = pacing
    retry_effort = pacing.stage_repetition_retry_effort(
        owner_effort=loop.reasoning_effort,
        engine=getattr(loop.kernel, "_engine", None),
        config=loop.kernel._config,
    )
    clean_pre_loop = strip_repetitive_tail(
        str(getattr(result, "thinking_text", "") or ""),
        onset_chars=getattr(result, "thinking_repetition_onset_chars", None),
    )
    loop.working_messages.extend(
        build_repetition_recovery_messages(
            objective=loop.latest_user_content,
            verified_progress=pacing.verified_progress_text(),
            latest_observation=pacing.latest_observation,
            after_takeover=pacing.after_takeover,
            pre_loop_note=clean_pre_loop,
        )
    )
    terminal = _tl_hub.tool_loop_compaction.check_checkpoint_context(
        loop,
        result,
        iteration=iteration,
        num_tools=_tl_hub.count_full_tool_schemas(loop.tool_payload),
        wind_down=_tl_hub.tool_loop_recovery.budget_exhausted_wind_down,
    )
    if terminal is not None:
        return terminal
    loop.max_iterations += 1
    loop.iteration_total += 1
    set_next_provider_call_purpose(
        getattr(loop.kernel, "_engine", None), "repetition_recovery"
    )
    loop.runtime.next_reasoning_phase_summary = checkpoint_phase_summary(
        loop.thinking_budget_checkpoints
    )
    loop.runtime.next_thinking_budget_scale = CHECKPOINT_CONTINUATION_BUDGET_SCALE
    _tl_hub.log_event(
        logging.getLogger("sidecar.ai.routing.tool_loop"),
        logging.INFO,
        component="ai.router",
        event="ai.router.repetition_recovery_retry",
        message="Retrying once at minimal effort after reasoning repetition.",
        status="recovered",
        data={
            "cycle": loop.thinking_budget_checkpoints,
            "total_repetition": loop.total_repetition_recoveries,
            "retry_effort": retry_effort or "",
        },
        request_id=loop.request_id,
        session_id=loop.session_id,
    )
    return None
