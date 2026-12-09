"""Typed, bounded audio ingestion for models that take audio (row 143 S2).

Electron decodes a picked clip once into 16 kHz mono PCM16 WAV and stores it in the
managed ``attachments/audio`` folder. This module is the sidecar's trust boundary
for those files: an identity-checked bounded read inside the managed root, then a
strict WAV header check with the standard library before anything is forwarded.
"""

from __future__ import annotations

import base64
import io
import wave
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import Path

from sidecar.ai.engines.managed_media_read import (
    ManagedFileKind,
    read_managed_file,
    resolve_managed_path,
)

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
    "MIN_AUDIO_DURATION_MS",
    "WAV_HEADER_BYTES",
    "AudioClip",
    "MediaInputError",
    "audio_clip_from_bytes",
    "load_audio_clip_path",
]
