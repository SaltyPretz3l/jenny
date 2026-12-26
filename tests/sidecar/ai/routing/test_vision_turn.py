from __future__ import annotations

import base64
from types import SimpleNamespace

import pytest

from sidecar.ai.context.compaction_window import (
    MID_TURN_ANSWERED_TASK_PREFIX,
    MID_TURN_TASK_STUB,
)
from sidecar.ai.context.messages import compact_semantic_messages, sanitize_semantic_message
from sidecar.ai.engines.base import ModelModality
from sidecar.ai.engines.media_input import AudioClip
from sidecar.ai.engines.vision_input import VisionImage
from sidecar.ai.engines.vllm_engine import VLLMEngine
from sidecar.ai.routing.vision_turn import (
    AUDIO_REFUSAL_MESSAGE,
    VisionAnchorError,
    audio_token_surcharge,
    current_turn_anchor_index,
    engine_messages_with_vision_degradation,
    engine_supports_audio,
    engine_supports_vision,
    image_token_limit,
    vision_token_surcharge,
)


def _image(width: int = 64, height: int = 48) -> VisionImage:
    return VisionImage(
        mime_type="image/png",
        width=width,
        height=height,
        frame_count=1,
        data=b"image-bytes",
    )


def test_current_turn_anchor_index_picks_last_non_empty_user_row() -> None:
    messages = [
        {"role": "user", "content": "older"},
        {"role": "user", "content": "   "},
        {"role": "user", "content": "current"},
        {"role": "assistant", "content": "trailing assistant"},
        {"role": "tool", "content": "trailing tool"},
    ]

    assert current_turn_anchor_index(messages) == 2


def test_current_turn_anchor_index_returns_none_without_eligible_user_row() -> None:
    assert current_turn_anchor_index(
        [
            {"role": "assistant", "content": "answer"},
            {"role": "user", "content": ""},
            {"role": "user", "content": None},
        ]
    ) is None


@pytest.mark.parametrize(
    ("messages", "anchor_text", "expected"),
    [
        ([{"role": "user", "content": "target"}], "target", 0),
        (
            [
                {"role": "user", "content": "target"},
                {"role": "assistant", "content": "between"},
                {"role": "user", "content": "target"},
            ],
            "target",
            2,
        ),
        ([{"role": "user", "content": "target"}], "missing", None),
        ([{"role": "user", "content": "hi"}], " hi ", 0),
        ([{"role": "user", "content": "hi"}], "Hi", None),
    ],
)
def test_current_turn_anchor_index_matches_exact_anchor_text(
    messages: list[dict[str, object]],
    anchor_text: str,
    expected: int | None,
) -> None:
    assert current_turn_anchor_index(messages, anchor_text=anchor_text) == expected


def test_current_turn_anchor_index_accepts_mid_turn_task_stub() -> None:
    # Mid-turn compaction replaces an oversized prompt row with the pin stub;
    # later loop nudges are user rows too, so the stub must still win.
    messages = [
        {"role": "system", "content": "summary"},
        {"role": "user", "content": MID_TURN_TASK_STUB},
        {"role": "assistant", "content": "calling a tool"},
        {"role": "user", "content": "Continue with the tools available."},
    ]

    assert current_turn_anchor_index(messages, anchor_text="original prompt") == 1
    assert current_turn_anchor_index(messages) == 3


def test_current_turn_anchor_index_matches_the_answered_task_prefix() -> None:
    messages = [
        {"role": "system", "content": "summary"},
        {"role": "user", "content": MID_TURN_ANSWERED_TASK_PREFIX + "original prompt"},
        {"role": "assistant", "content": "calling a tool"},
        {"role": "user", "content": "Continue with the tools available."},
    ]

    assert current_turn_anchor_index(messages, anchor_text="original prompt") == 1
    assert current_turn_anchor_index(messages, anchor_text="another prompt") is None


def test_semantic_compaction_drops_vision_images_and_image_bytes() -> None:
    image = _image()
    encoded = base64.b64encode(image.data).decode("ascii")
    row = {"role": "user", "content": "describe", "images": [image]}

    sanitized = sanitize_semantic_message(row)
    compacted = compact_semantic_messages([row])

    assert sanitized is not None and "images" not in sanitized
    assert compacted and "images" not in compacted[0]
    assert encoded not in repr((sanitized, compacted))


@pytest.mark.parametrize(
    ("width", "height", "expected"),
    [(64, 48, 85), (512, 384, 328), (1024, 1024, 1748), (10_000, 10_000, 4096)],
)
def test_vision_token_surcharge(width: int, height: int, expected: int) -> None:
    assert vision_token_surcharge((_image(width, height),)) == expected
    assert vision_token_surcharge((_image(width, height),), 1024) == min(expected, 1024)


def test_image_token_limit_is_the_engines_own() -> None:
    engine = VLLMEngine(host="http://127.0.0.1:8133")
    assert image_token_limit(engine) == 4096
    engine._served_props_ok = True  # llama-server answered /props
    assert image_token_limit(engine) == 1024
    assert image_token_limit(SimpleNamespace()) == 4096
    assert image_token_limit(SimpleNamespace(image_token_limit="many")) == 4096


def test_vision_token_surcharge_is_zero_without_images() -> None:
    assert vision_token_surcharge(()) == 0


def test_engine_supports_vision_via_modalities_or_capabilities() -> None:
    assert engine_supports_vision(
        SimpleNamespace(supported_modalities={ModelModality.VISION}, capabilities={})
    )
    assert engine_supports_vision(
        SimpleNamespace(supported_modalities=set(), capabilities={"vision": True})
    )
    assert not engine_supports_vision(
        SimpleNamespace(supported_modalities={ModelModality.TEXT}, capabilities={"vision": False})
    )


# Astra B5 review: the anchor must survive a prefixed stub and a prefixed prompt.
def test_current_turn_anchor_index_matches_a_prefixed_stub() -> None:
    from sidecar.ai.context.compaction_window import (
        MID_TURN_ANSWERED_TASK_PREFIX,
        MID_TURN_TASK_STUB,
    )

    messages = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": MID_TURN_ANSWERED_TASK_PREFIX + MID_TURN_TASK_STUB},
        {"role": "assistant", "content": "ok"},
        {"role": "user", "content": "corrective"},
    ]
    assert current_turn_anchor_index(messages, anchor_text="Build M4") == 1


def _clip(duration_ms: int = 1000) -> AudioClip:
    return AudioClip(duration_ms=duration_ms, data=b"RIFF-wav-bytes")


def test_engine_supports_audio_via_modalities_or_capabilities() -> None:
    assert engine_supports_audio(
        SimpleNamespace(supported_modalities={ModelModality.AUDIO}, capabilities={})
    )
    assert engine_supports_audio(
        SimpleNamespace(supported_modalities=set(), capabilities={"audio": True})
    )
    assert not engine_supports_audio(
        SimpleNamespace(supported_modalities={ModelModality.VISION}, capabilities={"vision": True})
    )
    assert not engine_supports_audio(SimpleNamespace())
    assert AUDIO_REFUSAL_MESSAGE == "The active model does not support audio attachments."


@pytest.mark.parametrize(
    ("durations", "expected"),
    [((), 0), ((1000,), 13 + 16), ((1500,), 20 + 16), ((1000, 2000), (13 + 16) + (26 + 16))],
)
def test_audio_token_surcharge(durations: tuple[int, ...], expected: int) -> None:
    assert audio_token_surcharge(tuple(_clip(ms) for ms in durations)) == expected


def _recording_builder(seen: list[dict[str, object]], *, lose_anchor: bool = False):
    def build(messages: object, *, primary_system_text: str, **kwargs: object) -> list[object]:
        seen.append(dict(kwargs))
        if lose_anchor and kwargs:
            raise VisionAnchorError("anchor lost")
        return []

    return build


def test_degradation_passes_audio_through_to_the_builder() -> None:
    seen: list[dict[str, object]] = []
    clip = _clip()
    runtime = SimpleNamespace(request_context=SimpleNamespace(audio_clips=(clip,)))

    engine_messages_with_vision_degradation(
        _recording_builder(seen),
        [],
        primary_system_text="",
        vision_images=(),
        vision_anchor_text="describe",
        runtime=runtime,
        on_anchor_lost=lambda *_a: None,
    )

    assert seen == [{"vision_anchor_text": "describe", "audio_clips": (clip,)}]


def test_degradation_without_media_passes_no_extra_keywords() -> None:
    seen: list[dict[str, object]] = []

    engine_messages_with_vision_degradation(
        _recording_builder(seen),
        [],
        primary_system_text="",
        vision_images=(),
        vision_anchor_text="",
        runtime=SimpleNamespace(request_context=SimpleNamespace(audio_clips=())),
        on_anchor_lost=lambda *_a: None,
    )

    assert seen == [{}]


def test_lost_anchor_drops_audio_with_the_images_after_generation_one() -> None:
    seen: list[dict[str, object]] = []
    lost: list[tuple[int, int]] = []
    runtime = SimpleNamespace(
        current_iteration=2, request_context=SimpleNamespace(audio_clips=(_clip(),))
    )

    engine_messages_with_vision_degradation(
        _recording_builder(seen, lose_anchor=True),
        [],
        primary_system_text="",
        vision_images=(_image(),),
        vision_anchor_text="x",
        runtime=runtime,
        on_anchor_lost=lambda iteration, count: lost.append((iteration, count)),
    )

    assert seen[-1] == {}, "the retry carries neither images nor audio"
    assert lost == [(2, 2)]


def test_lost_anchor_on_the_first_generation_fails_closed_for_audio() -> None:
    runtime = SimpleNamespace(
        current_iteration=1, request_context=SimpleNamespace(audio_clips=(_clip(),))
    )

    with pytest.raises(VisionAnchorError):
        engine_messages_with_vision_degradation(
            _recording_builder([], lose_anchor=True),
            [],
            primary_system_text="",
            vision_images=(),
            vision_anchor_text="x",
            runtime=runtime,
            on_anchor_lost=lambda *_a: None,
        )
