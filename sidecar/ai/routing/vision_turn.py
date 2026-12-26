"""Pure helpers for attaching current-turn images to routed engine messages."""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any, cast

from sidecar.ai.context.compaction_window import (
    MID_TURN_ANSWERED_TASK_PREFIX,
    MID_TURN_TASK_STUB,
)
from sidecar.ai.engines.base import BaseEngine, ModelModality
from sidecar.ai.engines.vision_input import VisionImage

if TYPE_CHECKING:
    from sidecar.ai.engines.base import EngineMessage
    from sidecar.ai.engines.media_input import AudioClip

VISION_REFUSAL_MESSAGE = "The active model does not support image attachments."
VISION_ANCHOR_MESSAGE = "Image attachments could not be attached to this turn."
AUDIO_REFUSAL_MESSAGE = "The active model does not support audio attachments."
AUDIO_ANCHOR_MESSAGE = "Audio attachments could not be attached to this turn."
VIDEO_REFUSAL_MESSAGE = "The active model does not support video attachments."
VIDEO_ANCHOR_MESSAGE = "Video attachments could not be attached to this turn."
VIDEO_TOTAL_MESSAGE = (
    "The images and video stills are too large to send together. Remove some images."
)


class VisionAnchorError(ValueError):
    """Raised when current-turn images have no eligible user-message anchor."""


def engine_supports_vision(engine: Any) -> bool:
    supported_modalities = cast(
        set[ModelModality],
        getattr(engine, "supported_modalities", set()),
    )
    if ModelModality.VISION in supported_modalities:
        return True
    capabilities = getattr(engine, "capabilities", {})
    return isinstance(capabilities, dict) and capabilities.get("vision") is True


def engine_supports_audio(engine: Any) -> bool:
    supported_modalities = cast(
        set[ModelModality],
        getattr(engine, "supported_modalities", set()),
    )
    if ModelModality.AUDIO in supported_modalities:
        return True
    capabilities = getattr(engine, "capabilities", {})
    return isinstance(capabilities, dict) and capabilities.get("audio") is True


def current_turn_anchor_index(
    messages: Sequence[Mapping[str, Any]],
    *,
    anchor_text: str | None = None,
) -> int | None:
    """Newest user row carrying the turn's prompt (or the pin stub mid-turn
    compaction leaves in its place); without a known prompt, the last
    non-empty user row."""

    normalized_anchor = str(anchor_text or "").strip()
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        content = message.get("content")
        if str(message.get("role") or "").strip().lower() != "user" or message.get("steer"):
            continue  # a steered message (row 180) never carries the turn's own images
        if not isinstance(content, str):
            continue
        # A pin answered in-turn carries the prefix; compare the bare text so a
        # prefixed prompt or stub still anchors on every later pass.
        text = content.strip().removeprefix(MID_TURN_ANSWERED_TASK_PREFIX).strip()
        if normalized_anchor:
            if text in {normalized_anchor, MID_TURN_TASK_STUB}:
                return index
        elif text:
            return index
    return None


def engine_messages_with_vision_degradation(  # noqa: PLR0913
    build_messages: Any,
    messages: list[dict[str, object]],
    *,
    primary_system_text: str,
    vision_images: Sequence[VisionImage],
    vision_anchor_text: str,
    runtime: Any,
    on_anchor_lost: Callable[[int, int], None],
) -> list[EngineMessage]:
    """Fail closed on generation one, then drop images and audio if compaction lost the anchor."""

    request_context = getattr(runtime, "request_context", None)
    raw_audio = getattr(request_context, "audio_clips", ())
    audio_clips = tuple(raw_audio) if isinstance(raw_audio, (tuple, list)) else ()
    video_note = getattr(request_context, "video_note", None)
    media: dict[str, object] = {}
    if vision_images:
        media["vision_images"] = vision_images
        if video_note is not None:
            media["video_note"] = video_note
    if vision_images or audio_clips:
        media["vision_anchor_text"] = vision_anchor_text
    if audio_clips:
        media["audio_clips"] = audio_clips
    try:
        return build_messages(messages, primary_system_text=primary_system_text, **media)
    except VisionAnchorError:
        iteration = int(getattr(runtime, "current_iteration", 0) or 0)
        if iteration <= 0:
            iteration = int(getattr(runtime, "iteration_base", 0) or 0) + 1
        if iteration <= 1:
            raise
    on_anchor_lost(iteration, len(vision_images) + len(audio_clips))
    return build_messages(messages, primary_system_text=primary_system_text)


# Measured on llama-server (gate 2026-12-23): a 512x384 picture took about 330 tokens.
IMAGE_PIXELS_PER_TOKEN = 600
MIN_IMAGE_TOKENS = 85


def image_token_limit(engine: Any) -> int:
    """The most tokens one picture takes on ``engine``."""
    limit = getattr(engine, "image_token_limit", None)
    if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0:
        return limit
    return BaseEngine.image_token_limit


def vision_token_surcharge(
    vision_images: Sequence[VisionImage], limit: int = BaseEngine.image_token_limit
) -> int:
    """Prompt tokens the pictures add: by size, each at most ``limit``."""
    total = 0
    for image in vision_images:
        tokens = math.ceil(image.width * image.height / IMAGE_PIXELS_PER_TOKEN)
        total += min(max(tokens, MIN_IMAGE_TOKENS), limit)
    return total


def audio_token_surcharge(audio_clips: Sequence[AudioClip]) -> int:
    """Prompt tokens a clip adds: about 13 a second plus a fixed 16 for its markers."""
    # Loads on first audio use, so server startup does not import it (startup budget).
    from sidecar.ai.engines.media_input import AUDIO_MARKER_TOKENS, AUDIO_TOKENS_PER_SECOND

    return sum(
        -(-clip.duration_ms * AUDIO_TOKENS_PER_SECOND // 1000) + AUDIO_MARKER_TOKENS
        for clip in audio_clips
    )
