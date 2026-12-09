from __future__ import annotations

import threading

from sidecar.ai.engines.load_cancel import bind_load_cancel_handle, bound_load_cancel_handle


def test_nothing_is_bound_by_default() -> None:
    assert bound_load_cancel_handle() is None


def test_binding_is_scoped_and_restored_when_nested() -> None:
    outer, inner = object(), object()
    with bind_load_cancel_handle(outer):
        assert bound_load_cancel_handle() is outer
        with bind_load_cancel_handle(inner):
            assert bound_load_cancel_handle() is inner
        assert bound_load_cancel_handle() is outer
    assert bound_load_cancel_handle() is None


def test_binding_is_not_visible_to_another_thread() -> None:
    seen: list[object] = []
    with bind_load_cancel_handle(object()):
        worker = threading.Thread(target=lambda: seen.append(bound_load_cancel_handle()))
        worker.start()
        worker.join()
    assert seen == [None]
