# new-test-file: one parametrized corpus of web pages (tests/fixtures/web-extract) checked for fixture
# shape and against the fetch conversion API; a new surface that test_web_extract.py does not cover.
"""Fixture gate for fetch_url main-content extraction (roadmap row 185).

Shape tests check the corpus itself. Gate tests run each page through ``convert_html_for_fetch``: in
main mode it must keep the page's ``keep`` strings and lose its ``drop`` strings, in full mode it must
keep every ``keep`` string, and with the flag off it must equal ``convert_html_to_markdown``.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "web-extract"
BASE_URL = "https://example.test/page"
MIN_PAIRS = 12
KEYS = {"description", "expect", "article", "keep", "drop"}
EXPECT_VALUES = {"main", "full", "any"}
KEEP_MIN_CHARS = 30
KEEP_MAX_CHARS = 160
MAIN_KEEP_RANGE = (3, 6)
OTHER_KEEP_MIN = 2
MAIN_DROP_RANGE = (3, 8)

HTML_NAMES = sorted(path.stem for path in FIXTURE_DIR.glob("*.html"))
JSON_NAMES = sorted(path.stem for path in FIXTURE_DIR.glob("*.json"))
ALL_NAMES = sorted(set(HTML_NAMES) | set(JSON_NAMES))


def _read_html(name: str) -> str:
    return (FIXTURE_DIR / f"{name}.html").read_text(encoding="utf-8")


def _read_spec(name: str) -> dict[str, Any]:
    return json.loads((FIXTURE_DIR / f"{name}.json").read_text(encoding="utf-8"))


def _squash(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


class TestFixtureShape:
    def test_every_html_has_a_json(self) -> None:
        assert [n for n in HTML_NAMES if n not in JSON_NAMES] == []

    def test_every_json_has_an_html(self) -> None:
        assert [n for n in JSON_NAMES if n not in HTML_NAMES] == []

    def test_corpus_holds_at_least_twelve_pairs(self) -> None:
        assert len(set(HTML_NAMES) & set(JSON_NAMES)) >= MIN_PAIRS

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_spec_keys_and_types(self, name: str) -> None:
        spec = _read_spec(name)

        assert set(spec) == KEYS
        assert isinstance(spec["description"], str) and spec["description"].strip()
        assert spec["expect"] in EXPECT_VALUES
        assert isinstance(spec["article"], bool)
        for field in ("keep", "drop"):
            assert isinstance(spec[field], list)
            assert all(isinstance(item, str) and item for item in spec[field])
        assert len(set(spec["keep"])) == len(spec["keep"])
        assert len(set(spec["drop"])) == len(spec["drop"])

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_keep_and_drop_counts_follow_expect(self, name: str) -> None:
        spec = _read_spec(name)
        keep, drop = len(spec["keep"]), len(spec["drop"])

        if spec["expect"] == "main":
            assert MAIN_KEEP_RANGE[0] <= keep <= MAIN_KEEP_RANGE[1]
            assert MAIN_DROP_RANGE[0] <= drop <= MAIN_DROP_RANGE[1]
        else:
            assert keep >= OTHER_KEEP_MIN
            assert drop == 0

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_keep_strings_are_plain_text_runs_of_bounded_length(self, name: str) -> None:
        for text in _read_spec(name)["keep"]:
            assert KEEP_MIN_CHARS <= len(text) <= KEEP_MAX_CHARS, text
            assert not set("<&\r\n") & set(text), text
            assert text == _squash(text), text

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_keep_and_drop_strings_appear_verbatim_in_the_html(self, name: str) -> None:
        html = _read_html(name)
        spec = _read_spec(name)

        missing = [text for text in spec["keep"] + spec["drop"] if text not in html]

        assert missing == []

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_no_drop_string_sits_inside_a_keep_string(self, name: str) -> None:
        spec = _read_spec(name)

        clashes = [(d, k) for d in spec["drop"] for k in spec["keep"] if d in k]

        assert clashes == []


class TestFetchGate:
    """Expected red until the selector, emitter and composition lanes land."""

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_main_mode_returns_the_expected_extraction(self, name: str) -> None:
        from sidecar.ai.tools.builtins.web_extract import convert_html_for_fetch

        spec = _read_spec(name)

        result = convert_html_for_fetch(
            _read_html(name), content_mode="main", main_content=True, base_url=BASE_URL
        )

        markdown = _squash(result.markdown)
        assert result.extraction is not None
        if spec["expect"] != "any":
            assert result.extraction["returned"] == spec["expect"]
        assert [t for t in spec["keep"] if _squash(t) not in markdown] == []
        if spec["expect"] == "main":
            assert [t for t in spec["drop"] if _squash(t) in markdown] == []

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_full_mode_keeps_every_keep_string(self, name: str) -> None:
        from sidecar.ai.tools.builtins.web_extract import convert_html_for_fetch

        spec = _read_spec(name)

        result = convert_html_for_fetch(
            _read_html(name), content_mode="full", main_content=True, base_url=BASE_URL
        )

        assert result.extraction == {"returned": "full", "reason": "requested"}
        markdown = _squash(result.markdown)
        assert [t for t in spec["keep"] if _squash(t) not in markdown] == []

    @pytest.mark.parametrize("name", ALL_NAMES)
    def test_flag_off_matches_the_legacy_conversion_exactly(self, name: str) -> None:
        from sidecar.ai.tools.builtins.web_extract import (
            convert_html_for_fetch,
            convert_html_to_markdown,
        )

        html = _read_html(name)

        result = convert_html_for_fetch(
            html, content_mode="main", main_content=False, base_url=BASE_URL
        )

        legacy_markdown, legacy_truncated = convert_html_to_markdown(html)
        assert result.markdown == legacy_markdown
        assert result.truncated == legacy_truncated
        assert result.extraction is None
