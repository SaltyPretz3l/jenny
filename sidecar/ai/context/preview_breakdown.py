"""The context preview's context rows and its nested, versioned breakdown.

The context-block rows with the always-on memories placed, the attribution of
prompt rows to categories, and the categories with per-item sizes.

Content-free: ids, names and token counts only, never prompt, memory or schema
text. The always-on memory read mirrors a send's admission without recording
one, so a preview leaves no state behind for the next ``chat.send``.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from sidecar.ai.context.always_on_memories import (
    AlwaysOnAdmissions,
    _row_sort_key,
    is_always_on_system_message,
    place_always_on_message,
    render_always_on_section,
)
from sidecar.ai.context.builder_shared import (
    WORKSPACE_INSTRUCTION_FALLBACK_FILENAME,
    WORKSPACE_INSTRUCTION_FILENAME,
    workspace_instruction_source,
)
from sidecar.ai.context.messages import build_context_block_system_messages
from sidecar.ai.context.token_budget import (
    estimate_messages_tokens,
    estimate_tool_schema_tokens,
)
from sidecar.ai.context.turn_context import split_context_blocks
from sidecar.ai.memory.service import approved_memory_api

BREAKDOWN_DETAIL_VERSION = 1
MAX_ITEMS = 200
MAX_LABEL_CHARS = 200
# Prompt sections the flat breakdown counts as instructions, with the name to show.
INSTRUCTION_SECTION_NAMES = {
    "workspace_instructions": WORKSPACE_INSTRUCTION_FILENAME,
    "workspace_instructions_fallback": WORKSPACE_INSTRUCTION_FALLBACK_FILENAME,
    "workspace_manifest": "Workspace manifest",
}
# The skills overlay as builder_skills.py renders it: an inline block per
# always-on skill, then one index line per loadable skill.
_INLINE_SKILL_HEADING = "## Skill: "
_INLINE_SKILL_START = re.compile(r"^## Skill: ", re.MULTILINE)
_SKILL_INDEX_HEADING = "## Available Skills"
_SKILL_INDEX_LINE = re.compile(
    r"^- (?P<name>.+?): .*"
    r'\(load with load_skill\(name="(?P<slug>[^"]*)", scope="(?P<scope>[^"]*)"\)\)$'
)


@dataclass(frozen=True)
class AlwaysOnPreview:
    """The always-on section a send would place, and the ids of its rendered rows."""

    section: str
    rows: tuple[tuple[str, str], ...]  # (memory id, rendered line), in section order


def _label(value: Any) -> str:
    text = "".join(ch for ch in str(value or "") if unicodedata.category(ch) not in {"Cc", "Cf"})
    return text[:MAX_LABEL_CHARS]


def _bounded(items: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """The largest ``MAX_ITEMS`` items, largest first (stable among equals)."""
    return sorted(items, key=lambda item: -item["tokens"])[:MAX_ITEMS]


def _fit(items: list[dict[str, Any]], total: int) -> list[dict[str, Any]]:
    """Scale items down so they never add up to more than their category."""
    used = sum(item["tokens"] for item in items)
    if used <= total:
        return items
    return [{**item, "tokens": item["tokens"] * max(total, 0) // used} for item in items]


def _category(key: str, tokens: int, items: list[dict[str, Any]] | None = None) -> dict:
    category: dict[str, Any] = {"key": key, "tokens": tokens}
    if items is not None:
        category["items"] = _fit(_bounded(items), tokens)
    return category


def _tool_item(name: Any, tokens: int) -> dict[str, Any]:
    label = _label(name)
    return {"id": label, "name": label, "tokens": tokens}


def _tool_items(
    payload: Sequence[Any], contract: Any, backend: Any
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Each loaded full schema on its own: (built-in items, MCP-server items)."""
    sources = {
        entry.descriptor.name: getattr(entry.descriptor, "source_kind", "")
        for entry in getattr(contract, "entries", ())
    }
    system: list[dict[str, Any]] = []
    mcp: list[dict[str, Any]] = []
    for schema in payload:
        tokens = estimate_tool_schema_tokens([schema], backend)
        if not tokens or not isinstance(schema, Mapping):
            continue  # a name-only (deferred) entry carries no schema tokens
        name = str(schema.get("name") or "")
        (mcp if sources.get(name) == "mcp" else system).append(_tool_item(name, tokens))
    return system, mcp


def skill_items(rows: Iterable[str], backend: Any) -> list[dict[str, Any]]:
    """One item per skill the overlay rows render: a name and the size of its text.

    An inline skill is its heading and body up to the next skill or the index;
    an indexed skill is its one line. Text that is neither (the overlay's own
    framing, the index instruction) stays on the category total only.
    """
    items: list[dict[str, Any]] = []
    for content in rows:
        inline, _, index = str(content or "").partition(f"\n{_SKILL_INDEX_HEADING}\n")
        for block in _INLINE_SKILL_START.split(inline)[1:]:
            label = _label(block.partition("\n")[0])
            text = (_INLINE_SKILL_HEADING + block).strip()
            items.append({"id": label, "name": label, "tokens": backend.count_tokens(text)})
        for line in index.splitlines():
            match = _SKILL_INDEX_LINE.match(line)
            if match:
                items.append(
                    {
                        "id": _label(f"{match['scope']}/{match['slug']}"),
                        "name": _label(match["name"]),
                        "tokens": backend.count_tokens(line),
                    }
                )
    return items


def _not_loaded_tools(
    resolution: Any, payload: Sequence[Any], contract: Any, backend: Any
) -> dict[str, Any]:
    """Deferred tools the model can load through search, each at its full size."""
    if resolution is None:
        return {"tokens": 0, "items": []}
    held_back = frozenset(resolution.deferred_names) - frozenset(resolution.un_deferred_names)
    loaded = {
        str(schema.get("name") or "")
        for schema in payload
        if isinstance(schema, Mapping) and "parameters" in schema
    }
    full = getattr(contract, "full_schema_map", {}) or {}
    items = [
        _tool_item(entry.descriptor.name, estimate_tool_schema_tokens([full[name]], backend))
        for entry in getattr(contract, "entries", ())
        if (name := entry.descriptor.name) in held_back
        and entry.deferred
        and name not in loaded
        and name in full
    ]
    return {"tokens": sum(item["tokens"] for item in items), "items": _bounded(items)}


def _admitted_rows(kernel: Any, session_id: Any, policy: Any, fresh: Sequence[Any]) -> list:
    """The rows ``AlwaysOnAdmissions.admit`` would return, without admitting.

    Reads the kernel's map only if it already exists (never attaches one) and
    never records or reorders a snapshot.
    """
    ordered = sorted(fresh, key=_row_sort_key)
    admissions = getattr(kernel, "_always_on_admissions", None)
    if not session_id or not isinstance(admissions, AlwaysOnAdmissions):
        return ordered
    previous = admissions.snapshot(str(session_id))
    if previous is None or AlwaysOnAdmissions._retake_reason(
        previous, policy.project_id, int(policy.policy_epoch), ordered
    ):
        return ordered
    admitted = {entry[0] for entry in previous.entries}
    return [row for row in ordered if int(getattr(row, "id", 0) or 0) in admitted]


def read_always_on_preview(kernel: Any, request: Any) -> AlwaysOnPreview | None:
    """The always-on rows a send would place, or ``None`` when they cannot be known.

    ``None`` when the request carries no memory policy, the policy is off (or
    recall is off, so a send places no section), the kernel has no readable
    store, or the read fails.
    """
    policy = getattr(request, "memory_policy", None)
    if policy is None or not (bool(policy.enabled) and bool(policy.recall)):
        return None
    store = getattr(kernel, "_memory_store", None)
    if store is None or getattr(store, "available", True) is False:
        return None
    try:
        reader = getattr(approved_memory_api(store), "always_on_rows", None)
        if not callable(reader):
            return None
        fresh = list(reader(policy.project_id) or ())
        rows = _admitted_rows(kernel, getattr(request, "session_id", None), policy, fresh)
        section = render_always_on_section(rows)
    except Exception:  # noqa: BLE001 - the preview's memory row fails closed.
        return None
    lines = section.splitlines()[2:] if section else []
    rendered: list[tuple[str, str]] = []
    for row in rows:
        if len(rendered) >= len(lines):
            break
        alone = render_always_on_section([row])
        # Rows the renderer skips (empty, credential-bearing) render nothing alone.
        if alone and alone.splitlines()[2] == lines[len(rendered)]:
            rendered.append((_label(getattr(row, "id", "")), lines[len(rendered)]))
    return AlwaysOnPreview(section=section, rows=tuple(rendered))


def preview_context_rows(
    kernel: Any,
    request: Any,
    *,
    include_personality: bool,
    context_blocks: Any = None,
) -> tuple[list[dict[str, Any]], tuple[Any, ...], AlwaysOnPreview | None]:
    """The context-block rows of the next send, with the always-on memories placed.

    Returns the leading rows, the trailing blocks and what was read of the
    memories (None when a send would place none). Nothing is admitted.
    """
    config = kernel._config
    raw_blocks = request.context_blocks if context_blocks is None else context_blocks
    leading_blocks, trailing_blocks = split_context_blocks(config, raw_blocks)
    blocks = build_context_block_system_messages(
        leading_blocks,
        include_personality=include_personality,
        agent_name=config.assistant_name,
        ui_language=config.ui_language,
    )
    always_on = read_always_on_preview(kernel, request)
    if always_on is not None and always_on.section:
        blocks = place_always_on_message(blocks, always_on.section)
    return blocks, trailing_blocks, always_on


def attribute_prompt_rows(
    counts: dict[str, int], attributed: Any, messages: list[dict[str, Any]], backend: Any
) -> tuple[list[tuple[str, int]], int, list[str]]:
    """Add the prompt's sections and dynamic rows to ``counts``.

    Returns each instruction section with its tokens, the tokens of the
    always-on memory row (counted under ``other``, as any other leading row),
    and the text of the rows counted as skills.
    """
    instruction_sections: list[tuple[str, int]] = []
    for section in getattr(attributed, "sections", ()):
        section_tokens = backend.count_tokens(section.content)
        if section.name in {"workspace_instructions", "workspace_manifest"}:
            counts["instructions"] += section_tokens
            instruction_sections.append((_instruction_section_key(section), section_tokens))
        else:
            counts["system_prompt"] += section_tokens
    # Dynamic skill/personality rows are emitted by the same assembly as chat.send.
    memory_tokens = 0
    skill_rows: list[str] = []
    for row in messages[1:]:
        content = str(row.get("content") or "")
        row_tokens = estimate_messages_tokens([row], backend)
        key = (
            "skills"
            if "## Runtime Skills Overlay" in content or "## Available Skills" in content
            else "other"
        )
        if is_always_on_system_message(content):
            # Memory text never makes the row a skills row.
            key = "other"
            memory_tokens += row_tokens
        elif key == "skills":
            skill_rows.append(content)
        counts[key] += row_tokens
    return instruction_sections, memory_tokens, skill_rows


def _instruction_section_key(section: Any) -> str:
    """The label key: the AGENTS.md fallback is named as the file that was read."""
    if (
        section.name == "workspace_instructions"
        and workspace_instruction_source(section.content) == WORKSPACE_INSTRUCTION_FALLBACK_FILENAME
    ):
        return "workspace_instructions_fallback"
    return str(section.name)


def build_breakdown_detail(  # noqa: PLR0913 - keyword-only parts of one preview.
    *,
    counts: Mapping[str, int],
    tool_payload: Sequence[Any],
    tool_contract: Any,
    resolution: Any,
    instruction_sections: Sequence[tuple[str, int]],
    memory: AlwaysOnPreview | None,
    memory_tokens: int,
    backend: Any,
    skill_rows: Sequence[str] = (),
) -> dict[str, Any]:
    """Categories that add up to the flat total, plus the tools not loaded yet."""
    system_items, mcp_items = _tool_items(tool_payload, tool_contract, backend)
    # Never more than the tools total, so the built-in share cannot go below zero.
    mcp_tokens = min(sum(item["tokens"] for item in mcp_items), counts["tools"])
    instruction_items = [
        {"id": name, "name": _label(INSTRUCTION_SECTION_NAMES.get(name, name)), "tokens": tokens}
        for name, tokens in instruction_sections
    ]
    categories = [
        _category("messages", counts["messages"]),
        # Framing left over from the per-schema counts stays on the built-in total.
        _category("system_tools", counts["tools"] - mcp_tokens, system_items),
        _category("mcp_tools", mcp_tokens, mcp_items),
        # The always-on row is counted under the flat ``other``; it moves to memory.
        _category("system_prompt", counts["system_prompt"] + counts["other"] - memory_tokens),
        _category("instructions", counts["instructions"], instruction_items),
    ]
    if memory is not None:
        memory_items = [
            {"id": row_id, "tokens": backend.count_tokens(line)} for row_id, line in memory.rows
        ]
        categories.append(_category("memory", memory_tokens, memory_items))
    categories.append(_category("skills", counts["skills"], skill_items(skill_rows, backend)))
    return {
        "version": BREAKDOWN_DETAIL_VERSION,
        "categories": categories,
        "not_loaded_tools": _not_loaded_tools(resolution, tool_payload, tool_contract, backend),
    }


def breakdown_detail_or_none(**parts: Any) -> dict[str, Any] | None:
    """The nested rows, or None: a failure in them must not cost the estimate itself."""
    try:
        return build_breakdown_detail(**parts)
    except Exception:  # noqa: BLE001 - the rows are an extra; the flat count still answers.
        return None


__all__ = [
    "BREAKDOWN_DETAIL_VERSION",
    "MAX_ITEMS",
    "MAX_LABEL_CHARS",
    "AlwaysOnPreview",
    "attribute_prompt_rows",
    "breakdown_detail_or_none",
    "build_breakdown_detail",
    "preview_context_rows",
    "read_always_on_preview",
    "skill_items",
]
