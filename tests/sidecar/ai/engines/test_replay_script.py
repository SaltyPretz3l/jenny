"""Version 2 replay scripts: place by identity, and loud failures."""

from __future__ import annotations

import json
from typing import Any

import pytest

from sidecar.ai.context.compaction_window import MID_TURN_NUDGE
from sidecar.ai.engines.replay import DEFAULT_SCRIPT, ReplayEngine
from sidecar.ai.engines.replay_script import (
    AUXILIARY_TEXT,
    HARNESS_ROW_PREFIXES,
    ReplayScript,
    ReplayScriptError,
)
from sidecar.ai.routing.tool_loop_replies import _TOOL_FAILURE_CONTEXT_NUDGE

FIND = {"id": "find", "tool_calls": [{"tool_id": "grep_search", "arguments": {"pattern": "x"}}]}
DONE = {"id": "done", "text": "Done."}


def _script(*turns: dict[str, Any], **extra: Any) -> dict[str, Any]:
    return {"version": 2, "delay_ms": 0, "turns": list(turns), **extra}


def _engine(tmp_path: Any, script: Any) -> ReplayEngine:
    path = tmp_path / "script.json"
    path.write_text(json.dumps(script), encoding="utf-8")
    return ReplayEngine(script_path=str(path))


def _tools(*names: str) -> list[dict[str, Any]]:
    return [{"name": name, "description": "", "parameters": {}} for name in names]


def _user(text: str) -> dict[str, Any]:
    return {"role": "user", "content": text}


def _run(engine: ReplayEngine, messages: list[dict[str, Any]], *names: str) -> Any:
    generator = engine.stream_with_tools("p", _tools(*names), messages=messages)
    while True:
        try:
            next(generator)
        except StopIteration as stop:
            return stop.value


def _exchange(result: Any, *outputs: str, is_error: bool = False) -> list[dict[str, Any]]:
    """The assistant row and tool rows the loop sends back after ``result``."""
    calls = [{"id": call.call_id, "name": call.tool_id, "arguments": call.arguments} for call in result.tool_calls]
    rows: list[dict[str, Any]] = [{"role": "assistant", "content": "(no content)", "tool_calls": calls}]
    for call, output in zip(result.tool_calls, outputs, strict=True):
        row = {"role": "tool", "content": output, "tool_call_id": call.call_id, "name": call.tool_id}
        rows.append({**row, "is_error": True} if is_error else row)
    return rows


def test_parallel_calls_advance_one_step(tmp_path) -> None:
    pair = {"id": "pair", "tool_calls": [
        {"tool_id": "read_file", "arguments": {"path": "a"}},
        {"tool_id": "read_file", "arguments": {"path": "b"}},
    ]}
    engine = _engine(tmp_path, _script({"match": "go", "steps": [pair, FIND, DONE]}))
    messages = [_user("Go")]
    first = _run(engine, messages, "read_file", "grep_search")
    assert len({call.call_id for call in first.tool_calls}) == 2
    messages += _exchange(first, "a", "b")
    assert [c.tool_id for c in _run(engine, messages, "read_file", "grep_search").tool_calls] == ["grep_search"]


def test_trimmed_history_does_not_move_the_script(tmp_path) -> None:
    engine = _engine(tmp_path, _script({"match": "go", "steps": [FIND, {**FIND, "id": "again"}, DONE]}))
    messages = [_user("go")]
    messages += _exchange(_run(engine, messages, "grep_search"), "one")
    second = _run(engine, messages, "grep_search")
    # Everything before the newest exchange is gone, the prompt included.
    trimmed = [_user("[Summary of earlier work]"), *_exchange(second, "two")]
    assert _run(engine, trimmed, "grep_search").content == "Done."


def test_turns_and_a_helper_are_told_apart_by_marker(tmp_path) -> None:
    engine = _engine(tmp_path, _script(
        {"match": "first ask", "steps": [{"text": "one"}]},
        {"match": "second ask", "steps": [{"text": "two"}]},
        {"match": "helper task", "steps": [{"text": "three"}]},
    ))
    history = [_user("first ask"), {"role": "assistant", "content": "one"}]
    assert _run(engine, [*history, _user("Second ask, please")]).content == "two"
    assert _run(engine, [_user("Context.\nhelper task: count files")]).content == "three"
    with pytest.raises(ReplayScriptError, match="no turn matches"):
        _run(engine, [*history, _user("something else")])


def test_only_declared_guidance_continues_a_turn(tmp_path) -> None:
    engine = _engine(tmp_path, _script({"match": "go", "guidance": ["check the tests"], "steps": [FIND, DONE]}))
    messages = [_user("go")]
    messages += _exchange(_run(engine, messages, "grep_search"), "x")
    assert _run(engine, [*messages, _user("Also check the tests")], "grep_search").content == "Done."
    # A denied turn ends on its result too: a new prompt after it must not play the old turn on.
    with pytest.raises(ReplayScriptError, match="declares no guidance"):
        _run(engine, [*messages, _user("something unrelated")], "grep_search")


def test_branches_follow_the_real_result(tmp_path) -> None:
    act = {"id": "act", "branches": [
        {"when": {"success": True, "output_contains": "calc.py"}, "text": "found"},
        {"when": {"success": False, "error_code": "CMP-TOOL-0039"}, "text": "denied"},
    ]}
    engine = _engine(tmp_path, _script({"match": "go", "steps": [FIND, act]}))
    start = [_user("go")]
    first = _run(engine, start, "grep_search")
    assert _run(engine, start + _exchange(first, "calc.py"), "grep_search").content == "found"
    denied = _exchange(first, "error: CMP-TOOL-0039", is_error=True)
    assert _run(engine, start + denied, "grep_search").content == "denied"
    with pytest.raises(ReplayScriptError, match="no branch"):
        _run(engine, start + _exchange(first, "nothing"), "grep_search")


def test_call_ids_and_captured_values_fill_arguments(tmp_path) -> None:
    recall = {"id": "recall", "capture": {"job": r"job: (\w+)"}, "tool_calls": [
        {"tool_id": "recall_tool_output", "arguments": {"call_id": "${call_id:find}", "note": ["${capture:job}!"]}},
    ]}
    engine = _engine(tmp_path, _script({"match": "go", "steps": [FIND, recall]}))
    messages = [_user("go")]
    first = _run(engine, messages, "grep_search")
    offered = ("grep_search", "recall_tool_output")
    second = _run(engine, messages + _exchange(first, "job: abc9"), *offered)
    assert second.tool_calls[0].arguments == {"call_id": first.tool_calls[0].call_id, "note": ["abc9!"]}
    with pytest.raises(ReplayScriptError, match="found nothing"):
        _run(engine, messages + _exchange(first, "none"), *offered)


def test_a_first_step_captures_from_the_prompt_that_started_the_turn(tmp_path) -> None:
    step = {"capture": {"job": r"job: (\w+)"}, "tool_calls": [
        {"tool_id": "grep_search", "arguments": {"pattern": "${capture:job}"}},
    ]}
    engine = _engine(tmp_path, _script({"match": "go", "steps": [step, DONE]}))
    earlier = [_user("go job: old1"), {"role": "assistant", "content": "Done."}]
    result = _run(engine, [*earlier, _user("go job: abc9")], "grep_search")
    assert result.tool_calls[0].arguments == {"pattern": "abc9"}
    with pytest.raises(ReplayScriptError, match="found nothing"):
        _run(engine, [_user("go")], "grep_search")


@pytest.mark.parametrize("note", [_TOOL_FAILURE_CONTEXT_NUDGE, MID_TURN_NUDGE])
def test_jennys_own_notes_are_not_prompts(tmp_path, note) -> None:
    assert note.startswith(HARNESS_ROW_PREFIXES)
    engine = _engine(tmp_path, _script({"match": "go", "steps": [FIND, DONE]}))
    messages = [_user("go")]
    messages += [*_exchange(_run(engine, messages, "grep_search"), "x", is_error=True), _user(note)]
    assert _run(engine, messages, "grep_search").content == "Done."


def test_a_call_id_is_refused_when_the_branches_call_different_tools(tmp_path) -> None:
    either = {"id": "either", "branches": [
        {"when": {"success": True}, "tool_calls": [{"tool_id": "read_file"}]},
        {"when": {"success": False}, "tool_calls": [{"tool_id": "list_dir"}]},
    ]}
    recall = {"tool_calls": [{"tool_id": "recall_tool_output", "arguments": {"call_id": "${call_id:either}"}}]}
    engine = _engine(tmp_path, _script({"match": "go", "steps": [FIND, either, recall]}))
    offered = ("grep_search", "read_file", "recall_tool_output")
    messages = [_user("go")]
    messages += _exchange(_run(engine, messages, *offered), "x")
    messages += _exchange(_run(engine, messages, *offered), "y")
    with pytest.raises(ReplayScriptError, match="cannot fill"):
        _run(engine, messages, *offered)


def test_unoffered_calls_and_an_exhausted_turn_are_errors(tmp_path) -> None:
    engine = _engine(tmp_path, _script({"match": "go", "steps": [FIND]}))
    messages = [_user("go")]
    with pytest.raises(ReplayScriptError, match="'grep_search', which was not offered"):
        _run(engine, messages)
    first = _run(engine, messages, "grep_search")
    with pytest.raises(ReplayScriptError, match="has no step 1"):
        _run(engine, messages + _exchange(first, "x"), "grep_search")
    forced = {"tool_calls": [{"tool_id": "settings_get", "arguments": {}, "unoffered": True}]}
    forcing = _engine(tmp_path, _script({"match": "go", "steps": [forced]}))
    assert _run(forcing, messages).tool_calls[0].tool_id == "settings_get"


def test_auxiliary_requests_never_play_a_chat_step(tmp_path) -> None:
    script = _script({"match": "go", "steps": [DONE]}, context_length=8_192)
    engine = _engine(tmp_path, script)
    quoting = [_user("Summarize: go")]
    assert engine.generate("p", messages=quoting) == AUXILIARY_TEXT
    assert "".join(engine.stream("p", messages=quoting)) == AUXILIARY_TEXT
    assert engine.get_model_context_length() == 8_192


@pytest.mark.parametrize("broken", [
    {"turns": []},
    {"turns": [{"match": " ", "steps": [DONE]}]},
    {"turns": [{"match": "go", "steps": []}]},
    {"turns": [{"match": "go", "steps": [DONE, DONE]}]},
    {"turns": [{"match": "go", "steps": [{"id": "empty"}]}]},
    {"turns": [{"match": "go", "steps": [{"text": "a", "typo": 1}]}]},
    {"turns": [{"match": "go", "steps": [{"text": "a", "when": {"success": True}}]}]},
    {"turns": [{"match": "go", "steps": [{"text": "a", "capture": {"n": "("}}]}]},
    {"turns": [{"match": "go", "steps": [{"text": "a", "branches": [{"text": "b"}]}]}]},
    {"turns": [{"match": "go", "steps": [DONE]}], "context_length": 10},
])
def test_a_malformed_script_fails_at_load(tmp_path, broken) -> None:
    with pytest.raises(ReplayScriptError):
        _engine(tmp_path, {"version": 2, **broken})


def test_version_1_and_the_demo_scenario_are_untouched(tmp_path) -> None:
    counted = {"version": 1, "delay_ms": 0, "calls": [{"text": "a"}, {"text": "b"}]}
    engine = _engine(tmp_path, counted)
    assert _run(engine, [_user("1")]).content == "a"
    assert _run(engine, [_user("1"), {"role": "tool", "content": "x"}]).content == "b"
    assert ReplayEngine(delay_ms=0)._script is DEFAULT_SCRIPT
    assert ReplayScript(_script({"match": "go", "steps": [DONE]})).context_length is None
