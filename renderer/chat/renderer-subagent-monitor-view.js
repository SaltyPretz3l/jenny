(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-subagent-monitor-model'),
      require('./renderer-subagent-monitor-activity'),
      require('../inventory/action-button'),
      require('../inventory/collapsible'),
      require('../inventory/badge')
    );
    return;
  }
  root.rendererSubagentMonitorView = factory(
    root.rendererSubagentMonitorModel || {},
    root.rendererSubagentMonitorActivity || {},
    root.inventoryActionButton,
    root.inventoryCollapsible || {},
    root.inventoryBadge
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils, activity, actionButton, collapsible, badge) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const ICON_CLOSE = '<svg class="subagent-monitor-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  const ICON_CHEVRON = '<svg class="subagent-monitor-icon subagent-monitor-icon--muted" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';
  const ICON_BACK = activity.ICON_BACK;
  const ICON_TREE = '<svg class="subagent-monitor-icon subagent-monitor-icon--muted" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v3M3.5 13.5v-3h9v3M8 5.5v5"/></svg>';

  function stateDot(tone) {
    return `<span class="status-dot subagent-monitor-dot subagent-monitor-dot--${escapeHtml(tone || 'muted')}" aria-hidden="true"></span>`;
  }

  function domToken(value) {
    const normalized = String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 120);
    return /^[A-Za-z]/.test(normalized) ? normalized : `selected-${normalized || 'item'}`;
  }

  // A collapsible disclosure (trigger + content) keyed to the selected child.
  function disclosure(prefix, child, idSuffix, trigger, content) {
    const id = `subagent-${prefix}-${domToken(child.key)}${idSuffix}`;
    return (collapsible?.trigger?.({ id, ...trigger }) || '')
      + (collapsible?.content?.({ id, ...content }) || '');
  }

  function inlineSummaryMarkup(viewModel, options = {}) {
    if (!viewModel || !viewModel.childCount || typeof actionButton !== 'function') return '';
    const countLabel = jtn('chat.subagentMonitor.helperCount', viewModel.childCount, { count: viewModel.childCount }, '{count} helper', '{count} helpers');
    const stateLabel = viewModel.terminal ? viewModel.statusCopy : viewModel.parentState;
    const elapsed = modelUtils.formatElapsed?.(viewModel.elapsedMs) || '';
    const meta = [countLabel, stateLabel, elapsed].filter(Boolean).join(' · ');
    const key = String(options.key || viewModel.key || viewModel.toolCallId || '').trim();
    const triggerLabel = jt('chat.subagentMonitor.openAriaLabel', 'Open helper monitor: {summary}, {meta}', { summary: viewModel.summaryLabel, meta });
    const content = `<span class="subagent-summary-label">${escapeHtml(viewModel.summaryLabel)}</span>`
      + '<span class="subagent-summary-meta">'
      + `${escapeHtml(countLabel)} · ${escapeHtml(stateLabel)}`
      + (elapsed ? ` · <span data-subagent-elapsed>${escapeHtml(elapsed)}</span>` : '')
      + '</span>'
      + '<span class="subagent-summary-open-label" aria-hidden="true">Open</span>';
    return actionButton({
      id: 'subagent-open',
      plain: true,
      className: 'subagent-summary-trigger',
      trustedHtml: content,
      ariaLabel: triggerLabel,
      title: triggerLabel,
      ariaExpanded: options.open === true,
      ariaControls: 'subagentInspector', // the controller repoints it at the host that shows the monitor
      dataset: {
        'subagent-open': key,
        'subagent-source': options.source || (viewModel.authoritative ? 'terminal' : 'live'),
      },
    });
  }

  function renderLiveSummary(steps, options = {}) {
    const selectedSteps = modelUtils.selectLiveDelegationSteps?.(steps)
      || (Array.isArray(steps) ? steps : []);
    const viewModel = modelUtils.buildMonitorViewModel?.({
      steps: selectedSteps,
      key: options.key,
      now: options.now,
    });
    return inlineSummaryMarkup(viewModel, { ...options, source: 'live' });
  }

  function renderTerminalSummary(metadata, options = {}) {
    const terminal = modelUtils.extractTerminalReport?.(metadata);
    if (!terminal) return '';
    const viewModel = modelUtils.buildMonitorViewModel?.({
      terminal,
      key: options.key,
      toolCallId: options.toolCallId,
      parentResponding: options.parentResponding === true,
    });
    return inlineSummaryMarkup(viewModel, { ...options, source: 'terminal' });
  }

  function markdownRenderer() {
    let utils = globalThis.markdownUtils || null;
    if (!utils && typeof require === 'function') {
      try { utils = require('../shared/markdown-utils'); } catch (_error) { utils = null; }
    }
    return typeof utils?.renderMarkdown === 'function' ? utils.renderMarkdown : null;
  }

  // Text goes through the sanitized markdown pipeline; if it is unavailable
  // the text is escaped, never injected.
  function markdownHtml(text) {
    const render = markdownRenderer();
    const html = render ? render(text, { mermaid: 'plain' }) : '';
    return typeof html === 'string' && html ? html : `<p>${escapeHtml(text)}</p>`;
  }

  const answerCache = new Map();
  function renderAnswerHtml(text) {
    if (answerCache.has(text)) return answerCache.get(text);
    const result = markdownHtml(text);
    if (answerCache.size >= 3) answerCache.delete(answerCache.keys().next().value);
    answerCache.set(text, result);
    return result;
  }

  function iconButton(id, className, trustedHtml, label) {
    return actionButton({ id, plain: true, className, trustedHtml, ariaLabel: label, title: label, dataset: { [id]: 'true' } });
  }

  // The header's trailing action cluster: the close control.
  function headerActions() {
    const close = iconButton('subagent-close', 'subagent-monitor-icon-button', ICON_CLOSE, jt('chat.subagentMonitor.closeAriaLabel', 'Close helper monitor'));
    return `<div class="subagent-monitor-header-actions">${close}</div>`;
  }

  function backButton() {
    const html = ICON_BACK + `<span>${escapeHtml(jt('chat.subagentMonitor.subagents', 'Helpers'))}</span>`;
    return iconButton('subagent-back', 'subagent-monitor-back', html, jt('chat.subagentMonitor.backAriaLabel', 'Back to helper list'));
  }

  function emptyBody() {
    return '<div class="subagent-monitor-body"><div class="subagent-monitor-empty">'
      + escapeHtml(jt('chat.subagentMonitor.detailsUnavailable', 'Details unavailable.')) + '</div></div>';
  }

  const stepCountLabel = (count) => activity.stepCountLabel(count);

  // '' for a zero or unreported count: the token part is then left out.
  function tokenLabel(count) {
    return Number.isSafeInteger(count) && count > 0
      ? jt('chat.subagentMonitor.tokenCount', '{count} tokens', { count: modelUtils.formatTokens?.(count) })
      : '';
  }

  // Elapsed text the controller's one-second tick updates in place. A finished
  // child's is static (no live marker).
  function elapsedSpan(ms, liveId) {
    const text = modelUtils.formatElapsed?.(ms) || '';
    if (!text) return '';
    return liveId
      ? `<span data-subagent-live-elapsed="${escapeHtml(liveId)}">${escapeHtml(text)}</span>`
      : `<span>${escapeHtml(text)}</span>`;
  }

  // A child's elapsed time: live for a running child, static once finished.
  function childElapsed(child, fallbackMs = 0) {
    return elapsedSpan(child.elapsedMs || fallbackMs, child.terminal ? '' : `child:${child.key}`);
  }

  function treeHeaderMeta(viewModel) {
    if (viewModel.parentStateKey === 'waiting') {
      return jt('chat.subagentMonitor.waitingOnCount', 'Waiting on {running} of {total}', {
        running: viewModel.runningCount, total: viewModel.childCount,
      });
    }
    return viewModel.parentState;
  }

  function renderTreeHeader(viewModel, idSuffix) {
    return '<div class="subagent-monitor-header">'
      + ICON_TREE
      + `<h2 class="subagent-monitor-title" id="subagentInspectorTitle${escapeHtml(idSuffix)}">${escapeHtml(jt('chat.subagentMonitor.subagents', 'Helpers'))}</h2>`
      + `<span class="subagent-monitor-meta">${escapeHtml(treeHeaderMeta(viewModel))}</span>`
      + headerActions()
      + '</div>';
  }

  // "Completed", "Running", or "Failed · Reached its work limit": the plain
  // state word, refined by the reason copy when the report names one, then
  // the elapsed time and one trailing item (the tree's steps). Escaped;
  // joined by the caller.
  function statusParts(child, trailing = '') {
    const parts = [escapeHtml(child.statusLabel)];
    if (child.terminal && child.terminalCopy !== child.statusLabel) parts.push(escapeHtml(child.terminalCopy));
    const elapsed = childElapsed(child);
    if (elapsed) parts.push(elapsed);
    if (trailing) parts.push(escapeHtml(trailing));
    return parts;
  }

  function renderChildRow(child, selectedKey) {
    const selected = child.key === selectedKey;
    const dataset = { 'subagent-select': child.key };
    if (isPromotable(child)) dataset['subagent-promote-ref'] = child.controlRef; // Ctrl+B on a focused row (2E)
    const trailing = [child.stepCount ? stepCountLabel(child.stepCount) : ''];
    if (!child.terminal) trailing.push(modelUtils.shownModel?.(child.model), child.reasoningEffort, tokenLabel(child.usage?.total_tokens));
    const meta = statusParts(child, trailing.filter(Boolean).join(' · ')).join(' · ');
    return actionButton({
      id: 'subagent-select',
      plain: true,
      className: 'subagent-tree-item',
      role: 'treeitem',
      tabIndex: selected ? 0 : -1,
      ariaSelected: selected,
      dataset,
      trustedHtml: stateDot(child.tone)
        + '<span class="subagent-tree-copy">'
        + `<span class="subagent-tree-label">${escapeHtml(child.label)}</span>`
        + `<span class="subagent-tree-meta">${meta}</span>`
        + (!child.terminal && child.summary ? `<span class="subagent-tree-meta">${escapeHtml(child.summary)}</span>` : '')
        + '</span>'
        + ICON_CHEVRON,
    });
  }

  // The report outgrew what reaches the renderer: say where the answer is.
  function detailsUnavailableNote(viewModel) {
    if (!viewModel.detailsUnavailable) return '';
    return `<p class="subagent-detail-note">${stateDot('warning')}<span>${escapeHtml(jt('chat.subagentMonitor.detailsTooLarge',
      'Helper details were too large to show here. The answer is in the delegate tool result in the chat.'))}</span></p>`;
  }

  function renderTreeBody(viewModel) {
    const rows = (viewModel.children || []).map((child) => renderChildRow(child, viewModel.selectedKey)).join('');
    const parentElapsed = elapsedSpan(viewModel.elapsedMs, viewModel.terminal ? '' : 'parent');
    return '<div class="subagent-monitor-body" data-subagent-page="tree">'
      + detailsUnavailableNote(viewModel)
      + `<div class="subagent-tree" role="tree" aria-label="${escapeHtml(jt('chat.subagentMonitor.tasksAriaLabel', 'Helper tasks'))}">`
      + '<div class="subagent-tree-parent" role="treeitem" aria-expanded="true" tabindex="-1">'
      + stateDot(viewModel.terminal ? viewModel.tone : 'pending')
      + '<span class="subagent-tree-parent-name">Jenny</span>'
      + `<span class="subagent-tree-parent-meta">· ${escapeHtml(jt('chat.subagentMonitor.delegatedResearch', 'Delegated research'))}${parentElapsed ? ` · ${parentElapsed}` : ''}</span>`
      + '</div>'
      + `<div class="subagent-tree-children" role="group">${rows}</div>`
      + '</div></div>';
  }

  function renderTreeFooter(viewModel) {
    const parts = [jtn('chat.subagentMonitor.taskCount', viewModel.childCount, { count: viewModel.childCount }, '{count} task', '{count} tasks')];
    if (viewModel.totalSteps > 0) parts.push(stepCountLabel(viewModel.totalSteps));
    const tokens = tokenLabel(viewModel.totalTokens);
    if (tokens) parts.push(tokens);
    if (tokens && viewModel.partialUsage) parts.push(jt('chat.subagentMonitor.partialUsage', 'partially reported'));
    return `<div class="subagent-monitor-footer"><span>${escapeHtml(parts.join(' · '))}</span></div>`;
  }

  // `aside` (trusted markup: the Copy button) shares the heading's row.
  function section(title, body, aside = '') {
    if (!body) return '';
    const heading = `<h3 class="subagent-section-heading">${escapeHtml(title)}</h3>`;
    return '<section class="subagent-detail-section">'
      + (aside ? `<div class="subagent-section-head">${heading}${aside}</div>` : heading)
      + `${body}</section>`;
  }

  function renderEvidence(child) {
    if (!child.evidence?.length) return '';
    return '<ul class="subagent-evidence-list">' + child.evidence.map((entry) => {
      const lineRange = entry.line_start
        ? `:${entry.line_start}${entry.line_end !== entry.line_start ? `-${entry.line_end}` : ''}`
        : '';
      const title = entry.relative_path
        ? `${entry.relative_path}${lineRange}`
        : (entry.source_tool || entry.source || jt('chat.subagentMonitor.sectionEvidence', 'Evidence'));
      const description = entry.summary || entry.quote
        || (entry.fact && entry.value ? `${entry.fact}: ${entry.value}` : '');
      const provenance = entry.provenance === 'tool_observed' ? jt('chat.subagentMonitor.toolObserved', 'Tool observed') : '';
      const link = entry.relative_path
        ? `<span class="subagent-evidence-title subagent-evidence-link" role="link" tabindex="0" data-chat-path-open="${escapeHtml(entry.relative_path)}" data-chat-path="${escapeHtml(entry.relative_path)}"${entry.line_start ? ` data-chat-path-line="${escapeHtml(entry.line_start)}"` : ''}>${escapeHtml(title)}</span>`
        : `<span class="subagent-evidence-title">${escapeHtml(title)}</span>`;
      return '<li class="subagent-evidence-item">' + link
        + (description ? `<span class="subagent-evidence-copy">${escapeHtml(description)}</span>` : '')
        + (provenance ? `<span class="subagent-evidence-copy">${escapeHtml(provenance)}</span>` : '')
        + '</li>';
    }).join('') + '</ul>';
  }

  // Row 184 W3: a write task's change stays on its own branch until the parent merges it.
  function renderWorktreeSection(child) {
    const worktree = child.worktree;
    if (!worktree) return '';
    const counted = worktree.filesChanged != null;
    const copy = !worktree.kept
      ? jt('chat.subagentMonitor.worktreeRemoved', 'No changes; its worktree was removed.')
      : counted
        ? jt('chat.subagentMonitor.worktreeKept', 'Kept on branch {branch}. Files changed: {files}. Lines: +{insertions} −{deletions}. Commits: {commits}.', {
          branch: worktree.branch, files: worktree.filesChanged, insertions: worktree.insertions ?? 0,
          deletions: worktree.deletions ?? 0, commits: worktree.commits ?? 0,
        })
        : jt('chat.subagentMonitor.worktreeKeptUncounted', 'Kept on branch {branch}; its changes could not be counted.', { branch: worktree.branch });
    const where = worktree.kept && worktree.path
      ? `<p class="subagent-step-note">${escapeHtml(worktree.path)}</p>` : '';
    return section(jt('chat.subagentMonitor.sectionWorktree', 'Worktree'),
      `<p class="subagent-answer">${escapeHtml(copy)}</p>${where}`);
  }

  // Copies the saved answer (the controller writes it; the status span
  // announces the result).
  function copyButton(child) {
    const label = jt('chat.subagentMonitor.copyAnswer', 'Copy answer');
    return actionButton({
      id: 'subagent-copy', plain: true, className: 'subagent-monitor-icon-button subagent-copy-button',
      ariaLabel: label, title: label, dataset: { 'subagent-copy': child.key },
      trustedHtml: `<span>${escapeHtml(jt('chat.subagentMonitor.copy', 'Copy'))}</span>`,
    }) + '<span class="sr-only" role="status" data-subagent-copy-status></span>';
  }

  // The Copy click: writes the saved answer through the shell clipboard and
  // says so in the button's status span; the word reverts after a moment.
  function copyAnswer(button, text, windowRef) {
    const clipboard = windowRef?.jennyShell?.clipboard || windowRef?.navigator?.clipboard;
    if (!text || typeof clipboard?.writeText !== 'function') return;
    const status = button.parentElement?.querySelector?.('[data-subagent-copy-status]');
    const label = button.querySelector?.('span');
    const show = (statusText, labelText) => {
      if (status?.isConnected) status.textContent = statusText;
      if (label?.isConnected) label.textContent = labelText;
    };
    const copyWord = jt('chat.subagentMonitor.copy', 'Copy');
    Promise.resolve().then(() => clipboard.writeText(text)).then(() => {
      const copied = jt('chat.subagentMonitor.copied', 'Copied');
      show(copied, copied);
      windowRef.setTimeout?.(() => show('', copyWord), 1600);
    }, () => show(jt('chat.subagentMonitor.copyFailed', 'Could not copy the answer.'), copyWord));
  }

  // The pieces the activity module (Overview) and the lazy transcript module share with this view.
  const helpers = {
    stateDot, disclosure, section, renderAnswerHtml, renderMarkdown: markdownHtml, copyButton, chips: attemptChips,
    elapsed: childElapsed, taskRow: (child, idSuffix) => activity.taskRow(child, idSuffix, helpers),
    failureReason: activity.failureReason, readFailed: activity.readFailed,
  };

  // Row 257 3D: "Attempt 2" beside the title of a followed-up helper, and "Pruned" once its transcript was cleared to a compact report. Wave 5: its specialist.
  function attemptChips(child) {
    const chip = (text, title) => `<span class="subagent-detail-chip"${title ? ` title="${escapeHtml(title)}"` : ''}>${badge({ tone: 'muted', size: 'sm', text })}</span>`;
    const parts = [];
    if (child && child.attempt > 1) parts.push(chip(jt('chat.subagentMonitor.list.attemptN', 'Attempt {n}', { n: child.attempt })));
    if (child && child.specialist) parts.push(chip(child.specialist, jt('settings.specialists.runsAs', 'Runs as the specialist {name}', { name: child.specialist })));
    if (child && child.copiedChat === true) parts.push(chip(jt('chat.subagentMonitor.copiedChat', 'Copied chat'), jt('chat.subagentMonitor.copiedChatTitle', 'Started with a copy of this chat')));
    if (child && child.pruned === true) parts.push(chip(jt('chat.subagentMonitor.followUp.pruned', 'Pruned'), jt('chat.subagentMonitor.followUp.prunedTitle', 'Its conversation was cleared to save space; its report is kept.')));
    return parts.length ? `<span class="subagent-detail-chips">${parts.join('')}</span>` : '';
  }

  // The Transcript (lazy): until it loads, its tab shows the Task row alone and Now draws no step.
  function transcriptModule() {
    if (globalThis.rendererSubagentMonitorTranscript) return globalThis.rendererSubagentMonitorTranscript;
    try { return typeof require === 'function' ? require('./renderer-subagent-monitor-transcript') : null; } catch (_error) { return null; }
  }

  // Overview | Transcript | Diff (renderer-subagent-monitor-tabs.js, lazy): until it loads the Overview shows alone.
  function tabsModule() {
    if (globalThis.rendererSubagentMonitorTabs) return globalThis.rendererSubagentMonitorTabs;
    try { return typeof require === 'function' ? require('./renderer-subagent-monitor-tabs') : null; } catch (_error) { return null; }
  }

  // "Reached its step limit (10 of 10)": the child spent every model turn.
  function stepLimitNote(child) {
    if (!child.stepLimit) return '';
    return `<p class="subagent-detail-note">${stateDot('warning')}<span>${escapeHtml(jt('chat.subagentMonitor.stepLimitReached',
      'Reached its step limit ({used} of {max}). The answer may be incomplete.', child.stepLimit))}</span></p>`;
  }

  function renderDetailHeader() {
    return `<div class="subagent-monitor-header">${backButton()}${headerActions()}</div>`;
  }

  function isPromotable(child) {
    return Boolean(child && !child.terminal && child.controlRef && child.canPromote === true && !child.stopping && child.status !== 'background');
  }

  function promoteRefusalCopy(code) {
    if (code === 'already_settled' || code === 'not_found') return jt('chat.subagentMonitor.background.promoteGone', 'This helper can no longer be moved to the background.');
    if (code === 'unavailable' || code === 'disabled') return jt('chat.subagentMonitor.background.promoteUnavailable', 'Background helpers are not available here.');
    return jt('chat.subagentMonitor.background.promoteFailed', 'This helper could not be moved to the background.');
  }

  // Row 257 1E: keep a running foreground helper going after the turn. `answer` is the controller's pending, accepted or refused state.
  function promoteButton(child, answer) {
    if (!isPromotable(child)) return '';
    const reason = answer?.reason ? promoteRefusalCopy(answer.reason) : '';
    return actionButton({
      id: 'subagent-promote', label: jt('chat.subagentMonitor.background.promote', 'Background'), size: 'sm', className: 'subagent-detail-stop',
      title: reason || jt('chat.subagentMonitor.background.promoteTitle', 'Keep this helper running in the background'),
      ariaDescription: reason, disabled: answer?.pending === true || answer?.done === true, dataset: { 'subagent-promote': child.key },
    });
  }

  // Row 257 2F: a unified helper (it has a helper session or work id) becomes an ordinary chat once it has settled. While it
  // runs, or waits on the owner (needs_attention: shown as failed, its work not settled), the button stays, focusable, with
  // its reason; a delegation child with neither id has none. The click is the lazy renderer-subagent-open-chat.js's.
  function openChatButton(child) {
    if (!child || !(child.helperSessionId || child.helperId)) return '';
    const settled = child.terminal === true && child.terminalReason !== 'needs_attention';
    const reason = settled ? '' : jt('chat.subagentMonitor.openChat.waiting', 'Available when this helper finishes.');
    // Hidden by CSS in a narrow header while the helper runs, where Background and Stop need the room.
    return actionButton({ id: 'subagent-open-chat', label: jt('chat.subagentMonitor.openChat.button', 'Open as full chat'), variant: 'ghost', size: 'sm',
      className: child.terminal ? 'subagent-header-action' : 'subagent-header-action subagent-header-action--waiting',
      title: reason, ariaDescription: reason, attrs: { 'aria-disabled': Boolean(reason) }, dataset: { 'subagent-open-chat': child.key } });
  }

  // A detail page's header: Back (the dock's own has none before it) and one right-hand group, before the dock's Close.
  function withActions(header, child, promotions) {
    const actions = child ? promoteButton(child, promotions?.get?.(child.key))
      + (child.terminal ? '' : activity.stopButton(child)) + openChatButton(child) : '';
    if (!actions) return header;
    const group = '<div class="subagent-monitor-header-actions">';
    return header.includes(group) ? header.replace(group, () => group + actions)
      : header.replace(/<\/div>$/, () => `${group}${actions}</div></div>`);
  }

  function renderDetailBody(viewModel, idSuffix, views, edits, approvalCard) {
    const child = viewModel.selected;
    if (!child) return emptyBody();
    const tabs = tabsModule();
    const tabbed = Boolean(tabs?.hasTabs(child));
    const current = tabbed ? tabs.viewOf(child, views) : 'overview';
    const transcript = transcriptModule();
    const h = {
      ...helpers, tabbed,
      renderStep: (entry, index) => transcript?.renderStep(entry, index, child, idSuffix, helpers) || '',
    };
    const saidLeft = child.status === 'partial' && modelUtils.splitReport(child.answer).left; // the helper's own words win
    const uncertainties = child.uncertainties?.length
      ? `<ul class="subagent-uncertainty-list">${child.uncertainties.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
      : '';
    let page;
    if (current === 'diff') page = tabs.renderDiff(child, (shown) => edits?.markup(shown) || renderWorktreeSection(shown));
    else if (current === 'transcript') {
      page = transcript ? transcript.renderTranscript(child, idSuffix, h) : `<div class="subagent-brief">${activity.taskRow(child, idSuffix, h)}</div>`;
    } else {
      page = activity.renderOverview(child, idSuffix, h)
        + (tabbed ? '' : renderWorktreeSection(child)) // with the tabs, the worktree is the Diff tab's
        + section(jt('chat.subagentMonitor.sectionEvidence', 'Evidence'), renderEvidence(child))
        + section(jt('chat.subagentMonitor.sectionUncertainties', 'Uncertainties'), uncertainties)
        + activity.renderTechnicalDetails(child, idSuffix, h);
    }
    return '<div class="subagent-monitor-body" data-subagent-page="detail">'
      + '<div class="subagent-detail-head">'
      + activity.detailHead(child, idSuffix, h)
      + (saidLeft ? '' : stepLimitNote(child))
      + detailsUnavailableNote(viewModel)
      + (approvalCard ? approvalCard(child) : '') // row 257 Wave 4: the approval this helper waits on
      + (tabbed ? tabs.viewSwitch(child, current) : '')
      + '</div>'
      + page
      + '</div>';
  }

  function usageRows(usage) {
    return [
      ['Input', usage.input_tokens], ['Output', usage.output_tokens],
      [jt('chat.subagentMonitor.latestRequest', 'Latest request'), usage.last_request_input_tokens],
      [jt('chat.subagentMonitor.contextEstimate', 'Context estimate'), usage.context_tokens_estimate],
      [jt('chat.subagentMonitor.contextWindow', 'Context window'), usage.context_window],
      [jt('chat.subagentMonitor.compactThreshold', 'Compact threshold'), usage.compact_threshold_tokens],
    ].filter(([, value]) => Number.isSafeInteger(value)).map(([label, value]) => (
      `<span><span>${escapeHtml(label)}</span><strong>${escapeHtml(modelUtils.formatTokens?.(value))}</strong></span>`
    )).join('');
  }

  function renderDetailFooter(viewModel, idSuffix) {
    const child = viewModel.selected;
    if (!child) return '';
    // The child's own accounting only: the batch subtotal stays in the tree footer. The time is in the status line.
    const usage = child.usage || null;
    const estimate = child.terminal ? null : child.activity?.visible_output_tokens_estimate;
    const estimateText = Number.isSafeInteger(estimate)
      ? jt('chat.subagentMonitor.liveTokenEstimate', '~{count} visible-output tokens (current response)', { count: modelUtils.formatTokens?.(estimate) }) : '';
    const tokens = tokenLabel(usage?.total_tokens);
    const partial = tokens && usage?.partial ? ` · ${jt('chat.subagentMonitor.partialUsage', 'partially reported')}` : '';
    const model = modelUtils.shownModel?.(child.model || usage?.model);
    const spent = [model, tokens].filter(Boolean).join(' · ') + partial;
    const summary = `<span class="subagent-usage-summary">${escapeHtml(spent)}${estimateText ? `<span class="subagent-live-estimate">${escapeHtml(estimateText)}</span>` : ''}</span>`;
    const rows = usage ? usageRows(usage) : '';
    const effort = child.reasoningEffort ? jt('chat.subagentMonitor.effortValue', '{effort} effort', { effort: child.reasoningEffort }) : '';
    const route = [usage?.provider || child.provider, model, effort].filter(Boolean).join(' · ');
    const footer = (inner) => `<div class="subagent-monitor-footer">${inner}</div>`;
    if (!rows && !usage?.provider && !child.provider && !effort) return spent || estimateText ? footer(summary) : '';
    return footer(disclosure('usage', child, idSuffix, {
      className: 'subagent-usage-trigger',
      children: summary + `<span class="subagent-disclosure-label">${escapeHtml(jt('chat.subagentMonitor.detailsLabel', 'Details'))}</span>`,
    }, {
      className: 'subagent-usage-detail',
      children: (rows ? `<div class="subagent-usage-grid">${rows}</div>` : '')
        + (route ? `<div class="subagent-usage-route">${escapeHtml(route)}${usage?.estimated ? ' · estimated' : ''}</div>` : ''),
    }));
  }

  // The monitor's three fixed regions: a header, ONE scrolling body and a
  // footer. `page` is 'tree' (a delegation's children) or 'detail' (one
  // child). `idSuffix` (a second pane, the dock aside) keeps every rendered
  // id unique.
  function renderMonitor(viewModel, options = {}) {
    if (!viewModel || !viewModel.childCount) {
      return { header: `<div class="subagent-monitor-header">${headerActions()}</div>`, helpersHeader: activity.helpersHeader(viewModel), runsHeader: activity.runsHeader(viewModel), backHeader: activity.backHeader(), body: emptyBody(), footer: '' };
    }
    const idSuffix = String(options.idSuffix || '');
    const detail = options.page === 'detail';
    const parts = detail
      ? { header: renderDetailHeader(), body: renderDetailBody(viewModel, idSuffix, options.views, options.edits, options.approvalCard), footer: renderDetailFooter(viewModel, idSuffix) + (viewModel.selected && !viewModel.selected.terminal ? activity.messageBox(idSuffix, viewModel.selected) : (viewModel.selected && options.followUp?.composer(viewModel.selected, idSuffix)) || '') }
      : { header: renderTreeHeader(viewModel, idSuffix), body: renderTreeBody(viewModel), footer: renderTreeFooter(viewModel) };
    // The panel paints helpersHeader (from Helpers list), runsHeader (legacy Runs), or backHeader (chat row / Session); the dock's aside paints header.
    const headers = { header: parts.header, helpersHeader: activity.helpersHeader(viewModel), runsHeader: activity.runsHeader(viewModel), backHeader: activity.backHeader() };
    if (detail) for (const name of Object.keys(headers)) headers[name] = withActions(headers[name], viewModel.selected, options.promotions);
    return { ...parts, ...headers };
  }

  // Keep unchanged nodes (including selected live text) through activity frames.
  function updateMarkup(host, html) {
    const template = host.ownerDocument.createElement('template');
    template.innerHTML = html;
    const selection = host.ownerDocument.defaultView?.getSelection?.();
    const selected = selection && !selection.isCollapsed ? selection.anchorNode : null;
    function patch(parent, incoming) {
      // A long transcript lets its oldest rows go: remove those, or every row after them would be rewritten in place.
      const first = incoming.firstElementChild?.getAttribute('data-row');
      if (first && parent.querySelector(`:scope > [data-row="${first}"]`)) while (parent.firstElementChild.getAttribute('data-row') !== first) parent.firstElementChild.remove();
      const previous = [...parent.childNodes];
      [...incoming.childNodes].forEach((next, index) => {
        const current = previous[index];
        if (!current) { parent.append(next.cloneNode(true)); return; }
        if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
          current.replaceWith(next.cloneNode(true)); return;
        }
        if (current.nodeType === 3) {
          if (current.nodeValue !== next.nodeValue && current !== selected) current.nodeValue = next.nodeValue;
          return;
        }
        if (current.nodeType !== 1 || current.isEqualNode(next)) return;
        if (selected && current.classList.contains('subagent-answer') && current.contains(selected)) return;
        for (const attribute of [...current.attributes]) if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
        for (const attribute of [...next.attributes]) if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
        if (current.nodeName === 'TEXTAREA' && (current.hasAttribute('data-subagent-message') || current.hasAttribute('data-subagent-follow-up-text'))) return;
        patch(current, next);
      });
      previous.slice(incoming.childNodes.length).forEach((node) => node.remove());
    }
    patch(host, template.content);
  }

  function preserveLiveState(host, write) {
    const body = host?.querySelector?.('.subagent-monitor-body');
    const page = body?.getAttribute?.('data-subagent-page');
    const scrollTop = Number(body?.scrollTop || 0);
    const active = host?.ownerDocument?.activeElement;
    const focusAttribute = ['data-inv-collapsible', 'data-subagent-select', 'data-subagent-back', 'data-subagent-runs-back', 'data-subagent-panel-back', 'data-subagent-stop', 'data-subagent-open-chat', 'data-subagent-close', 'data-subagent-copy', 'data-subagent-message', 'data-subagent-message-send', 'data-subagent-follow-up', 'data-subagent-follow-up-text', 'data-subagent-edits', 'data-subagent-show-view', 'data-subagent-retry-read'].find((name) => host?.contains?.(active) && active?.hasAttribute?.(name));
    const focusedId = focusAttribute ? active.getAttribute(focusAttribute) : null;
    const onTabs = Boolean(host?.contains?.(active) && active.closest?.('[data-subagent-view]'));
    const draftSelector = 'textarea[data-subagent-message], textarea[data-subagent-follow-up-text]'; // the running helper's message box, a finished one's Follow up
    const draftId = (el) => el.getAttribute('data-subagent-message') ?? el.getAttribute('data-subagent-follow-up-text');
    const prevInput = host?.querySelector?.(draftSelector);
    const draftState = prevInput ? { id: draftId(prevInput), value: prevInput.value, start: prevInput.selectionStart, end: prevInput.selectionEnd } : null;
    const open = new Set([...(host?.querySelectorAll?.('[data-inv-collapsible][aria-expanded="true"]') || [])]
      .map((el) => el.getAttribute('data-inv-collapsible')));
    write();
    const nextBody = host?.querySelector?.('.subagent-monitor-body');
    for (const el of host?.querySelectorAll?.('[data-inv-collapsible]') || []) {
      const id = el.getAttribute('data-inv-collapsible');
      if (open.has(id)) {
        el.setAttribute('aria-expanded', 'true');
        const content = host.ownerDocument?.getElementById?.(id);
        if (content && host.contains(content)) {
          content.hidden = false;
          content.setAttribute('data-state', 'open');
          content.classList?.add('expanded');
        }
      }

    }
    const nextInput = host?.querySelector?.(draftSelector);
    if (nextInput && draftState && draftId(nextInput) === draftState.id && nextInput.value !== draftState.value) {
      nextInput.value = draftState.value;
      if ((focusAttribute === 'data-subagent-message' || focusAttribute === 'data-subagent-follow-up-text') && typeof nextInput.setSelectionRange === 'function') {
        try { nextInput.setSelectionRange(draftState.start, draftState.end); } catch { /* ignore */ }
      }
    }
    const focusTarget = focusAttribute && [...host.querySelectorAll(`[${focusAttribute}]`)].find((el) => el.getAttribute(focusAttribute) === focusedId);
    if (focusTarget && focusTarget !== host.ownerDocument.activeElement) focusTarget.focus?.({ preventScroll: true });
    if (onTabs && !host.contains(host.ownerDocument.activeElement)) host.querySelector('[data-subagent-view] [aria-checked="true"]')?.focus?.({ preventScroll: true });
    if (nextBody && nextBody.getAttribute('data-subagent-page') === page) nextBody.scrollTop = scrollTop;
  }

  return {
    copyAnswer,
    helperRowData: activity.helperRowData,
    helperRuns: activity.helperRuns,
    helpersHeader: activity.helpersHeader,
    inlineSummaryMarkup,
    readHelperRuns: activity.readHelperRuns,
    renderHelpersList: activity.renderHelpersList,
    renderLiveSummary,
    renderMonitor,
    renderTerminalSummary,
    preserveLiveState,
    promoteRefusalCopy,
    updateMarkup,
  };
});
