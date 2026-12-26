/* renderer/chat/renderer-review-findings.js
 * Inline code-review findings (row 64). The `report_findings` tool returns its findings as JSON in
 * the persisted output text (renderer-review-findings-model.js parses it); this module builds the chat block (one list, a row per
 * finding that opens on click) and the diff comment the Changes > Working tree page shows under a
 * line, and owns one document delegate for the block's actions:
 *   - toggle: open or close a finding; evidence: show the facts behind it;
 *   - the area switcher and the tick boxes (kept across re-renders for the renderer session, like toggle);
 *   - Fix / Fix all / Fix the ticked: send a normal message naming the findings (rendererSuggestedChangesHost);
 *   - Show in diff: open Changes > Working tree with the findings (rendererChatWorkspaceDetail).
 * Every model-provided string is escaped here; paths open through the shared chat path chip.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/segmented-control'), require('../inventory/checkbox'), require('./renderer-review-findings-model'));
    return;
  }
  root.rendererReviewFindings = factory(root.stringUtils || {}, root.inventoryActionButton, root.inventorySegmentedControl, root.inventoryCheckbox, root.rendererReviewFindingsModel);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, inventoryActionButton, inventorySegmentedControl, inventoryCheckbox, model) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeDefault = stringUtils.escapeHtml;
  const { AREAS, actionable, areaLabel, buildFixMessage, countsText, factLines, normalizeFinding, parseReviewFindings, reviewLabel, severityLabel } = model;

  const DOT_CLASS = Object.freeze({ high: 'status-dot--error', medium: 'status-dot--warn', low: 'status-dot--muted' });
  const MAX_REMEMBERED = 500;
  const CHEVRON = '<span class="review-finding-chevron inv-disclosure-chevron" aria-hidden="true"></span>';

  // Renderer-session memory of what was opened, ticked and sent, keyed session|call|index.
  const openKeys = new Set();
  const closedKeys = new Set();
  const sentKeys = new Set();
  const tickedKeys = new Set();
  const evidenceKeys = new Set();
  const areaByBlock = new Map(); // session|call -> the area shown

  function remember(set, key) {
    set.add(key);
    if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value);
  }

  function findingKey(sessionId, toolCallId, index) {
    return `${String(sessionId || '')}|${String(toolCallId || '')}|${Number(index) || 0}`;
  }

  function factsMarkup(lines, escape, className, attrs = '') {
    if (!lines.length) return '';
    return `<dl class="review-finding-facts ${className}"${attrs}>${lines.map(([label, value]) => `<dt>${escape(label)}</dt><dd dir="auto">${escape(value)}</dd>`).join('')}</dl>`;
  }

  // What readFindingsFromBlock needs and the row does not show as attributes.
  function itemData(finding, escape) {
    return ` data-review-item="${escape(JSON.stringify({ body: finding.body, fix: finding.fix, area: finding.area, facts: finding.facts }))}"`;
  }

  function locationLabel(finding) {
    if (!finding.file) return '';
    const base = finding.file.slice(finding.file.lastIndexOf('/') + 1) || finding.file;
    return finding.line ? `${base}:${finding.line}` : base;
  }

  function locationChip(finding, escape) {
    if (!finding.file) return '';
    const title = finding.line
      ? jt('chat.reviewFindings.openAtLine', 'Open {path} at line {line}', { path: finding.file, line: finding.line })
      : jt('chat.reviewFindings.openFile', 'Open {path}', { path: finding.file });
    const lineAttr = finding.line ? ` data-chat-path-line="${finding.line}"` : '';
    return `<span class="review-finding-loc" role="link" tabindex="0" data-chat-path-open="${escape(finding.file)}"${lineAttr} title="${escape(title)}" aria-label="${escape(title)}">${escape(locationLabel(finding))}</span>`;
  }

  function excerptMarkup(finding, escape) {
    if (!finding.excerpt || !finding.excerpt.lines.length) return '';
    const rows = finding.excerpt.lines.map((line, offset) => {
      const number = finding.excerpt.start + offset;
      const hit = number >= finding.line && number <= finding.endLine;
      return `<div class="review-finding-excerpt-line${hit ? ' is-target' : ''}"><span class="review-finding-excerpt-number">${number}</span><code>${escape(line)}</code></div>`;
    }).join('');
    return `<div class="review-finding-excerpt" data-severity="${finding.severity}" dir="ltr">${rows}</div>`;
  }

  function button(actionButton, options) {
    return typeof actionButton === 'function' ? actionButton(options) : '';
  }

  function actionsMarkup(finding, context, inDiff) {
    const { escape, actionButton, sessionId, toolCallId } = context;
    if (!actionable(finding)) return '';
    if (sentKeys.has(findingKey(sessionId, toolCallId, finding.index))) {
      return `<span class="review-finding-sent">${escape(jt('chat.reviewFindings.sent', 'Sent to Jenny'))}</span>`;
    }
    const dataset = { 'review-finding-index': String(finding.index) };
    const fix = button(actionButton, {
      size: 'sm', label: jt('chat.reviewFindings.fix', 'Fix'),
      title: jt('chat.reviewFindings.fixTitle', 'Ask Jenny to fix this finding'),
      dataset: { ...dataset, 'review-finding-action': 'fix' },
    });
    // Show in diff needs a line to put the comment on.
    const showDiff = inDiff || !finding.file || !(finding.line > 0) ? '' : button(actionButton, {
      variant: 'ghost', size: 'sm', label: jt('chat.reviewFindings.showInDiff', 'Show in diff'),
      title: jt('chat.reviewFindings.showInDiffTitle', 'Open Changes with this finding on its line'),
      dataset: { ...dataset, 'review-finding-action': 'show-diff' },
    });
    return fix + showDiff;
  }

  // A list starts closed, so it reads as one line per finding; a finding on its own starts open.
  function isOpen(key, alone) {
    if (openKeys.has(key)) return true;
    return alone && !closedKeys.has(key);
  }

  function findingMarkup(finding, context) {
    const { escape, actionButton, sessionId, toolCallId, domToken, alone, area, hasAreas, canTick } = context;
    const key = findingKey(sessionId, toolCallId, finding.index);
    const open = isOpen(key, alone);
    const bodyId = `review-finding-${escape(domToken)}-${finding.index}`;
    const sent = sentKeys.has(key);
    const lines = factLines(finding);
    const evidenceOpen = evidenceKeys.has(key);
    const evidenceId = `${bodyId}-evidence`;
    const evidence = factsMarkup(lines.evidence, escape, 'review-finding-evidence', ` id="${evidenceId}"${evidenceOpen ? '' : ' hidden'}`);
    const evidenceButton = evidence ? button(actionButton, {
      variant: 'ghost', size: 'sm', label: jt('chat.reviewFindings.evidence', 'Evidence'), ariaExpanded: evidenceOpen, ariaControls: evidenceId,
      title: jt('chat.reviewFindings.evidenceTitle', 'How to see the problem, and how it was checked'),
      dataset: { 'review-finding-action': 'evidence' },
    }) : '';
    const tick = canTick ? inventoryCheckbox.checkbox({
      className: 'review-finding-tick', ariaLabel: jt('chat.reviewFindings.tick', 'Choose “{title}”', { title: finding.title }), dataset: { 'review-finding-tick': '' },
      checked: tickedKeys.has(key) && !sent, disabled: !actionable(finding) || Boolean(sent),
    }) : '';
    const hidden = area && finding.area !== area;
    return `<li class="review-finding" data-review-finding data-finding-index="${finding.index}" data-severity="${finding.severity}" data-area="${escape(finding.area)}"${itemData(finding, escape)}${hidden ? ' hidden' : ''}`
      + ` data-review-anchor="${escape(finding.anchor || '')}" data-review-status="${escape(finding.classification || '')}" data-file="${escape(finding.file)}" data-line="${finding.line}" data-end-line="${finding.endLine}" data-open="${open}" data-sent="${sent}">`
      + '<div class="review-finding-row">' + tick
      + button(actionButton, {
        plain: true, className: 'review-finding-toggle', ariaExpanded: open, ariaControls: bodyId,
        dataset: { 'review-finding-action': 'toggle' },
        trustedHtml: `<span class="status-dot ${DOT_CLASS[finding.severity]}" aria-hidden="true"></span>`
          + `<span class="review-finding-severity">${escape(reviewLabel(finding))}</span>`
          + (hasAreas ? `<span class="review-finding-area">${escape(areaLabel(finding.area))}</span>` : '')
          + `<span class="review-finding-title" dir="auto">${escape(finding.title)}</span>${CHEVRON}`,
      })
      + locationChip(finding, escape)
      + '</div>'
      + `<div class="review-finding-body" id="${bodyId}"${open ? '' : ' hidden'}>${factsMarkup(lines.main, escape, 'review-finding-text')}${evidence}${excerptMarkup(finding, escape)}`
      + `<div class="review-finding-actions">${actionsMarkup(finding, context, false)}${evidenceButton}</div></div></li>`;
  }

  // The one Fix button of the head: the ticked findings, else every finding shown and not sent yet.
  function fixButtonMarkup(actionButton, { ticked, shown, total, filtered }) {
    const count = ticked || shown;
    if (!count || total < 2) return '';
    const label = ticked || count === 1 ? jt('chat.reviewFindings.fixCount', 'Fix {count}', { count })
      : filtered ? jt('chat.reviewFindings.fixThese', 'Fix these {count}', { count }) : jt('chat.reviewFindings.fixAll', 'Fix all {count}', { count });
    return button(actionButton, {
      size: 'sm', label,
      title: ticked ? jt('chat.reviewFindings.fixTickedTitle', 'Ask Jenny to fix the findings you ticked')
        : filtered ? jt('chat.reviewFindings.fixTheseTitle', 'Ask Jenny to fix the findings shown here')
          : jt('chat.reviewFindings.fixAllTitle', 'Ask Jenny to fix every finding not sent yet'),
      dataset: { 'review-finding-action': 'fix-all' },
    });
  }

  function areaSwitcher(findings, area) {
    const present = AREAS.filter((name) => findings.some((finding) => finding.area === name));
    if (present.length < 2 || typeof inventorySegmentedControl !== 'function') return '';
    const option = (value, label, count) => ({ value, label, count,
      ariaLabel: jtn('chat.reviewFindings.areaCount', count, { area: label, count }, '{area}, {count} finding', '{area}, {count} findings') });
    return inventorySegmentedControl({
      className: 'review-findings-areas', maxOptions: AREAS.length + 1, value: area || 'all',
      ariaLabel: jt('chat.reviewFindings.areaSwitcher', 'Show findings about'),
      dataset: { 'review-findings-areas': '' },
      options: [option('all', jt('chat.reviewFindings.areaAll', 'All'), findings.length),
        ...present.map((name) => option(name, areaLabel(name), findings.filter((finding) => finding.area === name).length))],
    });
  }

  /**
   * The chat block for a settled report_findings result. `parsed` is parseReviewFindings output;
   * returns '' when there is nothing to show.
   */
  function buildReviewFindingsBlockMarkup(parsed, options) {
    if (!parsed || !Array.isArray(parsed.findings) || !parsed.findings.length) return '';
    const settings = options || {};
    const escape = typeof settings.escapeHtml === 'function' ? settings.escapeHtml : escapeDefault;
    const actionButton = typeof settings.actionButton === 'function' ? settings.actionButton : inventoryActionButton;
    const sessionId = String(settings.sessionId || '');
    const toolCallId = String(settings.toolCallId || '');
    const all = parsed.findings;
    const context = { escape, actionButton, sessionId, toolCallId, alone: all.length === 1, hasAreas: all.some((finding) => finding.area), domToken: String(settings.domToken || toolCallId).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80) };
    const findings = parsed.findings;
    const eligible = findings.filter(actionable);
    const unsent = eligible.filter((finding) => !sentKeys.has(findingKey(sessionId, toolCallId, finding.index)));
    context.canTick = eligible.length > 1;
    const wanted = areaByBlock.get(`${sessionId}|${toolCallId}`) || '';
    const switcher = areaSwitcher(findings, wanted);
    context.area = switcher && findings.some((finding) => finding.area === wanted) ? wanted : '';
    const count = jtn('chat.reviewFindings.count', findings.length, { count: findings.length }, '{count} finding', '{count} findings');
    const meta = [countsText(eligible), parsed.scope].filter(Boolean).join(' · ');
    const shown = unsent.filter((finding) => !context.area || finding.area === context.area);
    const fixAll = fixButtonMarkup(actionButton, {
      ticked: shown.filter((finding) => tickedKeys.has(findingKey(sessionId, toolCallId, finding.index))).length,
      shown: shown.length,
      total: eligible.length, filtered: Boolean(context.area),
    });
    return `<section class="review-findings" data-review-findings${context.hasAreas && context.canTick ? ' data-columns="true"' : ''} data-tool-call-id="${escape(toolCallId)}" data-session-id="${escape(sessionId)}" aria-label="${escape(jt('chat.reviewFindings.label', 'Review findings'))}">`
      + `<header class="review-findings-head"><span class="review-findings-count"${switcher && meta ? ` title="${escape(meta)}"` : ''}>${escape(count)}</span>`
      + (switcher || (meta ? `<span class="review-findings-meta">${escape(meta)}</span>` : '')) + `<span class="review-findings-fix" data-review-findings-fix>${fixAll}</span></header>`
      + `<ol class="review-findings-list">${findings.map((finding) => findingMarkup(finding, context)).join('')}</ol></section>`;
  }

  /** The comment the Working tree diff shows under a finding's line. */
  function buildDiffCommentMarkup(finding, options) {
    const settings = options || {};
    const escape = typeof settings.escapeHtml === 'function' ? settings.escapeHtml : escapeDefault;
    const actionButton = typeof settings.actionButton === 'function' ? settings.actionButton : inventoryActionButton;
    const context = { escape, actionButton, sessionId: String(settings.sessionId || ''), toolCallId: String(settings.toolCallId || '') };
    const where = settings.unplaced && finding.line
      ? `<span class="review-diff-comment-where">${escape(jt('chat.reviewFindings.outsideDiff', 'Line {line}, outside the changed lines', { line: finding.line }))}</span>` : '';
    return `<div class="review-diff-comment" data-review-findings data-review-finding data-tool-call-id="${escape(context.toolCallId)}" data-session-id="${escape(context.sessionId)}"`
      + ` data-review-anchor="${escape(finding.anchor || '')}" data-review-status="${escape(finding.classification || '')}" data-finding-index="${finding.index}" data-severity="${finding.severity}" data-file="${escape(finding.file)}" data-line="${finding.line}" data-end-line="${finding.endLine}"${itemData(finding, escape)}${settings.focus ? ' data-review-focus="true"' : ''}>`
      + `<div class="review-diff-comment-head"><span class="status-dot ${DOT_CLASS[finding.severity]}" aria-hidden="true"></span>`
      + `<span class="review-finding-title" dir="auto">${escape(finding.title)}</span><span class="review-finding-severity">${escape([severityLabel(finding.severity), areaLabel(finding.area)].filter(Boolean).join(' · '))}</span></div>`
      + where + factsMarkup(factLines(finding).main, escape, 'review-finding-text')
      + `<div class="review-finding-actions">${actionsMarkup(finding, context, true)}</div></div>`;
  }

  function parseItemData(item) {
    try { return JSON.parse(item.getAttribute('data-review-item') || '{}'); } catch (_error) { return {}; }
  }

  /** Reads the findings back from a rendered block (or a diff comment's data). */
  function readFindingsFromBlock(block) {
    if (!block || typeof block.querySelectorAll !== 'function') return [];
    return Array.from(block.querySelectorAll('[data-review-finding]')).map((item, position) => normalizeFinding({
      ...parseItemData(item),
      index: Number(item.getAttribute('data-finding-index')),
      anchor: item.getAttribute('data-review-anchor'),
      classification: item.getAttribute('data-review-status'),
      severity: item.getAttribute('data-severity'),
      title: item.querySelector('.review-finding-title')?.textContent || '',
      file: item.getAttribute('data-file') || '',
      line: Number(item.getAttribute('data-line')),
      end_line: Number(item.getAttribute('data-end-line')),
    }, position)).filter(Boolean);
  }

  function createReviewFindingsEntry(deps) {
    const d = deps || {};
    const windowRef = d.windowRef || globalThis.window || globalThis;
    const doc = d.documentRef || windowRef.document || null;
    const getHost = typeof d.getHost === 'function' ? d.getHost : () => windowRef.rendererSuggestedChangesHost || null;
    const getWorkspaceDetail = typeof d.getWorkspaceDetail === 'function' ? d.getWorkspaceDetail : () => windowRef.rendererChatWorkspaceDetail || null;
    const getCurrentSessionId = typeof d.getCurrentSessionId === 'function' ? d.getCurrentSessionId : () => '';
    const appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : () => {};
    const showToastMessage = typeof d.showToastMessage === 'function' ? d.showToastMessage : () => {};
    let bound = false;
    let disposed = false;
    const pending = new Set();

    // A diff comment has no list of its own: its siblings are the chat block's findings.
    function blockFindings(container) {
      const toolCallId = container.getAttribute('data-tool-call-id') || '';
      if (container.matches('section[data-review-findings]')) return readFindingsFromBlock(container);
      const chatBlock = toolCallId && doc
        ? Array.from(doc.querySelectorAll('section[data-review-findings]')).find((el) => el.getAttribute('data-tool-call-id') === toolCallId)
        : null;
      return chatBlock ? readFindingsFromBlock(chatBlock) : readFindingsFromBlock(container.parentElement || container);
    }

    function syncSentMarkup(sessionId, toolCallId) {
      if (!doc) return;
      for (const container of doc.querySelectorAll('[data-review-findings]')) {
        if (container.getAttribute('data-tool-call-id') !== toolCallId || container.getAttribute('data-session-id') !== sessionId) continue;
        const items = container.matches('[data-review-finding]') ? [container] : Array.from(container.querySelectorAll('[data-review-finding]'));
        for (const item of items) {
          const index = Number(item.getAttribute('data-finding-index'));
          if (!sentKeys.has(findingKey(sessionId, toolCallId, index))) continue;
          item.setAttribute('data-sent', 'true');
          const actions = item.querySelector('.review-finding-actions');
          const evidence = actions?.querySelector('[data-review-finding-action="evidence"]')?.outerHTML || '';
          setMarkup(actions, `<span class="review-finding-sent">${escapeDefault(jt('chat.reviewFindings.sent', 'Sent to Jenny'))}</span>${evidence}`);
          const tick = item.querySelector('[data-review-finding-tick]');
          if (tick) { tick.checked = false; tick.disabled = true; }
        }
        syncList(container);
      }
    }

    // Trusted markup built above, every model string escaped.
    function setMarkup(element, markup) {
      if (element) element.innerHTML = markup;
    }

    function blockKey(container) {
      return `${container.getAttribute('data-session-id') || ''}|${container.getAttribute('data-tool-call-id') || ''}`;
    }

    // What Fix in the head would send now: the ticked findings, else the ones the switcher shows.
    function headTargets(container, unsent) {
      const [sessionId, toolCallId] = [container.getAttribute('data-session-id') || '', container.getAttribute('data-tool-call-id') || ''];
      const area = areaByBlock.get(blockKey(container)) || '';
      const shown = unsent.filter((finding) => !area || finding.area === area); // the filter limits ticks too, as it does "Fix all"
      return { ticked: shown.filter((finding) => tickedKeys.has(findingKey(sessionId, toolCallId, finding.index))), shown, area };
    }

    /** Shows the chosen area's rows and names in the head button what it would send. */
    function syncList(container) {
      const head = container.querySelector('.review-findings-head');
      if (!head) return;
      const rows = Array.from(container.querySelectorAll('[data-review-finding]'));
      const all = readFindingsFromBlock(container).filter(actionable);
      const { ticked, shown, area } = headTargets(container, all.filter((finding) => !sentKeys.has(`${blockKey(container)}|${finding.index}`)));
      for (const row of rows) row.hidden = Boolean(area) && row.getAttribute('data-area') !== area;
      setMarkup(head.querySelector('[data-review-findings-fix]'), fixButtonMarkup(inventoryActionButton, { ticked: ticked.length, shown: shown.length, total: all.length, filtered: Boolean(area) }));
    }

    function handleArea(event) {
      const container = event.target?.closest?.('[data-review-findings-areas]')?.closest('[data-review-findings]');
      if (disposed || !container) return;
      const area = event.detail?.value;
      const key = blockKey(container);
      areaByBlock.delete(key);
      if (AREAS.includes(area)) areaByBlock.set(key, area);
      if (areaByBlock.size > MAX_REMEMBERED) areaByBlock.delete(areaByBlock.keys().next().value);
      syncList(container);
    }

    function handleTick(event) {
      const container = event.target?.matches?.('[data-review-finding-tick]') ? event.target.closest('[data-review-findings]') : null;
      if (disposed || !container) return;
      const key = `${blockKey(container)}|${event.target.closest('[data-review-finding]').getAttribute('data-finding-index')}`;
      if (event.target.checked) remember(tickedKeys, key); else tickedKeys.delete(key);
      syncList(container);
    }

    async function stillCurrent(sessionId, targets) {
      const checked = targets.filter((finding) => finding.classification === 'confirmed');
      if (!checked.length) return true;
      const projectId = d.getProjectId?.(sessionId);
      const api = windowRef.jennyShell?.workspaceFs;
      // The chat the block is in, not the focused one (JB-540); a chat that is gone has no project here.
      if (!sessionId || !projectId || !api?.readProjectText) return false;
      const paths = new Set(checked.map((finding) => finding.file));
      for (const path of paths) {
        const result = await api.readProjectText({ projectId, path, intent: 'preview', maxBytes: 2097152 });
        if (!result?.ok || result.truncated || !result.content) return false;
        const lines = result.content.split('\n');
        if (lines.at(-1) === '') lines.pop();
        for (const item of checked.filter((finding) => finding.file === path)) {
          if (!item.anchor || !lines[item.line - 1]?.includes(item.anchor)
            || item.endLine > lines.length || lines.filter(line => line.includes(item.anchor)).length !== 1) return false;
        }
      }
      return !disposed && d.getProjectId(sessionId) === projectId;
    }

    async function sendFix(container, onlyIndex) {
      const sessionId = container.getAttribute('data-session-id') || getCurrentSessionId() || '';
      const toolCallId = container.getAttribute('data-tool-call-id') || '';
      const all = blockFindings(container);
      const unsent = all.filter((finding) => actionable(finding) && !sentKeys.has(findingKey(sessionId, toolCallId, finding.index)));
      const head = headTargets(container, unsent);
      const targets = onlyIndex ? unsent.filter((finding) => finding.index === onlyIndex) : head.ticked.length ? head.ticked : head.shown;
      const host = getHost();
      if (!targets.length || !host || typeof host.startPromptSend !== 'function') return false;
      const sendKey = `${sessionId}|${toolCallId}`;
      if (pending.has(sendKey)) return false;
      pending.add(sendKey);
      try {
        if (!await stillCurrent(sessionId, targets).catch(() => false)) {
          showToastMessage(jt('chat.reviewFindings.stale', 'Could not verify the current source. Review it again before requesting a fix.'));
          return false;
        }
        const started = await host.startPromptSend(buildFixMessage(targets), { sessionIdOverride: sessionId, preserveComposerDraft: true, replayImageAttachments: [] });
        if (!started || started.rejected) {
          appendClientLog('INFO', 'review_findings.fix_not_sent', { reason: String(started && started.reason || 'blocked').slice(0, 80) });
          showToastMessage(jt('chat.reviewFindings.fixNotSent', 'The fix request was not sent. Try again when Jenny has finished replying.'));
          return false;
        }
        for (const finding of targets) {
          remember(sentKeys, findingKey(sessionId, toolCallId, finding.index));
          tickedKeys.delete(findingKey(sessionId, toolCallId, finding.index));
        }
        appendClientLog('INFO', 'review_findings.fix_sent', { count: targets.length });
        syncSentMarkup(sessionId, toolCallId);
        return true;
      } finally {
        pending.delete(sendKey);
      }
    }

    function toggle(item, container) {
      const open = item.getAttribute('data-open') !== 'true';
      const key = findingKey(container.getAttribute('data-session-id'), container.getAttribute('data-tool-call-id'), item.getAttribute('data-finding-index'));
      if (open) { remember(openKeys, key); closedKeys.delete(key); } else { remember(closedKeys, key); openKeys.delete(key); }
      item.setAttribute('data-open', String(open));
      item.querySelector('[data-review-finding-action="toggle"]')?.setAttribute('aria-expanded', String(open));
      const body = item.querySelector('.review-finding-body');
      if (body) body.hidden = !open;
    }

    function toggleEvidence(item, container, trigger) {
      const facts = item.querySelector('.review-finding-evidence');
      if (!facts) return;
      const key = `${blockKey(container)}|${item.getAttribute('data-finding-index')}`;
      facts.hidden = !facts.hidden;
      if (facts.hidden) evidenceKeys.delete(key); else remember(evidenceKeys, key);
      trigger.setAttribute('aria-expanded', String(!facts.hidden));
    }

    function showInDiff(container, index, opener) {
      const sessionId = container.getAttribute('data-session-id') || getCurrentSessionId() || '';
      const detail = getWorkspaceDetail();
      if (!sessionId || !detail || typeof detail.open !== 'function') return false;
      const opened = detail.open({
        surface: 'changes',
        ownerSessionId: sessionId,
        opener,
        reviewFindings: { sessionId, toolCallId: container.getAttribute('data-tool-call-id') || '', focusIndex: index, findings: blockFindings(container).filter(actionable) },
      });
      if (!opened) appendClientLog('WARN', 'review_findings.show_in_diff_failed', {});
      return opened;
    }

    function handleClick(event) {
      if (disposed) return;
      const trigger = event.target?.closest?.('[data-review-finding-action]');
      const container = trigger?.closest?.('[data-review-findings]');
      if (!trigger || !container) return;
      const action = trigger.getAttribute('data-review-finding-action');
      const item = trigger.closest('[data-review-finding]');
      const index = Number(trigger.getAttribute('data-review-finding-index') || item?.getAttribute('data-finding-index')) || 0;
      event.preventDefault();
      if (action === 'toggle' && item) toggle(item, container);
      else if (action === 'evidence' && item) toggleEvidence(item, container, trigger);
      else if (action === 'fix' && index) sendFix(container, index).catch(() => {});
      else if (action === 'fix-all') sendFix(container, 0).catch(() => {});
      else if (action === 'show-diff') showInDiff(container, index, trigger);
    }

    function bind() {
      if (bound || disposed || !doc) return;
      bound = true;
      doc.addEventListener('click', handleClick);
      doc.addEventListener('change', handleTick);
      doc.addEventListener('inv-segmented-change', handleArea);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (bound && doc) {
        doc.removeEventListener('click', handleClick);
        doc.removeEventListener('change', handleTick);
        doc.removeEventListener('inv-segmented-change', handleArea);
      }
      bound = false;
    }

    return { bind, dispose, sendFix, showInDiff, handleClick };
  }

  function resetForTests() {
    openKeys.clear();
    closedKeys.clear();
    sentKeys.clear();
    tickedKeys.clear();
    evidenceKeys.clear();
    areaByBlock.clear();
  }

  return {
    parseReviewFindings,
    buildReviewFindingsBlockMarkup,
    buildDiffCommentMarkup,
    buildFixMessage,
    createReviewFindingsEntry,
    resetForTests,
  };
});
