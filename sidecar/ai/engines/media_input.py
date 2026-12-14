"""Typed, bounded audio and video-still ingestion (row 143 S2, S3).

Electron decodes a picked clip once into 16 kHz mono PCM16 WAV and stores it in the
managed ``attachments/audio`` folder; a picked video becomes eight JPEG stills in the
managed ``attachments/video`` folder. This module is the sidecar's trust boundary for
those files: an identity-checked bounded read inside the managed root, then a strict
WAV header check with the standard library, or the image decoder for each still,
before anything is forwarded.
"""

from __future__ import annotations

import base64
import io
import unicodedata
import wave
from collections.abc import Sequence
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import Path
from typing import Any

from sidecar.ai.engines.base import VideoNote
from sidecar.ai.engines.managed_media_read import (
    ManagedFileKind,
    read_managed_file,
    resolve_managed_path,
)
from sidecar.ai.engines.vision_input import VisionImage, VisionInputError, vision_image_from_bytes

MAX_AUDIO_CLIPS = 2
MAX_AUDIO_CLIP_BYTES = 19_300_000  # 600 s of 16 kHz mono PCM16 plus the header
AUDIO_SAMPLE_RATE = 16_000
_PCM16_WIDTH = 2
WAV_HEADER_BYTES = 44
AUDIO_BYTES_PER_SECOND = AUDIO_SAMPLE_RATE * _PCM16_WIDTH
# Prompt cost of one clip: about 13 tokens a second plus 16 for its markers. The renderer's
# context meter (renderer-context-usage-model.js) uses the same 13 a second.
AUDIO_TOKENS_PER_SECOND = 13
AUDIO_MARKER_TOKENS = 16
MIN_AUDIO_DURATION_MS = 200
MAX_AUDIO_DURATION_MS = 600_000
# Video (S3). Electron's media worker writes 8 stills (owner decision D6), long side at most
# 768 px; these caps must equal services/attachment-asset-store.js and
# services/backend/managed-sidecar-attachments.js (tests/attachment-image-cap-parity.test.js).
MAX_VIDEOS = 1
MAX_VIDEO_STILLS = 16
MAX_VIDEO_STILL_BYTES = 2_097_152  # 2 MiB
MAX_VIDEO_STILL_TOTAL_BYTES = 20_000_000
MAX_VIDEO_STILL_EDGE = 768
MAX_VIDEO_DURATION_MS = 2 * 60 * 60 * 1000
_NOTE_NAME_CHARS = 80


class MediaInputError(ValueError):
    """A bounded, user-safe refusal raised at the audio trust boundary."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class AudioClip:
    """A validated WAV clip; raw data is deliberately absent from repr/logs."""

    duration_ms: int
    data: bytes = field(repr=False)

    @property
    def decoded_bytes(self) -> int:
        return len(self.data)

    @cached_property
    def _base64(self) -> str:
        return base64.b64encode(self.data).decode("ascii")

    def as_base64(self) -> str:
        return self._base64


_AUDIO_FILE = ManagedFileKind(
    kind="audio",
    max_bytes=MAX_AUDIO_CLIP_BYTES,
    size_reason="audio_bytes",
    error=MediaInputError,
)

_FORMAT_MESSAGE = "Audio attachment must be 16 kHz mono 16-bit WAV."


def audio_clip_from_bytes(data: bytes) -> AudioClip:
    """Validate one WAV payload: RIFF/WAVE, PCM16, mono, 16 kHz, 0.2 s to 10 min."""

    if not isinstance(data, (bytes, bytearray)):
        raise MediaInputError("audio_type", _FORMAT_MESSAGE)
    if len(data) > MAX_AUDIO_CLIP_BYTES:
        raise MediaInputError(
            "audio_bytes",
            f"Audio attachment exceeds the {MAX_AUDIO_CLIP_BYTES}-byte limit.",
        )
    if len(data) < WAV_HEADER_BYTES or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise MediaInputError("audio_signature", _FORMAT_MESSAGE)
    try:
        with wave.open(io.BytesIO(bytes(data)), "rb") as reader:
            channels = reader.getnchannels()
            sample_width = reader.getsampwidth()
            rate = reader.getframerate()
            compression = reader.getcomptype()
            frames = reader.getnframes()
            # The header's frame count is a claim: the samples must really be there.
            present = len(reader.readframes(frames)) if sample_width == _PCM16_WIDTH else -1
    except (wave.Error, EOFError, ValueError) as error:
        raise MediaInputError("audio_decode", _FORMAT_MESSAGE) from error
    if (channels, sample_width, rate, compression) != (1, _PCM16_WIDTH, AUDIO_SAMPLE_RATE, "NONE"):
        raise MediaInputError("audio_format", _FORMAT_MESSAGE)
    if present != frames * _PCM16_WIDTH:
        raise MediaInputError("audio_decode", _FORMAT_MESSAGE)
    duration_ms = (frames * 1000) // AUDIO_SAMPLE_RATE
    if duration_ms < MIN_AUDIO_DURATION_MS:
        raise MediaInputError("audio_short", "Audio attachment is too short to send.")
    if duration_ms > MAX_AUDIO_DURATION_MS:
        raise MediaInputError("audio_long", "Audio is longer than 10 minutes.")
    return AudioClip(duration_ms=duration_ms, data=bytes(data))


_VIDEO_STILL_FILE = ManagedFileKind(
    kind="video still",
    max_bytes=MAX_VIDEO_STILL_BYTES,
    size_reason="still_bytes",
    error=MediaInputError,
)


@dataclass(frozen=True)
class VideoStills:
    """A video's validated stills, in time order, and what its note says."""

    display_name: str
    duration_ms: int
    stills: tuple[VisionImage, ...] = field(repr=False)

    def note(self) -> VideoNote:
        return VideoNote(
            text=video_note_text(self.display_name, self.duration_ms, len(self.stills)),
            still_count=len(self.stills),
        )


def _visible(ch: str) -> str:
    category = unicodedata.category(ch)
    if category == "Cc":
        return " "
    return "" if category.startswith("C") else ch


def _note_name(display_name: Any) -> str:
    # The file name is the user's, but it reaches the prompt: one line, no quotes or
    # backslashes to break out of the note, no invisible characters (format, bidi, tag,
    # private-use or unassigned code points), bounded like the history note (80 chars).
    raw = display_name[:1024] if isinstance(display_name, str) else ""
    text = "".join(_visible(ch) for ch in raw).replace('"', "'").replace("\\", "/")
    text = " ".join(text.split())
    if len(text) > _NOTE_NAME_CHARS:
        text = text[: _NOTE_NAME_CHARS - 1] + "\u2026"
    return text or "video"


def _clock(duration_ms: Any) -> str:
    value = duration_ms if isinstance(duration_ms, int) and not isinstance(duration_ms, bool) else 0
    seconds = max(0, min(value, MAX_VIDEO_DURATION_MS)) // 1000
    hours, rest = divmod(seconds, 3600)
    minutes, secs = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def video_note_text(display_name: Any, duration_ms: Any, still_count: int) -> str:
    """The one line sent before a video's stills (row 143 S3, R8: no soundtrack)."""

    return (
        f"The last {still_count} images are stills from the video \"{_note_name(display_name)}\" "
        f"({_clock(duration_ms)}), evenly spaced and in order. Its sound is not included."
    )


def _load_still(path: str, managed_root: str | Path | None) -> VisionImage:
    resolved = resolve_managed_path(path, managed_root, _VIDEO_STILL_FILE)
    data = read_managed_file(resolved, _VIDEO_STILL_FILE)
    if not data.startswith(b"\xff\xd8\xff"):
        raise MediaInputError("still_format", "Video stills must be JPEG images.")
    try:
        image = vision_image_from_bytes(data, declared_mime_type="image/jpeg")
    except VisionInputError as error:
        raise MediaInputError(
            "still_decode", "A video still could not be decoded safely."
        ) from error
    if image.frame_count != 1 or max(image.width, image.height) > MAX_VIDEO_STILL_EDGE:
        raise MediaInputError(
            "still_dimensions", "A video still is larger than the still size limit."
        )
    return image


def load_video_stills(
    still_paths: Sequence[str],
    *,
    display_name: Any,
    duration_ms: Any,
    managed_root: str | Path | None,
) -> VideoStills:
    """Load one video's stills from the managed video root, each re-validated as an image."""

    if not 1 <= len(still_paths) <= MAX_VIDEO_STILLS:
        raise MediaInputError(
            "still_count", f"A video attachment must carry 1 to {MAX_VIDEO_STILLS} stills."
        )
    stills: list[VisionImage] = []
    total = 0
    for path in still_paths:
        image = _load_still(path, managed_root)
        total += image.decoded_bytes
        if total > MAX_VIDEO_STILL_TOTAL_BYTES:
            raise MediaInputError(
                "still_total_bytes",
                f"Video stills exceed the {MAX_VIDEO_STILL_TOTAL_BYTES}-byte limit.",
            )
        stills.append(image)
    is_int = isinstance(duration_ms, int) and not isinstance(duration_ms, bool)
    duration = duration_ms if is_int else 0
    return VideoStills(
        display_name=display_name if isinstance(display_name, str) else "",
        duration_ms=max(0, min(duration, MAX_VIDEO_DURATION_MS)),
        stills=tuple(stills),
    )


def load_audio_clip_path(
    path: str, *, managed_root: str | Path | None
) -> tuple[Path, AudioClip]:
    """Resolve inside the managed audio root, bounded-read, and validate one clip."""

    resolved = resolve_managed_path(path, managed_root, _AUDIO_FILE)
    return resolved, audio_clip_from_bytes(read_managed_file(resolved, _AUDIO_FILE))


__all__ = [
    "AUDIO_BYTES_PER_SECOND",
    "AUDIO_MARKER_TOKENS",
    "AUDIO_SAMPLE_RATE",
    "AUDIO_TOKENS_PER_SECOND",
    "MAX_AUDIO_CLIPS",
    "MAX_AUDIO_CLIP_BYTES",
    "MAX_AUDIO_DURATION_MS",
    "MAX_VIDEOS",
    "MAX_VIDEO_STILLS",
    "MAX_VIDEO_STILL_BYTES",
    "MAX_VIDEO_STILL_TOTAL_BYTES",
    "MIN_AUDIO_DURATION_MS",
    "WAV_HEADER_BYTES",
    "AudioClip",
    "MediaInputError",
    "VideoStills",
    "audio_clip_from_bytes",
    "load_audio_clip_path",
    "load_video_stills",
    "video_note_text",
]
