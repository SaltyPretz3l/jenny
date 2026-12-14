"""Shared canonical test doubles for sidecar unit tests."""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from sidecar.ai.tools.models import GenerationResult


class StubEngine:
    """Minimal stub engine for router/context unit tests."""

    def __init__(
        self,
        result: GenerationResult | Sequence[GenerationResult] | None = None,
        *,
        max_output_tokens: int | None = None,
        context_length: int | None = None,
    ) -> None:
        if result is None:
            self._results: list[GenerationResult] = [
                GenerationResult(content="ok", finish_reason="stop")
            ]
        elif isinstance(result, GenerationResult):
            self._results = [result]
        else:
            self._results = list(result)
        self._max_output_tokens = max_output_tokens
        self._context_length = context_length
        self.calls: list[dict[str, Any]] = []
        self.last_kwargs: dict[str, Any] = {}

    def generate_with_tools(self, **kwargs: Any) -> GenerationResult:
        self.last_kwargs = kwargs
        self.calls.append(kwargs)
        if len(self._results) > 1:
            return self._results.pop(0)
        return self._results[0]

    def get_model_max_output_tokens(self) -> int | None:
        return self._max_output_tokens

    def get_model_context_length(self) -> int | None:
        return self._context_length


class StubMCPClient:
    """Minimal stub MCP client with optional tools and execute callback."""

    def __init__(
        self,
        *,
        tools: Sequence[Any] = (),
        descriptors: Mapping[str, Any] | None = None,
        execute_fn: Callable[..., Any] | None = None,
    ) -> None:
        self._tools = list(tools)
        self._descriptors = dict(descriptors or {})
        self._execute_fn = execute_fn

    @property
    def available_tools(self) -> list[Any]:
        return list(self._tools)

    def tool_descriptor(self, tool_name: str) -> Any | None:
        return self._descriptors.get(tool_name)

    def execute_tool(self, *args: Any, **kwargs: Any) -> Any:
        if self._execute_fn is not None:
            return self._execute_fn(*args, **kwargs)
        raise AssertionError("no tool calls are expected in this test")


class FakeClock:
    """Deterministic callable/monotonic clock for timeout and progress tests."""

    def __init__(self, start: float = 100.0) -> None:
        self.now = float(start)

    def __call__(self) -> float:
        return self.now

    def monotonic(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += float(seconds)
        return self.now

    def sleep(self, seconds: float) -> None:
        self.advance(seconds)


class FakeTransport:
    """Thread-safe control/message capture transport for server worker tests."""

    def __init__(self) -> None:
        self.controls: list[dict[str, Any]] = []
        self.messages: list[dict[str, Any]] = []
        self.response_sent = threading.Event()
        self._lock = threading.Lock()

    def send_control(self, message: dict[str, Any]) -> None:
        with self._lock:
            self.controls.append(message)
            self.messages.append(message)
        self.response_sent.set()

    def send(self, message: dict[str, Any]) -> None:
        with self._lock:
            self.messages.append(message)
        self.response_sent.set()


__all__ = ["FakeClock", "FakeTransport", "StubEngine", "StubMCPClient"]
