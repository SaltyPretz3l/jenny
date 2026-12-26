"""Shared OOXML helpers for read-only rich-file inspection."""

from __future__ import annotations

import copy
import importlib
import re
import sys
import zipfile
from pathlib import Path
from typing import Any, Iterable

from sidecar.ai.tools.builtins.rich_files.base import integer_cap  # noqa: F401
from sidecar.ai.tools.sanitization import (
    sanitize_tool_output,
    sanitize_tool_output_no_truncate,
)

MAX_OOXML_ZIP_ENTRIES = 4096
MAX_OOXML_UNCOMPRESSED_BYTES = 80 * 1024 * 1024
MAX_OOXML_XML_PART_BYTES = 4 * 1024 * 1024
MAX_TEXT_EXCERPT_CHARS = 400
RELATIONSHIP_LOCAL_NAME = "Relationship"
_ARCHIVE_TOO_LARGE = "OOXML zip uncompressed size exceeds limit"
_OOXML_COMPRESSION = frozenset({zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
_READ_CHUNK_BYTES = 64 * 1024
# Macro-enabled OOXML suffixes across Word, Excel and PowerPoint; each adapter
# only accepts its own family, so one set serves all three.
MACRO_ENABLED_EXTENSIONS = frozenset({".docm", ".dotm", ".xlsm", ".xltm", ".pptm", ".potm"})


def load_defused_element_tree() -> Any:
    return importlib.import_module("defusedxml.ElementTree")


def preflight_ooxml_zip(path: Path) -> None:
    try:
        with zipfile.ZipFile(path) as archive:
            preflight_ooxml_archive(archive)
    except zipfile.BadZipFile as error:
        raise ValueError("invalid OOXML zip") from error


class _BoundedPart:
    """One archive part as a stream that fails past ``limit`` bytes, inflating one more (JB-461).

    The central directory's ``file_size`` is the archive's own claim, and zipfile cuts a part
    to it only after inflating all of it. So the part is opened without that claim.
    """

    def __init__(
        self, archive: zipfile.ZipFile, info: zipfile.ZipInfo, *, limit: int, failure: str
    ) -> None:
        unclaimed = copy.copy(info)
        unclaimed.file_size = sys.maxsize
        self._stream = archive.open(unclaimed)
        self._left = limit
        self._failure = failure

    def read(self, size: int = -1) -> bytes:
        wanted = self._left + 1 if size < 0 else min(size, self._left + 1)
        data = self._stream.read(wanted)
        self._left -= len(data)
        if self._left < 0:
            raise ValueError(self._failure)
        return data

    def __enter__(self) -> _BoundedPart:
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stream.close()


def open_xml_part(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> _BoundedPart:
    """``info`` to parse, held to the XML part cap by what it inflates to."""
    return _BoundedPart(
        archive, info, limit=MAX_OOXML_XML_PART_BYTES,
        failure=f"OOXML XML part exceeds limit: {info.filename}",
    )


def preflight_ooxml_archive(archive: zipfile.ZipFile) -> list[str]:
    entries = archive.infolist()
    if len(entries) > MAX_OOXML_ZIP_ENTRIES:
        raise ValueError("too many OOXML zip entries")
    total_uncompressed = 0
    part_names: list[str] = []
    for entry in entries:
        total_uncompressed += int(entry.file_size)
        if total_uncompressed > MAX_OOXML_UNCOMPRESSED_BYTES:
            raise ValueError(_ARCHIVE_TOO_LARGE)
        # zipfile bounds what one read inflates to for these two only.
        if entry.compress_type not in _OOXML_COMPRESSION:
            raise ValueError("unsupported OOXML zip compression")
        part_names.append(entry.filename)
    _check_inflated_size(archive, entries)
    return part_names


def _check_inflated_size(archive: zipfile.ZipFile, entries: list[zipfile.ZipInfo]) -> None:
    """Inflate every part once, counting: the workbook reader later opens parts itself."""
    left = MAX_OOXML_UNCOMPRESSED_BYTES
    for entry in entries:
        with _BoundedPart(archive, entry, limit=left, failure=_ARCHIVE_TOO_LARGE) as part:
            while chunk := part.read(_READ_CHUNK_BYTES):
                left -= len(chunk)


def read_xml_root(archive: zipfile.ZipFile, part_name: str, element_tree: Any) -> Any | None:
    try:
        info = archive.getinfo(part_name)
    except KeyError:
        return None
    if int(info.file_size) > MAX_OOXML_XML_PART_BYTES:
        raise ValueError(f"OOXML XML part exceeds limit: {part_name}")
    with open_xml_part(archive, info) as part:
        return element_tree.fromstring(part.read())


def iter_local(root: Any, local_name: str) -> Iterable[Any]:
    for node in root.iter():
        if local_name_of(node.tag) == local_name:
            yield node


def local_name_of(tag: object) -> str:
    text = str(tag or "")
    return text.rsplit("}", 1)[-1] if "}" in text else text


def local_attribute(node: Any, local_name: str) -> object | None:
    for name, value in node.attrib.items():
        if local_name_of(name) == local_name:
            return value
    return None


def ooxml_boolean(value: object, *, default: bool) -> bool:
    if value is None:
        return default
    normalized = str(value).strip().lower()
    if normalized in {"0", "false", "off", "no"}:
        return False
    if normalized in {"1", "true", "on", "yes"}:
        return True
    return default


def collapse_whitespace(value: object) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def bounded_excerpt(
    value: object,
    *,
    tool_name: str,
    max_chars: int = MAX_TEXT_EXCERPT_CHARS,
) -> tuple[str, bool]:
    collapsed = collapse_whitespace(value)
    sanitized = sanitize_tool_output_no_truncate(collapsed, tool_name=tool_name)
    truncated = len(sanitized) > max_chars
    excerpt = (
        sanitize_tool_output(sanitized, max_chars=max_chars, tool_name=tool_name)
        if truncated
        else sanitized
    )
    return excerpt, truncated


def relationship_counts(
    archive: zipfile.ZipFile,
    element_tree: Any,
    *,
    part_prefixes: tuple[str, ...],
    part_names: Iterable[str] | None = None,
) -> dict[str, int]:
    external = 0
    embedded_objects = 0
    embedded_media = 0
    names = part_names if part_names is not None else archive.namelist()
    for part_name in names:
        if not part_name.endswith(".rels") or not part_name.startswith(part_prefixes):
            continue
        root = read_xml_root(archive, part_name, element_tree)
        if root is None:
            continue
        for relationship in iter_local(root, RELATIONSHIP_LOCAL_NAME):
            rel_type = str(relationship.attrib.get("Type") or "").lower()
            target_mode = str(relationship.attrib.get("TargetMode") or "").lower()
            if target_mode == "external":
                external += 1
            if "oleobject" in rel_type or rel_type.endswith("/package"):
                embedded_objects += 1
            if any(token in rel_type for token in ("/image", "/audio", "/video", "/media")):
                embedded_media += 1
    return {
        "external_link_count": external,
        "embedded_object_count": embedded_objects,
        "embedded_media_count": embedded_media,
    }


def has_part(
    archive: zipfile.ZipFile,
    part_name: str,
    *,
    lower_names: set[str] | None = None,
) -> bool:
    names = lower_names if lower_names is not None else {
        name.lower() for name in archive.namelist()
    }
    return part_name.lower() in names


def macro_enabled(
    path: Path,
    archive: zipfile.ZipFile,
    *,
    vba_part: str,
    lower_names: set[str] | None = None,
) -> bool:
    """True for a macro-enabled suffix or a package carrying a VBA project part."""

    return path.suffix.lower() in MACRO_ENABLED_EXTENSIONS or has_part(
        archive, vba_part, lower_names=lower_names
    )


def sorted_numbered_parts(
    archive: zipfile.ZipFile,
    *,
    prefix: str,
    suffix: str,
    part_names: Iterable[str] | None = None,
) -> list[str]:
    names = part_names if part_names is not None else archive.namelist()
    candidates = [
        name
        for name in names
        if name.startswith(prefix) and name.endswith(suffix) and "/_rels/" not in name
    ]
    return sorted(candidates, key=_numbered_part_key)


def _numbered_part_key(part_name: str) -> tuple[str, int, str]:
    stem = Path(part_name).stem
    match = re.search(r"(\d+)$", stem)
    number = int(match.group(1)) if match else 0
    return (str(Path(part_name).parent), number, part_name)
