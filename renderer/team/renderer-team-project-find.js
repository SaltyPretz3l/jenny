/* Team tab: Find in a shared project conversation (row 175, item 8, owner decision D15; mockup team-find-bar, variant A).
 * The bar is the local chat's own (renderer/inventory/search-bar.js, `.chat-search-bar*`) and the matches are painted with
 * the same CSS Custom Highlight names (`chat-search-match`, `chat-search-current`): no message text is rewritten.
 *
 * Closed: a magnifier ends the conversation head. Open: the field takes the title's place in the head (`data-find-open`).
 * The count covers the channel rows and Jenny's work together, in reading order (a turn's reasoning and tool output come
 * before her answer): one number, '3 of 17'. Stepping onto a match inside her work opens the transcript popover on that turn
 * with only that row open (`openTurn`, which never moves the focus); the popover's copy of the prompt and answer is painted
 * but not counted again. Closing find keeps the query and leaves an open popover open. History not loaded yet: '+' on the
 * count and a quiet line under the head with one Load earlier button (one page, never automatic).
 *
 * Matching is case-insensitive unless Aa is on, Unicode-aware (whole word means no letter, digit or underscore beside it),
 * over rendered text only: a channel row's body, a reasoning row as its Markdown renders, a tool row's output. Limit: text
 * Jenny said between tool calls (not her last words) and a running turn's unsaved words are not searched. A work row is
 * counted from its saved text until Find steps onto it, then held to what it draws (`trueUp`).
 *
 * `createFind({ root, scroller, turns(), markdown(text), toLocal(messages), more(), earlier(), redrawHead(), openTurn(id, ref) })`
 * -> { head(), attach(region, hadFocus), focused(), open(), close(), refresh(), isOpen(), dispose() }. The controller owns
 * no conversation state; it draws the head's find parts through `head()` and puts the bar into the slot after each head write. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'));
    return;
  }
  root.rendererTeamProjectFind = factory(root.rendererTeamCommon);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { load } = common;
  const escapeHtml = (load('stringUtils', '../../shared/string-utils') || {}).escapeHtml || ((v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const searchBarApi = () => load('inventorySearchBar', '../inventory/search-bar');
  const highlightApi = () => load('rendererChatSearchHighlight', '../chat/renderer-chat-search-highlight');
  const toolDetailApi = () => load('rendererToolDetailBody', '../chat/renderer-tool-detail-body');
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);

  const NAME_ALL = 'chat-search-match';
  const NAME_CURRENT = 'chat-search-current';
  const SEED_MAX = 200;
  const MAX_MATCHES = 5000; // the list and the painted ranges stop here; the count says "5000+"
  const WORD = '[\\p{L}\\p{N}_]';
  const FIND_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>';
  const ROWS = '[data-conv-region="log"] .team-msg, [data-conv-region="live"] .team-msg';
  const THREAD_ROWS = '[data-col-pane="thread"]:not([hidden]) .team-msg';
  const BODIES = '[data-conv-region="log"] .team-msg .team-msg__text, [data-conv-region="live"] .team-msg .team-msg__text, [data-col-pane="thread"]:not([hidden]) .team-msg .team-msg__text';

  // The query as one global pattern, or null when there is nothing to look for.
  function patternOf(query, { caseSensitive, wholeWord }) {
    const text = String(query || '').trim();
    if (!text) return null;
    let source = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (wholeWord) source = '(?<!' + WORD + ')' + source + '(?!' + WORD + ')';
    try { return new RegExp(source, caseSensitive ? 'gu' : 'giu'); } catch (_error) { return null; }
  }
  const countIn = (text, re) => { let n = 0; for (const m of String(text).matchAll(re)) if (m[0]) n += 1; return n; };
  // The matches in `text` that can be painted: first and last character each on a text segment. Counting and painting both
  // read this list, so "3 of 5" and the ranges drawn cannot disagree. Each item is { index, length, from, to } (the segments).
  function matchesIn(text, segments, re, limit = Infinity) {
    const out = [];
    let i = 0; // segments and matches both run in text order, so the lookup only moves forward
    const at = (offset) => { while (i < segments.length && segments[i].end <= offset) i += 1; return i < segments.length && offset >= segments[i].start ? segments[i] : null; };
    for (const m of String(text).matchAll(re)) {
      if (out.length >= limit) break;
      const from = m[0] ? at(m.index) : null;
      const to = from ? at(m.index + m[0].length - 1) : null;
      if (to) out.push({ index: m.index, length: m[0].length, from, to });
    }
    return out;
  }

  function createFind(o) {
    const { root } = o;
    const popId = (typeof o.idPrefix === 'string' ? o.idPrefix : '') + 'teamTurnPop';
    const doc = root.ownerDocument;
    const st = { open: false, query: '', curKey: '', cur: 0, tried: false, region: null };
    const works = new WeakMap(); // a turn's saved messages -> its work rows
    const drawn = new Map(); // a work row's key -> { n, len }: the matches its drawn text holds, for this query (trueUp)
    let bar = null;
    let slotted = null;
    let list = [];
    let disposed = false;
    let refreshTimer = null;
    const REFRESH_MS = 250;

    const hl = () => highlightApi();
    const registry = () => { const win = doc.defaultView; return win && win.CSS && win.CSS.highlights && typeof win.Highlight === 'function' ? win : null; };
    const barRoot = () => (slotted && slotted.firstElementChild) || null;
    const inputEl = () => (barRoot() ? barRoot().querySelector('.chat-search-bar-input') : null);
    const popBody = () => root.querySelector('[data-conv-region="pop"] .team-turn-pop__scroll');
    const textOf = (el) => (hl() ? hl().collectSearchableText(el) : { text: '', segments: [] });
    const patternNow = () => (bar ? patternOf(bar.getQuery(), { caseSensitive: bar.getCaseSensitive(), wholeWord: bar.getWholeWord() }) : null);

    // ------------------------------------------------------------ matching

    // The first `limit` matches that can be painted in the visible text of an element, or of several read in order.
    const paintable = (el, re, limit) => { const { text, segments } = textOf(el); return matchesIn(text, segments, re, limit); };
    // Their ranges, in order.
    function rangesIn(el, re, limit = Infinity) {
      return paintable(el, re, limit).map(({ index, length, from, to }) => {
        const range = doc.createRange();
        range.setStart(from.node, index - from.start);
        range.setEnd(to.node, index + length - to.start);
        return range;
      });
    }

    // A turn's work rows with the text each draws: a reasoning row as its Markdown renders, a tool row's output.
    function workOf(turn) {
      if (!turn.messages) return [];
      let rows = works.get(turn.messages);
      if (rows) return rows;
      const local = o.toLocal(turn.messages);
      const outputs = new Map(local.filter((m) => m.tool_result && m.tool_result.call_id).map((m) => [m.tool_result.call_id, String(m.tool_result.output_text || '')]));
      rows = [];
      for (const m of local) {
        const entries = m.reasoning && Array.isArray(m.reasoning.entries) ? m.reasoning.entries : [];
        if (entries.length) {
          const template = doc.createElement('template');
          template.innerHTML = o.markdown(entries.map((e) => e.text).join('\n\n'));
          rows.push({ kind: 'reason', id: m.id, ...textOf(template.content) });
        }
        if (m.tool_call && m.tool_call.call_id) rows.push({ kind: 'tool', id: m.tool_call.call_id, text: outputs.get(m.tool_call.call_id) || '' });
      }
      works.set(turn.messages, rows);
      return rows;
    }

    // The matches a work row holds: what its drawn text held when it was last opened for this query (trueUp), else what its
    // saved text holds (a reasoning row by the segments its Markdown renders, a tool row by its output).
    function workCount(w, key, re) {
      const fix = drawn.get(key);
      if (fix && fix.len === w.text.length) return fix.n;
      return w.segments ? matchesIn(w.text, w.segments, re, MAX_MATCHES).length : countIn(w.text, re);
    }

    // Every match in reading order: a turn's work, then her answer; a member's message. `key` names the row and `k` the match in it.
    // A message body is counted by what rangesIn can paint. A shut work row draws nothing to count, so it is counted from its
    // text (workCount); the current match is then looked up only where the popover draws that text (workTexts).
    function scan(re) {
      const found = [];
      st.over = false;
      if (!re || !hl()) return found;
      const add = (item) => { if (found.length >= MAX_MATCHES) { st.over = true; return false; } found.push(item); return true; };
      const turns = new Map(o.turns().map((t) => [t.id, t]));
      for (const row of root.querySelectorAll(ROWS)) {
        const turn = row.dataset.turnId ? turns.get(row.dataset.turnId) : null;
        const key = row.dataset.turnId ? 't:' + row.dataset.turnId : 'm:' + row.dataset.messageId;
        if (turn) {
          for (const w of workOf(turn)) {
            const workKey = key + ':' + w.kind + ':' + w.id;
            for (let k = 0, n = workCount(w, workKey, re); k < n; k += 1) if (!add({ key: workKey, k, work: { kind: w.kind, id: w.id, len: w.text.length }, turn: turn.id })) return found;
          }
        }
        const body = row.querySelector('.team-msg__text');
        const seen = body ? textOf(body) : null;
        if (seen) for (let k = 0, n = matchesIn(seen.text, seen.segments, re).length; k < n; k += 1) if (!add({ key, k, row })) return found;
      }
      // Row 259 RC-06: include open Project Side-Thread replies in Project Find.
      let tIdx = 0;
      for (const row of root.querySelectorAll(THREAD_ROWS)) {
        const key = 'th:' + (row.dataset.messageId || 'r' + (tIdx += 1));
        const body = row.querySelector('.team-msg__text');
        const seen = body ? textOf(body) : null;
        if (seen) for (let k = 0, n = matchesIn(seen.text, seen.segments, re).length; k < n; k += 1) if (!add({ key, k, row })) return found;
      }
      return found;
    }
    const keyOf = (m) => (m ? m.key + '#' + m.k : '');

    // The open popover's row of a turn's work, or null while it is not drawn.
    function workRow(m) {
      const body = popBody();
      const pop = root.querySelector('[id="' + popId + '"]');
      if (!body || !pop || pop.dataset.turnId !== m.turn) return null;
      const attr = m.work.kind === 'tool' ? 'data-tool-call-id' : 'data-message-id';
      const hit = Array.from(body.querySelectorAll(m.work.kind === 'tool' ? '[data-tool-call-id]' : '[data-reasoning-toggle]')).find((n) => n.getAttribute(attr) === m.work.id);
      return hit ? hit.closest('[data-row-id]') || hit.closest('.reasoning-row-block') || hit : null;
    }
    // Where that row draws the text the count reads: the reasoning's body, the tool's output. The row also shows a
    // one-line summary, and a tool row its input, which are not counted and so must not take the current match.
    const WORK_TEXT = { reason: '.reasoning-row-panel-body', tool: '.tool-call-output' };
    function workTexts(m) {
      const row = workRow(m);
      return row ? Array.from(row.querySelectorAll(WORK_TEXT[m.work.kind])) : [];
    }

    // A tool output longer than the row shows (ten lines, 10,000 characters) is opened in full, so a match in the part
    // it held back can be drawn. The row's own Show more control does it; the popover's next draw shuts it again.
    function showInFull(m) {
      const toggle = (toolDetailApi() || 0).toggleDetailClamp;
      if (toggle) for (const el of workTexts(m)) if (el.getAttribute('data-detail-clamped') === 'true') toggle(el.closest('[data-tool-detail-section]')?.querySelector('[data-tool-detail-toggle]'));
    }

    // The open row of the current match, held to what it draws. Its text is opened in full first; when the drawn text
    // still holds another number of matches than was counted (a result drawn as a change, JSON laid out over lines, an
    // output past the copy limit), that number is kept for this query and the list is read again. The place stays on the
    // same match when it is still there, else moves on in the direction of travel. True when the list changed.
    function trueUp(re, dir) {
      const m = list[st.cur];
      if (!m || !m.work || !re || !workRow(m)) return false;
      const held = drawn.get(m.key);
      // Held already: only a match the short view leaves out needs the output in full again (a long output is slow to draw).
      if (held && held.len === m.work.len) { if (paintable(workTexts(m), re, m.k + 1).length <= m.k) showInFull(m); return false; }
      showInFull(m);
      const n = paintable(workTexts(m), re, MAX_MATCHES).length;
      drawn.set(m.key, { n, len: m.work.len });
      const was = list.filter((x) => x.key === m.key).length;
      if (n === was) return false;
      const first = st.cur - m.k;
      list = scan(re);
      // Going back, a row is entered at its last match, wherever that now is.
      if (dir < 0 && m.k >= Math.min(was, n) - 1) st.cur = first + n - 1;
      else if (m.k >= n) st.cur = first + n;
      // Back past the first match while earlier messages are not shown: they are offered, as a step back from it does.
      if (st.cur < 0 && older()) { st.cur = 0; st.tried = true; }
      st.cur = list.length ? (st.cur + list.length) % list.length : 0;
      st.curKey = keyOf(list[st.cur]);
      return true;
    }

    // ------------------------------------------------------------ painting

    function clearPaint() {
      const win = registry();
      if (win) { win.CSS.highlights.delete(NAME_ALL); win.CSS.highlights.delete(NAME_CURRENT); }
    }
    function paint(re, scrollTo) {
      const win = registry();
      const now = list[st.cur] || null;
      if (!win || !re) { clearPaint(); return; }
      const all = [];
      for (const el of root.querySelectorAll(BODIES)) if (all.length < MAX_MATCHES) all.push(...rangesIn(el, re, MAX_MATCHES - all.length));
      if (popBody() && all.length < MAX_MATCHES) all.push(...rangesIn(popBody(), re, MAX_MATCHES - all.length));
      // The current match, where it lives now: a channel row's body, or the drawn text of that work.
      const current = now ? rangesIn(now.work ? workTexts(now) : now.row.querySelector('.team-msg__text') || [], re, now.k + 1)[now.k] : null;
      const mark = new win.Highlight(...all);
      const here = new win.Highlight(...(current ? [current] : []));
      here.priority = 1;
      win.CSS.highlights.set(NAME_ALL, mark);
      win.CSS.highlights.set(NAME_CURRENT, here);
      const target = current && current.startContainer.parentElement;
      if (scrollTo && target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    }

    // ------------------------------------------------------------ the bar and the note

    // Older messages are not shown: `more` (one Load earlier reads a page) or `capped` (the view holds only the newest; nothing to load).
    const older = () => o.more() || (typeof o.capped === 'function' && o.capped());
    const cappedText = () => jt('team.find.cappedNote', 'Searched the newest messages held here. Older ones are not in this view.');
    function setNote(show) {
      let note = st.region ? st.region.querySelector('.team-find-note') : null;
      if (!show) { if (note) note.remove(); return; }
      if (!note) { note = doc.createElement('p'); note.className = 'team-find-note'; note.setAttribute('role', 'status'); st.region.appendChild(note); }
      const rows = root.querySelectorAll(ROWS).length;
      const text = jt('team.find.note', 'Searched the {count} messages shown. Load earlier to search further.', { count: rows.toLocaleString() });
      const html = o.more() ? escapeHtml(text) + ' ' + actionButton({ plain: true, label: jt('team.find.earlier', 'Load earlier'), dataset: { 'find-action': 'earlier' } }) : escapeHtml(cappedText());
      if (note.dataset.html !== html) { note.innerHTML = html; note.dataset.html = html; }
    }
    function showCount(re) {
      if (!bar) return;
      const more = older();
      bar.setMatchInfo(st.cur + 1, list.length, { truncated: more || st.over });
      const el = barRoot() && barRoot().querySelector('.chat-search-bar-count');
      if (el && more && list.length) el.setAttribute('title', o.more() ? jt('team.find.moreTitle', 'There may be more in the earlier messages. Load earlier to search further.') : cappedText());
      setNote(Boolean(re) && more && (list.length === 0 || st.tried));
    }

    // Everything again from the page as it is now: the list, where the current match is, the count, the paint.
    function update({ scrollTo = false, rescan = true } = {}) {
      if (!st.open || disposed) return;
      const re = patternNow();
      if (rescan) list = scan(re);
      const at = list.findIndex((m) => keyOf(m) === st.curKey);
      st.cur = at >= 0 ? at : Math.min(st.cur, Math.max(0, list.length - 1));
      st.curKey = keyOf(list[st.cur]);
      showCount(re);
      paint(re, scrollTo);
    }

    // Jenny's work opens where the match is; the popover and the focus are the controller's, the field keeps the focus.
    // `fresh`: the query changed, so the list is read again here, once, and the first match is the place. At most eight
    // rows in a row are trued up for one step (each opens its turn and reads the list again); the next step carries on.
    function reveal(fresh = false, dir = 1) {
      const re = patternNow();
      if (fresh) { drawn.clear(); list = scan(re); st.cur = 0; }
      let moved = false;
      for (let tries = 0; ; tries += 1) {
        const m = list[st.cur];
        st.curKey = keyOf(m);
        if (m && m.work) o.openTurn(m.turn, m.work);
        if (tries === 8 || !trueUp(re, dir)) break;
        moved = true;
      }
      update({ scrollTo: true, rescan: !fresh && !moved });
    }
    function step(dir) {
      if (!list.length) return;
      if (dir < 0 && st.cur === 0 && older()) { st.tried = true; update(); return; }
      st.tried = false;
      st.cur = (st.cur + dir + list.length) % list.length;
      reveal(false, dir);
    }
    async function loadEarlier() {
      st.tried = false;
      const field = inputEl();
      await o.earlier();
      if (field && !disposed && st.open) field.focus();
      update();
    }

    // A new query or option: back to the first match, which Jenny's work opens when it is the one.
    function restart() { st.cur = 0; st.curKey = ''; st.tried = false; if (st.open && !disposed) reveal(true); }

    function build() {
      const api = searchBarApi();
      if (bar || !api) return Boolean(bar);
      bar = api.createSearchBar({ document: doc, hostId: 'team-find', extraKeys: ['F3', 'Shift+F3'] });
      bar.on('input', restart);
      bar.on('toggle-case', restart);
      bar.on('toggle-word', restart);
      bar.on('next', () => step(1));
      bar.on('prev', () => step(-1));
      bar.on('close', () => close());
      return true;
    }

    // The field again in the head after the head was written (its slot is new each time); focus goes back to it when it had it.
    function attach(region, hadFocus = false) {
      st.region = region;
      const slot = region.querySelector('[data-find-slot]');
      if (!st.open || !slot || !build()) { slotted = null; setNote(false); return; }
      slotted = slot;
      bar.mount(slot);
      const field = inputEl();
      field.placeholder = jt('team.find.placeholder', 'Find in this conversation');
      field.setAttribute('aria-label', jt('team.find.label', 'Search the messages and Jenny’s work in this conversation'));
      if (hadFocus) field.focus();
      update();
    }

    function seedOf() {
      const sel = doc.getSelection ? doc.getSelection() : null;
      const text = sel && !sel.isCollapsed ? String(sel).trim() : '';
      return text && text.length <= SEED_MAX && !/[\r\n]/.test(text) && sel.anchorNode && root.contains(sel.anchorNode) ? text : '';
    }
    function open() {
      if (disposed || !build()) return false;
      const seed = seedOf();
      const was = st.open;
      st.open = true;
      if (!was) o.redrawHead();
      if (inputEl()) bar.focusInput(true);
      if (seed) { bar.setQuery(seed); restart(); } else update();
      return true;
    }
    function close() {
      if (!st.open) return;
      st.open = false;
      st.tried = false;
      list = [];
      drawn.clear();
      clearPaint();
      setNote(false);
      if (bar) bar.unmount();
      slotted = null;
      o.redrawHead();
      const toggle = root.querySelector('[data-project-action="find"]');
      if (toggle) toggle.focus({ preventScroll: true });
    }

    function onKeydown(event) {
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.altKey && !event.shiftKey && (event.key === 'f' || event.key === 'F')) {
        event.preventDefault();
        event.stopPropagation();
        open();
      } else if (event.key === 'F3' && st.open && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        step(event.shiftKey ? -1 : 1);
      }
    }
    function onClick(event) {
      const button = event.target && event.target.closest ? event.target.closest('[data-find-action="earlier"]') : null;
      if (button && root.contains(button)) { event.preventDefault(); void loadEarlier(); }
    }
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('click', onClick);

    return {
      // The head's find parts: whether the field is open, and the magnifier (closed) or the field's slot (open).
      head: () => ({ open: st.open, html: st.open ? '<div class="chat-find" data-find-slot></div>' : '<div class="team-head__actions">'
        + actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: jt('team.find.open', 'Find in this conversation (Ctrl+F)'), title: jt('team.find.open', 'Find in this conversation (Ctrl+F)'),
          dataset: { 'project-action': 'find' }, trustedHtml: FIND_ICON }) + '</div>' }),
      attach,
      focused: () => Boolean(barRoot() && barRoot().contains(doc.activeElement)),
      open,
      close,
      // A draw runs every 100 ms while Jenny streams: the page is searched again at most every REFRESH_MS (or immediately when `immediate` is true).
      refresh(immediate = false) {
        if (!st.open || disposed) return;
        if (immediate) { if (refreshTimer !== null) { clearTimeout(refreshTimer); refreshTimer = null; } update(); return; }
        if (refreshTimer === null) refreshTimer = setTimeout(() => { refreshTimer = null; update(); }, REFRESH_MS);
      },
      isOpen: () => st.open,
      dispose() {
        if (disposed) return;
        disposed = true;
        if (refreshTimer !== null) { clearTimeout(refreshTimer); refreshTimer = null; }
        root.removeEventListener('keydown', onKeydown);
        root.removeEventListener('click', onClick);
        clearPaint();
        if (bar) bar.dispose();
        bar = null;
      },
    };
  }

  return { createFind, patternOf, countIn, matchesIn };
});
