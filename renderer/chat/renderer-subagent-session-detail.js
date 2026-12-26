/* renderer/chat/renderer-subagent-session-detail.js -- the helper's own session as a detail source for the monitor (row 257 2C, UMD).

   One detail renderer shows a helper from its live progress frames or, once it runs in the background (or has no frames in
   this chat), from its own helper session: `subagentControl.listHelpers` names the chat's helper sessions, `getHelperDetail`
   reads one. This module holds the pieces that need no DOM: the poller (shared with the linked chat's page), the mapping from
   a helper session to the monitor's child shape, the lookup from a delegation's child to its helper session, and the source
   a monitor controller keeps while it is open. Everything that comes from the session (title, prompt, steps, answer) is model
   text: it is returned as plain text and the view escapes it; only the answer and its notes go through the view's sanitized
   markdown. A finished foreground helper is read here too: its saved report keeps speaking, its own chat fills in the rest. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-subagent-monitor-model'), require('./tool-call-utils'));
    return;
  }
  root.rendererSubagentSessionDetail = factory(root.rendererSubagentMonitorModel || {}, root.toolCallUtils || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils, toolCallUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const POLL_MS = 1500;
  const MAX_POLL_MS = 10000;
  const LIST_DEBOUNCE_MS = 200;
  const MAX_DETAILS = 4;
  const MAX_MISSES = 8;
  const SETTLED_STATES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'needs_attention']);
  const STATUS_OF_STATE = { restart_paused: 'queued', queued: 'queued', running: 'running', stopping: 'stopping', completed: 'completed', failed: 'failed', cancelled: 'cancelled', interrupted: 'failed', needs_attention: 'failed' };

  // ---- Poller (also the linked chat page's read loop) --------------------------------------------------------

  // One read at a time (a request during a read queues exactly one more); polls only while wants() and visible(); reads once more
  // when wants() turns false while visible (the settle read); doubles the wait after each refused read up to maxMs and resets after
  // a good one; an answer that arrives after stop() is dropped. A result is "good" when it is an object with `ok === true`.
  function createDetailPoller({ read, wants, visible = () => true, setT, clearT, onResult, pollMs = POLL_MS, maxMs = MAX_POLL_MS } = {}) {
    let epoch = 0, timer = null, reading = false, again = false, wasWanting = false, misses = 0;
    const polling = () => Boolean(wants()) && Boolean(visible());
    const stopTimer = () => { if (timer) clearT(timer); timer = null; };

    function schedule() {
      if (!polling()) return stopTimer();
      if (!timer && !reading) timer = setT(() => { timer = null; if (polling()) void readNow(); }, Math.min(pollMs * 2 ** misses, maxMs));
      return undefined;
    }

    async function readNow() {
      if (reading) { again = true; return; }
      reading = true;
      const mine = epoch;
      let result;
      try { result = await read(); } catch (_error) { result = null; }
      if (mine !== epoch) return;
      reading = false;
      const good = result != null && result.ok === true;
      misses = good ? 0 : Math.min(misses + 1, MAX_MISSES);
      try { if (typeof onResult === 'function') onResult(result, good); } finally { // a throw while patching never ends the poll
        if (again) { again = false; void readNow(); } else schedule();
      }
    }

    function start() { wasWanting = polling(); void readNow(); }

    function sync() {
      const now = polling();
      if (!now && wasWanting && visible()) void readNow();
      wasWanting = now;
      schedule();
    }

    function stop() {
      epoch += 1;
      [reading, again, wasWanting, misses] = [false, false, false, 0];
      stopTimer();
    }

    return { start, sync, stop, readNow };
  }

  // ---- Mapping --------------------------------------------------------------------------------------------------

  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const isLive = (entry) => Boolean(entry) && !SETTLED_STATES.has(entry.state) && entry.state !== 'unknown';

  // JB-329: a helper paused by a restart, or now its own chat, changes only with an event, so it is not polled.
  const isPolled = (entry) => isLive(entry) && entry.state !== 'restart_paused' && entry.state !== 'promoted';

  function toMs(value) {
    if (Number.isFinite(value)) return value;
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  // The helper session a delegation's child runs as: by its work id, else by the delegate call and the child's place in it.
  function resolveHelperSession(child, monitor, helpers) {
    const list = (Array.isArray(helpers) ? helpers : []).filter((entry) => entry && typeof entry.helperSessionId === 'string' && entry.helperSessionId);
    const work = text(child && child.helperId, 120);
    const byWork = work ? list.find((entry) => entry.workId === work) : null;
    if (byWork) return byWork.state === 'promoted' ? '' : byWork.helperSessionId;
    const call = text(monitor && monitor.toolCallId, 200);
    const bySlot = call && child && Number.isFinite(child.ordinal)
      ? list.find((entry) => entry.toolCallId === call && entry.ordinal === child.ordinal) : null;
    return bySlot && bySlot.state !== 'promoted' ? bySlot.helperSessionId : '';
  }

  // A child the session should speak for: one moved to the background (its frames stopped), or one with no live binding and no
  // final report whose helper this chat's list knows.
  function wantsSession(child, helpers, hasLive) {
    if (!child) return false;
    if (child.status === 'background') return true;
    if (child.authoritative || !child.helperId) return false;
    const known = (Array.isArray(helpers) ? helpers : []).some((entry) => entry && entry.workId === child.helperId);
    return known && !(typeof hasLive === 'function' && hasLive(child.attemptId));
  }

  function stepsOf(detail) {
    return (Array.isArray(detail.steps) ? detail.steps : []).slice(0, 40).map((step) => {
      const tool = text(step && step.tool_name, 64);
      const status = text(step && step.status, 24);
      return { tool, display: toolCallUtils.getToolDisplayName?.(tool) || tool, ok: status !== 'failed' && status !== 'error', status };
    }).filter((step) => step.tool);
  }

  const whole = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const fullTranscript = (list) => modelUtils.normalizeTranscript(list, { entries: Infinity, note: 4000 });

  // The full entries when the detail has them; else one line per step, the newest call of a running helper in full.
  function transcriptFields(entry, steps) {
    if (Array.isArray(entry.transcript)) {
      return { transcript: fullTranscript(entry.transcript), transcriptDropped: whole(entry.transcriptDropped), transcriptDroppedFrom: 'start' };
    }
    const lines = modelUtils.transcriptEntries({ steps });
    const last = entry.lastCall ? fullTranscript([entry.lastCall])[0] : null;
    return { transcript: last ? [...lines.slice(0, -1), last] : lines, transcriptDropped: 0, transcriptDroppedFrom: 'start' };
  }

  function factsOf(entry) {
    const failure = entry.failure && typeof entry.failure === 'object'
      ? { kind: text(entry.failure.kind, 40), code: text(entry.failure.code, 40), message: text(entry.failure.message, 300), detail: text(entry.failure.detail, 400) } : null;
    const counts = Object.entries(entry.toolCounts && typeof entry.toolCounts === 'object' ? entry.toolCounts : {})
      .filter(([name, count]) => name && whole(count)).slice(0, 40);
    return { failure, lastNote: text(entry.lastNote, 4000), toolCounts: counts.length ? Object.fromEntries(counts) : null };
  }

  // A finished foreground helper: its saved report speaks, its own chat fills what the report cut or never had. An
  // empty field from the chat never overwrites a filled one.
  function fillReport(saved, own, full) {
    const partial = saved.status === 'completed' && own.status === 'partial';
    return {
      ...saved,
      helperSessionId: own.helperSessionId,
      attempt: own.attempt || saved.attempt,
      pruned: own.pruned || saved.pruned,
      ...(own.write ? { write: own.write, access: 'write' } : {}),
      approval: own.approval,
      prompt: own.prompt || saved.prompt, // the saved report never keeps the task's text, nor always its tokens
      usage: own.usage || saved.usage || null,
      answer: own.answer || saved.answer,
      answerTruncated: own.answer ? own.answerTruncated : saved.answerTruncated,
      failure: own.failure || saved.failure || null,
      lastNote: own.lastNote || saved.lastNote || '',
      toolCounts: own.toolCounts || saved.toolCounts || null,
      stepCount: Math.max(saved.stepCount || 0, own.stepCount),
      ...(own.transcript.length && ((full && !own.pruned) || !saved.transcript?.length)
        ? { transcript: own.transcript, transcriptDropped: own.transcriptDropped, transcriptDroppedFrom: own.transcriptDroppedFrom } : {}),
      ...(partial ? { status: 'partial', success: false, statusLabel: modelUtils.terminalCopy('', 'partial'), terminalCopy: modelUtils.terminalCopy('', 'partial'), tone: modelUtils.toneForStatus('partial') } : {}),
    };
  }

  // A foreground delegation that has its final report and whose helper this chat's list still has.
  function isSettledReport(child, helpers) {
    return Boolean(child && child.authoritative && child.helperId && child.status !== 'background' && child.source !== 'session')
      && helpers.some((entry) => entry && entry.workId === child.helperId && entry.state !== 'promoted');
  }

  // Row 257 Wave 4: where the helper writes and which approval it waits on, from its list row or its detail. Wave 5: and the
  // specialist it runs as, named by the id part of its stored reference (`project.reviewer` -> `reviewer`).
  const writeFacts = (entry) => ({
    ...(entry.write && typeof entry.write === 'object' ? { write: entry.write, access: 'write' } : {}),
    ...(typeof entry.specialistRef === 'string' && entry.specialistRef ? { specialist: text(entry.specialistRef.slice(entry.specialistRef.indexOf('.') + 1), 64) } : {}),
    ...(entry.copiedChat === true ? { copiedChat: true } : {}), // Wave 6: it started with a copy of the chat
    approval: entry.approval && typeof entry.approval === 'object' ? entry.approval : null,
  });

  // The monitor's child for one helper session. `base` is the delegation's child it overlays (its key, ordinal, access,
  // worktree and the rest stay); without it the child stands alone (key `session:<id>`).
  function childFromSession(detail, base = null, now = Date.now()) {
    const entry = detail && typeof detail === 'object' ? detail : {};
    const state = text(entry.state, 24) || 'unknown';
    const status = state === 'completed' && entry.partial === true ? 'partial' : (STATUS_OF_STATE[state] || 'running');
    const terminal = ['completed', 'partial', 'failed', 'cancelled'].includes(status);
    const paused = state === 'restart_paused';
    const reason = paused ? 'interrupted' : state === 'interrupted' || state === 'needs_attention' ? state : text(entry.terminalReason, 64);
    const named = { interrupted: () => jt('chat.subagentMonitor.sessionInterrupted', 'Interrupted'), needs_attention: () => jt('chat.subagentMonitor.sessionNeedsAttention', 'Needs attention') };
    const terminalCopy = named[reason] ? named[reason]() : modelUtils.terminalCopy(reason, status);
    const steps = stepsOf(entry);
    const started = toMs(entry.startedAt);
    const ended = toMs(entry.endedAt);
    const workId = text(entry.workId, 120) || (base && base.attemptId) || '';
    const prompt = entry.prompt && typeof entry.prompt.text === 'string' && entry.prompt.text.trim()
      ? `${entry.prompt.text}${entry.prompt.truncated === true ? '…' : ''}` : ((base && base.prompt) || '');
    const last = entry.lastStep && typeof entry.lastStep.summary === 'string' ? entry.lastStep.summary : '';
    const answered = typeof entry.answer === 'string' && entry.answer !== ''; // no answer of its own keeps the report's
    // `base` never lends its summary: a helper sent to the background saved text meant for the model there.
    return {
      ...(base || {}),
      key: (base && base.key) || `session:${entry.helperSessionId}`,
      label: text(entry.title, 120) || (base && base.label) || jt('chat.subagentMonitor.defaultHelper', 'helper'),
      ...writeFacts(entry),
      status, terminal, success: status === 'completed',
      statusLabel: entry.approval && !terminal ? jt('approval.block.waiting', 'Waiting for you') : paused || (status === 'cancelled' && reason === 'owner_stopped') ? terminalCopy : modelUtils.terminalCopy('', status),
      terminalCopy, terminalReason: reason, tone: modelUtils.toneForStatus(status),
      summary: last || jt('chat.subagentMonitor.working', 'Working on it.'),
      prompt,
      answer: answered ? entry.answer : ((base && base.answer) || ''),
      answerTruncated: answered ? entry.answerTruncated === true : base?.answerTruncated === true,
      steps, stepCount: Math.max(Number.isSafeInteger(entry.stepCount) ? entry.stepCount : 0, steps.length),
      ...transcriptFields(entry, steps), ...factsOf(entry), readFailed: false, activity: null,
      model: text(entry.model, 138) || (base && base.model) || '',
      provider: text(entry.provider, 96) || (base && base.provider) || '',
      reasoningEffort: text(entry.effort, 16) || (base && base.reasoningEffort) || '',
      usage: modelUtils.normalizeUsage(entry.usage) || (base && base.usage) || null,
      startedAt: started, updatedAt: ended || started,
      elapsedMs: started ? Math.max(0, (terminal ? (ended || now) : now) - started) : ((base && base.elapsedMs) || 0),
      attemptId: workId, helperId: workId, helperSessionId: text(entry.helperSessionId, 200),
      // Row 257 3D: which attempt of a followed-up helper this is (1 for the first), and whether its transcript was pruned.
      attempt: Number.isSafeInteger(entry.attempt) && entry.attempt > 0 ? entry.attempt : 1,
      pruned: entry.pruned === true, endedAt: ended,
      background: entry.background === true, source: 'session', sessionState: state,
      stopping: status === 'stopping', uncertain: false,
      canStop: !terminal && entry.background === true, canMessage: !paused && !terminal && status !== 'stopping', canPromote: false,
      controlRef: '', stopReason: '', messageReason: '', authoritative: terminal,
    };
  }

  // A one-child monitor model for a helper with no delegation in this chat's messages (the fields the page reads).
  function monitorFromChild(child) {
    const copy = child.terminal ? child.terminalCopy : child.statusLabel;
    return {
      key: child.key, toolCallId: '', status: child.status, tone: child.tone, terminal: child.terminal, authoritative: child.terminal,
      detailsUnavailable: false, children: [child], childCount: 1, partialUsage: false, completedCount: child.status === 'completed' ? 1 : 0,
      runningCount: child.terminal ? 0 : 1, parentStateKey: child.terminal ? 'done' : 'waiting', totalSteps: child.stepCount || 0,
      totalTokens: Number.isSafeInteger(child.usage && child.usage.total_tokens) ? child.usage.total_tokens : null,
      selected: child, selectedKey: child.key, elapsedMs: child.elapsedMs || 0, usage: child.usage || null,
      parentState: copy, summaryLabel: child.label, statusCopy: copy,
    };
  }

  // What Stop on one helper session said, in words. `entry` is that helper's outcome from stopBackground.
  function stopOutcomeText(entry) {
    const kind = entry && entry.outcome;
    if (kind === 'stopped') return jt('chat.subagentMonitor.sessionStopped', 'Helper stopped.');
    if (kind === 'stopping') return jt('chat.subagentMonitor.stopping', 'Stopping…');
    if (kind === 'already_finished') return jt('chat.subagentMonitor.alreadyFinished', 'That helper already finished.');
    const reason = entry && entry.reason === 'disabled' ? jt('chat.subagentMonitor.background.reasonDisabled', 'stopping is turned off')
      : entry && entry.reason === 'not_found' ? jt('chat.subagentMonitor.background.reasonNotFound', 'no longer running')
        : jt('chat.subagentMonitor.background.reasonOther', 'could not be stopped');
    return jt('chat.subagentMonitor.sessionNotStopped', 'Not stopped: {reason}.', { reason });
  }

  // ---- The source one open monitor keeps ----------------------------------------------------------------------

  // Reads the chat's helper list once per attach (again, debounced, on control events naming the chat), reads the selected
  // helper's detail while it is live and the pane is visible, and lays that detail over the selected child.
  function createSessionSource(options = {}) {
    const windowRef = options.windowRef || globalThis;
    const decorate = typeof options.decorate === 'function' ? options.decorate : (child) => child; // the controls' receipts and notice
    const getSessionId = typeof options.getSessionId === 'function' ? () => String(options.getSessionId() || '').trim() : () => '';
    const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
    const onListRefresh = typeof options.onListRefresh === 'function' ? options.onListRefresh : () => {}; // 3D: a new list makes the Follow up previews stale
    const hasLive = typeof options.hasLive === 'function' ? options.hasLive : () => false;
    const wantsTranscript = typeof options.wantsTranscript === 'function' ? () => options.wantsTranscript() === true : () => false;
    const visible = typeof options.visible === 'function' ? options.visible : () => true;
    const log = typeof options.appendClientLog === 'function' ? options.appendClientLog : () => {};
    const setT = (fn, ms) => windowRef.setTimeout(fn, ms);
    const clearT = (id) => windowRef.clearTimeout(id);
    const bridge = () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;

    let helpers = [], helpersFor = '', listSeq = 0, attached = false, off = null, listTimer = null;
    let watching = '', poller = null, liveSeen = false, disposed = false;
    const details = new Map(); // helperSessionId -> the last good getHelperDetail `helper`
    const signatures = new Map(); // helperSessionId -> that detail as JSON, to skip a repaint for an unchanged poll
    const stopping = new Set();
    const transcribed = new Set(); // details whose last read carried the transcript: a later read without it leaves it stale
    const failed = new Set(); // helpers whose read failed with nothing read before, or without the transcript it asked for
    let asked = ''; // the helper read once more for its transcript

    function forget(id) {
      details.delete(id); signatures.delete(id); transcribed.delete(id); failed.delete(id);
    }

    // A read without the transcript keeps the one already held, once the helper is done: a running one's has moved on.
    function remember(id, entry) {
      const held = details.get(id);
      let next = entry;
      if (Array.isArray(entry.transcript)) transcribed.add(id);
      else {
        transcribed.delete(id);
        if (held && Array.isArray(held.transcript) && !isLive(held) && !isLive(entry)) next = { ...entry, transcript: held.transcript, transcriptDropped: held.transcriptDropped };
      }
      details.delete(id);
      details.set(id, next);
      failed.delete(id);
      if (details.size > MAX_DETAILS) forget(details.keys().next().value);
      return next;
    }

    const request = (sessionId, id) => ({ sessionId, helperSessionId: id, ...(wantsTranscript() ? { transcript: true } : {}) });
    const lacksTranscript = (id) => wantsTranscript() && !transcribed.has(id) && !Array.isArray(details.get(id)?.transcript);
    // What the page shows could not be read: the whole chat, or the transcript its tab asks for.
    const showsFailure = (id) => failed.has(id) && (!details.has(id) || lacksTranscript(id));
    // Failed, nothing to show and nothing running: only retry() reads it again.
    const gaveUp = (id) => failed.has(id) && !details.has(id) && !isLive(known().find((row) => row.helperSessionId === id));

    async function refreshList() {
      const api = bridge();
      const sessionId = getSessionId();
      if (disposed || !attached || !sessionId || typeof (api && api.listHelpers) !== 'function') return;
      const seq = ++listSeq;
      const res = await Promise.resolve().then(() => api.listHelpers({ sessionId })).catch(() => null);
      if (disposed || !attached || seq !== listSeq || sessionId !== getSessionId()) return;
      if (!res || res.ok !== true || !Array.isArray(res.helpers)) { log('WARN', 'subagent_session.list_failed', { reason: String((res && res.reason) || 'unavailable').slice(0, 40) }); return; }
      helpers = res.helpers.filter((entry) => entry && typeof entry.helperSessionId === 'string' && entry.helperSessionId);
      helpersFor = sessionId;
      onListRefresh(helpers);
      for (const row of helpers) {
        if (row.state !== 'promoted') continue;
        if (watching === row.helperSessionId) stopWatch();
        forget(row.helperSessionId);
      }
      onChange();
    }

    function onEvent(event) {
      const named = event && (event.sessionId || (event.binding && event.binding.sessionId));
      if (!event || (named && named !== getSessionId())) return; // an event that names no chat cannot be ruled out
      if (listTimer !== null) clearT(listTimer);
      listTimer = setT(() => { listTimer = null; void refreshList(); if (poller && !gaveUp(watching)) void poller.readNow(); }, LIST_DEBOUNCE_MS);
    }

    function attach() {
      if (attached || disposed) return;
      attached = true;
      const api = bridge();
      if (typeof (api && api.onChanged) === 'function') off = api.onChanged(onEvent);
      void refreshList();
    }

    function stopWatch() {
      if (poller) poller.stop();
      poller = null; watching = ''; liveSeen = false; asked = '';
    }

    function detach() {
      if (typeof off === 'function') { try { off(); } catch (_error) { /* advisory */ } }
      off = null;
      if (listTimer !== null) clearT(listTimer);
      listTimer = null;
      listSeq += 1;
      stopWatch();
      attached = false; helpers = []; helpersFor = '';
      details.clear(); signatures.clear(); stopping.clear(); transcribed.clear(); failed.clear();
    }

    const known = () => (helpersFor === getSessionId() ? helpers : []);
    const targetOf = (model) => {
      const child = model && model.selected;
      if (!child) return '';
      if (child.source === 'session' && child.helperSessionId) {
        return known().some(row => row.helperSessionId === child.helperSessionId && row.state === 'promoted') ? '' : child.helperSessionId;
      }
      return wantsSession(child, known(), hasLive) || isSettledReport(child, known()) ? resolveHelperSession(child, model, known()) : '';
    };

    // The model with its selected child spoken for by the helper session, when this source holds that session's detail.
    function overlay(model, now = Date.now()) {
      if (!model || !Array.isArray(model.children) || !model.selectedKey) return model;
      const selected = model.children.find((child) => child.key === model.selectedKey);
      if (!selected || selected.source === 'session') return model;
      const id = resolveHelperSession(selected, model, known());
      const speaks = wantsSession(selected, known(), hasLive);
      const settled = !speaks && isSettledReport(selected, known());
      const entry = id && (speaks || settled) ? details.get(id) : null;
      const row = entry || !id ? null : known().find((item) => item.helperSessionId === id);
      const readFailed = Boolean(id) && (speaks || settled) && showsFailure(id);
      // A child its own frames still speak for only takes the write facts and the specialist of its row.
      if (!entry && !readFailed && !(row && (row.write || row.approval || row.specialistRef || row.copiedChat))) return model;
      let merged;
      if (!entry) merged = { ...selected, helperSessionId: id, ...(row ? writeFacts(row) : {}) };
      else if (settled) merged = fillReport(selected, childFromSession(entry, selected, now), Array.isArray(entry.transcript));
      else merged = decorate(childFromSession(entry, selected, now));
      if (readFailed) merged.readFailed = true;
      const children = model.children.map((child) => (child === selected ? merged : child));
      return { ...model, children, selected: merged, terminal: children.every((child) => child.terminal), runningCount: children.filter((child) => !child.terminal).length };
    }

    function start(id) {
      const api = bridge();
      const sessionId = getSessionId();
      poller = createDetailPoller({
        read: () => (typeof (api && api.getHelperDetail) === 'function' ? api.getHelperDetail(request(sessionId, id)) : null),
        wants: () => { const entry = details.get(id); return entry ? isPolled(entry) : !gaveUp(id); },
        visible: () => attached && visible(),
        setT, clearT,
        onResult: (res, good) => {
          if (sessionId !== getSessionId()) return;
          if (!good || !res.helper || res.helper.helperSessionId !== id) {
            if ((!details.has(id) || lacksTranscript(id)) && !failed.has(id)) { failed.add(id); onChange(); }
            return;
          }
          if (isPolled(res.helper)) liveSeen = true;
          const had = details.has(id);
          const sig = JSON.stringify(remember(id, res.helper)), same = had && signatures.get(id) === sig;
          signatures.set(id, sig);
          if (transcribed.has(id)) asked = '';
          if (!same) onChange(); // a poll that found nothing new repaints nothing
        },
      });
      if (visible()) poller.start(); else poller.sync(); // a hidden pane reads nothing until it is shown (poke)
    }

    // After every paint: follow the selected helper (a new one starts a read loop; a settled one gets its one settle read).
    function sync(model) {
      if (disposed || !attached) return;
      const id = targetOf(model);
      if (id !== watching) { stopWatch(); watching = id; if (id) start(id); return; }
      if (!poller) return;
      const entry = details.get(watching);
      if (!wantsTranscript()) asked = '';
      else if (entry && !transcribed.has(watching)) {
        // The Transcript tab opened on a detail read without it: read once now.
        if (asked !== watching && visible()) { asked = watching; void poller.readNow(); }
        if (!isPolled(entry)) return; // stopping the poller here would drop that read
      }
      if (gaveUp(watching)) { poller.stop(); return; }
      if (entry && !isPolled(entry)) {
        if (liveSeen) { liveSeen = false; poller.sync(); } else poller.stop();
        return;
      }
      poller.sync();
    }

    // The pane became visible again: catch up now instead of at the next tick.
    function poke() { if (poller && visible() && !gaveUp(watching)) void poller.readNow(); }

    // Try again, after a failed read.
    function retry() {
      if (!poller) return;
      failed.delete(watching);
      asked = '';
      void poller.readNow();
      onChange();
    }

    // Reads one helper's detail for a monitor that stands on its own session (no delegation in the chat's messages).
    async function load(id) {
      const api = bridge();
      const sessionId = getSessionId();
      if (!id || !sessionId || typeof (api && api.getHelperDetail) !== 'function') return null;
      const res = await Promise.resolve().then(() => api.getHelperDetail(request(sessionId, id))).catch(() => null);
      if (!res || res.ok !== true || !res.helper || res.helper.helperSessionId !== id || sessionId !== getSessionId()) return null;
      return remember(id, res.helper);
    }

    const childFor = (id, now) => (details.has(id) ? { ...decorate(childFromSession(details.get(id), null, now)), readFailed: showsFailure(id) } : null);

    // Stop one background helper by its session; resolves to the words for the outcome.
    async function stopHelper(child) {
      const api = bridge();
      const id = child && child.helperSessionId;
      const sessionId = getSessionId();
      if (!id || !sessionId || stopping.has(id) || typeof (api && api.stopBackground) !== 'function') return stopOutcomeText({ outcome: 'refused', reason: 'unavailable' });
      stopping.add(id);
      const res = await Promise.resolve().then(() => api.stopBackground({ sessionId, helperSessionIds: [id] })).catch(() => null);
      stopping.delete(id);
      const answered = res && Array.isArray(res.outcomes) ? res.outcomes.find((entry) => entry && entry.helperSessionId === id) : null;
      const outcome = answered || { outcome: 'refused', reason: (res && res.reason) || 'unavailable' }; // an answer that names no outcome counts as refused
      if (!disposed && attached) { void refreshList(); if (poller) void poller.readNow(); }
      return stopOutcomeText(outcome);
    }

    function dispose() { detach(); disposed = true; }

    return { attach, detach, dispose, overlay, sync, poke, retry, load, childFor, stopHelper, refreshList, isAttached: () => attached, helpers: () => known().slice() };
  }

  return {
    POLL_MS, createDetailPoller, createSessionSource, childFromSession, monitorFromChild, resolveHelperSession,
    stopOutcomeText, wantsSession, isLive,
  };
});
