"""Conversation search (lexical FTS5, hybrid with the catalog embedder) and embed steps.

Lexical search ORs up to 16 quoted query words and orders by ``bm25``. With an
embedder, the query is embedded once (bounded deadline) and ranked by cosine
over the stored message vectors of the same model; both lists are fused by
reciprocal rank. An embedder failure falls back to the lexical list and says
so in ``reason``. ``as_typed`` is for a query still being typed: words only (no
embedding), and the last word also matches as a prefix. Nothing here logs a
query, a snippet or a message.
"""

from __future__ import annotations

import re
import time
from collections.abc import Callable, Iterable, Sequence
from typing import Any, Protocol

from sidecar.ai.conversations.store import MAX_MESSAGES_PER_SESSION, ConversationStore, MessageRow
from sidecar.ai.semantic.vectors import (
    VECTOR_MATRIX_CACHE,
    MatrixBuilder,
    group_mask,
    render_template,
    score_cosine_batch,
)

MAX_QUERY_TOKENS = 16
MAX_HITS_PER_SESSION = 2
MAX_SNIPPET_CHARS = 280
LEXICAL_SCAN_ROWS = 1_000
FUSION_CANDIDATES = 50
MAX_SIMILARITY_SCAN_ROWS = 20_000
COSINE_FLOOR = 0.30
MIN_PREFIX_CHARS = 2
RRF_K = 60
QUERY_EMBED_TIMEOUT_SECONDS = 1.0
# One embed request may outlast the step budget (a CPU embedder answers only
# when the whole batch is done); new requests start only inside the budget.
EMBED_REQUEST_TIMEOUT_SECONDS = 30.0
_SCORE_DECIMALS = 6
_TOKEN_RE = re.compile(r"(?u)[^\W_]{2,}")
_WORD_RE = re.compile(r"(?u)[^\W_]+")
_STOPWORDS = frozenset({
    "an", "as", "at", "be", "by", "if", "in", "is", "it", "me", "my", "of", "on", "or",
    "to", "up", "we", "the", "and", "for", "with", "that", "this", "from", "have", "what",
    "when", "where", "your", "about", "did", "does", "was", "were", "you", "our", "how",
})


class Embedder(Protocol):
    """The ``semantic.runtime.EmbedderHandle`` shape this module reads."""

    @property
    def provider(self) -> Any: ...
    @property
    def model_key(self) -> str: ...
    @property
    def query_template(self) -> str: ...
    @property
    def document_template(self) -> str: ...


def query_tokens(query: str) -> list[str]:
    """Distinct lowercased words (2+ characters, no stopwords), at most 16."""
    tokens: list[str] = []
    for token in _TOKEN_RE.findall(query.lower()):
        if token not in _STOPWORDS and token not in tokens:
            tokens.append(token)
        if len(tokens) == MAX_QUERY_TOKENS:
            break
    return tokens


def typed_prefix(query: str, tokens: Sequence[str]) -> str | None:
    """The last word of a query still being typed, when it can be searched as a prefix.

    It needs 2+ characters. A stopword counts only when no other word does: then
    it is the start of a longer word ("the" for "theory"), not noise.
    """
    words = _WORD_RE.findall(query.lower())
    last = words[-1] if words else ""
    if len(last) < MIN_PREFIX_CHARS or (last in _STOPWORDS and tokens):
        return None
    return last


def _quoted(token: str) -> str:
    """One word as an FTS5 string, so nothing in it is read as query syntax."""
    return '"' + token.replace('"', '""') + '"'


def fts_match(tokens: Sequence[str], prefix: str | None = None) -> str:
    """The words ORed; ``prefix`` joins them as a prefix term, within the word cap."""
    if prefix is None:
        return " OR ".join(_quoted(token) for token in tokens)
    whole = [_quoted(token) for token in tokens if token != prefix][: MAX_QUERY_TOKENS - 1]
    return " OR ".join([*whole, _quoted(prefix) + "*"])


def _snippet(text: str) -> str:
    return " ".join(text.split())[:MAX_SNIPPET_CHARS]


def _per_session_capped(rowids: Iterable[int], session_of: Callable[[int], str],
                        limit: int) -> list[int]:
    kept: list[int] = []
    per_session: dict[str, int] = {}
    for rowid in rowids:
        session_id = session_of(rowid)
        if per_session.get(session_id, 0) >= MAX_HITS_PER_SESSION:
            continue
        per_session[session_id] = per_session.get(session_id, 0) + 1
        kept.append(rowid)
        if len(kept) == limit:
            break
    return kept


def _hit(row: MessageRow, snippet: str, score: float) -> dict[str, Any]:
    return {
        "session_id": row.session_id, "title": row.title, "message_id": row.message_id,
        "role": row.role, "created_at": row.created_at, "snippet": _snippet(snippet),
        "score": round(score, _SCORE_DECIMALS),
    }


def _cached_scores(
    store: ConversationStore, query_vector: list[float], model_key: str,
    project_id: str | None, exclude: Sequence[str],
) -> list[tuple[float, int]] | None:
    """Scores from the cached scope matrix, ``exclude`` masked per request; None: read SQLite.

    The matrix keeps one session more than the scan cap, so the first capped rows left after
    the mask are the SQL read's rows; excluded sessions past that margin fall back to SQLite.
    """
    if not VECTOR_MATRIX_CACHE.active:
        return None
    dim = len(query_vector)
    key = (store.cache_token, model_key, dim, project_id, store.revision_key())
    matrix = VECTOR_MATRIX_CACHE.get(key)
    if matrix is None:
        window = MAX_SIMILARITY_SCAN_ROWS + MAX_MESSAGES_PER_SESSION
        builder = MatrixBuilder(dim, group_field=3)
        beyond = store.scan_vectors(model_key, dim, project_id, (), cap=window,
                                    sink=builder.add, size=builder.reserve)
        matrix = builder.finish(complete=not beyond)
        VECTOR_MATRIX_CACHE.put(key, matrix)
    excluded = set(exclude)
    keep = group_mask(matrix.groups, lambda session_id: session_id not in excluded)
    kept = 0
    for index, allowed in enumerate(keep):
        if allowed:
            kept += 1
            keep[index] = kept <= MAX_SIMILARITY_SCAN_ROWS
    if kept < MAX_SIMILARITY_SCAN_ROWS and not matrix.complete:
        return None
    return score_cosine_batch(query_vector, matrix, expired=None, mask=keep)[0]


def _lexical(store: ConversationStore, query: str, project_id: str | None,
             exclude: Sequence[str], as_typed: bool) -> list[tuple[MessageRow, str, float]]:
    tokens = query_tokens(query)
    prefix = typed_prefix(query, tokens) if as_typed else None
    if not tokens and prefix is None:
        return []
    match = fts_match(tokens, prefix)
    rows = store.lexical_rows(match, project_id, exclude, cap=LEXICAL_SCAN_ROWS)
    sessions = {row.rowid: row.session_id for row, _score in rows}
    kept = _per_session_capped((row.rowid for row, _s in rows), sessions.__getitem__,
                               FUSION_CANDIDATES)
    snippets = store.snippets(match, kept)
    return [(row, snippets[row.rowid], score) for row, score in rows if row.rowid in snippets]


def _lexical_hits(lexical: list[tuple[MessageRow, str, float]], limit: int) -> list[dict]:
    by_rowid = {row.rowid: (row, snippet, -bm25) for row, snippet, bm25 in lexical}
    capped = _per_session_capped(by_rowid, lambda rowid: by_rowid[rowid][0].session_id, limit)
    return [_hit(*by_rowid[rowid]) for rowid in capped]


def _vector(store: ConversationStore, query_vector: list[float], model_key: str,
            project_id: str | None, exclude: Sequence[str]) -> list[int]:
    scores = _cached_scores(store, query_vector, model_key, project_id, exclude)
    if scores is None:
        dim = len(query_vector)
        if MatrixBuilder.available():
            builder = MatrixBuilder(dim)
            store.scan_vectors(model_key, dim, project_id, exclude, cap=MAX_SIMILARITY_SCAN_ROWS,
                               sink=builder.add, size=builder.reserve)
            source: Any = builder.finish(complete=True)
        else:
            source = store.vector_rows(model_key, dim, project_id, exclude,
                                       cap=MAX_SIMILARITY_SCAN_ROWS)
        scores = score_cosine_batch(query_vector, source, expired=None)[0]
    ranked = sorted(
        ((score, rowid) for score, rowid in scores if score >= COSINE_FLOOR),
        key=lambda pair: (-pair[0], -pair[1]),
    )
    return [rowid for _score, rowid in ranked[: FUSION_CANDIDATES * MAX_HITS_PER_SESSION]]


def search_conversations(  # noqa: PLR0913 - the RPC's explicit keyword surface.
    store: ConversationStore,
    *,
    query: str,
    project_id: str | None,
    exclude_session_ids: Sequence[str],
    limit: int,
    embedder: Embedder | None,
    as_typed: bool = False,
) -> dict[str, Any]:
    """Scoped hits, at most ``MAX_HITS_PER_SESSION`` per session and ``limit`` in all.

    ``project_id=None`` searches every project (the primary chat's scope).
    ``as_typed`` ignores ``embedder``.
    """
    exclude = list(dict.fromkeys(exclude_session_ids))
    query_vector: list[float] | None = None
    reason: str | None = None
    model_key = ""
    if embedder is not None and not as_typed:
        model_key = embedder.model_key
        text = render_template(embedder.query_template, text=query, title="")
        try:
            query_vector = embedder.provider.embed_many(
                [text], timeout_seconds=QUERY_EMBED_TIMEOUT_SECONDS)[0]
        except Exception:  # noqa: BLE001 - search falls back to the words.
            reason = "embedder_unavailable"
    lexical = _lexical(store, query, project_id, exclude, as_typed)
    if query_vector is None:
        result: dict[str, Any] = {"ok": True, "mode": "lexical",
                                  "hits": _lexical_hits(lexical, limit)}
        if reason:
            result["reason"] = reason
        return result
    return _hybrid(store, lexical, query_vector, model_key, project_id, exclude, limit)


def _hybrid(  # noqa: PLR0913 - the search's scope, passed through.
    store: ConversationStore,
    lexical: list[tuple[MessageRow, str, float]],
    query_vector: list[float],
    model_key: str,
    project_id: str | None,
    exclude: Sequence[str],
    limit: int,
) -> dict[str, Any]:
    vector_ids = _vector(store, query_vector, model_key, project_id, exclude)
    vector_rows = store.message_rows(vector_ids)
    vector_ids = _per_session_capped(
        (rowid for rowid in vector_ids if rowid in vector_rows),
        lambda rowid: vector_rows[rowid].session_id, FUSION_CANDIDATES)
    scores: dict[int, float] = {}
    for rank, (row, _snippet_text, _bm25) in enumerate(lexical, start=1):
        scores[row.rowid] = 1.0 / (RRF_K + rank)
    for rank, rowid in enumerate(vector_ids, start=1):
        scores[rowid] = scores.get(rowid, 0.0) + 1.0 / (RRF_K + rank)
    rows = {rowid: (row, row.text) for rowid, row in vector_rows.items()}
    rows.update({row.rowid: (row, snippet) for row, snippet, _bm25 in lexical})
    order = sorted(scores, key=lambda rowid: (-scores[rowid], -rowid))
    capped = _per_session_capped(order, lambda rowid: rows[rowid][0].session_id, limit)
    hits = [_hit(rows[rowid][0], rows[rowid][1], scores[rowid]) for rowid in capped]
    return {"ok": True, "mode": "hybrid", "hits": hits}


def embed_step(
    store: ConversationStore,
    embedder: Embedder | None,
    *,
    budget_seconds: float,
    batch: int,
    clock: Callable[[], float] = time.monotonic,
) -> dict[str, Any]:
    """Embed messages lacking a vector for the current model, within one budget."""
    if embedder is None:
        return {"ok": True, "embedded": 0, "remaining": store.count_missing_vectors(None),
                "reason": "embedder_off"}
    deadline = clock() + budget_seconds
    model_key = embedder.model_key
    store.drop_other_models(model_key)
    embedded = 0
    reason: str | None = None
    while clock() < deadline:
        pending = store.messages_missing_vectors(model_key, batch)
        if not pending:
            break
        texts = [render_template(embedder.document_template, text=message.text,
                                 title=message.title) for message in pending]
        try:
            vectors = embedder.provider.embed_many(
                texts, timeout_seconds=EMBED_REQUEST_TIMEOUT_SECONDS)
        except Exception:  # noqa: BLE001 - the step reports, never raises.
            reason = "embedder_unavailable"
            break
        store.store_vectors(model_key, [
            (message.rowid, vector) for message, vector in zip(pending, vectors, strict=True)])
        embedded += len(pending)
    result: dict[str, Any] = {"ok": True, "embedded": embedded,
                              "remaining": store.count_missing_vectors(model_key)}
    if reason:
        result["reason"] = reason
    return result
