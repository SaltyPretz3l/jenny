"""Background MCP connect during candidate-stack construction.

Spawning the builtin MCP server and completing its handshake costs ~0.5 s in a
dev checkout and ~1.1 s packaged. ``BrainContainer`` plans that connection from
the parsed config before ``create_engine`` and runs ``MCPClient.configure`` on a
worker thread, so it overlaps the engine probe, memory open and context build.

Once the effective config is known the plan is recomputed. An equal plan keeps
the running connect; a changed one (engine fallback, an app-profile tool
override) is discarded and connected again from the effective plan, so the
stack never serves a client built from a stale config. The worker is joined
before ``AgentKernel`` construction and its exception, if any, is re-raised there
unchanged; on an unwinding failure it is joined before the client is closed.
"""

from __future__ import annotations

import logging
import threading
from contextlib import ExitStack
from contextvars import copy_context
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from sidecar.ai.config import MCPServerConfig, RuntimeConfig
from sidecar.ai.container_lifecycle import _close_stack_resource
from sidecar.ai.container_mcp_servers import _default_mcp_servers
from sidecar.ai.routing.iteration_limits import effective_tools_execution_timeout_seconds
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger("sidecar.ai.container")


@dataclass(frozen=True)
class MCPConnectPlan:
    """Every input ``MCPClient`` construction and ``configure`` read."""

    servers: tuple[MCPServerConfig, ...]
    request_timeout_seconds: float
    sse_enabled: bool
    allow_private_addresses: bool
    allow_loopback: bool = False


class MCPConnectTask:
    """One ``MCPClient.configure`` call running on a worker thread."""

    def __init__(self, client: Any, plan: MCPConnectPlan, *, reuse_from: Any) -> None:
        self.client = client
        self.plan = plan
        self._error: BaseException | None = None
        # The copied context keeps diagnostics correlation on the worker's log lines.
        self._thread = threading.Thread(
            target=copy_context().run,
            args=(self._run, reuse_from),
            name="jenny-mcp-connect",
            daemon=True,
        )
        self._thread.start()

    def _run(self, reuse_from: Any) -> None:
        try:
            self.client.configure(
                self.plan.servers,
                sse_enabled=self.plan.sse_enabled,
                allow_private_addresses=self.plan.allow_private_addresses,
                allow_loopback=self.plan.allow_loopback,
                reuse_from=reuse_from,
            )
        except BaseException as error:  # noqa: BLE001 - re-raised by result() in the joining thread
            self._error = error

    def result(self) -> Any:
        """Wait for the connect; return the client or re-raise its exception unchanged."""
        self._thread.join()
        error, self._error = self._error, None
        if error is not None:
            raise error
        return self.client

    def settle(self) -> None:
        """Wait without raising, for discard and unwinding.

        A failure already in flight wins, exactly as before this connect ran in
        the background, when a failing earlier step meant it never started.
        """
        self._thread.join()
        self._error = None


def _mcp_connect_plan(
    config: RuntimeConfig,
    workspace_root: Path | None,
    *,
    servers_builder: Callable[
        [RuntimeConfig, Path | None], tuple[MCPServerConfig, ...]
    ] = _default_mcp_servers,
) -> MCPConnectPlan:
    return MCPConnectPlan(
        servers=servers_builder(config, workspace_root),
        # Must follow the loop profile: an MCP call that outlives this
        # deadline is killed by the client regardless of the loop budget.
        request_timeout_seconds=effective_tools_execution_timeout_seconds(config),
        sse_enabled=config.mcp_sse_enabled,
        allow_private_addresses=config.tools_web_allow_private_addresses,
        allow_loopback=config.tools_web_allow_loopback,
    )


def _start_mcp_connect(
    plan: MCPConnectPlan,
    staged: ExitStack,
    reuse_from: Any | None,
    *,
    client_factory: Callable[..., Any],
) -> MCPConnectTask:
    mcp_client = client_factory(request_timeout_seconds=plan.request_timeout_seconds)
    staged.callback(_close_stack_resource, "mcp_client", mcp_client.close)
    # Servers whose reuse key is unchanged keep the published generation's
    # live process. Unwinding runs this first, so a failed candidate hands
    # those back before it closes what it owns.
    from sidecar.ai.mcp.client_reuse import return_adopted

    staged.callback(_close_stack_resource, "mcp_client", lambda: return_adopted(mcp_client))
    task = MCPConnectTask(mcp_client, plan, reuse_from=reuse_from)
    # Registered last, so unwinding joins the worker before either callback above runs.
    staged.callback(task.settle)
    return task


def _replan_mcp_connect(  # noqa: PLR0913 - mirrors container staged replan seam.
    task: MCPConnectTask | None,
    plan: MCPConnectPlan,
    staged: ExitStack,
    reuse_from: Any | None,
    shared: Any | None,
    *,
    client_factory: Callable[..., Any],
) -> MCPConnectTask | None:
    """Keep the early connect when the effective config planned the same one.

    A ``shared`` live client from the previous generation ends the connect.
    """
    if task is not None and shared is None and plan == task.plan:
        return task
    if task is not None:
        task.settle()
        _close_stack_resource("mcp_client", task.client.close)
        if shared is None:
            log_event(
                logger,
                logging.INFO,
                component="ai.container",
                event="ai.container.mcp_connect_replanned",
                message="The effective config changed the MCP connect plan; reconnecting.",
                status="success",
                data={"servers": len(plan.servers)},
            )
    return (
        None
        if shared is not None
        else _start_mcp_connect(plan, staged, reuse_from, client_factory=client_factory)
    )
