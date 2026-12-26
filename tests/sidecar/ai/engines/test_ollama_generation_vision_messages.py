from __future__ import annotations

import io

import pytest

from sidecar.ai.engines import vision_input
from sidecar.ai.engines.base import EMPTY_ASSISTANT_CONTENT_PLACEHOLDER, VideoNote
from sidecar.ai.engines.media_input import AudioClip
from sidecar.ai.engines.ollama import OllamaEngine
from sidecar.ai.engines.vision_input import VisionImage, VisionInputError


def test_build_messages_translates_only_attached_row_images_to_base64() -> None:
    image = VisionImage(
        mime_type="image/png",
        width=64,
        height=48,
        frame_count=1,
        data=b"vision-payload",
    )
    result = OllamaEngine._build_messages(
        "",
        "",
        [
            {"role": "user", "content": "older"},
            {"role": "user", "content": "describe this", "images": [image]},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": "call-1", "name": "read_file", "arguments": {"path": "a.txt"}}
                ],
            },
        ],
    )

    assert "images" not in result[0]
    assert result[1]["images"] == [image.as_base64()]
    assert "images" not in result[2]
    assert result[2]["tool_calls"] == [
        {"function": {"name": "read_file", "arguments": {"path": "a.txt"}}}
    ]


def test_build_messages_skips_invalid_image_entries() -> None:
    image = VisionImage(
        mime_type="image/png",
        width=64,
        height=48,
        frame_count=1,
        data=b"vision-payload",
    )

    mixed = OllamaEngine._build_messages(
        "",
        "",
        [{"role": "user", "content": "describe this", "images": ["invalid", image]}],
    )
    all_invalid = OllamaEngine._build_messages(
        "",
        "",
        [{"role": "user", "content": "describe this", "images": ["invalid", object()]}],
    )

    assert mixed[0]["images"] == [image.as_base64()]
    assert "images" not in all_invalid[0]


def test_build_messages_drops_the_empty_content_placeholder_from_tool_call_rows() -> None:
    # Owner session 2026-09-19: shipped as assistant text, the backfilled
    # placeholder is a few-shot pattern the model imitates as its own reply.
    result = OllamaEngine._build_messages(
        prompt="",
        system="",
        messages=[
            {
                "role": "assistant",
                "content": EMPTY_ASSISTANT_CONTENT_PLACEHOLDER,
                "tool_calls": [{"name": "read_file", "arguments": {"path": "a.md"}}],
            },
            # No tool calls: the row is only the placeholder, and a provider
            # that rejects empty assistant content still needs it.
            {"role": "assistant", "content": EMPTY_ASSISTANT_CONTENT_PLACEHOLDER},
        ],
    )

    assert result[0]["content"] == ""
    assert result[0]["tool_calls"] == [
        {"function": {"name": "read_file", "arguments": {"path": "a.md"}}}
    ]
    assert result[1]["content"] == EMPTY_ASSISTANT_CONTENT_PLACEHOLDER


def test_build_messages_ignores_the_audio_key() -> None:
    clip = AudioClip(duration_ms=1000, data=b"RIFF-clip")
    rows = [{"role": "user", "content": "transcribe"}]

    with_audio = OllamaEngine._build_messages(
        "", "", [{**rows[0], "audio": [clip]}]
    )

    assert with_audio == OllamaEngine._build_messages("", "", rows)
    assert "audio" not in with_audio[0]


def _jpeg(data: bytes) -> VisionImage:
    return VisionImage(mime_type="image/jpeg", width=8, height=8, frame_count=1, data=data)


def test_build_messages_appends_the_video_note_as_the_last_line_of_content() -> None:
    hand, still_a, still_b = _jpeg(b"hand"), _jpeg(b"a"), _jpeg(b"b")
    note = VideoNote("NOTE", 2)

    with_text = OllamaEngine._build_messages(
        "",
        "",
        [
            {
                "role": "user",
                "content": "what happens",
                "images": [hand, still_a, still_b],
                "video_note": note,
            }
        ],
    )

    assert with_text[0]["content"] == "what happens\n\nNOTE"
    assert with_text[0]["images"] == [hand.as_base64(), still_a.as_base64(), still_b.as_base64()]


def test_build_messages_ignores_a_video_note_that_cannot_split() -> None:
    row = {"role": "user", "content": "look", "images": [_jpeg(b"hand"), _jpeg(b"a")]}

    assert OllamaEngine._build_messages(
        "", "", [{**row, "video_note": VideoNote("NOTE", 3)}]
    ) == OllamaEngine._build_messages("", "", [row])


@pytest.mark.parametrize(("limit", "refused"), [(40_000, False), (100, True)])
def test_a_converted_still_stays_under_the_image_limit(
    monkeypatch: pytest.MonkeyPatch, limit: int, refused: bool
) -> None:
    """JB-396: the JPEG a WebP, GIF or BMP is sent as is held to the same limit as the file."""
    image_module = pytest.importorskip("PIL.Image")
    noise = image_module.effect_noise((256, 256), 90).convert("RGB")
    out = io.BytesIO()
    noise.save(out, "WEBP", quality=1)
    data = out.getvalue()
    first = io.BytesIO()
    noise.save(first, "JPEG", quality=vision_input._STILL_JPEG_QUALITIES[0])
    assert first.tell() > 100
    monkeypatch.setattr(vision_input, "MAX_VISION_IMAGE_BYTES", limit)
    if refused:
        with pytest.raises(VisionInputError) as raised:
            vision_input._sent_form(image_module, data, "image/webp", "WEBP")
        assert raised.value.reason == "image_bytes"
        return
    sent, mime = vision_input._sent_form(image_module, data, "image/webp", "WEBP")
    assert (mime, len(sent) <= limit) == ("image/jpeg", True)
