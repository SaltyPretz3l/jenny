"""Cut and convert Wikipedia ZIM HTML fragments before markdown conversion.

Kiwix Wikipedia articles have no ``<section>`` tags and the longest ones exceed
``convert_html_for_fetch``'s 1 MiB cap. We scan headings across the whole page,
slice only the lead or requested section, keep only the TeX of each formula,
strip ``<a>`` tags (preserving link text without URLs), and pass the small
fragment to ``convert_html_for_fetch``.

A pattern that looks for an end that is not there reads to the end of the page, once for each start
(JB-649). So each one is given the text only up to the last end in it: then every start finds one.
A start tag that is itself never closed ends at the next one of its kind.
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass

from sidecar.ai.tools.builtins.web_extract import convert_html_for_fetch


def _element(tag: str) -> re.Pattern[str]:
    """One whole element: its attributes, which may hold a ``<``, and what is in it."""
    return re.compile(
        rf"<{tag}\b([^<>]*(?:<(?!/?{tag}\b)[^<>]*)*)>(.*?)</{tag}\s*>", re.IGNORECASE | re.DOTALL)


_TITLE_RE = _element("title")
_H1_RE = _element("h1")
_SECTION_HEADING_RES = {level: _element(f"h{level}") for level in range(2, 7)}
_MATH_BLOCK_RE = _element("math")
_ANNOTATION_RE = _element("annotation")
_TEX_ENCODING_RE = re.compile(r"encoding\s*=\s*[\"']application/x-tex[\"']", re.IGNORECASE)
_ALTTEXT_RE = re.compile(r"\balttext\s*=\s*[\"']([^\"']+)[\"']", re.IGNORECASE)
_ANCHOR_TAG_RE = re.compile(r"</?a\b[^>]*>", re.IGNORECASE)
_TAG_RE = re.compile(r"<[^>]+>")
_PARAGRAPH_RE = _element("p")
_STYLE_RE = _element("style")
_WS_RE = re.compile(r"\s+")
_DISPLAYSTYLE_RE = re.compile(r"^\{\s*\\displaystyle\s+(.*)\}$", re.DOTALL)
_MIN_SNIPPET_PARAGRAPH_CHARS = 20


def _through_last(text: str, tag: str) -> int:
    """Where the last closing *tag* of *text* ends, or 0 without one."""
    end = 0
    for match in re.finditer(rf"</{tag}\s*>", text, re.IGNORECASE):
        end = match.end()
    return end


def _drop_tags(text: str, replacement: str = "", pattern: re.Pattern[str] = _TAG_RE) -> str:
    end = text.rfind(">") + 1
    return pattern.sub(replacement, text[:end]) + text[end:]


def _plain(fragment: str, between: str = "") -> str:
    return _WS_RE.sub(" ", html.unescape(_drop_tags(fragment, between))).strip()


@dataclass(frozen=True)
class HeadingSpan:
    """Position and cleaned title of one ``<h2>``..``<h6>`` heading."""

    level: int
    name: str
    start: int
    end: int


def extract_title(html_text: str, fallback_path: str) -> str:
    match = _TITLE_RE.search(html_text, 0, _through_last(html_text, "title"))
    if match:
        cleaned = _plain(match.group(2))
        if cleaned:
            return cleaned
    return fallback_path.replace("_", " ").strip()


def extract_headings(html_text: str) -> list[HeadingSpan]:
    """Return every ``<h2>``..``<h6>`` heading in document order."""
    matches = [
        (match, level)
        for level, pattern in _SECTION_HEADING_RES.items()
        for match in pattern.finditer(html_text, 0, _through_last(html_text, f"h{level}"))
    ]
    headings: list[HeadingSpan] = []
    end = 0
    for match, level in sorted(matches, key=lambda found: found[0].start()):
        if match.start() < end:
            continue  # inside the heading before it
        end = match.end()
        name = _plain(match.group(2))
        if name:
            headings.append(
                HeadingSpan(
                    level=level,
                    name=name,
                    start=match.start(),
                    end=match.end(),
                )
            )
    return headings


def slice_lead_html(html_text: str, headings: list[HeadingSpan]) -> str:
    """Slice the article lead (infobox included) before the first section heading."""
    end = headings[0].start if headings else len(html_text)
    h1_match = _H1_RE.search(html_text, 0, _through_last(html_text[:end], "h1"))
    start = h1_match.end() if h1_match else 0
    return html_text[start:end]


def slice_section_html(
    html_text: str,
    headings: list[HeadingSpan],
    wanted: str,
) -> tuple[str, str] | None:
    """Return ``(matched_name, html_fragment)`` for *wanted* (including subsections)."""
    target = wanted.strip().lower()
    if not target or not headings:
        return None
    exact = [idx for idx, heading in enumerate(headings) if heading.name.lower() == target]
    found = exact or [idx for idx, heading in enumerate(headings) if target in heading.name.lower()]
    if not found:
        return None
    index = found[0]
    first = headings[index]
    end = len(html_text)
    for later in headings[index + 1 :]:
        if later.level <= first.level:
            end = later.start
            break
    return first.name, html_text[first.start : end]


def _replace_math_with_tex(match: re.Match[str]) -> str:
    block = match.group(0)
    annotations = list(_ANNOTATION_RE.finditer(block, 0, _through_last(block, "annotation")))
    if annotations:
        tex_match = next(
            (found for found in annotations if _TEX_ENCODING_RE.search(found.group(1))),
            annotations[0],
        )
        tex = html.unescape(tex_match.group(2)).strip()
    else:
        alt_match = _ALTTEXT_RE.search(block)
        if not alt_match:
            return block
        tex = html.unescape(alt_match.group(1)).strip()
    unwrapped = _DISPLAYSTYLE_RE.match(tex) if tex.endswith("}") else None
    if unwrapped:
        tex = unwrapped.group(1).strip()
    return f"<span>{html.escape(tex, quote=False)}</span>"


def prepare_wikipedia_html(fragment: str) -> str:
    """Keep only TeX for formulas; drop style sheets, whose text would stay, and ``<a>`` tags."""
    styles_end = _through_last(fragment, "style")
    fragment = _STYLE_RE.sub("", fragment[:styles_end]) + fragment[styles_end:]
    end = _through_last(fragment, "math")
    without_math_dupes = _MATH_BLOCK_RE.sub(_replace_math_with_tex, fragment[:end]) + fragment[end:]
    return _drop_tags(without_math_dupes, pattern=_ANCHOR_TAG_RE)


def convert_wikipedia_fragment(fragment: str, *, base_url: str) -> str:
    """Convert one pre-sliced Wikipedia HTML fragment into clean markdown."""
    prepared = prepare_wikipedia_html(fragment)
    conversion = convert_html_for_fetch(
        prepared,
        content_mode="full",
        main_content=True,
        base_url=base_url,
    )
    return conversion.markdown.strip()


def extract_lead_opening_text(html_text: str, *, max_chars: int = 280) -> str:
    """Extract the opening words of an article's lead for exact-title search snippets."""
    headings = extract_headings(html_text)
    lead = prepare_wikipedia_html(slice_lead_html(html_text, headings))
    paragraphs: list[str] = []
    for match in _PARAGRAPH_RE.finditer(lead, 0, _through_last(lead, "p")):
        text = _plain(match.group(2), " ")
        if len(text) < _MIN_SNIPPET_PARAGRAPH_CHARS:
            continue
        paragraphs.append(text)
        if sum(len(part) for part in paragraphs) >= max_chars:
            break
    if not paragraphs:
        fallback = _plain(lead, " ")
        return fallback[:max_chars].strip()
    joined = " ".join(paragraphs)
    if len(joined) <= max_chars:
        return joined
    return joined[: max_chars - 1].rstrip() + "…"
