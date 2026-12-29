"""``wiki_search`` and ``wiki_read`` built-in tool handlers (row 288)."""

from __future__ import annotations

import json
import re
from contextlib import suppress
from datetime import date
from typing import Any, cast

from sidecar.ai.error_codes import CMP_TOOL_WIKIPEDIA_INVALID
from sidecar.ai.tools.builtins.web_search_providers import citations_from_sources
from sidecar.ai.tools.builtins.wikipedia.client import (
    MAX_OPENING_BYTES,
    SearchHit,
    WikipediaSettings,
    fetch_article_html,
    normalize_article_target,
    require_wikipedia_settings,
    search_wikipedia_xml,
    wiki_article_url,
)
from sidecar.ai.tools.builtins.wikipedia.html_cut import (
    convert_wikipedia_fragment,
    extract_headings,
    extract_lead_opening_text,
    extract_title,
    slice_lead_html,
    slice_section_html,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.sanitization import sanitize_tool_output, sanitize_tool_output_no_truncate

_MAX_QUERY_CHARS = 500
_DEFAULT_MAX_RESULTS = 5
_MAX_RESULTS_CAP = 10
_DEFAULT_READ_CHARS = 6000
_MIN_READ_CHARS = 500
_MAX_READ_CHARS = 12_000
_MAX_SECTION_LEAD_CHARS = 2400
_MAX_SECTIONS_LISTED = 60
_RESPONSE_SERIALIZATION_BUDGET = 16_000
_RESPONSE_TRIM_HEADROOM = 64
_NOTE_RESERVE = 300
_MAX_PHRASE_WORDS = 6
_MAX_PHRASE_PROBES = 6
_MAX_TITLE_MATCHES = 2
_MAX_SNIPPET_CHARS = 280
_MAX_TITLE_CHARS = 200
_TOKEN_RE = re.compile(r"[\w'\u2019-]+")

STOP_WORDS = frozenset(
    "what is the a an of in on do does did was were who whom which when where why how you your "
    "call are to be it that with by for has have had know and".split()
)


def _coerce_int(arguments: dict[str, object], key: str, default: int) -> int:
    value = arguments.get(key, default)
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(cast(Any, value))
    except (TypeError, ValueError):
        return default


def _sanitize_text(text: str, *, max_chars: int, tool_name: str) -> str:
    return sanitize_tool_output(text, max_chars=max_chars, tool_name=tool_name).strip()


def _edition_label(settings: WikipediaSettings) -> str:
    edition = settings.edition.strip()
    if not edition:
        return "Wikipedia"
    if edition.lower().startswith("wikipedia"):
        return edition
    with suppress(ValueError):  # the file's own date, as a reader says it
        edition = date.fromisoformat(edition).strftime("%B %Y")
    return f"Wikipedia, {edition}"


def _source_snippet(edition: str, text: str) -> str:
    """What a source card shows: which copy the text is from, then its opening."""
    return f"{edition} · {text}"[:_MAX_SNIPPET_CHARS]


def keywords_for_search(query: str) -> str:
    """Drop question stop-words from *query* for kiwix-serve full-text search."""
    kept = [word for word in _TOKEN_RE.findall(query) if word.lower() not in STOP_WORDS]
    return " ".join(kept) or query.strip()


def title_phrases(query: str) -> list[str]:
    """Candidate article-title phrases from *query*, longest first, capped at 6."""
    words = _TOKEN_RE.findall(query)
    phrases: list[str] = []
    seen: set[str] = set()
    for size in range(min(_MAX_PHRASE_WORDS, len(words)), 0, -1):
        for start in range(len(words) - size + 1):
            part = words[start : start + size]
            leading_stop = part[0].lower() in STOP_WORDS - {"the"}
            if leading_stop or part[-1].lower() in STOP_WORDS:
                continue
            phrase = " ".join(part)
            key = phrase.lower()
            if key in seen:
                continue
            seen.add(key)
            phrases.append(phrase)
            if len(phrases) >= _MAX_PHRASE_PROBES:
                return phrases
    return phrases


def _exact_title_hits(
    settings: WikipediaSettings,
    query: str,
    *,
    limit: int,
) -> list[SearchHit]:
    hits: list[SearchHit] = []
    seen_paths: set[str] = set()
    cap = min(_MAX_TITLE_MATCHES, limit)
    for phrase in title_phrases(query):
        try:
            target = normalize_article_target(phrase, settings)
        except ToolExecutionFailure:
            continue
        found = fetch_article_html(settings, target, max_bytes=MAX_OPENING_BYTES)
        if found is None:
            continue
        final_path, html_text = found
        key = final_path.lower()
        if key in seen_paths:
            continue
        seen_paths.add(key)
        title = extract_title(html_text, final_path)
        snippet = extract_lead_opening_text(html_text, max_chars=_MAX_SNIPPET_CHARS)
        hits.append(SearchHit(title=title, path=final_path, snippet=snippet))
        if len(hits) >= cap:
            break
    return hits


def _combined_search(
    settings: WikipediaSettings,
    query: str,
    *,
    limit: int,
) -> list[SearchHit]:
    hits = _exact_title_hits(settings, query, limit=limit)
    seen_paths = {hit.path.lower() for hit in hits}
    seen_titles = {hit.title.lower() for hit in hits}
    if len(hits) < limit:
        pattern = keywords_for_search(query)
        for hit in search_wikipedia_xml(settings, pattern, limit=limit):
            if hit.path.lower() in seen_paths or hit.title.lower() in seen_titles:
                continue
            seen_paths.add(hit.path.lower())
            seen_titles.add(hit.title.lower())
            hits.append(hit)
            if len(hits) >= limit:
                break
    return hits[:limit]


def _trim_sections_to_budget(payload: dict[str, Any], serialized: str) -> str:
    sections = payload.get("sections")
    while (
        len(serialized) > _RESPONSE_SERIALIZATION_BUDGET
        and isinstance(sections, list)
        and len(sections) > 1
    ):
        sections = sections[: max(1, len(sections) // 2)]
        payload["sections"] = sections
        payload["sections_truncated"] = True
        serialized = json.dumps(payload, ensure_ascii=False)
    return serialized


def _serialize_within_budget(  # noqa: PLR0913 - keyword-only paging context
    payload: dict[str, Any],
    *,
    trim_content: bool = False,
    total_chars: int = 0,
    offset: int = 0,
    prefix_len: int = 0,
    section_name: str = "",
) -> str:
    serialized = json.dumps(payload, ensure_ascii=False)
    if len(serialized) <= _RESPONSE_SERIALIZATION_BUDGET:
        return serialized
    if not trim_content:
        return _trim_sections_to_budget(payload, serialized)
    while len(serialized) > _RESPONSE_SERIALIZATION_BUDGET and payload.get("content"):
        text = str(payload["content"])
        per_char = max(1.0, (len(json.dumps(text, ensure_ascii=False)) - 2) / len(text))
        excess = len(serialized) - _RESPONSE_SERIALIZATION_BUDGET
        excess += _RESPONSE_TRIM_HEADROOM + (0 if "note" in payload else _NOTE_RESERVE)
        new_len = max(0, len(text) - int(excess / per_char) - 1)
        payload["content"] = text[:new_len]
        payload["truncated"] = True
        body_shown = max(0, new_len - prefix_len)
        next_off = offset + body_shown
        if total_chars and next_off > offset and next_off < total_chars:
            payload["next_offset"] = next_off
            label = f' and section="{section_name}"' if section_name else ""
            payload["note"] = (
                f"Showing characters {offset}-{next_off} of {total_chars}. "
                f"Call wiki_read again with the same article{label} and offset={next_off} "
                "to continue."
            )
        elif next_off <= offset:
            payload.pop("next_offset", None)
        sources = payload.get("sources")
        if isinstance(sources, list) and sources:
            sources[0]["snippet"] = _source_snippet(
                str(payload.get("edition", "")), payload["content"]
            )
        serialized = json.dumps(payload, ensure_ascii=False)
    if len(serialized) > _RESPONSE_SERIALIZATION_BUDGET:
        serialized = _trim_sections_to_budget(payload, serialized)
    return serialized


def wiki_search_tool(arguments: dict[str, object], workspace: object) -> ToolHandlerResult:
    """Search the local offline Wikipedia copy."""
    _ = workspace
    settings = require_wikipedia_settings()
    query = str(arguments.get("query", "")).strip()
    if not query:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message="Missing search query.",
            retryable=False,
        )
    if len(query) > _MAX_QUERY_CHARS:
        raise ToolExecutionFailure(
            code=CMP_TOOL_WIKIPEDIA_INVALID,
            message=f"Query exceeds maximum length of {_MAX_QUERY_CHARS} characters.",
            retryable=False,
        )
    limit = max(
        1,
        min(_MAX_RESULTS_CAP, _coerce_int(arguments, "max_results", _DEFAULT_MAX_RESULTS)),
    )
    hits = _combined_search(settings, query, limit=limit)
    edition = _edition_label(settings)

    results: list[dict[str, str]] = []
    sources: list[dict[str, str]] = []
    for hit in hits:
        title = _sanitize_text(hit.title, max_chars=_MAX_TITLE_CHARS, tool_name="wiki_search")
        snippet = _sanitize_text(
            hit.snippet, max_chars=_MAX_SNIPPET_CHARS, tool_name="wiki_search"
        )
        url = wiki_article_url(settings.wiki_host, hit.path)
        results.append({"title": title, "path": hit.path, "snippet": snippet, "url": url})
        sources.append(
            {
                "url": url, "title": title, "source_type": "wikipedia",
                "snippet": _source_snippet(edition, snippet),
            }
        )

    citations = citations_from_sources(sources)
    payload: dict[str, Any] = {
        "query": query,
        "provider": "wikipedia",
        "edition": edition,
        "results": results,
        "answer": "",
        "error": "",
        "sources": sources,
        "citations": citations,
        "missing_source_metadata": len(citations) == 0,
        "source_url": citations[0]["url"] if citations else "",
    }
    if not results:
        payload["note"] = "No matching articles found in offline Wikipedia."
    return ToolHandlerResult(output=_serialize_within_budget(payload), success=True)


def _not_found_result(
    settings: WikipediaSettings,
    requested: str,
) -> ToolHandlerResult:
    matches = _combined_search(settings, requested.replace("_", " "), limit=5)
    formatted = [
        {
            "title": _sanitize_text(hit.title, max_chars=_MAX_TITLE_CHARS, tool_name="wiki_read"),
            "path": hit.path,
            "snippet": _sanitize_text(
                hit.snippet, max_chars=_MAX_SNIPPET_CHARS, tool_name="wiki_read"
            ),
            "url": wiki_article_url(settings.wiki_host, hit.path),
        }
        for hit in matches
    ]
    note = (
        f'No exact article found for "{requested}". Call wiki_read with one of these matching '
        "paths, or try wiki_search."
        if formatted
        else f'No article found for "{requested}". Try wiki_search with a different title.'
    )
    payload: dict[str, Any] = {
        "ok": True,
        "found": False,
        "requested_article": requested,
        "edition": _edition_label(settings),
        "matches": formatted,
        "note": note,
        "sources": [],
        "citations": [],
        "missing_source_metadata": True,
        "source_url": "",
    }
    return ToolHandlerResult(output=_serialize_within_budget(payload), success=True)


def _article_sources_payload(
    *, url: str, title: str, snippet: str
) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    sources = [{"url": url, "title": title, "snippet": snippet, "source_type": "wikipedia"}]
    return sources, citations_from_sources(sources)


def _build_section_content(  # noqa: PLR0913 - keyword-only section slice inputs
    *,
    html_text: str,
    headings: list[Any],
    section_html: str,
    base_url: str,
    offset: int,
    max_chars: int,
) -> tuple[str, int, int, bool, int]:
    section_md = sanitize_tool_output_no_truncate(
        convert_wikipedia_fragment(section_html, base_url=base_url),
        tool_name="wiki_read",
    ).strip()
    total_chars = len(section_md)
    if offset > 0:
        page = section_md[offset : offset + max_chars]
        shown = len(page)
        return page, total_chars, shown, offset + shown < total_chars, 0

    lead_html = slice_lead_html(html_text, headings)
    lead_md = sanitize_tool_output_no_truncate(
        convert_wikipedia_fragment(lead_html, base_url=base_url),
        tool_name="wiki_read",
    ).strip()
    lead_cap = min(_MAX_SECTION_LEAD_CHARS, max_chars // 2)
    lead_prefix = lead_md[:lead_cap].rstrip()
    section_budget = max(200, max_chars - len(lead_prefix) - 4) if lead_prefix else max_chars
    section_page = section_md[:section_budget]
    shown = len(section_page)
    if lead_prefix:
        combined = f"{lead_prefix}\n\n{section_page}"
        return combined, total_chars, shown, shown < total_chars, len(lead_prefix) + 2
    return section_page, total_chars, shown, shown < total_chars, 0


def _section_not_found_result(  # noqa: PLR0913 - keyword-only response fields
    *,
    title: str,
    final_path: str,
    raw_article: str,
    redirected: bool,
    edition: str,
    url: str,
    wanted_section: str,
    section_names: list[str],
    sections_truncated: bool,
) -> ToolHandlerResult:
    sources, citations = _article_sources_payload(
        url=url,
        title=title,
        snippet=_source_snippet(edition, f'Section "{wanted_section}" not found.'),
    )
    payload: dict[str, Any] = {
        "ok": True,
        "found": True,
        "section_found": False,
        "title": title,
        "path": final_path,
        "requested_article": raw_article,
        "redirected": redirected,
        "edition": edition,
        "url": url,
        "content": "",
        "note": f'No section matching "{wanted_section}".',
        "sources": sources,
        "citations": citations,
        "missing_source_metadata": False,
        "source_url": url,
    }
    if section_names:
        payload["sections"] = section_names
        if sections_truncated:
            payload["sections_truncated"] = True
    return ToolHandlerResult(output=_serialize_within_budget(payload), success=True)


def wiki_read_tool(arguments: dict[str, object], workspace: object) -> ToolHandlerResult:
    """Read an article's lead or a named section from the offline Wikipedia copy."""
    _ = workspace
    settings = require_wikipedia_settings()
    raw_article = str(arguments.get("article", "")).strip()
    target = normalize_article_target(raw_article, settings)
    wanted_section = str(arguments.get("section", "") or "").strip()
    offset = max(0, _coerce_int(arguments, "offset", 0))
    max_chars = max(
        _MIN_READ_CHARS,
        min(_MAX_READ_CHARS, _coerce_int(arguments, "max_chars", _DEFAULT_READ_CHARS)),
    )

    found = fetch_article_html(settings, target)
    if found is None:
        return _not_found_result(settings, raw_article)

    final_path, html_text = found
    title = _sanitize_text(
        extract_title(html_text, final_path),
        max_chars=_MAX_TITLE_CHARS,
        tool_name="wiki_read",
    )
    url = wiki_article_url(settings.wiki_host, final_path)
    edition = _edition_label(settings)
    headings = extract_headings(html_text)
    sections_truncated = len(headings) > _MAX_SECTIONS_LISTED
    section_names = [
        _sanitize_text(heading.name, max_chars=120, tool_name="wiki_read")
        for heading in headings[:_MAX_SECTIONS_LISTED]
    ]
    base_url = f"https://{settings.wiki_host}/wiki/"
    redirected = final_path.lower() != target.lower()

    if wanted_section:
        matched = slice_section_html(html_text, headings, wanted_section)
        if matched is None:
            return _section_not_found_result(
                title=title,
                final_path=final_path,
                raw_article=raw_article,
                redirected=redirected,
                edition=edition,
                url=url,
                wanted_section=wanted_section,
                section_names=section_names,
                sections_truncated=sections_truncated,
            )

        matched_name, section_html = matched
        content, total_chars, shown, has_more, prefix_len = _build_section_content(
            html_text=html_text,
            headings=headings,
            section_html=section_html,
            base_url=base_url,
            offset=offset,
            max_chars=max_chars,
        )
        section_label = _sanitize_text(matched_name, max_chars=120, tool_name="wiki_read")
    else:
        lead_html = slice_lead_html(html_text, headings)
        lead_md = sanitize_tool_output_no_truncate(
            convert_wikipedia_fragment(lead_html, base_url=base_url),
            tool_name="wiki_read",
        ).strip()
        total_chars = len(lead_md)
        content = lead_md[offset : offset + max_chars]
        shown = len(content)
        has_more = offset + shown < total_chars
        prefix_len = 0
        section_label = ""

    sources, citations = _article_sources_payload(
        url=url, title=title, snippet=_source_snippet(edition, content)
    )
    payload: dict[str, Any] = {
        "ok": True,
        "found": True,
        "title": title,
        "path": final_path,
        "requested_article": raw_article,
        "redirected": redirected,
        "edition": edition,
        "url": url,
        "section": section_label,
        "offset": offset,
        "total_chars": total_chars,
        "truncated": has_more,
        "content": content,
        "sources": sources,
        "citations": citations,
        "missing_source_metadata": False,
        "source_url": url,
    }
    if section_names and not wanted_section:
        payload["sections"] = section_names
        if sections_truncated:
            payload["sections_truncated"] = True
    if offset > 0 and offset >= total_chars:
        payload["note"] = f"offset {offset} is past the end ({total_chars} characters)."
    elif has_more:
        next_offset = offset + shown
        payload["next_offset"] = next_offset
        sec_part = f' and section="{section_label}"' if section_label else ""
        payload["note"] = (
            f"Showing characters {offset}-{next_offset} of {total_chars}. "
            f"Call wiki_read again with the same article{sec_part} and offset={next_offset} "
            "to continue."
        )

    serialized = _serialize_within_budget(
        payload,
        trim_content=True,
        total_chars=total_chars,
        offset=offset,
        prefix_len=prefix_len,
        section_name=section_label,
    )
    return ToolHandlerResult(output=serialized, success=True)
