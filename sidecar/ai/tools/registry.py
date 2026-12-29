"""Tool registry definitions."""

from __future__ import annotations

import importlib
import sys
from dataclasses import dataclass, field
from typing import Any, Callable, cast

from sidecar.ai.execution_policy import filter_desktop_tool_bindings
from sidecar.ai.host_policy import filter_host_tool_bindings
from sidecar.ai.tools.assembly import ToolAssemblyContext, assemble_tool_contract
from sidecar.ai.tools.builtins.settings import (
    configure_filesystem_tools,
    configure_git_tools,
    configure_grep_search,
    configure_shell_security,
)
from sidecar.ai.tools.builtins.skills import configure_skill_tool, load_skill_tool
from sidecar.ai.tools.catalog import (
    BUILTIN_MCP_SERVER_NAME,
    BUILTIN_MCP_SURFACE,
    bool_config_flag,
    build_tool_catalog,
    manifest_platform_supported,
)
from sidecar.ai.tools.contracts import ToolHandlerResult
from sidecar.ai.tools.distill import configure_distill
from sidecar.ai.tools.tool_call_healing import configure_tool_call_healing
from sidecar.ai.tools.workspace import WorkspaceGuard

ToolHandler = Callable[[dict[str, object], WorkspaceGuard], str | ToolHandlerResult]


def lazy_tool_handlers() -> tuple[Any, ...]:
    """Canonical discovery for frozen imports and import-only self-checks."""
    return tuple(value for value in globals().values()
                 if callable(value) and hasattr(value, "lazy_target"))


def _lazy_tool_handler(module_name: str, handler_name: str) -> ToolHandler:
    resolved: ToolHandler | None = None

    def resolve() -> ToolHandler:
        nonlocal resolved
        if resolved is None:
            module = importlib.import_module(module_name)
            resolved = cast(ToolHandler, getattr(module, handler_name))
        return resolved

    def invoke(
        arguments: dict[str, object],
        workspace: WorkspaceGuard,
    ) -> str | ToolHandlerResult:
        return resolve()(arguments, workspace)

    # The target is now a STRING pair, so a typo in either half would surface as a
    # failure on first tool use rather than an ImportError at startup -- and these
    # handler modules are documented as deferred in check_sidecar_reachability.py,
    # which silences the gate that used to catch exactly that. `resolve` is exposed
    # so a test can force every binding to resolve without executing a handler.
    invoke.resolve = resolve  # type: ignore[attr-defined]
    invoke.lazy_target = (module_name, handler_name)  # type: ignore[attr-defined]
    return invoke


create_artifact_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.artifacts", "create_artifact_tool"
)
delete_file_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.delete_file", "delete_file_tool"
)
move_file_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.move_file", "move_file_tool"
)
edit_file_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.edit_file", "edit_file_tool")
propose_change_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.propose_change", "propose_change_tool"
)
read_file_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.filesystem", "read_file_tool")
list_dir_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.filesystem_listing", "list_dir_tool"
)
write_file_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.filesystem", "write_file_tool")
git_status_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.git_ops", "git_status_tool")
git_log_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.git_ops", "git_log_tool")
git_diff_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.git_ops", "git_diff_tool")
git_show_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.git_ops", "git_show_tool")
report_findings_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.review_findings", "report_findings_tool"
)
glob_files_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.glob_files", "glob_files_tool")
grep_search_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.grep_search", "grep_search_tool"
)
run_command_tool = _lazy_tool_handler("sidecar.ai.tools.builtins.shell", "run_command_tool")
check_background_job_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.shell", "check_background_job_tool"
)
stop_background_job_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.shell", "stop_background_job_tool"
)
run_temp_script_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.temp_script", "run_temp_script_tool"
)
workspace_change_baseline_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.worktree_change_tracking",
    "workspace_change_baseline_tool",
)
workspace_change_delta_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.worktree_change_tracking",
    "workspace_change_delta_tool",
)
knowledge_search_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.knowledge.search", "knowledge_search_tool"
)
knowledge_view_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.knowledge.view", "knowledge_view_tool"
)
knowledge_exec_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.knowledge.exec_ops", "knowledge_exec_tool"
)
wiki_search_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.wikipedia.handlers", "wiki_search_tool"
)
wiki_read_tool = _lazy_tool_handler(
    "sidecar.ai.tools.builtins.wikipedia.handlers", "wiki_read_tool"
)


@dataclass(frozen=True)
class ToolDefinition:
    name: str
    side_effecting: bool
    handler: ToolHandler
    input_schema: dict[str, Any] = field(default_factory=dict)


def build_tool_bindings(
    *,
    config: Any | None = None,
    include_shell: bool | None = None,
    configure: bool = True,
) -> dict[str, ToolHandler]:
    """Bind the builtin handlers *config* enables.

    ``configure=False`` only computes the binding set: it skips every
    ``configure_*`` call, which would otherwise reset process-global tool
    settings (healing, distill, shell security, ...) to *config*.
    """
    shell_enabled = (
        include_shell
        if include_shell is not None
        else bool_config_flag(config, "tools_shell_enabled", default=False)
    )
    if configure:
        _configure_tool_settings(config)

    bindings: dict[str, ToolHandler] = {
        "read_file": read_file_tool,
        "list_dir": list_dir_tool,
        "git_status": git_status_tool,
        "git_log": git_log_tool,
        "git_diff": git_diff_tool,
        "git_show": git_show_tool,
        "report_findings": report_findings_tool,
        "workspace_change_baseline": workspace_change_baseline_tool,
        "workspace_change_delta": workspace_change_delta_tool,
        "write_file": write_file_tool,
        "create_artifact": create_artifact_tool,
    }
    _add_file_operation_bindings(bindings, config=config)
    _add_runtime_feature_bindings(
        bindings,
        config=config,
        shell_enabled=shell_enabled,
        configure=configure,
    )
    _add_knowledge_bindings(
        bindings,
        config=config,
        enabled=bool_config_flag(config, "tools_knowledge_enabled", default=False),
        configure=configure,
    )
    _add_wikipedia_bindings(
        bindings,
        config=config,
        enabled=bool_config_flag(config, "tools_wikipedia_enabled", default=False),
        configure=configure,
    )
    return filter_desktop_tool_bindings(
        filter_host_tool_bindings(bindings, config),
        config,
    )


def _configure_tool_settings(config: Any | None) -> None:
    configure_grep_search(config)
    configure_filesystem_tools(config)
    configure_git_tools(config)
    configure_distill(config)
    configure_tool_call_healing(config)
    configure_skill_tool(config)
    from sidecar.ai.feature_flags import normalize_feature_flags

    raw_flags = (
        config.get("feature_flags", {})
        if isinstance(config, dict)
        else getattr(config, "feature_flags", {})
    )
    configure_shell_security(normalize_feature_flags(raw_flags or {}))


def _add_file_operation_bindings(
    bindings: dict[str, ToolHandler],
    *,
    config: Any | None,
) -> None:
    if bool_config_flag(config, "tools_glob_enabled", default=True):
        bindings["glob_files"] = glob_files_tool
    if bool_config_flag(config, "tools_grep_enabled", default=True):
        bindings["grep_search"] = grep_search_tool
    if bool_config_flag(config, "tools_edit_file_enabled", default=True):
        bindings["edit_file"] = edit_file_tool
        # Plan Plus: suggestions validate with edit_file's matching, so they share
        # its flag; the manifest's propose_mode_only keeps them out of other modes.
        bindings["propose_change"] = propose_change_tool
    if bool_config_flag(config, "tools_delete_file_enabled", default=True):
        bindings["delete_file"] = delete_file_tool
    if bool_config_flag(config, "tools_move_file_enabled", default=True):
        bindings["move_file"] = move_file_tool


def _add_runtime_feature_bindings(
    bindings: dict[str, ToolHandler],
    *,
    config: Any | None,
    shell_enabled: bool,
    configure: bool = True,
) -> None:
    if shell_enabled:
        bindings["run_command"] = run_command_tool
        bindings["run_temp_script"] = run_temp_script_tool
        bindings["check_background_job"] = check_background_job_tool
        bindings["stop_background_job"] = stop_background_job_tool
    if bool_config_flag(config, "tools_web_enabled", default=False):
        from sidecar.ai.tools.builtins.web import (
            configure_web_tools,
            fetch_url_tool,
            web_search_tool,
        )

        if configure:
            configure_web_tools(config)
        bindings["web_search"] = web_search_tool
        bindings["fetch_url"] = fetch_url_tool
    # The manifest's availability.platforms is the single platform source.
    if manifest_platform_supported("python_execute") and bool_config_flag(
        config,
        "tools_python_runtime_enabled",
        default=False,
    ):
        from sidecar.ai.tools.builtins.python_runtime import (
            configure_python_runtime,
            python_execute_tool,
        )

        if configure:
            configure_python_runtime(config)
        bindings["python_execute"] = python_execute_tool
    # Row 238: the dataset tools use the managed Python runtime, not the
    # python_execute flag; they are read-only and on by default.
    if manifest_platform_supported("dataset_query") and bool_config_flag(
        config,
        "tools_dataset_enabled",
        default=True,
    ):
        from sidecar.ai.tools.builtins.dataset import (
            configure_dataset_tools,
            dataset_inspect_tool,
            dataset_query_tool,
        )

        if configure:
            configure_dataset_tools(config)
        bindings["dataset_inspect"] = dataset_inspect_tool
        bindings["dataset_query"] = dataset_query_tool
    if bool_config_flag(config, "tools_todo_enabled", default=False):
        from sidecar.ai.tools.builtins.todo import todo_read_tool, todo_write_tool

        bindings["todo_write"] = todo_write_tool
        bindings["todo_read"] = todo_read_tool
    if bool_config_flag(config, "tools_connections_enabled", default=True):
        from sidecar.ai.tools.builtins.connections import (
            build_connections_tool,
        )

        bindings["connections_list"] = build_connections_tool(config)
    if bool_config_flag(config, "tools_workspace_manifest_enabled", default=False):
        from sidecar.ai.tools.builtins.workspace_manifest_tool import (
            workspace_manifest_read_tool,
        )

        bindings["workspace_manifest_read"] = workspace_manifest_read_tool
    if bool_config_flag(config, "tools_load_skill_enabled", default=True):
        bindings["load_skill"] = load_skill_tool


def _add_knowledge_bindings(
    bindings: dict[str, ToolHandler],
    *,
    config: Any | None,
    enabled: bool,
    configure: bool = True,
) -> None:
    if not configure:
        if enabled:
            bindings["knowledge_search"] = knowledge_search_tool
            bindings["knowledge_view"] = knowledge_view_tool
            bindings["knowledge_exec"] = knowledge_exec_tool
        return
    from sidecar.ai.semantic.runtime import configure_semantic_catalog
    from sidecar.ai.semantic.vectors import configure_vector_matrix_cache
    from sidecar.ai.tools.builtins.knowledge.roots import (
        configure_knowledge_tools,
    )

    configure_semantic_catalog(config)
    if config is not None:
        is_mapping = isinstance(config, dict)
        configure_vector_matrix_cache(
            config.get("feature_flags") if is_mapping else getattr(config, "feature_flags", None)
        )
    if not enabled:
        # Reset module state so a flag flip never leaves stale roots behind.
        configure_knowledge_tools(None)
        return
    # knowledge_view reuses the rich-file inspectors through injection; the
    # adapters return structured dependency-missing results themselves, so no
    # importability gating is needed here (unlike _add_rich_file_bindings,
    # which would otherwise advertise standalone tools that cannot run).
    from sidecar.ai.tools.builtins.rich_files.document import (
        document_inspect_tool,
    )
    from sidecar.ai.tools.builtins.rich_files.notebook import (
        notebook_inspect_tool,
    )
    from sidecar.ai.tools.builtins.rich_files.pdf import pdf_inspect_tool
    from sidecar.ai.tools.builtins.rich_files.presentation import (
        presentation_inspect_tool,
    )
    from sidecar.ai.tools.builtins.rich_files.spreadsheet import (
        spreadsheet_inspect_tool,
    )

    configure_knowledge_tools(
        config,
        rich_adapters={
            "pdf": pdf_inspect_tool,
            "document": document_inspect_tool,
            "spreadsheet": spreadsheet_inspect_tool,
            "presentation": presentation_inspect_tool,
            "notebook": notebook_inspect_tool,
        },
    )
    bindings["knowledge_search"] = knowledge_search_tool
    bindings["knowledge_view"] = knowledge_view_tool
    bindings["knowledge_exec"] = knowledge_exec_tool


def _add_wikipedia_bindings(
    bindings: dict[str, ToolHandler],
    *,
    config: Any | None,
    enabled: bool,
    configure: bool = True,
) -> None:
    if not configure:
        if enabled:
            bindings["wiki_search"] = wiki_search_tool
            bindings["wiki_read"] = wiki_read_tool
        return
    if not enabled:
        # Reset only if the module was already loaded, keeping startup import-free while off.
        client_module = sys.modules.get("sidecar.ai.tools.builtins.wikipedia.client")
        if client_module is not None:
            client_module.configure_wikipedia_tools(None)
        return
    from sidecar.ai.tools.builtins.wikipedia.client import configure_wikipedia_tools

    configure_wikipedia_tools(config)
    bindings["wiki_search"] = wiki_search_tool
    bindings["wiki_read"] = wiki_read_tool


def build_default_registry(
    *,
    config: Any | None = None,
    include_shell: bool | None = None,
    configure: bool = True,
) -> dict[str, ToolDefinition]:
    bindings = build_tool_bindings(
        config=config, include_shell=include_shell, configure=configure
    )
    descriptors = build_tool_catalog(
        config=config,
        bound_names=bindings.keys(),
        bound_server_name=BUILTIN_MCP_SERVER_NAME,
    )
    contract = assemble_tool_contract(
        descriptors,
        ToolAssemblyContext(
            surface=BUILTIN_MCP_SURFACE,
            config=config,
            engine_supports_tool_calling=True,
            mode="assist",
            plan_mode=False,
            tool_preferences=None,
            resolution_context=None,
            workspace_root_present=True,
            enforce_mode_policy=False,
            enforce_request_preferences=False,
            include_deferred_tools=False,
        ),
    )
    registry: dict[str, ToolDefinition] = {}
    for entry in contract.entries:
        handler = bindings.get(entry.descriptor.name)
        if handler is None or not entry.descriptor.runtime_registered:
            continue
        registry[entry.descriptor.name] = ToolDefinition(
            name=entry.descriptor.name,
            side_effecting=entry.descriptor.side_effecting,
            handler=handler,
            input_schema=dict(entry.descriptor.input_schema),
        )
    return registry
