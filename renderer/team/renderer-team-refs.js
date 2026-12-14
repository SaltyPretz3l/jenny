/* Linking things in a message (row 223 Phase 7, change C12, spec section 3.4): the shapes, the staged chips above the text, the line typed
 * after a picked path, the shared reads, and the `#` reference list. The sent chips under a message are renderer-team-ref-chips.js (`createSent`
 * here is that module's, found lazily). Everything
 * is port based: the wiring slice only passes functions in.
 *
 * - `cleanRef(ref)` rebuilds a ref exactly as the host accepts it (services/host/team-chat-schema.js `isRef`), key by key in the host's key
 *   order, or answers null. `REFS_MAX` is the host's `LIMITS.REFS_MAX`. `sameRef(a, b)`.
 * - `createStaged({ max, onChange })`: the chips above the text. `add` answers 'added', 'duplicate', 'full' or 'invalid'; `list()` / `restore()`
 *   carry a draft; `html()` is `.team-refs` with a `.team-ref` per chip and `data-ref-remove="<index>"` on each remove button.
 * - `lineAfter(text, caret, path)`: `:14` or `:14-20` typed right after an inserted path sets that path's line.
 * - `createReads({ teamId, call, decisions, clock })`: the board and decision reads, remembered 60 s per project (a refusal too), shared by the
 *   list and the sent chips. `createList(...)`: the `#` list, a listbox placed in the host like "Pin to board" (renderer-team-pin.js).
 * Everything from the host or another member is untrusted: names are one line, cut and escaped; ids are shape-checked before use. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamRefs = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const pinModule = globalThis.rendererTeamPin || (typeof require === 'function' ? require('./renderer-team-pin') : null);
  const oneLine = pinModule.oneLine;

  const REFS_MAX = 8; // services/host/team-chat-schema.js LIMITS.REFS_MAX
  const REF_PATH_MAX_CHARS = 1024; // LIMITS.REF_PATH_MAX_CHARS
  const NAME_SHOW = 80;
  const ROWS_MAX = 50;
  const PROJECTS_MAX = 12;
  const MEMO_MS = 60_000;
  const ITEMS_MAX = 200;
  const TOKEN = /^[A-Za-z0-9_-]{1,128}$/u;
  const PROJECT = /^project_[A-Za-z0-9_-]{1,128}$/u;
  const BOARD = /^board_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  const CARD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  const DECISION = /^dec_[0-9A-HJKMNP-TV-Z]{26}$/u;
  const MESSAGE = /^msg_[0-9A-HJKMNP-TV-Z]{26}$/u;
  const CHANNELS = [/^chan_team$/u, /^chan_project_[A-Za-z0-9_-]{1,128}$/u, /^chan_dm_[a-f0-9]{64}$/u, /^chan_c_[a-z2-7]{16}$/u, /^chan_psub_project_[A-Za-z0-9_-]{1,128}_[a-z2-7]{16}$/u];
  const CLOSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>';

  const fold = (text) => String(text == null ? '' : text).normalize('NFKC').toLocaleLowerCase();
  const test = (pattern, value) => typeof value === 'string' && pattern.test(value);
  const isLine = (value) => Number.isSafeInteger(value) && value >= 1;
  function load(globalName, path) {
    if (globalThis[globalName]) return globalThis[globalName];
    try { return typeof require === 'function' ? require(path) || null : null; } catch (_error) { return null; }
  }
  const actionButton = (options) => {
    const make = (globalThis.inventory && globalThis.inventory.actionButton) || load('inventoryActionButton', '../inventory/action-button');
    return make ? make(options) : '';
  };

  // ---------------------------------------------------------------- the words

  function kindWord(kind) {
    if (kind === 'conversation') return jt('team.refs.kind.conversation', 'Chat');
    if (kind === 'board') return jt('team.refs.kind.board', 'Board');
    if (kind === 'decision') return jt('team.refs.kind.decision', 'Decision');
    if (kind === 'file') return jt('team.refs.kind.file', 'File');
    return jt('team.refs.kind.message', 'Message');
  }
  function plainWord(kind) {
    if (kind === 'conversation') return jt('team.refs.plain.conversation', 'a chat');
    if (kind === 'board') return jt('team.refs.plain.board', 'a board');
    if (kind === 'decision') return jt('team.refs.plain.decision', 'a decision');
    if (kind === 'file') return jt('team.refs.plain.file', 'a file');
    return jt('team.refs.plain.message', 'a message');
  }
  // A chip's kind word and one-line name (cut at 80); no name shows the kind's plain word.
  const chipFor = (kind, name) => ({ word: kindWord(kind), name: oneLine(name, NAME_SHOW) || plainWord(kind) });

  // ---------------------------------------------------------------- shapes

  function cleanPath(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= REF_PATH_MAX_CHARS && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
      && (typeof value.isWellFormed !== 'function' || value.isWellFormed());
  }
  const absent = (value) => value === undefined || value === null;

  // The ref as the host accepts it (`isRef`), rebuilt key by key in the host's key order, or null.
  function cleanRef(ref) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
    if (ref.kind === 'conversation') {
      if (!test(TOKEN, ref.session_id) || (!absent(ref.message_id) && !test(TOKEN, ref.message_id))) return null;
      return { kind: 'conversation', session_id: ref.session_id, ...(absent(ref.message_id) ? {} : { message_id: ref.message_id }) };
    }
    if (ref.kind === 'board') {
      if (!test(PROJECT, ref.project_id) || !test(BOARD, ref.board_id) || (!absent(ref.card_id) && !test(CARD, ref.card_id))) return null;
      return { kind: 'board', project_id: ref.project_id, board_id: ref.board_id, ...(absent(ref.card_id) ? {} : { card_id: ref.card_id }) };
    }
    if (ref.kind === 'decision') {
      return test(PROJECT, ref.project_id) && test(DECISION, ref.decision_id) ? { kind: 'decision', project_id: ref.project_id, decision_id: ref.decision_id } : null;
    }
    if (ref.kind === 'file') {
      const line = absent(ref.line) ? null : ref.line;
      return test(PROJECT, ref.project_id) && cleanPath(ref.path) && (line === null || isLine(line))
        ? { kind: 'file', project_id: ref.project_id, path: ref.path, line } : null;
    }
    if (ref.kind === 'message') {
      const channel = typeof ref.channel_id === 'string' && ref.channel_id.length <= 160 && CHANNELS.some((p) => p.test(ref.channel_id));
      return channel && test(MESSAGE, ref.message_id) ? { kind: 'message', channel_id: ref.channel_id, message_id: ref.message_id } : null;
    }
    return null;
  }
  function sameRef(a, b) {
    const x = cleanRef(a);
    const y = cleanRef(b);
    return Boolean(x && y) && JSON.stringify(x) === JSON.stringify(y);
  }

  // ---------------------------------------------------------------- staged chips

  // `max`: how many chips (the host's REFS_MAX). `onChange()`: told after each real change.
  function createStaged({ max = REFS_MAX, onChange = null } = {}) {
    const limit = Math.max(1, Math.min(REFS_MAX, Number.isInteger(max) ? max : REFS_MAX));
    let items = [];
    const changed = () => { if (typeof onChange === 'function') onChange(); };
    // One file, one chip: the same project and path is the same thing whatever the line.
    const same = (a, b) => sameRef(a, b) || (a.kind === 'file' && b.kind === 'file' && a.project_id === b.project_id && a.path === b.path);
    const labelOf = (label) => oneLine(label, NAME_SHOW);

    function add(ref, label) {
      const clean = cleanRef(ref);
      if (!clean) return 'invalid';
      if (items.some((item) => same(item.ref, clean))) return 'duplicate';
      if (items.length >= limit) return 'full';
      items.push({ ref: clean, label: labelOf(label) });
      changed();
      return 'added';
    }
    function remove(index) {
      if (!Number.isInteger(index) || index < 0 || index >= items.length) return false;
      items.splice(index, 1);
      changed();
      return true;
    }
    function setLine(path, line) {
      if (typeof path !== 'string' || !(line === null || isLine(line))) return false;
      const item = items.find((entry) => entry.ref.kind === 'file' && entry.ref.path === path);
      if (!item || item.ref.line === line) return false;
      item.ref = { ...item.ref, line };
      changed();
      return true;
    }
    function restore(list) {
      const next = [];
      for (const entry of Array.isArray(list) ? list : []) {
        const clean = entry && typeof entry === 'object' ? cleanRef(entry.ref) : null;
        if (!clean || next.some((item) => same(item.ref, clean))) continue;
        if (next.length >= limit) break;
        next.push({ ref: clean, label: labelOf(entry.label) });
      }
      items = next;
      changed();
    }
    function clear() {
      if (!items.length) return;
      items = [];
      changed();
    }
    function chipHtml(item, index) {
      const base = item.ref.kind === 'file' ? (item.label || item.ref.path) + (item.ref.line ? ':' + item.ref.line : '') : item.label;
      const chip = chipFor(item.ref.kind, base);
      const remove = jt('team.refs.remove', 'Remove {name}', { name: chip.name });
      return '<span class="team-ref" title="' + escapeHtml(chip.word + ': ' + chip.name) + '"><span class="team-ref__kind">' + escapeHtml(chip.word) + '</span>'
        + '<span class="team-ref__name" dir="auto">' + escapeHtml(chip.name) + '</span>'
        + actionButton({ plain: true, className: 'team-icon-btn team-ref__remove', ariaLabel: remove, title: remove, dataset: { 'ref-remove': String(index) }, trustedHtml: CLOSE }) + '</span>';
    }
    return {
      add, remove, setLine, restore, clear,
      list: () => items.map((item) => ({ ref: { ...item.ref }, label: item.label })),
      refs: () => items.map((item) => ({ ...item.ref })),
      full: () => items.length >= limit,
      html: () => (items.length ? '<div class="team-refs" role="group" aria-label="' + escapeHtml(jt('team.refs.stagedLabel', 'Linked things')) + '">' + items.map(chipHtml).join('') + '</div>' : ''),
    };
  }

  // `:14` or `:14-20` right after a path in the box text (digits, at most 6 each, the caret at their end or after): `{ line }` (a range gives its
  // first line, the host's ref holds one), else null. The last such path the caret has passed wins.
  function lineAfter(text, caret, path) {
    if (typeof text !== 'string' || typeof path !== 'string' || !path || !Number.isInteger(caret)) return null;
    let found = null;
    let from = 0;
    for (;;) {
      const at = text.indexOf(path, from);
      if (at < 0) break;
      from = at + 1;
      if (at > 0 && !/[\s(["'`@]/u.test(text[at - 1])) continue;
      const start = at + path.length;
      const m = /^:(\d{1,6})(?:-\d{1,6})?(?!\d)/u.exec(text.slice(start, start + 16));
      if (m && start + m[0].length <= caret && isLine(Number(m[1]))) found = { line: Number(m[1]) };
    }
    return found;
  }

  // ---------------------------------------------------------------- reads

  // The boards and decisions of a project, remembered 60 s per project (a refusal or a throw too, as null) and shared by concurrent askers.
  // `boards(projectId)` -> promise of [{ id, name }] or null; `decisions(projectId)` -> promise of [{ id, title, archived }] or null.
  function createReads({ teamId, call, decisions, clock = Date.now }) {
    const memo = { boards: new Map(), decisions: new Map() };
    function remembered(map, projectId, fetch) {
      if (!test(PROJECT, projectId)) return Promise.resolve(null);
      const hit = map.get(projectId);
      if (hit && (hit.promise || clock() - hit.at < MEMO_MS)) return hit.promise || Promise.resolve(hit.value);
      const entry = { at: 0, value: null, promise: null };
      entry.promise = Promise.resolve().then(fetch).catch(() => null).then((value) => { entry.value = value; entry.at = clock(); entry.promise = null; return value; });
      map.set(projectId, entry);
      return entry.promise;
    }
    const readBoards = (projectId) => remembered(memo.boards, projectId, async () => {
      const answer = await call('boardList', { team_id: teamId, project_id: projectId });
      if (!answer || answer.ok !== true || !Array.isArray(answer.boards)) return null;
      return answer.boards.filter((b) => b && test(BOARD, b.id) && typeof b.name === 'string').slice(0, ITEMS_MAX)
        .map((b) => ({ id: b.id, name: oneLine(b.name) || jt('team.refs.untitledBoard', 'Untitled board') }));
    });
    const readDecisions = (projectId) => remembered(memo.decisions, projectId, async () => {
      const rows = typeof decisions === 'function' ? await decisions(projectId) : null;
      if (!Array.isArray(rows)) return null;
      return rows.filter((d) => d && test(DECISION, d.id)).slice(0, ITEMS_MAX)
        .map((d) => ({ id: d.id, title: (typeof d.title === 'string' ? oneLine(d.title) : '') || jt('team.refs.untitledDecision', 'Untitled decision'), archived: d.archived === true }));
    });
    return { boards: readBoards, decisions: readDecisions };
  }

  // ---------------------------------------------------------------- the # list

  function statusWord(status) {
    if (status === 'needs_review') return jt('team.projects.factReview', 'needs review');
    if (status === 'resolved') return jt('team.projects.factResolved', 'resolved');
    return '';
  }

  // `projects()` -> [{ id, name, role }]; `conversations(projectId)` -> [{ session_id, title, status }] already held; `decisions(projectId)` -> a
  // promise of [{ id, title, archived }] or null; `host()` is the positioned element the list is drawn in; `reads` may be shared (createReads).
  function createList({ teamId, call, projects, conversations, decisions, host, clock = Date.now, reads = null }) {
    const data = reads || createReads({ teamId, call, decisions, clock });
    const live = { state: null, disposed: false };
    const hostEl = () => (typeof host === 'function' ? host() : host);
    const guarded = (fn, fallback) => { try { const out = fn(); return out == null ? fallback : out; } catch (_error) { return fallback; } };

    function readable() {
      const seen = new Set();
      const out = [];
      for (const p of guarded(() => projects(), [])) {
        if (!p || !test(PROJECT, p.id) || seen.has(p.id)) continue;
        seen.add(p.id);
        out.push({ id: p.id, name: oneLine(p.name) || jt('team.projects.unnamed', 'A project') });
      }
      return out;
    }
    function groupsOf(state) {
      const out = { chats: [], boards: [], decisions: [] };
      for (const project of state.projects) {
        const where = project.id === state.here.projectId ? '' : project.name;
        const note = (...parts) => [...parts, where].filter(Boolean).join(' · ');
        for (const c of guarded(() => conversations(project.id), [])) {
          if (!c || !test(TOKEN, c.session_id)) continue;
          const mine = state.here.sessionId !== null && c.session_id === state.here.sessionId;
          out.chats.push({ key: 'c|' + c.session_id, project, name: (typeof c.title === 'string' ? oneLine(c.title) : '') || jt('team.refs.untitledChat', 'Untitled chat'),
            note: note(mine ? jt('team.refs.thisChat', 'this chat') : statusWord(c.status)), ref: { kind: 'conversation', session_id: c.session_id } });
        }
        for (const b of state.boards.get(project.id) || []) {
          out.boards.push({ key: 'b|' + b.id, project, name: b.name, note: note(), ref: { kind: 'board', project_id: project.id, board_id: b.id } });
        }
        for (const d of state.decisions.get(project.id) || []) {
          out.decisions.push({ key: 'd|' + d.id, project, name: d.title, note: note(d.archived ? jt('team.refs.archived', 'archived') : ''),
            ref: { kind: 'decision', project_id: project.id, decision_id: d.id } });
        }
      }
      return [[jt('team.refs.groupChats', 'Project Chats'), out.chats], [jt('team.refs.groupBoards', 'Boards'), out.boards], [jt('team.refs.groupDecisions', 'Decisions'), out.decisions]];
    }
    // The groups that have rows after the filter, at most ROWS_MAX rows in all; `flat` is the rows in order.
    function viewOf(state) {
      const words = fold(state.query).replace(/^#+/u, '').split(/\s+/u).filter(Boolean);
      let budget = ROWS_MAX;
      const groups = [];
      for (const [label, rows] of groupsOf(state)) {
        const kept = rows.filter((row) => { const hay = fold(row.name + ' ' + row.project.name); return words.every((w) => hay.includes(w)); }).slice(0, budget);
        budget -= kept.length;
        if (kept.length) groups.push({ label, rows: kept });
      }
      return groups;
    }
    const optionsOf = (state) => [...state.el.querySelectorAll('[data-ref-pick]')];

    function draw(state) {
      const groups = viewOf(state);
      state.flat = groups.flatMap((g) => g.rows);
      let at = state.flat.findIndex((row) => row.key === state.selectedKey);
      if (at < 0) at = 0;
      state.selectedKey = state.flat[at] ? state.flat[at].key : '';
      let n = 0;
      let html = '';
      for (const group of groups) {
        html += '<div class="team-menu__group" role="presentation" dir="auto">' + escapeHtml(group.label) + '</div>';
        for (const row of group.rows) {
          html += '<div class="team-row team-row--link" role="option" id="teamRefOption' + n + '" aria-selected="' + (n === at) + '" data-ref-pick="' + n + '"><span class="team-row__name" dir="auto">'
            + escapeHtml(row.name) + '</span>' + (row.note ? '<span class="team-row__note" dir="auto">' + escapeHtml(row.note) + '</span>' : '') + '</div>';
          n += 1;
        }
      }
      if (!n) html = '<div class="team-row team-row--link" role="option" aria-disabled="true" aria-selected="false"><span class="team-row__name" dir="auto">' + escapeHtml(jt('team.refs.empty', 'Nothing to link yet.')) + '</span></div>';
      state.el.innerHTML = html;
      mark(state, at);
    }
    function mark(state, at) {
      const options = optionsOf(state);
      options.forEach((el, i) => el.setAttribute('aria-selected', String(i === at)));
      if (options[at]) {
        state.el.setAttribute('aria-activedescendant', options[at].id);
        if (typeof options[at].scrollIntoView === 'function') options[at].scrollIntoView({ block: 'nearest' });
      } else state.el.removeAttribute('aria-activedescendant');
    }
    function select(state, index) {
      if (!state.flat.length) return;
      const at = (index + state.flat.length) % state.flat.length;
      state.selectedKey = state.flat[at].key;
      mark(state, at);
    }

    // Below the anchor, or above when there is no room; the start edge follows the anchor, kept inside the host (as renderer-team-pin.js).
    function place(el, anchor) {
      const h = hostEl();
      if (!h || !anchor || typeof anchor.getBoundingClientRect !== 'function') return;
      const a = anchor.getBoundingClientRect();
      const box = h.getBoundingClientRect();
      const rtl = (h.ownerDocument.defaultView.getComputedStyle(h).direction || 'ltr') === 'rtl';
      let start = rtl ? box.right - a.right : a.left - box.left;
      start = Math.max(12, Math.min(start, box.width - el.offsetWidth - 12));
      let top = a.bottom - box.top + 4;
      if (top + el.offsetHeight > box.height - 12 && a.top - box.top - el.offsetHeight - 4 >= 12) top = a.top - box.top - el.offsetHeight - 4;
      el.style.insetInlineStart = start + 'px';
      el.style.insetBlockStart = Math.max(12, top) + 'px';
      el.style.insetBlockEnd = 'auto';
    }

    function closeList({ back = false } = {}) {
      const state = live.state;
      if (!state) return false;
      live.state = null;
      state.off();
      state.el.remove();
      if (back && typeof state.back === 'function') state.back();
      return true;
    }
    function pick(state, index) {
      const row = state.flat[index];
      const ref = row ? cleanRef(row.ref) : null;
      if (!ref) return false;
      const done = state.onPick;
      closeList();
      if (typeof done === 'function') done(ref, row.name);
      return true;
    }
    // A read that lands later: store it and redraw in place, unless the list moved on.
    function arrive(state, store, projectId, rows) {
      if (live.state !== state) return;
      store.set(projectId, Array.isArray(rows) ? rows : []);
      draw(state);
    }

    // `anchor`: the element the list sits under; `query`: the typed word; `here`: { projectId, sessionId } where the box is; `onPick(ref, label)`;
    // `back()`: called when Esc closes it (the caller returns the focus). Answers whether a list opened.
    function open({ anchor = null, query = '', here = null, onPick = null, back = null } = {}) {
      const h = hostEl();
      if (live.disposed || !h) return false;
      closeList();
      const spot = here && typeof here === 'object' ? here : {};
      const hereId = test(PROJECT, spot.projectId) ? spot.projectId : null;
      const all = readable();
      const first = all.filter((p) => p.id === hereId);
      const state = { projects: [...first, ...all.filter((p) => p.id !== hereId)].slice(0, PROJECTS_MAX), boards: new Map(), decisions: new Map(), flat: [], selectedKey: '', query: String(query == null ? '' : query),
        here: { projectId: hereId, sessionId: test(TOKEN, spot.sessionId) ? spot.sessionId : null }, onPick, back, el: null, off: null };
      const doc = h.ownerDocument;
      const el = doc.createElement('div');
      el.className = 'team-menu team-menu--refs';
      el.setAttribute('role', 'listbox');
      el.setAttribute('aria-label', jt('team.refs.listLabel', 'Chats, boards and decisions'));
      el.tabIndex = -1;
      state.el = el;
      h.appendChild(el);
      draw(state);
      place(el, anchor);
      const onClick = (event) => {
        const target = event.target && event.target.closest ? event.target.closest('[data-ref-pick]') : null;
        if (target && el.contains(target)) pick(state, Number(target.dataset.refPick));
      };
      const keepFocus = (event) => event.preventDefault(); // the box keeps the caret
      const away = (event) => { if (live.state === state && event.target && !el.contains(event.target)) closeList(); };
      el.addEventListener('click', onClick);
      el.addEventListener('mousedown', keepFocus);
      doc.addEventListener('pointerdown', away, true);
      state.off = () => { el.removeEventListener('click', onClick); el.removeEventListener('mousedown', keepFocus); doc.removeEventListener('pointerdown', away, true); };
      live.state = state;
      for (const project of state.projects) {
        void data.boards(project.id).then((rows) => arrive(state, state.boards, project.id, rows));
        void data.decisions(project.id).then((rows) => arrive(state, state.decisions, project.id, rows));
      }
      return true;
    }

    function filter(query) {
      const state = live.state;
      if (!state) return;
      state.query = String(query == null ? '' : query);
      state.selectedKey = '';
      draw(state);
    }

    // Answers true when the list took the key (the caller then does nothing with it).
    function key(event) {
      const state = live.state;
      if (!state || !event || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return false;
      const at = Math.max(0, state.flat.findIndex((row) => row.key === state.selectedKey));
      const k = event.key;
      if (k === 'Escape') closeList({ back: true });
      else if (!state.flat.length) return false;
      else if (k === 'ArrowDown') select(state, at + 1);
      else if (k === 'ArrowUp') select(state, at - 1);
      else if (k === 'Home') select(state, 0);
      else if (k === 'End') select(state, state.flat.length - 1);
      else if ((k === 'Enter' || (k === 'Tab' && !event.shiftKey)) && !event.shiftKey) { if (!pick(state, at)) return false; } else return false;
      event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      return true;
    }

    return {
      open, filter, key,
      isOpen: () => Boolean(live.state),
      close: () => closeList(),
      dispose() { live.disposed = true; closeList(); },
    };
  }

  return {
    REFS_MAX, cleanRef, sameRef, kindWord, plainWord, chipFor, createStaged, lineAfter, createReads, createList, oneLine,
    get FULL_TEXT() { return jt('team.refs.full', 'A message links at most 8 things.'); },
    // The sent chips live in renderer-team-ref-chips.js (which loads after this file); this is the same function, found when it is asked for.
    get createSent() { const m = globalThis.rendererTeamRefChips || (typeof require === 'function' ? require('./renderer-team-ref-chips') : null); return m ? m.createSent : undefined; },
  };
});
