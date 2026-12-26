"""Focused shared OOXML helper regressions."""

import io
import struct
import zipfile
from types import SimpleNamespace

import pytest

from sidecar.ai.tools.builtins.rich_files.ooxml import (
    MAX_OOXML_UNCOMPRESSED_BYTES,
    MAX_OOXML_XML_PART_BYTES,
    bounded_excerpt,
    load_defused_element_tree,
    preflight_ooxml_archive,
    read_xml_root,
)
from sidecar.ai.tools.builtins.rich_files.spreadsheet import (
    _hidden_dimensions,
    _scanned_dimensions,
)

_PART = "xl/worksheets/sheet1.xml"
# Offset of the uncompressed size in a central directory record.
_CENTRAL_FILE_SIZE_AT = 24


def test_bounded_excerpt_does_not_report_sanitization_as_truncation() -> None:
    assert bounded_excerpt("\u200b", tool_name="probe", max_chars=400) == ("", False)


def _lying_archive(data_bytes: int, *, compression: int = zipfile.ZIP_DEFLATED) -> zipfile.ZipFile:
    """One XML part of ``data_bytes`` that the central directory says is 100 bytes."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression) as archive:
        archive.writestr(_PART, b"<a>" + b" " * (data_bytes - 7) + b"</a>")
    raw = bytearray(buffer.getvalue())
    record = raw.rindex(b"PK\x01\x02")
    struct.pack_into("<I", raw, record + _CENTRAL_FILE_SIZE_AT, 100)
    return zipfile.ZipFile(io.BytesIO(bytes(raw)))


def test_the_archive_total_is_counted_from_the_data_not_the_central_directory() -> None:
    with _lying_archive(MAX_OOXML_UNCOMPRESSED_BYTES + 1024) as archive:
        with pytest.raises(ValueError, match="uncompressed size exceeds limit"):
            preflight_ooxml_archive(archive)


def test_an_archive_of_another_compression_is_refused() -> None:
    # zipfile puts no bound on what one bzip2 or LZMA read inflates to.
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_BZIP2) as archive:
        archive.writestr(_PART, b"<a/>")
    with zipfile.ZipFile(buffer) as archive:
        with pytest.raises(ValueError, match="compression"):
            preflight_ooxml_archive(archive)


@pytest.mark.parametrize("reader", ["xml_root", "hidden_dimensions", "scanned_dimensions"])
def test_a_part_read_stops_at_the_part_cap_whatever_its_size_is_said_to_be(reader: str) -> None:
    element_tree = load_defused_element_tree()
    worksheet = SimpleNamespace(_worksheet_path=_PART)
    with _lying_archive(MAX_OOXML_XML_PART_BYTES + 1024) as archive:
        with pytest.raises(ValueError, match="XML part exceeds limit"):
            if reader == "xml_root":
                read_xml_root(archive, _PART, element_tree)
            elif reader == "hidden_dimensions":
                _hidden_dimensions(
                    archive, worksheet=worksheet, element_tree=element_tree,
                    max_rows=10, max_columns=10,
                )
            else:
                _scanned_dimensions(archive, worksheet=worksheet, element_tree=element_tree)
