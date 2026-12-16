/* Links in a Project Chat (row 223 Phase 7, changes C12 and C14, spec sections 3.4 and 3.6): the wiring between the chat's message box, its
 * rows and the modules that know the shapes (renderer-team-refs.js: staged chips, the `#` list, the reads; renderer-team-ref-chips.js: the chips
 * under a sent message). The conversation (renderer-team-project-conversation.js) only calls what is returned here.
 *
 * `createProjectRefs({ root, teamId, projectId, sessionId, idPrefix, store, off, field(), mayWrite(), redraw(), redrawLog(), land(what) })` ->
 * { onInput, onKeydown, onClick, filePicked, payload, sent, askedWithChips, refused, rowHtml, boardChipHtml, join, stagedHtml, refs, hint, boardId, dispose }:
 * - `#` at a word start, or the box's `#` button (`data-project-action="ref-open"`), opens the reference list (it never takes focus; the box's
 *   keydown asks `onKeydown` first). A pick stages a chip above the text (`stagedHtml()`), removes the typed `#word` and keeps the caret. A file
 *   picked from the `@` list (`filePicked(path)`) adds a File chip whose line follows `:14` / `:14-20` typed after the path.
 * - Chips are kept per chat in memory for this run (64 chats, never in the saved draft); `forgetTeam(teamId)` drops a team's.
 * - `payload()` is what a team message carries (`{ refs }` or `{}`), `sent()` drops the chips the host took; an ask takes none: `askedWithChips()`
 *   says so once in the hint place (`hint()`).
 * - `rowHtml(message)`: the chips under a sent teammate message; a click or Enter/Space on one (`onClick`/`onKeydown`) lands on a message of this
 *   chat in place, anything else goes through rendererTeamNotify. With the channel slice loaded (rendererTeamComposerRefs) the per-team reads
 *   and sent chips are its shared ones; else this chat makes its own over the conversation's store.
 * - The Board chip (`boardChipHtml()`, after Plan): this member's board for this chat while the app runs; `boardId()` is what Ask Jenny sends;
 *   `refused(error)` answers true when the host no longer knows that board (the choice goes, the hint says why).
 * `off` is the Board tab's conversation column: no list, no chips, no Board chip. Everything from the host is untrusted (ids through `cleanRef`). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-refs'), require('./renderer-team-ref-chips'));
    return;
  }
  root.rendererTeamProjectRefs = factory(root.rendererTeamRefs, root.rendererTeamRefChips);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (refsLib, chipsLib) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeChip;
  const chipOf = (o) => ((globalThis.inventory || 0).chip || nodeChip || (nodeChip = require('../inventory/chip')))(o);

  const CHATS_MAX = 64;
  const ROWS_MAX = 50;
  const MEMO_MS = 60_000;
  const BOARD_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="3" width="11.6" height="10" rx="1.6"/><path d="M6.2 3v10M10 3v6.2"/></svg>';
  const WORD = /(^|\s)#([^\s#]*)$/u;
  const BOARD_ID = /^board_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  const NO_BOARDS = new Set(['team_board_unavailable', 'unsupported_operation']);
  const GONE = 'team_board_not_found'; // the host's answer to an ask whose board was deleted or is no longer readable (server/command-router.js)
  const { cleanRef, sameRef, oneLine } = refsLib;

  const stagedMemory = new Map(); // team \0 session -> [{ ref, label }]
  const boardMemory = new Map(); // team \0 session -> { id, name }
  function keep(map, key, value) {
    map.delete(key);
    if (value === null) return;
    map.set(key, value);
    while (map.size > CHATS_MAX) map.delete(map.keys().next().value);
  }
  function forgetTeam(teamId) {
    const prefix = String(teamId) + '\u0000';
    for (const map of [stagedMemory, boardMemory]) for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
  }
  const shared = () => { const api = globalThis.rendererTeamComposerRefs; return api && typeof api.sentFor === 'function' && typeof api.readsFor === 'function' ? api : null; };
  const nameOf = (path) => path.split('/').pop();
  const readerWhy = () => jt('settings.team.reason.projectReadOnly', 'You can read this project. Only its writers and admins can send.');
  function noBoardsWhy(reason) {
    return reason === 'unsupported_operation' ? jt('team.boardChip.noBoards', 'This team’s host has no boards yet.')
      : jt('board.team.refused.unavailable', 'The team server cannot reach its boards right now. Try again in a moment.');
  }

  function createProjectRefs(o) {
    const { root, teamId, projectId, sessionId, store } = o;
    const key = teamId + '\u0000' + sessionId;
    const chipId = (o.idPrefix || '') + 'teamConvBoardChip';
    const live = { hint: '', quiet: false, started: false, disposed: false, lastSent: [], at: null, refusal: null, board: null };
    const field = () => (typeof o.field === 'function' ? o.field() : null);
    const host = () => root.querySelector('.team-conv__stage') || root;
    const redraw = () => { if (live.started && !live.disposed && typeof o.redraw === 'function') o.redraw(); };
    const focusField = () => { const f = field(); if (f && typeof f.focus === 'function') f.focus({ preventScroll: true }); };

    // ---- ports over the conversation's store (the same project store the channel slice reads in the app)
    const teamState = () => (typeof store.team === 'function' ? store.team(teamId) : null);
    const projects = () => { const t = teamState(); return (t && Array.isArray(t.projects) ? t.projects : [store.project(teamId, projectId)]).filter(Boolean).map((p) => ({ id: p.id, name: p.name, role: p.role })); };
    const conversations = (id) => (store.conversationsOf(teamId, id) || []).filter(Boolean).map((r) => ({ session_id: r.session_id, title: r.title, status: r.team_status }));
    const conversationTitle = (id) => { const t = teamState(); const rows = t && Array.isArray(t.conversations) ? t.conversations : store.conversationsOf(teamId, projectId) || []; const r = rows.find((one) => one && one.session_id === id); return r && typeof r.title === 'string' ? r.title : ''; };
    // A boardList refusal is remembered with its word for a minute (the Board chip greys with its sentence).
    const call = async (method, payload) => {
      const answer = await store.call(method, payload);
      if (method === 'boardList') live.refusal = answer && answer.ok === true ? null : { reason: (answer && answer.error && answer.error.reason) || '', at: Date.now() };
      return answer;
    };
    const decisions = async (id) => { const a = await call('projectDecisionsList', { team_id: teamId, project_id: id }); return a && a.ok === true && Array.isArray(a.decisions) ? a.decisions : null; };
    const api = shared();
    const reads = (api && api.readsFor(teamId)) || refsLib.createReads({ teamId, call, decisions });
    const sentChips = (api && api.sentFor(teamId)) || chipsLib.createSent({ teamId, projects, conversationTitle, boards: reads.boards, decisions: reads.decisions,
      notify: () => globalThis.rendererTeamNotify, onChange: () => { if (!live.disposed && typeof o.redrawLog === 'function') o.redrawLog(); } });
    const offNames = api && typeof api.onNames === 'function' ? api.onNames((id) => { if (id === teamId && !live.disposed && typeof o.redrawLog === 'function') o.redrawLog(); }) : null;

    // ---- staged chips
    const staged = refsLib.createStaged({ onChange: () => { keep(stagedMemory, key, staged.list().length ? staged.list() : null); redraw(); } });
    if (!o.off) staged.restore(stagedMemory.get(key) || []);
    const list = refsLib.createList({ teamId, call, projects, conversations, decisions, host, reads });

    const tokenAt = (input) => {
      const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
      const found = WORD.exec(input.value.slice(0, caret));
      return found ? { start: caret - found[2].length - 1, end: caret, query: found[2] } : null;
    };
    // The field changed from here: its own input pass follows (the draft is kept), without clearing a sentence just said.
    function edited(input) {
      live.quiet = true;
      try { input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true })); } finally { live.quiet = false; }
    }
    function pick(ref, label) {
      const input = field();
      const at = input ? tokenAt(input) || live.at : null;
      live.at = null;
      const verdict = staged.add(ref, label);
      if (input && at && input.value[at.start] === '#') { input.setRangeText('', at.start, at.end, 'end'); edited(input); }
      if (verdict === 'full') live.hint = refsLib.FULL_TEXT;
      focusField();
      redraw();
    }
    const openList = (anchor, query) => list.open({ anchor, query, here: { projectId, sessionId }, onPick: pick, back: () => { live.at = null; focusField(); } });

    function onInput() {
      const input = field();
      if (o.off || live.disposed || !input) return;
      if (!live.quiet) live.hint = '';
      const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
      for (const item of staged.list()) if (item.ref.kind === 'file') { const found = refsLib.lineAfter(input.value, caret, item.ref.path); staged.setLine(item.ref.path, found ? found.line : null); }
      const token = tokenAt(input);
      if (!token) { if (list.isOpen()) list.close(); return; }
      live.at = token;
      if (list.isOpen()) list.filter(token.query); else openList(input, token.query);
    }
    function openFromButton() {
      const input = field();
      if (!input || input.closest('[hidden]')) return;
      const from = input.selectionStart == null ? input.value.length : input.selectionStart;
      const lead = from > 0 && !/\s/u.test(input.value[from - 1]) ? ' ' : '';
      input.focus({ preventScroll: true });
      input.setRangeText(lead + '#', from, input.selectionEnd == null ? from : input.selectionEnd, 'end');
      input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
    }
    function filePicked(path) {
      if (o.off || typeof path !== 'string') return;
      if (staged.add({ kind: 'file', project_id: projectId, path, line: null }, nameOf(path)) === 'full') { live.hint = refsLib.FULL_TEXT; redraw(); }
    }

    // ---- sent chips
    function rowHtml(message) {
      if (o.off || !message || message.deleted || !Array.isArray(message.refs) || !message.refs.length) return '';
      return sentChips.html(message.refs.slice(0, 32));
    }
    function activate(chip, event) {
      let ref;
      try { ref = cleanRef(JSON.parse(chip.getAttribute('data-ref'))); } catch (_error) { ref = null; }
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (ref && ref.kind === 'conversation' && ref.session_id === sessionId && ref.message_id) { if (typeof o.land === 'function') void o.land({ messageId: ref.message_id }); return; }
      sentChips.activate(chip);
    }
    const sentChipOf = (target) => { const chip = target.closest('[data-ref-open]'); return chip && root.contains(chip) && chip.closest('[data-conv-region]') ? chip : null; };

    // ---- the Board chip and its list
    const chosen = () => (o.off ? null : boardMemory.get(key) || null);
    function unavailable() {
      const r = live.refusal;
      if (!r || Date.now() - r.at > MEMO_MS) return '';
      return NO_BOARDS.has(r.reason) ? noBoardsWhy(r.reason) : '';
    }
    const boardWhy = () => (!o.mayWrite() ? readerWhy() : unavailable());
    function boardChipHtml() {
      if (o.off) return '';
      const pick1 = chosen();
      const why = boardWhy();
      const name = pick1 ? pick1.name : jt('team.boardChip.none', 'none');
      const title = jt('team.boardChip.title', 'Jenny can read this board and propose changes to it in this chat. A member accepts each proposal.') + (why ? ' ' + why : '');
      // Idle: the icon and the word Board (the unset state is in the accessible name, not drawn as a value); picked: the board's name.
      const html = chipOf({ domId: chipId, iconHtml: BOARD_ICON, label: pick1 ? pick1.name : jt('team.boardChip.label', 'Board'), title, ariaLabel: jt('team.boardChip.aria', 'Board for this chat: {name}', { name }),
        className: 'team-board-chip' + (live.board ? ' inv-chip--open' : '') });
      return '<span class="team-conv-ctl team-conv-ctl--board">' + html.replace(/^<(\w+)/, (_all, tag) => '<' + tag + ' data-board-chip aria-haspopup="listbox" aria-expanded="' + Boolean(live.board) + '"' + (!pick1 ? ' data-chip-idle="true"' : '') + (why ? ' aria-disabled="true"' : '')) + '</span>';
    }
    const chipEl = () => root.querySelector('[id="' + chipId + '"]');
    function closeBoardList(back) {
      const state = live.board;
      if (!state) return;
      live.board = null;
      state.off();
      state.el.remove();
      redraw();
      const chip = chipEl();
      if (back && chip) chip.focus({ preventScroll: true });
    }
    function choose(id) {
      const state = live.board;
      const row = state ? state.rows.find((r) => r.id === id) : null;
      if (!row) return;
      keep(boardMemory, key, row.id ? { id: row.id, name: row.name } : null);
      closeBoardList(true);
    }
    function markBoard(state) {
      const options = [...state.el.querySelectorAll('[role="option"]')];
      options.forEach((el, i) => el.setAttribute('aria-selected', String(i === state.at)));
      if (options[state.at]) { state.el.setAttribute('aria-activedescendant', options[state.at].id); if (typeof options[state.at].scrollIntoView === 'function') options[state.at].scrollIntoView({ block: 'nearest' }); }
    }
    function place(el, anchor) {
      const h = host();
      if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return;
      const a = anchor.getBoundingClientRect();
      const box = h.getBoundingClientRect();
      const rtl = (h.ownerDocument.defaultView.getComputedStyle(h).direction || 'ltr') === 'rtl';
      const start = Math.max(12, Math.min(rtl ? box.right - a.right : a.left - box.left, box.width - el.offsetWidth - 12));
      let top = a.top - box.top - el.offsetHeight - 4; // the bar is at the bottom: above the chip, below when there is no room
      if (top < 12) top = a.bottom - box.top + 4;
      el.style.insetInlineStart = start + 'px';
      el.style.insetBlockStart = Math.max(12, top) + 'px';
      el.style.insetBlockEnd = 'auto';
    }
    async function openBoardList() {
      if (live.board || boardWhy()) return;
      let rows = await reads.boards(projectId);
      if (!rows && !live.refusal) { const answer = await call('boardList', { team_id: teamId, project_id: projectId }); rows = answer && answer.ok === true && Array.isArray(answer.boards) ? answer.boards : null; }
      if (live.disposed || live.board) return;
      if (!rows) {
        if (!unavailable()) live.hint = jt('team.boardChip.readFailed', 'The boards of this project could not be read. Try again.');
        redraw();
        return;
      }
      const boards = rows.filter((b) => b && BOARD_ID.test(String(b.id))).slice(0, ROWS_MAX).map((b) => ({ id: b.id, name: oneLine(b.name) || jt('team.refs.untitledBoard', 'Untitled board') }));
      const all = [{ id: '', name: jt('team.boardChip.noBoard', 'No board') }, ...boards];
      const now = chosen();
      const doc = root.ownerDocument;
      const el = doc.createElement('div');
      el.className = 'team-menu team-menu--refs';
      el.setAttribute('role', 'listbox');
      el.setAttribute('aria-label', jt('team.boardChip.heading', 'Board for this chat'));
      el.tabIndex = -1;
      el.innerHTML = '<div class="team-menu__group" role="presentation" dir="auto">' + escapeHtml(jt('team.boardChip.heading', 'Board for this chat')) + '</div>'
        + all.map((r, i) => '<div class="team-row team-row--link" role="option" id="' + escapeHtml(chipId) + 'Option' + i + '" aria-selected="false" data-board-pick="' + escapeHtml(r.id) + '"><span class="team-row__name" dir="auto">'
          + escapeHtml(r.name) + '</span></div>').join('');
      const state = { el, rows: all, at: Math.max(0, all.findIndex((r) => r.id === (now ? now.id : ''))), off: null };
      const onPick = (event) => { const t = event.target && event.target.closest ? event.target.closest('[data-board-pick]') : null; if (t && el.contains(t)) choose(t.dataset.boardPick); };
      const onKey = (event) => {
        if (event.isComposing) return;
        const k = event.key;
        if (k === 'ArrowDown' || k === 'ArrowUp') state.at = (state.at + (k === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
        else if (k === 'Home') state.at = 0;
        else if (k === 'End') state.at = all.length - 1;
        else if (k === 'Enter') { event.preventDefault(); event.stopPropagation(); choose(all[state.at].id); return; } else if (k === 'Escape' || k === 'Tab') { event.preventDefault(); event.stopPropagation(); closeBoardList(true); return; } else return;
        event.preventDefault();
        event.stopPropagation();
        markBoard(state);
      };
      const away = (event) => { if (live.board === state && event.target && !el.contains(event.target) && !(event.target.closest && event.target.closest('[data-board-chip]'))) closeBoardList(false); };
      el.addEventListener('click', onPick);
      el.addEventListener('keydown', onKey);
      doc.addEventListener('pointerdown', away, true);
      state.off = () => { el.removeEventListener('click', onPick); el.removeEventListener('keydown', onKey); doc.removeEventListener('pointerdown', away, true); };
      live.board = state;
      redraw();
      host().appendChild(el);
      markBoard(state);
      place(el, chipEl());
      el.focus({ preventScroll: true });
    }

    // ---- events (the conversation's delegated handlers ask these first)
    function onClick(event) {
      const t = event.target && event.target.closest ? event.target : null;
      if (!t || live.disposed || !root.contains(t)) return false;
      const remove = t.closest('[data-ref-remove]');
      if (remove && remove.closest('[data-conv-box="staged"]')) { staged.remove(Number(remove.dataset.refRemove)); live.hint = ''; focusField(); return true; }
      const button = t.closest('[data-project-action="ref-open"]');
      if (button) { if (!button.disabled && !o.off) openFromButton(); return true; }
      const chip = t.closest('[data-board-chip]');
      if (chip) { if (chip.getAttribute('aria-disabled') !== 'true') { if (live.board) closeBoardList(true); else void openBoardList(); } return true; }
      const sent = sentChipOf(t);
      if (sent) { activate(sent, event); return true; }
      return false;
    }
    function onKeydown(event) {
      if (live.disposed || !event || !event.target) return false;
      if (event.target === field() && list.isOpen() && list.key(event)) return true;
      if ((event.key !== 'Enter' && event.key !== ' ') || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.isComposing) return false;
      const sent = event.target.closest ? sentChipOf(event.target) : null;
      if (!sent) return false;
      activate(sent, event);
      return true;
    }

    // ---- sending
    function payload() {
      live.lastSent = o.off ? [] : staged.refs();
      return live.lastSent.length ? { refs: live.lastSent } : {};
    }
    function sent() {
      const done = live.lastSent;
      live.lastSent = [];
      const now = staged.refs();
      for (let i = now.length - 1; i >= 0; i -= 1) if (done.some((ref) => sameRef(ref, now[i]))) staged.remove(i);
      live.hint = '';
    }
    function askedWithChips() {
      if (!o.off && staged.list().length) live.hint = jt('team.refs.askKeeps', 'Links go with your next team message. Jenny reads the text and the file paths in it.');
    }
    function refused(error) {
      if (o.off || !error || error.reason !== GONE || !chosen()) return false;
      keep(boardMemory, key, null);
      live.hint = jt('team.boardChip.gone', 'That board is gone or you can no longer read it. Ask again to send without it.');
      return true;
    }

    live.started = true;
    return {
      onInput, onKeydown, onClick, filePicked, payload, sent, askedWithChips, refused, rowHtml, boardChipHtml,
      // The bar's controls with the Board chip after Plan (the conversation's `prefs`, already joined with the Plan chip).
      join: (parts) => (parts && !o.off ? { ...parts, tools: parts.tools + boardChipHtml() } : parts),
      stagedHtml: () => (o.off ? '' : staged.html()),
      refs: () => (o.off ? [] : staged.refs()),
      hint: () => (o.off ? '' : live.hint),
      boardId: () => { const b = o.mayWrite() ? chosen() : null; return b ? b.id : ''; },
      dispose() {
        if (live.disposed) return;
        live.disposed = true;
        list.dispose();
        closeBoardList(false);
        if (offNames) offNames();
        if (!api) sentChips.dispose();
      },
    };
  }

  return { createProjectRefs, forgetTeam };
});
