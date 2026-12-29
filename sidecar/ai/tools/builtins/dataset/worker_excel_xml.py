"""Hardened stdlib OOXML (.xlsx/.xlsm) XML & row streaming parser (row 238).

Runs inside the managed Python runtime worker child process with standard library
imports only: ``zipfile`` + ``xml.parsers.expat``. Rejects ``<!DOCTYPE`` and
entity declarations, caps zip entry counts and decompressed XML bytes, ignores
VBA macros, and streams rows in O(1) memory.
"""

from __future__ import annotations

import datetime
import math
import posixpath
import re
import zipfile
from dataclasses import dataclass
from typing import Any, Iterator, Sequence, TypeGuard
from xml.parsers import expat

if __package__:
    from sidecar.ai.tools.builtins.dataset import worker_stage as _stage
else:
    import worker_stage as _stage  # type: ignore[import-not-found, no-redef]

OLE2_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
MAX_ZIP_ENTRIES = 4_096
MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
MAX_SHARED_STRINGS_BYTES = 128 * 1024 * 1024
MAX_COLUMNS_STAGED = 2_000
_XML_READ_CHUNK_BYTES = 64 * 1024
DEADLINE_ROW_STRIDE = 2_000
_MAX_EXCEL_SERIAL = 2_958_465
_EXCEL_1900_BUG_DAY = 60
_DATE_FRAC_EPSILON = 1e-9
_COL_LETTERS_RE = re.compile(r"^([A-Za-z]{1,3})[0-9]+$")
_BUILTIN_DATE_FORMAT_IDS = frozenset({14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47})
_EPOCH_1900 = datetime.datetime(1899, 12, 30)
_EPOCH_1900_PRE_BUG = datetime.datetime(1899, 12, 31)
_EPOCH_1904 = datetime.datetime(1904, 1, 1)


class ExcelRefused(Exception):
    """The Excel request or workbook was refused before querying."""


@dataclass(frozen=True)
class SheetInfo:
    name: str
    state: str
    target: str


class ByteBudget:
    """Tracks actual decompressed bytes across XML reads to defeat spoofed zip headers."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.used = 0

    def consume(self, count: int) -> None:
        self.used += count
        if self.used > self.limit:
            raise ExcelRefused("Excel workbook exceeds the decompressed XML size limit")


@dataclass
class WorkbookMeta:
    sheets: list[SheetInfo]
    date1904: bool
    shared_strings: list[str]
    date_styles: frozenset[int]
    member_map: dict[str, str]
    budget: ByteBudget


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _attr_local(attrs: dict[str, str], local: str) -> str | None:
    if local in attrs:
        return attrs[local]
    for key, value in attrs.items():
        if _local_name(key) == local:
            return value
    return None


def _new_safe_expat() -> Any:
    parser = expat.ParserCreate(namespace_separator="}")

    def _reject_dtd(*_args: object) -> None:
        raise ExcelRefused("Excel workbook contains disallowed XML declarations")

    def _reject_external_entity(*_args: object) -> int:
        raise ExcelRefused("Excel workbook contains disallowed XML declarations")

    parser.StartDoctypeDeclHandler = _reject_dtd
    parser.EntityDeclHandler = _reject_dtd
    parser.UnparsedEntityDeclHandler = _reject_dtd
    parser.ExternalEntityRefHandler = _reject_external_entity
    return parser


def _parse_xml_member(
    archive: zipfile.ZipFile,
    member: str,
    parser: Any,
    budget: ByteBudget,
    *,
    member_limit: int | None = None,
) -> None:
    read_bytes = 0
    with archive.open(member, "r") as stream:
        while True:
            chunk = stream.read(_XML_READ_CHUNK_BYTES)
            if not chunk:
                break
            read_bytes += len(chunk)
            if member_limit is not None and read_bytes > member_limit:
                raise ExcelRefused(f"Excel part '{member}' exceeds the size limit")
            budget.consume(len(chunk))
            try:
                parser.Parse(chunk, False)
            except expat.ExpatError as error:
                raise ExcelRefused(f"invalid XML in Excel workbook: {error}") from error
    try:
        parser.Parse(b"", True)
    except expat.ExpatError as error:
        raise ExcelRefused(f"invalid XML in Excel workbook: {error}") from error


def open_archive(path: str) -> tuple[zipfile.ZipFile, dict[str, str]]:
    with open(path, "rb") as handle:
        head = handle.read(8)
    if head == OLE2_MAGIC:
        raise ExcelRefused(
            "this Excel file is encrypted or in legacy .xls binary format; "
            "save it as an unencrypted .xlsx file"
        )
    try:
        archive = zipfile.ZipFile(path, "r")
    except zipfile.BadZipFile as error:
        raise ExcelRefused("file is not a valid .xlsx/.xlsm workbook") from error
    entries = archive.infolist()
    if len(entries) > MAX_ZIP_ENTRIES:
        archive.close()
        raise ExcelRefused("Excel workbook has too many archive entries")
    # Only these two are read in bounded pieces; Excel itself writes nothing else.
    readable = (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
    if any(entry.compress_type not in readable for entry in entries):
        archive.close()
        raise ExcelRefused("Excel workbook uses an unsupported compression method")
    declared = sum(int(entry.file_size) for entry in entries)
    if declared > MAX_UNCOMPRESSED_BYTES:
        archive.close()
        raise ExcelRefused("Excel workbook exceeds the decompressed size limit")
    member_map = {entry.filename.lower(): entry.filename for entry in entries}
    return archive, member_map


def _resolve_zip_target(base_dir: str, target: str, member_map: dict[str, str]) -> str | None:
    cleaned = target.replace("\\", "/").strip()
    if not cleaned:
        return None
    joined = cleaned.lstrip("/") if cleaned.startswith("/") else posixpath.join(base_dir, cleaned)
    normalized = posixpath.normpath(joined)
    if normalized.startswith(("/", "..")) or "/../" in normalized:
        raise ExcelRefused("Excel workbook contains an invalid internal sheet path")
    return member_map.get(normalized.lower())


def _parse_workbook_rels(
    archive: zipfile.ZipFile, member_map: dict[str, str], budget: ByteBudget
) -> dict[str, str]:
    rels_member = member_map.get("xl/_rels/workbook.xml.rels")
    if rels_member is None:
        return {}
    rels: dict[str, str] = {}
    parser = _new_safe_expat()

    def start(tag: str, attrs: dict[str, str]) -> None:
        if _local_name(tag) != "Relationship":
            return
        if (attrs.get("TargetMode") or "").lower() == "external":
            return
        rel_id = attrs.get("Id")
        target = attrs.get("Target")
        if rel_id and target:
            resolved = _resolve_zip_target("xl", target, member_map)
            if resolved is not None:
                rels[rel_id] = resolved

    parser.StartElementHandler = start
    _parse_xml_member(archive, rels_member, parser, budget)
    return rels


def _parse_workbook_xml(
    archive: zipfile.ZipFile,
    member_map: dict[str, str],
    rels: dict[str, str],
    budget: ByteBudget,
) -> tuple[list[SheetInfo], bool]:
    wb_member = member_map.get("xl/workbook.xml")
    if wb_member is None:
        raise ExcelRefused("Excel workbook is missing xl/workbook.xml")
    sheets: list[SheetInfo] = []
    date1904 = False
    parser = _new_safe_expat()

    def start(tag: str, attrs: dict[str, str]) -> None:
        nonlocal date1904
        local = _local_name(tag)
        if local == "workbookPr":
            flag = (attrs.get("date1904") or "").strip().lower()
            date1904 = flag in {"1", "true"}
        elif local == "sheet":
            name = attrs.get("name") or f"Sheet{len(sheets) + 1}"
            state = attrs.get("state") or "visible"
            rel_id = _attr_local(attrs, "id") or ""
            target = rels.get(rel_id)
            if target is not None:
                sheets.append(SheetInfo(name=name, state=state, target=target))

    parser.StartElementHandler = start
    _parse_xml_member(archive, wb_member, parser, budget)
    return sheets, date1904


def _parse_shared_strings(
    archive: zipfile.ZipFile, member_map: dict[str, str], budget: ByteBudget
) -> list[str]:
    sst_member = member_map.get("xl/sharedstrings.xml")
    if sst_member is None:
        return []
    strings: list[str] = []
    in_si = False
    in_t = False
    in_rph = False
    parts: list[str] = []
    parser = _new_safe_expat()

    def start(tag: str, _attrs: dict[str, str]) -> None:
        nonlocal in_si, in_t, in_rph
        local = _local_name(tag)
        if local == "si":
            in_si = True
            parts.clear()
        elif local == "rPh":
            in_rph = True
        elif local == "t" and in_si and not in_rph:
            in_t = True

    def end(tag: str) -> None:
        nonlocal in_si, in_t, in_rph
        local = _local_name(tag)
        if local == "t":
            in_t = False
        elif local == "rPh":
            in_rph = False
        elif local == "si" and in_si:
            strings.append("".join(parts))
            parts.clear()
            in_si = False

    def char_data(data: str) -> None:
        if in_t:
            parts.append(data)

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = char_data
    _parse_xml_member(archive, sst_member, parser, budget, member_limit=MAX_SHARED_STRINGS_BYTES)
    return strings


def _is_date_format_code(code: str) -> bool:
    stripped = re.sub(r'"[^"]*"', "", code)
    stripped = re.sub(r"\[[^\]]*\]", "", stripped)
    stripped = re.sub(r"\\.", "", stripped).lower()
    return any(token in stripped for token in ("yy", "mm", "dd", "hh", "ss", "am/pm", "a/p"))


def _is_ascii_digits(value: str | None) -> TypeGuard[str]:
    """Return True only for non-empty ASCII decimal digits (rejects e.g. '²', JB-127)."""
    return value is not None and bool(value) and value.isascii() and value.isdigit()


def _parse_date_styles(
    archive: zipfile.ZipFile, member_map: dict[str, str], budget: ByteBudget
) -> frozenset[int]:
    styles_member = member_map.get("xl/styles.xml")
    if styles_member is None:
        return frozenset()
    date_num_fmts = set(_BUILTIN_DATE_FORMAT_IDS)
    date_xfs: set[int] = set()
    in_cell_xfs = False
    xf_index = 0
    parser = _new_safe_expat()

    def start(tag: str, attrs: dict[str, str]) -> None:
        nonlocal in_cell_xfs, xf_index
        local = _local_name(tag)
        if local == "numFmt":
            fmt_id_raw = attrs.get("numFmtId")
            code = attrs.get("formatCode") or ""
            if _is_ascii_digits(fmt_id_raw) and _is_date_format_code(code):
                date_num_fmts.add(int(fmt_id_raw))
        elif local == "cellXfs":
            in_cell_xfs = True
            xf_index = 0
        elif local == "xf" and in_cell_xfs:
            fmt_id_raw = attrs.get("numFmtId")
            if _is_ascii_digits(fmt_id_raw) and int(fmt_id_raw) in date_num_fmts:
                date_xfs.add(xf_index)
            xf_index += 1

    def end(tag: str) -> None:
        nonlocal in_cell_xfs
        if _local_name(tag) == "cellXfs":
            in_cell_xfs = False

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    _parse_xml_member(archive, styles_member, parser, budget)
    return frozenset(date_xfs)


def load_workbook_meta(
    archive: zipfile.ZipFile, member_map: dict[str, str], budget: ByteBudget
) -> WorkbookMeta:
    rels = _parse_workbook_rels(archive, member_map, budget)
    sheets, date1904 = _parse_workbook_xml(archive, member_map, rels, budget)
    shared_strings = _parse_shared_strings(archive, member_map, budget)
    date_styles = _parse_date_styles(archive, member_map, budget)
    return WorkbookMeta(
        sheets=sheets,
        date1904=date1904,
        shared_strings=shared_strings,
        date_styles=date_styles,
        member_map=member_map,
        budget=budget,
    )


def _col_index(ref: str | None, fallback: int) -> int:
    if not ref:
        return fallback
    match = _COL_LETTERS_RE.match(ref)
    if not match:
        return fallback
    index = 0
    for ch in match.group(1).upper():
        index = index * 26 + (ord(ch) - ord("A") + 1)
    return index - 1


def _excel_serial_to_date(serial: float, date1904: bool) -> Any:
    if not math.isfinite(serial) or serial < 0 or serial > _MAX_EXCEL_SERIAL:
        return serial
    if date1904:
        base = _EPOCH_1904
    else:
        base = _EPOCH_1900_PRE_BUG if serial < _EXCEL_1900_BUG_DAY else _EPOCH_1900
    days = int(serial)
    frac = serial - days
    if abs(frac) < _DATE_FRAC_EPSILON:
        return (base + datetime.timedelta(days=days)).date()
    microseconds = round(frac * 86_400 * 1_000_000)
    return base + datetime.timedelta(days=days, microseconds=microseconds)


def _decode_numeric(raw: str, is_date: bool, date1904: bool) -> Any:
    try:
        if is_date:
            return _excel_serial_to_date(float(raw), date1904)
        if "." not in raw and "e" not in raw and "E" not in raw:
            return int(raw)
        return float(raw)
    except (ValueError, OverflowError):
        return raw


def _decode_iso_date(raw: str) -> Any:
    text = raw.strip()
    try:
        if "T" in text or " " in text:
            return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).replace(tzinfo=None)
        return datetime.date.fromisoformat(text)
    except ValueError:
        return text


def _decode_cell(
    cell_type: str,
    raw_value: str,
    style_idx: int | None,
    meta: WorkbookMeta,
) -> Any:
    if not raw_value:
        return None
    if cell_type == "s":
        idx = int(raw_value) if _is_ascii_digits(raw_value) else -1
        return meta.shared_strings[idx] if 0 <= idx < len(meta.shared_strings) else None
    if cell_type in {"inlineStr", "str", "e"}:
        return raw_value
    if cell_type == "b":
        return raw_value.strip().lower() in {"1", "true"}
    if cell_type == "d":
        return _decode_iso_date(raw_value)
    is_date = style_idx is not None and style_idx in meta.date_styles
    return _decode_numeric(raw_value, is_date, meta.date1904)


class _SheetRowParser:
    """Expat event sink that accumulates worksheet rows in O(1) memory."""

    def __init__(self, meta: WorkbookMeta) -> None:
        self._meta = meta
        self.ready_rows: list[list[Any]] = []
        self._current_row: list[Any] = []
        self._in_row = False
        self._in_cell = False
        self._in_v = False
        self._in_is = False
        self._in_t = False
        self._in_rph = False
        self._cell_type = ""
        self._cell_col = 0
        self._next_col = 0
        self._cell_style: int | None = None
        self._value_parts: list[str] = []

    def start(self, tag: str, attrs: dict[str, str]) -> None:
        local = _local_name(tag)
        if local == "row":
            self._in_row = True
            self._next_col = 0
            self._current_row.clear()
        elif local == "c" and self._in_row:
            self._begin_cell(attrs)
        elif local == "v" and self._in_cell:
            self._in_v = True
        elif local == "is" and self._in_cell:
            self._in_is = True
        elif local == "rPh" and self._in_is:
            self._in_rph = True
        elif local == "t" and self._in_is and not self._in_rph:
            self._in_t = True

    def _begin_cell(self, attrs: dict[str, str]) -> None:
        self._in_cell = True
        self._cell_type = attrs.get("t") or ""
        self._cell_col = _col_index(attrs.get("r"), self._next_col)
        if self._cell_col >= MAX_COLUMNS_STAGED:
            raise ExcelRefused(
                f"Excel sheet exceeds the {MAX_COLUMNS_STAGED}-column limit"
            )
        self._next_col = self._cell_col + 1
        style_raw = attrs.get("s")
        self._cell_style = int(style_raw) if _is_ascii_digits(style_raw) else None
        self._value_parts.clear()

    def end(self, tag: str) -> None:
        local = _local_name(tag)
        if local == "v":
            self._in_v = False
        elif local == "t":
            self._in_t = False
        elif local == "rPh":
            self._in_rph = False
        elif local == "is":
            self._in_is = False
        elif local == "c" and self._in_cell:
            self._finish_cell()
        elif local == "row" and self._in_row:
            self.ready_rows.append(list(self._current_row))
            self._current_row.clear()
            self._in_row = False

    def _finish_cell(self) -> None:
        raw = "".join(self._value_parts)
        decoded = _decode_cell(self._cell_type, raw, self._cell_style, self._meta)
        if decoded is not None:
            if self._cell_col >= len(self._current_row):
                self._current_row.extend([None] * (self._cell_col + 1 - len(self._current_row)))
            self._current_row[self._cell_col] = decoded
        self._value_parts.clear()
        self._in_cell = False

    def char_data(self, data: str) -> None:
        if self._in_v or self._in_t:
            self._value_parts.append(data)


def iter_sheet_rows(
    archive: zipfile.ZipFile,
    sheet: SheetInfo,
    meta: WorkbookMeta,
    budget: ByteBudget,
    deadline_monotonic: float,
) -> Iterator[list[Any]]:
    """Stream rows from one worksheet in O(1) memory."""
    sink = _SheetRowParser(meta)
    parser = _new_safe_expat()
    parser.StartElementHandler = sink.start
    parser.EndElementHandler = sink.end
    parser.CharacterDataHandler = sink.char_data
    row_counter = 0

    with archive.open(sheet.target, "r") as stream:
        while True:
            chunk = stream.read(_XML_READ_CHUNK_BYTES)
            if not chunk:
                break
            budget.consume(len(chunk))
            try:
                parser.Parse(chunk, False)
            except expat.ExpatError as error:
                raise ExcelRefused(f"invalid XML in sheet '{sheet.name}': {error}") from error
            for row in sink.ready_rows:
                row_counter += 1
                if row_counter % DEADLINE_ROW_STRIDE == 0:
                    _stage.check_deadline(deadline_monotonic)
                yield row
            sink.ready_rows.clear()
    try:
        parser.Parse(b"", True)
    except expat.ExpatError as error:
        raise ExcelRefused(f"invalid XML in sheet '{sheet.name}': {error}") from error
    yield from sink.ready_rows


def select_sheet(sheets: Sequence[SheetInfo], requested_sheet: str | None) -> SheetInfo:
    if not sheets:
        raise ExcelRefused("Excel workbook contains no worksheets")
    if requested_sheet:
        for sheet in sheets:
            if sheet.name == requested_sheet:
                return sheet
        names = ", ".join(sheet.name for sheet in sheets[:20])
        raise ExcelRefused(f"sheet '{requested_sheet}' not found; available sheets: {names}")
    for sheet in sheets:
        if sheet.state == "visible":
            return sheet
    return sheets[0]
