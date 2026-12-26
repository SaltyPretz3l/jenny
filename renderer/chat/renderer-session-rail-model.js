/* renderer/chat/renderer-session-rail-model.js - the session rail's pure model (UMD).

   Row 195 (side panels), row 204 (the Session hub). No DOM, no I/O: given the C2 summary (`chatWorkspace.getSummary`),
   the persisted workspace view, the injected run and checklist readers and the hub facts it returns the section view
   models the renderer paints. Row 206 wave 3 made the column flat, in this order (section keys stay the persisted ones):

   - Environment (this_chat)        the project and host word, folder, branch, Instructions, Memory and Run mode.
   - Context                        "{n}%" of the model's whole window with a small bar (row 206 wave 4); open, the Context
                                    table (renderer-context-table.js, lazy) or, without it, the amount, the bar and Compact now.
   - Outputs, Changes               only when the summary has outputs or changed lines.
   - Background tasks (running_now) while something runs or the Runs page lists finished work.
   - Jenny's checklist              present only when getChecklist returns steps.

   Environment, Outputs, Changes and Background tasks are built by renderer-session-rail-sections.js, a lazy module
   (the Chat workbench's script list) looked up at call time: while it is absent those sections are not drawn.

   `hub` is what only the controller knows: { streaming, messageCount, compactPending, runMode, seams: { move, runMode,
   compact, settings, tools }, attachments, mentions, activeFile, memory }. A control whose seam is missing, or that a
   hosted chat cannot use, is built disabled with its reason, never left out.

   Checking, unavailable and stale are muted words, never zero. Unknown is never 0. A summary that belongs to
   another session is never shown (it reads as checking). Disclosure defaults apply only where the persisted
   disclosure is null; a section's persisted key is the service's own (PERSIST_KEY) and the checklist has none,
   so its fold lasts for the pane only.

   Copy goes through jt('sessionRail.*' | 'chat.sessionRail.*', 'English default'). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-context-preview'), require('./renderer-context-usage-utils'));
    return;
  }
  root.rendererSessionRailModel = factory(root.rendererContextPreview, root.rendererContextUsageUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (contextPreview, usageUtils) {
  'use strict';

  const SECTION_KEYS = Object.freeze(['this_chat', 'context', 'outputs', 'changes', 'running_now', 'checklist']);
  const SUMMARY_KEYS = Object.freeze(['environment', 'context', 'outputs', 'changes', 'background_tasks']); // the summary sections this rail reads
  const SUMMARY_FIELD = Object.freeze({ this_chat: 'environment', context: 'context' });
  // The key the service persists a section's disclosure under (services/backend/session-coordination-records.js).
  const PERSIST_KEY = Object.freeze({ this_chat: 'environment', context: 'context', outputs: 'outputs', running_now: 'background_tasks' });
  const DISCLOSURE_KEYS = SECTION_KEYS;
  const CONTEXT_WARNING_RATIO = usageUtils.CONTEXT_WARNING_RATIO; // the one amber point, shared with the ring
  const MAX_CHECKLIST_ROWS = 50;
  const canRequire = typeof module === 'object' && module.exports && typeof require === 'function';
  // The lazy builders (Environment, Outputs, Changes, Background tasks), read at call time; null while not loaded.
  const sectionsModule = () => globalThis.rendererSessionRailSections || (canRequire ? require('./renderer-session-rail-sections') : null);
  const CHECKLIST_STATES = Object.freeze(['done', 'now', 'todo']);

  function fallbackJt(key, fallback, params) {
    return params
      ? String(fallback).replace(/\{(\w+)\}/g, (match, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match))
      : String(fallback);
  }

  function defaultJt() {
    const i18n = typeof globalThis !== 'undefined' ? globalThis.jennyI18n : null;
    return (i18n && typeof i18n.t === 'function') ? i18n.t.bind(i18n) : fallbackJt;
  }

  function isObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function count(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /* ── Words ───────────────────────────────────────────────────────────── */

  function formatTokens(value) {
    const n = count(value);
    if (n === null) return '';
    if (n < 1000) return String(n);
    const unit = n >= 1000000 ? 1000000 : 1000;
    const suffix = unit === 1000000 ? 'M' : 'k';
    const scaled = n / unit;
    const digits = scaled >= 100 ? 0 : 1;
    return `${scaled.toFixed(digits).replace(/\.0$/, '')}${suffix}`;
  }

  /* Percent of the model's whole window (row 206): the composer ring uses the same projection and the same rounding. */
  function contextPercent(data) {
    const { used, capacity } = contextPreview.project(data);
    if (used === null || !capacity) return null;
    return contextPreview.formatPercent(used, capacity);
  }

  function runModeLabel(mode, jt, fullAuto) {
    const token = text(mode).toLowerCase();
    if (fullAuto === true || token === 'full_auto') return jt('sessionRail.fullAuto', 'Full auto');
    if (!token) return '';
    if (token === 'ask') return jt('composer.runMode.ask', 'Ask');
    if (token === 'auto') return jt('composer.runMode.auto', 'Auto');
    if (token === 'plan') return jt('composer.runMode.plan', 'Plan');
    if (token === 'propose') return jt('composer.runMode.propose', 'Propose');
    return token.charAt(0).toUpperCase() + token.slice(1);
  }

  function executionLabel(value, jt) {
    const token = text(value).toLowerCase();
    if (token === 'local') return jt('chat.sessionRail.environment.local', 'Local');
    if (token === 'sandbox') return jt('chat.sessionRail.environment.sandbox', 'Sandbox');
    if (token === 'hosted') return jt('chat.sessionRail.environment.hosted', 'Hosted');
    return '';
  }

  const TASK_STATES = Object.freeze({
    running: ['running', 'active', 'in_progress', 'started', 'killing'],
    waiting: ['waiting', 'queued', 'pending', 'paused'],
    failed: ['failed', 'error', 'errored', 'timed_out'],
    attention: ['needs_attention', 'attention'],
    finished: ['completed', 'complete', 'finished', 'succeeded', 'success', 'done', 'cancelled', 'canceled', 'stopped'],
  });

  function taskPhase(state) {
    const token = text(state).toLowerCase();
    for (const phase of Object.keys(TASK_STATES)) {
      if (TASK_STATES[phase].includes(token)) return phase;
    }
    return 'unknown';
  }

  function taskPhaseLabel(phase, jt) {
    if (phase === 'running') return jt('chat.sessionRail.tasks.stateRunning', 'Running');
    if (phase === 'waiting') return jt('chat.sessionRail.tasks.stateWaiting', 'Waiting');
    if (phase === 'failed') return jt('chat.sessionRail.tasks.stateFailed', 'Failed');
    if (phase === 'attention') return jt('chat.sessionRail.tasks.stateAttention', 'Needs attention');
    if (phase === 'finished') return jt('chat.sessionRail.tasks.stateFinished', 'Finished');
    return jt('chat.sessionRail.state.unknown', 'Unknown');
  }

  /* A live run's state in words (an early end names its exit code); the task phase word when the run state is not one of them. */
  function liveStateWord(runState, exitCode, phase, jt) {
    switch (runState) {
      case 'building': return jt('runs.liveState.building', 'Building');
      case 'starting': return jt('runs.liveState.starting', 'Starting');
      case 'no_window': return jt('runs.liveState.no_window', 'No window yet');
      case 'running': return jt('runs.liveState.running', 'Running');
      case 'minimized': return jt('runs.liveState.minimized', 'Minimized');
      case 'stopping': return jt('runs.liveState.stopping', 'Stopping');
      case 'close_refused': return jt('runs.liveState.close_refused', 'Waiting to close');
      case 'build_failed': return jt('runs.liveState.build_failed', 'Build failed');
      case 'ended_early': {
        const word = jt('runs.liveState.ended_early', 'Ended early');
        return exitCode == null ? word : `${word} · ${jt('runs.liveExit', 'exit {code}', { code: exitCode })}`;
      }
      case 'closed': return jt('runs.liveState.closed', 'Closed');
      default: return taskPhaseLabel(phase, jt);
    }
  }

  function taskSourceLabel(kind, jt) {
    const token = text(kind);
    if (token === 'workspace_test') return jt('chat.sessionRail.tasks.sourceWorkspaceTest', 'Workspace tests');
    if (token === 'session_runtime') return jt('chat.sessionRail.tasks.sourceSessionRuntime', 'Session run');
    if (token === 'linked_chat_turn') return jt('chat.sessionRail.tasks.sourceLinkedChat', 'Linked chat');
    if (token === 'live_run') return jt('chat.sessionRail.tasks.sourceLiveRun', 'Live tab program');
    return jt('chat.sessionRail.tasks.sourceOther', 'Task');
  }

  function sectionTitle(key, jt) {
    switch (key) {
      case 'this_chat': return jt('sessionRail.environment', 'Environment');
      case 'context': return jt('chat.sessionRail.section.context', 'Context');
      case 'checklist': return jt('sessionRail.checklist', "Jenny's checklist");
      case 'outputs': return jt('sessionRail.outputs', 'Outputs');
      case 'changes': return jt('sessionRail.changes', 'Changes');
      default: return jt('sessionRail.backgroundTasks', 'Background tasks');
    }
  }

  function taskDot(phase) {
    if (phase === 'running') return { tone: 'active', pulse: true };
    if (phase === 'waiting') return { tone: 'pending', pulse: false };
    if (phase === 'failed') return { tone: 'error', pulse: false };
    if (phase === 'attention') return { tone: 'warn', pulse: false };
    return null;
  }

  /* mm:ss, or h:mm:ss past an hour: a running job's elapsed time. */
  function formatElapsed(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const hours = Math.floor(total / 3600);
    const pad = (value) => String(value).padStart(2, '0');
    const clock = `${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
    return hours > 0 ? `${hours}:${clock}` : clock;
  }

  const bareAddress = (url) => text(url).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/$/, '');

  /* ── Summary sections ────────────────────────────────────────────────── */

  /* Every builder returns { valueText, foldedValue?, parts?, dot?, rows, defaultOpen }. Environment's builder lives in
     the sections module. */

  /* Why Compact now is off, or ''. The chat must be idle and have something to compact (the meter's own rule:
     at least one message). */
  function summarizeOff(hub, jt) {
    if (hub.streaming === true) return jt('sessionRail.hub.waitForJenny', 'Wait for Jenny to finish');
    if (!(isObject(hub.seams) && hub.seams.compact === true)) return jt('sessionRail.hub.compactMissing', 'Compacting is not available here.');
    if (hub.compactPending === true) return jt('sessionRail.hub.compacting', 'Compacting…');
    if (hub.messageCount === 0) return jt('sessionRail.hub.compactTooShort', 'This chat is too short to compact.');
    return '';
  }

  /* The head is "{n}%" of the whole window with a small bar, amber from CONTEXT_WARNING_RATIO and red from the ring's
     danger point. Opened, one `context` row carries the projection for the Context table (its words, the auto-compact
     line, the table and the footer) and what the fallback draws while that lazy module is absent: "64% used",
     "about 20.5k / 32k", the bar and Compact now. Nothing used yet reads in one voice. */
  function buildContext(data, jt, extra) {
    const hub = isObject(extra.hub) ? extra.hub : {};
    const projection = contextPreview.withLive(contextPreview.project(data), hub.streaming === true ? hub.contextTable?.liveTokens : 0);
    const { used, capacity } = projection;
    const percent = used === null || !capacity ? null : contextPreview.formatPercent(used, capacity);
    let valueText;
    let meter = null;
    if (percent !== null) {
      valueText = percent;
      const severity = usageUtils.classifyContextSeverity(used / capacity);
      meter = { pct: Math.min(100, (used / capacity) * 100), tone: severity === 'danger' ? 'danger' : (severity ? 'warn' : '') };
    } else if (used !== null) {
      valueText = jt('chat.sessionRail.context.tokens', '{count} tokens', { count: formatTokens(used) });
    } else {
      valueText = data.status === 'unavailable' ? jt('chat.sessionRail.state.unavailable', 'Unavailable')
        : data.scope === 'next_send' ? jt('chat.sessionRail.state.checking', 'Checking…') : jt('chat.sessionRail.state.unknown', 'Unknown');
    }
    const rows = [];
    if (used === 0) {
      rows.push({ kind: 'note', key: 'empty', text: jt('sessionRail.hub.contextEmpty', 'Nothing used yet. It fills as you and Jenny talk.') });
    } else if (used !== null) {
      const reason = summarizeOff(hub, jt);
      rows.push({ kind: 'context', key: 'context', projection, running: hub.streaming === true, ui: isObject(hub.contextTable) ? hub.contextTable : null,
        usedText: percent === null ? '' : jt('chat.sessionRail.context.used', '{percent} used', { percent }), amountText: contextPreview.describeLine(projection),
        summarize: { disabled: Boolean(reason), reason,
          label: hub.compactPending === true ? jt('sessionRail.hub.compacting', 'Compacting…') : jt('sessionRail.hub.compactNow', 'Compact now') } });
    }
    return { valueText, parts: null, dot: null, meter, rows, defaultOpen: false };
  }

  // Context is built here; Environment by the lazy sections module (null while it is absent: not drawn).
  const builderOf = (key) => (key === 'context' ? buildContext : (key === 'this_chat' ? sectionsModule()?.buildEnvironment : null));

  function checkingSection(key, jt) {
    return { key, title: sectionTitle(key, jt), state: 'checking', stateWord: jt('chat.sessionRail.state.checking', 'Checking…'), valueText: jt('chat.sessionRail.state.checking', 'Checking…'), parts: null, dot: null, rows: [], defaultOpen: false, stale: false };
  }

  function unavailableSection(key, jt, state) {
    const word = state === 'not_applicable' ? jt('chat.sessionRail.state.notApplicable', 'Not applicable') : jt('chat.sessionRail.state.unavailable', 'Unavailable');
    return { key, title: sectionTitle(key, jt), state, stateWord: word, valueText: word, parts: null, dot: null, rows: [], defaultOpen: false, stale: false };
  }

  /* One summary section's view model from its wrapper. `extra`: { fullAuto, hub } for Environment and
     Context. A folded value (Environment's) is kept apart: the head shows it only while the section is folded. */
  function buildSection(key, wrapper, jt, extra) {
    if (!isObject(wrapper)) return checkingSection(key, jt);
    const state = text(wrapper.state);
    if (state === 'checking' && !(key === 'context' && wrapper.data?.scope === 'next_send')) return checkingSection(key, jt);
    if (state === 'available' || state === 'stale' || (key === 'context' && wrapper.data?.scope === 'next_send')) {
      if (!isObject(wrapper.data)) return unavailableSection(key, jt, 'unavailable');
      const builder = builderOf(key);
      if (typeof builder !== 'function') return null;
      const built = builder(wrapper.data, jt, isObject(extra) ? extra : {});
      const stale = state === 'stale';
      const withStale = (value) => (stale ? [value, jt('chat.sessionRail.state.stale', 'stale')].filter(Boolean).join(' · ') : value);
      return {
        key, title: sectionTitle(key, jt), state, stateWord: '', valueText: withStale(built.valueText),
        parts: built.parts, dot: stale ? null : built.dot, rows: built.rows, defaultOpen: built.defaultOpen, stale,
        meter: built.meter ? { ...built.meter, tone: stale ? '' : built.meter.tone } : null,
        ...(typeof built.foldedValue === 'string' ? { foldedValue: withStale(built.foldedValue) } : {}),
        ...(typeof built.foldedTag === 'string' && built.foldedTag ? { foldedTag: built.foldedTag } : {}),
        ...(built.foldedDot ? { foldedDot: built.foldedDot } : {}),
        ...(built.foldedMissing === true ? { foldedMissing: true } : {}),
      };
    }
    return unavailableSection(key, jt, state === 'not_applicable' ? 'not_applicable' : 'unavailable');
  }

  /* ── Jenny's checklist ───────────────────────────────────────────────── */

  /* One step's visual state. `now` only while the chat is actually streaming; an in-progress step of an idle chat
     reads `paused` (the old glowing dot pulsed "Now" forever after a turn stopped or errored). */
  function checklistState(state, streaming) {
    if (state === 'now') return streaming ? 'now' : 'paused';
    return CHECKLIST_STATES.includes(state) ? state : 'todo';
  }

  // The screen-reader state words, one per visual state (spec 2026-12-14 C1). Plain literals: the scanner
  // records a dynamic jt key as an error, so each state gets its own static call.
  const STEP_STATE_LABEL = Object.freeze({
    todo: (jt) => jt('sessionRail.stepState.todo', 'Not started'),
    now: (jt) => jt('sessionRail.stepState.now', 'In progress'),
    paused: (jt) => jt('sessionRail.stepState.paused', 'Paused'),
    done: (jt) => jt('sessionRail.stepState.done', 'Completed'),
  });

  /* The step list with its progress: a compact "{done}/{total}" head value plus the meter's percentage, the
     screen-reader full sentence, and the streaming flag the markup keys the active step's calm breathe on. */
  function buildChecklist(list, jt, streaming) {
    const live = streaming === true;
    const steps = (Array.isArray(list) ? list : []).filter((step) => isObject(step) && text(step.text)).slice(0, MAX_CHECKLIST_ROWS)
      .map((step) => ({ text: text(step.text), state: checklistState(step.state, live) }));
    if (!steps.length) return null;
    const total = steps.length;
    const done = steps.filter((step) => step.state === 'done').length;
    const allDone = done === total;
    const rows = steps.map((step, index) => ({
      kind: 'checklist_step', key: `step:${index}`, text: step.text, state: step.state,
      stateLabel: STEP_STATE_LABEL[step.state](jt),
    }));
    return { key: 'checklist', title: sectionTitle('checklist', jt), state: 'available', stateWord: '',
      valueText: jt('sessionRail.checklistFraction', '{done}/{total}', { done, total }),
      valueAria: jt('sessionRail.checklistDone', '{done} of {total} done', { done, total }),
      checklistMeter: { pct: Math.round((done / total) * 100), allDone }, streaming: live,
      parts: null, dot: null, rows, defaultOpen: true, stale: false };
  }

  /* Whether a section shows open in a built view model. */
  function isDisclosureOpen(vm, key) {
    return Boolean(vm.sections.find((entry) => entry.key === key)?.open);
  }

  /* Persisted disclosure where set, the section's default otherwise. */
  function resolveOpen(section, persisted, override) {
    if (override === true || override === false) return override;
    const persistKey = PERSIST_KEY[section.key];
    const value = persistKey && isObject(persisted) ? persisted[persistKey] : undefined;
    if (value === true || value === false) return value;
    return section.defaultOpen === true;
  }

  function safeCall(fn, sessionId) {
    if (typeof fn !== 'function') return null;
    try { return fn(sessionId); } catch (_error) { return null; }
  }

  /* The rail's whole view model.
       summary        the C2 summary, or null while checking / after a failed fetch
       status         'checking' | 'ready' | 'unavailable' (a failed fetch is unavailable)
       sessionId      the pane's session now; a summary for any other session reads as checking
       workspaceView  the persisted { disclosures, children_expanded }
       overrides      optimistic disclosure toggles not yet confirmed (key -> boolean)
       browser        the chat's browser { open, url, title }, or null (Background tasks lists it while open)
       fullAuto       full auto is armed for this chat (Environment shows the Full auto pill)
       hub            the controller's facts for the hub controls (see the top of this file) and `contextTable`, the
                      Context table's state for this column (renderer-context-table.js createTableUi().snapshot)
       getRunningRows (sessionId) -> [{ id, kind, label, detail, startedAt, canStop }]; absent: the summary's running items
       getFinishedCount (sessionId) -> number | null: the finished tasks the Runs page lists ("{count} finished")
       getChecklist   (sessionId) -> [{ text, state }]; absent: no checklist section */
  function buildRailViewModel({ summary, status = 'ready', sessionId = '', workspaceView = null, overrides = null, jt = defaultJt(), browser = null, fullAuto = false, hub = null, getRunningRows = null, getFinishedCount = null, getChecklist = null } = {}) {
    const belongs = isObject(summary) && text(summary.session_id) === text(sessionId) && text(sessionId) !== '';
    const view = isObject(workspaceView) ? workspaceView : {};
    const disclosures = isObject(view.disclosures) ? view.disclosures : {};
    const pending = isObject(overrides) ? overrides : {};
    const facts = isObject(hub) ? hub : {};
    const extra = { fullAuto: fullAuto === true, hub: facts };
    const parts = sectionsModule();
    const mainSections = ['this_chat', 'context'].map((key) => {
      if (belongs) return buildSection(key, summary[SUMMARY_FIELD[key]], jt, extra);
      return status === 'unavailable' ? unavailableSection(key, jt, 'unavailable') : checkingSection(key, jt);
    });
    // The Runs list answers with an array once it holds this chat's rows; until then (null) the summary's items stand in.
    const listed = typeof getRunningRows === 'function' ? safeCall(getRunningRows, sessionId) : null;
    const runs = !parts ? [] : (Array.isArray(listed) ? parts.normalizeRuns(listed) : (belongs ? parts.summaryRuns(summary.background_tasks, jt) : []));
    const sections = [...mainSections,
      belongs ? parts?.buildOutputs(summary.outputs, jt) : null, belongs ? parts?.buildChanges(summary.changes, jt) : null,
      parts?.buildBackgroundTasks(runs, browser, jt, safeCall(getFinishedCount, sessionId), facts, Array.isArray(listed)), buildChecklist(safeCall(getChecklist, sessionId), jt, facts.streaming === true)].filter(Boolean);
    return {
      sessionId: text(sessionId), status: belongs ? 'ready' : status,
      sections: sections.map((section) => {
        const open = resolveOpen(section, disclosures, pending[section.key]);
        return {
          ...section, open,
          ...(typeof section.foldedValue === 'string' && !open ? {
            valueText: section.foldedValue,
            ...(section.foldedTag ? { valueTag: section.foldedTag } : {}),
            ...(section.foldedDot && !section.stale ? { dot: section.foldedDot } : {}),
            ...(section.foldedMissing ? { valueMissing: true } : {}),
          } : {}),
        };
      }),
    };
  }

  /* What the rail icon should show, from a built view model: { tone: 'warn' } while Context is amber or red,
     { pulse: true } while at least one background task runs, else null. */
  function attentionOf(vm) {
    const sections = Array.isArray(vm?.sections) ? vm.sections : [];
    if (sections.some((section) => section.key === 'context' && section.meter?.tone)) return { tone: 'warn' };
    return sections.some((section) => section.key === 'running_now' && section.runningCount > 0) ? { pulse: true } : null;
  }

  // Row 237 F2: the worktree change between two summaries of one chat, as the session bar's event detail
  // ({ sessionId, status }), or null. The bar reads Git only on its own events, so the rail tells it what
  // it learns (gone, back, or the chat moved); a chat's first summary is the bar's own read.
  function worktreeChange(before, incoming, sessionId) {
    const key = (value) => {
      const data = value?.environment?.data;
      return data && typeof data === 'object' ? `${String(data.worktree_status || '').toLowerCase()}|${String(data.worktree_id || '')}` : '';
    };
    if (!before || before.session_id !== sessionId || key(before) === key(incoming)) return null;
    return { sessionId, status: key(incoming).split('|')[0] };
  }

  return {
    worktreeChange,
    CONTEXT_WARNING_RATIO,
    SECTION_KEYS,
    SUMMARY_KEYS,
    DISCLOSURE_KEYS,
    PERSIST_KEY,
    defaultJt,
    formatTokens,
    contextPercent,
    runModeLabel,
    executionLabel,
    taskPhase,
    taskPhaseLabel,
    taskSourceLabel,
    liveStateWord,
    sectionTitle,
    taskDot,
    formatElapsed,
    isDisclosureOpen,
    buildSection,
    buildRailViewModel,
    attentionOf,
    bareAddress,
    sections: sectionsModule,
  };
});
