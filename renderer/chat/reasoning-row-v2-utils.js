/*
 * Pure helpers for the v2 reasoning-row renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.reasoningRowV2Utils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const REASONING_STATUS_VALUES = Object.freeze([
    'streaming',
    'complete',
    'error',
    'empty',
  ]);
  const SETTLED_MESSAGE_STATUSES = new Set(['complete', 'completed', 'done', 'cancelled', 'canceled', 'aborted']);

  function normalizeReasoningStatus(value) {
    const candidate = String(value || '').trim().toLowerCase();
    if (!candidate) return 'empty';
    return candidate;
  }

  function normalizeMessageStatus(value) {
    return String(value || '').trim().toLowerCase();
  }

  function hasReasoningEntries(entries) {
    return Array.isArray(entries) && entries.length > 0;
  }

  function reasoningStatusTone(status, { isStreaming = false } = {}) {
    if (isStreaming) return 'active';
    switch (normalizeReasoningStatus(status)) {
      case 'streaming': return 'active';
      case 'complete': return 'ok';
      case 'error': return 'error';
      case 'empty': return 'muted';
      default: return 'muted';
    }
  }

  // Transcript view (renderer-transcript-view-utils.js): 'answers' never opens
  // a panel, even while streaming (the row is a header-only progress line);
  // 'everything' opens settled phases too; 'thinking' (default) is the rule below.
  // Row 206 C4: a thought of a turn that has a steady line (`onSteadyLine`: the Thinking view's
  // running turn in a chat pane) is on that line, and its window opens on request, so the row
  // never opens itself (an opened row stays opened). Other callers keep the streaming rule.
  function shouldAutoExpandReasoningV2(status, { isStreaming = false, transcriptView = '', onSteadyLine = false } = {}) {
    if (transcriptView === 'answers') return false;
    if (transcriptView === 'everything') return true;
    if (onSteadyLine) return false;
    if (isStreaming) return true;
    /* Settled reasoning, including errors, collapses because the error card owns the failure story;
       stored user expansion still overrides the default. */
    return normalizeReasoningStatus(status) === 'streaming';
  }

  function formatReasoningSecondaryMeta({ tokensPerSecond = null } = {}) {
    const tokRate = Number(tokensPerSecond);
    if (!Number.isFinite(tokRate) || tokRate <= 0) return '';
    const rounded = tokRate >= 10 ? Math.round(tokRate) : Math.round(tokRate * 10) / 10;
    return `${rounded} tok/s`;
  }

  // Ollama-style "Thought for Xs" duration. Returns '' while still streaming, on
  // a not-yet-completed phase, or when either timestamp is missing/unparseable
  // or the span is non-positive — so the caller only ever shows a real, settled
  // duration. B3: sub-second spans return '' (no badge) — a "Thought for <1s" chip
  // on every near-instant phase-start is low-signal noise; longer spans mirror
  // formatDurationMs's one-decimal seconds form.
  function formatReasoningDuration(startedAt, completedAt, { isStreaming = false, completed = false } = {}) {
    if (isStreaming || !completed) return '';
    const start = Date.parse(startedAt);
    const end = Date.parse(completedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
    const durationMs = end - start;
    if (durationMs < 1000) return '';
    return `${(durationMs / 1000).toFixed(1)}s`;
  }

  /* Trailing close-quotes / brackets that may follow a sentence terminator. */
  const TRAILING_CLOSERS = '[)\\]"\'’”»]';
  /* A “meaningful” preview must contain at least one word character; otherwise
   * we fall back to the raw tail so the header never displays a lone `"`. */
  const MEANINGFUL_PREVIEW_RE = /\p{L}|\p{N}/u;

  function buildReasoningPreview(entries, { charLimit = 500 } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) return '';
    const joined = list
      .map((entry) => String(entry?.text || '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!joined) return '';
    if (joined.length <= charLimit) return joined;
    const tailWindow = joined.slice(-Math.max(charLimit, 80));
    const sentenceRe = new RegExp(`[^.!?\\n]+[.!?\\n]+${TRAILING_CLOSERS}*\\s*$`, 'u');
    const sentenceMatch = tailWindow.match(sentenceRe);
    let candidate = sentenceMatch ? sentenceMatch[0].trim() : tailWindow.trim();
    if (!MEANINGFUL_PREVIEW_RE.test(candidate)) {
      candidate = tailWindow.trim();
    }
    return candidate.length > charLimit ? `${candidate.slice(-(charLimit - 1))}…` : candidate;
  }

  // The first whole sentence of a one-line label (row 206 C10: a finished thought reads as its
  // first sentence). A dot inside a word (save.rs, Builder::new) does not end a sentence, nor does
  // an ellipsis, a common abbreviation (e.g., Dr.), or a stop before three words ("Okay.", "Hmm...",
  // a "1." list marker): those read as no header at all. A label with no sentence end is kept
  // whole, and a very long first sentence is cut at maxChars.
  const SENTENCE_STOP = /(?<![.…])[.!?](?![.…])["'’”)\]»]*(?=\s|$)/gu;
  const ABBREVIATION_END = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|dr|mr|mrs|ms|st|no)\.$/iu;
  const SENTENCE_WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
  function firstSentence(text, { maxChars = 240 } = {}) {
    const source = String(text || '').replace(/\s+/g, ' ').trim();
    if (!source) return '';
    let sentence = source;
    for (const stop of source.matchAll(SENTENCE_STOP)) {
      const candidate = source.slice(0, stop.index + stop[0].length);
      if (ABBREVIATION_END.test(source.slice(0, stop.index + 1))) continue;
      if ((candidate.match(SENTENCE_WORD) || []).length < 3) continue;
      sentence = candidate;
      break;
    }
    return sentence.length > maxChars ? `${sentence.slice(0, maxChars - 1)}…` : sentence;
  }

  const SENTENCE_END = /[.!?…]["'’”)\]»]*(?=\s|$)/gu;
  // The last complete sentence of a thought, plain and on one line ('' until one exists), for the
  // steady line (row 206 C3). A long thought is read at its last 4,000 characters only.
  function lastWholeSentence(text) {
    const source = String(text || '').slice(-4000);
    let end = -1;
    for (const match of source.matchAll(SENTENCE_END)) end = match.index + match[0].length;
    if (end < 0) return '';
    const strip = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null))?.stripInlineMarkdownLabel;
    const pieces = source.slice(0, end).split(/(?<=[.!?…]["'’”)\]»]*)\s+|\n+/u);
    for (let index = pieces.length - 1; index >= 0; index -= 1) {
      const bare = pieces[index].replace(/^\s*(?:[-*+]|\d+[.)]|#+)\s+/u, '');
      const sentence = (typeof strip === 'function' ? strip(bare) : bare).replace(/\s+/g, ' ').trim();
      if (/\p{L}|\p{N}/u.test(sentence)) return sentence.length > 300 ? `${sentence.slice(0, 299)}…` : sentence;
    }
    return '';
  }

  // A thought as paragraphs for the steady line's window (row 206 C4): its blocks, trimmed, minus a
  // block that only repeats the one before it (a summarizing engine can resend one progress line).
  function thoughtParagraphs(text) {
    const flat = (value) => value.replace(/\s+/g, ' ');
    return String(text || '').split(/\n\s*\n/u).map((block) => block.trim()).reduce((kept, paragraph) => {
      if (paragraph && !(kept.length && flat(kept[kept.length - 1]) === flat(paragraph))) kept.push(paragraph);
      return kept;
    }, []);
  }

  function deriveReasoningStatus(message, { isStreamingTail = false, phaseCompleted = false } = {}) {
    const messageStatus = normalizeMessageStatus(message?.status);
    const entries = message?.reasoning?.entries;
    const explicit = normalizeReasoningStatus(message?.reasoning?.status);
    if (messageStatus === 'error') {
      return 'error';
    }
    if (phaseCompleted === true) {
      return 'complete';
    }
    if (
      SETTLED_MESSAGE_STATUSES.has(messageStatus)
      && explicit === 'streaming'
    ) {
      return hasReasoningEntries(entries) ? 'complete' : 'empty';
    }
    if (REASONING_STATUS_VALUES.includes(explicit) && explicit !== 'empty') {
      return explicit;
    }
    if (isStreamingTail) return 'streaming';
    return hasReasoningEntries(entries) ? 'complete' : 'empty';
  }

  // Live window (long-thinking perf, S5): while a phase streams past
  // LIVE_WINDOW_CHARS of rendered html, only the trailing LIVE_WINDOW_CHARS of
  // units keep their markup. Earlier units are emitted as EMPTY placeholders
  // under a fixed fingerprint so unit indices stay stable (the in-place
  // reconcile keys on index and compares fingerprints), which turns every
  // elided unit into one attribute compare per frame instead of an HTML parse
  // plus a live DOM subtree. The elided character count only moves forward for
  // a phase (callers thread it back in), so a tail re-chunk or a source
  // retraction never re-materialises earlier units mid-stream. The settled
  // (non-streaming) render never elides, so the full body appears when the
  // step completes.
  const LIVE_WINDOW_CHARS = 32 * 1024;
  // While the reader has scrolled away from the live edge, the window widens
  // to this ceiling: the forward-only floor then holds where it was when they
  // left, so no unit above them is emptied mid-read (HB-024). The 32K window
  // returns, and the floor jumps forward, once follow re-latches.
  const LIVE_WINDOW_DETACHED_CHARS = 4 * LIVE_WINDOW_CHARS;
  const LIVE_WINDOW_ELIDED_FINGERPRINT = 'elided';
  const LIVE_WINDOW_NOTE_FINGERPRINT = 'elided-note';
  const LIVE_WINDOW_NOTE_HTML = '<p class="reasoning-row-meta reasoning-live-window-note">' + (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml(jt('chat.reasoningRow.earlierThinkingAfterCompletion', 'Earlier thinking will show when this step completes.')) + '</p>';

  function resolveLiveWindowStart(units, previousStart, options) {
    const list = Array.isArray(units) ? units : [];
    const windowChars = Number(options?.windowChars) > 0 ? Number(options.windowChars) : LIVE_WINDOW_CHARS;
    const lengthOf = (unit) => String(unit?.html || '').length;
    const previous = Math.max(0, Math.floor(Number(previousStart) || 0));
    const priorEnd = Math.min(previous, Math.max(0, list.length - 1));
    let previousElidedChars = Number(options?.previousElidedChars);
    if (!Number.isFinite(previousElidedChars)) {
      previousElidedChars = 0;
      for (let index = 0; index < priorEnd; index += 1) previousElidedChars += lengthOf(list[index]);
    }
    previousElidedChars = Math.max(0, previousElidedChars);
    let total = 0;
    for (const unit of list) total += lengthOf(unit);
    let start = 0;
    if (total > windowChars) {
      start = list.length;
      let kept = 0;
      while (start > 0 && kept + lengthOf(list[start - 1]) <= windowChars) {
        kept += lengthOf(list[start - 1]);
        start -= 1;
      }
      if (start === list.length) start = list.length - 1;
    }
    let elidedChars = 0;
    for (let index = 0; index < start; index += 1) elidedChars += lengthOf(list[index]);
    while (start < list.length - 1 && elidedChars < previousElidedChars) {
      elidedChars += lengthOf(list[start]);
      start += 1;
    }
    return start;
  }

  // Detached reader (HB-024): the floor is frozen by the caller, so the DOM is
  // bounded from the other end instead: units past `windowChars` of rendered
  // html from `start` are held back (not emitted) until follow re-latches.
  // Returns the exclusive end index; at least one unit past `start` renders.
  function resolveDetachedTailEnd(units, start, windowChars) {
    const list = Array.isArray(units) ? units : [];
    const budget = Number(windowChars) > 0 ? Number(windowChars) : LIVE_WINDOW_DETACHED_CHARS;
    const from = Math.max(0, Math.min(Math.floor(Number(start) || 0), list.length));
    let kept = 0;
    let end = from;
    while (end < list.length) {
      const length = String(list[end]?.html || '').length;
      if (end > from && kept + length > budget) break;
      kept += length;
      end += 1;
    }
    return end;
  }

  return {
    REASONING_STATUS_VALUES,
    LIVE_WINDOW_CHARS,
    LIVE_WINDOW_DETACHED_CHARS,
    resolveDetachedTailEnd,
    LIVE_WINDOW_ELIDED_FINGERPRINT,
    LIVE_WINDOW_NOTE_FINGERPRINT,
    LIVE_WINDOW_NOTE_HTML,
    resolveLiveWindowStart,
    normalizeReasoningStatus,
    reasoningStatusTone,
    shouldAutoExpandReasoningV2,
    formatReasoningSecondaryMeta,
    formatReasoningDuration,
    buildReasoningPreview,
    firstSentence,
    lastWholeSentence,
    thoughtParagraphs,
    deriveReasoningStatus,
  };
});
