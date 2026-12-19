"""Zero-dependency canonical JSON encoding and strict SHA-256 decoding."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

SHA256_RE = re.compile(r"[0-9a-f]{64}\Z")
# Tells "no digest check" apart from a missing digest (None), which must fail closed.
_NO_DIGEST: Any = object()


class CanonicalJsonError(ValueError):
    """Raised when canonical JSON bytes fail bounds, digest, duplicate-key, or round-trip checks."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def encode_canonical_json(value: Any, *, ensure_ascii: bool = True) -> bytes:
    """Encode ``value`` as canonical sorted-key UTF-8 JSON bytes without NaN/Infinity."""
    try:
        return json.dumps(
            value,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=ensure_ascii,
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError, OverflowError) as error:
        raise CanonicalJsonError("invalid_json") from error


def reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """``json.loads`` ``object_pairs_hook`` that rejects duplicate keys."""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise CanonicalJsonError("duplicate_key")
    return result


def _reject_constant(_value: str) -> Any:
    raise CanonicalJsonError("invalid_number")


def decode_canonical_json(  # noqa: PLR0913
    body: Any,
    *,
    sha256: Any = _NO_DIGEST,
    min_bytes: int = 2,
    max_bytes: int = 1024 * 1024,
    ensure_ascii: bool = True,
    require_canonical: bool = True,
) -> Any:
    """Validate bounds, optional SHA-256 digest, duplicate keys, and exact canonical encoding.

    ``require_canonical=False`` skips the round-trip check for a caller that
    re-encodes and compares the normalized value itself.
    """
    if not isinstance(body, bytes) or not min_bytes <= len(body) <= max_bytes:
        raise CanonicalJsonError("invalid_bytes")
    if sha256 is not _NO_DIGEST and (
        not isinstance(sha256, str)
        or SHA256_RE.fullmatch(sha256) is None
        or hashlib.sha256(body).hexdigest() != sha256
    ):
        raise CanonicalJsonError("invalid_bytes")
    try:
        value = json.loads(
            body.decode("utf-8", errors="strict"),
            object_pairs_hook=reject_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except CanonicalJsonError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as error:
        raise CanonicalJsonError("invalid_json") from error
    try:
        if require_canonical and encode_canonical_json(value, ensure_ascii=ensure_ascii) != body:
            raise CanonicalJsonError("noncanonical")
    except RecursionError as error:
        raise CanonicalJsonError("invalid_json") from error
    return value


__all__ = [
    "CanonicalJsonError",
    "SHA256_RE",
    "decode_canonical_json",
    "encode_canonical_json",
    "reject_duplicate_keys",
]
