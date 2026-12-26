/* renderer/chat/renderer-turn-elapsed-clock.js - how long a turn takes: the 1s ticker for live transcript durations,
 * and where a finished reply's time went (row 270), from its saved turn events. `buildRunTimeline(events)` is pure and
 * cuts one reply into stretches; the line under a reply ("Worked for 20m 15s · waited 10m 52s for you") sits on it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTurnElapsedClock = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = globalThis.jennyI18n?.t || globalThis.jennyI18nFallback || ((k, d, p) => (p ? String(d).replace(/\{(\w+)\}/g, (m, n) => (n in p ? String(p[n]) : m)) : d));

  const INTERVAL_MS = 1000;
  const ELAPSED_SELECTOR = '[data-turn-elapsed][data-elapsed-started-at]';

  function pad2(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function formatElapsedLabel(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) {
      return '';
    }
    const total = Math.floor(value / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return hours > 0
      ? `${hours}:${pad2(minutes)}:${pad2(seconds)}`
      : `${minutes}:${pad2(seconds)}`;
  }

  function createTurnElapsedClock(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const getRoot = typeof opts.getRoot === 'function' ? opts.getRoot : function noRoot() { return null; };
    const getNow = typeof opts.getNow === 'function' ? opts.getNow : function defaultNow() { return Date.now(); };
    const timers = opts.timers && typeof opts.timers === 'object' ? opts.timers : null;
    const setIntervalFn = timers && typeof timers.setInterval === 'function'
      ? timers.setInterval
      : (typeof setInterval === 'function' ? setInterval : null);
    const clearIntervalFn = timers && typeof timers.clearInterval === 'function'
      ? timers.clearInterval
      : (typeof clearInterval === 'function' ? clearInterval : null);
    let handle = null;

    function findNodes() {
      try {
        const rootNode = getRoot();
        if (!rootNode || typeof rootNode.querySelectorAll !== 'function') {
          return [];
        }
        return Array.from(rootNode.querySelectorAll(ELAPSED_SELECTOR) || []);
      } catch (_error) {
        return [];
      }
    }

    function writeNode(node, now) {
      if (!node || typeof node.getAttribute !== 'function') {
        return;
      }
      const rawAnchor = node.getAttribute('data-elapsed-started-at');
      if (rawAnchor == null || String(rawAnchor).trim() === '') {
        return;
      }
      const anchor = Number(rawAnchor);
      if (!Number.isFinite(anchor)) {
        return;
      }
      const label = formatElapsedLabel(now - anchor);
      if (node.textContent !== label) {
        node.textContent = label;
      }
    }

    function stop() {
      if (handle === null) {
        return;
      }
      if (clearIntervalFn && handle !== true) {
        clearIntervalFn(handle);
      }
      handle = null;
    }

    function tick() {
      const nodes = findNodes();
      if (nodes.length === 0) {
        stop();
        return;
      }
      const now = Number(getNow());
      for (const node of nodes) {
        writeNode(node, now);
      }
    }

    function start() {
      if (handle !== null || !setIntervalFn) {
        return;
      }
      handle = setIntervalFn(tick, INTERVAL_MS);
      if (handle === undefined) {
        handle = true;
      }
    }

    function sync() {
      const nodes = findNodes();
      if (nodes.length === 0) {
        stop();
        return;
      }
      const now = Number(getNow());
      for (const node of nodes) {
        writeNode(node, now);
      }
      start();
    }
    return {
      sync,
      stop,
      isRunning: function isRunning() { return handle !== null; },
    };
  }

  // ---- where a finished reply's time went (row 270) ----

  const SECOND = 1000;
  const LINE_MIN_MS = 60 * SECOND; // a shorter reply gets no line; a shorter wait is not told apart
  const PERSON_OR_HELPER_MIN_MS = 5 * SECOND;
  const TOOL_MIN_MS = 15 * SECOND;
  const TOOL_MIN_SHARE = 0.02;
  // A pause before thinking has no known cause. A pause before a tool call or a message is Jenny writing it, up to a
  // length no writing explains (Jenny was closed, or the PC slept).
  const QUIET_MIN_MS = 30 * SECOND;
  const WRITING_MAX_MS = 10 * 60 * SECOND;
  const REMEMBERED_MAX = 500;

  // Highest first: a moment covered twice belongs to the first of these.
  const KINDS = Object.freeze(['you', 'helper', 'command', 'tool', 'quiet', 'jenny']);
  const COMMAND_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute', 'preview_test', 'check_background_job']);
  const TOOL_EVENTS = new Set(['tool_use', 'tool_executing', 'tool_result']);
  const WRITTEN_EVENTS = new Set(['reasoning_phase', 'assistant_text_segment']);

  const timeOf = (value) => {
    const ms = typeof value === 'string' && value ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };

  // The reply's steps: thinking, words and tool calls, each { type, start, end, events }; a call also has its id, its name and the
  // time it waited for a person. The approval's own record spans from the ask to the answer.
  function stepsOf(events) {
    const steps = [];
    const calls = new Map();
    for (const event of Array.isArray(events) ? events : []) {
      if (!event || typeof event !== 'object') continue;
      const start = timeOf(event.started_at) ?? timeOf(event.completed_at);
      if (start === null) continue;
      const end = Math.max(start, timeOf(event.completed_at) ?? start);
      if (WRITTEN_EVENTS.has(event.kind)) {
        steps.push({ type: event.kind, start, end, events: [event] });
        continue;
      }
      const isAsk = event.kind === 'approval_requested';
      const isAnswer = event.kind === 'approval_resolved';
      if ((!isAsk && !isAnswer && !TOOL_EVENTS.has(event.kind)) || !event.tool_call_id) continue;
      let call = calls.get(event.tool_call_id);
      if (!call) {
        call = { type: 'call', id: event.tool_call_id, name: '', start, end, asked: Infinity, wait: null, events: [] };
        calls.set(event.tool_call_id, call);
        steps.push(call);
      }
      call.events.push(event);
      call.name = call.name || String(event.payload?.tool_name || '');
      call.start = Math.min(call.start, start);
      call.end = Math.max(call.end, end);
      // An answer given after the turn was parked is stamped only when it came, so the wait runs from the ask.
      if (isAsk || isAnswer) call.asked = Math.min(call.asked, start);
      if (isAnswer) call.wait = { end };
    }
    for (const call of calls.values()) if (call.wait) call.wait.start = Math.min(call.asked, call.wait.end);
    return steps.sort((a, b) => a.start - b.start);
  }

  // The parts that stand on their own, by who a shared moment belongs to; everything between them is Jenny.
  function partsOf(steps, total) {
    const parts = [];
    // The share is of the time without waiting, or an answer that took days would hide every command.
    const waited = steps.reduce((sum, step) => sum + (step.wait ? step.wait.end - step.wait.start : 0), 0);
    const toolMin = Math.max(TOOL_MIN_MS, (total - waited) * TOOL_MIN_SHARE);
    const add = (kind, start, end, min, step = null) => { if (end - start >= min) parts.push({ kind, start, end, step }); };
    let covered = steps[0].start;
    for (const step of steps) {
      const quietMin = step.type === 'reasoning_phase' ? QUIET_MIN_MS : WRITING_MAX_MS;
      add('quiet', covered, step.start, quietMin);
      covered = Math.max(covered, step.end);
      if (step.type !== 'call') continue;
      if (step.name === 'ask_user') {
        add('you', step.start, step.end, PERSON_OR_HELPER_MIN_MS, step);
        continue;
      }
      if (step.wait) add('you', step.wait.start, step.wait.end, PERSON_OR_HELPER_MIN_MS, step);
      if (step.name === 'exit_plan_mode') continue; // only its wait is a stretch
      const ranFrom = step.wait ? step.wait.end : step.start;
      if (step.name === 'delegate') add('helper', ranFrom, step.end, PERSON_OR_HELPER_MIN_MS, step);
      else add(COMMAND_TOOLS.has(step.name) ? 'command' : 'tool', ranFrom, step.end, toolMin, step);
    }
    return parts.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  }

  /**
   * One reply's events in; null when none carries a time, else
   * { from, total, totals: { kind: ms }, stretches: [{ kind, start, end, step }], steps } in ms, `start` and `end` from the
   * first step at `from`; `step` is the call a stretch belongs to and `steps` everything the reply did, with its events.
   * The stretches touch and never overlap, so they and the totals add up to `total`.
   */
  function buildRunTimeline(events) {
    const steps = stepsOf(events);
    if (!steps.length) return null;
    const from = steps[0].start;
    const to = steps.reduce((latest, step) => Math.max(latest, step.end), from);
    const parts = partsOf(steps, to - from);
    const edges = [...new Set([from, to, ...parts.flatMap((part) => [part.start, part.end])])].sort((a, b) => a - b);
    const stretches = [];
    const totals = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
    let lastPart;
    for (let i = 0; i + 1 < edges.length; i += 1) {
      const [start, end] = [edges[i], edges[i + 1]];
      const part = parts.find((entry) => entry.start <= start && entry.end >= end) || null;
      const last = stretches[stretches.length - 1];
      // The same part goes on, or a sliver of Jenny between two parts: it joins the stretch before it.
      if (last && (lastPart === part || (!part && end - start < SECOND))) last.end = end - from;
      else {
        stretches.push({ kind: part ? part.kind : 'jenny', start: start - from, end: end - from, step: part ? part.step : null });
        lastPart = part;
      }
    }
    for (const stretch of stretches) totals[stretch.kind] += stretch.end - stretch.start;
    return { from, total: to - from, totals, stretches, steps };
  }

  function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(Number(ms) / SECOND) || 0);
    const minutes = Math.floor(seconds / 60);
    if (minutes >= 60) return jt('chat.runTimeline.hours', '{hours}h {minutes}m', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
    return minutes
      ? jt('chat.runTimeline.minutes', '{minutes}m {seconds}s', { minutes, seconds: seconds % 60 })
      : jt('chat.runTimeline.seconds', '{seconds}s', { seconds });
  }

  // { text, detail } for a reply of a minute or more, else null. The numbers in `text` add up to the whole.
  // A kind's total in words, in the order the line and the page say them.
  const TOTAL_LABELS = Object.freeze({
    jenny: (time) => jt('chat.runTimeline.jenny', 'Jenny {time}', { time }),
    helper: (time) => jt('chat.runTimeline.helpers', 'Helpers {time}', { time }),
    command: (time) => jt('chat.runTimeline.commands', 'Commands {time}', { time }),
    tool: (time) => jt('chat.runTimeline.tools', 'Other tools {time}', { time }),
    you: (time) => jt('chat.runTimeline.you', 'Waiting for you {time}', { time }),
    quiet: (time) => jt('chat.runTimeline.quiet', 'Nothing recorded {time}', { time }),
  });

  function lineOf(timeline) {
    if (!timeline || timeline.total < LINE_MIN_MS) return null;
    const waited = timeline.totals.you >= LINE_MIN_MS ? Math.round(timeline.totals.you / SECOND) * SECOND : 0;
    const worked = Math.round(timeline.total / SECOND) * SECOND - waited;
    const duration = formatDuration(worked);
    // A reply that only waited says just that, with no "0s" on either side.
    const waitedOnly = waited && worked < SECOND && jt('chat.runTimeline.waitedOnly', 'Waited {waited} for you', {
      waited: waited % 60000 || waited >= 3600000 ? formatDuration(waited) : jt('chat.runTimeline.wholeMinutes', '{minutes}m', { minutes: waited / 60000 }),
    });
    return {
      text: waitedOnly || (waited
        ? jt('chat.runTimeline.workedWaited', 'Worked for {duration} · waited {waited} for you', { duration, waited: formatDuration(waited) })
        : jt('chat.runTimeline.worked', 'Worked for {duration}', { duration })),
      total: timeline.total,
      detail: Object.keys(TOTAL_LABELS).filter((kind) => timeline.totals[kind] >= SECOND)
        .map((kind) => TOTAL_LABELS[kind](formatDuration(timeline.totals[kind]))).join(' · '),
    };
  }

  // ---- the lines of a session's replies ----

  // Per events array: the store replaces the array on every write, so an entry is never stale.
  const linesByEvents = new WeakMap();
  // The last line of each reply. An edit drops the session's events until the new reply settles; the replies above it
  // keep their lines meanwhile.
  const remembered = new Map();

  function linesOf(state, sessionId) {
    const events = state?.turnEventsBySession?.get?.(String(sessionId || '').trim())?.turnEvents;
    if (!Array.isArray(events)) return null;
    let lines = linesByEvents.get(events);
    if (lines) return lines;
    const byTurn = new Map();
    for (const event of events) {
      const turnId = String(event?.turn_id || '');
      if (!turnId) continue;
      if (!byTurn.has(turnId)) byTurn.set(turnId, []);
      byTurn.get(turnId).push(event);
    }
    lines = new Map();
    for (const [turnId, turnEvents] of byTurn) {
      const line = lineOf(buildRunTimeline(turnEvents));
      if (!line) continue;
      lines.set(turnId, line);
      remembered.delete(turnId);
      remembered.set(turnId, line);
      if (remembered.size > REMEMBERED_MAX) remembered.delete(remembered.keys().next().value);
    }
    linesByEvents.set(events, lines);
    return lines;
  }

  const isOn = (state) => state?.features?.featureFlags?.run_timeline !== false;

  // A session's lines by turn id, oldest first; null when its events are not here or the flag is off.
  const getRunLines = (state, sessionId) => (isOn(state) ? linesOf(state, sessionId) : null);

  function getRunLine(state, sessionId, turnId) {
    if (!turnId || !isOn(state)) return null;
    const lines = linesOf(state, sessionId);
    return (lines ? lines.get(turnId) : remembered.get(turnId)) || null;
  }

  // What a session's lines say, for the render guard: it changes only when a line does.
  function getRunLinesKey(state, sessionId) {
    const lines = getRunLines(state, sessionId);
    return lines ? [...lines].map(([turnId, line]) => `${turnId}=${line.text} (${line.detail})`).join('|') : '';
  }

  function buildRunLineMarkup(state, sessionId, turnId, escapeHtml) {
    const line = getRunLine(state, sessionId, turnId);
    if (!line) return '';
    // Where there is no Runs panel to open (hosted pages, tests) the line stays plain text.
    if (typeof globalThis.rendererBackgroundTasksPanel?.open !== 'function' || !globalThis.inventoryActionButton) {
      return `<p class="run-timeline-worked" title="${escapeHtml(line.detail)}">${escapeHtml(line.text)}</p>`;
    }
    return globalThis.inventoryActionButton({ plain: true, className: 'run-timeline-worked', label: line.text, title: line.detail, dataset: { 'run-timeline': turnId } });
  }

  return {
    createTurnElapsedClock,
    formatElapsedLabel,
    buildRunTimeline,
    lineOf,
    formatDuration,
    isOn,
    TOTAL_LABELS,
    getRunLine,
    getRunLines,
    getRunLinesKey,
    buildRunLineMarkup,
  };
});
