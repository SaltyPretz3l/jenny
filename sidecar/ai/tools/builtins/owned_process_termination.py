"""Termination and cleanup proof for owned process trees.

``OwnedProcessTermination`` is mixed into ``OwnedProcessService``: it kills a tree
(Job Object plus PID-lineage kill on Windows, supervised process group on POSIX),
settles a cleanup verdict only on proof, and releases the capacity lease then. The
service owns the condition, the active map and the shutdown flag read here."""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import threading
import time
from typing import IO, TYPE_CHECKING, Any

from sidecar._owned_process_supervisor import (
    LINEAGE_CONTAINMENT,
    SUPERVISOR_TEARDOWN_MARGIN_SECONDS,
)
from sidecar.ai.tools.builtins.owned_process_drain import close_process_pipes
from sidecar.ai.tools.builtins.owned_process_settlement import OwnedProcessCleanupVerdict

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.owned_process import OwnedProcess

DEFAULT_TERMINATION_GRACE_SECONDS = 0.5
SUPERVISOR_READY_WAIT_SECONDS = 5.0
# Carried on a confirmed verdict whose sweep was sampled, not kernel-proven.
SAMPLED_LINEAGE_REASON = "sampled_lineage_best_effort"

# Termination logs under the process owner's logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.owned_process")

# The POSIX supervisor helpers load on first use so the module stays off the
# sidecar startup import path (the import budget counts modules, and Windows
# never calls them). The spawn preflight shares the same lazy boundary.


def preflight_posix_target(argv: Any, cwd: Any, env: Any) -> None:
    from sidecar.ai.tools.builtins import owned_process_posix as _posix

    _posix.preflight_posix_target(argv, cwd, env)


def await_supervisor_ready(owned: Any, timeout_seconds: float) -> None:
    from sidecar.ai.tools.builtins import owned_process_posix as _posix

    _posix.await_supervisor_ready(owned, timeout_seconds)


def supervisor_proved_cleanup(owned: Any) -> bool:
    from sidecar.ai.tools.builtins import owned_process_posix as _posix

    return _posix.supervisor_proved_cleanup(owned)


class OwnedProcessTermination:
    """Kill, prove and release owned process trees for ``OwnedProcessService``."""

    _condition: threading.Condition
    _active: dict[int, OwnedProcess]
    _shutting_down: bool

    def terminate(
        self,
        owned: OwnedProcess,
        *,
        timeout_seconds: float = DEFAULT_TERMINATION_GRACE_SECONDS,
    ) -> None:
        process = owned.process
        try:
            if os.name == "nt" and owned.job_object is not None:
                # Backstop the Job Object with a PID-lineage tree kill. A
                # descendant is not guaranteed to inherit the job when its
                # parent is already inside an ambient tracking job. Run this
                # first while the bootstrap/target lineage is still intact.
                terminate_tree = getattr(owned.job_object, "terminate_tree", None)
                if not callable(terminate_tree) or not terminate_tree():
                    self._kill_windows_process_tree(int(process.pid))
            elif (
                os.name != "nt"
                and owned.process_group_id is not None
                # A reaped root leaves only the exited-group sweep, which
                # checks the group is still populated before it signals.
                and process.poll() is None
            ):
                await_supervisor_ready(owned, SUPERVISOR_READY_WAIT_SECONDS)
                self._terminate_posix_group(
                    owned.process_group_id,
                    process,
                    timeout_seconds=timeout_seconds,
                )

            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=max(0.1, timeout_seconds))
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=max(0.1, timeout_seconds))
        except Exception:  # noqa: BLE001 - shutdown must remain best-effort.
            logger.warning("owned process tree termination degraded", exc_info=True)

    @staticmethod
    def _kill_windows_process_tree(pid: int) -> None:
        """Best-effort descendant-tree kill independent of Job membership."""
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            pass

    def cancel(
        self,
        owned: OwnedProcess,
        *,
        timeout_seconds: float = DEFAULT_TERMINATION_GRACE_SECONDS,
    ) -> OwnedProcessCleanupVerdict:
        """Terminate one owned tree and release capacity only after proof."""
        self.terminate(owned, timeout_seconds=timeout_seconds)
        # A second terminate repeats the tree kill (on Windows another taskkill
        # of up to 5 s) for nothing once the root is observed gone.
        return self._settle_cleanup(
            owned,
            timeout_seconds=timeout_seconds,
            terminate=not self._root_exited(owned),
        )

    def release(self, owned: OwnedProcess) -> OwnedProcessCleanupVerdict:
        """Release an owned process whose root the caller already reaped.

        For callers that drive ``process.wait()`` themselves instead of
        :meth:`wait` (the monitor manager reads the pipes and reaps the root
        directly). Closes containment — the Job Object's KILL_ON_JOB_CLOSE /
        exited-group sweep still collects surviving descendants — and releases
        the capacity lease. Never signals the reaped root PID itself. On POSIX
        the exited-group sweep signals the root's process group only while the
        kernel still reports a member in it (a live member keeps the PGID from
        being reused); a still-running tree belongs in :meth:`cancel`.
        """
        return self._finalize(owned)

    def retry_cleanup(
        self,
        owned: OwnedProcess,
        *,
        timeout_seconds: float = DEFAULT_TERMINATION_GRACE_SECONDS,
    ) -> OwnedProcessCleanupVerdict:
        """Retry owner cleanup and release a quarantined slot only on proof."""

        return self._settle_cleanup(owned, timeout_seconds=timeout_seconds, terminate=True)

    @staticmethod
    def _root_exited(owned: OwnedProcess) -> bool:
        try:
            return owned.process.poll() is not None
        except Exception:  # noqa: BLE001 - unknown state means terminate again.
            return False

    def _settle_cleanup(
        self,
        owned: OwnedProcess,
        *,
        timeout_seconds: float,
        terminate: bool,
    ) -> OwnedProcessCleanupVerdict:
        if terminate:
            self.terminate(owned, timeout_seconds=timeout_seconds)
        self._close_pipes(owned)
        deadline = time.monotonic() + max(0.1, float(timeout_seconds))
        for io_thread in self._io_threads(owned):
            io_thread.join(timeout=max(0.0, deadline - time.monotonic()))
        return self._finalize(owned)

    def retry_quarantined_cleanup(
        self,
        *,
        timeout_seconds: float = DEFAULT_TERMINATION_GRACE_SECONDS,
    ) -> tuple[OwnedProcessCleanupVerdict, ...]:
        """Retry every cleanup attempt that previously lacked termination proof."""

        with self._condition:
            quarantined = [
                owned
                for owned in self._active.values()
                if (
                    (latest := owned._cleanup_observation.latest) is not None
                    and latest.cleanup == "uncertain"
                )
            ]
        return tuple(
            self.retry_cleanup(owned, timeout_seconds=timeout_seconds)
            for owned in quarantined
        )

    def shutdown(self) -> None:
        with self._condition:
            self._shutting_down = True
            active = list(self._active.values())
            self._condition.notify_all()
        for owned in active:
            self.cancel(owned)

    def _finalize(self, owned: OwnedProcess) -> OwnedProcessCleanupVerdict:
        with owned._finalize_lock:
            if owned._finalized:
                latest = owned._cleanup_observation.latest
                return latest or OwnedProcessCleanupVerdict(
                    cleanup="confirmed",
                    process_tree_terminated=True,
                    output_readers_terminated=True,
                )
            process_tree_terminated = self._close_containment(owned)
            output_readers_terminated = not any(
                io_thread.is_alive() for io_thread in self._io_threads(owned)
            )
            confirmed = process_tree_terminated and output_readers_terminated
            reason_parts = []
            if not process_tree_terminated:
                reason_parts.append("process_tree_termination_unconfirmed")
            if not output_readers_terminated:
                reason_parts.append("output_reader_termination_unconfirmed")
            if confirmed and owned.containment == LINEAGE_CONTAINMENT:
                reason_parts.append(SAMPLED_LINEAGE_REASON)
            verdict = OwnedProcessCleanupVerdict(
                cleanup="confirmed" if confirmed else "uncertain",
                process_tree_terminated=process_tree_terminated,
                output_readers_terminated=output_readers_terminated,
                reason=";".join(reason_parts) or None,
            )
            if confirmed:
                owned._finalized = True
        if confirmed:
            with self._condition:
                self._active.pop(id(owned), None)
            owned._lease.release()
        from sidecar.runtime import owned_process_tracking

        owned_process_tracking.settle(owned._ledger_ticket, confirmed=confirmed)
        owned._cleanup_observation.publish(verdict)
        return verdict

    def _close_containment(self, owned: OwnedProcess) -> bool:
        process = owned.process
        if os.name == "nt" and owned.job_object is not None:
            job = owned.job_object
            try:
                assigned = tuple(job.assigned_process_ids())
                if assigned:
                    terminate_tree = getattr(job, "terminate_tree", None)
                    if callable(terminate_tree):
                        terminate_tree()
                    deadline = time.monotonic() + DEFAULT_TERMINATION_GRACE_SECONDS
                    while assigned and time.monotonic() < deadline:
                        time.sleep(0.01)
                        assigned = tuple(job.assigned_process_ids())
                if assigned:
                    return False
                job.close()
                owned.job_object = None
            except Exception:  # noqa: BLE001 - missing proof quarantines capacity.
                logger.warning("owned Windows process-tree proof unavailable", exc_info=True)
                return False
        elif os.name != "nt" and owned.process_group_id is not None:
            process_group_id = owned.process_group_id
            self._terminate_exited_process_group(process_group_id)
            deadline = time.monotonic() + DEFAULT_TERMINATION_GRACE_SECONDS
            while (
                self._posix_process_group_is_alive(process_group_id)
                and time.monotonic() < deadline
            ):
                time.sleep(0.01)
            if self._posix_process_group_is_alive(process_group_id):
                return False
            # A process group is observable, not a descendant-containment
            # boundary: a child can call setsid() and outlive the group. The
            # proof is the byte the supervisor writes only after it has seen
            # no descendant alive; its exit status alone proves nothing.
            return process.poll() is not None and supervisor_proved_cleanup(owned)
        return process.poll() is not None

    @staticmethod
    def _posix_process_group_is_alive(process_group_id: int) -> bool:
        if not hasattr(os, "killpg"):
            return True
        try:
            os.killpg(process_group_id, 0)
            return True
        except ProcessLookupError:
            return False
        except (OSError, ValueError):
            return True

    @staticmethod
    def _terminate_posix_group(
        process_group_id: int,
        process: subprocess.Popen[bytes],
        *,
        timeout_seconds: float,
    ) -> None:
        if not hasattr(os, "killpg"):
            return
        try:
            os.killpg(process_group_id, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            # The supervisor gives the tree the same grace and then sweeps it;
            # killing it early would discard the cleanup proof.
            process.wait(
                timeout=max(0.1, timeout_seconds) + SUPERVISOR_TEARDOWN_MARGIN_SECONDS
            )
            return
        except subprocess.TimeoutExpired:
            pass
        sigkill = getattr(signal, "SIGKILL", None)
        if sigkill is not None:
            try:
                os.killpg(process_group_id, sigkill)
            except ProcessLookupError:
                return

    @staticmethod
    def _terminate_exited_process_group(process_group_id: int) -> None:
        """Sweep survivors of an exited root, only while its group is populated.

        A live member keeps the PGID reserved, so the signal reaches the
        root's own leftovers. An empty group means the PGID may be reused, and
        EPERM means it already belongs to another user: signal neither.
        """
        if not hasattr(os, "killpg"):
            return
        try:
            os.killpg(process_group_id, 0)
        except (OSError, ValueError):
            return
        try:
            os.killpg(process_group_id, signal.SIGTERM)
        except ProcessLookupError:
            return
        time.sleep(0.05)
        sigkill = getattr(signal, "SIGKILL", None)
        if sigkill is None:
            return
        try:
            os.killpg(process_group_id, sigkill)
        except ProcessLookupError:
            return

    @staticmethod
    def _io_threads(owned: OwnedProcess) -> tuple[threading.Thread, ...]:
        return owned._output_readers

    def _close_pipes(self, owned: OwnedProcess) -> None:
        process = owned.process
        pipes = (getattr(process, "stdin", None), process.stdout, process.stderr)
        close_process_pipes(pipes, self._io_threads(owned), close_pipe=self._close_pipe)

    @staticmethod
    def _close_pipe(pipe: IO[bytes]) -> None:
        try:
            pipe.close()
        except OSError:
            pass
