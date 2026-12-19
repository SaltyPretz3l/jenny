"""Per-turn and per-session tool quota helpers."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

from sidecar.ai.routing.iteration_limits import (
    BROWSER_USE_TOOL_ID,
    effective_max_tool_calls_per_session,
    effective_max_web_tool_calls_per_turn,
)
from sidecar.ai.routing.tool_quota_state import (
    MAX_ADMISSIONS,
    call_arguments_digest,
    normalize_quota_state,
    quota_policy_state,
)
from sidecar.ai.tools.models import ToolCallRequest
from sidecar.ai.tools.tool_families import tool_family_for_status
from sidecar.runtime.cooldowns import CooldownRegistry

TOOL_QUOTA_COOLDOWN_NAMESPACE = "tool_quota"
DEFAULT_TOOL_COOLDOWN_SECONDS = 30.0
# Fail-open ceiling for the per-session (per-chat) cap. Config parsing bounds
# both max_tool_calls_per_session and cloud_max_tool_calls_per_session by the same
# number, so the ceilings cannot drift into a silent fail-open to the default.
# Default 10_000, ceiling 100_000 (owner 2026-12-09); lockstep with the engine-tuning schema.
_MAX_SESSION_TOOL_CALL_CEILING = 100_000


@dataclass(frozen=True)
class ToolQuotaPolicy:
    max_web_tool_calls_per_turn: int = 100
    max_code_intelligence_tool_calls_per_turn: int = 50
    max_tool_calls_per_session: int = 10_000
    tool_cooldown_seconds: float = DEFAULT_TOOL_COOLDOWN_SECONDS

    def __post_init__(self) -> None:
        def _is_explicit_zero(raw: object) -> bool:
            if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
                return False
            try:
                return int(raw) == 0
            except (TypeError, ValueError):
                return False

        web_cap = 0 if _is_explicit_zero(self.max_web_tool_calls_per_turn) else _bounded_int(
            self.max_web_tool_calls_per_turn, default=100, max_value=1_000
        )
        object.__setattr__(self, "max_web_tool_calls_per_turn", web_cap)
        object.__setattr__(
            self,
            "max_code_intelligence_tool_calls_per_turn",
            _bounded_int(
                self.max_code_intelligence_tool_calls_per_turn,
                default=50,
                max_value=500,
            ),
        )
        session_cap = 0 if _is_explicit_zero(self.max_tool_calls_per_session) else _bounded_int(
            self.max_tool_calls_per_session,
            default=10_000,
            max_value=_MAX_SESSION_TOOL_CALL_CEILING,
        )
        object.__setattr__(self, "max_tool_calls_per_session", session_cap)
        object.__setattr__(
            self,
            "tool_cooldown_seconds",
            _bounded_float(
                self.tool_cooldown_seconds,
                default=DEFAULT_TOOL_COOLDOWN_SECONDS,
            ),
        )


@dataclass(frozen=True)
class BlockedToolCall:
    call: ToolCallRequest
    reason: str
    metadata: dict[str, object]


@dataclass(frozen=True)
class ToolQuotaDecision:
    allowed: tuple[ToolCallRequest, ...]
    blocked: tuple[BlockedToolCall, ...]


@dataclass(frozen=True)
class _ToolCallClassification:
    web_or_browser: bool
    code_intelligence: bool


@dataclass
class ToolQuotaRegistry:
    policy: ToolQuotaPolicy = field(default_factory=ToolQuotaPolicy)
    session_tool_call_count: int = 0
    cooldown_registry: CooldownRegistry = field(default_factory=CooldownRegistry)
    _web_calls: int = 0
    _code_intelligence_calls: int = 0
    # TR-008: the first per-chat budget block of the turn carries the
    # user-visible notice; the timeline shows it on that one row.
    _session_budget_noticed: bool = field(default=False, init=False, repr=False)
    _session_baseline: int = field(init=False, repr=False)
    _admissions: dict[str, dict[str, Any]] = field(default_factory=dict, init=False, repr=False)

    def __post_init__(self) -> None:
        self._session_baseline = self.session_tool_call_count

    def snapshot(self) -> dict[str, Any]:
        admissions = list(self._admissions.values())
        if (self.session_tool_call_count != self._session_baseline + len(admissions)
                or self._web_calls != sum(
                    item["web"] and not item["web_refunded"] for item in admissions)
                or self._code_intelligence_calls != sum(item["code"] for item in admissions)):
            raise ValueError("quota_accounting_unproven")
        return normalize_quota_state({"schema_version": 1, "enabled": True,
            "policy": quota_policy_state(self.policy), "session_baseline": self._session_baseline,
            "admissions": admissions, "cooldowns": self.cooldown_registry.export_tool_quota()})

    @classmethod
    def from_snapshot(cls, value: Any, *, policy: ToolQuotaPolicy,
                      cooldown_registry: CooldownRegistry | None = None) -> ToolQuotaRegistry:
        state = normalize_quota_state(value)
        if state["enabled"] is not True or state["policy"] != quota_policy_state(policy):
            raise ValueError("quota_policy_changed")
        registry = cls(policy=policy, session_tool_call_count=state["session_baseline"],
                       cooldown_registry=cooldown_registry or CooldownRegistry())
        registry.cooldown_registry.restore_tool_quota(state["cooldowns"])
        registry._admissions = {item["call_id"]: item for item in state["admissions"]}
        registry.session_tool_call_count += len(registry._admissions)
        registry._web_calls = sum(item["web"] and not item["web_refunded"]
                                  for item in registry._admissions.values())
        registry._code_intelligence_calls = sum(
            item["code"] for item in registry._admissions.values())
        return registry

    def validate_pending_admissions(self, calls: Any, *, tool_contract: Any | None) -> None:
        if len({call.call_id for call in calls}) != len(calls):
            raise ValueError("quota_pending_identity_invalid")
        for call in calls:
            saved = self._admissions.get(call.call_id)
            classification = _classify_call(call, tool_contract=tool_contract)
            if (saved is None or saved["tool_id"] != call.tool_id or saved["web_refunded"]
                    or saved["arguments_sha256"] != call_arguments_digest(call)
                    or saved["web"] != classification.web_or_browser
                    or saved["code"] != classification.code_intelligence):
                raise ValueError("quota_pending_admission_changed")

    def filter_calls(
        self,
        calls: tuple[ToolCallRequest, ...] | list[ToolCallRequest],
        *,
        tool_contract: Any | None,
    ) -> ToolQuotaDecision:
        allowed: list[ToolCallRequest] = []
        blocked: list[BlockedToolCall] = []
        for call in calls:
            classification = _classify_call(call, tool_contract=tool_contract)
            blocked_call = self._blocked_call(call, classification=classification)
            if blocked_call is not None:
                self._claim_session_budget_notice(blocked_call)
                blocked.append(blocked_call)
                if blocked_call.reason != "tool_cooldown":
                    self.cooldown_registry.mark(
                        TOOL_QUOTA_COOLDOWN_NAMESPACE,
                        call.tool_id,
                        duration_seconds=self.policy.tool_cooldown_seconds,
                        reason=blocked_call.reason,
                    )
                continue
            if call.call_id in self._admissions or len(self._admissions) >= MAX_ADMISSIONS:
                raise ValueError("tool_quota_admission_reused_or_full")
            self._admissions[call.call_id] = {
                "call_id": call.call_id, "tool_id": call.tool_id,
                "arguments_sha256": call_arguments_digest(call),
                "web": classification.web_or_browser, "code": classification.code_intelligence,
                "web_refunded": False,
            }
            allowed.append(call)
            self._record_allowed(classification=classification)
        return ToolQuotaDecision(allowed=tuple(allowed), blocked=tuple(blocked))

    def _claim_session_budget_notice(self, blocked_call: BlockedToolCall) -> None:
        if blocked_call.reason == "session_tool_budget" and not self._session_budget_noticed:
            self._session_budget_noticed = True
            blocked_call.metadata["session_budget_notice"] = True

    def _blocked_call(
        self,
        call: ToolCallRequest,
        *,
        classification: _ToolCallClassification,
    ) -> BlockedToolCall | None:
        cooldown = self.cooldown_registry.status(TOOL_QUOTA_COOLDOWN_NAMESPACE, call.tool_id)
        if cooldown.active:
            return _blocked(
                call,
                quota_scope="tool_cooldown",
                cap=1,
                used=1,
                metadata={
                    "code_intelligence": classification.code_intelligence,
                    "cooldown_remaining_seconds": cooldown.remaining_seconds,
                },
            )
        if (
            self.policy.max_tool_calls_per_session > 0
            and self.session_tool_call_count >= self.policy.max_tool_calls_per_session
        ):
            return _blocked(
                call,
                quota_scope="session_tool_budget",
                cap=self.policy.max_tool_calls_per_session,
                used=self.session_tool_call_count,
                metadata={
                    "code_intelligence": classification.code_intelligence,
                },
            )
        if (
            classification.web_or_browser
            and self.policy.max_web_tool_calls_per_turn > 0
            and self._web_calls >= self.policy.max_web_tool_calls_per_turn
        ):
            return _blocked(
                call,
                quota_scope="web_per_turn",
                cap=self.policy.max_web_tool_calls_per_turn,
                used=self._web_calls,
                metadata={
                    "code_intelligence": classification.code_intelligence,
                },
            )
        if (
            classification.code_intelligence
            and self._code_intelligence_calls
            >= self.policy.max_code_intelligence_tool_calls_per_turn
        ):
            return _blocked(
                call,
                quota_scope="code_intelligence_per_turn",
                cap=self.policy.max_code_intelligence_tool_calls_per_turn,
                used=self._code_intelligence_calls,
                metadata={
                    "code_intelligence": True,
                },
            )
        return None

    def _record_allowed(self, *, classification: _ToolCallClassification) -> None:
        self.session_tool_call_count += 1
        if classification.web_or_browser:
            self._web_calls += 1
        if classification.code_intelligence:
            self._code_intelligence_calls += 1

    def refund_web_call(
        self,
        call: ToolCallRequest,
        *,
        tool_contract: Any | None,
    ) -> bool:
        """Release one unit of the per-turn web budget for a failed web/browser call.

        The budget is consumed up-front in ``filter_calls`` before the tool runs, so a
        web/browser call that then fails (HTTP error, timeout, validation/SSRF rejection)
        would otherwise permanently burn a slot. Refunding on failure makes the per-turn
        ``web_per_turn`` cap count only *successful* web work. Deliberately does NOT refund
        ``session_tool_call_count`` — the per-session budget is the coarse runaway-loop
        breaker and must stay attempt-based. Never drops ``_web_calls`` below zero.
        """
        saved = self._admissions.get(call.call_id)
        if (saved is None or saved["tool_id"] != call.tool_id or saved["web_refunded"]
                or not saved["web"]
                or not is_web_or_browser_call(call, tool_contract=tool_contract)):
            return False
        if self._web_calls <= 0:
            return False
        saved["web_refunded"] = True
        self._web_calls -= 1
        if self._web_calls < self.policy.max_web_tool_calls_per_turn:
            cooldown = self.cooldown_registry.status(
                TOOL_QUOTA_COOLDOWN_NAMESPACE,
                call.tool_id,
            )
            if cooldown.active and cooldown.reason == "web_per_turn":
                self.cooldown_registry.clear(TOOL_QUOTA_COOLDOWN_NAMESPACE, call.tool_id)
        return True

    def refund_web_call_for_outcome(
        self,
        outcome: Any,
        *,
        tool_contract: Any | None,
    ) -> bool:
        """Refund the per-turn web budget for a failed execution outcome.

        Classifies by ``outcome.tool_name`` using the same ``tool_contract`` the filter
        used, so the web/browser verdict is identical to the one that consumed the slot.
        """
        if getattr(outcome, "success", None) is not False:
            return False
        probe = ToolCallRequest(
            tool_id=str(getattr(outcome, "tool_name", "") or ""),
            arguments={},
            call_id=str(getattr(outcome, "call_id", "") or ""),
        )
        return self.refund_web_call(probe, tool_contract=tool_contract)


def policy_from_config(config: Any) -> ToolQuotaPolicy:
    return ToolQuotaPolicy(
        # Web + session quotas follow the engine-keyed loop profile; the
        # The code-intelligence cap is profile-independent.
        max_web_tool_calls_per_turn=effective_max_web_tool_calls_per_turn(config),
        max_code_intelligence_tool_calls_per_turn=getattr(
            config,
            "max_code_intelligence_tool_calls_per_turn",
            16,
        ),
        max_tool_calls_per_session=effective_max_tool_calls_per_session(config),
        tool_cooldown_seconds=DEFAULT_TOOL_COOLDOWN_SECONDS,
    )


def is_web_or_browser_call(call: ToolCallRequest, *, tool_contract: Any | None) -> bool:
    return _classify_call(call, tool_contract=tool_contract).web_or_browser


def _classify_call(
    call: ToolCallRequest,
    *,
    tool_contract: Any | None,
) -> _ToolCallClassification:
    tool_id = str(call.tool_id or "").strip().lower()
    descriptor = _tool_descriptor(call, tool_contract=tool_contract)
    family = tool_family_for_status(
        name=tool_id,
        tool_family=str(getattr(descriptor, "tool_family", "") or ""),
    )
    return _ToolCallClassification(
        # The browsing tool counts its own steps, so the exact id is exempt from the web quota.
        web_or_browser=tool_id != BROWSER_USE_TOOL_ID
        and (family in {"web", "browser"} or "browser" in tool_id),
        code_intelligence=family == "code_intelligence",
    )


def _tool_descriptor(call: ToolCallRequest, *, tool_contract: Any | None) -> Any | None:
    if tool_contract is not None and hasattr(tool_contract, "entry"):
        entry = tool_contract.entry(call.tool_id)
        return getattr(entry, "descriptor", None) if entry is not None else None
    return None


def count_session_tool_results(messages: list[dict[str, object]] | None) -> int:
    count = 0
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        if message.get("kind") == "tool_result" and isinstance(message.get("tool_result"), dict):
            count += 1
            continue
        if message.get("role") == "tool":
            count += 1
    return count


def _blocked(
    call: ToolCallRequest,
    *,
    quota_scope: str,
    cap: int,
    used: int,
    metadata: dict[str, object],
) -> BlockedToolCall:
    next_metadata: dict[str, object] = {
        "quota_scope": quota_scope,
        "cap": cap,
        "used": used,
        **metadata,
    }
    return BlockedToolCall(
        call=call,
        reason=quota_scope,
        metadata=next_metadata,
    )


def _bounded_int(
    value: Any,
    *,
    default: int,
    max_value: int,
    min_value: int = 1,
) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        parsed = default
    if parsed < min_value or parsed > max_value:
        return default
    return parsed


def _bounded_float(
    value: Any,
    *,
    default: float,
    min_value: float = 0.0,
) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        parsed = default
    return parsed if math.isfinite(parsed) and parsed >= min_value else default
