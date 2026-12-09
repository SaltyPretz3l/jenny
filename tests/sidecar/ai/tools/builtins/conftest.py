from __future__ import annotations

import pytest

from sidecar.ai.tools.builtins.grep_search_settings import _SEARCH_SETTINGS


@pytest.fixture
def legacy_grep_output(monkeypatch: pytest.MonkeyPatch) -> None:
    """grep_search with ``grep_grouped_output`` off: a path on every line.

    The scan, walk, PDF and ignore tests assert that format; grouping is a
    rendering step over it, tested in ``test_grep_search.py``.
    """
    monkeypatch.setitem(_SEARCH_SETTINGS, "grouped_output", False)
