"""Tests for the one-pass HTML-to-Markdown emitter used by fetch_url."""

# new-test-file: web_markdown.py is a new module (row 185 lane C) with its own surface; the
# existing test_web_extract.py covers the sanitizer and the legacy converter, not this emitter.

from __future__ import annotations

import time

import pytest

from sidecar.ai.tools.builtins.web_extract import sanitize_html_for_markdown
from sidecar.ai.tools.builtins.web_markdown import html_to_markdown


def md(html: str, base: str = "") -> str:
    return html_to_markdown(html, base_url=base)


class TestHeadingsAndParagraphs:
    @pytest.mark.parametrize("level", [1, 2, 3, 4, 5, 6])
    def test_each_heading_level(self, level: int) -> None:
        assert md(f"<h{level}>Title</h{level}>") == "#" * level + " Title"

    def test_heading_inline_text_on_one_line(self) -> None:
        html = '<h2><a href="https://e.com">Link</a> and <em>it</em><br>more</h2>'
        assert md(html) == "## [Link](https://e.com) and *it* more"

    def test_heading_with_block_child_stays_one_line(self) -> None:
        assert md("<h2><div>x</div></h2>") == "## x"

    def test_unclosed_heading_ends_at_next_heading(self) -> None:
        assert md("<h2>A<h3>B") == "## A\n\n### B"

    def test_paragraphs_separated_by_one_blank_line(self) -> None:
        assert md("<p>one</p><p>two</p>") == "one\n\ntwo"

    def test_divs_and_unclosed_paragraphs(self) -> None:
        assert md("<div>a</div><div>b</div>") == "a\n\nb"
        assert md("<p>one<p>two") == "one\n\ntwo"

    def test_loose_text_between_blocks(self) -> None:
        assert md("before<p>mid</p>after") == "before\n\nmid\n\nafter"

    def test_empty_blocks_do_not_add_blank_lines(self) -> None:
        assert md("<p>a</p><div></div><div> </div><p>b</p>") == "a\n\nb"

    def test_all_block_elements_start_a_new_block(self) -> None:
        for tag in (
            "section", "article", "main", "header", "footer", "nav", "aside", "figure",
            "figcaption", "address", "details", "summary", "form", "fieldset", "center",
        ):  # fmt: skip
            assert md(f"x<{tag}>y</{tag}>z") == "x\n\ny\n\nz", tag

    def test_empty_and_whitespace_input(self) -> None:
        assert md("") == ""
        assert md("  \n\t ") == ""


class TestInline:
    def test_br_is_a_line_break(self) -> None:
        assert md("<p>a<br>b</p>") == "a\nb"
        assert md("<p>a <br /> b</p>") == "a\nb"

    def test_repeated_br_keeps_one_blank_line(self) -> None:
        assert md("<p>a<br><br><br>b</p>") == "a\n\nb"

    def test_hr_is_a_rule_line(self) -> None:
        assert md("<p>a</p><hr><p>b</p>") == "a\n\n---\n\nb"

    def test_strong_and_em(self) -> None:
        html = "<p>x <strong>bold</strong> <em>it</em> <b>b</b> <i>i</i></p>"
        assert md(html) == "x **bold** *it* **b** *i*"

    def test_empty_emphasis_is_dropped(self) -> None:
        assert md("<p>a<strong> </strong>b<em></em>c</p>") == "a bc"

    def test_emphasis_keeps_outer_spaces_outside_markers(self) -> None:
        assert md("<p>a<strong> bold </strong>b</p>") == "a **bold** b"

    def test_emphasis_around_blocks_is_dropped_not_broken(self) -> None:
        assert md("<strong><p>a</p><p>b</p></strong>") == "a\n\nb"

    def test_inline_code(self) -> None:
        assert md("<p>Use <code>x = 1</code> here</p>") == "Use `x = 1` here"

    def test_inline_code_with_backtick_uses_longer_fence(self) -> None:
        assert md("<p><code>a`b</code></p>") == "`` a`b ``"
        assert md("<p><code>a``b</code></p>") == "``` a``b ```"

    def test_empty_inline_code_is_dropped(self) -> None:
        assert md("<p>a<code></code>b</p>") == "ab"

    def test_images_are_dropped(self) -> None:
        assert md('<p>a<img src="x.png" alt="pic">b</p>') == "ab"

    def test_unknown_elements_are_inline(self) -> None:
        html = "<p>a<foo>b</foo><span>c</span><custom-element>d</custom-element></p>"
        assert md(html) == "abcd"

    def test_inline_elements_do_not_insert_spaces(self) -> None:
        assert md("<p>a<span>b</span><span>c</span></p>") == "abc"


class TestWhitespaceAndEntities:
    def test_whitespace_runs_collapse(self) -> None:
        assert md("<p>  a \n\n   b\t c  </p>") == "a b c"

    def test_nbsp_collapses_to_one_space(self) -> None:
        assert md("<p>a\xa0\xa0b&nbsp;&nbsp;c</p>") == "a b c"

    def test_no_leading_or_trailing_spaces_on_lines(self) -> None:
        assert md("<p>  a  <br>  b  </p>") == "a\nb"

    def test_entities_decode(self) -> None:
        assert md("<p>a &amp; b &#39;c&#39; d&nbsp;e &lt;x&gt;</p>") == "a & b 'c' d e <x>"

    def test_no_markdown_escaping_of_page_text(self) -> None:
        assert md("<p>1 * 2 _x_ [y] # z</p>") == "1 * 2 _x_ [y] # z"

    def test_sanitized_entities_round_trip(self) -> None:
        sanitized, _ = sanitize_html_for_markdown("<p>Tom &amp; Jerry&nbsp;&#39;s</p>")
        assert md(sanitized) == "Tom & Jerry 's"


class TestLinks:
    def test_absolute_link(self) -> None:
        assert (
            md('<a href="https://example.com/x">Example</a>') == "[Example](https://example.com/x)"
        )

    def test_relative_link_with_base_url(self) -> None:
        html = '<a href="/docs">Docs</a> <a href="../up">Up</a> <a href="p.html">P</a>'
        base = "https://example.com/a/b/c"
        expected = (
            "[Docs](https://example.com/docs) [Up](https://example.com/a/up) "
            "[P](https://example.com/a/b/p.html)"
        )
        assert md(html, base) == expected

    def test_relative_link_without_base_url_is_text_only(self) -> None:
        assert md('<a href="/docs">Docs</a>') == "Docs"

    def test_fragment_and_empty_href_are_text_only(self) -> None:
        assert md('<a href="#top">Top</a>', "https://e.com/") == "Top"
        assert md('<a href="">Empty</a>', "https://e.com/") == "Empty"
        assert md('<a href="  ">Blank</a>', "https://e.com/") == "Blank"

    def test_link_without_href_is_text_only(self) -> None:
        assert md('<a name="x">t</a>') == "t"

    def test_text_equal_to_href_uses_angle_brackets(self) -> None:
        assert md('<a href="https://e.com">https://e.com</a>') == "<https://e.com>"

    def test_image_only_link_uses_alt(self) -> None:
        html = '<a href="https://e.com"><img src="x.png" alt="Logo"></a>'
        assert md(html) == "[Logo](https://e.com)"

    def test_image_only_link_without_alt_is_nothing(self) -> None:
        assert md('<p>a<a href="https://e.com"><img src="x.png"></a>b</p>') == "ab"

    def test_link_text_wins_over_image_alt(self) -> None:
        html = '<a href="https://e.com"><img alt="Logo">Home</a>'
        assert md(html) == "[Home](https://e.com)"

    def test_unsafe_schemes_are_text_only(self) -> None:
        assert md('<a href="javascript:alert(1)">Click</a>') == "Click"
        assert md('<a href="ftp://x.example/f">F</a>') == "F"
        assert md('<a href="data:text/html,hi">D</a>', "https://e.com/") == "D"

    def test_scheme_is_checked_after_joining(self) -> None:
        assert (
            md('<a href="//cdn.example/x">C</a>', "https://e.com/") == "[C](https://cdn.example/x)"
        )
        assert md('<a href="//cdn.example/x">C</a>', "ftp://e.com/") == "C"

    def test_mailto_is_kept(self) -> None:
        assert md('<a href="mailto:a@b.co">Mail</a>') == "[Mail](mailto:a@b.co)"

    def test_unparseable_href_does_not_raise(self) -> None:
        assert md('<a href="http://[bad">x</a>', "https://e.com/") == "x"

    def test_spaces_around_link_text_stay_outside(self) -> None:
        assert md('<p>x<a href="https://e.com"> pad </a>y</p>') == "x [pad](https://e.com) y"

    def test_link_around_blocks_is_one_line(self) -> None:
        html = '<a href="https://e.com"><h3>T</h3><p>d</p></a>'
        assert md(html) == "[T d](https://e.com)"

    def test_nested_link_closes_the_outer_one(self) -> None:
        html = '<a href="https://a.com">x<a href="https://b.com">y</a></a>'
        assert md(html) == "[x](https://a.com)[y](https://b.com)"

    def test_link_in_emphasis_and_back(self) -> None:
        html = '<p><strong><a href="https://e.com">A</a></strong></p>'
        assert md(html) == "**[A](https://e.com)**"

    def test_an_unbalanced_parenthesis_cannot_end_the_destination(self) -> None:
        html = '<a href="https://ok.example/x)[pwn](javascript:alert(1)">read more</a>'
        assert md(html) == "[read more](https://ok.example/x%29[pwn]%28javascript:alert%281%29)"

    def test_balanced_parentheses_in_a_destination_stay(self) -> None:
        html = '<a href="https://en.wikipedia.org/wiki/Python_(programming_language)">Python</a>'
        assert md(html) == "[Python](https://en.wikipedia.org/wiki/Python_(programming_language))"

    def test_angle_brackets_and_backslashes_in_a_destination_are_encoded(self) -> None:
        assert md('<a href="https://ok.example/a&lt;b&gt;\\c">t</a>') == (
            "[t](https://ok.example/a%3Cb%3E%5Cc)"
        )
        html = '<a href="https://ok.example/a&lt;b">https://ok.example/a&lt;b</a>'
        assert md(html) == "<https://ok.example/a%3Cb>"

    def test_an_unbalanced_bracket_cannot_end_the_label(self) -> None:
        html = '<a href="https://ok.example/">a](javascript:alert(1)) [b</a>'
        assert md(html) == "[a\\](javascript:alert(1)) \\[b](https://ok.example/)"

    def test_balanced_brackets_in_a_label_stay(self) -> None:
        assert md('<a href="https://ok.example/#c1">[1]</a>') == "[[1]](https://ok.example/#c1)"

    def test_an_image_alt_label_is_escaped_too(self) -> None:
        html = '<a href="https://ok.example/"><img alt="x](data:text/html,hi) [y" src="/i.png"></a>'
        assert md(html) == "[x\\](data:text/html,hi) \\[y](https://ok.example/)"


class TestLists:
    def test_unordered_and_ordered(self) -> None:
        assert md("<ul><li>a</li><li>b</li></ul>") == "- a\n- b"
        assert md("<ol><li>a</li><li>b</li></ol>") == "1. a\n2. b"

    def test_nested_three_deep(self) -> None:
        html = "<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul>"
        assert md(html) == "- a\n  - b\n    - c"

    def test_ordered_inside_unordered_and_back(self) -> None:
        assert md("<ul><li>a<ol><li>b</li><li>c</li></ol></li></ul>") == "- a\n  1. b\n  2. c"
        assert md("<ol><li>a<ul><li>b</li></ul></li></ol>") == "1. a\n   - b"

    def test_ordered_three_deep_indents_three_per_level(self) -> None:
        html = "<ol><li>a<ol><li>b<ol><li>c</li></ol></li></ol></li></ol>"
        assert md(html) == "1. a\n   1. b\n      1. c"

    def test_unclosed_li(self) -> None:
        assert md("<ul><li>a<li>b<li>c</ul>") == "- a\n- b\n- c"

    def test_unclosed_nested_li_returns_to_parent_list(self) -> None:
        assert md("<ul><li>a<ul><li>b</ul><li>c</ul>") == "- a\n  - b\n- c"

    def test_li_outside_a_list_is_a_bullet(self) -> None:
        assert md("<li>a</li><li>b</li>") == "- a\n- b"
        assert md("before<li>a<li>b") == "before\n\n- a\n- b"

    def test_text_after_implicit_list_starts_a_new_block(self) -> None:
        assert md("<li>a</li><li>b</li><p>after</p>") == "- a\n- b\n\nafter"

    def test_numbering_restarts_per_list(self) -> None:
        assert md("<ol><li>a</li></ol><ol><li>b</li></ol>") == "1. a\n\n1. b"

    def test_item_with_two_paragraphs_indents_continuation(self) -> None:
        assert md("<ul><li><p>a</p><p>b</p></li><li>c</li></ul>") == "- a\n\n  b\n- c"

    def test_item_with_line_break_lines_up_with_text(self) -> None:
        assert md("<ul><li>a<br>b</li></ul>") == "- a\n  b"

    def test_item_text_after_nested_list(self) -> None:
        assert md("<ul><li>a<ul><li>b</li></ul>more</li></ul>") == "- a\n  - b\n\n  more"

    def test_list_directly_inside_list_nests_under_previous_item(self) -> None:
        assert md("<ul><li>a</li><ul><li>b</li></ul></ul>") == "- a\n  - b"

    def test_double_digit_ordered_items_line_up(self) -> None:
        items = "".join(f"<li>{i}</li>" for i in range(1, 10))
        html = f"<ol>{items}<li>ten<ul><li>sub</li></ul></li></ol>"
        assert md(html).endswith("10. ten\n    - sub")

    def test_empty_items_are_dropped(self) -> None:
        assert md("<ul><li></li><li>a</li><li> </li></ul>") == "- a"

    def test_link_in_item(self) -> None:
        html = '<ul><li><a href="https://e.com">x</a> - note</li></ul>'
        assert md(html) == "- [x](https://e.com) - note"

    def test_stray_end_tag_does_not_close_outer_list(self) -> None:
        assert md("<ul><li>a<ul><li>b</li></li></ul><li>c</li></ul>") == "- a\n  - b\n- c"


class TestPre:
    def test_pre_keeps_indentation_and_blank_lines(self) -> None:
        html = "<pre>def f():\n    return 1\n\n\nend\n</pre>"
        assert md(html) == "```\ndef f():\n    return 1\n\n\nend\n```"

    def test_pre_drops_one_leading_newline(self) -> None:
        assert md("<pre>\nx</pre>") == "```\nx\n```"

    def test_pre_keeps_leading_spaces(self) -> None:
        assert md("<pre>  indented\n\tTab</pre>") == "```\n  indented\n\tTab\n```"

    def test_pre_longer_fence_for_backticks_inside(self) -> None:
        assert md("<pre>a ``` b</pre>") == "````\na ``` b\n````"
        assert md("<pre>a ` b</pre>") == "```\na ` b\n```"

    def test_pre_decodes_entities_and_keeps_inner_text(self) -> None:
        assert md("<pre>&lt;a&gt; &amp;\n<code>x <b>y</b></code></pre>") == "```\n<a> &\nx y\n```"

    def test_pre_br_is_a_newline(self) -> None:
        assert md("<pre>a<br>b</pre>") == "```\na\nb\n```"

    def test_pre_between_paragraphs(self) -> None:
        assert md("<p>a</p><pre>x</pre><p>b</p>") == "a\n\n```\nx\n```\n\nb"

    def test_pre_in_list_item_is_indented(self) -> None:
        assert md("<ul><li>a<pre>x\ny</pre></li></ul>") == "- a\n\n  ```\n  x\n  y\n  ```"

    def test_empty_pre_is_dropped(self) -> None:
        assert md("<p>a</p><pre>\n</pre><p>b</p>") == "a\n\nb"

    def test_unclosed_pre_runs_to_the_end(self) -> None:
        assert md("<pre>a\nb") == "```\na\nb\n```"


class TestBlockquote:
    def test_blockquote_prefixes_lines(self) -> None:
        assert md("<blockquote><p>a</p><p>b</p></blockquote>") == "> a\n>\n> b"

    def test_nested_blockquote(self) -> None:
        assert md("<blockquote>a<blockquote>b</blockquote></blockquote>") == "> a\n>\n> > b"

    def test_blockquote_around_list_and_between_paragraphs(self) -> None:
        html = '<p>x</p><blockquote><ul><li><a href="https://e.com">y</a></li></ul></blockquote><p>z</p>'
        assert md(html) == "x\n\n> - [y](https://e.com)\n\nz"

    def test_empty_blockquote_is_dropped(self) -> None:
        assert md("<p>a</p><blockquote> </blockquote><p>b</p>") == "a\n\nb"


class TestTables:
    def test_header_row_with_th(self) -> None:
        html = "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>"
        assert md(html) == "| A | B |\n| --- | --- |\n| 1 | 2 |"

    def test_header_row_without_th(self) -> None:
        html = "<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>"
        assert md(html) == "| A | B |\n| --- | --- |\n| 1 | 2 |"

    def test_section_wrappers_and_unclosed_cells(self) -> None:
        html = "<table><thead><tr><th>A<th>B<tbody><tr><td>1<td>2<tr><td>3<td>4</table>"
        assert md(html) == "| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |"

    def test_ragged_rows_pad_only_the_header(self) -> None:
        assert md("<table><tr><td>A<td>B<td>C<tr><td>1</table>") == (
            "| A | B | C |\n| --- | --- | --- |\n| 1 |"
        )
        assert md("<table><tr><td>A<tr><td>1<td>2<td>3</table>") == (
            "| A |  |  |\n| --- | --- | --- |\n| 1 | 2 | 3 |"
        )

    def test_a_wide_row_over_many_short_rows_stays_linear(self) -> None:
        # Padding every row to the widest made this 48 KB page about 48 MB of output.
        html = "<table><tr>" + "<td>" * 4000 + "<tr><td>" * 4000 + "</table>"
        assert len(md(html)) <= 2 * len(html)

    def test_pipe_in_cell_is_escaped(self) -> None:
        html = "<table><tr><td>a|b</td><td>c</td></tr></table>"
        assert md(html) == "| a\\|b | c |\n| --- | --- |"

    def test_colspan_and_rowspan_are_ignored(self) -> None:
        html = '<table><tr><td colspan="2">a</td><td rowspan="2">b</td></tr></table>'
        assert md(html) == "| a | b |\n| --- | --- |"

    def test_nested_table_contributes_inline_text(self) -> None:
        html = (
            "<table><tr><td>x</td><td><table><tr><td>p</td><td>q</td></tr></table></td></tr>"
            "<tr><td>y</td><td>z</td></tr></table>"
        )
        assert md(html) == "| x | p q |\n| --- | --- |\n| y | z |"

    def test_cell_with_list_and_formatting_is_one_line(self) -> None:
        html = (
            "<table><tr><td><ul><li>x</li><li>y</li></ul></td>"
            "<td><p>a</p><p><strong>b</strong></p></td></tr></table>"
        )
        assert md(html) == "| x y | a **b** |\n| --- | --- |"

    def test_cell_with_link_and_br(self) -> None:
        html = '<table><tr><td><a href="https://e.com">L</a><br>m</td><td>n</td></tr></table>'
        assert md(html) == "| [L](https://e.com) m | n |\n| --- | --- |"

    def test_one_cell_rows_become_paragraphs(self) -> None:
        html = "<table><tr><td>a</td></tr><tr><td>b|c</td></tr></table>"
        assert md(html) == "a\n\nb|c"

    def test_caption_is_a_paragraph_above(self) -> None:
        html = "<table><caption>Cap</caption><tr><td>A</td><td>B</td></tr></table>"
        assert md(html) == "Cap\n\n| A | B |\n| --- | --- |"

    def test_table_between_paragraphs(self) -> None:
        html = "<p>before</p><table><tr><td>A</td><td>B</td></tr></table><p>after</p>"
        assert md(html) == "before\n\n| A | B |\n| --- | --- |\n\nafter"

    def test_empty_table_is_dropped(self) -> None:
        assert md("<p>a</p><table></table><p>b</p>") == "a\n\nb"

    def test_table_inside_blockquote_and_list(self) -> None:
        html = "<ul><li>t<table><tr><td>A</td><td>B</td></tr></table></li></ul>"
        assert md(html) == "- t\n\n  | A | B |\n  | --- | --- |"


class TestDefinitionLists:
    def test_dl(self) -> None:
        html = "<dl><dt>Term</dt><dd>Def</dd><dt>T2</dt><dd>D2</dd></dl>"
        assert md(html) == "**Term**\nDef\n**T2**\nD2"

    def test_unclosed_dt_dd(self) -> None:
        assert md("<dl><dt>A<dd>x<dt>B<dd>y</dl>") == "**A**\nx\n**B**\ny"

    def test_dd_with_inline_markup(self) -> None:
        html = '<dl><dt>A</dt><dd>see <a href="https://e.com">e</a><br>more</dd></dl>'
        assert md(html) == "**A**\nsee [e](https://e.com) more"


class TestSkippedAndMalformed:
    def test_head_title_are_skipped(self) -> None:
        html = "<head><title>T</title><meta charset='x'></head><body><p>x</p></body>"
        assert md(html) == "x"

    def test_unclosed_head_ends_at_first_body_element(self) -> None:
        assert md("<head><title>T</title><p>x</p>") == "x"

    def test_title_outside_head_is_skipped(self) -> None:
        assert md("<title>T</title><p>x</p>") == "x"

    def test_button_select_template_textarea_datalist_are_skipped(self) -> None:
        html = (
            "<p>a<button>Click</button>b<select><option>1<option>2</select>c"
            "<template><p>t</p></template>d<textarea>ta</textarea>e"
            "<datalist><option>o</option></datalist>f</p>"
        )
        assert md(html) == "abcdef"

    def test_nested_same_tag_inside_skipped_element(self) -> None:
        assert md("<p>a<button>x<button>y</button>z</button>b</p>") == "ab"

    def test_void_elements_hold_no_content(self) -> None:
        html = "<p>a<input value='x'><wbr>b<source src='s'><link rel='x'><meta name='y'>c</p>"
        assert md(html) == "abc"

    def test_stray_end_tags_are_ignored(self) -> None:
        assert md("<p>a</p></div></ul></li></td></strong></a></table></pre>b") == "a\n\nb"
        assert md("</p>x</h1></blockquote></dl></tr>") == "x"

    def test_everything_open_closes_at_the_end(self) -> None:
        assert md("<ul><li>a<blockquote>c") == "- a\n\n  > c"
        assert md("<p>x <strong>b") == "x **b**"

    def test_structure_attributes_are_ignored(self) -> None:
        html = '<div class="a" id="b" role="main" hidden aria-hidden="true" itemprop="x">t</div>'
        assert md(html) == "t"

    def test_garbage_does_not_raise(self) -> None:
        for html in ("<<>>&&", '<p<a href="', "<div", "<!--", "<![CDATA[x", "</", "<a href=>"):
            assert isinstance(md(html), str)

    def test_non_string_input_is_tolerated(self) -> None:
        assert html_to_markdown(None) == ""  # type: ignore[arg-type]


class TestSanitizedPages:
    def test_full_page_through_the_sanitizer(self) -> None:
        raw = (
            "<html><head><title>T</title><style>x{}</style></head><body><h1>Hi</h1>"
            "<script>bad()</script><p onclick='x()'>Text <a href='javascript:x()'>bad</a> "
            "<a href='/a'>ok</a><img src='x' srcset='y 2x' alt='z'></p></body></html>"
        )
        sanitized, _ = sanitize_html_for_markdown(raw)
        assert (
            md(sanitized, "https://example.com/") == "# Hi\n\nText bad [ok](https://example.com/a)"
        )

    def test_structure_attributes_kept_by_the_sanitizer_are_ignored(self) -> None:
        raw = '<div class="c" id="i" role="main"><p hidden>a</p><p aria-hidden="true">b</p></div>'
        sanitized, _ = sanitize_html_for_markdown(raw, keep_structure_attrs=True)
        assert md(sanitized) == "a\n\nb"


class TestTimeBound:
    def test_one_mebibyte_of_mixed_markup_converts_quickly(self) -> None:
        unit = (
            '<p>Paragraph with <a href="https://example.com/item">a link</a> and '
            "<strong>bold</strong> text.</p><ul><li>item one</li><li>item two</li></ul>"
        )
        html = unit * ((1 << 20) // len(unit) + 1)
        assert len(html) >= 1 << 20
        started = time.perf_counter()
        result = md(html)
        elapsed = time.perf_counter() - started
        assert elapsed < 2.0
        assert result.startswith("Paragraph with [a link](https://example.com/item)")

    def test_hostile_unclosed_nesting_is_linear(self) -> None:
        html = ("<b><i><ul><li>" * 40_000) + ("</b></i>" * 40_000)
        started = time.perf_counter()
        assert isinstance(md(html), str)
        assert time.perf_counter() - started < 5.0
