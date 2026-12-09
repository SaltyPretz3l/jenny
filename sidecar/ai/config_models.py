"""Pure-data RuntimeConfig and related MCP, tool-policy, and fallback structures."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any

from sidecar.ai.engines.provider_descriptor_v6 import ProviderDescriptorError, validate_model_id
from sidecar.ai.local_subagent_endpoint import LocalSubagentEngine
from sidecar.ai.personality import DEFAULT_ASSISTANT_NAME, DEFAULT_PERSONALITY_BASE_PROMPT
from sidecar.ai.tools.tool_search import DEFAULT_AUTO_TOOL_SEARCH_PERCENTAGE

# Engines that run a cloud frontier model. Resource limits key off the ACTIVE
# (post-fallback) engine, never the requested one.
CLOUD_ENGINE_TYPES = frozenset({"chatgpt", "codex-cli", "api-provider"})


def is_cloud_engine_type(engine_type: object) -> bool:
    return str(engine_type or "").strip().lower() in CLOUD_ENGINE_TYPES

SYSTEM_PROMPT_DEFAULT = DEFAULT_PERSONALITY_BASE_PROMPT
# The valid auto-compact ratio range, for the initialize config and for
# context.set_auto_compact_ratio alike (token_budget.py caps the result at 0.93).
AUTO_COMPACT_RATIO_MIN = 0.1
AUTO_COMPACT_RATIO_MAX = 0.99
# Token-budget defaults (token_budget.py re-exports them): compact at 90% of the window and,
# however high a ratio is set, never within two points of the 95% error line.
TOKEN_BUDGET_ERROR_RATIO = 0.95
AUTO_COMPACT_RATIO_DEFAULT = 0.90
AUTO_COMPACT_RATIO_CAP = round(TOKEN_BUDGET_ERROR_RATIO - 0.02, 4)
API_PROVIDER_DEFAULT_COMPACT_TOKENS = 200_000  # row 166 D3
# Row 166 P2b: a per-model compaction point in tokens. The floor leaves room for history
# beside the tool schemas (about 30k-40k tokens with every tool on); lockstep with
# services/shell-config-compaction-tuning.js.
COMPACT_TOKENS_MIN = 65_536
COMPACT_TOKENS_MAX = 10_000_000
MAX_SUBAGENT_PREFERRED_MODELS = 16
_API_PROVIDER_MODEL_PREFIX = "api-provider/"
_API_PROVIDER_INSTANCE_RE = re.compile(r"[a-z][a-z0-9-]{1,31}\Z")


def _valid_api_provider_model(value: Any) -> bool:
    """A full ``api-provider/<instance>/<model>`` id; the model id may itself hold ``/``."""
    if not isinstance(value, str) or not value.startswith(_API_PROVIDER_MODEL_PREFIX):
        return False
    instance, separator, model = value[len(_API_PROVIDER_MODEL_PREFIX):].partition("/")
    if not separator or not _API_PROVIDER_INSTANCE_RE.fullmatch(instance):
        return False
    try:
        validate_model_id(model)
    except ProviderDescriptorError:
        return False
    return True


def normalize_subagent_routing(value: Any) -> dict[str, dict[str, Any]]:
    """Bound user preferences; model availability is validated at task execution."""
    if not isinstance(value, dict):
        return {}
    result: dict[str, dict[str, Any]] = {}
    efforts = {"", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max"}
    for provider in ("chatgpt", "codex-cli", "api-provider"):
        prefix = r"(?:codex-cli/)?" if provider == "codex-cli" else ""
        pattern = re.compile(prefix + r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
        valid_id = _valid_api_provider_model if provider == "api-provider" else pattern.fullmatch
        row = value.get(provider)
        if not isinstance(row, dict):
            continue
        model = row.get("defaultModel", "")
        effort = row.get("defaultEffort", "")
        preferred = row.get("preferredModels", [])
        allowed = row.get("allowedModels", [])
        maximum = row.get("maxEffort", "")
        if (
            set(row) - {
                "defaultModel", "defaultEffort", "preferredModels", "allowedModels", "maxEffort"
            }
            or not isinstance(model, str) or (model and not valid_id(model))
            or not isinstance(effort, str) or effort not in efforts
            or not isinstance(maximum, str) or maximum not in efforts - {"default"}
            or not isinstance(allowed, list) or len(allowed) > MAX_SUBAGENT_PREFERRED_MODELS
            or any(not isinstance(item, str) or not valid_id(item) for item in allowed)
            or not isinstance(preferred, list) or len(preferred) > MAX_SUBAGENT_PREFERRED_MODELS
            or any(not isinstance(item, str) or not valid_id(item) for item in preferred)
        ):
            continue
        result[provider] = {
            "defaultModel": model, "defaultEffort": effort,
            "preferredModels": list(dict.fromkeys(preferred)),
            "allowedModels": list(dict.fromkeys(allowed)), "maxEffort": maximum,
        }
    return result

SYSTEM_PROMPT_MINIMAL = (
    "You are an AI assistant operating through Jenny. Follow the user's request "
    "and the runtime, workspace, and tool instructions below."
)
SYSTEM_PROMPT_PROFILE_AUTO = "auto"
SYSTEM_PROMPT_PROFILE_COMPANION = "companion"
SYSTEM_PROMPT_PROFILE_MINIMAL = "minimal"


def resolve_system_prompt_profile(engine_type: str, requested_profile: str) -> str:
    """Resolve the effective prompt profile for one configured engine.

    ChatGPT-subscription models always use the lean profile. This keys off the
    provider route rather than a model-name prefix, so a locally served model
    with a GPT-like name keeps the local companion defaults.
    """
    if str(engine_type or "").strip().lower() in {"chatgpt", "api-provider"}:
        return SYSTEM_PROMPT_PROFILE_MINIMAL
    normalized = str(requested_profile or "").strip().lower()
    if normalized == SYSTEM_PROMPT_PROFILE_MINIMAL:
        return SYSTEM_PROMPT_PROFILE_MINIMAL
    return SYSTEM_PROMPT_PROFILE_COMPANION


def uses_minimal_system_prompt(config: object) -> bool:
    return (
        resolve_system_prompt_profile(
            str(getattr(config, "engine_type", "") or ""),
            str(getattr(config, "system_prompt_profile", SYSTEM_PROMPT_PROFILE_AUTO) or ""),
        )
        == SYSTEM_PROMPT_PROFILE_MINIMAL
    )


@dataclass(frozen=True)
class MCPServerAuth:
    """Auth configuration for a remote (sse/http) MCP server.

    ``token`` and ``client_secret`` are in-memory only and MUST NOT be
    logged, echoed in error messages, or otherwise surfaced verbatim.
    ``__repr__`` is overridden so accidental logging (str/repr/dataclass
    repr) never leaks the literal secret values.
    """

    kind: str = "bearer"  # "bearer" | "oauth_client_credentials"
    token: str | None = None  # resolved bearer/PAT (in-memory only)
    token_url: str | None = None  # client-credentials only
    client_id: str | None = None
    client_secret: str | None = None
    scope: str | None = None

    def __repr__(self) -> str:
        token_repr = "'***'" if self.token else "None"
        client_secret_repr = "'***'" if self.client_secret else "None"
        return (
            "MCPServerAuth("
            f"kind={self.kind!r}, "
            f"token={token_repr}, "
            f"token_url={self.token_url!r}, "
            f"client_id={self.client_id!r}, "
            f"client_secret={client_secret_repr}, "
            f"scope={self.scope!r})"
        )


@dataclass(frozen=True)
class MCPServerConfig:
    name: str
    transport: str
    command: str | None = None
    args: tuple[str, ...] = ()
    url: str | None = None
    request_timeout_seconds: float = 30.0
    # None is internal-only for native desktop tools; external config remains bounded.
    memory_limit_mb: int | None = 512
    max_processes: int = 5
    max_open_files: int = 256
    cpu_warning_seconds: float = 30.0
    init_timeout_seconds: float = 30.0
    auth: MCPServerAuth | None = None
    # True only for servers known to honor MCP notifications/cancelled by
    # aborting the in-flight tool (the first-party builtin server). The stdio
    # transport then cancels cooperatively instead of terminating the process.
    cooperative_cancel: bool = False
    approved_tools_digest: str | None = None
    # Non-secret per-row configuration added to the scrubbed stdio child env
    # (add-only; reserved and secret-like keys never parse).
    env: tuple[tuple[str, str], ...] = ()
    inspect_timeout_seconds: float = 15.0
    # Owner decision 9 (row 53): approved tools whose server claims readOnlyHint,
    # and neither openWorldHint nor destructiveHint, register as not side-effecting.
    read_only_auto_allow: bool = False


@dataclass(frozen=True)
class FallbackModelConfig:
    engine_type: str
    model: str
    max_context_tokens: int | None = None


@dataclass(frozen=True)
class ToolPolicyRuleMatch:
    """Match conditions for a tool-policy rule.

    Mirrors the Electron-side ``services/tools/tool-policy-evaluator.js``
    rule shape. Fields are ``None`` when the matcher is not constrained on
    that dimension.
    """

    tool_id: str | None = None
    action: str | None = None
    tool_family: str | None = None
    source_kind: str | None = None
    mode: tuple[str, ...] = ()
    path_prefix: str | None = None
    mcp_server: str | None = None
    # Row 103: a run_command rule for one program + subcommand (any arguments)
    # or one exact command; see sidecar/ai/tools/command_prefix.py.
    command_prefix: str | None = None
    command_exact: str | None = None


@dataclass(frozen=True)
class ToolPolicyRule:
    """One ordered entry in the policy rule list."""

    id: str
    decision: str  # 'auto' | 'ask' | 'deny'
    reason: str
    match: ToolPolicyRuleMatch


@dataclass(frozen=True)
class ToolPolicySnapshot:
    """Immutable per-run snapshot of the Electron-owned tool policy.

    Threaded through ``buildManagedSidecarConfig`` on init/refresh so retries,
    subagents, and automations all see the same policy that was in force when
    the parent ``chat.send`` started. The Electron-side
    ``ToolPermissionStore.getSnapshot()`` produces the JSON payload that
    ``RuntimeConfig.tool_policy_snapshot`` is built from.
    """

    version: int = 1
    legacy_policies: tuple[tuple[str, str], ...] = ()
    rules: tuple[ToolPolicyRule, ...] = ()

    @classmethod
    def empty(cls) -> "ToolPolicySnapshot":
        return cls()

    def legacy_decision_for(self, tool_name: str) -> str | None:
        for name, decision in self.legacy_policies:
            if name == tool_name:
                return decision
        return None


@dataclass(frozen=True)
class SemanticCatalogConfig:
    """Validated ``semantic_catalog`` block (row 41); ``None`` on RuntimeConfig when off."""

    enabled: bool
    db_path: str
    base_url: str
    model_key: str
    query_template: str
    document_template: str
    dims: int = 0
    api_key: str | None = field(default=None, repr=False)


@dataclass(frozen=True)
class ConversationIndexConfig:
    """Validated ``conversation_index`` block (row 58 W4); ``None`` on RuntimeConfig when off."""

    enabled: bool
    db_path: str


@dataclass(frozen=True)
class RuntimeConfig:
    engine_type: str = "mock"
    model: str = "mock-v1"
    # Desktop is unchanged by default.  Server mode is accepted only with the
    # exact host execution policy version validated by sidecar.ai.host_policy.
    host_mode: str = "desktop"
    host_execution_policy_version: int | None = None
    host_execution_worker_enabled: bool = False
    # Independent desktop command-execution policy.  ``None`` preserves the
    # ordinary desktop surface; version 1 delegates foreground commands to the
    # Electron sandbox bridge and closes every other executable route.
    desktop_execution_policy_version: int | None = None
    # Row 106: where a sandboxed command runs ("copy" or "synced"); only the run_command
    # description reads it. Policy stays version 1 either way.
    desktop_command_workspace: str = "copy"
    context_length: int | None = None
    # Explicit user choice, applied after model-family profile defaults.
    context_length_override: int | None = None
    ollama_models_dir: str | None = None
    ollama_request_timeout_seconds: int = 300
    # Owner opt-out of the no-silent-pull rule: load_model may download a missing model.
    ollama_allow_auto_pull: bool = False
    # Replay engine (deterministic scripted streams for agentic GUI testing).
    replay_script_path: str | None = None
    replay_delay_ms: float | None = None
    codex_cli_enabled: bool = False
    codex_cli_command: str | None = None
    codex_cli_runtime_root: str | None = None
    codex_cli_models: tuple[str, ...] = ()
    codex_cli_request_timeout_seconds: int = 300
    codex_cli_auth_ready: bool = False
    codex_cli_auth_reason: str | None = None
    chatgpt_access_token: str | None = None
    openai_compatible_api_key: str | None = field(default=None, repr=False)
    # Row 78 API-key provider: the admitted-at-build descriptor, the limits
    # Electron resolved for the selected model, and the brokered key.
    api_provider_descriptor: dict[str, Any] | None = None
    api_provider_model_limits: dict[str, Any] | None = None
    api_provider_key: str | None = field(default=None, repr=False)
    # Row 179: the validated ``{"id": short model id, "limits": {...}}`` rows of the
    # selected instance's enabled models; ids and limits only, never a key.
    api_provider_subagent_models: tuple[dict[str, Any], ...] = ()
    # Row 166 P2a: the Anthropic transport's prompt-cache lifetime, "5m" or "1h" (D2: 1h),
    # set on the system breakpoints and the top-level field together.
    api_provider_cache_ttl: str = "1h"
    # Row 179: the ready local server a cloud primary's delegate children may
    # run on (model "local"); its brokered key hides from repr.
    local_subagent_engine: LocalSubagentEngine | None = None
    managed_prefill_progress: bool = False
    # Opt-in llama.cpp ``json_schema`` response_format for a ResponseFormat that
    # carries a schema. Electron sets it only for the managed llama-server; any
    # other OpenAI-compatible server keeps ``json_object``.
    json_schema_response_format: bool = False
    chatgpt_account_id: str | None = None
    chatgpt_model_catalog: tuple[dict[str, Any], ...] = ()
    chatgpt_base_url: str | None = None
    tools_execution_timeout_seconds: float = 120.0
    # Lockstep with config.py and renderer/shared/engine-tuning-schema.js.
    max_loop_wall_seconds: float = 7200.0
    max_loop_iterations: int = 8
    max_chat_loop_iterations: int = 300
    max_task_loop_iterations: int = 300
    max_sub_agent_loop_iterations: int = 60
    max_sub_agent_concurrency: int = 1
    max_cloud_sub_agent_concurrency: int = 3
    max_budget_usd: float | None = None
    chunk_inactivity_seconds: float = 120.0
    chunk_inactivity_seconds_is_override: bool = False
    # Separate, longer grace for the FIRST streamed chunk only. The first chunk
    # also covers a model (re)load into VRAM, which on local hardware can take
    # longer than the between-token inactivity window and emits no output. Once
    # any chunk has arrived the model is alive and ``chunk_inactivity_seconds``
    # governs every subsequent wait unchanged.
    model_load_grace_seconds: float = 300.0
    assistant_identity: dict[str, str] | None = None
    assistant_name: str = DEFAULT_ASSISTANT_NAME
    api_url: str | None = None
    system_prompt_profile: str = SYSTEM_PROMPT_PROFILE_AUTO
    system_prompt: str = SYSTEM_PROMPT_DEFAULT
    mode: str = "chat"
    temperature: float = 0.7
    max_tokens: int = 16384
    max_inline_payload_bytes: int = 65_536
    # Token-budget overrides — each None means "use module default in token_budget.py".
    # See docs/operations/resource-budgets.md § "Token budget constants".
    token_budget_reserved_for_summary: int | None = None
    token_budget_tool_overhead: int | None = None
    token_budget_warning_ratio: float | None = None
    token_budget_auto_compact_ratio: float | None = None
    # Per-model override map: {model_id: ratio}. A model id missing from the map
    # falls back to token_budget_auto_compact_ratio (global), then the module
    # default in token_budget.py. Row 206 C26: the running sidecar's ONE live
    # map. The parser always makes one (empty when none was sent); every
    # dataclasses.replace copy of this config shares it, context.set_auto_compact_ratio
    # updates it in place, and a background worker's payload is built from it.
    token_budget_auto_compact_ratio_by_model: dict[str, float] = field(default_factory=dict)
    # Row 166 P2b: per-model compaction point in whole-prompt tokens, {model_id: tokens}; the
    # lower of this point and the ratio's wins. An api-provider model with no entry takes
    # 200,000 (D3); other engines have no token point unless one is set.
    token_budget_auto_compact_tokens_by_model: dict[str, int] = field(default_factory=dict)
    # Custom compaction summarization prompt override. Unset falls back to the
    # hardcoded FULL_COMPACTION_PROMPT in compaction_prompts.py.
    compaction_custom_prompt: str | None = None
    generation_profiles_by_model: dict[str, dict[str, float | int]] | None = None
    reasoning_effort: str = ""
    session_start_date: str = ""
    safety_mode: str = "normal"
    auto_approve_streak_cap: int = 250
    ui_language: str = "en"
    use_24_hour_time: bool = False
    # Which diagram language the system prompt teaches: short, full or mermaid.
    drawing_instructions: str = "short"
    tools_enabled: bool = True
    tools_glob_enabled: bool = True
    tools_grep_enabled: bool = True
    tools_edit_file_enabled: bool = True
    tools_delete_file_enabled: bool = True
    tools_move_file_enabled: bool = True
    tools_lsp_enabled: bool = True
    tools_distill_enabled: bool = True
    tool_call_reliability_net_enabled: bool = True
    electron_tool_bridge_enabled: bool = False
    tools_worktree_enabled: bool = False
    tools_subagents_enabled: bool = True
    tools_automations_enabled: bool = False
    tools_workspace_present_enabled: bool = False
    tools_preview_test_enabled: bool = False
    tools_browser_use_enabled: bool = False
    tools_run_view_enabled: bool = False
    tools_computer_use_enabled: bool = False
    tools_verify_enabled: bool = False
    tools_image_generate_enabled: bool = False
    tools_home_enabled: bool = False
    tools_task_board_enabled: bool = False
    tools_project_notes_enabled: bool = False
    tools_session_directory_enabled: bool = False
    tools_primary_settings_enabled: bool = False
    tools_primary_chat_manage_enabled: bool = False
    tools_primary_chat_placement_enabled: bool = False
    tools_primary_app_view_enabled: bool = False
    tools_primary_chat_export_enabled: bool = False
    tools_terminal_enabled: bool = False
    tools_primary_schedules_enabled: bool = False
    tools_primary_digests_enabled: bool = False
    tools_next_step_enabled: bool = False
    tools_memory_enabled: bool = True
    tools_conversations_enabled: bool = True
    tools_rich_files_enabled: bool = True
    tools_knowledge_enabled: bool = False
    # Absolute paths of user-registered knowledge folders (Electron-validated;
    # the knowledge tools re-validate containment on every access).
    knowledge_roots: tuple[str, ...] = ()
    # Semantic catalog index settings; the embedder key arrives as the
    # ``semantic_catalog_api_key`` secret and lives only inside this object.
    semantic_catalog: SemanticCatalogConfig | None = None
    # Derived past-chat index (conversations_search); Electron sends the path.
    conversation_index: ConversationIndexConfig | None = None
    tool_policy_snapshot: ToolPolicySnapshot | None = None
    tools_shell_enabled: bool = False
    tools_confirm_side_effects: bool = True
    tools_web_enabled: bool = False
    tools_image_read_enabled: bool = False
    tools_todo_enabled: bool = False
    tools_workspace_manifest_enabled: bool = False
    repo_delta_resume_enabled: bool = False
    model_identity_overlay_enabled: bool = True
    session_environment_overlay_enabled: bool = True
    tool_result_envelope_enabled: bool = True
    interrupted_turn_receipts_overlay_enabled: bool = True
    tools_python_runtime_enabled: bool = False
    tools_python_runtime_timeout_seconds: int = 30
    tools_python_runtime_max_memory_mb: int = 512
    tools_python_runtime_interpreter: str | None = None
    tools_python_runtime_root: str | None = None
    tools_python_runtime_bundled_python: str | None = None
    tools_python_runtime_wheelhouse_dir: str | None = None
    tools_git_timeout_seconds: float = 20.0
    tool_search_mode: str = "standard"
    tool_search_auto_threshold_pct: int = DEFAULT_AUTO_TOOL_SEARCH_PERCENTAGE
    tools_web_search_provider: str = "duckduckgo"
    tools_web_searxng_url: str | None = None
    tools_web_search_provider_keys: dict[str, str] | None = None
    tools_web_rate_limit_per_min: int = 30
    tools_web_max_fetch_bytes: int = 1_048_576
    tools_web_allow_private_addresses: bool = False
    # Loopback only (127.0.0.0/8, ::1, localhost) for search providers and MCP
    # sse/token URLs; fetch_url ignores it. The private flag implies it.
    tools_web_allow_loopback: bool = False
    tools_max_search_file_bytes: int = 2_097_152
    tools_max_edit_file_bytes: int = 2_097_152
    max_tools_per_turn: int = 500
    max_web_tool_calls_per_turn: int = 100
    max_code_intelligence_tool_calls_per_turn: int = 50
    max_tool_calls_per_session: int = 10_000
    # Cloud-engine loop profile (see sidecar/ai/routing/iteration_limits.py).
    # These are the widened counterparts of the resource-discipline knobs above,
    # selected only when the ACTIVE (post-fallback) engine is a cloud frontier
    # engine. Every other engine — and any cloud engine that fell back to
    # `mock` — keeps the local values.
    cloud_max_chat_loop_iterations: int = 300
    cloud_max_task_loop_iterations: int = 300
    cloud_max_loop_wall_seconds: float = 28_800.0
    cloud_max_tools_per_turn: int = 500
    cloud_max_tool_calls_per_session: int = 10_000
    cloud_max_web_tool_calls_per_turn: int = 100
    cloud_tools_execution_timeout_seconds: float = 1_800.0
    tools_workspace_root: str | None = None
    # A rootless server host whose built-in worker binds request roots only
    # directly under this folder; None is no boundary. Validated in config.parse_runtime_config.
    hosted_root_boundary: str | None = None
    # The Windows hosted file tools switch (W14, E9); only with a boundary.
    hosted_win32_files: bool = False
    agent_workspace_root: str | None = None
    electron_state_root: str | None = None
    electron_shell_config_path: str | None = None
    electron_sessions_path: str | None = None
    owned_process_ledger_path: str | None = None
    electron_tool_permissions_path: str | None = None
    skills_bundled_root: str | None = None
    skills_user_root: str | None = None
    skills_project_root: str | None = None
    skills_bundled_enabled: bool = True
    skills_user_enabled: bool = True
    skills_project_enabled: bool = True
    skills_disabled_ids: tuple[str, ...] = ()
    skills_auto_index: str = "auto"
    # Read-only skill-content loader for the scoped skill index above. See
    # sidecar/ai/tools/builtins/skills.py; default-on, matching the other
    # always-available builtin read tools (tools_distill_enabled et al.).
    tools_load_skill_enabled: bool = True
    tools_connections_enabled: bool = True
    mcp_servers: tuple[MCPServerConfig, ...] = ()
    mcp_sse_enabled: bool = False
    memory_db_path: str | None = None
    # Hybrid (lexical + vector) memory recall, row 58 W4; also needs the
    # semantic catalog's embedder. JENNY_ENABLE_MEMORY_HYBRID_RECALL=1 turns it on.
    memory_hybrid_recall_enabled: bool = False
    background_runtime_root: str | None = None
    operation_ledger_root: str | None = None
    diagnostics_log_level: str = "info"
    diagnostics_capture_mode: str = "redacted"
    # Electron threads the user's crash-reporting consent so sidecar-side
    # telemetry (none today) can honor it; accepting the key also keeps it out
    # of the ai.config.unknown_keys drift warning on every managed launch.
    crash_reporting_opt_in: bool = False
    fallback_models: tuple[FallbackModelConfig, ...] = ()
    feature_flags: dict[str, bool] | None = None
    app_profile: str = ""
    resolved_app_profile_family: str = ""
    resolved_app_profile_variant: str = ""
    resolved_app_profile_temperature: float | None = None
    resolved_app_profile_top_k: int | None = None
    resolved_app_profile_top_p: float | None = None
    resolved_app_profile_min_p: float | None = None
    resolved_app_profile_presence_penalty: float | None = None
    resolved_app_profile_repeat_penalty: float | None = None
    resolved_app_profile_reasoning_parser_start: str = ""
    resolved_app_profile_reasoning_parser_end: str = ""
    resolved_app_profile_prompt_addendum: str = ""
    resolved_app_profile_thinking_sampler: dict[str, float | int] | None = None
    resolved_app_profile_instruct_sampler: dict[str, float | int] | None = None
    resolved_app_profile_max_output_tokens: int | None = None
    resolved_app_profile_thinking_token_headroom: int | None = None
    resolved_user_max_output_tokens: int | None = None

    def __post_init__(self) -> None:
        effective_profile = resolve_system_prompt_profile(
            self.engine_type,
            self.system_prompt_profile,
        )
        object.__setattr__(self, "system_prompt_profile", effective_profile)
        if (
            effective_profile == SYSTEM_PROMPT_PROFILE_MINIMAL
            and self.system_prompt == SYSTEM_PROMPT_DEFAULT
        ):
            object.__setattr__(self, "system_prompt", SYSTEM_PROMPT_MINIMAL)


def resolve_auto_compact_ratio(config: Any, *, model_id: str | None) -> float:
    """Resolve the auto-compact ratio for the active model.

    Precedence: per-model entry in ``token_budget_auto_compact_ratio_by_model``
    > ``token_budget_auto_compact_ratio`` (existing global override)
    > ``AUTO_COMPACT_RATIO_DEFAULT`` (module default). The result is capped at
    ``AUTO_COMPACT_RATIO_CAP`` so auto-compact never meets the error threshold.
    """
    def valid_ratio(value: Any) -> float | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        normalized = float(value)
        in_range = AUTO_COMPACT_RATIO_MIN <= normalized <= AUTO_COMPACT_RATIO_MAX
        return normalized if math.isfinite(normalized) and in_range else None

    normalized_model_id = str(model_id or "").strip()
    by_model = getattr(config, "token_budget_auto_compact_ratio_by_model", None)
    if normalized_model_id and isinstance(by_model, dict):
        per_model = valid_ratio(by_model.get(normalized_model_id))
        if per_model is not None:
            return min(per_model, AUTO_COMPACT_RATIO_CAP)
    global_ratio = valid_ratio(getattr(config, "token_budget_auto_compact_ratio", None))
    if global_ratio is not None:
        return min(global_ratio, AUTO_COMPACT_RATIO_CAP)
    return AUTO_COMPACT_RATIO_DEFAULT


def resolve_auto_compact_tokens(config: Any, *, model_id: str | None) -> int | None:
    """The compaction point in whole-prompt tokens, or None for the ratio alone.

    Precedence: a per-model entry in ``token_budget_auto_compact_tokens_by_model`` (range-
    checked by the config parser) > 200,000 on the ``api-provider`` engine (row 166 D3) > None.
    """
    model = str(model_id or "").strip()
    by_model = getattr(config, "token_budget_auto_compact_tokens_by_model", None)
    entry = by_model.get(model) if model and isinstance(by_model, dict) else None
    if isinstance(entry, int) and not isinstance(entry, bool) and entry > 0:
        return entry
    if str(getattr(config, "engine_type", "") or "").strip() == "api-provider":
        return API_PROVIDER_DEFAULT_COMPACT_TOKENS
    return None
