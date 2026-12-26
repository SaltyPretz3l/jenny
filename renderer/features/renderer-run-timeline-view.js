/* renderer/features/renderer-run-timeline-view.js - the timeline page of one long reply in Runs (row 270, UMD).

   `describeRun` names the stretches renderer-turn-elapsed-clock.js cuts a reply into: a long stretch of Jenny is split
   where Jenny wrote in the chat and carries those words, a helper its label, a command its text. Names come from rules,
   never a model. `createRunTimelinePage` is the page renderer-background-tasks-panel.js hosts: one strip of the whole
   reply, the totals in words, then a row per stretch. A row moves the chat to that moment, a helper's row opens the
   helper. The strip repeats the rows for the pointer only, so it is hidden from the keyboard and screen readers. All
   text is escaped. Loaded lazily with the panel. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../chat/renderer-turn-elapsed-clock'),
      require('../chat/renderer-subagent-monitor-model'), require('../chat/tool-call-utils'), require('../chat/renderer-turn-shell'),
      require('../shared/renderer-motion-preference-utils'));
    return;
  }
  root.rendererRunTimelineView = factory(root.stringUtils, root.inventoryActionButton, root.rendererTurnElapsedClock,
    root.rendererSubagentMonitorModel, root.toolCallUtils, root.rendererTurnShell, root.rendererMotionPreferenceUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, clock, monitorModel, toolCallUtils, turnShell, motion) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const esc = stringUtils.escapeHtml;
  const SECOND = 1000;
  const SPLIT_FROM_MS = 180 * SECOND;
  const PART_MIN_MS = 60 * SECOND;
  const PART_MIN_SHARE = 0.04;
  const NAME_CHARS = 90;
  const ROWS_MAX = 40;
  const REPLY_PREFIX = 'reply:';
  const HIGHLIGHT_CLASS = 'chat-citation-target-highlight';
  const HIGHLIGHT_MS = 2200;

  // ── Names ──
  const oneLine = (text) => String(text || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*#>]/g, '').replace(/\s+/g, ' ').trim();
  function clip(text) {
    const chars = Array.from(text);
    return chars.length > NAME_CHARS ? `${chars.slice(0, NAME_CHARS).join('').trimEnd()}…` : text;
  }
  const idsOf = (steps) => [...new Set(steps.flatMap((step) => step.events.map((event) => String(event.primary_message_id || ''))))].filter(Boolean);

  function inputOf(step) {
    for (const event of step.events) {
      const input = event.payload?.tool_input || event.payload?.input;
      if (input && typeof input === 'object' && Object.keys(input).length) return input;
    }
    return {};
  }
  // What a call worked on: its command, else the first plain field that says so.
  function targetOf(step) {
    const input = inputOf(step);
    const value = ['command', 'code', 'script', 'path', 'file_path', 'url', 'query', 'pattern', 'prompt', 'action'].map((key) => input[key]).find((entry) => typeof entry === 'string' && entry.trim());
    return clip(String(value || '').replace(/\s+/g, ' ').trim());
  }

  function nameOwn(stretch, helpers) {
    const { kind, step } = stretch;
    if (kind === 'quiet') return { name: jt('runTimeline.quiet', 'Nothing recorded'), sub: '' };
    if (kind === 'you') {
      const expired = step.events.some((event) => event.kind === 'approval_resolved' && ['timeout', 'expired'].includes(event.payload?.approval_state));
      return {
        name: step.name === 'ask_user' ? jt('runTimeline.asked', 'Asked you a question')
          : step.name === 'exit_plan_mode' ? jt('runTimeline.plan', 'Waited for you to approve the plan') : jt('runTimeline.approval', 'Waited for your approval'),
        sub: expired ? jt('runTimeline.noAnswer', 'No answer in {duration}, so the reply stopped', { duration: clock.formatDuration(stretch.end - stretch.start) }) : '',
      };
    }
    if (kind === 'helper') {
      const own = helpers.filter((row) => row.delegationKey === step.id || row.toolCallId === step.id);
      const label = oneLine(own[0]?.label);
      return {
        name: !label ? jt('runTimeline.helper', 'Helper') : own.length > 1 ? jt('runTimeline.helpersNamed', '{count} helpers: {name}', { count: own.length, name: label })
          : jt('runTimeline.helperNamed', 'Helper: {name}', { name: label }),
        sub: own.find((row) => row.status !== 'completed')?.statusLabel || '', helper: own[0] || null,
      };
    }
    if (kind === 'command') {
      return { name: step.name === 'check_background_job' ? jt('runTimeline.background', 'Waited for a background command') : jt('runTimeline.command', 'Ran a command'), sub: targetOf(step) };
    }
    return { name: toolCallUtils.getToolDisplayName(step.name), sub: targetOf(step) };
  }

  // A stretch of Jenny: the first words written in its first half, and what its short calls were.
  function nameJenny(start, end, steps, texts) {
    const inside = steps.filter((step) => step.at >= start && step.at < end);
    const said = texts.find((step) => step.at >= start && step.at < start + (end - start) / 2);
    const toolCounts = {};
    for (const step of inside) if (step.type === 'call') toolCounts[step.name] = (toolCounts[step.name] || 0) + 1;
    const sub = Object.keys(toolCounts).length ? monitorModel.workSummary({ toolCounts }) : '';
    return {
      kind: 'jenny', start, end, sub, ids: idsOf(said ? [said, ...inside] : inside),
      name: said ? clip(said.text) : sub ? jt('runTimeline.worked', 'Jenny worked') : jt('runTimeline.thinking', 'Jenny was thinking'),
    };
  }

  /* One reply's events in, null when none carries a time, else { total, totals, rows: [{ kind, start, end, name, sub, ids, helper? }] }.
     The rows touch, so they add up to the total; `ids` are the messages a click can land on, best first. */
  function describeRun(events, helpers = []) {
    const run = clock.buildRunTimeline(events);
    if (!run) return null;
    const own = new Set(run.stretches.map((stretch) => stretch.step).filter(Boolean));
    const steps = run.steps.filter((step) => !own.has(step)).map((step) => ({ ...step, at: step.start - run.from, text: oneLine(step.events[0].payload?.text) }));
    const texts = steps.filter((step) => step.type === 'assistant_text_segment' && step.text);
    const partMin = Math.max(PART_MIN_MS, run.total * PART_MIN_SHARE);
    // A stretch with no step of its own lands on the next one, else on the last.
    const nearest = (start) => idsOf([run.steps.find((step) => step.start - run.from >= start) || run.steps[run.steps.length - 1]]);
    const rows = [];
    for (const stretch of run.stretches) {
      const { kind, start, end, step } = stretch;
      if (kind !== 'jenny') {
        rows.push({ kind, start, end, ids: step ? idsOf([step]) : nearest(end), ...nameOwn(stretch, helpers) });
        continue;
      }
      let from = start;
      if (end - start > SPLIT_FROM_MS) {
        for (const { at } of texts) {
          if (at <= from || at >= end || at - from < partMin || end - at < partMin / 2) continue;
          rows.push(nameJenny(from, at, steps, texts));
          from = at;
        }
      }
      rows.push(nameJenny(from, end, steps, texts));
    }
    for (const row of rows) if (!row.ids.length) row.ids = nearest(row.start);
    return { total: run.total, totals: run.totals, rows: rows.filter((row) => row.end - row.start >= SECOND) };
  }

  // ── A chat's long replies ──
  const runsByEvents = new WeakMap(); // the store replaces the array on every write

  /* The replies that carry a "Worked for" line, newest first: [{ id, name, total, events }]. */
  function listRuns(state, sessionId) {
    const lines = clock.getRunLines(state, sessionId);
    if (!lines?.size) return [];
    const events = state.turnEventsBySession.get(sessionId).turnEvents;
    if (runsByEvents.has(events)) return runsByEvents.get(events);
    const byTurn = new Map([...lines.keys()].map((turnId) => [turnId, []]));
    for (const event of events) byTurn.get(String(event?.turn_id || ''))?.push(event);
    const runs = [...byTurn].map(([turnId, own]) => {
      const asked = own.find((event) => event.kind === 'user_prompt')?.payload?.content;
      const first = typeof asked === 'string' ? asked.split('\n').map(oneLine).find(Boolean) : '';
      return { id: REPLY_PREFIX + turnId, events: own, name: first ? clip(first) : jt('runTimeline.reply', 'Reply'), total: lines.get(turnId).total };
    }).reverse();
    runsByEvents.set(events, runs);
    return runs;
  }

  // ── The chat ──
  /* Moves the chat to the first of these messages that shows, and marks it. When every one is folded away, the row that
     folds the first takes its place: its tool group's, else the reply's steps heading. False when none of them is in the chat any more. */
  function createChatJump({ getChatTarget, win }) {
    let marked = null;
    function clear() {
      if (!marked) return;
      win.clearTimeout(marked.timer);
      marked.node.classList.remove(HIGHLIGHT_CLASS);
      marked = null;
    }
    const shows = (node) => Boolean(node) && win.getComputedStyle(node).display !== 'none';
    const rowOf = (timeline, id) => turnShell.resolveVisibleMessageDomTarget(timeline, id, { preferRow: true })?.closest?.('.chat-row') || null;
    function foldOf(row) {
      const group = row.getAttribute('data-run-id');
      const heads = [...(row.parentElement?.children || [])];
      return heads.find((node) => group && node.getAttribute('data-row-kind') === 'tool_run' && node.getAttribute('data-run-id') === group && shows(node))
        || heads.find((node) => node.getAttribute('data-row-kind') === 'work_ledger' && shows(node)) || null;
    }
    function jump(ids) {
      const { chatTimeline: timeline, scrollMessageIntoView } = getChatTarget() || {};
      if (!timeline || typeof scrollMessageIntoView !== 'function') return false;
      // The first call also draws the reply when it is outside the drawn window, and releases the follow.
      const found = ids.find((id) => scrollMessageIntoView(id, { block: 'center', followLatest: false, reason: 'run_timeline' }) === true);
      if (!found) return false;
      const rows = ids.map((id) => rowOf(timeline, id)).filter(Boolean);
      const row = rows.find(shows) || rows.map(foldOf).find(Boolean) || null;
      const node = row || turnShell.resolveVisibleMessageDomTarget(timeline, found)?.closest?.('.chat-entry');
      if (!node) return false;
      if (row) row.scrollIntoView?.({ block: 'center', behavior: motion.resolveScrollBehavior(null, win) });
      clear();
      node.classList.add(HIGHLIGHT_CLASS);
      marked = { node, timer: win.setTimeout(clear, HIGHLIGHT_MS) };
      return true;
    }
    return { jump, clear };
  }

  // ── Markup ──
  const STEPS = '[data-bgt-step], [data-bgt-seg]'; // a row and its part of the strip, one index
  const indexOf = (node) => Number(node.getAttribute('data-bgt-step') ?? node.getAttribute('data-bgt-seg'));
  const chip = '<i class="run-timeline-chip run-timeline-fill" aria-hidden="true"></i>';

  function rowHtml(row, index) {
    const words = [row.name, row.sub].filter(Boolean).join(' · ');
    return actionButton({
      plain: true, className: 'run-timeline-row', title: words, dataset: { 'bgt-step': String(index), kind: row.kind },
      trustedHtml: `<span class="run-timeline-name">${chip}${esc(row.name)}</span><span class="run-timeline-time">${esc(clock.formatDuration(row.end - row.start))}</span>`
        + (row.sub ? `<span class="run-timeline-sub">${esc(row.sub)}</span>` : ''),
    });
  }

  function pageHtml(run, { showAll = false } = {}) {
    const { rows, total, totals } = run;
    const longest = rows.map((row, index) => [row.end - row.start, index]).sort((a, b) => b[0] - a[0]).slice(0, ROWS_MAX);
    const kept = showAll || rows.length <= ROWS_MAX ? null : new Set(longest.map((entry) => entry[1]));
    const more = kept ? rows.length - kept.size : 0;
    const segments = rows.map((row, index) => `<span class="run-timeline-seg run-timeline-fill" data-kind="${row.kind}" data-bgt-seg="${index}" style="flex-grow:${Math.max(1, Math.round(row.end - row.start))}" title="${esc(`${row.name} · ${clock.formatDuration(row.end - row.start)}`)}"></span>`);
    const axis = [0, total / 2, total].map((ms) => `<span>${ms ? esc(clock.formatDuration(ms)) : '0'}</span>`);
    return '<div class="run-timeline"><div class="run-timeline-head">'
      + `<div class="run-timeline-strip" aria-hidden="true">${segments.join('')}</div><div class="run-timeline-axis" aria-hidden="true">${axis.join('')}</div>`
      + `<ul class="run-timeline-key">${Object.keys(clock.TOTAL_LABELS).filter((kind) => totals[kind] >= SECOND)
        .map((kind) => `<li data-kind="${kind}">${chip}${esc(clock.TOTAL_LABELS[kind](clock.formatDuration(totals[kind])))}</li>`).join('')}</ul>`
      + '<p class="run-timeline-note" role="status" data-bgt-run-note></p></div>'
      + `<div class="run-timeline-rows">${rows.map((row, index) => (kept && !kept.has(index) ? '' : rowHtml(row, index))).join('')}${more ? actionButton({
        plain: true, className: 'background-tasks-link', dataset: { 'bgt-shorter': '' },
        label: jtn('runTimeline.shorter', more, { count: more }, 'Show {count} shorter stretch', 'Show {count} shorter stretches'),
      }) : ''}</div></div>`;
  }

  // ── The page's controller ──
  /* deps: rootEl() the panel's root, getHelpers() the chat's helper rows, getChatTarget() the pane showing the chat,
     openHelper(row, index) promises whether that helper opened. The owner paints `html(run)` and calls `sync()` after it. */
  function createRunTimelinePage({ rootEl, getHelpers, getChatTarget, openHelper, win }) {
    const chat = createChatJump({ getChatTarget, win });
    let selected = -1, showAll = false, shown = null, shownRun = null;

    const all = (selector) => [...(rootEl()?.querySelectorAll(selector) || [])];

    function html(run) {
      // A settled reply never changes; only a helper's outcome can still arrive.
      if (run !== shownRun || shown?.rows.some((row) => row.kind === 'helper')) [shown, shownRun] = [describeRun(run.events, getHelpers()), run];
      return shown ? pageHtml(shown, { showAll }) : '';
    }

    function sync() {
      for (const node of all(STEPS)) {
        if (indexOf(node) === selected) node.setAttribute('aria-current', 'true'); else node.removeAttribute('aria-current');
      }
    }

    function light(index) { for (const node of all('[data-bgt-seg]')) node.toggleAttribute('data-lit', indexOf(node) === index); }

    function note(words) {
      const node = rootEl()?.querySelector('[data-bgt-run-note]');
      if (node) node.textContent = words;
    }

    const rowNode = (index) => all('[data-bgt-step]').find((node) => indexOf(node) === index) || null;

    function pick(index) {
      const row = shown?.rows[index];
      if (!row) return;
      selected = index;
      sync();
      note('');
      if (row.helper) {
        Promise.resolve(openHelper(row.helper, index)).then((ok) => { if (ok !== true) note(jt('chat.subagentMonitor.detailsUnavailable', 'Details unavailable.')); });
        return;
      }
      if (!chat.jump(row.ids)) note(jt('runTimeline.gone', 'That part of the chat is no longer here.'));
      rowNode(index)?.focus({ preventScroll: true });
    }

    /* True when the click was the page's own. `repaint` draws the page again. */
    function click(event, repaint) {
      const step = event.target?.closest?.(STEPS);
      if (step) { pick(indexOf(step)); return true; }
      if (!event.target?.closest?.('[data-bgt-shorter]')) return false;
      showAll = true;
      repaint();
      rowNode(0)?.focus({ preventScroll: true });
      return true;
    }

    function point(event) {
      const row = event.target?.closest?.('[data-bgt-step]');
      light(row ? indexOf(row) : -1);
    }

    // Back from a helper: on the row it was opened from, which may be one of the shorter ones.
    function select(index, repaint) {
      selected = index;
      if (!rowNode(index)) { showAll = true; repaint(); }
      sync();
      rowNode(index)?.focus();
    }

    function leave() { [selected, showAll, shown, shownRun] = [-1, false, null, null]; chat.clear(); }

    return { html, sync, click, point, leave, select, dispose: leave };
  }

  return { describeRun, listRuns, createRunTimelinePage, isOn: clock.isOn, formatDuration: clock.formatDuration, REPLY_PREFIX };
});
