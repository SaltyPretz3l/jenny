from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import MCPServerConfig, parse_runtime_config
from sidecar.ai.routing.delegation_contract import delegate_answer_chars
from sidecar.ai.routing.iteration_limits import (
    AGENT_SURFACE_SUB_AGENT,
    append_sub_agent_finalization_message,
    effective_chunk_inactivity_seconds,
    effective_max_loop_wall_seconds,
    effective_max_tool_calls_per_session,
    effective_max_tools_per_turn,
    effective_max_web_tool_calls_per_turn,
    effective_sub_agent_concurrency_budget,
    effective_sub_agent_iteration_budget,
    effective_tools_execution_timeout_seconds,
    is_sub_agent_final_iteration,
    loop_profile_name,
    max_iterations_for_agent_surface,
    max_iterations_for_mode,
    should_emit_wind_down,
    tool_timeout_for_runtime,
    wind_down_threshold,
)

CLOUD_ENGINE_TYPES = ("chatgpt", "codex-cli")
LOCAL_ENGINE_TYPES = ("ollama", "vllm", "openai-compatible", "mock", "replay")


def test_max_iterations_for_mode_uses_q38_chat_and_task_defaults() -> None:
    config = parse_runtime_config({})

    assert max_iterations_for_mode(config, mode="chat") == 100_000
    assert max_iterations_for_mode(config, mode="assist") == 100_000
    assert max_iterations_for_mode(config, mode="autonomous") == 100_000
    capped = parse_runtime_config({"max_chat_loop_iterations": 25, "max_task_loop_iterations": 40})
    assert max_iterations_for_mode(capped, mode="chat") == 25
    assert max_iterations_for_mode(capped, mode="task") == 40


def test_wind_down_threshold_uses_floor_75_percent_q38_defaults() -> None:
    assert wind_down_threshold(8) == 6
    assert wind_down_threshold(30) == 22
    assert wind_down_threshold(10) == 7


def test_wind_down_threshold_leaves_at_most_twenty_rounds_of_headroom() -> None:
    caps = (1, 8, 40, 300, 1000)

    assert tuple(wind_down_threshold(cap) for cap in caps) == (1, 6, 30, 280, 980)


@pytest.mark.parametrize("engine_type", ("chatgpt", "ollama"))
def test_helper_rounds_read_one_setting_on_every_profile(engine_type: str) -> None:
    unset = parse_runtime_config({"engine_type": engine_type})
    explicit = parse_runtime_config(
        {"engine_type": engine_type, "max_sub_agent_loop_iterations": 77}
    )

    assert effective_sub_agent_iteration_budget(unset) == 60
    assert effective_sub_agent_iteration_budget(explicit) == 77


def test_max_iterations_for_agent_surface_uses_q38_sub_agent_default() -> None:
    config = parse_runtime_config({})

    assert max_iterations_for_agent_surface(config, mode="assist", agent_surface=AGENT_SURFACE_SUB_AGENT) == 60


def test_sub_agent_final_iteration_is_reserved_for_tool_free_report_synthesis() -> None:
    context = SimpleNamespace(agent_surface=AGENT_SURFACE_SUB_AGENT)

    assert is_sub_agent_final_iteration(
        iteration=5,
        max_iterations=6,
        request_context=context,
    ) is False
    assert is_sub_agent_final_iteration(
        iteration=6,
        max_iterations=6,
        request_context=context,
    ) is True
    assert is_sub_agent_final_iteration(
        iteration=6,
        max_iterations=6,
        request_context=SimpleNamespace(agent_surface="main"),
    ) is False

    messages: list[dict[str, object]] = []
    append_sub_agent_finalization_message(messages)
    assert messages[0]["role"] == "system"
    assert "Do not call any more tools" in str(messages[0]["content"])
    assert "exactly one compact JSON object" in str(messages[0]["content"])


def test_should_emit_wind_down_only_at_threshold_once() -> None:
    assert should_emit_wind_down(iteration=5, max_iterations=8, already_emitted=False) is False
    assert should_emit_wind_down(iteration=6, max_iterations=8, already_emitted=False) is True
    assert should_emit_wind_down(iteration=7, max_iterations=8, already_emitted=True) is False


def test_max_iterations_for_mode_restores_legacy_cap_when_resource_discipline_disabled() -> None:
    config = parse_runtime_config(
        {
            "feature_flags": {"resource_discipline": False},
            "max_loop_iterations": 5,
            "max_chat_loop_iterations": 12,
            "max_task_loop_iterations": 30,
        }
    )

    assert max_iterations_for_mode(config, mode="chat") == 5
    assert max_iterations_for_mode(config, mode="task") == 5
    assert (
        max_iterations_for_agent_surface(config, mode="assist", agent_surface=AGENT_SURFACE_SUB_AGENT)
        == 5
    )


def test_max_iterations_for_mode_handles_malformed_config_values() -> None:
    config = SimpleNamespace(
        feature_flags={"resource_discipline": True},
        max_chat_loop_iterations="not-an-int",
        max_task_loop_iterations="also-bad",
        max_loop_iterations="bad",
    )

    assert max_iterations_for_mode(config, mode="chat") == 100_000
    assert max_iterations_for_mode(config, mode="task") == 100_000


# ── Engine-keyed cloud loop profile ──────────────────────────────────────────


@pytest.mark.parametrize("engine_type", CLOUD_ENGINE_TYPES)
def test_cloud_engines_get_the_widened_iteration_caps(engine_type: str) -> None:
    config = parse_runtime_config({"engine_type": engine_type})

    assert loop_profile_name(config) == "cloud"
    assert max_iterations_for_mode(config, mode="chat") == 300
    assert max_iterations_for_mode(config, mode="task") == 300
    assert max_iterations_for_mode(config, mode="autonomous") == 300


@pytest.mark.parametrize("engine_type", CLOUD_ENGINE_TYPES)
def test_stale_cloud_loop_profile_key_is_ignored(engine_type: str) -> None:
    # cloud_loop_profile retired 2026-09-25 (post-1.2.0 sweep): an old
    # Electron build may still ship the key in feature_flags; it must be
    # tolerated and must not switch the cloud profile off.
    config = parse_runtime_config(
        {"engine_type": engine_type, "feature_flags": {"cloud_loop_profile": False}}
    )

    assert config.feature_flags.get("cloud_loop_profile") is False
    assert loop_profile_name(config) == "cloud"
    assert max_iterations_for_mode(config, mode="chat") == 300


@pytest.mark.parametrize("engine_type", LOCAL_ENGINE_TYPES)
def test_local_engines_get_the_local_iteration_caps(engine_type: str) -> None:
    config = parse_runtime_config({"engine_type": engine_type})

    assert loop_profile_name(config) == "local"
    assert max_iterations_for_mode(config, mode="chat") == 100_000
    assert max_iterations_for_mode(config, mode="task") == 100_000


def test_cloud_engine_that_fell_back_to_mock_degrades_to_the_local_profile() -> None:
    # engine_type is the POST-FALLBACK engine: a signed-out chatgpt boot lands
    # on "mock", which must resolve the local profile and its values.
    config = parse_runtime_config({"engine_type": "mock", "chatgpt_access_token": None})

    assert loop_profile_name(config) == "local"
    assert max_iterations_for_mode(config, mode="task") == 100_000
    assert effective_max_loop_wall_seconds(config) == 0.0


def test_cloud_values_are_config_overridable() -> None:
    config = parse_runtime_config(
        {
            "engine_type": "codex-cli",
            "cloud_max_task_loop_iterations": 120,
            "cloud_max_tools_per_turn": 64,
        }
    )

    assert max_iterations_for_mode(config, mode="task") == 120
    assert effective_max_tools_per_turn(config) == 64
    # Untouched cloud keys keep their profile defaults.
    assert max_iterations_for_mode(config, mode="chat") == 300


def test_wind_down_threshold_scales_with_the_cloud_task_cap() -> None:
    config = parse_runtime_config({"engine_type": "chatgpt"})
    max_iterations = max_iterations_for_mode(config, mode="task")

    assert max_iterations == 300
    assert wind_down_threshold(max_iterations) == 280
    assert should_emit_wind_down(
        iteration=279, max_iterations=max_iterations, already_emitted=False
    ) is False
    assert should_emit_wind_down(
        iteration=280, max_iterations=max_iterations, already_emitted=False
    ) is True


def test_cloud_and_local_helpers_share_one_budget_and_differ_only_in_answer_size() -> None:
    cloud = parse_runtime_config({"engine_type": "chatgpt"})
    local = parse_runtime_config({})

    def budget(config: Any) -> int:
        return max_iterations_for_agent_surface(
            config, mode="task", agent_surface=AGENT_SURFACE_SUB_AGENT
        )

    assert budget(cloud) == budget(local) == 60
    assert effective_sub_agent_iteration_budget(cloud) == 60
    assert delegate_answer_chars(cloud) == 16_000
    assert delegate_answer_chars(local) == 8_000
    assert max_iterations_for_agent_surface(cloud, mode="task", agent_surface="main") == 300


def test_cloud_profile_uses_the_cloud_chat_cap_when_resource_discipline_is_off() -> None:
    config = parse_runtime_config(
        {"engine_type": "chatgpt", "feature_flags": {"resource_discipline": False}}
    )

    assert max_iterations_for_mode(config, mode="chat") == 300
    assert max_iterations_for_mode(config, mode="task") == 300
    # Sub-agents stay on the legacy single cap, exactly as for a local engine.
    assert (
        max_iterations_for_agent_surface(
            config, mode="task", agent_surface=AGENT_SURFACE_SUB_AGENT
        )
        == 8
    )


def test_effective_helpers_select_local_versus_cloud_values() -> None:
    local = parse_runtime_config({})
    cloud = parse_runtime_config({"engine_type": "chatgpt"})

    assert effective_max_loop_wall_seconds(local) == 0.0
    assert effective_max_loop_wall_seconds(cloud) == 28_800.0
    assert effective_tools_execution_timeout_seconds(local) == 120.0
    assert effective_tools_execution_timeout_seconds(cloud) == 1_800.0
    assert effective_chunk_inactivity_seconds(local) == 120.0
    assert effective_chunk_inactivity_seconds(cloud) == 300.0
    assert effective_max_tools_per_turn(local) == 1_900  # "No limit": what a paused turn can save
    assert effective_max_tools_per_turn(cloud) == 500
    assert effective_max_tool_calls_per_session(local) == 0
    assert effective_max_tool_calls_per_session(cloud) == 10_000
    assert effective_max_web_tool_calls_per_turn(local) == 0
    assert effective_max_web_tool_calls_per_turn(cloud) == 100
    assert effective_sub_agent_concurrency_budget(local) == 1
    assert effective_sub_agent_concurrency_budget(cloud) == 3


def test_explicit_cloud_chunk_inactivity_override_wins_over_automatic_floor() -> None:
    cloud = parse_runtime_config(
        {
            "engine_type": "chatgpt",
            "chunk_inactivity_seconds": 60,
            "chunk_inactivity_seconds_is_override": True,
        }
    )

    assert effective_chunk_inactivity_seconds(cloud) == 60.0


def test_effective_helpers_fail_open_on_malformed_and_missing_attributes() -> None:
    malformed = SimpleNamespace(
        engine_type="chatgpt",
        feature_flags={},
        cloud_max_loop_wall_seconds="not-a-float",
        cloud_tools_execution_timeout_seconds=0.0,
        cloud_max_tools_per_turn="nope",
    )

    assert effective_max_loop_wall_seconds(malformed) == 28_800.0
    # The local fallback matches the RuntimeConfig default (0.0 = unlimited).
    local_malformed = SimpleNamespace(
        engine_type="ollama", feature_flags={}, max_loop_wall_seconds="not-a-float"
    )
    assert effective_max_loop_wall_seconds(local_malformed) == 0.0
    assert effective_tools_execution_timeout_seconds(malformed) == 1_800.0
    assert effective_chunk_inactivity_seconds(malformed) == 300.0
    assert effective_max_tools_per_turn(malformed) == 500
    # Attributes missing entirely (pre-field config objects) fall back too.
    assert effective_max_tool_calls_per_session(malformed) == 10_000
    assert effective_max_web_tool_calls_per_turn(SimpleNamespace()) == 0


@pytest.mark.parametrize("host_mode,version,requested,expected", [
    ("server", 2, 120, 175),
    ("desktop", None, 600, 605),
])
def test_command_timeout_preserves_worker_cleanup_or_desktop_margin(host_mode, version, requested, expected):
    config = SimpleNamespace(
        engine_type="ollama", feature_flags={}, tools_execution_timeout_seconds=10,
        host_mode=host_mode, host_execution_policy_version=version,
    )
    call = SimpleNamespace(tool_id="run_command", arguments={"timeout_seconds": requested})
    assert tool_timeout_for_runtime(config, None, call) == expected


@pytest.mark.parametrize("requested", [5400, 86400])
def test_background_start_timeout_does_not_inherit_job_lifetime(requested):
    config = SimpleNamespace(engine_type="ollama", feature_flags={},
                             tools_execution_timeout_seconds=30, host_mode="desktop")
    call = SimpleNamespace(tool_id="run_command", arguments={
        "timeout_seconds": requested, "run_in_background": True})
    assert tool_timeout_for_runtime(config, None, call) == 30


@pytest.mark.parametrize("wait_ms,expected", [
    (None, 10), (0, 10), (True, 10), (120_000, 125.0), (900_000, 605.0),
])
def test_background_job_wait_extends_the_transport_deadline(wait_ms, expected):
    config = SimpleNamespace(engine_type="ollama", feature_flags={},
                             tools_execution_timeout_seconds=10, host_mode="desktop")
    arguments = {"job_id": "0123456789ab"} if wait_ms is None else {"job_id": "0123456789ab", "wait_ms": wait_ms}
    call = SimpleNamespace(tool_id="check_background_job", arguments=arguments)
    assert tool_timeout_for_runtime(config, None, call) == expected


def _mcp_timeout_config(tools_timeout: float = 120) -> SimpleNamespace:
    return SimpleNamespace(
        engine_type="ollama", feature_flags={}, tools_execution_timeout_seconds=tools_timeout,
        host_mode="desktop", mcp_servers=(
            MCPServerConfig(name="rea", transport="stdio", command="npx", request_timeout_seconds=900.0),
            MCPServerConfig(name="Slow-Docs", transport="stdio", command="node", request_timeout_seconds=300.0),
            MCPServerConfig(name="quick", transport="stdio", command="node", request_timeout_seconds=60.0),
            MCPServerConfig(name="docs", transport="stdio", command="node"),
            MCPServerConfig(name="jenny_local_tools", transport="stdio", command="python",
                            request_timeout_seconds=900.0),
        ),
    )


@pytest.mark.parametrize(
    ("tool_id", "expected"),
    [
        ("mcp__rea__analyze_function", 900.0),
        ("mcp__slow_docs__search", 300.0),
        ("mcp__quick__search", 120.0),
        ("mcp__docs__search", 120.0),
        ("mcp__jenny_local_tools__x", 120.0),
        ("mcp__unknown__x", 120.0),
        ("read_file", 120.0),
    ],
)
def test_row_request_timeout_extends_only_its_external_mcp_tools(tool_id: str, expected: float) -> None:
    call = SimpleNamespace(tool_id=tool_id, arguments={})
    assert tool_timeout_for_runtime(_mcp_timeout_config(), None, call) == expected


def test_unset_row_request_timeout_keeps_a_lower_global_timeout() -> None:
    call = SimpleNamespace(tool_id="mcp__docs__search", arguments={})
    assert tool_timeout_for_runtime(_mcp_timeout_config(tools_timeout=10), None, call) == 10


def test_row_request_timeout_still_respects_the_remaining_wall_clock() -> None:
    runtime = SimpleNamespace(remaining_wall_clock_seconds=lambda: 200.0,
                              tool_timeout_seconds=lambda configured: min(configured, 200.0))
    call = SimpleNamespace(tool_id="mcp__rea__analyze_function", arguments={})
    assert tool_timeout_for_runtime(_mcp_timeout_config(), runtime, call) == 200.0
