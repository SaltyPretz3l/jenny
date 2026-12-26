(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-subagent-monitor-model'),
      require('../inventory/action-button'),
      require('../inventory/text-field')
    );
    return;
  }
  root.rendererSubagentMonitorActivity = factory(
    root.rendererSubagentMonitorModel || {},
    root.inventoryActionButton,
    root.inventoryTextField
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils, actionButton, textField) {
  'use strict';

  // One child's drill-in: its head, its Overview and its message box. The view
  // hands in its shared pieces (`h`: stateDot, disclosure, section,
  // renderAnswerHtml, copyButton, renderStep, elapsed, chips, tabbed). The
  // Transcript is renderer-subagent-monitor-transcript.js, loaded with the panel.
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function stepCountLabel(count) {
    return jtn('chat.subagentMonitor.stepCount', count, { count }, '{count} step', '{count} steps');
  }

  // ---- Overview (row 257, the panel spec of 2026-12-21) -----------------

  const sectionNote = (text) => `<p class="subagent-step-note">${escapeHtml(text)}</p>`;
  const CHEVRON = '<svg class="subagent-monitor-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';
  const briefCells = (label, text) => `<span class="subagent-brief-label">${escapeHtml(label)}</span><span class="subagent-brief-text">${escapeHtml(text)}</span>`;

  // The task the parent wrote: one row that opens to the whole of it; one the title already says in full is left out.
  function taskRow(child, idSuffix, h) {
    if (!child.prompt || child.prompt === child.label) return '';
    return h.disclosure('task', child, idSuffix, {
      className: 'subagent-brief-row',
      children: briefCells(jt('chat.subagentMonitor.sectionTask', 'Task'), child.prompt) + CHEVRON,
    }, { className: 'subagent-brief-full', children: `<p class="subagent-task-text">${escapeHtml(child.prompt)}</p>` });
  }

  // What it did, counted by kind; the row opens the Transcript when there is one to open.
  function workRow(child, h) {
    const summary = modelUtils.workSummary(child);
    if (!summary) return '';
    const cells = briefCells(jt('chat.subagentMonitor.work.label', 'Work'), summary);
    if (!h.tabbed || (child.pruned && !child.transcript?.length)) return `<div class="subagent-brief-row subagent-brief-row--static">${cells}</div>`;
    return actionButton({
      id: 'subagent-show-view', plain: true, className: 'subagent-brief-row', trustedHtml: cells + CHEVRON,
      title: jt('chat.subagentMonitor.openTranscript', 'Open the transcript'),
      dataset: { 'subagent-show-view': child.key, view: 'transcript' },
    });
  }

  // Why a failed helper stopped, in the owner's language (services/backend/helper-failure.js).
  const FAILURES = {
    bad_tool_call: () => jt('chat.subagentMonitor.failure.badToolCall', 'The model wrote a tool call that Jenny could not read.'),
    no_model: () => jt('chat.subagentMonitor.failure.noModel', 'No model was loaded.'),
    connection: () => jt('chat.subagentMonitor.failure.connection', 'Jenny lost the connection to the model.'),
    rate_limited: () => jt('chat.subagentMonitor.failure.rateLimited', 'The provider was limiting requests.'),
    context_full: () => jt('chat.subagentMonitor.failure.contextFull', 'The helper ran out of room for its conversation.'),
    generation: () => jt('chat.subagentMonitor.failure.generation', 'The model stopped with an error while it was writing.'),
    error: () => jt('chat.subagentMonitor.failure.error', 'The helper stopped with an error.'),
  };
  function failureReason(child) {
    const kind = child.failure?.kind;
    if (Object.hasOwn(FAILURES, kind || '')) return FAILURES[kind]();
    return child.error?.message || jt('chat.subagentMonitor.failure.plain', '{reason}.', { reason: child.terminalCopy });
  }

  // The helper's own chat could not be read: what the parent's report holds stays above this.
  function readFailed(child) {
    if (!child.readFailed) return '';
    return sectionNote(jt('chat.subagentMonitor.readFailed', "Could not read this helper's full chat."))
      + actionButton({
        id: 'subagent-retry-read', variant: 'ghost', size: 'sm', label: jt('chat.subagentMonitor.tryAgain', 'Try again'),
        dataset: { 'subagent-retry-read': child.key },
      });
  }

  function prose(title, text, h, after = '', aside = '') {
    return h.section(title, `<div class="subagent-answer">${h.renderAnswerHtml(text)}</div>${after}`, aside);
  }

  const found = (text, h) => (text ? prose(jt('chat.subagentMonitor.sectionFound', 'What it had found'), text, h) : '');

  // Without an answer the section falls back to the summary (cut and flattened to one line by persistence). A
  // completed child always answers, so its missing answer means a report written before the monitor kept one.
  function summarySection(child, h) {
    if (!child.summary) return '';
    const notSaved = child.success ? sectionNote(jt('chat.subagentMonitor.answerNotSaved', "The full answer wasn't saved for this run.")) : '';
    return prose(jt('chat.subagentMonitor.sectionSummary', 'Summary'), child.summary, h, notSaved);
  }

  function reportSection(child, body, h) {
    if (!body) return summarySection(child, h);
    const cut = child.answerTruncated
      ? sectionNote(jt('chat.subagentMonitor.reportCut', 'Cut at {max} characters.', { max: child.source === 'session' ? '32,000' : '4,000' }))
      : '';
    return prose(jt('chat.subagentMonitor.sectionReport', 'Report'), body, h, cut, h.copyButton(child));
  }

  // The live text repeats the notes before it: only what follows the last of them is being written now.
  function writtenNow(child) {
    const live = child.activity?.text || '';
    const at = child.lastNote ? live.lastIndexOf(child.lastNote) : 0;
    return at < 0 ? '' : live.slice(at + (child.lastNote || '').length).trim();
  }

  // Running: the live answer text, else the last note, then the current step as its transcript row. A helper also
  // queues between its steps, for the model: only one that has not begun shows the bare line.
  function nowSection(child, idSuffix, h) {
    const summary = `<p class="subagent-live-summary">${escapeHtml(child.summary)}</p>`;
    const live = writtenNow(child);
    const said = live || child.lastNote;
    const entries = modelUtils.transcriptEntries(child);
    const calls = entries.filter((entry) => entry.kind === 'tool');
    const step = calls.findLast((entry) => entry.status === 'running') || calls.at(-1);
    const row = step ? h.renderStep(step, entries.indexOf(step), child, idSuffix) : '';
    if (child.status === 'queued' && !said && !row) return `<div class="subagent-detail-section">${summary}</div>`;
    return h.section(jt('chat.subagentMonitor.sectionNow', 'Now'),
      (said ? `<div class="subagent-answer">${h.renderAnswerHtml(said)}</div>` : '')
      + (child.activity?.text_truncated ? sectionNote(jt('chat.subagentMonitor.liveTextTruncated', 'Live text limit reached. The final answer appears when this task finishes.')) : '')
      + (row ? `<ol class="subagent-transcript subagent-now-step">${row}</ol>` : '')
      + (said || row ? '' : summary)
      + sectionNote(jt('chat.subagentMonitor.reportLater', 'The report appears here when it finishes.')));
  }

  function mainSection(child, body, idSuffix, h) {
    if (!child.terminal) return nowSection(child, idSuffix, h);
    if (child.status === 'failed') {
      // An interrupted helper, or one that waits for the owner, has not failed: only its state is said.
      const readOnly = child.access !== 'write' && child.mode !== 'write' && !child.worktree && !['interrupted', 'needs_attention'].includes(child.terminalReason);
      const why = failureReason(child) + (readOnly ? ` ${jt('chat.subagentMonitor.nothingChanged', 'Nothing in the project was changed.')}` : '');
      return h.section(jt('chat.subagentMonitor.sectionWhy', 'Why it stopped'), `<div class="subagent-answer">${escapeHtml(why)}</div>`)
        + found(child.lastNote || child.answer, h);
    }
    if (child.status === 'completed' || child.status === 'partial') return reportSection(child, body, h);
    return found(child.lastNote || child.answer, h) || summarySection(child, h);
  }

  // The saved error, folded: a failed helper's code and detail, else the report's own error.
  function renderTechnicalDetails(child, idSuffix, h) {
    const { failure, error } = child;
    if (!failure && !error) return '';
    const code = String(failure?.code || error?.code || '').trim();
    const retry = error ? `<p>${escapeHtml(error.retryable === true ? jt('chat.subagentMonitor.retryableYes', 'Retryable: yes') : jt('chat.subagentMonitor.retryableNo', 'Retryable: no'))}</p>` : '';
    return h.disclosure('error', child, idSuffix, {
      className: 'subagent-technical-trigger',
      children: `<span>${escapeHtml(jt('chat.subagentMonitor.technicalDetails', 'Technical details{code}', { code: code ? ` · ${code}` : '' }))}</span><span class="subagent-disclosure-label">${escapeHtml(jt('chat.subagentMonitor.expand', 'Expand'))}</span>`,
    }, {
      className: 'subagent-technical-detail',
      children: `<p>${escapeHtml((failure ? failure.detail || failure.message : error.message) || jt('chat.subagentMonitor.noAdditionalDetails', 'No additional details.'))}</p>${retry}`,
    });
  }

  // Not finished, Task, Work, then the one section the helper's state calls for.
  function renderOverview(child, idSuffix, h) {
    const report = modelUtils.splitReport(child.answer);
    const left = child.status === 'partial' && report.left
      ? `<p class="subagent-detail-note">${h.stateDot('warning')}<span>${escapeHtml(jt('chat.subagentMonitor.notFinished', 'Not finished: {left}', { left: report.left }))}</span></p>`
      : '';
    const brief = taskRow(child, idSuffix, h) + workRow(child, h);
    return left + (brief ? `<div class="subagent-brief">${brief}</div>` : '')
      + mainSection(child, report.body, idSuffix, h)
      + readFailed(child)
      + (child.terminal && child.pruned ? sectionNote(jt('chat.subagentMonitor.stepsCleared', 'The steps of this helper were cleared to save space.')) : '');
  }

  // ---- The page's own chrome (row 206 C32) ---------------------------------

  const ICON_BACK = '<svg class="subagent-monitor-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 4L6 8l4 4"/></svg>';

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
      label: String(row.label || '').trim() || String(row.childKey || ''),
      detail: String(row.statusLabel || ''), startedAt: Number(row.startedAtMs) || 0, canStop: false,
    };
  }

  // The Helpers list page (row 257 2B): its projection and markup live in the lazily loaded helpers-list module, which the rail
  // loads before it paints; the export stays here so the monitor view's surface is stable.
  function renderHelpersList(rows, options = {}) {
    const mod = globalThis.rendererSubagentHelpersList || (typeof require === 'function' ? require('./renderer-subagent-helpers-list') : null);
    return mod ? mod.renderHelpersList(rows, options) : '';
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
          toolCallId: child.toolCallId || key, ordinal: child.ordinal || 0, model: child.model || '',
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
    const enabled = Boolean(child && !child.terminal && child.canStop === true && (child.controlRef || child.helperSessionId) && !child.uncertain && !stopping);
    const label = stopping ? jt('chat.subagentMonitor.stopping', 'Stopping…') : jt('chat.subagentMonitor.stop', 'Stop');
    if (enabled) {
      return actionButton({
        id: 'subagent-stop', label, size: 'sm', className: 'subagent-detail-stop',
        ariaLabel: jt('chat.subagentMonitor.stopAria', 'Stop helper: {label}', { label: child.label || jt('chat.subagentMonitor.defaultHelper', 'helper') }),
        title: jt('chat.subagentMonitor.stopTitle', 'Stop only this helper'),
        dataset: { 'subagent-stop': 'true', 'subagent-control-ref': child.controlRef },
      });
    }
    const reason = stopReasonText(child);
    return actionButton({
      id: 'subagent-stop', label, size: 'sm', className: 'subagent-detail-stop',
      title: reason, ariaDescription: reason, dataset: { 'subagent-stop': 'true' },
    }).replace(' type="button"', ' type="button" aria-disabled="true"');
  }

  // The title, one status line (state, time, steps), access line, notices and live region. Its actions are the header's.
  function detailHead(child, idSuffix, h) {
    const status = [escapeHtml(child.statusLabel), h.elapsed(child), child.stepCount ? escapeHtml(stepCountLabel(child.stepCount)) : ''].filter(Boolean);
    const access = child.write?.kind === 'worktree' ? jt('approval.block.helper.worktree', 'Works on its own copy')
      : child.write?.kind === 'shared' ? jt('approval.block.helper.shared', 'Edits the project folder')
      : child.access === 'write'
      ? jt('chat.subagentMonitor.accessWrite', 'Helper with write access')
      : (child.access === 'read' ? jt('chat.subagentMonitor.accessRead', 'Read-only helper') : '');
    const notice = child.controlNotice
      ? `<p class="subagent-detail-notice" role="status">${escapeHtml(child.controlNotice)}</p>`
      : (child.uncertain ? `<p class="subagent-detail-notice" role="status">${escapeHtml(stopReasonText(child))}</p>` : '');
    return '<div class="subagent-detail-titlerow">'
      + `<h2 class="subagent-detail-title" id="subagentInspectorTitle${escapeHtml(idSuffix)}">${escapeHtml(child.label)}</h2>`
      + (typeof h.chips === 'function' ? h.chips(child) : '')
      + '</div>'
      + `<div class="subagent-detail-status">${h.stateDot(child.tone)}<span>${status.join(' · ')}</span></div>`
      + (access ? `<div class="subagent-detail-access">${escapeHtml(access)}</div>` : '')
      + notice
      + '<span class="sr-only" role="status" aria-live="polite" data-subagent-announce></span>';
  }

  function messageBox(idSuffix, child) {
    const ctrl = globalThis.rendererSubagentControls;
    const canSend = Boolean(child && child.canMessage === true && (child.controlRef || child.helperSessionId) && !child.stopping && !child.uncertain);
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
    const route = [modelUtils.shownModel?.(child.model), child.provider].filter(Boolean).join(' · ');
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
        placeholder: jt('chat.subagentMonitor.messagePlaceholder', 'Message this helper…'),
        ariaLabel: jt('chat.subagentMonitor.messageLabel', 'Message to this helper'),
        hint, dataset: { 'subagent-message': child.attemptId || 'true' },
      })
      + sendBtn + '</div></div>';
  }

  return { ICON_BACK, backHeader, detailHead, failureReason, helperRowData, helperRuns, helpersHeader, messageBox, readFailed, readHelperRuns, renderHelpersList, renderOverview, renderTechnicalDetails, runsHeader, stepCountLabel, stopButton, taskRow };
});
