"""MCP server row policy shared by the config parser and the stdio containment.

Holds the per-row env key rules and the owner-disabled tool list parser. Imports
nothing from ``config`` or ``config_parsing`` (the parser imports this module).
"""

from __future__ import annotations

import re
from typing import Any

_MCP_ENV_KEY_PATTERN = re.compile(r"[A-Z][A-Z0-9_]{1,63}")
MCP_ENV_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
MCP_ENV_MAX_ENTRIES = 16
MCP_ENV_MAX_VALUE_CHARS = 1024
# Mirrors services/mcp-config-store.js (disabled_tools bounds).
MCP_DISABLED_TOOLS_MAX = 256
MCP_TOOL_NAME_MAX_CHARS = 128
_MCP_ENV_SECRET_MARKERS = ("TOKEN", "SECRET", "PASSWORD", "API_KEY", "PRIVATE")
# Runtime option/loader families: npm maps NPM_CONFIG_NODE_OPTIONS to NODE_OPTIONS
# for the processes it starts, so the whole family is reserved, not one name.
_MCP_ENV_RESERVED_PREFIXES = (
    "JENNY_", "XDG_", "PYTHON", "LD_", "DYLD_", "NODE_", "NPM_", "YARN_", "PNPM_", "COREPACK_",
    "JAVA_", "_JAVA_", "JDK_", "ELECTRON_", "PERL", "RUBY", "DOTNET_",
)
_MCP_ENV_RESERVED_MARKERS = ("PATH", "OPTIONS", "OPTS")
_MCP_ENV_RESERVED_KEYS = frozenset({
    "PATHEXT", "PYTHONIOENCODING", "PYTHONUNBUFFERED", "OPENBLAS_NUM_THREADS", "TESSDATA_PREFIX",
    "SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
    "HOMEDRIVE", "HOMEPATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL",
    "NODE_OPTIONS", "NODE_PATH", "WINDIR", "AUTHORIZATION",
    "PROGRAMDATA", "ALLUSERSPROFILE", "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMW6432",
    "COMMONPROGRAMFILES", "COMMONPROGRAMW6432", "PUBLIC",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION", "OS", "COMPUTERNAME", "USERNAME", "USERDOMAIN",
})


def mcp_env_key_rejection(key: str) -> str | None:
    """Return why a per-row MCP env key is refused, or ``None`` when allowed.

    Mirrors ``services/mcp-config-store.js``: keys the stdio containment sets or
    passes through and loader/interpreter controls are reserved; secret-like
    names are refused because secrets never travel in plaintext config.
    """
    if any(marker in key.upper() for marker in _MCP_ENV_SECRET_MARKERS):
        return "plaintext_secret"
    if _MCP_ENV_KEY_PATTERN.fullmatch(key) is None:
        return "env_invalid"
    if (
        any(marker in key for marker in _MCP_ENV_RESERVED_MARKERS)
        or key in _MCP_ENV_RESERVED_KEYS
        or key.startswith(_MCP_ENV_RESERVED_PREFIXES)
    ):
        return "reserved_env_key"
    return None


def parse_mcp_disabled_tools(value: Any) -> tuple[str, ...]:
    """Tool names an owner switched off; invalid entries are ignored, the list is bounded."""
    names = {
        item
        for item in (value if isinstance(value, list) else [])
        if isinstance(item, str)
        and 0 < len(item) <= MCP_TOOL_NAME_MAX_CHARS
        and MCP_ENV_CONTROL_CHARS.search(item) is None
    }
    return tuple(sorted(names)[:MCP_DISABLED_TOOLS_MAX])
