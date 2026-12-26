# new-test-file: the row 257 Wave 4 chat.send fields; test_chat_normalization.py is past its ceiling.
"""``runtime_helpers_write`` (offered to a parent) and ``runtime_helper_write`` (a writing helper)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.runtime.chat_models import RuntimeHelperWrite
from sidecar.runtime.chat_normalization import (
    runtime_helpers_from_params,
    runtime_helpers_write_from_params,
)

_HELPER = {
    "schema_version": 1, "parent_request_id": "req_parent", "parent_session_id": "sess_parent",
    "tool_call_id": "call_3", "ordinal": 1, "count": 1, "title": None,
}
_WRITE = {"schema_version": 1, "kind": "worktree", "branch": "jenny/helper-1", "parent_dirty": True}
_PROJECT = SimpleNamespace(root_path="C:/project")


def _helper(write: Any, context: Any = _PROJECT) -> Any:
    return runtime_helpers_from_params(
        {"runtime_helper": dict(_HELPER), "runtime_helper_write": write}, context,
    )[1]


def test_the_parent_switch_needs_runtime_helpers_enabled() -> None:
    assert runtime_helpers_write_from_params({}, True) is False
    assert runtime_helpers_write_from_params({"runtime_helpers_write": True}, True) is True
    with pytest.raises(ValueError, match="requires runtime_helpers_enabled"):
        runtime_helpers_write_from_params({"runtime_helpers_write": True}, False)


@pytest.mark.parametrize("value", ["yes", 1, None, {}])
def test_the_parent_switch_must_be_a_boolean(value: object) -> None:
    with pytest.raises(ValueError, match="runtime_helpers_write must be a boolean"):
        runtime_helpers_write_from_params({"runtime_helpers_write": value}, True)


def test_a_helper_reads_only_unless_electron_says_where_it_writes() -> None:
    assert _helper(None).write is None
    assert _helper(_WRITE).write == RuntimeHelperWrite("worktree", "jenny/helper-1", True)
    shared = {**_WRITE, "kind": "shared", "branch": "", "parent_dirty": False}
    assert _helper(shared).write == RuntimeHelperWrite("shared", "", False)


@pytest.mark.parametrize("block", [
    True, {}, {**_WRITE, "path": "C:/elsewhere"}, {**_WRITE, "schema_version": True},
    {**_WRITE, "kind": "folder"}, {**_WRITE, "branch": ""}, {**_WRITE, "kind": "shared"},
    {**_WRITE, "branch": "b" * 257}, {**_WRITE, "parent_dirty": 1},
])
def test_a_malformed_write_block_is_refused(block: object) -> None:
    with pytest.raises(ValueError, match="runtime_helper_write"):
        _helper(block)


def test_a_write_block_needs_a_helper_and_a_project_folder() -> None:
    with pytest.raises(ValueError, match="requires runtime_helper"):
        runtime_helpers_from_params({"runtime_helper_write": dict(_WRITE)}, _PROJECT)
    with pytest.raises(ValueError, match="requires a project folder"):
        _helper(_WRITE, SimpleNamespace(root_path=None))
