"""Uncertain-progress detection and single bounded safe recovery (row 261 CP4).

Detects both consecutive repeated failures and superficially varied loops
(calls whose outputs repeat with no novel observation or verified write),
while resetting cleanly whenever genuine progress occurs.

Policy:
- First detection in a turn: emit ONE bounded safe recovery nudge asking the
  model to change approach using read-only inspection or summarize blockers,
  without auto-extending any user cap, bypassing consent, or retrying
  ambiguous mutations.
- Second detection in the same turn: pause cleanly with a summary and clear
  next actions (Continue, change approach, or Stop).
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Any, Sequence

REPEATED_FAILURE_WINDOW = 3
SUPERFICIAL_CYCLE_WINDOW = 4

UNCERTAIN_PROGRESS_RECOVERY_NUDGE = (
    "[System recovery note: Your recent tool calls repeated without making new progress. "
    "Do not repeat the same call or retry ambiguous file/command mutations, and do not assume "
    "extra budget. Try one different, read-only diagnostic approach or summarize what you "
    "confirmed, what failed, and the options for the user (Continue, change approach, or Stop).]"
)

_WRITE_TOOL_HINTS = frozenset(
    {
        "write_file",
        "edit_file",
        "delete_file",
        "create_file",
        "move_file",
        "run_command",
        "git_commit",
        "git_add",
        "patch_file",
    }
)


def _call_signature(outcome: Any) -> str:
    tool_name = str(getattr(outcome, "tool_name", "") or "").strip().lower()
    raw_args = getattr(outcome, "tool_input", None) or getattr(outcome, "arguments", None)
    try:
        args_repr = json.dumps(raw_args, sort_keys=True, default=str)[:256] if raw_args else ""
    except (TypeError, ValueError):
        args_repr = str(raw_args or "")[:256]
    raw_hash = hashlib.sha256(f"{tool_name}|{args_repr}".encode("utf-8", errors="ignore"))
    return raw_hash.hexdigest()[:16]


def _target_output_digest(outcome: Any) -> str:
    tool_name = str(getattr(outcome, "tool_name", "") or "").strip().lower()
    success = "1" if getattr(outcome, "success", False) else "0"
    error_code = str(getattr(outcome, "error_code", "") or "").strip()
    raw_args = getattr(outcome, "tool_input", None) or getattr(outcome, "arguments", None)
    target = ""
    if isinstance(raw_args, dict):
        for key in ("path", "file_path", "target", "url"):
            val = raw_args.get(key)
            if isinstance(val, str) and val.strip():
                target = val.strip()[:256]
                break
    raw_output = str(getattr(outcome, "output", "") or "")
    normalized = " ".join(raw_output.split())[:512]
    payload = f"{tool_name}|{success}|{error_code}|{target}|{normalized}".encode(
        "utf-8", errors="ignore"
    )
    return hashlib.sha256(payload).hexdigest()[:16]


def _is_verified_write(outcome: Any) -> bool:
    if not getattr(outcome, "success", False):
        return False
    tool_name = str(getattr(outcome, "tool_name", "") or "").strip().lower()
    if tool_name in _WRITE_TOOL_HINTS:
        return True
    meta = getattr(outcome, "metadata", None)
    if isinstance(meta, dict) and any(
        meta.get(key) for key in ("written", "edited", "observed_changes")
    ):
        return True
    return False


_MAX_SEEN_ENTRIES = 1024


@dataclass
class ProgressRecoveryTracker:
    """Per-turn monitor for repeated failures vs superficially varied loops."""

    recovery_attempted: bool = False
    consecutive_failures: int = 0
    consecutive_no_novel_rounds: int = 0
    _seen_digests: set[str] = field(default_factory=set)
    _seen_call_sigs: set[str] = field(default_factory=set)

    def record_round(self, round_outcomes: Sequence[Any]) -> str | None:
        """Record one tool round and return ``'recover'``, ``'pause'``, or ``None``.

        - Exact-repeat successful call cycles are owned by ``StopController``;
          this tracker focuses on consecutive failures and superficially varied
          calls (different query args on the same target producing the same
          empty/repeated output with zero novel progress).
        """
        if not round_outcomes:
            return None

        any_success = any(bool(getattr(o, "success", False)) for o in round_outcomes)
        any_write = any(_is_verified_write(o) for o in round_outcomes)
        call_sigs = [_call_signature(o) for o in round_outcomes]
        all_exact_repeats = all(sig in self._seen_call_sigs for sig in call_sigs)
        for sig in call_sigs:
            if len(self._seen_call_sigs) < _MAX_SEEN_ENTRIES:
                self._seen_call_sigs.add(sig)

        round_digests = [_target_output_digest(o) for o in round_outcomes]
        any_novel_success = any(
            bool(getattr(o, "success", False)) and digest not in self._seen_digests
            for o, digest in zip(round_outcomes, round_digests, strict=True)
        )
        for digest in round_digests:
            if len(self._seen_digests) < _MAX_SEEN_ENTRIES:
                self._seen_digests.add(digest)

        if any_write or any_novel_success:
            self.consecutive_failures = 0
            self.consecutive_no_novel_rounds = 0
            return None

        if not any_success:
            self.consecutive_failures += 1
        elif all_exact_repeats:
            # Exact-signature successful cycles are owned by StopController.
            self.consecutive_failures = 0
            return None
        else:
            self.consecutive_failures = 0
            self.consecutive_no_novel_rounds += 1

        stalled = (
            self.consecutive_failures >= REPEATED_FAILURE_WINDOW
            or self.consecutive_no_novel_rounds >= SUPERFICIAL_CYCLE_WINDOW
        )
        if not stalled:
            return None

        if not self.recovery_attempted:
            self.recovery_attempted = True
            self.consecutive_failures = 0
            self.consecutive_no_novel_rounds = 0
            return "recover"
        return "pause"
