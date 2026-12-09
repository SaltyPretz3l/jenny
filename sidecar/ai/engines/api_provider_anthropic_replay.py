"""Signed thinking blocks replayed inside one Anthropic tool loop (row 78, P3a).

Split from ``api_provider_anthropic_wire`` (row 166 P2f) to keep that module under the
production file-size ratchet; the wire re-exports ``ThinkingReplayCache`` and
``MAX_REPLAY_BYTES``.
"""

from __future__ import annotations

import json
import threading
from collections import OrderedDict
from collections.abc import Mapping, Sequence
from typing import Any

# Replay cache bounds: one entry per tool call, so the count sits above the longest
# cloud turn (500 calls plus 30 browser calls), with an aggregate byte ceiling because
# a signed thinking block is an opaque blob of unbounded size. A finished chat turn's
# blocks are not released; they wait here for FIFO eviction.
DEFAULT_MAX_REPLAY_ENTRIES = 600
MAX_REPLAY_BYTES = 8 * 1024 * 1024
_NOMINAL_BLOCK_BYTES = 4096


def _block_size(block: Mapping[str, Any]) -> int:
    try:
        return len(json.dumps(block, separators=(",", ":"), default=str))
    except (TypeError, ValueError, RecursionError):
        return _NOMINAL_BLOCK_BYTES


class ThinkingReplayCache:
    """Signed thinking blocks per request, keyed by the turn's tool_use ids.

    Anthropic signs each thinking block against the conversation prefix, and Jenny does
    not persist signatures, so blocks serve one request's tool loop (an approval pause
    included) and are never offered to another request. FIFO eviction by first capture
    on count and bytes.
    """

    def __init__(self, max_entries: int = DEFAULT_MAX_REPLAY_ENTRIES) -> None:
        self._max_entries = max(1, int(max_entries))
        self._blocks: dict[tuple[str, str], tuple[dict[str, Any], ...]] = {}
        self._sizes: dict[tuple[str, str], int] = {}
        self._order: OrderedDict[tuple[str, str], None] = OrderedDict()
        self._total_bytes = 0
        self._lock = threading.RLock()

    def store(
        self, request_key: str, tool_ids: Sequence[str], blocks: Sequence[Mapping[str, Any]]
    ) -> None:
        if not request_key or not blocks or not tool_ids:
            return
        frozen = tuple(dict(block) for block in blocks)
        # A parallel round's ids share these blocks, so each id carries an equal share
        # of the bytes: counting them whole per id evicted a busy turn's own blocks.
        share = -(-sum(_block_size(block) for block in frozen) // len(tool_ids))
        with self._lock:
            for tool_id in tool_ids:
                key = (request_key, str(tool_id))
                self._total_bytes -= self._sizes.get(key, 0)
                self._blocks[key] = frozen
                self._sizes[key] = share
                self._total_bytes += share
                self._order.setdefault(key, None)
            self._evict_locked()

    def snapshot(self, request_key: str) -> dict[str, tuple[dict[str, Any], ...]]:
        if not request_key:
            return {}
        with self._lock:
            return {tid: blocks for (rk, tid), blocks in self._blocks.items() if rk == request_key}

    def release(self, request_key: str) -> None:
        if not request_key:
            return
        with self._lock:
            for key in [key for key in self._order if key[0] == request_key]:
                self._drop_locked(key)

    def clear(self) -> None:
        with self._lock:
            self._blocks.clear()
            self._sizes.clear()
            self._order.clear()
            self._total_bytes = 0

    def __len__(self) -> int:
        with self._lock:
            return len(self._blocks)

    def _drop_locked(self, key: tuple[str, str]) -> None:
        self._order.pop(key, None)
        self._blocks.pop(key, None)
        self._total_bytes -= self._sizes.pop(key, 0)

    def _evict_locked(self) -> None:
        while self._order and (
            len(self._order) > self._max_entries or self._total_bytes > MAX_REPLAY_BYTES
        ):
            self._drop_locked(next(iter(self._order)))
        self._total_bytes = max(0, self._total_bytes)


__all__ = ["DEFAULT_MAX_REPLAY_ENTRIES", "MAX_REPLAY_BYTES", "ThinkingReplayCache"]
