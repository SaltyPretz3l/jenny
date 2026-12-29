"""Shared leaf for the workspace context builder: dataclasses, constants, and module helpers."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from importlib import import_module
from pathlib import Path
from typing import Any, Iterable, cast

# Explicit re-exports: builder.py and builder_render.py import these headings from here.
from sidecar.ai.context.runtime_message_markers import (
    CONTEXT_PRESSURE_ADVISORY_HEADING as CONTEXT_PRESSURE_ADVISORY_HEADING,
)
from sidecar.ai.context.runtime_message_markers import (
    MEMORY_RECALL_HEADING as MEMORY_RECALL_HEADING,
)
from sidecar.ai.context.runtime_message_markers import (
    RUNTIME_SYSTEM_MESSAGE_HEADINGS as RUNTIME_SYSTEM_MESSAGE_HEADINGS,
)
from sidecar.ai.error_codes import CMP_CTX_SKILL_INVALID
from sidecar.ai.tools import argument_coercion as _argument_coercion
from sidecar.ai.tools import contracts as _tool_contracts
from sidecar.ai.tools import schema_examples as _schema_examples
from sidecar.ai.tools import tool_families as _tool_families

parse_bool = _argument_coercion.parse_bool
ToolExecutionFailure = _tool_contracts.ToolExecutionFailure
format_tool_arguments_example = _schema_examples.format_tool_arguments_example
format_tool_call_example = _schema_examples.format_tool_call_example
requested_tool_families = _tool_families.requested_tool_families
status_matches_tool_family = _tool_families.status_matches_tool_family

# "No request root supplied": fall back to the constructor root. Distinct from
# ``None``, which a captured request authority uses for "explicitly unbound".
_UNSET_ROOT: Any = object()

KNOWLEDGE_SCOPE_GUIDANCE = (
    "## Knowledge Scope\n"
    "For a file or subfolder search, use path including its registered folder "
    "prefix and omit root. Use root alone only for a whole registered folder. "
    "After a scope error with effects none, make one corrected call; do not only "
    "describe the correction. Expand the same "
    "source with knowledge_view and its expected_source_hash when provided."
)

BACKGROUND_WORK_GUIDANCE = (
    "- Long-running commands (test suites, builds, installs, servers): start them "
    "with run_command run_in_background=true and keep working on steps that do not "
    "depend on them. You are told when a job finishes, so do not poll it or sleep; "
    "block with check_background_job wait_ms only when nothing else can proceed "
    "without its result. The person may send a message while you work: it arrives as a "
    "user message between your steps, so take it into account before continuing."
)
# Row 102 follow-up: a model that wraps `git log` in a Python script gets an approval
# card for work a single read-only command runs without one.
READ_ONLY_INSPECTION_GUIDANCE = (
    "- For read-only inspection (git log, git diff, listing or searching files) use a "
    "typed read tool or one run_command; do not wrap it in a Python or temp script, "
    "which always needs the user's approval."
)


# Row 108 / 234: targeted search discipline paired with parallel read batching.
CODE_SEARCH_GUIDANCE = (
    "- Searching files: start with targeted grep_search calls (exact symbol or string, "
    "narrowed with path or include_glob, definitions=true for definitions); do not repeat "
    "a search or re-check an already-returned hit file by file; use read_file offset and "
    "limit on long files; stop after two distinct empty searches and report absence."
)

_BATCHABLE_READ_TOOLS = frozenset(
    {"read_file", "grep_search", "glob_files", "list_dir", "git_log", "git_show", "git_status"}
)
READ_BATCHING_GUIDANCE = (
    "- Batch independent read-only tool calls: when inspecting multiple files "
    "or running independent searches or reads, issue 3-6 read_file, grep_search, "
    "glob_files, list_dir, or git_log calls in the same reply instead of "
    "reading one file per turn."
)


def code_search_guidance(available: Iterable[RuntimeToolStatus]) -> str:
    """The Tool Use Discipline line for grep_search, when it is available."""
    if any(status.name == "grep_search" for status in available):
        return "\n" + CODE_SEARCH_GUIDANCE
    return ""


_MIN_BATCHABLE_READ_TOOLS = 2


def read_batching_guidance(available: Iterable[RuntimeToolStatus]) -> str:
    """Encourage batching independent read-only tool calls when multiple read tools exist."""
    read_tools = {status.name for status in available if status.name in _BATCHABLE_READ_TOOLS}
    if len(read_tools) >= _MIN_BATCHABLE_READ_TOOLS:
        return "\n" + READ_BATCHING_GUIDANCE
    return ""


def shell_work_guidance(available: Iterable[RuntimeToolStatus]) -> str:
    """The Tool Use Discipline lines for run_command: read-only inspection, background jobs."""
    for status in available:
        if status.name == "run_command":
            properties = (status.input_schema or {}).get("properties") or {}
            background = "run_in_background" in properties
            return "\n" + READ_ONLY_INSPECTION_GUIDANCE + (
                "\n" + BACKGROUND_WORK_GUIDANCE if background else "")
    return ""


BOOTSTRAP_DIRNAME = "BOOTSTRAP"
BOOTSTRAP_FILES = ("IDENTITY.md", "SOUL.md", "USER.md")
WORKSPACE_INSTRUCTION_FILENAME = "agentj.md"
# Read only when a project has no agentj.md: the file other coding agents use,
# so a repository written for them works in Jenny as it is (2026-12-14 triage, D1).
WORKSPACE_INSTRUCTION_FALLBACK_FILENAME = "AGENTS.md"


def workspace_instruction_source(block: str) -> str:
    """The file a loaded instruction block came from (AGENTS.md is ``## Project Notes``, JB-032)."""
    fallback = f"## Project Notes ({WORKSPACE_INSTRUCTION_FALLBACK_FILENAME})"
    return (
        WORKSPACE_INSTRUCTION_FALLBACK_FILENAME
        if str(block).lstrip().startswith(fallback)
        else WORKSPACE_INSTRUCTION_FILENAME
    )
MAX_WORKSPACE_INSTRUCTION_BYTES = 8192
MAX_WORKSPACE_CONTEXT_PROMPT_BYTES = 96 * 1024
MAX_BOOTSTRAP_FILE_BYTES = 24 * 1024
MAX_BOOTSTRAP_PROMPT_BYTES = 48 * 1024
# A loaded skill must fit the canonical 16,000-character tool-result envelope
# with room for a bounded truncation marker and multibyte normalization.
MAX_SKILL_FILE_BYTES = 15 * 1024
MAX_SKILL_FRONTMATTER_BYTES = 16 * 1024
MAX_SKILL_FRONTMATTER_TOKENS = 256
MAX_SKILL_PROMPT_BYTES = 64 * 1024
MAX_SKILL_FILES = 128
MAX_SKILL_DISCOVERY_ENTRIES = 2_048
MAX_SKILL_DEPTH = 8
MAX_SKILL_DISCOVERY_SECONDS = 0.5
SKILL_CACHE_TTL_SECONDS = 1.0
LOGGER = logging.getLogger("sidecar.ai.context.builder")
TOOL_NAME_ALIASES = {
    "bash": "run_command",
    "glob": "glob_files",
    "grep": "grep_search",
}
_CURRENT_INFO_REQUEST_RE = re.compile(
    r"\b("
    r"weather|temperature|forecast|current conditions|humidity|rain|snow|"
    r"breaking news|latest news|headlines|live score|stock price|share price|"
    r"exchange rate|traffic|flight status"
    r")\b",
    re.IGNORECASE,
)
_CURRENT_INFO_TOPIC_RE = re.compile(
    r"\b("
    r"news|headline|headlines|score|scores|stock|stocks|share|shares|"
    r"price|prices|traffic|flight"
    r")\b",
    re.IGNORECASE,
)
_CURRENT_INFO_TEMPORAL_RE = re.compile(
    r"\b("
    r"current|currently|latest|recent|today|tonight|tomorrow|live|"
    r"breaking|right now|now"
    r")\b",
    re.IGNORECASE,
)
_SOURCE_ARCHITECTURE_REQUEST_RE = re.compile(
    r"\b("
    r"repo|repository|source|source[- ]?code|codebase|architecture|"
    r"module|modules|file|files|trace|streaming|reducer|pipeline|"
    r"implementation|call chain|data flow"
    r")\b",
    re.IGNORECASE,
)
_FILESYSTEM_TOOL_NAMES = frozenset({"read_file", "grep_search", "glob_files", "list_dir"})


def _sanitize_bootstrap_content(content: str, *, source_name: str) -> str:
    sanitization = cast(Any, import_module("sidecar.ai.personality.sanitization"))
    return str(sanitization.sanitize_bootstrap(content, source_name=source_name))


@dataclass(frozen=True)
class SkillEntry:
    scope: str
    name: str
    description: str
    command: str
    when_to_use: str
    allowed_tools: tuple[str, ...]
    always: bool
    body: str
    rel_path: str
    auto_index: bool = True


@dataclass(frozen=True)
class SkillScope:
    scope: str
    root: Path
    enabled: bool = True


@dataclass(frozen=True)
class WorkspaceStatus:
    root: str | None
    exists: bool
    skills_loaded: int
    bootstrap_loaded: int
    instruction_file_name: str | None = None
    instruction_file_present: bool = False


@dataclass(frozen=True)
class LearnedLesson:
    title: str
    lesson_text: str
    confidence: float
    lesson_kind: str


@dataclass(frozen=True)
class RecalledMemory:
    title: str
    lesson_text: str
    confidence: float
    lesson_kind: str
    source_excerpt: str = ""


@dataclass(frozen=True)
class RuntimeToolStatus:
    name: str
    display_name: str
    available: bool
    reason: str | None = None
    description: str = ""
    source_kind: str | None = None
    tool_family: str | None = None
    server_name: str | None = None
    input_schema: dict[str, Any] | None = None
    applicable: bool = True
    unmet_preconditions: tuple[str, ...] = ()
    connection_id: str | None = None
    side_effecting: bool = False
    # Withheld this turn (tool search, or retired mid-turn) though nothing blocks it;
    # loadable only while a usable ``tool_search`` is in the same contract.
    deferred: bool = False


NOT_LOADED_TOOLS_PREFIX = (
    "Not loaded this turn (call `tool_search` with `select:<name>` to load, then call it): "
)


def loadable_tool_names(tool_statuses: Iterable[RuntimeToolStatus] | None) -> tuple[str, ...]:
    """Sorted names of deferred tools the model can load with ``tool_search`` now.

    A deferred status alone does not prove the tool is loadable: hosted mode
    never offers ``tool_search``, and an unusable one carries the same reason
    string. Sorted so the prompt copy stays a pure function of the contract.
    """
    statuses = tuple(tool_statuses or ())
    if not any(status.name == "tool_search" and status.available is True for status in statuses):
        return ()
    return tuple(
        sorted({status.name for status in statuses if status.deferred is True and status.name})
    )


def render_not_loaded_tools_line(names: tuple[str, ...]) -> str:
    return NOT_LOADED_TOOLS_PREFIX + ", ".join(names) if names else ""


def _split_frontmatter(content: str) -> tuple[str, str]:
    if not content.startswith("---\n"):
        return "", content
    closing = content.find("\n---\n", 4)
    if closing == -1:
        return "", content
    frontmatter = content[4:closing]
    body = content[closing + 5 :]
    return frontmatter, body


def _normalize_tool_list(value: Any) -> tuple[str, ...]:
    if isinstance(value, list):
        return tuple(
            normalized for item in value if (normalized := normalize_tool_name(item)) is not None
        )
    if isinstance(value, str) and value.strip():
        normalized = normalize_tool_name(value)
        return (normalized,) if normalized is not None else ()
    return ()


def normalize_tool_name(value: Any) -> str | None:
    if not isinstance(value, (str, int, float)):
        return None
    token = str(value).strip()
    if not token:
        return None
    lowered = token.lower()
    return TOOL_NAME_ALIASES.get(lowered, token)


def looks_like_current_info_request(value: str) -> bool:
    text = str(value or "")
    if not text:
        return False
    if _CURRENT_INFO_REQUEST_RE.search(text):
        return True
    return bool(_CURRENT_INFO_TOPIC_RE.search(text) and _CURRENT_INFO_TEMPORAL_RE.search(text))


def looks_like_source_architecture_request(value: str) -> bool:
    text = str(value or "")
    if not text:
        return False
    return bool(_SOURCE_ARCHITECTURE_REQUEST_RE.search(text))


def _extract_frontmatter(  # noqa: C901, PLR0912
    frontmatter: str,
    *,
    skill_path: Path,
) -> tuple[str, str, str, str, tuple[str, ...], bool, bool]:
    name = "Unnamed Skill"
    description = ""
    command = skill_path.parent.name.strip().lower().replace("_", "-")
    if re.fullmatch(r"[a-z][a-z0-9-]{0,31}", command) is None:
        command = ""
    when_to_use = ""
    allowed_tools: tuple[str, ...] = ()
    always = False
    auto_index = True

    if not frontmatter.strip():
        return name, description, command, when_to_use, allowed_tools, always, auto_index

    # PyYAML costs ~90ms to import and this module is pulled into the
    # builtin-tools subprocess graph the sidecar blocks on during `initialize`.
    # Only skills with frontmatter need it, so it is resolved on first use.
    from yaml import YAMLError, safe_load, scan  # type: ignore[import-untyped]
    from yaml.tokens import AliasToken, AnchorToken  # type: ignore[import-untyped]

    try:
        if len(frontmatter.encode("utf-8", errors="replace")) > MAX_SKILL_FRONTMATTER_BYTES:
            raise ToolExecutionFailure(
                code=CMP_CTX_SKILL_INVALID,
                message=f"skill frontmatter exceeds byte budget in '{skill_path}'",
                retryable=False,
            )
        tokens = list(scan(frontmatter))
        if len(tokens) > MAX_SKILL_FRONTMATTER_TOKENS:
            raise ToolExecutionFailure(
                code=CMP_CTX_SKILL_INVALID,
                message=f"skill frontmatter exceeds structure budget in '{skill_path}'",
                retryable=False,
            )
        if any(isinstance(token, (AliasToken, AnchorToken)) for token in tokens):
            raise ToolExecutionFailure(
                code=CMP_CTX_SKILL_INVALID,
                message=f"skill frontmatter aliases are not allowed in '{skill_path}'",
                retryable=False,
            )
        payload = safe_load(frontmatter) or {}
    except YAMLError as error:
        raise ToolExecutionFailure(
            code=CMP_CTX_SKILL_INVALID,
            message=f"invalid YAML frontmatter in '{skill_path}': {error}",
            retryable=False,
        ) from error
    if not isinstance(payload, dict):
        raise ToolExecutionFailure(
            code=CMP_CTX_SKILL_INVALID,
            message=f"invalid YAML frontmatter in '{skill_path}': expected an object",
            retryable=False,
        )

    raw_name = payload.get("name")
    if isinstance(raw_name, str) and raw_name.strip():
        name = raw_name.strip()

    raw_description = payload.get("description")
    if isinstance(raw_description, str):
        description = raw_description.strip()

    raw_command = payload.get("command")
    if isinstance(raw_command, str):
        explicit_command = raw_command.strip().lower()
        if re.fullmatch(r"[a-z][a-z0-9-]{0,31}", explicit_command) is not None:
            command = explicit_command

    raw_when_to_use = (
        payload.get("whenToUse") or payload.get("when_to_use") or payload.get("when-to-use")
    )
    if isinstance(raw_when_to_use, str):
        when_to_use = raw_when_to_use.strip()

    allowed_tools = _normalize_tool_list(
        payload.get("allowedTools") or payload.get("allowed_tools") or payload.get("allowed-tools")
    )

    metadata = payload.get("metadata")
    if isinstance(metadata, dict):
        # "nanobot" is a compatibility alias for third-party skill packs.
        always_metadata = metadata.get("jenny", metadata.get("nanobot"))
        if isinstance(always_metadata, dict):
            always = parse_bool(always_metadata.get("always"))

    for auto_index_key in ("autoIndex", "auto_index", "auto-index"):
        if auto_index_key in payload:
            raw_auto_index = payload[auto_index_key]
            if raw_auto_index is not None:
                auto_index = parse_bool(raw_auto_index)
            break

    return name, description, command, when_to_use, allowed_tools, always, auto_index


# "ai.context.skill_tools_filtered" is logged once per (skill, filtered tools), not on every turn
# (2026-11-17 session review). Bounded, process-local, log-only state: a clear only means the next
# sighting logs again.
_MAX_FILTER_LOG_KEYS = 256
_filter_log_seen: set[tuple[str, str, tuple[str, ...]]] = set()


def first_filter_sighting(scope: Any, rel_path: Any, omitted: tuple[str, ...]) -> bool:
    key = (str(scope), str(rel_path), tuple(omitted))
    if key in _filter_log_seen:
        return False
    if len(_filter_log_seen) >= _MAX_FILTER_LOG_KEYS:
        _filter_log_seen.clear()
    _filter_log_seen.add(key)
    return True


def _skill_dedupe_key(skill_path: Path) -> tuple[Any, ...]:
    try:
        stats = skill_path.stat()
    except OSError:
        return ("path", skill_path.resolve())
    inode = getattr(stats, "st_ino", 0)
    device = getattr(stats, "st_dev", 0)
    if inode:
        return ("inode", device, inode)
    try:
        return ("path", skill_path.resolve())
    except OSError:
        return ("path", skill_path)
