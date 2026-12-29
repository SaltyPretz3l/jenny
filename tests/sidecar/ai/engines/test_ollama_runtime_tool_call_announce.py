"""Mid-stream tool-call announcement from the Ollama native tool stream.

While the model generates tool-call arguments the provider is silent; once a
call is fully parsed the stream must announce it immediately (EngineEvent
``tool_call_completed``) instead of holding everything until ``done``, so the
timeline can name the tool early. The announced call id MUST equal the id the
final GenerationResult derives for the same call — a mismatch would strand an
orphaned "requested" tool row in the renderer.
"""

from __future__ import annotations

import json
import urllib.request
from collections.abc import Generator
from typing import Any

import pytest

from sidecar.ai.engines.engine_events import ENGINE_EVENT_TOOL_CALL_COMPLETED, EngineEvent
from sidecar.ai.engines.ollama_runtime import sanitize_output, stream_with_tools
from sidecar.ai.routing.tool_call_canonicalization import (
    canonicalize_tool_call_arguments,
    canonicalize_tool_calls,
)
from tests.sidecar.ai.engines.test_ollama_runtime import FakeEngine, FakeResponse


def _patch_stream(
    monkeypatch: pytest.MonkeyPatch,
    chunks: list[dict[str, Any]],
) -> None:
    lines = [json.dumps(chunk).encode() + b"\n" for chunk in chunks]
    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda _req, timeout=None: FakeResponse(lines),
    )


def _drain(generator: Generator[Any, None, Any]) -> tuple[list[Any], Any]:
    events: list[Any] = []
    try:
        while True:
            events.append(next(generator))
    except StopIteration as stop:
        return events, stop.value


def _tool_call_chunk(call: dict[str, Any], *, done: bool = False) -> dict[str, Any]:
    chunk: dict[str, Any] = {"message": {"tool_calls": [call]}}
    if done:
        chunk["done"] = True
    return chunk


def test_announces_tool_call_before_done(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_stream(
        monkeypatch,
        [
            {"message": {"content": "on it"}},
            _tool_call_chunk(
                {
                    "id": "call-1",
                    "function": {"name": "write_file", "arguments": {"path": "a.txt"}},
                }
            ),
            {"message": {}, "done": True},
        ],
    )

    events, result = _drain(
        stream_with_tools(
            FakeEngine(),
            prompt="hi",
            tools=[{"function": {"name": "write_file"}}],
        )
    )

    announcements = [
        event for event in events
        if isinstance(event, EngineEvent) and event.kind == ENGINE_EVENT_TOOL_CALL_COMPLETED
    ]
    assert len(announcements) == 1
    announced = announcements[0]
    assert announced.tool_name == "write_file"
    assert announced.arguments == {"path": "a.txt"}
    assert announced.sequence == 0
    # Identity invariant: the announced id equals the final result's id.
    assert len(result.tool_calls) == 1
    assert announced.tool_call_id == result.tool_calls[0].call_id


def test_multiple_calls_announce_in_order_with_stable_ids(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_stream(
        monkeypatch,
        [
            _tool_call_chunk(
                {"function": {"name": "read_file", "arguments": {"path": "a.txt"}}}
            ),
            _tool_call_chunk(
                {"function": {"name": "edit_file", "arguments": {"path": "b.txt"}}},
                done=True,
            ),
        ],
    )

    events, result = _drain(
        stream_with_tools(
            FakeEngine(),
            prompt="hi",
            tools=[{"function": {"name": "read_file"}}, {"function": {"name": "edit_file"}}],
        )
    )

    announcements = [
        event for event in events
        if isinstance(event, EngineEvent) and event.kind == ENGINE_EVENT_TOOL_CALL_COMPLETED
    ]
    assert [event.tool_name for event in announcements] == ["read_file", "edit_file"]
    assert [event.sequence for event in announcements] == [0, 1]
    assert len(result.tool_calls) == 2
    assert [event.tool_call_id for event in announcements] == [
        call.call_id for call in result.tool_calls
    ]


def test_truncated_earlier_call_keeps_later_ids_matching_announcements(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A `length` stop drops the call whose arguments were cut short. The
    # survivor must keep its raw stream position, so its synthesized id still
    # equals the announced one, and the dropped call is never announced.
    _patch_stream(
        monkeypatch,
        [
            _tool_call_chunk(
                {"function": {"name": "read_file", "arguments": '{"path": "a.t'}}
            ),
            _tool_call_chunk(
                {"function": {"name": "write_file", "arguments": {"path": "b.txt"}}}
            ),
            {"message": {}, "done": True, "done_reason": "length"},
        ],
    )

    events, result = _drain(
        stream_with_tools(
            FakeEngine(),
            prompt="hi",
            tools=[{"function": {"name": "read_file"}}, {"function": {"name": "write_file"}}],
        )
    )

    announcements = [
        event for event in events
        if isinstance(event, EngineEvent) and event.kind == ENGINE_EVENT_TOOL_CALL_COMPLETED
    ]
    assert [event.tool_name for event in announcements] == ["write_file"]
    assert [event.sequence for event in announcements] == [1]
    assert [call.tool_id for call in result.tool_calls] == ["write_file"]
    assert [event.tool_call_id for event in announcements] == [
        call.call_id for call in result.tool_calls
    ]


def test_unparseable_call_on_clean_stop_still_dispatches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Not announced early (it could have been dropped), but a clean stop
    # keeps it executable: it reaches the final result at its raw position.
    _patch_stream(
        monkeypatch,
        [
            _tool_call_chunk(
                {"function": {"name": "read_file", "arguments": '{"path": "a.t'}},
                done=True,
            ),
        ],
    )

    events, result = _drain(
        stream_with_tools(
            FakeEngine(),
            prompt="hi",
            tools=[{"function": {"name": "read_file"}}],
        )
    )

    assert not [
        event for event in events
        if isinstance(event, EngineEvent) and event.kind == ENGINE_EVENT_TOOL_CALL_COMPLETED
    ]
    assert [call.tool_id for call in result.tool_calls] == ["read_file"]


def test_kill_switch_suppresses_announcement(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("JENNY_ENABLE_TOOL_CALL_EARLY_ANNOUNCE", "0")
    _patch_stream(
        monkeypatch,
        [
            _tool_call_chunk(
                {
                    "id": "call-1",
                    "function": {"name": "write_file", "arguments": {"path": "a.txt"}},
                },
                done=True,
            ),
        ],
    )

    events, result = _drain(
        stream_with_tools(
            FakeEngine(),
            prompt="hi",
            tools=[{"function": {"name": "write_file"}}],
        )
    )

    assert not [
        event for event in events
        if isinstance(event, EngineEvent) and event.kind == ENGINE_EVENT_TOOL_CALL_COMPLETED
    ]
    # The final result still carries the call — behavior reverts byte-identically.
    assert len(result.tool_calls) == 1
    assert result.tool_calls[0].tool_id == "write_file"


def test_announcement_carries_the_call_as_dispatch_will_run_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Gate A4 F6: a pause at an approval proves the pending call against this
    # announcement's tool_input, so an aliased argument must arrive canonical.
    _patch_stream(
        monkeypatch,
        [
            _tool_call_chunk(
                {
                    "id": "call-1",
                    "function": {
                        "name": "write_file:write_file",
                        "arguments": {"file_path": "a.txt", "content": "five"},
                    },
                },
                done=True,
            ),
        ],
    )

    events, result = _drain(
        stream_with_tools(
            FakeEngine(),
            prompt="hi",
            tools=[{"function": {"name": "write_file"}}],
        )
    )

    [announced] = [
        event for event in events
        if isinstance(event, EngineEvent) and event.kind == ENGINE_EVENT_TOOL_CALL_COMPLETED
    ]
    calls, _, _ = canonicalize_tool_calls(result.tool_calls)
    [dispatched], _, _ = canonicalize_tool_call_arguments(calls)
    assert announced.tool_name == dispatched.tool_id == "write_file"
    assert announced.arguments == dispatched.arguments == {"path": "a.txt", "content": "five"}
    assert announced.tool_call_id == result.tool_calls[0].call_id


# -- JB-469: a bare "thought" prefix beside native tool calls -----------------------------------


class _PassThroughParser:
    used_markers = False

    def feed(self, text: str) -> tuple[str, str]:
        return "", text

    def flush(self) -> tuple[str, str]:
        return "", ""


def _call(call_id: str) -> dict[str, Any]:
    return {"id": call_id, "function": {"name": "write_file", "arguments": {"path": call_id}}}


def _run_bare(monkeypatch: pytest.MonkeyPatch, chunks: list[dict[str, Any]]) -> tuple[list[Any], Any]:
    _patch_stream(monkeypatch, chunks)
    return _drain(
        stream_with_tools(
            FakeEngine(reasoning_parser=_PassThroughParser()),
            prompt="hi",
            tools=[{"function": {"name": "write_file"}}],
        )
    )


def test_tool_calls_beside_buffered_thought_are_kept_in_order_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events, result = _run_bare(
        monkeypatch,
        [
            {"message": {"content": "thought I will write", "tool_calls": [_call("call-1")]}},
            {"message": {"content": " two files\n\nOn it", "tool_calls": [_call("call-2")]}},
            {"message": {"tool_calls": [_call("call-3")]}, "done": True},
        ],
    )

    assert [call.call_id for call in result.tool_calls] == ["call-1", "call-2", "call-3"]
    announced = [e for e in events if getattr(e, "kind", "") == ENGINE_EVENT_TOOL_CALL_COMPLETED]
    assert len(announced) == 3
    assert result.thinking_text == "I will write two files"
    assert result.content == "On it"


@pytest.mark.parametrize("prefix", ["thought ", "thought\n"])
@pytest.mark.parametrize("rest", ["plan it\n\nDone", "plan it"])
def test_both_bare_thought_prefixes_are_stripped(
    monkeypatch: pytest.MonkeyPatch, prefix: str, rest: str
) -> None:
    _, result = _run_bare(
        monkeypatch, [{"message": {"content": prefix + rest}}, {"message": {}, "done": True}]
    )

    assert result.thinking_text == "plan it"


def test_a_reply_about_a_thought_experiment_is_the_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    """JB-615: the marker a model leaves behind is lower case; a sentence that starts so is not one."""
    text = "Thought experiment: a train.\n\nIt moves."
    _, result = _run_bare(
        monkeypatch, [{"message": {"content": text}}, {"message": {}, "done": True}]
    )

    assert result.content == text
    assert not result.thinking_text
    assert sanitize_output(text) == text
