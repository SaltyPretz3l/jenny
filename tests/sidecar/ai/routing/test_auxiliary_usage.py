"""Row 166: helper calls and summary requests are reported, once each, beside the parent's usage."""

from __future__ import annotations

import logging
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import parse_runtime_config
from sidecar.ai.engines.api_provider_anthropic import ApiProviderAnthropicEngine
from sidecar.ai.engines.base import collect_generate_usage, report_generate_usage
from sidecar.ai.engines.chatgpt_subscription import ChatGPTSubscriptionEngine
from sidecar.ai.engines.ollama import OllamaEngine
from sidecar.ai.engines.vllm_engine import VLLMEngine
from sidecar.ai.routing import generation_runtime
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, counted_generate
from sidecar.ai.routing.delegate import execute_delegate_tool
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import ChatDecision, ToolExecutionOutcome
from sidecar.ai.tools.models import GenerationResult, GenerationUsage
from sidecar.protocol import ALLOWED_NOTIFICATION_METHODS, API_VERSION, AUXILIARY_USAGE_METHOD
from sidecar.runtime.chat_models import ChatRequestContext, TerminalChatStateError
from sidecar.runtime.chat_serialization import _serialize_loop_event, _serialize_turn_event
from sidecar.runtime.request_dispatch_commit import process_commit_method
from sidecar.runtime.request_dispatch_prompt_enhance import process_prompt_enhance_method
from sidecar.runtime.request_dispatch_suggestions import process_suggestions_method
from sidecar.runtime.subagent_slots import SubAgentSlotAllocator

HAIKU = "api-provider/anth/claude-haiku-5-5"


def _usage(tokens: int, **extra: Any) -> GenerationUsage:
    return GenerationUsage(
        input_tokens=tokens, output_tokens=10, total_tokens=tokens + 10,
        provider="api-provider", model=HAIKU, **extra,
    )


def _parent(frames: list[Any]) -> LoopRuntime:
    context = ChatRequestContext(
        request_id="parent", trace_id="trace", session_id="session", mode="assist",
        approvals_pre_granted=False,
    )
    return LoopRuntime(
        emit=frames.append, request_id="parent", session_id="session", request_context=context,
        sub_agent_slot_allocator=SubAgentSlotAllocator(
            max_active_sub_agents=3, max_sub_agents_per_parent=3
        ),
    )


def _wire(frames: list[Any]) -> list[dict[str, Any]]:
    messages = [
        _serialize_loop_event(frame, "parent", trace_id=None, session_id="session")
        for frame in frames
    ]
    return [m["params"] for m in messages if m and m["method"] == AUXILIARY_USAGE_METHOD]


def _delegate(runtime: LoopRuntime, decide: Any, tasks: list[str]) -> Any:
    router = SimpleNamespace(
        _config=parse_runtime_config({"engine_type": "mock"}), build_chat_decision=decide
    )
    return execute_delegate_tool(
        router=router, arguments={"tasks": tasks}, runtime=runtime,
        outcome_type=ToolExecutionOutcome, call_id="call",
    )


def _latest(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {row["auxiliary_id"]: row for row in rows}


def test_helper_calls_are_reported_cumulatively_under_the_model_that_served_them() -> None:
    frames: list[Any] = []

    def decide(**kwargs: Any) -> ChatDecision:
        child = kwargs["runtime"]
        first = _usage(100, raw_usage={"cache_read_input_tokens": 40, "secret": "never"})
        second = _usage(300, raw_usage={"cache_read_input_tokens": 60})
        child.report_generation_usage(first, first)
        child.report_generation_usage(second, second)
        return ChatDecision(None, "Done", None, (), usage=second)

    _delegate(_parent(frames), decide, ["One"])
    rows = _wire(frames)
    assert [row["calls"] for row in rows] == [1, 2]
    assert len(_latest(rows)) == 1, "one growing record, so a repeat is harmless"
    last = rows[-1]
    assert last["kind"] == "helper"
    assert (last["provider"], last["model"]) == ("api-provider", HAIKU)
    assert (last["input_tokens"], last["output_tokens"], last["total_tokens"]) == (400, 20, 420)
    assert last["cache_read_input_tokens"] == 100
    assert last["unreported_calls"] == 0
    assert last["session_id"] == "session"
    assert "raw_usage" not in last and "secret" not in str(last)


@pytest.mark.parametrize(
    "ending",
    [OSError("provider broke"), TerminalChatStateError(status="cancelled", message="stopped")],
)
def test_a_failed_or_stopped_helper_keeps_the_calls_it_finished(ending: Exception) -> None:
    frames: list[Any] = []

    def decide(**kwargs: Any) -> ChatDecision:
        kwargs["runtime"].report_generation_usage(_usage(100), _usage(100))
        raise ending

    _delegate(_parent(frames), decide, ["One"])
    (row,) = _wire(frames)
    assert (row["calls"], row["total_tokens"]) == (1, 110)


def test_a_helper_call_with_no_usage_is_reported_as_unreported_on_the_configured_route() -> None:
    frames: list[Any] = []
    config = SimpleNamespace(engine_type="chatgpt", model="gpt-6.1-sol")

    def decide(**kwargs: Any) -> ChatDecision:
        kwargs["runtime"].report_generation_usage(None, None, config=config)
        return ChatDecision(None, "Done", None, ())

    _delegate(_parent(frames), decide, ["One"])
    (row,) = _wire(frames)
    assert (row["calls"], row["unreported_calls"], row["total_tokens"]) == (1, 1, 0)
    assert (row["provider"], row["model"]) == ("chatgpt", "gpt-6.1-sol")


def test_the_parents_own_calls_are_never_reported_as_auxiliary() -> None:
    frames: list[Any] = []
    _parent(frames).report_generation_usage(_usage(100), _usage(100))
    assert _wire(frames) == []


def test_a_helper_chats_own_calls_stay_in_its_own_turn(monkeypatch: pytest.MonkeyPatch) -> None:
    """A helper with a chat of its own reports its calls on its own chat.done: a record too would count twice."""
    frames: list[Any] = []
    runtime = _parent(frames)
    runtime.request_context = replace(
        runtime.request_context, agent_depth=1, runtime_helper=SimpleNamespace(write=None, specialist=None)
    )
    runtime.report_generation_usage(_usage(100), _usage(100))
    assert _wire(frames) == []
    _summarizer(monkeypatch, runtime, _usage(500))([{"role": "user", "content": "compact"}])
    (row,) = _wire(frames)
    assert (row["kind"], row["total_tokens"]) == ("summary", 510)


def _summarizer(
    monkeypatch: pytest.MonkeyPatch, runtime: LoopRuntime | None, usage: Any,
    failures: list[Exception] | None = None,
) -> Any:
    pending = list(failures or [])

    def fake_stream(_kernel: Any, **_kwargs: Any) -> tuple[GenerationResult, set[str]]:
        if pending:
            raise pending.pop(0)
        return GenerationResult(content="summary", finish_reason="stop", usage=usage), set()

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        while True:  # the provider retry policy, without its waits
            try:
                return operation(SimpleNamespace(max_tokens=64))
            except ConnectionError:
                continue

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)
    kernel = SimpleNamespace(
        _config=SimpleNamespace(engine_type="api-provider", model=HAIKU, feature_flags={})
    )
    return generation_runtime.build_compaction_generate_fn(
        kernel, request_id="parent", max_tokens=64, prompt_cache_enabled=False, runtime=runtime
    )


def test_a_summary_request_is_reported_once_even_after_a_provider_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frames: list[Any] = []
    generate = _summarizer(
        monkeypatch, _parent(frames), _usage(113_000), [ConnectionError("reset")]
    )
    generate([{"role": "user", "content": "compact"}])
    (row,) = _wire(frames)
    assert (row["kind"], row["calls"], row["input_tokens"]) == ("summary", 1, 113_000)
    assert row["model"] == HAIKU


def test_helpers_and_summaries_keep_separate_records(monkeypatch: pytest.MonkeyPatch) -> None:
    frames: list[Any] = []
    parent = _parent(frames)
    _summarizer(monkeypatch, parent, _usage(50))([{"role": "user", "content": "x"}])

    def decide(**kwargs: Any) -> ChatDecision:
        child = kwargs["runtime"]
        # A helper's own summary is helper work.
        _summarizer(monkeypatch, child, _usage(7))([{"role": "user", "content": "x"}])
        return ChatDecision(None, "Done", None, ())

    _delegate(parent, decide, ["One"])
    totals = {row["kind"]: row["input_tokens"] for row in _latest(_wire(frames)).values()}
    assert totals == {"summary": 50, "helper": 7}


def test_the_event_is_an_allowed_notification_and_never_a_turn_event() -> None:
    frames: list[Any] = []
    runtime = _parent(frames)
    runtime.auxiliary_usage().note("summary", _usage(5))
    assert AUXILIARY_USAGE_METHOD in ALLOWED_NOTIFICATION_METHODS
    assert (
        _serialize_turn_event(frames[0], "parent", trace_id=None, session_id="session", seq=1)
        is None
    )


def test_a_dead_writer_does_not_break_the_call(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(_event: Any) -> None:
        raise BrokenPipeError

    runtime = LoopRuntime(emit=broken, request_id="parent")
    generate = _summarizer(monkeypatch, runtime, _usage(5))
    assert generate([{"role": "user", "content": "x"}]) == "summary"


def test_two_ledgers_for_one_request_id_never_share_a_record() -> None:
    # A resumed turn may reuse its request id: its records must add up, not overwrite.
    first, second = LoopRuntime(request_id="r"), LoopRuntime(request_id="r")
    first.auxiliary_usage().note("helper", _usage(5))
    second.auxiliary_usage().note("helper", _usage(5))
    ids = {row["auxiliary_id"] for r in (first, second) for row in r.auxiliary_usage().rows()}
    assert len(ids) == 2


# -- assist: suggestions, prompt improvement and commit messages --------------


class _CountingEngine:
    """generate() as a cloud engine answers it: text back, usage reported on the side."""

    def __init__(self, reply: Any, usage: GenerationUsage | None = None) -> None:
        self.reply, self.usage = reply, usage

    def generate(self, **_request: Any) -> str:
        report_generate_usage(self.usage)
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


def _dispatch(process: Any, method: str, engine: Any, **params: Any) -> dict[str, Any]:
    config = SimpleNamespace(engine_type="api-provider", model=HAIKU, feature_flags={})
    container = SimpleNamespace(stack=SimpleNamespace(engine=engine, config=config))
    outcome = process(
        method, 1, {"accept_version": API_VERSION, **params}, True, container,
        logging.getLogger("test"),
    )
    return outcome.response["result"]


ASSIST_METHODS = [
    (process_commit_method, "commit.generate_message", {"diff": "diff --git a/x b/x"}, "message"),
    (process_prompt_enhance_method, "prompt.enhance", {"draft": "fix it"}, "text"),
    (process_suggestions_method, "suggestions.generate", {}, "suggestions"),
]


@pytest.mark.parametrize(("process", "method", "params", "key"), ASSIST_METHODS)
@pytest.mark.parametrize("reply", ['["First starter", "Second starter"]', ""])
def test_each_one_shot_call_reports_what_it_paid_for(
    process: Any, method: str, params: dict[str, Any], key: str, reply: str
) -> None:
    result = _dispatch(process, method, _CountingEngine(reply, _usage(30)), **params)
    assert key in result  # also an unusable reply was paid for
    [row] = result["auxiliary_usage"]
    assert (row["kind"], row["calls"], row["unreported_calls"], row["input_tokens"]) == (
        "assist", 1, 0, 30,
    )


@pytest.mark.parametrize(("process", "method", "params", "key"), ASSIST_METHODS)
def test_a_silent_provider_counts_one_unreported_call(
    process: Any, method: str, params: dict[str, Any], key: str
) -> None:
    result = _dispatch(process, method, _CountingEngine("feat: x"), **params)
    [row] = result["auxiliary_usage"]
    assert (row["calls"], row["unreported_calls"], row["model"]) == (1, 1, HAIKU)


@pytest.mark.parametrize(("process", "method", "params", "key"), ASSIST_METHODS)
def test_a_failed_call_counts_only_what_the_provider_reported(
    process: Any, method: str, params: dict[str, Any], key: str
) -> None:
    broken = RuntimeError("boom")
    paid = _dispatch(process, method, _CountingEngine(broken, _usage(30)), **params)
    assert paid["auxiliary_usage"][0]["input_tokens"] == 30
    unpaid = _dispatch(process, method, _CountingEngine(broken), **params)
    assert "auxiliary_usage" not in unpaid


def test_repeated_calls_in_one_request_share_a_record() -> None:
    ledger = AuxiliaryUsageLedger()
    engine = _CountingEngine("ok", _usage(5))
    for _ in range(2):
        assert counted_generate(ledger, engine, None, prompt="x") == "ok"
    [row] = ledger.rows()
    assert (row["calls"], row["input_tokens"]) == (2, 10)


def test_the_cloud_and_local_engines_report_the_usage_of_generate() -> None:
    reply = GenerationResult(content="hi", finish_reason="stop", usage=_usage(9))

    def stream(**_request: Any) -> Any:
        yield "hi"
        return reply

    anthropic = ApiProviderAnthropicEngine.__new__(ApiProviderAnthropicEngine)
    chat = VLLMEngine.__new__(VLLMEngine)
    anthropic.generate_with_tools = chat.generate_with_tools = lambda **_request: reply
    subscription = ChatGPTSubscriptionEngine.__new__(ChatGPTSubscriptionEngine)
    subscription.stream_with_tools = stream
    for engine in (anthropic, chat, subscription):
        with collect_generate_usage() as reports:
            assert engine.generate(prompt="x") == "hi"
        assert reports == [reply.usage]
    ollama = OllamaEngine(host="http://127.0.0.1:1")
    ollama.model_name = "llama3"
    ollama._assert_ready = lambda: None
    ollama._post = lambda *_args, **_kwargs: {
        "message": {"content": "hi"}, "done": True, "prompt_eval_count": 7, "eval_count": 2,
    }
    with collect_generate_usage() as reports:
        assert ollama.generate(prompt="x") == "hi"
    assert [(usage.input_tokens, usage.output_tokens) for usage in reports] == [(7, 2)]
