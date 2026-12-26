# new-test-file: test_chat_normalization.py is past the 1015-line ceiling; this is the row 257 1F switch.
"""``runtime_helpers_background``: the chat.send switch for background ``delegate`` helpers."""

from __future__ import annotations

from typing import Any

import pytest

from sidecar.runtime.chat_normalization import (
    runtime_helpers_background_from_params,
    runtime_helpers_from_params,
)
from sidecar.runtime.chat_send_request import _read_chat_send_inputs


@pytest.mark.parametrize("params", [{}, {"runtime_helpers_background": False}])
@pytest.mark.parametrize("enabled", [False, True])
def test_the_switch_defaults_to_off(params: dict[str, Any], enabled: bool) -> None:
    assert runtime_helpers_background_from_params(params, enabled) is False


def test_the_switch_is_accepted_with_runtime_helpers_enabled() -> None:
    params = {"runtime_helpers_enabled": True, "runtime_helpers_background": True}
    enabled, _ = runtime_helpers_from_params(params, object())

    assert runtime_helpers_background_from_params(params, enabled) is True


def test_the_switch_is_refused_without_runtime_helpers_enabled() -> None:
    with pytest.raises(ValueError, match="requires runtime_helpers_enabled"):
        runtime_helpers_background_from_params({"runtime_helpers_background": True}, False)


@pytest.mark.parametrize("value", ["yes", 1, 0, None, [], {}])
def test_the_switch_must_be_a_boolean(value: object) -> None:
    with pytest.raises(ValueError, match="runtime_helpers_background must be a boolean"):
        runtime_helpers_background_from_params({"runtime_helpers_background": value}, True)


def _read(**extra: Any) -> Any:
    return _read_chat_send_inputs(
        {"messages": [{"role": "user", "content": "hi"}], **extra},
        request_id="req_1", session_id="sess_1", config=None, stream_notifications=False,
    )


def test_a_chat_send_request_carries_the_switch_off_by_default() -> None:
    assert _read().runtime_helpers_background is False


def test_a_chat_send_request_with_the_switch_but_no_helpers_is_refused() -> None:
    with pytest.raises(ValueError, match="requires runtime_helpers_enabled"):
        _read(runtime_helpers_background=True)
