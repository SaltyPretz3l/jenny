"""fetch_url results: how a response becomes an entry, and the bounded, TTL-limited store.

Row 185: an entry and its cache key depend on the content mode (``main`` or ``full``) and on
the main-content setting, so this module owns both.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from sidecar.ai.error_codes import CMP_WEB_CONTENT_TOO_LARGE, CMP_WEB_FETCH_FAILED
from sidecar.ai.feature_flags import fetch_main_content_enabled
from sidecar.ai.tools.builtins.web_extract import (
    convert_html_for_fetch,
    decode_text_body,
    is_html_content_type,
    is_text_content_type,
    sniff_untyped_body,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.sanitization import sanitize_tool_output

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.web_http import UrlReadResult, ValidatedUrl

CONTENT_MODES = ("main", "full")
# Main text by default; JENNY_ENABLE_FETCH_MAIN_CONTENT=0 restores the old conversion.
_main_content = True


def coerce_content_mode(value: object) -> str:
    """``full`` only for the string ``full`` (any case, padded); anything else is ``main``."""
    if isinstance(value, str) and value.strip().lower() == "full":
        return "full"
    return "main"


def configure_main_content(config: Any) -> bool:
    """Read the main-content flag from ``config``; True when the setting changed."""
    global _main_content  # noqa: PLW0603 - set by configure_web_tools, one tools process
    previous = _main_content
    _main_content = fetch_main_content_enabled(config)
    return _main_content != previous


def mode_cache_key(key: str, content_mode: str) -> str:
    """``main`` keeps the plain key; ``full`` adds a NUL suffix no validated URL carries."""
    if not _main_content:
        return key
    if "\x00" in key:
        return ""  # a requested URL holding a NUL could name another entry: no cache
    return f"{key}\x00full" if key and content_mode == "full" else key


@dataclass(frozen=True)
class _CachedFetchEntry:
    requested_url: str
    final_url: str
    redirect_chain: tuple[str, ...]
    status_code: int
    content_type: str
    content_format: str
    content: str
    truncated: bool
    size_bytes: int
    extraction: dict[str, str] | None = None


class _FetchResponseCache:
    def __init__(self, *, ttl_seconds: int, max_bytes: int) -> None:
        self._ttl_seconds = max(1, int(ttl_seconds))
        self._max_bytes = max(1024, int(max_bytes))
        self._entries: OrderedDict[str, tuple[float, _CachedFetchEntry]] = OrderedDict()
        self._size_bytes = 0
        self._lock = threading.Lock()

    def get(self, key: str) -> _CachedFetchEntry | None:
        token = str(key or "").strip()
        if not token:
            return None
        with self._lock:
            return self._get_locked(token)

    def set(self, key: str, entry: _CachedFetchEntry) -> None:
        token = str(key or "").strip()
        if not token:
            return
        with self._lock:
            existing = self._entries.pop(token, None)
            if existing is not None:
                self._size_bytes = max(0, self._size_bytes - existing[1].size_bytes)
            self._entries[token] = (time.monotonic() + self._ttl_seconds, entry)
            self._entries.move_to_end(token)
            self._size_bytes += entry.size_bytes
            self._evict_if_needed_locked()

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._size_bytes = 0

    def _get_locked(self, token: str) -> _CachedFetchEntry | None:
        entry = self._entries.get(token)
        if entry is None:
            return None
        expires_at, payload = entry
        if expires_at <= time.monotonic():
            self._entries.pop(token, None)
            self._size_bytes = max(0, self._size_bytes - payload.size_bytes)
            return None
        self._entries.move_to_end(token)
        return payload

    def _evict_if_needed_locked(self) -> None:
        while self._entries:
            oldest_key, (expires_at, payload) = next(iter(self._entries.items()))
            if expires_at <= time.monotonic():
                self._entries.pop(oldest_key, None)
                self._size_bytes = max(0, self._size_bytes - payload.size_bytes)
                continue
            if self._size_bytes <= self._max_bytes:
                return
            self._entries.popitem(last=False)
            self._size_bytes = max(0, self._size_bytes - payload.size_bytes)


def build_cached_fetch_entry(
    validated: ValidatedUrl,
    result: UrlReadResult,
    *,
    content_mode: str,
    max_chars: int,
    sanitize_input_chars: int,
) -> _CachedFetchEntry:
    """Turn a fetched response into the entry fetch_url caches and pages through."""
    if result.was_truncated and not result.payload:
        raise ToolExecutionFailure(
            code=CMP_WEB_CONTENT_TOO_LARGE,
            message="Fetched content exceeded the configured size limit.",
            retryable=False,
        )

    content_type = str(result.content_type or "").strip()
    if content_type:
        if not is_text_content_type(content_type):
            mime = content_type.split(";", 1)[0].strip()
            raise ToolExecutionFailure(
                code=CMP_WEB_FETCH_FAILED,
                message=f"Unsupported content type: {mime}",
                retryable=False,
            )
        is_html = is_html_content_type(content_type)
    else:
        # No Content-Type: sniff instead of trusting the body as plain text.
        sniffed = sniff_untyped_body(result.payload)
        if sniffed == "binary":
            raise ToolExecutionFailure(
                code=CMP_WEB_FETCH_FAILED,
                message="Unsupported content: no Content-Type header and the body looks binary.",
                retryable=False,
            )
        is_html = sniffed == "html"

    body = decode_text_body(result.payload, content_type)
    content_format = "text"
    html_truncated = False
    extraction = {"returned": "full", "reason": "not_html"} if _main_content else None
    if is_html:
        conversion = convert_html_for_fetch(
            body,
            content_mode=content_mode,
            main_content=_main_content,
            base_url=result.final_url,
        )
        body, html_truncated = conversion.markdown, conversion.truncated
        extraction = conversion.extraction
        content_format = "markdown"

    # sanitize_tool_output strips control characters itself; cut first so its
    # passes never run over a ~1 MB body that is about to be capped.
    body = sanitize_tool_output(
        body[:sanitize_input_chars],
        max_chars=max_chars,
        tool_name="fetch_url",
    )
    payload_size = len(body.encode("utf-8")) + len(result.final_url.encode("utf-8"))
    return _CachedFetchEntry(
        requested_url=validated.url,
        final_url=result.final_url,
        redirect_chain=result.redirect_chain,
        status_code=result.status_code,
        content_type=content_type,
        content_format=content_format,
        content=body,
        truncated=result.was_truncated or html_truncated,
        size_bytes=payload_size,
        extraction=extraction,
    )
