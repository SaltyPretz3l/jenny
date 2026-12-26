(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./tool-call-utils'), require('./renderer-stream-dom-patch-utils'));
    return;
  }
  root.rendererStreamToolPatchUtils = factory(root.toolCallUtils || {}, root.rendererStreamDomPatchUtils || null);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (toolCallUtils, streamDomPatchUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const FALLBACK_LOG_WINDOW_MS = 2000;

  const normalizeId = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).normalizeId;
  const { formatToolDurationMs: formatDurationMs } = toolCallUtils;
  const { escapeSelectorValue } = streamDomPatchUtils;
  // An approved/denied/timed-out/cancelled call retracts its approval_gap row
  // (the Allow/Deny block), which only a structural render can remove.
  const APPROVAL_SETTLING_STATUSES = new Set(['approved', 'denied', 'timed_out', 'cancelled']);
  const APPROVAL_GAP_ROW_SELECTOR = '[data-row-kind="approval_gap"]';

  function removeClassPrefix(node, prefix) {
    if (!node || !node.classList) return;
    Array.from(node.classList).forEach((className) => {
      if (className.startsWith(prefix)) {
        node.classList.remove(className);
      }
    });
  }

  function setTextIfPresent(rootNode, selector, value) {
    const text = String(value || '');
    if (!rootNode || !text || typeof rootNode.querySelectorAll !== 'function') {
      return false;
    }
    const nodes = Array.from(rootNode.querySelectorAll(selector));
    nodes.forEach((node) => {
      if (node.textContent !== text) {
        node.textContent = text;
      }
    });
    return nodes.length > 0;
  }

  function safeQuerySelector(rootNode, selector) {
    if (!rootNode || typeof rootNode.querySelector !== 'function') {
      return null;
    }
    try {
      return rootNode.querySelector(selector);
    } catch (_error) {
      return null;
    }
  }

  function safeQuerySelectorLast(rootNode, selector) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') {
      return null;
    }
    try {
      const nodes = rootNode.querySelectorAll(selector);
      return nodes.length > 0 ? nodes[nodes.length - 1] : null;
    } catch (_error) {
      return null;
    }
  }

  function resolveCallId(payload) {
    return normalizeId(
      payload && (
        payload.callId
        || payload.call_id
        || payload.toolCallId
        || payload.tool_call_id
        || payload.tool_call?.call_id
        || payload.tool_result?.call_id
      )
    );
  }

  function resolvePatchStatus(payload, eventType) {
    const type = normalizeId(eventType || payload?.type);
    if (type === 'tool_approval_needed') {
      return 'awaiting_approval';
    }
    if (type === 'tool_result') {
      // Only the result fields: the merged patch payload can carry an unrelated
      // call status (running/success) that the helper would read as the verdict.
      return toolCallUtils.statusForToolResult({
        approval_state: normalizeId(payload?.approvalState || payload?.approval_state).toLowerCase(),
        is_error: payload?.isError === true || payload?.is_error === true,
        error_code: normalizeId(payload?.errorCode || payload?.error_code),
        metadata: payload?.metadata || payload?.tool_result?.metadata,
      });
    }
    const rawStatus = normalizeId(payload?.status || payload?.tool_call?.status || 'running').toLowerCase();
    if (rawStatus === 'pending_approval') return 'awaiting_approval';
    if (rawStatus === 'error') return 'errored';
    if (rawStatus === 'timeout') return 'timed_out';
    if (rawStatus === 'preempted') return 'cancelled';
    return rawStatus || 'running';
  }

  // Canonical labels and tones live in tool-call-utils (always present via
  // document load order / CommonJS require).
  function getStatusLabel(status) {
    return toolCallUtils.getStatusLabel(status);
  }

  function getStatusTone(status) {
    return toolCallUtils.statusToneFor(status, status === 'running');
  }

  function resolveToolName(payload) {
    return normalizeId(payload?.toolName || payload?.tool_name || payload?.tool_call?.tool_name || payload?.tool_result?.tool_name);
  }

  function resolveSummary(payload) {
    return String(
      payload?.summary
      || payload?.resultSummary
      || payload?.result_summary
      || payload?.tool_call?.summary
      || payload?.tool_result?.summary
      || ''
    ).trim();
  }

  function resolveOutputText(payload) {
    return String(
      payload?.content
      || payload?.outputText
      || payload?.output_text
      || payload?.tool_result?.output_text
      || ''
    );
  }

  function mergePatchEntry(previous, next) {
    const prevPayload = previous?.payload && typeof previous.payload === 'object' ? previous.payload : {};
    const nextPayload = next?.payload && typeof next.payload === 'object' ? next.payload : {};
    const toolName = resolveToolName(nextPayload) || resolveToolName(prevPayload);
    const summary = resolveSummary(nextPayload) || resolveSummary(prevPayload);
    const content = resolveOutputText(nextPayload) || resolveOutputText(prevPayload);
    return {
      ...previous,
      ...next,
      payload: {
        ...prevPayload,
        ...nextPayload,
        toolName,
        tool_name: toolName,
        summary,
        content,
      },
    };
  }

  function findTargets(chatTimeline, callId, options = {}) {
    const normalizedCallId = normalizeId(callId);
    if (!chatTimeline || !normalizedCallId || typeof chatTimeline.querySelector !== 'function') {
      return null;
    }
    const escapedCallId = escapeSelectorValue(normalizedCallId);
    // The call's approval_gap row carries the same data-tool-call-id and sits
    // after the call row: it is never the patch target (the call row is).
    let row = safeQuerySelectorLast(
      chatTimeline,
      `.chat-row[data-tool-call-id="${escapedCallId}"]:not(${APPROVAL_GAP_ROW_SELECTOR})`
    );
    const scope = row || chatTimeline;
    const block = safeQuerySelectorLast(scope, `.tool-call-block[data-call-id="${escapedCallId}"]`)
      || (row ? safeQuerySelector(row, '.tool-call-block') : null);
    const toolCallRow = safeQuerySelectorLast(scope, `.tool-call-row[data-tool-call-id="${escapedCallId}"]`)
      || (row ? safeQuerySelector(row, '.tool-call-row') : null);
    const toolResultRow = safeQuerySelectorLast(scope, `.tool-result-row[data-tool-call-id="${escapedCallId}"]`)
      || (row ? safeQuerySelector(row, '.tool-result-row') : null);
    if (!row && block) {
      row = block.closest?.('.chat-row') || null;
    }
    const root = block || toolCallRow || toolResultRow || row;
    if (root) {
      return { root, row, block, toolCallRow, toolResultRow };
    }
    const timelineVirtualizer = options.timelineVirtualizer || null;
    if (
      !options.skipVirtualizedMount
      && timelineVirtualizer
      && typeof timelineVirtualizer.ensureMountedForToolCallId === 'function'
    ) {
      try {
        if (timelineVirtualizer.ensureMountedForToolCallId(normalizedCallId)) {
          return findTargets(chatTimeline, normalizedCallId, {
            ...options,
            skipVirtualizedMount: true,
          });
        }
      } catch (_error) {
        return null;
      }
    }
    return null;
  }

  // A verdict on a call awaiting approval, or any event for a call with an open
  // approval_gap row, needs a structural render (a patch would strand the
  // Allow/Deny block). A timeout or stop of a running call still patches.
  function needsApprovalGapRender(chatTimeline, callId, payload, eventType, targets) {
    const status = resolvePatchStatus(payload, eventType);
    const currentStatus = (targets.toolCallRow || targets.block)?.getAttribute?.('data-tool-status') || '';
    if (status === 'approved'
      || (APPROVAL_SETTLING_STATUSES.has(status) && currentStatus === 'awaiting_approval')) {
      return true;
    }
    return Boolean(safeQuerySelector(
      chatTimeline,
      `.chat-row${APPROVAL_GAP_ROW_SELECTOR}[data-tool-call-id="${escapeSelectorValue(callId)}"]:not([data-row-state="resolved"])`
    ));
  }

  function isNodeAttachedToTimeline(chatTimeline, node) {
    if (!node) return true;
    if (node.isConnected === false) return false;
    if (chatTimeline && typeof chatTimeline.contains === 'function' && node !== chatTimeline) {
      try {
        return chatTimeline.contains(node) === true;
      } catch (_error) {
        return node.isConnected !== false;
      }
    }
    return true;
  }

  function areTargetsAttachedToTimeline(chatTimeline, targets) {
    if (!targets) return false;
    return [targets.root, targets.row, targets.block, targets.toolCallRow, targets.toolResultRow]
      .every((node) => isNodeAttachedToTimeline(chatTimeline, node));
  }

  function updateBusyAttribute(node, status) {
    if (!node || typeof node.setAttribute !== 'function') return;
    if (status === 'running') {
      node.setAttribute('aria-busy', 'true');
    } else {
      node.removeAttribute('aria-busy');
    }
  }

  /* UIUX-029: terminal outcomes get one announcement through the shared live
     announcer. Intermediate statuses stay silent (a multi-tool turn would spam),
     and awaiting_approval has its own role="status" region in the approval block. */
  const TERMINAL_ANNOUNCE_SPECS = {
    completed: { politeness: 'polite', phrase: (name) => jt('chat.toolCall.finishedAnnouncement', '{tool} finished', { tool: name }) },
    errored: { politeness: 'assertive', phrase: (name) => jt('chat.toolCall.failedAnnouncement', '{tool} failed', { tool: name }) },
    denied: { politeness: 'assertive', phrase: (name) => jt('chat.toolCall.deniedAnnouncement', '{tool} was denied', { tool: name }) },
    timed_out: { politeness: 'assertive', phrase: (name) => jt('chat.toolCall.timedOutAnnouncement', '{tool} timed out', { tool: name }) },
    cancelled: { politeness: 'polite', phrase: (name) => `${name}: ${getStatusLabel('cancelled')}` },
    blocked: { politeness: 'assertive', phrase: (name) => `${name}: ${getStatusLabel('blocked')}` },
    interrupted: { politeness: 'assertive', phrase: (name) => `${name}: ${getStatusLabel('interrupted')}` },
  };

  function announceTerminalStatusChange(announcer, callId, previousStatus, nextStatus, toolName) {
    if (!announcer || typeof announcer.announce !== 'function') return;
    if (previousStatus === nextStatus) return; // no real transition -- redundant/replayed patch
    const spec = TERMINAL_ANNOUNCE_SPECS[nextStatus];
    if (!spec) return;
    const label = toolName || 'Tool';
    announcer.announce(spec.phrase(label), {
      politeness: spec.politeness,
      key: `tool-status:${callId || label}`,
    });
  }

  /* Detach a settled row's live elapsed node from the transcript clock: once
     data-turn-elapsed is gone the clock's scan no longer matches it,
     so the settled duration text can't be overwritten by a later tick. */
  function settleLiveElapsedNodes(targets, status) {
    if (status === 'running' || status === 'executing') return;
    const nodes = targets.root?.querySelectorAll?.('.tool-result-duration[data-turn-elapsed]');
    if (!nodes) return;
    for (const node of nodes) {
      node.removeAttribute('data-turn-elapsed');
      node.removeAttribute('data-elapsed-started-at');
      node.setAttribute('data-elapsed-running', 'false');
    }
  }

  function patchFileOperationPresentation(targets, status) {
    const node = targets.block || targets.toolCallRow;
    if (!node?.classList?.contains('tool-call-file-operation')) return;
    const composing = status === 'running' || status === 'executing';
    const settled = typeof toolCallUtils.isFileOperationSettledStatus === 'function'
      && toolCallUtils.isFileOperationSettledStatus(status);
    node.classList.toggle('tool-call-file-composing', composing);
    node.classList.toggle('tool-call-file-settled', !composing && settled);
  }

  function patchStatus(targets, status, announceCtx, resultPayload) {
    const previousStatus = (targets.toolCallRow || targets.block)?.getAttribute?.('data-tool-status') || '';
    [targets.row, targets.block, targets.toolCallRow].filter(Boolean).forEach((node) => {
      if (node === targets.row) {
        node.setAttribute('data-row-state', status);
      }
      if (node === targets.block || node === targets.toolCallRow) {
        node.setAttribute('data-tool-status', status);
      }
      updateBusyAttribute(node, status);
    });
    patchFileOperationPresentation(targets, status);
    if (targets.toolResultRow) {
      targets.toolResultRow.setAttribute('data-is-error', status === 'errored' ? 'true' : 'false');
    }
    // A non-zero exit reads "exit N" here too (HB-035).
    const statusLabel = resultPayload && typeof toolCallUtils.getResultStatusLabel === 'function'
      ? toolCallUtils.getResultStatusLabel(status, {
        exit_code: resultPayload.exit_code ?? resultPayload.tool_result?.exit_code,
        metadata: resultPayload.metadata || resultPayload.tool_result?.metadata,
      })
      : getStatusLabel(status);
    const tone = getStatusTone(status);
    setTextIfPresent(targets.root, '.tool-call-status-label', statusLabel);
    setTextIfPresent(targets.root, '.tool-call-status-badge', statusLabel);
    // Quiet grammar: the settled-success word is a11y-only (the leading dot
    // carries the signal); every other state keeps its visible word. Keep the
    // patched class in sync with what a fresh render would emit.
    Array.from(targets.root.querySelectorAll?.('.tool-call-status-label, .tool-call-status-badge') || []).forEach((node) => {
      node.classList.toggle('sr-only', status === 'completed');
    });
    Array.from(targets.root.querySelectorAll?.('.tool-call-status') || []).forEach((node) => {
      removeClassPrefix(node, 'tool-call-status-');
      node.classList.add(`tool-call-status-${status}`);
    });
    Array.from(targets.root.querySelectorAll?.('.status-dot') || []).forEach((node) => {
      removeClassPrefix(node, 'status-dot--');
      node.classList.add(`status-dot--${tone}`);
    });
    settleLiveElapsedNodes(targets, status);
    if (announceCtx) {
      announceTerminalStatusChange(announceCtx.announcer, announceCtx.callId, previousStatus, status, announceCtx.toolName);
    }
  }

  function patchOutputText(targets, outputText) {
    if (!outputText) return false;
    const detailRoot = targets.block?.querySelector?.('.tool-call-details')
      || targets.root;
    const outputNode = detailRoot?.querySelector?.('.tool-call-output, .tool-call-output-text');
    if (outputNode) {
      if (outputNode.textContent !== outputText) {
        outputNode.textContent = outputText;
      }
      return true;
    }
    if (!detailRoot?.ownerDocument) {
      return false;
    }
    // Minimal rows own deferred output through the keyed detail renderer.
    // Block rows retain the legacy raw-pre patch until their next full render.
    if (typeof detailRoot.closest === 'function'
      && detailRoot.closest('.tool-call-row--minimal')) {
      return false;
    }
    if (detailRoot.querySelector?.('.tool-call-row--minimal')
      || detailRoot.querySelector?.('.tool-detail-body')) {
      return false;
    }
    const pre = detailRoot.ownerDocument.createElement('pre');
    pre.className = 'tool-call-output';
    pre.textContent = outputText;
    detailRoot.appendChild(pre);
    return true;
  }

  // Tool run: a status patch on a member re-derives its run's summary from the
  // patched DOM through summarizeToolRun, as a full render does. A step that
  // turned running in a patch has no elapsed anchor: the run remembers when it
  // first saw it, keyed by the member node the keyed morph reuses.
  const toolRunRunningSince = new WeakMap();

  // The turn clock owns a ticking label: keep its text when the anchor is the
  // same, and morph the toggle's keyed slots in place so live animations and
  // open tooltips survive step updates without rebuilding every child span.
  function writeToggleInner(toggle, markup) {
    const template = toggle.ownerDocument?.createElement?.('template');
    if (!template) return false;
    template.innerHTML = markup;
    const liveElapsed = toggle.querySelector('[data-elapsed-started-at]');
    const nextElapsed = template.content.querySelector('[data-elapsed-started-at]');
    if (liveElapsed && nextElapsed
      && liveElapsed.getAttribute('data-elapsed-started-at') === nextElapsed.getAttribute('data-elapsed-started-at')) {
      nextElapsed.textContent = liveElapsed.textContent;
    }
    if (toggle.innerHTML !== template.innerHTML) {
      if (typeof streamDomPatchUtils?.morphChildren === 'function') {
        streamDomPatchUtils.morphChildren(toggle, template.content);
      } else {
        toggle.innerHTML = template.innerHTML;
      }
    }
    return true;
  }

  // Steps heading (row 192): a status patch re-derives the heading and what a
  // closed heading keeps in view from the patched DOM, as a full render does.
  function findLedgerHeading(list) {
    return list ? Array.from(list.children).find((node) => node.getAttribute('data-row-kind') === 'work_ledger') || null : null;
  }

  // Row 206 C5: this lane asks the turn's words clock as the full render does (null: the turn is not held).
  function listWordsHold(list, heading, slot) {
    const hold = globalThis.rendererTurnWordsClock?.describeListHold?.(list, heading, heading?.getAttribute('data-ledger-state') === 'waiting');
    return hold ? { ...hold, slot } : null;
  }

  function refreshWorkLedger(memberRow, durationMs, lines) {
    const list = memberRow?.hasAttribute?.('data-ledger-member') ? memberRow.closest?.('.turn-row-list') : null;
    if (!findLedgerHeading(list)?.querySelector?.('[data-tool-run-toggle]') || typeof toolCallUtils.summarizeWorkLedger !== 'function') return;
    if (Number(durationMs) > 0 && memberRow.getAttribute('data-ledger-member') === 'step') {
      memberRow.setAttribute('data-ledger-duration-ms', String(Number(durationMs)));
    }
    // A result re-stamps its step's lines changed (null clears) before the totals are re-derived.
    if (lines !== undefined && memberRow.getAttribute('data-ledger-member') === 'step') toolCallUtils.stampToolRunMemberLines(memberRow, lines);
    refreshLedgerHeading(list);
  }

  // The heading and what a closed heading keeps in view, from the turn's rows as they stand.
  function refreshLedgerHeading(list) {
    const heading = findLedgerHeading(list);
    const toggle = heading?.querySelector?.('[data-tool-run-toggle]');
    if (!toggle || typeof toolCallUtils.summarizeWorkLedger !== 'function') return;
    const rows = Array.from(list.children).filter((node) => node.hasAttribute('data-ledger-member'));
    const members = rows.map((node) => {
      const toolRow = node.querySelector('[data-tool-status]');
      const kind = node.getAttribute('data-ledger-member');
      return {
        ...(kind === 'step' ? toolCallUtils.readToolRunMemberAttributes(node, 'ledger') : {}),
        kind,
        pinned: node.getAttribute('data-ledger-pin') === 'true',
        text: node.getAttribute('data-row-kind') === 'assistant_text' && node.hasAttribute('data-ledger-pin'),
        reasoning: node.getAttribute('data-row-kind') === 'reasoning',
        streaming: node.getAttribute('data-row-kind') === 'reasoning' && Boolean(node.querySelector('[data-reasoning-status="streaming"]')),
        inRun: node.hasAttribute('data-run-member'),
        status: toolRow?.getAttribute('data-tool-status') || node.getAttribute('data-row-state') || '',
        isError: toolRow?.getAttribute('data-is-error') === 'true',
      };
    });
    const priorState = heading.getAttribute('data-ledger-state');
    const live = priorState === 'live' || priorState === 'waiting';
    const thoughtCount = members.some((member) => member.text) ? 0 : members.filter((member) => member.reasoning && !member.streaming).length;
    const model = toolCallUtils.summarizeWorkLedger(members.filter((member) => member.kind === 'step'), {
      live, failed: priorState === 'failed', startedAtMs: Number(heading.getAttribute('data-ledger-started-at')) || 0, thoughtCount,
    });
    streamDomPatchUtils?.invalidateRowStamp?.(heading);
    heading.setAttribute('data-ledger-state', model.state);
    writeToggleInner(toggle, toolCallUtils.buildWorkLedgerToggleInner(model, { hold: listWordsHold(list, heading, 'heading') }));
    heading.setAttribute('data-ledger-drawn', String(model.drawn));
    heading.querySelector('.tool-run-row')?.setAttribute('data-tool-run-state', model.state === 'failed' ? 'ok' : model.state);
    const expanded = heading.getAttribute('data-ledger-expanded') === 'true';
    const tail = toolCallUtils.workLedgerTail(members, { drawn: model.drawn });
    rows.forEach((node, index) => {
      if (toolCallUtils.applyWorkLedgerShow(node, expanded, tail[index])) streamDomPatchUtils?.invalidateRowStamp?.(node);
    });
  }

  function refreshToolRunSummary(memberRow, durationMs, lines) {
    refreshWorkLedger(memberRow, durationMs, lines);
    const runId = memberRow?.getAttribute?.('data-run-id');
    const list = runId ? memberRow.closest?.('.turn-row-list') : null;
    if (!list || typeof toolCallUtils.summarizeToolRun !== 'function') return;
    // Under the steps heading a step carries its descriptor as data-ledger-* (C15).
    const prefix = memberRow.hasAttribute('data-ledger-tool') ? 'ledger' : 'run';
    if (prefix === 'run' && Number(durationMs) > 0) memberRow.setAttribute('data-run-duration-ms', String(Number(durationMs)));
    refreshRunLine(list, runId, prefix);
  }

  // One run's line, from its rows as they stand.
  function refreshRunLine(list, runId, prefix) {
    const rows = toolCallUtils.getToolRunRows(list, runId);
    const summaryRow = rows.find((node) => node.getAttribute('data-row-kind') === 'tool_run');
    const toggle = summaryRow?.querySelector?.('[data-tool-run-toggle]');
    if (!toggle) return;
    const members = rows.filter((node) => node.getAttribute('data-run-member') === 'step').map((node) => {
      // The same tool-row attributes the row-list builder reads from markup.
      const toolRow = node.querySelector('[data-tool-status]');
      const status = toolRow?.getAttribute('data-tool-status') || node.getAttribute('data-row-state') || '';
      let startedAtMs = Number(node.querySelector('[data-elapsed-started-at]')?.getAttribute('data-elapsed-started-at'))
        || toolRunRunningSince.get(node) || 0;
      if (!startedAtMs && (status === 'running' || status === 'executing')) {
        startedAtMs = Date.now();
        toolRunRunningSince.set(node, startedAtMs);
      }
      return {
        ...toolCallUtils.readToolRunMemberAttributes(node, prefix),
        status,
        isError: toolRow?.getAttribute('data-is-error') === 'true',
        startedAtMs,
      };
    });
    const summary = toolCallUtils.summarizeToolRun(members, prefix);
    // Keeping the clock's text also keeps the live row's shimmer from restarting.
    const ledger = prefix === 'ledger';
    const hold = ledger ? listWordsHold(list, findLedgerHeading(list), `run:${runId}`) : null;
    if (!writeToggleInner(toggle, toolCallUtils.buildToolRunToggleInner(summary, { scope: ledger ? 'ledger' : 'run', hold }))) return;
    streamDomPatchUtils?.invalidateRowStamp?.(summaryRow);
    summaryRow.querySelector('.tool-run-row')?.setAttribute('data-tool-run-state', toolCallUtils.toolRunState(summary));
  }

  // Row 206 C5: words the clock held came due. Write them into the turn's rows in place, re-derived
  // from the rows as a patch re-derives them; the next full render asks the clock and agrees.
  function writeDueWords(scope, slot, rootNode) {
    const root = rootNode || globalThis.document;
    if (!scope || !slot || !root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('.turn-row-list > [data-row-kind="work_ledger"][data-ledger-scope]').forEach((heading) => {
      if (heading.getAttribute('data-ledger-scope') !== scope) return;
      if (slot === 'heading') refreshLedgerHeading(heading.parentElement);
      else if (slot.startsWith('run:')) refreshRunLine(heading.parentElement, slot.slice(4), 'ledger');
    });
  }

  // A minimal row's result presentation (detail model, failure line, output)
  // comes from the keyed full render, not from this field-level patch.
  function isMinimalRowTarget(targets) {
    return !targets.block && targets.toolCallRow?.classList?.contains('tool-call-row--minimal') === true;
  }

  function patchToolTarget(targets, entry, announcer) {
    const payload = entry?.payload || {};
    // This lane writes the row's DOM directly: drop the row-list reconcile
    // stamp so an identical later segment re-checks the row (timeline-perf).
    streamDomPatchUtils?.invalidateRowStamp?.(targets.row || targets.root);
    const status = resolvePatchStatus(payload, entry?.eventType);
    const toolName = resolveToolName(payload);
    const summary = resolveSummary(payload);
    const outputText = resolveOutputText(payload);
    const durationLabel = formatDurationMs(payload.durationMs || payload.duration_ms || payload.tool_result?.duration_ms);
    // The row's name label is fixed at render time (getToolDisplayName); the
    // raw tool id is never written over it.
    const announceCtx = announcer
      ? { announcer, callId: entry?.callId, toolName: toolName ? toolCallUtils.getToolDisplayName(toolName) : '' }
      : null;
    patchStatus(targets, status, announceCtx,
      entry?.eventType === 'tool_result' || payload.type === 'tool_result' ? payload : null);
    if (summary && toolName !== 'browser') { // this summary can name the site
      setTextIfPresent(targets.root, '.tool-call-summary', summary);
    }
    if (durationLabel) {
      setTextIfPresent(targets.root, '.tool-call-duration, .tool-result-duration', durationLabel);
    }
    patchOutputText(targets, outputText);
    if (entry?.eventType === 'tool_result' && isMinimalRowTarget(targets)) {
      targets.toolCallRow.setAttribute('data-is-error', payload.isError === true || payload.is_error === true ? 'true' : 'false');
    }
    // A result stamps its step's lines changed from the reader the step's own +N −M uses.
    const isResult = entry?.eventType === 'tool_result';
    const isError = payload.isError === true || payload.is_error === true;
    const stepTool = toolName || targets.row?.getAttribute('data-ledger-tool');
    const lines = isResult ? toolCallUtils.toolRunMemberLines(stepTool, status, isError,
      toolCallUtils.getToolLineCounts(stepTool, payload.metadata || payload.tool_result?.metadata, status, isError)) : undefined;
    if (isResult && toolCallUtils.readToolTimedOut(payload.metadata || payload.tool_result?.metadata)) targets.row?.setAttribute('data-ledger-ran', 'true');
    refreshToolRunSummary(targets.row, payload.durationMs || payload.duration_ms || payload.tool_result?.duration_ms, lines);
    return true;
  }

  function createLiveToolPatchController(options = {}) {
    const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
    const windowRef = options.windowRef || globalRef.window || globalRef;
    const requestFrame = typeof windowRef.requestAnimationFrame === 'function'
      ? windowRef.requestAnimationFrame.bind(windowRef)
      : (callback) => {
        const setTimeoutRef = typeof windowRef.setTimeout === 'function'
          ? windowRef.setTimeout.bind(windowRef)
          : globalRef.setTimeout;
        return setTimeoutRef(callback, 16);
      };
    const cancelFrame = typeof windowRef.cancelAnimationFrame === 'function'
      ? windowRef.cancelAnimationFrame.bind(windowRef)
      : (handle) => {
        const clearTimeoutRef = typeof windowRef.clearTimeout === 'function'
          ? windowRef.clearTimeout.bind(windowRef)
          : globalRef.clearTimeout;
        if (typeof clearTimeoutRef === 'function') {
          clearTimeoutRef(handle);
        }
      };
    const chatTimeline = options.chatTimeline || null;
    const timelineVirtualizer = options.timelineVirtualizer || null;
    // Optional shared live announcer (UIUX-029); without it patchStatus does not announce.
    const announcer = options.announcer || null;
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : () => {};
    const isVisibleChatSession = typeof options.isVisibleChatSession === 'function' ? options.isVisibleChatSession : () => true;
    const shouldBlockLivePatch = typeof options.shouldBlockLivePatch === 'function' ? options.shouldBlockLivePatch : () => false;
    const onFallback = typeof options.onFallback === 'function' ? options.onFallback : () => {};
    const onPatched = typeof options.onPatched === 'function' ? options.onPatched : () => {};
    const pendingByKey = new Map();
    let frameHandle = 0;
    let lastFallbackLogAt = 0;
    let suppressedFallbackLogs = 0;

    function logFallback(reason, entry) {
      const now = Date.now();
      if (now - lastFallbackLogAt < FALLBACK_LOG_WINDOW_MS) {
        suppressedFallbackLogs += 1;
        return;
      }
      const suppressedCount = suppressedFallbackLogs;
      suppressedFallbackLogs = 0;
      lastFallbackLogAt = now;
      appendClientLog('DEBUG', 'stream.live_tool_patch_fallback', {
        reason,
        sessionId: normalizeId(entry?.sessionId).slice(0, 30),
        callId: normalizeId(entry?.callId).slice(0, 60),
        eventType: normalizeId(entry?.eventType).slice(0, 60),
        suppressedCount,
      });
    }

    function canPatchVisibleSession(entry) {
      try {
        return isVisibleChatSession(entry.sessionId) === true;
      } catch (error) {
        logFallback('visibility_check_failed', entry);
        appendClientLog('WARN', 'stream.live_tool_patch_visibility_failed', {
          sessionId: normalizeId(entry.sessionId).slice(0, 30),
          callId: normalizeId(entry.callId).slice(0, 60),
          message: String(error?.message || error).slice(0, 200),
        });
        return false;
      }
    }

    function isDirectPatchBlocked(entry) {
      try {
        if (shouldBlockLivePatch(entry.sessionId, entry.payload, {
          callId: entry.callId,
          eventType: entry.eventType,
        }) === true) {
          logFallback('direct_patch_blocked', entry);
          return true;
        }
        return false;
      } catch (error) {
        logFallback('direct_patch_block_check_failed', entry);
        appendClientLog('WARN', 'stream.live_tool_patch_block_check_failed', {
          sessionId: normalizeId(entry.sessionId).slice(0, 30),
          callId: normalizeId(entry.callId).slice(0, 60),
          eventType: normalizeId(entry.eventType).slice(0, 60),
          message: String(error?.message || error).slice(0, 200),
        });
        return true;
      }
    }

    function callFallback(entry, reason) {
      try {
        onFallback(entry.sessionId, entry.payload, { reason, eventType: entry.eventType });
      } catch (error) {
        appendClientLog('WARN', 'stream.live_tool_patch_fallback_failed', {
          sessionId: normalizeId(entry.sessionId).slice(0, 30),
          callId: normalizeId(entry.callId).slice(0, 60),
          eventType: normalizeId(entry.eventType).slice(0, 60),
          message: String(error?.message || error).slice(0, 200),
        });
      }
    }

    function callPatched(entry) {
      try {
        onPatched(entry.sessionId, entry.payload, { eventType: entry.eventType });
      } catch (error) {
        appendClientLog('WARN', 'stream.live_tool_patch_callback_failed', {
          sessionId: normalizeId(entry.sessionId).slice(0, 30),
          callId: normalizeId(entry.callId).slice(0, 60),
          eventType: normalizeId(entry.eventType).slice(0, 60),
          message: String(error?.message || error).slice(0, 200),
        });
      }
    }

    function scheduleFlush() {
      if (frameHandle) return;
      frameHandle = requestFrame(() => {
        frameHandle = 0;
        const entries = Array.from(pendingByKey.values());
        pendingByKey.clear();
        entries.forEach((entry) => {
          if (!canPatchVisibleSession(entry)) {
            logFallback('inactive_session', entry);
            callFallback(entry, 'inactive_session');
            return;
          }
          if (isDirectPatchBlocked(entry)) {
            callFallback(entry, 'direct_patch_blocked');
            return;
          }
          // Reuse the targets validated at queue time; only re-resolve if they
          // are missing or the virtualizer recycled the nodes.
          let targets = entry._cachedTargets || null;
          if (!targets || !areTargetsAttachedToTimeline(chatTimeline, targets)) {
            targets = findTargets(chatTimeline, entry.callId, { timelineVirtualizer });
          }
          if (!targets) {
            logFallback('missing_target', entry);
            callFallback(entry, 'missing_target');
            return;
          }
          if (!areTargetsAttachedToTimeline(chatTimeline, targets)) {
            logFallback('detached_target', entry);
            callFallback(entry, 'detached_target');
            return;
          }
          try {
            patchToolTarget(targets, entry, announcer);
            callPatched(entry);
            if (entry.eventType === 'tool_result' && isMinimalRowTarget(targets)) {
              callFallback(entry, 'result_needs_render');
            }
          } catch (error) {
            logFallback('patch_failed', entry);
            appendClientLog('WARN', 'stream.live_tool_patch_failed', {
              sessionId: normalizeId(entry.sessionId).slice(0, 30),
              callId: normalizeId(entry.callId).slice(0, 60),
              eventType: normalizeId(entry.eventType).slice(0, 60),
              message: String(error?.message || error).slice(0, 200),
            });
            callFallback(entry, 'patch_failed');
          }
        });
      });
    }

    function queueToolPatch(payload, details = {}) {
      const sessionId = normalizeId(payload?.sessionId || payload?.session_id);
      const callId = resolveCallId(payload);
      const eventType = normalizeId(details.eventType || payload?.type || 'tool');
      const entry = { sessionId, callId, eventType, payload };
      if (!sessionId || !callId) {
        logFallback(!sessionId ? 'missing_session_id' : 'missing_call_id', entry);
        return false;
      }
      if (isDirectPatchBlocked(entry)) {
        return false;
      }
      if (!canPatchVisibleSession(entry)) {
        return false;
      }
      if (!chatTimeline) {
        logFallback('missing_timeline', entry);
        return false;
      }
      const targets = findTargets(chatTimeline, callId, { timelineVirtualizer });
      if (!targets) {
        logFallback('missing_target', entry);
        return false;
      }
      if (needsApprovalGapRender(chatTimeline, callId, payload, eventType, targets)) {
        logFallback('approval_gap_render', entry);
        return false;
      }
      if (!areTargetsAttachedToTimeline(chatTimeline, targets)) {
        logFallback('detached_target', entry);
        return false;
      }
      // The flush reuses these validated targets; the latest entry's win.
      entry._cachedTargets = targets;
      const key =`${sessionId}\u001f${callId}`;
      pendingByKey.set(key, mergePatchEntry(pendingByKey.get(key), entry));
      scheduleFlush();
      return true;
    }

    function dispose() {
      if (frameHandle) {
        cancelFrame(frameHandle);
        frameHandle = 0;
      }
      pendingByKey.clear();
    }

    return {
      queueToolPatch,
      dispose,
    };
  }

  return {
    createLiveToolPatchController,
    refreshToolRunSummary,
    writeDueWords,
  };
});
