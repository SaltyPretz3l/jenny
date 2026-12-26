"""Typed, bounded image ingestion shared by vision-capable engines."""

from __future__ import annotations

import base64
import io
import warnings
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import Path
from typing import Any

MAX_VISION_ATTACHMENTS = 20
MAX_VISION_IMAGE_BYTES = 10_000_000
MAX_VISION_AGGREGATE_BYTES = 20_000_000
MAX_VISION_PIXELS = 40_000_000
MAX_VISION_FRAMES = 16
_WEBP_HEADER_BYTES = 12

_MIME_ALIASES = {"image/jpg": "image/jpeg"}
_FORMAT_TO_MIME = {
    "BMP": "image/bmp",
    "GIF": "image/gif",
    "JPEG": "image/jpeg",
    # Multi-Picture Format: a JPEG whose primary picture carries extra embedded
    # images (iPhone HDR gain maps, stereo pairs). Pillow names it "MPO"; on
    # the wire it is a plain JPEG and decoders read only the primary picture.
    "MPO": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
}


# Local decoders read only some of the others (llama.cpp takes no WebP), so those are sent as one
# still PNG or JPEG of their first frame (JB-361).
_SENT_AS_STILL = frozenset({"BMP", "GIF", "WEBP"})
# Tried in turn until the still fits the per-image limit (JB-396).
_STILL_JPEG_QUALITIES = (85, 60, 35)


class VisionInputError(ValueError):
    """A bounded, user-safe refusal raised at the image trust boundary."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class VisionImage:
    """Validated image bytes; raw data is deliberately absent from repr/logs."""

    mime_type: str
    width: int
    height: int
    frame_count: int
    data: bytes = field(repr=False)

    @property
    def decoded_bytes(self) -> int:
        return len(self.data)

    @cached_property
    def _base64(self) -> str:
        return base64.b64encode(self.data).decode("ascii")

    def as_base64(self) -> str:
        return self._base64

    def as_data_uri(self) -> str:
        return f"data:{self.mime_type};base64,{self.as_base64()}"


def _normalized_mime_type(value: Any) -> str:
    if not isinstance(value, str):
        raise VisionInputError("mime_type", "Image attachment mimeType must be a string.")
    normalized = value.strip().lower()
    return _MIME_ALIASES.get(normalized, normalized)


def _signature_mime_type(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if (
        len(data) >= _WEBP_HEADER_BYTES
        and data[:4] == b"RIFF"
        and data[8:12] == b"WEBP"
    ):
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    return None


def _load_pil():
    # Pillow ships in the optional `media` extra and is absent from the locked
    # packaged-artifact profile, so this import must stay lazy: a module-level
    # import puts PIL on the sidecar boot path (ollama_generation ->
    # vision_input) and crashes the packaged sidecar at startup.
    try:
        from PIL import Image, UnidentifiedImageError
    except Exception as exc:
        raise VisionInputError(
            "dependency_missing",
            "Vision attachments require the optional Pillow dependency (media extra).",
        ) from exc
    return Image, UnidentifiedImageError


def _counted_frames(image: Any, decoder_format: str) -> int:
    # An MPO's extra pictures and the later frames of a GIF or WebP are never decoded
    # downstream: only the first counts toward the frame and pixel budgets.
    if decoder_format == "MPO" or decoder_format in _SENT_AS_STILL:
        return 1
    return int(getattr(image, "n_frames", 1) or 1)


def _sent_form(Image: Any, data: bytes, mime: str, decoder_format: str) -> tuple[bytes, str]:
    if decoder_format not in _SENT_AS_STILL:
        return data, mime
    out = io.BytesIO()
    with Image.open(io.BytesIO(data)) as image:
        transparent = "transparency" in image.info or image.mode in {"LA", "PA", "RGBA"}
        still = image.convert("RGBA" if transparent else "RGB")
    still.save(out, "PNG", compress_level=1)
    if out.tell() <= MAX_VISION_IMAGE_BYTES:
        return out.getvalue(), "image/png"
    still = still.convert("RGB")
    for quality in _STILL_JPEG_QUALITIES:
        out = io.BytesIO()
        still.save(out, "JPEG", quality=quality)
        if out.tell() <= MAX_VISION_IMAGE_BYTES:
            return out.getvalue(), "image/jpeg"
    raise VisionInputError(
        "image_bytes",
        f"Image attachment exceeds the {MAX_VISION_IMAGE_BYTES}-byte limit once converted.",
    )


def vision_image_from_bytes(data: bytes, *, declared_mime_type: str = "") -> VisionImage:
    """Validate signature, declared MIME, dimensions, frames, and bytes."""

    if not isinstance(data, bytes) or not data:
        raise VisionInputError("empty", "Image attachment is empty.")
    if len(data) > MAX_VISION_IMAGE_BYTES:
        raise VisionInputError(
            "image_bytes",
            f"Image attachment exceeds the {MAX_VISION_IMAGE_BYTES}-byte limit.",
        )
    signature_mime = _signature_mime_type(data)
    if signature_mime is None:
        raise VisionInputError("signature", "Image attachment has an unsupported signature.")
    declared_mime = _normalized_mime_type(declared_mime_type)
    if declared_mime and declared_mime != signature_mime:
        raise VisionInputError(
            "mime_mismatch",
            "Image attachment mimeType does not match its file signature.",
        )
    Image, UnidentifiedImageError = _load_pil()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data)) as image:
                decoder_format = str(image.format or "").upper()
                format_mime = _FORMAT_TO_MIME.get(decoder_format)
                width, height = image.size
                frame_count = _counted_frames(image, decoder_format)
                if format_mime != signature_mime:
                    raise VisionInputError(
                        "format_mismatch",
                        "Image attachment decoder format does not match its signature.",
                    )
                if width <= 0 or height <= 0:
                    raise VisionInputError("dimensions", "Image attachment dimensions are invalid.")
                if frame_count > MAX_VISION_FRAMES:
                    raise VisionInputError(
                        "frame_count",
                        f"Image attachment exceeds the {MAX_VISION_FRAMES}-frame limit.",
                    )
                if width * height * frame_count > MAX_VISION_PIXELS:
                    raise VisionInputError(
                        "pixels",
                        f"Image attachment exceeds the {MAX_VISION_PIXELS}-pixel limit.",
                    )
                image.verify()
        data, signature_mime = _sent_form(Image, data, signature_mime, decoder_format)
    except VisionInputError:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
        raise VisionInputError(
            "pixels",
            f"Image attachment exceeds the {MAX_VISION_PIXELS}-pixel limit.",
        ) from error
    except (OSError, SyntaxError, UnidentifiedImageError, ValueError) as error:
        raise VisionInputError("decode", "Image attachment could not be decoded safely.") from error
    return VisionImage(
        mime_type=signature_mime,
        width=width,
        height=height,
        frame_count=frame_count,
        data=data,
    )


def _image_file() -> Any:
    # The shared reader loads on the first image read, not at server startup (startup budget).
    from sidecar.ai.engines.managed_media_read import ManagedFileKind

    return ManagedFileKind(
        kind="image",
        max_bytes=MAX_VISION_IMAGE_BYTES,
        size_reason="image_bytes",
        error=VisionInputError,
    )


def _resolve_image_path(path: str, managed_root: str | Path | None) -> Path:
    from sidecar.ai.engines.managed_media_read import resolve_managed_path

    return resolve_managed_path(path, managed_root, _image_file())


def _read_image_path(path: Path) -> bytes:
    from sidecar.ai.engines.managed_media_read import read_managed_file

    return read_managed_file(path, _image_file())


def load_vision_image_path(
    path: str,
    *,
    declared_mime_type: str = "",
    managed_root: str | Path | None = None,
) -> tuple[Path, VisionImage]:
    """Resolve, identity-check, bounded-read, and validate one image path."""

    resolved = _resolve_image_path(path, managed_root)
    return resolved, vision_image_from_bytes(
        _read_image_path(resolved),
        declared_mime_type=declared_mime_type,
    )


__all__ = [
    "MAX_VISION_AGGREGATE_BYTES",
    "MAX_VISION_ATTACHMENTS",
    "MAX_VISION_FRAMES",
    "MAX_VISION_IMAGE_BYTES",
    "MAX_VISION_PIXELS",
    "VisionImage",
    "VisionInputError",
    "load_vision_image_path",
    "vision_image_from_bytes",
]
