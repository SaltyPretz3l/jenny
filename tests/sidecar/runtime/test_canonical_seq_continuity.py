"""W2-30-F07: one request-owned canonical sequence for the whole turn.

The dispatcher owns ``canonical_seq_state``; the router turn, the approval
requested/resolved emissions, the resume runtime, and the terminal decision
serializer must all advance that one counter. Pre-fix, router/resume/render
each restarted at zero, so an approval resume re-issued duplicate seq values
(and event ids derived from them) within a single turn.
"""

from __future__ import annotations

import dataclasses
import tempfile
from pathlib import Path

import pytest

from sidecar.ai.context.session_messages import (
    OWNER_GUIDANCE_PREAMBLE,
    SESSION_MESSAGE_PREAMBLE,
    render_session_message_content,
)
from sidecar.ai.feature_flags import FEATURE_CANONICAL_TURN_EVENTS
from sidecar.ai.routing.router import ChatDecision
from sidecar.protocol import TURN_EVENT_METHOD
from sidecar.runtime import helper_activity
from sidecar.runtime.chat import (
    build_chat_send_response,
    resume_chat_send_response_from_approval_plan,
)
from sidecar.runtime.helper_activity import register_helper_sink
from tests.sidecar.ai.routing.test_replay_blanket_approval import (
    SimpleNamespace,
    ToolPolicySnapshot,
    _build_replay_router,
    _read_then_write_file_script,
)
from tests.sidecar.runtime.test_chat import _build_brain_container, _StreamingTextRouter


def _turn_event_seqs(messages: list[dict[str, object]]) -> list[int]:
    return [
        int(message["params"]["seq"])  # type: ignore[index, call-overload]
        for message in messages
        if isinstance(message, dict) and message.get("method") == TURN_EVENT_METHOD
    ]


def test_router_turn_continues_the_request_owned_canonical_seq() -> None:
    decision = ChatDecision(
        thinking_text=None,
        response_text="Ready.",
        approval_request=None,
        tool_results=(),
    )
    container = _build_brain_container(
        decision,
        feature_flags={FEATURE_CANONICAL_TURN_EVENTS: True},
    )
    written: list[dict[str, object]] = []
    seq_state = {"seq": 5}

    response = build_chat_send_response(
        "msg-seq",
        {
            "request_id": "req-seq-router",
            "messages": [{"role": "user", "content": "hello"}],
        },
        approvals_pre_granted=True,
        brain_container=container,
        invalid_params_code=-32602,
        stream_notifications=True,
        notification_writer=written.append,
        canonical_seq_state=seq_state,
    )

    seqs = _turn_event_seqs([*written, *(response.notifications or [])])
    assert seqs, "expected canonical turn events"
    assert min(seqs) == 6, "router turn must continue after the injected floor"
    assert seqs == sorted(seqs)
    assert len(set(seqs)) == len(seqs)
    assert seq_state["seq"] == max(seqs), "shared state must record consumed seqs"


def test_approval_resume_continues_the_request_owned_canonical_seq(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "notes.md").write_text("before approval", encoding="utf-8")
    router = _build_replay_router(
        tmp_path,
        snapshot=ToolPolicySnapshot.empty(),
        script_path=_read_then_write_file_script(tmp_path),
    )
    prompt = "Read notes.md, then update it with a short greeting."
    messages = [{"role": "user", "content": prompt}]
    decision = router.build_chat_decision(
        request_id="req-seq-resume",
        messages=messages,
        latest_user_content=prompt,
        mode="assist",
        approvals_pre_granted=False,
    )
    assert decision.approval_plan is not None
    resume_config = dataclasses.replace(
        router._config,  # harness config injection
        feature_flags={
            **(router._config.feature_flags or {}),
            FEATURE_CANONICAL_TURN_EVENTS: True,
        },
    )
    brain_container = SimpleNamespace(
        stack=SimpleNamespace(
            config=resume_config,
            engine=router._engine,
            router=router,
            tool_observations=None,
        ),
        subprocess_manager=None,
    )
    written: list[dict[str, object]] = []
    seq_state = {"seq": 40}

    response = resume_chat_send_response_from_approval_plan(
        decision.approval_plan,
        brain_container=brain_container,
        live_params={"messages": messages},
        canonical_session_messages=[],
        stream_notifications=True,
        notification_writer=written.append,
        canonical_seq_state=seq_state,
    )

    seqs = _turn_event_seqs([*written, *(response.notifications or [])])
    assert seqs, "expected canonical turn events on resume"
    assert min(seqs) == 41, "resume must continue, never restart at 1"
    assert seqs == sorted(seqs)
    assert len(set(seqs)) == len(seqs)
    assert seq_state["seq"] == max(seqs)


class _CapturingTextRouter(_StreamingTextRouter):
    """Streams one token through the turn's real runtime and keeps the request context."""

    request_context: object = None

    def build_chat_decision(self, **kwargs: object) -> ChatDecision:
        self.request_context = kwargs["request_context"]
        # How a message the parent sent this session renders inside the request (row 257 1D).
        envelope = {"kind": "user_message", "source_session_id": "sess_parent",
                    "destination_session_id": "sess_helper", "body": "also count them"}
        rendered = render_session_message_content({"session_message": envelope}) or ""
        self.parent_message_preamble = rendered.split("\n", 1)[0]
        return super().build_chat_decision(**kwargs)


_HELPER_EXECUTION_CONTEXT = {
    "schema_version": 1, "authority_revision": "rev_1", "project_id": "project_alpha",
    "root_path": str(Path(tempfile.gettempdir()).resolve()), "root_id": "root_1234567890abcdef12345678", "root_revision": 1,
    "device_id": None, "inode": None, "tool_policy_snapshot": {"version": 1},
    "knowledge_roots": [],
}


def _stream_request(extra_params: dict[str, object]) -> tuple[_CapturingTextRouter, list[dict]]:
    container = _build_brain_container(ChatDecision(
        thinking_text=None, response_text="unused", approval_request=None, tool_results=(),
    ))
    router = _CapturingTextRouter()
    container.stack.router = router
    written: list[dict] = []
    build_chat_send_response(
        "msg-helper",
        {"request_id": "req-helper", "messages": [{"role": "user", "content": "look"}],
         **extra_params},
        approvals_pre_granted=False,
        brain_container=container,
        invalid_params_code=-32602,
        stream_notifications=True,
        notification_writer=written.append,
    )
    return router, written


def test_a_helper_request_feeds_its_parents_sink_and_still_writes_its_own_stream() -> None:
    fed: list[object] = []
    unregister = register_helper_sink("req-delegating", "call_3", 2, fed.append)
    try:
        router, written = _stream_request({
            "session_id": "sess_helper",
            "execution_context": _HELPER_EXECUTION_CONTEXT,
            "runtime_helper": {
                "schema_version": 1, "parent_request_id": "req-delegating",
                "parent_session_id": "sess_parent", "tool_call_id": "call_3",
                "ordinal": 2, "count": 3, "title": None,
            },
        })
    finally:
        unregister()

    assert [type(event).__name__ for event in fed] == ["TokenDeltaEvent"]
    assert [item["method"] for item in written if item["method"] == "chat.token"] == ["chat.token"]
    context = router.request_context
    assert context.agent_surface == "sub_agent" and context.read_only is True
    assert context.agent_id == "helper@req-helper"
    # The parent's messages to this helper read as guidance only inside its own request.
    assert router.parent_message_preamble == OWNER_GUIDANCE_PREAMBLE
    assert render_session_message_content({"session_message": {
        "kind": "user_message", "source_session_id": "sess_parent", "destination_session_id": "sess_helper",
        "body": "x"}}).startswith(SESSION_MESSAGE_PREAMBLE)


def test_a_request_without_runtime_helper_never_consults_a_sink(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    consulted: list[tuple] = []
    monkeypatch.setattr(
        helper_activity, "feed_helper_sink", lambda *args: consulted.append(args),
    )
    fed: list[object] = []
    unregister = register_helper_sink("req-helper", "call_3", 1, fed.append)
    try:
        router, written = _stream_request({})
    finally:
        unregister()

    assert consulted == [] and fed == []
    assert [item["method"] for item in written if item["method"] == "chat.token"] == ["chat.token"]
    assert router.request_context.agent_surface == "main"
    assert router.parent_message_preamble == SESSION_MESSAGE_PREAMBLE
