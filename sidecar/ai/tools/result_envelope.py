"""Shared model-facing renderer for structured tool-result envelopes."""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation

from sidecar.ai.tools.failure_taxonomy import FAILURE_CLASSES, RETRY_DISPOSITIONS
from sidecar.ai.tools.sanitization import sanitize_tool_output_no_truncate

_OPEN_TAG = "<untrusted_tool_output>"
_CLOSE_TAG = "</untrusted_tool_output>"
_DETAIL_LIMIT = 240
_WHITESPACE_RE = re.compile(r"\s+")
# Leading whitespace still renders as a Markdown heading in most viewers, so
# an indented forged header is as dangerous as a column-zero one.
_TOOL_RESULT_HEADER_RE = re.compile(r"(?m)^[ \t]*## Tool Result")
_EFFECTS_VOCABULARY = frozenset({"none", "committed", "partial", "unknown"})
# Closed: anything else renders no approval line.
_APPROVAL_LINES = {"approved": "the user approved this call's card"}
_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
# routing's TYPED_MUTATION_TOOLS. On these, "effects: committed" read as a git
# commit: a 9B model twice told the owner a test was committed when it was
# only written (dogfood TR-019). The model reads "saved"; the stored effects
# field and its vocabulary keep "committed".
_FILE_WRITE_TOOLS = frozenset({"write_file", "edit_file", "delete_file", "move_file"})
# Every other tool reads "completed": on run_command the ledger word "committed"
# read as a git commit even for `git status`. File changes and a moved HEAD are
# their own observed lines (_observed_change_lines), never implied.
_HEAD_RE = re.compile(r"[0-9a-f]{7,64}")

_FIX_TEMPLATES: dict[str, str] = {
    "bad_arguments": "Correct the tool arguments to match the schema, then retry.",
    "precondition_unmet": "Satisfy the stated precondition, then retry the tool.",
    "not_found": (
        "The named entity does not exist. List or search first (list_dir, glob_files, "
        "grep_search), then retry with a name from the results."
    ),
    "conflict": "Refresh the current state, resolve the conflict, then retry.",
    "denied": (
        "Do not retry; choose an allowed operation or ask the user to change the relevant "
        "permission."
    ),
    "cancelled": (
        "Confirm the operation is still wanted, then retry only after cancellation clears."
    ),
    "unavailable": "Use an available tool or restore the required runtime before trying again.",
    "limit_exceeded": "Reduce the request size or scope to fit the stated limit, then retry.",
    "transient": "Retry the same arguments after a brief delay.",
    "internal_error": (
        "The message below says what went wrong. Change what it names and call again, or "
        "use another tool; do not repeat the same call unchanged."
    ),
}


_FIELD_LIMIT = 240


def _optional_text(value: object, *, tool_name: str | None = None) -> str | None:
    """Single-line, bounded field value.

    Field values arrive from handler metadata and persisted history; an
    embedded newline would let them forge envelope lines, so whitespace runs
    collapse to single spaces before the bound is applied.
    """
    if value is None:
        return None
    text = sanitize_tool_output_no_truncate(str(value), tool_name=tool_name)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    return text[:_FIELD_LIMIT] if text else None


def _observed_change_lines(
    workspace_changed: object, git_head_moved_to: object
) -> list[str]:
    """Closed lines for what the shell probe saw; any other value renders nothing."""
    lines: list[str] = []
    if type(workspace_changed) is bool:
        seen = (
            "observed while the call ran (another process may have made them)"
            if workspace_changed
            else "none observed"
        )
        lines.append(f"workspace_changes: {seen}")
    if isinstance(git_head_moved_to, str) and _HEAD_RE.fullmatch(git_head_moved_to):
        lines.append(
            f"git_head: moved to {git_head_moved_to} while the call ran "
            "(verify with git log before calling it this call's commit)"
        )
    return lines


def _coerce_elapsed_ms(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return None
    try:
        parsed = Decimal(str(value).strip())
    except (InvalidOperation, ValueError):
        return None
    if not parsed.is_finite() or parsed < 0:
        return None
    return int(parsed)


def _header_identifier(value: object, *, fallback: str) -> str:
    """Bound and single-line an identifier before header interpolation.

    Provider-supplied call ids keep internal newlines, and persisted history
    supplies tool names unflattened — either could otherwise forge an early
    close tag or a second trusted-looking header ABOVE the genuine wrapper.
    """
    text = _WHITESPACE_RE.sub(" ", str(value or "")).strip()
    text = text.replace("## Tool Result", "[escaped]")
    text = text.replace(_OPEN_TAG, "[escaped]").replace(_CLOSE_TAG, "[escaped]")
    return text[:100] or fallback


# Every terminator a downstream renderer or tokenizer might treat as a line
# break. `(?m)^` anchors only after \n, so a lone \r (or \v, \f, NEL, LS, PS)
# would otherwise smuggle a forged header past neutralization — the history
# lane re-wraps PERSISTED text that never went through the output sanitizer's
# newline normalization.
_LINE_TERMINATOR_RE = re.compile('\r\n|[\r\x0b\x0c\x85\u2028\u2029]')


def _neutralize_body(text: str) -> str:
    text = _LINE_TERMINATOR_RE.sub("\n", text)
    neutralized = _TOOL_RESULT_HEADER_RE.sub("## [escaped] Tool Result", text)
    neutralized = neutralized.replace(_OPEN_TAG, "<untrusted_tool_output[escaped]>")
    return neutralized.replace(_CLOSE_TAG, "</untrusted_tool_output[escaped]>")


def _sanitize_detail(value: object, *, tool_name: str | None = None) -> str | None:
    flattened = _WHITESPACE_RE.sub(" ", str(value or "")).strip()
    if not flattened:
        return None
    sanitized = sanitize_tool_output_no_truncate(flattened, tool_name=tool_name)
    sanitized = sanitized.replace("## Tool Result", "## [escaped] Tool Result")
    sanitized = sanitized.replace(_OPEN_TAG, "<untrusted_tool_output[escaped]>")
    sanitized = sanitized.replace(_CLOSE_TAG, "</untrusted_tool_output[escaped]>")
    return sanitized[:_DETAIL_LIMIT]


def envelope_approval(metadata: object) -> str | None:
    """``"approved"`` when the outcome's metadata says the user approved its card."""
    if not isinstance(metadata, dict):
        return None
    value = metadata.get("approval")
    return value if isinstance(value, str) and value in _APPROVAL_LINES else None


def envelope_refused_reason(metadata: object) -> str | None:
    """The reason of an app tool's refusal (``status: refused``), else None."""
    if not isinstance(metadata, dict) or metadata.get("status") != "refused":
        return None
    reason = metadata.get("reason")
    return reason.strip() if isinstance(reason, str) and reason.strip() else "refused"


def render_tool_result_envelope(  # noqa: C901, PLR0912, PLR0913  # envelope
    *,
    tool_id: str,
    call_id: str,
    ok: bool,
    output_text: object,
    effects: str | None = None,
    elapsed_ms: int | str | None = None,
    failure_class: str | None = None,
    error_code: str | None = None,
    failed_phase: str | None = None,
    trace: str | None = None,
    detail: str | None = None,
    remediation: str | None = None,
    note: str | None = None,
    approval: str | None = None,
    refused_reason: str | None = None,
    ran_on: str | None = None,
    workspace_changed: bool | None = None,
    git_head_moved_to: str | None = None,
) -> str:
    """Render the closed W1 envelope without mutating the raw tool output.

    ``approval="approved"`` adds a line saying the user approved the call's card:
    the model never sees the card, and without the line it guessed there was none.
    ``refused_reason`` marks a call that ran but answered with a refusal (the app
    tools' ``{"ok": false, "reason": ...}``): ``outcome: refused`` instead of ``ok``.
    ``workspace_changed`` and ``git_head_moved_to`` are the git-status probe's
    facts for a shell call; absent when the probe did not run.
    """
    header_tool = _header_identifier(tool_id, fallback="tool")
    header_call = _header_identifier(call_id, fallback="call")
    refused = (
        _optional_text(refused_reason, tool_name=tool_id) if ok and refused_reason else None
    )
    lines = [
        f"## Tool Result — {header_tool} [{header_call}]",
        f"outcome: {'refused' if refused else ('ok' if ok else 'error')}",
    ]
    if refused:
        lines.append(f"reason: {refused}")
    if approval in _APPROVAL_LINES:
        lines.append(f"approval: {_APPROVAL_LINES[approval]}")
    if isinstance(ran_on, str) and _DATE_RE.fullmatch(ran_on):
        # History rows only: the local date the call ran, so an old result is not read as now.
        lines.append(f"date: {ran_on}")
    elapsed = _coerce_elapsed_ms(elapsed_ms)
    if effects is not None and effects not in _EFFECTS_VOCABULARY:
        effects = None  # closed vocabulary: an invalid claim renders as absent, never as fact
    if effects == "committed":
        effects = "saved" if str(tool_id or "").strip() in _FILE_WRITE_TOOLS else "completed"
    if refused:
        effects = "none"  # a refusal did nothing; "unknown" sent a model checking whether it ran

    if ok:
        if (effects_text := _optional_text(effects, tool_name=tool_id)) is not None:
            lines.append(f"effects: {effects_text}")
        if not str(tool_id or "").strip().startswith("mcp__"):
            # An external server's metadata never claims the app observed anything.
            lines.extend(_observed_change_lines(workspace_changed, git_head_moved_to))
        if elapsed is not None:
            lines.append(f"elapsed_ms: {elapsed}")
    else:
        valid_failure_class = (
            failure_class if failure_class in FAILURE_CLASSES else None
        )
        if valid_failure_class is not None:
            lines.append(f"error_class: {valid_failure_class}")
        if (error_code_text := _optional_text(error_code, tool_name=tool_id)) is not None:
            lines.append(f"error_code: {error_code_text}")
        if (effects_text := _optional_text(effects, tool_name=tool_id)) is not None:
            lines.append(f"effects: {effects_text}")
        if (failed_phase_text := _optional_text(failed_phase, tool_name=tool_id)) is not None:
            lines.append(f"failed_phase: {failed_phase_text}")
        if elapsed is not None:
            lines.append(f"elapsed_ms: {elapsed}")
        if valid_failure_class is not None:
            lines.append(f"retry: {RETRY_DISPOSITIONS[valid_failure_class]}")
            fix = (
                _optional_text(remediation, tool_name=tool_id)
                or _FIX_TEMPLATES[valid_failure_class]
            )
            lines.append(f"fix: {fix}")
        if (trace_text := _optional_text(trace, tool_name=tool_id)) is not None:
            lines.append(f"trace: {trace_text}")
        if (detail_text := _sanitize_detail(detail, tool_name=tool_id)) is not None:
            lines.append(f"detail: {detail_text}")

    if (note_text := _optional_text(note, tool_name=tool_id)) is not None:
        lines.append(f"note: {note_text}")
    body = _neutralize_body(str(output_text or ""))
    lines.extend((_OPEN_TAG, body, _CLOSE_TAG))
    return "\n".join(lines)
