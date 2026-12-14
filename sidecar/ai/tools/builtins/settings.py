"""Process-local mutable settings for builtin tool handlers.

Consolidated from ``filesystem_settings.py``, ``git_ops_settings.py``,
``grep_search_settings.py``, and ``shell_settings.py`` (row 235 W3.3).
Kept strictly free of sibling handler imports so ``sidecar.ai.tools.registry``
can apply configuration without pulling the handler graph onto startup.
"""

from __future__ import annotations

from typing import Any

# --- Filesystem settings ---
DEFAULT_MAX_EDIT_FILE_BYTES = 2_097_152

_FILESYSTEM_SETTINGS: dict[str, int | bool] = {
    "max_edit_file_bytes": DEFAULT_MAX_EDIT_FILE_BYTES,
    "image_read_enabled": False,
    "rich_files_enabled": False,
}

# --- Git settings ---
GIT_TIMEOUT_SECONDS = 20.0
MAX_GIT_TIMEOUT_SECONDS = 120.0

_timeout_seconds = GIT_TIMEOUT_SECONDS

# --- Grep search settings ---
DEFAULT_MAX_SEARCH_FILE_BYTES = 2_097_152
MIN_CONFIGURED_SEARCH_FILE_BYTES = 1024
MAX_CONFIGURED_SEARCH_FILE_BYTES = 10_485_760

_SEARCH_SETTINGS: dict[str, int | bool] = {
    "max_search_file_bytes": DEFAULT_MAX_SEARCH_FILE_BYTES,
    # Row 108: matches listed under one line per file.
    "grouped_output": True,
}

# --- Shell settings ---
_FEATURE_FLAGS: dict[str, bool] = {}


def _read_config_key(config: object | None, key: str, default: Any = None) -> Any:
    if config is None:
        return default
    if isinstance(config, dict):
        return config.get(key, default)
    return getattr(config, key, default)


def _extract_positive_int(config: object, key: str, *, default: int) -> int:
    value = _read_config_key(config, key, None)
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        candidate = int(value)
        return candidate if candidate > 0 else default
    return default


def configure_filesystem_tools(config: object | None) -> None:
    max_edit_file_bytes = DEFAULT_MAX_EDIT_FILE_BYTES
    image_read_enabled = False
    rich_files_enabled = False
    if config is not None:
        max_edit_file_bytes = _extract_positive_int(
            config,
            "tools_max_edit_file_bytes",
            default=DEFAULT_MAX_EDIT_FILE_BYTES,
        )
        image_read_enabled = bool(_read_config_key(config, "tools_image_read_enabled", False))
        rich_files_enabled = bool(_read_config_key(config, "tools_rich_files_enabled", False))
    _FILESYSTEM_SETTINGS["max_edit_file_bytes"] = max_edit_file_bytes
    _FILESYSTEM_SETTINGS["image_read_enabled"] = image_read_enabled
    _FILESYSTEM_SETTINGS["rich_files_enabled"] = rich_files_enabled


def _configured_git_timeout_seconds(config: object | None) -> float:
    value = _read_config_key(config, "tools_git_timeout_seconds", None)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return GIT_TIMEOUT_SECONDS
    return min(max(1.0, float(value)), MAX_GIT_TIMEOUT_SECONDS)


def configure_git_tools(config: object | None) -> None:
    global _timeout_seconds  # noqa: PLW0603 - process-local tool setting.
    _timeout_seconds = _configured_git_timeout_seconds(config)


def git_timeout_seconds() -> float:
    return _timeout_seconds


def configure_grep_search(config: Any | None) -> None:
    _SEARCH_SETTINGS["grouped_output"] = True
    value = _read_config_key(config, "tools_max_search_file_bytes", None)
    if (
        isinstance(value, int)
        and not isinstance(value, bool)
        and MIN_CONFIGURED_SEARCH_FILE_BYTES <= value <= MAX_CONFIGURED_SEARCH_FILE_BYTES
    ):
        _SEARCH_SETTINGS["max_search_file_bytes"] = value
        return
    _SEARCH_SETTINGS["max_search_file_bytes"] = DEFAULT_MAX_SEARCH_FILE_BYTES


def configure_shell_security(flags: dict[str, bool]) -> None:
    """Inject feature flags for shell security and git tracking.

    Replaces, never merges: a flag dropped from a config refresh must fall back
    to its default rather than keep the value an earlier config set. The dict
    object is mutated in place because ``shell`` imports it by reference.
    """

    _FEATURE_FLAGS.clear()
    _FEATURE_FLAGS.update(flags)


def default_on_feature_enabled(name: str) -> bool:
    """A default-ON builtin flag (row 60): only an explicit ``False`` disables it."""

    return _FEATURE_FLAGS.get(name, True) is not False
