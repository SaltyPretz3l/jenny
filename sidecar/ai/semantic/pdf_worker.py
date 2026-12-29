"""The catalog's PDF parser process: one short-lived child per document.

PyMuPDF can spin for ever or crash natively on a crafted file, and the catalog
parses workspace PDFs with no user action. The child takes the bytes on stdin,
answers with one JSON object on stdout and exits. The parent bounds its time,
memory and answer, so a bad file costs only that document.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import threading
from contextlib import suppress

from sidecar.ai.semantic.extract import (
    MAX_CONTAINER_FILE_BYTES,
    STATUS_FAILED,
    STATUS_OK,
    STATUS_SKIPPED,
    ExtractResult,
    _failed,
    _parse_pdf,
)

# Includes child start-up, and stays under Electron's 30 s default request
# timeout so ``catalog.index_step`` still answers for a hung document.
PDF_CHILD_TIMEOUT_SECONDS = 25.0
PDF_CHILD_MEMORY_LIMIT_MB = 1024
MAX_PDF_ANSWER_BYTES = 32 * 1024 * 1024
_PDF_WORKER_FLAG = "--pdf-extract-worker"
_CREATE_SUSPENDED = 0x00000004


def _pdf_worker_command() -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, _PDF_WORKER_FLAG]
    return [sys.executable, "-m", "sidecar", _PDF_WORKER_FLAG]


def extract_pdf_isolated(raw: bytes) -> ExtractResult:
    """Parse ``raw`` in a child; never parses in this process, even if no child starts."""
    sha256 = hashlib.sha256(raw).hexdigest()
    try:
        answer = _run_child(raw)
    except subprocess.TimeoutExpired:
        return _failed("pdf_timeout", sha256)
    except OSError:  # this PC could not start the child: not the file's fault, so a scan retries it
        return _failed("pdf_worker_unavailable", sha256)
    if answer is None:
        return _failed("pdf_unreadable", sha256)
    return _decode_answer(answer, sha256)


def _run_child(raw: bytes) -> bytes | None:
    """The child's answer, or None if it failed; raises TimeoutExpired or OSError."""
    from sidecar.ai.tools.builtins.python_runtime.job_object import JobObject

    flags = 0
    if sys.platform == "win32":
        # Suspended until it is in the job, so nothing it starts can escape the limits.
        flags = subprocess.CREATE_NO_WINDOW | _CREATE_SUSPENDED
    command = _pdf_worker_command()
    expired = threading.Event()
    with JobObject(memory_limit_mb=PDF_CHILD_MEMORY_LIMIT_MB) as job:
        # stderr is inherited: parser diagnostics reach the sidecar's stderr.
        process = subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, creationflags=flags
        )

        def kill() -> None:
            job.close()  # Windows: ends the whole tree
            with suppress(OSError):
                process.kill()

        def expire() -> None:
            expired.set()
            kill()  # breaks the pipes, which unblocks the write or read below

        timer = threading.Timer(PDF_CHILD_TIMEOUT_SECONDS, expire)
        timer.daemon = True
        stdin, stdout = process.stdin, process.stdout
        assert stdin is not None and stdout is not None  # both are PIPE
        try:
            job.assign(process)
            job.resume(process)
            timer.start()
            with suppress(OSError):  # a child that died early shows in its exit code
                stdin.write(raw)
            with suppress(OSError):
                stdin.close()
            answer = stdout.read(MAX_PDF_ANSWER_BYTES + 1)
            complete = len(answer) <= MAX_PDF_ANSWER_BYTES and process.wait() == 0
        finally:
            timer.cancel()
            if timer.ident is not None:
                timer.join()
            kill()
            process.wait()
            stdout.close()
    # The timer can fire just after the child ended well; a cut answer never parses (JB-615).
    if expired.is_set() and not (complete and _is_whole(answer)):
        raise subprocess.TimeoutExpired(command, PDF_CHILD_TIMEOUT_SECONDS)
    return answer if complete else None


def _is_whole(answer: bytes) -> bool:
    try:
        json.loads(answer)
    except (ValueError, RecursionError):
        return False
    return True


def _decode_answer(payload: bytes, sha256: str) -> ExtractResult:
    """The child parsed untrusted bytes, so its answer is checked before use."""
    try:
        answer = json.loads(payload)
        status, reason, extraction = answer["status"], answer["reason"], answer["extraction"]
        sections = [(locator, text) for locator, text in answer["sections"]]
        valid = (
            status in (STATUS_OK, STATUS_SKIPPED, STATUS_FAILED)
            and isinstance(reason, str | None)
            and isinstance(extraction, dict | None)
            and all(isinstance(part, str) for section in sections for part in section)
        )
    except (ValueError, KeyError, TypeError, RecursionError):
        valid = False
    if not valid:
        return _failed("pdf_unreadable", sha256)
    return ExtractResult(status, reason, sections, sha256, extraction)


def _limit_own_resources() -> None:
    """POSIX only: on Windows the parent's job object bounds the child."""
    if sys.platform == "win32":
        return
    import resource
    import signal

    limit = PDF_CHILD_MEMORY_LIMIT_MB * 1024 * 1024
    with suppress(OSError, ValueError):
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    # If the sidecar dies mid-parse, an orphaned child must still end.
    signal.alarm(int(PDF_CHILD_TIMEOUT_SECONDS) + 5)


def pdf_extract_worker_main() -> int:
    """Child entry: PDF bytes on stdin, one JSON answer on stdout, then exit."""
    # Only the answer may reach the pipe: Python and native writes to fd 1 go to stderr.
    answer_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    _limit_own_resources()
    from sidecar.runtime.media_site import activate_optional_sites

    activate_optional_sites()  # the optional PDF add-on, found as the sidecar finds it
    raw = sys.stdin.buffer.read(MAX_CONTAINER_FILE_BYTES + 1)
    if len(raw) > MAX_CONTAINER_FILE_BYTES:
        return 2
    result = _parse_pdf(raw)
    payload = {
        "status": result.status,
        "reason": result.reason,
        "sections": result.sections,
        "extraction": result.extraction,
    }
    with os.fdopen(answer_fd, "wb") as answer:
        answer.write(json.dumps(payload).encode("ascii"))  # ASCII escapes keep lone surrogates
    return 0
