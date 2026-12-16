"""Save the full text of a tool result the router cut, so the model can read the rest.

``run_command`` and ``python_execute`` already spill their own output; every other
tool was only cut and the omitted middle was gone. This writes the full output,
as the router already sanitized it, to
``.jenny/tool-results/<tool-slug>[-s<chat tag>]-<16 hex>.txt`` through the guarded
store (swept by the workspace tool-result cleanup) and returns the path;
``tool_execution_results`` turns it into the note shown outside the untrusted
wrapper, and imports this module only when a result was cut.

Best effort: no bound root, a hosted host, an error or refusal, a result that
already names a ``full_output_path``, or any store failure leaves the result
exactly as it would have been without a spill. Nothing here raises.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

from sidecar.ai.tools.hosted_file_io import hosted_file_io_enabled
from sidecar.ai.tools.result_envelope import envelope_refused_reason
from sidecar.ai.tools.tool_result_files import spill_text
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore

_MAX_SLUG_CHARS = 40
# These spill on their own (or, for read_file, re-spilling a re-read spill would never end
# and the source file is already on disk); a result naming full_output_path is covered too.
_SELF_SPILLING_TOOLS = frozenset({"run_command", "python_execute", "read_file"})
_SLUG_RE = re.compile(r"[^a-z0-9_-]+")

logger = logging.getLogger(__name__)


def save_cut_result(
    root: Any,
    result: Any,
    tool_name: str,
    sanitized_output: str,
    *,
    session_id: str | None = None,
) -> str | None:
    """Save a cut result's full sanitized text; its workspace-relative path, or None.

    ``sanitized_output`` is the whole result after the router's redaction, so the
    file never holds text the model could not have seen redacted. With a
    ``session_id`` the file is named for that chat, so deleting the chat removes it.
    Never raises.
    """
    try:
        return _spill_cut_result(root, result, tool_name, sanitized_output, session_id)
    except Exception:  # noqa: BLE001 - best effort: the spill never raises into the tool loop
        logger.warning("tool result spill failed; result left as cut", exc_info=True)
        return None


def _already_spilled(result: Any) -> bool:
    metadata = getattr(result, "metadata", None)
    if isinstance(metadata, dict) and "full_output_path" in metadata:
        return True
    text = getattr(result, "output", None)
    if not isinstance(text, str) or "full_output_path" not in text:
        return False
    try:
        parsed = json.loads(text)
    except (ValueError, RecursionError):
        return False
    return isinstance(parsed, dict) and "full_output_path" in parsed


def _tool_slug(tool_name: str) -> str:
    slug = _SLUG_RE.sub("-", str(tool_name or "").lower()).strip("-")[:_MAX_SLUG_CHARS].strip("-")
    return slug or "tool"


def _spill_cut_result(
    root: Any, result: Any, tool_name: str, sanitized_output: str, session_id: str | None
) -> str | None:
    if (
        not getattr(result, "success", False)
        or tool_name in _SELF_SPILLING_TOOLS
        or hosted_file_io_enabled()
        or envelope_refused_reason(getattr(result, "metadata", None) or {})
        or _already_spilled(result)
    ):
        return None
    return spill_text(
        GuardedWorkspaceStore(root), sanitized_output,
        prefix=_tool_slug(tool_name), what="result", session_id=session_id,
    )
