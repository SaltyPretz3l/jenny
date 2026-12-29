"""Loopback HTTP client and process-local config for offline Wikipedia tools."""

from __future__ import annotations

import html
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Any

from sidecar.ai.config_models import WikipediaConfig
from sidecar.ai.config_sections import parse_wikipedia_config
from sidecar.ai.error_codes import (
    CMP_TOOL_WIKIPEDIA_INVALID,
    CMP_TOOL_WIKIPEDIA_UNAVAILABLE,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure

REQUEST_TIMEOUT_SECONDS = 15.0
MAX_ARTICLE_BYTES = 4 * 1024 * 1024
# A search shows only an article's title and first words, and may try several titles (JB-649).
MAX_OPENING_BYTES = 512 * 1024
MAX_SEARCH_BYTES = 512 * 1024
MAX_REDIRECT_HOPS = 5
MAX_ARTICLE_PATH_CHARS = 300

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_HTTP_OK = 200
_HTTP_NOT_FOUND = 404
_HTTP_SERVER_ERROR = 500

# Alias kept for public re-export from ``wikipedia.__init__``.
WikipediaSettings = WikipediaConfig


@dataclass(frozen=True)
class SearchHit:
    """One hit parsed from ``kiwix-serve``'s OpenSearch RSS XML."""

    title: str
    path: str
    snippet: str


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(  # type: ignore[override]  # noqa: PLR0913 - stdlib override signature
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


# Never use the system proxy and never auto-follow redirects (a redirect must
# be checked and rewritten from /content/ back to /raw/).
_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    _NoRedirectHandler(),
)

# Single shared mutable container (see docs/TOOLS.md: never rebind).
_SETTINGS_STATE: dict[str, WikipediaConfig | None] = {"settings": None}


def configure_wikipedia_tools(config: Any) -> None:
    """Apply runtime configuration to process-local Wikipedia settings."""
    _SETTINGS_STATE.clear()
    if config is None:
        _SETTINGS_STATE["settings"] = None
        return
    raw_block = (
        config.get("wikipedia")
        if isinstance(config, dict)
        else getattr(config, "wikipedia", None)
    )
    _SETTINGS_STATE["settings"] = parse_wikipedia_config(raw_block)


def get_wikipedia_settings() -> WikipediaConfig | None:
    return _SETTINGS_STATE.get("settings")


def require_wikipedia_settings() -> WikipediaConfig:
    settings = get_wikipedia_settings()
    if settings is None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_UNAVAILABLE,
            message="Offline Wikipedia is not available right now.",
            retryable=True,
        )
    return settings


def wiki_article_url(wiki_host: str, article_path: str) -> str:
    """Canonical public Wikipedia URL for an article path."""
    normalized = article_path.strip().replace(" ", "_")
    encoded = urllib.parse.quote(normalized, safe="/:_.-~()")
    return f"https://{wiki_host}/wiki/{encoded}"


def _is_safe_article_path(normalized: str) -> bool:
    if not normalized or len(normalized) > MAX_ARTICLE_PATH_CHARS:
        return False
    if _CONTROL_CHAR_RE.search(normalized):
        return False
    if normalized.startswith("/") or "\\" in normalized:
        return False
    return not any(segment in {".", ".."} for segment in normalized.split("/"))


def _validate_article_path(candidate: str) -> str:
    cleaned = candidate.strip()
    if not cleaned or _CONTROL_CHAR_RE.search(cleaned):
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message="Article title must be a non-empty string.",
            retryable=False,
        )
    normalized = cleaned.replace(" ", "_")
    if not _is_safe_article_path(normalized):
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message="Invalid article path.",
            retryable=False,
        )
    return normalized


def normalize_article_target(raw: str, settings: WikipediaConfig) -> str:
    """Accept an article title, search path, or ``https://<wiki_host>/wiki/...`` URL."""
    text = str(raw or "").strip()
    if not text:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message="Missing article title.",
            retryable=False,
        )
    lowered = text.lower()
    if lowered.startswith(("http://", "https://")):
        parsed = urllib.parse.urlsplit(text)
        host = (parsed.hostname or "").lower()
        if host != settings.wiki_host or not parsed.path.startswith("/wiki/"):
            raise ToolExecutionFailure(
                code=CMP_TOOL_WIKIPEDIA_INVALID,
                message=(
                    f"URL must point to https://{settings.wiki_host}/wiki/<article>."
                ),
                retryable=False,
            )
        tail = urllib.parse.unquote(parsed.path[len("/wiki/") :])
        return _validate_article_path(tail)

    content_prefix = f"/content/{settings.book}/"
    raw_prefix = f"/raw/{settings.book}/content/"
    if text.startswith(content_prefix):
        tail = urllib.parse.unquote(text[len(content_prefix) :].split("#", 1)[0].split("?", 1)[0])
        return _validate_article_path(tail)
    if text.startswith(raw_prefix):
        tail = urllib.parse.unquote(text[len(raw_prefix) :].split("#", 1)[0].split("?", 1)[0])
        return _validate_article_path(tail)
    return _validate_article_path(text)


def extract_redirect_article_path(
    location: str,
    *,
    settings: WikipediaConfig,
) -> str:
    """Extract the target article path from a kiwix-serve redirect; refuse all others."""
    raw = str(location or "").strip()
    if not raw or _CONTROL_CHAR_RE.search(raw):
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message="Wikipedia server returned an invalid redirect target.",
            retryable=False,
        )
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme or parsed.netloc:
        base_parts = urllib.parse.urlsplit(settings.base_url)
        if (
            parsed.scheme.lower() != base_parts.scheme.lower()
            or parsed.netloc.lower() != base_parts.netloc.lower()
        ):
            raise ToolExecutionFailure(
                code=CMP_TOOL_WIKIPEDIA_INVALID,
                message="Refused redirect outside the local Wikipedia server.",
                retryable=False,
            )
    if parsed.query:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message="Refused redirect carrying unexpected query parameters.",
            retryable=False,
        )
    path = parsed.path
    for prefix in (f"/content/{settings.book}/", f"/raw/{settings.book}/content/"):
        if path.startswith(prefix):
            tail = urllib.parse.unquote(path[len(prefix) :])
            return _validate_article_path(tail)
    raise ToolExecutionFailure(
        code=CMP_TOOL_WIKIPEDIA_INVALID,
        message="Refused redirect outside the configured Wikipedia book.",
        retryable=False,
    )


def _read_bounded(response: Any, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    remaining = max_bytes
    while remaining > 0:
        chunk = response.read(min(65536, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _http_get(
    url: str,
    *,
    max_bytes: int,
    timeout_s: float = REQUEST_TIMEOUT_SECONDS,
) -> tuple[int, Any, bytes]:
    request = urllib.request.Request(url, method="GET")
    try:
        with _OPENER.open(request, timeout=timeout_s) as response:
            status = int(getattr(response, "status", _HTTP_OK))
            return status, response.headers, _read_bounded(response, max_bytes)
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.headers, b""
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_UNAVAILABLE,
            message="Local Wikipedia server is unavailable.",
            retryable=True,
        ) from exc


def _fetch_raw_with_redirects(
    settings: WikipediaConfig,
    initial_path: str,
    max_bytes: int,
) -> tuple[str, str] | None:
    current = initial_path
    for _ in range(MAX_REDIRECT_HOPS + 1):
        quoted = urllib.parse.quote(current, safe="")
        url = f"{settings.base_url}/raw/{settings.book}/content/{quoted}"
        status, headers, body = _http_get(url, max_bytes=max_bytes)
        if status == _HTTP_OK:
            return current, body.decode("utf-8", errors="replace")
        if status == _HTTP_NOT_FOUND:
            return None
        if status in {301, 302, 303, 307, 308}:
            location = headers.get("Location") if headers is not None else ""
            current = extract_redirect_article_path(str(location or ""), settings=settings)
            continue
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_UNAVAILABLE,
            message=f"Local Wikipedia server returned HTTP {status}.",
            retryable=status >= _HTTP_SERVER_ERROR,
        )
    raise ToolExecutionFailure(
        code=CMP_TOOL_WIKIPEDIA_INVALID,
        message="Wikipedia article exceeded the redirect limit.",
        retryable=False,
    )


def fetch_article_html(
    settings: WikipediaConfig,
    article_path: str,
    *,
    max_bytes: int = MAX_ARTICLE_BYTES,
) -> tuple[str, str] | None:
    """Fetch ``(final_path, html)`` for *article_path*, trying capital first letter on 404."""
    candidates = [article_path]
    capitalized = article_path[:1].upper() + article_path[1:]
    if capitalized != article_path:
        candidates.append(capitalized)
    for candidate in candidates:
        found = _fetch_raw_with_redirects(settings, candidate, max_bytes)
        if found is not None:
            return found
    return None


def _path_from_search_link(link: str, book: str, fallback_title: str) -> str | None:
    prefix = f"/content/{book}/"
    raw = str(link or "").strip()
    if raw.startswith(prefix):
        tail = raw[len(prefix) :].split("#", 1)[0].split("?", 1)[0]
        decoded = urllib.parse.unquote(tail).strip().replace(" ", "_")
        if _is_safe_article_path(decoded):
            return decoded
        return None
    fallback = fallback_title.strip().replace(" ", "_")
    return fallback if _is_safe_article_path(fallback) else None


def search_wikipedia_xml(
    settings: WikipediaConfig,
    pattern: str,
    *,
    limit: int,
) -> list[SearchHit]:
    """Run ``GET /search?...&format=xml`` against the configured kiwix-serve."""
    query = urllib.parse.urlencode(
        {
            "books.name": settings.book,
            "pattern": pattern,
            "pageLength": limit,
            "format": "xml",
        }
    )
    url = f"{settings.base_url}/search?{query}"
    status, _headers, body = _http_get(url, max_bytes=MAX_SEARCH_BYTES)
    if status != _HTTP_OK:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_UNAVAILABLE,
            message=f"Local Wikipedia search failed (HTTP {status}).",
            retryable=status >= _HTTP_SERVER_ERROR,
        )
    try:
        text = body.decode("utf-8", errors="replace")
        if "<!DOCTYPE" in text:  # kiwix-serve sends none, and an old expat expands what one defines
            raise ET.ParseError("unexpected document type")
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_UNAVAILABLE,
            message="Local Wikipedia search returned malformed XML.",
            retryable=True,
        ) from exc

    hits: list[SearchHit] = []
    for item in root.iter("item"):
        title = html.unescape((item.findtext("title") or "").strip())
        if not title:
            continue
        link = item.findtext("link") or ""
        path = _path_from_search_link(link, settings.book, title)
        if path is None:
            continue
        description = item.find("description")
        raw_desc = "" if description is None else "".join(description.itertext())
        snippet = _WS_RE.sub(" ", html.unescape(_TAG_RE.sub(" ", raw_desc))).strip()[:300]
        hits.append(SearchHit(title=title, path=path, snippet=snippet))
    return hits
