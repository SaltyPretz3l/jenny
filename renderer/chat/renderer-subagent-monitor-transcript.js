/* renderer/chat/renderer-subagent-monitor-transcript.js -- one helper's Transcript (row 257, UMD).

   Loaded lazily by the monitor controller; the view reads it at call time. The Task row, then one list: the helper's
   notes, each of its steps on a line (action, target, what came back), its thoughts and the messages sent to it, then
   one closing line. A note, a target, a reason and a tool's output are model text: escaped, or through the view's
   sanitized markdown (`h.renderMarkdown`). The view hands in its shared pieces (`h`: stateDot, disclosure,
   renderMarkdown, taskRow, failureReason, readFailed). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-subagent-monitor-model'),
      require('./tool-call-utils'),
      require('./renderer-tool-detail-body'),
      require('../inventory/action-button')
    );
    return;
  }
  root.rendererSubagentMonitorTranscript = factory(
    root.rendererSubagentMonitorModel || {},
    root.toolCallUtils || {},
    root.rendererToolDetailBody || {},
    root.inventoryActionButton
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils, toolCallUtils, toolDetailBody, actionButton) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const REASON_CHARS = 80;

  // Thoughts and notes repaint with every transcript change: keep their markup, the least recently drawn out first. The
  // bound is on their text, above what two panes can show (256 KiB each), so one paint never evicts what it needs.
  const MAX_CACHED_CHARS = 1_000_000;
  const markdownCache = new Map();
  let cachedChars = 0;
  function markdown(text, h) {
    let html = markdownCache.get(text);
    if (html === undefined) {
      html = h.renderMarkdown(text, { breaks: true });
      cachedChars += text.length;
    }
    markdownCache.delete(text);
    markdownCache.set(text, html);
    while (cachedChars > MAX_CACHED_CHARS) {
      const oldest = markdownCache.keys().next().value;
      markdownCache.delete(oldest);
      cachedChars -= oldest.length;
    }
    return html;
  }

  const note = (text, extra = '') => (text ? `<p class="subagent-step-note${extra}">${escapeHtml(text)}</p>` : '');
  const fieldCut = () => jt('chat.subagentMonitor.transcriptFieldCut', 'Cut to keep the chat light.');
  // `key`: the repaint drops the rows a session transcript let go of from the front by it, and patches the rest in place.
  const item = (key, inner) => `<li class="subagent-transcript-item" data-row="${key}">${inner}</li>`;

  // ---- Row ids -----------------------------------------------------------

  // A row's place in the disclosure ids: its call id, else its place in the whole run (a session transcript drops
  // its oldest entries, so those are counted in). A call id a model used twice gets a count.
  const repeats = new WeakMap();
  function rowKey(entry, index, child) {
    const place = index + (child.transcriptDroppedFrom === 'start' ? child.transcriptDropped || 0 : 0);
    if (!entry.callId) return `n${place}`;
    let seen = repeats.get(child.transcript);
    if (!seen) {
      const count = new Map();
      seen = new Map();
      for (const each of child.transcript) {
        if (!each.callId) continue;
        const nth = count.get(each.callId) || 0;
        count.set(each.callId, nth + 1);
        if (nth) seen.set(each, nth);
      }
      repeats.set(child.transcript, seen);
    }
    const id = `c-${entry.callId.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    return seen.has(entry) ? `${id}-${seen.get(entry)}` : id;
  }

  // ---- A tool call -------------------------------------------------------

  function parseInput(text) {
    if (!text) return null;
    try {
      const value = JSON.parse(text);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (_error) {
      return null;
    }
  }

  const textOf = (value) => (typeof value === 'string' ? value : '');
  const baseName = (path) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop();

  const reading = () => [jt('chat.subagentMonitor.step.read', 'Read'), jt('chat.subagentMonitor.step.reading', 'Reading')];
  const searching = () => [jt('chat.subagentMonitor.step.searched', 'Searched'), jt('chat.subagentMonitor.step.searching', 'Searching')];
  const listing = () => [jt('chat.subagentMonitor.step.listed', 'Listed'), jt('chat.subagentMonitor.step.listing', 'Listing')];
  const same = (word) => () => [word(), word()];
  // tool -> [finished, running]
  const VERBS = {
    read_file: reading,
    grep_search: searching,
    glob_files: listing,
    list_dir: listing,
    git_log: same(() => jt('chat.subagentMonitor.step.gitLog', 'Git log')),
    git_show: same(() => jt('chat.subagentMonitor.step.gitShow', 'Git show')),
    git_status: same(() => jt('chat.subagentMonitor.step.gitStatus', 'Git status')),
    git_diff: same(() => jt('chat.subagentMonitor.step.gitDiff', 'Git diff')),
    write_file: () => [jt('chat.subagentMonitor.step.wrote', 'Wrote'), jt('chat.subagentMonitor.step.writing', 'Writing')],
    edit_file: () => [jt('chat.subagentMonitor.step.edited', 'Edited'), jt('chat.subagentMonitor.step.editing', 'Editing')],
  };

  // { action, target, full }: what a step's line says; `full` is the target's tooltip.
  function words(entry, input) {
    const verbs = Object.hasOwn(VERBS, entry.tool) ? VERBS[entry.tool]() : null;
    const action = verbs ? verbs[entry.status === 'running' ? 1 : 0] : entry.display;
    const from = input || {};
    // A running step's path is withheld until the call is let through.
    const path = [textOf(from.path) || textOf(from.file_path)].find((value) => value !== '<path>') || '';
    // A step log without inputs keeps its own target.
    if (!input) return { action, target: entry.target || '', full: entry.target || '' };
    if (!verbs) {
      const summary = toolCallUtils.formatToolCallSummary(entry.tool, input);
      const target = summary === toolCallUtils.getToolDisplayName(entry.tool) ? '' : summary;
      return { action, target, full: target };
    }
    if (entry.tool === 'grep_search') {
      const pattern = textOf(from.pattern);
      return {
        action,
        target: path ? jt('chat.subagentMonitor.step.patternIn', '“{pattern}” in {where}', { pattern, where: baseName(path) })
          : (pattern ? `“${pattern}”` : ''),
        full: path ? jt('chat.subagentMonitor.step.patternIn', '“{pattern}” in {where}', { pattern, where: path }) : pattern,
      };
    }
    if (entry.tool === 'glob_files' || entry.tool === 'list_dir') {
      const target = textOf(from.pattern) || path;
      return { action, target, full: target };
    }
    const full = path || (entry.tool.startsWith('git_') ? textOf(from.ref) || textOf(from.revision) || textOf(from.commit) : '');
    return { action, target: baseName(full), full };
  }

  // What came back, from the saved result's own facts.
  function hintText(entry) {
    const hint = entry.hint;
    const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    if (!hint) return entry.range || '';
    if (hint.kind === 'lines' && whole(hint.start) !== null && whole(hint.end) !== null) {
      return jt('chat.subagentMonitor.step.lines', 'lines {start}–{end}', { start: hint.start, end: hint.end });
    }
    if (hint.kind === 'changes' && whole(hint.added) !== null && whole(hint.removed) !== null) {
      return jt('chat.subagentMonitor.step.changes', '+{added} −{removed}', { added: hint.added, removed: hint.removed });
    }
    const count = whole(hint.count);
    if (count === null) return '';
    if (hint.kind === 'matches') {
      return count ? jtn('chat.subagentMonitor.step.matches', count, { count }, '{count} match', '{count} matches')
        : jt('chat.subagentMonitor.step.noMatches', 'no matches');
    }
    return hint.kind === 'files' ? jtn('chat.subagentMonitor.step.files', count, { count }, '{count} file', '{count} files') : '';
  }

  // A failed step says why: the first line it got back.
  function failureLine(entry) {
    const first = String(entry.output || '').trim().split('\n')[0];
    return first.length > REASON_CHARS ? `${first.slice(0, REASON_CHARS - 1)}…` : first;
  }

  // The chat's own status words: a failed call is "errored", a stopped one "cancelled".
  function chatStatus(status) {
    return { failed: 'errored', interrupted: 'cancelled' }[status] || status;
  }

  function callStatusLabel(status) {
    if (status === 'running') return jt('chat.subagentMonitor.callRunning', 'Running');
    if (status === 'failed') return jt('chat.subagentMonitor.callFailed', 'Failed');
    if (status === 'interrupted') return jt('chat.subagentMonitor.stopped', 'Stopped');
    return jt('chat.subagentMonitor.callCompleted', 'Completed');
  }

  // The chat's own detail body, but its Show more / copy text never enters the chat's shared registry: transcript
  // fields stay under the preview cap, so the DOM holds the full text, and many calls would evict the chat's entries.
  let builder = null;
  function detailBuilder() {
    if (!builder && typeof toolDetailBody.createToolDetailBody === 'function') {
      builder = toolDetailBody.createToolDetailBody({ toolCallUtils, registerFullText: () => false });
    }
    return builder;
  }

  // One step on one line, in the chat's tool header; its input and output open under it.
  function callRow(entry, index, child, idSuffix, h) {
    const input = parseInput(entry.input);
    const running = entry.status === 'running';
    const status = chatStatus(entry.status);
    const said = words(entry, input);
    let header = toolCallUtils.buildToolHeaderInner({
      status,
      isRunning: running,
      displayToolName: said.action,
      summary: said.target,
      secondaryMeta: running ? '' : (entry.status === 'failed' ? failureLine(entry) : hintText(entry)),
      statusLabel: callStatusLabel(entry.status),
    }, {
      escapeHtml,
      renderSummary: (target) => `<span class="tool-call-summary" title="${escapeHtml(said.full)}">${escapeHtml(target)}</span>`,
    });
    // A dot means "look here": a finished or stopped step has none.
    if (!running && entry.status !== 'failed') header = header.replace(/^<span class="status-dot [^>]*><\/span>/, '');
    const key = rowKey(entry, index, child);
    const body = detailBuilder()?.buildDetailBodyMarkup({
      toolName: entry.tool,
      toolKind: toolCallUtils.normalizeToolKind(entry.tool),
      inputJson: entry.input,
      outputText: entry.output,
      isError: entry.status === 'failed',
      errorCode: entry.errorCode,
      status,
      domToken: `subagent-call-${String(child.key).replace(/[^A-Za-z0-9_-]/g, '-')}${idSuffix}-${key}`,
    }) || '';
    const cut = [
      entry.outputChars ? jt('chat.subagentMonitor.transcriptOutputCut', 'Output cut: {shown} of {total} characters kept.', {
        shown: entry.output.length.toLocaleString(), total: entry.outputChars.toLocaleString(),
      }) : '',
      entry.inputTruncated ? jt('chat.subagentMonitor.transcriptInputCut', 'Input cut.') : '',
    ].filter(Boolean).join(' ');
    const took = running ? '' : toolCallUtils.formatToolDurationMs(entry.ms);
    return item(key, h.disclosure('call', child, `${idSuffix}-${key}`, {
      className: 'tool-run-toggle subagent-transcript-call',
      children: header,
    }, {
      className: 'subagent-transcript-call-detail',
      children: body + note(cut) + note(took ? jt('chat.subagentMonitor.step.took', 'Took {duration}', { duration: took }) : ''),
    }));
  }

  // ---- Thoughts, notes and messages --------------------------------------

  // One line, "Thought for 3s", that opens to the thought. A live one only shimmers (its text is not streamed);
  // an empty one is not drawn.
  function thoughtRow(entry, index, child, idSuffix, h) {
    const key = rowKey(entry, index, child);
    if (entry.live) {
      return item(key, '<div class="reasoning-row-header subagent-transcript-thought">' + h.stateDot('pending')
        + `<span class="reasoning-row-name">${escapeHtml(jt('chat.subagentMonitor.thought', 'Thought'))}</span>`
        + `<span class="reasoning-row-main shimmer-active">${escapeHtml(jt('chat.subagentMonitor.thinking', 'Thinking…'))}</span></div>`);
    }
    if (!entry.text) return '';
    const duration = toolCallUtils.formatToolDurationMs(entry.ms);
    const name = duration ? jt('chat.subagentMonitor.thoughtFor', 'Thought for {duration}', { duration }) : jt('chat.subagentMonitor.thought', 'Thought');
    return item(key, h.disclosure('thought', child, `${idSuffix}-${key}`, {
      className: 'reasoning-row-header subagent-transcript-thought',
      children: `<span class="reasoning-row-name">${escapeHtml(name)}</span>`
        + '<span class="reasoning-row-status-cluster" aria-hidden="true"><span class="reasoning-row-caret inv-disclosure-chevron inv-disclosure-chevron--trailing"></span></span>',
    }, {
      className: 'subagent-transcript-thought-body',
      children: `<div class="chat-bubble-markdown" dir="auto">${markdown(entry.text, h)}</div>${entry.truncated ? note(fieldCut()) : ''}`,
    }));
  }

  // One entry of the list as its `<li>`; also the Overview's current step.
  function renderStep(entry, index, child, idSuffix, h) {
    if (entry.kind === 'tool') return callRow(entry, index, child, idSuffix, h);
    if (entry.kind === 'thought') return thoughtRow(entry, index, child, idSuffix, h);
    return item(rowKey(entry, index, child), `<div class="subagent-transcript-note chat-bubble-markdown" dir="auto">${markdown(entry.text, h)}${entry.truncated ? note(fieldCut()) : ''}</div>`);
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

  // ---- The list ----------------------------------------------------------

  // Where the report is, or why there is none. The report itself is not printed again.
  function closingLine(child, h) {
    if (!child.terminal) return '';
    if (child.status === 'failed') {
      return note(jt('chat.subagentMonitor.stoppedHere', 'Stopped here: {reason}', { reason: h.failureReason(child) }), ' subagent-transcript-end');
    }
    if (!['completed', 'partial'].includes(child.status) || !(child.answer || child.summary)) return '';
    return actionButton({
      id: 'subagent-show-view', plain: true, className: 'subagent-transcript-end subagent-transcript-report',
      label: jt('chat.subagentMonitor.readReport', 'Read the report in Overview'),
      dataset: { 'subagent-show-view': child.key, view: 'overview' },
    });
  }

  function renderTranscript(child, idSuffix, h) {
    const entries = modelUtils.transcriptEntries(child);
    // What a finished helper wrote after its last step is its report: the closing line points to it.
    const lastStep = entries.findLastIndex((entry) => entry.kind === 'tool');
    const isReport = (entry, index) => index > lastStep && entry.kind === 'text' && ['completed', 'partial'].includes(child.status)
      && child.answer.includes(entry.text.slice(0, 200));
    const rows = entries.map((entry, index) => (isReport(entry, index) ? '' : renderStep(entry, index, child, idSuffix, h))).join('');
    const task = h.taskRow(child, idSuffix);
    const count = child.transcriptDropped || 0;
    // Always there, so that the list keeps its place in the page when the first entry is dropped.
    const fromStart = child.transcriptDroppedFrom === 'start';
    const earlier = `<p class="subagent-step-note"${count && fromStart ? '' : ' hidden'}>${count && fromStart ? escapeHtml(jtn('chat.subagentMonitor.earlierSteps', count, { count },
      '{count} earlier step is not shown. Open as full chat to see everything.', '{count} earlier steps are not shown. Open as full chat to see everything.')) : ''}</p>`;
    const later = count && !fromStart
      ? note(jtn('chat.subagentMonitor.transcriptDropped', count, { count }, '{count} later step was not kept.', '{count} later steps were not kept.'))
      : '';
    const working = !child.terminal && !entries.some((entry) => entry.live || entry.status === 'running')
      ? `<p class="subagent-transcript-live shimmer-active">${escapeHtml(child.summary)}</p>` : '';
    const jump = !child.terminal
      ? '<div class="subagent-jump-wrap" hidden>' + actionButton({
        id: 'subagent-jump-latest', size: 'sm',
        label: jt('chat.subagentMonitor.jumpToLatest', 'Jump to latest'),
        dataset: { 'subagent-jump-latest': 'true' },
      }) + '</div>'
      : '';
    return (task ? `<div class="subagent-brief">${task}</div>` : '') + earlier
      + `<ol class="subagent-transcript">${rows}${renderMessageReceipts(child)}</ol>`
      + later + working + jump + h.readFailed(child) + closingLine(child, h);
  }

  return { renderStep, renderTranscript };
});
