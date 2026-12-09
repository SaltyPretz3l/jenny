# new-test-file: covers the new ollama_warmup module (synchronous abortable load warmup); the existing ollama test files are far over the line cap.
from __future__ import annotations

import threading
import time
from typing import Any
from urllib.error import HTTPError

import pytest

from sidecar.ai.engines import ollama_warmup
from sidecar.ai.engines.load_cancel import bind_load_cancel_handle
from sidecar.ai.engines.ollama import OllamaEngine
from sidecar.ai.engines.ollama_abortable_post import post_abort_scope
from sidecar.ai.engines.ollama_residency import (
    canonical_ollama_tag,
    claim_residency,
    residency_held,
    residency_registry,
)
from sidecar.ai.engines.ollama_warmup import WarmupAbortedError
from sidecar.runtime.ollama_support import EngineConnectionError


def _engine(monkeypatch: pytest.MonkeyPatch, post: Any) -> OllamaEngine:
    engine = OllamaEngine(host="http://localhost:11434")
    monkeypatch.setattr(engine, "_probe_catalog", lambda _name: ("present", None))
    monkeypatch.setattr(engine, "get_model_info", lambda _name: {})
    monkeypatch.setattr(engine, "_post", post)
    return engine


def test_model_ready_is_reported_only_after_the_warmup_returns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    in_post = threading.Event()
    release = threading.Event()

    def post(endpoint: str, data: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        in_post.set()
        assert release.wait(5)
        return {"done": True}

    engine = _engine(monkeypatch, post)
    progress: list[dict[str, Any]] = []
    returned = threading.Event()

    def run() -> None:
        engine.load_model("gemma4:latest", progress_callback=progress.append)
        returned.set()

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    assert in_post.wait(5)
    time.sleep(0.1)
    assert not returned.is_set(), "load_model returned while the warmup POST was still blocked"
    assert "model_ready" not in [item["state"] for item in progress]
    release.set()
    thread.join(5)
    assert returned.is_set()
    states = [item["state"] for item in progress]
    assert states[-1] == "model_ready"
    assert states.count("model_ready") == 1
    assert "Loading model into memory" in [item["status"] for item in progress]


class _Cancelled(Exception):
    pass


class _CancelHandle:
    """Minimal cancel handle: the surface the engine's abortable POST reads."""

    def __init__(self) -> None:
        self.cancelled = False
        self._callbacks: list[Any] = []

    def register_cancel_callback(self, callback: Any) -> Any:
        self._callbacks.append(callback)
        return lambda: None

    def cancel(self) -> None:
        self.cancelled = True
        for callback in list(self._callbacks):
            callback("test")

    def raise_if_cancelled(self) -> None:
        if self.cancelled:
            raise _Cancelled()


class _Post:
    """Stub ``_post``: warmups block until aborted or released, evictions are recorded."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.in_warmup = threading.Event()
        self.release = threading.Event()
        self.block_models: set[str] | None = None  # None: block every warmup

    def __call__(
        self, endpoint: str, data: dict[str, Any], timeout: float | None = None
    ) -> dict[str, Any]:
        self.calls.append(dict(data))
        if data.get("keep_alive") == 0:
            return {"done": True}
        if self.block_models is not None and data["model"] not in self.block_models:
            return {"done": True}
        self.in_warmup.set()
        request = getattr(post_abort_scope, "request", None)
        deadline = time.monotonic() + 5
        while not self.release.is_set() and time.monotonic() < deadline:
            if request is not None:
                request.raise_if_aborted()
            time.sleep(0.005)
        return {"done": True}

    @property
    def evictions(self) -> list[dict[str, Any]]:
        return [call for call in self.calls if call.get("keep_alive") == 0]


@pytest.fixture(autouse=True)
def _clean_registry() -> Any:
    residency_registry().reset()
    yield
    residency_registry().reset()


def _run_in_thread(fn: Any) -> tuple[threading.Thread, list[BaseException]]:
    errors: list[BaseException] = []

    def run() -> None:
        try:
            fn()
        except BaseException as error:  # noqa: BLE001
            errors.append(error)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, errors


def test_cancel_during_warmup_evicts_releases_and_never_reports_ready(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    post = _Post()
    engine = _engine(monkeypatch, post)
    handle = _CancelHandle()
    progress: list[dict[str, Any]] = []

    def load() -> None:
        with bind_load_cancel_handle(handle):
            engine.load_model("gemma4", progress_callback=progress.append)

    thread, errors = _run_in_thread(load)
    assert post.in_warmup.wait(5)
    assert residency_registry().snapshot(), "the load holds a residency claim while warming"
    handle.cancel()
    thread.join(5)

    assert not thread.is_alive()
    assert len(errors) == 1 and isinstance(errors[0], _Cancelled)
    assert [call["model"] for call in post.evictions] == ["gemma4"]
    assert residency_registry().snapshot() == {}
    assert "model_ready" not in [item["state"] for item in progress]
    assert engine._ready is False and engine.model_name is None
    assert getattr(engine, "last_load_failure", None) is None


def test_warmup_without_a_bound_handle_is_synchronous_and_uncancellable_by_handle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    post = _Post()
    post.release.set()
    engine = _engine(monkeypatch, post)

    engine.load_model("gemma4")

    assert engine._ready is True and engine.model_name == "gemma4"
    warmup = post.calls[0]
    assert warmup["prompt"] == "" and warmup["stream"] is False
    assert warmup["options"]["num_predict"] == 1


def test_warmup_failure_raises_records_the_failure_and_releases_the_claim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def post(*_args: Any, **_kwargs: Any) -> Any:
        raise HTTPError("http://localhost:11434", 500, "model requires more system memory", None, None)

    engine = _engine(monkeypatch, post)
    failures: list[dict[str, Any]] = []
    engine.set_load_failure_listener(failures.append)
    progress: list[dict[str, Any]] = []

    with pytest.raises(EngineConnectionError) as excinfo:
        engine.load_model("gemma4", progress_callback=progress.append)

    assert "out_of_memory" in str(excinfo.value)
    assert [item["cause"] for item in failures] == ["out_of_memory"]
    assert engine.last_load_failure == failures[0]
    assert residency_registry().snapshot() == {}
    assert "model_ready" not in [item["state"] for item in progress]
    assert engine._ready is False and engine.model_name is None


def test_heartbeat_reports_loading_while_the_request_blocks_and_stops_with_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ollama_warmup, "HEARTBEAT_INTERVAL_SECONDS", 0.03)
    post = _Post()
    engine = _engine(monkeypatch, post)
    progress: list[dict[str, Any]] = []

    thread, errors = _run_in_thread(
        lambda: engine.load_model("gemma4", progress_callback=progress.append)
    )
    assert post.in_warmup.wait(5)
    time.sleep(0.3)
    blocked = [item for item in progress if item["status"] == "Loading model into memory"]
    assert len(blocked) >= 4, "the initial report plus a heartbeat every interval"
    assert all(item["state"] == "model_loading" for item in blocked)

    post.release.set()
    thread.join(5)
    assert not thread.is_alive() and errors == []
    count = len(progress)
    assert progress[-1]["state"] == "model_ready"
    time.sleep(0.2)
    assert len(progress) == count, "no heartbeat after load_model returned"
    assert not any(t.name.startswith("ollama-load-heartbeat") for t in threading.enumerate())


def test_unload_under_another_spelling_cancels_the_warmup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    post = _Post()
    engine = _engine(monkeypatch, post)
    progress: list[dict[str, Any]] = []

    thread, errors = _run_in_thread(
        lambda: engine.load_model("gemma4:latest", progress_callback=progress.append)
    )
    assert post.in_warmup.wait(5)
    engine.unload_model("gemma4")
    thread.join(5)

    assert not thread.is_alive()
    assert len(errors) == 1 and isinstance(errors[0], WarmupAbortedError)
    assert [call["model"] for call in post.evictions] == ["gemma4"]
    assert residency_registry().snapshot() == {}
    assert "model_ready" not in [item["state"] for item in progress]


def test_a_newer_load_aborts_the_warmup_it_supersedes(monkeypatch: pytest.MonkeyPatch) -> None:
    post = _Post()
    post.block_models = {"qwen3:8b"}
    engine = _engine(monkeypatch, post)

    first, first_errors = _run_in_thread(lambda: engine.load_model("qwen3:8b"))
    assert post.in_warmup.wait(5)
    second, second_errors = _run_in_thread(lambda: engine.load_model("Gemma4:Latest"))
    first.join(5)
    second.join(5)

    assert len(first_errors) == 1 and isinstance(first_errors[0], WarmupAbortedError)
    assert second_errors == []
    assert engine._ready is True and engine.model_name == "Gemma4:Latest"
    assert list(residency_registry().snapshot()) == [(engine.host, "gemma4", 0)]


def test_tag_spellings_are_one_residency_claim() -> None:
    host = "http://localhost:11434"
    assert canonical_ollama_tag("  Gemma4:LATEST ") == "gemma4"
    assert canonical_ollama_tag("gemma4:12b") == "gemma4:12b"
    assert canonical_ollama_tag("Gemma4:12B") == "gemma4:12b"

    claim_residency(host, "Gemma4:latest", 0)
    claim_residency(host, "gemma4", 0)

    assert residency_registry().snapshot() == {(host, "gemma4", 0): 2}
    assert residency_held(host, "GEMMA4:latest") is True
    assert residency_held(host, "gemma4:12b") is False
