"""context.set_auto_compact_ratio (row 206 C26, D16 A): one live ratio map.

The parsed config's map is the running sidecar's only one: every replace() copy
shares it, the method updates it in place with no initialize, a budget check made
afterwards reads the new value, and a background worker started afterwards gets
it in its payload instead of the raw config's copy."""

from __future__ import annotations

import logging
import math
from dataclasses import replace
from types import SimpleNamespace

import pytest

from sidecar import protocol
from sidecar.ai.config import parse_runtime_config
from sidecar.ai.context.token_budget import resolve_auto_compact_ratio
from sidecar.ai.host_policy import HOST_ALLOWED_RPC_METHODS
from sidecar.protocol import API_VERSION, CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD
from sidecar.runtime.background_tasks import run_background_task
from sidecar.runtime.request_dispatch import process_message
from sidecar.runtime.request_dispatch_context import process_set_auto_compact_ratio
from sidecar.runtime.server_auxiliary_workers import AUXILIARY_FAMILY_BY_METHOD

MODEL = "qwen3:8b"


class _NoInitialize:
    """A container whose stack must never be rebuilt by this method."""

    host_policy_enforced = False
    subprocess_manager = None

    def __init__(self, raw_config: dict) -> None:
        self.stack = SimpleNamespace(
            raw_config=raw_config, config=parse_runtime_config(raw_config), secrets={}
        )

    def configure(self, *_args, **_kwargs):  # pragma: no cover - a call is the failure
        pytest.fail("the ratio method must not re-initialize the stack")


def _set(container, ratio, model=MODEL, **extra):
    params = {"accept_version": API_VERSION, "model": model, "ratio": ratio, **extra}
    return process_set_auto_compact_ratio(7, params, True, container).response


def test_the_parser_always_makes_one_map_and_replace_copies_share_it() -> None:
    empty = parse_runtime_config({})
    assert empty.token_budget_auto_compact_ratio_by_model == {}
    config = parse_runtime_config({"token_budget_auto_compact_ratio_by_model": {MODEL: 0.7}})
    router_copy = replace(config, model=MODEL)
    assert (
        router_copy.token_budget_auto_compact_ratio_by_model
        is config.token_budget_auto_compact_ratio_by_model
    )


def test_a_set_updates_the_live_map_in_place_and_the_next_budget_check_uses_it() -> None:
    container = _NoInitialize({"token_budget_auto_compact_ratio_by_model": {MODEL: 0.7}})
    stack = container.stack
    live = stack.config.token_budget_auto_compact_ratio_by_model
    router_copy = replace(stack.config, model=MODEL)  # what the router and the budget checks hold
    assert resolve_auto_compact_ratio(router_copy, model_id=MODEL) == pytest.approx(0.7)

    response = _set(container, 0.85)

    assert {k: response["result"][k] for k in ("model", "ratio", "effective_ratio")} == {
        "model": MODEL,
        "ratio": 0.85,
        "effective_ratio": pytest.approx(0.85),
    }
    assert (
        container.stack is stack and stack.config.token_budget_auto_compact_ratio_by_model is live
    )
    assert resolve_auto_compact_ratio(router_copy, model_id=MODEL) == pytest.approx(0.85)
    # The sidecar's 0.93 ceiling still applies to what a check resolves.
    assert _set(container, 0.99)["result"]["effective_ratio"] == pytest.approx(0.93)


def test_a_null_ratio_clears_the_model_entry_and_the_global_value_applies_again() -> None:
    container = _NoInitialize(
        {
            "token_budget_auto_compact_ratio": 0.6,
            "token_budget_auto_compact_ratio_by_model": {MODEL: 0.8},
        }
    )
    response = _set(container, None)
    assert {k: response["result"][k] for k in ("model", "ratio", "effective_ratio")} == {
        "model": MODEL,
        "ratio": None,
        "effective_ratio": pytest.approx(0.6),
    }
    assert MODEL not in container.stack.config.token_budget_auto_compact_ratio_by_model


@pytest.mark.parametrize(
    "ratio",
    [0.05, 1.0, True, "0.8", math.nan, math.inf, [0.8], 10**400],
)
def test_a_value_outside_the_valid_range_is_refused_and_changes_nothing(ratio) -> None:
    container = _NoInitialize({"token_budget_auto_compact_ratio_by_model": {MODEL: 0.7}})
    response = _set(container, ratio)
    assert response["error"]["code"] == -32602
    assert container.stack.config.token_budget_auto_compact_ratio_by_model == {MODEL: 0.7}


def test_the_request_is_closed() -> None:
    container = _NoInitialize({})
    assert _set(container, 0.8, model="")["error"]["code"] == -32602
    assert _set(container, 0.8, model=" padded ")["error"]["code"] == -32602
    assert _set(container, 0.8, model="m" * 257)["error"]["code"] == -32602
    assert _set(container, 0.8, extra="x")["error"]["code"] == -32602
    missing = process_set_auto_compact_ratio(
        7, {"accept_version": API_VERSION, "model": MODEL}, True, container
    ).response
    assert missing["error"]["code"] == -32602
    stale = process_set_auto_compact_ratio(
        7, {"accept_version": "2020-01-01", "model": MODEL, "ratio": 0.8}, True, container
    ).response
    assert "error" in stale
    assert container.stack.config.token_budget_auto_compact_ratio_by_model == {}


def test_the_method_is_versioned_runs_inline_and_is_not_offered_to_a_hosted_sidecar() -> None:
    assert CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD == "context.set_auto_compact_ratio"
    assert CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD in protocol.INBOUND_VERSIONED_REQUEST_METHODS
    assert CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD not in HOST_ALLOWED_RPC_METHODS
    assert CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD not in AUXILIARY_FAMILY_BY_METHOD


def test_through_the_dispatcher_no_initialize_is_sent_and_a_hosted_sidecar_refuses_it() -> None:
    container = _NoInitialize({})
    message = {
        "jsonrpc": "2.0",
        "id": 9,
        "method": CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD,
        "params": {"accept_version": API_VERSION, "model": MODEL, "ratio": 0.75},
    }
    outcome = process_message(
        message,
        True,
        brain_container=container,
        logger=logging.getLogger(__name__),
        write_message=lambda _m: None,
        read_message=lambda: {},
    )
    assert outcome.response["result"]["ratio"] == 0.75
    assert outcome.initialized is True
    assert container.stack.config.token_budget_auto_compact_ratio_by_model == {MODEL: 0.75}

    hosted = _NoInitialize({})
    hosted.host_policy_enforced = True
    refused = process_message(
        message,
        True,
        brain_container=hosted,
        logger=logging.getLogger(__name__),
        write_message=lambda _m: None,
        read_message=lambda: {},
    )
    assert "error" in refused.response
    assert hosted.stack.config.token_budget_auto_compact_ratio_by_model == {}


class _Manager:
    def __init__(self) -> None:
        self.payloads: list[dict] = []

    def is_task_running(self, _key: str) -> bool:
        return False

    def spawn_json_worker(self, _name, payload, **_kwargs):
        self.payloads.append(payload)
        return object()


def test_a_background_worker_started_after_a_set_gets_the_live_map_not_the_raw_copy(
    tmp_path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    raw = {
        "background_runtime_root": str(tmp_path / "runtime"),
        "tools_workspace_root": str(workspace),
        "tools_automations_enabled": True,
        "feature_flags": {"tools_automations_enabled": True},
        "token_budget_auto_compact_ratio_by_model": {MODEL: 0.7},
    }
    container = _NoInitialize(raw)
    _set(container, 0.82)
    manager = _Manager()
    result_path = tmp_path / "runtime" / "automations" / "a" / "run_1.result.json"
    result = run_background_task(
        task="automation_run",
        params={
            "run_id": "run_1",
            "result_path": str(result_path),
            "automation": {
                "version": 1,
                "run_id": "run_1",
                "automation_id": "automation:a",
                "task": "a",
                "task_spec": "Check.",
                "tool_grants": [],
                "isolation": {"mode": "read_only"},
                "workspace_root": str(workspace),
                "runtime_budget_ms": 60000,
            },
        },
        config=container.stack.config,
        raw_config=container.stack.raw_config,
        subprocess_manager=manager,
    )
    assert result["status"] == "started", result
    sent = manager.payloads[0]["config"]["token_budget_auto_compact_ratio_by_model"]
    assert sent == {MODEL: 0.82}
    assert raw["token_budget_auto_compact_ratio_by_model"] == {MODEL: 0.7}, (
        "the raw copy is not read for that key"
    )
    assert sent is not container.stack.config.token_budget_auto_compact_ratio_by_model, (
        "the worker gets a copy"
    )
