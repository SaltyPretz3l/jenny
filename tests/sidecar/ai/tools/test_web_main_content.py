"""Main-content selector and page metadata for `fetch_url` (row 185, lane B)."""

# new-test-file: web_main_content.py is a new module (the selector); no existing test file
# covers its surface.

from __future__ import annotations

import time

import pytest

from sidecar.ai.tools.builtins import web_main_content as wmc
from sidecar.ai.tools.builtins.web_extract import sanitize_html_for_markdown
from sidecar.ai.tools.builtins.web_main_content import (
    MAX_DEPTH,
    MAX_NODES,
    REASON_LANDMARK,
    REASON_LOW_SHARE,
    REASON_NO_CANDIDATE,
    REASON_SCORED,
    REASON_SHORT,
    REASON_TOO_LARGE,
    MainContentSelection,
    PageMetadata,
    extract_page_metadata,
    metadata_header,
    select_main_content,
)

LOREM = "The quick brown fox jumps over the lazy dog, again and again. " * 6
ONE_MIB = 1024 * 1024


def sel(raw: str) -> MainContentSelection:
    sanitized, _ = sanitize_html_for_markdown(raw, keep_structure_attrs=True)
    return select_main_content(sanitized)


def page(body: str) -> str:
    return f"<html><head><title>Ignored title</title></head><body>{body}</body></html>"


class TestLandmarks:
    def test_main_element(self) -> None:
        result = sel(
            page(f"<nav>MENUMARK</nav><main><h1>Head</h1><p>{LOREM}</p></main><footer>F</footer>")
        )

        assert result.confident is True
        assert result.reason == REASON_LANDMARK
        assert result.html.startswith("<main>") and result.html.endswith("</main>")
        assert "Head" in result.html and "quick brown fox" in result.html
        assert "MENUMARK" not in result.html
        assert result.main_chars >= len(LOREM) - 1
        assert result.page_chars > result.main_chars

    def test_role_main(self) -> None:
        result = sel(page(f'<div>OUTSIDE</div><div role="main"><p>{LOREM}</p></div>'))

        assert result.reason == REASON_LANDMARK
        assert "OUTSIDE" not in result.html
        assert "role=" not in result.html

    def test_itemprop_article_body(self) -> None:
        result = sel(page(f'<div>OUTSIDE</div><div itemprop="articleBody"><p>{LOREM}</p></div>'))

        assert result.reason == REASON_LANDMARK
        assert "OUTSIDE" not in result.html
        assert "itemprop" not in result.html

    def test_single_article(self) -> None:
        result = sel(page(f"<div>OUTSIDE</div><article><p>{LOREM}</p></article>"))

        assert result.reason == REASON_LANDMARK
        assert result.html.startswith("<article>")
        assert "OUTSIDE" not in result.html

    def test_several_mains_choose_most_text(self) -> None:
        result = sel(page(f"<main><p>SMALLMARK</p></main><main><p>{LOREM}</p></main>"))

        assert result.reason == REASON_LANDMARK
        assert "SMALLMARK" not in result.html
        assert "quick brown fox" in result.html

    def test_article_inside_clutter_does_not_count(self) -> None:
        raw = page(
            f"<aside><article><p>{LOREM}</p></article></aside>"
            f"<article><p>REALMARK {LOREM}</p></article>"
        )
        result = sel(raw)

        assert result.reason == REASON_LANDMARK
        assert "REALMARK" in result.html

    def test_several_articles_fall_through_to_scoring(self) -> None:
        raw = page(
            f"<article><p>{LOREM}</p><p>{LOREM}</p><p>{LOREM}</p></article>"
            f"<article><p>SECONDMARK {LOREM}</p></article>"
        )
        result = sel(raw)

        assert result.confident is True
        assert result.reason == REASON_SCORED
        assert "SECONDMARK" not in result.html

    def test_scoring_without_landmark_picks_the_text_block(self) -> None:
        raw = page(
            f'<div class="top"><ul><li><a href="/a">Home page link</a></li>'
            f'<li><a href="/b">About page link</a></li></ul></div>'
            f'<div class="story"><p>{LOREM}</p><p>{LOREM}</p></div>'
        )
        result = sel(raw)

        assert result.reason == REASON_SCORED
        assert result.confident is True
        assert "quick brown fox" in result.html
        assert "Home page link" not in result.html

    def test_link_density_demotes_a_link_list(self) -> None:
        links = "".join(
            f'<li><a href="/{i}">A link title number {i} of many</a></li>' for i in range(40)
        )
        raw = page(f"<ul>{links}</ul><div><p>{LOREM}</p><p>{LOREM}</p></div>")
        result = sel(raw)

        assert result.reason == REASON_SCORED
        assert "A link title number" not in result.html


@pytest.mark.parametrize(
    "clutter",
    [
        "<nav>CLUTTERMARK</nav>",
        "<footer>CLUTTERMARK</footer>",
        "<aside>CLUTTERMARK</aside>",
        "<form>CLUTTERMARK</form>",
        "<dialog>CLUTTERMARK</dialog>",
        "<button>CLUTTERMARK</button>",
        '<div role="navigation">CLUTTERMARK</div>',
        '<div role="banner">CLUTTERMARK</div>',
        '<div role="contentinfo">CLUTTERMARK</div>',
        '<div role="complementary">CLUTTERMARK</div>',
        '<div role="search">CLUTTERMARK</div>',
        '<div role="dialog">CLUTTERMARK</div>',
        '<div role="alertdialog">CLUTTERMARK</div>',
        '<div class="cookie-banner">CLUTTERMARK</div>',
        '<div id="Share-Bar">CLUTTERMARK</div>',
        '<ul class="post related_posts">CLUTTERMARK</ul>',
        '<div class="sideBar">CLUTTERMARK</div>',
        '<div class="ads">CLUTTERMARK</div>',
    ],
)
def test_clutter_inside_the_main_root_is_removed(clutter: str) -> None:
    result = sel(page(f"<main><p>{LOREM}</p>{clutter}</main>"))

    assert result.confident is True
    assert "CLUTTERMARK" not in result.html
    assert "quick brown fox" in result.html


class TestClutterRules:
    def test_header_outside_an_article_is_clutter(self) -> None:
        raw = page(f"<div><header>HEADERMARK</header><p>{LOREM}</p></div>")
        result = sel(raw)

        assert result.confident is True
        assert "HEADERMARK" not in result.html

    def test_header_inside_an_article_is_kept(self) -> None:
        result = sel(page(f"<article><header><h1>HEADERMARK</h1></header><p>{LOREM}</p></article>"))

        assert "HEADERMARK" in result.html

    def test_header_inside_main_is_kept(self) -> None:
        result = sel(page(f"<main><header><h1>HEADERMARK</h1></header><p>{LOREM}</p></main>"))

        assert "HEADERMARK" in result.html

    def test_class_words_match_whole_tokens_only(self) -> None:
        raw = page(
            f'<main><p>{LOREM}</p><div class="shareholders">HOLDERMARK</div>'
            f'<div class="loads">LOADSMARK</div><div class="my_popup2">POPUPMARK</div></main>'
        )
        result = sel(raw)

        assert "HOLDERMARK" in result.html
        assert "LOADSMARK" in result.html
        assert "POPUPMARK" in result.html

    def test_layout_wrapper_over_half_the_page_is_not_clutter(self) -> None:
        raw = page(f'<div class="sidebar-layout"><p>{LOREM}</p><p>{LOREM}</p></div>')
        result = sel(raw)

        assert result.confident is True
        assert "quick brown fox" in result.html

    def test_webforms_form_around_the_page_is_not_clutter(self) -> None:
        raw = page(f'<form id="aspnetForm"><nav>NAVMARK</nav><div><p>{LOREM}</p></div></form>')
        result = sel(raw)

        assert result.confident is True
        assert "quick brown fox" in result.html
        assert "NAVMARK" not in result.html

    def test_clutter_text_is_not_counted_in_main_chars(self) -> None:
        with_nav = sel(page(f"<main><p>{LOREM}</p><nav>{'menu ' * 50}</nav></main>"))
        without = sel(page(f"<main><p>{LOREM}</p></main>"))

        assert with_nav.main_chars == without.main_chars


class TestHidden:
    def test_hidden_and_aria_hidden_are_removed(self) -> None:
        raw = page(
            f"<main><p>{LOREM}</p><p hidden>HIDDENMARK</p>"
            f'<div aria-hidden="true">ARIAMARK</div><div aria-hidden="false">SHOWNMARK</div></main>'
        )
        result = sel(raw)

        assert "HIDDENMARK" not in result.html
        assert "ARIAMARK" not in result.html
        assert "SHOWNMARK" in result.html
        assert "hidden" not in result.html

    def test_hidden_text_is_not_counted_in_page_chars(self) -> None:
        plain = sel(page(f"<main><p>{LOREM}</p></main>"))
        hidden = sel(page(f"<main><p>{LOREM}</p></main><div hidden>{LOREM}</div>"))

        assert hidden.page_chars == plain.page_chars

    @pytest.mark.parametrize(
        "wrapped",
        [
            "<template><p>{}</p></template>",
            "<select><option>{}</option></select>",
            "<datalist><option>{}</option></datalist>",
            "<textarea>{}</textarea>",
            "<button>{}</button>",
        ],
    )
    def test_text_the_emitter_skips_is_not_main_text(self, wrapped: str) -> None:
        result = sel(page(f"<main><p>Pick one.</p>{wrapped.format(LOREM * 3)}</main>"))

        assert result.confident is False
        assert result.main_chars < len(LOREM)

    def test_the_unrendered_tags_are_ones_the_emitter_skips(self) -> None:
        from sidecar.ai.tools.builtins import web_markdown

        assert wmc._UNRENDERED_TAGS <= web_markdown._SKIP_TAGS

    def test_a_hidden_landmark_is_never_chosen(self) -> None:
        raw = page(
            f"<main hidden><p>{LOREM}{LOREM}</p></main><article><p>REALMARK {LOREM}</p></article>"
        )
        result = sel(raw)

        assert result.reason == REASON_LANDMARK
        assert "REALMARK" in result.html


class TestFallbackReasons:
    def test_short_main(self) -> None:
        result = sel(
            page(
                f"<main><p>A short note of about eighty characters, no more.</p></main>{LOREM * 3}"
            )
        )

        assert result.confident is False
        assert result.reason == REASON_SHORT
        assert result.html == ""
        assert 0 < result.main_chars < wmc.MIN_MAIN_CHARS
        assert result.page_chars > result.main_chars

    def test_low_share(self) -> None:
        big = f"<p>{LOREM}</p>" * 12
        raw = page(f"<div>{big}</div><main><p>{LOREM}</p></main>")
        result = sel(raw)

        assert result.confident is False
        assert result.reason == REASON_LOW_SHARE
        assert result.html == ""
        assert result.main_chars >= wmc.MIN_MAIN_CHARS
        assert result.main_chars < wmc.MIN_MAIN_SHARE * result.page_chars

    def test_no_candidate(self) -> None:
        result = sel(page("<div>tiny</div><span>words</span>"))

        assert result.confident is False
        assert result.reason == REASON_NO_CANDIDATE
        assert result.html == ""
        assert result.main_chars == 0
        assert result.page_chars > 0

    @pytest.mark.parametrize("raw", ["", "   ", "plain text only", "<<<>>> </ & <div", "</x></y>"])
    def test_garbage_never_raises(self, raw: str) -> None:
        result = select_main_content(raw)

        assert result.confident is False
        assert result.html == ""

    def test_constants(self) -> None:
        assert wmc.MIN_MAIN_CHARS == 250
        assert wmc.MIN_MAIN_SHARE == 0.2
        assert MAX_NODES == 60_000
        assert MAX_DEPTH == 400
        assert isinstance(wmc.CLUTTER_WORDS, frozenset)
        assert {"cookie", "sidebar", "share", "newsletter"} <= wmc.CLUTTER_WORDS

    def test_selection_and_metadata_are_frozen(self) -> None:
        with pytest.raises(AttributeError):
            sel(page("x")).html = "y"  # type: ignore[misc]
        with pytest.raises(AttributeError):
            PageMetadata().title = "y"  # type: ignore[misc]


class TestRealWorldHtml:
    def test_unclosed_paragraphs_and_list_items(self) -> None:
        raw = page(f"<main><p>one {LOREM}<p>two<ul><li>a<li>b</ul><p>three</main>")
        result = sel(raw)

        assert result.confident is True
        assert result.html.count("<p>") == result.html.count("</p>") == 3
        assert result.html.count("<li>") == result.html.count("</li>") == 2
        assert "</p><p>two</p><ul>" in result.html

    def test_block_start_closes_an_open_paragraph(self) -> None:
        result = sel(page(f"<main><p>lead {LOREM}<div>block</div></main>"))

        assert "</p><div>block</div>" in result.html

    def test_nested_list_item_does_not_close_the_outer_one(self) -> None:
        result = sel(page(f"<main><p>{LOREM}</p><ul><li>a<ul><li>b</ul><li>c</ul></main>"))

        assert "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>" in result.html

    def test_table_cells_and_rows_close_implicitly(self) -> None:
        raw = page(f"<main><p>{LOREM}</p><table><tr><td>a<td>b<tr><td>c<td>d</table></main>")
        result = sel(raw)

        assert result.html.count("<tr>") == result.html.count("</tr>") == 2
        assert result.html.count("<td>") == result.html.count("</td>") == 4

    def test_stray_end_tags_are_ignored(self) -> None:
        raw = f"</span></div></p><main><p>{LOREM}</p></b></li></main></section></body></html>"
        result = sel(raw)

        assert result.reason == REASON_LANDMARK
        assert result.html.count("<p>") == result.html.count("</p>") == 1

    def test_an_end_tag_closes_what_was_opened_inside(self) -> None:
        result = sel(page(f"<main><div><span><b>bold {LOREM}</div><p>after</p></main>"))

        assert "</b></span></div><p>after</p>" in result.html

    def test_head_content_is_skipped(self) -> None:
        raw = (
            "<html><head><title>TITLEMARK</title><meta charset='utf-8'></head>"
            f"<body><main><p>{LOREM}</p></main></body></html>"
        )
        result = sel(raw)

        assert "TITLEMARK" not in result.html
        assert result.page_chars == result.main_chars

    def test_fragment_without_body(self) -> None:
        result = sel(f"<div><p>{LOREM}</p><p>{LOREM}</p></div>")

        assert result.confident is True
        assert "quick brown fox" in result.html


class TestSerialization:
    def test_structure_attributes_are_dropped_and_others_kept(self) -> None:
        raw = page(
            f'<main class="c" id="i" role="main" itemprop="articleBody" title="m">'
            f'<p class="x">{LOREM} <a href="/p?a=1&b=2" title="t" class="l">link</a></p></main>'
        )
        result = sel(raw)

        for dropped in ("class=", "id=", "role=", "itemprop=", "hidden"):
            assert dropped not in result.html
        assert 'title="m"' in result.html
        assert '<a href="/p?a=1&amp;b=2" title="t">link</a>' in result.html

    def test_text_stays_escaped_and_entities_round_trip(self) -> None:
        result = sel(page(f"<main><p>{LOREM} a &amp; b &lt;c&gt; &#39;q&#39; &copy;</p></main>"))

        assert "a &amp; b &lt;c&gt; 'q' ©" in result.html

    def test_void_elements_serialize_self_closed_without_children(self) -> None:
        raw = page(f'<main><p>{LOREM}<br>line<img src="a.png" alt="pic"><hr></p></main>')
        result = sel(raw)

        assert "<br />" in result.html
        assert '<img src="a.png" alt="pic" />' in result.html
        assert "<hr />" in result.html
        assert "</br>" not in result.html and "</img>" not in result.html

    def test_output_is_stable_when_selected_again(self) -> None:
        first = sel(page(f"<main><h1>T</h1><p>{LOREM}</p><ul><li>x</li></ul></main>"))
        again = select_main_content(first.html)

        assert again.html == first.html


class TestLimits:
    def test_too_many_nodes(self) -> None:
        result = select_main_content("<div></div>" * (MAX_NODES + 1))

        assert result.confident is False
        assert result.reason == REASON_TOO_LARGE
        assert result.html == ""

    def test_exactly_the_node_cap_is_allowed(self) -> None:
        result = select_main_content("<div></div>" * MAX_NODES)

        assert result.reason != REASON_TOO_LARGE

    def test_nesting_deeper_than_the_cap(self) -> None:
        result = select_main_content("<div>" * (MAX_DEPTH + 1) + LOREM)

        assert result.confident is False
        assert result.reason == REASON_TOO_LARGE

    def test_nesting_at_the_cap_is_allowed(self) -> None:
        result = select_main_content(
            "<div>" * (MAX_DEPTH - 1) + f"<p>{LOREM}</p>" + "</div>" * (MAX_DEPTH - 1)
        )

        assert result.reason != REASON_TOO_LARGE
        assert result.confident is True
        assert "quick brown fox" in result.html

    @pytest.mark.parametrize(
        "unit",
        ["<div></div>", "<div>", "</b>", "<li>", "<p>x"],
        ids=["empty_divs", "deep_nesting", "stray_end_tags", "open_li", "open_p"],
    )
    def test_one_mebibyte_pages_finish_quickly(self, unit: str) -> None:
        raw = (unit * (ONE_MIB // len(unit) + 1))[:ONE_MIB]
        sanitized, _ = sanitize_html_for_markdown(raw, keep_structure_attrs=True)

        started = time.perf_counter()
        result = select_main_content(sanitized)
        elapsed = time.perf_counter() - started

        assert elapsed < 2.0
        assert result.confident is False


class TestExtractPageMetadata:
    def test_og_title_wins_over_title_tag(self) -> None:
        raw = '<head><title>Tag title</title><meta property="og:title" content="OG title"></head>'

        assert extract_page_metadata(raw).title == "OG title"

    def test_title_tag_fallback_collapses_whitespace(self) -> None:
        raw = "<html><head><title>\n  A   long\n title </title></head><body>x</body>"

        assert extract_page_metadata(raw).title == "A long title"

    def test_byline_prefers_meta_author(self) -> None:
        raw = (
            '<head><meta property="article:author" content="Other Person">'
            '<meta name="Author" content="  Jane   Doe "></head>'
        )

        assert extract_page_metadata(raw).byline == "Jane Doe"

    def test_article_author_used_when_not_a_url(self) -> None:
        plain = '<head><meta property="article:author" content="Jo Writer"></head>'
        url = '<head><meta property="article:author" content="https://example.com/jo"></head>'

        assert extract_page_metadata(plain).byline == "Jo Writer"
        assert extract_page_metadata(url).byline == ""

    @pytest.mark.parametrize(
        "meta",
        [
            '<meta property="article:published_time" content="2025-03-01">',
            '<meta property="og:published_time" content="2025-03-01">',
            '<meta itemprop="datePublished" content="2025-03-01">',
            '<meta name="date" content="2025-03-01">',
            '<meta name="DC.Date" content="2025-03-01">',
            '<meta name="pubdate" content="2025-03-01">',
        ],
    )
    def test_each_published_source(self, meta: str) -> None:
        assert extract_page_metadata(f"<head>{meta}</head>").published == "2025-03-01"

    def test_published_sources_are_ranked(self) -> None:
        raw = (
            '<head><meta name="pubdate" content="third">'
            '<meta property="article:published_time" content="first">'
            '<meta name="date" content="second"></head>'
        )

        assert extract_page_metadata(raw).published == "first"

    def test_stops_at_body_and_head_end(self) -> None:
        in_body = '<head><title>T</title></head><body><meta name="author" content="Late"></body>'
        after_head = '<head></head><meta name="author" content="Late">'
        no_head = '<title>T</title><body><meta name="author" content="Late">'

        assert extract_page_metadata(in_body).byline == ""
        assert extract_page_metadata(after_head).byline == ""
        assert extract_page_metadata(no_head).byline == ""
        assert extract_page_metadata(no_head).title == "T"

    def test_only_the_first_256_kib_are_read(self) -> None:
        raw = "<head>" + "<!-- pad -->" * 30_000 + '<meta name="author" content="Late"></head>'

        assert len(raw) > 256 * 1024
        assert extract_page_metadata(raw).byline == ""

    def test_values_are_cut(self) -> None:
        raw = (
            f'<head><meta property="og:title" content="{"t" * 500}">'
            f'<meta name="author" content="{"a" * 500}">'
            f'<meta name="date" content="{"d" * 500}"></head>'
        )
        meta = extract_page_metadata(raw)

        assert len(meta.title) == 300
        assert len(meta.byline) == 200
        assert len(meta.published) == 200

    @pytest.mark.parametrize(
        "raw", ["", "no markup", "<head><meta content", "<<>>", "<title>unclosed"]
    )
    def test_never_raises_and_missing_is_empty(self, raw: str) -> None:
        meta = extract_page_metadata(raw)

        assert isinstance(meta, PageMetadata)
        assert meta.byline == "" and meta.published == ""


class TestMetadataHeader:
    def test_title_byline_and_date(self) -> None:
        meta = PageMetadata(title="A Title", byline="Jane", published="2025-03-01")

        assert metadata_header(meta, "Body text.") == "# A Title\nBy Jane · 2025-03-01\n\n"

    def test_byline_only(self) -> None:
        assert metadata_header(PageMetadata(byline="Jane"), "Body") == "By Jane\n\n"

    def test_published_only(self) -> None:
        assert (
            metadata_header(PageMetadata(published="2025-03-01"), "Body")
            == "Published 2025-03-01\n\n"
        )

    def test_title_only(self) -> None:
        assert metadata_header(PageMetadata(title="A Title"), "Body") == "# A Title\n\n"

    def test_no_title_line_when_markdown_starts_with_a_heading(self) -> None:
        meta = PageMetadata(title="A Title", byline="Jane")

        assert metadata_header(meta, "\n\n## Section\ntext") == "By Jane\n\n"
        assert metadata_header(PageMetadata(title="A Title"), "# Own heading\n") == ""

    def test_nothing_to_add(self) -> None:
        assert metadata_header(PageMetadata(), "Body") == ""
        assert metadata_header(PageMetadata(), "") == ""


# ---- W2 tuning (orchestrator): repeated posts, compound clutter names, link lists ----

POST = "A reply that explains, in some detail, why the valve chatters after the pump stops. "


def _posts(count: int, *, tag: str = "article", cls: str = "post") -> str:
    return "".join(
        f'<{tag} class="{cls}"><div class="post-header">user{n} wrote</div>'
        f'<div class="post-body"><p>{POST * (3 if n == 0 else 2)} Post {n} ends here.</p></div>'
        f"</{tag}>"
        for n in range(count)
    )


def test_three_repeated_posts_widen_to_their_container() -> None:
    nav = "<div class='nav-links'>" + "<a href='/x'>Link</a> " * 20 + "</div>"
    result = sel(page(f"{nav}<div class='thread'>{_posts(4)}</div>"))
    assert result.confident and result.reason == REASON_SCORED
    for n in range(4):
        assert f"Post {n} ends here." in result.html


def test_two_posts_do_not_widen_past_the_best_post() -> None:
    result = sel(page(f"<div class='thread'>{_posts(2)}</div>"))
    assert result.confident
    assert "Post 0 ends here." in result.html
    assert "Post 1 ends here." not in result.html


def test_repeated_siblings_must_share_a_class_token() -> None:
    mixed = (
        f"<div class='thread'><article class='question'><p>{POST * 8} Q ends.</p></article>"
        f"<article class='answer-x'><p>{POST * 2} P1.</p></article>"
        f"<article class='reply-y'><p>{POST * 2} P2.</p></article></div>"
    )
    result = sel(page(mixed))
    assert result.confident
    assert "Q ends." in result.html
    assert "P1." not in result.html  # three articles, no shared class: no widening


@pytest.mark.parametrize("cls", ["more-like-this", "read_next", "story-more-from-author", "you-may-like"])
def test_compound_clutter_class_names_are_clutter(cls: str) -> None:
    body = f"<main><p>{LOREM}</p><div class='{cls}'><p>Teaser that must go away.</p></div></main>"
    result = sel(page(body))
    assert result.confident
    assert "Teaser that must go away." not in result.html


def test_link_list_falls_back_to_the_whole_page() -> None:
    links = "".join(f"<li><a href='/post/{n}'>An archived article title number {n}</a></li>" for n in range(40))
    result = sel(page(f"<main><h1>Archive</h1><ul>{links}</ul></main>"))
    assert not result.confident
    assert result.reason == wmc.REASON_LINK_LIST
    assert result.html == ""


def test_header_inside_role_main_is_kept() -> None:
    body = (
        "<header class='site'>Site header text that should go</header>"
        f"<div role='main'><header><h1>The real headline</h1></header><p>{LOREM}</p></div>"
    )
    result = sel(page(body))
    assert result.confident
    assert "The real headline" in result.html
    assert "Site header text" not in result.html


def test_a_bem_modifier_does_not_make_a_block_clutter() -> None:
    body = f"<div class='post__body post__body--masthead-layout'><p>{LOREM}</p><p>{LOREM}</p></div>"
    result = sel(page(f"<nav>{'<a href=/x>Menu</a> ' * 30}</nav>{body}"))
    assert result.confident
    assert "quick brown fox" in result.html


def test_a_class_word_match_holding_over_a_third_of_the_page_is_kept() -> None:
    wrapper = f"<div class='sidebar-layout'><p>{LOREM}</p><p>{LOREM}</p></div>"  # 2 of 4 parts
    other = f"<div class='intro'><p>{LOREM}</p><p>{LOREM}</p></div>"
    result = sel(page(f"<main>{other}{wrapper}</main>"))
    assert result.confident
    assert result.html.count("quick brown fox") == 4 * LOREM.count("quick brown fox")


def test_a_tag_match_up_to_half_the_page_is_still_clutter() -> None:
    aside = f"<aside><p>{LOREM}</p><p>Aside sentence goes.</p></aside>"
    result = sel(page(f"<main><p>{LOREM}</p><p>{LOREM}</p>{aside}</main>"))
    assert result.confident
    assert "Aside sentence goes." not in result.html
