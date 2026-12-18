/* Team tab: inline Ctrl+F find bar for Channels & DMs (row 259, D4 A).
 * Mounts renderer/inventory/search-bar.js inside `.team-find-host` (hidden when closed) and
 * paints matches in visible `.team-msg__text` nodes with CSS Custom Highlights (`chat-search-match`,
 * `chat-search-current`) without mutating message DOM. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
  root.rendererTeamChannelFind = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const searchBarApi = () => globalThis.inventorySearchBar || (typeof require === 'function' ? (() => { try { return require('../inventory/search-bar'); } catch (_e) { return null; } })() : null);
  const BLOCK = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'BR', 'HR', 'DETAILS', 'SUMMARY', 'ARTICLE', 'SECTION', 'DT', 'DD']);

  const NAME_ALL = 'chat-search-match';
  const NAME_CURRENT = 'chat-search-current';
  const SEED_MAX = 200;
  const MAX_MATCHES = 5000;
  const WORD = '[\\p{L}\\p{N}_]';

  function patternOf(query, { caseSensitive = false, wholeWord = false } = {}) {
    const text = String(query || '').trim();
    if (!text) return null;
    let source = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (wholeWord) source = '(?<!' + WORD + ')' + source + '(?!' + WORD + ')';
    try { return new RegExp(source, caseSensitive ? 'gu' : 'giu'); } catch (_e) { return null; }
  }

  function matchesIn(text, segments, re, limit = Infinity) {
    const out = [];
    let i = 0;
    const at = (offset) => {
      while (i < segments.length && segments[i].end <= offset) i += 1;
      return i < segments.length && offset >= segments[i].start ? segments[i] : null;
    };
    re.lastIndex = 0;
    for (const m of String(text).matchAll(re)) {
      if (out.length >= limit) break;
      const from = m[0] ? at(m.index) : null;
      const to = from ? at(m.index + m[0].length - 1) : null;
      if (to) out.push({ index: m.index, length: m[0].length, from, to });
    }
    return out;
  }

  function skipElement(el) {
    return el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true' || el.getAttribute('data-search-skip') === 'true'
      || el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || (el.classList && el.classList.contains('sr-only'));
  }

  function collectText(el) {
    const segments = [];
    let text = '';
    let br = false;
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          const val = child.nodeValue || '';
          if (!val || (br && !val.trim())) continue;
          if (br && text) text += '\n';
          br = false;
          segments.push({ node: child, start: text.length, end: text.length + val.length });
          text += val;
        } else if (child.nodeType === 1 && !skipElement(child)) {
          const isBlock = BLOCK.has(child.tagName);
          if (isBlock) br = true;
          walk(child);
          if (isBlock) br = true;
        }
      }
    };
    if (el) walk(el);
    return { text, segments };
  }

  function hiddenIn(el, stop) {
    for (let cur = el; cur && cur !== stop; cur = cur.parentElement) if (cur.hasAttribute && cur.hasAttribute('hidden')) return true;
    return false;
  }

  function createChannelFind({ mountEl, scrollEl, onClose = null, hostId = 'team-channel-find' } = {}) {
    const getMount = () => (typeof mountEl === 'function' ? mountEl() : mountEl) || null;
    const getScroll = () => (typeof scrollEl === 'function' ? scrollEl() : scrollEl) || null;
    const docOf = () => {
      const ref = getMount() || (Array.isArray(getScroll()) ? getScroll()[0] : getScroll());
      return (ref && ref.ownerDocument) || (typeof document !== 'undefined' ? document : null);
    };
    const registry = () => {
      const win = docOf() && docOf().defaultView;
      return win && win.CSS && win.CSS.highlights && typeof win.Highlight === 'function' ? win : null;
    };

    const st = { open: false, cur: 0, curKey: '', over: false };
    let bar = null, mountedHost = null, list = [], currentRow = null, returnFocus = null, disposed = false;

    const keyOf = (m) => (m ? m.key + '#' + m.k : '');
    const patternNow = () => (bar ? patternOf(bar.getQuery(), { caseSensitive: bar.getCaseSensitive(), wholeWord: bar.getWholeWord() }) : null);

    function bodiesOf() {
      const scroller = getScroll();
      const roots = Array.isArray(scroller) ? scroller.filter(Boolean) : (scroller ? [scroller] : []);
      const out = [];
      for (let ri = 0; ri < roots.length; ri += 1) {
        const r = roots[ri];
        if (typeof r.querySelectorAll !== 'function') continue;
        for (const el of r.querySelectorAll('.team-msg__text')) if (!hiddenIn(el, r)) out.push({ body: el, rootIdx: ri });
      }
      return out;
    }

    function scan(re) {
      const found = [];
      st.over = false;
      if (!re) return found;
      const bodies = bodiesOf();
      for (let b = 0; b < bodies.length; b += 1) {
        const { body, rootIdx } = bodies[b];
        const row = body.closest ? body.closest('.team-msg') : null;
        const rowId = row && row.dataset ? (row.dataset.messageId || row.dataset.entryId || '') : '';
        const key = 'r' + rootIdx + ':' + (rowId ? 'm:' + rowId : 'b:' + b);
        const { text, segments } = collectText(body);
        if (!text || !segments.length) continue;
        const hits = matchesIn(text, segments, re, MAX_MATCHES - found.length + 1);
        for (let k = 0; k < hits.length; k += 1) {
          if (found.length >= MAX_MATCHES) { st.over = true; return found; }
          found.push({ key, k, body, row, ...hits[k] });
        }
      }
      return found;
    }

    function rangeOf(doc, match) {
      if (!doc || !match || !match.from || !match.to || !match.from.node.isConnected || !match.to.node.isConnected) return null;
      try {
        const range = doc.createRange();
        range.setStart(match.from.node, match.index - match.from.start);
        range.setEnd(match.to.node, match.index + match.length - match.to.start);
        return range;
      } catch (_e) { return null; }
    }

    function clearCurrentRow() { if (currentRow && currentRow.removeAttribute) currentRow.removeAttribute('data-find-current'); currentRow = null; }
    function clearPaint() { clearCurrentRow(); const win = registry(); if (win) { win.CSS.highlights.delete(NAME_ALL); win.CSS.highlights.delete(NAME_CURRENT); } }

    function paint(re, scrollTo) {
      clearCurrentRow();
      const doc = docOf();
      const now = list[st.cur] || null;
      if (now && now.row && now.row.setAttribute) { now.row.setAttribute('data-find-current', 'true'); currentRow = now.row; }
      const currentRange = re && now ? rangeOf(doc, now) : null;
      const win = registry();
      if (win) {
        if (!re || !list.length) { win.CSS.highlights.delete(NAME_ALL); win.CSS.highlights.delete(NAME_CURRENT); }
        else {
          const all = list.map((m) => rangeOf(doc, m)).filter(Boolean);
          win.CSS.highlights.set(NAME_ALL, new win.Highlight(...all));
          const here = new win.Highlight(...(currentRange ? [currentRange] : []));
          here.priority = 1;
          win.CSS.highlights.set(NAME_CURRENT, here);
        }
      }
      if (scrollTo && now) {
        const target = (currentRange && currentRange.startContainer && currentRange.startContainer.parentElement) || now.body || now.row;
        if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
      }
    }

    function update({ scrollTo = false, rescan = true } = {}) {
      if (!st.open || disposed || !bar) return;
      const re = patternNow();
      if (rescan) list = scan(re);
      const at = st.curKey ? list.findIndex((m) => keyOf(m) === st.curKey) : -1;
      st.cur = at >= 0 ? at : Math.min(st.cur, Math.max(0, list.length - 1));
      st.curKey = keyOf(list[st.cur]);
      bar.setMatchInfo(list.length ? st.cur + 1 : 0, list.length, { truncated: st.over });
      paint(re, scrollTo);
    }

    function restart() { st.cur = 0; st.curKey = ''; update({ scrollTo: true, rescan: true }); }

    function step(dir = 1) {
      if (!st.open || disposed || !list.length) return false;
      st.cur = (st.cur + (dir < 0 ? -1 : 1) + list.length) % list.length;
      st.curKey = keyOf(list[st.cur]);
      update({ scrollTo: true, rescan: false });
      return true;
    }

    function onMountKeydown(event) {
      if (event.defaultPrevented) return;
      if (event.key === 'F3' && !event.ctrlKey && !event.metaKey && !event.altKey && st.open) {
        event.preventDefault();
        event.stopPropagation();
        step(event.shiftKey ? -1 : 1);
      }
    }

    function build() {
      if (bar) return true;
      const api = searchBarApi();
      const doc = docOf();
      if (!api || !doc) return false;
      bar = api.createSearchBar({ document: doc, hostId, extraKeys: ['F3', 'Shift+F3'] });
      for (const ev of ['input', 'toggle-case', 'toggle-word']) bar.on(ev, restart);
      bar.on('next', () => step(1));
      bar.on('prev', () => step(-1));
      bar.on('close', () => close());
      return true;
    }

    function seedOf() {
      const doc = docOf();
      const sel = doc && typeof doc.getSelection === 'function' ? doc.getSelection() : null;
      const text = sel && !sel.isCollapsed ? String(sel).trim() : '';
      if (!text || text.length > SEED_MAX || /[\r\n]/.test(text)) return '';
      const scroller = getScroll();
      const roots = Array.isArray(scroller) ? scroller.filter(Boolean) : (scroller ? [scroller] : []);
      return !roots.length || !sel.anchorNode || roots.some((r) => r.contains(sel.anchorNode)) ? text : '';
    }

    function open(seed) {
      if (disposed || !build()) return false;
      const mount = getMount();
      if (!mount) return false;
      const doc = docOf();
      if (!st.open && doc && doc.activeElement && doc.activeElement !== doc.body && !mount.contains(doc.activeElement)) returnFocus = doc.activeElement;
      const nextSeed = typeof seed === 'string' ? seed : (seed === undefined ? seedOf() : '');
      st.open = true;
      mount.hidden = false;
      if (mountedHost !== mount) {
        if (mountedHost) mountedHost.removeEventListener('keydown', onMountKeydown);
        bar.mount(mount);
        mountedHost = mount;
        mountedHost.addEventListener('keydown', onMountKeydown);
        const input = mount.querySelector && mount.querySelector('.chat-search-bar-input');
        if (input) { input.placeholder = jt('team.find.channelPlaceholder', 'Find in this channel'); input.setAttribute('aria-label', jt('team.find.channelLabel', 'Search messages in this channel')); }
      }
      bar.focusInput(true);
      if (nextSeed) { bar.setQuery(nextSeed); restart(); } else update({ scrollTo: false, rescan: true });
      return true;
    }

    function close({ restoreFocus = true } = {}) {
      if (!st.open) return;
      st.open = false;
      list = [];
      st.cur = 0;
      st.curKey = '';
      clearPaint();
      if (bar) bar.unmount();
      if (mountedHost) { mountedHost.removeEventListener('keydown', onMountKeydown); mountedHost.hidden = true; mountedHost = null; }
      else if (getMount()) getMount().hidden = true;
      const prev = returnFocus;
      returnFocus = null;
      if (!restoreFocus) return;
      if (typeof onClose === 'function') onClose(prev);
      else if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus({ preventScroll: true });
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      st.open = false;
      list = [];
      clearPaint();
      if (mountedHost) { mountedHost.removeEventListener('keydown', onMountKeydown); mountedHost.hidden = true; mountedHost = null; }
      if (bar) { bar.dispose(); bar = null; }
      returnFocus = null;
    }

    return { open, close, isOpen: () => st.open, step, refresh: () => { if (st.open && !disposed) update({ scrollTo: false, rescan: true }); }, dispose };
  }

  return { createChannelFind, patternOf, matchesIn };
});
