"""Stdin pump and termination handling for the builtin MCP server loop.

Split from ``builtin_server`` so the dispatch module stays within the
production size ratchet. Everything here is stdlib + the cancellation slot:
this module sits on the builtin server's bootstrap import path, where every
extra import is charged to subprocess spawn cost.
"""

from __future__ import annotations

import json
import os
import queue
import signal
import sys
import threading
from collections import deque
from contextlib import nullcontext
from typing import Any, Callable, TextIO

from sidecar.ai.tools.builtins import cancellation
from sidecar.runtime.pipe_stdin import GatedPipeReader, gated_stdin

# JB-223: how long a mutating call may wait behind another edit in the same workspace
# before it is answered with a retryable busy error instead of waiting longer.
WORKSPACE_WAIT_LIMIT_SECONDS = 120.0

CANCEL_NOTIFICATION_METHOD = "notifications/cancelled"
# Row 180: the sidecar's MCP client says a person's message arrived while this call runs;
# a background-job wait ends early (the call is not aborted). Lockstep with
# ``transport_stdio_channel.WAKE_NOTIFICATION_METHOD``.
WAKE_NOTIFICATION_METHOD = "notifications/jenny_wake"
INITIALIZED_NOTIFICATION_METHOD = "notifications/initialized"

_PROTOCOL_STDOUT: TextIO | None = None
_CONFIGURED_STDOUT: TextIO | None = None


def _fileno(stream: object) -> int | None:
    try:
        value = stream.fileno()  # type: ignore[attr-defined]
    except (AttributeError, OSError):
        return None
    return value if isinstance(value, int) and value >= 0 else None


def configure_stdio() -> None:
    """Pin UTF-8 and reserve the original stdout exclusively for protocol frames."""
    global _CONFIGURED_STDOUT, _PROTOCOL_STDOUT  # noqa: PLW0603

    for stream, errors in ((sys.stdin, "strict"), (sys.stdout, "strict"),
                           (sys.stderr, "backslashreplace")):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors=errors)

    if sys.stdout is _CONFIGURED_STDOUT:
        return
    _PROTOCOL_STDOUT = sys.stdout
    stdin_fd = _fileno(sys.stdin)
    stdout_fd = _fileno(sys.stdout)
    stderr_fd = _fileno(sys.stderr)
    if stdin_fd is None or stdout_fd is None or stderr_fd is None or stdout_fd == stderr_fd:
        _CONFIGURED_STDOUT = sys.stdout
        return

    sys.stdout.flush()
    sys.stderr.flush()
    protocol_fd = os.dup(stdout_fd)
    os.set_inheritable(protocol_fd, False)
    _PROTOCOL_STDOUT = os.fdopen(
        protocol_fd,
        "w",
        buffering=1,
        encoding="utf-8",
        errors="strict",
        newline="\n",
    )
    os.dup2(stderr_fd, stdout_fd)
    _CONFIGURED_STDOUT = sys.stdout


def write_protocol_line(line: str) -> None:
    wire = sys.stdout
    if _PROTOCOL_STDOUT is not None and sys.stdout is _CONFIGURED_STDOUT:
        wire = _PROTOCOL_STDOUT
    wire.write(line)
    wire.flush()


def start_stdin_pump(
    *, on_cancel: Callable[[object], object] | None = None,
) -> "queue.Queue[str | None]":
    """Drain stdin on a reader thread so cancellation notifications are seen
    while the dispatch thread is blocked inside a tool handler.

    Only ``notifications/cancelled`` is intercepted (id-less, no response per
    JSON-RPC); every other line is forwarded verbatim so the dispatch loop's
    parse/error behavior stays byte-identical. EOF forwards a ``None`` sentinel.
    """
    inbox: "queue.Queue[str | None]" = queue.Queue()
    # On a Windows pipe, read through the gate so the idle wait never leaves a
    # ReadFile pending on stdin: numpy's OpenBLAS queries that handle while it
    # loads and would otherwise block until the next request line arrived.
    gated = gated_stdin(getattr(sys.stdin, "buffer", None))
    reader = gated if isinstance(gated, GatedPipeReader) else None

    def _pump() -> None:
        # The sentinel is delivered on every exit, including a reader error:
        # a dead pump must end the dispatch loop, not leave it waiting forever.
        try:
            _pump_lines()
        except Exception as error:  # noqa: BLE001 - reported, then the loop ends.
            sys.stderr.write(f"builtin stdin pump failed: {type(error).__name__}\n")
        finally:
            inbox.put(None)

    def _pump_lines() -> None:
        while True:
            if reader is None:
                line = sys.stdin.readline()
            else:
                line = reader.readline().decode("utf-8")
            if not line:
                return
            stripped = line.strip()
            if not stripped:
                continue
            if _intercept_cancellation(stripped, on_cancel=on_cancel):
                continue
            inbox.put(stripped)

    threading.Thread(target=_pump, name="builtin-stdin-pump", daemon=True).start()
    return inbox


def _intercept_cancellation(
    stripped: str, *, on_cancel: Callable[[object], object] | None = None,
) -> bool:
    try:
        payload = json.loads(stripped)
    except (json.JSONDecodeError, RecursionError):
        # Not a cancellation; the dispatch loop answers malformed input.
        return False
    if not isinstance(payload, dict) or "id" in payload:
        return False
    method = payload.get("method")
    if method == INITIALIZED_NOTIFICATION_METHOD:
        return True
    if method not in (CANCEL_NOTIFICATION_METHOD, WAKE_NOTIFICATION_METHOD):
        return False
    params = payload.get("params")
    request_id = params.get("requestId") if isinstance(params, dict) else None
    if method == WAKE_NOTIFICATION_METHOD:
        cancellation.wake_request(request_id)
    else:
        cancellation.cancel_request(request_id)
        if on_cancel is not None:
            on_cancel(request_id)
    return True


def install_termination_handler() -> None:
    # POSIX: owned commands run in their own sessions, so the transport's
    # group-level SIGTERM cannot reach them. Exiting via SystemExit lets the
    # owned-process service's atexit shutdown terminate every owned tree.
    # Windows delivers no SIGTERM (job close is an instant kill); the nested
    # job objects plus the taskkill backstop cover that path instead.
    if os.name == "nt":
        return
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))


# Builtin tools that mutate workspace files (JB-138/185/200). Read-only shell
# commands and non-file builtin tools (python_execute, todo_write, stop_background_job)
# never hold the per-workspace file mutation lock.
_WORKSPACE_MUTATING_TOOLS = frozenset({
    "write_file", "edit_file", "delete_file", "move_file", "create_artifact",
    "run_temp_script",
})
_EXECUTION_CONTEXT_KEY = "_jenny_execution_context"


def _is_readonly_run_command(arguments: object) -> bool:
    """True for foreground read-only shell commands that do not mutate the workspace (JB-185)."""
    if not isinstance(arguments, dict) or arguments.get("run_in_background") is True:
        return False
    from sidecar.ai.tools.builtins.shell_security import (
        CommandVerdict,
        classify_command,
        shell_command_for_tool,
    )

    command = shell_command_for_tool("run_command", arguments)
    return bool(command and classify_command(command).verdict is CommandVerdict.ALLOWED)


def _serial_tool(tool_name: str, side_effecting: bool, arguments: object = None) -> bool:
    if tool_name == "run_command":
        return not _is_readonly_run_command(arguments)
    if tool_name == "run_temp_script":
        return True
    if not side_effecting:
        return False
    return tool_name in _WORKSPACE_MUTATING_TOOLS


def needs_workspace_mutation_lock(
    tool_name: str,
    workspace: Any,
    *,
    side_effecting: bool,
    arguments: object = None,
) -> bool:
    """Return True when a call should hold the per-workspace mutation lock."""
    return workspace.root is not None and _serial_tool(tool_name, side_effecting, arguments)


def workspace_mutation_scope(
    tool: Any,
    workspace: Any,
    effect: bool | None,
    abort: threading.Event | None,
    arguments: object = None,
):
    side_effecting = tool.side_effecting if effect is None else effect
    if needs_workspace_mutation_lock(
        tool.name, workspace, side_effecting=side_effecting, arguments=arguments,
    ):
        from sidecar.ai.mcp.builtin_request_scope import acquire_mutation_lock_interruptible

        return acquire_mutation_lock_interruptible(workspace, abort_event=abort)
    return nullcontext()


class MutationQueue:
    """Submit one drain per workspace so queued edits never occupy pool workers."""

    def __init__(  # noqa: PLR0913 - keyword-only callbacks.
        self,
        executor: Any,
        dispatch: Any,
        *,
        on_cancelled: Any = None,
        on_waiting: Any = None,
        on_expired: Any = None,
        wait_limit_seconds: float = WORKSPACE_WAIT_LIMIT_SECONDS,
    ) -> None:
        self.executor = executor
        self.dispatch = dispatch
        self.on_cancelled = on_cancelled
        self.on_waiting = on_waiting
        self.on_expired = on_expired
        self.wait_limit_seconds = wait_limit_seconds
        self.pending: dict[str, deque[dict[str, Any]]] = {}
        # Expiry timers of queued (not yet dispatched) calls, keyed by ``id(payload)``.
        self.timers: dict[int, threading.Timer] = {}
        self.guard = threading.Lock()

    def submit(self, payload: dict[str, Any], tools: dict[str, Any], legacy: Any) -> None:
        params = payload.get("params")
        params = params if isinstance(params, dict) else {}
        tool = tools.get(str(params.get("name", "")).strip())
        args = params.get("arguments")
        ctx = args.get(_EXECUTION_CONTEXT_KEY) if isinstance(args, dict) else None
        root = legacy.root
        if isinstance(ctx, dict):
            root = ctx.get("root_path") or ctx.get("general_scratch_root")
        if not root or not tool or not _serial_tool(tool.name, tool.side_effecting, args):
            self.executor.submit(self.dispatch, payload)
            return
        key = os.path.normcase(str(root))
        with self.guard:
            if cancellation.consume_pre_cancelled(payload.get("id")):
                self.executor.submit(self.on_cancelled or self.dispatch, payload)
                return
            if key in self.pending:
                if self.on_waiting is not None:
                    self.on_waiting(payload.get("id"), tool.name)
                self.pending[key].append(payload)
                self._arm_expiry(key, payload)
                return
            self.pending[key] = deque([payload])
        self.executor.submit(self._drain, key)

    def cancel_request(self, request_id: object) -> bool:
        """Remove a queued (not-yet-dispatched) call and answer it immediately (JB-185)."""
        if request_id is None:
            return False
        removed: list[dict[str, Any]] = []
        with self.guard:
            for pending_queue in self.pending.values():
                kept: deque[dict[str, Any]] = deque()
                while pending_queue:
                    item = pending_queue.popleft()
                    if cancellation._ids_match(item.get("id"), request_id):
                        removed.append(item)
                        self._disarm_expiry(item)
                    else:
                        kept.append(item)
                pending_queue.extend(kept)
            if removed:
                cancellation.consume_pre_cancelled(request_id)
        for item in removed:
            self.executor.submit(self.on_cancelled or self.dispatch, item)
        return bool(removed)

    def cancel_pending(self) -> None:
        with self.guard:
            for pending_queue in self.pending.values():
                pending_queue.clear()
            for timer in self.timers.values():
                timer.cancel()
            self.timers.clear()

    def _arm_expiry(self, key: str, payload: dict[str, Any]) -> None:
        """Start the wait-limit timer for a call queued behind another edit (guard held)."""
        timer = threading.Timer(self.wait_limit_seconds, self._expire, args=(key, payload))
        timer.daemon = True
        self.timers[id(payload)] = timer
        timer.start()

    def _disarm_expiry(self, payload: dict[str, Any]) -> None:
        timer = self.timers.pop(id(payload), None)
        if timer is not None:
            timer.cancel()

    def _expire(self, key: str, payload: dict[str, Any]) -> None:
        """Answer a call that waited past the limit with the busy error; it never starts."""
        with self.guard:
            pending_queue = self.pending.get(key)
            if pending_queue is None or not any(item is payload for item in pending_queue):
                return
            self.pending[key] = deque(item for item in pending_queue if item is not payload)
            self.timers.pop(id(payload), None)
        handler = self.on_expired
        if handler is None:
            from sidecar.ai.mcp.builtin_server_protocol import expire_queued_request as handler
        handler(payload)

    def _drain(self, key: str) -> None:
        while True:
            with self.guard:
                if not self.pending[key]:
                    del self.pending[key]
                    return
                payload = self.pending[key].popleft()
                self._disarm_expiry(payload)
            self.dispatch(payload)
