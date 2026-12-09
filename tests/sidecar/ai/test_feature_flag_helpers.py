"""Default-on feature flag helpers read from a config mapping or object."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.ai.feature_flags import prompt_cache_key_enabled


@pytest.mark.parametrize(
    ("flags", "expected"),
    [
        (None, True),
        ({}, True),
        ({"prompt_cache_key": False}, False),
        # Row 230 audit L2: turning prompt caching off turns the cache key off too.
        ({"prompt_cache": False}, False),
        ({"prompt_cache": True, "prompt_cache_key": True}, True),
    ],
)
def test_the_prompt_cache_key_follows_both_switches(flags: dict | None, expected: bool) -> None:
    assert prompt_cache_key_enabled(SimpleNamespace(feature_flags=flags)) is expected
    assert prompt_cache_key_enabled({"feature_flags": flags}) is expected
