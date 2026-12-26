/* renderer/chat/renderer-subagent-helpers-list.js -- the Helpers list page: one row per logical helper, grouped Needs you / Working /
   Finished (row 257 2B, D18 A, UMD). Loaded lazily by the rail; the monitor activity re-exports its renderer. The projection and the
   markup are pure; createHelpersList owns the runtime reads (listHelpers), the per-row Stop outcomes and the click handling. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/string-utils'), require('../inventory/action-button'), require('./renderer-subagent-monitor-model'),
      require('./renderer-session-rail-model'), () => require('./renderer-subagent-background-list'), require('./tool-call-utils')
    );
    return;
  }
  root.rendererSubagentHelpersList = factory(root.stringUtils, root.inventoryActionButton, root.rendererSubagentMonitorModel || {},
    root.rendererSessionRailModel || {}, () => root.rendererSubagentBackgroundList || null, root.toolCallUtils || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, modelUtils, railModel, backgroundModule, toolCallUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = stringUtils.escapeHtml;

  const FINISHED_CAP = 6;
  const MAX_RUNTIME_ROWS = 64;
  const DETAIL_MAX = 120;
  const TICK_MS = 30000; // the elapsed clock moves in 30 s steps: the markup is stable between them
  const REFRESH_DEBOUNCE_MS = 200;
  const REAL_WORK_ID = /^childwork_[0-9a-f]{64}$/;
  const RUNTIME_LIVE = new Set(['queued', 'running', 'stopping']);
  const needsOwner = (state) => state === 'needs_attention' || state === 'restart_paused';
  const RUNTIME_DONE = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
  const NEEDS_YOU = new Set(['needs_attention', 'waiting_approval', 'awaiting_approval', 'waiting_for_approval']);
  const FOCUS_ATTRS = ['data-subagent-list-open', 'data-subagent-list-chat', 'data-subagent-list-fold', 'data-subagent-list-more',
    'data-subagent-background-stop', 'data-subagent-background-stop-all', 'data-subagent-launch-open', 'data-subagent-list-earlier'];

  const toMs = (value) => {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
    const parsed = typeof value === 'string' && value ? Date.parse(value) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  const firstLine = (text) => String(text == null ? '' : text).split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  function tidy(text) {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return flat.length > DETAIL_MAX ? `${flat.slice(0, DETAIL_MAX - 1).trimEnd()}…` : flat;
  }
  const callKeyOf = (row) => (row.toolCallId && Number(row.ordinal) > 0 ? `${row.toolCallId}|${Number(row.ordinal)}` : '');
  const untitled = () => jt('chat.subagentMonitor.background.untitled', 'Untitled helper');

  // ---- Projection ---------------------------------------------------------

  function runtimeStatus(rt, latest) {
    if (rt.state === 'completed' && (rt.partial === true || latest?.status === 'partial')) return modelUtils.terminalCopy('', 'partial');
    if (rt.state === 'needs_attention') return jt('chat.attentionInbox.title', 'Needs you');
    if (rt.state === 'interrupted' || rt.state === 'restart_paused') return jt('chat.subagentMonitor.sessionInterrupted', 'Interrupted');
    if (rt.state === 'unknown') return jt('chat.sessionRail.state.unknown', 'Unknown');
    return modelUtils.terminalCopy ? modelUtils.terminalCopy(rt.terminalReason, rt.state) : String(rt.state);
  }

  // Which group a logical helper belongs to, and how it reads. The runtime record, when there is one, knows what the helper is
  // doing now; a chat's message row is what the card and the live frames say.
  function classify(latest, rt) {
    if (rt && rt.state === 'promoted' && rt.promotedChatId) return { group: 'finished', live: false, statusLabel: jt('chat.subagentMonitor.list.openedAsChat', 'Opened as a chat') };
    // Row 257 Wave 4: an approval it waits on, or edits on its own copy the owner has not dealt with.
    if (rt && rt.approval) return { group: 'needsYou', live: true, statusLabel: jt('approval.block.waiting', 'Waiting for you') };
    if (rt && rt.write && rt.write.needsAttention === true) return { group: 'needsYou', live: false, statusLabel: jt('chat.subagentMonitor.list.editsWait', 'Edits to review'), failed: rt.state === 'failed' };
    if (rt && needsOwner(rt.state)) return { group: 'needsYou', live: true, statusLabel: runtimeStatus(rt) };
    if (rt && RUNTIME_LIVE.has(rt.state)) return { group: 'working', live: true, statusLabel: latest && latest.stopping ? jt('chat.subagentMonitor.stopping', 'Stopping…') : runtimeStatus(rt) };
    if (rt && RUNTIME_DONE.has(rt.state)) return { group: 'finished', live: false, statusLabel: runtimeStatus(rt, latest), failed: rt.state === 'failed' };
    if (!latest) return { group: 'finished', live: false, statusLabel: runtimeStatus(rt || { state: 'unknown' }) };
    if (NEEDS_YOU.has(latest.status)) return { group: 'needsYou', live: true, statusLabel: jt('chat.attentionInbox.title', 'Needs you') };
    if (latest.live || latest.status === 'background') return { group: 'working', live: true, statusLabel: String(latest.statusLabel || '') };
    return { group: 'finished', live: false, statusLabel: String(latest.statusLabel || ''), failed: latest.failed === true };
  }

  // The runtime's last step, with its tool named as the transcript's rows name it ("Git Diff", not git_diff).
  function stepText(step) {
    if (!step || typeof step !== 'object') return '';
    const tool = String(step.tool || '');
    const summary = String(step.summary || '');
    if (!tool || (summary && summary !== tool && !summary.startsWith(`${tool} `))) return summary;
    const name = toolCallUtils.getToolDisplayName?.(tool) || tool;
    return summary ? name + summary.slice(tool.length) : name;
  }

  function buildRow(messages, rt, outcomes) {
    const latest = messages.length ? messages[messages.length - 1] : null;
    const kind = classify(latest, rt);
    const helperSessionId = rt ? rt.helperSessionId : '';
    const startedAt = (rt && toMs(rt.startedAt)) || (latest ? Number(latest.startedAtMs) || 0 : 0);
    const endedAt = kind.live ? 0 : (rt && toMs(rt.endedAt)) || (latest ? Number(latest.endedAtMs) || 0 : 0);
    const step = stepText(rt && rt.lastStep);
    const entry = helperSessionId && outcomes ? (typeof outcomes.get === 'function' ? outcomes.get(helperSessionId) : outcomes[helperSessionId]) : null;
    return {
      key: helperSessionId || `${latest.delegationKey}:${latest.childKey}`,
      id: latest ? latest.id : `session:${helperSessionId}`,
      title: firstLine(latest ? latest.label : rt.title) || firstLine(rt && rt.title) || (latest ? String(latest.childKey || '') : '') || untitled(),
      statusLabel: kind.statusLabel,
      detail: tidy(step || (latest ? latest.summary : '')),
      model: String((rt && rt.model) || (latest && latest.model) || ''),
      startedAt, endedAt,
      background: Boolean((rt && rt.background === true) || (latest && latest.status === 'background')),
      helperSessionId,
      delegationKey: latest ? latest.delegationKey : '',
      childKey: latest ? latest.childKey : '',
      attempts: messages.map((m) => ({ attemptId: String(m.attemptId || ''), status: String(m.status || ''), startedAt: Number(m.startedAtMs) || 0 })),
      outcome: entry && entry.outcome ? entry : null,
      live: kind.live,
      failed: kind.failed === true,
      stopping: Boolean((latest && latest.stopping) || (rt && rt.state === 'stopping')),
      terminalReason: String((rt && rt.terminalReason) || (latest && latest.terminalReason) || ''),
      promotedChatId: rt && rt.state === 'promoted' && rt.promotedChatId ? String(rt.promotedChatId) : '',
      group: kind.group,
      // Row 257 3D: a followed-up helper is one row, its newest attempt; the older attempts hang off it as `earlier`.
      chainId: rt && typeof rt.helperId === 'string' ? rt.helperId : '',
      attempt: rt && Number.isSafeInteger(rt.attempt) && rt.attempt > 1 ? rt.attempt : 0,
      earlier: [],
    };
  }

  // One Row per logical helper across attempts, runtime-only rows included. O(n) over the message rows and at most 64 runtime rows.
  function projectHelpers({ messageRows, runtimeRows, live } = {}) {
    const runtime = (Array.isArray(runtimeRows) ? runtimeRows : []).filter((row) => row && typeof row.helperSessionId === 'string' && row.helperSessionId).slice(0, MAX_RUNTIME_ROWS);
    const byWork = new Map();
    const byCall = new Map();
    for (const rt of runtime) {
      if (rt.workId && !byWork.has(rt.workId)) byWork.set(rt.workId, rt);
      const call = callKeyOf(rt);
      if (call && !byCall.has(call)) byCall.set(call, rt);
    }
    const groups = new Map();
    for (const message of Array.isArray(messageRows) ? messageRows : []) {
      if (!message) continue;
      const real = REAL_WORK_ID.test(message.helperId || '') ? message.helperId : '';
      const call = callKeyOf(message);
      const rt = (real && byWork.get(real)) || (call && byCall.get(call)) || null;
      const key = rt ? `s:${rt.helperSessionId}` : real ? `w:${real}` : call ? `t:${call}` : `m:${message.delegationKey}:${message.childKey}`;
      if (!groups.has(key)) groups.set(key, { messages: [], rt, key });
      groups.get(key).messages.push(message);
    }
    for (const rt of runtime) if (!groups.has(`s:${rt.helperSessionId}`)) groups.set(`s:${rt.helperSessionId}`, { messages: [], rt, key: `s:${rt.helperSessionId}` });
    const out = { needsYou: [], working: [], finished: [] };
    const outcomes = live && live.outcomes;
    const rowOf = (group) => {
      const messages = group.messages.map((m, index) => ({ m, index })).sort((a, b) => (Number(a.m.startedAtMs) || 0) - (Number(b.m.startedAtMs) || 0) || a.index - b.index).map((item) => item.m);
      return buildRow(messages, group.rt, outcomes);
    };
    // Row 257 3D: the attempts of one followed-up helper share a helperId; the newest is the row, the others are its `earlier` attempts.
    // A promoted helper, and a row with no helperId (older data), stay their own rows.
    const chains = new Map();
    for (const group of groups.values()) {
      const rt = group.rt;
      if (!rt || !rt.helperId || rt.state === 'promoted') continue;
      if (!chains.has(rt.helperId)) chains.set(rt.helperId, []);
      chains.get(rt.helperId).push(group);
    }
    const newest = (a, b) => (Number(b.rt.attempt) || 1) - (Number(a.rt.attempt) || 1) || toMs(b.rt.startedAt) - toMs(a.rt.startedAt);
    const older = new Map(); // newest group -> its older groups
    for (const chain of chains.values()) {
      if (chain.length < 2) continue;
      chain.sort(newest);
      older.set(chain[0], chain.slice(1));
      for (const group of chain.slice(1)) groups.delete(group.key);
    }
    for (const group of groups.values()) {
      const row = rowOf(group);
      row.earlier = (older.get(group) || []).map(rowOf);
      out[row.group].push(row);
    }
    const byStart = (a, b) => b.startedAt - a.startedAt || (a.key < b.key ? -1 : 1);
    out.needsYou.sort(byStart);
    out.working.sort(byStart);
    out.finished.sort((a, b) => (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt) || (a.key < b.key ? -1 : 1));
    return out;
  }

  // ---- Markup -------------------------------------------------------------

  function outcomeText(entry) {
    if (entry.outcome === 'stopped') return jt('chat.subagentMonitor.stopped', 'Stopped');
    if (entry.outcome === 'stopping') return jt('chat.subagentMonitor.stopping', 'Stopping…');
    if (entry.outcome === 'already_finished') return jt('chat.subagentMonitor.list.alreadyFinished', 'Already finished');
    const bg = backgroundModule();
    const reason = bg && typeof bg.reasonText === 'function' ? bg.reasonText(entry.reason) : String(entry.reason || '');
    return jt('chat.subagentMonitor.list.notStopped', 'Not stopped: {reason}', { reason });
  }

  const formatClock = (ms) => (railModel.formatElapsed || modelUtils.formatElapsed || ((value) => String(value)))(ms);
  function elapsedOf(row, now) {
    if (!row.startedAt) return '';
    if (row.live) return formatClock(Math.floor(Math.max(0, now - row.startedAt) / TICK_MS) * TICK_MS);
    return row.endedAt > row.startedAt ? formatClock(row.endedAt - row.startedAt) : '';
  }

  function dotHtml(row) {
    if (row.group === 'needsYou') return '<span class="status-dot status-dot--warn" aria-hidden="true"></span>';
    if (row.live) return '<span class="status-dot status-dot--active session-rail-dot-pulse" aria-hidden="true"></span>';
    if (row.failed && row.terminalReason !== 'owner_stopped') return '<span class="status-dot status-dot--error" aria-hidden="true"></span>';
    return '';
  }

  function rowHtml(row, ctx) {
    if (row.promotedChatId) {
      return `<div class="session-rail-job helpers-row" data-job-state="done" data-subagent-helper-row="${escapeHtml(row.id)}">${actionButton({
        plain: true, className: 'session-rail-fact session-rail-row helpers-row-open', title: row.title, dataset: { 'subagent-list-chat': row.promotedChatId },
        trustedHtml: `<span class="session-rail-icon"></span><span class="helpers-row-text"><span class="session-rail-ellip helpers-row-title">${escapeHtml(row.title)}</span>`
          + `<span class="helpers-row-meta"><span class="session-rail-ellip">${escapeHtml(row.statusLabel)}</span></span></span>`,
      })}</div>`;
    }
    const attemptNo = row.attempt > 1 ? row.attempt : row.attempts.length;
    const attempt = attemptNo > 1 ? jt('chat.subagentMonitor.list.attemptN', 'Attempt {n}', { n: attemptNo }) : '';
    const parts = [row.outcome ? outcomeText(row.outcome) : row.statusLabel, row.background && row.live ? jt('chat.subagentMonitor.background.promote', 'Background') : '', attempt, row.detail, modelUtils.shownModel?.(row.model)]
      .filter(Boolean).join(' · ');
    const elapsed = elapsedOf(row, ctx.now);
    const clock = elapsed ? `<span class="helpers-row-elapsed">${escapeHtml(parts ? ` · ${elapsed}` : elapsed)}</span>` : '';
    const stop = row.background && row.live && row.helperSessionId && ctx.canStop
      ? actionButton({
        plain: true, className: 'helpers-row-stop', label: jt('chat.subagentMonitor.background.stop', 'Stop'), disabled: ctx.busy || row.stopping,
        ariaLabel: jt('chat.subagentMonitor.background.stopAria', 'Stop background helper: {title}', { title: row.title }),
        title: jt('chat.subagentMonitor.background.stopTitle', 'Stop only this helper'), dataset: { 'subagent-background-stop': row.helperSessionId },
      }) : '';
    return `<div class="session-rail-job helpers-row" data-job-state="${row.live ? 'running' : 'done'}" data-subagent-helper-row="${escapeHtml(row.id)}">${actionButton({
      plain: true, className: 'session-rail-fact session-rail-row helpers-row-open', title: row.title, dataset: { 'subagent-list-open': row.id },
      trustedHtml: `<span class="session-rail-icon">${dotHtml(row)}</span><span class="helpers-row-text">`
        + `<span class="session-rail-ellip helpers-row-title">${escapeHtml(row.title)}</span>`
        + `<span class="helpers-row-meta"><span class="session-rail-ellip">${escapeHtml(parts)}</span>${clock}</span></span>`,
    })}${stop}</div>${earlierHtml(row, ctx)}`;
  }

  // Row 257 3D: "Earlier attempts (n)" under a followed-up helper's row; each earlier attempt is a row of its own that opens its detail.
  function endedText(ms) {
    if (!ms) return '';
    try { return new Intl.DateTimeFormat(globalThis.jennyI18n?.tag?.(), { dateStyle: 'short', timeStyle: 'short' }).format(ms); } catch (_error) { return ''; }
  }
  function earlierHtml(row, ctx) {
    if (!row.earlier || !row.earlier.length) return '';
    // Open when the owner opened it, or when the attempt shown is one of them, unless the owner closed it since.
    const open = !ctx.earlierClosed.has(row.chainId)
      && (ctx.earlierOpen.has(row.chainId) || row.earlier.some((prior) => prior.id === ctx.selectedId));
    const toggle = actionButton({
      plain: true, className: 'helpers-more helpers-earlier-toggle', ariaExpanded: open, dataset: { 'subagent-list-earlier': row.chainId },
      label: jt('chat.subagentMonitor.followUp.earlierAttempts', 'Earlier attempts ({count})', { count: row.earlier.length }),
    });
    const items = open ? row.earlier.map((prior) => {
      const meta = [prior.statusLabel, endedText(prior.endedAt)].filter(Boolean).join(' · ');
      const name = jt('chat.subagentMonitor.list.attemptN', 'Attempt {n}', { n: prior.attempt || 1 });
      return `<div class="session-rail-job helpers-row helpers-earlier-row" data-job-state="done" data-subagent-helper-row="${escapeHtml(prior.id)}">${actionButton({
        plain: true, className: 'session-rail-fact session-rail-row helpers-row-open', title: `${row.title} · ${name}`, attrs: { 'aria-current': prior.id === ctx.selectedId }, dataset: { 'subagent-list-open': prior.id },
        trustedHtml: `<span class="session-rail-icon">${dotHtml(prior)}</span><span class="helpers-row-text"><span class="session-rail-ellip helpers-row-title">${escapeHtml(name)}</span>`
          + `<span class="helpers-row-meta"><span class="session-rail-ellip">${escapeHtml(meta)}</span></span></span>`,
      })}</div>`;
    }).join('') : '';
    return `<div class="helpers-earlier">${toggle}${items}</div>`;
  }

  const rowsHtml = (rows, ctx) => rows.map((row) => rowHtml(row, ctx)).join('');

  const headingHtml = (text, count, extra = '') => `<div class="background-tasks-group helpers-group-heading"><span class="session-rail-divider-text">${escapeHtml(text)}</span>`
    + `${count == null ? '' : `<span class="background-tasks-group-count">${count}</span>`}${extra}</div>`;

  function finishedHtml(rows, options, ctx) {
    const foldOpen = options.foldOpen !== false;
    const selected = String(options.selectedId || '');
    const fold = `<div class="background-tasks-fold">${actionButton({
      plain: true, className: 'session-rail-divider', ariaExpanded: foldOpen, title: jt('backgroundTasks.groupFinished', 'Finished'), dataset: { 'subagent-list-fold': '' },
      trustedHtml: `<span class="session-rail-chevron inv-disclosure-chevron" aria-hidden="true"></span><span class="session-rail-divider-text">${escapeHtml(jt('backgroundTasks.groupFinished', 'Finished'))}</span><span class="background-tasks-group-count">${rows.length}</span>`,
    })}</div>`;
    if (!foldOpen) return fold;
    const holds = (row) => row.id === selected || row.earlier.some((prior) => prior.id === selected);
    const shown = options.showAll ? rows : rows.filter((row, index) => index < FINISHED_CAP || holds(row));
    const hidden = rows.length - shown.length;
    let more = '';
    if (options.showAll && rows.length > FINISHED_CAP) more = jt('chat.messages.strip.showFewer', 'Show fewer');
    else if (hidden > 0) more = jtn('chat.subagentMonitor.list.showMore', hidden, { count: hidden }, 'Show {count} more helper', 'Show {count} more helpers');
    return fold + rowsHtml(shown, ctx)
      + (more ? actionButton({ plain: true, className: 'helpers-more', label: more, dataset: { 'subagent-list-more': '' } }) : '');
  }

  // The header's New helper (row 257 2H). Greyed with its reason in the title, never `disabled`, so it stays focusable; none without options.launch.
  function launchButton(launch) {
    if (!launch) return '';
    const off = launch.available !== true;
    return actionButton({
      plain: true, className: 'helpers-launch', label: jt('chat.subagentLauncher.newHelper', 'New helper'), dataset: { 'subagent-launch-open': '' },
      ...(off ? { title: launch.reason, ariaDescription: launch.reason, attrs: { 'aria-disabled': true } } : {}),
    });
  }

  // The page from a projection. options: foldOpen, showAll, selectedId, now, canStop, busy, pending (the first runtime read is out),
  // launch ({ available, reason }: the New helper button).
  function renderProjection(projection, options = {}) {
    const ctx = { now: Number(options.now) || Date.now(), canStop: options.canStop !== false, busy: options.busy === true,
      earlierOpen: options.earlierOpen instanceof Set ? options.earlierOpen : new Set(options.earlierOpen || []),
      earlierClosed: options.earlierClosed instanceof Set ? options.earlierClosed : new Set(options.earlierClosed || []),
      selectedId: String(options.selectedId || '') };
    const working = projection.working;
    const liveCount = projection.needsYou.filter((row) => row.live).length + working.length;
    const header = '<div class="subagent-monitor-header">'
      + `<h2 class="subagent-monitor-title">${escapeHtml(jt('chat.workbench.view.helpers', 'Helpers'))}</h2>`
      + (liveCount > 0 ? `<span class="subagent-monitor-meta">${escapeHtml(jt('backgroundTasks.runningCount', '{count} running', { count: liveCount }))}</span>` : '')
      + `${launchButton(options.launch)}</div>`;
    const announce = '<span class="sr-only" role="status" aria-live="polite" data-subagent-list-announce></span>';
    if (!projection.needsYou.length && !working.length && !projection.finished.length) {
      const empty = options.pending ? '' : `<p class="background-tasks-empty">${escapeHtml(jt('runs.empty.helpers', 'No helpers yet. Jenny starts one when a job is big enough to split.'))}</p>`;
      return `<div class="subagent-monitor-shell" data-subagent-page="list">${header}<div class="subagent-monitor-body" data-subagent-page="list">${empty}${announce}</div></div>`;
    }
    const sections = [];
    const add = (name, label, html) => sections.push(`<section class="helpers-group${sections.length ? ' helpers-group--rule' : ''}" data-helpers-group="${name}" aria-label="${escapeHtml(label)}">${html}</section>`);
    const bgIds = working.filter((row) => row.background && row.live && row.helperSessionId);
    if (projection.needsYou.length) {
      const label = jt('chat.attentionInbox.title', 'Needs you');
      add('needs', label, headingHtml(label) + rowsHtml(projection.needsYou, ctx));
    }
    if (working.length) {
      const label = jt('chat.subagentMonitor.list.groupWorking', 'Working');
      const stopAll = bgIds.length >= 2 && ctx.canStop ? actionButton({
        plain: true, className: 'helpers-stop-all', disabled: ctx.busy, label: jt('chat.subagentMonitor.background.stopAll', 'Stop background helpers'), dataset: { 'subagent-background-stop-all': 'true' },
      }) : '';
      add('working', label, headingHtml(label, working.length, stopAll) + rowsHtml(working, ctx));
    }
    if (projection.finished.length) add('finished', jt('backgroundTasks.groupFinished', 'Finished'), finishedHtml(projection.finished, options, ctx));
    return `<div class="subagent-monitor-shell" data-subagent-page="list">${header}<div class="subagent-monitor-body" data-subagent-page="list">`
      + `<div class="background-tasks-list">${sections.join('')}</div>${announce}</div></div>`;
  }

  // The page from a chat's message rows (see readHelperRuns) plus the runtime rows listHelpers answered.
  function renderHelpersList(rows, options = {}) {
    return renderProjection(projectHelpers({ messageRows: rows, runtimeRows: options.runtimeRows, live: options.live }), options);
  }

  // ---- The controller -----------------------------------------------------

  // One per rail. attach() when the list shows (it reads once per open and on helper events, never on a timer), detach() when it is
  // hidden. The rail asks paint() for the page and hands every list click to handleClick().
  function createHelpersList(deps = {}) {
    const windowRef = deps.windowRef || globalThis;
    const documentRef = deps.documentRef || windowRef.document;
    const getSessionId = typeof deps.getSessionId === 'function' ? () => String(deps.getSessionId() || '').trim() : () => '';
    const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {};
    const onLaunch = typeof deps.onLaunch === 'function' ? deps.onLaunch : () => {};
    const log = typeof deps.appendClientLog === 'function' ? deps.appendClientLog : () => {};
    const openSession = typeof deps.openSession === 'function' ? deps.openSession : (id) => windowRef.rendererWorkspaceChromeKit?.activate?.(id);
    const bridge = () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;
    const timer = { set: (fn, ms) => (windowRef.setTimeout || setTimeout)(fn, ms), clear: (id) => (windowRef.clearTimeout || clearTimeout)(id) };

    let runtimeRows = [];
    let rowsSession = '';
    let readSession = '';
    let loaded = false;
    let readSeq = 0;
    let off = null;
    let refreshTimer = null;
    let tickTimer = null;
    let showAll = false;
    const earlierOpen = new Set(); // chains whose earlier attempts the owner opened
    const earlierClosed = new Set(); // chains the owner closed while their shown attempt is an earlier one
    let selectedId = '';
    let lastMarkup = '';
    let announced = '';
    let projection = { needsYou: [], working: [], finished: [] };
    let actions = null;
    let loadingActions = null;
    let visible = false;
    let disposed = false;

    // New helper works where the bridge can launch and helpers and background helpers are on (a hosted or team host has no launch method).
    function launchState() {
      const api = bridge();
      const flags = (typeof deps.getFeatureFlags === 'function' && deps.getFeatureFlags()) || {};
      if (typeof (api && api.launchHelper) !== 'function' || flags.subagent_unified_runtime === false) return { available: false, reason: jt('chat.subagentLauncher.unavailableHere', "Helpers can't be started here.") };
      if (flags.subagent_background === false) return { available: false, reason: jt('chat.subagentLauncher.backgroundOff', 'Background helpers are turned off.') };
      return { available: true, reason: '' };
    }

    const liveIds = () => new Set(runtimeRows.filter((row) => RUNTIME_LIVE.has(row.state) || needsOwner(row.state)).map((row) => row.helperSessionId));

    async function read() {
      const api = bridge();
      const sid = getSessionId();
      if (disposed || !sid || typeof (api && api.listHelpers) !== 'function') return;
      const seq = ++readSeq;
      const res = await Promise.resolve().then(() => api.listHelpers({ sessionId: sid })).catch(() => null);
      if (disposed || seq !== readSeq || sid !== getSessionId()) return; // a newer read, a hidden list or another chat won
      loaded = true;
      if (res && res.ok === true && Array.isArray(res.helpers)) {
        runtimeRows = res.helpers.filter((row) => row && typeof row.helperSessionId === 'string' && row.helperSessionId).slice(0, MAX_RUNTIME_ROWS);
        if (actions) {
          const live = liveIds();
          actions.pruneOutcomes((id) => live.has(id));
        }
      } else {
        log('WARN', 'subagent_helpers.list_failed', { reason: String((res && res.reason) || 'unavailable').slice(0, 40) });
      }
      onChange();
    }

    function onChanged(event) {
      const named = event && (event.sessionId || (event.binding && event.binding.sessionId));
      if (!event || (named && named !== getSessionId())) return; // an event that names no chat cannot be ruled out
      cancelRefresh();
      refreshTimer = timer.set(() => { refreshTimer = null; void read(); }, REFRESH_DEBOUNCE_MS);
    }
    function cancelRefresh() {
      if (refreshTimer !== null) { timer.clear(refreshTimer); refreshTimer = null; }
    }

    // The clock moves only while the list is shown and has a live row.
    function armTick() {
      if (tickTimer !== null || disposed) return;
      tickTimer = timer.set(() => { tickTimer = null; if (visible && (projection.working.length || projection.needsYou.length)) { onChange(); armTick(); } }, TICK_MS);
    }

    function attach(sid) {
      if (disposed) return;
      visible = true;
      const api = bridge();
      if (!off && typeof (api && api.onChanged) === 'function') off = api.onChanged(onChanged);
      if (rowsSession !== sid) { rowsSession = sid; runtimeRows = []; loaded = false; showAll = false; earlierOpen.clear(); earlierClosed.clear(); selectedId = ''; lastMarkup = ''; if (actions) actions.clearOutcomes(); }
      if (readSession !== sid) { readSession = sid; void read(); }
    }

    function detach() {
      if (typeof off === 'function') { try { off(); } catch { /* advisory */ } }
      off = null;
      visible = false;
      cancelRefresh();
      if (tickTimer !== null) { timer.clear(tickTimer); tickTimer = null; }
      readSeq += 1;
      readSession = '';
    }

    // The Stop and outcome data lives in the background module, loaded on first need.
    function getActions() {
      if (actions) return actions;
      const mod = backgroundModule();
      if (mod && typeof mod.createBackgroundList === 'function') {
        actions = mod.createBackgroundList({ windowRef, documentRef, getSessionId, confirm: deps.confirm, onChange, onSettled: () => { void read(); } });
      }
      return actions;
    }
    function withActions(run) {
      const ready = getActions();
      if (ready) return Promise.resolve(run(ready));
      const load = windowRef.scriptLoaderUtils && windowRef.scriptLoaderUtils.ensureScript;
      if (typeof load !== 'function') return Promise.resolve();
      loadingActions = loadingActions || Promise.resolve(load({ src: 'renderer/chat/renderer-subagent-background-list.js', isReady: () => Boolean(backgroundModule()) })).catch(() => false);
      return loadingActions.then((ok) => (ok && !disposed && getActions() ? run(getActions()) : undefined));
    }

    function markup(sid, messageRows, options = {}) {
      const api = bridge();
      const a = getActions();
      projection = projectHelpers({ messageRows, runtimeRows, live: { outcomes: a ? a.outcomes() : null } });
      if (visible && (projection.working.length || projection.needsYou.length)) armTick();
      return renderProjection(projection, {
        foldOpen: options.foldOpen, showAll, earlierOpen, earlierClosed, selectedId, now: Date.now(), busy: a ? a.busy() : false,
        launch: launchState(), canStop: Boolean(api && typeof api.stopBackground === 'function'), pending: !loaded && typeof (api && api.listHelpers) === 'function' && rowsSession === sid,
      });
    }

    const announceSummary = (host) => {
      const text = actions ? actions.summary() : '';
      const region = host.querySelector('[data-subagent-list-announce]');
      if (region && text !== announced) { announced = text; region.textContent = text; }
    };

    // Paints the page into the rail's host, keeping the scroll and the focused control across the repaint. The rail passes `write`: the
    // one raw markup write of this surface stays in its file (the raw-HTML-write ratchet counts it there).
    function paint(host, options = {}) {
      if (typeof options.write !== 'function') return false;
      const html = markup(options.sid, options.messageRows, options);
      const shell = host.querySelector(':scope > .subagent-monitor-shell');
      if (html === lastMarkup && shell && shell.getAttribute('data-subagent-page') === 'list') { announceSummary(host); return true; }
      const prevBody = host.querySelector('.subagent-monitor-body');
      const prevScroll = prevBody && prevBody.getAttribute('data-subagent-page') === 'list' ? prevBody.scrollTop : Number(options.scrollFallback) || 0;
      const active = documentRef && documentRef.activeElement;
      const focusAttr = active && host.contains(active) ? (FOCUS_ATTRS.find((name) => active.hasAttribute && active.hasAttribute(name)) || '') : '';
      const focusVal = focusAttr ? active.getAttribute(focusAttr) : null;
      options.write(host, html);
      lastMarkup = html;
      const nextBody = host.querySelector('.subagent-monitor-body');
      if (nextBody && prevScroll) nextBody.scrollTop = prevScroll;
      if (focusAttr) refocus(host, focusAttr, focusVal);
      announceSummary(host);
      return true;
    }
    function refocus(host, attr, value) {
      const target = [...host.querySelectorAll(`[${attr}]`)].find((node) => node.getAttribute(attr) === value);
      if (target && !target.disabled && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    // A Stop that repainted its own button away still ends with focus on the row's control (or the heading's), never on the page.
    async function stopWith(run, attr, value, host) {
      await run();
      const doc = documentRef;
      if (!host || !doc || host.contains(doc.activeElement)) return;
      const target = [...host.querySelectorAll(`[${attr}]`)].find((node) => node.getAttribute(attr) === value) || host.querySelector('[data-subagent-list-open]');
      if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    function handleClick(event) {
      const target = event && event.target;
      const hit = (selector) => (target && target.closest ? target.closest(selector) : null);
      const host = (hit('.subagent-monitor-shell') || {}).parentNode || null;
      const launch = hit('[data-subagent-launch-open]');
      if (launch) { event.preventDefault(); if (launch.getAttribute('aria-disabled') !== 'true') onLaunch(); return true; }
      const more = hit('[data-subagent-list-more]');
      if (more) { event.preventDefault(); showAll = !showAll; onChange(); return true; }
      const earlier = hit('[data-subagent-list-earlier]');
      if (earlier) {
        event.preventDefault();
        const chain = earlier.getAttribute('data-subagent-list-earlier');
        if (earlier.getAttribute('aria-expanded') === 'true') { earlierOpen.delete(chain); earlierClosed.add(chain); }
        else { earlierOpen.add(chain); earlierClosed.delete(chain); }
        onChange();
        return true;
      }
      const chat = hit('[data-subagent-list-chat]');
      if (chat) { event.preventDefault(); openSession(chat.getAttribute('data-subagent-list-chat')); return true; }
      const one = hit('[data-subagent-background-stop]');
      if (one) {
        event.preventDefault();
        const id = one.getAttribute('data-subagent-background-stop');
        void stopWith(() => withActions((a) => a.stop([id])), 'data-subagent-background-stop', id, host);
        return true;
      }
      if (hit('[data-subagent-background-stop-all]')) {
        event.preventDefault();
        const ids = projection.working.filter((row) => row.background && row.live && row.helperSessionId).map((row) => row.helperSessionId); // the set the owner sees
        if (ids.length >= 2) void stopWith(() => withActions((a) => a.stopAll(ids)), 'data-subagent-background-stop-all', 'true', host);
        return true;
      }
      return false;
    }

    function find(id) {
      for (const group of [projection.needsYou, projection.working, projection.finished]) {
        const row = group.find((entry) => entry.id === id) || group.map((entry) => entry.earlier.find((prior) => prior.id === id)).find(Boolean);
        if (row) return row;
      }
      return null;
    }

    function dispose() {
      detach();
      disposed = true;
    }

    return {
      attach, detach, dispose, find, handleClick, markup, paint, read,
      invalidate() { lastMarkup = ''; },
      // Live helpers only the runtime knows (owner-launched, or a reloaded chat's background helpers), for the Session tab's
      // running rows: what the last read of this chat said, [] for another chat.
      runtimeOnlyLive(sid) { return rowsSession === sid ? [...projection.needsYou, ...projection.working].filter((row) => row.live && !row.delegationKey) : []; },
      select(id) { const next = String(id || ''); if (next !== selectedId) earlierClosed.clear(); selectedId = next; },
    };
  }

  return { FINISHED_CAP, createHelpersList, projectHelpers, renderHelpersList, renderProjection };
});
