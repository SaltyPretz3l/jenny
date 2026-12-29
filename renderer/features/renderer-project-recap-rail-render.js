/**
 * renderer/features/renderer-project-recap-rail-render.js
 *
 * Pure render model for the personal project Recap rail (row 280, `project_recap`
 * mode of #artifactReviewPanel). Every interactive control goes through the
 * inventory actionButton primitive and every dynamic string goes through
 * escapeHtml. Holds no DOM state or IPC handles.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory({
      actionButton: require('../inventory/action-button'),
      taskRail: require('./renderer-task-rail-render'),
      notesRender: require('./renderer-project-notes-rail-render'),
    });
    return;
  }
  root.rendererProjectRecapRailRender = factory({
    actionButton: root.inventoryActionButton,
    taskRail: root.rendererTaskRailRender,
    notesRender: root.rendererProjectNotesRailRender,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this, function (inventory) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn)
    || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const fallbackEscapeHtml = (globalThis.stringUtils
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const MAX_VISIBLE_TASKS = 5;
  const MAX_VISIBLE_CHATS = 5;

  function dotHtml(tone) {
    const safe = ['ok', 'warn', 'error', 'active', 'pending', 'muted'].includes(tone) ? tone : 'muted';
    return '<span class="status-dot status-dot--' + safe + '" aria-hidden="true"></span>';
  }

  function formatClock(iso) {
    const at = Date.parse(String(iso || ''));
    if (!Number.isFinite(at)) return '';
    try {
      return new Date(at).toLocaleTimeString(globalThis.jennyI18n?.tag?.(), {
        hour: '2-digit', minute: '2-digit', ...globalThis.jennyI18n?.timeOptions?.(),
      });
    } catch (_error) {
      return '';
    }
  }

  function relativeTime(iso, now) {
    if (!iso) return '';
    if (typeof inventory.notesRender?.relativeTime === 'function') {
      return inventory.notesRender.relativeTime(iso, now);
    }
    const at = Date.parse(String(iso));
    if (!Number.isFinite(at)) return '';
    const mins = Math.max(0, Math.floor(((Number.isFinite(Number(now)) ? Number(now) : Date.now()) - at) / 60000));
    if (mins < 1) return jt('projectNotes.strip.justNow', 'just now');
    if (mins < 60) return jtn('projectNotes.strip.minutesAgo', mins, { count: mins }, '{count} min ago', '{count} min ago');
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return jtn('projectNotes.strip.hoursAgo', hrs, { count: hrs }, '{count} h ago', '{count} h ago');
    return Math.floor(hrs / 24) + 'd';
  }

  function summaryReasonText(reason) {
    switch (String(reason || '')) {
      case 'no_model_loaded':
        return jt('projectRecap.summary.whyNoModel', 'Load a local or cloud model to write a summary.');
      case 'chat_busy':
        return jt('projectRecap.summary.whyBusy', 'Available once the active reply finishes.');
      case 'sidecar_not_ready':
        return jt('projectRecap.summary.whyNotReady', 'Available once the AI runtime is ready.');
      case 'force_local_blocked':
        return jt('projectRecap.summary.whyForceLocal', 'Force local is on. Switch to a local model to summarize.');
      case 'team_model_active':
        return jt('projectRecap.summary.whyTeamModel', 'Switch to a personal model to summarize a personal project.');
      case 'all_chats_locked':
        return jt('projectRecap.summary.whyAllLocked', 'Chats in this project are locked offline. Switch to a local model to summarize.');
      case 'scripted_engine':
        return jt('projectRecap.summary.whyScripted', 'Summaries are unavailable on a scripted test engine.');
      case 'preempted':
        return jt('projectRecap.summary.whyPreempted', 'A chat message needed the model, so the summary stopped.');
      case 'context_too_small':
        return jt('projectRecap.summary.whyContextTooSmall', 'This model’s context is too small for a summary. Raise its context length or choose another model.');
      default:
        return jt('projectRecap.summary.whyUnavailable', 'Summaries are unavailable right now.');
    }
  }

  /** Says which model gets the text, and that a cloud model gets it at all (JB-665). */
  function summaryPromptText(avail) {
    const params = { model: String(avail.model || '') };
    return avail.isLocal === true
      ? jt('projectRecap.summary.promptLocal', 'Want a short summary of recent chats? {model} writes it with your local engine.', params)
      : jt('projectRecap.summary.promptCloud', 'Want a short summary? {model} is a cloud model: text from recent chats, tasks and notes is sent to it.', params);
  }

  function renderHead(model, helpers) {
    return typeof inventory.taskRail?.projectHeadHtml === 'function' ? inventory.taskRail.projectHeadHtml({
      projectName: model.projectName,
      side: 'project_recap',
      openCount: model.openCount,
      showRecap: true,
      escapeHtml: helpers.escapeHtml,
    }) : '';
  }

  function renderNoProject(helpers) {
    const escapeHtml = typeof helpers?.escapeHtml === 'function' ? helpers.escapeHtml : fallbackEscapeHtml;
    return '<div class="pr-rail">' + renderHead({ projectName: '', openCount: 0 }, { escapeHtml })
      + '<div class="pr-empty">' + escapeHtml(jt('projectRecap.noProject', 'Open a chat to see its project recap.')) + '</div></div>';
  }

  function rowButton(helpers, { id, tone, text, metaHtml = '', title = '', dataset = {} }) {
    const { escapeHtml, actionButton } = helpers;
    return actionButton({
      id,
      plain: true,
      className: 'pr-row',
      title: title || text,
      dataset,
      trustedHtml: dotHtml(tone)
        + '<span class="pr-row__text" dir="auto">' + escapeHtml(text) + '</span>'
        + (metaHtml ? '<span class="pr-row__meta">' + metaHtml + '</span>' : ''),
    });
  }

  function waitingLabel(item) {
    if (item.kind === 'approval') {
      return jtn('projectRecap.waiting.approval', item.count, { count: item.count, chat: item.sessionTitle },
        '{count} approval waiting · {chat}', '{count} approvals waiting · {chat}');
    }
    if (item.kind === 'plan') {
      return jt('projectRecap.waiting.plan', 'Plan waiting for review · {chat}', { chat: item.sessionTitle });
    }
    return jt('projectRecap.waiting.question', 'Question waiting for you · {chat}', { chat: item.sessionTitle });
  }

  function snagText(snag) {
    const detail = snag.kind === 'stuck_loop'
      ? jt('projectRecap.snag.loop', 'repeated loop')
      : snag.kind === 'refused'
        ? jt('projectRecap.snag.refused', 'refused')
        : snag.exitCode !== null
          ? jt('projectRecap.snag.exit', 'exit {code}', { code: snag.exitCode })
          : snag.errorCode || jt('projectRecap.snag.error', 'error');
    const tests = snag.testCounts
      ? ' · ' + jt('projectRecap.snag.tests', '{passed} passed, {failed} failed', snag.testCounts)
      : '';
    return snag.toolName + ' · ' + detail + tests;
  }

  function checkRunText(run) {
    const name = run.configName || run.configId || jt('projectRecap.checks.run', 'Check');
    if (run.passedCount !== null && run.failedCount !== null) {
      return name + ' · ' + jt('projectRecap.checks.counts', '{passed} passed, {failed} failed', { passed: run.passedCount, failed: run.failedCount });
    }
    if (run.status === 'passed') return name + ' · ' + jt('projectRecap.checks.passed', 'passed');
    if (run.exitCode !== null) return name + ' · ' + jt('projectRecap.checks.exit', 'exit {code}', { code: run.exitCode });
    return name + ' · ' + (run.status || jt('projectRecap.checks.finished', 'finished'));
  }

  function renderWaitingSection(facts, helpers) {
    const items = Array.isArray(facts.waiting) ? facts.waiting : [];
    if (!items.length) return '';
    const openWord = helpers.escapeHtml(jt('common.open', 'Open'));
    const rows = items.map((item) => rowButton(helpers, {
      id: 'recap-open-chat',
      tone: 'warn',
      text: waitingLabel(item),
      metaHtml: openWord,
      dataset: { 'recap-session': item.sessionId },
    })).join('');
    return '<section class="pr-section"><div class="pr-section__label">'
      + helpers.escapeHtml(jt('projectRecap.section.waiting', 'Waiting on you')) + '</div>' + rows + '</section>';
  }

  function renderChangesAndChecks(facts, model, helpers) {
    const { escapeHtml } = helpers;
    const rows = [];
    if (facts.folder?.hasFolder) {
      if (facts.folder.folderMissing) {
        rows.push('<div class="pr-row pr-row--static">' + dotHtml('warn')
          + '<span class="pr-row__text">' + escapeHtml(jt('projectRecap.folderMissing', 'Project folder is missing on disk.')) + '</span>'
          + helpers.actionButton({ id: 'recap-locate-folder', variant: 'ghost', size: 'sm', label: jt('projects.missing.locate', 'Locate') })
          + '</div>');
      } else {
        const ch = facts.changes;
        if (ch?.available) {
          const branch = ch.branch || ch.ref || 'HEAD';
          const label = ch.fileCount > 0
            ? jtn('projectRecap.changes.files', ch.fileCount, { branch, count: ch.fileCount },
              '{branch} · {count} file uncommitted', '{branch} · {count} files uncommitted')
            : jt('projectRecap.changes.clean', '{branch} · working tree clean', { branch });
          const counts = ch.fileCount > 0 && ch.additions !== null && ch.deletions !== null
            ? '<span class="session-rail-count--add">+' + ch.additions + '</span> <span class="session-rail-count--del">−' + ch.deletions + '</span>'
            : '';
          rows.push(rowButton(helpers, {
            id: 'recap-open-changes',
            tone: ch.fileCount > 0 ? 'active' : 'ok',
            text: label,
            metaHtml: counts,
            title: ch.files?.length ? ch.files.join('\n') : label,
          }));
        }
        const latest = facts.checks?.latestRuns?.[0] || null;
        if (latest) {
          const failed = latest.status === 'failed' || latest.status === 'error' || (latest.failedCount > 0)
            || (latest.exitCode !== null && latest.exitCode !== 0);
          rows.push(rowButton(helpers, {
            id: 'recap-open-tests',
            tone: failed ? 'error' : latest.status === 'passed' ? 'ok' : 'muted',
            text: checkRunText(latest),
            metaHtml: escapeHtml(relativeTime(latest.finishedAt || latest.startedAt, helpers.now)),
          }));
        }
      }
    }
    const snags = Array.isArray(facts.snags?.items) ? facts.snags.items : [];
    const snagsHtml = snags.length ? renderSnagsDisclosure(snags, facts.snags.totalCount || snags.length, model.snagsOpen === true, helpers) : '';
    if (!rows.length && !snagsHtml) return '';
    return '<section class="pr-section"><div class="pr-section__label">'
      + escapeHtml(jt('projectRecap.section.changesChecks', 'Changes & checks')) + '</div>'
      + rows.join('') + snagsHtml + '</section>';
  }

  function renderSnagsDisclosure(items, totalCount, isOpen, helpers) {
    const { escapeHtml } = helpers;
    const label = jt('projectRecap.snags.heading', 'Recent snags · {count}', { count: totalCount });
    const toggleWord = isOpen ? jt('projectRecap.snags.hide', 'Hide') : jt('projectRecap.snags.show', 'Show');
    const list = items.map((snag) => rowButton(helpers, {
      id: 'recap-open-chat',
      tone: snag.kind === 'refused' ? 'warn' : 'error',
      text: snagText(snag),
      metaHtml: escapeHtml(relativeTime(snag.at, helpers.now)),
      title: snagText(snag) + ' — ' + snag.sessionTitle,
      dataset: { 'recap-session': snag.sessionId },
    })).join('');
    return '<details class="pr-snags" data-recap-snags="1"' + (isOpen ? ' open' : '') + '>'
      + '<summary>' + dotHtml('error') + '<span class="pr-row__text">' + escapeHtml(label) + '</span>'
      + '<span class="pr-row__meta">' + escapeHtml(toggleWord) + '</span></summary>' + list + '</details>';
  }

  function renderTasksSection(facts, helpers) {
    const open = Array.isArray(facts.tasks?.open) ? facts.tasks.open : [];
    const total = Number(facts.tasks?.openCount) || open.length;
    if (!total) return '';
    const { escapeHtml, actionButton } = helpers;
    const rows = open.slice(0, MAX_VISIBLE_TASKS).map((task) => rowButton(helpers, {
      id: 'recap-open-tasks',
      tone: task.isDue ? 'warn' : 'pending',
      text: task.title,
      metaHtml: escapeHtml(task.isDue ? jt('companion.openLoops.timing.dueNow', 'Due now') : relativeTime(task.createdAt, helpers.now)),
      dataset: { 'recap-task': task.id },
    })).join('');
    const more = total > MAX_VISIBLE_TASKS ? actionButton({
      id: 'recap-open-tasks',
      plain: true,
      className: 'pr-row',
      label: jt('projectRecap.tasks.showAll', 'Show all {count} in Tasks', { count: total }),
    }) : '';
    return '<section class="pr-section"><div class="pr-section__label">'
      + escapeHtml(jt('projectRecap.section.openTasks', 'Open tasks ({count})', { count: total }))
      + '</div>' + rows + more + '</section>';
  }

  function renderChatsSection(facts, helpers) {
    const chats = Array.isArray(facts.recentChats) ? facts.recentChats : [];
    if (!chats.length) return '';
    const { escapeHtml } = helpers;
    const rows = chats.slice(0, MAX_VISIBLE_CHATS).map((chat) => rowButton(helpers, {
      id: 'recap-open-chat',
      tone: chat.hasActiveTurn ? 'active' : 'muted',
      text: chat.title,
      metaHtml: escapeHtml(relativeTime(chat.updatedAt, helpers.now)),
      dataset: { 'recap-session': chat.id },
    })).join('');
    return '<section class="pr-section"><div class="pr-section__label">'
      + escapeHtml(jt('projectRecap.section.recentChats', 'Recent chats')) + '</div>' + rows + '</section>';
  }

  function renderNotesRow(facts, helpers) {
    if (!facts.notes?.hasContent) return '';
    const { escapeHtml } = helpers;
    return '<section class="pr-section">' + rowButton(helpers, {
      id: 'recap-open-notes',
      tone: 'muted',
      text: jt('projectRecap.notesRow', 'Project notes'),
      metaHtml: escapeHtml(relativeTime(facts.notes.updatedAt, helpers.now)),
    }) + '</section>';
  }

  // The model writes file and command names in backticks. The text is escaped first, so only this tag is added.
  function summaryTextHtml(text, escapeHtml) {
    return escapeHtml(text).replace(/`([^`\n]+)`/g, '<code>$1</code>');
  }

  function renderSummaryBullets(summary, helpers) {
    const { escapeHtml } = helpers;
    const sec = summary?.sections;
    const entries = sec ? [
      [jt('projectRecap.summary.goal', 'Goal'), sec.goal],
      [jt('projectRecap.summary.decisions', 'Decisions'), sec.decisions],
      [jt('projectRecap.summary.nextUp', 'Pick up next'), sec.next_up],
    ] : null;
    if (entries && entries.some(([, list]) => Array.isArray(list) && list.length)) {
      return '<ul class="pr-summary__list">' + entries.map(([heading, list]) => {
        const text = (Array.isArray(list) ? list : []).filter(Boolean).join(' ');
        return '<li><strong>' + escapeHtml(heading) + ':</strong> ' + summaryTextHtml(text || jt('projectRecap.summary.none', 'Nothing recorded yet.'), escapeHtml) + '</li>';
      }).join('') + '</ul>';
    }
    return '<div class="pr-summary__note" dir="auto">' + summaryTextHtml(String(summary?.markdown || ''), escapeHtml) + '</div>';
  }

  function renderSummaryTray(facts, model, helpers) {
    if (facts.isEmpty) return '';
    const { escapeHtml, actionButton } = helpers;
    if (model.summaryState === 'writing') {
      const chatCount = Number(facts.totalChats) || 0;
      const writingCopy = chatCount > 0
        ? jtn('projectRecap.summary.writingChats', chatCount, { count: chatCount },
          'Jenny is writing a summary from {count} chat…', 'Jenny is writing a summary from {count} chats…')
        : jt('projectRecap.summary.writing', 'Jenny is writing a summary…');
      return '<section class="pr-summary" aria-live="polite"><div class="pr-live">'
        + dotHtml('active') + '<span class="pr-live__text">' + escapeHtml(writingCopy) + '</span>'
        + actionButton({ id: 'recap-stop-summary', variant: 'ghost', size: 'sm', label: jt('common.stop', 'Stop') })
        + '</div></section>';
    }
    if (model.summaryState === 'done' && model.summary) {
      const modelLabel = model.summary.model ? ' · ' + model.summary.model : '';
      const headMeta = modelLabel + ' · ' + jt('projectRecap.notSavedShort', 'not saved');
      return '<section class="pr-summary" aria-label="' + escapeHtml(jt('projectRecap.summary.title', 'Summary')) + '">'
        + '<div class="pr-summary__head"><span>' + escapeHtml(jt('projectRecap.summary.title', 'Summary'))
        + '<span class="pr-summary__note">' + escapeHtml(headMeta) + '</span></span>'
        + '<span class="pr-head-acts">'
        + actionButton({ id: 'recap-copy-summary', variant: 'ghost', size: 'sm', label: jt('common.copy', 'Copy') })
        + actionButton({ id: 'recap-summarize', variant: 'ghost', size: 'sm', label: jt('common.refresh', 'Refresh') })
        + '</span></div>' + renderSummaryBullets(model.summary, helpers) + '</section>';
    }
    if (model.summaryState === 'error') {
      return '<section class="pr-summary"><div class="pr-error" role="alert"><span>'
        + escapeHtml(model.summaryError || jt('projectRecap.summary.failed', 'Jenny couldn’t finish this summary. Observed facts above are unaffected.'))
        + '</span>' + actionButton({ id: 'recap-summarize', variant: 'ghost', size: 'sm', label: jt('projectRecap.summary.retry', 'Try again') })
        + '</div></section>';
    }
    const avail = facts.summaryAvailability || { available: false, reason: 'unavailable' };
    const disabled = avail.available !== true;
    const reason = disabled ? summaryReasonText(avail.reason) : '';
    const promptNote = disabled ? reason : summaryPromptText(avail);
    return '<section class="pr-summary pr-summary--prompt">'
      + '<span class="pr-summary__note">' + escapeHtml(promptNote) + '</span>'
      + actionButton({
        id: 'recap-summarize',
        size: 'sm',
        disabled,
        title: reason || jt('projectRecap.summary.buttonTitle', 'Ask Jenny to write a short summary'),
        ariaDescription: reason || undefined,
        label: jt('projectRecap.summary.button', 'Summarize with Jenny'),
      }) + '</section>';
  }

  function buildFooterText(facts, model) {
    if (!facts) return jt('projectRecap.footer.base', 'On demand · not saved · zero background work.');
    const parts = [];
    if (facts.isEmpty) {
      parts.push(jt('projectRecap.footer.base', 'On demand · not saved · zero background work.'));
    } else {
      const bits = [];
      if (facts.totalChats > 0) bits.push(jtn('projectRecap.footer.chats', facts.totalChats, { count: facts.totalChats }, '{count} chat', '{count} chats'));
      if (facts.tasks?.openCount > 0) bits.push(jtn('projectRecap.footer.tasks', facts.tasks.openCount, { count: facts.tasks.openCount }, '{count} task', '{count} tasks'));
      if (facts.notes?.hasContent) bits.push(jt('projectNotes.title', 'Notes'));
      if (facts.changes?.available) bits.push(jt('projectRecap.footer.git', 'Git'));
      if (facts.checks?.latestRuns?.length) bits.push(jt('projectRecap.footer.checks', 'checks'));
      if (bits.length) parts.push(jt('projectRecap.footer.read', 'Read {items}', { items: bits.join(', ') }));
      parts.push(jt('projectRecap.notSavedShort', 'not saved'));
    }
    if (!facts.folder?.hasFolder) {
      parts.push(facts.isGeneral
        ? jt('projectRecap.footer.generalNoFolder', 'General has no folder · Changes & checks omitted')
        : jt('projectRecap.footer.noFolder', 'No folder bound · Changes & checks omitted'));
    }
    const excluded = model.summary?.scope?.excludedLockedChats ?? facts.summaryAvailability?.excludedLockedChats ?? 0;
    if (excluded > 0) {
      parts.push(jtn('projectRecap.footer.lockedExcluded', excluded, { count: excluded },
        '{count} locked chat excluded from cloud summaries', '{count} locked chats excluded from cloud summaries'));
    }
    return parts.join(' · ') + '.';
  }

  function buildPlainCopyText(model) {
    const facts = model?.facts;
    if (!facts) return '';
    const lines = ['# ' + jt('projectRecap.heading', 'Where we left off') + ' — ' + facts.projectName];
    if (model.summary?.markdown) lines.push('', model.summary.markdown);
    if (facts.waiting?.length) {
      lines.push('', '## ' + jt('projectRecap.section.waiting', 'Waiting on you'), ...facts.waiting.map((w) => '- ' + waitingLabel(w)));
    }
    if (facts.changes?.available) {
      const branch = facts.changes.branch || facts.changes.ref || 'HEAD';
      const changeLine = facts.changes.fileCount > 0
        ? jtn('projectRecap.changes.files', facts.changes.fileCount, { branch, count: facts.changes.fileCount },
          '{branch} · {count} file uncommitted', '{branch} · {count} files uncommitted')
        : jt('projectRecap.changes.clean', '{branch} · working tree clean', { branch });
      lines.push('', '## ' + jt('projectRecap.section.changesChecks', 'Changes & checks'), '- ' + changeLine);
    }
    if (facts.checks?.latestRuns?.length) {
      lines.push('', '## ' + jt('projectRecap.footer.checks', 'checks'), '- ' + checkRunText(facts.checks.latestRuns[0]));
    }
    if (facts.snags?.items?.length) {
      lines.push('', '## ' + jt('projectRecap.snags.heading', 'Recent snags · {count}', { count: facts.snags.items.length }),
        ...facts.snags.items.map((s) => '- ' + snagText(s) + ' (' + s.sessionTitle + ')'));
    }
    if (facts.tasks?.open?.length) {
      lines.push('', '## ' + jt('projectRecap.section.openTasks', 'Open tasks ({count})', { count: facts.tasks.open.length }),
        ...facts.tasks.open.map((t) => '- ' + t.title));
    }
    if (facts.recentChats?.length) {
      lines.push('', '## ' + jt('projectRecap.section.recentChats', 'Recent chats'),
        ...facts.recentChats.slice(0, MAX_VISIBLE_CHATS).map((c) => '- ' + c.title));
    }
    return lines.join('\n');
  }

  function renderRecapRailSurface(model, helpers) {
    const m = model && typeof model === 'object' ? model : {};
    const h = {
      escapeHtml: typeof helpers?.escapeHtml === 'function' ? helpers.escapeHtml : fallbackEscapeHtml,
      actionButton: typeof helpers?.actionButton === 'function' ? helpers.actionButton : inventory.actionButton,
      now: Number.isFinite(Number(helpers?.now)) ? Number(helpers.now) : Date.now(),
    };
    const { escapeHtml, actionButton } = h;
    const facts = m.facts || null;
    const clock = formatClock(facts?.assembledAt);
    const metaLabel = clock
      ? jt('projectRecap.asOf', 'Where we left off · As of {time}', { time: clock })
      : jt('projectRecap.heading', 'Where we left off');
    const copyDisabled = !facts || facts.isEmpty;
    const metaBar = '<div class="pr-meta-bar"><span>' + escapeHtml(metaLabel) + '</span>'
      + '<span class="pr-head-acts">'
      + actionButton({ id: 'recap-copy', variant: 'ghost', size: 'sm', disabled: copyDisabled, label: jt('common.copy', 'Copy') })
      + actionButton({ id: 'recap-refresh', variant: 'ghost', size: 'sm', disabled: m.loading === true, label: jt('common.refresh', 'Refresh') })
      + '</span></div>';

    let bodyContent = '';
    if (m.loading && !facts) {
      bodyContent = '<div class="pr-loading">' + escapeHtml(jt('projectRecap.loading', 'Assembling project recap…')) + '</div>';
    } else if (m.error && !facts) {
      bodyContent = '<div class="pr-error" role="alert"><span>'
        + escapeHtml(jt('projectRecap.loadFailed', 'Could not assemble project facts.')) + '</span>'
        + actionButton({ id: 'recap-refresh', variant: 'ghost', size: 'sm', label: jt('projectNotes.error.retry', 'Retry') }) + '</div>';
    } else if (facts?.isEmpty) {
      bodyContent = '<div class="pr-empty">' + escapeHtml(jt('projectRecap.empty',
        'Nothing captured for {project} yet. Start a chat, add a task, or write a note — your recap will assemble here on demand.',
        { project: facts.projectName || m.projectName || '' })) + '</div>';
    } else if (facts) {
      const refreshBanner = m.error ? '<div class="pr-error" role="alert"><span>'
        + escapeHtml(jt('projectRecap.refreshFailed', 'Could not refresh project facts. Showing last loaded snapshot.')) + '</span>'
        + actionButton({ id: 'recap-refresh', variant: 'ghost', size: 'sm', label: jt('projectNotes.error.retry', 'Retry') }) + '</div>' : '';
      bodyContent = refreshBanner
        + renderWaitingSection(facts, h)
        + renderChangesAndChecks(facts, m, h)
        + renderTasksSection(facts, h)
        + renderChatsSection(facts, h)
        + renderNotesRow(facts, h)
        + renderSummaryTray(facts, m, h);
    }

    return '<section class="pr-rail" aria-label="' + escapeHtml(jt('projectRecap.title', 'Recap')) + '">'
      + renderHead(m, h)
      + '<div class="pr-body">' + metaBar + bodyContent + '</div>'
      + '<footer class="pr-foot">' + escapeHtml(buildFooterText(facts, m)) + '</footer></section>';
  }

  function prepareSurface(surface) {
    const helper = (globalThis.rendererChatRightStack
      || (typeof require === 'function' ? require('../chat/renderer-chat-right-stack') : null))?.prepareRailPreviewSurface;
    return helper ? helper(surface) : (surface?.previewContent || surface || null);
  }

  function focusRail(panelEl) {
    const active = panelEl?.ownerDocument?.activeElement;
    if (!active || active === panelEl.ownerDocument.body || !active.isConnected) {
      (panelEl?.querySelector?.('[data-action="recap-refresh"]') || panelEl?.querySelector?.('.pr-rail'))?.focus?.();
    }
  }

  return {
    renderRecapRailSurface,
    renderNoProject,
    buildPlainCopyText,
    summaryReasonText,
    prepareSurface,
    focusRail,
  };
});
