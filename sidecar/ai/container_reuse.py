"""Which session and workspace resources a ``configure()`` keeps (owner decision D6).

A model or engine switch changes the engine, profile and router binding only.
The memory store, the live MCP client and the monitor manager are keyed by the
config fields they read, and a configure that leaves a key unchanged hands the
previous generation's object to the new stack instead of closing and rebuilding
it. Reuse is ownership-counted: a shared resource closes when the last published
or leased generation that uses it retires, never earlier and never twice.

Keys (each lists the fields the resource's construction reads):

* ``memory_store``: the resolved ``memory_db_path`` (``MemoryStore(path)`` reads
  nothing else). ``MemoryService`` is rebuilt over it: it carries process-memory
  policy epochs that a configure has always reset.
* ``mcp_client``: the whole ``MCPConnectPlan`` (every server row including the
  builtin tool server's argv, which carries the workspace root and tool config,
  the request timeout and the SSE and address flags). The tool registry lives in
  that builtin subprocess, so its workspace-root key is this key. A client that
  has a failed or dead server is rebuilt so a configure still retries it.
* ``monitor_manager``: the resolved ``background_runtime_root``.

The engine, model profile, context window, compaction, router, harness snapshot
builder, context builder and sub-agent slot allocator are engine-scoped and are
rebuilt on every configure.
"""

from __future__ import annotations

import logging
import threading
from dataclasses import replace
from typing import Any

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.container_mcp_connect import MCPConnectPlan
from sidecar.ai.container_slots import SECOND_SLOT, bound_slot
from sidecar.ai.engines.load_cancel import bound_load_cancel_handle
from sidecar.ai.model_profile_resolution import _apply_context_length_override
from sidecar.runtime.diagnostics import log_event

# The container's own logger name, so its INFO line stays on the container channel.
logger = logging.getLogger("sidecar.ai.container")

MEMORY_STORE = "memory_store"
MCP_CLIENT = "mcp_client"
MONITOR_MANAGER = "monitor_manager"
# Close order of a retiring generation.
REUSABLE_RESOURCES = (MONITOR_MANAGER, MCP_CLIENT, MEMORY_STORE)


def raise_if_load_cancelled() -> None:
    """Refuse to publish a stack whose load was cancelled; the caller's unwinding closes it.

    A cancel after this check is too late: the load stands. Raising before the ledger counts the
    candidate leaves the published stack and its shared resources exactly as they were.
    """
    handle = bound_load_cancel_handle()
    if handle is None or not getattr(handle, "cancelled", False):
        return
    log_event(
        logger,
        logging.INFO,
        component="ai.container",
        event="ai.container.configure_cancelled",
        message="Configure was cancelled before publish; the previous stack stays published.",
        status="cancelled",
    )
    handle.raise_if_cancelled()


class ResourceLedger:
    """Counts the published generations that use each reusable resource."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._users: dict[int, int] = {}

    def acquire(self, stack: Any) -> None:
        with self._lock:
            for name in REUSABLE_RESOURCES:
                key = id(getattr(stack, name))
                self._users[key] = self._users.get(key, 0) + 1

    def release(self, stack: Any) -> frozenset[int]:
        """Drop ``stack``'s use; return the ids of resources nobody uses any more."""
        last: set[int] = set()
        with self._lock:
            for name in REUSABLE_RESOURCES:
                key = id(getattr(stack, name))
                remaining = self._users.get(key, 0) - 1
                if remaining > 0:
                    self._users[key] = remaining
                else:
                    self._users.pop(key, None)
                    last.add(key)
        return frozenset(last)


class ReusePlan:
    """One configure's reuse decisions against the previous published stack."""

    def __init__(self, previous: Any | None) -> None:
        self._previous = previous
        self._keys: dict[str, Any] = {}
        self._reused: list[str] = []
        self._rebuilt: list[str] = []

    def reusable(self, name: str, key: Any, *, final: bool = True) -> Any:
        """The previous stack's ``name`` resource when its recorded key equals ``key``."""
        found = None
        previous = self._previous
        if previous is not None and getattr(previous, "reuse_keys", {}).get(name) == key:
            found = getattr(previous, name)
        if final:
            self._keys[name] = key
            (self._rebuilt if found is None else self._reused).append(name)
        return found

    def reusable_mcp(self, plan: MCPConnectPlan, *, final: bool = True) -> Any:
        """The previous live client when ``plan`` is unchanged and every server is healthy.

        A second stack shares the first one's client as it is. Only the client's default timeout
        may differ (a cloud turn's is longer): every tool call carries its own. A server that is
        down is the first stack's to retry.
        """
        from sidecar.ai.mcp.client_reuse import is_reusable

        if bound_slot() == SECOND_SLOT:
            recorded = getattr(self._previous, "reuse_keys", {}).get(MCP_CLIENT)
            same = recorded is not None and plan == replace(
                recorded, request_timeout_seconds=plan.request_timeout_seconds
            )
            client = getattr(self._previous, MCP_CLIENT) if same else None
        else:
            client = self.reusable(MCP_CLIENT, plan, final=False)
            if client is not None and not is_reusable(client, plan.servers):
                client = None
        if final:
            self._keys[MCP_CLIENT] = plan
            (self._rebuilt if client is None else self._reused).append(MCP_CLIENT)
        return client

    def finish(self, memory_store: Any) -> dict[str, Any]:
        """Log the outcome and return the keys the new stack records for the next configure."""
        keys = dict(self._keys)
        if getattr(memory_store, "available", True) is False:
            keys.pop(MEMORY_STORE, None)  # an unavailable store is retried, never reused
        log_event(
            logger,
            logging.INFO,
            component="ai.container",
            event="ai.container.resources_reused",
            message=(
                f"Configure reused {len(self._reused)} and rebuilt {len(self._rebuilt)} "
                "session resources."
            ),
            status="success",
            data={"reused": list(self._reused), "rebuilt": list(self._rebuilt)},
        )
        return keys


def _with_ollama_load_context_length(config: RuntimeConfig) -> RuntimeConfig:
    """Resolve the context window an Ollama load must warm up with.

    ``load_model`` warms up at once and Ollama keys the runner on ``n_ctx``: a
    default-clamp engine loaded 32K though the user tuned 8K (OOM on an 8 GiB
    host, Linux QA 2026-10-05). Ollama loads the model as named, so the app
    profile and per-model override resolve before the engine exists.
    """
    model = str(config.model or "").strip()
    if str(config.engine_type or "").strip().lower() != "ollama" or not model:
        return config
    from sidecar.ai.app_profiles import apply_overrides, resolve_profile, resolve_variant

    resolved = config
    profile = resolve_profile(model, config.app_profile or None)
    if profile is not None:
        resolved = apply_overrides(resolved, profile, resolve_variant(profile, model))
    resolved = _apply_context_length_override(
        resolved,
        selected_engine_type="ollama",
        selected_model=model,
    )
    return replace(config, context_length=resolved.context_length)
