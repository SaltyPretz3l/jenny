"""Engine and tool sections of the runtime config.

``parse_runtime_config`` (config.py) owns the top-level schema, merges these
sections into ``RuntimeConfig`` and applies the hosted/desktop execution-policy
overrides on top of the tool section: the model selection, provider credentials
and identity and per-request generation knobs (``parse_engine_fields``), and the
tool/skill/MCP fields (``parse_tool_fields``). The loop/budget/timeout limits
mirrored by renderer/shared/engine-tuning-schema.js stay in config.py. Every key
here is read as ``raw_config.get("...")`` or named as a field-table row
(``"key": partial(_as_..., ...)``) so tests/managed-sidecar-config-parity.test.js,
which reads this file as text, sees it.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from functools import partial
from typing import Any

from sidecar.ai.config_models import (
    SYSTEM_PROMPT_DEFAULT,
    SYSTEM_PROMPT_PROFILE_AUTO,
    WikipediaConfig,
)
from sidecar.ai.config_parsing import (
    _as_bool,
    _as_bounded_float,
    _as_bounded_int,
    _as_mapping,
    _as_non_empty_string,
    _as_nullable_string,
    _as_optional_bounded_float,
    _as_optional_capped_text,
    _as_string_mapping,
    _identity_value,
    _normalize_codex_cli_models,
    _normalize_generation_profiles,
    _normalize_knowledge_roots,
    _normalize_reasoning_effort,
    _normalize_safety_mode,
    _normalize_session_start_date,
    _normalize_tool_policy_snapshot,
    _normalize_tool_search_mode,
    _normalize_tool_search_threshold_pct,
    _parse_mcp_servers,
    normalize_chatgpt_model_catalog,
    parse_conversation_index_config,
    parse_field_table,
    parse_semantic_catalog_config,
)
from sidecar.ai.engines.provider_descriptor_v6 import (
    ProviderDescriptorError,
    validate_model_id,
    validate_model_limits,
)
from sidecar.ai.local_subagent_endpoint import parse_local_subagent_engine
from sidecar.ai.mode_policy import normalize_mode
from sidecar.ai.personality import normalize_assistant_name

# Fail-soft cap for the custom compaction prompt: oversize input is truncated,
# not rejected, so a pasted prompt never silently disables compaction tuning.
_COMPACTION_CUSTOM_PROMPT_MAX_CHARS = 20_000

_DRAWING_INSTRUCTIONS = ("short", "full", "mermaid")
_API_PROVIDER_SUBAGENT_MODELS_MAX = 64
_WIKIPEDIA_BASE_URL_RE = re.compile(
    r"^http://(?:127\.0\.0\.1|localhost|\[::1\]):(?P<port>[0-9]{1,5})/?$"
)
_WIKIPEDIA_BOOK_RE = re.compile(r"^[A-Za-z0-9._-]{1,200}$")
_WIKIPEDIA_HOST_RE = re.compile(r"^[a-z-]+\.wikipedia\.org$")
_WIKIPEDIA_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_WIKIPEDIA_EDITION_MAX_CHARS = 80
_MAX_TCP_PORT = 65535
_logger = logging.getLogger(__name__)


def _validate_wikipedia_edition(raw_edition: Any) -> str | None:
    if raw_edition is None:
        return ""
    if not isinstance(raw_edition, str):
        return None
    return _WIKIPEDIA_CONTROL_RE.sub("", raw_edition).strip()[:_WIKIPEDIA_EDITION_MAX_CHARS]


def parse_wikipedia_config(value: Any) -> WikipediaConfig | None:
    """Validate the raw ``wikipedia`` dict (row 288); absent/invalid -> None."""
    if isinstance(value, WikipediaConfig):
        return value
    if not isinstance(value, dict):
        return None
    raw_base = value.get("base_url")
    base_url = raw_base.strip().rstrip("/") if isinstance(raw_base, str) else ""
    base_match = _WIKIPEDIA_BASE_URL_RE.match(base_url)
    raw_book = value.get("book")
    book = raw_book.strip() if isinstance(raw_book, str) else ""
    raw_host = value.get("wiki_host")
    wiki_host = raw_host.strip().lower() if isinstance(raw_host, str) else ""
    edition = _validate_wikipedia_edition(value.get("edition", ""))
    invalid_field = (
        "base_url"
        if base_match is None or not 1 <= int(base_match.group("port")) <= _MAX_TCP_PORT
        else "book"
        if not _WIKIPEDIA_BOOK_RE.match(book) or book in {".", ".."} or ".." in book
        else "wiki_host"
        if not _WIKIPEDIA_HOST_RE.match(wiki_host)
        else "edition"
        if edition is None
        else ""
    )
    if invalid_field:
        _logger.warning("wikipedia config rejected: invalid %s", invalid_field)
        return None
    assert edition is not None
    return WikipediaConfig(base_url=base_url, book=book, edition=edition, wiki_host=wiki_host)


def _normalize_drawing_instructions(value: Any) -> str:
    """The "Drawing instructions" setting; any other stored value means ``short``."""
    return value if isinstance(value, str) and value in _DRAWING_INSTRUCTIONS else "short"


def _normalize_api_provider_subagent_models(value: Any) -> tuple[dict[str, Any], ...]:
    """The selected instance's enabled models (short id plus admitted limits) for delegation.

    Anything that is not a list gives an empty tuple; an invalid or repeated row is dropped.
    """
    if not isinstance(value, list):
        return ()
    rows: dict[str, dict[str, Any]] = {}
    for item in value:
        if len(rows) >= _API_PROVIDER_SUBAGENT_MODELS_MAX:
            break
        if not isinstance(item, dict):
            continue
        try:
            model_id = validate_model_id(item.get("id"))
            limits = validate_model_limits(item.get("limits"))
        except ProviderDescriptorError:
            continue
        rows.setdefault(model_id, {"id": model_id, "limits": limits})
    return tuple(rows.values())


# Plain engine/provider/generation fields: one row per key, evaluated by parse_field_table.
# Fields with logic (fallbacks, `or None`, normalisers) are parsed in parse_engine_fields.
_ENGINE_FIELDS: dict[str, Callable[[Any], Any]] = {
    "ollama_models_dir": _as_nullable_string,
    "replay_script_path": _as_nullable_string,
    "replay_delay_ms": partial(_as_optional_bounded_float, min_value=0.0, max_value=10_000.0),
    "codex_cli_enabled": partial(_as_bool, default=False),
    "codex_cli_command": _as_nullable_string,
    "codex_cli_runtime_root": _as_nullable_string,
    "codex_cli_request_timeout_seconds": partial(
        _as_bounded_int, default=300, min_value=30, max_value=3600
    ),
    "codex_cli_auth_ready": partial(_as_bool, default=False),
    "codex_cli_auth_reason": _as_nullable_string,
    "chatgpt_access_token": _as_nullable_string,
    "openai_compatible_api_key": _as_nullable_string,
    "api_provider_key": _as_nullable_string,
    "chatgpt_account_id": _as_nullable_string,
    "chatgpt_base_url": _as_nullable_string,
    "api_url": _as_nullable_string,
    "temperature": partial(_as_bounded_float, default=0.7, min_value=0.0, max_value=2.0),
    "max_tokens": partial(_as_bounded_int, default=16384, min_value=1, max_value=200_000),
}


def parse_engine_fields(raw_config: dict[str, Any], engine_type: str) -> dict[str, Any]:
    """The model/provider/generation ``RuntimeConfig`` keyword arguments."""
    values = parse_field_table(raw_config, _ENGINE_FIELDS)
    raw_model = raw_config.get("model")
    explicit_blank_model = isinstance(raw_model, str) and not raw_model.strip()
    normalized_model = _as_non_empty_string(raw_model)
    model = normalized_model or "mock-v1"
    if explicit_blank_model and engine_type in {
        "ollama",
        "openai-compatible",
        "vllm",
        "codex-cli",
        "chatgpt",
        "api-provider",
    }:
        model = ""
    if engine_type in {"chatgpt", "api-provider"} and normalized_model is None:
        model = ""
    context_length = (
        _as_bounded_int(
            raw_config.get("context_length"),
            default=0,
            min_value=1,
            max_value=10_000_000,
        )
        or None
    )
    context_length_override = (
        _as_bounded_int(
            raw_config.get("context_length_override"),
            default=0,
            min_value=1,
            max_value=1_048_576,
        )
        or None
    )
    # Name is the only runtime identity input; other identity fields are ignored.
    assistant_identity_source = _as_mapping(raw_config.get("assistant_identity"))
    assistant_name = normalize_assistant_name(
        _identity_value(assistant_identity_source, "agent_name", "agentName")
        or raw_config.get("assistant_name")
        or raw_config.get("agent_name")
    )
    assistant_identity = {"agent_name": assistant_name}
    codex_cli_models = _normalize_codex_cli_models(raw_config.get("codex_cli_models"))
    api_provider_descriptor = _as_mapping(raw_config.get("api_provider_descriptor")) or None
    api_provider_model_limits = _as_mapping(raw_config.get("api_provider_model_limits")) or None
    # Row 166 P2a: a closed pair, the engine module's CACHE_TTLS (not imported: import cost).
    raw_cache_ttl = raw_config.get("api_provider_cache_ttl")
    api_provider_cache_ttl = raw_cache_ttl if raw_cache_ttl in ("5m", "1h") else "1h"
    api_provider_subagent_models = _normalize_api_provider_subagent_models(
        raw_config.get("api_provider_subagent_models")
    )
    local_subagent_engine = parse_local_subagent_engine(
        raw_config.get("local_subagent_engine"), raw_config.get("local_subagent_api_key")
    )
    chatgpt_model_catalog = normalize_chatgpt_model_catalog(raw_config.get("chatgpt_model_catalog"))
    system_prompt = _as_non_empty_string(raw_config.get("system_prompt")) or SYSTEM_PROMPT_DEFAULT
    system_prompt_profile = (
        _as_non_empty_string(raw_config.get("system_prompt_profile")) or SYSTEM_PROMPT_PROFILE_AUTO
    )
    mode = normalize_mode(_as_non_empty_string(raw_config.get("mode")), default="chat")
    compaction_custom_prompt = _as_optional_capped_text(
        raw_config.get("compaction_custom_prompt"),
        max_chars=_COMPACTION_CUSTOM_PROMPT_MAX_CHARS,
    )
    generation_profiles_by_model = _normalize_generation_profiles(
        raw_config.get("generation_profiles_by_model")
    )
    reasoning_effort = _normalize_reasoning_effort(raw_config.get("reasoning_effort"), default="")
    if engine_type == "chatgpt" and raw_config.get("reasoning_effort") == "max":
        reasoning_effort = "max"
    session_start_date = _normalize_session_start_date(raw_config.get("session_start_date"))
    safety_mode = _normalize_safety_mode(raw_config.get("safety_mode"))
    tool_search_mode = _normalize_tool_search_mode(raw_config.get("tool_search_mode"))
    tool_search_auto_threshold_pct = _normalize_tool_search_threshold_pct(
        raw_config.get("tool_search_auto_threshold_pct")
    )

    values.update(
        model=model,
        context_length=context_length,
        context_length_override=context_length_override,
        codex_cli_models=codex_cli_models,
        api_provider_descriptor=api_provider_descriptor,
        api_provider_model_limits=api_provider_model_limits,
        api_provider_cache_ttl=api_provider_cache_ttl,
        api_provider_subagent_models=api_provider_subagent_models,
        local_subagent_engine=local_subagent_engine,
        managed_prefill_progress=raw_config.get("managed_prefill_progress") is True,
        json_schema_response_format=raw_config.get("json_schema_response_format") is True,
        chatgpt_model_catalog=chatgpt_model_catalog,
        assistant_identity=assistant_identity,
        assistant_name=assistant_name,
        system_prompt_profile=system_prompt_profile,
        system_prompt=system_prompt,
        mode=mode,
        compaction_custom_prompt=compaction_custom_prompt,
        generation_profiles_by_model=generation_profiles_by_model,
        reasoning_effort=reasoning_effort,
        session_start_date=session_start_date,
        safety_mode=safety_mode,
        use_24_hour_time=raw_config.get("use_24_hour_time") is True,
        drawing_instructions=_normalize_drawing_instructions(raw_config.get("drawing_instructions")),
        tool_search_mode=tool_search_mode,
        tool_search_auto_threshold_pct=tool_search_auto_threshold_pct,
    )
    return values


# Plain tool/skill/MCP fields: one row per key, evaluated by parse_field_table.
# Fields with logic (list/tuple normalisers, set membership, `or` defaults, nested
# configs) are parsed in parse_tool_fields.
_TOOL_FIELDS: dict[str, Callable[[Any], Any]] = {
    "skills_bundled_root": _as_nullable_string,
    "skills_user_root": _as_nullable_string,
    "skills_project_root": _as_nullable_string,
    "tools_enabled": partial(_as_bool, default=True),
    "tools_glob_enabled": partial(_as_bool, default=True),
    "tools_grep_enabled": partial(_as_bool, default=True),
    "tools_edit_file_enabled": partial(_as_bool, default=True),
    "tools_delete_file_enabled": partial(_as_bool, default=True),
    "tools_move_file_enabled": partial(_as_bool, default=True),
    "tools_lsp_enabled": partial(_as_bool, default=True),
    "tools_distill_enabled": partial(_as_bool, default=True),
    "tool_call_reliability_net_enabled": partial(_as_bool, default=True),
    "electron_tool_bridge_enabled": partial(_as_bool, default=False),
    "tools_worktree_enabled": partial(_as_bool, default=False),
    "tools_subagents_enabled": partial(_as_bool, default=True),
    "tools_automations_enabled": partial(_as_bool, default=False),
    "tools_workspace_present_enabled": partial(_as_bool, default=False),
    "tools_preview_test_enabled": partial(_as_bool, default=False),
    "tools_browser_use_enabled": partial(_as_bool, default=False),
    "tools_run_view_enabled": partial(_as_bool, default=False),
    "tools_computer_use_enabled": partial(_as_bool, default=False),
    "tools_verify_enabled": partial(_as_bool, default=False),
    "tools_image_generate_enabled": partial(_as_bool, default=False),
    "tools_home_enabled": partial(_as_bool, default=False),
    "tools_task_board_enabled": partial(_as_bool, default=False),
    "tools_project_notes_enabled": partial(_as_bool, default=False),
    "tools_session_directory_enabled": partial(_as_bool, default=False),
    "tools_primary_settings_enabled": partial(_as_bool, default=False),
    "tools_primary_chat_manage_enabled": partial(_as_bool, default=False),
    "tools_primary_chat_placement_enabled": partial(_as_bool, default=False),
    "tools_primary_app_view_enabled": partial(_as_bool, default=False),
    "tools_primary_chat_export_enabled": partial(_as_bool, default=False),
    "tools_terminal_enabled": partial(_as_bool, default=False),
    "tools_primary_schedules_enabled": partial(_as_bool, default=False),
    "tools_primary_digests_enabled": partial(_as_bool, default=False),
    "tools_next_step_enabled": partial(_as_bool, default=False),
    "tools_memory_enabled": partial(_as_bool, default=True),
    "tools_conversations_enabled": partial(_as_bool, default=True),
    "tools_rich_files_enabled": partial(_as_bool, default=True),
    "tools_knowledge_enabled": partial(_as_bool, default=False),
    "tools_wikipedia_enabled": partial(_as_bool, default=False),
    "tools_shell_enabled": partial(_as_bool, default=False),
    "tools_confirm_side_effects": partial(_as_bool, default=True),
    "tools_web_enabled": partial(_as_bool, default=False),
    "tools_image_read_enabled": partial(_as_bool, default=False),
    "tools_todo_enabled": partial(_as_bool, default=False),
    "tools_connections_enabled": partial(_as_bool, default=True),
    "tools_workspace_manifest_enabled": partial(_as_bool, default=False),
    "repo_delta_resume_enabled": partial(_as_bool, default=False),
    "model_identity_overlay_enabled": partial(_as_bool, default=True),
    "session_environment_overlay_enabled": partial(_as_bool, default=True),
    # Default ON since the W1 flip gate (frozen-corpus live eval pass,
    # 2026-08-28); the config key remains the kill switch.
    "tool_result_envelope_enabled": partial(_as_bool, default=True),
    "interrupted_turn_receipts_overlay_enabled": partial(_as_bool, default=True),
    "tools_python_runtime_enabled": partial(_as_bool, default=False),
    "tools_python_runtime_interpreter": _as_nullable_string,
    "tools_python_runtime_root": _as_nullable_string,
    "tools_python_runtime_bundled_python": _as_nullable_string,
    "tools_python_runtime_wheelhouse_dir": _as_nullable_string,
    "tools_dataset_enabled": partial(_as_bool, default=True),
    "tools_web_searxng_url": _as_nullable_string,
    "tools_web_search_provider_keys": _as_string_mapping,
    "tools_web_rate_limit_per_min": partial(
        _as_bounded_int, default=30, min_value=1, max_value=300
    ),
    "tools_web_max_fetch_bytes": partial(
        _as_bounded_int, default=1_048_576, min_value=1024, max_value=10_485_760
    ),
    "tools_web_allow_private_addresses": partial(_as_bool, default=False),
    "tools_web_allow_loopback": partial(_as_bool, default=False),
    "tools_max_search_file_bytes": partial(
        _as_bounded_int, default=2_097_152, min_value=1024, max_value=10_485_760
    ),
    "tools_max_edit_file_bytes": partial(
        _as_bounded_int, default=2_097_152, min_value=1024, max_value=10_485_760
    ),
    "skills_bundled_enabled": partial(_as_bool, default=True),
    "skills_user_enabled": partial(_as_bool, default=True),
    "tools_load_skill_enabled": partial(_as_bool, default=True),
    "skills_project_enabled": partial(_as_bool, default=True),
    "mcp_sse_enabled": partial(_as_bool, default=False),
}


def parse_tool_fields(raw_config: dict[str, Any]) -> dict[str, Any]:
    """The tool/skill/MCP ``RuntimeConfig`` keyword arguments, before policy overrides."""
    values = parse_field_table(raw_config, _TOOL_FIELDS)
    raw_skills_disabled_ids = raw_config.get("skills_disabled_ids")
    skills_disabled_ids = tuple(
        dict.fromkeys(
            item.strip()
            for item in raw_skills_disabled_ids
            if isinstance(item, str) and item.strip()
        )
    )[:256] if isinstance(raw_skills_disabled_ids, (list, tuple)) else ()
    raw_skills_auto_index = _as_non_empty_string(raw_config.get("skills_auto_index"))
    skills_auto_index = (
        raw_skills_auto_index if raw_skills_auto_index in {"auto", "on", "off"} else "auto"
    )
    knowledge_roots = _normalize_knowledge_roots(raw_config.get("knowledge_roots"))
    semantic_catalog = parse_semantic_catalog_config(
        raw_config.get("semantic_catalog"), api_key=raw_config.get("semantic_catalog_api_key")
    )
    wikipedia = parse_wikipedia_config(raw_config.get("wikipedia"))
    if wikipedia is None:
        values["tools_wikipedia_enabled"] = False
    conversation_index = parse_conversation_index_config(raw_config.get("conversation_index"))
    tool_policy_snapshot = _normalize_tool_policy_snapshot(raw_config.get("tool_policy_snapshot"))
    tools_web_search_provider = (
        _as_non_empty_string(raw_config.get("tools_web_search_provider")) or "duckduckgo"
    )
    # Parsed with the raw SSE flag: the desktop sandbox override in config.py
    # clears mcp_sse_enabled afterwards without re-filtering these rows.
    mcp_servers = _parse_mcp_servers(
        raw_config.get("mcp_servers"),
        sse_enabled=values["mcp_sse_enabled"],
    )

    values.update(
        knowledge_roots=knowledge_roots,
        semantic_catalog=semantic_catalog,
        wikipedia=wikipedia,
        conversation_index=conversation_index,
        tool_policy_snapshot=tool_policy_snapshot,
        tools_web_search_provider=tools_web_search_provider,
        skills_disabled_ids=skills_disabled_ids,
        skills_auto_index=skills_auto_index,
        mcp_servers=mcp_servers,
    )
    return values
