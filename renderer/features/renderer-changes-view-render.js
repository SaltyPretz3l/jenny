/* renderer/features/renderer-changes-view-render.js
 * Pure markup for the Changes view (row 34 S5, design v5 + v3 §3 + v6).
 *
 * One component, two hosts: the IDE chat dock ("Changes" tab) and the chat
 * side panel (code_review mode). Both call buildViewHtml with the same view
 * model and get the same markup; only `host` and the side panel's detail
 * page differ. No DOM, listeners or state here: the controller
 * (renderer-changes-view.js) owns events, focus, popovers and timers.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/string-utils'),
      require('../inventory/action-button'),
      require('../inventory/progress-bar'),
      require('../inventory/text-field'),
      require('../inventory/empty-note'),
      require('../chat/renderer-file-diff-view')
    );
    return;
  }
  root.rendererChangesViewRender = factory(
    root.stringUtils || {},
    root.inventoryActionButton,
    root.inventoryProgressBar,
    root.inventoryTextField,
    root.inventoryEmptyNote,
    root.rendererFileDiffView
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, inventoryActionButton, progressBar, inventoryTextField, inventoryEmptyNote, defaultFileDiffView) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const fallbackEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const escapeDefault = typeof stringUtils.escapeHtml === 'function' ? stringUtils.escapeHtml : fallbackEscape;

  // Status-dot row states (task-rail colours, spec §3.3).
  const ROW_STATES = new Set(['review', 'current', 'working', 'done', 'rejected', 'later']);
  const SECOND_LINE_TONES = new Set(['muted', 'active', 'warn']);

  function defaultFormatTime(ms) {
    if (!Number.isFinite(ms)) return '';
    try {
      return new Intl.DateTimeFormat(globalThis.jennyI18n?.tag?.(), { hour: 'numeric', minute: '2-digit', ...globalThis.jennyI18n?.timeOptions?.() }).format(new Date(ms));
    } catch (_error) {
      return '';
    }
  }

  function writerLabel(writer) {
    if (writer === 'script') return jt('changes.writer.script', 'a script');
    if (writer === 'command') return jt('changes.writer.command', 'a command');
    return jt('changes.writer.edit', "Jenny's edit");
  }

  function writtenByText(file) {
    const writers = Array.isArray(file.writers) && file.writers.length ? file.writers : ['edit'];
    return jt('changes.history.writtenBy', 'Changed by {writers}', {
      writers: writers.map(writerLabel).join(', '),
    });
  }

  // The suggested row's "?" popover: what changes and why, in plain words.
  function explainText(entry) {
    const parts = [];
    if (entry.what) parts.push(jt('changes.bar.whatInline', 'What changes: {text}', { text: entry.what }));
    if (entry.why) parts.push(jt('changes.bar.whyInline', 'Why: {text}', { text: entry.why }));
    return parts.join(' ') || jt('changes.bar.noExplanation', 'Jenny didn’t explain this change.');
  }

  function createChangesViewRender(deps = {}) {
    const escape = typeof deps.escapeHtml === 'function' ? deps.escapeHtml : escapeDefault;
    const formatTime = typeof deps.formatTime === 'function' ? deps.formatTime : defaultFormatTime;
    const actionButton = typeof deps.actionButton === 'function' ? deps.actionButton : inventoryActionButton;
    const textField = typeof deps.textField === 'function' ? deps.textField : inventoryTextField;
    const emptyNote = typeof deps.emptyNote === 'function' ? deps.emptyNote : inventoryEmptyNote;
    const fileDiffView = deps.fileDiffView || defaultFileDiffView || globalThis.rendererFileDiffView || {};
    const codeHighlight = deps.codeHighlight || globalThis.rendererCodeHighlight || {};
    const renderDiffBody = typeof deps.renderDiffBody === 'function' ? deps.renderDiffBody : null;

    function button(options) {
      return typeof actionButton === 'function' ? actionButton({ size: 'sm', ...options }) : '';
    }

    const greyed = (html) => html.replace(' type="button"', ' type="button" aria-disabled="true"');

    /* ── Status-dot row (suggested changes; Part B feeds it) ── */

    function buildRowHtml(row) {
      const state = ROW_STATES.has(row.state) ? row.state : 'review';
      const id = escape(row.id);
      const second = row.secondLine && row.secondLine.text
        ? `<span class="changes-row-second changes-row-second--${SECOND_LINE_TONES.has(row.secondLine.tone) ? row.secondLine.tone : 'muted'}">${escape(row.secondLine.text)}</span>`
        : `<span class="changes-row-second changes-row-second--muted">${escape(row.file || '')}</span>`;
      const explain = row.explain
        ? button({ plain: true, className: 'changes-row-explain', label: '?', tabIndex: -1, ariaLabel: jt('changes.row.explain', 'What changes and why'), dataset: { 'changes-explain': row.explainId || row.id } })
        : '';
      return `<li class="changes-row" role="option" data-changes-item="${id}" data-changes-row-state="${state}"`
        + ` aria-selected="${row.selected ? 'true' : 'false'}" tabindex="${row.focusable ? '0' : '-1'}">`
        + '<span class="changes-row-dot" aria-hidden="true"></span>'
        + `<span class="changes-row-title">${escape(row.title)}</span>`
        + explain
        + second
        + '</li>';
    }

    /* ── Footer: activity, then comments, then the History link ── */

    function formatElapsed(ms) {
      const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }

    function buildActivityRowHtml(activity) {
      return '<div class="turn-activity-row changes-view-activity" data-turn-activity-kind="checklist" role="status">'
        + '<span class="turn-activity-glyph" aria-hidden="true">'
        + '<span class="turn-activity-glyph-row"></span><span class="turn-activity-glyph-row"></span><span class="turn-activity-glyph-row"></span>'
        + '</span>'
        + `<span class="turn-activity-label">${escape(activity.label)}</span>`
        + `<span class="turn-activity-elapsed" data-changes-elapsed-start="${escape(String(activity.startedAt || ''))}">${escape(formatElapsed(activity.elapsedMs))}</span>`
        + '</div>';
    }

    function footerKind(footer) {
      if (footer && footer.activity && footer.activity.label) return 'activity';
      if (footer && Number(footer.comments) > 0) return 'comments';
      if (footer && footer.historyLink) return 'history';
      if (footer && footer.suggestedLink) return 'suggested';
      return '';
    }

    function buildFooterHtml(footer) {
      const kind = footerKind(footer);
      if (!kind) return '';
      let body;
      if (kind === 'activity') {
        body = buildActivityRowHtml(footer.activity);
      } else if (kind === 'comments') {
        const count = Number(footer.comments);
        body = `<span class="changes-view-foot-text">${escape(jtn('changes.footer.comments', count, { count }, '{count} comment for Jenny', '{count} comments for Jenny'))}</span>`
          + button({ id: 'changes-send-comments', label: jt('changes.footer.send', 'Send'), variant: 'primary', dataset: { 'changes-send': 'true' } });
      } else if (kind === 'suggested') {
        body = button({ plain: true, className: 'changes-view-link', label: jt('changes.footer.backToSuggested', '‹ Suggested changes'), dataset: { 'changes-show-suggested': 'true' } });
      } else {
        body = button({ plain: true, className: 'changes-view-link', label: jt('changes.footer.history', 'History'), dataset: { 'changes-show-history': 'true' } });
      }
      return `<footer class="changes-view-foot" data-changes-foot="${kind}">${body}</footer>`;
    }

    /* ── History ── */

    function fileNote(file, undoState) {
      const fileState = undoState && undoState.files ? undoState.files[file.path] : '';
      if (fileState === 'undone') return { text: jt('changes.history.undone', 'undone'), tone: 'muted' };
      if (fileState === 'kept') return { text: jt('changes.history.kept', 'kept'), tone: 'muted' };
      if (file.failedAfter) return { text: jt('changes.history.failedAfter', 'the script failed after this'), tone: 'warn' };
      if (file.sensitive) return { text: jt('changes.history.contentsHidden', 'contents hidden'), tone: 'muted' };
      if (file.created) return { text: jt('changes.history.new', 'new'), tone: 'muted' };
      return null;
    }

    const noteSpan = (note) => ` <span class="changes-history-note changes-history-note--${note.tone}">${escape(note.text)}</span>`;

    // Whether Jenny's change is committed yet: 'changed' | 'clean' | null (no repo or unknown).
    // Absent without a git source, and never shown for a change that was undone.
    // Only "not committed yet" is said: git listing no entry for a path also covers ignored,
    // discarded and past-the-cap files, so its absence never claims "committed".
    function isUncommitted(file, view, undone) {
      if (undone || typeof view.getGitState !== 'function') return false;
      try { return view.getGitState(file.path) === 'changed'; } catch (_error) { return false; }
    }

    function isFileUndone(file, undoState) {
      return Boolean(undoState && undoState.files && undoState.files[file.path] === 'undone');
    }

    function gitNoteHtml(file, view, undone) {
      return isUncommitted(file, view, undone) ? noteSpan({ text: jt('changes.history.notCommitted', 'Not committed yet'), tone: 'muted' }) : '';
    }

    // Open in Git sits with the turn's actions, outside the file listbox (no control inside an option).
    function buildGitAction(turn, view, undoState) {
      if (!view.canOpenInGit) return '';
      const file = turn.files.find((item) => isUncommitted(item, view, isFileUndone(item, undoState)));
      return file ? button({ id: 'changes-open-git', label: jt('changes.history.openInGit', 'Open in Git'), variant: 'ghost', dataset: { 'changes-open-git': file.path } }) : '';
    }

    function buildFileHtml(file, turn, view) {
      const key = `${turn.turnId}::${file.fileKey}`;
      const undoState = view.undoStates && view.undoStates[turn.turnId];
      const note = fileNote(file, undoState);
      const undone = isFileUndone(file, undoState);
      const noteHtml = (note ? noteSpan(note) : '') + gitNoteHtml(file, view, undone);
      const selected = view.selectedKey === key;
      return `<li class="changes-history-file" role="option" data-changes-item="${escape(key)}"`
        + ` data-changes-turn="${escape(turn.turnId)}" data-changes-file-key="${escape(file.fileKey)}"`
        + ` aria-selected="${selected ? 'true' : 'false'}" tabindex="${view.focusKey === key ? '0' : '-1'}"`
        + ` title="${escape(writtenByText(file))}">`
        + `<span class="changes-history-path">${escape(file.path)}</span>${noteHtml}</li>`;
    }

    function noticeText(kind) {
      if (kind === 'unsupported') return jt('changes.history.unsupported', 'Change tracking needs a git folder');
      return jt('changes.history.unavailable', "Couldn't check which files changed");
    }

    function buildEditBarHtml(key, edits, activeIndex) {
      if (edits.length <= 1) return '';
      const label = jtn('changes.history.editsInTurn', edits.length, { count: edits.length }, '{count} edit in this turn:', '{count} edits in this turn:');
      const pills = edits.map((edit, idx) => {
        const step = jt('changes.history.editStep', 'Edit {index}', { index: idx + 1 });
        const title = jt('changes.history.editStepTitle', 'Edit {index} · {writer}', { index: idx + 1, writer: writerLabel(edit.writer) });
        return button({
          plain: true,
          className: 'changes-edit-pill',
          label: step,
          title,
          ariaPressed: idx === activeIndex,
          dataset: { 'changes-edit-step': key, 'changes-edit-index': String(idx) },
        });
      }).join('');
      return `<div class="changes-edit-bar" role="listitem"><span>${escape(label)}</span>${pills}</div>`;
    }

    function buildPanelFileNotes(file, view, undoState) {
      const notes = [];
      const note = fileNote(file, undoState);
      if (note) notes.push(note.text);
      const editCount = Array.isArray(file.edits) ? file.edits.length : 0;
      if (editCount > 1 && notes.length < 2) {
        notes.push(jtn('changes.history.editCount', editCount, { count: editCount }, '{count} edit', '{count} edits'));
      }
      if (notes.length < 2 && isUncommitted(file, view, isFileUndone(file, undoState))) {
        notes.push(jt('changes.history.notCommitted', 'Not committed yet'));
      }
      return notes;
    }

    // Keep the requested toggle focusable immediately. Reserve the remaining headers' height
    // so revealing an older turn doesn't jump as earlier rows arrive.
    function panelRow(file, turn, view) {
      if (!view.pendingRows || view.focusKey === `${turn.turnId}::${file.fileKey}`) return buildPanelFileHtml(file, turn, view);
      view.pendingRows.push(() => buildPanelFileHtml(file, turn, { ...view, pendingRows: null }));
      return '<div class="changes-row-loading" aria-hidden="true"></div>';
    }

    function buildPanelFileHtml(file, turn, view) {
      if (typeof fileDiffView.buildFileDiffMarkup !== 'function') return buildFileHtml(file, turn, view);
      const key = `${turn.turnId}::${file.fileKey}`;
      const undoState = view.undoStates && view.undoStates[turn.turnId];
      const edits = Array.isArray(file.edits) && file.edits.length ? file.edits : [];
      const rawIdx = view.activeEditByKey && typeof view.activeEditByKey.get === 'function' ? view.activeEditByKey.get(key) : undefined;
      const activeIndex = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < edits.length ? rawIdx : Math.max(0, edits.length - 1);
      const activeChange = edits[activeIndex] || (view.getChange ? view.getChange(key) : null);
      const expanded = Boolean(view.expandedKeys && typeof view.expandedKeys.has === 'function' && view.expandedKeys.has(key));
      const languageId = codeHighlight.getLanguageId ? codeHighlight.getLanguageId(file.path) || '' : '';
      let bodyHtml;
      const body = () => {
        const diff = activeChange && renderDiffBody
          ? renderDiffBody(activeChange, { isEarlierEdit: edits.length > 1 && activeIndex < edits.length - 1 })
          : '';
        const diffPart = diff || `<div class="changes-wt-note" role="listitem">${escape(jt('changes.detail.noDiff', 'This change has no line-by-line view.'))}</div>`;
        return buildEditBarHtml(key, edits, activeIndex) + diffPart;
      };
      const hasLineDiff = edits.some((edit) => Array.isArray(edit && edit.hunks) && edit.hunks.length > 0)
        || Boolean(activeChange && Array.isArray(activeChange.hunks) && activeChange.hunks.length > 0);
      const isTruncated = !hasLineDiff && Boolean(
        (activeChange && activeChange.truncated === true)
        || (file.sensitive && !file.additions && !file.deletions)
      );
      if (expanded && !isTruncated) {
        if (view.pendingRows) {
          view.pendingRows.push(body);
          bodyHtml = `<div class="changes-diff-loading changes-wt-note" role="status">${escape(jt('chat.changesDetail.loadingDiff', 'Loading the diff…'))}</div>`;
        } else bodyHtml = body();
      }
      const deleted = Boolean((activeChange && activeChange.status === 'deleted') || file.status === 'deleted');
      const openDataset = view.canOpenInWorkspace && !deleted
        ? { 'changes-open-workspace': (activeChange && activeChange.changeId) || '', 'changes-file-path': file.path }
        : undefined;
      return fileDiffView.buildFileDiffMarkup({
        path: file.path,
        diffId: `tc:${key}`,
        expandable: !isTruncated,
        expanded: !isTruncated && expanded,
        stacked: true,
        status: activeChange ? activeChange.status : undefined,
        hunks: !isTruncated && activeChange ? activeChange.hunks : undefined,
        truncated: isTruncated,
        truncationReason: isTruncated ? (activeChange && activeChange.truncationReason) || '' : undefined,
        toggleTitle: `${file.path} \u00b7 ${writtenByText(file)}`,
        notes: buildPanelFileNotes(file, view, undoState),
        additions: !isTruncated && Number.isFinite(file.additions) ? file.additions : undefined,
        deletions: !isTruncated && Number.isFinite(file.deletions) ? file.deletions : undefined,
        languageId,
        languageDot: codeHighlight.getLanguageDot ? codeHighlight.getLanguageDot(languageId) : undefined,
        bodyHtml,
        openDataset,
        openLabel: jt('chat.changesDetail.openInWorkspace', 'Open {path} in Workspace', { path: String(file.path).slice(0, 240) }),
        escapeHtml: escape,
        actionButton,
      });
    }

    function buildTurnActions(turn, view) {
      const undoState = view.undoStates && view.undoStates[turn.turnId];
      const busy = Boolean(undoState && undoState.busy === true);
      const panel = view.host === 'panel';
      if (undoState && undoState.status === 'undone') {
        const when = formatTime(undoState.undoneAt);
        const stampText = when
          ? jt('changes.history.undoneAt', 'undone {time}', { time: when })
          : jt('changes.history.undone', 'undone');
        const stamp = `<span class="changes-history-time">${escape(stampText)}</span>`;
        const redo = undoState.canRedo
          ? button(panel
            ? { plain: true, className: 'changes-history-undo-btn', label: undoState.checking ? jt('changes.history.checking', 'Checking…') : jt('changes.history.redo', 'Redo'), disabled: busy, dataset: { 'changes-redo': turn.turnId } }
            : { id: 'changes-redo', label: undoState.checking ? jt('changes.history.checking', 'Checking…') : jt('changes.history.redo', 'Redo'), variant: 'ghost', disabled: busy, dataset: { 'changes-redo': turn.turnId } })
          : '';
        return stamp + (panel ? '' : '<span class="changes-history-spacer"></span>') + redo;
      }
      if (panel) {
        const fullUndoLabel = jt('changes.history.undoJenny', "Undo Jenny's change…");
        if (turn.canUndo === false) {
          const reason = jt('changes.history.cannotUndo', 'No undo record for this turn.');
          return greyed(button({
            plain: true,
            className: 'changes-history-undo-btn',
            label: jt('changes.history.undoShort', 'Undo…'),
            ariaLabel: `${fullUndoLabel} ${reason}`,
            title: reason,
            disabled: true,
          }));
        }
        return button({
          plain: true,
          className: 'changes-history-undo-btn',
          label: undoState && undoState.checking ? jt('changes.history.checking', 'Checking…') : jt('changes.history.undoShort', 'Undo…'),
          ariaLabel: fullUndoLabel,
          title: fullUndoLabel,
          disabled: busy,
          dataset: { 'changes-undo': turn.turnId },
        });
      }
      const undo = turn.canUndo === false
        ? ''
        : button({
          id: 'changes-undo',
          // Probing is not failing: the preflight reads "Checking…", never a result.
          label: undoState && undoState.checking ? jt('changes.history.checking', 'Checking…') : jt('changes.history.undoJenny', "Undo Jenny's change…"),
          variant: 'ghost',
          disabled: busy,
          dataset: { 'changes-undo': turn.turnId },
        });
      return '<span class="changes-history-spacer"></span>' + buildGitAction(turn, view, undoState) + undo;
    }

    function buildTurnHtml(turn, view) {
      const undoState = view.undoStates && view.undoStates[turn.turnId];
      const title = turn.title || jt('changes.history.untitled', 'Jenny’s turn');
      const time = turn.timeMs ? formatTime(turn.timeMs) : '';
      const notices = (turn.notices || []).map((kind) => (
        `<li class="changes-history-notice">${escape(noticeText(kind))}</li>`
      )).join('');
      const omitted = turn.omittedCount > 0
        ? `<li class="changes-history-notice">${escape(jtn('changes.history.moreFiles', turn.omittedCount, { count: turn.omittedCount }, '{count} more file', '{count} more files'))}</li>`
        : '';
      const titleId = `changes-turn-${escape(turn.turnId)}`;
      const undone = Boolean(undoState && undoState.status === 'undone');
      const panel = view.host === 'panel';
      const filesMarkup = panel
        ? `<div class="file-diff-list" role="group" aria-labelledby="${titleId}">${turn.files.map((file) => panelRow(file, turn, view)).join('')}</div>`
        : `<ul class="changes-history-files" role="listbox" aria-labelledby="${titleId}">${turn.files.map((file) => buildFileHtml(file, turn, view)).join('')}</ul>`;
      return `<section class="changes-history-turn${undone ? ' changes-history-turn--undone' : ''}" data-changes-turn-block="${escape(turn.turnId)}" aria-labelledby="${titleId}">`
        + '<div class="changes-history-turn-head">'
        + `<span class="changes-history-title" id="${titleId}" title="${escape(title)}">${escape(title)}</span>`
        + (time && !undone ? `<span class="changes-history-time">${escape(time)}</span>` : '')
        + buildTurnActions(turn, view)
        + '</div>'
        // Row 122: renderer-change-pictures.js fills this with the turn's before
        // and after pictures; an undone turn has none.
        + (undone ? '' : `<div class="cp-slot" data-cp-turn="${escape(turn.turnId)}"></div>`)
        + filesMarkup
        + (notices || omitted ? `<ul class="changes-history-notices">${notices}${omitted}</ul>` : '')
        + '</section>';
    }

    function buildFilterHtml(view) {
      if (view.host !== 'panel' || view.filterOpen !== true || typeof textField !== 'function') return '';
      return textField({
        id: 'changes-tc-filter',
        className: 'changes-wt-filter',
        value: view.filter || '',
        ariaLabel: jt('chat.changesDetail.filterFiles', 'Filter files'),
        placeholder: jt('chat.changesDetail.filterPlaceholder', 'Filter files'),
        maxLength: 200,
        spellcheck: false,
        dataset: { 'changes-tc-filter-input': '' },
      });
    }

    function buildPanelGitFooterHtml(view) {
      if (view.host !== 'panel' || !view.canOpenInGit) return '';
      return '<footer class="changes-wt-foot">'
        + button({ plain: true, className: 'changes-wt-link', label: jt('chat.changesDetail.openInGit', 'Open in Git'), dataset: { 'changes-open-git': '' } })
        + `<span class="changes-wt-foot-note">${escape(jt('chat.changesDetail.footerNote', 'Read-only here. Staging, commit and discard stay in Workspace › Git.'))}</span>`
        + '</footer>';
    }

    function buildHistoryContentHtml(view) {
      const allTurns = view.history && Array.isArray(view.history.turns) ? view.history.turns : [];
      const turns = Array.isArray(view.visibleTurns) ? view.visibleTurns : allTurns;
      let body;
      if (turns.length) {
        body = `<div class="changes-history" data-changes-list="history">${turns.map((turn) => buildTurnHtml(turn, view)).join('')}</div>`;
      } else if (allTurns.length && view.filter) {
        body = typeof emptyNote === 'function'
          ? emptyNote({ text: jt('chat.changesDetail.noMatches', 'No files match.'), role: 'status' })
          : `<p class="changes-view-empty" role="status">${escape(jt('chat.changesDetail.noMatches', 'No files match.'))}</p>`;
      } else {
        body = `<p class="changes-view-empty">${escape(jt('changes.history.empty', 'Jenny hasn’t changed any files in this chat yet.'))}</p>`;
      }
      return body + buildPanelGitFooterHtml(view);
    }

    function buildHistoryHtml(view) {
      const head = '<header class="changes-view-head">'
        + `<h2 class="changes-view-title">${escape(jt('changes.history.title', 'History'))}</h2>`
        + `<p class="changes-view-subtitle">${escape(jt('changes.history.subtitle', 'Changes already made to your files.'))}</p>`
        + '</header>';
      if (view.host === 'panel') {
        return head
          + `<div class="changes-wt-filter-slot" data-changes-tc-region="filter">${buildFilterHtml(view)}</div>`
          + `<div data-changes-tc-region="content">${buildHistoryContentHtml(view)}</div>`;
      }
      return head + buildHistoryContentHtml(view);
    }

    /* ── Side panel detail page: picker, caption, unified diff ── */

    // Previous / Next change on the ledger detail page; disabled at the ends.
    function buildStepButton(detail, direction) {
      const label = direction < 0 ? jt('changes.detail.previousFile', 'Previous file') : jt('changes.detail.nextFile', 'Next file');
      return button({
        plain: true,
        className: 'changes-view-link changes-detail-step',
        label: direction < 0 ? '‹' : '›',
        ariaLabel: label,
        title: label,
        disabled: direction < 0 ? detail.index <= 1 : detail.index >= detail.total,
        dataset: { 'changes-step': String(direction) },
      });
    }

    function buildDetailHtml(view) {
      const detail = view.detail || {};
      const picker = '<div class="changes-detail-picker">'
        + button({ plain: true, className: 'changes-view-link', label: jt('changes.detail.allChanges', '‹ All changes'), dataset: { 'changes-back': 'true' } })
        + (detail.total > 1
          ? buildStepButton(detail, -1)
            + `<span class="changes-detail-position">${escape(jt('changes.detail.position', 'Change {index} of {total}', { index: detail.index, total: detail.total }))}</span>`
            + buildStepButton(detail, 1)
          : '')
        + '<span class="changes-history-spacer"></span>'
        + (detail.canOpenInWorkspace && !(detail.change && detail.change.status === 'deleted')
          ? button({ plain: true, className: 'changes-view-link', label: jt('changes.detail.openInWorkspace', 'Open in Workspace'), dataset: { 'changes-open-workspace': detail.changeId || '' } })
          : '')
        + '</div>';
      const caption = `<div class="changes-detail-caption">${escape(detail.path || '')}</div>`;
      const diff = renderDiffBody ? renderDiffBody(detail.change) : '';
      const newFileClass = diff && detail.change && typeof fileDiffView.isNewFileBody === 'function' && fileDiffView.isNewFileBody(detail.change)
        ? ' file-diff-body--new-file'
        : '';
      const body = diff
        ? `<div class="changes-detail-diff file-diff-body${newFileClass}" role="list">${diff}</div>`
        : `<p class="changes-view-empty">${escape(detail.emptyText || jt('changes.detail.noDiff', 'This change has no line-by-line view.'))}</p>`;
      return picker + caption + body;
    }

    /* ── Suggested changes (row 35): header, progress, status-dot rows ── */

    function buildSuggestedHtml(view) {
      const suggested = view.suggested;
      const header = suggested.header;
      const progress = typeof progressBar === 'function'
        ? progressBar({ value: header.done, max: Math.max(1, header.total), label: header.progressText, displayText: header.progressText, warningThreshold: 2, dangerThreshold: 2, className: 'changes-suggested-progress' })
        : `<p class="changes-suggested-progress-text">${escape(header.progressText)}</p>`;
      const overflow = button({
        plain: true,
        className: 'changes-view-overflow',
        label: '⋯',
        ariaLabel: jt('changes.menu.more', 'More options'),
        title: jt('changes.menu.more', 'More options'),
        dataset: { 'changes-overflow': 'true' },
      });
      const head = '<header class="changes-view-head">'
        + `<div class="changes-view-title-row"><h2 class="changes-view-title">${escape(header.title)}</h2>${overflow}</div>`
        + `<p class="changes-view-subtitle">${escape(header.subtitle)}</p>`
        + progress
        + '</header>';
      const rowHtml = (row) => buildRowHtml({
        ...row,
        id: `s:${row.id}`,
        explainId: row.id,
        focusable: view.focusKey === `s:${row.id}`,
      });
      // Changes that apply together sit in one soft tray captioned "Grouped".
      let rows = '';
      for (let index = 0; index < suggested.rows.length;) {
        const group = suggested.rows[index].group;
        let end = index + 1;
        while (group && end < suggested.rows.length && suggested.rows[end].group === group) end += 1;
        const slice = suggested.rows.slice(index, end);
        rows += group && slice.length > 1
          ? `<li class="changes-group-tray" role="presentation" data-changes-group="${escape(group)}">`
            + `<span class="changes-group-caption" aria-hidden="true">${escape(jt('changes.suggested.grouped', 'Grouped'))}</span>`
            + `<ul class="changes-rows changes-group-rows" role="group" aria-label="${escape(jt('changes.suggested.grouped', 'Grouped'))}">${slice.map(rowHtml).join('')}</ul></li>`
          : slice.map(rowHtml).join('');
        index = end;
      }
      return head + `<ul class="changes-rows changes-suggested-list" role="listbox" data-changes-list="suggested" aria-label="${escape(header.title)}">${rows}</ul>`;
    }

    // Side panel: one suggestion with the decision bar above its unified diff.
    function buildSuggestionDetailHtml(view) {
      const detail = view.detail || {};
      const picker = '<div class="changes-detail-picker">'
        + button({ plain: true, className: 'changes-view-link', label: jt('changes.detail.allChanges', '‹ All changes'), dataset: { 'changes-back': 'true' } })
        + (detail.total > 1
          ? `<span class="changes-detail-position">${escape(jt('changes.detail.position', 'Change {index} of {total}', { index: detail.index, total: detail.total }))}</span>`
          : '')
        + '</div>';
      const diff = renderDiffBody && detail.change ? renderDiffBody(detail.change, { isProposal: true }) : '';
      const newFileClass = diff && detail.change && typeof fileDiffView.isNewFileBody === 'function' && fileDiffView.isNewFileBody(detail.change)
        ? ' file-diff-body--new-file'
        : '';
      const body = diff
        ? `<div class="changes-detail-diff file-diff-body${newFileClass}" role="list">${diff}</div>`
        : `<p class="changes-view-empty">${escape(jt('changes.detail.noDiff', 'This change has no line-by-line view.'))}</p>`;
      return picker + '<div class="changes-suggestion-bar-host" data-changes-bar-host="true"></div>' + body;
    }

    function buildFinishHtml(finish) {
      const totals = jt('changes.finish.totals', '{applied} applied · {rejected} rejected · {later} later', finish);
      const files = finish.applied > 0
        ? `<p class="changes-finish-files">${escape(jtn('changes.finish.files', finish.files, { count: finish.files }, 'Applied to {count} file. Nothing has been tested yet.', 'Applied to {count} files. Nothing has been tested yet.'))}</p>`
        : '';
      return '<div class="changes-finish" role="status">'
        + `<h2 class="changes-view-title">${escape(jt('changes.finish.title', 'Review finished'))}</h2>`
        + `<p class="changes-finish-totals">${escape(totals)}</p>`
        + files
        + button({ label: jt('changes.finish.backToChat', 'Back to chat'), variant: 'primary', dataset: { 'changes-back-to-chat': 'true' } })
        + '</div>';
    }

    const VIEW_MODES = new Set(['history', 'detail', 'suggested', 'suggestion', 'finish']);

    function buildContentHtml(view, mode) {
      if (mode === 'detail') return buildDetailHtml(view);
      if (mode === 'suggested' && view.suggested) return buildSuggestedHtml(view);
      if (mode === 'suggestion') return buildSuggestionDetailHtml(view);
      if (mode === 'finish' && view.finish) return buildFinishHtml(view.finish);
      return buildHistoryHtml(view);
    }

    function buildViewHtml(view = {}) {
      const host = view.host === 'panel' ? 'panel' : 'dock';
      let mode = VIEW_MODES.has(view.mode) ? view.mode : 'history';
      if ((mode === 'detail' || mode === 'suggestion') && host !== 'panel') mode = 'history';
      const content = buildContentHtml(view, mode);
      return `<section class="changes-view" data-changes-view="${host}" data-changes-mode="${mode}" aria-label="${escape(jt('changes.view.label', 'Changes'))}">`
        + `<div class="changes-view-scroll">${content}</div>`
        + buildFooterHtml(view.footer)
        + '</section>';
    }

    return {
      buildActivityRowHtml,
      buildFinishHtml,
      buildFooterHtml,
      buildHistoryContentHtml,
      buildRowHtml,
      buildSuggestedHtml,
      buildViewHtml,
      footerKind,
      formatElapsed,
    };
  }

  return { createChangesViewRender, explainText, writtenByText };
});
