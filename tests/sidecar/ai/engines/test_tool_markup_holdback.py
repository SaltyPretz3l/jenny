"""Tool-call markup is held back from the live stream, never shown or saved.

Qwen-family chat templates write a call as text (``<tool_call>`` envelope or
``<function=NAME>`` blocks). The text used to be streamed to the UI chunk by
chunk, so the raw markup showed live and Electron saved it at the tool
boundary. ``ToolMarkupHoldback`` holds markup back until the stream ends. The
final ``GenerationResult`` content stays the raw model text, so the post-stream
recovery (in-band extraction, ``recover_text_tool_calls``) is unchanged.
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from typing import Any

import pytest

from sidecar.ai.engines.ollama_runtime import stream_with_tools as ollama_stream_with_tools
from sidecar.ai.engines.tool_markup_holdback import ToolMarkupHoldback
from tests.sidecar.ai.engines.test_ollama_runtime import FakeEngine, _patch_urlopen
from tests.sidecar.ai.engines.test_thinking_budget_abort import (
    _drain,
    _patch_vllm_stream,
    _vllm_chunk,
)

_NAMES = frozenset({"read_file"})
_XML_CALL = (
    "<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/a.py\n</parameter>\n"
    "</function>\n</tool_call>"
)
_JSON_CALL = '<tool_call>{"name": "read_file", "arguments": {"path": "src/a.py"}}</tool_call>'
_MARKUP = ("<function=", "<tool_call", "</function>", "<parameter=")


def _run(chunks: Iterable[str], names: Iterable[str] = _NAMES) -> tuple[str, str]:
    """Feed every chunk, then flush: (text emitted while streaming, flushed tail)."""
    holdback = ToolMarkupHoldback()
    streamed = "".join(holdback.feed(chunk) for chunk in chunks)
    return streamed, holdback.flush(names)


def _splits(text: str) -> Iterable[list[str]]:
    for index in range(len(text) + 1):
        yield [text[:index], text[index:]]
    yield list(text)


@pytest.mark.parametrize("call", [_XML_CALL, _JSON_CALL], ids=["qwen_xml", "json_envelope"])
def test_a_call_is_never_emitted_at_any_split_and_the_prose_before_it_is(call: str) -> None:
    text = f"Let me look.\n{call}"
    for chunks in _splits(text):
        streamed, flushed = _run(chunks)
        shown = streamed + flushed
        assert not any(marker in shown for marker in _MARKUP), chunks
        assert shown == "Let me look.\n", chunks
        # The prose line is out while streaming once its newline has arrived.
        if len(chunks[0]) > len("Let me look.\n"):
            assert streamed == "Let me look.\n", chunks


def test_a_call_at_the_very_start_of_the_stream_is_held() -> None:
    for chunks in _splits(_XML_CALL):
        streamed, flushed = _run(chunks)
        assert (streamed, flushed) == ("", ""), chunks


def test_an_indented_opener_at_a_line_start_is_held() -> None:
    streamed, flushed = _run(
        ["Go.\n  \t<function=read_file>\n<parameter=path>\na\n</parameter>\n</function>"]
    )
    assert (streamed, flushed) == ("Go.\n", "")


def test_prose_that_mentions_an_opener_mid_line_is_emitted_at_once() -> None:
    text = "Call it with <function=x> or <tool_call> as you like."
    for chunks in _splits(text):
        streamed, flushed = _run(chunks)
        assert streamed + flushed == text, chunks
    holdback = ToolMarkupHoldback()
    assert holdback.feed(text) == text
    assert holdback.flush(_NAMES) == ""


def test_an_opener_inside_a_fence_is_not_held() -> None:
    for fence in ("```", "~~~"):
        text = f"Example:\n{fence}\n<function=read_file>\n<parameter=path>\nx\n</parameter>\n</function>\n{fence}\nDone.\n"
        for chunks in _splits(text):
            streamed, flushed = _run(chunks)
            assert streamed + flushed == text, (fence, chunks)
        holdback = ToolMarkupHoldback()
        assert holdback.feed(text) == text
        assert holdback.flush(_NAMES) == ""


def test_an_opener_after_a_closed_fence_is_held_again() -> None:
    text = f"```\nx\n```\n{_XML_CALL}"
    streamed, flushed = _run([text])
    assert (streamed, flushed) == ("```\nx\n```\n", "")


def test_an_unclosed_opener_is_emitted_unchanged_at_flush() -> None:
    text = "Hi.\n<function=read_file>\n<parameter=path>\nx"
    for chunks in _splits(text):
        streamed, flushed = _run(chunks)
        assert streamed + flushed == text, chunks
        assert streamed == "Hi.\n" or len(chunks[0]) <= len("Hi.\n"), chunks


def test_an_undecided_tail_at_the_end_of_the_stream_is_emitted() -> None:
    for text in ("Hi.\n<fun", "Hi.\n  ", "Hi.\n<", "Hi.\n``"):
        streamed, flushed = _run([text])
        assert streamed == "Hi.\n", text
        assert flushed == text[len("Hi.\n") :], text


def test_prose_that_only_looks_like_markup_is_kept_whole() -> None:
    text = "<tool_call> is the tag a Qwen model writes.\nIt is not a call here.\n"
    streamed, flushed = _run([text])
    assert streamed + flushed == text


def test_a_call_to_an_unknown_name_is_emitted_unchanged_at_flush() -> None:
    text = f"Ok.\n{_XML_CALL.replace('read_file', 'delete_file')}"
    streamed, flushed = _run([text])
    assert streamed == "Ok.\n"
    assert flushed == text[len("Ok.\n") :]


def test_with_no_known_names_the_held_text_is_emitted_at_the_end() -> None:
    text = f"Ok.\n{_XML_CALL}"
    streamed, flushed = _run([text], names=())
    assert (streamed, flushed) == ("Ok.\n", text[len("Ok.\n") :])


def test_a_known_call_is_stripped_and_trailing_prose_survives() -> None:
    streamed, flushed = _run([f"Ok.\n{_XML_CALL}\nAnd then more."])
    assert streamed == "Ok.\n"
    assert flushed == "And then more."


def test_flush_is_idempotent() -> None:
    holdback = ToolMarkupHoldback()
    holdback.feed(f"Ok.\n{_XML_CALL}")
    assert holdback.flush(_NAMES) == ""
    assert holdback.flush(_NAMES) == ""


def test_many_tiny_chunks_of_one_long_held_call_are_returned_whole() -> None:
    holdback = ToolMarkupHoldback()
    held = f"<function=read_file>\n<parameter=path>\n{'x' * 20_000}"
    holdback.feed("go\n")
    for start in range(0, len(held), 7):
        assert holdback.feed(held[start : start + 7]) == ""
    assert holdback.flush(_NAMES) == held


# --- the two engine stream paths --------------------------------------------------


def _vllm_lines(*pieces: str) -> list[str]:
    return [*(_vllm_chunk({"content": piece}) for piece in pieces), "data: [DONE]"]


def _content_text(events: list[Any]) -> str:
    return "".join(event.text for event in events if getattr(event, "kind", "") == "content")


def test_vllm_stream_never_emits_the_markup_but_keeps_the_raw_content(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = f"Reading it now.\n{_XML_CALL}"
    pieces = [raw[index : index + 5] for index in range(0, len(raw), 5)]
    engine, _stream = _patch_vllm_stream(monkeypatch, _vllm_lines(*pieces))
    try:
        events, result = _drain(
            engine.stream_with_tools(
                prompt="go",
                tools=[{"type": "function", "function": {"name": "read_file"}}],
                max_tokens=256,
            )
        )
    finally:
        engine.close()

    shown = _content_text(events)
    assert not any(marker in shown for marker in _MARKUP), shown
    assert shown == "Reading it now.\n"
    assert result.content == raw


def test_vllm_stream_with_no_tools_emits_held_text_at_the_end(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = f"Reading it now.\n{_XML_CALL}"
    engine, _stream = _patch_vllm_stream(monkeypatch, _vllm_lines(raw[:20], raw[20:]))
    try:
        events, result = _drain(engine.stream_with_tools(prompt="go", tools=[], max_tokens=256))
    finally:
        engine.close()

    contents = [event.text for event in events if getattr(event, "kind", "") == "content"]
    assert contents[0] == "Reading it now.\n"
    assert "".join(contents) == raw
    assert result.content == raw


def test_vllm_stream_flushes_held_text_at_eof_without_a_done_sentinel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = "Plan:\n<function=unknown_tool>\n<parameter=a>\n1\n</parameter>\n"
    lines = [_vllm_chunk({"content": raw[:9]}), _vllm_chunk({"content": raw[9:]})]
    engine, _stream = _patch_vllm_stream(monkeypatch, lines)
    try:
        events, _result = _drain(
            engine.stream_with_tools(
                prompt="go",
                tools=[{"type": "function", "function": {"name": "read_file"}}],
                max_tokens=256,
            )
        )
    finally:
        engine.close()

    assert _content_text(events) == raw


def _ollama_lines(*pieces: str, done_content: str = "") -> list[bytes]:
    chunks = [{"message": {"content": piece}} for piece in pieces]
    chunks.append({"message": {"content": done_content}, "done": True, "done_reason": "stop"})
    return [json.dumps(chunk).encode() + b"\n" for chunk in chunks]


def test_ollama_stream_holds_the_envelope_back_and_still_extracts_the_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = f"Checking.\n{_JSON_CALL}"
    pieces = [raw[index : index + 6] for index in range(0, len(raw), 6)]
    _patch_urlopen(monkeypatch, _ollama_lines(*pieces))
    events, result = _drain(
        ollama_stream_with_tools(
            FakeEngine(), prompt="go", tools=[{"function": {"name": "read_file"}}]
        )
    )

    shown = _content_text(events)
    assert not any(marker in shown for marker in _MARKUP), shown
    assert shown == "Checking.\n"
    assert [call.tool_id for call in result.tool_calls] == ["read_file"]
    assert result.tool_calls[0].arguments == {"path": "src/a.py"}
    assert result.content == "Checking."
    assert result.finish_reason == "tool_calls"


def test_ollama_stream_holds_qwen_xml_that_arrives_on_the_done_chunk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = f"Checking.\n{_XML_CALL}"
    _patch_urlopen(monkeypatch, _ollama_lines("Checking.\n", done_content=_XML_CALL))
    engine = FakeEngine()
    events, result = _drain(
        ollama_stream_with_tools(engine, prompt="go", tools=[{"function": {"name": "read_file"}}])
    )

    shown = _content_text(events)
    assert not any(marker in shown for marker in _MARKUP), shown
    assert shown == "Checking.\n"
    assert result.content == raw
    assert "".join(engine.visible_outputs) == raw


def test_ollama_stream_emits_prose_that_only_mentions_the_tag_in_full(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = "<function=x> is how a Qwen call starts.\nDone."
    _patch_urlopen(monkeypatch, _ollama_lines(raw[:11], raw[11:]))
    events, result = _drain(ollama_stream_with_tools(FakeEngine(), prompt="go", tools=[]))

    assert _content_text(events) == raw
    assert result.content == raw


def test_inline_triple_backticks_do_not_open_a_fence() -> None:
    text = f"Use ```code``` like this.\n{_XML_CALL}"
    for chunks in _splits(text):
        streamed, flushed = _run(chunks)
        assert not any(mark in streamed for mark in _MARKUP), chunks
        assert flushed == ""


def test_holding_stamps_the_engine_liveness_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    import sidecar.ai.engines.tool_markup_holdback as module

    stamps: list[float] = []
    clock = iter(range(100))
    monkeypatch.setattr(module, "record_engine_activity", lambda **_kwargs: stamps.append(1.0))
    monkeypatch.setattr(module.time, "monotonic", lambda: float(next(clock)) * 0.4)
    holdback = ToolMarkupHoldback()
    assert holdback.feed("Prose.\n") == "Prose.\n"
    assert stamps == []  # nothing held, nothing stamped
    for chunk in ["<function=read_file>\n", "<parameter=path>\n", "x\n", "</parameter>\n", "</function>\n"]:
        holdback.feed(chunk)
    # Five held feeds 0.4 s apart, at most one stamp a second.
    assert 1 <= len(stamps) <= 3


def _collect_until_error(stream: Any) -> tuple[list[Any], BaseException | None]:
    events: list[Any] = []
    try:
        while True:
            events.append(next(stream))
    except StopIteration:
        return events, None
    except Exception as error:  # noqa: BLE001 - the test inspects the failure
        return events, error


def test_vllm_stream_that_fails_mid_call_shows_the_held_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sidecar.ai.engines.vllm_tool_stream as stream_module

    raw = f"Reading it now.\n{_XML_CALL}"
    lines = [_vllm_chunk({"content": raw[:30]}), _vllm_chunk({"content": raw[30:60]})]
    engine, _stream = _patch_vllm_stream(monkeypatch, lines)

    def failing_lines(response: Any, cancel_handle: Any) -> Iterable[str]:
        yield from lines
        raise ConnectionResetError("dropped")

    monkeypatch.setattr(stream_module, "_iter_cancel_aware_sse_lines", failing_lines)
    try:
        events, error = _collect_until_error(
            engine.stream_with_tools(
                prompt="go",
                tools=[{"type": "function", "function": {"name": "read_file"}}],
                max_tokens=256,
            )
        )
    finally:
        engine.close()

    assert error is not None
    assert _content_text(events) == raw[:60]


def test_ollama_stream_that_fails_mid_call_shows_the_held_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sidecar.ai.engines.ollama_runtime as runtime_module

    raw = f"Checking.\n{_XML_CALL}"
    lines = _ollama_lines(raw[:25], raw[25:50])[:-1]  # no done chunk: the stream breaks
    _patch_urlopen(monkeypatch, lines)

    def failing_lines(response: Any, cancel_handle: Any) -> Iterable[bytes]:
        yield from lines
        raise ConnectionResetError("dropped")

    monkeypatch.setattr(runtime_module, "iter_cancel_aware_response_lines", failing_lines)
    events, error = _collect_until_error(
        ollama_stream_with_tools(
            FakeEngine(), prompt="go", tools=[{"function": {"name": "read_file"}}]
        )
    )

    assert error is not None
    assert _content_text(events) == raw[:50]


def test_release_returns_a_held_complete_call_unchanged() -> None:
    holdback = ToolMarkupHoldback()
    assert holdback.feed(f"Hi.\n{_XML_CALL}") == "Hi.\n"
    assert holdback.release() == _XML_CALL
    assert holdback.release() == ""
