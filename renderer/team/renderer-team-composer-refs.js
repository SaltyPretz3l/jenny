/* Linking things in a channel message (row 223 Phase 7, changes C12 and C14, spec sections 3.4 and 3.6): the glue between the channel's message
 * box, the channel's rows and the two modules that know the shapes: renderer-team-refs.js (staged chips, the `#` list, the shared reads) and
 * renderer-team-ref-chips.js (the chips under a sent message). The composer and the row module only call what is exported here.
 *
 * - `createComposerRefs({ teamId, channelId, threadRootId, ctx, input, host, say, changed, edited })`: one per composer. `html()` is the chips'
 *   place (`[data-team-composer-refs]`), `buttonHtml()` the `#` button (`[data-team-composer="refs"]`); `mount(root, textarea)` / `unmount()` follow the
 *   composer's write mode; `onInput(mentionOpen)` follows the typed `#word` (not while the `@` list is open); `onKeydown(event)` and `onClick(event)`
 *   answer whether they took the event; `refs()` is what a post carries (the host's shape, at most 8), `clear(sent)` drops the chips a post took
 *   (all without an argument), `scopeSuffix(c)` is " · {board} (board)" for a Board chip of the channel's project, `dispose()`.
 *   The `#` list never takes focus; a pick removes the typed `#word` and returns the focus to the box.
 * - Chips are held per team, channel and thread root in memory for this run (at most 64 boxes, not in the saved draft), so leaving a channel and
 *   coming back keeps them; `forgetTeam(teamId)` drops them with the team.
 * - `stage(teamId, channelId, { ref, label })` -> boolean: one chip waiting for that channel's own box ("Reply in #channel"), taken when the box is
 *   created or at once when it is open; false when the ref is not clean. At most 8 wait per channel and 64 channels.
 * - Rows: `sentHtml(teamId, message)` is the chips under a sent message (nothing for a milestone record, a deleted message or no refs);
 *   `sentClick(event, teamId)` / `sentKey(event, teamId)` are the delegated click, Enter and Space on a chip inside the channel's timeline or a
 *   thread column (a chip that cannot be opened does nothing); `rev(teamId)` changes when late names arrive and `onNames(fn)` tells the tab to draw
 *   again. `sentFor(teamId)` and `readsFor(teamId)` are the one per-team `createSent` and `createReads`, shared with anyone else who draws chips.
 * Everything from the host or another member is untrusted: ids are shape-checked by `cleanRef`, names are one line, cut and escaped by the two modules. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-refs'), require('./renderer-team-ref-chips'));
    return;
  }
  root.rendererTeamComposerRefs = factory(root.rendererTeamRefs, root.rendererTeamRefChips);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (refs, chips) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { cleanRef, sameRef, oneLine, createStaged, createReads, createList } = refs;
  const HELD_MAX = 64; // boxes whose chips are kept
  const PENDING_MAX = 8; // chips waiting for one channel's box
  const PENDING_CHANNELS = 64;
  const WORD = /(^|\s)#([^\s#]*)$/u;
  const REGIONS = '[data-team-region="timeline"], [data-team-region="thread"]'; // the channel's rows; a Project Chat draws and opens its own chips
  const HASH = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 2.5l-1 11M10.5 2.5l-1 11M3 6h10.5M2.5 10H13"/></svg>';

  function load(globalName, path) {
    if (globalThis[globalName]) return globalThis[globalName];
    try { return typeof require === 'function' ? require(path) || null : null; } catch (_error) { return null; }
  }
  const teamStore = () => { const holder = load('rendererTeamStore', './renderer-team-store'); return holder ? holder.getTeamStore() : null; };
  const call = (method, payload) => { const store = teamStore(); return store ? store.call(method, payload) : Promise.resolve({ ok: false }); };
  function projectStore() {
    try { const holder = load('rendererTeamProjectStore', './renderer-team-project-store'); return holder ? holder.getProjectStore() : null; } catch (_error) { return null; }
  }
  const stateOf = (teamId) => { const store = projectStore(); return store && typeof store.team === 'function' ? store.team(teamId) : null; };
  const isId = (value) => typeof value === 'string' && value.length > 0;

  // The projects the member can read, and a project's chats as the `#` list wants them ({ session_id, title, status }).
  function projectRows(teamId) {
    const state = stateOf(teamId);
    return state && Array.isArray(state.projects) ? state.projects.filter(Boolean).map((p) => ({ id: p.id, name: p.name, role: p.role })) : [];
  }
  function chatRows(teamId, projectId) {
    const store = projectStore();
    const rows = store && typeof store.conversationsOf === 'function' ? store.conversationsOf(teamId, projectId) : [];
    return (Array.isArray(rows) ? rows : []).filter(Boolean).map((r) => ({ session_id: r.session_id, title: r.title, status: r.team_status }));
  }
  function chatTitle(teamId, sessionId) {
    const state = stateOf(teamId);
    const row = state && Array.isArray(state.conversations) ? state.conversations.find((r) => r && r.session_id === sessionId) : null;
    return row && typeof row.title === 'string' ? row.title : '';
  }

  // ---------------------------------------------------------------- per team: the shared reads and the sent chips

  const teams = new Map(); // team id -> { teamId, rev, reader, reads, sent, off }
  const watchers = new Set();

  function bump(bits) {
    bits.rev += 1;
    for (const fn of [...watchers]) { try { fn(bits.teamId); } catch (_error) { /* a view must not stop the others */ } }
  }
  function bitsOf(teamId) {
    if (!isId(teamId)) return null;
    let bits = teams.get(teamId);
    if (bits) return bits;
    const data = load('rendererTeamProjectData', './renderer-team-project-data');
    const reader = data ? data.createReader({ call, listen: (fn) => { const store = projectStore(); return store && typeof store.subscribe === 'function' ? store.subscribe(fn) : null; } }) : null;
    const decisions = async (projectId) => {
      const answer = reader ? await reader.read('decisions', { team_id: teamId, project_id: projectId }) : null;
      return answer && answer.ok === true && Array.isArray(answer.decisions) ? answer.decisions : null;
    };
    bits = { teamId, rev: 0, reader, reads: createReads({ teamId, call, decisions }), sent: null, off: null };
    bits.sent = chips.createSent({ teamId, projects: () => projectRows(teamId), conversationTitle: (id) => chatTitle(teamId, id), boards: bits.reads.boards, decisions: bits.reads.decisions,
      notify: () => load('rendererTeamNotify', './renderer-team-notify'), onChange: () => bump(bits) });
    // A chat made a moment ago is not in the list when its chip first draws: the next list of this team re-resolves it.
    const store = projectStore();
    if (store && typeof store.subscribe === 'function') bits.off = store.subscribe((change) => { if (change && change.type === 'projects' && change.team_id === teamId) bits.sent.listChanged(); });
    teams.set(teamId, bits);
    return bits;
  }

  // ---------------------------------------------------------------- held chips and waiting chips

  const held = new Map(); // 'team|channel|thread root' -> [{ ref, label }], least recently changed first
  const pending = new Map(); // 'team|channel' -> [{ ref, label }]
  const live = new Map(); // 'team|channel' -> the open main box's `take`

  function remember(key, list) {
    held.delete(key);
    if (list.length) held.set(key, list);
    while (held.size > HELD_MAX) held.delete(held.keys().next().value);
  }

  function stage(teamId, channelId, item) {
    const clean = item && typeof item === 'object' ? cleanRef(item.ref) : null;
    if (!clean || !isId(teamId) || !isId(channelId)) return false;
    const key = teamId + '|' + channelId;
    const list = pending.get(key) || [];
    pending.delete(key);
    list.push({ ref: clean, label: oneLine(item.label) });
    while (list.length > PENDING_MAX) list.shift();
    pending.set(key, list);
    while (pending.size > PENDING_CHANNELS) pending.delete(pending.keys().next().value);
    const open = live.get(key);
    if (open) open();
    return true;
  }

  function forgetTeam(teamId) {
    const prefix = teamId + '|';
    for (const map of [held, pending]) for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
    const bits = teams.get(teamId);
    if (bits) { bits.sent.dispose(); if (typeof bits.off === 'function') bits.off(); if (bits.reader) bits.reader.dispose(); teams.delete(teamId); }
  }
  function disposeAll() {
    for (const teamId of [...teams.keys()]) forgetTeam(teamId);
    held.clear();
    pending.clear();
    live.clear();
  }

  // ---------------------------------------------------------------- the message box

  const asksProject = (c) => Boolean(c) && (c.kind === 'project' || c.kind === 'project_sub') && Boolean(c.project) && isId(c.project.id);

  // `input()` is the text area; `host()` the positioned element the list is drawn in; `say(text)` shows a sentence in the box's hint; `changed()` is
  // told after each change of the chips (the scope line follows them); `edited()` after this module changed the text (the box's own input pass).
  function createComposerRefs({ teamId, channelId, threadRootId = null, ctx, input, host, say, changed, edited }) {
    const key = [teamId, channelId, threadRootId || ''].join('|');
    const bits = bitsOf(teamId);
    let box = null;
    let at = null; // the typed `#word` a pick replaces ({ start, end }); null when the list came from the button
    let quiet = true;
    let disposed = false;
    const el = () => (typeof input === 'function' ? input() : null);
    const focusInput = () => { const area = el(); if (area && typeof area.focus === 'function') area.focus(); };
    const draw = () => { if (box) box.innerHTML = staged.html(); };
    const staged = createStaged({ onChange: () => { remember(key, staged.list()); draw(); if (!quiet && !disposed && typeof changed === 'function') changed(); } });
    const here = () => { const c = ctx(); return { projectId: asksProject(c) ? c.project.id : null, sessionId: null }; };

    // The typed word leaves the text (and one of two spaces it leaves between its neighbours); the caret stays where it was.
    function removeWord(range) {
      const area = el();
      if (!area || !range || area.value[range.start] !== '#' || range.end > area.value.length) return false;
      area.setRangeText('', range.start, range.end, 'end');
      if (range.start > 0 && /\s/u.test(area.value[range.start - 1]) && area.value[range.start] === ' ') area.setRangeText('', range.start, range.start + 1, 'end');
      area.setSelectionRange(range.start, range.start);
      return true;
    }
    function pick(ref, label) {
      const verdict = staged.add(ref, label);
      const edit = removeWord(at);
      at = null;
      focusInput();
      if (edit && typeof edited === 'function') edited();
      if (verdict === 'full' && typeof say === 'function') say(refs.FULL_TEXT);
    }
    const list = createList({ teamId, call, projects: () => projectRows(teamId), conversations: (projectId) => chatRows(teamId, projectId), host: () => (typeof host === 'function' ? host() : null),
      reads: bits ? bits.reads : null, decisions: null });
    const open = (anchor, query) => list.open({ anchor, query, here: here(), onPick: pick, back: () => { at = null; focusInput(); } });

    // The `#` list follows the word before the caret; the `@` list has the word first (the two are never open together).
    function onInput(mentionOpen = false) {
      const area = el();
      if (!area) return;
      if (!list.isOpen() && area.value.indexOf('#') < 0) return;
      const caret = area.selectionStart == null ? area.value.length : area.selectionStart;
      const typed = mentionOpen ? null : WORD.exec(area.value.slice(0, caret));
      if (!typed) {
        if (list.isOpen() && (at || mentionOpen)) { list.close(); at = null; }
        return;
      }
      at = { start: caret - typed[2].length - 1, end: caret };
      if (list.isOpen()) list.filter(typed[2]); else open(area, typed[2]);
    }
    const onKeydown = (event) => (list.isOpen() ? list.key(event) : false);

    function onClick(event) {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return false;
      const remove = target.closest('[data-ref-remove]');
      if (remove && box && box.contains(remove)) {
        staged.remove(Number(remove.dataset.refRemove));
        focusInput();
        return true;
      }
      const button = target.closest('[data-team-composer="refs"]');
      if (!button || button.disabled) return false;
      at = null;
      open(button, '');
      focusInput();
      return true;
    }

    // The chips a post took go; a chip added while it was out stays.
    function clear(done) {
      list.close();
      at = null;
      if (!Array.isArray(done)) { staged.clear(); return; }
      const now = staged.refs();
      for (let i = now.length - 1; i >= 0; i -= 1) if (done.some((ref) => sameRef(ref, now[i]))) staged.remove(i);
    }

    // The chips waiting for this channel (the main box only): into the box, the ninth saying so.
    function take() {
      const waiting = threadRootId ? null : pending.get(teamId + '|' + channelId);
      if (!waiting) return;
      pending.delete(teamId + '|' + channelId);
      let full = false;
      for (const item of waiting) if (staged.add(item.ref, item.label) === 'full') full = true;
      if (full && typeof say === 'function') say(refs.FULL_TEXT);
    }

    const onBlur = () => { if (list.isOpen()) { list.close(); at = null; } };
    let area = null;
    function unmount() {
      if (area) area.removeEventListener('blur', onBlur);
      list.close();
      if (live.get(teamId + '|' + channelId) === take) live.delete(teamId + '|' + channelId);
      area = null;
      box = null;
      at = null;
    }
    function mount(rootEl, textarea) {
      unmount();
      box = rootEl.querySelector('[data-team-composer-refs]');
      area = textarea;
      if (area) area.addEventListener('blur', onBlur);
      quiet = true;
      staged.restore(held.get(key) || []);
      if (!threadRootId) live.set(teamId + '|' + channelId, take);
      take();
      quiet = false;
      draw();
    }

    // The Board chip of this channel's project means Jenny reads that board when she is asked here (spec 3.6); elsewhere a board is only a link.
    function scopeSuffix(c) {
      if (!asksProject(c)) return '';
      const item = staged.list().find((one) => one.ref.kind === 'board' && one.ref.project_id === c.project.id);
      if (!item) return '';
      return ' · ' + jt('team.refs.scopeBoard', '{board} (board)', { board: '⁨' + refs.chipFor('board', item.label).name + '⁩' });
    }

    const button = jt('team.refs.button', 'Link a chat, a board or a decision (or type #)');
    return {
      html: () => '<div data-team-composer-refs="true"></div>',
      buttonHtml: () => ((globalThis.inventory && globalThis.inventory.actionButton) || (() => ''))({ plain: true, className: 'team-icon-btn', ariaLabel: button, title: button, ariaHaspopup: 'listbox',
        dataset: { 'team-composer': 'refs' }, trustedHtml: HASH }),
      mount, unmount, onInput, onKeydown, onClick, clear, scopeSuffix,
      refs: () => staged.refs(),
      dispose() {
        if (disposed) return;
        unmount();
        disposed = true;
        list.dispose();
      },
    };
  }

  // ---------------------------------------------------------------- sent rows

  function sentHtml(teamId, message) {
    if (!message || typeof message !== 'object' || message.deleted || message.pulse || !Array.isArray(message.refs) || !message.refs.length) return '';
    const bits = bitsOf(teamId);
    return bits ? bits.sent.html(message.refs) : '';
  }
  const chipOf = (event) => {
    const target = event && event.target;
    const chip = target && typeof target.closest === 'function' ? target.closest('[data-ref-open]') : null;
    return chip && chip.closest(REGIONS) ? chip : null;
  };
  function activateChip(event, teamId, chip) {
    const bits = bitsOf(teamId);
    if (!chip || !bits) return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    bits.sent.activate(chip);
    return true;
  }
  const sentClick = (event, teamId) => activateChip(event, teamId, chipOf(event));
  function sentKey(event, teamId) {
    if (!event || (event.key !== 'Enter' && event.key !== ' ') || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.isComposing) return false;
    return activateChip(event, teamId, chipOf(event));
  }

  return {
    createComposerRefs, stage, forgetTeam, disposeAll, sentHtml, sentClick, sentKey,
    sentFor: (teamId) => { const bits = bitsOf(teamId); return bits ? bits.sent : null; },
    readsFor: (teamId) => { const bits = bitsOf(teamId); return bits ? bits.reads : null; },
    rev: (teamId) => { const bits = teams.get(teamId); return bits ? bits.rev : 0; },
    onNames(fn) { if (typeof fn !== 'function') return () => {}; watchers.add(fn); return () => { watchers.delete(fn); }; },
  };
});
