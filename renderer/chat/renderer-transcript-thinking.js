(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-agent-step-utils'),
      require('./renderer-transcript-reasoning-v2'),
      require('./renderer-subagent-monitor-view'),
      require('./renderer-error-recovery-utils'),
      require('../inventory/action-button')
    );
    return;
  }
  root.rendererTranscriptThinkingUtils = factory(
    root.rendererAgentStepUtils || {},
    root.rendererTranscriptReasoningV2 || {},
    root.rendererSubagentMonitorView || {},
    root.rendererErrorRecoveryUtils,
    root.inventoryActionButton
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (agentStepUtils, reasoningV2Utils, subagentView, rendererErrorRecoveryUtils, inventoryActionButton) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const createReasoningV2RendererFn = typeof reasoningV2Utils?.createReasoningV2Renderer === 'function'
    ? reasoningV2Utils.createReasoningV2Renderer
    : null;
  const sharedResolveAgentStepDisplay = typeof agentStepUtils.resolveAgentStepDisplay === 'function'
    ? agentStepUtils.resolveAgentStepDisplay
    : null;
  const sharedHumanizeStage = typeof agentStepUtils.humanizeStage === 'function'
    ? agentStepUtils.humanizeStage
    : null;
  const sharedFormatElapsed = typeof agentStepUtils.formatElapsed === 'function'
    ? agentStepUtils.formatElapsed
    : null;
  const actionButton = typeof inventoryActionButton === 'function' ? inventoryActionButton : null;

  /* DOM id for a notice's expanded body. Message ids are opaque strings, so
     anything outside the HTML id-safe set collapses to '-' and an id that does
     not start with a letter gets the 'cc-body-' prefix it needs anyway. */
  function compactionBodyId(messageId) {
    const slug = String(messageId || '').replace(/[^A-Za-z0-9_.:-]/g, '-') || 'notice';
    return `cc-body-${slug}`;
  }

  function createTranscriptThinkingRenderer(deps) {
    const { escapeHtml } = deps || {};
    /* Expansion state is owned by the renderer, not the DOM: the timeline
       re-renders by innerHTML, so the open/closed flag has to be stamped from
       state on every render or a second compaction snaps the body shut. */
    const isContextCompactionExpanded = typeof deps?.isContextCompactionExpanded === 'function'
      ? deps.isContextCompactionExpanded
      : function noContextCompactionExpansion() { return false; };

    /* Thin adapter over the unified timeline error card
     * (rendererErrorRecoveryUtils.renderEnhancedFailureNotice). */
    function renderAssistantFailureNotice(message) {
      const errorText = String(message?.stream_error || '').trim();
      if (!errorText) {
        return '';
      }
      return rendererErrorRecoveryUtils.renderEnhancedFailureNotice(message);
    }

    const resolveAgentStepDisplay = sharedResolveAgentStepDisplay || function fallbackResolveAgentStepDisplay(step) {
      if (step && step.terminal === true && step.success === true) return { state: 'ok', dot: 'ok' };
      if (step && step.terminal === true && step.success !== true) return { state: 'error', dot: 'error' };
      const status = String((step && step.status) || '').trim().toLowerCase();
      if (status === 'running') return { state: 'active', dot: 'active' };
      if (status === 'failed') return { state: 'error', dot: 'error' };
      return { state: 'pending', dot: 'pending' };
    };
    const humanizeStage = sharedHumanizeStage || function fallbackHumanizeStage(raw) {
      return String(raw || '').trim().replace(/_/g, ' ');
    };
    const formatElapsed = sharedFormatElapsed || function fallbackFormatElapsed() { return ''; };

    function renderAgentStatusWidget(message) {
      const lifecycle =
        message?.agent_status && typeof message.agent_status === 'object' && !Array.isArray(message.agent_status)
          ? message.agent_status
          : null;
      const steps = Array.isArray(message?.agent_status_steps) ? message.agent_status_steps : [];
      if (!lifecycle && steps.length === 0) {
        return '';
      }
      const subagentSteps = steps.filter((step) => (
        String(step?.taskType || step?.task_type || '') === 'sub_agent'
        || /^(delegate|subagent_(run|batch))$/.test(String(step?.source || ''))
      ));
      if (subagentSteps.length && typeof subagentView.renderLiveSummary === 'function') {
        return subagentView.renderLiveSummary(subagentSteps);
      }
      const label = jt('chat.thinking.companionTask', 'Companion task');

      if (steps.length >= 1) {
        const lastStep = steps[steps.length - 1];
        const wrapperDisplay = resolveAgentStepDisplay(lastStep);
        const stepsHtml = steps.map((step) => {
          const display = resolveAgentStepDisplay(step);
          const stage = humanizeStage(step.stage) || jt('chat.thinking.workingStage', 'Working');
          const summary = String(step.summary || '').trim() || jt('chat.thinking.working', 'Working on it.');
          const percent = Number.isFinite(Number(step.percent))
            ? Math.min(100, Math.max(0, Math.round(Number(step.percent))))
            : null;
          const elapsed = formatElapsed(step);
          const metaParts = [];
          if (percent != null) { metaParts.push(`${percent}%`); }
          if (elapsed) { metaParts.push(elapsed); }
          const meta = metaParts.join(' - ');
          return `
            <li
              class="agent-status-step"
              data-agent-status-step-state="${escapeHtml(display.state)}"
              data-agent-status-step-terminal="${step.terminal === true ? 'true' : 'false'}"
            >
              <span class="status-dot status-dot--${escapeHtml(display.dot)}" aria-hidden="true"></span>
              <div class="agent-status-step-body">
                <div class="agent-status-step-stage">${escapeHtml(stage)}</div>
                <div class="agent-status-step-summary">${escapeHtml(summary)}</div>
                ${meta ? `<div class="agent-status-step-meta">${escapeHtml(meta)}</div>` : ''}
              </div>
            </li>
          `;
        }).join('');
        return `
          <div
            class="agent-status-note agent-status-note--steps"
            data-agent-status-state="${escapeHtml(wrapperDisplay.state)}"
            role="status"
            aria-live="polite"
          >
            <div class="agent-status-note-label kicker">${escapeHtml(label)}</div>
            <ol class="agent-status-step-list" role="list">${stepsHtml}</ol>
          </div>
        `;
      }

      const summary = String(lifecycle.summary || '').trim() || jt('chat.thinking.working', 'Working on it.');
      const stage = humanizeStage(lifecycle.stage);
      const percent = Number.isFinite(Number(lifecycle.percent))
        ? Math.min(100, Math.max(0, Math.round(Number(lifecycle.percent))))
        : null;
      const meta = [stage, percent != null ? `${percent}%` : '']
        .filter(Boolean)
        .join(' - ');
      return `
        <div
          class="agent-status-note"
          data-agent-status-state="${escapeHtml(String(lifecycle.status || 'running'))}"
          role="status"
          aria-live="polite"
        >
          <div class="agent-status-note-label">${escapeHtml(label)}</div>
          <div class="agent-status-note-summary">${escapeHtml(summary)}</div>
          ${meta ? `<div class="agent-status-note-meta">${escapeHtml(meta)}</div>` : ''}
        </div>
      `;
    }

    const v2Renderer = createReasoningV2RendererFn ? createReasoningV2RendererFn(deps) : null;

    function renderThinkingWidget(message, latestAssistantMessageId, options) {
      if (v2Renderer) {
        return v2Renderer.renderThinkingWidget(message, latestAssistantMessageId, options);
      }
      return '';
    }

    /* Local time for a compaction entry, or '' when it carries no usable
       occurredAt. Doubles as the row key in the multi-compaction breakdown. */
    function compactionStamp(entry) {
      const occurredAt = String(entry?.occurredAt || '');
      if (!occurredAt || !Number.isFinite(Date.parse(occurredAt))) {
        return '';
      }
      return new Date(occurredAt).toLocaleTimeString(globalThis.jennyI18n?.tag?.(), {
        hour: '2-digit',
        ...globalThis.jennyI18n?.timeOptions?.(),
        minute: '2-digit',
        second: '2-digit',
      });
    }

    /* 950 -> "950", 34110 -> "34.1k", 188420 -> "188k", 1200000 -> "1.2M": one
       decimal below 100 of a unit, none from 100 up, a trailing .0 dropped. */
    function compactionShortNumber(value) {
      const tag = globalThis.jennyI18n?.tag?.();
      if (value < 1000) {
        return value.toLocaleString(tag);
      }
      const scale = (unit) => {
        const scaled = value / unit;
        return scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
      };
      const thousands = scale(1000);
      const [scaled, suffix] = thousands < 1000 ? [thousands, 'k'] : [scale(1000000), 'M'];
      return `${scaled.toLocaleString(tag, { maximumFractionDigits: 1 })}${suffix}`;
    }

    /* Before/after/percent saved when the entry carries a real reduction, else null. */
    function compactionFigures(entry) {
      const before = Number(entry?.tokensBefore || 0) || 0;
      const after = Number(entry?.tokensAfter || 0) || 0;
      if (!(before > 0 && after > 0 && after < before)) {
        return null;
      }
      return { before, after, pct: Math.round((1 - after / before) * 100) };
    }

    /* "188k → 34.1k (−82%)" for the divider line and the multi-compaction rows. */
    function compactionTokenPair(entry) {
      const figures = compactionFigures(entry);
      if (!figures) {
        return '';
      }
      return jt('chat.thinking.tokensShortSaved', '{before} → {after} (−{pct}%)', {
        before: compactionShortNumber(figures.before),
        after: compactionShortNumber(figures.after),
        pct: figures.pct.toLocaleString(globalThis.jennyI18n?.tag?.()),
      });
    }

    /* "188,420 → 34,110 · saved 82%" for the Tokens row. */
    function compactionTokensDetail(entry) {
      const figures = compactionFigures(entry);
      if (!figures) {
        return '';
      }
      const tag = globalThis.jennyI18n?.tag?.();
      return jt('chat.thinking.tokensFullSaved', '{before} → {after} · saved {pct}%', {
        before: figures.before.toLocaleString(tag),
        after: figures.after.toLocaleString(tag),
        pct: figures.pct.toLocaleString(tag),
      });
    }

    /* When the compaction ran relative to the turn; '' for an unknown phase. */
    function compactionPhasePhrase(entry) {
      const phase = String(entry?.phase || '');
      if (phase === 'preflight') {
        return jt('chat.thinking.compactionBeforeTurn', 'Before this turn');
      }
      if (phase === 'tool_loop') {
        return jt('chat.thinking.compactionMidTask', 'Mid-task');
      }
      if (phase === 'manual') {
        return jt('chat.thinking.compactionYouAsked', 'You asked');
      }
      return '';
    }

    /* One sentence on what the compaction left behind. Never infers omitted
       messages from inputComplete: a mid-task summary reports it false by design. */
    function compactionResult(entry) {
      const status = String(entry?.summaryStatus || '');
      const strategy = String(entry?.strategy || '');
      const scope = String(entry?.historyScopeFallback || '');
      const summarized = status === 'created' || (String(entry?.phase || '') === 'manual' && strategy === 'full');
      let sentence;
      if (String(entry?.reasonCode || '') === 'compaction_stalled') {
        sentence = jt('chat.thinking.compactionStalled', "Compaction freed no room this time. Nothing changed; the task carried on.");
      } else if (status === 'created' && entry?.targetMet === false) {
        sentence = jt('chat.thinking.windowTooSmall', "Summarized, but this model's window is too small to free more room.");
      } else if (summarized) {
        sentence = entry?.summaryPersisted === true || status !== 'created'
          ? jt('chat.thinking.summarizedSaved', 'Summarized and saved for future turns')
          : jt('chat.thinking.summarizedThisRequest', 'Summarized for this request');
      } else if (status !== 'failed' && status !== 'not_applicable' && (strategy === 'narrowed' || String(entry?.reasonCode || '') === 'semantic_history_limit')) {
        sentence = strategy === 'narrowed' && scope
          ? scope === 'recent'
            ? jt('chat.thinking.historyNarrowedRecent', 'Request history was narrowed to the last 6 turns')
            : jt('chat.thinking.historyNarrowedPrompt', 'Request history was narrowed to the new prompt only')
          : jt('chat.thinking.olderTurnsOmitted', 'Older complete turns were omitted to fit the context limit');
      } else if (status) {
        sentence = jt('chat.thinking.summaryFailedTrimmed', 'The summary failed, so old tool output was trimmed for this turn only. Nothing was saved; Jenny tries again on the next turn.');
      } else {
        sentence = jt('chat.thinking.olderContextReduced', 'Older context was reduced to fit this request');
      }
      if (summarized && Number(entry?.summarySourceDroppedMessages) > 0) {
        sentence += ` ${jt('chat.thinking.summaryLeftOutMessages', 'Some older messages were left out of the summary.')}`;
      }
      return sentence;
    }

    /* The saved summary as safe HTML: escaped first, then only headings and
       **bold** become <b>. The two header lines the engine writes are dropped. */
    function compactionSummaryHtml(entry) {
      if (String(entry?.summaryStatus || '') !== 'created') {
        return '';
      }
      const lines = String(entry?.summaryExcerpt || '').replace(/\r\n?/g, '\n').split('\n');
      if (/^#{1,6}\s*Compacted Conversation Summary\s*$/i.test(lines[0] || '')) {
        lines.shift();
        if (/^Derived conversation data/i.test(lines[0] || '')) {
          lines.shift();
        }
      }
      const text = lines.join('\n').trim();
      if (!text) {
        return '';
      }
      return escapeHtml(text)
        .split('\n')
        .map((line) => line
          .replace(/^#{1,6}[ \t]+(.+)$/, '<b>$1</b>')
          .replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>'))
        .join('\n');
    }

    /* `value` is escaped here unless the caller passes `rawValueHtml`, which is
       reserved for markup this file built from escaped text. */
    function compactionBodyRow(key, value, rawValueHtml = false) {
      return `
            <div class="context-compacted-notice-row"><span class="context-compacted-notice-key">${escapeHtml(key)}</span><span class="context-compacted-notice-value">${rawValueHtml ? value : escapeHtml(value)}</span></div>`;
    }

    function compactionSummaryRow(summaryHtml) {
      const key = jt('chat.thinking.compactionSummaryKey', 'Summary');
      return compactionBodyRow(
        key,
        `<div class="context-compacted-notice-summary-block" tabindex="0" role="region" aria-label="${escapeHtml(key)}">${summaryHtml}</div>`,
        true
      );
    }

    /* The on-demand body: When / Tokens / Result (plus the saved summary) for
       one compaction, or one row per compaction when the turn compacted more
       than once. */
    function renderCompactionBody(list, bodyId, expanded) {
      let rows;
      if (list.length > 1) {
        const latestIndex = list.length - 1;
        rows = list.map((entry, index) => {
          const position = index === latestIndex
            ? jt('chat.thinking.compactionLatest', 'Compaction {index} (latest)', { index: index + 1 })
            : jt('chat.thinking.compaction', 'Compaction {index}', { index: index + 1 });
          const description = [compactionPhasePhrase(entry), compactionTokenPair(entry), compactionResult(entry)]
            .filter(Boolean)
            .join(' · ');
          const stamp = compactionStamp(entry);
          // With a timestamp the stamp becomes the row key and the ordinal
          // moves into the value, so no entry loses its place in the order.
          return stamp
            ? compactionBodyRow(stamp, jt('chat.thinking.compactionEntry', '{position}: {description}', { position, description }))
            : compactionBodyRow(position, description);
        }).join('');
        for (let index = list.length - 1; index >= 0; index -= 1) {
          const summaryHtml = compactionSummaryHtml(list[index]);
          if (summaryHtml) {
            rows += compactionSummaryRow(summaryHtml);
            break;
          }
        }
      } else {
        const entry = list[0];
        const stamp = compactionStamp(entry);
        const phrase = compactionPhasePhrase(entry);
        const when = stamp && phrase
          ? jt('chat.thinking.compactionWhen', '{time} · {phrase}', { time: stamp, phrase })
          : stamp || phrase;
        const tokens = compactionTokensDetail(entry);
        const summaryHtml = compactionSummaryHtml(entry);
        rows = [
          when ? compactionBodyRow(jt('chat.thinking.compactionWhenKey', 'When'), when) : '',
          tokens ? compactionBodyRow(jt('chat.thinking.compactionTokensKey', 'Tokens'), tokens) : '',
          compactionBodyRow(jt('chat.thinking.compactionResultKey', 'Result'), compactionResult(entry)),
          summaryHtml ? compactionSummaryRow(summaryHtml) : '',
        ].filter(Boolean).join('');
      }
      return `
          <div class="context-compacted-notice-body" id="${escapeHtml(bodyId)}" role="region"${expanded ? '' : ' hidden'}>${rows}
            <div class="context-compacted-notice-foot">${escapeHtml(jt('chat.thinking.transcriptIntact', 'Your transcript is intact. Compaction only changes what is sent to the model.'))}</div>
          </div>`;
    }

    function renderContextCompactedNotice(message) {
      const contextCompactions = Array.isArray(message?.context_compactions)
        ? message.context_compactions.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        : [];
      const fallbackCompacted = message?.context_compacted;
      const list = contextCompactions.length
        ? contextCompactions
        : fallbackCompacted && typeof fallbackCompacted === 'object' && !Array.isArray(fallbackCompacted)
          ? [fallbackCompacted]
          : [];
      if (!list.length) {
        return '';
      }
      const compacted = list[list.length - 1];
      // Only the latest compaction's pair rides the line. The old aggregate
      // "saved" figure summed independent before/after deltas measured at
      // different moments, so it never reconciled with the pair beside it; the
      // per-compaction numbers live in the body instead.
      const latestPair = compactionTokenPair(compacted);
      const label = jt('chat.thinking.contextCompacted', 'Context compacted');
      // One aggregated notice with an expandable body is intentional: the
      // existing projector contract has one single-slot row, while stacking
      // compactions would require a new row kind.
      const countToken = list.length > 1
        ? jtn('chat.thinking.compactionCount', list.length, { count: list.length.toLocaleString(globalThis.jennyI18n?.tag?.()) }, '{count} compaction', '{count} compactions')
        : '';
      const separator = '<span class="context-compacted-notice-sep" aria-hidden="true">·</span>';
      const statusParts = [
        `<span class="context-compacted-notice-label">${escapeHtml(label)}</span>`,
        countToken ? `<span class="context-compacted-notice-meta">${escapeHtml(countToken)}</span>` : '',
        latestPair ? `<span class="context-compacted-notice-meta">${escapeHtml(latestPair)}</span>` : '',
      ].filter(Boolean).join(separator);
      const messageId = String(message?.id || '');
      const bodyId = compactionBodyId(messageId);
      const expanded = isContextCompactionExpanded(messageId) === true;
      const toggle = actionButton ? actionButton({
        plain: true,
        className: 'context-compacted-notice-toggle',
        id: 'context-compaction-details',
        label: jt('chat.thinking.compactionDetails', 'Details'),
        ariaExpanded: expanded ? 'true' : 'false',
        ariaControls: bodyId,
        dataset: { 'message-id': messageId },
      }) : '';
      // The live region holds only the one-line status. role="status" is
      // atomic, so keeping the toggle and the body outside it means a later
      // compaction re-announces the label and numbers, not the whole list.
      return `
        <div class="context-compacted-notice" data-timeline-divider="context-compacted">
          <span class="context-compacted-notice-line" aria-hidden="true"></span>
          <span class="context-compacted-notice-chip">
            <span class="context-compacted-notice-status" role="status" aria-live="polite">${statusParts}</span>
            ${toggle ? `${separator}${toggle}` : ''}
          </span>
          <span class="context-compacted-notice-line" aria-hidden="true"></span>
          ${renderCompactionBody(list, bodyId, expanded)}
        </div>
      `;
    }

    return {
      renderAgentStatusWidget,
      renderAssistantFailureNotice,
      renderContextCompactedNotice,
      renderThinkingWidget,
    };
  }

  return {
    createTranscriptThinkingRenderer,
    compactionBodyId,
  };
});
