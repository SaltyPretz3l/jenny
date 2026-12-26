"""Conversation search (lexical and hybrid) and the bounded embed step."""

from __future__ import annotations

import random
from collections.abc import Iterator
from pathlib import Path

import pytest

import sidecar.ai.conversations.search as search_module
import sidecar.ai.semantic.vectors as vectors_module
from sidecar.ai.conversations.search import embed_step, search_conversations
from sidecar.ai.conversations.store import ConversationStore
from tests.sidecar.ai.conversations.helpers import FakeClock, SynonymProvider, handle, session
from tests.sidecar.ai.semantic.fakes import unavailable


@pytest.fixture
def db(tmp_path: Path) -> Iterator[ConversationStore]:
    store = ConversationStore(tmp_path / "conversation-index.db")
    yield store
    store.close()


def _search(db: ConversationStore, query: str, **extra: object) -> dict:
    params: dict = {
        "query": query, "project_id": "project_general", "exclude_session_ids": [],
        "limit": 5, "embedder": None,
    }
    params.update(extra)
    return search_conversations(db, **params)


def test_lexical_search_with_the_embedder_off(db: ConversationStore) -> None:
    db.replace_session(session("s1", ["we picked postgres for the ledger", "ok"], title="DB"))
    db.replace_session(session("s2", ["the cat sat on the mat"]))

    result = _search(db, "Which database? postgres ledger")

    assert result["ok"] is True and result["mode"] == "lexical"
    assert "reason" not in result
    [hit] = result["hits"]
    assert set(hit) == {"session_id", "title", "message_id", "role", "created_at",
                        "snippet", "score"}
    assert (hit["session_id"], hit["title"], hit["message_id"], hit["role"]) == (
        "s1", "DB", "s1-m0", "user")
    assert "postgres" in hit["snippet"] and len(hit["snippet"]) <= 280


def test_scope_isolates_projects_and_excluded_sessions(db: ConversationStore) -> None:
    db.replace_session(session("mine", ["rocket launch plan"], project_id="p1"))
    db.replace_session(session("other", ["rocket launch plan"], project_id="p2"))
    db.replace_session(session("current", ["rocket launch plan"], project_id="p1"))

    hits = _search(db, "rocket", project_id="p1", exclude_session_ids=["current"])["hits"]

    assert [hit["session_id"] for hit in hits] == ["mine"]


def test_no_project_spans_every_project_and_still_excludes(db: ConversationStore) -> None:
    # Row 69: the primary chat's all_projects search passes project_id=None.
    db.replace_session(session("mine", ["rocket launch plan"], project_id="p1"))
    db.replace_session(session("other", ["rocket launch plan"], project_id="p2"))
    db.replace_session(session("current", ["rocket launch plan"], project_id="p1"))

    hits = _search(db, "rocket", project_id=None, exclude_session_ids=["current"])["hits"]

    assert sorted(hit["session_id"] for hit in hits) == ["mine", "other"]


def test_hybrid_search_spans_every_project_without_a_project(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("s1", ["car trouble"], project_id="p1"))
    db.replace_session(session("s2", ["car trouble again"], project_id="p2"))
    embed_step(db, handle(provider), budget_seconds=2.0, batch=8)

    narrow = _search(db, "automobile", project_id="p1", embedder=handle(provider))
    wide = _search(db, "automobile", project_id=None, embedder=handle(provider))

    assert [hit["session_id"] for hit in narrow["hits"]] == ["s1"]
    assert sorted(hit["session_id"] for hit in wide["hits"]) == ["s1", "s2"]


def test_at_most_two_hits_per_session(db: ConversationStore) -> None:
    db.replace_session(session("busy", ["orbit one", "orbit two", "orbit three", "orbit four"]))
    db.replace_session(session("quiet", ["orbit five"]))

    hits = _search(db, "orbit", limit=10)["hits"]

    by_session = [hit["session_id"] for hit in hits]
    assert by_session.count("busy") == 2 and by_session.count("quiet") == 1


def test_limit_and_snippet_clip(db: ConversationStore) -> None:
    long_text = "needle " + "hay " * 600
    for name in ("a", "b", "c"):
        db.replace_session(session(name, [long_text[:2000]]))

    hits = _search(db, "needle", limit=2)["hits"]

    assert len(hits) == 2
    assert all(len(hit["snippet"]) <= 280 for hit in hits)


def test_hybrid_finds_a_paraphrase_the_words_miss(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("s1", ["car trouble"]))
    db.replace_session(session("s2", ["lunch was tasty"]))
    assert embed_step(db, handle(provider), budget_seconds=2.0, batch=8)["embedded"] == 2

    lexical = _search(db, "automobile")
    hybrid = _search(db, "automobile", embedder=handle(provider))

    assert lexical["hits"] == []
    assert hybrid["mode"] == "hybrid"
    assert [hit["session_id"] for hit in hybrid["hits"]] == ["s1"]
    assert provider.calls[-1] == ["query: automobile"]


def test_hybrid_fuses_both_lists(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("words", ["vehicle insurance renewal"]))
    db.replace_session(session("meaning", ["car car car"]))
    db.replace_session(session("noise", ["weather report"]))
    embed_step(db, handle(provider), budget_seconds=2.0, batch=8)

    hits = _search(db, "vehicle insurance", embedder=handle(provider))["hits"]

    assert [hit["session_id"] for hit in hits][:2] == ["words", "meaning"]
    assert hits[0]["score"] > hits[1]["score"] > 0


def test_embedder_failure_falls_back_to_lexical(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("s1", ["vehicle notes"]))
    embed_step(db, handle(provider), budget_seconds=2.0, batch=8)
    provider.fail_with = unavailable()

    result = _search(db, "vehicle", embedder=handle(provider))

    assert (result["mode"], result["reason"]) == ("lexical", "embedder_unavailable")
    assert [hit["session_id"] for hit in result["hits"]] == ["s1"]


def test_vectors_of_another_model_are_ignored(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("s1", ["my car broke down"]))
    embed_step(db, handle(provider, "model-a"), budget_seconds=2.0, batch=8)

    result = _search(db, "automobile", embedder=handle(provider, "model-b"))

    assert result["mode"] == "hybrid" and result["hits"] == []


def test_embed_step_respects_the_budget(db: ConversationStore) -> None:
    clock = FakeClock()
    provider = SynonymProvider(clock=clock, seconds_per_call=0.6)
    db.replace_session(session("s1", [f"message {n}" for n in range(6)], title="Plans"))

    result = embed_step(db, handle(provider), budget_seconds=1.0, batch=2, clock=clock)

    assert result == {"ok": True, "embedded": 4, "remaining": 2}
    assert provider.calls[0] == ["Plans | message 0", "Plans | message 1"]


def test_embed_step_switches_model_keys(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("s1", ["one", "two", "three"]))
    embed_step(db, handle(provider, "model-a"), budget_seconds=2.0, batch=8)

    result = embed_step(db, handle(provider, "model-b"), budget_seconds=2.0, batch=2)

    assert result["embedded"] == 3 and result["remaining"] == 0
    assert db.vector_model_keys() == {"model-b": 3}
    assert db.index_state()["vector_count"] == 3


def test_embed_step_without_an_embedder(db: ConversationStore) -> None:
    db.replace_session(session("s1", ["one", "two"]))

    assert embed_step(db, None, budget_seconds=1.0, batch=4) == {
        "ok": True, "embedded": 0, "remaining": 2, "reason": "embedder_off"}


def test_embed_step_reports_an_embedder_failure(db: ConversationStore) -> None:
    provider = SynonymProvider()
    provider.fail_with = unavailable()
    db.replace_session(session("s1", ["one"]))

    result = embed_step(db, handle(provider), budget_seconds=1.0, batch=4)

    assert result == {"ok": True, "embedded": 0, "remaining": 1,
                      "reason": "embedder_unavailable"}


SEEDED_DIM = 24


class _FixedProvider(SynonymProvider):
    """Answers every query with one seeded vector."""

    def __init__(self, vector: list[float]) -> None:
        super().__init__()
        self.vector = vector

    def embed_many(self, texts, *, timeout_seconds: float) -> list[list[float]]:
        return [list(self.vector) for _ in texts]


def _seeded(db: ConversationStore) -> list[float]:
    """30 sessions x 10 messages over two projects, seeded vectors (two tied); the query."""
    rng = random.Random(236)

    def gaussian() -> list[float]:
        return [rng.gauss(0.0, 1.0) for _ in range(SEEDED_DIM)]

    for index in range(30):
        texts = [f"seeded note {index} {ordinal}" for ordinal in range(10)]
        db.replace_session(session(f"s{index:02d}", texts, project_id=f"p{index % 2 + 1}"))
    pending = db.messages_missing_vectors("model-a", 1_000)
    vectors: list[tuple[int, list[float]]] = []
    for position, message in enumerate(pending):
        vectors.append((message.rowid, vectors[-1][1] if position == 121 else gaussian()))
    db.store_vectors("model-a", vectors)
    anchor = vectors[120][1]
    return [value + 0.7 * noise for value, noise in zip(anchor, gaussian(), strict=True)]


def _seeded_hits(db: ConversationStore, query: list[float], **scope: object) -> list[tuple]:
    result = _search(db, "zzzz", limit=20, embedder=handle(_FixedProvider(query)), **scope)
    assert result["mode"] == "hybrid"
    return [(hit["session_id"], hit["message_id"], hit["score"]) for hit in result["hits"]]


# Captured from the pre-change implementation (float32 matmul / fsum loop) on this fixture.
EXPECTED_P1_EXCLUDED: list[tuple[str, str, float]] = [('s08', 's08-m0', 0.016393), ('s06', 's06-m2', 0.016129), ('s16', 's16-m5', 0.015873),
 ('s04', 's04-m4', 0.015625), ('s08', 's08-m2', 0.015385), ('s26', 's26-m0', 0.015152),
 ('s14', 's14-m0', 0.014925), ('s00', 's00-m9', 0.014706), ('s06', 's06-m4', 0.014493),
 ('s10', 's10-m7', 0.014286), ('s28', 's28-m2', 0.014085), ('s22', 's22-m1', 0.013889),
 ('s26', 's26-m7', 0.013699), ('s04', 's04-m0', 0.013514)]
EXPECTED_ALL_PROJECTS: list[tuple[str, str, float]] = [('s12', 's12-m1', 0.016393), ('s12', 's12-m0', 0.016129), ('s08', 's08-m0', 0.015873),
 ('s06', 's06-m2', 0.015625), ('s11', 's11-m8', 0.015385), ('s16', 's16-m5', 0.015152),
 ('s19', 's19-m3', 0.014925), ('s07', 's07-m2', 0.014706), ('s04', 's04-m4', 0.014493),
 ('s01', 's01-m5', 0.014286), ('s08', 's08-m2', 0.014085), ('s26', 's26-m0', 0.013889),
 ('s17', 's17-m3', 0.013699), ('s14', 's14-m0', 0.013514), ('s00', 's00-m9', 0.013333),
 ('s06', 's06-m4', 0.013158), ('s13', 's13-m9', 0.012987), ('s10', 's10-m7', 0.012821),
 ('s15', 's15-m2', 0.012658), ('s21', 's21-m1', 0.0125)]


@pytest.mark.parametrize("numpy_available", [True, False])
def test_vector_ranking_matches_the_pre_change_order(
    db: ConversationStore, monkeypatch: pytest.MonkeyPatch, numpy_available: bool
) -> None:
    query = _seeded(db)
    if not numpy_available:
        monkeypatch.setattr(vectors_module, "load_numpy", lambda: None)

    assert _seeded_hits(db, query, project_id="p1", exclude_session_ids=["s12"]) == (
        EXPECTED_P1_EXCLUDED)
    assert _seeded_hits(db, query, project_id=None) == EXPECTED_ALL_PROJECTS


def _count_vector_reads(db: ConversationStore, monkeypatch: pytest.MonkeyPatch) -> list[tuple]:
    reads: list[tuple] = []
    real = db.scan_vectors

    def spy(*args, **kwargs):
        reads.append(args)
        return real(*args, **kwargs)

    monkeypatch.setattr(db, "scan_vectors", spy)
    return reads


def _uncached(db: ConversationStore, query: list[float], **scope: object) -> list[tuple]:
    vectors_module.configure_vector_matrix_cache({"vector_matrix_cache": False})
    try:
        return _seeded_hits(db, query, **scope)
    finally:
        vectors_module.configure_vector_matrix_cache({})


def test_switching_the_excluded_chat_reuses_the_cached_matrix(
    db: ConversationStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    query = _seeded(db)
    expected = {name: _uncached(db, query, project_id=None, exclude_session_ids=[name])
                for name in ("s12", "s08")}
    reads = _count_vector_reads(db, monkeypatch)

    for name in ("s12", "s08", "s12"):
        assert _seeded_hits(db, query, project_id=None, exclude_session_ids=[name]) == (
            expected[name])
    assert len(reads) == 1, "the exclude is a mask, never part of the cache key"
    db.purge(["s01"])  # a write moves the revision
    _seeded_hits(db, query, project_id=None)
    assert len(reads) == 2


def test_excluded_chats_past_the_cached_margin_read_sqlite(
    db: ConversationStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    query = _seeded(db)
    monkeypatch.setattr(search_module, "MAX_SIMILARITY_SCAN_ROWS", 50)
    monkeypatch.setattr(search_module, "MAX_MESSAGES_PER_SESSION", 5)
    scope = {"project_id": None, "exclude_session_ids": ["s29", "s28"]}
    expected = _uncached(db, query, **scope)
    reads = _count_vector_reads(db, monkeypatch)

    assert _seeded_hits(db, query, **scope) == expected
    assert [read[3] for read in reads] == [(), ["s29", "s28"]], "cached window, then SQLite"


def test_one_excluded_chat_inside_the_margin_keeps_the_sql_window(
    db: ConversationStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    query = _seeded(db)
    monkeypatch.setattr(search_module, "MAX_SIMILARITY_SCAN_ROWS", 50)
    monkeypatch.setattr(search_module, "MAX_MESSAGES_PER_SESSION", 10)
    scope = {"project_id": None, "exclude_session_ids": ["s29"]}
    expected = _uncached(db, query, **scope)
    reads = _count_vector_reads(db, monkeypatch)

    assert _seeded_hits(db, query, **scope) == expected
    assert [read[3] for read in reads] == [()], "scored from the truncated cached window"


def test_as_typed_matches_the_last_word_as_a_prefix(db: ConversationStore) -> None:
    db.replace_session(session("s1", ["the deposit cleared on monday"]))
    db.replace_session(session("s2", ["lunch was tasty"]))

    assert _search(db, "depos")["hits"] == []
    assert [hit["session_id"] for hit in _search(db, "depos", as_typed=True)["hits"]] == ["s1"]


def test_as_typed_leaves_earlier_words_whole(db: ConversationStore) -> None:
    db.replace_session(session("whole", ["bank statement"]))
    db.replace_session(session("part", ["bankruptcy filing"]))
    db.replace_session(session("last", ["the statements arrived"]))

    hits = _search(db, "bank stateme", as_typed=True)["hits"]

    # "bank" does not reach "bankruptcy"; "stateme" reaches "statement" and "statements".
    assert sorted(hit["session_id"] for hit in hits) == ["last", "whole"]


def test_as_typed_never_embeds(db: ConversationStore) -> None:
    provider = SynonymProvider()
    db.replace_session(session("s1", ["car trouble"]))
    embed_step(db, handle(provider), budget_seconds=2.0, batch=8)
    calls = len(provider.calls)

    result = _search(db, "automobile", embedder=handle(provider), as_typed=True)

    assert result == {"ok": True, "mode": "lexical", "hits": []}
    assert len(provider.calls) == calls


def test_as_typed_takes_a_lone_stopword_as_the_start_of_a_word(db: ConversationStore) -> None:
    db.replace_session(session("s1", ["music theory notes"]))
    db.replace_session(session("s2", ["invoice for march"]))

    assert [hit["session_id"] for hit in _search(db, "the", as_typed=True)["hits"]] == ["s1"]
    # After a real word the stopword is noise again: "for" alone does not pull a chat in.
    assert _search(db, "budget for", as_typed=True)["hits"] == []
    assert _search(db, "the")["hits"] == []


def test_as_typed_keeps_the_prefix_past_the_word_cap(db: ConversationStore) -> None:
    db.replace_session(session("s1", ["the deposit cleared"]))
    words = " ".join(f"word{index}" for index in range(search_module.MAX_QUERY_TOKENS + 4))

    assert [hit["session_id"] for hit in _search(db, f"{words} depos", as_typed=True)["hits"]] == [
        "s1"]


@pytest.mark.parametrize("query", [
    '"', 'a" OR b', "foo*", "(", "-x", "NEAR(a b)", "col:umn", "dep OR", "^dep", '""*',
    "\U0001f600", "\u00b2\u00b3 \u2160", "x" * 200, "depos " * 33, "   ",
])
def test_as_typed_treats_query_syntax_as_plain_text(db: ConversationStore, query: str) -> None:
    db.replace_session(session("s1", ["the deposit cleared near foo"]))

    result = _search(db, query, as_typed=True)

    assert result["ok"] is True and result["mode"] == "lexical"
    assert all(hit["session_id"] == "s1" for hit in result["hits"])


@pytest.mark.parametrize("query", ['"', "(", "-x", "*", "a b c", "\U0001f600", "   "])
def test_as_typed_without_a_searchable_word_finds_nothing(
    db: ConversationStore, query: str
) -> None:
    db.replace_session(session("s1", ["a b c x marks the spot"]))

    assert _search(db, query, as_typed=True)["hits"] == []


def test_as_typed_keeps_scope_and_bounds(db: ConversationStore) -> None:
    db.replace_session(session("mine", ["deposit one", "deposit two", "deposit three"],
                               project_id="p1"))
    db.replace_session(session("other", ["deposit four"], project_id="p2"))
    db.replace_session(session("hidden", ["deposit five"], project_id="p1"))

    hits = _search(db, "depos", project_id="p1", exclude_session_ids=["hidden"],
                   as_typed=True, limit=10)["hits"]

    assert [hit["session_id"] for hit in hits] == ["mine", "mine"]
