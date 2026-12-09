# new-test-file: parse_field_table is a new surface; the neighbouring parsing test file
# covers the MCP and fallback-model parsers.
from collections.abc import Callable
from functools import partial
from typing import Any

from sidecar.ai.config_parsing import (
    _as_bool,
    _as_bounded_float,
    _as_bounded_int,
    _as_nullable_string,
    _as_optional_bounded_float,
    parse_field_table,
)

_TABLE: dict[str, Callable[[Any], Any]] = {
    "flag": partial(_as_bool, default=True),
    "count": partial(_as_bounded_int, default=8, min_value=1, max_value=32),
    "ratio": partial(_as_bounded_float, default=0.5, min_value=0.0, max_value=2.0),
    "budget": partial(_as_optional_bounded_float, min_value=0.1, max_value=10.0),
    "path": _as_nullable_string,
}


def test_missing_keys_take_each_rows_default() -> None:
    assert parse_field_table({}, _TABLE) == {
        "flag": True,
        "count": 8,
        "ratio": 0.5,
        "budget": None,
        "path": None,
    }


def test_valid_values_pass_through_and_blank_strings_become_none() -> None:
    raw = {"flag": False, "count": 12.0, "ratio": 1, "budget": 3, "path": "  C:/work  "}
    assert parse_field_table(raw, _TABLE) == {
        "flag": False,
        "count": 12,
        "ratio": 1.0,
        "budget": 3.0,
        "path": "C:/work",
    }
    assert parse_field_table({"path": "   "}, _TABLE)["path"] is None


def test_out_of_range_values_fall_back_exactly_as_the_coercers_do() -> None:
    # The coercers reject (take the default), they do not clamp.
    raw = {"count": 33, "ratio": 2.5, "budget": 99.0}
    values = parse_field_table(raw, _TABLE)
    assert values["count"] == 8
    assert values["ratio"] == 0.5
    assert values["budget"] is None
    assert parse_field_table({"count": 32, "ratio": 2.0}, _TABLE)["count"] == 32


def test_wrong_types_take_the_default() -> None:
    raw = {"flag": "yes", "count": True, "ratio": "1.0", "budget": "3", "path": 7}
    values = parse_field_table(raw, _TABLE)
    assert values == {"flag": True, "count": 8, "ratio": 0.5, "budget": None, "path": None}
