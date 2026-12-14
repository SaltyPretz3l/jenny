"""Feature flag constants and helpers for sidecar runtime behavior."""

from __future__ import annotations

from typing import Any, Mapping

FEATURE_SKILLS_SYSTEM = "skills_system"
FEATURE_TOKEN_BUDGET = "token_budget"
FEATURE_CONTEXT_COMPACTION = "context_compaction"
FEATURE_API_RETRY = "api_retry"
FEATURE_PROMPT_CACHE = "prompt_cache"
FEATURE_TOOL_SEARCH = "tool_search"
FEATURE_SHELL_SECURITY = "shell_security"
FEATURE_STRICT_AUTO_RUN = "strict_auto_run"
FEATURE_GIT_TRACKING = "git_tracking"
FEATURE_CANONICAL_TURN_EVENTS = "canonical_turn_events"
FEATURE_RESOURCE_DISCIPLINE = "resource_discipline"
# Row 96: live test-run progress for run_command; JENNY_ENABLE_TEST_PROGRESS=0 turns it off.
FEATURE_TEST_PROGRESS = "test_progress"
# Row 138: live output tail for a running background command;
# JENNY_ENABLE_BACKGROUND_LIVE_OUTPUT=0 turns it off.
FEATURE_BACKGROUND_LIVE_OUTPUT = "background_live_output"
# Sketch blocks: the prompt teaches the sketch grammar instead of Mermaid;
# JENNY_ENABLE_SKETCH_BLOCKS=0 puts the Mermaid line back.
FEATURE_SKETCH_BLOCKS = "sketch_blocks"
# Row 230 O4: a chat reopened after its prompt cache expired stubs old tool output in the
# model's copy; JENNY_ENABLE_CONTEXT_COLD_TRIM=0 sends every tool result whole.
FEATURE_CONTEXT_COLD_TRIM = "context_cold_trim"
# Row 230 Wave 3: OpenAI-family requests carry a per-conversation prompt_cache_key;
# JENNY_ENABLE_PROMPT_CACHE_KEY=0 stops sending it.
FEATURE_PROMPT_CACHE_KEY = "prompt_cache_key"
# Row 102: read-only run_command calls skip the approval card;
# JENNY_ENABLE_READ_ONLY_COMMANDS=0 turns it off.
FEATURE_READ_ONLY_COMMANDS = "read_only_commands"
# Row 224 C4/C8b: edit_file / write_file results list the written file's errors from the
# editor's language servers (the router asks Electron); JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS=0
# turns it off.
FEATURE_LSP_EDIT_DIAGNOSTICS = "lsp_edit_diagnostics"
# Row 220: edit_file / write_file results say when the written Python or JSON file does not
# parse (builtins/syntax_check.py); JENNY_ENABLE_EDIT_SYNTAX_CHECK=0 turns it off.
FEATURE_EDIT_SYNTAX_CHECK = "edit_syntax_check"
# Row 236 W2.4: vector search keeps its packed matrix between searches
# (sidecar/ai/semantic/vectors.py); JENNY_ENABLE_VECTOR_MATRIX_CACHE=0 turns it off.
FEATURE_VECTOR_MATRIX_CACHE = "vector_matrix_cache"
# Row 236 W4.3: checkpoint snapshots over 256 KiB are stored gzipped (.bak.gz) by the
# builtin tool subprocess; JENNY_ENABLE_BACKUP_GZIP=0 writes plain .bak again.
FEATURE_BACKUP_GZIP = "backup_gzip"
# Row 214 S3/Q7: read_file, grep_search and glob_files leave out a project's .env and key
# files, and a write or edit of one returns no hunks; JENNY_ENABLE_SENSITIVE_PATH_GUARD=0
# reads and shows them as before.
FEATURE_SENSITIVE_PATH_GUARD = "sensitive_path_guard"
# Default-on flags the builtin tool subprocess consumes; forwarded on its argv.
BUILTIN_DEFAULT_ON_FLAGS = (
    FEATURE_TEST_PROGRESS,
    FEATURE_BACKGROUND_LIVE_OUTPUT,
    FEATURE_VECTOR_MATRIX_CACHE,
    FEATURE_BACKUP_GZIP,
    FEATURE_SENSITIVE_PATH_GUARD,
    FEATURE_EDIT_SYNTAX_CHECK,
)


def normalize_feature_flags(value: Any) -> dict[str, bool]:
    if not isinstance(value, dict):
        return {}

    normalized: dict[str, bool] = {}
    for raw_key, raw_value in value.items():
        if not isinstance(raw_key, str):
            continue
        key = raw_key.strip().lower()
        if not key or not isinstance(raw_value, bool):
            continue
        normalized[key] = raw_value
    return normalized


def is_feature_flag_enabled(flags: Mapping[str, bool], name: str) -> bool:
    key = name.strip().lower()
    if not key:
        return False
    return flags.get(key, False)


def is_default_on_flag_enabled(flags: Mapping[str, bool] | None, name: str) -> bool:
    """Read a default-ON flag: only an explicit ``False`` turns it off."""
    if not isinstance(flags, Mapping):
        return True
    return flags.get(name.strip().lower(), True) is not False


def _default_on_in_config(config: Any, name: str) -> bool:
    """A default-ON flag read from a config mapping or a config object."""
    if isinstance(config, Mapping):
        return is_default_on_flag_enabled(config.get("feature_flags"), name)
    return is_default_on_flag_enabled(getattr(config, "feature_flags", None), name)


def context_cold_trim_enabled(config: Any) -> bool:
    """Whether a cold chat's old tool output is stubbed; ``config`` is a mapping or an object."""
    return _default_on_in_config(config, FEATURE_CONTEXT_COLD_TRIM)


def prompt_cache_key_enabled(config: Any) -> bool:
    """Whether OpenAI-family requests carry ``prompt_cache_key``; a mapping or an object.

    Turning prompt caching off turns the key off too (row 230 audit L2).
    """
    return _default_on_in_config(config, FEATURE_PROMPT_CACHE_KEY) and _default_on_in_config(
        config, FEATURE_PROMPT_CACHE
    )


def lsp_edit_diagnostics_enabled(config: Any) -> bool:
    """Whether edit results carry language-server errors; ``config`` is a mapping or an object."""
    return _default_on_in_config(config, FEATURE_LSP_EDIT_DIAGNOSTICS)


def read_only_commands_enabled(config: Any) -> bool:
    """Whether read-only ``run_command`` calls skip approval (and run in Plan/Propose).

    Default ON; needs the shell tool and never applies to a hosted (``server``) host.
    ``config`` is a mapping or a config object.
    """
    def _get(key: str, default: Any) -> Any:
        if isinstance(config, Mapping):
            return config.get(key, default)
        return getattr(config, key, default)

    return (
        is_default_on_flag_enabled(_get("feature_flags", None), FEATURE_READ_ONLY_COMMANDS)
        and _get("tools_shell_enabled", True) is not False
        and _get("host_mode", "desktop") != "server"
    )


def is_resource_discipline_enabled(flags: Mapping[str, bool] | None) -> bool:
    if not isinstance(flags, Mapping):
        return True
    return flags.get(FEATURE_RESOURCE_DISCIPLINE, True)
