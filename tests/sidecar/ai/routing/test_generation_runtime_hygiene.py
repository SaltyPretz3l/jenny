from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.context.compaction import CompactionCircuitBreaker, compact_context
from sidecar.ai.context.compaction_prompts import CompactionReply
from sidecar.ai.context.token_budget import TokenBudget
from sidecar.ai.routing import generation_runtime
from sidecar.ai.tools.models import GenerationResult


def test_generation_runtime_has_no_archived_structured_prompt_engine_branch() -> None:
    assert not hasattr(generation_runtime, "_STRUCTURED_PROMPT_CACHE_ENGINES")
    assert not hasattr(generation_runtime, "_engine_accepts_structured_prompt_cache")


def test_compaction_runs_with_thinking_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Owner decision 2026-09-22 (gate B5): a thinking summarizer can fix on
    # side details, and at low effort it still returned an unclosed <summary>.
    observed: dict[str, Any] = {}
    kernel = SimpleNamespace(
        _config=SimpleNamespace(
            engine_type="ollama",
            model="local-model",
            feature_flags={},
            reasoning_effort="high",
        )
    )

    def fake_stream(_kernel: object, **kwargs: Any) -> tuple[GenerationResult, set[str]]:
        observed.update(kwargs)
        return GenerationResult(content="summary", finish_reason="stop"), set()

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        return operation(SimpleNamespace(max_tokens=64))

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)

    generate = generation_runtime.build_compaction_generate_fn(
        kernel,
        request_id="req-compaction",
        max_tokens=64,
        prompt_cache_enabled=False,
    )

    assert generate([{"role": "user", "content": "compact"}]) == "summary"
    assert observed["reasoning_effort"] == "none"


def test_codex_cli_compaction_keeps_the_lowest_effort_its_models_accept(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Codex CLI forwards the effort verbatim, and the OpenAI models it runs
    # (gpt-6-astra, gpt-5.x) list no "none" effort.
    observed: dict[str, Any] = {}
    kernel = SimpleNamespace(
        _config=SimpleNamespace(
            engine_type="codex-cli",
            model="codex-cli/default",
            feature_flags={},
            reasoning_effort="high",
        )
    )

    def fake_stream(_kernel: object, **kwargs: Any) -> tuple[GenerationResult, set[str]]:
        observed.update(kwargs)
        return GenerationResult(content="summary", finish_reason="stop"), set()

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        return operation(SimpleNamespace(max_tokens=64))

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)

    generate = generation_runtime.build_compaction_generate_fn(
        kernel, request_id="req-compaction", max_tokens=64, prompt_cache_enabled=False
    )

    assert generate([{"role": "user", "content": "compact"}]) == "summary"
    assert observed["reasoning_effort"] == "low"


def test_a_stalled_summary_call_is_a_timeout_and_is_not_asked_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 2026-11-08 row 66 sitting: at 223k tokens the stream watchdog ended the
    # summary call with its synthetic "timed out" text. Compaction read that as
    # a sectionless reply and re-asked, a second full 5-minute prefill.
    kernel = SimpleNamespace(
        _config=SimpleNamespace(
            engine_type="vllm", model="local-model", feature_flags={}, reasoning_effort="high"
        )
    )
    calls: list[int] = []

    def fake_stream(_kernel: object, **_kwargs: Any) -> tuple[GenerationResult, set[str]]:
        calls.append(1)
        stalled = "Generation timed out before the model produced any output."
        return GenerationResult(content=stalled, finish_reason="timeout"), set()

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        return operation(SimpleNamespace(max_tokens=64))

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)
    generate = generation_runtime.build_compaction_generate_fn(
        kernel, request_id="req-compaction", max_tokens=64, prompt_cache_enabled=False
    )
    messages: list[dict[str, Any]] = [{"role": "user", "content": "Do something."}]
    for index in range(10):
        messages.append({"role": "assistant", "content": f"Step {index}. " + "x" * 800})
        messages.append({"role": "user", "content": f"Next {index}."})

    result = compact_context(
        messages,
        TokenBudget(context_window=2_000, max_output_tokens=200, reserved_for_summary=200),
        generate_fn=generate,
        circuit_breaker=CompactionCircuitBreaker(max_failures=3),
    )

    assert calls == [1]
    assert result.summary_failure_code == "summary_timeout"


def test_compaction_failure_does_not_leave_its_purpose_for_the_next_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Land review 2026-09-20: the purpose tag is consumed by the engine's
    # provider-request hook; a compaction that dies before that hook left
    # ``compaction_summary`` behind, and the turn's real answer was then
    # recorded as internal (zero visible output).
    engine = object()
    kernel = SimpleNamespace(
        _engine=engine,
        _config=SimpleNamespace(
            engine_type="ollama", model="local-model", feature_flags={}, reasoning_effort="high"
        ),
    )
    events: list[str] = []

    def fake_stream(_kernel: object, **_kwargs: Any) -> tuple[GenerationResult, set[str]]:
        raise RuntimeError("engine not ready")

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        return operation(SimpleNamespace(max_tokens=64))

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)
    monkeypatch.setattr(
        generation_runtime,
        "set_next_provider_call_purpose",
        lambda target, purpose: events.append(f"set:{purpose}:{target is engine}"),
    )
    monkeypatch.setattr(
        generation_runtime,
        "consume_provider_call_purpose",
        lambda target: events.append(f"consume:{target is engine}"),
    )

    generate = generation_runtime.build_compaction_generate_fn(
        kernel, request_id="req-compaction", max_tokens=64, prompt_cache_enabled=False
    )
    with pytest.raises(RuntimeError, match="not ready"):
        generate([{"role": "user", "content": "compact"}])

    assert events == ["set:compaction_summary:True", "consume:True"]


@pytest.mark.parametrize("enabled", [None, True, False], ids=["default", "on", "off"])
@pytest.mark.parametrize("finish_reason", ["length", "stop", None])
def test_compaction_generator_preserves_finish_reason_only_when_enabled(
    monkeypatch: pytest.MonkeyPatch, enabled: bool | None, finish_reason: str | None,
) -> None:
    flags = {} if enabled is None else {"compaction_reject_truncated_summary": enabled}
    kernel = SimpleNamespace(_config=SimpleNamespace(
        engine_type="ollama", model="local-model", feature_flags=flags,
    ))

    def fake_stream(_kernel: object, **_kwargs: Any) -> tuple[GenerationResult, set[str]]:
        return GenerationResult(content="summary", finish_reason=finish_reason), set()

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        return operation(SimpleNamespace(max_tokens=64))

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)
    generate = generation_runtime.build_compaction_generate_fn(
        kernel, request_id="req-compaction", max_tokens=64, prompt_cache_enabled=False,
    )
    reply = generate([{"role": "user", "content": "compact"}])
    assert reply == "summary"
    if enabled is False:
        assert type(reply) is str
    else:
        assert isinstance(reply, CompactionReply)
        assert reply.finish_reason == finish_reason



def _shared_kernel(*, opted_in: bool, calls: list[dict[str, Any]]) -> Any:
    def engine_messages(messages: list[Any], *, primary_system_text: str) -> list[Any]:
        calls.append({"converted": list(messages), "primary": primary_system_text})
        return [{"engine": True, **row} for row in messages]

    return SimpleNamespace(
        _config=SimpleNamespace(
            engine_type="openai", model="m", feature_flags={}, reasoning_effort=None
        ),
        _engine=SimpleNamespace(shared_prefix_summary=opted_in),
        _engine_messages=engine_messages,
    )


@pytest.mark.parametrize("opted_in", [False, True])
def test_the_shared_prefix_form_exists_only_for_an_engine_that_opted_in(
    monkeypatch: pytest.MonkeyPatch, opted_in: bool
) -> None:
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", lambda **_k: None)
    generate = generation_runtime.build_compaction_generate_fn(
        _shared_kernel(opted_in=opted_in, calls=[]),
        request_id="req",
        max_tokens=64,
        prompt_cache_enabled=True,
        shared_prompt=("live system", [{"name": "read_file"}]),
    )

    assert callable(getattr(generate, "shared_prefix", None)) is opted_in


def test_no_shared_prompt_means_no_shared_prefix_form(monkeypatch: pytest.MonkeyPatch) -> None:
    generate = generation_runtime.build_compaction_generate_fn(
        _shared_kernel(opted_in=True, calls=[]),
        request_id="req",
        max_tokens=64,
        prompt_cache_enabled=True,
    )

    assert getattr(generate, "shared_prefix", None) is None


def test_the_shared_prefix_call_sends_the_live_system_prompt_and_tools(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observed: dict[str, Any] = {}
    calls: list[dict[str, Any]] = []
    tools = [{"name": "read_file"}]

    def fake_stream(_kernel: object, **kwargs: Any) -> tuple[GenerationResult, set[str]]:
        observed.update(kwargs)
        return GenerationResult(content="summary", finish_reason="stop"), set()

    def fake_execute(*, operation: Any, **_kwargs: Any) -> GenerationResult:
        return operation(SimpleNamespace(max_tokens=64))

    monkeypatch.setattr(generation_runtime, "stream_generate_with_tools", fake_stream)
    monkeypatch.setattr(generation_runtime, "execute_with_provider_retry", fake_execute)
    generate = generation_runtime.build_compaction_generate_fn(
        _shared_kernel(opted_in=True, calls=calls),
        request_id="req",
        max_tokens=64,
        prompt_cache_enabled=True,
        shared_prompt=("live system", tools),
    )
    rows = [{"role": "user", "content": "summarise"}]

    assert generate.shared_prefix(rows) == "summary"
    assert observed["system_prompt"] == "live system"
    assert observed["tool_schemas"] == tools
    assert observed["prompt_messages"] == [{"engine": True, **rows[0]}]
    assert calls == [{"converted": rows, "primary": "live system"}]

    observed.clear()
    assert generate(rows) == "summary"
    assert (observed["system_prompt"], observed["tool_schemas"]) == ("", [])
    assert observed["prompt_messages"] == rows
