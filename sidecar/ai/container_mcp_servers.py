"""Builtin MCP server argv assembly, extracted from container.py.

The builtin-tools subprocess rebuilds its config entirely from argv, so this
module is the single place the parent process serializes tool config -- every
value here must be resolved in the PARENT (config, feature flags, the
sanctioned env overrides in sidecar.ai.config) because the subprocess spawns
with a scrubbed minimal environment.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from sidecar.ai.config import (
    MCPServerConfig,
    RuntimeConfig,
    resolve_operation_ledger_root,
)
from sidecar.ai.execution_policy import BUILTIN_MCP_SERVER_NAME, desktop_policy_is_enforced
from sidecar.ai.feature_flags import (
    BUILTIN_DEFAULT_ON_FLAGS,
    FEATURE_GIT_TRACKING,
    FEATURE_SHELL_SECURITY,
    is_default_on_flag_enabled,
    is_feature_flag_enabled,
)
from sidecar.ai.host_policy import host_policy_is_enforced

# Job-object ceilings for the builtin tool server when an execution policy
# applies. The media budget covers RapidOCR (measured 1253 MiB peak commit for
# two scanned pages) with headroom for a three-page request.
BUILTIN_MEMORY_LIMIT_MB = 512
BUILTIN_MEDIA_MEMORY_LIMIT_MB = 2048
BUILTIN_NATIVE_DESKTOP_MAX_PROCESSES = 128


def _argv_safe_url(raw_url: str | None) -> str:
    """Strip userinfo from argv URLs; malformed credentialed URLs become empty."""
    if not raw_url:
        return ""
    try:
        parts = urlsplit(raw_url)
        username, password = parts.username, parts.password
        if username is None and password is None:
            return raw_url
        hostname, port = parts.hostname, parts.port
    except ValueError:
        return ""
    authority = f"[{hostname}]" if hostname and ":" in hostname else hostname or ""
    if port is not None:
        authority = f"{authority}:{port}"
    return urlunsplit((parts.scheme, authority, parts.path, parts.query, parts.fragment))


def _fail_soft_hostname(raw_url: str | None) -> str:
    try:
        return urlsplit(raw_url or "").hostname or ""
    except ValueError:
        return ""


def _workspace_recovery_version_root(electron_state_root: str | None) -> str:
    return (
        str(Path(electron_state_root) / "workspace-recovery" / "v1")
        if electron_state_root
        else ""
    )


def _skill_scope_mcp_args(config: RuntimeConfig) -> list[str]:
    """Forward the skill scope roots load_skill needs to reach outside the workspace.

    load_skill is the only tool that can reach the bundled/user/project skill
    scope roots the context builder advertises (see
    sidecar/ai/tools/builtins/skills.py) -- WorkspaceGuard confines every other
    tool to the tools workspace root, which those scope roots live outside of.
    Roots are paths, not secrets, so argv delivery matches --knowledge-root;
    forwarding is unconditional (unlike knowledge roots) because the tool
    itself is default-on.
    """
    args = [
        "--load-skill-enabled",
        "1" if config.tools_load_skill_enabled else "0",
        "--skill-bundled-root",
        config.skills_bundled_root or "",
        "--skill-bundled-enabled",
        "1" if config.skills_bundled_enabled else "0",
        "--skill-user-root",
        config.skills_user_root or "",
        "--skill-user-enabled",
        "1" if config.skills_user_enabled else "0",
        "--skill-project-root",
        config.skills_project_root or "",
        "--skill-project-enabled",
        "1" if config.skills_project_enabled else "0",
    ]
    for skill_id in config.skills_disabled_ids:
        args.extend(["--skill-disabled-id", skill_id])
    args.extend(["--skill-auto-index", config.skills_auto_index])
    return args


def _host_policy_mcp_args(config: RuntimeConfig) -> list[str]:
    return [
        "--host-mode",
        config.host_mode,
        "--host-execution-policy-version",
        "" if config.host_execution_policy_version is None else str(
            config.host_execution_policy_version
        ),
    ]


def _desktop_policy_mcp_args(config: RuntimeConfig) -> list[str]:
    return [
        "--desktop-execution-policy-version",
        ""
        if config.desktop_execution_policy_version is None
        else str(config.desktop_execution_policy_version),
    ]


def _connection_mcp_args(config: RuntimeConfig) -> list[str]:
    if host_policy_is_enforced(config) or desktop_policy_is_enforced(config):
        return []
    return [
        token
        for server in config.mcp_servers
        if server.transport != "stdio"
        for token in (
            "--connections-mcp-server",
            server.name,
            server.transport,
            _fail_soft_hostname(server.url),
        )
    ]


def _knowledge_mcp_args(config: RuntimeConfig) -> list[str]:
    args = ["--knowledge-enabled", "1" if config.tools_knowledge_enabled else "0"]
    if config.tools_knowledge_enabled:
        for knowledge_root in config.knowledge_roots:
            args.extend(["--knowledge-root", knowledge_root])
    args.extend(_semantic_catalog_mcp_args(config))
    return args


def _wikipedia_mcp_args(config: RuntimeConfig) -> list[str]:
    """Forward offline Wikipedia settings to the builtin tools subprocess (row 288)."""
    settings = config.wikipedia
    if not config.tools_wikipedia_enabled or settings is None or host_policy_is_enforced(config):
        return ["--wikipedia-enabled", "0"]
    return [
        "--wikipedia-enabled", "1",
        "--wikipedia-base-url", settings.base_url,
        "--wikipedia-book", settings.book,
        "--wikipedia-edition", settings.edition,
        "--wikipedia-wiki-host", settings.wiki_host,
    ]


def _semantic_catalog_mcp_args(config: RuntimeConfig) -> list[str]:
    """Forward the catalog reader settings knowledge_search needs (row 41).

    No key travels on argv: the embedder is loopback-only and unauthenticated,
    and the tools subprocess opens the index read-only.
    """
    settings = config.semantic_catalog
    if settings is None or not settings.enabled or settings.api_key:
        return []
    return [
        "--semantic-catalog-db", settings.db_path,
        "--semantic-catalog-url", settings.base_url,
        "--semantic-catalog-model-key", settings.model_key,
        "--semantic-catalog-query-template", settings.query_template,
        "--semantic-catalog-dims", str(settings.dims),
    ]


def _execution_policy_mcp_args(config: RuntimeConfig) -> list[str]:
    return [
        "--shell-enabled",
        (
            "0"
            if desktop_policy_is_enforced(config)
            else ("1" if config.tools_shell_enabled else "0")
        ),
        *_host_policy_mcp_args(config),
        *_desktop_policy_mcp_args(config),
    ]


def _diagnostics_mcp_args(config: RuntimeConfig) -> list[str]:
    log_level = config.diagnostics_log_level.strip().lower()
    capture_mode = config.diagnostics_capture_mode.strip().lower()
    return [
        "--diagnostics-log-level",
        log_level if log_level in {"debug", "info", "warn", "warning", "error"} else "info",
        "--diagnostics-capture-mode",
        capture_mode if capture_mode in {"redacted", "sanitized_snippets"} else "redacted",
    ]


def _builtin_feature_flag_args(feature_flags: dict[str, bool]) -> list[str]:
    """The feature flags the builtin subprocess consumes, as argv."""
    args = [
        "--shell-security-enabled",
        "1" if is_feature_flag_enabled(feature_flags, FEATURE_SHELL_SECURITY) else "0",
        "--git-tracking-enabled",
        "1" if is_feature_flag_enabled(feature_flags, FEATURE_GIT_TRACKING) else "0",
    ]
    # Row 60 default-on behaviour flags (kill switches, not guardrails).
    for flag in BUILTIN_DEFAULT_ON_FLAGS:
        enabled = is_default_on_flag_enabled(feature_flags, flag)
        args.extend([f"--{flag.replace('_', '-')}-enabled", "1" if enabled else "0"])
    return args


def _store_and_boundary_args(config: RuntimeConfig) -> list[str]:
    """The profile store roots, or with a root boundary, the boundary, the Windows
    switch when on, and no store: a boundary host keeps no copy of a root's text
    outside that root (no pre-change snapshot pool, no recovery journal)."""
    state_root = config.electron_state_root
    if config.hosted_root_boundary is None:
        snapshot_root = str(Path(state_root) / "workspace-snapshots") if state_root else ""
        return ["--pre-change-snapshot-root", snapshot_root,
                "--workspace-recovery-root", _workspace_recovery_version_root(state_root)]
    switch = ["--hosted-win32-files"] if config.hosted_win32_files else []
    return ["--hosted-root-boundary", config.hosted_root_boundary, *switch,
            "--pre-change-snapshot-root", "", "--workspace-recovery-root", ""]


def _default_mcp_servers(
    config: RuntimeConfig,
    workspace_root: Path | None,
) -> tuple[MCPServerConfig, ...]:
    args = ["--workspace-root"]
    if workspace_root is None:
        args.append("")
    else:
        args.append(str(workspace_root))
    args.extend(_store_and_boundary_args(config))
    args.extend(
        [
            # Resolved in THIS process so config (and the sanctioned env
            # override) reach the builtin server despite its scrubbed
            # subprocess environment.
            "--owned-process-ledger-path", config.owned_process_ledger_path or "",
            "--owned-process-owner-pid", str(os.getpid()),
            "--operation-ledger-root",
            str(resolve_operation_ledger_root(config)),
        ]
    )
    args.extend(_diagnostics_mcp_args(config))
    args.extend(_execution_policy_mcp_args(config))
    args.extend(["--glob-enabled", "1" if config.tools_glob_enabled else "0"])
    args.extend(["--grep-enabled", "1" if config.tools_grep_enabled else "0"])
    args.extend(["--edit-enabled", "1" if config.tools_edit_file_enabled else "0"])
    args.extend(["--delete-file-enabled", "1" if config.tools_delete_file_enabled else "0"])
    args.extend(["--move-file-enabled", "1" if config.tools_move_file_enabled else "0"])
    # Tool-output distillation lives in the builtin-tools subprocess. It must be
    # threaded explicitly because the subprocess rebuilds its config from argv.
    args.extend(["--distill-enabled", "1" if config.tools_distill_enabled else "0"])
    args.extend(_skill_scope_mcp_args(config))
    args.extend(["--web-enabled", "1" if config.tools_web_enabled else "0"])
    args.extend(["--web-rate-limit-per-min", str(config.tools_web_rate_limit_per_min)])
    args.extend(["--web-max-fetch-bytes", str(config.tools_web_max_fetch_bytes)])
    args.extend(
        [
            "--web-allow-private-addresses",
            "1" if config.tools_web_allow_private_addresses else "0",
        ]
    )
    args.extend(["--web-allow-loopback", "1" if config.tools_web_allow_loopback else "0"])
    args.extend(["--web-search-provider", config.tools_web_search_provider])
    # Forward the searxng endpoint so the subprocess provider can reach it, but
    # strip any embedded basic-auth userinfo first: argv is world-readable, so a
    # credential-bearing self-hosted URL must not leak there (same rule as the
    # provider API keys, which are never placed on argv at all).
    args.extend(["--web-searxng-url", _argv_safe_url(config.tools_web_searxng_url)])
    args.extend(["--image-read-enabled", "1" if config.tools_image_read_enabled else "0"])
    args.extend(["--max-search-file-bytes", str(config.tools_max_search_file_bytes)])
    args.extend(["--max-edit-file-bytes", str(config.tools_max_edit_file_bytes)])
    args.extend(
        [
            "--workspace-manifest-enabled",
            "1" if config.tools_workspace_manifest_enabled else "0",
        ]
    )
    args.extend(["--rich-files-enabled", "1" if config.tools_rich_files_enabled else "0"])
    args.extend(_knowledge_mcp_args(config))
    args.extend(_wikipedia_mcp_args(config))
    args.extend(
        [
            "--python-runtime-enabled", "1" if config.tools_python_runtime_enabled else "0",
            "--todo-enabled", "1" if config.tools_todo_enabled else "0",
            "--connections-enabled", "1" if config.tools_connections_enabled else "0",
            *_connection_mcp_args(config),
        ]
    )
    args.extend(
        [
            "--python-runtime-timeout-seconds",
            str(config.tools_python_runtime_timeout_seconds),
        ]
    )
    args.extend(
        [
            "--python-runtime-max-memory-mb",
            str(config.tools_python_runtime_max_memory_mb),
        ]
    )
    args.extend(["--python-runtime-interpreter", config.tools_python_runtime_interpreter or ""])
    args.extend(["--python-runtime-root", config.tools_python_runtime_root or ""])
    args.extend(
        [
            "--python-runtime-bundled-python",
            config.tools_python_runtime_bundled_python or "",
        ]
    )
    args.extend(
        [
            "--python-runtime-wheelhouse-dir",
            config.tools_python_runtime_wheelhouse_dir or "",
        ]
    )
    args.extend(
        [
            "--dataset-enabled", "1" if config.tools_dataset_enabled else "0",
            "--dataset-timeout-seconds", str(config.tools_dataset_timeout_seconds),
            "--dataset-max-memory-mb", str(config.tools_dataset_max_memory_mb),
            "--dataset-max-spill-gb", str(config.tools_dataset_max_spill_gb),
        ]
    )
    # SECURITY: run_command runs *inside* this subprocess, so the shell-security
    # command classifier and git-operation telemetry are inert unless their
    # feature flags cross the boundary. Forward the flags the subprocess
    # consumes as booleans (flag names, not secrets — argv-safe); anything else
    # stays behind the managed-config channel.
    args.extend(_builtin_feature_flag_args(config.feature_flags or {}))
    if getattr(sys, "frozen", False):
        command_args = ["--mcp-builtin-server", *args]
    else:
        command_args = ["-m", "sidecar.ai.mcp.builtin_server", *args]
    native_desktop = (
        config.host_mode == "desktop"
        and config.desktop_execution_policy_version is None
        and config.host_execution_policy_version is None
    )
    builtin_servers = (
        MCPServerConfig(
            name=BUILTIN_MCP_SERVER_NAME,
            transport="stdio",
            command=sys.executable,
            args=tuple(command_args),
            url=None,
            # The builtin server owns up to four concurrent tool subprocesses.
            # On Windows each one uses a bootstrap process before launching the
            # target, and Git for Windows may add a helper process.  The generic
            # five-process MCP ceiling therefore rejects valid Git calls with
            # ERROR_NOT_ENOUGH_QUOTA.  Keep the server bounded while accounting
            # for its documented nested-process topology. Native desktop
            # coding commands (test runners, builds) also inherit this job and
            # fan out many children; 16 broke a 12-worker test runner with
            # spawn UNKNOWN, so native desktop gets a larger bound.
            max_processes=(
                BUILTIN_NATIVE_DESKTOP_MAX_PROCESSES if native_desktop else 16
            ),
            # Native coding commands inherit this outer job. A server-sized
            # 512 MiB budget also caps compilers/editors and their children;
            # rich-file reads need the media budget because a RapidOCR page
            # read peaks above 1.2 GiB of committed memory (onnxruntime plus
            # the 300 dpi render) and would otherwise degrade to Tesseract.
            # Use OS memory availability for native desktop execution only;
            # managed Python retains its own inner resource limits.
            memory_limit_mb=(
                None if native_desktop
                else BUILTIN_MEDIA_MEMORY_LIMIT_MB
                if config.tools_rich_files_enabled or config.tools_image_read_enabled
                else BUILTIN_MEMORY_LIMIT_MB
            ),
            # First-party server honors notifications/cancelled by aborting the
            # in-flight tool's owned subprocess tree, so Stop cancels the
            # running command instead of terminating the whole tool server.
            cooperative_cancel=True,
        ),
    )
    if host_policy_is_enforced(config) or desktop_policy_is_enforced(config):
        return builtin_servers
    # A configured row never replaces the builtin server (the parser also drops the name).
    configured = (s for s in config.mcp_servers if s.name != BUILTIN_MCP_SERVER_NAME)
    return (*builtin_servers, *configured)
