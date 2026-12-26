# new-test-file: the reuse-across-configure surface (D6) has no existing test file, and
# test_container.py is already past the 600-line ceiling.
"""A model or engine switch reuses the unchanged session and workspace resources.

``BrainContainer.configure()`` keeps the memory store, the live MCP client and the
monitor manager across a configure when every config field that feeds them is
unchanged, rebuilds exactly the ones whose key changed, and leaves them open and
usable when the engine part of a configure fails.
"""

from __future__ import annotations

import logging
import threading
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import pytest

import sidecar.ai.container as container_mod
from sidecar.ai.container import BrainContainer
from sidecar.ai.container_slots import SECOND_SLOT, StackSlotError, bind_slot
from sidecar.ai.engines.load_cancel import bind_load_cancel_handle
from sidecar.ai.mcp import client_reuse
from sidecar.runtime.multiplexer import TerminalChatStateError, TurnCancellationHandle

_BASE = {"engine_type": "ollama", "model": "model-a"}
_USER_SERVER = {"name": "notes", "transport": "stdio", "command": "notes-server"}


class _Store:
    instances: list[_Store] = []

    def __init__(self, path: Any) -> None:
        self.path = path
        self.close_calls = 0
        _Store.instances.append(self)

    def close(self) -> None:
        self.close_calls += 1


class _Monitor:
    instances: list[_Monitor] = []

    def __init__(self, *, runtime_root: Any) -> None:
        self.runtime_root = runtime_root
        self.close_calls = 0
        self.recover_calls = 0
        _Monitor.instances.append(self)

    def recover_stale_monitors(self) -> None:
        self.recover_calls += 1

    def close(self) -> None:
        self.close_calls += 1


class _Client:
    instances: list[_Client] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.configure_calls = 0
        self.close_calls = 0
        # What MCPClient.close and client_reuse read on a live or unwinding client.
        self._transport_registry_lock = threading.RLock()
        self._reuse = client_reuse.ReuseState()
        self._transports: dict[str, Any] = {}
        self._connected: list[str] = []
        self._failures: list[Any] = []
        _Client.instances.append(self)

    def configure(self, servers: Any, **_kwargs: Any) -> None:
        self.configure_calls += 1
        self._connected = [server.name for server in servers]

    def close(self) -> None:
        self.close_calls += 1


@pytest.fixture()
def fakes(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    from sidecar.ai.engines.factory import EngineSelection

    _Store.instances, _Monitor.instances, _Client.instances = [], [], []
    state = SimpleNamespace(engines=[], fail_engine_on=set(), calls=0, cancel_on=set(), handle=None)

    def create_engine(config: Any, **_kwargs: Any) -> Any:
        state.calls += 1
        if state.calls in state.fail_engine_on:
            raise RuntimeError("model load cancelled")
        engine = MagicMock()
        state.engines.append(engine)
        if state.calls in state.cancel_on:
            state.handle.cancel(reason="sidecar_cancel")  # the cancel lands after the load
        return EngineSelection(engine=engine, engine_type="ollama", model=config.model)

    monkeypatch.setattr(container_mod, "create_engine", create_engine)
    monkeypatch.setattr(container_mod, "MemoryStore", _Store)
    monkeypatch.setattr(container_mod, "MonitorManager", _Monitor)
    monkeypatch.setattr(container_mod, "MCPClient", _Client)
    monkeypatch.setattr(container_mod, "ContextBuilder", lambda *a, **kw: MagicMock())
    monkeypatch.setattr(container_mod, "AgentKernel", lambda **kw: MagicMock())
    monkeypatch.setattr(container_mod, "HarnessSnapshotBuilder", lambda **kw: MagicMock())
    monkeypatch.setattr(
        container_mod, "resolve_memory_db_path", lambda cfg: cfg.memory_db_path or "memory-default"
    )
    monkeypatch.setattr(
        container_mod,
        "resolve_background_runtime_root",
        lambda cfg: cfg.background_runtime_root or "runtime-default",
    )
    return state


def _config(**overrides: Any) -> dict[str, Any]:
    return {**_BASE, **overrides}


def test_a_model_only_configure_keeps_the_store_clients_and_monitor(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    first = container.configure(_config())
    second = container.configure(_config(model="model-b"))

    assert second.memory_store is first.memory_store
    assert second.mcp_client is first.mcp_client
    assert second.monitor_manager is first.monitor_manager
    assert second.engine is not first.engine
    assert second.memory_service is not first.memory_service
    assert len(_Store.instances) == len(_Client.instances) == len(_Monitor.instances) == 1
    assert (_Store.instances[0].close_calls, _Client.instances[0].close_calls) == (0, 0)
    assert _Monitor.instances[0].close_calls == 0
    # The reused client was neither reconfigured nor are stale monitors recovered again.
    assert _Client.instances[0].configure_calls == 1
    assert _Monitor.instances[0].recover_calls == 1
    # The replaced generation still unloads its own engine.
    fakes.engines[0].close.assert_called_once()


def test_changing_the_memory_db_path_rebuilds_only_the_store(fakes: SimpleNamespace) -> None:
    container = BrainContainer()
    first = container.configure(_config(memory_db_path="a.db"))
    second = container.configure(_config(memory_db_path="b.db"))

    assert second.memory_store is not first.memory_store
    assert second.mcp_client is first.mcp_client
    assert second.monitor_manager is first.monitor_manager
    assert [store.close_calls for store in _Store.instances] == [1, 0]
    assert (_Client.instances[0].close_calls, _Monitor.instances[0].close_calls) == (0, 0)


def test_changing_the_mcp_servers_rebuilds_only_the_clients(fakes: SimpleNamespace) -> None:
    container = BrainContainer()
    first = container.configure(_config())
    second = container.configure(_config(mcp_servers=[_USER_SERVER]))

    assert second.mcp_client is not first.mcp_client
    assert second.memory_store is first.memory_store
    assert second.monitor_manager is first.monitor_manager
    assert [client.close_calls for client in _Client.instances] == [1, 0]
    assert (_Store.instances[0].close_calls, _Monitor.instances[0].close_calls) == (0, 0)
    # A later model-only switch reuses the rebuilt client.
    third = container.configure(_config(model="model-b", mcp_servers=[_USER_SERVER]))
    assert third.mcp_client is second.mcp_client


def test_changing_the_workspace_root_rebuilds_the_tool_host_client(
    fakes: SimpleNamespace, tmp_path: Any
) -> None:
    # The builtin tool server (the tool registry's host) takes the workspace root on its argv.
    container = BrainContainer()
    first = container.configure(_config(tools_workspace_root=str(tmp_path / "one")))
    second = container.configure(_config(tools_workspace_root=str(tmp_path / "two")))

    assert second.mcp_client is not first.mcp_client
    assert second.memory_store is first.memory_store
    assert _Client.instances[0].close_calls == 1
    assert _Store.instances[0].close_calls == 0


def test_changing_the_background_runtime_root_rebuilds_only_the_monitor_manager(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    first = container.configure(_config(background_runtime_root="one"))
    second = container.configure(_config(background_runtime_root="two"))

    assert second.monitor_manager is not first.monitor_manager
    assert second.memory_store is first.memory_store
    assert second.mcp_client is first.mcp_client
    assert [monitor.close_calls for monitor in _Monitor.instances] == [1, 0]


def test_a_failed_engine_load_leaves_the_reused_resources_open_and_usable(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    first = container.configure(_config())
    fakes.fail_engine_on = {2}
    with pytest.raises(RuntimeError, match="model load cancelled"):
        container.configure(_config(model="model-b"))

    # Same state a failed configure leaves today: the published stack is untouched.
    assert container.stack is first
    assert len(_Store.instances) == len(_Client.instances) == len(_Monitor.instances) == 1
    assert (_Store.instances[0].close_calls, _Client.instances[0].close_calls) == (0, 0)
    assert _Monitor.instances[0].close_calls == 0
    fakes.engines[0].close.assert_not_called()

    third = container.configure(_config(model="model-c"))
    assert third.memory_store is first.memory_store
    assert third.mcp_client is first.mcp_client
    assert (_Store.instances[0].close_calls, _Client.instances[0].close_calls) == (0, 0)
    assert len(_Store.instances) == len(_Client.instances) == 1


def test_a_cancel_before_publish_keeps_the_previous_stack_and_closes_the_candidate(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    first = container.configure(_config(memory_db_path="a.db"))
    users_before = dict(container._resource_ledger._users)
    fakes.handle = TurnCancellationHandle(request_id="load-2")
    fakes.cancel_on = {2}
    with bind_load_cancel_handle(fakes.handle), pytest.raises(TerminalChatStateError):
        container.configure(_config(memory_db_path="a.db", model="model-b"))

    assert container.stack is first
    assert container._resource_ledger._users == users_before
    fakes.engines[1].unload_model.assert_called_once()
    fakes.engines[1].close.assert_called_once()
    fakes.engines[0].close.assert_not_called()
    # The reused store, client and monitor still belong to the published stack.
    assert (_Store.instances[0].close_calls, _Client.instances[0].close_calls) == (0, 0)
    assert _Monitor.instances[0].close_calls == 0
    assert len(_Store.instances) == len(_Client.instances) == len(_Monitor.instances) == 1

    container.close()
    assert _Store.instances[0].close_calls == 1


def test_a_cancel_before_publish_closes_a_store_the_candidate_rebuilt(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    first = container.configure(_config(memory_db_path="a.db"))
    fakes.handle = TurnCancellationHandle(request_id="load-2")
    fakes.cancel_on = {2}
    with bind_load_cancel_handle(fakes.handle), pytest.raises(TerminalChatStateError):
        container.configure(_config(memory_db_path="b.db", model="model-b"))

    assert container.stack is first
    assert [store.close_calls for store in _Store.instances] == [0, 1]


def test_a_cancel_that_arrives_after_publish_is_too_late_and_the_load_stands(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    container.configure(_config())
    handle = TurnCancellationHandle(request_id="load-2")
    with bind_load_cancel_handle(handle):
        second = container.configure(_config(model="model-b"))
    handle.cancel(reason="sidecar_cancel")

    assert container.stack is second
    fakes.engines[1].close.assert_not_called()


def test_a_failure_after_a_rebuild_closes_only_what_the_candidate_built(
    fakes: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    container = BrainContainer()
    first = container.configure(_config(memory_db_path="a.db"))

    def fail(**_kwargs: Any) -> Any:
        raise RuntimeError("router failed")

    monkeypatch.setattr(container_mod, "AgentKernel", fail)
    with pytest.raises(RuntimeError, match="router failed"):
        container.configure(_config(memory_db_path="b.db", model="model-b"))

    assert container.stack is first
    assert [store.close_calls for store in _Store.instances] == [0, 1]
    assert (_Client.instances[0].close_calls, _Monitor.instances[0].close_calls) == (0, 0)
    assert len(_Client.instances) == len(_Monitor.instances) == 1


def test_close_closes_each_reused_resource_exactly_once(fakes: SimpleNamespace) -> None:
    container = BrainContainer()
    container.configure(_config())
    container.configure(_config(model="model-b"))
    container.configure(_config(model="model-c"))
    assert _Store.instances[0].close_calls == 0

    container.close()
    container.close()

    assert _Store.instances[0].close_calls == 1
    assert _Client.instances[0].close_calls == 1
    assert _Monitor.instances[0].close_calls == 1


def test_a_leased_old_generation_keeps_a_shared_resource_open_until_the_last_user(
    fakes: SimpleNamespace,
) -> None:
    container = BrainContainer()
    first = container.configure(_config())
    entered, release = threading.Event(), threading.Event()
    seen: list[Any] = []

    def hold_first_generation() -> None:
        with container.stack_lease() as leased:
            seen.append(leased)
            entered.set()
            assert release.wait(timeout=3.0)

    worker = threading.Thread(target=hold_first_generation)
    worker.start()
    assert entered.wait(timeout=3.0)
    container.configure(_config(model="model-b"))
    # A third generation that rebuilds the store must not close what generation two shares.
    third = container.configure(_config(model="model-b", memory_db_path="other.db"))
    assert _Store.instances[0].close_calls == 0  # generation one is still leased
    release.set()
    worker.join(timeout=3.0)

    assert seen == [first]
    # The first store is closed once, after both generations that used it drained.
    assert _Store.instances[0].close_calls == 1
    assert third.memory_store is _Store.instances[1]
    assert _Client.instances[0].close_calls == 0


def test_a_client_with_a_failed_server_is_rebuilt_not_reused(fakes: SimpleNamespace) -> None:
    container = BrainContainer()
    first = container.configure(_config())
    _Client.instances[0]._failures.append(object())
    second = container.configure(_config(model="model-b"))

    assert second.mcp_client is not first.mcp_client
    assert second.memory_store is first.memory_store


def test_one_info_log_per_configure_names_reused_and_rebuilt_resources(
    fakes: SimpleNamespace, caplog: pytest.LogCaptureFixture
) -> None:
    container = BrainContainer()
    with caplog.at_level(logging.INFO, logger="sidecar.ai.container"):
        container.configure(_config(memory_db_path="secret-folder/a.db"))
        container.configure(_config(model="model-b", memory_db_path="secret-folder/a.db"))
    rows = [
        record for record in caplog.records
        if getattr(record, "event", "") == "ai.container.resources_reused"
    ]

    assert [row.levelno for row in rows] == [logging.INFO, logging.INFO]
    first_data, second_data = (row.data for row in rows)  # type: ignore[attr-defined]
    assert "memory_store" in first_data["rebuilt"] and not first_data["reused"]
    assert "memory_store" in second_data["reused"]
    assert "mcp_client" in second_data["reused"]
    text = str(first_data) + str(second_data) + "".join(row.getMessage() for row in rows)
    assert "secret-folder" not in text
    assert "notes-server" not in text


def test_is_reusable_rejects_a_terminated_transport() -> None:
    server = SimpleNamespace(name="notes")
    client = _Client()
    client._connected = ["notes"]
    client._transports = {"notes": SimpleNamespace(is_terminated=False)}
    assert client_reuse.is_reusable(client, (server,)) is True  # type: ignore[arg-type]

    client._transports = {"notes": SimpleNamespace(is_terminated=True)}
    assert client_reuse.is_reusable(client, (server,)) is False  # type: ignore[arg-type]
    client._transports = {"notes": SimpleNamespace(is_terminated=False)}
    assert client_reuse.is_reusable(client, ()) is False  # type: ignore[arg-type]


# -- the second stack slot (row 212) -------------------------------------------------------------


def _with_second(**overrides: Any) -> tuple[BrainContainer, Any, Any]:
    container = BrainContainer()
    primary = container.configure(_config(**overrides))
    with bind_slot(SECOND_SLOT):
        second = container.configure(_config(model="model-b", **overrides))
    return container, primary, second


def test_each_bound_request_reads_its_own_stack_and_they_share_the_session_resources(
    fakes: SimpleNamespace,
) -> None:
    container, primary, second = _with_second()

    assert container.stack is primary
    with bind_slot(SECOND_SLOT):
        assert container.stack is second
        with container.stack_lease() as leased:
            assert leased is second and container.stack is second
    assert container.stack is primary
    for name in ("memory_store", "mcp_client", "monitor_manager"):
        assert getattr(second, name) is getattr(primary, name)
    fakes.engines[0].close.assert_not_called()  # loading beside it left the first model alone


def test_a_cloud_stack_shares_the_tool_servers_of_the_local_one_and_survives_its_reload(
    fakes: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sidecar.ai.engines.factory import EngineSelection

    def create_engine(config: Any, **_kwargs: Any) -> Any:
        engine = MagicMock()
        fakes.engines.append(engine)
        return EngineSelection(engine=engine, engine_type=config.engine_type, model=config.model)

    monkeypatch.setattr(container_mod, "create_engine", create_engine)
    container = BrainContainer()
    primary = container.configure(_config(engine_type="ollama"))
    with bind_slot(SECOND_SLOT):
        second = container.configure(_config(engine_type="chatgpt", model="cloud"))
    assert second.mcp_client is primary.mcp_client and len(_Client.instances) == 1

    container.configure(_config(engine_type="openai-compatible", model="other-local"))
    with bind_slot(SECOND_SLOT):
        assert container.stack is second, "another local model leaves the cloud chat's in place"
    assert len(_Client.instances) == 1

    container.configure(_config(engine_type="ollama", mcp_servers=[_USER_SERVER]))
    with bind_slot(SECOND_SLOT), pytest.raises(StackSlotError):
        _ = container.stack  # other tools: the next cloud turn loads it with them


def test_an_empty_second_slot_is_refused_and_never_reads_the_first(fakes: SimpleNamespace) -> None:
    container = BrainContainer()
    with bind_slot(SECOND_SLOT), pytest.raises(StackSlotError) as missing:
        container.configure(_config())
    assert missing.value.reason == "stack_slot_primary_missing"
    container.configure(_config())
    calls = fakes.calls
    with bind_slot(SECOND_SLOT):
        with pytest.raises(StackSlotError) as read:
            _ = container.stack
        with pytest.raises(StackSlotError) as leased, container.stack_lease():
            pass
    assert read.value.reason == leased.value.reason == "stack_slot_not_ready"
    assert fakes.calls == calls, "a read never builds a default stack"


def test_releasing_the_second_slot_waits_for_its_turn_and_keeps_shared_resources(
    fakes: SimpleNamespace,
) -> None:
    container, primary, second = _with_second()
    with bind_slot(SECOND_SLOT), container.stack_lease():
        container._second_generations.retire_all()
        fakes.engines[1].close.assert_not_called()
        assert container.stack is second
    fakes.engines[1].close.assert_called_once()
    assert (_Store.instances[0].close_calls, _Client.instances[0].close_calls) == (0, 0)
    assert container.stack is primary
    container.close()
    assert (_Store.instances[0].close_calls, _Client.instances[0].close_calls) == (1, 1)


def test_the_second_stack_must_share_the_policy_and_workspace(
    fakes: SimpleNamespace, tmp_path: Any
) -> None:
    container = BrainContainer()
    container.configure(_config(tools_workspace_root=str(tmp_path / "one")))
    calls = fakes.calls
    for other in ({"tools_workspace_root": str(tmp_path / "two")}, {
        "tools_workspace_root": str(tmp_path / "one"), "desktop_execution_policy_version": 1,
    }):
        with bind_slot(SECOND_SLOT), pytest.raises(StackSlotError) as refused:
            container.configure(_config(**other))
        assert refused.value.reason == "stack_slot_policy_mismatch"
    assert fakes.calls == calls, "refused before a model was loaded"
    assert container.desktop_execution_policy_enforced is False


def test_a_new_first_stack_keeps_a_matching_second_and_retires_a_stale_one(
    fakes: SimpleNamespace, tmp_path: Any
) -> None:
    container, _primary, second = _with_second(tools_workspace_root=str(tmp_path / "one"))
    container.configure(_config(model="model-c", tools_workspace_root=str(tmp_path / "one")))
    with bind_slot(SECOND_SLOT):
        assert container.stack is second
    container.configure(_config(tools_workspace_root=str(tmp_path / "two")))
    with bind_slot(SECOND_SLOT), pytest.raises(StackSlotError):
        _ = container.stack
    fakes.engines[1].close.assert_called_once()


def test_a_failed_second_load_leaves_both_slots_as_they_were(fakes: SimpleNamespace) -> None:
    container, primary, second = _with_second()
    fakes.fail_engine_on = {3}
    with bind_slot(SECOND_SLOT), pytest.raises(RuntimeError):
        container.configure(_config(model="model-c"))
    assert container.stack is primary
    with bind_slot(SECOND_SLOT):
        assert container.stack is second
    assert _Client.instances[0].close_calls == 0
