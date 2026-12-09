from __future__ import annotations

import time

import pytest

from sidecar.ai.semantic.chunker import _parse_locator, chunk_document, chunk_sections
from sidecar.ai.semantic.code_paths import CODE_SUFFIXES, is_code_path
from sidecar.ai.semantic.store import MAX_CHUNKS_PER_DOCUMENT


def _lines(text: str) -> list[tuple[str, str]]:
    return [(f"L{index}-{index}", line) for index, line in enumerate(text.splitlines(), 1)]


def test_small_paragraphs_merge_and_locator_spans_lines() -> None:
    chunks = chunk_sections(_lines("alpha one\nalpha two\n\nbeta\n\n\ngamma"), max_chars=100)

    assert len(chunks) == 1
    assert chunks[0].locator == "L1-7"
    assert chunks[0].text == "alpha one\nalpha two\n\nbeta\n\ngamma"


def test_paragraphs_split_when_the_budget_is_exceeded_with_overlap() -> None:
    first = "first paragraph " * 4
    second = "second paragraph " * 4
    chunks = chunk_sections(_lines(f"{first}\n\n{second}"), max_chars=80, overlap_chars=20)

    # A22-F2: the second chunk starts with line 1's tail, so its locator covers line 1.
    assert [chunk.locator for chunk in chunks] == ["L1-1", "L1-3"]
    assert chunks[1].text.endswith(second.strip())
    tail = chunks[1].text.split("\n")[0]
    assert tail and first.strip().endswith(tail)  # overlap from the previous tail
    assert len(tail) <= 20


def _assert_recoverable(chunks, sections) -> None:
    """Every line of every chunk is found in the sections its locator names."""
    for chunk in chunks:
        prefix, first, last = _parse_locator(chunk.locator)
        cited = "\n".join(text for locator, text in sections
                          if _parse_locator(locator)[0] == prefix
                          and first <= _parse_locator(locator)[1] <= last)
        for line in chunk.text.split("\n"):
            assert line.strip() in cited, (chunk.locator, line)


def test_overlap_from_a_previous_page_is_inside_the_locator() -> None:
    pages = [("p1", ("Body text of the first page. " * 50) + "Invoice total -12.50 USD"),
             ("p2", "Second page body sentence. " * 60)]
    chunks = chunk_sections(pages)

    carried = next(chunk for chunk in chunks if "-12.50" in chunk.text and "Second" in chunk.text)
    assert carried.locator == "p1-2"
    _assert_recoverable(chunks, pages)


def test_overlap_from_previous_lines_is_inside_the_locator() -> None:
    sections = _lines("\n".join(f"line {n} " + f"only{n}here " * 12 for n in range(1, 41)))
    chunks = chunk_sections(sections, max_chars=300, overlap_chars=120)

    assert len(chunks) > 3
    _assert_recoverable(chunks, sections)
    for previous, chunk in zip(chunks, chunks[1:], strict=False):
        assert _parse_locator(chunk.locator)[1] <= _parse_locator(previous.locator)[2]


def test_markdown_headings_start_a_new_chunk() -> None:
    body = "word " * 30
    text = f"# One\n{body}\n# Two\n{body}"
    chunks = chunk_sections(_lines(text), max_chars=400, overlap_chars=0)

    assert [chunk.text.split("\n")[0] for chunk in chunks] == ["# One", "# Two"]
    assert [chunk.locator for chunk in chunks] == ["L1-2", "L3-4"]


def test_oversize_paragraph_splits_at_a_sentence_boundary() -> None:
    sentence = "This is a sentence that ends here. "
    chunks = chunk_sections([("p2", sentence * 10)], max_chars=100, overlap_chars=0)

    assert len(chunks) > 1
    assert all(len(chunk.text) <= 100 for chunk in chunks)
    assert all(chunk.text.endswith(".") for chunk in chunks)
    assert {chunk.locator for chunk in chunks} == {"p2"}


def test_oversize_paragraph_without_boundaries_hard_splits() -> None:
    chunks = chunk_sections([("L1-1", "x" * 250)], max_chars=100, overlap_chars=0)

    assert [len(chunk.text) for chunk in chunks] == [100, 100, 50]


def test_oversize_multi_line_paragraph_pieces_keep_their_line_spans() -> None:
    lines = [f"line {index} " + "y" * 40 + "." for index in range(1, 7)]
    chunks = chunk_sections(_lines("\n".join(lines)), max_chars=110, overlap_chars=0)

    assert [chunk.locator for chunk in chunks] == ["L1-2", "L3-4", "L5-6"]


def test_page_and_paragraph_locators_span_sections() -> None:
    pages = chunk_sections([("p2", "short page"), ("p3", "another short page")], max_chars=500)
    paras = chunk_sections([(f"para{n}", f"paragraph {n}") for n in range(4, 10)], max_chars=500)

    assert [chunk.locator for chunk in pages] == ["p2-3"]
    assert [chunk.locator for chunk in paras] == ["para4-9"]
    assert paras[0].text.count("\n\n") == 5  # section boundaries are paragraph breaks


def test_whitespace_only_input_has_no_chunks_and_the_cap_holds() -> None:
    assert chunk_sections([("L1-1", "   "), ("L2-2", "")]) == []
    many = [(f"para{n}", "x" * 50) for n in range(1, MAX_CHUNKS_PER_DOCUMENT * 2)]
    chunks = chunk_sections(many, max_chars=60, overlap_chars=0)
    assert len(chunks) == MAX_CHUNKS_PER_DOCUMENT
    assert [chunk.ordinal for chunk in chunks[:3]] == [0, 1, 2]


def test_rejects_bad_sizes() -> None:
    with pytest.raises(ValueError):
        chunk_sections([], max_chars=0)


def test_chunk_document_reports_cap_truncation() -> None:
    from sidecar.ai.semantic.chunker import chunk_document

    many = [(f"para{n}", "x" * 50) for n in range(1, MAX_CHUNKS_PER_DOCUMENT * 2)]
    chunks, truncated = chunk_document(many, max_chars=60, overlap_chars=0)
    assert (len(chunks), truncated) == (MAX_CHUNKS_PER_DOCUMENT, True)
    exact = [(f"para{n}", "x" * 50) for n in range(1, MAX_CHUNKS_PER_DOCUMENT + 1)]
    chunks, truncated = chunk_document(exact, max_chars=60, overlap_chars=0)
    assert (len(chunks), truncated) == (MAX_CHUNKS_PER_DOCUMENT, False)


class _CountingMarks:
    """A block's marks that count every element visit (``__getitem__``)."""

    def __init__(self, marks) -> None:
        self._marks = tuple(marks)
        self.visits = 0

    def __len__(self) -> int:
        return len(self._marks)

    def __getitem__(self, index):
        self.visits += 1
        return self._marks[index]


def test_large_single_paragraph_locators_are_exact_and_mark_visits_linear(monkeypatch) -> None:
    from sidecar.ai.semantic import chunker

    wrapped: list[_CountingMarks] = []
    original = chunker._block_of

    def counting_block_of(units, *, heading=False):
        block = original(units, heading=heading)
        wrapped.append(_CountingMarks(block.marks))
        return chunker._Block(block.text, wrapped[-1], block.heading)  # type: ignore[arg-type]

    monkeypatch.setattr(chunker, "_block_of", counting_block_of)
    lines = [(f"row {n:05d} " + "word " * 10)[:49] for n in range(1, 3001)]  # 50 chars per line
    chunks = chunk_sections(_lines("\n".join(lines)))

    # One 3000-line paragraph splits into 30-line pieces; each chunk after the
    # first carries a ~200-char tail that starts inside the previous piece's line 27.
    assert [chunk.locator for chunk in chunks] == ["L1-30"] + [
        f"L{30 * piece - 3}-{30 * (piece + 1)}" for piece in range(1, 100)]
    _assert_recoverable(chunks, _lines("\n".join(lines)))
    assert len(wrapped) == 1 and len(wrapped[0]) == 3000
    # A22 review R2: every piece rescanned all 3000 marks (about 600,000 visits).
    assert wrapped[0].visits <= 3 * (len(wrapped[0]) + len(chunks))


def _first_lines(chunks) -> list[str]:
    return [chunk.text.split("\n")[0] for chunk in chunks]


def _py_function(name: str, lines: int = 8) -> str:
    body = "\n".join(f"    value_{n} = compute_something({n})  # step {n}" for n in range(lines))
    return f"def {name}(argument):\n{body}\n    return argument"


def _code_chunks(source: str, path: str):
    return chunk_document(_lines(source), max_chars=600, overlap_chars=0, code_path=path)[0]


def test_code_file_chunks_at_def_boundaries() -> None:
    source = f"{_py_function('first')}\n{_py_function('second')}"

    chunks = _code_chunks(source, "pkg/mod.py")

    assert _first_lines(chunks) == ["def first(argument):", "def second(argument):"]
    # Without a code path the two functions form one paragraph and split on size alone.
    plain = chunk_document(_lines(source), max_chars=600, overlap_chars=0)[0]
    assert "def second(argument):" not in _first_lines(plain)


def test_code_file_with_functions_and_a_class_starts_chunks_at_each_definition() -> None:
    method = "    def method(self):\n" + "\n".join(f"        x{n} = {n}" for n in range(30))
    source = (f"{_py_function('alpha', 12)}\n\nclass Box:\n{method}\n\n"
              f"{_py_function('omega', 12)}")

    chunks = _code_chunks(source, "box.py")

    assert _first_lines(chunks)[0] == "def alpha(argument):"
    assert "def omega(argument):" in _first_lines(chunks)
    assert "class Box:" in "\n".join(chunk.text for chunk in chunks)
    _assert_recoverable(chunks, _lines(source))


def test_a_decorator_stays_with_its_function() -> None:
    source = f"{_py_function('first')}\n@cache\n@route('/x')\n{_py_function('second')}"

    chunks = _code_chunks(source, "views.py")

    assert _first_lines(chunks) == ["def first(argument):", "@cache"]
    assert chunks[1].text.split("\n")[:3] == ["@cache", "@route('/x')", "def second(argument):"]


def test_a_hash_comment_is_not_a_heading_in_code_but_is_in_text() -> None:
    body = "word " * 40
    source = f"# setup\n{body}\n# teardown\n{body}"

    code = chunk_document(_lines(source), max_chars=400, overlap_chars=0, code_path="a.py")[0]
    plain = chunk_document(_lines(source), max_chars=400, overlap_chars=0, code_path=None)[0]

    assert "# teardown" in code[0].text
    assert "# teardown" not in _first_lines(code)
    assert _first_lines(plain) == ["# setup", "# teardown"]


def test_typescript_exports_start_chunks() -> None:
    body = "\n".join(f"  console.log('line {n}');" for n in range(14))
    source = (f"export function load(id: string) {{\n{body}\n}}\n"
              f"export const render = () => {{\n{body}\n}}\n"
              f"export default async function main() {{\n{body}\n}}")

    chunks = _code_chunks(source, "src/app.TS")

    assert _first_lines(chunks) == [
        "export function load(id: string) {", "export const render = () => {",
        "export default async function main() {"]


def test_a_markdown_path_chunks_exactly_like_no_code_path() -> None:
    body = "word " * 30
    source = f"# One\n{body}\n# Two\n{body}\ndef not_code():\n    pass"

    as_md = chunk_document(_lines(source), max_chars=400, overlap_chars=0, code_path="notes.md")
    plain = chunk_document(_lines(source), max_chars=400, overlap_chars=0)

    assert as_md == plain


def test_code_chunks_keep_locators_that_cover_their_lines() -> None:
    source = "\n\n".join(_py_function(f"fn_{n}", 10) for n in range(6))
    sections = _lines(source)

    chunks = chunk_document(sections, max_chars=500, overlap_chars=120, code_path="many.py")[0]

    assert len(chunks) > 3
    _assert_recoverable(chunks, sections)


def test_definition_matching_stays_fast_on_hostile_lines() -> None:
    hostile = ["static " * 40_000, "pub(" * 40_000, "const " + "a" * 200_000, " " * 200_000 + "x",
               "export default " * 20_000 + "!", "const x:" + " " * 100_000 + "y"]
    sections = [(f"L{n}-{n}", line) for n, line in enumerate(hostile, 1)]

    started = time.perf_counter()
    chunk_document(sections, code_path="hostile.ts")

    assert time.perf_counter() - started < 5


def test_is_code_path_by_suffix() -> None:
    assert is_code_path("src/app.py") and is_code_path("Main.JAVA") and is_code_path("a/b.Tsx")
    assert is_code_path("scripts/run.ps1") and is_code_path(r"win\dir\x.rs")
    assert not any(is_code_path(path) for path in
                   ("README.md", "notes.txt", "data.json", "c.yaml", "p.html", "s.css", "py", ""))
    assert ".py" in CODE_SUFFIXES and ".md" not in CODE_SUFFIXES
