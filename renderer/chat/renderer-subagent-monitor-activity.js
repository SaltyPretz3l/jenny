(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-subagent-monitor-model'),
      require('./tool-call-utils'),
      require('./renderer-tool-detail-body'),
      require('../inventory/action-button'),
      require('../inventory/text-field')
    );
    return;
  }
  root.rendererSubagentMonitorActivity = factory(
    root.rendererSubagentMonitorModel || {},
    root.toolCallUtils || {},
    root.rendererToolDetailBody || {},
    root.inventoryActionButton,
    root.inventoryTextField
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils, toolCallUtils, toolDetailBody, actionButton, textField) {
  'use strict';

  // What one child did, for its drill-in: the Overview's Steps list and the
  // Transcript. The view hands in its shared pieces (`h`: stateDot,
  // disclosure, section, renderMarkdown, renderEvidence, renderAnswer).
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // Step groups shown before "+ N more" (a group is one row however many calls it holds).
  const VISIBLE_STEP_GROUPS = 5;

  function stepCountLabel(count) {
    return jtn('chat.subagentMonitor.stepCount', count, { count }, '{count} step', '{count} steps');
  }

  function stepTone(step) {
    if (step.status === 'running') return ['pending', 'pending'];
    if (step.status === 'interrupted') return ['pending', 'muted'];
    return step.ok === false ? ['error', 'danger'] : ['ok', 'success'];
  }

  // A step's target on one line. A workspace path opens the file (the panel
  // rail and the dock's chat path handler route data-chat-path-open); a
  // pattern or a group's shared target is plain text.
  function stepTarget(target, path) {
    if (!target) return '';
    const link = path
      ? ` subagent-evidence-link" role="link" tabindex="0" data-chat-path-open="${escapeHtml(path)}" data-chat-path="${escapeHtml(path)}`
      : '';
    return `<span class="subagent-step-target${link}" title="${escapeHtml(target)}">${escapeHtml(target)}</span>`;
  }

  function rangeSpan(text) {
    return text ? `<span class="subagent-step-range">${escapeHtml(text)}</span>` : '';
  }

  function stepLine(display, count, target) {
    return '<span class="subagent-step-line">'
      + `<span class="subagent-step-name">${escapeHtml(display)}</span>`
      + (count > 1 ? `<span class="subagent-step-count">${escapeHtml(jt('chat.subagentMonitor.stepRepeat', '×{count}', { count }))}</span>` : '')
      + target + '</span>';
  }

  function stepRow(step, h) {
    const [state, tone] = stepTone(step);
    return `<li class="subagent-step subagent-step--${state}">`
      + h.stateDot(tone)
      + '<span class="subagent-step-copy">'
      + stepLine(step.display, 1, stepTarget(step.target, step.path))
      + rangeSpan(step.range)
      + (step.ok === false && step.detail ? `<span class="subagent-step-detail">${escapeHtml(step.detail)}</span>` : '')
      + '</span></li>';
  }

  // A group of repeated calls is one row (×N, the ranges it read); it opens
  // to the calls themselves. The trigger holds no link: a click toggles.
  function groupRow(group, child, idSuffix, h) {
    if (group.calls.length === 1) return stepRow(group.calls[0], h);
    return '<li class="subagent-step subagent-step--ok subagent-step--group">'
      // Keyed on the first call: a running call merging later keeps open groups put.
      + h.disclosure('step-group', child, `${idSuffix}-${group.start}`, {
        className: 'subagent-step-group-trigger',
        children: h.stateDot('success') + '<span class="subagent-step-copy">'
          + stepLine(group.display, group.calls.length, stepTarget(group.target, ''))
          + rangeSpan(group.ranges.join(' · ')) + '</span>',
      }, {
        className: 'subagent-step-group-calls',
        children: `<ol class="subagent-step-list">${group.calls.map((call) => stepRow(call, h)).join('')}</ol>`,
      })
      + '</li>';
  }

  function renderSteps(child, idSuffix, h) {
    if (!child.terminal && !child.steps?.length) {
      return `<p class="subagent-live-summary">${escapeHtml(child.summary)}</p>`
        + `<p class="subagent-step-note">${escapeHtml(jt('chat.subagentMonitor.liveStepsPending', 'Tool steps appear here as they run.'))}</p>`;
    }
    const steps = child.steps || [];
    if (!steps.length) {
      // Reports written before the step log carry only the tool names and a count.
      const note = [...(child.tools || []), child.stepCount ? stepCountLabel(child.stepCount) : ''].filter(Boolean).join(' · ');
      return note ? `<p class="subagent-step-note">${escapeHtml(note)}</p>` : '';
    }
    const unrecorded = Math.max(0, (child.stepCount || 0) - steps.length);
    const rows = modelUtils.groupSteps(steps).map((group) => groupRow(group, child, idSuffix, h));
    const rest = rows.slice(VISIBLE_STEP_GROUPS);
    let html = `<ol class="subagent-step-list">${rows.slice(0, VISIBLE_STEP_GROUPS).join('')}</ol>`;
    if (rest.length) {
      html += h.disclosure('steps-more', child, idSuffix, {
        className: 'subagent-more-trigger',
        children: `<span>${escapeHtml(jt('chat.subagentMonitor.stepsMore', '+ {count} more', { count: rest.length }))}</span>`,
      }, {
        className: 'subagent-more-detail',
        children: `<ol class="subagent-step-list">${rest.join('')}</ol>`,
      });
    }
    if (unrecorded) {
      html += `<p class="subagent-step-note">${escapeHtml(jtn('chat.subagentMonitor.stepsNotRecorded', unrecorded, { count: unrecorded }, '+ {count} step not recorded', '+ {count} steps not recorded'))}</p>`;
    }
    return html;
  }

  // The full task the parent wrote, as plain text: three lines with Show all
  // when it is longer. `prefix` keeps the Task and Transcript disclosures apart.
  function taskBody(child, idSuffix, h, prefix) {
    const prompt = child.prompt || '';
    if (!prompt) return '';
    const text = `<p class="subagent-task-text">${escapeHtml(prompt)}</p>`;
    if (prompt.length <= 240 && prompt.split('\n').length <= 3) return text;
    const toggle = h.disclosure(prefix, child, idSuffix, {
      className: 'subagent-more-trigger subagent-task-toggle',
      children: `<span class="subagent-task-more">${escapeHtml(jt('chat.subagentMonitor.showAll', 'Show all'))}</span>`
        + `<span class="subagent-task-less">${escapeHtml(jt('chat.subagentMonitor.showLess', 'Show less'))}</span>`,
    }, { className: 'subagent-task-full', children: text });
    return `<div class="subagent-task"><p class="subagent-task-text subagent-task-preview">${escapeHtml(prompt)}</p>${toggle}</div>`;
  }

  // ---- Transcript ------------------------------------------------------

  // Thoughts and notes repaint with every transcript change: keep their markup.
  const markdownCache = new Map();
  function markdown(text, h) {
    if (markdownCache.has(text)) return markdownCache.get(text);
    const html = h.renderMarkdown(text);
    if (markdownCache.size >= 120) markdownCache.delete(markdownCache.keys().next().value);
    markdownCache.set(text, html);
    return html;
  }

  function note(text) {
    return text ? `<p class="subagent-step-note">${escapeHtml(text)}</p>` : '';
  }

  const fieldCut = () => jt('chat.subagentMonitor.transcriptFieldCut', 'Cut to keep the chat light.');

  function parseInput(text) {
    if (!text) return null;
    try {
      const value = JSON.parse(text);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (_error) {
      return null;
    }
  }

  // The chat's own status words: a failed call is "errored", a stopped one "cancelled".
  function chatStatus(status) {
    return { failed: 'errored', interrupted: 'cancelled' }[status] || status;
  }

  function callStatusLabel(status) {
    if (status === 'running') return jt('chat.subagentMonitor.callRunning', 'Running');
    if (status === 'failed') return jt('chat.subagentMonitor.callFailed', 'Failed');
    if (status === 'interrupted') return jt('chat.subagentMonitor.callStopped', 'Stopped');
    return jt('chat.subagentMonitor.callCompleted', 'Completed');
  }

  // One tool call: the chat's own one-line header, and its input and output
  // through the chat's tool detail body when opened.
  // The chat's own detail body, but its Show more / copy text never enters the
  // chat's shared registry: transcript fields stay under the preview cap, so
  // the DOM holds the full text, and 80 calls would evict the chat's entries.
  let builder = null;
  function detailBuilder() {
    if (!builder && typeof toolDetailBody.createToolDetailBody === 'function') {
      builder = toolDetailBody.createToolDetailBody({ toolCallUtils, registerFullText: () => false });
    }
    return builder;
  }

  function callRow(entry, index, child, idSuffix, h) {
    const input = parseInput(entry.input);
    const running = entry.status === 'running';
    const status = chatStatus(entry.status);
    const header = toolCallUtils.buildToolHeaderInner({
      status,
      isRunning: running,
      displayToolName: entry.display,
      summary: input ? toolCallUtils.formatToolCallSummary(entry.tool, input) : '',
      durationLabel: running ? '' : toolCallUtils.formatToolDurationMs(entry.ms),
      statusLabel: callStatusLabel(entry.status),
      failureSummary: entry.status === 'failed' ? entry.errorCode : '',
    }, { escapeHtml });
    const token = `subagent-call-${String(child.key).replace(/[^A-Za-z0-9_-]/g, '-')}${idSuffix}-${index}`;
    const body = detailBuilder()?.buildDetailBodyMarkup({
      toolName: entry.tool,
      toolKind: toolCallUtils.normalizeToolKind(entry.tool),
      inputJson: entry.input,
      outputText: entry.output,
      isError: entry.status === 'failed',
      errorCode: entry.errorCode,
      status,
      domToken: token,
    }) || '';
    const cut = [
      entry.outputChars ? jt('chat.subagentMonitor.transcriptOutputCut', 'Output cut: {shown} of {total} characters kept.', {
        shown: entry.output.length.toLocaleString(), total: entry.outputChars.toLocaleString(),
      }) : '',
      entry.inputTruncated ? jt('chat.subagentMonitor.transcriptInputCut', 'Input cut.') : '',
    ].filter(Boolean).join(' ');
    return '<li class="subagent-transcript-item">' + h.disclosure('call', child, `${idSuffix}-${index}`, {
      className: 'tool-run-toggle subagent-transcript-call',
      children: header,
    }, {
      className: 'subagent-transcript-call-detail',
      children: body + note(cut),
    }) + '</li>';
  }

  // One thought: "Thought", its first sentence and how long it took; opened,
  // the whole thought. A live one only shimmers (its text is not streamed).
  function thoughtRow(entry, index, child, idSuffix, h) {
    const first = entry.text.split(/(?<=[.!?])\s/)[0] || '';
    const head = h.stateDot(entry.live ? 'pending' : 'muted')
      + `<span class="reasoning-row-name">${escapeHtml(jt('chat.subagentMonitor.thought', 'Thought'))}</span>`
      + `<span class="reasoning-row-main${entry.live ? ' shimmer-active' : ''}">${escapeHtml(entry.live ? jt('chat.subagentMonitor.thinking', 'Thinking…') : first)}</span>`
      + '<span class="reasoning-row-status-cluster" aria-hidden="true">'
      + (entry.ms ? `<span class="reasoning-row-meta">${escapeHtml(toolCallUtils.formatToolDurationMs(entry.ms))}</span>` : '')
      + (entry.live || !entry.text ? '' : '<span class="reasoning-row-caret inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>')
      + '</span>';
    if (entry.live || !entry.text) {
      return `<li class="subagent-transcript-item"><div class="reasoning-row-header subagent-transcript-thought">${head}</div></li>`;
    }
    return '<li class="subagent-transcript-item">' + h.disclosure('thought', child, `${idSuffix}-${index}`, {
      className: 'reasoning-row-header subagent-transcript-thought',
      children: head,
    }, {
      className: 'subagent-transcript-thought-body',
      children: `<div class="chat-bubble-markdown" dir="auto">${markdown(entry.text, h)}</div>${entry.truncated ? note(fieldCut()) : ''}`,
    }) + '</li>';
  }

  // The work between two notes: one row in the chat's tool-run grammar ("Read
  // 2 files, searched once, thought twice"); opened, each thought and call.
  function runRow(members, child, idSuffix, h) {
    const tools = members.filter(({ entry }) => entry.kind === 'tool').map(({ entry }) => ({
      tool: entry.tool, toolLabel: entry.display, label: entry.display, durationMs: entry.ms, status: chatStatus(entry.status),
    }));
    const thoughts = members.length - tools.length;
    const summary = toolCallUtils.summarizeToolRun(tools);
    const thinking = members.some(({ entry }) => entry.live);
    const thoughtPhrase = thoughts
      ? jtn('chat.subagentMonitor.thoughtCount', thoughts, { count: thoughts }, 'thought once', 'thought {count} times') : '';
    const sentence = [summary.sentence, thoughtPhrase].filter(Boolean).join(jt('chat.toolRun.separator', ', '));
    const inner = toolCallUtils.buildToolRunToggleInner({
      ...summary,
      sentence: sentence.charAt(0).toLocaleUpperCase() + sentence.slice(1),
      live: summary.live || thinking,
      liveLabel: summary.live ? summary.liveLabel : (thinking ? jt('chat.subagentMonitor.thinking', 'Thinking…') : ''),
    }, { escapeHtml });
    const rows = members.map(({ entry, index }) => (entry.kind === 'tool'
      ? callRow(entry, index, child, idSuffix, h)
      : thoughtRow(entry, index, child, idSuffix, h))).join('');
    return '<li class="subagent-transcript-item">' + h.disclosure('run', child, `${idSuffix}-${members[0].index}`, {
      className: 'tool-run-toggle subagent-transcript-run-toggle',
      children: inner,
    }, {
      className: 'subagent-transcript-run',
      children: `<ol class="subagent-transcript">${rows}</ol>`,
    }) + '</li>';
  }

  function noteRow(entry, h) {
    return '<li class="subagent-transcript-item subagent-transcript-note chat-bubble-markdown" dir="auto">'
      + markdown(entry.text, h) + (entry.truncated ? note(fieldCut()) : '') + '</li>';
  }

  // What Jenny asked, the child's notes with its work folded between them,
  // then its answer and evidence. Disclosure ids key on the entry index, so a
  // live repaint keeps open rows open.
  function renderTranscript(child, idSuffix, h) {
    const rows = [];
    let run = [];
    const flush = () => {
      if (run.length) rows.push(runRow(run, child, idSuffix, h));
      run = [];
    };
    (child.transcript || []).forEach((entry, index) => {
      if (entry.kind === 'text') {
        flush();
        rows.push(noteRow(entry, h));
      } else {
        run.push({ entry, index });
      }
    });
    flush();
    const dropped = child.transcriptDropped
      ? note(jtn('chat.subagentMonitor.transcriptDropped', child.transcriptDropped, { count: child.transcriptDropped },
        '{count} later step was not kept.', '{count} later steps were not kept.'))
      : '';
    const working = !child.terminal && !child.transcript?.some((entry) => entry.live || entry.status === 'running')
      ? `<p class="subagent-transcript-live shimmer-active">${escapeHtml(child.summary)}</p>` : '';
    const receipts = renderMessageReceipts(child);
    const jump = !child.terminal
      ? '<div class="subagent-jump-wrap" hidden>' + actionButton({
        id: 'subagent-jump-latest', variant: 'ghost', size: 'sm',
        label: jt('chat.subagentMonitor.jumpToLatest', 'Jump to latest'),
        dataset: { 'subagent-jump-latest': 'true' },
      }) + '</div>'
      : '';
    return h.section(jt('chat.subagentMonitor.sectionAsked', 'Jenny asked'), taskBody(child, idSuffix, h, 'transcript-task'))
      + `<ol class="subagent-transcript subagent-transcript--top">${rows.join('')}${receipts}</ol>`
      + dropped + working + jump
      + (child.terminal ? h.renderAnswer(child) : '')
      + h.section(jt('chat.subagentMonitor.sectionEvidence', 'Evidence'), h.renderEvidence(child));
  }

  function receiptStatusLabel(entry) {
    if (entry.status === 'included') return jt('chat.subagentMonitor.receiptIncluded', 'Included in request');
    if (entry.status === 'queued') return jt('chat.subagentMonitor.receiptQueued', 'Queued');
    if (entry.status === 'delivery_unknown') return jt('chat.subagentMonitor.receiptUnknown', 'Delivery unknown');
    const detail = entry.reason === 'truncated_from_prompt' ? jt('chat.subagentMonitor.receiptTruncatedReason', 'trimmed from prompt')
      : entry.reason === 'route_changed' ? jt('chat.subagentMonitor.receiptRouteChanged', 'model changed')
      : entry.reason === 'owner_stopped' ? jt('chat.subagentMonitor.receiptStopped', 'helper stopped')
      : entry.reason === 'settled_before_inclusion' ? jt('chat.subagentMonitor.receiptSettled', 'helper finished first') : '';
    const base = jt('chat.subagentMonitor.receiptNotDelivered', 'Not delivered');
    return detail ? `${base} (${detail})` : base;
  }

  function renderMessageReceipts(child) {
    const list = Array.isArray(child.messages) ? child.messages : [];
    if (!list.length) return '';
    return list.map((entry) => {
      const sender = entry.sender === 'parent' ? jt('chat.subagentMonitor.senderJenny', 'Jenny') : jt('chat.subagentMonitor.senderYou', 'You');
      const tone = entry.status === 'included' ? 'included' : entry.status === 'queued' ? 'queued'
        : entry.status === 'delivery_unknown' ? 'unknown' : 'failed';
      return `<li class="subagent-transcript-item subagent-message-receipt subagent-message-receipt--${tone}" data-message-action-id="${escapeHtml(entry.action_id || '')}">`
        + '<div class="subagent-message-receipt-head">'
        + `<span class="subagent-message-receipt-sender">${escapeHtml(sender)}</span>`
        + `<span class="subagent-message-receipt-status">${escapeHtml(receiptStatusLabel(entry))}</span>`
        + '</div>'
        + (entry.excerpt ? `<p class="subagent-message-receipt-body" dir="auto">${escapeHtml(entry.excerpt)}</p>` : '')
        + (entry.truncated ? note(fieldCut()) : '')
        + '</li>';
    }).join('');
  }

  // ---- The page's own chrome (row 206 C32) ---------------------------------

  const ICON_BACK = '<svg class="subagent-monitor-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 4L6 8l4 4"/></svg>';
  const LIST_CHEVRON = '<span class="session-rail-chevron inv-disclosure-chevron" aria-hidden="true"></span>';

  // Inside the Helpers rail panel the detail monitor shows one back control, "Helpers", carrying the helper id so
  // returning to the Helpers list puts focus back on that helper's row.
  const helperRunId = (key, childKey) => `helper:${key}:${childKey}`;
  function helpersHeader(viewModel) {
    const html = ICON_BACK + `<span>${escapeHtml(jt('chat.workbench.view.helpers', 'Helpers'))}</span>`;
    return '<div class="subagent-monitor-header">' + actionButton({
      id: 'subagent-helpers-back', plain: true, className: 'subagent-monitor-back', trustedHtml: html,
      ariaLabel: jt('chat.subagentMonitor.backToHelpers', 'Back to Helpers'), title: jt('chat.subagentMonitor.backToHelpers', 'Back to Helpers'),
      dataset: { 'subagent-helpers-back': helperRunId(viewModel?.key, viewModel?.selectedKey) },
    }) + '</div>';
  }

  function runsHeader(viewModel) {
    const html = ICON_BACK + `<span>${escapeHtml(jt('runs.back', 'Runs'))}</span>`;
    return '<div class="subagent-monitor-header">' + actionButton({
      id: 'subagent-runs-back', plain: true, className: 'subagent-monitor-back', trustedHtml: html,
      ariaLabel: jt('runs.backAria', 'Back to Runs'), title: jt('runs.backAria', 'Back to Runs'),
      dataset: { 'subagent-runs-back': helperRunId(viewModel?.key, viewModel?.selectedKey) },
    }) + '</div>';
  }

  function helperListDot(row) {
    if (row.live) return '<span class="status-dot status-dot--active session-rail-dot-pulse" aria-hidden="true"></span>';
    if (row.failed && row.terminalReason !== 'owner_stopped') return '<span class="status-dot status-dot--error" aria-hidden="true"></span>';
    return '';
  }

  function helperListRow(row) {
    const label = String(row.label || '').trim() || String(row.childKey || '');
    const status = String(row.statusLabel || '');
    return `<div class="session-rail-job" data-job-state="${row.live ? 'running' : 'done'}" data-subagent-helper-row="${escapeHtml(row.id)}">`
      + actionButton({
        plain: true, className: 'session-rail-fact session-rail-row', title: label,
        dataset: { 'subagent-list-open': row.id },
        trustedHtml: `<span class="session-rail-icon">${helperListDot(row)}</span>`
          + `<span class="session-rail-ellip">${escapeHtml(label)}</span>`
          + `<span class="session-rail-meta">${escapeHtml(status)}</span>`,
      }) + '</div>';
  }

  function readHelperRuns(messages, sid, ctrl) {
    const raw = Array.isArray(messages) && messages.length ? helperRuns(messages) : [];
    return raw.map((row) => {
      const live = row.attemptId ? ctrl?.getLive?.(row.attemptId) : null;
      if (!live || live.sessionId !== sid || !row.live) return row;
      const stopping = live.status === 'stopping';
      return { ...row, stopping, status: live.status || row.status, statusLabel: stopping ? jt('chat.subagentMonitor.stopping', 'Stopping…') : row.statusLabel };
    });
  }

  function helperRowData(row) {
    return {
      id: row.id, kind: 'helper',
      label: jt('runs.helperRow', 'Helper: {name}', { name: String(row.label || '').trim() || String(row.childKey || '') }),
      detail: String(row.statusLabel || ''), startedAt: Number(row.startedAtMs) || 0, canStop: false,
    };
  }

  // Dedicated Helpers right-rail list page: header ("Helpers" + running count), Running group, Finished fold, or empty note.
  function renderHelpersList(rows, options = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const foldOpen = options.foldOpen !== false;
    const live = list.filter((row) => row.live).sort((a, b) => (b.startedAtMs || 0) - (a.startedAtMs || 0));
    const done = list.filter((row) => !row.live).sort((a, b) => (b.endedAtMs || b.startedAtMs || 0) - (a.endedAtMs || a.startedAtMs || 0));
    const header = '<div class="subagent-monitor-header">'
      + `<h2 class="subagent-monitor-title">${escapeHtml(jt('chat.workbench.view.helpers', 'Helpers'))}</h2>`
      + (live.length > 0 ? `<span class="subagent-monitor-meta">${escapeHtml(jt('backgroundTasks.runningCount', '{count} running', { count: live.length }))}</span>` : '')
      + '</div>';
    if (!list.length) {
      const empty = jt('runs.empty.helpers', 'No helpers yet. Jenny starts one when a job is big enough to split.');
      return `<div class="subagent-monitor-shell" data-subagent-page="list">${header}`
        + `<div class="subagent-monitor-body" data-subagent-page="list"><p class="background-tasks-empty">${escapeHtml(empty)}</p>`
        + '<span class="sr-only" role="status" aria-live="polite" data-subagent-list-announce></span></div></div>';
    }
    const heading = live.length
      ? `<div class="background-tasks-group"><span class="session-rail-divider-text">${escapeHtml(jt('backgroundTasks.groupRunning', 'Running'))}</span><span class="session-rail-divider-rule" aria-hidden="true"></span></div>`
      : '';
    let body = `<div class="background-tasks-list">${heading}${live.map(helperListRow).join('')}`;
    if (done.length) {
      body += `<div class="background-tasks-fold">${actionButton({
        plain: true, className: 'session-rail-divider', ariaExpanded: foldOpen,
        title: jt('backgroundTasks.groupFinished', 'Finished'), dataset: { 'subagent-list-fold': '' },
        trustedHtml: `${LIST_CHEVRON}<span class="session-rail-divider-text">${escapeHtml(jt('backgroundTasks.groupFinished', 'Finished'))}</span><span class="background-tasks-group-count">${done.length}</span><span class="session-rail-divider-rule" aria-hidden="true"></span>`,
      })}</div>`;
      if (foldOpen) body += done.map(helperListRow).join('');
    }
    body += '</div><span class="sr-only" role="status" aria-live="polite" data-subagent-list-announce></span>';
    return `<div class="subagent-monitor-shell" data-subagent-page="list">${header}<div class="subagent-monitor-body" data-subagent-page="list">${body}</div></div>`;
  }

  // Opened from a chat row or the Session column: Back returns to the view the panel showed before (the rail closes the page).
  function backHeader() {
    const label = jt('chat.subagentMonitor.back', 'Back');
    return '<div class="subagent-monitor-header">' + actionButton({
      id: 'subagent-panel-back', plain: true, className: 'subagent-monitor-back', trustedHtml: ICON_BACK + `<span>${escapeHtml(label)}</span>`,
      ariaLabel: label, title: label, dataset: { 'subagent-panel-back': 'true' },
    }) + '</div>';
  }

  // The helpers a chat's messages hold, as plain rows for the Runs list: one per child of every delegation
  // (the same keys and model the transcript cards and the monitor open with). Running ones carry no end time.
  function helperRuns(messages) {
    const list = (Array.isArray(messages) ? messages : []).filter((message) => modelUtils.hasDelegationData?.(message) || message?.tool_result?.metadata?._externalized === true);
    const keys = new Set();
    for (const message of list) {
      for (const step of [].concat(message.agent_status_steps || [], message.agent_progress_snapshot || [])) {
        const key = String(step?.toolCallId || step?.tool_call_id || step?.childTaskId || step?.taskId || '').trim().slice(0, 200);
        if (key) keys.add(key);
      }
      const callId = String(message.tool_result?.call_id || '').trim().slice(0, 200);
      if (callId) keys.add(callId);
    }
    const rows = [];
    for (const key of keys) {
      for (const child of modelUtils.buildMonitorFromMessages?.(list, key, '')?.children || []) {
        rows.push({
          id: helperRunId(key, child.key), delegationKey: key, childKey: child.key, label: child.label, live: !child.terminal,
          failed: child.status === 'failed', status: child.status, stopping: child.status === 'stopping',
          terminalReason: child.terminalReason || '', statusLabel: child.statusLabel, summary: child.summary || '',
          attemptId: child.attemptId || '', helperId: child.helperId || '',
          startedAtMs: child.startedAt || 0,
          endedAtMs: child.terminal ? child.updatedAt || 0 : 0,
        });
      }
    }
    return rows;
  }

  function stopReasonText(child) {
    const reason = child?.stopReason || '';
    if (reason === 'write_helper_unsupported' || child?.access === 'write' || child?.mode === 'write') {
      return jt('chat.subagentMonitor.stopWriteUnsupported', 'Stopping a writing helper is not available yet. Stop the turn to stop it.');
    }
    if (reason === 'connection_uncertain' || child?.uncertain) {
      return jt('chat.subagentMonitor.stopUncertain', 'Connection lost — helper status is uncertain until reconciled.');
    }
    if (child?.stopping || child?.status === 'stopping') {
      return jt('chat.subagentMonitor.stopping', 'Stopping…');
    }
    return jt('chat.subagentMonitor.stopUnavailable', 'Stopping one helper is not available yet. Stop the turn to stop them all.');
  }

  function stopButton(child) {
    const stopping = child?.stopping === true || child?.status === 'stopping';
    const enabled = Boolean(child && !child.terminal && child.canStop === true && child.controlRef && !child.uncertain && !stopping);
    const label = stopping ? jt('chat.subagentMonitor.stopping', 'Stopping…') : jt('chat.subagentMonitor.stop', 'Stop');
    if (enabled) {
      return actionButton({
        id: 'subagent-stop', label, className: 'subagent-detail-stop',
        ariaLabel: jt('chat.subagentMonitor.stopAria', 'Stop helper: {label}', { label: child.label || jt('chat.subagentMonitor.defaultHelper', 'helper') }),
        title: jt('chat.subagentMonitor.stopTitle', 'Stop only this helper'),
        dataset: { 'subagent-stop': 'true', 'subagent-control-ref': child.controlRef },
      });
    }
    const reason = stopReasonText(child);
    return actionButton({
      id: 'subagent-stop', label, className: 'subagent-detail-stop',
      title: reason, ariaDescription: reason, dataset: { 'subagent-stop': 'true' },
    }).replace(' type="button"', ' type="button" aria-disabled="true"');
  }

  // The label with its Stop while live (enabled only with a verified live controlRef), status line, access line, and live region.
  function detailHead(child, idSuffix, h) {
    const effort = child.reasoningEffort ? jt('chat.subagentMonitor.effortValue', '{effort} effort', { effort: child.reasoningEffort }) : '';
    const route = [child.model, child.provider, effort].filter(Boolean).join(' · ');
    const status = h.statusParts(child, route);
    const access = child.access === 'write'
      ? jt('chat.subagentMonitor.accessWrite', 'Helper with write access')
      : (child.access === 'read' ? jt('chat.subagentMonitor.accessRead', 'Read-only helper') : '');
    const notice = child.controlNotice
      ? `<p class="subagent-detail-notice" role="status">${escapeHtml(child.controlNotice)}</p>`
      : (child.uncertain ? `<p class="subagent-detail-notice" role="status">${escapeHtml(stopReasonText(child))}</p>` : '');
    return '<div class="subagent-detail-titlerow">'
      + `<h2 class="subagent-detail-title" id="subagentInspectorTitle${escapeHtml(idSuffix)}">${escapeHtml(child.label)}</h2>`
      + (child.terminal ? '' : stopButton(child)) + '</div>'
      + `<div class="subagent-detail-status">${h.stateDot(child.tone)}<span>${status.join(' · ')}</span></div>`
      + (access ? `<div class="subagent-detail-access">${escapeHtml(access)}</div>` : '')
      + notice
      + '<span class="sr-only" role="status" aria-live="polite" data-subagent-announce></span>';
  }

  function messageBox(idSuffix, child) {
    const ctrl = globalThis.rendererSubagentControls;
    const canSend = Boolean(child && child.canMessage === true && child.controlRef && !child.stopping && !child.uncertain);
    const canDraft = Boolean(child && !child.terminal && !canSend && child.messageReason === 'route_unbound' && child.mode !== 'write' && child.access !== 'write');
    if (!canSend && !canDraft) {
      const reason = child?.mode === 'write' || child?.access === 'write'
        ? jt('chat.subagentMonitor.msgWriteUnsupported', 'Messaging a writing helper is not available yet.')
        : child?.stopping ? jt('chat.subagentMonitor.stopping', 'Stopping…')
        : child?.uncertain ? jt('chat.subagentMonitor.stopUncertain', 'Connection lost — helper status is uncertain until reconciled.')
        : jt('chat.subagentMonitor.messagesUnavailable', 'A helper cannot take messages while it works. It reports back to Jenny when it finishes.');
      return '<div class="subagent-monitor-message">' + textField({
        id: `subagent-message${idSuffix}`, multiline: true, rows: 1, disabled: true, className: 'subagent-message-field',
        ariaLabel: jt('chat.subagentMonitor.messageLabel', 'Message to this helper'),
        hint: reason, dataset: { 'subagent-message': 'true' },
      }) + '</div>';
    }
    const draft = ctrl?.getDraft?.(child.attemptId) || '';
    const route = [child.model, child.provider].filter(Boolean).join(' · ');
    const hint = canSend
      ? (route
        ? jt('chat.subagentMonitor.msgDestinationHint', 'Sends to {route}. Enter sends, Shift+Enter for a new line.', { route })
        : jt('chat.subagentMonitor.msgEnterHint', 'Enter sends, Shift+Enter for a new line.'))
      : jt('chat.subagentMonitor.msgRouteUnbound', 'Draft is saved here. Send enables once this helper starts and its model is chosen.');
    const sendBtnRaw = actionButton({
      id: `subagent-message-send${idSuffix}`, variant: 'primary', size: 'sm',
      className: 'subagent-message-send', label: jt('common.send', 'Send'),
      title: canSend ? jt('common.send', 'Send') : hint,
      dataset: { 'subagent-message-send': 'true', 'subagent-attempt-id': child.attemptId || '' },
    });
    const sendBtn = canSend ? sendBtnRaw : sendBtnRaw.replace(' type="button"', ' type="button" aria-disabled="true"');
    return '<div class="subagent-monitor-message subagent-monitor-message--active">'
      + '<div class="subagent-message-row">'
      + textField({
        id: `subagent-message${idSuffix}`, multiline: true, rows: 1, disabled: false, value: draft,
        className: 'subagent-message-field',
        placeholder: jt('chat.subagentMonitor.messagePlaceholder', 'Message {label}…', { label: child.label || jt('chat.subagentMonitor.defaultHelper', 'helper') }),
        ariaLabel: jt('chat.subagentMonitor.messageLabel', 'Message to this helper'),
        hint, dataset: { 'subagent-message': child.attemptId || 'true' },
      })
      + sendBtn + '</div></div>';
  }

  return { ICON_BACK, backHeader, detailHead, helperRowData, helperRuns, helpersHeader, messageBox, readHelperRuns, renderHelpersList, renderSteps, renderTranscript, runsHeader, stepCountLabel, taskBody };
});
