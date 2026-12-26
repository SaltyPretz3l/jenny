/* renderer/features/renderer-background-tasks-panel-render.js - the Background tasks panel's markup (row 138, UMD).

   Pure: the task view models (this chat's background commands from backgroundJobs.getState and its linked chats
   from the chat workspace summary) and the strings the owner (renderer-background-tasks-panel.js) paints. Rows reuse
   the session rail's own job markup; every control is an inventory primitive and every command, title and output
   goes through escapeHtml. A live task's clock is an empty [data-bgt-started-at] span the owner's tick fills, so the
   markup stays the same between ticks. Loaded lazily with the owner. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/segmented-control'),
      require('../chat/renderer-session-rail-model'), require('../chat/renderer-session-rail-render'));
    return;
  }
  root.rendererBackgroundTasksPanelRender = factory(root.stringUtils, root.inventoryActionButton, root.inventorySegmentedControl,
    root.rendererSessionRailModel, root.rendererSessionRailRender);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, segmentedControl, railModel, railRender) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = stringUtils.escapeHtml;
  const button = (options) => (actionButton || globalThis.inventoryActionButton)(options);
  const FILTERS = Object.freeze(['all', 'servers', 'commands', 'tests']);
  const REPLIES_SHOWN = 5;
  const CLOCK = '\u0001'; // stands in for the ticking clock inside a translated sentence
  const BACK_GLYPH = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M10 3.5 5.5 8l4.5 4.5"></path></svg>';
  const DOT_CLASS = Object.freeze({ active: 'status-dot--active', pending: 'status-dot--pending', error: 'status-dot--error', warn: 'status-dot--warn' });

  const num = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
  const time = (value) => (typeof value === 'string' && value ? num(Date.parse(value)) : num(value));

  /* m:ss, or h:mm:ss past an hour. */
  function formatClock(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const pad = (value) => String(value).padStart(2, '0');
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(total % 60)}` : `${minutes}:${pad(total % 60)}`;
  }

  /* Row 176: the address a live job serves (the tracker's `serving`), or null. Only a loopback http(s) address can be opened. */
  function servingOf(job, live) {
    const url = live && typeof job.serving?.url === 'string' ? job.serving.url.trim() : '';
    return url ? { url, port: Number.isInteger(job.serving.port) ? job.serving.port : null, sinceMs: num(job.serving.sinceMs) } : null;
  }
  function loopbackUrl(value) {
    try {
      const url = new URL(String(value || '').trim());
      return (url.protocol === 'http:' || url.protocol === 'https:') && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.href : '';
    } catch (_error) { return ''; }
  }

  function commandTask(job) {
    const state = String(job.state || '');
    const percent = Number(job.progress?.percent);
    const live = state === 'running' || state === 'killing';
    return {
      id: `job:${job.jobId}`, kind: 'command', jobId: String(job.jobId), state, serving: servingOf(job, live),
      text: String(job.command || '') || jt('chat.backgroundJobs.backgroundJob', 'background job'),
      live, stopping: state === 'killing' && !job.stopRetryable, failed: state === 'failed',
      stopped: job.stopRequested === true, interrupted: job.interrupted === true, commandCut: job.commandCut === true, exitCode: Number.isInteger(job.exitCode) ? job.exitCode : null,
      startedAtMs: num(job.startedAtMs), endedAtMs: num(job.endedAtMs),
      percent: Number.isFinite(percent) && job.progress?.percent !== null ? Math.floor(Math.min(100, Math.max(0, percent))) : null,
    };
  }

  function chatTask(item) {
    const phase = railModel.taskPhase(item.state);
    return {
      id: `chat:${String(item.session_id).trim()}`, kind: 'chat', sessionId: String(item.session_id).trim(), phase,
      text: String(item.title || '').trim() || jt('chat.sessionRail.tasks.sourceLinkedChat', 'Linked chat'),
      live: phase !== 'finished' && phase !== 'failed', running: phase === 'running',
      stopped: ['cancelled', 'canceled', 'stopped'].includes(String(item.state || '').toLowerCase()),
      startedAtMs: time(item.started_at), endedAtMs: time(item.finished_at),
    };
  }

  /* A helper the chat started (the monitor's own list: renderer-subagent-monitor-view.helperRuns). */
  function helperTask(helper) {
    const stopping = helper.stopping === true || helper.status === 'stopping';
    return {
      id: String(helper.id), kind: 'helper', delegationKey: String(helper.delegationKey), childKey: String(helper.childKey),
      attemptId: String(helper.attemptId || ''), helperId: String(helper.helperId || ''),
      controlRef: String(helper.controlRef || ''), status: String(helper.status || ''), stopping,
      terminalReason: String(helper.terminalReason || ''), summary: String(helper.summary || ''),
      text: String(helper.label || '').trim() || String(helper.childKey), live: helper.live === true,
      failed: helper.failed === true, stopped: helper.terminalReason === 'owner_stopped',
      statusLabel: String(helper.statusLabel || ''), startedAtMs: num(helper.startedAtMs), endedAtMs: num(helper.endedAtMs),
    };
  }

  /* A Workspace test run the chat summary lists (it has no title; its output is read in Workspace). */
  function testTask(item) {
    const phase = railModel.taskPhase(item.state);
    return {
      id: `test:${String(item.operation_id).trim()}`, kind: 'test', phase, text: jt('runs.testRun', 'Test run'),
      live: phase !== 'finished' && phase !== 'failed', running: phase === 'running',
      startedAtMs: time(item.started_at), endedAtMs: time(item.finished_at),
    };
  }

  /* The Live tab's program the chat summary lists (row 197): one row, opened in the Live tab and never stopped from here. */
  function liveTask(item) {
    const phase = railModel.taskPhase(item.state);
    const projectId = String(item.project_id).trim();
    return {
      id: `live:${projectId}`, kind: 'live', projectId, phase, runState: String(item.run_state || ''),
      text: String(item.title || '').trim() || jt('runs.liveProgram', 'Live tab program'), live: phase === 'running', running: phase === 'running',
      exitCode: Number.isInteger(item.exit_code) ? item.exit_code : null, startedAtMs: time(item.started_at), endedAtMs: time(item.finished_at),
    };
  }

  /* A live run's state in words; the session rail's model owns the words. */
  const liveWord = (task) => railModel.liveStateWord(task.runState, task.exitCode, task.phase, jt);

  /* This chat's tasks, running first (newest first), then finished (newest first). */
  function buildTasks({ jobs, items, sessionId } = {}) {
    const sid = String(sessionId || '');
    const tasks = [];
    const seen = new Set();
    const add = (task) => { if (!seen.has(task.id)) { seen.add(task.id); tasks.push(task); } };
    for (const job of Array.isArray(jobs) ? jobs : []) if (job && sid && job.sessionId === sid && job.jobId) add(commandTask(job));
    for (const item of Array.isArray(items) ? items : []) {
      if (item && item.source_kind === 'linked_chat_turn' && String(item.session_id || '').trim()) add(chatTask(item));
      else if (item && item.source_kind === 'workspace_test' && String(item.operation_id || '').trim()) add(testTask(item));
      else if (item && item.source_kind === 'live_run' && String(item.project_id || '').trim()) add(liveTask(item));
    }
    const newest = (key) => (a, b) => key(b) - key(a);
    const live = tasks.filter((task) => task.live).sort(newest((task) => task.startedAtMs));
    const done = tasks.filter((task) => !task.live).sort(newest((task) => task.endedAtMs || task.startedAtMs));
    return live.concat(done);
  }

  const duration = (task) => formatClock((task.endedAtMs || task.startedAtMs) - task.startedAtMs);
  const clockSpan = (task) => `<span data-bgt-started-at="${task.serving?.sinceMs || task.startedAtMs}"></span>`; // a server's clock runs from when it came up
  const sentence = (text, task) => escapeHtml(text).replace(CLOCK, clockSpan(task));

  function dotHtml(task) {
    const dot = task.kind === 'chat' || task.kind === 'test' || task.kind === 'live' ? railModel.taskDot(task.phase)
      : task.live ? { tone: 'active', pulse: true }
      : task.failed && !task.stopped ? { tone: 'error', pulse: false } : null;
    if (!dot || !DOT_CLASS[dot.tone]) return '';
    return `<span class="status-dot ${DOT_CLASS[dot.tone]}${dot.pulse ? ' session-rail-dot-pulse' : ''}" aria-hidden="true"></span>`;
  }

  const phaseWord = (task) => (task.stopped ? jt('chat.sessionRail.tasks.stopped', 'Stopped') : railModel.taskPhaseLabel(task.phase, jt));

  /* A list row's one fact (markup: a live command's clock is a span the tick fills). */
  function factHtml(task) {
    if (task.kind === 'chat' || task.kind === 'test') return escapeHtml(phaseWord(task));
    if (task.kind === 'live') return escapeHtml(liveWord(task));
    if (task.kind === 'helper') return escapeHtml(task.statusLabel);
    if (task.stopping) return escapeHtml(jt('backgroundTasks.stopping', 'Stopping'));
    if (task.live) return task.percent != null ? `${task.percent}%` : clockSpan(task);
    if (task.interrupted) return escapeHtml(jt('runs.stoppedWithJenny', 'Stopped when Jenny closed'));
    if (task.stopped) return escapeHtml(jt('chat.sessionRail.tasks.stopped', 'Stopped'));
    if (task.exitCode != null) return escapeHtml(jt('backgroundTasks.exitDuration', 'Exit {code} · {duration}', { code: task.exitCode, duration: duration(task) }));
    return escapeHtml(task.failed ? railModel.taskPhaseLabel('failed', jt) : duration(task));
  }

  /* A linked chat's page: its phase, with the clock while it runs. */
  function statusHtml(task) {
    const word = phaseWord(task);
    if (!task.startedAtMs) return escapeHtml(word);
    return task.live ? sentence(jt('backgroundTasks.status.chatLive', '{phase} · {elapsed}', { phase: word, elapsed: CLOCK }), task)
      : escapeHtml(jt('backgroundTasks.status.chatDone', '{phase} · {duration}', { phase: word, duration: duration(task) }));
  }

  /* An open command row's status line: Live (a server: Up) with its clock while it runs, else the row's own fact (Exit {code} · {duration}, Stopped, Failed). */
  function rowStatusHtml(task) {
    const words = task.stopping ? escapeHtml(jt('backgroundTasks.status.stopping', 'Stopping…'))
      : task.serving ? sentence(jt('backgroundTasks.serving.up', 'Up · {elapsed}', { elapsed: CLOCK }), task) // a server keeps today's words
      : task.live ? sentence(jt('backgroundTasks.status.live', 'Live · {elapsed}', { elapsed: CLOCK }), task) : factHtml(task);
    return `<div class="background-tasks-status" data-bgt-status><span>${words}</span></div>`;
  }

  function stopHtml(task) {
    const chat = task.kind === 'chat';
    return button({
      plain: true, className: 'session-rail-job-stop', label: jt('chat.backgroundJobs.stop', 'Stop'),
      ariaLabel: chat ? jt('backgroundTasks.stopChatAria', 'Stop linked chat: {title}', { title: task.text })
        : jt('chat.backgroundJobs.stopAriaLabel', 'Stop background job: {command}', { command: task.text }),
      title: chat ? jt('backgroundTasks.stopChatTitle', 'Stop this chat\'s turn') : jt('chat.backgroundJobs.stopTitle', 'Stop this background job'),
      disabled: task.stopping === true, dataset: { 'bgt-stop': task.id },
    });
  }

  /* A run that stopped when Jenny closed: asks Jenny, in this chat, to start the same command again. */
  function startAgainHtml(task) {
    return button({
      plain: true, className: 'background-tasks-link', label: jt('runs.startAgain', 'Start again'), disabled: task.commandCut,
      ariaLabel: jt('runs.startAgainAria', 'Start again: {command}', { command: task.text }), dataset: { 'bgt-start-again': task.id },
      title: task.commandCut ? jt('runs.startAgainCut', 'This command is too long to repeat from here. Ask Jenny in the chat.')
        : jt('runs.startAgainTitle', 'Asks Jenny in this chat to start it again, as a message from you. In Auto it runs without asking.'),
    });
  }
  /* The message Start again sends. The fence is longer than any run of backticks in the command. */
  function startAgainMessage(task) {
    const fence = '`'.repeat(Math.max(3, ...(task.text.match(/`+/g) || []).map((run) => run.length + 1)));
    return `${jt('runs.startAgainMessage', 'Start this command in the background again. It stopped when Jenny closed.')}\n\n${fence}\n${task.text}\n${fence}`;
  }

  /* A row's name: a serving job's address, else the command, title or helper line (the Session tab reads these too). */
  const addressOf = (task) => (task.serving ? railModel.bareAddress(task.serving.url) : '');
  const detailOf = (task) => (task.kind === 'helper' ? task.statusLabel : task.kind === 'chat' || task.kind === 'test' ? phaseWord(task)
    : task.kind === 'live' ? liveWord(task) : task.serving ? task.text : task.percent != null ? `${task.percent}%` : '');

  function rowHtml(task, openId) {
    const expandable = task.kind === 'command'; // a command or server opens in its row
    const open = expandable && task.id === openId;
    const address = task.serving ? railModel.bareAddress(task.serving.url) : ''; // a serving job's row shows its address, in mono, like the rail
    const name = address ? `<span class="session-rail-ellip session-rail-ellip--addr">${escapeHtml(address)}</span>`
      : `<span class="session-rail-ellip${task.kind === 'command' ? ' background-tasks-command-name' : ''}">${escapeHtml(task.text)}</span>`;
    const title = task.kind === 'test' ? jt('runs.testRowTitle', 'Its output is in Workspace.')
      : task.kind === 'live' ? jt('runs.liveRowTitle', 'Opens the Live tab.')
      : address ? jt('chat.sessionRail.servers.jobTitle', '{command} on {address}', { command: task.text, address }) : task.text;
    return `<div class="session-rail-job" data-job-state="${task.kind === 'command' && task.live ? 'running' : task.interrupted ? 'interrupted' : 'done'}"${open ? ' data-bgt-expanded' : ''} data-bgt-task="${escapeHtml(task.id)}">`
      + button({
        plain: true, className: 'session-rail-fact session-rail-row', title, dataset: { 'bgt-open': task.id }, disabled: task.kind === 'test',
        ariaExpanded: expandable ? open : undefined,
        trustedHtml: `<span class="session-rail-icon">${dotHtml(task)}</span>${name}${task.interrupted ? '' : `<span class="session-rail-meta">${factHtml(task)}</span>`}`,
      })
      + (task.kind === 'command' && task.live ? stopHtml(task) : task.interrupted ? startAgainHtml(task) : '') + (open ? openAreaHtml(task) : '') + '</div>';
  }

  /* Linked chats show under All only; Tests only exists while the data holds a test run. */
  const matchesFilter = (filter) => (task) => filter === 'all' || (filter === 'servers' ? Boolean(task.serving) : filter === 'commands' ? task.kind === 'command' : task.kind === 'test');
  const availableFilter = (filter, tasks) => (FILTERS.includes(filter) && (filter !== 'tests' || tasks.some((task) => task.kind === 'test')) ? filter : 'all');

  /* The line under the list after a Clear: what it did and the way back. */
  function undoHtml(count) {
    const n = Math.floor(Number(count));
    if (!(n > 0)) return '';
    const words = n === 1 ? jt('runs.clearedOne', '1 finished run cleared from this list.')
      : jt('runs.cleared', '{count} finished runs cleared from this list.', { count: n });
    return `<div class="background-tasks-undo" role="status"><span>${escapeHtml(words)}</span>${button({
      variant: 'ghost', size: 'sm', label: jt('common.undo', 'Undo'), dataset: { 'bgt-undo': '' } })}</div>`;
  }

  /* The list page: the filter, the Running group, the Finished fold with Clear and its rows, then the undo line and the quiet status region. */
  function listHtml(options) {
    return listBodyHtml(options) + undoHtml(options?.undoCount) + '<span class="sr-only" role="status" aria-live="polite" data-bgt-announce></span>';
  }

  const groupHtml = (label) => `<div class="background-tasks-group"><span class="session-rail-divider-text">${escapeHtml(label)}</span><span class="session-rail-divider-rule" aria-hidden="true"></span></div>`;

  /* Row 270: the chat's long replies, newest first, each a row that opens its timeline page; five until Show more. */
  function repliesHtml(replies, showAll) {
    if (!replies.length) return '';
    const shown = showAll ? replies : replies.slice(0, REPLIES_SHOWN);
    const more = replies.length - shown.length;
    return groupHtml(jt('runs.replies', 'Replies'))
      + shown.map((reply) => `<div class="session-rail-job" data-job-state="done">${button({
        plain: true, className: 'session-rail-fact session-rail-row', title: reply.name, dataset: { 'bgt-open': reply.id },
        trustedHtml: `<span class="session-rail-icon"></span><span class="session-rail-ellip" dir="auto">${escapeHtml(reply.name)}</span><span class="session-rail-meta">${escapeHtml(reply.duration)}</span>`,
      })}</div>`).join('')
      + (more ? link(jt('runs.moreReplies', 'Show {count} more', { count: more }), { 'bgt-more-replies': '' }, 'background-tasks-more') : '');
  }

  function listBodyHtml({ tasks, filter, foldOpen, clearable, openId, replies, allReplies }) {
    const all = Array.isArray(tasks) ? tasks : [];
    const current = availableFilter(filter, all);
    const toolbar = `<div class="background-tasks-toolbar">${segmentedControl({
      id: 'bgt-filter', ariaLabel: jt('backgroundTasks.filterLabel', 'Show'), value: current, className: 'inv-segmented--compact', maxOptions: 4,
      dataset: { action: 'bgt-filter' },
      options: [
        { value: 'all', label: jt('runs.filter.all', 'All') },
        { value: 'servers', label: jt('runs.filter.servers', 'Servers') },
        { value: 'commands', label: jt('runs.filter.commands', 'Commands') },
      ].concat(all.some((task) => task.kind === 'test') ? [{ value: 'tests', label: jt('runs.filter.tests', 'Tests') }] : []),
    })}</div>`;
    const shown = all.filter(matchesFilter(current));
    const repliesGroup = replies && current === 'all' ? repliesHtml(replies, allReplies) : ''; // `replies` is null with the flag off
    if (!shown.length && !repliesGroup) {
      const empty = current === 'servers' ? jt('runs.empty.servers', 'No servers are running. A server Jenny starts, such as a dev server, shows up here.')
        : current === 'commands' ? jt('runs.empty.commands', 'No background commands yet. A command Jenny runs in the background shows up here.')
          : replies ? jt('runs.empty.withReplies', 'Nothing here yet. Servers, commands and replies that take over a minute show up here.')
          : jt('runs.empty.allRuns', 'Nothing has run in this chat yet. Servers and commands Jenny starts show up here.');
      return `${toolbar}<p class="background-tasks-empty">${escapeHtml(empty)}</p>`;
    }
    const running = shown.filter((task) => task.live);
    const interrupted = shown.filter((task) => task.interrupted);
    const done = shown.filter((task) => !task.live && !task.interrupted);
    const row = (task) => rowHtml(task, openId);
    const heading = running.length ? groupHtml(jt('backgroundTasks.groupRunning', 'Running')) : '';
    let html = `${toolbar}<div class="background-tasks-list">${heading}${running.map(row).join('')}${repliesGroup}`;
    // One Clear for everything that is over, on the first heading that has some of it.
    let clear = clearable && interrupted.concat(done).some((task) => task.kind === 'command')
      ? button({ plain: true, className: 'background-tasks-link', label: jt('backgroundTasks.clear', 'Clear'),
        ariaLabel: jt('backgroundTasks.clearAria', 'Clear finished commands'), dataset: { 'bgt-clear': '' },
        title: jt('runs.clearTitle', 'Clear finished runs from this list. You can undo it.') }) : '';
    if (interrupted.length) {
      html += `<div class="background-tasks-fold">${groupHtml(jt('runs.stoppedWithJenny', 'Stopped when Jenny closed'))}${clear}</div>${interrupted.map(row).join('')}`;
      clear = '';
    }
    if (done.length) {
      html += `<div class="background-tasks-fold">${button({
        plain: true, className: 'session-rail-divider', ariaExpanded: foldOpen !== false, dataset: { 'bgt-fold': '' },
        trustedHtml: `${railRender.CHEVRON}<span class="session-rail-divider-text">${escapeHtml(jt('backgroundTasks.groupFinished', 'Finished'))}</span><span class="background-tasks-group-count">${done.length}</span><span class="session-rail-divider-rule" aria-hidden="true"></span>`,
      })}${clear}</div>`;
      if (foldOpen !== false) html += done.map(row).join('');
    }
    return `${html}</div>`;
  }

  /* A linked chat's status line: dot and words, then the plain-text facts the page knows (its model, its effort). */
  function statusLineHtml(task, extras) {
    return `<div class="background-tasks-status" data-bgt-status>${dotHtml(task)}<span>${statusHtml(task)}${(extras || []).map((word) => escapeHtml(` · ${word}`)).join('')}</span></div>`;
  }

  /* A serving job's plain label/value lines under the status: where it answers, on which port. Empty for any other task. */
  function factsHtml(task) {
    const s = task.serving;
    const line = (label, value, mono) => `<dt>${escapeHtml(label)}</dt><dd${mono ? ' class="background-tasks-command-name"' : ''}>${escapeHtml(value)}</dd>`;
    return `<dl class="background-tasks-facts" data-bgt-facts>${s ? line(jt('backgroundTasks.serving.address', 'Address'), s.url, true)
      + (s.port == null ? '' : line(jt('backgroundTasks.serving.port', 'Port'), jt('backgroundTasks.serving.portValue', '{port}, this PC only', { port: s.port }))) : ''}</dl>`;
  }

  /* The output's words: the text, else what its absence means. */
  function outputText(task, out) {
    if (out?.failed) return jt('chat.sessionRail.tasks.outputUnavailable', "That job's output isn't available any more.");
    if (out?.text) return out.text;
    if (task.live) return jt('backgroundTasks.noOutputYet', 'No output yet.');
    return out?.loaded ? jt('chat.sessionRail.tasks.noOutput', 'No output.') : '';
  }

  function link(label, data, extraClass) {
    return button({ plain: true, className: `background-tasks-link${extraClass ? ` ${extraClass}` : ''}`, label, dataset: data });
  }

  /* The foot line: copy and open actions, then Following output / Jump to latest while the command runs. */
  function footHtml(task, out, following) {
    if (task.kind === 'chat') return `<div class="background-tasks-foot" data-bgt-foot>${link(jt('backgroundTasks.openChat', 'Open chat'), { 'bgt-open-chat': task.sessionId })}</div>`;
    const where = !task.serving ? '' : (loopbackUrl(task.serving.url) ? link(jt('backgroundTasks.serving.open', 'Open in browser'), { 'bgt-open-address': '' }) : '')
      + link(jt('backgroundTasks.serving.copy', 'Copy address'), { 'bgt-copy-address': '' });
    const full = out?.fullOutputPath ? link(jt('chat.sessionRail.tasks.openFullOutput', 'Open full output'), { 'bgt-open-full': task.jobId }) : '';
    const live = !task.live ? '' : following !== false
      ? `<span class="background-tasks-live">${escapeHtml(jt('backgroundTasks.following', 'Following output'))}</span>`
      : link(jt('backgroundTasks.jumpToLatest', 'Jump to latest'), { 'bgt-jump': '' }, 'background-tasks-live');
    return `<div class="background-tasks-foot" data-bgt-foot>${where}${link(jt('backgroundTasks.copyCommand', 'Copy command'), { 'bgt-copy-command': '' })}`
      + `${link(jt('backgroundTasks.copyOutput', 'Copy output'), { 'bgt-copy-output': '' })}${full}${live}</div>`;
  }

  /* What opens inside a command or server row: `$ command`, a server's Address and Port, the output box, the status line, the foot.
     Markup only from the task, never the output: the pre is empty and the output module fills it, so a read never rebuilds the list. */
  function openAreaHtml(task) {
    return `<div class="background-tasks-open" data-bgt-open-area="${escapeHtml(task.id)}">`
      + `<p class="background-tasks-command"><span class="background-tasks-prompt" aria-hidden="true">$ </span>${escapeHtml(task.text)}</p>`
      + (task.serving ? factsHtml(task) : '')
      + `<p class="session-rail-note" data-bgt-truncated hidden>${escapeHtml(jt('backgroundTasks.truncated', 'Showing the last part of the output.'))}</p>`
      + '<div class="session-rail-job-output background-tasks-output"><pre data-bgt-output tabindex="0"></pre></div>'
      + rowStatusHtml(task) + footHtml(task, null, true) + '</div>';
  }

  /* The list page's header: the pane's name and, while something runs, a muted "N running". */
  function headerHtml(running, asRuns) {
    const n = Math.floor(Number(running));
    return `<span class="background-tasks-title">${escapeHtml(asRuns ? jt('runs.back', 'Runs') : jt('backgroundTasks.title', 'Background tasks'))}</span>`
      + (n > 0 ? `<span class="background-tasks-running">${escapeHtml(jt('backgroundTasks.runningCount', '{count} running', { count: n }))}</span>` : '');
  }

  /* The panel title while a chat's page is open: the way back to the list, then the run's name (row 204: the one header row). */
  function titleHtml(task) {
    const name = String(task?.text || '').trim();
    return button({
      plain: true, domId: 'backgroundTasksBack', className: 'background-tasks-back', ariaLabel: jt('runs.backAria', 'Back to Runs'),
      dataset: { 'bgt-back': '' }, trustedHtml: `${BACK_GLYPH}<span>${escapeHtml(jt('runs.back', 'Runs'))}</span>`,
    }) + (name ? `<span class="background-tasks-title" dir="auto" title="${escapeHtml(name)}">${escapeHtml(name)}</span>` : '');
  }

  return { FILTERS, REPLIES_SHOWN, formatClock, buildTasks, factHtml, startAgainMessage, matchesFilter, addressOf, detailOf, listHtml, statusLineHtml, stopHtml, factsHtml, footHtml, outputText, statusHtml, titleHtml, headerHtml, loopbackUrl };
});
