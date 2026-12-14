"""Shared tool-response bounds."""

from __future__ import annotations

from typing import Any

from sidecar.ai.context.token_budget import resolve_effective_context_window
from sidecar.ai.tools.builtins.filesystem_read_window import (
    READ_OUTPUT_CHAR_BUDGET,
    READ_OUTPUT_CHAR_BUDGET_ARG,  # noqa: F401 - re-exported for tool_execution
    READ_OUTPUT_ROUTER_HEADROOM_CHARS,
    read_output_char_budget_for_context,
)

MAX_RESPONSE_CHARS = 16_000


def read_file_budget_for_kernel(kernel: Any) -> tuple[int, int]:
    """Return ``(read_output_char_budget, router_max_chars)`` for ``read_file``."""
    context_window = resolve_effective_context_window(
        getattr(kernel, "_engine", None),
        getattr(kernel, "_config", None),
    )
    char_budget = read_output_char_budget_for_context(context_window)
    if char_budget <= READ_OUTPUT_CHAR_BUDGET:
        return READ_OUTPUT_CHAR_BUDGET, MAX_RESPONSE_CHARS
    return char_budget, max(
        MAX_RESPONSE_CHARS,
        char_budget + READ_OUTPUT_ROUTER_HEADROOM_CHARS,
    )
