/* Team tab: landing on a message of a Project Chat (row 223 Phase 7, C13; spec 3.5). A conversation link, a search result, a
 * chip, a decision's source and Show in chat all end here: the chat loads earlier pages until the message is held, scrolls it
 * to the middle, focuses it and gives it the jump tint (`data-jumped="true"` for 2.4 s: the channel's own rule in
 * styles/team-chat-shell.css). While it looks further back a line over the message box reads "Looking for that message…" with Stop;
 * a message that is not there says "That message is no longer in this chat." in the same line, which the next landing clears.
 *
 * - `createLanding({ ready(), has(id), loadEarlier(), reveal(id), note(text, { stop }), maxPages })` -> { land(id), stop() }:
 *   the logic over injected ports, no DOM. `ready()` answers (a promise of) whether the chat is open; `loadEarlier()` answers
 *   `{ ok, more }` for one older page; `reveal(id)` answers whether a row was shown. `land` answers 'revealed', 'missing',
 *   'stopped', 'replaced' (a later landing or Stop took over), 'failed' (the chat was not open or a read failed: the chat says
 *   why itself) or 'ignored' (an id of the wrong shape). At most 40 pages are read; a second landing replaces the first.
 * - `createTint({ timers })` -> { show(scroller, row), clear() }: the scroll to the middle, the focus and the tint, one at a time.
 * - `createLine({ doc, host, onStop })` -> { show(text, { stop }), dispose() }: the line (`p[data-landing="line"]`, class
 *   `team-set-note team-landing`, a polite status), first in `host`; Stop is `button[data-landing-action="stop"]`.
 * - `createPage({ root, scroller, host, timers, ready, messages(), turns(), more(), earlier(), moved(), changes(opts) })` ->
 *   { land({ messageId, panel, scope }), stop(), tint, dispose() }: the three over a conversation's own parts. A Jenny message
 *   id lands on its turn's row; `panel: 'changes'` opens the Changes tab (`scope: 'project'` on the project's scope).
 * Ids and text from the host are untrusted: an id is shape-checked, the line's words are escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-link'));
    return;
  }
  root.rendererTeamProjectLanding = factory(root.rendererTeamLink);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (link) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const MAX_PAGES = 40;
  const MESSAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;
  const TINT_MS = link.TINT_MS;
  const realTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };
  let nodeButton;
  function actionButton(options) {
    const global = globalThis.inventory && globalThis.inventory.actionButton;
    if (typeof global === 'function') return global(options);
    if (!nodeButton) { const m = require('../inventory/action-button'); nodeButton = m.actionButton || m; }
    return nodeButton(options);
  }

  // ------------------------------------------------------------ the logic

  function createLanding({ ready, has, loadEarlier, reveal, note, maxPages = MAX_PAGES }) {
    let turn = 0;
    let stopped = 0;
    const say = (text, stop = false) => note(text, { stop });

    async function land(messageId) {
      if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId)) return 'ignored';
      const mine = ++turn;
      const over = () => (stopped === turn ? 'stopped' : 'replaced');
      say('');
      if (typeof ready === 'function') {
        const open = await ready();
        if (mine !== turn) return over();
        if (!open) return 'failed';
      }
      let asked = 0;
      for (;;) {
        if (has(messageId)) {
          say('');
          if (reveal(messageId)) return 'revealed';
          say(jt('team.landing.gone', 'That message is no longer in this chat.'));
          return 'missing';
        }
        if (asked >= maxPages) { say(jt('team.landing.gone', 'That message is no longer in this chat.')); return 'missing'; }
        say(jt('team.landing.looking', 'Looking for that message…'), true);
        asked += 1;
        const read = await loadEarlier();
        if (mine !== turn) return over();
        if (!read || !read.ok) { say(''); return 'failed'; }
        if (!has(messageId) && !read.more) { say(jt('team.landing.gone', 'That message is no longer in this chat.')); return 'missing'; }
      }
    }
    // Ends what is looking and clears the line; the chat stays where it is.
    function stop() { turn += 1; stopped = turn; say(''); }
    return { land, stop };
  }

  // ------------------------------------------------------------ the scroll, focus and tint

  function createTint({ timers = realTimers } = {}) {
    let held = null; // { row, timer }
    function clear() {
      if (!held) return;
      timers.clear(held.timer);
      delete held.row.dataset.jumped;
      held = null;
    }
    // To the middle of the scroller, the row focused (its tab stop) and tinted. A row outside the scroller scrolls into view.
    function show(scroller, row) {
      if (scroller && scroller.contains(row)) {
        const box = scroller.getBoundingClientRect();
        const at = row.getBoundingClientRect();
        scroller.scrollTop += (at.top - box.top) - (box.height - at.height) / 2;
      } else if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'center' });
      if (!row.hasAttribute('tabindex')) row.tabIndex = -1;
      row.focus({ preventScroll: true });
      clear();
      const mine = { row, timer: 0 };
      mine.timer = timers.set(() => { if (held === mine) clear(); }, TINT_MS);
      held = mine;
      row.dataset.jumped = 'true';
    }
    return { show, clear };
  }

  // ------------------------------------------------------------ the line over the box

  function createLine({ doc, host, onStop }) {
    let el = null;
    let shown = '';
    const click = (event) => { if (event.target && event.target.closest && event.target.closest('[data-landing-action="stop"]')) onStop(); };
    function ensure() {
      if (el) return el;
      el = doc.createElement('p');
      el.className = 'team-set-note team-landing';
      el.setAttribute('role', 'status');
      el.setAttribute('data-landing', 'line');
      el.hidden = true;
      host.insertBefore(el, host.firstChild);
      el.addEventListener('click', click);
      return el;
    }
    // The same words again leave the line (and the focus on Stop) alone.
    function show(text, { stop = false } = {}) {
      const key = text ? text + '\u0000' + stop : '';
      if (key === shown) return;
      shown = key;
      if (!text) { if (el) { el.hidden = true; el.textContent = ''; } return; }
      const line = ensure();
      line.innerHTML = '<span class="team-landing__text" dir="auto">' + escapeHtml(text) + '</span>'
        + (stop ? actionButton({ variant: 'ghost', size: 'sm', label: jt('team.landing.stop', 'Stop'), title: jt('team.landing.stopTitle', 'Stop looking for that message'), dataset: { 'landing-action': 'stop' } }) : '');
      line.hidden = false;
    }
    function dispose() { if (el) { el.removeEventListener('click', click); el.remove(); el = null; } shown = ''; }
    return { show, dispose };
  }

  // ------------------------------------------------------------ over a conversation

  function createPage({ root, scroller, host, timers = realTimers, ready, messages, turns, more, earlier, moved = () => {}, changes = null }) {
    const tint = createTint({ timers });
    let core = null;
    const line = createLine({ doc: root.ownerDocument, host, onStop: () => core.stop() });
    // The row that shows a message: its own, or the turn that holds one of Jenny's words.
    function rowOf(id) {
      const rows = Array.from(root.querySelectorAll('[data-conv-region="log"] .team-msg, [data-conv-region="live"] .team-msg'));
      const own = rows.find((el) => el.dataset.messageId === id);
      if (own) return own;
      const turn = (turns() || []).find((t) => t && Array.isArray(t.messages) && t.messages.some((m) => m && m.id === id));
      return turn ? rows.find((el) => el.dataset.turnId === turn.id) || null : null;
    }
    // One older page: `ok` is false when nothing was read or the read failed (no new message and more still to read).
    async function loadEarlier() {
      const before = messages().length;
      if (!more()) return { ok: true, more: false };
      const done = await earlier();
      return { ok: done !== false && (messages().length > before || !more()), more: more() };
    }
    core = createLanding({
      ready, has: (id) => messages().some((m) => m && m.id === id), loadEarlier,
      reveal(id) {
        const row = rowOf(id);
        if (!row) return false;
        tint.show(scroller, row);
        moved();
        return true;
      },
      note: (text, opts) => line.show(text, opts),
    });
    return {
      tint,
      land(what) {
        const asked = what && typeof what === 'object' ? what : {};
        if (asked.panel === 'changes' && typeof changes === 'function') changes(asked.scope === 'project' ? { scope: 'project' } : undefined);
        return asked.messageId ? core.land(asked.messageId) : Promise.resolve('ignored');
      },
      stop: () => core.stop(),
      dispose() { core.stop(); line.dispose(); tint.clear(); },
    };
  }

  return { MAX_PAGES, TINT_MS, MESSAGE_ID, createLanding, createTint, createLine, createPage };
});
