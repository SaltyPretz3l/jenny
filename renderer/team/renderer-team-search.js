/* Chat search: the field in the Team tab's left column and the result list
 * that replaces the Channels and people lists while the field holds text. One
 * instance per frame (one shown team); a team change, a lock and dispose end
 * it, and a `cleared` team resets it.
 *
 * - Searching: `chatSearch` 300 ms after the last key with the trimmed query
 *   (the field takes 200 units), `limit` 20, no `channel_id` (in a direct
 *   conversation, its own: slice 2d). One call out,
 *   also across a clear; a newer query waits and only the latest is sent; an
 *   answer for an older query is dropped (one that the waiting query repeats
 *   serves it); a blank field sends nothing; the same query is not sent again
 *   unless asked (Load more, Try again, the retries below). A match that is
 *   not an object with string ids and a safe-integer seq is dropped.
 * - The list: "Messages" with the count ("+" while there is a next page), one
 *   button per match, newest first (author, day and time, "in a thread", the
 *   channel when it is not the shown one, the excerpt with every occurrence of
 *   the query marked), then "End of results." or Load more (the cursor, no
 *   duplicate rows). At most 200 matches; then it says to narrow the search.
 * - States, one quiet sentence in the list (`aria-live` on it alone): while
 *   asking "Searching…" (earlier results stay, dimmed); no matches; too fast
 *   (results stay, one retry after 3 s, one timer); offline (results stay,
 *   the host-state words, asked once when the team connects again with the
 *   query still there; a not-connected refusal that lands while the team is
 *   connected offers Try again instead); any other refusal with its reason and
 *   Try again. Presence and typing changes do not redraw the list.
 * - "Jump to" (row 221, list spec D4 A): when the tab gives `names()` (the rows of
 *   the left column, `{ name, html }`), the names that hold what is typed are
 *   matched on this PC on every input, at once, and drawn above the message
 *   results with a "Messages" heading below them (renderer-team-search-jump.js).
 *   Nothing about them goes to the host. A row is the list's own button: its
 *   click bubbles to the tab, which opens the page; the search does nothing with it.
 * - Keys: Down from the field to the first row of "Jump to", else of the
 *   results; Up and Down between rows of both groups as one list, Up from the
 *   first back to the field, Enter or a click jumps (the result keeps
 *   `aria-current`; Enter on a "Jump to" row clicks it), Esc in the field or on
 *   a row clears.
 *   Clearing (Esc or X) brings the lists back as they were and the focus to
 *   where it was before the search began, else to the field.
 * - Audit N1 (narrow window, where the search is a screen of its own): "Back to #channel" leads the screen; Esc or X
 *   clears the text and keeps the focus in the field, Esc on an empty field (and Back) shows the channel again, its
 *   scroll position as it was, with the focus on the header's search button. A wide window: Esc on an empty field
 *   puts the focus on that button.
 * - Row 223 Phase 7 (C11, spec 3.3): outside a direct conversation the box asks the host's `search` (limit 20, `kinds` only
 *   for a kind other than All, `before` for Load more): channel messages, Project Chat messages, decisions, the brief and
 *   file names, newest first, files after the dated rows. The kinds control (All | Messages | Chats | Decisions | Files)
 *   shows with results (or a chosen kind) and asks that kind from the first page; "Results" and the count head the rows;
 *   a note under them (and one more when the host ran out of time). A host that answers `unsupported_operation` (or no
 *   results list) is asked no more this session: today's `chatSearch` flow serves, with no kinds control. A direct
 *   conversation always keeps `chatSearch`. Choosing a row hands `onJump` the channel message's match, or the plain
 *   intent of another kind (renderer-team-search-rows.js); the tab's frame routes the intents.
 * Host text is untrusted: names, excerpts, channel names and the query go
 * through `escapeHtml`; errors are said by translated reason only. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-chat-writes'), require('./renderer-team-search-jump'), require('./renderer-team-search-rows'));
    return;
  }
  root.rendererTeamSearch = factory(root.rendererTeamChatWrites, root.rendererTeamSearchJump, root.rendererTeamSearchRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (chatWrites, jump, searchRows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const WAIT_MS = 300;
  const RETRY_MS = 3000;
  const PAGE = 20;
  const MAX_QUERY = 200;
  const MAX_MATCHES = 200;
  const CLEAR = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  const QUIET = new Set(['presence', 'typing']); // changes that leave the list as it is

  function inv() { return globalThis.inventory || {}; }
  // The text field is its own global (index.html loads it at start): the inventory barrel does not carry it.
  function textField(options) { return globalThis.inventoryTextField(options); }

  // The query as a case-insensitive pattern, built once per answer.
  const patternOf = (query) => new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');

  // The excerpt escaped, every match of `pattern` in a <mark> (matched on the raw text, so an escaped entity is never split).
  function markQuery(text, pattern) {
    const raw = String(text || '');
    let html = '';
    let last = 0;
    for (const m of raw.matchAll(pattern)) {
      html += escapeHtml(raw.slice(last, m.index)) + '<mark>' + escapeHtml(m[0]) + '</mark>';
      last = m.index + m[0].length;
    }
    return html + escapeHtml(raw.slice(last));
  }

  // `root`: the search region; `lists`: the slot it replaces; `panel`: the column that scrolls. `ctx()` is the
  // frame's context; `call` the frame's bridge call (adds the team id); `hostWords()` the tab's words for the
  // connection; `onJump(target)` jumps (a channel message's match, or the plain intent of another kind); `onState()` when
  // the field starts or stops holding a search; `names()` (optional) the left column's rows as `{ name, html }` for
  // "Jump to"; `teamId` the team the intents name.
  function createSearch({ root, lists, panel, ctx, call, hostWords, onJump, onState, names, teamId }) {
    const doc = root.ownerDocument;
    const placeholder = jt('team.search.placeholderAll', 'Search names and messages');
    root.innerHTML = inv().actionButton({ size: 'sm', className: 'team-search__back', dataset: { 'team-search': 'back' }, label: '…' })
      + textField({ className: 'search-shell rail-search-field team-search', placeholder, ariaLabel: placeholder, spellcheck: false })
      + '<div class="team-results" role="region" aria-label="' + escapeHtml(jt('team.search.results', 'Search results')) + '">'
      + '<div class="team-results__goto"></div><div class="team-results__rows"></div><p class="team-results__note" aria-live="polite"></p><div class="team-results__foot"></div></div>';
    const input = root.querySelector('.inv-text-field-control');
    input.setAttribute('autocomplete', 'off');
    input.maxLength = MAX_QUERY;
    const label = root.querySelector('.team-search');
    label.insertAdjacentHTML('beforeend', inv().actionButton({ plain: true, className: 'team-icon-btn team-search__clear', title: jt('team.search.clear', 'Clear the search (Esc)'),
      ariaLabel: jt('team.search.clearLabel', 'Clear the search'), dataset: { 'team-search': 'clear' }, trustedHtml: CLEAR }));
    const clearButton = root.querySelector('.team-search__clear');
    const backButton = root.querySelector('.team-search__back');
    const region = root.querySelector('.team-results');
    const rowsBox = root.querySelector('.team-results__rows');
    const gotoBox = root.querySelector('.team-results__goto');
    const noteBox = root.querySelector('.team-results__note');
    const foot = root.querySelector('.team-results__foot');
    clearButton.hidden = true;
    region.hidden = true;

    let gen = 0; // bumped by a clear, a reset and dispose: an answer from before is not drawn
    let wanted = ''; // the latest query asked for
    let flight = null; // { gen, query, cursor, kind }: the call out now; a clear does not forget it (the host allows one)
    let queued = null; // the one waiting for it
    let found = null; // { query, pattern, matches (items of renderer-team-search-rows.js), next, capped, direct, unified, partial, kind }
    let filter = 'all'; // the kinds control: all | messages | chats | decisions | files
    let unified = true; // the host answers `search`; false for the rest of this team's session once it says it cannot
    let status = 'idle'; // idle | searching | rate | offline | error
    let error = null;
    let lastFailed = null; // { cursor }: what Try again asks with `wanted`
    let current = ''; // the message id of the result jumped to last
    let before = null; // the element focused before the search began
    let panelTop = 0;
    let wait = null;
    let retry = null;
    let wasOnline = Boolean(ctx().online);
    let wasDirect = Boolean(ctx().direct);
    let disposed = false;
    let seen = null; // { log, channelId, top }: the shown channel's log, as last scrolled while it was on screen (N1)
    let drawnRows = '';
    let drawnGoto = '';

    const active = () => !region.hidden;
    const resultRows = () => [...rowsBox.querySelectorAll('.team-result')];
    const gotoRows = () => [...gotoBox.querySelectorAll('button:not(:disabled)')]; // a greyed row is read, never a stop for the arrows

    function stopTimers() { clearTimeout(wait); clearTimeout(retry); wait = null; retry = null; }

    const rowHtml = (item, c) => searchRows.rowHtml(item, { c, mark: (text) => markQuery(text, found.pattern) });

    function noteHtml() {
      const strong = (head, rest) => '<b>' + escapeHtml(head) + '</b>' + (rest ? ' ' + escapeHtml(rest) : '');
      if (status === 'searching') return escapeHtml(jt('team.search.searching', 'Searching…'));
      if (status === 'rate') return escapeHtml(jt('team.search.tooFast', 'Searching too fast. It goes on by itself in a moment.'));
      if (status === 'offline') return strong(jt('team.search.offline', 'Search needs the host.'), hostWords());
      if (status === 'error') return escapeHtml(chatWrites.failText({ error }));
      if (!found) return '';
      if (found.unified) { // what was searched or found in one sentence, one more when the host ran out of time
        const head = !found.matches.length ? strong(jt('team.search.noneAll', 'Nothing in channels, Project Chats, decisions or file names matches "{query}".', { query: found.query }))
          : escapeHtml(found.capped ? jt('team.search.capped', 'The first 200 matches are shown. Narrow the search to find the rest.')
            : jt('team.search.footer', 'Newest first. Searched the projects and channels you can read.'));
        return head + (found.partial ? ' ' + escapeHtml(jt('team.search.partial', 'Showing what was found so far. Narrow the search to see more.')) : '');
      }
      if (!found.matches.length) {
        if (found.direct) return strong(jt('team.search.noneDirect', 'No messages match "{query}" in this conversation.', { query: found.query }), jt('team.search.noneHelpDirect', 'Deleted messages are left out.'));
        return strong(jt('team.search.none', 'No messages match "{query}".', { query: found.query }),
          jt('team.search.noneHelp', 'Search looks at the text of messages in the channels you can read. Deleted messages are left out.'));
      }
      if (found.capped) return escapeHtml(jt('team.search.capped', 'The first 200 matches are shown. Narrow the search to find the rest.'));
      return found.next ? '' : escapeHtml(jt('team.search.end', 'End of results.'));
    }

    function footHtml() {
      if (status === 'error') return inv().actionButton({ label: jt('team.chat.tryAgain', 'Try again'), size: 'sm', className: 'team-results__more', dataset: { 'team-search': 'retry' } });
      if (status === 'idle' && found && found.next && !found.capped) {
        return inv().actionButton({ label: jt('team.search.more', 'Load more'), size: 'sm', className: 'team-results__more', dataset: { 'team-search': 'more' } });
      }
      return '';
    }

    // The names that hold what is typed, as the group's markup ('' for none). Matched here, on every draw; the list
    // is asked for its names only while there is text.
    function gotoHtml() {
      if (typeof names !== 'function' || !input.value.trim()) return '';
      try { return jump.groupHtml(jump.match(input.value, names())); } catch { return ''; }
    }
    // Brings "Jump to" to what is typed, keeping the focused row; answers its markup.
    function drawGoto() {
      const group = gotoHtml();
      if (group === drawnGoto) return group;
      const at = gotoRows().indexOf(doc.activeElement);
      gotoBox.innerHTML = group;
      drawnGoto = group;
      const again = at >= 0 && gotoRows();
      if (again && again.length) again[Math.min(at, again.length - 1)].focus();
      return group;
    }

    // Brings the list to the state; the rows are rewritten only when they changed, keeping the focused result.
    function draw() {
      if (disposed) return;
      const c = ctx();
      const list = found ? found.matches : [];
      const group = drawGoto();
      const scope = found && found.direct ? ' <span class="team-results__scope">' + escapeHtml(jt('team.search.scope', 'In this conversation')) + '</span>' : '';
      const total = found ? escapeHtml(String(list.length) + (found.next && !found.capped ? '+' : '')) : '';
      // With the group above, "Messages" heads the host's part even before it answers.
      let count = found ? '<h3 class="team-panel__label"><span>' + escapeHtml(jt('team.search.heading', 'Messages')) + scope + '</span><span>' + total + '</span></h3>' : (group ? jump.messagesHeadHtml() : '');
      if (found && found.unified) { // spec 3.3: the kinds control while there are results (or a kind is chosen, so another can be), then "Results" and the count
        count = (list.length || filter !== 'all' ? searchRows.kindsHtml(filter) : '')
          + (list.length ? '<h3 class="team-panel__label"><span>' + escapeHtml(jt('team.search.resultsHead', 'Results')) + '</span><span>' + total + '</span></h3>' : '');
      }
      const html = count + list.map((item) => rowHtml(item, c)).join('');
      if (html !== drawnRows) {
        const at = doc.activeElement && rowsBox.contains(doc.activeElement) ? doc.activeElement : null;
        const focusedKey = at && at.dataset.resultKey;
        const focusedKind = at && !focusedKey && at.closest('.team-results__kinds') ? at.dataset.value : '';
        rowsBox.innerHTML = html;
        drawnRows = html;
        const again = focusedKey ? resultRows().find((el) => el.dataset.resultKey === focusedKey)
          : focusedKind && [...rowsBox.querySelectorAll('.team-results__kinds [data-value]')].find((el) => el.dataset.value === focusedKind);
        if (again) again.focus();
      }
      const all = resultRows();
      const tabStop = all.find((el) => el.dataset.resultKey === current) || all[0];
      for (const row of all) {
        if (row.dataset.resultKey === current) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
        row.tabIndex = row === tabStop ? 0 : -1; // one tab stop
      }
      const note = noteHtml();
      if (noteBox.innerHTML !== note) noteBox.innerHTML = note;
      const more = footHtml();
      if (foot.innerHTML !== more) foot.innerHTML = more;
      if (status === 'searching' && found) region.dataset.busy = 'true'; else delete region.dataset.busy;
    }

    // ---- N1: back to the channel
    const shell = () => root.closest('.team-shell');
    const logOf = (box) => box && box.querySelector('.team-main [data-team-region="timeline"] .team-scroll');
    // The channel Back names: the shown one when it is a channel or conversation of this team's list, else none.
    function backTarget() {
      const c = ctx();
      return c && c.channelId && (c.direct || (typeof c.listed === 'function' && c.listed(c.channelId))) ? { id: c.channelId, title: c.channelTitle } : null;
    }
    function drawBack() {
      const target = backTarget();
      backButton.hidden = !target;
      const label = target ? jt('team.search.backTo', 'Back to {channel}', { channel: target.title }) : '';
      if (backButton.textContent !== label) backButton.textContent = label;
    }
    // The search is a screen of its own: the window is narrow (Back is on screen, so is the list screen).
    function narrow() {
      const box = shell();
      return Boolean(box && box.dataset.screen === 'list' && !backButton.hidden && typeof backButton.checkVisibility === 'function' && backButton.checkVisibility());
    }
    function onScrolled(event) {
      const log = event.target;
      if (disposed || !log || !log.classList || !log.classList.contains('team-scroll')) return;
      // A channel's log is built with its frame (renderer-team-tab-frame.js), so its channel is read once per log, not per scroll.
      if (seen && seen.log === log) { seen.top = log.scrollTop; return; }
      if (log.clientHeight > 0 && log.closest('.team-main')) seen = { log, channelId: ctx().channelId, top: log.scrollTop };
    }
    function triggerButton() { return root.ownerDocument.querySelector('.team-shell [data-team-region="head"] [data-team-tab-action="search"]'); }
    // Ends the search and shows the channel again (`screen`: from the list screen), with its scroll and the focus on the search button.
    function goBack(screen) {
      const target = backTarget();
      const trigger = triggerButton();
      if (!screen && !trigger) return false;
      before = null;
      input.value = '';
      drop();
      if (screen && target) {
        const go = inv().actionButton.createElement(doc, { plain: true }); // the tab's own control for a channel: it shows the channel screen
        go.hidden = true;
        go.dataset.teamChannel = target.id;
        root.appendChild(go);
        go.click();
        go.remove();
        const log = logOf(shell());
        if (seen && seen.channelId === target.id && log && log.clientHeight > 0 && log.scrollTop !== seen.top) log.scrollTop = seen.top;
      }
      const again = triggerButton();
      if (again && !again.disabled) again.focus();
      return true;
    }

    // Shows or hides the list in place of the lists, keeping the column's scroll for when they come back.
    function setActive(on) {
      if (on === active()) return;
      if (on) panelTop = panel.scrollTop;
      region.hidden = !on;
      lists.hidden = on;
      clearButton.hidden = !on;
      if (!on) panel.scrollTop = panelTop;
      onState();
    }

    // Asks `query` (with `cursor`, a next page). `force`: also the query already asked.
    function ask(query, { cursor = null, force = false } = {}) {
      if (disposed) return;
      if (!force && !cursor && query === wanted && (flight || found || status !== 'idle')) return;
      wanted = query;
      clearTimeout(retry);
      retry = null;
      if (!cursor) error = null;
      if (!ctx().online) { status = 'offline'; draw(); return; }
      status = 'searching';
      if (flight) { queued = { query, cursor, kind: filter }; draw(); return; }
      send(query, cursor, filter);
      draw();
    }

    // The items held and the ones just answered, no row twice; the files (no date) after the dated rows.
    function merged(held, fresh) {
      const seen = new Set(held.map((m) => m.key));
      const all = held.concat(fresh.filter((m) => m && !seen.has(m.key) && seen.add(m.key)));
      return all.filter((m) => m.kind !== 'file').concat(all.filter((m) => m.kind === 'file'));
    }

    // Outside a direct conversation the host's `search` (kinds, paging by `before`); a host that cannot answer it, or a
    // direct conversation, gets today's `chatSearch` (the cursor of the one is no cursor of the other).
    async function send(query, cursor, kind) {
      const mine = { gen, query, cursor, kind };
      flight = mine;
      const direct = Boolean(ctx().direct);
      let answer = null;
      let page = cursor;
      let asked = !direct && unified;
      if (asked) {
        answer = await call('search', { query, limit: PAGE, ...(kind === 'all' ? {} : { kinds: [kind] }), ...(cursor ? { before: cursor } : {}) });
        if (disposed) return;
        if (answer && ((answer.ok && !Array.isArray(answer.results)) || (!answer.ok && answer.error && answer.error.reason === 'unsupported_operation'))) { unified = false; asked = false; page = null; }
      }
      if (!asked) {
        kind = 'all';
        filter = 'all';
        answer = await call('chatSearch', { query, limit: PAGE, ...(direct ? { channel_id: ctx().channelId } : {}), ...(page ? { cursor: page } : {}) });
      }
      if (disposed) return;
      flight = null;
      const latest = mine.gen === gen;
      const next = queued;
      queued = null;
      // The ask that waited goes now, unless it repeats this one: then this answer serves it.
      if (next && !(latest && next.query === query && next.cursor === cursor && next.kind === mine.kind)) { send(next.query, next.cursor, next.kind); return; }
      if (!latest || query !== wanted || kind !== filter) return;
      const list = answer && answer.ok ? (asked ? answer.results : answer.matches) : null;
      if (Array.isArray(list)) {
        const held = page && found && found.query === query && found.kind === kind ? found.matches : [];
        const matches = merged(held, list.map(asked ? searchRows.fromResult : searchRows.fromMatch));
        const after = asked ? (answer.more && answer.next_before) || null : answer.next_cursor || null;
        const capped = matches.length >= MAX_MATCHES && (matches.length > MAX_MATCHES || Boolean(after));
        found = { query, pattern: patternOf(query), matches: matches.slice(0, MAX_MATCHES), next: after, capped, direct, unified: asked, kind,
          partial: asked && (Boolean(answer.partial) || Boolean(held.length && found.partial)) };
        status = 'idle';
      } else {
        const reason = answer && answer.error ? answer.error.reason : '';
        if (reason === 'team_chat_rate_limit') {
          status = 'rate';
          retry = setTimeout(() => { retry = null; ask(query, { cursor, force: true }); }, RETRY_MS);
        } else if (reason === 'team_not_connected' && !ctx().online) status = 'offline';
        else { status = 'error'; error = (answer && answer.error) || null; } // connected again already: Try again
        lastFailed = { cursor };
      }
      draw();
    }

    function onInput() {
      clearTimeout(wait);
      wait = null;
      const query = input.value.trim();
      if (!query) { drop(); return; }
      setActive(true);
      if (found) drawGoto(); else draw(); // the names that match show at once; results already held are not built again
      wait = setTimeout(() => { wait = null; ask(query); }, WAIT_MS);
    }

    // Forgets the search: the query asked, the results, the timers and the query waiting. A call still out stays
    // out (its answer is not drawn): the next query waits for it.
    function drop() {
      gen += 1;
      stopTimers();
      queued = null;
      found = null;
      wanted = '';
      filter = 'all';
      status = 'idle';
      error = null;
      current = '';
      drawnRows = '';
      rowsBox.innerHTML = '';
      drawnGoto = '';
      gotoBox.innerHTML = '';
      draw();
      setActive(false);
    }

    function clear() {
      const back = before;
      const stay = narrow(); // the search is the screen: the field keeps the focus, a second Esc leaves
      before = null;
      input.value = '';
      drop();
      if (!stay && back && back.isConnected && !root.contains(back) && typeof back.focus === 'function') back.focus(); else input.focus();
    }

    // A channel message jumps as it always did (its match); the others hand the tab a plain intent (renderer-team-search-rows.js).
    function choose(row) {
      const item = found && found.matches.find((m) => m.key === row.dataset.resultKey);
      if (!item) return;
      current = item.key;
      draw();
      onJump(searchRows.intentOf(item, teamId || ctx().teamId) || item.data);
    }

    // The kinds control: a kind asks the host for that kind alone, from the first page.
    function onKinds(event) {
      const value = event.detail && event.detail.value;
      if (!searchRows.KINDS.includes(value) || value === filter || !wanted) return;
      filter = value;
      ask(wanted, { force: true });
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-team-search], .team-result') : null;
      if (!target || !root.contains(target)) return;
      if (target.classList.contains('team-result')) { choose(target); return; }
      const action = target.dataset.teamSearch;
      if (action === 'clear') clear();
      else if (action === 'back') goBack(true);
      else if (action === 'more' && found && found.next) ask(found.query, { cursor: found.next, force: true });
      else if (action === 'retry' && lastFailed && wanted) ask(wanted, { cursor: lastFailed.cursor, force: true });
    }

    function onKeydown(event) {
      const list = [...gotoRows(), ...resultRows()]; // "Jump to" first, then the messages: one list
      const row = list.includes(event.target) ? event.target : null;
      const result = row && row.classList.contains('team-result') ? row : null;
      if (event.target !== input && !row) return;
      if (event.key === 'Escape') {
        if (!chatWrites.isCloseKey(event)) return;
        if (!row && !input.value) { if (goBack(narrow())) event.preventDefault(); return; }
        event.preventDefault();
        clear();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'ArrowDown') {
        const next = row ? list[list.indexOf(row) + 1] : list[0];
        if (next) { event.preventDefault(); next.focus(); }
      } else if (event.key === 'ArrowUp' && row) {
        event.preventDefault();
        (list[list.indexOf(row) - 1] || input).focus();
      } else if (row && chatWrites.isPlainEnter(event)) {
        event.preventDefault();
        if (result) choose(result); else row.click(); // a "Jump to" row is the tab's own button: its click bubbles to the tab
      }
    }

    // The element focused before the search began, when the field is entered from elsewhere.
    function onFocus(event) {
      const from = event.relatedTarget;
      if (!active() && from && from !== doc.body && !root.contains(from)) before = from;
    }

    input.addEventListener('input', onInput);
    input.addEventListener('focus', onFocus);
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('inv-segmented-change', onKinds);
    const box = shell();
    if (box) box.addEventListener('scroll', onScrolled, { capture: true, passive: true });
    drawBack();

    return {
      active,
      // Ctrl+F and the header button: the field focused with its text selected; `from` had the focus.
      focus(from) {
        if (disposed) return;
        drawBack();
        if (!active() && from && from !== doc.body && !root.contains(from)) before = from;
        input.focus();
        input.select();
      },
      focusTarget: () => input,
      // A match held in the results, as a message reads (for a chip's words).
      messageOf(id) {
        const item = found && found.matches.find((m) => m.kind === 'message' && m.data.message_id === id);
        return item ? { id, author: item.data.author, created_at: item.data.created_at, text: item.data.excerpt, deleted: null } : null;
      },
      // A chat change for this frame's team: `cleared` resets; connected again asks an offline search once.
      update(change) {
        if (disposed) return;
        drawBack();
        if (change && change.type === 'cleared') { input.value = ''; before = null; drop(); return; }
        const direct = Boolean(ctx().direct);
        if (direct !== wasDirect) { // the scope changed: the results are cleared and the query is asked again
          wasDirect = direct;
          if (active() && wanted) { gen += 1; found = null; current = ''; error = null; drawnRows = ''; rowsBox.innerHTML = ''; ask(wanted, { force: true }); return; }
          found = null; // hidden results from the other scope are not shown again
        }
        const online = Boolean(ctx().online);
        const back = online && !wasOnline;
        wasOnline = online;
        if (back && status === 'offline' && wanted && input.value.trim() === wanted) { ask(wanted, { force: true }); return; }
        if (active() && !(change && QUIET.has(change.type))) draw();
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        gen += 1;
        stopTimers();
        input.removeEventListener('input', onInput);
        input.removeEventListener('focus', onFocus);
        root.removeEventListener('click', onClick);
        root.removeEventListener('keydown', onKeydown);
        root.removeEventListener('inv-segmented-change', onKinds);
        if (box) box.removeEventListener('scroll', onScrolled, true);
      },
    };
  }

  return { createSearch };
});
