"""Version 2 replay scripts: turns found by marker, steps found by call id.

A version 1 script counts history rows to find its place, so trimming or
compaction moves it. A version 2 script reads its place from the request alone:

- the newest tool results name the step that issued them (their call ids are
  derived from the script), and the step after it plays;
- otherwise the newest user message that contains a turn's ``match`` text starts
  that turn at its first step.

A helper's task text carries its own marker, so parent and helper share a script
without sharing a place. Anything the script did not plan for raises
``ReplayScriptError``: a script that silently played the wrong step would make
the workflow test above it meaningless.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from .base import EngineMessage

SCRIPT_VERSION = 2
# Titles and summaries: they quote the chat, so matching them against turns would misfire.
AUXILIARY_TEXT = "Replay auxiliary reply."
# Rows Jenny adds in the user role to steer the model mid-turn. They are no prompt of the user's.
HARNESS_ROW_PREFIXES = (
    "[Harness note, not a message from the user]",
    "[Context compacted mid-task]",
)
_MIN_CONTEXT_LENGTH = 1_024
_MAX_CONTEXT_LENGTH = 2_000_000
_SCRIPT_KEYS = {"version", "delay_ms", "context_length", "turns"}
_TURN_KEYS = {"match", "guidance", "steps"}
_BRANCH_KEYS = {"when", "capture", "reasoning", "text", "tool_calls"}
_STEP_KEYS = _BRANCH_KEYS | {"id", "branches"}
_CALL_KEYS = {"tool_id", "arguments", "unoffered"}
_WHEN_KEYS = {"success", "error_code", "output_contains"}
_TOKEN_RE = re.compile(r"\$\{(call_id|capture):([A-Za-z0-9_.-]+)\}")


class ReplayScriptError(RuntimeError):
    """The script is malformed, or the conversation left the path it scripted."""


@dataclass(frozen=True)
class ResolvedStep:
    """One scripted model call, with every template already filled in."""

    request_id: str
    label: str
    call: dict[str, Any]


def is_identity_script(payload: Any) -> bool:
    return isinstance(payload, dict) and payload.get("version") == SCRIPT_VERSION


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ReplayScriptError(f"replay script: {message}")


def _check_keys(value: Any, allowed: set[str], where: str) -> None:
    _require(isinstance(value, dict), f"{where} must be an object")
    unknown = sorted(set(value) - allowed)
    _require(not unknown, f"{where} has unknown keys {unknown}")


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = (part.get("text") for part in content if isinstance(part, dict))
        return "\n".join(part for part in parts if isinstance(part, str))
    return ""


def _role(message: EngineMessage) -> str:
    return str(message.get("role") or "").strip().lower()


def _step_request_id(turn_index: int, step_index: int) -> str:
    """The request id every call id of a step is derived from."""
    return f"replay-v2-{turn_index}-{step_index}"


def _call_id(tool_id: str, turn_index: int, step_index: int, position: int) -> str:
    from ..tools.models import ensure_tool_call_id

    return ensure_tool_call_id(
        "",
        provider="replay",
        tool_name=tool_id,
        request_id=_step_request_id(turn_index, step_index),
        position=position,
    )


class ReplayScript:
    """A validated version 2 script. Holds no conversation state."""

    def __init__(self, payload: dict[str, Any]) -> None:
        _check_keys(payload, _SCRIPT_KEYS, "script")
        self.turns: list[dict[str, Any]] = payload.get("turns") or []
        self.context_length = payload.get("context_length")
        _require(
            isinstance(self.turns, list) and bool(self.turns), "'turns' must be a non-empty list"
        )
        if self.context_length is not None:
            _require(
                type(self.context_length) is int
                and _MIN_CONTEXT_LENGTH <= self.context_length <= _MAX_CONTEXT_LENGTH,
                f"context_length must be {_MIN_CONTEXT_LENGTH} to {_MAX_CONTEXT_LENGTH}",
            )
        # call id -> (turn index, step index)
        self._issued: dict[str, tuple[int, int]] = {}
        for turn_index, turn in enumerate(self.turns):
            self._load_turn(turn_index, turn)

    # -- load ---------------------------------------------------------------

    def _load_turn(self, turn_index: int, turn: Any) -> None:
        where = f"turn {turn_index}"
        _check_keys(turn, _TURN_KEYS, where)
        _require(isinstance(turn.get("match"), str) and bool(turn["match"].strip()),
                 f"{where} needs a 'match' text")
        guidance = turn.get("guidance", [])
        _require(isinstance(guidance, list) and all(isinstance(t, str) and t for t in guidance),
                 f"{where} 'guidance' must be a list of texts")
        steps = turn.get("steps")
        _require(isinstance(steps, list) and bool(steps), f"{where} needs a non-empty 'steps' list")
        seen: set[str] = set()
        for step_index, step in enumerate(steps):
            step_where = f"{where} step {step_index}"
            _check_keys(step, _STEP_KEYS, step_where)
            step_id = self._step_id(step, step_index)
            _require(step_id not in seen, f"{where} repeats step id {step_id!r}")
            seen.add(step_id)
            branches = step.get("branches")
            if branches is not None:
                _require(isinstance(branches, list) and bool(branches),
                         f"{step_where} 'branches' must be a non-empty list")
                extra = sorted(set(step) - {"id", "branches"})
                _require(not extra, f"{step_where} mixes 'branches' with {extra}")
            for branch in self._branches(step):
                self._load_branch(branch, turn_index, step_index, step_where)

    def _load_branch(self, branch: Any, turn_index: int, step_index: int, where: str) -> None:
        _check_keys(branch, _STEP_KEYS if "id" in branch else _BRANCH_KEYS, where)
        when = branch.get("when")
        if when is not None:
            _check_keys(when, _WHEN_KEYS, f"{where} 'when'")
            _require(bool(when), f"{where} 'when' must not be empty")
            _require(step_index > 0, f"{where} has no earlier results for 'when'")
        capture = branch.get("capture") or {}
        _require(isinstance(capture, dict), f"{where} 'capture' must be an object")
        for name, pattern in capture.items():
            try:
                re.compile(pattern)
            except (re.error, TypeError) as error:
                raise ReplayScriptError(
                    f"replay script: {where} capture {name!r} is not a valid pattern"
                ) from error
        calls = branch.get("tool_calls") or []
        _require(isinstance(calls, list), f"{where} 'tool_calls' must be a list")
        _require(bool(calls) or bool(str(branch.get("text") or "").strip()),
                 f"{where} needs 'text' or 'tool_calls'")
        for position, call in enumerate(calls):
            _check_keys(call, _CALL_KEYS, f"{where} call {position}")
            tool_id = call.get("tool_id")
            _require(
                isinstance(tool_id, str) and bool(tool_id),
                f"{where} call {position} needs a tool_id",
            )
            _require(isinstance(call.get("arguments", {}), dict),
                     f"{where} call {position} arguments must be an object")
            issued = _call_id(tool_id, turn_index, step_index, position)
            self._issued[issued] = (turn_index, step_index)

    @staticmethod
    def _step_id(step: dict[str, Any], step_index: int) -> str:
        return str(step.get("id") or step_index)

    @staticmethod
    def _branches(step: dict[str, Any]) -> list[dict[str, Any]]:
        return step.get("branches") or [step]

    # -- resolve ------------------------------------------------------------

    def resolve(self, messages: list[EngineMessage] | None) -> ResolvedStep:
        """The step this request asks for, or ``ReplayScriptError``."""
        results: list[EngineMessage] = []
        later: list[str] = []  # Prompts newer than the results that start no turn.
        for message in reversed(messages or []):
            role = _role(message)
            if role == "tool":
                results.insert(0, message)
            elif role == "user":
                if results:
                    continue  # The prompt those results began from.
                text = _text(message.get("content"))
                if text.startswith(HARNESS_ROW_PREFIXES):
                    continue
                turn_index = self._matching_turn(text)
                if turn_index is not None:
                    return self._play(turn_index, 0, [], prompt=text)
                later.append(text)
            elif role == "assistant":
                if results:
                    break
                if not message.get("tool_calls"):
                    break  # The turn before this one has settled: its prompt is not ours.
        if results:
            return self._after(results, later)
        raise ReplayScriptError("replay script: no turn matches the newest user message")

    def _matching_turn(self, text: str) -> int | None:
        folded = text.casefold()
        for index, turn in enumerate(self.turns):
            if turn["match"].casefold() in folded:
                return index
        return None

    def _after(self, results: list[EngineMessage], later: list[str]) -> ResolvedStep:
        places = {self._issued.get(str(row.get("tool_call_id") or "")) for row in results}
        if len(places) != 1 or None in places:
            raise ReplayScriptError(
                "replay script: the newest tool results were not issued by one step"
            )
        turn_index, step_index = places.pop() or (0, 0)
        # A denied turn also ends on its results, so an unknown prompt after them is not assumed
        # to be guidance: the turn has to declare it.
        declared = self.turns[turn_index].get("guidance", [])
        for text in later:
            if not any(entry.casefold() in text.casefold() for entry in declared):
                raise ReplayScriptError(
                    f"replay script: turn {turn_index} declares no guidance matching the newest"
                    " user message, and no turn matches it"
                )
        return self._play(turn_index, step_index + 1, results)

    def _play(
        self, turn_index: int, step_index: int, results: list[EngineMessage], prompt: str = ""
    ) -> ResolvedStep:
        steps = self.turns[turn_index]["steps"]
        if step_index >= len(steps):
            raise ReplayScriptError(f"replay script: turn {turn_index} has no step {step_index}")
        step = steps[step_index]
        where = f"turn {turn_index} step {self._step_id(step, step_index)!r}"
        for branch in self._branches(step):
            if self._matches(branch.get("when"), results):
                # A turn's first step has no results: it captures from the turn's prompt.
                captured = self._capture(branch, results or [{"content": prompt}], where)
                calls = [
                    {
                        **entry,
                        "arguments": self._fill(
                            entry.get("arguments") or {}, turn_index, captured, where
                        ),
                    }
                    for entry in branch.get("tool_calls") or []
                ]
                request_id = _step_request_id(turn_index, step_index)
                return ResolvedStep(request_id, where, {**branch, "tool_calls": calls})
        summary = [
            {"tool": row.get("name"), "is_error": row.get("is_error") is True} for row in results
        ]
        raise ReplayScriptError(f"replay script: {where} has no branch for {summary}")

    @staticmethod
    def _matches(when: dict[str, Any] | None, results: list[EngineMessage]) -> bool:
        if not when:
            return True
        texts = [_text(row.get("content")) for row in results]
        succeeded = not any(row.get("is_error") is True for row in results)
        if "success" in when and when["success"] is not succeeded:
            return False
        needles = (when.get("error_code"), when.get("output_contains"))
        return all(any(str(needle) in text for text in texts) for needle in needles if needle)

    @staticmethod
    def _capture(
        branch: dict[str, Any], results: list[EngineMessage], where: str
    ) -> dict[str, str]:
        joined = "\n".join(_text(row.get("content")) for row in results)
        captured: dict[str, str] = {}
        for name, pattern in (branch.get("capture") or {}).items():
            found = re.search(pattern, joined)
            if found is None:
                raise ReplayScriptError(f"replay script: {where} capture {name!r} found nothing")
            captured[name] = found.group(1) if found.re.groups else found.group(0)
        return captured

    def _fill(self, value: Any, turn_index: int, captured: dict[str, str], where: str) -> Any:
        if isinstance(value, dict):
            return {
                key: self._fill(item, turn_index, captured, where) for key, item in value.items()
            }
        if isinstance(value, list):
            return [self._fill(item, turn_index, captured, where) for item in value]
        if not isinstance(value, str):
            return value

        def token(found: re.Match[str]) -> str:
            kind, name = found.group(1), found.group(2)
            if kind == "capture":
                filled = captured.get(name)
            else:
                filled = self._first_call_id(turn_index, name)
            if filled is None:
                raise ReplayScriptError(f"replay script: {where} cannot fill {found.group(0)}")
            return filled

        return _TOKEN_RE.sub(token, value)

    def _first_call_id(self, turn_index: int, step_id: str) -> str | None:
        for index, step in enumerate(self.turns[turn_index]["steps"]):
            if self._step_id(step, index) == step_id:
                played = [b["tool_calls"][0] for b in self._branches(step) if b.get("tool_calls")]
                tools = {call["tool_id"] for call in played}
                # The id is derived from the tool, so branches that differ leave it unknown.
                return _call_id(tools.pop(), turn_index, index, 0) if len(tools) == 1 else None
        return None
