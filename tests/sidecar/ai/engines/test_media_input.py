"""Trust-boundary tests for audio clips (row 143 S2): WAV header checks and the managed read."""

from __future__ import annotations

import io
import os
import wave
from pathlib import Path

import pytest

from sidecar.ai.engines import managed_media_read
from sidecar.ai.engines.media_input import (
    MAX_AUDIO_CLIP_BYTES,
    MAX_AUDIO_CLIPS,
    AudioClip,
    MediaInputError,
    audio_clip_from_bytes,
    load_audio_clip_path,
)
from tests.sidecar._platform_skips import requires_file_symlinks


def _wav(
    seconds: float = 1.0,
    *,
    channels: int = 1,
    rate: int = 16_000,
    width: int = 2,
) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(width)
        writer.setframerate(rate)
        writer.writeframes(b"\x00" * (int(rate * seconds) * channels * width))
    return buffer.getvalue()


def _reason(data: bytes) -> str:
    with pytest.raises(MediaInputError) as raised:
        audio_clip_from_bytes(data)
    return raised.value.reason


def test_a_valid_one_second_clip_reports_its_own_duration() -> None:
    clip = audio_clip_from_bytes(_wav(1.0))

    assert clip.duration_ms == 1000
    assert clip.decoded_bytes == len(_wav(1.0))
    assert clip.as_base64().startswith("UklGR")  # "RIFF"
    assert MAX_AUDIO_CLIPS == 2


def test_clip_repr_never_carries_the_audio_data() -> None:
    clip = audio_clip_from_bytes(_wav(1.0))

    assert clip.as_base64()[:12] not in repr(clip)
    assert "RIFF" not in repr(clip)
    assert "duration_ms=1000" in repr(clip)


@pytest.mark.parametrize(
    ("data", "reason"),
    [
        (_wav(1.0, channels=2), "audio_format"),
        (_wav(1.0, rate=44_100), "audio_format"),
        (_wav(1.0, width=1), "audio_format"),
        (_wav(0.1), "audio_short"),
        (_wav(601.0), "audio_long"),
        (b"ID3" + b"\x00" * 200, "audio_signature"),
        (b"RIFF\x00\x00\x00\x00WAVE" + b"\x00" * 10, "audio_signature"),
    ],
    ids=["stereo", "44k", "8bit", "too_short", "too_long", "not_riff", "tiny_header"],
)
def test_a_clip_that_is_not_16k_mono_pcm16_in_range_is_refused(
    data: bytes, reason: str
) -> None:
    assert _reason(data) == reason


def test_a_clip_over_the_byte_cap_is_refused_before_parsing() -> None:
    assert _reason(b"RIFF" + b"\x00" * MAX_AUDIO_CLIP_BYTES) == "audio_bytes"


def test_a_truncated_data_chunk_is_refused() -> None:
    whole = _wav(1.0)

    assert _reason(whole[: len(whole) // 2]) == "audio_decode"


def test_a_non_bytes_payload_is_refused() -> None:
    assert _reason("RIFF....WAVE") == "audio_type"  # type: ignore[arg-type]


def _store(tmp_path: Path, name: str = "clip.wav", data: bytes | None = None) -> tuple[Path, Path]:
    root = tmp_path / "attachments" / "audio"
    root.mkdir(parents=True)
    path = root / name
    path.write_bytes(data if data is not None else _wav(1.0))
    return root, path


def test_load_returns_the_resolved_path_and_clip(tmp_path: Path) -> None:
    root, path = _store(tmp_path)

    resolved, clip = load_audio_clip_path(str(path), managed_root=root)

    assert resolved == path.resolve()
    assert isinstance(clip, AudioClip)
    assert clip.duration_ms == 1000


def test_a_path_outside_the_managed_root_is_refused(tmp_path: Path) -> None:
    root, _path = _store(tmp_path)
    outside = tmp_path / "outside.wav"
    outside.write_bytes(_wav(1.0))

    with pytest.raises(MediaInputError) as raised:
        load_audio_clip_path(str(outside), managed_root=root)

    assert raised.value.reason == "path_escape"
    assert "app-managed audio asset store" in str(raised.value)


def test_a_relative_path_is_refused(tmp_path: Path) -> None:
    root, _path = _store(tmp_path)

    with pytest.raises(MediaInputError) as raised:
        load_audio_clip_path("clip.wav", managed_root=root)

    assert raised.value.reason == "path"


def test_a_missing_file_is_refused(tmp_path: Path) -> None:
    root, _path = _store(tmp_path)

    with pytest.raises(MediaInputError) as raised:
        load_audio_clip_path(str(root / "gone.wav"), managed_root=root)

    assert raised.value.reason == "path"


@requires_file_symlinks()
def test_a_symlink_inside_the_root_pointing_outside_is_refused(tmp_path: Path) -> None:
    root, _path = _store(tmp_path)
    outside = tmp_path / "outside.wav"
    outside.write_bytes(_wav(1.0))
    link = root / "escape.wav"
    os.symlink(outside, link)

    with pytest.raises(MediaInputError) as raised:
        load_audio_clip_path(str(link), managed_root=root)

    assert raised.value.reason == "path_escape"


def test_a_file_that_changes_while_it_is_read_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, path = _store(tmp_path)
    calls = 0

    def fake_identity(_value: os.stat_result) -> tuple[int, int, int, int]:
        nonlocal calls
        calls += 1
        return (1, 1, 1, 1) if calls <= 3 else (2, 2, 2, 2)

    monkeypatch.setattr(managed_media_read, "_path_identity", fake_identity)

    with pytest.raises(MediaInputError, match="changed while it was read") as raised:
        load_audio_clip_path(str(path), managed_root=root)

    assert raised.value.reason == "path_changed"


# ---------------------------------------------------------------------------
# Row 143 S3: a video's stills. Each is a JPEG in the managed video folder,
# re-validated by the image decoder; the note names the video, its length and
# the number of stills, and never carries a path.
# ---------------------------------------------------------------------------

from sidecar.ai.engines.base import VideoNote  # noqa: E402
from sidecar.ai.engines.media_input import (  # noqa: E402
    MAX_VIDEO_STILLS,
    MAX_VIDEOS,
    VideoStills,
    load_video_stills,
    video_note_text,
)


def _jpeg(size: tuple[int, int] = (64, 36), fmt: str = "JPEG") -> bytes:
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(buffer, format=fmt)
    return buffer.getvalue()


def _stills(tmp_path: Path, count: int = 8, **kwargs: object) -> tuple[Path, list[str]]:
    root = tmp_path / "attachments" / "video"
    root.mkdir(parents=True, exist_ok=True)
    data = kwargs.get("data") or _jpeg()
    paths = []
    for index in range(count):
        path = root / f"1_aaaaaaaaaaaa_s{index + 1:02d}.jpg"
        path.write_bytes(data)  # type: ignore[arg-type]
        paths.append(str(path))
    return root, paths


def test_eight_stills_load_in_order_with_a_note(tmp_path: Path) -> None:
    root, paths = _stills(tmp_path)

    video = load_video_stills(paths, display_name="Trip.mp4", duration_ms=8000, managed_root=root)

    assert isinstance(video, VideoStills)
    assert len(video.stills) == 8 and all(still.mime_type == "image/jpeg" for still in video.stills)
    assert video.note() == VideoNote(
        text='The last 8 images are stills from the video "Trip.mp4" (0:08), evenly spaced '
        "and in order. Its sound is not included.",
        still_count=8,
    )
    assert "aaaaaaaaaaaa" not in repr(video)
    assert (MAX_VIDEOS, MAX_VIDEO_STILLS) == (1, 16)


def test_the_note_bounds_the_name_and_formats_long_videos() -> None:
    assert video_note_text('a"b\nc\\d', 3_725_000, 8).startswith(
        "The last 8 images are stills from the video \"a'b c/d\" (1:02:05)"
    )
    long_name = video_note_text("x" * 300, -5, 2)
    assert '"' + "x" * 79 + '…" (0:00)' in long_name
    assert '"video"' in video_note_text("  \t ", 1000, 1)


def test_the_note_drops_invisible_characters_from_the_name() -> None:
    # Bidi overrides, zero-width and tag characters (an invisible-instruction channel) never reach the prompt.
    hidden = "a\u202eb\u200bc\U000e0041\U000e0042d\u2066e\u0085f"
    assert '"abcde f"' in video_note_text(hidden, 1000, 1)


def test_stills_outside_the_video_root_are_refused(tmp_path: Path) -> None:
    root, paths = _stills(tmp_path)
    images_root = tmp_path / "attachments" / "images"
    images_root.mkdir(parents=True)
    other = images_root / "shot.jpg"
    other.write_bytes(_jpeg())

    with pytest.raises(MediaInputError) as raised:
        load_video_stills([*paths[:7], str(other)], display_name="v", duration_ms=1, managed_root=root)
    assert raised.value.reason == "path_escape"


@pytest.mark.parametrize(
    ("count", "kwargs", "reason"),
    [
        (0, {}, "still_count"),
        (17, {}, "still_count"),
        (8, {"data": _jpeg(fmt="PNG")}, "still_format"),
        (8, {"data": _jpeg((800, 450))}, "still_dimensions"),
        (8, {"data": b"\xff\xd8\xffnot really a jpeg"}, "still_decode"),
    ],
)
def test_bad_stills_are_refused(tmp_path: Path, count: int, kwargs: dict, reason: str) -> None:
    root, paths = _stills(tmp_path, count, **kwargs)

    with pytest.raises(MediaInputError) as raised:
        load_video_stills(paths, display_name="v", duration_ms=1000, managed_root=root)
    assert raised.value.reason == reason


def test_stills_over_the_total_byte_cap_are_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sidecar.ai.engines import media_input

    root, paths = _stills(tmp_path)
    monkeypatch.setattr(media_input, "MAX_VIDEO_STILL_TOTAL_BYTES", len(_jpeg()) * 7)

    with pytest.raises(MediaInputError) as raised:
        load_video_stills(paths, display_name="v", duration_ms=1000, managed_root=root)
    assert raised.value.reason == "still_total_bytes"
