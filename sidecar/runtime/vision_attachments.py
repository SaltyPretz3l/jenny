"""Current-turn image, audio and video attachment normalization and bounded diagnostics."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sidecar.ai.engines.vision_input import (
    MAX_VISION_AGGREGATE_BYTES,
    MAX_VISION_ATTACHMENTS,
    VisionInputError,
    load_vision_image_path,
)
from sidecar.runtime.diagnostics import log_event

if TYPE_CHECKING:
    from sidecar.ai.engines.media_input import AudioClip, MediaInputError, VideoStills

logger = logging.getLogger(__name__)

_MANAGED_ROOT_UNSET = object()


def managed_image_attachment_root(config: Any) -> Path | None:
    raw_root = getattr(config, "electron_state_root", None)
    if not raw_root:
        return None
    return Path(str(raw_root)).expanduser() / "attachments" / "images"


def managed_audio_attachment_root(config: Any) -> Path | None:
    raw_root = getattr(config, "electron_state_root", None)
    if not raw_root:
        return None
    return Path(str(raw_root)).expanduser() / "attachments" / "audio"


def managed_video_attachment_root(config: Any) -> Path | None:
    raw_root = getattr(config, "electron_state_root", None)
    if not raw_root:
        return None
    return Path(str(raw_root)).expanduser() / "attachments" / "video"


def _optional_string(
    attachment: dict[str, Any],
    field: str,
    *,
    legacy_field: str | None = None,
) -> str:
    selected_field = field if field in attachment or legacy_field is None else legacy_field
    value = attachment.get(selected_field)
    if value is None:
        return ""
    if not isinstance(value, str):
        raise VisionInputError("type", f"Image attachment {selected_field} must be a string.")
    return value.strip()


def _log_rejection(error: VisionInputError, *, index: int, count: int) -> None:
    log_event(
        logger,
        logging.WARNING,
        component="runtime.chat_vision",
        event="runtime.chat_vision.attachment_rejected",
        message="Rejected an image attachment at the sidecar trust boundary.",
        status="blocked",
        data={
            "reason": error.reason,
            "attachment_index": index,
            "attachment_count": count,
        },
    )


def normalize_vision_attachments(
    attachments: Any,
    *,
    managed_root: Any = _MANAGED_ROOT_UNSET,
) -> list[dict[str, object]]:
    """Validate and materialize image files once, before engine dispatch."""

    if attachments is None:
        return []
    if not isinstance(attachments, list):
        raise ValueError("chat.send params.attachments must be a list")
    if not attachments:
        return []
    count = len(attachments)
    if count > MAX_VISION_ATTACHMENTS:
        error = VisionInputError(
            "attachment_count",
            f"chat.send supports at most {MAX_VISION_ATTACHMENTS} image attachments",
        )
        _log_rejection(error, index=-1, count=count)
        raise ValueError(str(error)) from error
    if managed_root is None or (
        managed_root is not _MANAGED_ROOT_UNSET and not str(managed_root).strip()
    ):
        raise ValueError(
            "chat.send image attachments require a configured managed attachment root"
        )
    root: str | Path | None = None if managed_root is _MANAGED_ROOT_UNSET else managed_root
    normalized: list[dict[str, object]] = []
    aggregate_bytes = 0
    for index, attachment in enumerate(attachments):
        try:
            if not isinstance(attachment, dict):
                raise VisionInputError("type", "chat.send image attachments must be objects")
            kind = _optional_string(attachment, "kind").lower()
            if kind != "image":
                raise VisionInputError(
                    "kind",
                    "chat.send top-level attachments only support image entries",
                )
            # CamelCase remains accepted until the Electron sender migrates in the renderer wave.
            asset_path = _optional_string(attachment, "asset_path", legacy_field="assetPath")
            if not asset_path:
                raise VisionInputError(
                    "path",
                    "chat.send image attachments require assetPath",
                )
            declared_mime = _optional_string(attachment, "mime_type", legacy_field="mimeType")
            resolved_path, image = load_vision_image_path(
                asset_path,
                declared_mime_type=declared_mime,
                managed_root=root,
            )
            aggregate_bytes += image.decoded_bytes
            if aggregate_bytes > MAX_VISION_AGGREGATE_BYTES:
                raise VisionInputError(
                    "aggregate_bytes",
                    "chat.send image attachments exceed the aggregate decoded-byte limit",
                )
            normalized.append(
                {
                    "id": _optional_string(attachment, "id"),
                    "kind": "image",
                    "display_name": _optional_string(
                        attachment,
                        "display_name",
                        legacy_field="displayName",
                    ),
                    "mime_type": image.mime_type,
                    "asset_path": str(resolved_path),
                    "source_kind": _optional_string(
                        attachment,
                        "source_kind",
                        legacy_field="sourceKind",
                    ),
                    "size_bytes": image.decoded_bytes,
                    "width": image.width,
                    "height": image.height,
                    "_vision_image": image,
                }
            )
        except VisionInputError as error:
            _log_rejection(error, index=index, count=count)
            raise ValueError(str(error)) from error
    return normalized


def _log_audio_rejection(error: MediaInputError, *, index: int, count: int) -> None:
    log_event(
        logger,
        logging.WARNING,
        component="runtime.chat_audio",
        event="runtime.chat_audio.attachment_rejected",
        message="Rejected an audio attachment at the sidecar trust boundary.",
        status="blocked",
        data={"reason": error.reason, "attachment_index": index, "attachment_count": count},
    )


def _audio_asset_path(attachment: dict[str, Any]) -> str:
    raw = attachment.get("asset_path" if "asset_path" in attachment else "assetPath")
    if not isinstance(raw, str) or not raw.strip():
        from sidecar.ai.engines.media_input import MediaInputError

        raise MediaInputError("path", "chat.send audio attachments require assetPath")
    return raw.strip()


def _entry_kind(attachment: Any) -> str:
    kind = attachment.get("kind") if isinstance(attachment, dict) else None
    return kind.strip().lower() if isinstance(kind, str) else ""


def _log_video_rejection(error: MediaInputError, *, index: int, count: int) -> None:
    log_event(
        logger,
        logging.WARNING,
        component="runtime.chat_video",
        event="runtime.chat_video.attachment_rejected",
        message="Rejected a video attachment at the sidecar trust boundary.",
        status="blocked",
        data={"reason": error.reason, "attachment_index": index, "attachment_count": count},
    )


def _first_present(source: dict[str, Any], field: str, legacy_field: str) -> Any:
    # Snake case wins; the camelCase name stays accepted while Electron sends it.
    return source.get(field if field in source else legacy_field)


def _still_paths(attachment: dict[str, Any]) -> list[str]:
    from sidecar.ai.engines.media_input import MAX_VIDEO_STILLS, MediaInputError

    stills = attachment.get("stills")
    if not isinstance(stills, list) or not 1 <= len(stills) <= MAX_VIDEO_STILLS:
        raise MediaInputError(
            "still_count", f"A video attachment must carry 1 to {MAX_VIDEO_STILLS} stills."
        )
    paths: list[str] = []
    for still in stills:
        raw = _first_present(still, "asset_path", "assetPath") if isinstance(still, dict) else None
        if not isinstance(raw, str) or not raw.strip():
            raise MediaInputError("path", "chat.send video stills require assetPath")
        paths.append(raw.strip())
    return paths


def _load_videos(video_entries: list[dict[str, Any]], *, config: Any) -> list[VideoStills]:
    """Load each video's stills from the managed video folder (row 143 S3)."""

    count = len(video_entries)
    if not count:
        return []
    # Loads on first media use, so server startup does not import it (startup budget).
    from sidecar.ai.engines.media_input import MAX_VIDEOS, MediaInputError, load_video_stills

    if count > MAX_VIDEOS:
        error = MediaInputError(
            "attachment_count", f"chat.send supports at most {MAX_VIDEOS} video attachment"
        )
        _log_video_rejection(error, index=-1, count=count)
        raise ValueError(str(error)) from error
    root = managed_video_attachment_root(config)
    if root is None:
        raise ValueError("chat.send video attachments require a configured managed attachment root")
    videos: list[VideoStills] = []
    for index, attachment in enumerate(video_entries):
        try:
            videos.append(
                load_video_stills(
                    _still_paths(attachment),
                    display_name=_first_present(attachment, "display_name", "displayName"),
                    duration_ms=_first_present(attachment, "duration_ms", "durationMs"),
                    managed_root=root,
                )
            )
        except MediaInputError as error:
            _log_video_rejection(error, index=index, count=count)
            raise ValueError(str(error)) from error
    return videos


def _load_audio_clips(audio_entries: list[dict[str, Any]], *, config: Any) -> list[AudioClip]:
    count = len(audio_entries)
    if not count:
        return []
    # Loads on first audio use, so server startup does not import it (startup budget).
    from sidecar.ai.engines.media_input import (
        MAX_AUDIO_CLIPS,
        MediaInputError,
        load_audio_clip_path,
    )

    if count > MAX_AUDIO_CLIPS:
        error = MediaInputError(
            "attachment_count",
            f"chat.send supports at most {MAX_AUDIO_CLIPS} audio attachments",
        )
        _log_audio_rejection(error, index=-1, count=count)
        raise ValueError(str(error)) from error
    root = managed_audio_attachment_root(config)
    if root is None:
        raise ValueError("chat.send audio attachments require a configured managed attachment root")
    clips: list[AudioClip] = []
    for index, attachment in enumerate(audio_entries):
        try:
            _path, clip = load_audio_clip_path(_audio_asset_path(attachment), managed_root=root)
        except MediaInputError as error:
            _log_audio_rejection(error, index=index, count=count)
            raise ValueError(str(error)) from error
        clips.append(clip)
    return clips


def normalize_media_attachments(
    attachments: Any,
    *,
    config: Any,
) -> tuple[list[dict[str, object]], list[AudioClip], list[VideoStills]]:
    """Split ``chat.send`` attachments into ``(images, audio_clips, videos)``.

    Images keep their own caps and messages; audio clips are re-validated from the
    managed audio folder and measured here (Electron's duration is never trusted);
    a video's stills are re-validated from the managed video folder, apart from the
    4-image cap. Any other kind is refused by the image path as before.
    """

    image_root = managed_image_attachment_root(config)
    if not isinstance(attachments, list):
        return normalize_vision_attachments(attachments, managed_root=image_root), [], []
    audio_entries = [entry for entry in attachments if _entry_kind(entry) == "audio"]
    video_entries = [entry for entry in attachments if _entry_kind(entry) == "video"]
    others = [entry for entry in attachments if _entry_kind(entry) not in {"audio", "video"}]
    images = normalize_vision_attachments(others, managed_root=image_root)
    clips = _load_audio_clips(audio_entries, config=config)
    return images, clips, _load_videos(video_entries, config=config)


__all__ = [
    "managed_audio_attachment_root",
    "managed_image_attachment_root",
    "managed_video_attachment_root",
    "normalize_media_attachments",
    "normalize_vision_attachments",
]
