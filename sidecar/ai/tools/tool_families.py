"""Shared tool-family metadata and boundary-aware text matching."""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Callable, Iterator, Mapping
from functools import lru_cache
from pathlib import Path
from typing import Any, TypeVar

_V = TypeVar("_V")


def tool_manifest_path() -> Path:
    bundled_root = getattr(sys, "_MEIPASS", None)
    if bundled_root:
        return Path(bundled_root) / "services" / "tools" / "tool-manifest.json"
    return Path(__file__).resolve().parents[3] / "services" / "tools" / "tool-manifest.json"


@lru_cache(maxsize=1)
def _load_manifest_result() -> tuple[dict[str, Any] | None, Exception | None]:
    try:
        payload = json.loads(tool_manifest_path().read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return None, exc
    return payload, None


def load_raw_tool_manifest_payload() -> dict[str, Any]:
    """Parse ``services/tools/tool-manifest.json`` once per process, caching errors too."""
    payload, error = _load_manifest_result()
    if error is not None:
        raise error
    assert payload is not None
    return payload


@lru_cache(maxsize=1)
def _manifest_tools() -> tuple[dict[str, Any], ...]:
    payload = load_raw_tool_manifest_payload()
    tools = payload.get("tools") if isinstance(payload, dict) else None
    if not isinstance(tools, list):
        return ()
    return tuple(entry for entry in tools if isinstance(entry, dict))


class _LazyManifestMap(Mapping[str, _V]):
    """Read-only mapping populated lazily from ``tool-manifest.json`` on first use.

    Avoids disk I/O and extra imports on ``import sidecar.server`` while keeping
    module-level constant ergonomics (`TOOL_FAMILY_NAMES["git"]`, `.items()`, etc.).
    """

    def __init__(self, loader: Callable[[], dict[str, _V]]) -> None:
        self._loader = loader
        self._data: dict[str, _V] | None = None

    def _resolved(self) -> dict[str, _V]:
        if self._data is None:
            self._data = self._loader()
        return self._data

    def __getitem__(self, key: str) -> _V:
        return self._resolved()[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._resolved())

    def __len__(self) -> int:
        return len(self._resolved())

    def __repr__(self) -> str:
        return repr(self._resolved())


def _load_tool_family_names() -> dict[str, tuple[str, ...]]:
    grouped: dict[str, list[str]] = {}
    for entry in _manifest_tools():
        family = str(entry.get("tool_family") or "").strip()
        name = str(entry.get("name") or "").strip()
        if family and name:
            grouped.setdefault(family, []).append(name)
    return {family: tuple(names) for family, names in grouped.items()}


def manifest_policy_defaults() -> dict[str, str]:
    """Return canonical tool `policy_default` entries from ``tool-manifest.json``."""
    out: dict[str, str] = {}
    for entry in _manifest_tools():
        name = str(entry.get("name") or "").strip()
        default = entry.get("policy_default")
        if name and isinstance(default, str) and default in {"auto", "ask", "deny"}:
            out[name] = default
    return out

# Every family a tool status may carry. The manifest families, plus:
# - "other": the catalog's fallback family for MCP, plugin and unknown tools.
#   It must stay known, or a sub-agent's "disable every ungranted family"
#   preference would leave those tools enabled.
# - "browser", "diagram", "rich_files": families of retired tools (see
#   RETIRED_TOOL_FAMILY_NAMES). Kept so stored preferences and grant requests
#   naming them still validate instead of failing as malformed.
KNOWN_TOOL_FAMILIES: frozenset[str] = frozenset(
    {
        "artifact",
        "browser",
        "browser_use",
        "code_intelligence",
        "computer_use",
        "data",
        "diagram",
        "discovery",
        "filesystem",
        "git",
        "home",
        "knowledge",
        "memory",
        "other",
        "python",
        "rich_files",
        "runtime",
        "shell",
        "todo",
        "web",
        "wikipedia",
        "workspace",
    }
)

# Canonical tool name -> family, lazily derived from services/tools/tool-manifest.json
# (pinned by tests/sidecar/ai/tools/test_tool_families_manifest.py).
TOOL_FAMILY_NAMES: Mapping[str, tuple[str, ...]] = _LazyManifestMap(_load_tool_family_names)

# Retired tool names that can still appear in persisted transcripts. They only
# classify old statuses by name; no manifest or runtime surface offers them.
RETIRED_TOOL_FAMILY_NAMES: dict[str, tuple[str, ...]] = {
    # mermaid_generate was removed 2026-11-10: a fenced mermaid block draws the chart.
    "diagram": ("mermaid_generate",),
    "browser": (
        "browser_open",
        "browser_screenshot",
        "browser_close",
        "browser_click",
        "browser_type",
        "browser_eval",
    ),
    "code_intelligence": (
        "lsp_diagnostics",
        "lsp_symbols",
        "lsp_definition",
        "lsp_references",
    ),
    "rich_files": (
        "pdf_inspect",
        "image_inspect",
        "spreadsheet_inspect",
        "document_inspect",
        "presentation_inspect",
        "notebook_inspect",
    ),
}

REQUESTED_TOOL_FAMILY_KEYWORDS: dict[str, tuple[str, ...]] = {
    "filesystem": ("file", "files", "filesystem", "workspace", "manifest", "grep", "glob"),
    "git": (
        "git", "branch", "commit", "diff", "worktree", "worktrees",
        "code review", "review findings",
    ),
    "home": (
        "home",
        "home dashboard",
        "daybook",
        "calendar",
        "agenda",
        "reminder",
        "reminders",
        "scratchpad",
        "project notes",
    ),
    "memory": (
        "remember", "forget", "memory", "memories", "recall", "note",
        "earlier chat", "previous conversation", "last chat", "past chats",
        "search past chats", "find in earlier chats", "which chat did we",
    ),
    "data": ("dataset", "data file", "csv", "parquet", "excel", "xlsx", "sqlite", "sql query"),
    "python": ("python", "python runtime", "python tool", "python execution"),
    "todo": ("todo", "to-do", "task list"),
    "web": ("web search", "internet", "browse", "live search"),
    "wikipedia": ("wikipedia", "offline wikipedia", "encyclopedia"),
    "browser_use": (
        "browser",
        "browser tool",
        "browser tools",
        "browser bridge",
        "browser session",
        "headless browser",
        "playwright",
    ),
    "computer_use": (
        "computer tool",
        "computer use",
        "desktop control",
        "mouse and keyboard",
    ),
    "code_intelligence": (
        "code intelligence",
        "lsp",
        "language server",
        "symbols",
        "definitions",
        "references",
        "diagnostics",
    ),
    "runtime": (
        "automation",
        "automations",
        "scheduled task",
        "scheduled tasks",
        "runtime status",
        "subagent",
        "sub-agent",
        "research agent",
    ),
    "knowledge": (
        "knowledge base",
        "knowledge folder",
        "knowledge folders",
        "registered docs",
        "registered documents",
        "document corpus",
    ),
}

TOOL_ALIASES: dict[str, tuple[str, ...]] = {
    "fetch_url": ("fetch url", "open url", "read webpage"),
    "glob_files": ("glob", "file search"),
    "home": ("home", "home dashboard", "calendar", "reminders", "scratchpad"),
    "grep_search": ("grep", "search files"),
    "lsp": (
        "code intelligence",
        "language server",
        "diagnostics",
        "language diagnostics",
        "symbols",
        "document symbols",
        "definition",
        "definitions",
        "go to definition",
        "references",
        "find references",
    ),
    "debug_read": ("debugger", "call stack", "breakpoint", "paused program", "stack variables"),
    "memory": ("remember", "memorize", "forget"),
    "conversations_recent": ("earlier chat", "last chat", "past chats"),
    "conversation_open": ("previous conversation", "open earlier chat"),
    "conversations_search": ("search past chats", "find in earlier chats", "which chat did we"),
    "dataset_inspect": (
        "dataset",
        "inspect data file",
        "csv schema",
        "parquet schema",
        "excel sheets",
        "sqlite tables",
    ),
    "dataset_query": (
        "dataset",
        "query data file",
        "sql over files",
        "duckdb",
        "csv",
        "parquet",
        "excel",
        "xlsx",
        "sqlite",
    ),
    "python_execute": ("python", "python runtime", "python sandbox", "execute python"),
    "read_file": ("read file", "file reader"),
    "report_findings": ("code review", "review findings", "findings", "review my changes"),
    "web_search": ("web search", "live web search", "live web", "internet search"),
    "wiki_search": ("wikipedia search", "search wikipedia", "offline wikipedia"),
    "wiki_read": ("read wikipedia", "wikipedia article", "wiki article"),
    "workspace_manifest_read": ("workspace manifest", "manifest", "project manifest"),
    "browser_open": ("browser open", "open browser", "browser session"),
    "browser_screenshot": ("browser screenshot", "screenshot browser"),
    "browser_close": ("browser close", "close browser"),
    "browser_click": ("browser click", "click browser", "click selector"),
    "browser_type": ("browser type", "type browser", "type into browser"),
    "browser_eval": ("browser eval", "evaluate browser", "page javascript"),
    "worktree_list": ("worktree list", "list worktrees", "git worktrees"),
    "worktree_create": ("worktree create", "create worktree", "new worktree"),
    "automation_list": ("automation list", "list automations", "scheduled tasks"),
    "list_build_targets": ("build targets", "list targets", "npm scripts", "test targets"),
    "delegate": (
        "delegate",
        "subagent",
        "sub-agent",
        "research agent",
        "child research",
        "parallel research",
    ),
    "pdf_inspect": ("pdf inspect", "inspect pdf", "pdf", "pdf preview"),
    "image_inspect": ("image inspect", "inspect image", "image dimensions", "image preview"),
    "spreadsheet_inspect": (
        "spreadsheet inspect",
        "inspect spreadsheet",
        "workbook inspect",
        "xlsx inspect",
    ),
    "document_inspect": (
        "document inspect",
        "inspect document",
        "docx inspect",
        "word document inspect",
    ),
    "presentation_inspect": (
        "presentation inspect",
        "inspect presentation",
        "pptx inspect",
        "slide deck inspect",
    ),
    "notebook_inspect": (
        "notebook inspect",
        "inspect notebook",
        "ipynb inspect",
        "jupyter notebook inspect",
    ),
    "knowledge_search": ("knowledge search", "search knowledge base", "search registered docs"),
    "knowledge_view": ("knowledge view", "view knowledge document", "read knowledge document"),
    "knowledge_exec": ("knowledge exec", "list knowledge folders", "knowledge tree"),
}

TOOL_FAMILY_ALIASES: dict[str, tuple[str, ...]] = {
    "filesystem": ("filesystem", "workspace files", "source files"),
    "git": (
        "git", "git status", "git diff", "git log", "git worktree", "worktrees", "code review",
    ),
    "diagram": ("diagram", "diagrams", "mermaid", "mermaid syntax", "flowchart"),
    "home": (
        "home",
        "home dashboard",
        "daybook",
        "calendar",
        "reminders",
        "scratchpad",
        "project notes",
    ),
    "memory": (
        "memory", "memories", "jenny's memory",
        "earlier chat", "previous conversation", "last chat", "past chats",
        "search past chats", "find in earlier chats", "which chat did we",
    ),
    "python": ("python", "python runtime", "python sandbox", "execute python"),
    "todo": ("todo", "task list"),
    "web": ("web search", "live web search", "browse the web"),
    "wikipedia": ("wikipedia", "offline wikipedia", "wikipedia articles"),
    "browser_use": ("browser tools", "headless browser", "playwright", "browser session"),
    "computer_use": ("computer tool", "computer use", "desktop control", "mouse and keyboard"),
    "code_intelligence": (
        "code intelligence",
        "lsp",
        "language server",
        "symbols",
        "definitions",
        "references",
        "diagnostics",
    ),
    "runtime": (
        "runtime",
        "automations",
        "automation tools",
        "scheduled tasks",
        "harness",
        "subagent",
        "sub-agent",
        "child research",
    ),
    "rich_files": (
        "rich files",
        "pdf",
        "spreadsheet",
        "document",
        "presentation",
        "notebook",
        "media files",
    ),
    "knowledge": (
        "knowledge",
        "knowledge base",
        "knowledge folders",
        "registered docs",
        "document corpus",
    ),
}

_SINGLE_WORD_RE = re.compile(r"^[a-z0-9]+$")
_SINGLE_WORD_ALIAS_PATTERNS: dict[str, re.Pattern[str]] = {
    alias: re.compile(rf"\b{re.escape(alias)}\b")
    for aliases in (
        *REQUESTED_TOOL_FAMILY_KEYWORDS.values(),
        *TOOL_ALIASES.values(),
        *TOOL_FAMILY_ALIASES.values(),
    )
    for raw_alias in aliases
    if (alias := str(raw_alias or "").strip().lower()) and _SINGLE_WORD_RE.fullmatch(alias)
}


def contains_tool_keyword(text: str, keyword: str) -> bool:
    normalized = str(keyword or "").strip().lower()
    if not normalized:
        return False
    return find_tool_alias_index(str(text or "").lower(), normalized) is not None


def find_tool_alias_index(text: str, alias: str) -> int | None:
    normalized_text = str(text or "")
    normalized_alias = str(alias or "").strip().lower()
    if not normalized_text or not normalized_alias:
        return None
    if _SINGLE_WORD_RE.fullmatch(normalized_alias):
        pattern = _SINGLE_WORD_ALIAS_PATTERNS.get(normalized_alias)
        if pattern is None:
            pattern = re.compile(rf"\b{re.escape(normalized_alias)}\b")
        match = pattern.search(normalized_text)
        return match.start() if match else None
    index = normalized_text.find(normalized_alias)
    return index if index >= 0 else None


def tool_family_for_status(*, name: str, tool_family: str | None) -> str | None:
    normalized_family = str(tool_family or "").strip().lower()
    if normalized_family in KNOWN_TOOL_FAMILIES:
        return normalized_family
    normalized_name = str(name or "").strip().lower()
    for table in (TOOL_FAMILY_NAMES, RETIRED_TOOL_FAMILY_NAMES):
        for family, tool_names in table.items():
            if normalized_name in tool_names:
                return family
    return None


def status_matches_tool_family(*, name: str, tool_family: str | None, family: str) -> bool:
    normalized_family = str(family or "").strip().lower()
    return tool_family_for_status(name=name, tool_family=tool_family) == normalized_family


def requested_tool_families(value: str) -> tuple[str, ...]:
    text = str(value or "").strip().lower()
    if not text:
        return ()
    return tuple(
        family
        for family, keywords in REQUESTED_TOOL_FAMILY_KEYWORDS.items()
        if any(contains_tool_keyword(text, keyword) for keyword in keywords)
    )


def aliases_for_tool(tool_name: str) -> tuple[str, ...]:
    normalized = str(tool_name or "").strip().lower()
    if not normalized:
        return ()
    aliases = {normalized, normalized.replace("_", " ")}
    aliases.update(TOOL_ALIASES.get(normalized, ()))
    aliases.discard("")
    return tuple(sorted(aliases, key=len, reverse=True))


BROWSER_STEP_FALLBACK = "Browser step finished."
BROWSER_STEP_FAILED = "Browser step failed."
COMPUTER_STEP_FALLBACK = "Computer step finished."
COMPUTER_STEP_FAILED = "Computer step failed."
# Saved for a call without a step summary, by tools whose output is seen in the turn only:
# (finished, failed).
_SAVED_STEP_FALLBACKS = {
    "browser": (BROWSER_STEP_FALLBACK, BROWSER_STEP_FAILED),
    "run_view_look": ("Live picture.", "Live picture."),
    "run_view_restart": ("Live restart finished.", "Live restart failed."),
}


def saved_tool_output(tool_name: str, output: str, metadata: object) -> str:
    """The output a finished tool call keeps in saved turn events (roadmap row 114).

    The model reads a browser page or a Live restart's build output (JB-458) in full during the
    turn. Anything stored keeps only the step summary the tool put in its metadata, so exports,
    transcripts and memory search never hold that text. Mirrors ``savedToolOutput`` in
    ``chat-stream-tool-payload-utils.js``.
    """
    if tool_name == "computer":
        # Row 196: a computer step keeps its one line, never the picture or what it typed.
        line = metadata.get("step_summary") if isinstance(metadata, dict) else None
        if isinstance(line, str) and line.strip():
            return line.strip()[:200]
        failed = isinstance(metadata, dict) and bool(metadata.get("failure_class"))
        return COMPUTER_STEP_FAILED if failed else COMPUTER_STEP_FALLBACK
    fallbacks = _SAVED_STEP_FALLBACKS.get(tool_name)
    if fallbacks is None:
        return output
    summary = metadata.get("step_summary") if isinstance(metadata, dict) else None
    if isinstance(summary, str) and summary.strip():
        return summary
    # A failed call carries its failure class; "finished" misreported it (row 129, B12).
    failed = isinstance(metadata, dict) and bool(metadata.get("failure_class"))
    return fallbacks[1] if failed else fallbacks[0]
