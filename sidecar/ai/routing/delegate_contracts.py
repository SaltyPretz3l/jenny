"""Validation and bounded result contracts for the model-facing ``delegate`` tool."""

from __future__ import annotations

import copy
import json
import re
from dataclasses import dataclass
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any, Callable, Iterable

from sidecar.ai.error_codes import (
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_SUBAGENT_DEPTH_LIMIT,
    CMP_TOOL_SUBAGENT_INVALID_GRANTS,
    CMP_TOOL_SUBAGENT_INVALID_PROMPT,
)
from sidecar.ai.routing.delegation_contract import (  # noqa: F401 - re-exported names
    MAX_DELEGATE_ANSWER_CHARS,
    MAX_DELEGATE_OUTPUT_CHARS,
    MAX_DELEGATE_TASKS,
    _positive_int,
    _truncate_with_ellipsis,
    delegate_answer_chars,
    output_char_limit,
    task_mode,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.sanitization import sanitize_tool_output

DELEGATE_TOOL_NAME = "delegate"
DELEGATE_EXECUTION_FAILURE_CODE = CMP_TOOL_EXECUTION_FAILED
MAX_DELEGATE_TASK_BYTES = 16_000
MAX_DELEGATE_TOTAL_BYTES = 32_000
MAX_DELEGATE_EVIDENCE_ITEMS = 3
MAX_DELEGATE_EVIDENCE_FIELD_CHARS = 300
MAX_DELEGATE_ERROR_CHARS = 300
MAX_DELEGATE_TOOL_ERRORS = 3
MAX_DELEGATE_LABEL_CHARS = 60
MAX_DELEGATE_PROMPT_CHARS = 2_000
MAX_DELEGATE_ROUTE_CHARS = 160
CANONICAL_DELEGATE_EXAMPLE = {"tasks": ["Inspect the repository and identify its test command"]}
CANONICAL_DELEGATE_EXAMPLE_JSON = json.dumps(
    CANONICAL_DELEGATE_EXAMPLE,
    ensure_ascii=False,
    separators=(",", ":"),
)

_TOP_LEVEL_ALIASES = frozenset({"tasks", "task", "prompt"})
_FAILED_STATUSES = frozenset({"failed", "cancelled"})
# A task handed to the background (row 257 1C) settles at once as a pending handle: a success.
BACKGROUND_STATUS = "background"
DELEGATE_SUCCESS_STATUSES = frozenset({"completed", "partial", BACKGROUND_STATUS})
DELEGATE_TASK_STATUSES = DELEGATE_SUCCESS_STATUSES | {"failed", "cancelled"}
_SUPPORTED_EVIDENCE_TOOLS = frozenset({"read_file", "grep_search", "git_status"})
_WHITESPACE_RE = re.compile(r"\s+")
_SENTENCE_END_RE = re.compile(r"[.?!] ")
# A head shorter than this is a list marker or abbreviation, not a sentence.
_MIN_LABEL_SENTENCE_CHARS = 12
_LABEL_ABBREVIATIONS = frozenset({"e.g.", "i.e.", "etc.", "vs.", "cf.", "dr.", "mr.", "ms.", "no."})
_SPACE_RUN_RE = re.compile(r"[ \t]+")
_BLANK_RUN_RE = re.compile(r"\n{3,}")
# Bidi/zero-width/C1 controls survive sanitization and only spoof UI labels.
_FORMAT_CONTROL_RE = re.compile(
    "[\u0080-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]"
)


@dataclass(frozen=True)
class DelegateTask:
    ordinal: int
    prompt: str | None = None
    error: dict[str, Any] | None = None
    model: str | None = None
    reasoning_effort: str | None = None
    mode: str = "read"  # row 184 W3: "write" runs the child in its own worktree (delegate_write.py)
    background: bool = False  # row 257 1C: the call returns at once; the result arrives later.
    resume: str | None = None  # row 257 Wave 3: continue this earlier helper session of the chat.
    specialist: str | None = None  # row 257 Wave 5: run as this approved specialist.
    fork: bool = False  # row 257 Wave 6: start with a copy of the chat.
    title: str | None = None  # a few words naming the task, already cleaned; replaces its label.


@dataclass(frozen=True)
class DelegateRequest:
    tasks: tuple[DelegateTask, ...]

    @property
    def valid_tasks(self) -> tuple[DelegateTask, ...]:
        return tuple(task for task in self.tasks if task.error is None and task.prompt is not None)


@dataclass(frozen=True)
class CompactDelegateSettlement:
    report: dict[str, Any]
    output: str
    status: str
    success: bool


def validate_delegate_arguments(
    arguments: object,
    *,
    parent_agent_depth: int = 0,
) -> DelegateRequest:
    """Normalize only documented aliases and isolate malformed array items."""

    if not isinstance(arguments, dict):
        raise _top_level_failure("arguments must be an object")
    if parent_agent_depth >= 1:
        raise ToolExecutionFailure(
            code=CMP_TOOL_SUBAGENT_DEPTH_LIMIT,
            message="delegate cannot run inside another subagent (depth limit = 1)",
            retryable=False,
        )

    unknown = [field for field in arguments if field not in _TOP_LEVEL_ALIASES]
    if unknown:
        raise _top_level_failure("unsupported fields are not allowed", grants=True)
    supplied = [field for field in ("tasks", "task", "prompt") if field in arguments]
    if len(supplied) != 1:
        detail = "exactly one of 'tasks', 'task', or 'prompt' is required"
        raise _top_level_failure(detail, grants=len(supplied) > 1)

    raw_value = arguments[supplied[0]]
    if supplied[0] in {"task", "prompt"}:
        if not isinstance(raw_value, str):
            raise _top_level_failure(f"'{supplied[0]}' must be a string")
        raw_tasks: list[object] = [raw_value]
    elif isinstance(raw_value, str):
        raw_tasks = [raw_value]
    elif isinstance(raw_value, list):
        raw_tasks = list(raw_value)
    else:
        raise _top_level_failure("'tasks' must be a string or an array")

    if not 1 <= len(raw_tasks) <= MAX_DELEGATE_TASKS:
        raise _top_level_failure(f"between 1 and {MAX_DELEGATE_TASKS} tasks are required")
    if _aggregate_candidate_bytes(raw_tasks) > MAX_DELEGATE_TOTAL_BYTES:
        raise _top_level_failure(
            f"tasks exceed the {MAX_DELEGATE_TOTAL_BYTES} byte aggregate limit"
        )
    return DelegateRequest(
        tasks=_reject_repeated_resumes(tuple(
            _normalize_task(raw_task, ordinal=ordinal)
            for ordinal, raw_task in enumerate(raw_tasks, start=1)
        ))
    )


def extract_tool_observed_evidence(decision: Any | None) -> list[dict[str, Any]]:
    """Build provenance only from successful outcomes of the three supported tools."""

    evidence: list[dict[str, Any]] = []
    for outcome in tuple(getattr(decision, "tool_results", ()) or ()):
        if len(evidence) >= MAX_DELEGATE_EVIDENCE_ITEMS:
            break
        source_tool = str(getattr(outcome, "tool_name", "") or "").strip()
        if source_tool not in _SUPPORTED_EVIDENCE_TOOLS or not bool(
            getattr(outcome, "success", False)
        ):
            continue
        if source_tool == "read_file":
            record = _read_file_evidence(outcome)
            if record:
                evidence.append(record)
        elif source_tool == "grep_search":
            for record in _grep_evidence(outcome):
                if len(evidence) >= MAX_DELEGATE_EVIDENCE_ITEMS:
                    break
                evidence.append(record)
        else:
            record = _git_status_evidence(outcome)
            if record:
                evidence.append(record)
    return evidence


def unresolved_tool_errors(decision: Any | None) -> list[dict[str, str]]:
    """Connected (MCP) tools whose last call in this helper failed: the parent can't see that call.

    A tool that worked again after a failure is left out; the helper got past it. So is a
    built-in tool's failure, which is routine (a file that isn't there).
    """
    from sidecar.ai.mcp.tool_namespace import is_namespaced_mcp_tool_name

    errors: dict[str, str] = {}
    for outcome in tuple(getattr(decision, "tool_results", ()) or ()):
        name = _safe_text(getattr(outcome, "tool_name", ""), max_chars=128)
        errors.pop(name, None)
        if is_namespaced_mcp_tool_name(name) and not getattr(outcome, "success", False):
            errors[name] = _safe_text(
                getattr(outcome, "output", ""), max_chars=MAX_DELEGATE_ERROR_CHARS
            )
    latest = list(errors.items())[-MAX_DELEGATE_TOOL_ERRORS:]
    return [{"tool": name, "error": text} for name, text in latest]


def strip_format_controls(value: str) -> str:
    return _FORMAT_CONTROL_RE.sub("", value)


def delegate_task_label(task: DelegateTask) -> str:
    """Short UI-only title: the task's own, else the first sentence of the first prompt line."""

    if task.title:
        return task.title
    fallback = f"Task {task.ordinal}"
    first_line = next(
        (line for line in str(task.prompt or "").splitlines() if line.strip()),
        "",
    )
    text = _plain_label(first_line)
    for sentence_end in _SENTENCE_END_RE.finditer(text):
        head = text[: sentence_end.end() - 1]
        last_word = head.rsplit(" ", 1)[-1].lower()
        if len(head) >= _MIN_LABEL_SENTENCE_CHARS and last_word not in _LABEL_ABBREVIATIONS:
            text = head
            break
    text = text.rstrip(":").rstrip()
    return _cut_label(text) if text else fallback


def _plain_label(value: str) -> str:
    """One redacted line without format controls, for a label."""

    plain = strip_format_controls(_safe_text(value, max_chars=200))
    return _WHITESPACE_RE.sub(" ", plain).strip()


def _cut_label(text: str) -> str:
    if len(text) <= MAX_DELEGATE_LABEL_CHARS:
        return text
    window = text[:MAX_DELEGATE_LABEL_CHARS]
    boundary = window.rfind(" ")
    cut = window[:boundary] if boundary > 0 else text[: MAX_DELEGATE_LABEL_CHARS - 1]
    return f"{cut.rstrip()}\u2026"


def delegate_task_prompt(task: DelegateTask) -> str:
    """Sanitized full task prompt for the drill-in (UI-only), line breaks kept."""

    plain = strip_format_controls(_safe_text(task.prompt, max_chars=MAX_DELEGATE_TASK_BYTES))
    lines = (_SPACE_RUN_RE.sub(" ", line).strip() for line in plain.split("\n"))
    text = _BLANK_RUN_RE.sub("\n\n", "\n".join(lines)).strip()
    return _truncate_with_ellipsis(text, MAX_DELEGATE_PROMPT_CHARS).rstrip()


def build_compact_delegate_settlement(
    *,
    execution: str,
    task_reports: Iterable[dict[str, Any]],
    answer_chars: int = MAX_DELEGATE_ANSWER_CHARS,
) -> CompactDelegateSettlement:
    """Build the only payload inserted into parent-model context; each report's
    ``parent_answer``, ``resume_session_id`` and ``tool_errors`` are taken out, so none reaches
    the monitor, IPC or a file."""

    results = [_compact_result(report, answer_chars) for report in task_reports]
    status = _aggregate_status(results)
    report: dict[str, Any] = {
        "status": status,
        "execution": (
            execution if execution in {"single", "sequential", "parallel"} else "sequential"
        ),
        "results": results,
    }
    background = sum(1 for item in results if item["status"] == BACKGROUND_STATUS)
    if background:
        report["background"] = background
    summary = _failure_summary(results)
    if summary:
        report["summary"] = summary
    bounded, output = _bound_compact_report(report, answer_chars)
    return CompactDelegateSettlement(
        report=bounded,
        output=output,
        status=status,
        success=any(item["status"] in DELEGATE_SUCCESS_STATUSES for item in results),
    )


def _normalize_task(raw_task: object, *, ordinal: int) -> DelegateTask:
    try:
        prompt = _task_prompt(raw_task, ordinal=ordinal)
        encoded_size = _task_utf8_size(prompt, ordinal=ordinal)
        if encoded_size > MAX_DELEGATE_TASK_BYTES:
            raise _item_failure(f"task {ordinal} exceeds the {MAX_DELEGATE_TASK_BYTES} byte limit")
        return DelegateTask(
            ordinal=ordinal, prompt=prompt,
            model=_task_route_field(raw_task, "model", ordinal=ordinal),
            reasoning_effort=_task_route_field(raw_task, "reasoning_effort", ordinal=ordinal),
            mode=task_mode(_task_route_field(raw_task, "mode", ordinal=ordinal), ordinal=ordinal),
            background=_task_flag(raw_task, "background", ordinal=ordinal),
            resume=_task_resume(raw_task, ordinal=ordinal),
            specialist=_task_specialist(raw_task, ordinal=ordinal),
            fork=_task_fork(raw_task, ordinal=ordinal),
            title=_task_title(raw_task),
        )
    except ToolExecutionFailure as error:
        return DelegateTask(ordinal=ordinal, error=_task_error(error))


def _task_error(error: ToolExecutionFailure) -> dict[str, Any]:
    return {
        "code": str(error.code or CMP_TOOL_SUBAGENT_INVALID_PROMPT),
        "message": _safe_text(error.message, max_chars=300),
        "retryable": bool(error.retryable),
    }


_TASK_OBJECT_KEYS = frozenset(
    {
        "task", "prompt", "model", "reasoning_effort", "mode", "background", "resume", "specialist",
        "fork", "title",
    }
)
# The wire client (sidecar.runtime.helper_batch_admission) checks the same shape again.
_HELPER_SESSION_ID_RE = re.compile(r"sess_child_[0-9a-f]{64}")


def is_resumable_helper_id(value: object) -> bool:
    """Whether ``value`` has the shape a task's ``resume`` takes."""
    return isinstance(value, str) and _HELPER_SESSION_ID_RE.fullmatch(value) is not None


def _task_resume(raw_task: object, *, ordinal: int) -> str | None:
    """A task's ``resume``: the session id of an earlier helper, read-only on its own route."""
    if not isinstance(raw_task, dict) or "resume" not in raw_task:
        return None
    value = raw_task["resume"]
    if not isinstance(value, str) or not is_resumable_helper_id(value):
        raise _item_failure(f"task {ordinal} 'resume' must be a helper session id")
    if "model" in raw_task or "reasoning_effort" in raw_task:
        raise _item_failure(f"task {ordinal} 'resume' keeps the helper's own model and effort")
    if raw_task.get("mode") == "write":
        raise _item_failure(f"task {ordinal} 'resume' continues a read-only helper")
    return value


def _task_specialist(raw_task: object, *, ordinal: int) -> str | None:
    """A task's ``specialist``: the bare name of an approved one. A resume keeps its own."""
    if not isinstance(raw_task, dict) or raw_task.get("specialist") in (None, ""):
        return None
    from sidecar.runtime.helper_specialist import is_specialist_pick  # loaded on use

    value = raw_task["specialist"]
    name = value.strip().lower() if isinstance(value, str) else ""
    if not is_specialist_pick(name):
        raise _item_failure(f"task {ordinal} 'specialist' must be the name of a listed specialist")
    if "resume" in raw_task:
        raise _item_failure(f"task {ordinal} 'resume' keeps the helper's own specialist")
    return name


SPECIALIST_UNAVAILABLE_MESSAGE = (
    "That specialist is not available here. It runs only on this chat's own provider: use a name "
    "from the Specialists list, name one of this provider's models if Settings sends helpers "
    "elsewhere, or leave 'specialist' out."
)
RESUME_UNAVAILABLE_MESSAGE = "Resuming a helper is not available in this chat."
FORK_UNAVAILABLE_MESSAGE = (
    "A copy of the chat is not available for this helper. It never goes to another provider: leave "
    "'fork' out and put what the helper needs in the prompt."
)


def fail_helper_only_tasks(
    request: DelegateRequest, only: Callable[[DelegateTask], bool] = lambda _task: True,
) -> DelegateRequest:
    """Fail every resume, specialist or fork task: none ever runs in-process; the others go on."""
    def failed(task: DelegateTask) -> DelegateTask:
        message = None if not only(task) else (
            RESUME_UNAVAILABLE_MESSAGE if task.resume is not None
            else FORK_UNAVAILABLE_MESSAGE if task.fork
            else SPECIALIST_UNAVAILABLE_MESSAGE if task.specialist is not None else None
        )
        if message is None:
            return task
        return DelegateTask(ordinal=task.ordinal, error=_task_error(ToolExecutionFailure(
            code=CMP_TOOL_EXECUTION_FAILED, message=message, retryable=False,
        )))

    return DelegateRequest(tasks=tuple(failed(task) for task in request.tasks))


def _reject_repeated_resumes(tasks: tuple[DelegateTask, ...]) -> tuple[DelegateTask, ...]:
    """Two tasks may not continue the same helper: the later one fails."""
    seen: set[str] = set()
    out: list[DelegateTask] = []
    for task in tasks:
        if task.resume is not None and task.resume in seen:
            error = _item_failure(f"task {task.ordinal} 'resume' repeats an earlier task's helper")
            out.append(DelegateTask(ordinal=task.ordinal, error=_task_error(error)))
            continue
        if task.resume is not None:
            seen.add(task.resume)
        out.append(task)
    return tuple(out)


def _task_fork(raw_task: object, *, ordinal: int) -> bool:
    """A task's ``fork``: start with a copy of the chat. A resumed helper has its own history."""
    value = _task_flag(raw_task, "fork", ordinal=ordinal)
    if value and isinstance(raw_task, dict) and "resume" in raw_task:
        raise _item_failure(f"task {ordinal} 'resume' keeps the helper's own history")
    return value


def _task_flag(raw_task: object, name: str, *, ordinal: int) -> bool:
    if not isinstance(raw_task, dict) or name not in raw_task:
        return False
    value = raw_task[name]
    if not isinstance(value, bool):
        raise _item_failure(f"task {ordinal} '{name}' must be true or false")
    return value


def _task_title(raw_task: object) -> str | None:
    """A task's optional ``title``. An unusable one is ignored: the task still runs."""
    value = raw_task.get("title") if isinstance(raw_task, dict) else None
    if not isinstance(value, str):
        return None
    text = _plain_label(value)
    return _cut_label(text) if text else None


def _task_prompt(raw_task: object, *, ordinal: int) -> str:
    value = raw_task
    if isinstance(raw_task, dict):
        keys = set(raw_task)
        prompt_keys = keys & {"task", "prompt"}
        if len(prompt_keys) != 1 or not keys <= _TASK_OBJECT_KEYS:
            raise _item_failure(
                f"task {ordinal} object must contain exactly one 'task' or 'prompt' field",
                grants=True,
            )
        value = raw_task[next(iter(prompt_keys))]
    if not isinstance(value, str) or not value.strip():
        raise _item_failure(f"task {ordinal} must be a non-empty string")
    return value.strip()


def _task_route_field(raw_task: object, field: str, *, ordinal: int) -> str | None:
    if not isinstance(raw_task, dict) or field not in raw_task:
        return None
    value = raw_task[field]
    if (
        not isinstance(value, str) or not value.strip() or len(value) > MAX_DELEGATE_ROUTE_CHARS
        or re.search(r"[\x00-\x1f\x7f]", value)
        or strip_format_controls(value) != value
    ):
        raise _item_failure(f"task {ordinal} '{field}' must be a bounded non-empty identifier")
    return value.strip()


def _aggregate_candidate_bytes(raw_tasks: Iterable[object]) -> int:
    total = 0
    for ordinal, raw_task in enumerate(raw_tasks, start=1):
        value = raw_task
        if isinstance(raw_task, dict):
            value = raw_task.get("prompt", raw_task.get("task"))
        if isinstance(value, str):
            try:
                total += _task_utf8_size(value, ordinal=ordinal)
            except ToolExecutionFailure:
                # Invalid Unicode belongs to this task; per-item normalizer rejects it.
                continue
    return total


def _task_utf8_size(value: str, *, ordinal: int) -> int:
    try:
        return len(value.encode("utf-8"))
    except UnicodeEncodeError as error:
        raise _item_failure(f"task {ordinal} contains invalid Unicode") from error


def _read_file_evidence(outcome: Any) -> dict[str, Any] | None:
    metadata = getattr(outcome, "metadata", None)
    metadata = metadata if isinstance(metadata, dict) else {}
    relative_path = _safe_relative_path(metadata.get("path"))
    if not relative_path:
        return None
    output = str(getattr(outcome, "output", "") or "")
    content_lines = output.splitlines()
    if output.startswith("path: "):
        try:
            separator = content_lines.index("")
        except ValueError:
            content_lines = []
        else:
            content_lines = content_lines[separator + 1 :]
    quote = next((line.strip() for line in content_lines if line.strip()), "")
    record: dict[str, Any] = {
        "source_tool": "read_file",
        "relative_path": relative_path,
        "quote": _safe_text(quote, max_chars=MAX_DELEGATE_EVIDENCE_FIELD_CHARS),
        "provenance": "tool_observed",
    }
    line_start = _positive_int(metadata.get("returned_line_start"))
    line_end = _positive_int(metadata.get("returned_line_end"))
    if line_start is None and content_lines:
        line_start = 1
        line_end = len(content_lines)
    if line_start is not None:
        record["line_start"] = line_start
        record["line_end"] = max(line_start, line_end or line_start)
    return _normalize_evidence_record(record)


def _grep_evidence(outcome: Any) -> list[dict[str, Any]]:
    # Lazy: read only after a helper ran grep_search, so it stays out of the startup graph.
    from sidecar.ai.routing.delegate_grep_evidence import grep_matches

    records: list[dict[str, Any]] = []
    for path, match in grep_matches(outcome):
        relative_path = _safe_relative_path(path)
        if not relative_path:
            continue
        line_number = int(match.group("line"))
        record = _normalize_evidence_record(
            {
                "source_tool": "grep_search",
                "relative_path": relative_path,
                "line_start": line_number,
                "line_end": line_number,
                "quote": match.group("quote").strip(),
                "provenance": "tool_observed",
            }
        )
        if record:
            records.append(record)
        if len(records) >= MAX_DELEGATE_EVIDENCE_ITEMS:
            break
    return records


def _git_status_evidence(outcome: Any) -> dict[str, Any] | None:
    lines = [line.strip() for line in str(getattr(outcome, "output", "") or "").splitlines()]
    branch_line = next((line for line in lines if line.startswith("## ")), "")
    if branch_line:
        value = branch_line[3:].split("...", 1)[0].strip()
        fact = "branch"
    elif lines and lines[0] == "(clean working tree)":
        value = "clean"
        fact = "working_tree"
    else:
        value = "dirty" if any(line for line in lines if line) else ""
        fact = "working_tree"
    if not value:
        return None
    return _normalize_evidence_record(
        {
            "source_tool": "git_status",
            "fact": fact,
            "value": value,
            "provenance": "tool_observed",
        }
    )


def _compact_result(report: dict[str, Any], answer_chars: int) -> dict[str, Any]:
    raw_status = str(report.get("status") or "failed").strip().lower()
    status = raw_status if raw_status in DELEGATE_TASK_STATUSES else "failed"
    # Prefer the child's full answer; summary is the monitor's 1_000-char card text.
    parent_copy = report.pop("parent_answer", None)
    resume_id = report.pop("resume_session_id", None)
    tool_errors = report.pop("tool_errors", None)
    source = _safe_text(
        parent_copy or report.get("answer") or report.get("summary"), max_chars=answer_chars * 2
    )
    answer = _truncate_with_ellipsis(source, answer_chars)
    evidence: list[dict[str, Any]] = []
    for raw_record in list(report.get("evidence") or ()):
        record = _normalize_evidence_record(raw_record)
        if record:
            evidence.append(record)
        if len(evidence) >= MAX_DELEGATE_EVIDENCE_ITEMS:
            break
    item: dict[str, Any] = {
        "ordinal": max(1, int(report.get("ordinal") or 1)),
        "status": status,
        "answer": answer,
        "evidence": evidence,
    }
    if len(source) > answer_chars or (not parent_copy and report.get("answer_truncated") is True):
        # Said, not silent: the parent must not read a cut answer as the whole one.
        item["answer_truncated"] = True
    if resume_id:
        item["resume"] = resume_id  # what a later task's `resume` takes
    error = _result_error(report, status)
    if error:
        item["error"] = error
    if tool_errors:
        item["tool_errors"] = tool_errors
    if isinstance(report.get("worktree"), dict):
        item["worktree"] = dict(report["worktree"])
    if status in _FAILED_STATUSES:
        item["answer"] = ""  # model reads `answer` as findings; failures go in `error`.
    if report.get("terminal_reason") == "owner_stopped" or report.get("guidance_received"):
        from sidecar.runtime.subagent_control_hooks import apply_compact_control_fields
        apply_compact_control_fields(item, report)
    return item


def _result_error(report: dict[str, Any], status: str) -> str:
    """Bounded error text for a failed or cancelled helper, or a partial one's reason."""
    if status == "completed":
        return ""
    raw = report.get("error")
    text = _safe_text(
        raw.get("message") if isinstance(raw, dict) else raw, max_chars=MAX_DELEGATE_ERROR_CHARS
    )
    if not text and status in _FAILED_STATUSES:
        # Never the report's summary: that can be answer text from before the failure.
        text = f"The helper {status} before it produced an answer."
    return text


def _failure_summary(results: list[dict[str, Any]]) -> str:
    from sidecar.runtime.subagent_control_hooks import failure_summary_with_owner_stops
    owner_summary = failure_summary_with_owner_stops(results)
    if owner_summary:
        return owner_summary
    failed = [item for item in results if item["status"] in _FAILED_STATUSES]
    if not failed:
        return ""
    total = len(results)
    background = sum(1 for item in results if item["status"] == BACKGROUND_STATUS)
    finished = total - len(failed) - background
    if finished or background:
        which = "its error" if len(failed) == 1 else "their errors"
        lead = f"{finished} of {total} investigations finished"
        if background:
            lead += f"; {background} running in the background"
        return f"{lead}; {len(failed)} failed (see {which})."
    first = _truncate_with_ellipsis(failed[0].get("error"), 200)
    if total == 1:
        return f"The investigation failed: {first}"
    return f"None of the {total} investigations finished; the first failed: {first}"


def _normalize_evidence_record(raw_record: object) -> dict[str, Any] | None:
    if not isinstance(raw_record, dict):
        return None
    source_tool = str(raw_record.get("source_tool") or "").strip()
    if source_tool not in _SUPPORTED_EVIDENCE_TOOLS:
        return None
    if str(raw_record.get("provenance") or "").strip() != "tool_observed":
        return None
    record: dict[str, Any] = {
        "source_tool": source_tool,
        "provenance": "tool_observed",
    }
    for field in ("relative_path", "quote", "fact", "value"):
        value = raw_record.get(field)
        if field == "relative_path":
            normalized = _safe_relative_path(value)
        else:
            normalized = _safe_text(value, max_chars=MAX_DELEGATE_EVIDENCE_FIELD_CHARS)
        if normalized:
            record[field] = normalized
    line_start = _positive_int(raw_record.get("line_start"))
    line_end = _positive_int(raw_record.get("line_end"))
    if line_start is not None:
        record["line_start"] = line_start
        record["line_end"] = max(line_start, line_end or line_start)
    if "relative_path" not in record and "fact" not in record:
        return None
    return record


def _aggregate_status(results: list[dict[str, Any]]) -> str:
    from sidecar.runtime.subagent_control_hooks import aggregate_status_with_owner_stops
    # A task running in the background neither succeeded nor failed: the batch is judged
    # on the tasks that settled in this call.
    settled = [result for result in results if result.get("status") != BACKGROUND_STATUS]
    if results and not settled:
        return "completed"
    owner_status = aggregate_status_with_owner_stops(settled)
    if owner_status:
        return owner_status
    statuses = [str(result.get("status") or "failed") for result in settled]
    if statuses and all(status == "completed" for status in statuses):
        return "completed"
    if any(status == "cancelled" for status in statuses):
        return "cancelled"
    if any(status in {"completed", "partial"} for status in statuses):
        return "partial"
    return "failed"


def _bound_compact_report(report: dict[str, Any], answer_chars: int) -> tuple[dict[str, Any], str]:
    max_output = output_char_limit(answer_chars)
    bounded = copy.deepcopy(report)
    output = _serialize(bounded)
    if len(output) <= max_output:
        return bounded, output
    for result in reversed(bounded["results"]):
        while result["evidence"]:
            result["evidence"].pop()
            output = _serialize(bounded)
            if len(output) <= max_output:
                return bounded, output
    step = max(100, answer_chars // 25)
    for limit in range(answer_chars - step, 0, -step):
        for result in reversed(bounded["results"]):
            if len(result["answer"]) > limit:
                result["answer"] = _truncate_with_ellipsis(result["answer"], limit)
                result["answer_truncated"] = True
            output = _serialize(bounded)
            if len(output) <= max_output:
                return bounded, output
    for result in bounded["results"]:
        result["answer"] = ""
    return bounded, _serialize(bounded)


def _safe_relative_path(value: object) -> str:
    if not isinstance(value, str) or len(value) > MAX_DELEGATE_EVIDENCE_FIELD_CHARS:
        return ""
    # Paths are identifiers: omit unsafe metadata rather than renaming it.
    if strip_format_controls(value) != value or sanitize_tool_output(
        value, max_chars=MAX_DELEGATE_EVIDENCE_FIELD_CHARS, tool_name=DELEGATE_TOOL_NAME
    ) != value:
        return ""
    text = value.replace("\\", "/")
    windows_path = PureWindowsPath(text)
    if (
        not text
        or PurePosixPath(text).is_absolute()
        or windows_path.is_absolute()
        or bool(windows_path.drive)
    ):
        return ""
    if ".." in PurePosixPath(text).parts:
        return ""
    while text.startswith("./"):
        text = text[2:]
    return text


def _safe_text(value: object, *, max_chars: int) -> str:
    return sanitize_tool_output(value, max_chars=max_chars, tool_name=DELEGATE_TOOL_NAME).strip()


def _serialize(report: dict[str, Any]) -> str:
    return json.dumps(report, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _item_failure(message: str, *, grants: bool = False) -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=(CMP_TOOL_SUBAGENT_INVALID_GRANTS if grants else CMP_TOOL_SUBAGENT_INVALID_PROMPT),
        message=f"{message}. Canonical form: {CANONICAL_DELEGATE_EXAMPLE_JSON}",
        retryable=False,
    )


def _top_level_failure(message: str, *, grants: bool = False) -> ToolExecutionFailure:
    return _item_failure(f"Invalid delegate arguments: {message}", grants=grants)


__all__ = [
    "BACKGROUND_STATUS",
    "CANONICAL_DELEGATE_EXAMPLE",
    "CANONICAL_DELEGATE_EXAMPLE_JSON",
    "DELEGATE_SUCCESS_STATUSES",
    "DELEGATE_TASK_STATUSES",
    "DELEGATE_TOOL_NAME",
    "CompactDelegateSettlement",
    "DelegateRequest",
    "DelegateTask",
    "build_compact_delegate_settlement",
    "delegate_task_label",
    "delegate_task_prompt",
    "extract_tool_observed_evidence",
    "fail_helper_only_tasks",
    "is_resumable_helper_id",
    "strip_format_controls",
    "validate_delegate_arguments",
]
