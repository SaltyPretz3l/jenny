/* The chips under a sent message (row 223 Phase 7, change C12, spec section 3.4): one link-like chip per ref, its name resolved on this PC, and the
 * Team tab intent a click asks for. The shapes, the words and the shared reads are renderer-team-refs.js.
 *
 * - `createSent({ teamId, projects, conversationTitle, boards, decisions, notify, onChange, clock })` -> `{ html(refs), activate(target), dispose() }`.
 *   `html(refs)` is `.team-refs` with a `.team-ref` per clean ref (at most REFS_MAX): `role="link"`, `tabindex="0"`, `data-ref-open="<index>"` and the
 *   clean ref itself as JSON in `data-ref` (the index counts the clean refs; `activate` re-checks the ref before it asks for anything). A ref the
 *   viewer cannot read shows "a chat you cannot open" (board, decision, file likewise) with `aria-disabled="true"` and no `data-ref-open`.
 *   A board's name and a decision's title come from the `boards(projectId)` / `decisions(projectId)` ports (promises; the wiring passes the shared
 *   `createReads` ones); until they arrive the plain word shows, and `onChange()` is told once when a wave of names arrived so the caller redraws.
 * - `activate(target)` (a click, or Enter or Space, on a chip or inside one) asks `notify().request(intent)` (rendererTeamNotify) and answers
 *   whether it did. Everything from the host or another member is untrusted: names are one line, cut and escaped; ids are shape-checked. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-refs'));
    return;
  }
  root.rendererTeamRefChips = factory(root.rendererTeamRefs);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (refs) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const { cleanRef, oneLine, REFS_MAX } = refs;
  const TTL_MS = 60_000;
  const NAME_SHOW = 80;
  const WAIT_MAX = 64; // unknown chats remembered for the next list

  function cannotWord(kind) {
    if (kind === 'conversation') return jt('team.refs.cannot.conversation', 'a chat you cannot open');
    if (kind === 'board') return jt('team.refs.cannot.board', 'a board you cannot open');
    if (kind === 'decision') return jt('team.refs.cannot.decision', 'a decision you cannot open');
    return jt('team.refs.cannot.file', 'a file you cannot open');
  }

  // The intents rendererTeamNotify runs (renderer-team-notify.js `runIntent`).
  function intentOf(teamId, ref) {
    if (ref.kind === 'conversation') return { kind: 'conversation', teamId, sessionId: ref.session_id, ...(ref.message_id ? { messageId: ref.message_id } : {}) };
    if (ref.kind === 'file') return { kind: 'files', teamId, projectId: ref.project_id, path: ref.path, ...(ref.line ? { line: ref.line } : {}) };
    if (ref.kind === 'board') return { kind: 'board', teamId, projectId: ref.project_id, boardId: ref.board_id, ...(ref.card_id ? { cardId: ref.card_id } : {}) };
    if (ref.kind === 'decision') return { kind: 'project', teamId, projectId: ref.project_id, view: 'settings', section: 'decisions', decisionId: ref.decision_id };
    return { kind: 'open', teamId, channelId: ref.channel_id, messageId: ref.message_id };
  }

  function createSent({ teamId, projects, conversationTitle, boards, decisions, notify = null, onChange = null, clock = Date.now }) {
    const known = new Map(); // 'b|<project>' or 'd|<project>' -> { at, names: Map(id -> name) | null }
    const inflight = new Set();
    const waiting = new Set(); // chats a chip drew as unknown: the list may not hold them yet (a chat made a moment ago)
    const wave = { pending: 0, changed: false };
    let disposed = false;
    const guarded = (fn, fallback) => { try { const out = fn(); return out == null ? fallback : out; } catch (_error) { return fallback; } };

    const readableIds = () => new Set(guarded(() => projects(), []).filter((p) => p && typeof p.id === 'string').map((p) => p.id));
    function namesOf(kind, rows) {
      if (!Array.isArray(rows)) return null;
      const names = new Map();
      for (const row of rows.slice(0, 200)) {
        const id = row && typeof row.id === 'string' ? row.id : '';
        const text = row ? (kind === 'b' ? row.name : row.title) : '';
        if (id && typeof text === 'string') names.set(id, oneLine(text, NAME_SHOW));
      }
      return names;
    }
    function sameNames(a, b) {
      if (!a) return false;
      if (!a.names || !b.names) return a.names === b.names;
      return a.names.size === b.names.size && [...b.names].every(([id, name]) => a.names.get(id) === name);
    }
    // Asks the port for a project's boards or decisions when there is no fresh answer and none on the way.
    function ensure(kind, projectId) {
      const key = kind + '|' + projectId;
      const had = known.get(key);
      if (inflight.has(key) || (had && clock() - had.at < TTL_MS)) return;
      inflight.add(key);
      wave.pending += 1;
      const port = kind === 'b' ? boards : decisions;
      const asked = (() => { try { return Promise.resolve(port(projectId)); } catch (_error) { return Promise.resolve(null); } })();
      void asked.catch(() => null).then((rows) => {
        inflight.delete(key);
        wave.pending -= 1;
        if (disposed) return;
        const next = { at: clock(), names: namesOf(kind, rows) };
        if (!sameNames(had, next)) wave.changed = true;
        known.set(key, next);
        if (wave.pending === 0 && wave.changed) {
          wave.changed = false;
          if (typeof onChange === 'function') onChange();
        }
      });
    }

    // { name, open }: what the chip shows and whether it opens.
    function resolve(ref) {
      const no = { name: cannotWord(ref.kind), open: false };
      if (ref.kind === 'message') return { name: refs.plainWord('message'), open: true };
      if (ref.kind === 'conversation') {
        const title = guarded(() => conversationTitle(ref.session_id), '');
        if (typeof title === 'string' && oneLine(title)) { waiting.delete(ref.session_id); return { name: oneLine(title, NAME_SHOW), open: true }; }
        if (waiting.size < WAIT_MAX) waiting.add(ref.session_id);
        return no;
      }
      if (!readableIds().has(ref.project_id)) return no;
      if (ref.kind === 'file') return { name: oneLine(ref.path + (ref.line ? ':' + ref.line : ''), NAME_SHOW), open: true };
      const kind = ref.kind === 'board' ? 'b' : 'd';
      ensure(kind, ref.project_id);
      const entry = known.get(kind + '|' + ref.project_id);
      if (!entry) return { name: refs.plainWord(ref.kind), open: true };
      if (!entry.names) return no;
      const name = entry.names.get(ref.kind === 'board' ? ref.board_id : ref.decision_id);
      return typeof name === 'string' ? { name: name || refs.plainWord(ref.kind), open: true } : no;
    }

    function chipHtml(ref, index) {
      const { name, open } = resolve(ref);
      const word = refs.kindWord(ref.kind);
      return '<span class="team-ref" role="link" tabindex="0"' + (open ? ' data-ref-open="' + index + '" data-ref="' + escapeHtml(JSON.stringify(ref)) + '"' : ' aria-disabled="true"')
        + ' title="' + escapeHtml(word + ': ' + name) + '"><span class="team-ref__kind">' + escapeHtml(word) + '</span><span class="team-ref__name" dir="auto">' + escapeHtml(name) + '</span></span>';
    }
    function html(list) {
      const clean = (Array.isArray(list) ? list : []).map(cleanRef).filter(Boolean).slice(0, REFS_MAX);
      if (!clean.length) return '';
      return '<div class="team-refs" role="group" aria-label="' + escapeHtml(jt('team.refs.sentLabel', 'Links in this message')) + '">' + clean.map(chipHtml).join('') + '</div>';
    }

    function activate(target) {
      const chip = target && typeof target.closest === 'function' ? target.closest('[data-ref-open]') : null;
      if (!chip || chip.getAttribute('aria-disabled') === 'true') return false;
      let ref;
      try { ref = cleanRef(JSON.parse(chip.getAttribute('data-ref'))); } catch (_error) { return false; }
      if (!ref || !resolve(ref).open) return false;
      const api = notify ? notify() : globalThis.rendererTeamNotify;
      return Boolean(api && typeof api.request === 'function' && api.request(intentOf(teamId, ref)));
    }

    // The chat list changed (the caller hears it from the project store): true, and `onChange()` is told, when a chat a chip drew as unknown is
    // listed now. A chat still unknown stays "a chat you cannot open".
    function listChanged() {
      if (disposed || !waiting.size) return false;
      const arrived = [...waiting].some((id) => { const title = guarded(() => conversationTitle(id), ''); return typeof title === 'string' && oneLine(title) !== ''; });
      if (!arrived) return false;
      waiting.clear();
      if (typeof onChange === 'function') onChange();
      return true;
    }

    return { html, activate, listChanged, dispose() { disposed = true; waiting.clear(); } };
  }

  return { createSent, cannotWord, intentOf };
});
