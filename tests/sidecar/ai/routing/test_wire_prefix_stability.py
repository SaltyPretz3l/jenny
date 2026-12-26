# ruff: noqa: C901, PLR0912, PLR0913, PLR0915
"""Multi-turn offline wire-capture prefix stability & cache-break suite (Row 234 1E).

Drives real ``AgentKernel.build_chat_decision`` + real ``ContextBuilder`` + real
overlays + Electron-shaped ``context_blocks`` through all 5 real engine wire
shapes (with OpenAI Chat Completions run twice: OpenAI + Gemini descriptors) over
``httpx.MockTransport``. Zero network I/O; verifies actual serialized HTTP JSON
bodies, wire-order validity for tool calls, unified cache-break classification,
and approval-resume ``include_bootstrap`` parity.
"""

from __future__ import annotations

import base64
import contextlib
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from sidecar.ai.config_models import RuntimeConfig
from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.context.prefix_stability import (
    DIVERGENCE_APPEND,
    DIVERGENCE_BREAK,
    DIVERGENCE_FIRST,
    PrefixStabilityMeter,
    shared_prefix_meter,
)
from sidecar.ai.context.prompt_cache import SYSTEM_PROMPT_DYNAMIC_BOUNDARY
from sidecar.ai.context.turn_context import TURN_CONTEXT_HEADING
from sidecar.ai.engines.api_provider_anthropic import ApiProviderAnthropicEngine
from sidecar.ai.engines.api_provider_chat import ApiProviderChatEngine
from sidecar.ai.engines.api_provider_responses import ApiProviderResponsesEngine
from sidecar.ai.engines.chatgpt_subscription import ChatGPTSubscriptionEngine
from sidecar.ai.engines.openai_compatible import OpenAICompatibleEngine
from sidecar.ai.error_codes import CMP_CACHE_BREAK_DETECTED
from sidecar.ai.mcp.client import MCPClient
from sidecar.ai.mcp.models import MCPToolDescriptor, MCPToolResult
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import AgentKernel
from sidecar.ai.routing.turn_prompt import TurnPromptInput, build_system_prompt_for_statuses
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.chat_resume import _build_live_approval_system_prompt
from sidecar.runtime.local_engine.request_context import (
    clear_chat_request_context,
    scoped_chat_request_context,
)
from sidecar.runtime.turn_diagnostics import TurnDiagnosticsStore

_KEY = "sk-wire-test-0123456789abcdef"
_ALL_ENGINE_CASES = (
    "local_llama_server",
    "anthropic_messages",
    "openai_chat_completions",
    "gemini_chat_completions",
    "openai_responses",
    "chatgpt_subscription",
)
_CACHE_BREAK_ENGINE_CASES = (
    "local_llama_server",
    "anthropic_messages",
    "openai_chat_completions",
)


@dataclass(frozen=True)
class _ScriptedReply:
    text: str = ""
    tool_calls: tuple[tuple[str, str, dict[str, Any]], ...] = ()
    prompt_tokens: int = 6000
    cached_tokens: int = 0
    completion_tokens: int = 64


@dataclass
class _CapturedRequest:
    url: str
    headers: dict[str, str]
    body: dict[str, Any]
    raw_text: str


def _install_mock_transport(
    engine: Any, handler: Callable[[httpx.Request], httpx.Response]
) -> None:
    old = engine._service._client
    engine._service._client = httpx.Client(
        base_url=old.base_url,
        headers=old.headers,
        timeout=old.timeout,
        transport=httpx.MockTransport(handler),
    )
    old.close()


def _limits() -> dict[str, Any]:
    return {
        "context_length": 128_000,
        "max_output_tokens": 8_192,
        "tools": True,
        "vision": False,
        "reasoning": True,
        "sources": {
            key: "preset"
            for key in ("context_length", "max_output_tokens", "tools", "vision", "reasoning")
        },
    }


def _openai_chat_response(
    request: httpx.Request, reply: _ScriptedReply, *, is_local: bool
) -> httpx.Response:
    body = json.loads(request.content.decode("utf-8"))
    stream = bool(body.get("stream"))
    evaluated = max(reply.prompt_tokens - reply.cached_tokens, 0)
    usage: dict[str, Any] = {
        "prompt_tokens": reply.prompt_tokens,
        "completion_tokens": reply.completion_tokens,
        "total_tokens": reply.prompt_tokens + reply.completion_tokens,
    }
    if not is_local:
        usage["prompt_tokens_details"] = {"cached_tokens": reply.cached_tokens}
    timings = {"cache_n": reply.cached_tokens, "prompt_n": evaluated} if is_local else None
    finish_reason = "tool_calls" if reply.tool_calls else "stop"

    if not stream:
        message: dict[str, Any] = {"role": "assistant", "content": reply.text}
        if reply.tool_calls:
            message["tool_calls"] = [
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args)},
                }
                for call_id, name, args in reply.tool_calls
            ]
        payload: dict[str, Any] = {
            "id": "chatcmpl-test",
            "object": "chat.completion",
            "choices": [{"index": 0, "message": message, "finish_reason": finish_reason}],
            "usage": usage,
        }
        if timings is not None:
            payload["timings"] = timings
        return httpx.Response(
            200,
            request=request,
            headers={"content-type": "application/json"},
            stream=httpx.ByteStream(json.dumps(payload).encode("utf-8")),
        )

    chunks: list[dict[str, Any]] = []
    if reply.text:
        chunks.append(
            {
                "id": "chatcmpl-test",
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": reply.text}}],
            }
        )
    for idx, (call_id, name, args) in enumerate(reply.tool_calls):
        chunks.append(
            {
                "id": "chatcmpl-test",
                "choices": [
                    {
                        "index": 0,
                        "delta": {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "index": idx,
                                    "id": call_id,
                                    "type": "function",
                                    "function": {"name": name, "arguments": json.dumps(args)},
                                }
                            ],
                        },
                    }
                ],
            }
        )
    final_chunk: dict[str, Any] = {
        "id": "chatcmpl-test",
        "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
        "usage": usage,
    }
    if timings is not None:
        final_chunk["timings"] = timings
    chunks.append(final_chunk)
    sse = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"
    return httpx.Response(
        200,
        request=request,
        headers={"content-type": "text/event-stream"},
        stream=httpx.ByteStream(sse.encode("utf-8")),
    )


def _anthropic_response(request: httpx.Request, reply: _ScriptedReply) -> httpx.Response:
    uncached = max(reply.prompt_tokens - reply.cached_tokens, 0)
    events: list[tuple[str, dict[str, Any]]] = [
        (
            "message_start",
            {
                "type": "message_start",
                "message": {
                    "id": "msg_test",
                    "type": "message",
                    "role": "assistant",
                    "model": "claude-test-5",
                    "content": [],
                    "stop_reason": None,
                    "usage": {
                        "input_tokens": uncached,
                        "cache_read_input_tokens": reply.cached_tokens,
                        "cache_creation_input_tokens": 0,
                        "output_tokens": 0,
                    },
                },
            },
        )
    ]
    block_index = 0
    if reply.text:
        events.append(
            (
                "content_block_start",
                {
                    "type": "content_block_start",
                    "index": block_index,
                    "content_block": {"type": "text", "text": ""},
                },
            )
        )
        events.append(
            (
                "content_block_delta",
                {
                    "type": "content_block_delta",
                    "index": block_index,
                    "delta": {"type": "text_delta", "text": reply.text},
                },
            )
        )
        events.append(("content_block_stop", {"type": "content_block_stop", "index": block_index}))
        block_index += 1
    for call_id, name, args in reply.tool_calls:
        events.append(
            (
                "content_block_start",
                {
                    "type": "content_block_start",
                    "index": block_index,
                    "content_block": {"type": "tool_use", "id": call_id, "name": name, "input": {}},
                },
            )
        )
        events.append(
            (
                "content_block_delta",
                {
                    "type": "content_block_delta",
                    "index": block_index,
                    "delta": {"type": "input_json_delta", "partial_json": json.dumps(args)},
                },
            )
        )
        events.append(("content_block_stop", {"type": "content_block_stop", "index": block_index}))
        block_index += 1
    stop_reason = "tool_use" if reply.tool_calls else "end_turn"
    events.append(
        (
            "message_delta",
            {
                "type": "message_delta",
                "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                "usage": {"output_tokens": reply.completion_tokens},
            },
        )
    )
    events.append(("message_stop", {"type": "message_stop"}))
    sse = "".join(f"event: {name}\ndata: {json.dumps(data)}\n\n" for name, data in events)
    return httpx.Response(
        200,
        request=request,
        headers={"content-type": "text/event-stream"},
        stream=httpx.ByteStream(sse.encode("utf-8")),
    )


def _responses_sse(request: httpx.Request, reply: _ScriptedReply) -> httpx.Response:
    events: list[dict[str, Any]] = []
    if reply.text:
        events.append(
            {
                "type": "response.output_text.delta",
                "output_index": 0,
                "content_index": 0,
                "delta": reply.text,
            }
        )
        events.append(
            {
                "type": "response.output_text.done",
                "output_index": 0,
                "content_index": 0,
                "text": reply.text,
            }
        )
    for idx, (call_id, name, args) in enumerate(reply.tool_calls, start=1 if reply.text else 0):
        events.append(
            {
                "type": "response.output_item.done",
                "output_index": idx,
                "item": {
                    "type": "function_call",
                    "call_id": call_id,
                    "name": name,
                    "arguments": json.dumps(args),
                },
            }
        )
    events.append(
        {
            "type": "response.completed",
            "response": {
                "usage": {
                    "input_tokens": reply.prompt_tokens,
                    "output_tokens": reply.completion_tokens,
                    "total_tokens": reply.prompt_tokens + reply.completion_tokens,
                    "input_tokens_details": {"cached_tokens": reply.cached_tokens},
                }
            },
        }
    )
    sse = "".join(f"data: {json.dumps(event)}\n\n" for event in events)
    return httpx.Response(
        200,
        request=request,
        headers={"content-type": "text/event-stream"},
        stream=httpx.ByteStream(sse.encode("utf-8")),
    )


def _build_engine_and_config(
    engine_case: str,
    workspace: Path,
    replies: list[_ScriptedReply],
    captured: list[_CapturedRequest],
) -> tuple[Any, RuntimeConfig, TurnDiagnosticsStore]:
    queue = list(replies)
    store = TurnDiagnosticsStore()

    def _next_reply() -> _ScriptedReply:
        if not queue:
            raise AssertionError(f"Unexpected extra HTTP call #{len(captured) + 1}")
        return queue.pop(0)

    def _handler(request: httpx.Request) -> httpx.Response:
        raw = request.content.decode("utf-8") if request.content else ""
        if request.method == "GET" and request.url.path.endswith("/models"):
            return httpx.Response(200, request=request, json={"data": [{"id": "Qwen4-35B-A3B"}]})
        if request.method == "GET" and request.url.path.endswith("/props"):
            return httpx.Response(
                200,
                request=request,
                json={"default_generation_settings": {"n_ctx": 65_536}},
            )
        captured.append(
            _CapturedRequest(
                url=str(request.url),
                headers={k.lower(): v for k, v in request.headers.items()},
                body=json.loads(raw) if raw else {},
                raw_text=raw,
            )
        )
        reply = _next_reply()
        if engine_case == "local_llama_server":
            return _openai_chat_response(request, reply, is_local=True)
        if engine_case in {"openai_chat_completions", "gemini_chat_completions"}:
            return _openai_chat_response(request, reply, is_local=False)
        if engine_case == "anthropic_messages":
            return _anthropic_response(request, reply)
        return _responses_sse(request, reply)

    common_cfg: dict[str, Any] = {
        "tools_workspace_root": str(workspace),
        "tools_workspace_manifest_enabled": True,
        "tool_search_mode": "tst-auto",
        "feature_flags": {
            "prompt_cache": True,
            "tool_search": True,
            "prompt_cache_key": True,
        },
        "session_start_date": "2026-12-10",
        "context_length": 128_000,
        "max_tokens": 2048,
    }

    engine: Any
    if engine_case == "local_llama_server":
        engine = OpenAICompatibleEngine(host="http://127.0.0.1:8033")
        _install_mock_transport(engine, _handler)
        engine.model_name = "Qwen4-35B-A3B"
        engine._context_length = 65_536
        engine._ready = True
        config = RuntimeConfig(
            engine_type="openai-compatible",
            model="Qwen4-35B-A3B",
            **common_cfg,
        )
    elif engine_case == "anthropic_messages":
        descriptor = {
            "descriptor_schema_version": 6,
            "provider_id": "claude-console",
            "label": "Claude Console",
            "endpoint": "https://api.anthropic.com/v1",
            "transport": "anthropic_messages_v1",
            "auth_profile": "api_key_header",
        }
        engine = ApiProviderAnthropicEngine(
            descriptor=descriptor, api_key=_KEY, limits=_limits()
        )
        _install_mock_transport(engine, _handler)
        model = "api-provider/claude-console/claude-test-5"
        engine.load_model(model)
        config = RuntimeConfig(
            engine_type="api-provider",
            model=model,
            api_provider_descriptor=descriptor,
            **common_cfg,
        )
    elif engine_case == "openai_chat_completions":
        descriptor = {
            "descriptor_schema_version": 6,
            "provider_id": "openai-chat",
            "label": "OpenAI Chat",
            "endpoint": "https://api.openai.com/v1",
            "transport": "openai_chat_completions_v1",
            "auth_profile": "api_key_bearer",
            "token_limit_field": "max_completion_tokens",
        }
        engine = ApiProviderChatEngine(descriptor=descriptor, api_key=_KEY, limits=_limits())
        _install_mock_transport(engine, _handler)
        model = "api-provider/openai-chat/gpt-6-luna"
        engine.load_model(model)
        config = RuntimeConfig(
            engine_type="api-provider",
            model=model,
            api_provider_descriptor=descriptor,
            **common_cfg,
        )
    elif engine_case == "gemini_chat_completions":
        descriptor = {
            "descriptor_schema_version": 6,
            "provider_id": "google-gemini",
            "label": "Gemini",
            "endpoint": "https://generativelanguage.googleapis.com/v1beta/openai",
            "transport": "openai_chat_completions_v1",
            "auth_profile": "api_key_bearer",
            "token_limit_field": "max_tokens",
        }
        engine = ApiProviderChatEngine(descriptor=descriptor, api_key=_KEY, limits=_limits())
        _install_mock_transport(engine, _handler)
        model = "api-provider/google-gemini/gemini-3-flash"
        engine.load_model(model)
        config = RuntimeConfig(
            engine_type="api-provider",
            model=model,
            api_provider_descriptor=descriptor,
            **common_cfg,
        )
    elif engine_case == "openai_responses":
        descriptor = {
            "descriptor_schema_version": 6,
            "provider_id": "openai-api",
            "label": "OpenAI",
            "endpoint": "https://api.openai.com/v1",
            "transport": "openai_responses_v1",
            "auth_profile": "api_key_bearer",
            "token_limit_field": "max_completion_tokens",
        }
        engine = ApiProviderResponsesEngine(descriptor=descriptor, api_key=_KEY, limits=_limits())
        _install_mock_transport(engine, _handler)
        model = "api-provider/openai-api/gpt-6-luna"
        engine.load_model(model)
        config = RuntimeConfig(
            engine_type="api-provider",
            model=model,
            api_provider_descriptor=descriptor,
            **common_cfg,
        )
    elif engine_case == "chatgpt_subscription":
        engine = ChatGPTSubscriptionEngine(
            model="gpt-5.5",
            access_token=_KEY,
            account_id="acct-wire-test",
            base_url="https://chatgpt.com/backend-api/codex",
        )
        _install_mock_transport(engine, _handler)
        config = RuntimeConfig(
            engine_type="chatgpt",
            model="gpt-5.5",
            **common_cfg,
        )
    else:
        raise ValueError(f"Unknown engine_case: {engine_case}")

    setter = getattr(engine, "set_turn_diagnostics_store", None)
    if callable(setter):
        setter(store)
    return engine, config, store


def _leading_system_wire(engine_case: str, body: dict[str, Any]) -> Any:
    if engine_case in {"local_llama_server", "openai_chat_completions", "gemini_chat_completions"}:
        messages = body.get("messages") or []
        return [m for m in messages[:1] if m.get("role") == "system"]
    if engine_case == "anthropic_messages":
        return body.get("system")
    return body.get("instructions")


def _conversation_items(engine_case: str, body: dict[str, Any]) -> list[dict[str, Any]]:
    if engine_case in {"local_llama_server", "openai_chat_completions", "gemini_chat_completions"}:
        messages = list(body.get("messages") or [])
        return messages[1:] if messages and messages[0].get("role") == "system" else messages
    if engine_case == "anthropic_messages":
        return list(body.get("messages") or [])
    return list(body.get("input") or [])


def _strip_cache_control(obj: Any) -> Any:
    """Remove volatile Anthropic history-end cache_control marker for prefix checks."""
    if isinstance(obj, list):
        return [_strip_cache_control(item) for item in obj]
    if isinstance(obj, dict):
        return {k: _strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    return obj


def _count_anthropic_breakpoints(body: dict[str, Any]) -> int:
    count = 0

    def _walk(node: Any) -> None:
        nonlocal count
        if isinstance(node, dict):
            if "cache_control" in node:
                count += 1
            for value in node.values():
                _walk(value)
        elif isinstance(node, list):
            for item in node:
                _walk(item)

    _walk(body)
    return count


def _assert_tool_call_wire_order_valid(engine_case: str, body: dict[str, Any]) -> None:
    """Verify ## Turn Context never separates an assistant tool call from its result."""
    items = _conversation_items(engine_case, body)
    if engine_case in {"local_llama_server", "openai_chat_completions", "gemini_chat_completions"}:
        for idx, msg in enumerate(items):
            if msg.get("role") == "assistant" and msg.get("tool_calls"):
                expected_ids = [tc["id"] for tc in msg["tool_calls"]]
                following = items[idx + 1 : idx + 1 + len(expected_ids)]
                assert [m.get("role") for m in following] == ["tool"] * len(expected_ids)
                assert [m.get("tool_call_id") for m in following] == expected_ids
                for m in following:
                    assert TURN_CONTEXT_HEADING not in str(m.get("content") or "")
    elif engine_case == "anthropic_messages":
        for idx, msg in enumerate(items):
            content = msg.get("content")
            if msg.get("role") == "assistant" and isinstance(content, list):
                use_ids = [b["id"] for b in content if isinstance(b, dict) and b.get("type") == "tool_use"]
                if use_ids:
                    next_msg = items[idx + 1]
                    assert next_msg.get("role") == "user"
                    next_blocks = next_msg.get("content") or []
                    result_ids = [
                        b["tool_use_id"]
                        for b in next_blocks
                        if isinstance(b, dict) and b.get("type") == "tool_result"
                    ]
                    assert result_ids == use_ids
    else:
        for idx, item in enumerate(items):
            if item.get("type") == "function_call":
                call_id = item["call_id"]
                found_output = False
                for later in items[idx + 1 :]:
                    if later.get("type") == "function_call":
                        continue
                    if later.get("type") == "function_call_output" and later.get("call_id") == call_id:
                        found_output = True
                        break
                    assert TURN_CONTEXT_HEADING not in json.dumps(later), (
                        "Turn Context row must never sit between function_call and function_call_output"
                    )
                assert found_output


def _make_wire_mcp(workspace: Path) -> MCPClient:
    """In-process MCPClient exposing real builtin tool shapes (including deferred manifest)."""
    mcp = MCPClient()
    descriptors = [
        MCPToolDescriptor(
            name="read_file",
            description="Read a file inside the workspace.",
            input_schema={
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
            side_effecting=False,
            server_name="jenny_local_tools",
            source_kind="builtin",
            tool_family="filesystem",
        ),
        MCPToolDescriptor(
            name="grep_search",
            description="Search workspace files with a regex or literal query.",
            input_schema={
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
            },
            side_effecting=False,
            server_name="jenny_local_tools",
            source_kind="builtin",
            tool_family="filesystem",
        ),
        MCPToolDescriptor(
            name="workspace_manifest_read",
            description="Read the structured workspace manifest JSON.",
            input_schema={"type": "object", "properties": {}},
            side_effecting=False,
            server_name="jenny_local_tools",
            source_kind="builtin",
            tool_family="workspace",
        ),
    ]
    mcp._tools_by_name = {d.name: d for d in descriptors}

    def _execute(tool_name: str, arguments: dict[str, Any], **_kwargs: Any) -> MCPToolResult:
        if tool_name == "read_file":
            target = (workspace / str(arguments.get("path") or "")).resolve()
            content = target.read_text(encoding="utf-8")
            return MCPToolResult(tool_name=tool_name, output=content, success=True)
        if tool_name == "workspace_manifest_read":
            return MCPToolResult(tool_name=tool_name, output='{"project_type":"python"}', success=True)
        return MCPToolResult(tool_name=tool_name, output="ok", success=True)

    mcp.execute_tool = _execute  # type: ignore[method-assign]
    return mcp


def _make_workspace(tmp_path: Path) -> Path:
    ws = tmp_path / "repo"
    (ws / "src").mkdir(parents=True)
    (ws / "src" / "app.py").write_text("def hello() -> str:\n    return 'hi'\n", encoding="utf-8")
    (ws / "BOOTSTRAP").mkdir()
    (ws / "BOOTSTRAP" / "IDENTITY.md").write_text("# Identity\nProject setup note.\n", encoding="utf-8")
    return ws


def _run_turn(
    kernel: AgentKernel,
    engine: Any,
    store: TurnDiagnosticsStore,
    *,
    session_id: str,
    request_id: str,
    history: list[dict[str, object]],
    user_text: str,
    context_blocks: tuple[dict[str, Any], ...],
    canonical_session_messages: list[dict[str, object]] | None = None,
) -> Any:
    messages = [*history, {"role": "user", "content": user_text}]
    request_context = ChatRequestContext(
        request_id=request_id,
        trace_id=f"trace-{request_id}",
        session_id=session_id,
        mode="autonomous",
        approvals_pre_granted=True,
        reasoning_effort="medium",
        session_start_date="2026-12-10",
        current_date="2026-12-10",
        context_blocks=context_blocks,
        workspace_root_present=True,
    )
    runtime = LoopRuntime(request_id=request_id, session_id=session_id, streaming=False)
    store.begin_turn(request_id=request_id, session_id=session_id, mode="autonomous")
    with scoped_chat_request_context(
        engine,
        request_context=request_context,
        runtime_config=kernel._config,
        diagnostics_store=store,
    ):
        return kernel.build_chat_decision(
            request_context=request_context,
            request_id=request_id,
            session_id=session_id,
            messages=messages,
            canonical_session_messages=canonical_session_messages,
            latest_user_content=user_text,
            mode="autonomous",
            approvals_pre_granted=True,
            runtime=runtime,
        )


@pytest.mark.parametrize("engine_case", _ALL_ENGINE_CASES)
def test_four_turn_wire_prefix_stability(
    engine_case: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("JENNY_ENABLE_TRAILING_TURN_CONTEXT", raising=False)
    monkeypatch.delenv("JENNY_ENABLE_API_TRAILING_TURN_CONTEXT", raising=False)
    monkeypatch.delenv("JENNY_ENABLE_API_FIXED_TOOL_LIST", raising=False)
    monkeypatch.delenv("JENNY_ENABLE_CHATGPT_TRAILING_TURN_CONTEXT", raising=False)
    workspace = _make_workspace(tmp_path)
    captured: list[_CapturedRequest] = []
    # Row 166 P2f option A: Anthropic sends one fixed full tool list from Turn 1 (no deferral,
    # no tool_search), so Turn 3 calls workspace_manifest_read directly while other engines
    # un-defer it through tool_search.
    anthropic_fixed_tools = engine_case == "anthropic_messages"
    turn3_tool_call = (
        ("call_manifest_1", "workspace_manifest_read", {"section": "summary"})
        if anthropic_fixed_tools
        else ("call_search_1", "tool_search", {"query": "select:workspace_manifest_read"})
    )
    replies = [
        # Turn 1
        _ScriptedReply(text="Turn 1 complete.", prompt_tokens=5000, cached_tokens=0),
        # Turn 2 Step 1 (calls read_file) -> Step 2 (final)
        _ScriptedReply(
            tool_calls=(("call_read_1", "read_file", {"path": "src/app.py"}),),
            prompt_tokens=5200,
            cached_tokens=4800,
        ),
        _ScriptedReply(text="Read src/app.py cleanly.", prompt_tokens=5400, cached_tokens=5100),
        # Turn 3 Step 1 (workspace_manifest_read on Anthropic; tool_search un-deferral elsewhere) -> Step 2 (final)
        _ScriptedReply(
            tool_calls=(turn3_tool_call,),
            prompt_tokens=5600,
            cached_tokens=5200,
        ),
        _ScriptedReply(
            text="Loaded workspace_manifest_read.", prompt_tokens=5900, cached_tokens=2000
        ),
        # Turn 4 (first turn with un-deferred workspace_manifest_read)
        _ScriptedReply(text="Turn 4 post-search.", prompt_tokens=6100, cached_tokens=2000),
        # Turn 5 (steady-state follow-up: must be 100% byte-identical prefix to Turn 4)
        _ScriptedReply(text="Turn 5 steady state.", prompt_tokens=6300, cached_tokens=6000),
    ]
    engine, config, store = _build_engine_and_config(engine_case, workspace, replies, captured)
    session_id = f"sess-wire-{engine_case}"
    shared_prefix_meter().forget(session_id)
    try:
        kernel = AgentKernel(
            config=config,
            engine=engine,
            mcp_client=_make_wire_mcp(workspace),
            context_builder=ContextBuilder(workspace_root=workspace),
        )
        personality_block = {"kind": "personality", "content": "## Personality\nWarm and crisp."}
        history: list[dict[str, object]] = []
        canonical: list[dict[str, object]] = []

        # Turn 1
        t1_blocks = (
            personality_block,
            {"kind": "git", "content": "[Git workspace context]\nBranch: main\nM src/app.py"},
            {"kind": "active_file", "content": "[Active editor]\nFile: src/app.py\nLine: 1"},
        )
        d1 = _run_turn(
            kernel, engine, store,
            session_id=session_id, request_id=f"req-{engine_case}-1",
            history=history, user_text="Inspect routing pipeline and git log",
            context_blocks=t1_blocks, canonical_session_messages=canonical,
        )
        assert d1.response_text == "Turn 1 complete."
        history.extend(
            [
                {"role": "user", "content": "Inspect routing pipeline and git log"},
                {"role": "assistant", "content": d1.response_text},
            ]
        )
        canonical = list(history)

        # Turn 2 (changed git + active editor + tool loop)
        t2_blocks = (
            personality_block,
            {"kind": "git", "content": "[Git workspace context]\nBranch: main\nM src/other.py"},
            {"kind": "active_file", "content": "[Active editor]\nFile: src/app.py\nLine: 2"},
        )
        d2 = _run_turn(
            kernel, engine, store,
            session_id=session_id, request_id=f"req-{engine_case}-2",
            history=history, user_text="Read src/app.py now",
            context_blocks=t2_blocks, canonical_session_messages=canonical,
        )
        assert d2.response_text == "Read src/app.py cleanly."
        assert d2.tool_results and d2.tool_results[0].tool_name == "read_file"
        assert d2.tool_results[0].success is True
        history.extend(
            [
                {"role": "user", "content": "Read src/app.py now"},
                {"role": "assistant", "content": d2.response_text},
            ]
        )
        canonical = list(history)

        # Turn 3 (tool_search un-defers workspace_manifest_read)
        t3_blocks = (
            personality_block,
            {"kind": "git", "content": "[Git workspace context]\nBranch: main\nM README.md"},
        )
        d3 = _run_turn(
            kernel, engine, store,
            session_id=session_id, request_id=f"req-{engine_case}-3",
            history=history, user_text="Load the workspace manifest tool",
            context_blocks=t3_blocks, canonical_session_messages=canonical,
        )
        assert d3.response_text == "Loaded workspace_manifest_read."
        expected_t3_tool = "workspace_manifest_read" if anthropic_fixed_tools else "tool_search"
        assert d3.tool_results and d3.tool_results[0].tool_name == expected_t3_tool
        assert d3.tool_results[0].success is True
        # Persist Turn 3's tool result in canonical history so Turn 4 keeps workspace_manifest_read loaded.
        t3_call_id, t3_tool_name, t3_tool_args = turn3_tool_call
        t3_search_msg: dict[str, object] = {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": t3_call_id,
                    "name": t3_tool_name,
                    "arguments": t3_tool_args,
                }
            ],
        }
        t3_tool_out: dict[str, object] = {
            "role": "tool",
            "tool_call_id": t3_call_id,
            "name": t3_tool_name,
            "content": d3.tool_results[0].output,
        }
        history.extend(
            [
                {"role": "user", "content": "Load the workspace manifest tool"},
                t3_search_msg,
                t3_tool_out,
                {"role": "assistant", "content": d3.response_text},
            ]
        )
        canonical = [
            *history,
            {
                "role": "tool",
                "tool_result": {
                    "tool_name": t3_tool_name,
                    "metadata": dict(d3.tool_results[0].metadata),
                    "output": d3.tool_results[0].output,
                },
            },
        ]

        # Turn 4 (first turn after tool_search un-deferred workspace_manifest_read)
        t4_blocks = (
            personality_block,
            {"kind": "git", "content": "[Git workspace context]\nBranch: main\nM docs/x.md"},
        )
        d4 = _run_turn(
            kernel, engine, store,
            session_id=session_id, request_id=f"req-{engine_case}-4",
            history=history, user_text="Summarize what you found",
            context_blocks=t4_blocks, canonical_session_messages=canonical,
        )
        assert d4.response_text == "Turn 4 post-search."
        history.extend(
            [
                {"role": "user", "content": "Summarize what you found"},
                {"role": "assistant", "content": d4.response_text},
            ]
        )
        canonical = [
            *canonical,
            {"role": "user", "content": "Summarize what you found"},
            {"role": "assistant", "content": d4.response_text},
        ]

        # Turn 5 (steady-state follow-up: verifies zero capability_snapshot double bust)
        t5_blocks = (
            personality_block,
            {"kind": "git", "content": "[Git workspace context]\nBranch: main\nM docs/y.md"},
        )
        d5 = _run_turn(
            kernel, engine, store,
            session_id=session_id, request_id=f"req-{engine_case}-5",
            history=history, user_text="One more follow-up check",
            context_blocks=t5_blocks, canonical_session_messages=canonical,
        )
        assert d5.response_text == "Turn 5 steady state."
    finally:
        shared_prefix_meter().forget(session_id)
        with contextlib.suppress(Exception):
            clear_chat_request_context(engine)
        with contextlib.suppress(Exception):
            engine.close()

    assert len(captured) == 7
    req_t1, req_t2_s1, req_t2_s2, req_t3_s1, req_t3_s2, req_t4, req_t5 = captured

    # 1. Zero dead <!-- CACHE_BOUNDARY --> markers anywhere on the wire.
    for idx, req in enumerate(captured):
        assert SYSTEM_PROMPT_DYNAMIC_BOUNDARY not in req.raw_text, (
            f"{engine_case} call #{idx + 1} leaked dead CACHE_BOUNDARY marker"
        )

    # 2. Turn 1 keeps ## Turn Context out of leading system / instructions (Risk 5).
    lead_t1 = _leading_system_wire(engine_case, req_t1.body)
    assert TURN_CONTEXT_HEADING not in json.dumps(lead_t1), (
        f"{engine_case} folded ## Turn Context into leading system on Turn 1"
    )
    assert "[Git workspace context]" not in json.dumps(lead_t1)
    assert "[Active editor]" not in json.dumps(lead_t1)

    # 3. Turn 2 Step 1 vs Turn 1: tools + leading prefix byte-identical; volatile blocks trailing.
    assert req_t2_s1.body.get("tools") == req_t1.body.get("tools")
    lead_t2_s1 = _leading_system_wire(engine_case, req_t2_s1.body)
    assert lead_t2_s1 == lead_t1, (
        f"{engine_case} leading system prefix mutated between Turn 1 and Turn 2"
    )
    assert "[Git workspace context]" not in json.dumps(lead_t2_s1)
    t2_items = _conversation_items(engine_case, req_t2_s1.body)
    t1_items = _conversation_items(engine_case, req_t1.body)
    # Turn 1's actual user prompt must remain prefix-identical in Turn 2
    # (Anthropic merges adjacent user rows — Turn Context + user prompt — into
    # one user message's content list, and may move the history breakpoint).
    if engine_case == "local_llama_server":
        # Local engines get the whole earlier request back (retained_rows.py): each
        # request only adds to the one before it. Turn 2's tool rows are left out of
        # this test's saved history, so Turn 3 cannot match past Turn 2's question.
        for before, after in (
            (req_t1, req_t2_s1), (req_t2_s1, req_t2_s2), (req_t3_s1, req_t3_s2), (req_t4, req_t5)
        ):
            sent = _conversation_items(engine_case, before.body)
            assert _conversation_items(engine_case, after.body)[: len(sent)] == sent
    elif engine_case == "anthropic_messages":
        assert _strip_cache_control(t2_items[0]["content"][0]) == _strip_cache_control(
            t1_items[-1]["content"][-1]
        )
    else:
        assert _strip_cache_control(t2_items[0]) == _strip_cache_control(t1_items[-1])
    # Turn 2 volatile blocks must sit strictly in Turn 2's trailing ## Turn Context row.
    t2_turn_ctx_items = [
        item for item in t2_items if TURN_CONTEXT_HEADING in json.dumps(item)
    ]
    assert t2_turn_ctx_items, f"{engine_case} missing trailing ## Turn Context row on Turn 2"
    assert "M src/other.py" in json.dumps(t2_turn_ctx_items[-1])
    assert "Line: 2" in json.dumps(t2_turn_ctx_items[-1])

    # 4. Cache headers / keys / breakpoints per provider.
    if engine_case in {"openai_chat_completions", "openai_responses", "chatgpt_subscription"}:
        assert req_t1.body.get("prompt_cache_key"), f"{engine_case} missing prompt_cache_key"
        assert req_t2_s1.body.get("prompt_cache_key") == req_t1.body.get("prompt_cache_key")
    if engine_case == "anthropic_messages":
        breakpoints = _count_anthropic_breakpoints(req_t2_s1.body)
        assert 1 <= breakpoints <= 4, f"Anthropic cache_control breakpoints={breakpoints} (max 4)"

    # 5. Turn 2 tool loop (Step 1 -> Step 2): pure append-only prefix + valid tool call ordering.
    assert req_t2_s2.body.get("tools") == req_t2_s1.body.get("tools")
    assert _leading_system_wire(engine_case, req_t2_s2.body) == lead_t2_s1
    t2_s1_items = _strip_cache_control(_conversation_items(engine_case, req_t2_s1.body))
    t2_s2_items = _strip_cache_control(_conversation_items(engine_case, req_t2_s2.body))
    assert t2_s2_items[: len(t2_s1_items)] == t2_s1_items
    _assert_tool_call_wire_order_valid(engine_case, req_t2_s2.body)

    # 6. Turn 5 vs Turn 4 (steady state): no capability_snapshot double bust!
    assert "capability_snapshot" not in req_t4.raw_text
    assert "capability_snapshot" not in req_t5.raw_text
    assert req_t5.body.get("tools") == req_t4.body.get("tools")
    if anthropic_fixed_tools:
        # Row 166 P2f option A: Anthropic's tool list stays byte-identical from Turn 1 through Turn 5.
        assert req_t5.body.get("tools") == req_t1.body.get("tools")
        t1_tool_names = {tool["name"] for tool in (req_t1.body.get("tools") or [])}
        assert "workspace_manifest_read" in t1_tool_names
        assert "tool_search" not in t1_tool_names
    assert _leading_system_wire(engine_case, req_t5.body) == _leading_system_wire(
        engine_case, req_t4.body
    ), f"{engine_case} suffered double cache bust after tool_search (capability_snapshot drift)"


@pytest.mark.parametrize("engine_case", _CACHE_BREAK_ENGINE_CASES)
def test_unified_cache_break_classification(
    engine_case: str,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("JENNY_ENABLE_TRAILING_TURN_CONTEXT", raising=False)
    monkeypatch.delenv("JENNY_ENABLE_API_TRAILING_TURN_CONTEXT", raising=False)
    # Row 166 P2f option A disables deferral on Anthropic by default; flip the rollback switch
    # here so step 4 exercises tool_search -> expected_tools classification across every route.
    if engine_case == "anthropic_messages":
        monkeypatch.setenv("JENNY_ENABLE_API_FIXED_TOOL_LIST", "0")
    workspace = _make_workspace(tmp_path)
    captured: list[_CapturedRequest] = []
    replies = [
        # 1. Baseline turn: 5000 reused
        _ScriptedReply(text="Baseline.", prompt_tokens=6000, cached_tokens=5000),
        # 2. Server eviction (clean append-only prefix, reused drops 5000 -> 1000): INFO server_eviction
        _ScriptedReply(text="After eviction.", prompt_tokens=6200, cached_tokens=1000),
        # 3. Re-warm baseline: 5000 reused
        _ScriptedReply(text="Re-warmed.", prompt_tokens=6400, cached_tokens=5000),
        # 4a. tool_search call (still 5000) -> 4b. post-tool_search drop 5000 -> 1000: INFO expected_tools
        _ScriptedReply(
            tool_calls=(
                ("call_ts_1", "tool_search", {"query": "select:workspace_manifest_read"}),
            ),
            prompt_tokens=6600,
            cached_tokens=5000,
        ),
        _ScriptedReply(text="Loaded manifest tool.", prompt_tokens=6900, cached_tokens=1000),
        # 5. Re-warm baseline: 5000 reused
        _ScriptedReply(text="Re-warmed 2.", prompt_tokens=7100, cached_tokens=5000),
        # 6. Client leading-prefix mutation (personality changed), drop 5000 -> 1000: WARNING client_break
        _ScriptedReply(text="Client broke cache.", prompt_tokens=7300, cached_tokens=1000),
        # 7. Re-warm baseline: 5000 reused
        _ScriptedReply(text="Re-warmed 3.", prompt_tokens=7500, cached_tokens=5000),
        # 8. After intentional reset_baseline(reason="compaction"), drop 5000 -> 500: NO event!
        _ScriptedReply(text="Post compaction.", prompt_tokens=3000, cached_tokens=500),
    ]
    engine, config, store = _build_engine_and_config(engine_case, workspace, replies, captured)
    session_id = f"sess-break-{engine_case}"
    shared_prefix_meter().forget(session_id)

    def _break_records(start_idx: int) -> list[tuple[int, dict[str, Any]]]:
        found: list[tuple[int, dict[str, Any]]] = []
        for rec in caplog.records[start_idx:]:
            if getattr(rec, "event", None) == "ai.router.prompt_cache_break_detected":
                data = getattr(rec, "data", None)
                found.append((rec.levelno, data if isinstance(data, dict) else {}))
        return found

    try:
        kernel = AgentKernel(
            config=config,
            engine=engine,
            mcp_client=_make_wire_mcp(workspace),
            context_builder=ContextBuilder(workspace_root=workspace),
        )
        p_a = ({"kind": "personality", "content": "## Personality\nVersion A."},)
        p_b = ({"kind": "personality", "content": "## Personality\nVersion B MUTATED."},)
        history: list[dict[str, object]] = []

        with caplog.at_level(logging.INFO):
            # 1. Baseline
            d1 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-1",
                history=history, user_text="Turn 1", context_blocks=p_a,
            )
            history.extend([{"role": "user", "content": "Turn 1"}, {"role": "assistant", "content": d1.response_text}])

            # 2. Server eviction -> INFO server_eviction
            mark = len(caplog.records)
            d2 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-2",
                history=history, user_text="Turn 2", context_blocks=p_a,
            )
            eviction_events = _break_records(mark)
            assert len(eviction_events) == 1, f"{engine_case}: expected server_eviction event"
            level, data = eviction_events[0]
            assert level == logging.INFO
            assert data.get("code") == CMP_CACHE_BREAK_DETECTED
            assert data.get("kind") == "server_eviction"
            history.extend([{"role": "user", "content": "Turn 2"}, {"role": "assistant", "content": d2.response_text}])

            # 3. Re-warm
            d3 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-3",
                history=history, user_text="Turn 3", context_blocks=p_a,
            )
            history.extend([{"role": "user", "content": "Turn 3"}, {"role": "assistant", "content": d3.response_text}])

            # 4. tool_search load -> INFO expected_tools
            mark = len(caplog.records)
            d4 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-4",
                history=history, user_text="Load manifest tool", context_blocks=p_a,
            )
            tools_events = _break_records(mark)
            assert len(tools_events) == 1, f"{engine_case}: expected expected_tools event"
            level, data = tools_events[0]
            assert level == logging.INFO
            assert data.get("code") == CMP_CACHE_BREAK_DETECTED
            assert data.get("kind") == "expected_tools"
            history.extend(
                [
                    {"role": "user", "content": "Load manifest tool"},
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "call_ts_1",
                                "name": "tool_search",
                                "arguments": {"query": "select:workspace_manifest_read"},
                            }
                        ],
                    },
                    {
                        "role": "tool",
                        "tool_call_id": "call_ts_1",
                        "name": "tool_search",
                        "content": d4.tool_results[0].output,
                    },
                    {"role": "assistant", "content": d4.response_text},
                ]
            )

            canonical_after_ts = [
                *history,
                {
                    "role": "tool",
                    "tool_result": {
                        "tool_name": "tool_search",
                        "metadata": dict(d4.tool_results[0].metadata),
                        "output": d4.tool_results[0].output,
                    },
                },
            ]

            # 5. Re-warm
            d5 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-5",
                history=history, user_text="Turn 5", context_blocks=p_a,
                canonical_session_messages=canonical_after_ts,
            )
            history.extend([{"role": "user", "content": "Turn 5"}, {"role": "assistant", "content": d5.response_text}])
            canonical_after_ts = [*canonical_after_ts, {"role": "user", "content": "Turn 5"}, {"role": "assistant", "content": d5.response_text}]

            # 6. Client leading-prefix break -> WARNING client_break
            # Mutate the base system prompt directly so the leading prefix
            # changes on both local full-profile and cloud minimal-profile engines.
            mark = len(caplog.records)
            object.__setattr__(
                kernel._config,
                "system_prompt",
                f"{kernel._config.system_prompt}\nMUTATED_LEADING_PREFIX",
            )
            d6 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-6",
                history=history, user_text="Turn 6", context_blocks=p_b,
                canonical_session_messages=canonical_after_ts,
            )
            client_events = _break_records(mark)
            assert len(client_events) == 1, f"{engine_case}: expected client_break WARNING"
            level, data = client_events[0]
            assert level == logging.WARNING
            assert data.get("code") == CMP_CACHE_BREAK_DETECTED
            assert data.get("kind") == "client_break"
            assert data.get("first_changed")
            assert data.get("changed_categories")
            history.extend([{"role": "user", "content": "Turn 6"}, {"role": "assistant", "content": d6.response_text}])
            canonical_after_ts = [*canonical_after_ts, {"role": "user", "content": "Turn 6"}, {"role": "assistant", "content": d6.response_text}]

            # 7. Re-warm
            d7 = _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-7",
                history=history, user_text="Turn 7", context_blocks=p_b,
                canonical_session_messages=canonical_after_ts,
            )
            history.extend([{"role": "user", "content": "Turn 7"}, {"role": "assistant", "content": d7.response_text}])
            canonical_after_ts = [*canonical_after_ts, {"role": "user", "content": "Turn 7"}, {"role": "assistant", "content": d7.response_text}]

            # 8. Intentional baseline reset (compaction) -> suppressed
            mark = len(caplog.records)
            shared_prefix_meter().reset_baseline(session_id, reason="compaction")
            _run_turn(
                kernel, engine, store, session_id=session_id, request_id=f"b-{engine_case}-8",
                history=history, user_text="Turn 8", context_blocks=p_b,
                canonical_session_messages=canonical_after_ts,
            )
            assert _break_records(mark) == []
    finally:
        shared_prefix_meter().forget(session_id)
        with contextlib.suppress(Exception):
            clear_chat_request_context(engine)
        with contextlib.suppress(Exception):
            engine.close()


def test_approval_resume_include_bootstrap_parity_on_cloud(tmp_path: Path) -> None:
    """chat_resume must pass include_bootstrap identically to live turn_prompt on cloud engines."""
    workspace = _make_workspace(tmp_path)
    config = RuntimeConfig(
        engine_type="chatgpt",
        model="gpt-5.5",
        tools_workspace_root=str(workspace),
        session_start_date="2026-12-10",
    )
    engine = ChatGPTSubscriptionEngine(
        model="gpt-5.5",
        access_token=_KEY,
        account_id="acct-resume-parity",
        base_url="https://chatgpt.com/backend-api/codex",
    )
    try:
        builder = ContextBuilder(workspace_root=workspace)
        kernel = SimpleNamespace(_config=config, _engine=engine, _context_builder=builder)
        request_context = ChatRequestContext(
            request_id="req-resume-1",
            trace_id="trace-resume-1",
            session_id="sess-resume-1",
            mode="ask",
            approvals_pre_granted=False,
            session_start_date="2026-12-10",
            current_date="2026-12-10",
            workspace_root_present=True,
        )
        live_prompt = build_system_prompt_for_statuses(
            TurnPromptInput.from_kernel(
                kernel=kernel,
                request_context=request_context,
                learned_lessons=None,
                prompt_cache_enabled=True,
                pinned_current_date="2026-12-10",
                latest_user_content="Update src/app.py",
            ),
            (),
        )
        plan = SimpleNamespace(
            request_context=request_context,
            latest_user_content="Update src/app.py",
            prompt_cache_enabled=True,
        )
        brain_container = SimpleNamespace(
            stack=SimpleNamespace(
                config=config,
                engine=engine,
                router=SimpleNamespace(_context_builder=builder),
            )
        )
        resumed_prompt = _build_live_approval_system_prompt(
            plan,
            brain_container=brain_container,
            live_params={},
            tool_statuses=(),
        )
        assert str(resumed_prompt) == str(live_prompt)
    finally:
        with contextlib.suppress(Exception):
            engine.close()


def test_tool_screenshot_prefix_stays_append_only_until_batch_flush() -> None:
    """Multi-screenshot turns must stay append-only across #1..#16, pay 1 break at #17,
    and return to append-only on #18..#20 (reproducing sess_1797000837476_21b341752b0c).
    Computer-use stays append-only across #1..#4, flushes once at #5, then appends #6..#8."""
    from sidecar.ai.routing.preview_vision import (
        MAX_COMPUTER_PREVIEW_IMAGES,
        MAX_TURN_VISION_IMAGES,
        admit_preview,
        prepare_preview_messages,
    )
    from sidecar.ai.tools.models import ToolCallRequest

    png_b64 = (
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD"
        "/YURmXYAAAAASUVORK5CYII="
    )
    png_bytes = base64.b64decode(png_b64)
    engine = SimpleNamespace(capabilities={"vision": True})
    kernel = SimpleNamespace(
        _engine=engine,
        _config=RuntimeConfig(context_length=196_608, max_tokens=2048),
    )

    def _drive_tool(
        tool_id: str,
        action: str,
        total_shots: int,
        source_key: str,
    ) -> list[str]:
        descriptor = MCPToolDescriptor(
            name=tool_id,
            description="",
            input_schema={},
            side_effecting=(tool_id == "computer"),
            source_kind="builtin",
            server_name="electron_tool_bridge",
        )
        meter = PrefixStabilityMeter()
        runtime = LoopRuntime(request_id=f"req-{source_key}", session_id=source_key)
        history: list[dict[str, Any]] = [{"role": "user", "content": "Inspect the page."}]
        divergences: list[str] = []
        for idx in range(1, total_shots + 1):
            call_id = f"{tool_id}_shot_{idx}"
            call = ToolCallRequest(tool_id=tool_id, call_id=call_id, arguments={"action": action})
            result = MCPToolResult(
                tool_id,
                f"{tool_id} step {idx}\nPicture: 2 x 1",
                True,
                preview_image={
                    "call_id": call_id,
                    "mime_type": "image/png",
                    "width": 2,
                    "height": 1,
                    "data_base64": png_b64,
                    "byte_length": len(png_bytes),
                },
            )
            assert admit_preview(runtime, engine, call, result, descriptor)[0] == "queued"
            history.extend(
                [
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {"id": call_id, "name": tool_id, "arguments": {"action": action}}
                        ],
                    },
                    {
                        "role": "tool",
                        "name": tool_id,
                        "tool_call_id": call_id,
                        "content": f"{tool_id} step {idx}\nPicture: 2 x 1",
                    },
                ]
            )
            prepared, _ = prepare_preview_messages(
                kernel,
                runtime,
                history,
                system="You are Jenny.",
                tools=[{"name": tool_id}],
                max_tokens=2048,
                anchor_text="Inspect the page.",
            )
            obs = meter.observe(
                source_key,
                system_prompt="You are Jenny.",
                tool_schemas=[{"name": tool_id}],
                messages=prepared,
            )
            assert obs is not None
            divergences.append(obs.divergence)
        return divergences

    browser_divs = _drive_tool("browser", "screenshot", MAX_TURN_VISION_IMAGES + 4, "sess-browser")
    assert browser_divs[0] == DIVERGENCE_FIRST
    assert browser_divs[1:MAX_TURN_VISION_IMAGES] == [DIVERGENCE_APPEND] * (
        MAX_TURN_VISION_IMAGES - 1
    )
    assert browser_divs[MAX_TURN_VISION_IMAGES] == DIVERGENCE_BREAK
    assert browser_divs[MAX_TURN_VISION_IMAGES + 1 :] == [DIVERGENCE_APPEND] * 3

    computer_divs = _drive_tool("computer", "screenshot", MAX_COMPUTER_PREVIEW_IMAGES + 4, "sess-cu")
    assert computer_divs[0] == DIVERGENCE_FIRST
    assert computer_divs[1:MAX_COMPUTER_PREVIEW_IMAGES] == [DIVERGENCE_APPEND] * (
        MAX_COMPUTER_PREVIEW_IMAGES - 1
    )
    assert computer_divs[MAX_COMPUTER_PREVIEW_IMAGES] == DIVERGENCE_BREAK
    assert computer_divs[MAX_COMPUTER_PREVIEW_IMAGES + 1 :] == [DIVERGENCE_APPEND] * 3
