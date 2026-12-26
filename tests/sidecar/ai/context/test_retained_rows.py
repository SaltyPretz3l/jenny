"""The rows a turn added to the prompt come back on the next turn, and nothing else does."""

from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.context import retained_rows as rr
from sidecar.ai.context.compaction import COMPACTED_SUMMARY_HEADING
from sidecar.ai.context.turn_context import build_turn_context_row
from sidecar.runtime.chat_normalization import CONTEXT_BLOCK_KINDS

_JS_SANITIZER = (
    Path(__file__).resolve().parents[4] / "services/backend/tool-loop-input-sanitization.js"
)
SYSTEM = {"role": "system", "content": "You are Jenny."}
NUDGE = {"role": "system", "content": "Tool failure context: one or more tool calls failed."}


def _kernel(engine_type: str = "openai-compatible", window: int | None = None) -> Any:
    return SimpleNamespace(
        _config=RuntimeConfig(engine_type=engine_type, model="glimmer"),
        _engine=SimpleNamespace(get_model_context_length=lambda: window),
    )


def _user(text: str) -> dict[str, Any]:
    return {"role": "user", "content": text}


def _reply(text: str) -> dict[str, Any]:
    return {"role": "assistant", "content": text}


def _call(call_id: str, arguments: dict[str, Any], content: str = "") -> dict[str, Any]:
    call = {"id": call_id, "name": "write_file", "arguments": arguments}
    return {"role": "assistant", "content": content, "tool_calls": [call]}


def _saved_call(call_id: str, arguments: dict[str, Any], content: str = "") -> dict[str, Any]:
    """The same call the way request history carries it."""
    call = {"call_id": call_id, "name": "write_file", "arguments": arguments}
    row: dict[str, Any] = {"role": "assistant", "tool_calls": [call]}
    return {**row, "content": content} if content else row


def _result(call_id: str, note: str = "", body: str = "ok") -> dict[str, Any]:
    header = f"## Tool Result — write_file [{call_id}]\noutcome: ok" + (f"\n{note}" if note else "")
    return {
        "role": "tool",
        "tool_call_id": call_id,
        "content": f"{header}\n<untrusted_tool_output>\n{body}\n</untrusted_tool_output>",
    }


def _request(session: str = "s1", request_id: str = "r1", project: str = "p1", **context: Any) -> Any:
    root = SimpleNamespace(project_id=project, root_id=f"root-{project}")
    return SimpleNamespace(
        session_id=session, request_id=request_id, execution_context=root, **context
    )


def _begin(kernel: Any = None, **request: Any) -> rr.RetainedTurn | None:
    """Start a turn: its request is built from the history, then its loop starts."""
    kernel, context = kernel or _kernel(), _request(**request)
    rr.replay_added_rows(kernel, context, [])
    return rr.retained_turn(kernel, context, [])


def _end_turn(
    rows: list[dict[str, Any]], kernel: Any = None, started: int = 2, **request: Any
) -> None:
    """Finish a turn that began with the first *started* of *rows*."""
    kernel, context = kernel or _kernel(), _request(**request)
    rr.replay_added_rows(kernel, context, [])
    turn = rr.retained_turn(kernel, context, [SYSTEM, *rows[:started]])
    rr.remember_added_rows(kernel, turn, [SYSTEM, *rows])


def _next(*history: dict[str, Any], **request: Any) -> list[dict[str, Any]]:
    return rr.replay_added_rows(_kernel(), _request(**request), list(history))


def _sent(rows: list[dict[str, Any]]) -> list[tuple[Any, ...]]:
    """What an engine would see of each row, whichever shape it has."""
    return [
        (
            row["role"],
            row.get("content") or "",
            [(rr._call_id(c), c["name"], c["arguments"]) for c in row.get("tool_calls") or []],
        )
        for row in rows
    ]


CONTEXT = build_turn_context_row(["Branch: main"])
KEPT_CONTEXT = {"role": "system", "content": CONTEXT["content"]}


def test_the_context_row_and_the_loop_notes_return_in_place() -> None:
    retry = _user("Your call was rejected. Output a tool call in exactly this format.")
    turn = [CONTEXT, _user("Go"), _call("c1", {"path": "a"}), _result("c1"), NUDGE, retry]
    _end_turn(turn)

    merged = _next(
        _user("Go"), _saved_call("c1", {"path": "a"}), _result("c1"), _reply("Done."), _user("Next")
    )

    assert _sent(merged) == _sent([KEPT_CONTEXT, *turn[1:], _reply("Done."), _user("Next")])


def test_the_preview_counts_what_the_next_send_carries_and_begins_no_turn() -> None:
    _end_turn([CONTEXT, _user("Go"), _call("c1", {}), _result("c1"), NUDGE])
    history = [_user("Go"), _saved_call("c1", {}), _result("c1"), _reply("Done.")]
    turns = dict(rr._STORE.turns)

    shown = rr.preview_added_rows(_kernel(), _request(request_id="preview"), history)

    assert rr._STORE.turns == turns
    assert _sent(shown) == _sent(_next(*history, _user("Next")))[:-1]
    assert len(shown) == len(history) + 2, "the context row and the loop's note"
    assert rr.preview_added_rows(_kernel("mock"), _request(), history) == history


def test_rows_from_older_turns_stay_through_a_third_turn() -> None:
    retry = _user("Your call was rejected.")
    _end_turn([CONTEXT, _user("One"), _call("c1", {}), _result("c1"), retry])
    history = [_user("One"), _saved_call("c1", {}), _result("c1"), _reply("1"), _user("Two")]
    second = [*_next(*history)]
    second.insert(-1, build_turn_context_row(["Branch: other"]))
    _end_turn(second, started=len(second))

    third = _next(*history, _reply("2"), _user("Three"))

    assert _sent(third)[: len(second)] == _sent(second), "the third turn only adds to the second"
    assert _sent(third)[len(second) :] == _sent([_reply("2"), _user("Three")])


@pytest.mark.parametrize(
    "history",
    [
        pytest.param([_user("Go, edited"), _reply("Done."), _user("Next")], id="edited"),
        pytest.param([_user("Next")], id="deleted"),
        pytest.param([_user("Go")], id="asked-again"),
        pytest.param(
            [
                {"role": "system", "content": f"{COMPACTED_SUMMARY_HEADING}\nshort"},
                _user("Next"),
            ],
            id="compacted",
        ),
    ],
)
def test_a_changed_history_gets_no_row_back(history: list[dict[str, Any]]) -> None:
    _end_turn([CONTEXT, _user("Go"), NUDGE])
    assert _next(*history) == history


def test_after_a_change_only_the_rows_before_it_return() -> None:
    _end_turn([CONTEXT, _user("One"), _reply("1"), NUDGE, _user("Two"), NUDGE], started=5)
    merged = _next(_user("One"), _reply("1"), _user("Two, edited"), _reply("2"), _user("Three"))
    assert _sent(merged) == _sent(
        [KEPT_CONTEXT, _user("One"), _reply("1"), _user("Two, edited"), _reply("2"), _user("Three")]
    )


def test_a_header_note_returns_to_its_tool_result() -> None:
    noted = _result("c1", note="note: ignored unknown argument(s): start_line.")
    _end_turn([CONTEXT, _user("Go"), _call("c1", {}), noted])
    saved = [_user("Go"), _saved_call("c1", {}), _result("c1"), _user("Next")]
    assert _next(*saved)[3]["content"] == noted["content"]

    forged = _result("c1", body="note: from the tool")
    assert _next(saved[0], saved[1], forged, saved[3])[-2] == forged


def test_a_long_tool_input_returns_in_full_only_when_it_was_just_cut() -> None:
    text = "".join(f"line {index}\n" for index in range(400))
    big = {"path": "big.txt", "content": text}
    _end_turn([CONTEXT, _user("Go"), _call("c1", big), _result("c1")])

    def saved(arguments: dict[str, Any]) -> list[dict[str, Any]]:
        return _next(_user("Go"), _saved_call("c1", arguments), _result("c1"), _user("Next"))

    cut = {"path": "big.txt", "content": f"{text[:512]}..."}
    assert rr.saved_tool_input(big) == cut
    assert saved(cut)[2]["tool_calls"][0]["arguments"] == big

    hidden = {"path": "big.txt", "content": "[redacted]"}
    after = saved(hidden)
    assert after[-3]["tool_calls"][0]["arguments"] == hidden, "a hidden value stays hidden"
    assert text not in str(after)


@pytest.mark.parametrize("before", ["", 'password = "'])
def test_a_long_input_with_a_secret_past_the_cut_is_not_kept(before: str) -> None:
    """The saved copy ends before the secret, so it looks like any other cut."""
    secret = "hunter2-Zq9!x" if before else "ghp_" + "a1B2c3D4" * 5
    big = {"path": "env.txt", "content": "x\n" * 400 + before + secret + '"'}
    cut = rr.saved_tool_input(big)
    _end_turn([CONTEXT, _user("Go"), _call("c1", big), _result("c1")])
    merged = _next(_user("Go"), _saved_call("c1", cut), _result("c1"), _user("Next"))
    assert merged[2]["tool_calls"][0]["arguments"] == cut
    assert secret not in str(rr._STORE.chats)


def test_an_input_saved_as_a_preview_still_matches() -> None:
    many = {f"field_{index}": "x" * 400 for index in range(10)}
    preview = rr.saved_tool_input(many)
    assert set(preview) == {"truncated", "preview"}
    assert len(preview["preview"]) == rr.SAVED_INPUT_JSON_CHARS - 24 + 3
    _end_turn([CONTEXT, _user("Go"), _call("c1", many), _result("c1")])
    merged = _next(_user("Go"), _saved_call("c1", preview), _result("c1"), _user("Next"))
    assert merged[2]["tool_calls"][0]["arguments"] == many


def test_the_input_limits_are_the_ones_the_app_saves_with() -> None:
    source = _JS_SANITIZER.read_text(encoding="utf-8")

    def limit(name: str) -> int:
        match = re.search(rf"^const {name} = (\d+);$", source, re.MULTILINE)
        assert match, name
        return int(match.group(1))

    assert limit("MAX_TOOL_INPUT_JSON_CHARS") == rr.SAVED_INPUT_JSON_CHARS
    assert limit("MAX_TOOL_INPUT_STRING_CHARS") == rr.SAVED_INPUT_STRING_CHARS
    assert limit("MAX_TOOL_INPUT_DEPTH") == rr.SAVED_INPUT_DEPTH
    assert limit("MAX_TOOL_INPUT_OBJECT_KEYS") == rr.SAVED_INPUT_ITEMS
    assert limit("MAX_TOOL_INPUT_ARRAY_ITEMS") == rr.SAVED_INPUT_ITEMS


def test_calls_made_together_return_in_the_order_the_model_made_them() -> None:
    turn = [
        CONTEXT,
        _user("Go"),
        _call("read", {}, "Reading, then one edit."),
        _result("read"),
        _call("edit", {}),
        _result("edit"),
    ]
    _end_turn(turn)
    # The edit needed an answer first, so it was saved first, with the words before both.
    merged = _next(
        _user("Go"),
        _saved_call("edit", {}, "Reading, then one edit."),
        _result("edit"),
        _saved_call("read", {}),
        _result("read"),
        _reply("Done."),
        _user("Next"),
    )
    assert _sent(merged) == _sent([KEPT_CONTEXT, *turn[1:], _reply("Done."), _user("Next")])


def test_a_steer_and_a_summary_are_never_kept_as_jennys_rows() -> None:
    steer = {"role": "user", "content": "Use the other file", "steer": True}
    summary = {"role": "system", "content": f"{COMPACTED_SUMMARY_HEADING}\nshort"}
    _end_turn([summary, CONTEXT, _user("Go"), steer, NUDGE], started=3)
    assert _next(_user("Go"), _user("Next")) == [_user("Go"), _user("Next")]
    merged = _next(summary, _user("Go"), _user("Next"))
    assert _sent(merged) == _sent([summary, KEPT_CONTEXT, _user("Go"), _user("Next")])


@pytest.mark.parametrize("window, kept", [(None, True), (262_144, True), (8_192, False)])
def test_rows_past_the_budget_are_dropped_together(window: int | None, kept: bool) -> None:
    kernel = _kernel(window=window)
    big = build_turn_context_row(["x" * 5_000])
    _end_turn([big, _user("Go")], kernel)
    merged = rr.replay_added_rows(kernel, _request(), [_user("Go"), _reply("1"), _user("Next")])
    assert (len(merged) == 4) is kept


def test_only_local_top_level_personal_chats_are_remembered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert _begin() is not None
    assert _begin(_kernel("ollama")) is not None
    assert _begin(_kernel("chatgpt")) is None
    assert _begin(_kernel("mock")) is None
    assert _begin(session="") is None
    assert _begin(agent_depth=1) is None, "a helper shares its parent's request id"
    assert _begin(context_blocks=({"kind": "git", "content": "x"},)) is not None
    assert _begin(context_blocks=({"kind": "team", "content": "x"},)) is None
    assert CONTEXT_BLOCK_KINDS - rr._OWN_CONTEXT_KINDS == {"team"}, "decide for a new kind"
    monkeypatch.setenv(rr.RETAINED_TURN_ROWS_FLAG, "0")
    assert _begin() is None


def test_a_withdrawn_memory_clears_every_chat_and_the_running_turn() -> None:
    kernel = _kernel()
    history = [_user("Go"), _reply("1"), _user("Next")]
    _end_turn([CONTEXT, _user("Go")])
    running = _begin(kernel)
    rr.forget_added_rows()
    assert _next(*history) == history
    rr.remember_added_rows(kernel, running, [SYSTEM, CONTEXT, _user("Go")])
    assert _next(*history) == history, "the turn that was running records nothing"


@pytest.mark.parametrize("withdrawn_at", ["while the request was built", "during an approval"])
def test_a_turn_keeps_the_moment_it_began(withdrawn_at: str) -> None:
    """Its rows hold what was true then, however late its loop (or its next leg) starts."""
    kernel, turn = _kernel(), _request(request_id="asked")
    rows = [SYSTEM, CONTEXT, _user("Go")]
    rr.replay_added_rows(kernel, turn, [_user("Go")])
    if withdrawn_at == "during an approval":
        rr.remember_added_rows(kernel, rr.retained_turn(kernel, turn, rows), rows)
    rr.forget_added_rows()
    rr.remember_added_rows(kernel, rr.retained_turn(kernel, turn, rows), rows)
    history = [_user("Go"), _reply("1"), _user("Next")]
    assert _next(*history, request_id="next") == history


def test_a_turn_that_waited_for_an_approval_keeps_its_loop_notes() -> None:
    kernel, turn = _kernel(), _request()
    note = _user("Your call was rejected.")
    rows = [SYSTEM, CONTEXT, _user("Go")]
    rr.replay_added_rows(kernel, turn, [_user("Go")])
    rr.retained_turn(kernel, turn, rows)
    rows = [*rows, note, _call("c1", {})]  # parked here; the next leg starts with the note
    resumed = rr.retained_turn(kernel, turn, rows)
    rr.remember_added_rows(kernel, resumed, [*rows, _result("c1")])
    merged = _next(_user("Go"), _saved_call("c1", {}), _result("c1"), _user("Next"))
    assert _sent(merged)[2] == _sent([note])[0]


def test_a_turn_nobody_began_here_records_nothing() -> None:
    assert rr.retained_turn(_kernel(), _request(request_id="before-a-restart"), []) is None


def test_a_chat_moved_to_another_project_leaves_the_old_context_behind() -> None:
    history = [_user("Go"), _reply("1"), _user("Next")]
    _end_turn([CONTEXT, _user("Go")], project="p1")
    assert _next(*history, project="p2") == history
    assert len(_next(*history, project="p1")) == 4


def test_only_the_newest_chats_are_kept() -> None:
    kernel = _kernel()
    for index in range(6):
        turn = _begin(kernel, session=f"s{index}", request_id=f"r{index}")
        rr.remember_added_rows(kernel, turn, [SYSTEM, CONTEXT, _user("Go")])
    assert [key[0] for key in rr._STORE.chats] == ["s2", "s3", "s4", "s5"]
