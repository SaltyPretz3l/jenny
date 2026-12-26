"""Container wiring for sidecar AI subsystems."""

from __future__ import annotations

import logging
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Iterator

from sidecar.ai.config import (
    RuntimeConfig,
    parse_runtime_config,
    resolve_background_runtime_root,
    resolve_memory_db_path,
)
from sidecar.ai.container_lifecycle import (
    StackGenerationOwner,
    _close_engine,
    _close_replaced_stack,
    _close_stack_resource,
)
from sidecar.ai.container_mcp_connect import MCPConnectPlan, _replan_mcp_connect, _start_mcp_connect
from sidecar.ai.container_mcp_connect import _mcp_connect_plan as _build_mcp_connect_plan
from sidecar.ai.container_mcp_servers import (  # noqa: F401 - _argv_safe_url is a stable test re-export.
    _argv_safe_url,
    _default_mcp_servers,
)
from sidecar.ai.container_slots import (
    SECOND_SLOT,
    bound_slot,
    configure_second,
    retire_second_unless_current,
    slot_not_ready,
)
from sidecar.ai.container_slots import resolve_workspace_root as _resolve_workspace_root
from sidecar.ai.context.builder import ContextBuilder, SkillScope
from sidecar.ai.context.builder_skills import resolve_skill_scopes
from sidecar.ai.engines.base import BaseEngine
from sidecar.ai.engines.factory import create_engine
from sidecar.ai.execution_policy import (
    DesktopExecutionPolicyError,
    desktop_policy_is_enforced,
    desktop_sandbox_engine_reason,
)
from sidecar.ai.feature_flags import (
    FEATURE_SKILLS_SYSTEM,
    is_feature_flag_enabled,
)
from sidecar.ai.host_policy import host_policy_from_config, host_policy_is_enforced
from sidecar.ai.memory.service import MemoryService
from sidecar.ai.memory.store import MemoryStore
from sidecar.ai.memory.unavailable import UnavailableMemoryStore, open_memory_store
from sidecar.ai.model_profile_resolution import (  # noqa: F401 - stable test re-exports.
    _append_system_prompt_addendum,
    _apply_context_length_override,
    _apply_generation_profile,
    _canonical_model_id,
    _sync_engine_with_effective_config,
    apply_model_profile,
)
from sidecar.ai.personality import normalize_personality_base_prompt
from sidecar.ai.routing.iteration_limits import (
    effective_sub_agent_concurrency_budget,
    loop_profile_name,
)
from sidecar.ai.routing.router import AgentKernel
from sidecar.ai.routing.tool_observation import ToolObservationStore
from sidecar.ai.tools.tool_call_healing import (
    configure_tool_call_healing,
    default_tool_call_healing_enabled,
    restore_tool_call_healing_default,
)
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.harness_snapshot import HarnessSnapshotBuilder
from sidecar.runtime.monitor_manager import MonitorManager
from sidecar.runtime.provider_capability_profile import ProviderCapabilityProfileStore
from sidecar.runtime.subagent_slots import SubAgentSlotAllocator
from sidecar.runtime.subprocess_manager import SubprocessManager
from sidecar.runtime.turn_diagnostics import TurnDiagnosticsStore
from sidecar.runtime.worker_secrets import merge_config_secrets, split_config_secrets

logger = logging.getLogger(__name__)


def _create_mcp_client(**kwargs: Any) -> Any:
    # Transport implementations are needed at stack configuration, not import.
    from sidecar.ai.mcp.client import MCPClient as client_type

    return client_type(**kwargs)


if TYPE_CHECKING:
    from sidecar.ai.mcp.client import MCPClient
else:
    # Preserve the container's existing replaceable construction seam.
    MCPClient = _create_mcp_client


def _validate_desktop_execution_policy(config: RuntimeConfig) -> None:
    if not desktop_policy_is_enforced(config):
        return
    engine_reason = desktop_sandbox_engine_reason(config.engine_type)
    if engine_reason is not None:
        raise DesktopExecutionPolicyError(engine_reason)


def _parse_candidate_config(
    raw_config: Any,
    secrets: dict[str, Any] | None,
) -> tuple[RuntimeConfig, dict[str, Any], dict[str, Any]]:
    scrubbed, embedded = split_config_secrets(raw_config)
    effective_secrets = {**embedded, **(dict(secrets) if secrets else {})}
    config = parse_runtime_config(merge_config_secrets(scrubbed, effective_secrets))
    _validate_desktop_execution_policy(config)
    return config, scrubbed, effective_secrets


@dataclass(frozen=True)
class BrainStack:
    # ``raw_config`` is SECRET-FREE by construction (see
    # ``_build_candidate_stack``): it is copied wholesale into background-worker
    # payload files, which are plaintext on disk. Credentials live in
    # ``secrets`` and travel out-of-band over the worker's stdin pipe.
    raw_config: dict[str, Any]
    config: RuntimeConfig
    engine: BaseEngine
    router: AgentKernel
    memory_store: MemoryStore | UnavailableMemoryStore
    memory_service: MemoryService
    context_builder: ContextBuilder
    mcp_client: MCPClient
    harness_snapshot_builder: HarnessSnapshotBuilder
    turn_diagnostics: TurnDiagnosticsStore
    provider_capability_profiles: ProviderCapabilityProfileStore
    tool_observations: ToolObservationStore
    monitor_manager: MonitorManager
    sub_agent_slot_allocator: SubAgentSlotAllocator
    engine_fallback_from: str | None = None
    engine_fallback_reason: str | None = None
    secrets: dict[str, Any] = field(default_factory=dict)
    # Keys of the resources a later configure may reuse (container_reuse).
    reuse_keys: dict[str, Any] = field(default_factory=dict)


def _open_memory_service(
    config: RuntimeConfig,
    staged: ExitStack,
    reuse: Any,
) -> tuple[MemoryStore | UnavailableMemoryStore, MemoryService]:
    db_path = resolve_memory_db_path(config)
    store = reuse.reusable("memory_store", str(db_path))
    if store is None:
        store = open_memory_store(db_path, store_factory=MemoryStore)
        staged.callback(_close_stack_resource, "memory_store", store.close)
    return store, MemoryService(
        store, hybrid_recall_enabled=config.memory_hybrid_recall_enabled
    )


def _enforce_hosted_probe_policy(config: RuntimeConfig) -> RuntimeConfig:
    if host_policy_is_enforced(config) and config.defer_engine_probe:
        return replace(config, defer_engine_probe=False)
    return config


def _mcp_connect_plan(config: RuntimeConfig, workspace_root: Path | None) -> MCPConnectPlan:
    return _build_mcp_connect_plan(config, workspace_root, servers_builder=_default_mcp_servers)


def _sub_agent_slot_allocator_for_config(config: RuntimeConfig) -> SubAgentSlotAllocator:
    cloud_subagents = loop_profile_name(config) == "cloud"
    capacity = effective_sub_agent_concurrency_budget(config)
    return SubAgentSlotAllocator(
        max_active_sub_agents=capacity,
        max_sub_agents_per_parent=capacity if cloud_subagents else 1,
    )


def _resolve_skill_scopes(config: RuntimeConfig) -> tuple[SkillScope, ...]:
    return resolve_skill_scopes(config)


_BRAIN_CONTAINER_REQUEST_BOUNDARY_ALLOWED_ATTRS: frozenset[str] = frozenset(
    {
        "_host_policy_enforced",
        "_chat_workspace_session_messages",
        "_chat_workspace_session_handoff",
        "_desktop_execution_policy_enforced",
        "_desktop_execution_policy_invalid",
        "_desktop_execution_policy_latched",
        "_resource_ledger",
        "_second_generations",
        "_stack",
        "_stack_generations",
        "_subprocess_manager",
    }
)


class BrainContainer:
    def __init__(self, *, subprocess_manager: SubprocessManager | None = None) -> None:
        self._stack: BrainStack | None = None
        # Created by the first configure; it counts the generations sharing each resource.
        self._resource_ledger: Any = None
        # container_slots decides which of the two a request reads.
        self._stack_generations, self._second_generations = (
            StackGenerationOwner(lambda stack: _close_replaced_stack(stack, self._resource_ledger))
            for _slot in range(2)
        )
        # Request dispatch must not infer hosted policy from a stack that can be
        # absent while the first initialize or a generation replacement is in
        # progress. The hosted intent is latched before stack construction and
        # relaxed only after a desktop candidate publishes successfully.
        self._host_policy_enforced = False
        # Negotiated at initialize: whether chat.send may carry context rows
        # (attributed session messages). Closed until an initialize grants it.
        self._chat_workspace_session_messages = False
        # Same, for session_handoff context rows (a separate latch, own kind).
        self._chat_workspace_session_handoff = False
        self._desktop_execution_policy_enforced = False
        self._desktop_execution_policy_invalid = False
        self._desktop_execution_policy_latched = False
        self._subprocess_manager = subprocess_manager
        # The stack remains lazy so initialize builds heavy resources exactly once.

    def assert_request_boundary(
        self,
        *,
        marker: str,
        request_id: str | None = None,
        session_id: str | None = None,
    ) -> None:
        # BrainContainer is a process-global singleton; this tripwire catches
        # accidental per-request state that would leak across turns.
        unexpected = sorted(
            set(vars(self).keys()) - _BRAIN_CONTAINER_REQUEST_BOUNDARY_ALLOWED_ATTRS
        )
        if not unexpected:
            return
        log_event(
            logger,
            logging.ERROR,
            component="ai.container",
            event="ai.container.request_boundary_violation",
            message=(
                f"BrainContainer has unexpected attributes at {marker!r} boundary: "
                f"{unexpected}. Update the boundary allowlist or remove "
                f"the request-local state."
            ),
            status="failure",
            data={
                "marker": marker,
                "unexpected_attrs": unexpected,
            },
            request_id=request_id,
            session_id=session_id,
        )

    @contextmanager
    def request_boundary(
        self,
        marker: str,
        *,
        request_id: str | None = None,
        session_id: str | None = None,
    ) -> Iterator[None]:
        self.assert_request_boundary(
            marker=f"{marker}.enter",
            request_id=request_id,
            session_id=session_id,
        )
        try:
            yield
        finally:
            self.assert_request_boundary(
                marker=f"{marker}.exit",
                request_id=request_id,
                session_id=session_id,
            )

    def _build_candidate_stack(
        self,
        raw_config: Any,
        staged: ExitStack,
        *,
        secrets: dict[str, Any] | None = None,
        progress_callback: Callable[[dict[str, Any]], None] | None = None,
        load_failure_callback: Callable[[dict[str, Any]], None] | None = None,
    ) -> BrainStack:
        # Split HERE, not only at the initialize seam: headless
        # (`runtime/headless.py`) hands `configure` a config a user may have
        # legitimately inlined a token into. That path must keep working -- the
        # token is lifted, merged back for parsing, and kept out of raw_config.
        config, scrubbed, effective_secrets = _parse_candidate_config(raw_config, secrets)
        # The builtin MCP spawn and handshake run beside the engine probe, memory
        # open and context build; the plan is re-checked once the effective
        # config is known (container_mcp_connect).
        previous_stack = self._stack
        # A second stack shares the first one's client whole or builds its own: servers it adopted
        # would close under the first stack when the second is released.
        reuse_from = (
            None if previous_stack is None or bound_slot() == SECOND_SLOT
            else previous_stack.mcp_client
        )
        # Lazy: the reuse bookkeeping is configure-time only, so it stays off the import graph.
        from sidecar.ai.container_reuse import (
            ResourceLedger,
            ReusePlan,
            _with_ollama_load_context_length,
        )

        reuse = ReusePlan(previous_stack)
        self._resource_ledger = self._resource_ledger or ResourceLedger()
        early_plan = _mcp_connect_plan(config, _resolve_workspace_root(config))
        early_reuse = reuse.reusable_mcp(early_plan, final=False) is not None
        mcp_connect = (
            None
            if early_reuse
            else _start_mcp_connect(early_plan, staged, reuse_from, client_factory=MCPClient)
        )
        # Built BEFORE create_engine and threaded in: create_engine runs
        # `load_model`, which is the SOLE writer of capability profiles. When
        # this store was constructed afterwards and attached to an
        # already-loaded engine, every profile the load recorded was discarded
        # and `provider_capability_profiles_payload` -- exposed through the
        # `initialize` response and `harness.inspect` -- always returned [].
        provider_capability_profiles = ProviderCapabilityProfileStore()
        engine_config = _enforce_hosted_probe_policy(_with_ollama_load_context_length(config))
        progress: dict[str, Any] = (
            {} if progress_callback is None else {"progress_callback": progress_callback}
        )
        engine_selection = create_engine(
            engine_config, **progress, capability_profile_store=provider_capability_profiles
        )
        staged.callback(_close_engine, engine_selection.engine, "candidate cleanup")
        set_load_failure_listener = getattr(
            engine_selection.engine, "set_load_failure_listener", None,
        )
        if callable(set_load_failure_listener):
            set_load_failure_listener(load_failure_callback)
        turn_diagnostics = TurnDiagnosticsStore()
        if hasattr(engine_selection.engine, "set_turn_diagnostics_store"):
            engine_selection.engine.set_turn_diagnostics_store(turn_diagnostics)
        tool_observations = ToolObservationStore()
        if hasattr(engine_selection.engine, "set_tool_observation_store"):
            engine_selection.engine.set_tool_observation_store(tool_observations)
        # Phase 6: ``LoopRuntime`` sites read the audit store off the engine.
        engine_selection.engine._tool_observation_store = tool_observations  # type: ignore[attr-defined]

        config, resolved_profile = apply_model_profile(
            config,
            engine_type=engine_selection.engine_type,
            model=engine_selection.model,
        )
        if resolved_profile is not None:
            profile, variant = resolved_profile
            log_event(
                logger,
                logging.INFO,
                component="ai.container",
                event="ai.container.app_profile_resolved",
                message=(
                    f"Resolved app profile {profile.family!r} variant {variant.name!r} "
                    f"for engine {engine_selection.engine_type!r}."
                ),
                status="success",
                data={
                    "family": profile.family,
                    "variant": variant.name,
                    "engine": engine_selection.engine_type,
                    "model": engine_selection.model,
                    "parser_start": config.resolved_app_profile_reasoning_parser_start or None,
                    "parser_end": config.resolved_app_profile_reasoning_parser_end or None,
                },
            )

        system_prompt = normalize_personality_base_prompt(config.system_prompt)
        system_prompt = _append_system_prompt_addendum(
            system_prompt,
            config.resolved_app_profile_prompt_addendum,
        )
        effective_config = replace(
            config,
            engine_type=engine_selection.engine_type,
            model=engine_selection.model,
            system_prompt=system_prompt,
        )
        _sync_engine_with_effective_config(engine_selection.engine, effective_config)
        workspace_root = _resolve_workspace_root(effective_config)
        mcp_plan = _mcp_connect_plan(effective_config, workspace_root)
        shared_mcp = reuse.reusable_mcp(mcp_plan)
        mcp_connect = _replan_mcp_connect(
            mcp_connect, mcp_plan, staged, reuse_from, shared_mcp, client_factory=MCPClient
        )
        memory_store, memory_service = _open_memory_service(effective_config, staged, reuse)
        monitor_root = resolve_background_runtime_root(effective_config)
        monitor_manager = reuse.reusable("monitor_manager", str(monitor_root))
        if monitor_manager is None:
            monitor_manager = MonitorManager(runtime_root=monitor_root)
            staged.callback(_close_stack_resource, "monitor_manager", monitor_manager.close)
            monitor_manager.recover_stale_monitors()
        sub_agent_slot_allocator = _sub_agent_slot_allocator_for_config(effective_config)
        # Hosted tools may still use their explicitly configured filesystem
        # root, but that root must never become prompt/bootstrap context.
        context_builder = ContextBuilder(
            None if host_policy_is_enforced(effective_config) else workspace_root,
            skill_scopes=_resolve_skill_scopes(effective_config),
            disabled_skill_ids=effective_config.skills_disabled_ids,
            skills_system_enabled=is_feature_flag_enabled(
                effective_config.feature_flags or {},
                FEATURE_SKILLS_SYSTEM,
            ),
        )

        mcp_client = shared_mcp if mcp_connect is None else mcp_connect.result()
        effective_config = replace(
            effective_config,
            mcp_servers=mcp_plan.servers,
            agent_workspace_root=str(workspace_root) if workspace_root is not None else None,
        )

        # The tool-call reliability net is enabled for this main router process in
        # configure(); build_tool_bindings only runs in the builtin-tools subprocess.
        router = AgentKernel(
            config=effective_config,
            engine=engine_selection.engine,
            mcp_client=mcp_client,
            context_builder=context_builder,
            memory_store=memory_service,
            harness_snapshot_provider=None,
            monitor_manager=monitor_manager,
        )
        harness_snapshot_builder = HarnessSnapshotBuilder(
            config=effective_config,
            router=router,
            engine=engine_selection.engine,
            mcp_client=mcp_client,
            memory_store=memory_store,
            context_builder=context_builder,
            turn_diagnostics=turn_diagnostics,
            provider_capability_profiles=provider_capability_profiles,
            tool_observations=tool_observations,
        )
        router.set_harness_snapshot_provider(harness_snapshot_builder.inspect)

        return BrainStack(
            raw_config=scrubbed,
            secrets=effective_secrets,
            config=effective_config,
            engine=engine_selection.engine,
            router=router,
            memory_store=memory_store,
            memory_service=memory_service,
            context_builder=context_builder,
            mcp_client=mcp_client,
            harness_snapshot_builder=harness_snapshot_builder,
            turn_diagnostics=turn_diagnostics,
            provider_capability_profiles=provider_capability_profiles,
            tool_observations=tool_observations,
            monitor_manager=monitor_manager,
            sub_agent_slot_allocator=sub_agent_slot_allocator,
            engine_fallback_from=engine_selection.fallback_from,
            engine_fallback_reason=engine_selection.fallback_reason,
            reuse_keys=reuse.finish(memory_store),
        )

    def configure(
        self,
        raw_config: Any,
        *,
        secrets: dict[str, Any] | None = None,
        progress_callback: Callable[[dict[str, Any]], None] | None = None,
        load_failure_callback: Callable[[dict[str, Any]], None] | None = None,
    ) -> BrainStack:
        """Build and publish a new stack.

        ABSENT MEANS CLEAR. A secret key missing from both ``raw_config`` and
        ``secrets`` is cleared on the new stack -- it is never carried over from
        the previous generation. This is what makes sign-out work:
        ``buildManagedSidecarSecrets`` (services/backend/managed-sidecar-config.js)
        omits each engine's brokered credential for other engines, so absence
        IS the revocation signal.
        """
        if bound_slot() == SECOND_SLOT:
            return configure_second(
                self, raw_config, secrets=secrets, progress_callback=progress_callback,
                load_failure_callback=load_failure_callback,
            )
        with ExitStack() as staged:
            candidate = self._build_candidate_stack(
                raw_config,
                staged,
                secrets=secrets,
                progress_callback=progress_callback,
                load_failure_callback=load_failure_callback,
            )
            # A cancelled load never publishes: unwinding closes what this configure built.
            from sidecar.ai.container_reuse import raise_if_load_cancelled

            raise_if_load_cancelled()
            # Publish process defaults only after every candidate resource and
            # dependency has initialized successfully. Active leased turns bind
            # their own request setting, so this does not rewrite old generations.
            previous_healing_default = default_tool_call_healing_enabled()
            # Counted before publish, which may retire the previous generation.
            self._resource_ledger.acquire(candidate)
            try:
                configure_tool_call_healing(candidate.config)
                self._stack_generation_owner().publish(candidate)
            except BaseException:
                restore_tool_call_healing_default(previous_healing_default)
                self._resource_ledger.release(candidate)
                raise
            self._stack = candidate
            self._host_policy_enforced = host_policy_is_enforced(candidate.config)
            self._desktop_execution_policy_enforced = desktop_policy_is_enforced(
                candidate.config
            )
            self._desktop_execution_policy_invalid = False
            self._desktop_execution_policy_latched = True
            staged.pop_all()
            retire_second_unless_current(self, candidate)
            return candidate

    def latch_host_policy(self, raw_config: Any) -> None:
        """Latch a validated hosted initialize before expensive stack construction.

        A desktop reconfiguration cannot relax an already-hosted process until
        its candidate stack has published. That keeps concurrent RPC dispatch
        closed throughout both successful and failed replacement attempts.
        """

        if host_policy_from_config(raw_config).enforced:
            self._host_policy_enforced = True

    def latch_desktop_execution_policy(self, raw_config: Any) -> None:
        """Latch the sandbox before the replacement stack is constructed."""

        from sidecar.ai.execution_policy import desktop_policy_from_config

        try:
            policy = desktop_policy_from_config(raw_config)
        except DesktopExecutionPolicyError:
            self._desktop_execution_policy_enforced = True
            self._desktop_execution_policy_invalid = True
            self._desktop_execution_policy_latched = True
            raise
        self._desktop_execution_policy_latched = True
        if policy.enforced:
            self._desktop_execution_policy_enforced = True

    @property
    def desktop_execution_policy_enforced(self) -> bool:
        return self._desktop_execution_policy_enforced

    @property
    def host_policy_enforced(self) -> bool:
        return self._host_policy_enforced

    def latch_chat_workspace_session_messages(self, enabled: bool) -> None:
        """Record the negotiated session-message capability (reset on re-initialize)."""

        self._chat_workspace_session_messages = enabled is True

    @property
    def chat_workspace_session_messages(self) -> bool:
        return self._chat_workspace_session_messages

    def latch_chat_workspace_session_handoff(self, enabled: bool) -> None:
        """Record the negotiated session_handoff context grant (reset on re-initialize)."""

        self._chat_workspace_session_handoff = enabled is True

    @property
    def chat_workspace_session_handoff(self) -> bool:
        return self._chat_workspace_session_handoff

    def _stack_generation_owner(self) -> StackGenerationOwner:
        return self._second_generations if bound_slot() == SECOND_SLOT else self._stack_generations

    @contextmanager
    def stack_lease(self, *, auto_configure: bool = True) -> Iterator[BrainStack]:
        owner = self._stack_generation_owner()
        if owner is self._second_generations:
            if owner.current_stack is None:
                raise slot_not_ready()
        elif self._stack is None and auto_configure:
            self.configure({})
        with owner.lease() as stack:
            yield stack

    @property
    def subprocess_manager(self) -> SubprocessManager | None:
        return self._subprocess_manager

    @property
    def stack(self) -> BrainStack:
        owner = self._stack_generation_owner()
        owned_stack = owner.current_stack
        if owned_stack is not None:
            return owned_stack
        if owner is self._second_generations:
            raise slot_not_ready()
        stack = self._stack
        if stack is None:
            stack = self.configure({})
        return stack

    def close(self) -> None:
        if self._stack is None:
            return
        self._stack = None
        self._second_generations.retire_all()
        self._stack_generations.retire_all()
