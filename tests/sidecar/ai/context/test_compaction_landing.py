"""Row 230 Wave 1: one compaction path lands at 50-60% of the trigger, or says why not.

A synthetic long turn on 32k, 64k and 262k windows goes through the real
``compact_context`` with a stub summariser. Each compaction must land at or
under 60% of the trigger (``target_met``); a window too small for its fixed
overhead reports ``target_met=False`` instead of pretending.
"""

from __future__ import annotations

from typing import Any

import pytest

from sidecar.ai.context.compaction import (
    CompactionCircuitBreaker,
    compact_context,
)
from sidecar.ai.context.compaction_prompts import RECENT_USER_MESSAGES_HEADING
from sidecar.ai.context.compaction_window import (
    TARGET_HIGH_RATIO,
    split_for_compaction,
    tail_token_cap,
)
from sidecar.ai.context.token_budget import (
    CharEstimationBackend,
    TokenBudget,
    estimate_messages_tokens,
)

WINDOWS = (32_768, 65_536, 262_144)
_SUMMARY = (
    "<summary>\n"
    "1. **Goal & Constraints** — Finish the parser rewrite.\n"
    "2. **Current State & Decisions** — Step 3 of 5.\n"
    "3. **Files & Code** — src/parser.py\n"
    "4. **Errors & Attempts** — (none)\n"
    "5. **Pending & Next Step** — Run the tests.\n"
    "</summary>"
)


def _budget(window: int) -> TokenBudget:
    return TokenBudget(
        context_window=window,
        max_output_tokens=16_384,
        fitted_output=True,
    )


def _call(call_id: str) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [{"id": call_id, "name": "read_file", "arguments": {"path": f"{call_id}.py"}}],
    }


def _result(call_id: str, size: int) -> dict[str, Any]:
    return {"role": "tool", "tool_call_id": call_id, "name": "read_file", "content": "x" * size}


def _long_turn(window: int, *, system_chars: int = 4_000) -> list[dict[str, Any]]:
    """A system prompt, two earlier rounds and a tool loop that fills past the trigger."""
    rows: list[dict[str, Any]] = [{"role": "system", "content": "s" * system_chars}]
    for index in range(2):
        rows += [
            {"role": "user", "content": f"Earlier request {index}."},
            {"role": "assistant", "content": f"Earlier answer {index}."},
        ]
    rows.append({"role": "user", "content": "Rewrite the parser."})
    size = max(800, window // 40)
    index = 0
    budget = _budget(window)
    while estimate_messages_tokens(rows) <= budget.auto_compact_threshold(0) * 1.05:
        rows += [_call(f"c{index}"), _result(f"c{index}", size * 4)]
        index += 1
    return rows


def _compact(rows: list[dict[str, Any]], window: int, mode: str) -> Any:
    return compact_context(
        rows,
        _budget(window),
        CharEstimationBackend(),
        generate_fn=lambda _messages: _SUMMARY,
        circuit_breaker=CompactionCircuitBreaker(),
        mode=mode,
        task_content="Rewrite the parser.",
    )


@pytest.mark.parametrize("window", WINDOWS)
def test_mid_turn_compaction_lands_at_or_under_sixty_percent(window: int) -> None:
    result = _compact(_long_turn(window), window, "mid_turn")
    threshold = _budget(window).auto_compact_threshold(0)

    assert result.strategy == "full"
    assert result.target_met is True
    assert result.tokens_after <= int(threshold * TARGET_HIGH_RATIO)


@pytest.mark.parametrize("window", WINDOWS)
def test_manual_compaction_tail_starts_on_a_user_row(window: int) -> None:
    rows = _long_turn(window)
    rows.append({"role": "user", "content": "And add tests."})
    result = _compact(rows, window, "manual")

    summary_index = next(
        index for index, row in enumerate(result.messages) if row.get("role") == "system"
        and str(row.get("content", "")).startswith("## Compacted Conversation Summary")
    )
    assert result.messages[summary_index + 1]["role"] == "user"


def test_a_window_too_small_for_its_overhead_says_so() -> None:
    window = 32_768
    rows = _long_turn(window, system_chars=60_000)  # ~15k tokens of fixed system prompt
    result = _compact(rows, window, "mid_turn")

    assert result.strategy == "full"
    assert result.target_met is False


def test_the_tail_cap_follows_the_room_after_fixed_overhead() -> None:
    budget = _budget(32_768)
    threshold = budget.auto_compact_threshold(0)
    roomy = tail_token_cap(budget, threshold=threshold, fixed_tokens=1_000)
    tight = tail_token_cap(budget, threshold=threshold, fixed_tokens=5_000)

    assert roomy - tight == 4_000
    assert tail_token_cap(budget, threshold=threshold, fixed_tokens=threshold) == 0


def test_the_summary_row_appends_the_last_user_messages_verbatim() -> None:
    window = 65_536
    rows = _long_turn(window)
    rows.append({"role": "user", "content": "Keep the API stable."})
    result = _compact(rows, window, "turn_boundary")

    content = str(result.summary_message["content"])
    assert RECENT_USER_MESSAGES_HEADING in content
    assert "> Earlier request 1." in content


def test_turn_boundary_keeps_exactly_the_live_round() -> None:
    rows = [
        {"role": "user", "content": "one"},
        {"role": "assistant", "content": "a"},
        {"role": "user", "content": "two"},
        {"role": "assistant", "content": "b"},
        {"role": "user", "content": "three"},
    ]
    split = split_for_compaction(
        rows,
        _budget(32_768),
        CharEstimationBackend(),
        mode="turn_boundary",
        num_tools=0,
        threshold=20_000,
        fixed_tokens=0,
    )

    assert split.tail == [{"role": "user", "content": "three"}]
    assert len(split.summary_source) == 4


def test_the_verbatim_block_never_quotes_a_row_the_loop_wrote_mid_turn() -> None:
    from sidecar.ai.context.compaction import _words_the_user_wrote

    earlier = {"role": "user", "content": "Earlier request."}
    task = {"role": "user", "content": "Build it."}
    nudge = {"role": "user", "content": "You still have open todos."}
    steer = {"role": "user", "content": "Use the v2 API.", "steer": True}
    rows = [earlier, {"role": "assistant", "content": "ok"}, task, nudge, steer]

    kept = _words_the_user_wrote(rows, task)
    assert earlier in kept and steer in kept
    assert task not in kept and nudge not in kept
    # A turn-boundary source (no task row) is quoted as before.
    assert _words_the_user_wrote(rows, None) == rows


@pytest.mark.parametrize("shared", [False, True])
@pytest.mark.parametrize("error_name", ["stop", "admission"])
def test_a_stop_or_an_admission_refusal_passes_through_the_summary_untouched(
    shared: bool, error_name: str
) -> None:
    # Row 230 audit H5: both were caught as summary failures, counted against the breaker
    # and followed by a microcompaction (or, in the shared form, a second full summary).
    from sidecar.ai.engines.admitted import InferenceAdmissionError
    from sidecar.runtime.chat_models import TerminalChatStateError

    error: Exception = (
        TerminalChatStateError("cancelled", "Stopped by the user.")
        if error_name == "stop"
        else InferenceAdmissionError("busy")
    )
    calls: list[str] = []

    def failing(_messages: Any) -> str:
        calls.append("transcript")
        raise error

    def shared_fn(_messages: Any) -> str:
        calls.append("shared")
        raise error

    breaker = CompactionCircuitBreaker()
    # A forced pass over a short turn: its source fits one unaltered shared-prefix request.
    rows = _long_turn(65_536)[:6] + [_call("c0"), _result("c0", 400), _call("c1"), _result("c1", 400)]
    with pytest.raises(type(error)):
        compact_context(
            rows,
            _budget(65_536),
            CharEstimationBackend(),
            generate_fn=failing,
            shared_generate_fn=shared_fn if shared else None,
            circuit_breaker=breaker,
            mode="mid_turn",
            task_content="Rewrite the parser.",
            force=True,
        )
    assert breaker.failure_count == 0
    assert calls == (["shared"] if shared else ["transcript"])


_VALID_REPLY = "<analysis>a</analysis><summary>**Intent Summary** parser rewrite</summary>"


def test_a_source_over_one_unaltered_request_skips_the_shared_prefix_form() -> None:
    # Row 230 audit G2-1: folding, omitting or dropping live rows breaks tool-call pairing.
    calls: list[str] = []

    def shared_fn(_messages: Any) -> str:
        calls.append("shared")
        raise AssertionError("an oversized source never reaches the shared form")

    def transcript(_messages: Any) -> str:
        calls.append("transcript")
        return _VALID_REPLY

    compact_context(
        _long_turn(32_768), _budget(32_768), CharEstimationBackend(),
        generate_fn=transcript, shared_generate_fn=shared_fn,
        mode="mid_turn", task_content="Rewrite the parser.",
    )
    assert calls and "shared" not in calls


def test_the_shared_prefix_retry_joins_the_instruction_row_and_names_no_transcript() -> None:
    # G2-1: a reminder after the final user row is an invalid role order; G2-2: the request
    # has no <transcript>, so its rule must not point at one.
    from sidecar.ai.context.compaction import _SummaryAttempt
    from sidecar.ai.context.compaction_prompts import build_shared_prefix_compaction_messages

    request = build_shared_prefix_compaction_messages(
        [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}],
        leading_system=[{"role": "system", "content": "live prompt"}],
    )
    assert "<transcript>" not in request[-1]["content"]
    assert "only the messages above this one" in request[-1]["content"]

    sent: list[list[dict[str, Any]]] = []

    def generate(messages: list[dict[str, Any]]) -> str:
        sent.append(messages)
        return "no summary block" if len(sent) == 1 else _VALID_REPLY

    _SummaryAttempt(fold_reminder=True).summarize(generate, request)
    assert len(sent) == 2 and len(sent[1]) == len(request)
    assert [row["role"] for row in sent[1]] == [row["role"] for row in request]
    assert sent[1][-1]["content"].startswith(request[-1]["content"])


def test_a_reservation_for_the_next_request_keeps_a_smaller_tail() -> None:
    # Row 230 audit M6: the tail is sized for the request the next turn sends.
    def kept(reserved: int) -> int:
        rounds = [
            {"role": role, "content": f"{role} {index} " + "w" * 4_000}
            for index in range(24)
            for role in ("user", "assistant")
        ]
        result = compact_context(
            rounds, _budget(32_768), CharEstimationBackend(),
            generate_fn=lambda _messages: _VALID_REPLY,
            mode="manual", force=True, reserved_tokens=reserved,
        )
        return estimate_messages_tokens(result.messages[1:])

    assert kept(8_000) < kept(0)


def test_read_only_files_ledger_survives_compaction_and_excludes_touched_files() -> None:
    from sidecar.ai.context.compaction_micro import (
        READ_FILES_HEADING,
        TOUCHED_FILES_HEADING,
        CompactionPolicy,
        collect_read_files,
        session_files_block,
    )

    def _tc(cid: str, name: str, path: str) -> list[dict[str, Any]]:
        return [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": cid, "name": name, "arguments": {"path": path}}],
            },
            {"role": "tool", "tool_call_id": cid, "content": f"body for {path} " + "x" * 2_000},
        ]

    messages: list[dict[str, Any]] = [
        {"role": "user", "content": "Audit the routing layer without changing code."},
        *_tc("r1", "read_file", "sidecar/ai/routing/a.py"),
        *_tc("r2", "read_file", "sidecar/ai/routing/b.py"),
        *_tc("e1", "edit_file", "sidecar/ai/routing/b.py"),
        *_tc("r3", "read_file", "sidecar/ai/routing/c.py"),
        {"role": "assistant", "content": "Working..."},
        {"role": "user", "content": "Continue."},
    ]
    assert collect_read_files(messages, exclude_paths=frozenset({"sidecar/ai/routing/b.py"})) == [
        "sidecar/ai/routing/a.py",
        "sidecar/ai/routing/c.py",
    ]
    block = session_files_block(messages)
    assert READ_FILES_HEADING in block and TOUCHED_FILES_HEADING in block
    assert block.index(READ_FILES_HEADING) < block.index(TOUCHED_FILES_HEADING)

    # Carry forward across a second compaction without duplicating headings or leaking across sections.
    carried = [{"role": "system", "content": f"## Compacted Conversation Summary\nBody{block}"}]
    carried.extend(_tc("r4", "read_file", "sidecar/ai/routing/d.py"))
    second_block = session_files_block(carried)
    assert second_block.count(READ_FILES_HEADING) == 1
    assert second_block.count(TOUCHED_FILES_HEADING) == 1
    assert "- sidecar/ai/routing/a.py" in second_block
    assert "- sidecar/ai/routing/d.py" in second_block
    assert "- sidecar/ai/routing/b.py" in second_block.rsplit(TOUCHED_FILES_HEADING, 1)[1]
    assert "- sidecar/ai/routing/b.py" not in second_block.split(TOUCHED_FILES_HEADING, 1)[0]

    # Full compaction with CompactionPolicy(touched_files=True) embeds the read-only ledger.
    read_only_msgs = [row for row in messages if row.get("tool_call_id") != "e1" and not (
        row.get("tool_calls") and row["tool_calls"][0]["id"] == "e1"
    )]
    result = compact_context(
        read_only_msgs,
        _budget(32_768),
        CharEstimationBackend(),
        generate_fn=lambda _messages: _VALID_REPLY,
        policy=CompactionPolicy(touched_files=True),
        mode="manual",
        force=True,
    )
    summary_text = str(result.summary_message["content"])
    assert READ_FILES_HEADING in summary_text
    assert "- sidecar/ai/routing/a.py" in summary_text
    assert TOUCHED_FILES_HEADING not in summary_text
