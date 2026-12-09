"""HTML sanitization and HTML-to-markdown conversion helpers."""

from __future__ import annotations

import importlib
import logging
import re
import urllib.parse
from dataclasses import dataclass
from html import escape, unescape
from html.parser import HTMLParser

logger = logging.getLogger(__name__)

_DROP_CONTENT_TAGS = frozenset(
    {
        "embed",
        "iframe",
        "noscript",
        "object",
        "script",
        "style",
        "svg",
    }
)
_KEEP_ATTRS = frozenset(
    {
        "abbr",
        "align",
        "alt",
        "colspan",
        "headers",
        "href",
        "rowspan",
        "scope",
        "src",
        "title",
    }
)
# Kept only on request (`keep_structure_attrs`): the main-content selector reads them to find
# landmarks and clutter; the markdown emitter ignores them. Values are capped and escaped.
_STRUCTURE_ATTRS = frozenset({"aria-hidden", "class", "hidden", "id", "itemprop", "role"})
_STRUCTURE_ATTR_MAX_CHARS = 200
_SELF_CLOSING_TAGS = frozenset({"br", "hr", "img"})
_SAFE_LINK_SCHEMES = frozenset({"", "http", "https", "mailto"})
_SAFE_IMAGE_SCHEMES = frozenset({"", "http", "https"})
HTML_SANITIZE_MAX_BYTES = 1_048_576
_HTML_CONTENT_TYPES = frozenset({"application/xhtml+xml", "text/html"})
# Untyped bodies: a NUL in the first bytes means binary; these markers mean HTML.
_UNTYPED_SNIFF_BYTES = 512
_UNTYPED_HTML_MARKERS = (b"<!doctype", b"<html", b"<head", b"<body", b"<script")

_TEXT_CONTENT_TYPES = frozenset(
    {
        "application/json",
        "application/xhtml+xml",
        "application/xml",
        "text/csv",
        "text/html",
        "text/markdown",
        "text/plain",
        "text/xml",
    }
)
_TEXT_SUFFIX_TOP_LEVELS = frozenset({"application", "text"})
_TEXT_SYNTAX_SUFFIXES = ("+json", "+xml")


def _is_safe_attr_value(name: str, value: str) -> bool:
    token = str(value or "").strip()
    lowered_name = name.lower()
    if not token:
        return True
    parsed = urllib.parse.urlparse(token)
    scheme = parsed.scheme.lower()
    if lowered_name == "href":
        return scheme in _SAFE_LINK_SCHEMES
    if lowered_name == "src":
        return scheme in _SAFE_IMAGE_SCHEMES
    return True


class _SanitizingHtmlParser(HTMLParser):
    """Rebuild a safe HTML subset for markdown conversion."""

    def __init__(self, *, keep_structure_attrs: bool = False) -> None:
        super().__init__(convert_charrefs=False)
        self._parts: list[str] = []
        self._drop_depth = 0
        self._keep_structure_attrs = keep_structure_attrs

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        normalized = tag.lower()
        if normalized == "embed":
            return
        if normalized in _DROP_CONTENT_TAGS:
            self._drop_depth += 1
            return
        if self._drop_depth > 0:
            return
        serialized_attrs = self._serialize_attrs(attrs)
        self._parts.append(f"<{normalized}{serialized_attrs}>")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        normalized = tag.lower()
        if normalized in _DROP_CONTENT_TAGS or self._drop_depth > 0:
            return
        serialized_attrs = self._serialize_attrs(attrs)
        if normalized in _SELF_CLOSING_TAGS:
            self._parts.append(f"<{normalized}{serialized_attrs} />")
            return
        self._parts.append(f"<{normalized}{serialized_attrs}></{normalized}>")

    def handle_endtag(self, tag: str) -> None:
        normalized = tag.lower()
        if normalized == "embed":
            return
        if normalized in _DROP_CONTENT_TAGS:
            if self._drop_depth > 0:
                self._drop_depth -= 1
            return
        if self._drop_depth > 0 or normalized in _SELF_CLOSING_TAGS:
            return
        self._parts.append(f"</{normalized}>")

    def handle_data(self, data: str) -> None:
        if self._drop_depth > 0 or not data:
            return
        self._parts.append(escape(data, quote=False))

    def handle_entityref(self, name: str) -> None:
        if self._drop_depth > 0:
            return
        self._parts.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        if self._drop_depth > 0:
            return
        self._parts.append(f"&#{name};")

    def handle_comment(self, data: str) -> None:
        _ = data

    def get_html(self) -> str:
        return "".join(self._parts)

    def _serialize_attrs(self, attrs: list[tuple[str, str | None]]) -> str:
        pairs: list[str] = []
        for raw_name, raw_value in attrs:
            name = str(raw_name or "").strip().lower()
            structural = self._keep_structure_attrs and name in _STRUCTURE_ATTRS
            if (
                not name
                or name.startswith("on")
                or name in {"style", "srcset"}
                or (name not in _KEEP_ATTRS and not structural)
            ):
                continue
            value = "" if raw_value is None else str(raw_value)
            if structural:
                value = value[:_STRUCTURE_ATTR_MAX_CHARS]
            if not _is_safe_attr_value(name, value):
                continue
            pairs.append(f' {name}="{escape(value, quote=True)}"')
        return "".join(pairs)


def sanitize_html_for_markdown(
    html: str,
    *,
    max_bytes: int = HTML_SANITIZE_MAX_BYTES,
    keep_structure_attrs: bool = False,
) -> tuple[str, bool]:
    """Return sanitized HTML plus a truncation flag.

    ``keep_structure_attrs`` also keeps ``class``, ``id``, ``role``, ``hidden``, ``aria-hidden``
    and ``itemprop`` (values capped at 200 characters) for the main-content selector.
    """
    raw = str(html or "")
    encoded = raw.encode("utf-8", errors="replace")
    truncated = len(encoded) > max_bytes
    limited = encoded[:max_bytes].decode("utf-8", errors="ignore")
    parser = _SanitizingHtmlParser(keep_structure_attrs=keep_structure_attrs)
    try:
        parser.feed(limited)
        parser.close()
    except Exception:  # noqa: BLE001
        pass
    return parser.get_html(), truncated


def _build_html2text():
    try:
        html2text = importlib.import_module("html2text")
    except ModuleNotFoundError:
        return _FallbackHtml2Text()

    converter = html2text.HTML2Text()
    converter.body_width = 0
    converter.ignore_images = True
    converter.ignore_emphasis = False
    converter.ignore_links = False
    converter.mark_code = True
    converter.protect_links = True
    converter.single_line_break = False
    converter.unicode_snob = True
    return converter


_TAG_BREAK_RE = re.compile(
    r"</?(?:article|aside|blockquote|br|div|h[1-6]|hr|li|p|section|tr|ul|ol)[^>]*>", re.IGNORECASE
)
_TAG_STRIP_RE = re.compile(r"<[^>]+>")


class _FallbackHtml2Text:
    """Small built-in fallback when html2text is unavailable."""

    def handle(self, sanitized_html: str) -> str:
        with_breaks = _TAG_BREAK_RE.sub("\n", sanitized_html)
        stripped = _TAG_STRIP_RE.sub("", with_breaks)
        return unescape(stripped)


def _collapse_markdown(text: str) -> str:
    lines = [
        re.sub(r"[ \t]{2,}", " ", line.rstrip())
        for line in str(text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    ]
    collapsed: list[str] = []
    blank_run = 0
    for line in lines:
        if line:
            blank_run = 0
            collapsed.append(line)
            continue
        blank_run += 1
        if blank_run <= 2:
            collapsed.append("")
    return "\n".join(collapsed).strip()


def convert_html_to_markdown(
    html: str,
    *,
    max_bytes: int = HTML_SANITIZE_MAX_BYTES,
) -> tuple[str, bool]:
    """Sanitize HTML and convert it to markdown."""
    sanitized_html, truncated = sanitize_html_for_markdown(html, max_bytes=max_bytes)
    markdown = _build_html2text().handle(sanitized_html)
    return _collapse_markdown(markdown), truncated


@dataclass(frozen=True)
class FetchConversion:
    """A converted page; ``extraction`` is None when the main-content flag is off."""

    markdown: str
    truncated: bool
    extraction: dict[str, str] | None


def _convert_main_content(
    raw_html: str, sanitized: str, truncated: bool, *, content_mode: str, base_url: str
) -> FetchConversion:
    # The selector and the emitter load here: the flag-off path must not need them.
    from sidecar.ai.tools.builtins.web_main_content import (
        MIN_MAIN_CHARS,
        REASON_SHORT,
        extract_page_metadata,
        metadata_header,
        select_main_content,
    )
    from sidecar.ai.tools.builtins.web_markdown import html_to_markdown

    if content_mode == "full":
        markdown = html_to_markdown(sanitized, base_url=base_url)
        return FetchConversion(markdown, truncated, {"returned": "full", "reason": "requested"})
    selection = select_main_content(sanitized)
    reason = selection.reason
    if selection.confident:
        markdown = html_to_markdown(selection.html, base_url=base_url)
        if len(markdown) >= MIN_MAIN_CHARS:
            header = metadata_header(extract_page_metadata(raw_html), markdown)
            extraction = {"returned": "main", "reason": reason}
            return FetchConversion(header + markdown, truncated, extraction)
        reason = REASON_SHORT  # the emitter kept less than the selector counted
    markdown = html_to_markdown(sanitized, base_url=base_url)
    return FetchConversion(markdown, truncated, {"returned": "full", "reason": reason})


def convert_html_for_fetch(
    html: str,
    *,
    content_mode: str,
    main_content: bool,
    base_url: str = "",
    max_bytes: int = HTML_SANITIZE_MAX_BYTES,
) -> FetchConversion:
    """Convert a fetched HTML page for ``fetch_url``.

    ``main_content`` off is exactly ``convert_html_to_markdown`` (the kill switch's restore).
    On, the page is sanitized once and either the whole page (``full``, or when the selector is
    not confident) or its main content is emitted, with ``extraction`` saying which and why.
    """
    if not main_content:
        markdown, truncated = convert_html_to_markdown(html, max_bytes=max_bytes)
        return FetchConversion(markdown, truncated, None)
    sanitized, truncated = sanitize_html_for_markdown(
        html, max_bytes=max_bytes, keep_structure_attrs=True
    )
    try:
        return _convert_main_content(
            html, sanitized, truncated, content_mode=content_mode, base_url=base_url
        )
    except Exception:  # noqa: BLE001 - see below
        # Two parsers over hostile HTML: a bug in either must not fail the fetch.
        logger.warning("fetch_url main-content conversion failed; using the old one", exc_info=True)
        markdown, truncated = convert_html_to_markdown(html, max_bytes=max_bytes)
        return FetchConversion(
            markdown, truncated, {"returned": "full", "reason": "converter_error"}
        )


def _content_type_mime(content_type: str) -> str:
    return str(content_type or "").split(";", 1)[0].strip().lower()


def is_html_content_type(content_type: str) -> bool:
    """Return True for HTML and XHTML, which must go through the HTML sanitizer."""
    return _content_type_mime(content_type) in _HTML_CONTENT_TYPES


def decode_text_body(payload: bytes, content_type: str) -> str:
    """Decode with the Content-Type charset when Python knows it, else UTF-8 with replacement."""
    for param in str(content_type or "").split(";")[1:]:
        name, _, value = param.partition("=")
        if name.strip().lower() != "charset":
            continue
        charset = value.strip().strip("\"'").strip()
        try:
            return payload.decode(charset, errors="replace")
        except (LookupError, UnicodeError):
            # Unknown label, or a non-text codec such as "base64" or strict-only "idna".
            break
    return payload.decode("utf-8", errors="replace")


def sniff_untyped_body(payload: bytes) -> str:
    """Classify a body that arrived without Content-Type: "binary", "html" or "text"."""
    head = payload[:_UNTYPED_SNIFF_BYTES]
    if b"\x00" in head:
        return "binary"
    lowered = head.lower()
    if any(marker in lowered for marker in _UNTYPED_HTML_MARKERS):
        return "html"
    return "text"


def is_text_content_type(content_type: str) -> bool:
    """Return True if the content type is a text-like type we can process."""
    raw = str(content_type or "").strip().lower()
    mime = raw.split(";", 1)[0].strip()
    if mime in _TEXT_CONTENT_TYPES:
        return True
    # RFC 6839 +json/+xml suffixes are JSON/XML text (e.g. NWS application/geo+json).
    top_level, _, subtype = mime.partition("/")
    return (
        top_level in _TEXT_SUFFIX_TOP_LEVELS
        and "/" not in subtype
        and subtype.endswith(_TEXT_SYNTAX_SUFFIXES)
        and subtype not in _TEXT_SYNTAX_SUFFIXES
    )
