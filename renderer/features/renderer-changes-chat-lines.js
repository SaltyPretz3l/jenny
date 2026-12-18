/* renderer/features/renderer-changes-chat-lines.js
 * Row 206 (C39): the unmodified lines of a This chat change open in place, but only while the file on disk is
 * still exactly the version the chat last wrote. The page is the Changes side panel's detail page of one
 * ledger change.
 *
 * One probe per change (and per Refresh): getFileRange with the change's after_hash and a one-line range. The
 * main process answers `ok: true` with the file's line count while the file is that version, and
 * `reason: 'file_changed'` when it is not. Any other answer (the file is committed or reverted, an older
 * Jenny, a throw) leaves today's greyed labels for good: no retry loop, no polling, no file watching.
 * Only the chat's last write of a path is eligible; an older change of the same file never probes.
 *
 * renderBody(change, history) answers with one of:
 *   { html }       the detail body with a button for each closed run of lines (the gap-aware diff markup)
 *   { gapReason }  draw today's diff, with this text as the reason of the greyed labels (the file changed)
 *   null           draw today's diff unchanged (not eligible, probing, or refused)
 * handleClick(target) returns true when the click was a gap button or a stale row's Refresh.
 * Every answer is untrusted: it is checked before a line is kept.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-changes-scope-data'));
    return;
  }
  root.rendererChangesChatLines = factory(root.rendererChangesScopeData);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (scopeData) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const AFTER_HASH = /^sha256:[0-9a-f]{64}$/i;
  const MAX_ENTRIES = 64;

  const sum = (hunks, field) => hunks.reduce((total, hunk) => total + Number(hunk && hunk[field]), 0);
  const trimMessage = (error) => String((error && error.message) || error).slice(0, 200);

  // The old and new line counts of the file the change produced, or null when they cannot hold the hunks.
  function totalsFor(hunks, totalLines) {
    if (!Number.isSafeInteger(totalLines) || totalLines < 0) return null;
    const oldTotal = totalLines - sum(hunks, 'newLines') + sum(hunks, 'oldLines');
    return Number.isSafeInteger(oldTotal) && oldTotal >= 0 ? { oldTotal, newTotal: totalLines } : null;
  }

  // Is `change` the newest write of its path in this chat? `history.turns` is newest first.
  function isLastWrite(change, history) {
    const turns = history && Array.isArray(history.turns) ? history.turns : [];
    const latest = turns.find((turn) => Array.isArray(turn && turn.files) && turn.files.some((file) => file && file.path === change.path));
    return Boolean(latest) && latest.turnId === change.turnId;
  }

  function createChatLines(deps = {}) {
    const { getBridge, getSessionId, escapeHtml, actionButton, fileDiffView, codeHighlight, log, onChange } = deps;
    const entries = new Map(); // key -> { state, sessionId, change, hash, hashKind, oldTotal, newTotal, ranges, states }
    const keysByDiffId = new Map(); // diffId ("tc:<turnId>::<fileKey>") -> entry key
    let lastReadyKey = '';
    const currentSession = () => String((typeof getSessionId === 'function' && getSessionId()) || '');
    const notify = () => { if (typeof onChange === 'function') onChange(); };
    const warn = (event, error) => { if (typeof log === 'function') log('WARN', event, { reason: trimMessage(error) }); };
    const bridgeReady = () => {
      const bridge = typeof getBridge === 'function' ? getBridge() : null;
      return Boolean(bridge && typeof bridge.getFileRange === 'function');
    };
    const canDraw = () => Boolean(fileDiffView && typeof fileDiffView.buildFileDiffBodyMarkup === 'function' && typeof actionButton === 'function');

    // The answer to one range request for `entry`; the caller catches a throw.
    function ask(entry, start, count) {
      return getBridge().getFileRange({
        schema_version: 1, session_id: entry.sessionId, path: entry.change.path, scope: 'working_tree',
        start_line: start, line_count: count, after_hash: entry.hash, hash_kind: entry.hashKind,
      });
    }

    // False when the page that asked is gone (reset, another chat, a Refresh, a newer write): the answer is
    // dropped. Each of those removes or replaces the entry the request holds.
    function isLive(key, entry) {
      if (entries.get(key) !== entry) return false;
      if (entry.sessionId === currentSession()) return true;
      entries.delete(key);
      return false;
    }

    async function probe(key, entry) {
      let answer = null;
      try {
        answer = await ask(entry, 1, 1);
      } catch (error) {
        warn('changes_chat_lines.probe_failed', error);
      }
      if (!isLive(key, entry)) return;
      const totals = answer && answer.ok === true ? totalsFor(entry.change.hunks, answer.total_lines) : null;
      if (totals) Object.assign(entry, totals, { state: 'ready', html: '', innerHtml: '' });
      else entry.state = answer && answer.ok === false && answer.reason === 'file_changed' ? 'changed' : 'none';
      if (typeof deps.onProbe !== 'function') notify();
      else if (entry.state !== 'none') deps.onProbe(entry.change);
    }

    function start(key, change, sessionId, hash) {
      // A newer write of the same change (the turn is still running) replaces the older one's entry.
      const prefix = key.slice(0, key.lastIndexOf('::') + 2);
      for (const old of [...entries.keys()]) if (old.startsWith(prefix)) entries.delete(old);
      if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
      const entry = {
        state: 'probing', sessionId, change, hash, hashKind: change.hashKind === 'raw_bytes' ? 'raw_bytes' : 'diff_input_text',
        oldTotal: 0, newTotal: 0, ranges: [], states: new Map(), html: '',
      };
      entries.set(key, entry);
      probe(key, entry);
    }

    function staticBody(change, gapReason) {
      const path = String((change && change.path) || '');
      return fileDiffView.buildFileDiffBodyMarkup({
        hunks: change.hunks, status: change.status, escapeHtml,
        languageId: (codeHighlight && codeHighlight.getLanguageId && codeHighlight.getLanguageId(path)) || '',
        highlight: codeHighlight ? codeHighlight.highlightLine : undefined,
        lineNumbers: 'both', gapReason,
      });
    }

    function readyBody(entry) {
      const path = entry.change.path;
      return fileDiffView.buildFileDiffBodyMarkup({
        hunks: entry.change.hunks, status: entry.change.status, escapeHtml,
        languageId: (codeHighlight && codeHighlight.getLanguageId && codeHighlight.getLanguageId(path)) || '',
        highlight: codeHighlight ? codeHighlight.highlightLine : undefined, lineNumbers: 'both',
        gaps: { oldLineCount: entry.oldTotal, newLineCount: entry.newTotal, opened: entry.ranges, states: Object.fromEntries(entry.states), actionButton },
      });
    }

    function renderBody(change, history) {
      const hunks = change && change.hunks;
      if (!Array.isArray(hunks) || !hunks.length || change.truncated === true || typeof change.afterHash !== 'string' || !AFTER_HASH.test(change.afterHash)) return null;
      if (typeof change.turnId !== 'string' || !change.turnId || !isLastWrite(change, history)) return null;
      const sessionId = currentSession();
      if (!sessionId || !canDraw()) return null;
      const hash = change.afterHash.toLowerCase();
      const key = `${sessionId}::${change.turnId}::${change.fileKey}::${hash}`;
      let entry = entries.get(key);
      if (!entry) {
        if (!bridgeReady()) return null;
        start(key, change, sessionId, hash);
        entry = entries.get(key);
      }
      if (entry.state === 'changed') return { gapReason: jt('chat.changesDetail.gapAfterChatReason', 'This file changed after the chat.') };
      if (entry.state !== 'ready') return null;
      lastReadyKey = key;
      if (change.fileKey) keysByDiffId.set(`tc:${change.turnId}::${change.fileKey}`, key);
      // The rows are list items, as on the Working tree page: give them their list.
      // Drawn once per change of its opened lines or gap states, not on every chat render.
      if (!entry.innerHtml) entry.innerHtml = readyBody(entry);
      if (!entry.html) entry.html = `<div role="list">${entry.innerHtml}</div>`;
      return { html: entry.html, innerHtml: entry.innerHtml };
    }

    // Unified This chat diff body: always uses fileDiffView (syntax colors, word highlights,
    // real minus markers, no raw @@ headers). Interactive gaps when ready, honest label tooltips otherwise.
    function renderDiff(change, history, options = {}) {
      if (!change || !Array.isArray(change.hunks) || !change.hunks.length || !canDraw()) return '';
      if (options.isProposal === true) {
        return staticBody(change, jt('changes.proposal.gapReason', 'Proposed edit — context is not read from disk.'));
      }
      if (options.isEarlierEdit === true) {
        return staticBody(change, jt('changes.history.earlierEditGapReason', 'Switch to the latest edit or open Working tree to read around this change.'));
      }
      const result = renderBody(change, history);
      if (result && result.innerHtml) return result.innerHtml;
      const reason = (result && result.gapReason) || jt('chat.changesDetail.gapThisChatReason', 'Open Working tree to read around this change.');
      return staticBody(change, reason);
    }

    // One request per click; a gap already in flight is ignored.
    async function openGap(key, entry, button) {
      const gap = scopeData.parseGap(button.getAttribute('data-changes-gap'), button.hasAttribute('data-changes-gap-tail'));
      if (!gap) return;
      const gapKey = `${gap.from}-${gap.to}`;
      if (entry.states.get(gapKey) === 'busy') return;
      const { start: from, count } = scopeData.rangeFor(gap);
      entry.states.set(gapKey, 'busy');
      entry.html = '';
      entry.innerHtml = '';
      notify();
      let answer = null;
      try {
        answer = await ask(entry, from, count);
      } catch (error) {
        warn('changes_chat_lines.range_failed', error);
      }
      if (!isLive(key, entry)) return;
      entry.states.delete(gapKey);
      entry.html = '';
      entry.innerHtml = '';
      const lines = answer && answer.ok === true && answer.start_line === from && Array.isArray(answer.lines)
        && answer.lines.every((line) => typeof line === 'string') ? answer.lines.slice(0, count) : [];
      if (lines.length) entry.ranges = scopeData.addRange(entry.ranges, from, lines);
      else entry.states.set(gapKey, answer && answer.ok === false && answer.reason === 'file_changed' ? 'file_changed' : 'failed');
      notify();
    }

    function handleClick(target) {
      const refresh = target && typeof target.closest === 'function' ? target.closest('[data-changes-gap-refresh]') : null;
      const button = refresh ? null : target && typeof target.closest === 'function' ? target.closest('[data-changes-gap]') : null;
      const control = refresh || button;
      const diffEl = control ? control.closest('.file-diff[data-diff-id^="tc:"], .changes-detail-diff') : null;
      if (!control || !diffEl) return false;
      const diffId = diffEl.getAttribute('data-diff-id') || '';
      const key = (diffId && keysByDiffId.get(diffId)) || lastReadyKey;
      const entry = entries.get(key);
      if (!entry || entry.state !== 'ready' || entry.sessionId !== currentSession()) return false;
      if (refresh) {
        entries.delete(key);
        if (diffId) keysByDiffId.delete(diffId);
        if (lastReadyKey === key) lastReadyKey = '';
        notify();
      } else {
        openGap(key, entry, button).catch((error) => warn('changes_chat_lines.range_failed', error));
      }
      return true;
    }

    function reset() {
      entries.clear();
      keysByDiffId.clear();
      lastReadyKey = '';
    }

    return { renderBody, renderDiff, handleClick, reset };
  }

  return { createChatLines };
});
