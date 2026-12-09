/* renderer/chat/renderer-manual-compaction-divider.js - the persisted "Context compacted" divider of a manual compaction (UMD) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererManualCompactionDivider = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* An automatic compaction is a turn event, so its divider is a projected
     system_notice row. A manual one (/compact, the meter's Compact now) has no
     turn: the session summary's compaction_context (the saved snapshot) is its
     only record. Hydration appends the same system_notice row, rendered by
     renderContextCompactedNotice, to the turn that ends at the snapshot's
     boundary message, so the divider sits where the compaction ran, survives a
     reload, and leaves when the snapshot is replaced or invalidated. */

  function normalizeId(value) {
    return String(value == null ? '' : value).trim();
  }

  // The saved summary's text from the last Compact now result, by session (row 230 audit M2). Memory
  // only and bounded: the session summary never carries it, so after a reload the tray is empty.
  const MAX_REMEMBERED_EXCERPTS = 32;
  const excerpts = new Map();

  function rememberSummaryExcerpt(sessionId, result) {
    const id = normalizeId(sessionId);
    const excerpt = String((result && result.summary_excerpt) || '').slice(0, 8000);
    if (!id || !excerpt) return;
    excerpts.delete(id);
    excerpts.set(id, {
      excerpt,
      tokensBefore: Math.max(0, Number(result.tokens_before) || 0),
      tokensAfter: Math.max(0, Number(result.tokens_after) || 0),
    });
    while (excerpts.size > MAX_REMEMBERED_EXCERPTS) excerpts.delete(excerpts.keys().next().value);
  }

  // The divider for this session, or null when its snapshot is not manual.
  function resolveManualCompaction(state, sessionId) {
    const id = normalizeId(sessionId);
    const sessions = Array.isArray(state && state.sessions) ? state.sessions : [];
    const summary = id ? sessions.find((session) => normalizeId(session && session.id) === id) : null;
    const context = summary && summary.compaction_context;
    if (!context || typeof context !== 'object' || normalizeId(context.origin) !== 'manual') return null;
    const boundaryMessageId = normalizeId(context.boundary_message_id);
    if (!boundaryMessageId) return null;
    const createdAt = normalizeId(context.created_at);
    const tokensBefore = Math.max(0, Number(context.tokens_before) || 0);
    const tokensAfter = Math.max(0, Number(context.tokens_after) || 0);
    const remembered = excerpts.get(id);
    const summaryExcerpt = remembered && remembered.tokensBefore === tokensBefore
      && remembered.tokensAfter === tokensAfter ? remembered.excerpt : '';
    return Object.freeze({
      key: ['manual', boundaryMessageId, createdAt, tokensBefore, tokensAfter, summaryExcerpt.length].join('|'),
      boundaryMessageId,
      contextCompacted: Object.freeze({
        strategy: normalizeId(context.strategy) || 'full',
        phase: 'manual',
        tokensBefore,
        tokensAfter,
        summaryStatus: 'created',
        summaryPersisted: true,
        occurredAt: createdAt,
        targetMet: context.target_met !== false,
        summarySourceDroppedMessages: Math.max(0, Number(context.summary_source_dropped_messages) || 0),
        summaryExcerpt,
      }),
    });
  }

  // `rows` with the divider appended when `turn` holds the boundary message; the
  // same array otherwise. Never mutates `rows` (the per-turn cache shares them).
  function appendManualCompactionRow(rows, turn, divider) {
    const sourceRows = Array.isArray(rows) ? rows : [];
    if (!divider) return sourceRows;
    const sourceMessageIds = Array.isArray(turn && turn.source_message_ids) ? turn.source_message_ids : [];
    if (!sourceMessageIds.some((messageId) => normalizeId(messageId) === divider.boundaryMessageId)) return sourceRows;
    // A trailing row joins the article of the turn's last rendered message.
    let renderMessageId = '';
    for (let index = sourceRows.length - 1; index >= 0 && !renderMessageId; index -= 1) {
      const row = sourceRows[index];
      if (row && normalizeId(row.kind) !== 'user_bubble') renderMessageId = normalizeId(row.render_message_id);
    }
    if (!renderMessageId) return sourceRows;
    const turnId = normalizeId(turn && turn.turn_id);
    // A synthetic primary id: a real one would resolve the auto notice's message
    // and share its expand-toggle id.
    const primaryMessageId = `manual-compaction:${divider.boundaryMessageId}`;
    return [...sourceRows, {
      row_id: `row:${primaryMessageId}`,
      turn_id: turnId,
      kind: 'system_notice',
      primary_message_id: primaryMessageId,
      render_message_id: renderMessageId,
      source_message_ids: [primaryMessageId],
      first_event_sort_key: [Number.MAX_SAFE_INTEGER, 0, 0],
      source_events: [],
      projection_fingerprint: divider.key,
      payload: { subkind: 'context_compacted', context_compacted: { ...divider.contextCompacted } },
    }];
  }

  return { resolveManualCompaction, appendManualCompactionRow, rememberSummaryExcerpt };
});
