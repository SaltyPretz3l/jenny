"""Shared setup for the distill tests.

The distill gate (``_DISTILL_ENABLED`` / ``_DISTILL_MIN_CHARS``) is process-wide: any earlier test on
the same xdist worker that builds tool bindings (``registry.configure_distill``) leaves it at the local
4 000-character floor, and these tests' fixture logs are shorter than that. Each test starts from the
unconfigured gate, and whatever it configures is put back afterwards.
"""

from __future__ import annotations

import pytest

from sidecar.ai.tools import distill


@pytest.fixture(autouse=True)
def _unconfigured_distill_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(distill, "_DISTILL_ENABLED", False)
    monkeypatch.setattr(distill, "_DISTILL_MIN_CHARS", 0)
