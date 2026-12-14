"""POSIX resource limits for a managed-runtime child, split from ``sandbox`` for the size cap."""

from __future__ import annotations

import os
from typing import Callable

_POSIX_NOFILE_LIMIT = 256
_POSIX_CPU_GRACE_SECONDS = 5


def _posix_preexec_fn(
    *,
    memory_limit_mb: int,
    timeout_seconds: int,
    cpu_seconds: int | None = None,
) -> Callable[[], None]:
    """Build a ``preexec_fn`` that caps child resources on POSIX.

    Sets RLIMIT_CPU to ``timeout_seconds + grace``, RLIMIT_AS to the
    memory cap, RLIMIT_NOFILE to a small bound, and RLIMIT_CORE to 0
    to disable core dumps.  Then ``os.setsid()`` so the child owns a
    new session/process-group that parent cleanup can signal in full
    with ``killpg``.

    No-op on platforms that do not expose the ``resource`` module
    (Windows); callers should only wire this on POSIX in the first
    place.
    """
    # RLIMIT_CPU sums every thread, so a multi-threaded child names its own budget.
    cpu_limit = max(1, int(cpu_seconds or timeout_seconds) + _POSIX_CPU_GRACE_SECONDS)
    mem_bytes = max(1, int(memory_limit_mb)) * 1024 * 1024

    def _apply_limits() -> None:  # pragma: no cover — runs in forked child
        try:
            import resource  # POSIX-only module
        except ImportError:
            return
        setrlimit = getattr(resource, "setrlimit", None)
        if not callable(setrlimit):
            return
        limits = (
            (getattr(resource, "RLIMIT_CPU", None), (cpu_limit, cpu_limit)),
            (getattr(resource, "RLIMIT_AS", None), (mem_bytes, mem_bytes)),
            (
                getattr(resource, "RLIMIT_NOFILE", None),
                (_POSIX_NOFILE_LIMIT, _POSIX_NOFILE_LIMIT),
            ),
            (getattr(resource, "RLIMIT_CORE", None), (0, 0)),
        )
        for resource_key, resource_limits in limits:
            if resource_key is not None:
                setrlimit(resource_key, resource_limits)
        setsid = getattr(os, "setsid", None)
        if callable(setsid):
            setsid()

    return _apply_limits
