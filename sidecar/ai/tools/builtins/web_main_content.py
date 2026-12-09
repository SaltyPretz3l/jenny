"""Main-content selector for `fetch_url` (row 185).

Works on the sanitizer's output (`sanitize_html_for_markdown(..., keep_structure_attrs=True)`):
drops menus, footers, sidebars and other clutter, picks the page's main block, and reports whether
it is confident enough to replace the whole page. Returns HTML; the Markdown emitter converts it.
Standard library only, no recursion: every walk uses an explicit stack or a flat node list, so a
hostile page costs time proportional to its node count (capped by `MAX_NODES` and `MAX_DEPTH`).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from html import escape
from html.parser import HTMLParser

REASON_LANDMARK = "landmark"
REASON_SCORED = "scored"
REASON_SHORT = "short"
REASON_LOW_SHARE = "low_share"
REASON_NO_CANDIDATE = "no_candidate"
REASON_TOO_LARGE = "too_large"
REASON_LINK_LIST = "link_list"

MIN_MAIN_CHARS = 250
MIN_MAIN_SHARE = 0.2
# A chosen block whose text is more than this share link text is a link list (an index, a
# category page): the whole page is the content, so it is returned instead.
MAX_MAIN_LINK_DENSITY = 0.5
MAX_NODES = 60_000
MAX_DEPTH = 400

# Tuning surface: a closed list of whole class/id tokens (lower-case) that mark clutter.
CLUTTER_WORDS = frozenset(
    {
        "cookie", "cookies", "consent", "gdpr", "sidebar", "share", "sharing", "social",
        "related", "recommended", "newsletter", "subscribe", "promo", "advert",
        "advertisement", "ads", "sponsor", "sponsored", "breadcrumb", "breadcrumbs",
        "navbar", "popup", "modal", "overlay", "toolbar", "skip", "masthead", "trending",
        "outbrain", "taboola", "recirculation", "promoted",
    }
)  # fmt: skip
# Compound class/id names that no single word marks; matched inside each name, "_" read as "-".
CLUTTER_PHRASES = (
    "more-like-this", "more-from", "more-stories", "read-next", "you-may-like", "you-might-like",
    "also-bought", "also-viewed", "most-read", "most-popular",
)  # fmt: skip

_CLUTTER_TAGS = frozenset({"nav", "footer", "aside", "form", "dialog", "button"})
# web_markdown skips these subtrees, so their text must not count as main text.
_UNRENDERED_TAGS = frozenset({"template", "select", "option", "datalist", "textarea", "button"})
_CLUTTER_ROLES = frozenset(
    {"navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alertdialog"}
)
_STRUCTURE_ATTRS = frozenset({"class", "id", "role", "hidden", "aria-hidden", "itemprop"})
_VOID_TAGS = frozenset(
    {"br", "hr", "img", "input", "meta", "link", "wbr", "source", "area", "col", "base",
     "embed", "param", "track"}
)  # fmt: skip
_HEAD_TAGS = frozenset({"title", "meta", "link", "base", "style", "script", "noscript", "template"})
_BLOCK_TAGS = frozenset(
    {"address", "article", "aside", "blockquote", "details", "div", "dl", "dd", "dt", "fieldset",
     "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header",
     "hgroup", "hr", "li", "main", "menu", "nav", "ol", "p", "pre", "section", "table", "tr",
     "ul"}
)  # fmt: skip
# tag -> (open tags a new one closes, tags that stop the search for such an open tag)
_SIBLING_RULES: dict[str, tuple[frozenset[str], frozenset[str]]] = {
    "li": (frozenset({"li"}), frozenset({"ul", "ol", "menu"})),
    "dt": (frozenset({"dt", "dd"}), frozenset({"dl"})),
    "dd": (frozenset({"dt", "dd"}), frozenset({"dl"})),
    "tr": (frozenset({"tr"}), frozenset({"table", "thead", "tbody", "tfoot"})),
    "td": (frozenset({"td", "th"}), frozenset({"tr", "table"})),
    "th": (frozenset({"td", "th"}), frozenset({"tr", "table"})),
    "option": (frozenset({"option"}), frozenset({"select", "datalist", "optgroup"})),
}
_SCORED_TAGS = frozenset({"p", "pre", "blockquote", "td", "li", "dd", "div"})
_ROOT_TAG = "[root]"
_TOKEN_SPLIT = re.compile(r"[^a-z0-9]+")
_SPACE_RUNS = re.compile(r"\s+")

MIN_PARAGRAPH_CHARS = 25
# A paragraph's points reach this many ancestors: all to the parent, half to the grandparent,
# then a third per level (Readability's decay), so a thread of posts scores on its container.
_ANCESTOR_LEVELS = 5
# This many scored siblings sharing a tag and a class token, or a tag and no class at all
# (posts, answers, results), promote
# their container; looked for up to _REPEAT_LEVELS levels above the best block.
REPEAT_MIN = 3
_REPEAT_LEVELS = 3
_CHARS_PER_BONUS = 100
_MAX_LENGTH_BONUS = 3
_METADATA_SCAN_CHARS = 256 * 1024
_TITLE_MAX_CHARS = 300
_FIELD_MAX_CHARS = 200
_PUBLISHED_KEYS = (
    "article:published_time",
    "og:published_time",
    "datepublished",
    "date",
    "dc.date",
    "pubdate",
)


@dataclass(frozen=True)
class MainContentSelection:
    html: str
    confident: bool
    reason: str
    main_chars: int
    page_chars: int


@dataclass(frozen=True)
class PageMetadata:
    title: str = ""
    byline: str = ""
    published: str = ""


class _TooLarge(Exception):
    pass


class _Node:
    __slots__ = (
        "tag", "attrs", "parent", "children", "hidden", "in_article", "clutter", "dead",
        "vis", "vis_link", "kept", "kept_link", "ptext", "pcommas", "score",
    )  # fmt: skip

    def __init__(self, tag: str, attrs: dict[str, str], parent: _Node | None) -> None:
        self.tag = tag
        self.attrs = attrs
        self.parent = parent
        self.children: list[_Node | str] = []
        self.hidden = "hidden" in attrs or attrs.get("aria-hidden", "").strip().lower() == "true"
        self.in_article = False
        self.clutter = False
        self.dead = False
        self.vis = 0
        self.vis_link = 0
        self.kept = 0
        self.kept_link = 0
        self.ptext = 0
        self.pcommas = 0
        self.score = 0.0


def _text_len(text: str) -> int:
    return len(" ".join(text.split()))


class _TreeBuilder(HTMLParser):
    """Build a light tree, repairing the usual real-world markup (no recursion)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node(_ROOT_TAG, {}, None)
        self.nodes: list[_Node] = [self.root]
        self._stack: list[_Node] = [self.root]
        self._open: dict[str, int] = {}
        self._seen_page_tags: set[str] = set()
        self._in_head = False
        self._in_title = False
        self._elements = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self._skips_start(tag) or self._repeats_page_tag(tag):
            return
        self._close_implied(tag)
        self._elements += 1
        if self._elements > MAX_NODES:
            raise _TooLarge
        values: dict[str, str] = {}
        for name, value in attrs:
            values.setdefault(name, value or "")
        node = _Node(tag, values, self._stack[-1])
        self._stack[-1].children.append(node)
        self.nodes.append(node)
        if tag in _VOID_TAGS:
            return
        if len(self._stack) > MAX_DEPTH:
            raise _TooLarge
        self._stack.append(node)
        self._open[tag] = self._open.get(tag, 0) + 1

    def handle_endtag(self, tag: str) -> None:
        if self._in_title:
            self._in_title = tag != "title"
            return
        if tag == "head":
            self._in_head = False
        elif tag not in _VOID_TAGS and tag not in {"html", "body"} and self._open.get(tag):
            self._pop_through(self._nearest(tag))

    def handle_data(self, data: str) -> None:
        if not (self._in_head or self._in_title):
            self._stack[-1].children.append(data)

    def _skips_start(self, tag: str) -> bool:
        if self._in_title:
            return True
        if tag in {"title", "head"}:
            self._in_title = tag == "title"
            self._in_head = self._in_head or tag == "head"
            return True
        if self._in_head:
            if tag in _HEAD_TAGS:
                return True
            self._in_head = False
        return False

    def _repeats_page_tag(self, tag: str) -> bool:
        if tag not in {"html", "body"}:
            return False
        repeated = tag in self._seen_page_tags
        self._seen_page_tags.add(tag)
        return repeated

    def _close_implied(self, tag: str) -> None:
        if tag in _BLOCK_TAGS and self._open.get("p"):
            self._pop_through(self._nearest("p"))
        rule = _SIBLING_RULES.get(tag)
        if rule is None:
            return
        closers, boundaries = rule
        if not any(self._open.get(name) for name in closers):
            return
        for node in reversed(self._stack):
            if node.tag in closers:
                self._pop_through(node)
                return
            if node.tag in boundaries:
                return

    def _nearest(self, tag: str) -> _Node:
        for node in reversed(self._stack):
            if node.tag == tag:
                return node
        raise LookupError(tag)  # callers check the open count first

    def _pop_through(self, target: _Node) -> None:
        while True:
            node = self._stack.pop()
            self._open[node.tag] -= 1
            if node is target:
                return


def _tokens(value: str) -> set[str]:
    return {token for token in _TOKEN_SPLIT.split(value.lower()) if token}


# A tag or role match is clutter up to half the page's text; a class or id word, which can
# misfire on a layout name, only up to a third.
_TAG_GUARD = 2
_WORD_GUARD = 3


def _clutter_guard(node: _Node) -> int:
    """0 when not clutter, else the share divisor its text must stay under to count as clutter."""
    attrs = node.attrs
    if node.tag in _CLUTTER_TAGS or (node.tag == "header" and not node.in_article):
        return _TAG_GUARD
    if _tokens(attrs.get("role", "")) & _CLUTTER_ROLES:
        return _TAG_GUARD
    # A BEM modifier ("post__body--masthead-layout") names a variant, not what the block is.
    classes = " ".join(name.split("--", 1)[0] for name in attrs.get("class", "").split())
    names = f"{classes} {attrs.get('id', '')}"
    if _tokens(names) & CLUTTER_WORDS:
        return _WORD_GUARD
    names = names.lower().replace("_", "-")
    return _WORD_GUARD if any(phrase in names for phrase in CLUTTER_PHRASES) else 0


def _measure_visible(nodes: list[_Node]) -> None:
    """Bottom-up visible text and link text, leaving `hidden` nodes out."""
    for node in reversed(nodes):
        if node.hidden:
            continue
        total = 0
        link = 0
        for child in node.children:
            if isinstance(child, str):
                total += _text_len(child)
            else:
                total += child.vis
                link += child.vis_link
        node.vis = total
        node.vis_link = total if node.tag == "a" else link


def _mark_clutter(nodes: list[_Node], page_chars: int) -> None:
    """Top-down, in document order: parents are marked before their children."""
    for node in nodes[1:]:
        parent = node.parent
        if parent is None:
            continue
        node.in_article = (
            parent.in_article or parent.tag in {"article", "main"} or _is_landmark(parent)
        )
        guard = 0 if node.hidden else _clutter_guard(node)
        node.clutter = bool(guard) and node.vis * guard <= page_chars
        node.dead = parent.dead or node.hidden or node.clutter or node.tag in _UNRENDERED_TAGS


def _measure_kept(nodes: list[_Node]) -> None:
    """Bottom-up text, link text, own-paragraph text and commas, leaving dead nodes out."""
    for node in reversed(nodes):
        if node.dead:
            continue
        total = link = flow = commas = 0
        for child in node.children:
            if isinstance(child, str):
                size = _text_len(child)
                total += size
                flow += size
                commas += child.count(",")
            elif not child.dead:
                total += child.kept
                link += child.kept_link
                if child.tag not in _BLOCK_TAGS:
                    flow += child.ptext
                    commas += child.pcommas
        node.kept = total
        node.kept_link = total if node.tag == "a" else link
        node.ptext = flow
        node.pcommas = commas


def _is_landmark(node: _Node) -> bool:
    if node.tag == "main" or "main" in _tokens(node.attrs.get("role", "")):
        return True
    return "articlebody" in _tokens(node.attrs.get("itemprop", ""))


def _pick_landmark(nodes: list[_Node]) -> _Node | None:
    live = [node for node in nodes if not node.dead]
    landmarks = [node for node in live if _is_landmark(node)]
    if landmarks:
        return max(landmarks, key=lambda node: node.kept)
    articles = [node for node in live if node.tag == "article"]
    return articles[0] if len(articles) == 1 else None


def _pick_scored(nodes: list[_Node], page: _Node) -> _Node | None:
    for node in nodes:
        if node.dead or node.tag not in _SCORED_TAGS or node.ptext < MIN_PARAGRAPH_CHARS:
            continue
        bonus = min(_MAX_LENGTH_BONUS, node.ptext // _CHARS_PER_BONUS)
        points = 1 + node.pcommas + bonus
        ancestor, level = node.parent, 0
        while ancestor is not None and level < _ANCESTOR_LEVELS:
            ancestor.score += points / (level * 3 if level > 1 else level + 1)
            ancestor, level = ancestor.parent, level + 1
    best: _Node | None = None
    best_score = 0.0
    for node in nodes:
        if node.score <= 0 or node.dead or node.tag == "html":
            continue
        if node.tag == _ROOT_TAG and node is not page:
            continue
        density = node.kept_link / node.kept if node.kept else 0.0
        if node.score * (1 - density) > best_score:
            best, best_score = node, node.score * (1 - density)
    return None if best is None else _promote_repeated(best)


def _repeats(node: _Node, other: _Node) -> bool:
    if other.dead or other.score <= 0 or other.tag != node.tag:
        return False
    mine, theirs = _tokens(node.attrs.get("class", "")), _tokens(other.attrs.get("class", ""))
    return bool(mine & theirs) if mine or theirs else True


def _promote_repeated(best: _Node) -> _Node:
    """A post among several posts (answers, results) widens to the container holding them all."""
    node = best
    for _ in range(_REPEAT_LEVELS):
        parent = node.parent
        if parent is None or parent.dead or parent.tag in {"html", _ROOT_TAG}:
            break
        repeats = sum(
            1 for child in parent.children if isinstance(child, _Node) and _repeats(node, child)
        )
        if repeats >= REPEAT_MIN:
            return parent
        node = parent
    return best


def _attr_text(attrs: dict[str, str]) -> str:
    return "".join(
        f' {name}="{escape(value, quote=True)}"'
        for name, value in attrs.items()
        if name not in _STRUCTURE_ATTRS
    )


def _serialize(root: _Node) -> str:
    parts: list[str] = []
    stack: list[_Node | str] = [root]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            parts.append(item)
            continue
        if item.tag in _VOID_TAGS:
            parts.append(f"<{item.tag}{_attr_text(item.attrs)} />")
            continue
        if item.tag != _ROOT_TAG:
            parts.append(f"<{item.tag}{_attr_text(item.attrs)}>")
            stack.append(f"</{item.tag}>")
        for child in reversed(item.children):
            if isinstance(child, str):
                stack.append(escape(child, quote=False))
            elif not child.dead:
                stack.append(child)
    return "".join(parts)


def _unconfident(reason: str, main_chars: int = 0, page_chars: int = 0) -> MainContentSelection:
    return MainContentSelection("", False, reason, main_chars, page_chars)


def _build(sanitized_html: str) -> list[_Node]:
    builder = _TreeBuilder()
    builder.feed(sanitized_html)
    builder.close()
    return builder.nodes


def _select(sanitized_html: str) -> MainContentSelection:
    nodes = _build(sanitized_html)
    page = next((node for node in nodes if node.tag == "body"), nodes[0])
    _measure_visible(nodes)
    page_chars = page.vis
    _mark_clutter(nodes, page_chars)
    _measure_kept(nodes)
    root = _pick_landmark(nodes)
    reason = REASON_LANDMARK
    if root is None:
        root, reason = _pick_scored(nodes, page), REASON_SCORED
    if root is None:
        return _unconfident(REASON_NO_CANDIDATE, 0, page_chars)
    if root.kept < MIN_MAIN_CHARS:
        return _unconfident(REASON_SHORT, root.kept, page_chars)
    if root.kept < MIN_MAIN_SHARE * page_chars:
        return _unconfident(REASON_LOW_SHARE, root.kept, page_chars)
    if root.kept_link > MAX_MAIN_LINK_DENSITY * root.kept:
        return _unconfident(REASON_LINK_LIST, root.kept, page_chars)
    return MainContentSelection(_serialize(root), True, reason, root.kept, page_chars)


def select_main_content(sanitized_html: str) -> MainContentSelection:
    """Pick the page's main block from sanitized HTML; never raises."""
    try:
        return _select(str(sanitized_html or ""))
    except _TooLarge:
        return _unconfident(REASON_TOO_LARGE)
    except (ArithmeticError, LookupError, RuntimeError, TypeError, ValueError, AssertionError):
        return _unconfident(REASON_NO_CANDIDATE)


class _MetaStop(Exception):
    pass


class _MetaParser(HTMLParser):
    """Collect `<title>` and `<meta>` values; stop at `</head>` or `<body>`."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.meta: dict[str, str] = {}
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "body":
            raise _MetaStop
        if tag == "title":
            self._in_title = True
        elif tag == "meta":
            values = {name.lower(): value or "" for name, value in attrs}
            content = _SPACE_RUNS.sub(" ", values.get("content", "")).strip()
            for key in ("name", "property", "itemprop"):
                if content and values.get(key):
                    self.meta.setdefault(values[key].strip().lower(), content)

    def handle_endtag(self, tag: str) -> None:
        if tag == "head":
            raise _MetaStop
        if tag == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title += data


def _clean(value: str, limit: int) -> str:
    return _SPACE_RUNS.sub(" ", value).strip()[:limit]


def extract_page_metadata(raw_html: str) -> PageMetadata:
    """Title, byline and published date from the raw page's head; never raises."""
    parser = _MetaParser()
    try:
        parser.feed(str(raw_html or "")[:_METADATA_SCAN_CHARS])
        parser.close()
    except _MetaStop:
        pass
    except (ArithmeticError, LookupError, RuntimeError, TypeError, ValueError, AssertionError):
        return PageMetadata()
    meta = parser.meta
    byline = meta.get("author", "")
    if not byline and not meta.get("article:author", "").lower().startswith("http"):
        byline = meta.get("article:author", "")
    published = next((meta[key] for key in _PUBLISHED_KEYS if key in meta), "")
    return PageMetadata(
        title=_clean(meta.get("og:title") or parser.title, _TITLE_MAX_CHARS),
        byline=_clean(byline, _FIELD_MAX_CHARS),
        published=_clean(published, _FIELD_MAX_CHARS),
    )


def _first_line_is_heading(markdown: str) -> bool:
    for line in markdown.splitlines():
        if line.strip():
            return line.lstrip().startswith("#")
    return False


def metadata_header(metadata: PageMetadata, markdown: str) -> str:
    """Lines for above the main text, or "" when there is nothing to add."""
    lines: list[str] = []
    if metadata.title and not _first_line_is_heading(markdown):
        lines.append(f"# {metadata.title}")
    if metadata.byline and metadata.published:
        lines.append(f"By {metadata.byline} · {metadata.published}")
    elif metadata.byline:
        lines.append(f"By {metadata.byline}")
    elif metadata.published:
        lines.append(f"Published {metadata.published}")
    return "\n".join(lines) + "\n\n" if lines else ""
