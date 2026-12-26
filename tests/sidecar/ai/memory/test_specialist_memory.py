"""Specialist memory (row 257 Wave 5): namespaces never mix, and deletes leave nothing behind."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from sidecar.ai.memory import specialist_memory, store_specialist
from sidecar.ai.memory.service import MemoryService
from sidecar.ai.memory.store import MemoryStore
from sidecar.ai.memory.store_specialist import (
    MAX_ROWS_PER_NAMESPACE,
    SpecialistAuthor,
    SpecialistNamespace,
    SpecialistRows,
)
from sidecar.exceptions import MemoryStoreError
from tests.sidecar.ai.memory.fake_embedder import FakeEmbedder
from tests.sidecar.ai.memory.memory_v9_helpers import WallClock, remember

ALPHA, BETA = "project_alpha", "project_beta"
SHA_A, SHA_B = "a" * 64, "b" * 64
LOCAL = SpecialistAuthor(SHA_A, "local", "attempt-1", "helper-1")
CLOUD = SpecialistAuthor(SHA_A, "cloud", "attempt-2", "helper-2")


def _ns(origin: str = "project", name: str = "reviewer", project: str = ALPHA,
        scope: str = "project") -> SpecialistNamespace:
    return SpecialistNamespace(origin, name, project, scope)


@pytest.fixture
def store(tmp_path: Path) -> Iterator[MemoryStore]:
    memory_store = MemoryStore(tmp_path / "memory.db", clock=WallClock())
    try:
        yield memory_store
    finally:
        memory_store.close()


def _service(store: MemoryStore, embedder: Any = None) -> MemoryService:
    return MemoryService(
        store, hybrid_recall_enabled=embedder is not None, embedder_source=lambda: embedder
    )


def _texts(rows: list[Any]) -> list[str]:
    return [row.lesson_text for row in rows]


def _holds(store: MemoryStore, needle: str) -> list[str]:
    """Every table of the file that still holds *needle*, derived ones included."""
    found = []
    tables = [row[0] for row in store._connection.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
    )]
    for table in tables:
        rows = store._connection.execute(f'SELECT * FROM "{table}"').fetchall()
        if needle.lower() in repr(rows).lower():
            found.append(table)
    return found


SEPARATE = {
    "same name in two projects": (_ns(project=ALPHA), _ns(project=BETA)),
    "a project one shadowing a personal one": (_ns("project"), _ns("personal")),
    "a built-in and a personal one": (_ns("builtin"), _ns("personal")),
    "two ids": (_ns(name="reviewer"), _ns(name="reviewer-2")),
    "two scopes": (_ns("personal", scope="project"), _ns("personal", scope="local")),
    "every project and one project": (
        _ns("personal", project="", scope="user"), _ns("personal", scope="project"),
    ),
}


@pytest.mark.parametrize("pair", SEPARATE.values(), ids=SEPARATE.keys())
def test_two_namespaces_never_share_a_note(
    store: MemoryStore, pair: tuple[SpecialistNamespace, SpecialistNamespace]
) -> None:
    mine, other = pair
    embedder = FakeEmbedder()
    service = _service(store, embedder)
    specialists = service.specialists
    assert specialists is not None
    specialists.remember(mine, "The user drives an old automobile.", author=LOCAL)
    # The same text is a separate row for the other one, not a duplicate of mine.
    specialists.remember(other, "Prefers short reports.", author=LOCAL)
    service.embed_step()

    for query in ("automobile", "car", "short reports"):
        assert "The user drives an old automobile." not in _texts(
            specialists.recall(other, query, limit=8, resource_class="local")
        )
    assert _texts(specialists.recall(mine, "car", limit=8, resource_class="local")) == [
        "The user drives an old automobile."
    ]
    assert _texts(specialists.prompt_notes(other, "automobile", resource_class="local")) == [
        "Prefers short reports."
    ]
    row = specialists.active(mine, resource_class="local")[0]
    assert specialists.delete(row.id, namespace=other) == 0
    assert specialists.remember(other, "The user drives an old automobile.", author=LOCAL)[
        0
    ] == "saved"


def test_a_project_specialist_cannot_have_a_namespace_that_spans_projects(
    store: MemoryStore,
) -> None:
    for bad in (("project", "reviewer", "", "user"), ("project", "reviewer", ALPHA, "user"),
                ("personal", "reviewer", ALPHA, "user"), ("personal", "reviewer", "", "project"),
                ("personal", "../x", ALPHA, "project"), ("other", "reviewer", ALPHA, "project")):
        with pytest.raises(ValueError):
            SpecialistNamespace(*bad)
    # The table refuses it too, for a caller that skips the constructor.
    values = ("reviewer", "note", "fp", "active", SHA_A, "local", "a", "s", "t", "t")
    for origin, project, scope in (("project", "", "user"), ("personal", ALPHA, "user"),
                                   ("personal", "", "project")):
        with pytest.raises(sqlite3.IntegrityError):
            store._connection.execute(
                "INSERT INTO specialist_memories (origin, project_id, scope, specialist_id, "
                "lesson_text, content_fingerprint, status, definition_sha256, "
                "origin_resource_class, created_by_attempt_id, session_id, created_at, "
                "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (origin, project, scope, *values),
            )


def test_jennys_own_memory_and_specialist_notes_stay_apart(store: MemoryStore) -> None:
    service = _service(store)
    assert service.specialists is not None and service.approved is not None
    service.specialists.remember(_ns(), "The staging cluster is called harbor.", author=LOCAL)
    remember(store, "The release train leaves on Thursdays.", project_id=ALPHA)

    recalled = service.recall("harbor release staging Thursdays", limit=8, project_id=ALPHA,
                              include_general=True)
    assert _texts(recalled) == ["The release train leaves on Thursdays."]
    assert _texts(service.approved.get_all_memories(project_id=ALPHA)) == [
        "The release train leaves on Thursdays."
    ]
    assert service.specialists.recall(_ns(), "release Thursdays", limit=8,
                                      resource_class="local") == []


def test_every_delete_removes_the_text_and_its_embedding(store: MemoryStore) -> None:
    service = _service(store, FakeEmbedder())
    specialists = service.specialists
    assert specialists is not None

    def _fill() -> None:
        specialists.remember(_ns(), "Zebra one lives in alpha.", author=LOCAL)
        specialists.remember(_ns("personal"), "Zebra two is personal.", author=LOCAL)
        specialists.remember(_ns(project=BETA), "Walrus stays in beta.", author=LOCAL)
        assert service.embed_step()["remaining"] == 0

    def _vectors() -> int:
        return int(store._connection.execute(
            "SELECT COUNT(*) FROM specialist_memory_vectors"
        ).fetchone()[0])

    _fill()
    assert _vectors() == 3
    row = specialists.active(_ns(), resource_class="local")[0]
    assert specialists.handle({"action": "delete", "memory_id": row.id}) == {"changed": 1}
    assert _vectors() == 2 and _holds(store, "Zebra one") == []

    assert specialists.handle({
        "action": "purge", "origin": "personal", "specialist_id": "reviewer", "project_id": "",
    }) == {"changed": 1}
    assert _vectors() == 1 and _holds(store, "Zebra two") == []

    _fill()
    store.archive_project(ALPHA)
    assert _holds(store, "Zebra") == [] and _vectors() == 1
    assert _texts(specialists.active(_ns(project=BETA), resource_class="local")) == [
        "Walrus stays in beta."
    ]
    # A helper still running when its project went cannot put a note back.
    assert specialists.remember(_ns(), "Zebra three.", author=LOCAL) == ("project_archived", None)
    assert _holds(store, "Zebra") == []


def test_purging_a_project_specialist_leaves_the_same_name_elsewhere(store: MemoryStore) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    for namespace in (_ns(), _ns(scope="local"), _ns("personal"), _ns(project=BETA)):
        specialists.remember(namespace, "A note.", author=LOCAL)
    assert specialists.handle({
        "action": "purge", "origin": "project", "specialist_id": "reviewer", "project_id": ALPHA,
    }) == {"changed": 2}
    left = {(row.origin, row.project_id) for row in SpecialistRows(store).specialist_list()}
    assert left == {("personal", ALPHA), ("project", BETA)}
    for bad in (("project", ""), ("personal", ALPHA), ("builtin", "")):
        with pytest.raises(ValueError):
            SpecialistRows(store).specialist_purge(bad[0], "reviewer", bad[1])


def test_local_notes_of_a_local_model_are_withheld_from_a_cloud_route(store: MemoryStore) -> None:
    service = _service(store, FakeEmbedder())
    specialists = service.specialists
    assert specialists is not None
    here, shared = _ns(scope="local"), _ns(scope="project")
    specialists.remember(here, "The car key is under the mat.", author=LOCAL)
    specialists.remember(here, "The car is red.", author=CLOUD)
    specialists.remember(shared, "The car is parked outside.", author=LOCAL)
    service.embed_step()

    assert _texts(specialists.recall(here, "car key", limit=8, resource_class="cloud")) == [
        "The car is red."
    ]
    assert _texts(specialists.prompt_notes(here, "automobile", resource_class="cloud")) == [
        "The car is red."
    ]
    assert len(specialists.recall(here, "car", limit=8, resource_class="local")) == 2
    assert _texts(specialists.recall(shared, "car", limit=8, resource_class="cloud")) == [
        "The car is parked outside."
    ]


def test_a_note_waiting_for_approval_is_not_used_until_approved(store: MemoryStore) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    status, row = specialists.remember(_ns(), "Use tabs.", author=LOCAL, needs_approval=True)
    assert status == "pending" and row is not None
    assert specialists.recall(_ns(), "tabs", limit=8, resource_class="local") == []
    assert specialists.prompt_notes(_ns(), "tabs", resource_class="local") == []
    assert specialists.remember(_ns(), "use  TABS.", author=LOCAL)[0] == "duplicate"

    assert specialists.handle({"action": "approve", "memory_id": row.id}) == {"changed": 1}
    assert _texts(specialists.recall(_ns(), "tabs", limit=8, resource_class="local")) == [
        "Use tabs."
    ]
    assert specialists.handle({"action": "approve", "memory_id": row.id}) == {"changed": 0}


def test_an_edited_definition_is_visible_on_its_notes_until_the_owner_keeps_them(
    store: MemoryStore,
) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    specialists.remember(_ns(), "Use tabs.", author=LOCAL)
    namespace = {"origin": "project", "specialist_id": "reviewer", "project_id": ALPHA,
                 "scope": "project"}
    assert [row["definition_sha256"] for row in specialists.handle({"action": "list"})[
        "memories"]] == [SHA_A]
    assert specialists.handle({
        "action": "keep", "namespace": namespace, "definition_sha256": SHA_B,
    }) == {"changed": 1}
    assert specialists.handle({"action": "list"})["memories"][0]["definition_sha256"] == SHA_B
    assert specialists.handle({"action": "clear", "namespace": namespace}) == {"changed": 1}
    assert _holds(store, "Use tabs.") == []


def test_a_relink_moves_notes_to_a_new_id_and_nowhere_else(store: MemoryStore) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    old, new = _ns(name="reviewer"), _ns(name="code-reviewer")
    specialists.remember(old, "Use tabs.", author=LOCAL)
    specialists.remember(old, "Short names.", author=LOCAL)
    specialists.remember(new, "Use tabs.", author=LOCAL)
    assert SpecialistRows(store).specialist_relink(old, new) == {"moved": 1, "dropped": 1}
    assert sorted(_texts(specialists.active(new, resource_class="local"))) == [
        "Short names.", "Use tabs.",
    ]
    for target in (_ns(project=BETA), _ns("personal"), _ns(scope="local")):
        with pytest.raises(ValueError):
            SpecialistRows(store).specialist_relink(new, target)


def test_a_full_namespace_says_so_and_a_relink_that_does_not_fit_moves_nothing(
    store: MemoryStore,
) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    full, small = _ns(name="full"), _ns(name="small")
    for index in range(MAX_ROWS_PER_NAMESPACE):
        assert specialists.remember(full, f"Note number {index}.", author=LOCAL)[0] == "saved"
    assert specialists.remember(full, "One more.", author=LOCAL) == ("full", None)
    specialists.remember(small, "Only here.", author=LOCAL)
    assert SpecialistRows(store).specialist_relink(small, full) == {"moved": 0, "dropped": 0, "full": 1}
    assert _texts(specialists.active(small, resource_class="local")) == ["Only here."]


def test_a_credential_is_not_stored(store: MemoryStore) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    with pytest.raises(MemoryStoreError):
        specialists.remember(
            _ns(), "The key is sk-proj-" + "A1b2C3d4" * 6, author=LOCAL
        )
    assert SpecialistRows(store).specialist_list() == []


def test_the_owners_list_is_cut_by_age_not_by_specialist(
    store: MemoryStore, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(store_specialist, "MAX_LISTED_ROWS", 2)
    monkeypatch.setattr(specialist_memory, "MAX_LISTED_ROWS", 2)
    alpha, beta = _ns(project=ALPHA), _ns(project=BETA)
    specialists = _service(store).specialists
    assert specialists is not None
    for namespace, text, waits in ((alpha, "Oldest.", False), (alpha, "Waiting.", True),
                                   (alpha, "Middle.", False), (beta, "Newest.", False)):
        specialists.remember(namespace, text, author=LOCAL, needs_approval=waits)
    listed = specialists.handle({"action": "list"})
    assert listed["truncated"] is True
    assert [row["lesson_text"] for row in listed["memories"]] == ["Waiting.", "Newest."]


def test_prompt_notes_put_matches_first_and_stay_bounded(store: MemoryStore) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    specialists.remember(_ns(), "The parser lives in core.", author=LOCAL)
    for index in range(30):
        specialists.remember(_ns(), f"Filler {index} " + "x" * 300, author=LOCAL)
    notes = _texts(specialists.prompt_notes(_ns(), "Review the parser", resource_class="local"))
    assert notes[0] == "The parser lives in core."
    assert sum(len(text) for text in notes) <= 2_400 and len(notes) <= 12


@pytest.mark.parametrize("params", [
    {}, {"action": "drop"}, {"action": ["list"]}, {"action": "delete"},
    {"action": "delete", "memory_id": True}, {"action": "clear"},
    {"action": "clear", "namespace": {"origin": "project", "specialist_id": "reviewer"}},
    {"action": "clear", "namespace": {"origin": "project", "specialist_id": "reviewer",
                                      "project_id": "", "scope": "project"}},
    {"action": "keep", "namespace": {"origin": "project", "specialist_id": "reviewer",
                                     "project_id": ALPHA, "scope": "project"},
     "definition_sha256": "short"},
    {"action": "purge", "origin": "builtin", "specialist_id": "explore", "project_id": ""},
])
def test_a_malformed_owner_request_is_refused(store: MemoryStore, params: dict[str, Any]) -> None:
    specialists = _service(store).specialists
    assert specialists is not None
    with pytest.raises(ValueError):
        specialists.handle(params)
