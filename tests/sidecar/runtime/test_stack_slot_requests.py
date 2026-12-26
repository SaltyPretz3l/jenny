# new-test-file: a request naming its stack slot (row 212) is a new surface.
"""Two models answer at once, and one chat's text never reaches the other chat's model."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import sidecar.ai.container as container_mod
import sidecar.runtime.request_dispatch_compact as compact_mod
import sidecar.runtime.request_dispatch_handoff as handoff_mod
from sidecar.ai.container import BrainContainer
from sidecar.ai.engines.factory import EngineSelection
from sidecar.ai.engines.mock import MockEngine
from sidecar.ai.tools.models import GenerationResult
from sidecar.ai.tools.tool_call_healing import default_tool_call_healing_enabled
from sidecar.protocol import (
    API_VERSION,
    CHAT_CANCEL_METHOD,
    CHAT_COMPACT_METHOD,
    CHAT_SEND_METHOD,
    HANDOFF_GENERATE_NOTE_METHOD,
    INITIALIZE_METHOD,
    MODELS_UNLOAD_METHOD,
    SESSION_GENERATE_TITLE_METHOD,
)
from sidecar.runtime.request_dispatch import process_chat_send_request, process_message
from sidecar.runtime.server_auxiliary_workers import create_process_message_runner
from sidecar.runtime.server_chat_workers import make_chat_send_worker
from sidecar.runtime.stack_slot_requests import refuse_unusable_slot


class _Engine(MockEngine):
    """Answers with its own name and keeps every text it was given."""

    meet: threading.Barrier | None = None

    def __init__(self, name: str) -> None:
        super().__init__()
        self.name = name
        self.seen: list[str] = []
        self.unloads = 0

    def generate(self, prompt: str, *args: Any, **kwargs: Any) -> str:
        self.seen.append(f"{prompt} {kwargs.get('messages')}")
        return f"Title from {self.name}"

    def generate_with_tools(self, *args: Any, **kwargs: Any) -> GenerationResult:
        self.seen.append(f"{args} {kwargs.get('prompt')} {kwargs.get('messages')}")
        if self.meet is not None:
            self.meet.wait(timeout=10)  # both turns must be inside their engine at once
        return GenerationResult(content=f"reply from {self.name}", finish_reason="stop")

    def unload_model(self, *_args: Any, **_kwargs: Any) -> None:
        self.unloads += 1


@pytest.fixture
def runtime(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    engines: dict[str, _Engine] = {}

    def create_engine(config: Any, **_kwargs: Any) -> EngineSelection:
        engine = engines[config.model] = _Engine(config.model)
        return EngineSelection(engine=engine, engine_type="mock", model=config.model)

    monkeypatch.setattr(container_mod, "create_engine", create_engine)
    monkeypatch.setattr(container_mod, "_default_mcp_servers", lambda *_a, **_k: ())
    container = BrainContainer()
    sent: list[dict[str, Any]] = []
    logger = logging.getLogger("test.stack_slots")

    def no_input() -> dict[str, Any]:
        raise EOFError

    run = create_process_message_runner(
        brain_container=lambda: container, request_runner=lambda: process_message,
        logger=logger, write_message=sent.append, read_message=no_input,
    )

    def call(method: str, **params: Any) -> dict[str, Any]:
        params["accept_version"] = API_VERSION
        response = run({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, True).response
        assert response is not None
        return response

    def load(model: str, **extra: Any) -> dict[str, Any]:
        config = {
            "engine_type": "mock", "model": model, "memory_db_path": str(tmp_path / "memory.db"),
            "background_runtime_root": str(tmp_path / "background"), **extra.pop("config", {}),
        }
        return call(INITIALIZE_METHOD, config=config, **extra)

    def chat(text: str, **params: Any) -> threading.Thread:
        request_id = f"req-{text}"
        message = {"jsonrpc": "2.0", "id": request_id, "method": CHAT_SEND_METHOD, "params": {
            "accept_version": API_VERSION, "request_id": request_id, "session_id": f"s-{text}", "mode": "chat",
            "messages": [{"role": "user", "content": text}], **params,
        }}
        transport = SimpleNamespace(
            send_control=sent.append, send_data=sent.append, approval_reader_factory=None,
            send_terminal_result=lambda notes, response, **_k: sent.append(response),
            unregister_turn=lambda *_a, **_k: None,
        )

        def runner(frame: dict[str, Any], **_options: Any) -> Any:
            return process_chat_send_request(
                message_id=frame["id"], params=frame["params"], initialized=True,
                interactive_approval=False, brain_container=container, logger=logger,
                write_message=sent.append, read_message=no_input, stream_notifications=False,
            )

        thread = threading.Thread(target=make_chat_send_worker(
            message=message, transport=transport, cancel_handle=SimpleNamespace(),
            request_id=request_id, chat_send_runner=runner, logger=logger,
        ))
        thread.start()
        return thread

    yield SimpleNamespace(
        container=container, engines=engines, call=call, load=load, chat=chat, sent=sent, run=run
    )
    container.close()


def test_two_chats_answer_at_once_each_from_its_own_model(runtime: SimpleNamespace) -> None:
    assert "result" in runtime.load("local")
    assert "result" in runtime.load("cloud", stack_slot="second")
    barrier = threading.Barrier(2)
    for engine in runtime.engines.values():
        engine.meet = barrier
    threads = [runtime.chat("private-words"), runtime.chat("other-words", stack_slot="second")]
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive()

    answers = {row["id"]: str(row) for row in runtime.sent if row and row.get("id")}
    assert "reply from local" in answers["req-private-words"]
    assert "reply from cloud" in answers["req-other-words"]
    assert "private-words" not in str(runtime.engines["cloud"].seen)
    assert "other-words" not in str(runtime.engines["local"].seen)


def test_a_chat_name_is_asked_of_the_slot_that_was_named_and_refused_when_it_is_empty(
    runtime: SimpleNamespace,
) -> None:
    runtime.load("local")
    ask = {"user_message": "secret plan", "assistant_message": "ok", "request_id": "r"}
    refused = runtime.call(SESSION_GENERATE_TITLE_METHOD, stack_slot="second", **ask)
    assert refused["error"]["data"]["reason"] == "stack_slot_not_ready"
    assert runtime.engines["local"].seen == [], "an empty slot never falls back"

    runtime.load("cloud", stack_slot="second")
    runtime.call(SESSION_GENERATE_TITLE_METHOD, stack_slot="second", **ask)
    assert "secret plan" in str(runtime.engines["cloud"].seen)
    assert runtime.engines["local"].seen == []


def test_loading_and_releasing_the_second_slot_leaves_the_first_and_the_process_alone(
    runtime: SimpleNamespace,
) -> None:
    runtime.load("local", client_capabilities={})
    container = runtime.container
    before = (container.stack, container.chat_workspace_session_messages,
              container.desktop_execution_policy_enforced, default_tool_call_healing_enabled())
    healing = {"feature_flags": {"tool_call_healing": not before[3]}}
    loaded = runtime.load("cloud", stack_slot="second", config=healing)["result"]
    assert loaded["stack_slot"] == "second"
    assert loaded["local_runtime"]
    assert "telemetry" not in loaded and "tools_status" not in loaded

    released = runtime.call(MODELS_UNLOAD_METHOD, stack_slot="second")["result"]
    assert released["unloaded_model"] == "cloud"
    assert (runtime.engines["cloud"].unloads, runtime.engines["local"].unloads) == (1, 0)
    assert runtime.call(MODELS_UNLOAD_METHOD, stack_slot="second")["result"]["unloaded_model"] == ""
    assert before == (
        container.stack, container.chat_workspace_session_messages,
        container.desktop_execution_policy_enforced, default_tool_call_healing_enabled(),
    )


def test_a_second_slot_cannot_loosen_the_policy_and_an_unknown_slot_is_refused(
    runtime: SimpleNamespace,
) -> None:
    runtime.load("local", config={"desktop_execution_policy_version": 1})
    refused = runtime.load("cloud", stack_slot="second")
    assert refused["error"]["data"]["reason"] == "stack_slot_policy_mismatch"
    assert "cloud" not in runtime.engines
    assert runtime.container.desktop_execution_policy_enforced is True
    assert runtime.load("other", stack_slot="third")["error"]["data"]["reason"] == "stack_slot_unknown"


def test_the_loop_answers_an_unusable_slot_before_any_work_starts(runtime: SimpleNamespace) -> None:
    runtime.load("local")
    transport = SimpleNamespace(send_control=runtime.sent.append)

    def refused(slot: Any, method: str = CHAT_SEND_METHOD) -> bool:
        params = {} if slot is None else {"stack_slot": slot}
        return refuse_unusable_slot(
            {"id": 7, "method": method, "params": params}, runtime.container, transport)

    assert not refused(None) and not refused("primary")
    assert not refused("second", MODELS_UNLOAD_METHOD)
    assert not refused("second", CHAT_CANCEL_METHOD), "a turn can outlive its slot"
    for slot, reason in (("second", "stack_slot_not_ready"), ("x", "stack_slot_unknown"),
                         (5, "stack_slot_unknown")):
        assert refused(slot)
        assert runtime.sent[-1]["error"]["data"]["reason"] == reason


def test_a_chat_whose_slot_empties_after_it_was_admitted_still_says_why(
    runtime: SimpleNamespace,
) -> None:
    runtime.load("local")
    runtime.chat("private words", stack_slot="second").join(5.0)
    assert runtime.sent[-1]["error"]["data"]["reason"] == "stack_slot_not_ready"


def _history_frame(method: str, slot: str) -> dict[str, Any]:
    messages = [
        {"role": role, "content": f"private-words {index} " + "detail " * 300}
        for index in range(12) for role in ("user", "assistant")
    ]
    return {"jsonrpc": "2.0", "id": 9, "method": method, "params": {
        "accept_version": API_VERSION, "request_id": "aux-1", "session_id": "s-private",
        "stack_slot": slot, "messages": messages,
    }}


@pytest.mark.parametrize("slot", ["second", "primary"])
@pytest.mark.parametrize("request_kind", [
    (CHAT_COMPACT_METHOD, compact_mod, "_compactable_messages"),
    (HANDOFF_GENERATE_NOTE_METHOD, handoff_mod, "_history_messages"),
], ids=["compact", "handoff"])
def test_a_model_replaced_during_a_history_request_never_sees_that_history(
    runtime: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, request_kind: tuple, slot: str,
) -> None:
    method, module, reader = request_kind
    runtime.load("local")
    runtime.load("provider-a", stack_slot=slot)
    read = getattr(module, reader)

    def replace_while_reading(params: dict[str, Any]) -> Any:
        loader = threading.Thread(
            target=runtime.load, args=("provider-b",), kwargs={"stack_slot": slot})
        loader.start()
        loader.join(timeout=20)
        assert "provider-b" in runtime.engines
        assert runtime.engines["provider-a"].unloads == 0, "the model in use stays until the request ends"
        return read(params)

    monkeypatch.setattr(module, reader, replace_while_reading)
    runtime.run(_history_frame(method, slot), True)
    assert "private-words" in str(runtime.engines["provider-a"].seen)
    assert runtime.engines["provider-b"].seen == []
    assert runtime.engines["provider-a"].unloads == 1


@pytest.mark.parametrize("slot", ["second", "primary"])
@pytest.mark.parametrize("method", [CHAT_COMPACT_METHOD, HANDOFF_GENERATE_NOTE_METHOD])
def test_a_history_request_whose_model_was_replaced_before_it_started_is_refused(
    runtime: SimpleNamespace, method: str, slot: str,
) -> None:
    runtime.load("local")
    runtime.load("provider-a", stack_slot=slot)
    frame = _history_frame(method, slot)
    transport = SimpleNamespace(send_control=runtime.sent.append)
    assert not refuse_unusable_slot(frame, runtime.container, transport)
    runtime.load("provider-b", stack_slot=slot)
    response = runtime.run(frame, True).response
    assert response["error"]["data"]["reason"] == "stack_slot_replaced"
    assert all(engine.seen == [] for engine in runtime.engines.values())
