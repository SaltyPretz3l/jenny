"""A committed memory write answers ok whatever happens afterwards.

``MemoryStore._write_transaction`` commits and then does its bookkeeping (a
mutation counter and, when due, store maintenance). Maintenance already
swallows database errors; any other failure there used to escape from the
write that had just committed, so Electron was told a saved, edited, deleted
or archived memory had failed. Found while fixing review finding DPR-008, where
the project delete rolls back on exactly that answer.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import pytest

from sidecar.ai.memory.contracts import GENERAL_PROJECT_ID, build_text_digest
from sidecar.ai.memory.store import MemoryStore
from sidecar.ai.memory.store_reflection import ReflectionCursor
from sidecar.ai.memory.store_shared import MEMORY_MAINTENANCE_MUTATION_INTERVAL
from sidecar.ai.memory.store_specialist import SpecialistAuthor, SpecialistNamespace, SpecialistRows
from sidecar.ai.memory.store_vectors import pack_vectors
from tests.sidecar.ai.memory.memory_v9_helpers import (
    OTHER_PROJECT,
    WallClock,
    find_row,
    forget_row,
    next_operation_id,
    remember,
    save_row,
    saved_id,
    update_row,
)

PROJECT_ALPHA = "project_alpha"


def _save(store: MemoryStore, lesson: str, *, project_id: str = GENERAL_PROJECT_ID):
    return save_row(
        store,
        session_id="session-1",
        title=f"Preference: {lesson}",
        lesson_text=lesson,
        lesson_kind="preference",
        confidence=0.9,
        source_excerpt=lesson,
        project_id=project_id,
    )


def _insert_pending(store: MemoryStore, lesson: str) -> str:
    now = datetime.now(timezone.utc).isoformat()
    fingerprint = build_text_digest(lesson)
    store._connection.execute(
        """
        INSERT INTO pending_memory_candidates (
            session_id, source_request_id, title, lesson_text, lesson_kind,
            confidence, source_excerpt, content_fingerprint,
            category, created_at, updated_at, project_id
        ) VALUES ('session-1', 'request-1', 'Pending', ?, 'preference', 0.9, '', ?, '', ?, ?, ?)
        """,
        (lesson, fingerprint, now, now, GENERAL_PROJECT_ID),
    )
    store._connection.commit()
    return fingerprint


def _write_save_new(store: MemoryStore) -> Callable[[], None]:
    def write() -> None:
        memory, created = _save(store, "The user writes Rust.")
        assert created is True
        assert find_row(store, memory.id, project_id=GENERAL_PROJECT_ID) is not None

    return write


def _write_save_existing(store: MemoryStore) -> Callable[[], None]:
    first, _created = _save(store, "The user prefers tea.")

    def write() -> None:
        memory, created = _save(store, "The user prefers tea.")
        assert (memory.id, created) == (first.id, False)

    return write


def _write_update(store: MemoryStore) -> Callable[[], None]:
    memory, _created = _save(store, "The user prefers tea.")

    def write() -> None:
        updated = update_row(
            store, memory.id, title="Preference: coffee", lesson_text="The user prefers coffee."
        )
        assert updated.status == "saved"
        assert updated.memory is not None
        assert updated.memory.lesson_text == "The user prefers coffee."
        stored = find_row(store, memory.id, project_id=GENERAL_PROJECT_ID)
        assert stored is not None and stored.lesson_text == "The user prefers coffee."

    return write


def _write_delete(store: MemoryStore) -> Callable[[], None]:
    memory, _created = _save(store, "Forget me.")

    def write() -> None:
        assert forget_row(store, memory.id).status == "saved"
        forgotten = find_row(store, memory.id, project_id=GENERAL_PROJECT_ID)
        assert forgotten is not None and forgotten.status == "archived"

    return write


def _write_delete_pending(store: MemoryStore) -> Callable[[], None]:
    fingerprint = _insert_pending(store, "Pending lesson.")

    def write() -> None:
        assert (
            store.delete_pending_candidate(session_id="session-1", content_fingerprint=fingerprint)
            is True
        )
        page, _cursor = store.get_pending_candidates_page(limit=10)
        assert page == []

    return write


def _write_archive(store: MemoryStore) -> Callable[[], None]:
    memory, _created = _save(store, "Alpha lesson.", project_id=PROJECT_ALPHA)

    def write() -> None:
        assert store.archive_project(PROJECT_ALPHA) == {"archived": 1, "pending_deleted": 0}
        archived = find_row(store, memory.id, project_id=PROJECT_ALPHA)
        assert archived is not None and archived.status == "archived"

    return write


_WRITES = {
    "save_new": _write_save_new,
    "save_existing": _write_save_existing,
    "update": _write_update,
    "delete": _write_delete,
    "delete_pending": _write_delete_pending,
    "archive_project": _write_archive,
}


@pytest.mark.parametrize("write_name", sorted(_WRITES))
def test_a_committed_write_returns_normally_when_due_maintenance_fails(
    write_name: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = MemoryStore(tmp_path / "memory.db")
    try:
        write = _WRITES[write_name](store)
        calls = 0

        def failing_maintenance(**_kwargs: object) -> dict[str, object]:
            nonlocal calls
            calls += 1
            raise OSError("disk went away during maintenance")

        # Due on the very next write, through the real scheduling path.
        monkeypatch.setattr(store, "_perform_maintenance", failing_maintenance)
        store._successful_mutations = MEMORY_MAINTENANCE_MUTATION_INTERVAL

        with caplog.at_level(logging.WARNING, logger="sidecar.ai.memory.store"):
            write()

        assert calls == 1, "maintenance ran, after the commit"
        assert "memory_post_commit_bookkeeping_failed" in caplog.text
        assert "OSError" in caplog.text
    finally:
        store.close()


def test_failed_maintenance_stays_due_and_later_writes_keep_working(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemoryStore(tmp_path / "memory.db")
    try:
        real_maintenance = store._perform_maintenance
        failures = 0

        def failing_once(**kwargs: object) -> dict[str, object]:
            nonlocal failures
            if failures == 0:
                failures += 1
                raise RuntimeError("unexpected maintenance failure")
            return real_maintenance(**kwargs)  # type: ignore[arg-type]

        monkeypatch.setattr(store, "_perform_maintenance", failing_once)
        store._successful_mutations = MEMORY_MAINTENANCE_MUTATION_INTERVAL

        first, _created = _save(store, "First lesson.")
        assert store._successful_mutations > MEMORY_MAINTENANCE_MUTATION_INTERVAL, "still due"

        second, _created = _save(store, "Second lesson.")
        assert store._successful_mutations == 0, "the retry ran and reset the schedule"
        assert {memory.id for memory in store.get_all_memories()} == {first.id, second.id}
    finally:
        store.close()


def test_an_error_inside_the_transaction_still_fails_the_write_and_rolls_back(
    tmp_path: Path,
) -> None:
    """The guard covers what follows the commit, never the write itself."""
    store = MemoryStore(tmp_path / "memory.db")
    fingerprint = build_text_digest("Never stored.")
    try:
        with pytest.raises(RuntimeError, match="inside the transaction"):
            with store._write_transaction():
                store._connection.execute(
                    "INSERT INTO memory_suppressions (project_id, content_fingerprint, reason,"
                    " created_at) VALUES (?, ?, 'forgotten', '2026-10-02T00:00:00+00:00')",
                    (GENERAL_PROJECT_ID, fingerprint),
                )
                raise RuntimeError("inside the transaction")
        assert store.is_memory_suppressed(fingerprint, project_id=GENERAL_PROJECT_ID) is False
        assert store._successful_mutations == 0, "a failed write is not counted"
    finally:
        store.close()


# Row 236 W2.4: every public mutating method bumps write_revision inside its transaction,
# so the vector matrix cache never serves rows read before a write.
_MEMORY_READERS = {
    "specialist_active",
    "specialist_count_vector_targets",
    "specialist_list",
    "specialist_vector_targets",
    "specialist_vectors",
    "active_memories_by_id",
    "always_on_rows",
    "chat_sessions",
    "close",
    "count_vector_targets",
    "db_path",
    "export_session",
    "get_all_memories",
    "get_memories_page",
    "get_pending_candidates_for_harness",
    "get_pending_candidates_page",
    "is_memory_suppressed",
    "is_session_purged",
    "journal_mode",
    "list_active",
    "list_archived",
    "list_operations",
    "recall_memories",
    "recaps_for_sessions",
    "reflection_dedupe_rows",
    "reflection_state",
    "status_snapshot",
    "vector_cache_identity",
    "vector_candidates",
    "vector_capacity_blocked",
    "vector_count",
    "vector_targets",
    "write_revision",
}


def _pending_fingerprint(store: MemoryStore, text: str) -> str:
    store.queue_candidate(
        project_id=PROJECT_ALPHA,
        session_id="session-1",
        source_request_id="request-1",
        text=text,
        kind="fact",
        origin="jenny",
    )
    rows, _cursor = store.get_pending_candidates_page(limit=10, project_id=PROJECT_ALPHA)
    return next(row.content_fingerprint for row in rows if row.lesson_text == text)


def _drive_specialist_writes(store: MemoryStore, bump: Any) -> None:
    """Each specialist memory write (row 257 Wave 5) goes through the same bookkeeping."""

    old = SpecialistNamespace("project", "reviewer", PROJECT_ALPHA, "project")
    new = SpecialistNamespace("project", "checker", PROJECT_ALPHA, "project")
    rows = SpecialistRows(store)
    author = SpecialistAuthor("a" * 64, "local", "attempt-1", "helper-1")
    _status, row = bump(
        "specialist_remember",
        lambda: rows.specialist_remember(old, "A note.", author=author, needs_approval=True),
    )
    bump("specialist_approve", lambda: rows.specialist_approve(row.id))
    targets = rows.specialist_vector_targets(model_key="m", dims=0, limit=4)
    bump(
        "specialist_store_vectors",
        lambda: rows.specialist_store_vectors(
            model_key="m", packed=pack_vectors([(targets[0], [1.0, 0.0])])
        ),
    )
    bump("specialist_keep", lambda: rows.specialist_keep(old, "b" * 64))
    bump("specialist_relink", lambda: rows.specialist_relink(old, new))
    bump("specialist_delete", lambda: rows.specialist_delete(row.id))
    bump("specialist_clear", lambda: rows.specialist_clear(new))
    bump("specialist_purge", lambda: rows.specialist_purge("project", "checker", PROJECT_ALPHA))


def test_every_mutating_method_bumps_the_write_revision(tmp_path: Path) -> None:
    store = MemoryStore(tmp_path / "memory.db", clock=WallClock())
    driven: set[str] = set()

    def bump(name: str, write: Callable[[], object]) -> object:
        driven.add(name)
        before = store.write_revision
        result = write()
        assert store.write_revision > before, f"{name} returned without a revision bump"
        return result

    def op() -> str:
        return next_operation_id()

    try:
        memory_id = saved_id(bump("remember", lambda: remember(store, "Alpha likes tea.")))
        bump(
            "update",
            lambda: store.update(
                operation_id=op(),
                project_id=PROJECT_ALPHA,
                memory_id=memory_id,
                text="Alpha likes green tea.",
                expected_revision=None,
                origin="user",
            ),
        )
        forget_op = op()
        bump(
            "forget",
            lambda: store.forget(
                operation_id=forget_op,
                project_id=PROJECT_ALPHA,
                memory_id=memory_id,
                expected_revision=None,
                origin="user",
            ),
        )
        bump(
            "undo",
            lambda: store.undo(
                operation_id=forget_op, undo_operation_id=op(), project_id=PROJECT_ALPHA
            ),
        )
        forget_row(store, memory_id, project_id=PROJECT_ALPHA)
        bump(
            "restore",
            lambda: store.restore(operation_id=op(), project_id=PROJECT_ALPHA, memory_id=memory_id),
        )
        bump("queue_candidate", lambda: _pending_fingerprint(store, "A queued fact."))
        accepted = _pending_fingerprint(store, "An accepted fact.")
        bump(
            "accept_pending",
            lambda: store.accept_pending(
                operation_id=op(),
                project_id=PROJECT_ALPHA,
                session_id="session-1",
                content_fingerprint=accepted,
            ),
        )
        dropped = _pending_fingerprint(store, "A dropped fact.")
        bump(
            "delete_pending_candidate",
            lambda: store.delete_pending_candidate(
                session_id="session-1", content_fingerprint=dropped, project_id=PROJECT_ALPHA
            ),
        )
        bump(
            "store_memory_vectors",
            lambda: store.store_memory_vectors(
                model_key="m",
                vectors=[
                    (target, [1.0, 0.0])
                    for target in store.vector_targets(model_key="m", dims=0, limit=4)
                ],
            ),
        )
        bump(
            "apply_reflection",
            lambda: store.apply_reflection(
                session_id="chat-1",
                project_id=PROJECT_ALPHA,
                capture="auto",
                expected_fingerprint=None,
                cursor=ReflectionCursor(2, "m-2", "sha256:" + "c" * 64, "inc_1", 1),
                proposals=(),
                recap="A chat about tea.",
                is_policy_stale=lambda: False,
            ),
        )
        bump(
            "import_session",
            lambda: store.import_session(
                session_id="imported",
                project_id=PROJECT_ALPHA,
                notes=[{"text": "Imported tea fact.", "kind": "fact", "origin": "jenny"}],
            ),
        )
        _drive_specialist_writes(store, bump)
        bump("clear_suppressions", lambda: store.clear_suppressions(project_id=PROJECT_ALPHA))
        bump("purge_session", lambda: store.purge_session("imported"))
        erased = saved_id(remember(store, "Erase this fact."))
        bump("erase", lambda: store.erase(project_id=PROJECT_ALPHA, memory_id=erased))
        moved = saved_id(remember(store, "Move this fact."))
        bump("archive_project", lambda: store.archive_project(PROJECT_ALPHA))
        bump(
            "restore_to",
            lambda: store.restore_to(
                operation_id=op(),
                project_id=PROJECT_ALPHA,
                memory_id=moved,
                target_project_id=OTHER_PROJECT,
            ),
        )
        bump("unarchive_project", lambda: store.unarchive_project(PROJECT_ALPHA))

        public = {
            name for owner in (MemoryStore, SpecialistRows) for name in dir(owner)
            if not name.startswith("_")
        }
        assert public - _MEMORY_READERS == driven, "classify each new public method"
    finally:
        store.close()
