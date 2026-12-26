"""The shared output fit: one estimate and one learned ratio for every API-key engine (row 230)."""

from __future__ import annotations

import math
import threading
from typing import Any

import pytest

from sidecar.ai.engines import api_provider_http as output_fit
from sidecar.ai.engines.api_provider_http import (
    COLD_SCALE,
    MARGIN_TOKENS,
    MIN_REPLY_TOKENS,
    OutputFit,
    estimate_payload_tokens,
)


def _room(window: int, prompt: int) -> int:
    return window - prompt - max(MARGIN_TOKENS, prompt // 50)


def _payload(field: str, chars: int, limit: int = 64_000) -> dict[str, Any]:
    return {"model": "m", field: limit, "input": "x" * chars}


@pytest.mark.parametrize("field", ["max_tokens", "max_completion_tokens", "max_output_tokens"])
def test_a_custom_field_is_read_written_and_left_out_of_the_estimate(field: str) -> None:
    payload = _payload(field, 400_000, limit=128_000)
    other = "max_tokens" if field != "max_tokens" else "max_output_tokens"
    payload[other] = 77  # a different key is untouched
    estimate = estimate_payload_tokens({k: v for k, v in payload.items() if k != field})

    fitted = OutputFit().fit(payload, 200_000, field=field)

    assert fitted == _room(200_000, math.ceil(estimate * COLD_SCALE))
    assert payload[field] == fitted
    assert payload[other] == 77


def test_the_default_field_is_max_tokens() -> None:
    payload = _payload("max_tokens", 400_000, limit=128_000)
    fitted = OutputFit().fit(payload, 200_000)
    assert payload["max_tokens"] == fitted < 128_000


@pytest.mark.parametrize(
    "block",
    [
        {"type": "image", "source": {"type": "base64", "data": "A" * 400_000}},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64," + "A" * 400_000}},
        {"type": "input_image", "image_url": "data:image/png;base64," + "A" * 400_000},
    ],
)
def test_each_image_block_type_is_charged_flat_and_not_read(block: dict[str, Any]) -> None:
    assert estimate_payload_tokens({"content": [block]}) == 1_600
    assert estimate_payload_tokens({"content": [block, dict(block)]}) == 3_200


def test_a_non_image_block_is_still_read() -> None:
    block = {"type": "text", "text": "t" * 800}
    assert estimate_payload_tokens({"content": [block]}) == (800 + len("text")) // 4


@pytest.mark.parametrize("window", [None, 0, -1, True, "200000"])
def test_an_unknown_window_returns_the_requested_limit(window: Any) -> None:
    payload = _payload("max_output_tokens", 800_000)
    assert OutputFit().fit(payload, window, field="max_output_tokens") == 64_000
    assert payload["max_output_tokens"] == 64_000


@pytest.mark.parametrize("value", [None, 0, -4, "n/a", True])
def test_an_absent_or_unusable_limit_leaves_the_payload_alone(value: Any) -> None:
    payload = {"model": "m", "input": "x" * 800_000}
    if value is not None:
        payload["max_output_tokens"] = value
    before = dict(payload)

    assert OutputFit().fit(payload, 200_000, field="max_output_tokens") == 0
    assert payload == before


def test_the_reply_is_never_fitted_below_the_floor_or_raised_above_the_ask() -> None:
    assert OutputFit().fit(_payload("max_tokens", 800_000), 200_000) == MIN_REPLY_TOKENS
    assert OutputFit().fit(_payload("max_tokens", 800_000, limit=1_000), 200_000) == 1_000


def test_a_learned_scale_lowers_the_fit() -> None:
    fit = OutputFit()
    payload = _payload("max_output_tokens", 320_000, limit=128_000)
    estimate = estimate_payload_tokens(
        {k: v for k, v in payload.items() if k != "max_output_tokens"}
    )
    cold = fit.fit(payload, 200_000, field="max_output_tokens")

    fit.learn(int(estimate * 1.75))
    warm = fit.fit(
        _payload("max_output_tokens", 320_000, limit=128_000), 200_000, field="max_output_tokens"
    )

    assert fit.scale == pytest.approx(1.75, rel=0.001)
    assert warm == _room(200_000, math.ceil(estimate * fit.scale))
    assert warm < cold  # the measured ratio (1.75) is heavier than the cold 1.5


def test_bad_readings_teach_nothing() -> None:
    fit = OutputFit()
    for bad in (0, None, "n/a", "42", -5, True, 3.5):
        fit.fit(_payload("max_tokens", 4_000), 200_000)
        fit.learn(bad)
        assert fit.scale is None
    fit.learn(999)  # no fitted request behind it
    assert fit.scale is None
    fit.fit(_payload("max_tokens", 4_000), 200_000)
    fit.learn(10_000_000)
    assert fit.scale == 4.0


def test_a_failing_estimate_sends_the_requested_value(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(_payload: Any) -> int:
        raise RuntimeError("boom")

    monkeypatch.setattr(output_fit, "estimate_payload_tokens", broken)
    payload = _payload("max_tokens", 4_000, limit=9_000)

    assert OutputFit().fit(payload, 200_000) == 9_000
    assert payload["max_tokens"] == 9_000


def test_concurrent_requests_each_learn_from_their_own_estimate() -> None:
    # JB-535: one engine object serves several requests at once.
    fit = OutputFit()
    small = _payload("max_tokens", 4_000)
    large = _payload("max_tokens", 400_000)
    estimate = estimate_payload_tokens({k: v for k, v in small.items() if k != "max_tokens"})
    fit.fit(small, 200_000)
    other = threading.Thread(target=fit.fit, args=(large, 200_000))
    other.start()
    other.join()

    fit.learn(estimate * 2)

    assert fit.scale == pytest.approx(2.0, rel=0.01)
