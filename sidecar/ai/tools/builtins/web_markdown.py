"""One-pass HTML-to-Markdown emitter for the ``fetch_url`` tool (standard library only).

The input is the output of ``sanitize_html_for_markdown`` (a whole page or a fragment chosen by
the main-content selector). Page text is untrusted data: nothing here evaluates it or follows a
link found in it.

Design: ``HTMLParser`` drives a stack of frames. Plain blocks need no frame; containers and
inline wrappers each own one frame whose finished text goes to the frame below. A "flat"
frame (link, heading, table cell, ...) folds its content onto one line, so structural tags
inside it are counted and ignored. End tags match in O(1) through per-tag position stacks and
the frame depth is capped, so a hostile page stays linear.
"""

from __future__ import annotations

import re
import urllib.parse
from collections import defaultdict
from collections.abc import Callable
from html.parser import HTMLParser

from sidecar.ai.tools.builtins.web_markdown_text import (
    _Block,
    _indent,
    _join_blocks,
    _line,
    _link_href,
    _link_label,
    _paragraph,
    _render_table,
    _wrap,
)

_WS_RUN = re.compile(r"\s+")
_BACKTICKS = re.compile(r"`+")
_LEADING_NEWLINE = re.compile(r"^\r?\n")

_LINK_SCHEMES = frozenset({"http", "https", "mailto"})
_MIN_FENCE = 3
_MAX_FRAMES = 128
_MAX_INDENT = 12

_SKIP_TAGS = frozenset(
    {"head", "title", "template", "select", "option", "datalist", "textarea", "button"}
)
_HEAD_TAGS = frozenset(
    {"head", "title", "meta", "link", "base", "script", "style", "noscript", "template"}
)
_VOID = frozenset(
    {
        "br", "hr", "img", "input", "meta", "link", "wbr", "source", "area", "col", "base",
        "embed", "param", "track",
    }
)  # fmt: skip
_BLOCK_TAGS = frozenset(
    {
        "p", "div", "section", "article", "main", "header", "footer", "nav", "aside", "figure",
        "figcaption", "address", "details", "summary", "form", "fieldset", "center", "body",
        "html",
    }
)  # fmt: skip
_HEADINGS = ("h1", "h2", "h3", "h4", "h5", "h6")

# Frame keys: root quote list li dl dt dd table tr cell caption h a code strong em pre.
_KEY = {
    "ul": "list", "ol": "list", "blockquote": "quote", "td": "cell", "th": "cell",
    "b": "strong", "strong": "strong", "i": "em", "em": "em",
}  # fmt: skip
_FLAT = frozenset({"dt", "dd", "cell", "caption", "h", "a", "code"})
_INDENTING = frozenset({"list", "quote"})
# Barrier classes: an end tag may not close a frame across a frame of its barrier class.
_CLASSES = {
    "root": ("c",), "quote": ("c",), "list": ("c", "lst"), "li": ("c",), "dl": ("c", "dl"),
    "dt": ("c",), "dd": ("c",), "table": ("c", "tab"), "tr": ("c",), "cell": ("c",),
    "caption": ("c",),
}  # fmt: skip
_BARRIER = {
    "a": "c", "code": "c", "strong": "c", "em": "c", "li": "lst", "cell": "tab", "tr": "tab",
    "caption": "tab", "dt": "dl", "dd": "dl",
}  # fmt: skip
_IGNORABLE = frozenset({"list", "li", "quote", "pre", "table", "dl", "dt", "dd"})
_TABULAR = frozenset({"tr", "cell", "caption"})
_CLEARS = {"list": ("li",), "dl": ("dt", "dd")}

_START_NAMES: dict[str, str] = {
    **dict.fromkeys(_VOID, "_noop"),
    **dict.fromkeys(_BLOCK_TAGS, "_block"),
    **dict.fromkeys(_HEADINGS, "_start_heading"),
    **dict.fromkeys(("ul", "ol", "blockquote", "pre", "table", "dl"), "_start_struct"),
    **dict.fromkeys(("strong", "b", "em", "i", "code"), "_start_inline"),
    **dict.fromkeys(("dt", "dd"), "_start_dd"),
    **dict.fromkeys(("td", "th"), "_start_cell"),
    "br": "_start_br", "hr": "_start_hr", "img": "_start_img", "li": "_start_li",
    "tr": "_start_tr", "caption": "_start_tr", "a": "_start_a",
}  # fmt: skip
_KEYED_ENDS = (
    "ul", "ol", "li", "blockquote", "pre", "table", "dl", "dt", "dd", "tr", "td", "th",
    "caption", "a", "strong", "b", "em", "i", "code",
)  # fmt: skip
_END_NAMES: dict[str, str] = {
    **dict.fromkeys(_VOID, "_noop"),
    **dict.fromkeys(_BLOCK_TAGS, "_block"),
    **dict.fromkeys(_HEADINGS, "_end_heading"),
    **dict.fromkeys(_KEYED_ENDS, "_end_keyed"),
}

_PARSE_ERRORS = (AssertionError, ValueError, IndexError, KeyError, RecursionError)

_Attrs = list[tuple[str, str | None]]


class _Frame:
    __slots__ = (
        "alt", "blocks", "caption", "cells", "href", "implicit", "items", "number", "ordered",
        "parts", "rows", "tag", "width",
    )  # fmt: skip

    def __init__(self, tag: str, number: int = 0, href: str = "", ordered: bool = False) -> None:
        self.tag, self.number, self.href, self.ordered = tag, number, href, ordered
        self.implicit, self.alt, self.caption, self.width = False, "", "", 0
        self.parts: list[str] = []
        self.blocks: list[_Block] = []
        self.items: list[str] = []
        self.cells: list[str] = []
        self.rows: list[list[str]] = []


class _Emitter(HTMLParser):
    def __init__(self, base_url: str) -> None:
        super().__init__(convert_charrefs=True)
        self._base = base_url
        self._stack: list[_Frame] = []
        self._pos: defaultdict[str, list[int]] = defaultdict(list)
        self._bar: dict[str, list[int]] = {"c": [], "lst": [], "tab": [], "dl": []}
        self._ignored: defaultdict[str, int] = defaultdict(int)
        self._flat = 0
        self._in_pre = False
        self._skip_tag = ""
        self._skip_depth = 0
        self._starts: dict[str, Callable[[str, _Attrs], None]] = {
            tag: getattr(self, name) for tag, name in _START_NAMES.items()
        }
        self._ends: dict[str, Callable[[str], None]] = {
            tag: getattr(self, name) for tag, name in _END_NAMES.items()
        }
        self._fin: dict[str, Callable[[_Frame, _Frame], None]] = {
            "strong": lambda f, p: self._fin_emphasis(f, p, "**"),
            "em": lambda f, p: self._fin_emphasis(f, p, "*"), "code": self._fin_code,
            "a": self._fin_a, "h": self._fin_heading, "cell": self._fin_cell,
            "caption": self._fin_caption, "tr": self._fin_tr, "table": self._fin_table,
            "list": self._fin_list, "li": self._fin_li, "quote": self._fin_quote,
            "dl": self._fin_list, "dt": self._fin_term, "dd": self._fin_term, "pre": self._fin_pre,
        }  # fmt: skip
        self._push("root")

    def handle_starttag(self, tag: str, attrs: _Attrs) -> None:
        if self._skip_tag and self._skip_consumes(tag):
            return
        if self._in_pre:
            if tag == "br":
                self._stack[-1].parts.append("\n")
            return
        if tag in _SKIP_TAGS:
            self._skip_tag = tag
            self._skip_depth = 1
            return
        handler = self._starts.get(tag)
        if handler is not None:
            handler(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if self._skip_tag:
            if tag == self._skip_tag:
                self._skip_depth -= 1
                if self._skip_depth <= 0:
                    self._skip_tag = ""
            return
        if self._in_pre:
            if tag == "pre":
                self._close_top()
            return
        handler = self._ends.get(tag)
        if handler is not None:
            handler(tag)

    def handle_data(self, data: str) -> None:
        if self._skip_tag:
            return
        self._stack[-1].parts.append(data if self._in_pre else _WS_RUN.sub(" ", data))

    def result(self) -> str:
        self._close_to(1)
        root = self._stack[0]
        self._flush(root)
        if not root.blocks:
            return ""
        return _join_blocks(root.blocks, False).strip()

    def _skip_consumes(self, tag: str) -> bool:
        if self._skip_tag == "head" and tag not in _HEAD_TAGS:
            self._skip_tag = ""  # an unclosed <head> ends at the first body element
            return False
        if tag == self._skip_tag and tag != "option":
            self._skip_depth += 1
        return True

    def _push(self, tag: str, number: int = 0, href: str = "", ordered: bool = False) -> _Frame:
        frame = _Frame(tag, number, href, ordered)
        index = len(self._stack)
        self._stack.append(frame)
        self._pos[tag].append(index)
        for cls in _CLASSES.get(tag, ()):
            self._bar[cls].append(index)
        if tag in _FLAT:
            self._flat += 1
        elif tag == "pre":
            self._in_pre = True
        return frame

    def _close_top(self) -> None:
        frame = self._stack.pop()
        tag = frame.tag
        self._pos[tag].pop()
        for cls in _CLASSES.get(tag, ()):
            self._bar[cls].pop()
        if tag in _FLAT:
            self._flat -= 1
            if not self._flat:
                self._ignored.clear()
        elif tag == "pre":
            self._in_pre = False
        self._fin[tag](frame, self._stack[-1])

    def _close_to(self, size: int) -> None:
        while len(self._stack) > size:
            self._close_top()

    def _end(self, key: str, barrier: str = "") -> None:
        positions = self._pos[key]
        if not positions:
            return
        index = positions[-1]
        if barrier:
            fences = self._bar[barrier]
            if fences and fences[-1] > index:
                return
        self._close_to(index)

    def _close_sibling(self, key: str, barrier: str) -> None:
        positions = self._pos[key]
        fences = self._bar[barrier]
        if positions and positions[-1] > (fences[-1] if fences else -1):
            self._close_to(positions[-1])

    def _too_deep(self, key: str) -> bool:
        if len(self._stack) >= _MAX_FRAMES:
            return True
        if key not in _INDENTING:
            return False
        return len(self._pos["list"]) + len(self._pos["quote"]) >= _MAX_INDENT

    def _flush(self, frame: _Frame) -> None:
        if frame.parts:
            text = _paragraph("".join(frame.parts))
            frame.parts = []
            if text:
                frame.blocks.append((text, False))

    def _emit(self, parent: _Frame, text: str, is_list: bool = False) -> None:
        self._flush(parent)
        if text:
            parent.blocks.append((text, is_list))

    def _emit_strays(self, frame: _Frame, parent: _Frame) -> None:
        self._flush(frame)
        for text, is_list in frame.blocks:
            self._emit(parent, text, is_list)

    def _boundary(self) -> None:
        top = self._stack[-1]
        if self._flat:
            top.parts.append(" ")
            return
        self._flush(top)
        if top.implicit:
            self._close_top()

    def _ignore_start(self, key: str) -> None:
        self._ignored[key] += 1
        self._boundary()

    def _ignored_end(self, key: str) -> bool:
        count = self._ignored.get(key, 0)
        if not count:
            return False
        self._ignored[key] = count - 1
        for other in _CLEARS.get(key, ()):
            self._ignored[other] = 0
        self._boundary()
        return True

    def _resolve(self, href: str) -> str:
        href = _WS_RUN.sub("%20", href.strip())
        if not href or href.startswith("#"):
            return ""
        try:
            url = urllib.parse.urljoin(self._base, href) if self._base else href
            scheme = urllib.parse.urlsplit(url).scheme
        except ValueError:
            return ""
        return url if scheme.lower() in _LINK_SCHEMES else ""

    def _noop(self, *_args: object) -> None:
        return None

    def _block(self, *_args: object) -> None:
        self._boundary()

    def _start_br(self, _tag: str, _attrs: _Attrs) -> None:
        self._stack[-1].parts.append(" " if self._flat else "\n")

    def _start_hr(self, _tag: str, _attrs: _Attrs) -> None:
        self._boundary()
        if not self._flat:
            self._stack[-1].blocks.append(("---", False))

    def _start_img(self, _tag: str, attrs: _Attrs) -> None:
        links = self._pos["a"]
        if links:
            frame = self._stack[links[-1]]
            if not frame.alt:
                frame.alt = _line(dict(attrs).get("alt") or "")

    def _start_heading(self, tag: str, _attrs: _Attrs) -> None:
        headings = self._pos["h"]
        if headings:
            self._close_to(headings[-1])  # headings do not nest
        self._boundary()
        if not self._flat:
            self._push("h", number=int(tag[1]))

    def _start_struct(self, tag: str, _attrs: _Attrs) -> None:
        key = _KEY.get(tag, tag)
        if self._flat:
            self._ignore_start(key)
            return
        self._boundary()
        if not self._too_deep(key):
            self._push(key, ordered=tag == "ol")

    def _start_li(self, _tag: str, _attrs: _Attrs) -> None:
        if not self._ignored["list"]:
            self._close_sibling("li", "lst")
        if self._flat or self._ignored["list"]:
            self._ignore_start("li")
            return
        if len(self._stack) >= _MAX_FRAMES:
            self._boundary()
            return
        top = self._stack[-1]
        if top.tag != "list":
            self._flush(top)
            self._push("list").implicit = True
        self._push("li")

    def _start_dd(self, tag: str, _attrs: _Attrs) -> None:
        if not self._ignored["dl"]:
            self._close_sibling("dt", "dl")
            self._close_sibling("dd", "dl")
        if self._flat:
            self._ignore_start(tag)
        elif not self._bar["dl"] or len(self._stack) >= _MAX_FRAMES:
            self._boundary()
        else:
            self._close_to(self._bar["dl"][-1] + 1)
            self._push(tag)

    def _table_slot(self) -> int:
        """Index of the table that rows and cells attach to, or -1 outside table scope."""
        tables = self._bar["tab"]
        if tables and not self._ignored["table"] and len(self._stack) < _MAX_FRAMES:
            return tables[-1]
        return -1

    def _start_tr(self, tag: str, _attrs: _Attrs) -> None:
        """Start a row or a caption: both attach directly to the table."""
        table = self._table_slot()
        if table < 0:
            self._boundary()
            return
        self._close_to(table + 1)
        self._push(tag)

    def _start_cell(self, _tag: str, _attrs: _Attrs) -> None:
        table = self._table_slot()
        if table < 0:
            self._boundary()
            return
        rows = self._pos["tr"]
        if rows and rows[-1] > table:
            self._close_to(rows[-1] + 1)
        else:
            self._close_to(table + 1)
            self._push("tr")
        self._push("cell")

    def _start_a(self, _tag: str, attrs: _Attrs) -> None:
        if self._pos["a"]:
            self._end("a", "c")  # a link cannot contain a link
        href = self._resolve(dict(attrs).get("href") or "")
        if href and len(self._stack) < _MAX_FRAMES:
            self._push("a", href=href)

    def _start_inline(self, tag: str, _attrs: _Attrs) -> None:
        if len(self._stack) < _MAX_FRAMES:
            self._push(_KEY.get(tag, tag))

    def _end_heading(self, _tag: str) -> None:
        headings = self._pos["h"]
        if headings:
            self._close_to(headings[-1])
        else:
            self._boundary()

    def _end_keyed(self, tag: str) -> None:
        key = _KEY.get(tag, tag)
        if key in _IGNORABLE and self._ignored_end(key):
            return
        if key in _TABULAR and self._ignored["table"]:
            self._boundary()
            return
        self._end(key, _BARRIER.get(key, ""))

    def _fin_emphasis(self, frame: _Frame, parent: _Frame, mark: str) -> None:
        if frame.blocks:  # emphasis opened around block content: keep the blocks, drop marks
            self._emit_strays(frame, parent)
            return
        parent.parts.append(_wrap("".join(frame.parts), mark))

    def _fin_code(self, frame: _Frame, parent: _Frame) -> None:
        raw = "".join(frame.parts)
        text = _line(raw)
        if not text:
            parent.parts.append(" " if raw else "")
            return
        runs = _BACKTICKS.findall(text)
        fence = "`" * (max(map(len, runs)) + 1) if runs else "`"
        parent.parts.append(f"{fence} {text} {fence}" if runs else f"`{text}`")

    def _fin_a(self, frame: _Frame, parent: _Frame) -> None:
        raw = "".join(frame.parts)
        text = _line(raw)
        lead = trail = ""
        if text:
            lead = " " if raw[:1].isspace() else ""
            trail = " " if raw[-1:].isspace() else ""
        else:
            text = frame.alt
        if not text:
            return
        href = _link_href(frame.href)
        link = f"<{href}>" if text == frame.href else f"[{_link_label(text)}]({href})"
        parent.parts.append(f"{lead}{link}{trail}")

    def _fin_heading(self, frame: _Frame, parent: _Frame) -> None:
        text = _line("".join(frame.parts))
        if text:
            self._emit(parent, "#" * frame.number + " " + text)

    def _fin_cell(self, frame: _Frame, parent: _Frame) -> None:
        if parent.tag == "tr":
            parent.cells.append(_line("".join(frame.parts)))

    def _fin_caption(self, frame: _Frame, parent: _Frame) -> None:
        text = _line("".join(frame.parts))
        if parent.tag == "table":
            parent.caption = text

    def _fin_tr(self, frame: _Frame, parent: _Frame) -> None:
        self._emit_strays(frame, parent)
        if frame.cells:
            parent.rows.append(frame.cells)

    def _fin_table(self, frame: _Frame, parent: _Frame) -> None:
        self._emit_strays(frame, parent)
        self._emit(parent, frame.caption)
        if frame.rows:
            self._emit(parent, _render_table(frame.rows))

    def _fin_li(self, frame: _Frame, parent: _Frame) -> None:
        self._flush(frame)
        if not frame.blocks:
            return
        body = _join_blocks(frame.blocks, True)
        if parent.tag != "list":
            self._emit(parent, body)
            return
        parent.number += 1
        marker = f"{parent.number}. " if parent.ordered else "- "
        parent.width = len(marker)
        first, _, rest = body.partition("\n")
        pad = " " * len(marker)
        parent.items.append(marker + first + ("\n" + _indent(rest, pad) if rest else ""))

    def _fin_list(self, frame: _Frame, parent: _Frame) -> None:
        """Finish a list or a definition list."""
        self._emit_strays(frame, parent)
        if not frame.items:
            return
        text = "\n".join(frame.items)
        if frame.tag == "list" and parent.tag == "list" and parent.items:
            last = parent.items.pop()  # a list written directly inside a list nests
            parent.items.append(last + "\n" + _indent(text, " " * parent.width))
        else:
            self._emit(parent, text, frame.tag == "list")

    def _fin_quote(self, frame: _Frame, parent: _Frame) -> None:
        self._flush(frame)
        if not frame.blocks:
            return
        body = _join_blocks(frame.blocks, False)
        self._emit(parent, "\n".join("> " + ln if ln else ">" for ln in body.split("\n")))

    def _fin_term(self, frame: _Frame, parent: _Frame) -> None:
        text = _line("".join(frame.parts))
        if text and parent.tag == "dl":
            parent.items.append(f"**{text}**" if frame.tag == "dt" else text)

    def _fin_pre(self, frame: _Frame, parent: _Frame) -> None:
        text = _LEADING_NEWLINE.sub("", "".join(frame.parts).rstrip("\r\n"), count=1)
        if not text.strip():
            return
        longest = max((len(run) for run in _BACKTICKS.findall(text)), default=0)
        fence = "`" * max(_MIN_FENCE, longest + 1)
        self._emit(parent, f"{fence}\n{text}\n{fence}")


def html_to_markdown(sanitized_html: str, *, base_url: str = "") -> str:
    """Convert sanitized HTML to Markdown in one pass; never raises.

    Relative ``href`` values resolve against ``base_url`` when it is given; only http, https
    and mailto links are kept. A parse error returns what was emitted so far.
    """
    emitter = _Emitter(str(base_url or ""))
    try:
        emitter.feed(str(sanitized_html or ""))
        emitter.close()
    except _PARSE_ERRORS:
        pass
    return emitter.result()
