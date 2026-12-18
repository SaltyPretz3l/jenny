/* "Pin to board" from a message menu (row 223 Phase 7, change C14, spec section 3.6): the menu entry, the list of boards, the call
 * and the toast, shared by a channel message's menu (renderer-team-message-actions.js) and a Project Chat row's menu
 * (renderer-team-project-actions.js). Those two files only add the entry and hand this module the message's `source`.
 *
 * - `menuItem` is the entry: shown to everyone who sees the menu, greyed (never hidden) with its reason: "Only writers can add to
 *   {project}'s boards." for one project the member cannot write, "You have no project to pin to." when none of the choices is
 *   writable, the caller's own reason (offline, an answer not saved yet), a pin already out, and the host's own sentence once a call
 *   learned that this host has no boards (`team_board_unavailable`, or `unsupported_operation` with the collaboration switch off;
 *   remembered for a minute, never read on a menu open).
 * - `open` reads the boards of the writable projects (`boardList`, at most 12 projects, 50 rows in all), then draws the list
 *   (`.team-menu.team-menu--refs`, a listbox) headed "Pin to board": the boards by name and a last row "New board..." per project, which
 *   turns into a one-line name field in place (Enter creates the board and pins, Esc returns to the list). A list that holds several
 *   projects has a quiet group label for each. Up, Down, Home, End, Enter and Esc work; Esc and a press outside close it and give the
 *   focus back (`back()`, the row's More button).
 * - The call is `boardCardAdd { team_id, project_id, board_id, source }`; the host makes the card. Done: the toast "Pinned to {board}."
 *   with Open, which asks `rendererTeamNotify.request({ kind: 'board', teamId, projectId, boardId, cardId })`. A refusal is said in the same
 *   place. While one pin is out a second is not sent.
 * Everything from the host is untrusted: board names are cut to one line of 80 characters and escaped, every id is shape-checked before
 * it goes into a call or an intent. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamPin = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const ROWS_MAX = 50;
  const PROJECTS_MAX = 12;
  const NAME_SHOW = 80; // the project column's title bound
  const NAME_MAX = 200; // a board's name (services/team/board-ipc.js)
  const TOAST_MS = 6000;
  const UNAVAILABLE_MS = 60_000;
  const WRITERS = new Set(['writer', 'admin', 'owner']);
  const PROJECT_ID = /^project_[A-Za-z0-9_-]{1,128}$/u;
  const GENERAL = 'project_general';
  const BOARD_ID = /^board_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
  const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
  const CHANNEL_ID = /^(?:chan_team|chan_project_[A-Za-z0-9_-]{1,128}|chan_c_[a-z2-7]{16}|chan_psub_project_[A-Za-z0-9_-]{1,128}_[a-z2-7]{16})$/u;
  const CHANNEL_MESSAGE = /^msg_[0-9A-HJKMNP-TV-Z]{26}$/u;
  const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,123}$/u;
  const CHAT_MESSAGE = /^[A-Za-z0-9_-]{1,128}$/u;
  const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
  const NO_ANSWER = { code: '', reason: 'team_chat_answer_invalid' };

  const isolate = (text) => '⁨' + String(text == null ? '' : text) + '⁩';
  // At most `max` code points, a surrogate pair never cut in two; one line.
  function oneLine(text, max = NAME_SHOW) {
    const chars = Array.from(String(text == null ? '' : text).replace(HIDDEN, ' ').replace(/\s+/gu, ' ').trim());
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
  }
  function load(globalName, path) {
    if (globalThis[globalName]) return globalThis[globalName];
    try { return typeof require === 'function' ? require(path) || null : null; } catch (_error) { return null; }
  }
  const actionButton = (options) => {
    const make = (globalThis.inventory && globalThis.inventory.actionButton) || load('inventoryActionButton', '../inventory/action-button');
    return make ? make(options) : '';
  };
  const textField = (options) => {
    const make = globalThis.inventoryTextField || load('inventoryTextField', '../inventory/text-field');
    return make ? make(options) : '';
  };

  // The source as the member client accepts it (services/team/board-ipc.js `pinSource`), rebuilt key by key, or null.
  function cleanSource(source) {
    if (!source || typeof source !== 'object') return null;
    if (source.kind === 'message' && CHANNEL_ID.test(String(source.channel_id)) && CHANNEL_MESSAGE.test(String(source.message_id))) {
      return { kind: 'message', channel_id: source.channel_id, message_id: source.message_id };
    }
    if (source.kind === 'conversation' && SESSION_ID.test(String(source.session_id)) && CHAT_MESSAGE.test(String(source.message_id))) {
      return { kind: 'conversation', session_id: source.session_id, message_id: source.message_id };
    }
    return null;
  }
  const validProject = (p) => Boolean(p) && typeof p.id === 'string' && PROJECT_ID.test(p.id) && p.id !== GENERAL && typeof p.name === 'string';
  const canWrite = (p) => WRITERS.has(p.role);

  // The name rule of the Board tab's create (services/team/board-ipc.js `name`): 1 to 200 characters on one line.
  function checkName(value) {
    const name = String(value == null ? '' : value).trim();
    const whole = typeof name.isWellFormed !== 'function' || name.isWellFormed();
    return name.length >= 1 && name.length <= NAME_MAX && whole && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ? name : null;
  }

  // The sentence of a refusal. The board words reuse the Board tab's own sentences; anything else is the team's `errorText`.
  function sentenceOf(answer, errorText) {
    const error = answer && answer.error && typeof answer.error === 'object' ? answer.error : NO_ANSWER;
    const reason = typeof error.reason === 'string' ? error.reason : '';
    const said = {
      team_board_unavailable: () => jt('board.team.refused.unavailable', 'The team server cannot reach its boards right now. Try again in a moment.'),
      unsupported_operation: () => jt('team.pinBoard.unsupported', 'This team’s host cannot pin to a board yet.'),
      team_board_limit: () => jt('board.error.limit', 'This project already has the most boards it can hold.'),
      team_board_storage_limit: () => jt('board.team.refused.storage', "This project's boards have used the space the team server gives them."),
      team_board_not_found: () => jt('board.error.gone', 'This board no longer exists.'),
      team_board_chat_outside_project: () => jt('board.team.refused.chat', 'A chat card on a team board can only point at a conversation of this project.'),
      team_project_read_only: () => jt('board.team.refused.reader', "You can look at this project's boards. Its writers and admins can change them."),
      role_forbidden: () => jt('board.team.refused.role', 'Your role in this project does not allow that.'),
      team_forbidden: () => jt('board.team.refused.role', 'Your role in this project does not allow that.'),
      team_message_not_found: () => jt('team.pinBoard.gone', 'That message is gone, so it cannot be pinned.'),
      team_board_excerpt_mismatch: () => jt('team.pinBoard.excerptMismatch', 'The selected text could not be matched to that message.'),
      source_gone: () => jt('team.pinBoard.gone', 'That message is gone, so it cannot be pinned.'),
    };
    if (reason === 'team_board_refused' && answer && answer.board && answer.board.limit === 'cards') return jt('team.pinBoard.boardFull', 'That board is full. Pin to another one.');
    if (Object.hasOwn(said, reason)) return said[reason]();
    return typeof errorText === 'function' ? errorText(error) : jt('team.pinBoard.failed', 'That did not work. Try again.');
  }
  const noBoards = (answer) => Boolean(answer && answer.error && (answer.error.reason === 'team_board_unavailable' || answer.error.reason === 'unsupported_operation'));

  // `call(method, payload)`: the team's call (the payload carries `team_id` already). `errorText(error)`: a refusal's sentence.
  // `host()`: the positioned element the list and the toast are drawn in. `timers`: { set, clear }. `clock()`: now in ms.
  // `projects()`: the team's projects as { id, name, role } (default: the project store's). `notify()`: rendererTeamNotify.
  function createPin({ teamId, call, errorText, host, timers = null, clock = Date.now, projects = null, notify = null }) {
    const live = { list: null, busy: false, opening: false, toast: null, unavailable: null, disposed: false };
    const clockSet = timers ? (fn, ms) => timers.set(fn, ms) : (fn, ms) => setTimeout(fn, ms);
    const clockClear = timers ? (id) => timers.clear(id) : (id) => clearTimeout(id);
    const hostEl = () => (typeof host === 'function' ? host() : host);
    const docOf = () => { const el = hostEl(); return el ? el.ownerDocument : null; };

    async function ask(method, payload) {
      try { return await call(method, { team_id: teamId, ...payload }); } catch (_error) { return null; }
    }
    function learn(answer) { if (noBoards(answer)) live.unavailable = { reason: answer.error.reason, at: clock() }; }
    function unavailableWhy() {
      const u = live.unavailable;
      if (!u) return '';
      if (clock() - u.at > UNAVAILABLE_MS) { live.unavailable = null; return ''; }
      return sentenceOf({ error: { reason: u.reason } }, errorText);
    }

    // The team's projects, for a channel that belongs to none.
    function projectChoices() {
      try {
        const rows = projects ? projects() : (() => {
          const holder = load('rendererTeamProjectStore', './renderer-team-project-store');
          const state = holder && holder.getProjectStore ? holder.getProjectStore().team(teamId) : null;
          return state && Array.isArray(state.projects) ? state.projects : [];
        })();
        return rows.filter(validProject).map((p) => ({ id: p.id, name: oneLine(p.name), role: p.role }));
      } catch (_error) { return []; }
    }

    // ---------------------------------------------------------------- the menu entry

    function cleanExcerpt(value) {
      if (typeof value !== 'string') return '';
      const trimmed = value.trim();
      if (!trimmed) return '';
      let end = Math.min(trimmed.length, 4000);
      if (end < trimmed.length && trimmed.charCodeAt(end - 1) >= 0xd800 && trimmed.charCodeAt(end - 1) <= 0xdbff) end -= 1;
      return trimmed.slice(0, end);
    }

    // `choices`: the projects this message could be pinned into ({ id, name, role }); `source`: the message; `blocked`: the caller's reason, if any.
    function menuItem({ choices, source, excerpt = '', blocked = '', anchor = null, back = null }) {
      const all = (choices || []).filter(validProject);
      const writable = all.filter(canWrite);
      const noWriter = all.length === 1 ? jt('team.pinBoard.onlyWriters', 'Only writers can add to {project}’s boards.', { project: isolate(oneLine(all[0].name)) }) : jt('team.pinBoard.noProject', 'You have no project to pin to.');
      const why = !writable.length ? noWriter : blocked || (live.busy ? jt('team.pinBoard.busy', 'Wait for the last pin to finish.') : unavailableWhy());
      return { value: 'pin-board', label: jt('team.pinBoard.item', 'Pin to board…'), ...(why ? { disabled: true, description: why } : {}),
        action: () => { void open({ projects: writable, source, excerpt, anchor, back }); } };
    }

    // ---------------------------------------------------------------- the toast

    function toast(text, intent = null) {
      const el0 = hostEl();
      if (!el0 || live.disposed) return;
      clearToast();
      const el = el0.ownerDocument.createElement('div');
      el.className = 'team-copied';
      el.innerHTML = '<div class="inv-toast" role="status" aria-live="polite"><div class="inv-toast__body"><div class="inv-toast__message" dir="auto">' + escapeHtml(text) + '</div>'
        + (intent ? '<div class="inv-toast__actions">' + actionButton({ plain: true, className: 'inv-toast__action inv-toast__action--primary', label: jt('team.pinBoard.open', 'Open'), dataset: { 'pin-open': 'true' } }) + '</div>' : '')
        + '</div></div>';
      const mine = { el, timer: 0, off: null };
      if (intent) {
        const click = (event) => {
          if (!event.target.closest || !event.target.closest('[data-pin-open]')) return;
          const api = notify ? notify() : globalThis.rendererTeamNotify;
          if (api && typeof api.request === 'function') api.request(intent);
          clearToast();
        };
        el.addEventListener('click', click);
        mine.off = () => el.removeEventListener('click', click);
      }
      el0.appendChild(el);
      mine.timer = clockSet(() => { if (live.toast === mine) clearToast(); }, TOAST_MS);
      live.toast = mine;
    }
    function clearToast() {
      const t = live.toast;
      if (!t) return;
      live.toast = null;
      clockClear(t.timer);
      if (t.off) t.off();
      t.el.remove();
    }

    // ---------------------------------------------------------------- reads

    async function readBoards(project) {
      const answer = await ask('boardList', { project_id: project.id });
      if (!answer || answer.ok !== true || !Array.isArray(answer.boards)) { learn(answer); return { project, error: answer || { ok: false, error: NO_ANSWER } }; }
      const boards = answer.boards.filter((b) => b && typeof b.id === 'string' && BOARD_ID.test(b.id) && typeof b.name === 'string')
        .map((b) => ({ id: b.id, name: oneLine(b.name) || jt('team.pinBoard.untitled', 'Untitled board') }));
      return { project, boards };
    }

    // ---------------------------------------------------------------- the list

    function rowsOf(state) {
      const out = [];
      let budget = ROWS_MAX - state.projects.length;
      for (const entry of state.projects) {
        const boards = entry.boards.slice(0, Math.max(0, budget));
        budget -= boards.length;
        out.push({ group: entry.project.name });
        for (const board of boards) out.push({ kind: 'board', project: entry.project, board });
        out.push({ kind: 'new', project: entry.project });
      }
      return out;
    }

    function listHtml(state) {
      const label = jt('team.pinBoard.heading', 'Pin to board');
      const several = state.projects.length > 1;
      let n = 0;
      let html = '<div class="team-menu__group" role="presentation">' + escapeHtml(label) + '</div>';
      for (const row of rowsOf(state)) {
        if (row.group !== undefined) { if (several) html += '<div class="team-menu__group" role="presentation" dir="auto">' + escapeHtml(row.group) + '</div>'; continue; }
        if (row.kind === 'new' && state.editing && state.editing.projectId === row.project.id) {
          html += '<div class="team-menu__edit" role="group" aria-label="' + escapeHtml(jt('team.pinBoard.newBoard', 'New board…')) + '">'
            + textField({ dataset: { 'pin-name': row.project.id }, spellcheck: false, maxLength: NAME_MAX, value: state.editing.value, ariaLabel: jt('team.pinBoard.nameLabel', 'Board name'), placeholder: jt('team.pinBoard.namePlaceholder', 'Board name') })
            + (state.editing.error ? '<p class="team-menu__note" role="alert" dir="auto">' + escapeHtml(state.editing.error) + '</p>' : '') + '</div>';
          continue;
        }
        const data = row.kind === 'board' ? ' data-pin-project="' + row.project.id + '" data-pin-board="' + row.board.id + '"' : ' data-pin-project="' + row.project.id + '" data-pin-new="true"';
        html += '<div class="team-row team-row--link" role="option" id="teamPinOption' + n + '" aria-selected="' + (n === state.selected) + '"' + data + '><span class="team-row__name" dir="auto">'
          + escapeHtml(row.kind === 'board' ? row.board.name : jt('team.pinBoard.newBoard', 'New board…')) + '</span></div>';
        n += 1;
      }
      return html;
    }
    const optionsOf = (state) => [...state.el.querySelectorAll('[role="option"]')];

    function draw(state, { focusNew = false } = {}) {
      state.el.innerHTML = listHtml(state);
      const options = optionsOf(state);
      state.selected = Math.max(0, Math.min(state.selected, options.length - 1));
      if (focusNew) {
        const i = options.findIndex((el) => el.dataset.pinNew === 'true' && el.dataset.pinProject === state.focusProject);
        if (i >= 0) state.selected = i;
      }
      options.forEach((el, i) => el.setAttribute('aria-selected', String(i === state.selected)));
      if (state.editing) {
        const field = state.el.querySelector('[data-pin-name]');
        if (field) { field.focus({ preventScroll: true }); if (field.setSelectionRange) field.setSelectionRange(field.value.length, field.value.length); }
        return;
      }
      if (options[state.selected]) state.el.setAttribute('aria-activedescendant', options[state.selected].id); else state.el.removeAttribute('aria-activedescendant');
      state.el.focus({ preventScroll: true });
    }
    function select(state, index) {
      const options = optionsOf(state);
      if (!options.length) return;
      state.selected = (index + options.length) % options.length;
      options.forEach((el, i) => el.setAttribute('aria-selected', String(i === state.selected)));
      state.el.setAttribute('aria-activedescendant', options[state.selected].id);
      const el = options[state.selected];
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
    }

    // Below the anchor, or above when there is no room; the start edge follows the anchor, kept inside the host (as renderer-team-pop.js).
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

    function closeList({ restore = true } = {}) {
      const state = live.list;
      if (!state) return false;
      live.list = null;
      state.off();
      state.el.remove();
      if (restore) {
        const back = state.back ? state.back() : null;
        const target = back && back.isConnected ? back : state.anchor;
        if (target && target.isConnected && typeof target.focus === 'function') target.focus({ preventScroll: true });
      }
      return true;
    }

    async function open({ projects: list, source, excerpt = '', anchor = null, back = null }) {
      const src = cleanSource(source);
      const choices = (list || []).filter((p) => validProject(p) && canWrite(p)).slice(0, PROJECTS_MAX);
      if (!src || !choices.length || live.busy || live.opening || live.disposed || !hostEl()) return false;
      closeList({ restore: false });
      live.opening = true;
      const reads = await Promise.all(choices.map(readBoards));
      live.opening = false;
      if (live.disposed) return false;
      const good = reads.filter((r) => r.boards);
      if (!good.length) { toast(sentenceOf(reads[0].error, errorText)); return false; }
      const el0 = hostEl();
      const doc = el0.ownerDocument;
      const el = doc.createElement('div');
      el.className = 'team-menu team-menu--refs';
      el.setAttribute('role', 'listbox');
      el.setAttribute('aria-label', jt('team.pinBoard.heading', 'Pin to board'));
      el.tabIndex = -1;
      const state = { el, projects: good, source: src, excerpt: cleanExcerpt(excerpt), selected: 0, editing: null, anchor, back, off: null, focusProject: '' };
      el0.appendChild(el);
      draw(state);
      place(el, anchor);
      const onClick = (event) => {
        const target = event.target && event.target.closest ? event.target.closest('[data-pin-board], [data-pin-new]') : null;
        if (!target || !el.contains(target)) return;
        choose(state, target);
      };
      const onKey = (event) => keydown(state, event);
      const away = (event) => { if (live.list === state && event.target && !el.contains(event.target)) closeList(); };
      const onInput = (event) => { if (state.editing && event.target && event.target.matches && event.target.matches('[data-pin-name]')) { state.editing.value = event.target.value; state.editing.error = ''; } };
      el.addEventListener('click', onClick);
      el.addEventListener('keydown', onKey);
      el.addEventListener('input', onInput);
      doc.addEventListener('pointerdown', away, true);
      state.off = () => { el.removeEventListener('click', onClick); el.removeEventListener('keydown', onKey); el.removeEventListener('input', onInput); doc.removeEventListener('pointerdown', away, true); };
      live.list = state;
      return true;
    }

    function choose(state, target) {
      const entry = state.projects.find((p) => p.project.id === target.dataset.pinProject);
      if (!entry) return;
      if (target.dataset.pinBoard) {
        const board = entry.boards.find((b) => b.id === target.dataset.pinBoard);
        if (board) void pin(state, entry.project, board);
        return;
      }
      state.editing = { projectId: entry.project.id, value: '', error: '' };
      draw(state);
    }

    function keydown(state, event) {
      if (event.isComposing) return;
      const field = event.target && event.target.matches && event.target.matches('[data-pin-name]') ? event.target : null;
      if (field) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          state.focusProject = state.editing ? state.editing.projectId : '';
          state.editing = null;
          draw(state, { focusNew: true });
        } else if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          createAndPin(state, field.value);
        }
        return;
      }
      const options = optionsOf(state);
      const at = state.selected;
      if (event.key === 'ArrowDown') select(state, at + 1);
      else if (event.key === 'ArrowUp') select(state, at - 1);
      else if (event.key === 'Home') select(state, 0);
      else if (event.key === 'End') select(state, options.length - 1);
      else if (event.key === 'Enter' && options[at]) choose(state, options[at]);
      else if (event.key === 'Escape' || event.key === 'Tab') closeList();
      else return;
      event.preventDefault();
      event.stopPropagation();
    }

    // ---------------------------------------------------------------- the call

    function createAndPin(state, value) {
      const name = checkName(value);
      const entry = state.editing ? state.projects.find((p) => p.project.id === state.editing.projectId) : null;
      if (!entry) return;
      if (!name) {
        state.editing.value = String(value);
        state.editing.error = jt('board.error.name', 'A board name is 1 to 200 characters on one line.');
        draw(state);
        return;
      }
      void pin(state, entry.project, null, name);
    }

    async function pin(state, project, board, newName = '') {
      if (live.busy || live.disposed) return;
      live.busy = true;
      closeList();
      try {
        let target = board;
        if (!target) {
          const made = await ask('boardCreate', { project_id: project.id, name: newName });
          if (live.disposed) return;
          const row = made && made.ok === true && made.board && typeof made.board === 'object' ? made.board : null;
          if (!row || typeof row.id !== 'string' || !BOARD_ID.test(row.id) || typeof row.name !== 'string') { learn(made); toast(sentenceOf(made, errorText)); return; }
          target = { id: row.id, name: oneLine(row.name) || oneLine(newName) };
        }
        const answer = await ask('boardCardAdd', { project_id: project.id, board_id: target.id, source: state.source, ...(state.excerpt ? { excerpt: state.excerpt } : {}) });
        if (live.disposed) return;
        if (!answer || answer.ok !== true) { learn(answer); toast(sentenceOf(answer, errorText)); return; }
        const cardId = typeof answer.card_id === 'string' && CARD_ID.test(answer.card_id) ? answer.card_id : '';
        toast(jt('team.pinBoard.done', 'Pinned to {board}.', { board: isolate(target.name) }),
          { kind: 'board', teamId, projectId: project.id, boardId: target.id, ...(cardId ? { cardId } : {}) });
      } finally { live.busy = false; }
    }

    return {
      menuItem,
      projectChoices,
      open,
      isOpen: () => Boolean(live.list),
      isBusy: () => live.busy,
      close: () => closeList(),
      dispose() {
        live.disposed = true;
        closeList({ restore: false });
        clearToast();
      },
    };
  }

  return { createPin, cleanSource, checkName, oneLine };
});
