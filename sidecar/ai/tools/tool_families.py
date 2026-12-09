"""Shared tool-family metadata and boundary-aware text matching."""

import re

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
        "workspace",
    }
)

# Canonical tool name -> family, exactly as services/tools/tool-manifest.json
# declares it (pinned by tests/sidecar/ai/tools/test_tool_families_manifest.py).
TOOL_FAMILY_NAMES: dict[str, tuple[str, ...]] = {
    "artifact": ("create_artifact",),
    # The model-driven browser (row 114), not the retired "browser" family named below.
    "browser_use": ("browser",),
    # The real mouse and keyboard in programs the owner grants (row 196).
    "computer_use": ("computer",),
    "code_intelligence": ("lsp",),
    "discovery": ("tool_search",),
    "filesystem": (
        "read_file",
        "write_file",
        "edit_file",
        "propose_change",
        "delete_file",
        "move_file",
        "glob_files",
        "list_dir",
        "workspace_manifest_read",
        "grep_search",
    ),
    "git": (
        "git_status",
        "git_log",
        "git_diff",
        "git_show",
        "report_findings",
        "workspace_change_baseline",
        "workspace_change_delta",
        "worktree_list",
        "worktree_create",
        "worktree_select",
        "worktree_delete",
    ),
    "home": ("home", "task_board", "project_notes"),
    "knowledge": ("knowledge_search", "knowledge_view", "knowledge_exec"),
    "memory": ("memory", "conversations_recent", "conversation_open", "conversations_search"),
    "python": ("python_execute",),
    "runtime": (
        "recall_tool_output",
        "session_spawn",
        "session_wait",
        "session_result",
        "operation_status",
        "automation_list",
        "delegate",
        "connections_list",
        "exit_plan_mode",
        "ask_user",
        "suggest_next_step",
        "propose_git_action",
        "propose_command",
        "propose_session",
        "complete_session_handoff",
        "session_message",
        "sessions_list",
        "session_status",
        "session_transcript",
        "session_stop",
        "session_prioritize",
        "jenny_help",
        "settings_get",
        "settings_change",
        "chat_organize",
        "chat_configure",
        "project_create",
        "projects_list",
        "app_view",
        "session_export",
        "terminal_read",
        "terminal_run",
        "schedule_list",
        "schedule_change",
        "away_digest",
        "jenny_status",
        "load_skill",
    ),
    "shell": (
        "run_command",
        "run_temp_script",
        "monitor",
        "check_background_job",
        "stop_background_job",
        "check_monitor",
    ),
    "todo": ("todo_write", "todo_read"),
    "web": ("web_search", "fetch_url"),
    "workspace": (
        "workspace_present", "preview_test", "verify", "image_generate",
        "run_view_look", "run_view_restart", "list_build_targets",
    ),
}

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
    "diagram": ("mermaid", "diagram", "flowchart"),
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
    "python": ("python", "python runtime", "python tool", "python execution"),
    "todo": ("todo", "to-do", "task list"),
    "web": ("web search", "internet", "browse", "live search"),
    "browser": (
        "browser",
        "browser_open",
        "browser_screenshot",
        "browser_close",
        "browser_click",
        "browser_type",
        "browser_eval",
        "browser tool",
        "browser tools",
        "browser bridge",
        "browser session",
        "headless browser",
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
    "rich_files": (
        "rich file",
        "rich files",
        "pdf",
        "image",
        "media file",
        "media files",
        "inspect pdf",
        "inspect image",
        "image dimensions",
        "spreadsheet",
        "spreadsheets",
        "workbook",
        "worksheet",
        "xlsx",
        "xlsm",
        "inspect spreadsheet",
        "document",
        "documents",
        "docx",
        "docm",
        "inspect document",
        "presentation",
        "presentations",
        "slide deck",
        "pptx",
        "pptm",
        "inspect presentation",
        "notebook",
        "notebooks",
        "ipynb",
        "inspect notebook",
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
    "memory": ("remember", "memorize", "forget"),
    "conversations_recent": ("earlier chat", "last chat", "past chats"),
    "conversation_open": ("previous conversation", "open earlier chat"),
    "conversations_search": ("search past chats", "find in earlier chats", "which chat did we"),
    "python_execute": ("python", "python runtime", "python sandbox", "execute python"),
    "read_file": ("read file", "file reader"),
    "report_findings": ("code review", "review findings", "findings", "review my changes"),
    "web_search": ("web search", "live web search", "live web", "internet search"),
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
    "browser": ("browser tools", "headless browser", "playwright", "browser session"),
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


def saved_tool_output(tool_name: str, output: str, metadata: object) -> str:
    """The output a finished tool call keeps in saved turn events (roadmap row 114).

    The model reads a browser page in full during the turn. Anything stored keeps only the
    step summary the tool put in its metadata, so exports, transcripts and memory search never
    hold page text. Mirrors ``savedToolOutput`` in ``chat-stream-tool-payload-utils.js``.
    """
    if tool_name == "computer":
        # Row 196: a computer step keeps its one line, never the picture or what it typed.
        line = metadata.get("step_summary") if isinstance(metadata, dict) else None
        if isinstance(line, str) and line.strip():
            return line.strip()[:200]
        failed = isinstance(metadata, dict) and bool(metadata.get("failure_class"))
        return COMPUTER_STEP_FAILED if failed else COMPUTER_STEP_FALLBACK
    if tool_name != "browser":
        return output
    summary = metadata.get("step_summary") if isinstance(metadata, dict) else None
    if isinstance(summary, str) and summary.strip():
        return summary
    # A failed call carries its failure class; "finished" misreported it (row 129, B12).
    failed = isinstance(metadata, dict) and bool(metadata.get("failure_class"))
    return BROWSER_STEP_FAILED if failed else BROWSER_STEP_FALLBACK
