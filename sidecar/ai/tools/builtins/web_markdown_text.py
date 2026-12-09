"""Text helpers for the ``fetch_url`` Markdown emitter (``web_markdown``), standard library only.

Pure functions over strings: line folding, block joining, tables and link escaping. Page text is
untrusted; a link's label and destination are escaped only where they could end early.
"""

from __future__ import annotations

import re

_SPACES = re.compile(r" {2,}")
_BLANK_RUNS = re.compile(r"\n{3,}")
_MIN_TABLE_CELLS = 2
# A link destination or label must not end early and forge a link of its own.
_HREF_ESCAPES = str.maketrans({"<": "%3C", ">": "%3E", "\\": "%5C"})
_PAREN_ESCAPES = str.maketrans({"(": "%28", ")": "%29"})
_LABEL_ESCAPES = str.maketrans({"\\": "\\\\", "[": "\\[", "]": "\\]"})

_Block = tuple[str, bool]  # (text, is_list)


def _line(raw: str) -> str:
    """Fold text onto one line with single spaces."""
    return _SPACES.sub(" ", raw.replace("\n", " ")).strip()


def _paragraph(raw: str) -> str:
    """Trim every line, keep ``<br>`` breaks and at most one blank line in a row."""
    if "\n" not in raw:
        return _SPACES.sub(" ", raw).strip()
    lines = "\n".join(_SPACES.sub(" ", chunk).strip() for chunk in raw.split("\n"))
    return _BLANK_RUNS.sub("\n\n", lines).strip("\n")


def _wrap(raw: str, mark: str) -> str:
    """Wrap the trimmed text in ``mark``, leaving surrounding whitespace outside."""
    core = raw.strip()
    return raw.replace(core, mark + core + mark, 1) if core else raw


def _join_blocks(blocks: list[_Block], tight: bool) -> str:
    out = [blocks[0][0]]
    previous_list = blocks[0][1]
    for text, is_list in blocks[1:]:
        out.append("\n" if tight and is_list and not previous_list else "\n\n")
        out.append(text)
        previous_list = is_list
    return "".join(out)


def _indent(text: str, pad: str) -> str:
    return "\n".join(pad + line if line else line for line in text.split("\n"))


def _render_table(rows: list[list[str]]) -> str:
    if not any(len(row) >= _MIN_TABLE_CELLS for row in rows):
        return "\n\n".join(" ".join(cell for cell in row if cell) for row in rows)
    width = max(len(row) for row in rows)

    def render(row: list[str], pad: int = 0) -> str:
        cells = [cell.replace("|", "\\|") for cell in row] + [""] * pad
        return "| " + " | ".join(cells) + " |"

    # Only the header is padded: Markdown fills a short body row, and padding every row would
    # grow the output with rows times the widest row (a hostile page asks for gigabytes).
    separator = "| " + " | ".join(["---"] * width) + " |"
    header = render(rows[0], width - len(rows[0]))
    return "\n".join([header, separator, *(render(row) for row in rows[1:])])


def _balanced(text: str, opener: str, closer: str) -> bool:
    depth = 0
    for char in text:
        if char == opener:
            depth += 1
        elif char == closer:
            depth -= 1
            if depth < 0:
                return False
    return depth == 0


def _link_href(href: str) -> str:
    """Encode what could end a destination early; balanced parentheses (wiki URLs) stay."""
    href = href.translate(_HREF_ESCAPES)
    if "(" in href or ")" in href:
        return href if _balanced(href, "(", ")") else href.translate(_PAREN_ESCAPES)
    return href


def _link_label(text: str) -> str:
    """Escape brackets only when they could close the label early; ``[1]`` stays."""
    if "\\" not in text and ("[" not in text and "]" not in text or _balanced(text, "[", "]")):
        return text
    return text.translate(_LABEL_ESCAPES)
