"""Input normalization for chat.send request parameters."""

from __future__ import annotations

import json
import logging
from datetime import date
from typing import Any

from sidecar.ai.context.primary_chat_overlay import PRIMARY_SESSION_ROLE
from sidecar.ai.memory.contracts import (
    GENERAL_PROJECT_ID,
    MAX_RECENT_CHATS,
    MEMORY_CAPTURE_MODES,
    MemoryPolicy,
    RecentChat,
)
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.vision_attachments import normalize_vision_attachments  # noqa: F401

logger = logging.getLogger(__name__)

_VALID_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh", "max"})
_REASONING_EFFORT_ALIASES = {
    "med": "medium",
    "extra-high": "xhigh",
    "extra_high": "xhigh",
    "extra high": "xhigh",
}
_SESSION_START_DATE_ISO_ERROR = "chat.send params.session_start_date must be an ISO date string"
_MEMORY_POLICY_KEYS = frozenset(
    {"enabled", "project_id", "capture", "recall", "policy_epoch", "recent_chats"}
)
_APPROVED_PLAN_KEYS = frozenset({"plan_id", "title", "summary", "steps", "notes", "verification"})
_RUNTIME_HELPER_KEYS = frozenset({
    "schema_version", "parent_request_id", "parent_session_id", "tool_call_id",
    "ordinal", "count", "title",
})
_RUNTIME_HELPER_WRITE_KEYS = frozenset({"schema_version", "kind", "branch", "parent_dirty"})
_RUNTIME_HELPER_ID_CHARS = 256
_RUNTIME_HELPER_TITLE_CHARS = 80
_RUNTIME_HELPER_MAX_COUNT = 3


def normalize_messages(messages: Any) -> list[dict[str, object]]:
    if not isinstance(messages, list):
        raise ValueError("chat.send params.messages must be a list")
    normalized: list[dict[str, object]] = []
    for index, message in enumerate(messages):
        if not isinstance(message, dict):
            raise ValueError(f"chat.send params.messages[{index}] must be an object")
        normalized.append(dict(message))
    return normalized


def plan_mode_from_params(params: Any) -> bool:
    if not isinstance(params, dict):
        return False
    if "plan_mode" not in params:
        return False
    value = params.get("plan_mode")
    if not isinstance(value, bool):
        raise ValueError("chat.send params.plan_mode must be a boolean when provided")
    return value


def propose_mode_from_params(params: Any) -> bool:
    """Plan Plus Propose mode (``chat.send params.propose_mode``); absent means off."""
    if not isinstance(params, dict) or "propose_mode" not in params:
        return False
    value = params.get("propose_mode")
    if not isinstance(value, bool):
        raise ValueError("chat.send params.propose_mode must be a boolean when provided")
    return value


_SUGGESTION_CONTEXT_LIMIT = 50
_SUGGESTION_ID_LIMIT = 128
_SUGGESTION_PATH_LIMIT = 4096
_SUGGESTION_TEXT_LIMIT = 262_144


def suggested_changes_context_from_params(params: Any) -> tuple[dict[str, str], ...]:
    """The session's live suggestions Electron sends with a Propose request.

    ``{schema_version: 1, live: [{id, path, kind, old_string}]}``. Only the overlap
    rule reads it, so an unknown version or a malformed entry is dropped, never
    fatal to the turn; at most 50 entries are kept.
    """
    raw = params.get("suggested_changes_context") if isinstance(params, dict) else None
    if not isinstance(raw, dict) or raw.get("schema_version") != 1:
        return ()
    live = raw.get("live")
    entries: list[dict[str, str]] = []
    for item in live if isinstance(live, list) else []:
        if len(entries) >= _SUGGESTION_CONTEXT_LIMIT:
            break
        if not isinstance(item, dict):
            continue
        entry_id, path, kind, old = (item.get(key) for key in ("id", "path", "kind", "old_string"))
        if (
            isinstance(entry_id, str) and 0 < len(entry_id) <= _SUGGESTION_ID_LIMIT
            and isinstance(path, str) and 0 < len(path) <= _SUGGESTION_PATH_LIMIT
            and kind in {"create", "replace"}
            and isinstance(old, str) and len(old) <= _SUGGESTION_TEXT_LIMIT
        ):
            entries.append({"id": entry_id, "path": path, "kind": str(kind), "old_string": old})
    return tuple(entries)


_PROPOSE_EFFORT_CAP = "medium"
_EFFORTS_ABOVE_PROPOSE_CAP = frozenset({"high", "xhigh", "max"})


def cap_propose_reasoning_effort(reasoning_effort: str | None) -> str | None:
    """Propose requests think at most at ``medium``; a lower or default choice stands."""
    if reasoning_effort in _EFFORTS_ABOVE_PROPOSE_CAP:
        return _PROPOSE_EFFORT_CAP
    return reasoning_effort


def propose_request_from_params(
    params: Any,
) -> tuple[bool, tuple[dict[str, str], ...], str | None]:
    """``(propose_mode, suggested_changes_context, reasoning_effort)`` for chat.send.

    Outside Propose mode the context is ignored and the effort is unchanged.
    """
    reasoning_effort = reasoning_effort_from_params(params)
    if not propose_mode_from_params(params):
        return False, (), reasoning_effort
    return (
        True,
        suggested_changes_context_from_params(params),
        cap_propose_reasoning_effort(reasoning_effort),
    )


def approved_plan_from_params(params: Any) -> dict[str, Any] | None:
    if not isinstance(params, dict) or "approved_plan" not in params:
        return None
    value = params.get("approved_plan")
    if value is None:
        return None
    if not isinstance(value, dict) or set(map(str, value)) - _APPROVED_PLAN_KEYS:
        raise ValueError("chat.send params.approved_plan must be a supported plan object")
    title = value.get("title")
    steps = value.get("steps")
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 120:
        raise ValueError("chat.send params.approved_plan.title must be 1-120 characters")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 20:
        raise ValueError("chat.send params.approved_plan.steps must contain 1-20 strings")
    normalized_steps: list[str] = []
    for index, step in enumerate(steps):
        if not isinstance(step, str) or not step.strip() or len(step.strip()) > 400:
            raise ValueError(
                f"chat.send params.approved_plan.steps[{index}] must be 1-400 characters"
            )
        normalized_steps.append(step.strip())
    def optional_text(key: str, limit: int) -> str:
        candidate = value.get(key)
        if candidate is None:
            return ""
        if not isinstance(candidate, str) or len(candidate.strip()) > limit:
            raise ValueError(
                f"chat.send params.approved_plan.{key} must be at most {limit} characters"
            )
        return candidate.strip()

    normalized: dict[str, Any] = {
        "plan_id": optional_text("plan_id", 80),
        "title": title.strip(),
        "summary": optional_text("summary", 800),
        "steps": normalized_steps,
        "notes": optional_text("notes", 4000),
        "verification": optional_text("verification", 400),
    }
    encoded = json.dumps(normalized, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > 8192:
        raise ValueError("chat.send params.approved_plan exceeds the size limit")
    return normalized


def _recent_chats(value: Any) -> tuple[RecentChat, ...]:
    prefix = "chat.send params.memory_policy.recent_chats"
    if not isinstance(value, list) or len(value) > MAX_RECENT_CHATS:
        raise ValueError(f"{prefix} must be a list of at most 6 objects")
    chats = []
    for item in value:
        if not isinstance(item, dict) or set(item) != {"session_id", "title"}:
            raise ValueError(f"{prefix} entries need exactly session_id and title")
        try:
            chats.append(RecentChat(item["session_id"], item["title"]))
        except ValueError as error:
            raise ValueError(f"{prefix} entry is invalid") from error
    # MemoryPolicy keeps the first of duplicate session ids.
    return tuple(chats)


def memory_policy_from_params(params: Any) -> MemoryPolicy | None:
    """Normalize the additive memory policy; omission preserves legacy behavior."""

    if not isinstance(params, dict) or "memory_policy" not in params:
        return None
    value = params.get("memory_policy")
    if not isinstance(value, dict):
        raise ValueError("chat.send params.memory_policy must be an object")
    unknown = {str(key) for key in value} - _MEMORY_POLICY_KEYS
    if unknown:
        raise ValueError("chat.send params.memory_policy contains unsupported fields")
    enabled = value.get("enabled", True)
    capture = value.get("capture", "auto")
    recall = value.get("recall", True)
    policy_epoch = value.get("policy_epoch", 0)
    if not isinstance(enabled, bool):
        raise ValueError("chat.send params.memory_policy.enabled must be a boolean")
    if not isinstance(capture, str) or capture not in MEMORY_CAPTURE_MODES:
        raise ValueError("chat.send params.memory_policy.capture must be auto, ask or off")
    if not isinstance(recall, bool):
        raise ValueError("chat.send params.memory_policy.recall must be a boolean")
    if isinstance(policy_epoch, bool) or not isinstance(policy_epoch, int) or policy_epoch < 0:
        raise ValueError(
            "chat.send params.memory_policy.policy_epoch must be a non-negative integer"
        )
    return MemoryPolicy(
        enabled=enabled,
        project_id=value.get("project_id", GENERAL_PROJECT_ID),
        capture=capture,
        recall=recall,
        policy_epoch=policy_epoch,
        recent_chats=_recent_chats(value.get("recent_chats", [])),
    )


def reasoning_effort_from_params(params: Any) -> str | None:
    if not isinstance(params, dict):
        return None
    if "reasoning_effort" not in params or params.get("reasoning_effort") is None:
        return None
    raw_value = params.get("reasoning_effort")
    if not isinstance(raw_value, str):
        raise ValueError("chat.send params.reasoning_effort must be a string when provided")
    token = raw_value.strip().lower()
    if not token or token == "default":
        return None
    normalized = _REASONING_EFFORT_ALIASES.get(token, token)
    if normalized not in _VALID_REASONING_EFFORTS:
        allowed = ", ".join(["default", *sorted(_VALID_REASONING_EFFORTS)])
        raise ValueError(f"chat.send params.reasoning_effort must be one of: {allowed}")
    return normalized


def session_start_date_from_params(params: Any) -> str | None:
    if not isinstance(params, dict):
        return None
    if "session_start_date" not in params or params.get("session_start_date") is None:
        return None
    raw_value = params.get("session_start_date")
    if not isinstance(raw_value, str):
        raise ValueError(_SESSION_START_DATE_ISO_ERROR)
    token = raw_value.strip()
    if not token:
        return None
    if len(token) != 10:
        raise ValueError(_SESSION_START_DATE_ISO_ERROR)
    if token[4] != "-" or token[7] != "-":
        raise ValueError(_SESSION_START_DATE_ISO_ERROR)
    year, month, day = token[:4], token[5:7], token[8:10]
    if not (year.isdigit() and month.isdigit() and day.isdigit()):
        raise ValueError(_SESSION_START_DATE_ISO_ERROR)
    try:
        date.fromisoformat(token)
    except ValueError as error:
        raise ValueError("chat.send params.session_start_date must be a valid ISO date") from error
    return token


def normalize_interactive_response(params: Any) -> dict[str, Any] | None:
    if not isinstance(params, dict):
        return None
    value = params.get("interactive_response")
    if not isinstance(value, dict):
        return None
    batch_id = str(value.get("batch_id") or "").strip()
    if not batch_id:
        return None
    return dict(value)


def normalize_tool_preferences(value: Any) -> dict[str, tuple[str, ...]] | None:
    if not isinstance(value, dict):
        return None
    enabled_raw = value.get("enabled_tools")
    disabled_raw = value.get("disabled_tools")
    disabled_families_raw = value.get("disabled_tool_families")
    enabled: set[str] = set()
    disabled: set[str] = set()
    disabled_families: set[str] = set()
    if isinstance(enabled_raw, list):
        for item in enabled_raw:
            token = str(item or "").strip()
            if token:
                enabled.add(token)
    if isinstance(disabled_raw, list):
        for item in disabled_raw:
            token = str(item or "").strip()
            if token:
                disabled.add(token)
    if isinstance(disabled_families_raw, list):
        for item in disabled_families_raw:
            token = str(item or "").strip()
            if token:
                disabled_families.add(token)
    enabled -= disabled
    if not enabled and not disabled and not disabled_families:
        return None
    return {
        "enabled_tools": tuple(sorted(enabled)),
        "disabled_tools": tuple(sorted(disabled)),
        "disabled_tool_families": tuple(sorted(disabled_families)),
    }


_TOOL_PREFERENCE_KEYS = frozenset({"enabled_tools", "disabled_tools", "disabled_tool_families"})


def tool_preferences_require_sub_agent_fail_closed(value: Any) -> bool:
    """Preserve malformed or explicitly empty authority lost by normalization."""

    if value is None:
        return False
    if not isinstance(value, dict) or any(str(key) not in _TOOL_PREFERENCE_KEYS for key in value):
        return True
    has_token = False
    for raw_items in value.values():
        if not isinstance(raw_items, list):
            return True
        for item in raw_items:
            if not isinstance(item, str) or not item.strip():
                return True
            has_token = True
    return not has_token


# ── Typed trusted-context channel (chat.send params.context_blocks) ──────────
#
# Electron assembles per-turn context overlays (the open file / @-mentions,
# git status, the personality workspace, codebase grounding,
# linked-session recall) and used to splice them into ``params.messages`` as
# ``role: "system"`` rows. Request history is UNTRUSTED, so the semantic
# admission gate (sidecar/ai/context/messages.py) correctly dropped every one of
# them and all six overlays were inert before inference. They now arrive on this
# separate typed channel instead: a frozen ``kind`` allowlist, one block per
# kind, bounded per-block and in aggregate. The history filter is unchanged and
# still rejects forged system rows. The retired ``research`` kind is accepted
# only far enough to emit a specific compatibility diagnostic, then dropped.
CONTEXT_BLOCK_KINDS = frozenset(
    {
        "active_file",
        "git",
        "personality",
        "codebase",
        "linked_session",
        "workspace_presentation",
        # Row 69: counts and recent chats for the primary Jenny chat only.
        # Per-turn, so it is not a leading kind (turn_context.py) and rides the
        # trailing turn context on local engines; never compaction input.
        "profile_overview",
        # Row 150: how to propose board changes and the board as text, only on a
        # turn sent from the chat docked beside a board. Per-turn like the row
        # above: trailing turn context on local engines, never compaction input.
        "board",
        # Where the conversation runs, written by a host composition (a team host)
        # and absent on desktop. The sidecar only carries it: per-turn like the two
        # rows above, trailing turn context on local engines, never compaction input.
        "team",
        # Session-stable tool-switch notes (Browser/Computer off hints from
        # services/backend/browser-off-note.js). Stays in the leading system run
        # (turn_context.py) so it never reappears inside trailing `## Turn Context`
        # after a turn and looks like a fresh mid-session state change.
        "chat_tool_notes",
        # One line of closed facts per persisted tool result, only on a turn that
        # invoked /insight (services/backend/session-evidence-summary.js). Per-turn:
        # trailing turn context on local engines, never compaction input.
        "session_evidence",
        # Row 244: notes from the project's own session_start hooks, only on a chat's
        # first request (services/backend/project-hook-events.js). Per-turn: trailing
        # turn context on local engines, never compaction input.
        "project_hooks",
    }
)
MAX_CONTEXT_BLOCKS = 12
# Generous by design: Electron already trims these blocks to the model's
# MEASURED effective window (context-budget-trimmer.js), so these ceilings are a
# transport-integrity backstop against a runaway block, not a context policy. A
# tight bound here would silently clip legitimate overlays on wide-window models
# (a 272K window leaves room for far more than 256 KiB of blocks).
MAX_CONTEXT_BLOCK_BYTES = 512 * 1024
MAX_CONTEXT_BLOCKS_TOTAL_BYTES = 2 * 1024 * 1024


def _log_context_block_drop(reason: str, *, index: int, kind: str = "") -> None:
    log_event(
        logger,
        logging.WARNING,
        component="runtime.chat_normalization",
        event="runtime.chat_normalization.context_block_rejected",
        message="Dropped a chat.send context block that failed admission.",
        status="degraded",
        data={"reason": reason, "index": index, "kind": kind},
    )


def _truncate_to_bytes(text: str, max_bytes: int) -> str:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    # errors="ignore" drops a split trailing multi-byte sequence rather than
    # emitting a replacement char, so the result is always <= max_bytes.
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


def normalize_context_blocks(value: Any) -> list[dict[str, str]]:
    """Validate and bound the typed trusted-context channel.

    Fail-soft per entry (drop + structured log) so a future Electron kind can
    never brick chat, but fail-hard on the container shape: a non-list
    ``context_blocks`` is a caller bug, not a degraded overlay.
    """
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("chat.send params.context_blocks must be a list")

    normalized: list[dict[str, str]] = []
    seen_kinds: set[str] = set()
    total_bytes = 0
    for index, entry in enumerate(value):
        if not isinstance(entry, dict):
            _log_context_block_drop("not_an_object", index=index)
            continue
        kind = str(entry.get("kind") or "").strip()
        if kind == "research":
            _log_context_block_drop("retired_kind", index=index, kind=kind)
            continue
        if kind not in CONTEXT_BLOCK_KINDS:
            _log_context_block_drop("unknown_kind", index=index, kind=kind)
            continue
        if kind in seen_kinds:
            # First-wins: a repeated kind is either a caller bug or an attempt
            # to multiply one overlay's weight past the aggregate bound.
            _log_context_block_drop("duplicate_kind", index=index, kind=kind)
            continue
        raw_content = entry.get("content")
        if not isinstance(raw_content, str) or not raw_content.strip():
            _log_context_block_drop("empty_content", index=index, kind=kind)
            continue
        if len(normalized) >= MAX_CONTEXT_BLOCKS:
            _log_context_block_drop("max_blocks_exceeded", index=index, kind=kind)
            continue
        content = _truncate_to_bytes(raw_content.strip(), MAX_CONTEXT_BLOCK_BYTES)
        if content != raw_content.strip():
            _log_context_block_drop("block_bytes_truncated", index=index, kind=kind)
        block_bytes = len(content.encode("utf-8"))
        if total_bytes + block_bytes > MAX_CONTEXT_BLOCKS_TOTAL_BYTES:
            _log_context_block_drop("total_bytes_exceeded", index=index, kind=kind)
            continue
        total_bytes += block_bytes
        seen_kinds.add(kind)
        normalized.append({"kind": kind, "content": content})
    return normalized


SESSION_ROLES = frozenset({PRIMARY_SESSION_ROLE})


def session_role_from_params(params: Any) -> str | None:
    """``"primary"`` or absent (None); any other value, null included, is invalid."""
    if not isinstance(params, dict) or "session_role" not in params:
        return None
    value = params["session_role"]
    if not isinstance(value, str) or value not in SESSION_ROLES:
        raise ValueError("chat.send params.session_role must be 'primary' or absent")
    return value


def normalize_debug_options(value: Any) -> dict[str, bool] | None:
    if not isinstance(value, dict):
        return None
    normalized = {
        "disable_thinking": value.get("disable_thinking") is True,
        "lean_context": value.get("lean_context") is True,
    }
    return normalized if any(normalized.values()) else None


def inference_budget_from_params(params, execution_context, config, streaming) -> bool:
    required = params.get("inference_budget_required", False)
    if not isinstance(required, bool):
        raise ValueError("inference_budget_required must be a boolean")
    if required and execution_context is None:
        raise ValueError("inference budget requires execution context")
    return required


def runtime_child_read_only_from_params(params, execution_context, budget_required):
    """Accept only the trusted admitted request flag, never preferences."""
    read_only = params.get("runtime_child_read_only", False)
    if not isinstance(read_only, bool):
        raise ValueError("runtime_child_read_only must be a boolean")
    if read_only and (execution_context is None or not budget_required):
        raise ValueError("runtime child read-only requires execution and budget authority")
    return read_only


def _runtime_helper_text(value: Any) -> str:
    if not isinstance(value, str) or not value or len(value) > _RUNTIME_HELPER_ID_CHARS:
        raise ValueError("runtime_helper identity is malformed")
    return value


def _runtime_helper_write(raw: Any, execution_context: Any) -> Any:
    """Row 257 Wave 4: ``runtime_helper_write``, where this helper writes; None reads only."""
    from sidecar.runtime.chat_models import RuntimeHelperWrite

    if raw is None:
        return None
    if (
        not isinstance(raw, dict) or set(raw) - {"commands"} != _RUNTIME_HELPER_WRITE_KEYS
        or type(raw["schema_version"]) is not int or raw["schema_version"] != 1
        or raw["kind"] not in ("worktree", "shared")
        or not isinstance(raw["branch"], str) or len(raw["branch"]) > _RUNTIME_HELPER_ID_CHARS
        or bool(raw["branch"]) != (raw["kind"] == "worktree")
        or not isinstance(raw["parent_dirty"], bool)
        or raw.get("commands", True) is not True
        or ("commands" in raw and raw["kind"] != "worktree")
    ):
        raise ValueError("runtime_helper_write fields are malformed")
    if getattr(execution_context, "root_path", None) is None:
        raise ValueError("a writing runtime helper requires a project folder")
    return RuntimeHelperWrite(
        kind=raw["kind"], branch=raw["branch"], parent_dirty=raw["parent_dirty"],
        commands="commands" in raw,
    )


# True-or-absent marks of a helper: a copied chat and messages within its run (row 257 Wave 6), and
# the web for one that only reads (row 286).
_RUNTIME_HELPER_MARKS = ("fork", "peers", "web")


def _runtime_helper_marks(params: Any) -> dict[str, bool]:
    for name in _RUNTIME_HELPER_MARKS:
        if params.get(f"runtime_helper_{name}", True) is not True:
            raise ValueError(f"runtime_helper_{name} must be true or absent")
    if "runtime_helper_web" in params and params.get("runtime_helper_write") is not None:
        raise ValueError("runtime_helper_web is only for a helper that reads")
    return {name: f"runtime_helper_{name}" in params for name in _RUNTIME_HELPER_MARKS}


def runtime_helpers_from_params(params, execution_context):
    """Accept the trusted helper flags: ``runtime_helpers_enabled`` and ``runtime_helper``.

    The first only says Electron offers ``helper_batch`` to this turn; the second marks
    this request as one helper's own run. Both need an execution context and never meet: no
    helper starts another.
    """
    from sidecar.runtime.chat_models import RuntimeHelper
    from sidecar.runtime.helper_specialist import runtime_helper_specialist

    enabled = params.get("runtime_helpers_enabled", False)
    raw = params.get("runtime_helper")
    if not isinstance(enabled, bool):
        raise ValueError("runtime_helpers_enabled must be a boolean")
    if enabled and execution_context is None:
        raise ValueError("runtime helpers require execution authority")
    if raw is None:
        for name in ("write", "specialist", *_RUNTIME_HELPER_MARKS):
            if params.get(f"runtime_helper_{name}") is not None:
                raise ValueError(f"runtime_helper_{name} requires runtime_helper")
        return enabled, None
    if execution_context is None:
        raise ValueError("runtime helper requires execution authority")
    if enabled:
        raise ValueError("runtime_helpers_enabled and runtime_helper cannot both be set")
    if not isinstance(raw, dict) or set(raw) != _RUNTIME_HELPER_KEYS:
        raise ValueError("runtime_helper keys are malformed")
    ordinal, count, title = raw["ordinal"], raw["count"], raw["title"]
    if (
        type(raw["schema_version"]) is not int or raw["schema_version"] != 1
        or type(ordinal) is not int or type(count) is not int
        or not 1 <= ordinal <= count <= _RUNTIME_HELPER_MAX_COUNT
        or (title is not None and (
            not isinstance(title, str) or len(title) > _RUNTIME_HELPER_TITLE_CHARS))
    ):
        raise ValueError("runtime_helper fields are malformed")
    return False, RuntimeHelper(
        parent_request_id=_runtime_helper_text(raw["parent_request_id"]),
        parent_session_id=_runtime_helper_text(raw["parent_session_id"]),
        tool_call_id=_runtime_helper_text(raw["tool_call_id"]),
        ordinal=ordinal, count=count, title=title,
        write=_runtime_helper_write(params.get("runtime_helper_write"), execution_context),
        specialist=runtime_helper_specialist(params.get("runtime_helper_specialist")),
        **_runtime_helper_marks(params),
    )


def _runtime_helpers_flag(params, name, helpers_enabled):
    """Accept one of the ``runtime_helpers_*`` booleans, which need ``runtime_helpers_enabled``."""
    value = params.get(name, False)
    if not isinstance(value, bool):
        raise ValueError(f"{name} must be a boolean")
    if value and not helpers_enabled:
        raise ValueError(f"{name} requires runtime_helpers_enabled")
    return value


def runtime_helpers_background_from_params(params, helpers_enabled):
    return _runtime_helpers_flag(params, "runtime_helpers_background", helpers_enabled)


def runtime_helpers_resume_from_params(params, helpers_enabled):
    return _runtime_helpers_flag(params, "runtime_helpers_resume", helpers_enabled)


def runtime_helpers_write_from_params(params, helpers_enabled):
    return _runtime_helpers_flag(params, "runtime_helpers_write", helpers_enabled)


def runtime_helpers_fork_from_params(params, helpers_enabled):
    return _runtime_helpers_flag(params, "runtime_helpers_fork", helpers_enabled)


def runtime_policy_flags_from_params(params, execution, config, streaming):
    """Validate request-only runtime flags together; none mutate shared config."""
    budget = inference_budget_from_params(params, execution, config, streaming)
    read_only = runtime_child_read_only_from_params(params, execution, budget)
    offline = params.get("session_offline_lockdown", False)
    if not isinstance(offline, bool):
        raise ValueError("session_offline_lockdown must be a boolean")
    helpers_enabled, helper = runtime_helpers_from_params(params, execution)
    return budget, read_only, offline, helpers_enabled, helper
