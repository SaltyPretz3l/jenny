/* renderer/chat/renderer-steady-line.js -- the steady line and its thinking window (row 206 C3, C4).
 * The last row of a running turn in the Thinking view, per pane: the thought, the running step, a wait
 * for the owner, or a typed state from the activity row. The row builder asks buildRow for it; writes
 * between renders find it by row id. Words go through the turn words clock (600 ms hold). A click opens
 * a window with the thought for the rest of the turn. Per chat state (moment, typed words, window, last
 * thought) ends when the turn's live row list leaves the document. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSteadyLine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const ROW_KIND = 'now_line';
  const SLOT = 'steady';
  const WINDOW_MAX_CHARS = 8000;
  const MAX_SESSIONS = 32;
  const WAIT_STATUSES = new Set(['awaiting_approval', 'pending_approval', 'pending_user_input']);
  const LIVE_STATUSES = new Set(['pending', 'queued', 'requested', 'approved', 'running', 'executing']);
  const CARD_TOOLS = new Map([['ask_user', 'question'], ['exit_plan_mode', 'plan']]);
  const SESSION_SOURCE_PREFIX = 'session-compaction:';
  const LINE_SELECTOR = '[data-steady-line="true"]';
  const ROW_SELECTOR = `.chat-row[data-row-kind="${ROW_KIND}"]`;
  const LIVE_ROW_SELECTOR = '.turn-row-list[data-turn-live="true"] > .chat-row[data-row-id]';
  const ROW_HOSTS = '.chat-row, .turn-row-list';

  function sibling(globalName, modulePath) {
    if (globalThis[globalName]) return globalThis[globalName];
    if (typeof require === 'function') {
      try { return require(modulePath); } catch (_error) { /* not available */ }
    }
    return null;
  }
  const normalizeId = (value) => String(value == null ? '' : value).trim();
  const plainLabel = (text) => {
    const strip = sibling('stringUtils', '../shared/string-utils')?.stripInlineMarkdownLabel;
    return typeof strip === 'function' ? strip(text) : String(text || '');
  };
  const defaultEscape = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const attrValue = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const motionModule = () => sibling('rendererSteadyLineMotion', './renderer-steady-line-motion');
  const thoughtUtils = () => sibling('reasoningRowV2Utils', './reasoning-row-v2-utils') || {};
  const lastWholeSentence = (text) => (thoughtUtils().lastWholeSentence || (() => ''))(text);
  const windowParagraphs = (text) => (sibling('reasoningRowV2Utils', './reasoning-row-v2-utils')?.thoughtParagraphs || ((t) => [String(t || '')].filter(Boolean)))(text);

  const openTag = (markup) => { const text = String(markup || ''); return text.slice(0, text.indexOf('>') + 1); };
  const payloadOf = (entry) => (entry && entry.row && entry.row.payload && typeof entry.row.payload === 'object' ? entry.row.payload : {});
  function normalizeStatus(status) {
    const value = normalizeId(status);
    const normalize = sibling('toolCallUtils', './tool-call-utils')?.normalizeToolStatus;
    return value && typeof normalize === 'function' ? normalize(value) : value;
  }
  const thoughtText = (entry) => (Array.isArray(payloadOf(entry).entries) ? payloadOf(entry).entries : [])
    .map((item) => String(item && item.text || '').trim()).filter(Boolean).join('\n\n');
  const thoughtKey = (entry, readMarkupAttribute) => readMarkupAttribute(entry.markup, 'data-row-id') || normalizeId(payloadOf(entry).thinking_id);

  function waitLabel(member) {
    if (!member) return '';
    const name = normalizeId(member.toolLabel);
    const summary = normalizeId(member.label);
    return summary && summary !== name
      ? jt('chat.steadyLine.waitingStep', '{tool} · {summary}', { tool: name, summary }) : name;
  }

  /**
   * What the line says for a turn's entries ({ row, markup } in list order), or null while a note
   * or the answer streams. { kind, name, label, tone, anchorKey, anchorMs, thought? }.
   */
  function describeMoment(entries, host) {
    const list = Array.isArray(entries) ? entries.filter((entry) => entry && entry.row) : [];
    const kindOf = (entry) => normalizeId(entry.row.kind);
    const last = list[list.length - 1];
    // Or the pending stream names it (a chat opened mid-answer stores none).
    if (last && kindOf(last) === 'assistant_text' && (openTag(last.markup).includes('data-streaming-row="true"')
      || (host.pendingMessageIds || []).includes(normalizeId(last.row.primary_message_id)))
      && !openTag(last.markup).includes('data-row-visually-empty="true"')) return null;
    const membersByCall = new Map();
    const waiting = new Map();
    let card = '';
    let active = null;
    list.forEach((entry, index) => {
      const kind = kindOf(entry);
      const payload = payloadOf(entry);
      const callId = normalizeId(entry.row.tool_call_id || payload.tool_call_id) || `row:${index}`;
      if (kind === 'tool_call' || kind === 'tool_step') {
        // A settled step says nothing on the line: only one that runs or waits is read in full.
        const status = normalizeStatus(host.readMarkupAttribute(entry.markup, 'data-tool-status') || payload.state);
        const tool = WAIT_STATUSES.has(status) || LIVE_STATUSES.has(status) ? host.readToolEntry(entry) : null;
        if (!tool) return;
        membersByCall.set(callId, tool.member);
        if (WAIT_STATUSES.has(status)) {
          if (CARD_TOOLS.has(tool.fold.toolName)) card = CARD_TOOLS.get(tool.fold.toolName);
          else waiting.set(callId, tool.member);
        } else if (LIVE_STATUSES.has(status)) {
          active = { kind: 'step', tool, callId };
        }
      } else if (kind === 'approval_gap') {
        if (host.readMarkupAttribute(entry.markup, 'data-approval-status') === 'pending' && !waiting.has(callId)) waiting.set(callId, null);
      } else if (kind === 'plan_document') {
        if (normalizeId(payload.state || payload.transition) === 'pending') card = 'plan';
      } else if (kind === 'reasoning' && String(entry.markup || '').includes('data-reasoning-live-tail="true"')) {
        active = { kind: 'thinking', entry };
      }
    });
    const waitingName = jt('chat.steadyLine.waitingForYou', 'Waiting for you');
    const thinkingName = jt('chat.steadyLine.thinking', 'Thinking');
    if (waiting.size) {
      const callIds = [...waiting.keys()];
      const label = callIds.length > 1
        ? jtn('chat.steadyLine.waitingSteps', callIds.length, { count: callIds.length }, '{count} step', '{count} steps')
        : waitLabel(waiting.get(callIds[0]) || membersByCall.get(callIds[0]));
      return { kind: 'waiting', name: waitingName, label, tone: 'pending', anchorKey: `wait:${callIds.join(',')}`, anchorMs: 0 };
    }
    if (card) {
      const label = card === 'plan'
        ? jt('chat.steadyLine.reviewPlan', 'Review the plan above')
        : jt('chat.steadyLine.answerQuestion', 'Answer the question above');
      return { kind: 'card', name: waitingName, label, tone: 'pending', anchorKey: `card:${card}`, anchorMs: 0 };
    }
    if (active && active.kind === 'step') {
      const member = active.tool.member || {};
      const name = normalizeId(member.toolLabel);
      const summary = normalizeId(member.label);
      return {
        kind: 'step', name, label: summary === name ? '' : summary, tone: 'active', anchorKey: `step:${active.callId}`,
        anchorMs: Number(member.startedAtMs) || Number(active.tool.payload && active.tool.payload.running_started_at_ms) || 0,
      };
    }
    if (active && active.kind === 'thinking') {
      const payload = payloadOf(active.entry);
      const key = thoughtKey(active.entry, host.readMarkupAttribute);
      const text = thoughtText(active.entry);
      return {
        kind: 'thinking', name: thinkingName, label: lastWholeSentence(text), tone: 'active', anchorKey: `thought:${key}`,
        anchorMs: Date.parse(String(payload.started_at || '')) || 0,
        thought: { key, thinkingId: normalizeId(payload.thinking_id), text },
      };
    }
    const lastId = last ? host.readMarkupAttribute(last.markup, 'data-row-id') : '';
    return { kind: 'idle', name: thinkingName, label: '', tone: 'active', anchorKey: `idle:${lastId}`, anchorMs: 0 };
  }

  // The live thought's text as drawn in the (hidden) reasoning row of a list: its blocks, plain.
  // `known` is the mark of the last read: the same blocks with the same last length have nothing new (null).
  function readDrawnThought(list, known) {
    const blocks = list ? list.querySelectorAll('.reasoning-row-block[data-reasoning-live-tail="true"]') : [];
    const block = blocks[blocks.length - 1];
    if (!block) return null;
    const body = block.querySelector('.reasoning-row-panel-body');
    const units = body ? Array.from(body.children) : [];
    const key = block.closest('[data-row-id]')?.getAttribute('data-row-id') || '';
    const mark = `${key}|${units.length}|${units.length ? units[units.length - 1].textContent.length : 0}`;
    if (mark === known) return null;
    const readUnit = sibling('rendererSteadyLineMotion', './renderer-steady-line-motion')?.plainUnitText || ((u) => u.textContent);
    const text = units.filter((unit) => unit.getAttribute('data-su-fp') !== 'elided-note')
      .map((unit) => readUnit(unit).trim()).filter(Boolean).join('\n\n');
    return { key, text, mark };
  }

  function createSteadyLine(options = {}) {
    const clockModule = sibling('rendererTurnWordsClock', './renderer-turn-words-clock') || {};
    const clock = options.clock || (typeof clockModule.getSharedClock === 'function' ? clockModule.getSharedClock() : null);
    const holdMs = Number.isFinite(clockModule.STEADY_HOLD_MS) ? clockModule.STEADY_HOLD_MS : 600;
    const scopeKeyOf = (sessionId, turnId) => (typeof clockModule.scopeKey === 'function'
      ? clockModule.scopeKey(sessionId, turnId) : (sessionId && turnId ? `${sessionId}|${turnId}` : ''));
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const getDocument = (hint) => hint || options.documentRef || globalThis.document || null;
    const schedule = typeof options.schedule === 'function' ? options.schedule
      : (fn) => (typeof queueMicrotask === 'function' ? queueMicrotask(fn) : setTimeout(fn, 0));
    const sessions = new Map(); // sessionId -> chat state (below)
    const sessionByTurn = new Map();
    const scopeOwners = new Map();
    const typedBySession = new Map(); // sessionId -> Map(source -> words)
    const observers = new Map(); // timeline -> { observer, rows: the lines drawn in it }
    const seenWindows = new WeakSet();
    let unsubscribe = null;
    let mountQueued = false;
    let generation = 0;

    function formatElapsed(ms) {
      const format = sibling('rendererTurnElapsedClock', './renderer-turn-elapsed-clock')?.formatElapsedLabel;
      return typeof format === 'function' ? format(ms) : '';
    }

    function forget(info) {
      if (!info) return;
      if (info.scope) { clock?.clear?.(info.scope); scopeOwners.delete(info.scope); }
      if (sessions.get(info.sessionId) === info) sessions.delete(info.sessionId);
      if (sessionByTurn.get(info.turnId) === info.sessionId) sessionByTurn.delete(info.turnId);
    }

    function chatState(sessionId, turnId) {
      const current = sessions.get(sessionId);
      if (current && current.turnId === turnId) return current;
      forget(current);
      const info = {
        sessionId, turnId, scope: scopeKeyOf(sessionId, turnId), base: null, emitted: false, mounted: false,
        status: null, thought: null, open: false, anchors: new Map(), rows: new Set(),
      };
      sessions.set(sessionId, info);
      sessionByTurn.set(turnId, sessionId);
      if (info.scope) scopeOwners.set(info.scope, info);
      while (sessions.size > MAX_SESSIONS) forget(sessions.values().next().value);
      return info;
    }

    function infoForRow(row) {
      const rowId = normalizeId(row && row.getAttribute && row.getAttribute('data-row-id'));
      const turnId = rowId.endsWith(`:${ROW_KIND}`) ? rowId.slice(0, -ROW_KIND.length - 1) : '';
      const info = sessions.get(sessionByTurn.get(turnId));
      return info && info.turnId === turnId ? info : null;
    }

    function rowsOf(info, doc) {
      const known = info ? [...info.rows].filter((row) => row.isConnected !== false) : [];
      if (known.length !== (info ? info.rows.size : 0)) info.rows = new Set(known);
      if (known.length) return known;
      const root = getDocument(doc);
      if (!info || !root || typeof root.querySelectorAll !== 'function') return [];
      return Array.from(root.querySelectorAll(`[data-row-id="${attrValue(`${info.turnId}:${ROW_KIND}`)}"]`))
        .filter((row) => row.isConnected !== false);
    }

    function typedWords(info) {
      const typed = typedBySession.get(info.sessionId);
      if (!typed || !typed.size) return null;
      const [source, words] = [...typed.entries()].pop();
      return { ...words, source };
    }

    // Live: the drawn thought (written between renders). Settled: its stored entries, which are whole.
    function windowText(info) {
      const t = info.thought;
      const text = !t ? '' : (!t.live && t.entriesText) || t.text || t.entriesText || '';
      return text.length > WINDOW_MAX_CHARS ? text.slice(-WINDOW_MAX_CHARS) : text;
    }

    // Waiting for you wins; then a typed state; then the moment (a thought takes its live status or drawn text).
    function effectiveWords(info) {
      const base = info.base;
      if (!base) return null;
      if (base.tone === 'pending') return base;
      const typed = typedWords(info);
      if (typed) {
        return { kind: typed.kind, name: typed.name || '', label: typed.label || '', tone: 'active', yields: typed.yields === true,
          anchorKey: `typed:${typed.kind}:${typed.source}`, anchorMs: Number(typed.anchorMs) || 0, source: typed.source };
      }
      if (base.kind !== 'thinking' || !info.thought) return base;
      const status = info.status && info.status.thinkingId && info.status.thinkingId === info.thought.thinkingId ? info.status.text : '';
      return { ...base, label: status || (info.thought.text ? lastWholeSentence(info.thought.text) : base.label) };
    }

    function onDue(scope, slot, value) {
      if (slot !== SLOT) return;
      const info = scopeOwners.get(scope);
      if (info) { remember(info, value); rowsOf(info).forEach((row) => paint(row, value)); }
    }

    function resolve(info, words, immediate) {
      let anchorMs = Number(words.anchorMs) || info.anchors.get(words.anchorKey) || 0;
      if (!anchorMs) anchorMs = Number(now());
      info.anchors.set(words.anchorKey, anchorMs);
      const value = { ...words, anchorMs };
      if (!clock || !info.scope) return remember(info, value);
      if (!unsubscribe && typeof clock.subscribe === 'function') unsubscribe = clock.subscribe(onDue);
      const key = [value.name, value.label, value.tone, value.yields ? 'yields' : ''].join('\n');
      const hold = motionModule().holdFor(clockModule, info.shown, value, holdMs); // reading pace for a sentence after a sentence
      return remember(info, clock.resolve(info.scope, SLOT, key, value, { holdMs: hold, immediate: immediate === true || value.tone === 'pending' }));
    }

    const remember = (info, shown) => { if (shown) info.shown = { kind: shown.kind, label: shown.label }; return shown; };
    const lineTitle = (open) => (open ? jt('chat.steadyLine.hideThinking', 'Hide the thinking') : jt('chat.steadyLine.showThinking', 'Show the thinking'));
    const tailSource = (words) => (words.source && !words.source.startsWith(SESSION_SOURCE_PREFIX) ? words.source : '');

    function rowMarkup(info, words, escapeHtml) {
      const esc = typeof escapeHtml === 'function' ? escapeHtml : defaultEscape;
      const rowId = `${info.turnId}:${ROW_KIND}`;
      const open = info.open;
      const settled = !(info.thought && info.thought.live);
      const tail = tailSource(words);
      const tone = words.tone === 'pending' ? 'pending' : 'active';
      return `<div class="chat-row" data-row-id="${esc(rowId)}" data-row-kind="${ROW_KIND}" data-paused-note="${esc(jt('chat.steadyLine.pausedNote', 'Paused while you read'))}"${words.yields ? ' data-now-yields="true"' : ''}>`
        + `<div class="turn-activity-row now-line" data-steady-line="true" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}"`
        + ` title="${esc(lineTitle(open))}" data-now-tone="${tone}" data-now-kind="${esc(words.kind || '')}"${tail ? ` data-turn-activity-row="${esc(tail)}"` : ''}>`
        + `<span class="status-dot status-dot--${tone} turn-activity-dot" aria-hidden="true"></span>`
        + `<span class="turn-activity-name"${words.name ? '' : ' hidden'}>${esc(words.name)}</span>`
        + `<span class="turn-activity-label">${esc(words.label)}</span>`
        + '<span class="tool-call-status-cluster">'
        + `<span class="turn-activity-elapsed" data-turn-elapsed="true" data-elapsed-started-at="${esc(String(words.anchorMs))}">${esc(formatElapsed(Math.max(0, Number(now()) - words.anchorMs)))}</span>`
        + '<span class="tool-call-disclosure" aria-hidden="true"></span></span></div>'
        + `<div class="now-window" data-now-window="true" tabindex="0" aria-label="${esc(jt('chat.steadyLine.windowLabel', 'The thinking'))}"`
        + `${settled ? ' data-settled="true"' : ''}${open ? '' : ' hidden'}>${open ? windowParagraphs(windowText(info)).map((paragraph) => `<p class="now-window-para">${esc(paragraph)}</p>`).join('') : ''}</div>`
        + '</div>';
    }

    function invalidate(row) {
      sibling('rendererStreamDomPatchUtils', './renderer-stream-dom-patch-utils')?.invalidateRowStamp?.(row);
    }

    const setText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
    // The text each window last showed: its paragraphs are rebuilt only when the thought changed.
    const windowTexts = new WeakMap();
    function setWindowText(win, text) {
      windowTexts.set(win, text);
      motionModule().patchParagraphs(win, windowParagraphs(text), 'now-window-para');
    }
    const setAttr = (node, name, value) => { if (node && node.getAttribute(name) !== value) node.setAttribute(name, value); };
    const setHidden = (node, hidden) => { if (node && node.hidden !== hidden) node.hidden = hidden; };
    // The top fades only while the thought's start is out of view (after a paint, and as the reader scrolls).
    const markScrolled = (win) => ((Number(win.scrollTop) || 0) > 0 ? setAttr(win, 'data-scrolled', 'true') : win.removeAttribute('data-scrolled'));

    // Writes words into a drawn line (a held change come due, typed words, a live status).
    function paint(row, words) {
      const line = row.querySelector(LINE_SELECTOR);
      if (!line || !words) return;
      // A wait row with its own controls stands in the line's place (renderer-stream-waiting-line.js).
      if (words.yields) setAttr(row, 'data-now-yields', 'true');
      else row.removeAttribute('data-now-yields');
      const name = line.querySelector('.turn-activity-name');
      setText(name, words.name || '');
      setHidden(name, !words.name);
      const label = line.querySelector('.turn-activity-label');
      motionModule().writeLabel(label, words.label || '', { fade: line.getAttribute('data-now-kind') === 'thinking' && words.kind === 'thinking', onWritten: () => invalidate(row) });
      const tone = words.tone === 'pending' ? 'pending' : 'active';
      setAttr(line, 'data-now-tone', tone);
      setAttr(line, 'data-now-kind', words.kind || '');
      setAttr(line.querySelector('.turn-activity-dot'), 'class', `status-dot status-dot--${tone} turn-activity-dot`);
      const tail = tailSource(words);
      if (tail) setAttr(line, 'data-turn-activity-row', tail);
      else line.removeAttribute('data-turn-activity-row');
      const elapsed = line.querySelector('.turn-activity-elapsed');
      setAttr(elapsed, 'data-elapsed-started-at', String(words.anchorMs));
      setText(elapsed, formatElapsed(Math.max(0, Number(now()) - words.anchorMs)));
      invalidate(row);
    }

    function paintWindow(row, info, scrollToEnd) {
      const line = row.querySelector(LINE_SELECTOR);
      const win = row.querySelector('.now-window');
      if (!line || !win) return;
      setAttr(line, 'aria-expanded', info.open ? 'true' : 'false');
      setAttr(line, 'title', lineTitle(info.open));
      setHidden(win, !info.open);
      if (info.thought && info.thought.live) win.removeAttribute('data-settled');
      else setAttr(win, 'data-settled', 'true');
      const text = info.open ? windowText(info) : '';
      if (info.open && (scrollToEnd || windowTexts.get(win) !== text)) {
        const followed = !scrollToEnd && win.hasAttribute('data-live-box'); // the follow code chases it, damped
        const atEnd = !followed && (scrollToEnd || (Number(win.scrollHeight) || 0) - (Number(win.scrollTop) || 0) - (Number(win.clientHeight) || 0) <= 4);
        setWindowText(win, text);
        if (followed) sibling('rendererReasoningLiveBoxFollow', './renderer-reasoning-live-box-follow')?.requestChase?.(win);
        else if (atEnd) win.scrollTop = Number(win.scrollHeight) || 0;
      }
      markScrolled(win);
      invalidate(row);
    }

    function refresh(info, doc) {
      const words = effectiveWords(info);
      if (!words) return;
      const shown = resolve(info, words, false);
      rowsOf(info, doc).forEach((row) => paint(row, shown));
    }

    // The thought as drawn (the patch lane writes it between renders) feeds the label and the window.
    function readThought(row, info) {
      const drawn = info.thought && info.thought.live ? readDrawnThought(row.closest('.turn-row-list'), info.thought.mark) : null;
      if (!drawn || drawn.key !== info.thought.key) return false;
      info.thought.mark = drawn.mark;
      if (!drawn.text || drawn.text === info.thought.text) return false;
      info.thought.text = drawn.text;
      return true;
    }

    function syncRow(row) {
      const info = infoForRow(row);
      if (!info) return;
      info.mounted = true;
      info.rows.add(row);
      if (readThought(row, info)) {
        refresh(info, row.ownerDocument);
        rowsOf(info, row.ownerDocument).forEach((each) => paintWindow(each, info, false));
      }
      const win = row.querySelector('.now-window');
      // A window a render drew anew opens at its end, unless the follow code holds it (reader position).
      if (info.open && win && !seenWindows.has(win)) {
        seenWindows.add(win);
        if (!win.hasAttribute('data-live-box')) win.scrollTop = Number(win.scrollHeight) || 0;
        markScrolled(win);
      }
    }

    // A turn whose live row list has left the document has ended, or its chat was switched away.
    function endLeftTurns(doc) {
      const root = getDocument(doc);
      if (!root) return;
      const liveRowIds = Array.from(root.querySelectorAll(LIVE_ROW_SELECTOR), (row) => row.getAttribute('data-row-id') || '');
      for (const info of [...sessions.values()]) {
        if (info.mounted && !liveRowIds.some((rowId) => rowId.startsWith(`${info.turnId}:`))) forget(info);
      }
    }

    const touchesRows = (record) => record.type === 'childList' && [...record.addedNodes, ...record.removedNodes]
      .some((node) => node.nodeType === 1 && (node.matches(ROW_HOSTS) || node.querySelector(ROW_HOSTS) !== null));

    function onTimelineChange(timeline, records) {
      const inside = (node) => Boolean((node && node.nodeType === 1 ? node : node && node.parentElement)?.closest?.(ROW_SELECTOR));
      if (records && records.length && records.every((record) => inside(record.target))) return;
      const watch = observers.get(timeline);
      // A token written into a thought cannot add, replace or end a line: that batch reads the lines already known.
      const structural = !watch || !records || records.some(touchesRows);
      const rows = structural ? Array.from(timeline.querySelectorAll(ROW_SELECTOR)) : watch.rows.filter((row) => row.isConnected !== false);
      if (watch) watch.rows = rows;
      rows.forEach(syncRow);
      if (structural) endLeftTurns(timeline.ownerDocument);
      if (structural && !rows.length) unobserve(timeline);
    }

    function unobserve(timeline) {
      const watch = observers.get(timeline);
      if (watch) { watch.observer.disconnect(); timeline.removeEventListener?.('scroll', watch.onScroll, true); }
      observers.delete(timeline);
    }

    function observe(timeline) {
      if (!timeline || observers.has(timeline)) return;
      const Observer = options.MutationObserverRef || timeline.ownerDocument?.defaultView?.MutationObserver || globalThis.MutationObserver;
      if (typeof Observer !== 'function') return;
      const observer = new Observer((records) => onTimelineChange(timeline, records));
      observer.observe(timeline, { childList: true, subtree: true, characterData: true });
      // Scroll does not bubble: one capturing listener per timeline follows every window in it.
      const onScroll = (event) => { if (event.target?.classList?.contains('now-window')) markScrolled(event.target); };
      timeline.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
      // The lines already drawn (before this observer): a batch of thought tokens reads only known lines.
      observers.set(timeline, { observer, rows: Array.from(timeline.querySelectorAll(ROW_SELECTOR)), onScroll });
    }

    /** Finds the drawn lines after a render: follows each pane, reads the drawn thought, ends left turns. */
    function mount(doc) {
      const root = getDocument(doc);
      if (!root || typeof root.querySelectorAll !== 'function') return;
      for (const row of root.querySelectorAll(ROW_SELECTOR)) {
        observe(row.closest('.chat-timeline') || row.closest('.turn-row-list')?.parentElement || null);
        syncRow(row);
      }
      for (const timeline of [...observers.keys()]) if (timeline.isConnected === false) unobserve(timeline);
      endLeftTurns(root);
    }

    function scheduleMount() {
      if (mountQueued) return;
      mountQueued = true;
      const ticket = generation;
      schedule(() => {
        mountQueued = false;
        if (ticket === generation) mount();
      });
    }

    function buildRow(entries, renderOptions = {}, host = {}) {
      const view = normalizeId(renderOptions.transcriptView);
      const turnId = normalizeId(renderOptions.turnId);
      if (view === 'everything' || view === 'answers' || !turnId) return null;
      const info = chatState(normalizeId(renderOptions.sessionId), turnId);
      const readMarkupAttribute = typeof host.readMarkupAttribute === 'function' ? host.readMarkupAttribute
        : (markup, name) => (new RegExp(`\\b${name}="([^"]*)"`).exec(String(markup || '')) || [])[1] || '';
      const moment = describeMoment(entries, {
        readMarkupAttribute,
        readToolEntry: () => null,
        // Never a settled stored message.
        pendingMessageIds: (renderOptions.pendingStreamMessageIds || []).filter((id) => {
          const m = host.messageById?.get?.(id);
          return id && (!m || m.status === 'streaming');
        }),
        ...host,
      });
      if (!moment) {
        info.emitted = false;
        info.base = null;
        return null;
      }
      if (moment.thought) {
        if (!info.thought || info.thought.key !== moment.thought.key) info.thought = { ...moment.thought, text: '', entriesText: moment.thought.text };
        else info.thought.entriesText = moment.thought.text;
        info.thought.live = true;
      } else if (info.thought) {
        info.thought.live = false;
        // Settled: its stored entries are whole now (the window shows them).
        const settled = (entries || []).find((entry) => entry && entry.row && normalizeId(entry.row.kind) === 'reasoning'
          && thoughtKey(entry, readMarkupAttribute) === info.thought.key);
        if (settled && thoughtText(settled)) info.thought.entriesText = thoughtText(settled);
      }
      info.base = moment;
      const words = resolve(info, effectiveWords(info), !info.emitted);
      info.emitted = true;
      scheduleMount();
      return { rowId: `${turnId}:${ROW_KIND}`, markup: rowMarkup(info, words, host.escapeHtml) };
    }

    /** True while the chat's turn has a drawn steady line (the activity row then hands it its words). */
    function hasLine(sessionId, doc) {
      const info = sessions.get(normalizeId(sessionId));
      return Boolean(info && info.base && rowsOf(info, doc).length);
    }

    /** Typed words from the activity row (source: its stream), or null when that state ends. */
    function setTyped(sessionId, source, words, doc) {
      const id = normalizeId(sessionId);
      const key = normalizeId(source);
      if (!id || !key) return;
      const typed = typedBySession.get(id) || new Map();
      const previous = typed.get(key);
      if (words) typed.set(key, { kind: words.kind, name: words.name || '', label: words.label || '', anchorMs: Number(words.anchorMs) || 0, yields: words.yields === true });
      else typed.delete(key);
      if (typed.size) typedBySession.set(id, typed);
      else typedBySession.delete(id);
      if (!words && !previous) return;
      const info = sessions.get(id);
      if (info && info.base) refresh(info, doc);
    }

    function findLineIn(timeline) {
      const lines = timeline && typeof timeline.querySelectorAll === 'function'
        ? timeline.querySelectorAll(`.turn-row-list[data-turn-live="true"] > ${ROW_SELECTOR}`) : [];
      return lines[lines.length - 1] || null;
    }

    /** The live status label of a thought, for the line in this timeline; false when it has none. */
    function noteThinkingStatus(timeline, { thinkingText = '', thinkingId = '' } = {}) {
      const row = findLineIn(timeline);
      const info = row ? infoForRow(row) : null;
      if (!info) return false;
      const text = normalizeId(thinkingText);
      if (/^Starting iteration \d+\/\d+/.test(text)) return true;
      const label = plainLabel(text).replace(/\s+/g, ' ').trim();
      const next = label && normalizeId(thinkingId) ? { thinkingId: normalizeId(thinkingId), text: label } : null;
      if ((next && next.text) === (info.status && info.status.text) && (next && next.thinkingId) === (info.status && info.status.thinkingId)) return true;
      info.status = next;
      refresh(info, row.ownerDocument);
      return true;
    }

    /** Click, Enter or Space on a line opens or closes its window; false when the event is not the line's. */
    function handleToggle(event) {
      const line = event && event.target && typeof event.target.closest === 'function' ? event.target.closest(LINE_SELECTOR) : null;
      if (!line || event.target.closest('button, a, [data-turn-activity-watch]')) return false;
      if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return false;
      const row = line.closest('[data-row-id]');
      const info = infoForRow(row);
      if (!info) return false;
      event.preventDefault?.();
      info.open = !info.open;
      if (info.open) readThought(row, info);
      rowsOf(info, row.ownerDocument).forEach((each) => paintWindow(each, info, true));
      return true;
    }

    function dispose() {
      generation += 1;
      mountQueued = false;
      for (const timeline of [...observers.keys()]) unobserve(timeline);
      for (const info of [...sessions.values()]) forget(info);
      sessions.clear();
      sessionByTurn.clear();
      scopeOwners.clear();
      typedBySession.clear();
      unsubscribe?.();
      unsubscribe = null;
    }

    const inspect = () => ({ sessions: sessions.size, observers: observers.size, subscribed: Boolean(unsubscribe) });

    return { buildRow, hasLine, setTyped, noteThinkingStatus, findLineIn, handleToggle, mount, dispose, inspect };
  }

  // The app's one instance, made on first use; tests build their own with createSteadyLine.
  let shared = null;
  const instance = () => shared || (shared = createSteadyLine());
  const forward = (name) => (...args) => instance()[name](...args);

  return {
    createSteadyLine, describeMoment, lastWholeSentence, WINDOW_MAX_CHARS,
    buildRow: forward('buildRow'),
    // Callers that only ask about a drawn line never make the instance.
    hasLine: (...args) => Boolean(shared) && shared.hasLine(...args),
    setTyped: (...args) => { shared?.setTyped(...args); },
    noteThinkingStatus: (...args) => Boolean(shared) && shared.noteThinkingStatus(...args),
    findLineIn: (...args) => (shared ? shared.findLineIn(...args) : null),
    handleToggle: (...args) => Boolean(shared) && shared.handleToggle(...args),
    mount: forward('mount'),
    inspect: forward('inspect'),
    dispose() { shared?.dispose(); shared = null; },
  };
});
