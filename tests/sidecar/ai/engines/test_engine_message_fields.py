"""W1: resolve the EngineMessage lie by DELETING the dead declared fields.

`EngineMessage` declares `is_error`, `error_code`, and `metadata`, but
`engine_messages()` never populates them and no engine serializer reads them
(verified by repo grep at wave start). With the W1 envelope, everything the
model needs rides `content`; the dead declarations would keep implying a wire
channel that does not exist. Pin the closed field set so a future engine
cannot quietly start depending on fields the builder never fills.
`images` and `audio` are filled by `engine_messages()` on the anchored user row
when the request context carries vision images or audio clips; `video_note` (row
143 S3) beside `images` when the last of them are a video's stills, and every
serializer reads it.

Row 166 brought `is_error` back under that same rule: `engine_messages()` now
copies it from a failed tool row and the Anthropic Messages serializer sends it
as the API's `is_error` flag. `error_code` and `metadata` stay deleted.
"""

from __future__ import annotations

from sidecar.ai.engines.base import EngineMessage, EngineToolCall


def test_engine_message_declares_exactly_the_fields_the_builder_fills() -> None:
    assert set(EngineMessage.__annotations__) == {
        "role",
        "content",
        "tool_calls",
        "tool_call_id",
        "name",
        "images",
        "audio",
        "video_note",
        "is_error",
    }


def test_engine_tool_call_shape_is_unchanged() -> None:
    assert set(EngineToolCall.__annotations__) == {
        "id",
        "call_id",
        "name",
        "tool_id",
        "arguments",
    }
