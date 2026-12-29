"""Initial-status mapping shared by every API-provider transport (row 78).

A 3xx is refused (the client never follows redirects, so a key cannot ride to
another host) and an error status becomes a typed ``ProviderHttpError``
classified on the status alone: provider body text never reaches a decision or
a message.

One narrow exception (row 183 W1): a 400 or 413 is checked for the two context
overflow phrases, so the provider retry can shrink ``max_tokens`` and the tool
loop can compact and resend. Only a fixed phrase and its integers leave
``_overflow_body``; no provider text does. Row 166 P2e adds Anthropic's out-of-credit
phrase on a 400, so an exhausted account gets its own code instead of the
generic client error. A bare 402 is not read as out of credit: other
providers on this path use it for their own billing states.

The reply fitted to the room its prompt leaves (row 183 W1, row 230 Pillar 2) lives here too,
beside the overflow reading it pairs with. An engine that sends a hard output limit must keep
prompt + limit inside the served window, or the provider refuses the request. With the reply
fitted, budgeting holds back only the answer floor. A misjudged fit costs one refused request:
the overflow numbers above let ``routing/retry.py`` resend with the limit lowered. The prompt
is counted at chars/4 over the request and scaled by the provider-to-estimate ratio of the
last answered request. The Anthropic Messages, OpenAI Chat Completions and OpenAI Responses
engines each hold one :class:`OutputFit` and name their own limit field.
"""

from __future__ import annotations

import math
import re
import threading
from typing import Any

from sidecar.ai.engines.http_utils import iter_response_byte_chunks
from sidecar.ai.engines.provider_http import (
    ProviderHttpError,
    classify_http_response_error,
    is_retryable_http_status,
    parse_retry_after_seconds,
)
from sidecar.ai.error_codes import (
    CMP_CLOUD_CREDIT_LOW,
    CMP_CLOUD_HTTP_ERROR,
    CMP_CLOUD_RATE_LIMITED,
)

API_PROVIDER_LABEL = "api-provider"
_HTTP_REDIRECT_FLOOR = 300
_HTTP_ERROR_FLOOR = 400
_HTTP_TOO_MANY_REQUESTS = 429
_OVERFLOW_STATUSES = frozenset({400, 413})
_OVERFLOW_BODY_LIMIT = 16_384
_LIMIT_PHRASE = "input length and `max_tokens` exceed context limit"
_LIMIT_NUMBERS = re.compile(r"exceed context limit: (\d{1,9}) \+ (\d{1,9}) > (\d{1,9})")
_TOO_LONG_PHRASE = "prompt is too long"
_CREDIT_PHRASE = "credit balance is too low"
# OpenAI's refusals (row 230 audit M3). Chat Completions: "This model's maximum context length is
# L tokens. However, you requested T tokens (P in the messages, R in the completion)." Responses:
# "Your input exceeds the context window of this model." Both carry context_length_exceeded.
_OPENAI_LIMIT_NUMBERS = re.compile(
    r"maximum context length is (\d{1,9}) tokens.{0,200}?\((\d{1,9}) in the messages, "
    r"(\d{1,9}) in the completion\)",
    re.DOTALL,
)
_OPENAI_TOO_LONG_PHRASES = (
    "maximum context length is",
    "exceeds the context window",
    "context_length_exceeded",
)


def _overflow_body(response: Any, status: int) -> dict[str, Any] | None:
    """A synthetic body naming a context overflow or no credit, from fixed text and digits only."""
    if status not in _OVERFLOW_STATUSES:
        return None
    try:
        raw = b""
        for chunk in iter_response_byte_chunks(response):
            raw += chunk
            if len(raw) >= _OVERFLOW_BODY_LIMIT:
                break
        text = raw[:_OVERFLOW_BODY_LIMIT].decode("utf-8", "replace").lower()
    except Exception:  # noqa: BLE001 - an unreadable body keeps the status-only class.
        return None
    numbers = _LIMIT_NUMBERS.search(text)
    openai_numbers = _OPENAI_LIMIT_NUMBERS.search(text) if numbers is None else None
    if openai_numbers is not None:
        limit, prompt, reply = (int(value) for value in openai_numbers.groups())
        # The prompt alone over the limit needs compaction; otherwise a smaller reply fits.
        message = (
            _TOO_LONG_PHRASE
            if prompt >= limit
            else f"{_LIMIT_PHRASE}: {prompt} + {reply} > {limit}"
        )
    elif numbers is not None:
        prompt, reply, limit = (int(value) for value in numbers.groups())
        message = f"{_LIMIT_PHRASE}: {prompt} + {reply} > {limit}"
    elif _LIMIT_PHRASE in text:
        message = _LIMIT_PHRASE
    elif _TOO_LONG_PHRASE in text:
        message = _TOO_LONG_PHRASE
    elif _CREDIT_PHRASE in text:
        message = _CREDIT_PHRASE
    elif any(phrase in text for phrase in _OPENAI_TOO_LONG_PHRASES):
        message = _TOO_LONG_PHRASE
    else:
        return None
    return {"error": {"message": message}}


def raise_for_provider_status(response: Any, *, label: str) -> None:
    status = int(getattr(response, "status_code", 0) or 0)
    if status < _HTTP_REDIRECT_FLOOR:
        return
    if status < _HTTP_ERROR_FLOOR:
        raise ProviderHttpError(
            provider=API_PROVIDER_LABEL,
            status_code=status,
            code=CMP_CLOUD_HTTP_ERROR,
            message=f"{label} redirect refused",
            retryable=False,
            classification="redirect_refused",
        )
    overflow = _overflow_body(response, status)
    classification = classify_http_response_error(status, overflow)
    if classification == "credit_balance_low":
        code = CMP_CLOUD_CREDIT_LOW
    else:
        code = CMP_CLOUD_RATE_LIMITED if status == _HTTP_TOO_MANY_REQUESTS else CMP_CLOUD_HTTP_ERROR
    raise ProviderHttpError(
        provider=API_PROVIDER_LABEL,
        status_code=status,
        code=code,
        message=f"{label} request failed with status {status}",
        retryable=is_retryable_http_status(status),
        classification=classification,
        body=overflow,
        retry_after_seconds=parse_retry_after_seconds(response),
    )


# --- Prompt cache key (row 230) ----------------------------------------------------------

_OPENAI_API_HOST = "api.openai.com"


def is_openai_endpoint(endpoint: str) -> bool:
    """True for OpenAI's own API host, the one provider known to take ``prompt_cache_key``.

    Other OpenAI-compatible hosts may refuse an unknown field, so they get none.
    """
    from urllib.parse import urlsplit

    try:
        host = urlsplit(str(endpoint or "")).hostname or ""
    except ValueError:
        return False
    return host.lower() == _OPENAI_API_HOST


# --- Output fit -----------------------------------------------------------------------

_CHARS_PER_TOKEN = 4
# Claude's tokenizer and the request framing put a provider count above chars/4; a cold
# request assumes this much until the first answer teaches the real ratio.
COLD_SCALE = 1.5
_SCALE_BAND = (1.0, 4.0)
# Headroom for the estimate's error: the learned ratio comes from the last request, whose mix
# of prose, code and JSON differs. At least this much, or a fiftieth of the prompt.
MARGIN_TOKENS = 2_048
_MARGIN_SHARE = 50
# A reply is never fitted below this; the provider retry or the overflow compaction takes over.
MIN_REPLY_TOKENS = 4_096
# An image block is billed at roughly this many tokens; its base64 says nothing useful.
_IMAGE_TOKENS = 1_600
# Anthropic, Chat Completions and Responses spell an image content block differently.
_IMAGE_BLOCK_TYPES = frozenset({"image", "image_url", "input_image"})


def estimate_payload_tokens(payload: Any) -> int:
    """chars/4 over every string in the request, with a flat charge per image block."""
    chars = 0
    images = 0
    stack = [payload]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            chars += len(item)
        elif isinstance(item, dict):
            if item.get("type") in _IMAGE_BLOCK_TYPES:
                images += 1
                continue
            stack.extend(item.values())
        elif isinstance(item, (list, tuple)):
            stack.extend(item)
    return chars // _CHARS_PER_TOKEN + images * _IMAGE_TOKENS


def _requested_limit(payload: dict[str, Any], field: str) -> int:
    value = payload.get(field)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    return max(int(value), 0)


class OutputFit:
    """Per-engine fit state: the learned ratio, and each request's estimate until learned.

    Several requests run at once on one engine, each on its own thread from ``fit`` to
    ``learn``, so the estimate is kept per thread (JB-535).
    """

    def __init__(self) -> None:
        self.scale: float | None = None
        self._pending = threading.local()

    def fit(self, payload: dict[str, Any], window: int | None, *, field: str = "max_tokens") -> int:
        """Clamp ``payload[field]`` to the room the prompt leaves; return the value sent.

        Never raises into a request: an unreadable limit or a failed estimate leaves the payload
        as it is and returns the requested value.
        """
        requested = _requested_limit(payload, field)
        try:
            estimate = estimate_payload_tokens({k: v for k, v in payload.items() if k != field})
            self._pending.estimate = estimate
            if (
                isinstance(window, bool)
                or not isinstance(window, (int, float))
                or window <= 0
                or requested <= 0
            ):
                return requested
            prompt = math.ceil(estimate * (self.scale or COLD_SCALE))
            room = int(window) - prompt - max(MARGIN_TOKENS, prompt // _MARGIN_SHARE)
            fitted = min(requested, max(room, MIN_REPLY_TOKENS))
        except Exception:  # noqa: BLE001 - the fit is advisory; a failure sends the request as is.
            self._pending.estimate = 0
            return requested
        payload[field] = fitted
        return fitted

    def learn(self, provider_prompt_tokens: Any) -> None:
        """Take the provider's whole-prompt count for the request just fitted."""
        estimate = getattr(self._pending, "estimate", 0)
        self._pending.estimate = 0
        provider = provider_prompt_tokens
        if isinstance(provider, bool) or not isinstance(provider, int):
            return
        if provider <= 0 or estimate <= 0:
            return
        low, high = _SCALE_BAND
        self.scale = min(max(provider / estimate, low), high)


__all__ = [
    "API_PROVIDER_LABEL",
    "COLD_SCALE",
    "MARGIN_TOKENS",
    "MIN_REPLY_TOKENS",
    "OutputFit",
    "ProviderHttpError",
    "estimate_payload_tokens",
    "is_openai_endpoint",
    "raise_for_provider_status",
]
