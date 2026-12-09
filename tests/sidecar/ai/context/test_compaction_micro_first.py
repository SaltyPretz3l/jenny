"""Row 60 W2 touched-files carry (S8) and instructions pin (S9); row 230 retired micro-first (S6)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.context.compaction import (
    _TOOL_PLACEHOLDER,
    COMPACTED_SUMMARY_HEADING,
    CompactionCircuitBreaker,
    CompactionPolicy,
    compact_context,
    compaction_policy,
)
from sidecar.ai.context.compaction_micro import (
    MAX_TOUCHED_FILES,
    TOUCHED_FILES_HEADING,
    collect_touched_files,
    tool_placeholder,
)
from sidecar.ai.context.token_budget import TokenBudget

_SUMMARY = (
    "<summary>\n"
    "## 1. Goal & Constraints\nFix the files.\n"
    "## 2. Current State & Decisions\nnone\n"
    "## 3. Files & Code\nnone\n"
    "## 4. Errors & Attempts\nnone\n"
    "## 5. Pending & Next Step\nKeep going.\n"
    "</summary>"
)
_ALL_ON = CompactionPolicy(recall_hint=True, touched_files=True)
_AGENTJ = "## Workspace Instructions (agentj.md)\nAlways run the tests with -q."


def _budget() -> TokenBudget:
    # error line 1800 - (200 + 1200) = 400, trigger 399 tokens (see test_compaction._small_budget).
    return TokenBudget(context_window=1_800, max_output_tokens=200, reserved_for_summary=200)


def _call(call_id: str, name: str, **arguments: Any) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [{"id": call_id, "name": name, "arguments": dict(arguments)}],
    }


def _result(call_id: str, name: str, content: str, *, error: bool = False) -> dict[str, Any]:
    row: dict[str, Any] = {"role": "tool", "tool_call_id": call_id, "name": name, "content": content}
    if error:
        row["is_error"] = True
    return row


def _turn(task: str = "Fix the parser.", *, rounds: int = 10, size: int = 800, prefix: str = "c") -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = [{"role": "user", "content": task}]
    for index in range(rounds):
        call_id = f"{prefix}{index}"
        rows += [_call(call_id, "read_file", path=f"src/{prefix}{index}.py"), _result(call_id, "read_file", "x" * size)]
    return rows


class _Generator:
    def __init__(self) -> None:
        self.calls = 0

    def __call__(self, _messages: list[dict[str, str]]) -> str:
        self.calls += 1
        return _SUMMARY


def _compact(messages: list[dict[str, Any]], policy: CompactionPolicy | None, **kwargs: Any):
    generate = _Generator()
    result = compact_context(
        messages,
        _budget(),
        generate_fn=generate,
        circuit_breaker=CompactionCircuitBreaker(),
        policy=policy,
        **kwargs,
    )
    return result, generate


# -- S6 micro-first retired (row 230) ------------------------------------------


def test_all_flags_off_builds_no_policy() -> None:
    off = {"compaction_recall_tool": False, "compaction_touched_files": False}
    assert compaction_policy(off) is None
    assert compaction_policy({}) == _ALL_ON
    assert compaction_policy(None) == _ALL_ON


def test_policy_off_keeps_the_summary_ladder() -> None:
    messages = [*_turn(), {"role": "user", "content": "Continue."}]
    off, off_generate = _compact(messages, None)
    pinned, _ = _compact(messages, compaction_policy({
        "compaction_recall_tool": False, "compaction_touched_files": False,
    }))

    assert off_generate.calls == 1
    assert off.strategy == "full"
    assert pinned == off
    assert TOUCHED_FILES_HEADING not in str(off.summary_message)


def test_the_trigger_always_runs_a_full_summary_even_when_stubbing_would_fit() -> None:
    """Stubbing alone would reach the old micro target here; the summary runs anyway."""
    messages = [*_turn(), {"role": "user", "content": "Continue."}]
    result, generate = _compact(messages, _ALL_ON)

    assert generate.calls == 1
    assert result.strategy == "full"
    assert result.summary_status == "created"


def test_mid_turn_summary_pins_the_task_message() -> None:
    task = "Inspect the workspace and finish the task."
    messages = _turn(task)
    result, generate = _compact(messages, _ALL_ON, mode="mid_turn", task_content=task)

    assert generate.calls == 1
    assert result.strategy == "full"
    assert {"role": "user", "content": task} in result.messages


def _failing_summary_history() -> list[dict[str, Any]]:
    """Old tool output first (outside the preserved tail), then prose, then the live ask."""
    messages: list[dict[str, Any]] = _turn(rounds=10)
    for index in range(2):
        messages += [{"role": "user", "content": f"Request {index}: " + "words " * 60}, {"role": "assistant", "content": "ok"}]
    return [*messages, {"role": "user", "content": "Continue."}]


def test_failed_summary_falls_back_to_the_hinted_micro_result() -> None:
    messages = _failing_summary_history()

    result = compact_context(
        messages,
        _budget(),
        generate_fn=lambda _messages: "no summary here",
        circuit_breaker=CompactionCircuitBreaker(),
        policy=_ALL_ON,
    )

    assert result.strategy == "micro"
    assert result.micro_fallback is True
    stubs = [row["content"] for row in result.messages if row.get("role") == "tool" and row["content"] != "x" * 800]
    assert stubs and stubs[0] == tool_placeholder("c0", recall_hint=True)


def test_failed_summary_without_recall_uses_todays_stub() -> None:
    messages = _failing_summary_history()

    result = compact_context(
        messages,
        _budget(),
        generate_fn=lambda _messages: "no summary here",
        circuit_breaker=CompactionCircuitBreaker(),
        policy=CompactionPolicy(touched_files=True),
    )

    assert result.strategy == "micro"
    assert _TOOL_PLACEHOLDER in [row.get("content") for row in result.messages]


# -- S8 touched files -----------------------------------------------------------


def _editing_turn(prefix: str) -> list[dict[str, Any]]:
    return [
        {"role": "user", "content": f"Edit round {prefix}."},
        _call(f"{prefix}e", "edit_file", file_path=f"src/{prefix}_edited.py", old_string="a", new_string="b"),
        _result(f"{prefix}e", "edit_file", "edited"),
        _call(f"{prefix}w", "write_file", path=f"docs/{prefix}_written.md", content="..."),
        _result(f"{prefix}w", "write_file", "written"),
        _call(f"{prefix}f", "edit_file", file_path=f"src/{prefix}_failed.py", old_string="a", new_string="b"),
        _result(f"{prefix}f", "edit_file", "Target string not found in file", error=True),
        _call(f"{prefix}m", "move_file", moves=[{"source": f"a/{prefix}.txt", "destination": f"b/{prefix}.txt"}]),
        _result(f"{prefix}m", "move_file", "moved"),
        *_turn(rounds=6, size=900, prefix=prefix)[1:],
    ]


def test_full_summary_carries_successful_mutations_only() -> None:
    messages = [*_editing_turn("r1"), {"role": "user", "content": "Continue."}]
    result, _ = _compact(messages, CompactionPolicy(touched_files=True))

    assert result.strategy == "full"
    content = str(result.summary_message["content"])
    assert content.startswith(COMPACTED_SUMMARY_HEADING)
    block = content.rsplit(TOUCHED_FILES_HEADING, 1)[1]
    assert block.split() == ["-", "src/r1_edited.py", "-", "docs/r1_written.md", "-", "a/r1.txt", "-", "b/r1.txt"]


def test_touched_files_survive_three_successive_compactions() -> None:
    policy = CompactionPolicy(touched_files=True)
    history: list[dict[str, Any]] = []
    for prefix in ("r1", "r2", "r3"):
        history = [*history, *_editing_turn(prefix), {"role": "user", "content": "Continue."}]
        result, _ = _compact(history, policy)
        assert result.strategy == "full"
        history = result.messages[:-1]  # drop the trailing user row; the next round adds its own

    final = str(result.summary_message["content"])
    for prefix in ("r1", "r2", "r3"):
        assert f"- src/{prefix}_edited.py" in final
        assert f"- src/{prefix}_failed.py" not in final
    assert final.count(TOUCHED_FILES_HEADING) == 1


def test_touched_files_keep_the_latest_forty() -> None:
    rows: list[dict[str, Any]] = []
    for index in range(MAX_TOUCHED_FILES + 5):
        rows += [_call(f"w{index}", "write_file", path=f"f{index}.txt"), _result(f"w{index}", "write_file", "ok")]
    paths = collect_touched_files(rows)

    assert len(paths) == MAX_TOUCHED_FILES
    assert paths[0] == "f5.txt" and paths[-1] == f"f{MAX_TOUCHED_FILES + 4}.txt"


def test_touched_files_read_paths_kept_on_micro_stubbed_calls() -> None:
    rows = [_call("e1", "edit_file", compacted=True, file_path="src/a.py"), _result("e1", "edit_file", "ok")]
    assert collect_touched_files(rows) == ["src/a.py"]


def test_micro_stub_keeps_batch_move_paths_for_the_next_summary() -> None:
    from sidecar.ai.context.compaction_micro import microcompact

    messages = [*_editing_turn("r1"), {"role": "user", "content": "Continue."}]
    result = microcompact(
        messages, _budget(), target_fraction=0.0, keep_argument_keys=_ALL_ON.keep_argument_keys,
    )

    move = next(
        call for row in result.messages for call in row.get("tool_calls") or ()
        if call.get("name") == "move_file"
    )
    assert move["arguments"]["compacted"] is True
    assert move["arguments"]["moves"] == [{"source": "a/r1.txt", "destination": "b/r1.txt"}]
    assert {"a/r1.txt", "b/r1.txt"} <= set(collect_touched_files(result.messages))

# -- S9 instructions after compaction --------------------------------------------


@pytest.mark.parametrize("policy", [None, _ALL_ON], ids=["no_policy", "policy"])
def test_agentj_instructions_survive_a_mid_turn_compaction(policy: CompactionPolicy | None) -> None:
    system = {"role": "system", "content": f"You are Jenny.\n\n{_AGENTJ}"}
    task = "Inspect the workspace and finish the task."
    result, _ = _compact([system, *_turn(task)], policy, mode="mid_turn", task_content=task)

    assert result.strategy == "full"
    assert result.messages[0] == system
    assert _AGENTJ in result.messages[0]["content"]


# -- row 230 O4: the cold-chat tool trim ----------------------------------------------------------


def _exchange(user: str, prefix: str, rounds: int = 2) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = [{"role": "user", "content": user}]
    for index in range(rounds):
        call_id = f"{prefix}{index}"
        rows += [_call(call_id, "read_file", path=f"{prefix}{index}.py"), _result(call_id, "read_file", f"body-{call_id}")]
    rows.append({"role": "assistant", "content": f"done {prefix}"})
    return rows


def _three_exchanges() -> list[dict[str, Any]]:
    return [*_exchange("one", "a"), *_exchange("two", "b"), *_exchange("three", "c")]


def _tool_contents(messages: list[dict[str, Any]]) -> dict[str, str]:
    return {row["tool_call_id"]: row["content"] for row in messages if row.get("role") == "tool"}


def test_a_stored_mark_stubs_every_tool_row_through_it_and_none_after() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    messages = _three_exchanges()
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="b0", idle_seconds=None, cache_lifetime_seconds=3_600, recall_hint=True
    )

    contents = _tool_contents(trimmed)
    assert mark == "b0"
    for call_id in ("a0", "a1", "b0"):
        assert is_tool_placeholder(contents[call_id])
        assert contents[call_id] == tool_placeholder(call_id, recall_hint=True)
        assert f'recall_tool_output("{call_id}")' in contents[call_id]
    for call_id in ("b1", "c0", "c1"):
        assert contents[call_id] == f"body-{call_id}"


def test_the_stub_is_the_plain_placeholder_without_the_recall_hint() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    trimmed, _ = apply_cold_tool_trim(
        _three_exchanges(), mark="a1", idle_seconds=None, cache_lifetime_seconds=3_600, recall_hint=False
    )

    contents = _tool_contents(trimmed)
    assert contents["a0"] == contents["a1"] == _TOOL_PLACEHOLDER
    assert is_tool_placeholder(contents["a0"])
    assert "recall_tool_output" not in contents["a0"]


def test_the_trim_copies_rows_and_never_mutates_its_input() -> None:
    import copy

    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    messages = _three_exchanges()
    before = copy.deepcopy(messages)
    originals = list(messages)
    trimmed, _ = apply_cold_tool_trim(
        messages, mark="b1", idle_seconds=None, cache_lifetime_seconds=3_600, recall_hint=True
    )

    assert messages == before
    assert all(now is was for now, was in zip(messages, originals, strict=True))
    assert trimmed is not messages
    for original, row in zip(messages, trimmed, strict=True):
        if row.get("role") == "tool" and row["content"] != original["content"]:
            assert row is not original
        else:
            assert row is original


def test_a_cold_chat_moves_the_mark_to_the_last_tool_row_before_the_previous_user_turn() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    messages = [*_three_exchanges(), {"role": "user", "content": "four"}]
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="a0", idle_seconds=3_600, cache_lifetime_seconds=3_600, recall_hint=True
    )

    contents = _tool_contents(trimmed)
    assert mark == "b1"  # the user rows are "four" and "three"; the last tool row before "three"
    assert all(is_tool_placeholder(contents[call_id]) for call_id in ("a0", "a1", "b0", "b1"))
    assert contents["c0"] == "body-c0" and contents["c1"] == "body-c1"


def test_a_cold_chat_keeps_the_last_completed_exchange_whole() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    messages = _three_exchanges()  # the user rows are "three" (newest) and "two"
    trimmed, mark = apply_cold_tool_trim(
        messages, mark=None, idle_seconds=7_200, cache_lifetime_seconds=3_600, recall_hint=True
    )

    contents = _tool_contents(trimmed)
    assert mark == "a1"  # the last tool row before the second-newest user row ("two")
    assert all(is_tool_placeholder(contents[call_id]) for call_id in ("a0", "a1"))
    assert all(contents[call_id] == f"body-{call_id}" for call_id in ("b0", "b1", "c0", "c1"))


@pytest.mark.parametrize("idle", [None, 0, 3_599], ids=["unknown", "zero", "just_warm"])
def test_a_warm_chat_never_moves_the_mark(idle: int | None) -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    messages = _three_exchanges()
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="a0", idle_seconds=idle, cache_lifetime_seconds=3_600, recall_hint=True
    )

    assert mark == "a0"
    contents = _tool_contents(trimmed)
    assert contents["a0"] == tool_placeholder("a0", recall_hint=True)
    assert contents["a1"] == "body-a1"


def test_no_mark_and_no_cold_start_changes_nothing() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    messages = _three_exchanges()
    for idle in (None, 10, 3_599):
        result, mark = apply_cold_tool_trim(
            messages, mark=None, idle_seconds=idle, cache_lifetime_seconds=3_600, recall_hint=True
        )
        assert result is messages
        assert mark is None


def test_a_cold_chat_with_one_user_turn_has_no_exchange_to_trim() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    messages = _exchange("only", "a")
    result, mark = apply_cold_tool_trim(
        messages, mark=None, idle_seconds=99_999, cache_lifetime_seconds=3_600, recall_hint=True
    )

    assert result is messages and mark is None


def test_the_mark_never_moves_backwards() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    messages = [*_three_exchanges(), {"role": "user", "content": "four"}]  # the cold candidate is c1
    result, mark = apply_cold_tool_trim(
        messages, mark="c1", idle_seconds=99_999, cache_lifetime_seconds=3_600, recall_hint=True
    )
    assert mark == "c1"

    # A mark later than the cold candidate stays: the candidate here is a1, the mark is c0.
    result, mark = apply_cold_tool_trim(
        _three_exchanges(), mark="c0", idle_seconds=99_999, cache_lifetime_seconds=3_600, recall_hint=True
    )
    contents = _tool_contents(result)
    assert mark == "c0"
    assert contents["c0"] == tool_placeholder("c0", recall_hint=True)
    assert contents["c1"] == "body-c1"


def test_a_mark_naming_no_row_returns_the_list_unchanged_and_none() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    messages = _three_exchanges()
    result, mark = apply_cold_tool_trim(
        messages, mark="compacted-away", idle_seconds=None, cache_lifetime_seconds=3_600, recall_hint=True
    )

    assert result is messages and mark is None
    assert _tool_contents(result)["a0"] == "body-a0"


def test_placeholders_non_string_content_and_other_roles_are_left_alone() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim

    already = tool_placeholder("a0", recall_hint=False)
    structured = [{"type": "text", "text": "chart"}]
    messages: list[dict[str, Any]] = [
        {"role": "user", "content": "go"},
        _call("a0", "read_file", path="a.py"), _result("a0", "read_file", already),
        _call("a1", "read_file", path="b.py"), _result("a1", "read_file", structured),  # type: ignore[arg-type]
        _call("a2", "read_file", path="c.py"), _result("a2", "read_file", ""),
        {"role": "assistant", "content": "long assistant prose " * 20},
        _call("a3", "read_file", path="d.py"), _result("a3", "read_file", "tail"),
    ]
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="a3", idle_seconds=None, cache_lifetime_seconds=3_600, recall_hint=True
    )

    assert mark == "a3"
    contents = _tool_contents(trimmed)
    assert contents["a0"] == already
    assert contents["a1"] == structured
    assert contents["a2"] == ""
    assert contents["a3"] == tool_placeholder("a3", recall_hint=True)
    for before, after in zip(messages, trimmed, strict=True):
        if before.get("role") != "tool":
            assert after is before


def test_request_trim_ignores_idle_time_when_it_may_not_move_the_mark() -> None:
    from sidecar.ai.context.compaction_micro import apply_request_tool_trim

    request = SimpleNamespace(tool_trim_mark="a0", idle_seconds=10_000_000)
    engine = SimpleNamespace(prompt_cache_lifetime_seconds=300)
    messages = _three_exchanges()

    _, moved = apply_request_tool_trim(messages, request=request, engine=engine, feature_flags={})
    stayed_rows, stayed = apply_request_tool_trim(
        messages, request=request, engine=engine, feature_flags={}, move=False
    )

    assert moved == "a1"
    assert stayed == "a0"
    assert _tool_contents(stayed_rows)["a1"] == "body-a1"


@pytest.mark.parametrize("lifetime", [None, "300", 0, -5, 1.5, True])
def test_request_trim_falls_back_to_an_hour_for_a_bad_engine_lifetime(lifetime: Any) -> None:
    from sidecar.ai.context.compaction_micro import apply_request_tool_trim

    engine = SimpleNamespace(prompt_cache_lifetime_seconds=lifetime)
    cold_for_300 = SimpleNamespace(tool_trim_mark=None, idle_seconds=600)
    cold_for_hour = SimpleNamespace(tool_trim_mark=None, idle_seconds=3_600)
    messages = _three_exchanges()

    # `True` is an int, but a one-second "lifetime" is a valid positive int: only it differs.
    expected_cold = lifetime is True
    assert (apply_request_tool_trim(messages, request=cold_for_300, engine=engine, feature_flags={})[1]
            is not None) is expected_cold
    assert apply_request_tool_trim(messages, request=cold_for_hour, engine=engine, feature_flags={})[1] == "a1"


def test_request_trim_hints_recall_by_default_and_passes_non_lists_through() -> None:
    from sidecar.ai.context.compaction_micro import apply_request_tool_trim

    request = SimpleNamespace(tool_trim_mark="a0", idle_seconds=None)
    engine = SimpleNamespace(prompt_cache_lifetime_seconds=3_600)

    on, _ = apply_request_tool_trim(_three_exchanges(), request=request, engine=engine, feature_flags=None)

    assert _tool_contents(on)["a0"] == tool_placeholder("a0", recall_hint=True)
    assert apply_request_tool_trim(None, request=request, engine=engine, feature_flags={}) == (None, None)  # type: ignore[arg-type]


def test_request_trim_drops_the_recall_hint_when_the_recall_flag_is_off() -> None:
    from sidecar.ai.context.compaction_micro import apply_request_tool_trim

    request = SimpleNamespace(tool_trim_mark="a0", idle_seconds=None)
    engine = SimpleNamespace(prompt_cache_lifetime_seconds=3_600)
    off, _ = apply_request_tool_trim(
        _three_exchanges(), request=request, engine=engine, feature_flags={"compaction_recall_tool": False}
    )

    assert _tool_contents(off)["a0"] == _TOOL_PLACEHOLDER


def test_a_reused_call_id_resolves_to_its_first_row_and_never_stubs_a_newer_exchange() -> None:
    # An engine without call ids gets call_0, call_1... every turn (provider_tool_limits).
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    messages = [*_exchange("one", "call_"), *_exchange("two", "call_"), *_exchange("three", "call_")]
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="call_1", idle_seconds=None, cache_lifetime_seconds=3_600, recall_hint=True
    )

    tools = [row for row in trimmed if row.get("role") == "tool"]
    assert mark == "call_1"
    assert [is_tool_placeholder(row["content"]) for row in tools] == [True, True, False, False, False, False]


def test_a_cold_chat_does_not_move_the_mark_to_a_reused_call_id() -> None:
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    messages = [row for name in ("one", "two", "three", "four") for row in _exchange(name, "call_")]
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="call_1", idle_seconds=7_200, cache_lifetime_seconds=3_600, recall_hint=True
    )

    # The candidate (exchange three's call_1) shares its id with exchange one's: the mark stays.
    tools = [row for row in trimmed if row.get("role") == "tool"]
    assert mark == "call_1"
    assert [is_tool_placeholder(row["content"]) for row in tools] == [True, True] + [False] * 6


def test_the_cold_trim_kill_switch_sends_every_tool_result_whole() -> None:
    from types import SimpleNamespace

    from sidecar.ai.context.compaction_micro import apply_request_tool_trim

    messages = _three_exchanges()
    request = SimpleNamespace(tool_trim_mark="b0", idle_seconds=7_200)
    engine = SimpleNamespace(prompt_cache_lifetime_seconds=3_600)
    trimmed, mark = apply_request_tool_trim(
        messages, request=request, engine=engine, feature_flags={"context_cold_trim": False}
    )
    assert trimmed is messages and mark is None


def test_a_stored_mark_naming_no_row_is_reported_as_cleared() -> None:
    # Row 230 audit: after a compaction the mark's rows are gone; "" tells Electron to drop it.
    from types import SimpleNamespace

    from sidecar.ai.context.compaction_micro import apply_request_tool_trim

    engine = SimpleNamespace(prompt_cache_lifetime_seconds=3_600)
    messages = _three_exchanges()
    gone = SimpleNamespace(tool_trim_mark="call_from_before_compaction", idle_seconds=10)
    trimmed, mark = apply_request_tool_trim(messages, request=gone, engine=engine, feature_flags={})
    assert trimmed is messages and mark == ""

    none = SimpleNamespace(tool_trim_mark=None, idle_seconds=10)
    assert apply_request_tool_trim(messages, request=none, engine=engine, feature_flags={})[1] is None


def test_a_cold_chat_moves_the_mark_to_the_latest_unique_id_past_a_reused_one() -> None:
    # Row 230 audit M4: the newest candidate reused an older id, so the mark never moved again.
    from sidecar.ai.context.compaction_micro import apply_cold_tool_trim, is_tool_placeholder

    def turn(user: str, *ids: str) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = [{"role": "user", "content": user}]
        for call_id in ids:
            rows += [_call(call_id, "read_file"), _result(call_id, "read_file", f"body-{call_id}-{user}")]
        return [*rows, {"role": "assistant", "content": f"done {user}"}]

    messages = [*turn("one", "A", "call_1"), *turn("two", "B", "call_1"), *turn("three"), *turn("four")]
    trimmed, mark = apply_cold_tool_trim(
        messages, mark="A", idle_seconds=7_200, cache_lifetime_seconds=3_600, recall_hint=True
    )

    assert mark == "B"
    stubbed = [is_tool_placeholder(row["content"]) for row in trimmed if row.get("role") == "tool"]
    assert stubbed == [True, True, True, False]
