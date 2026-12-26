/* renderer/chat/renderer-session-rail-render.js - the session rail's markup (UMD).

   Row 59 checkpoint 2. Pure string builders over the view model from
   renderer-session-rail-model.js; no DOM access, no state. Every control is an inventory action
   button (check_no_raw_html_primitives) and every dynamic string goes through escapeHtml, so a
   project name, branch, path, output name or task label can never become markup.

   Row 204 (the Session hub): the Run mode segmented control (or the Full auto pill) and Environment's links are built
   here from the model's row kinds. A disabled control carries its reason in its title. Row 206 wave 4: Context's head
   is the percent of the window with a small bar (amber or red); its open body is the Context table
   (renderer-context-table.js, lazy, built only while the section is open) or, without it, the amount, the bar and
   Summarize.
   Row 206 wave 3: the flat column. Environment's project row (name, host word, gear), folder row (name, then the path
   muted) and its Instructions and Memory links; Outputs rows; the Changes row (counts and a Review split button, no
   fold); Background tasks rows led by a type icon, with a clock only where the row has a start time and an icon Stop
   only where a stop exists. Every focusable control carries its own data-row-key, so a repaint finds it again.

   The controller patches pieces in place rather than repainting the column, so a focused header
   keeps its focus and a disclosure keeps the element whose height transitions:
     sectionHtml(section, idPrefix)  the whole section (first paint, structure change)
     valueHtml(section)              the header's value cell
     bodyHtml(section)               the rows of the disclosure body (the Changes row for the flat section) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/segmented-control'), require('./renderer-context-preview'));
    return;
  }
  root.rendererSessionRailRender = factory(root.stringUtils, root.inventoryActionButton, root.inventorySegmentedControl, root.rendererContextPreview);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButtonRef, segmentedRef, contextPreview) {
  'use strict';

  const escapeHtml = stringUtils.escapeHtml;
  const button = (options) => (actionButtonRef || globalThis.inventoryActionButton)(options);
  // A page without the segmented primitive still reads (the current mode as a pill), it never throws.
  const segmented = (options) => { const make = segmentedRef || globalThis.inventorySegmentedControl; return typeof make === 'function' ? make(options) : ''; };

  const SVG_OPEN = '<svg class="session-rail-icon-glyph" viewBox="0 0 16 16" aria-hidden="true" focusable="false">';
  const glyph = (paths) => `${SVG_OPEN}${paths}</svg>`;
  const ICONS = Object.freeze({
    project: glyph('<rect x="2" y="3" width="12" height="8" rx="1.5"></rect><path d="M6 13.5h4M8 11v2.5"></path>'),
    folder: glyph('<path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"></path>'),
    branch: glyph('<circle cx="5" cy="3.75" r="1.5"></circle><circle cx="5" cy="12.25" r="1.5"></circle><circle cx="11" cy="6" r="1.5"></circle><path d="M5 5.25v5.5M11 7.5c0 2.5-6 1.5-6 3.5"></path>'),
    doc: glyph('<path d="M4 2.5h5l3 3v8H4z"></path><path d="M9 2.5v3h3M6 9h4M6 11.5h4"></path>'),
    memory: glyph('<path d="M5.5 11a4.5 4.5 0 1 1 5 0v1.5h-5z"></path><path d="M6.5 14.5h3"></path>'),
    code: glyph('<path d="m5.5 5-3 3 3 3M10.5 5l3 3-3 3"></path>'),
    image: glyph('<rect x="2.5" y="3" width="11" height="10" rx="1.5"></rect><circle cx="6" cy="6.5" r="1"></circle><path d="m3 12 3.5-3.5 2.5 2.5 1.5-1.5 2.5 2.5"></path>'),
    gear: glyph('<circle cx="8" cy="8" r="2"></circle><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05"></path>'),
    stop: glyph('<rect x="4.5" y="4.5" width="7" height="7" rx="1"></rect>'),
    diff: glyph('<path d="M8 2.5v5M5.5 5h5M5.5 11.5h5"></path>'),
    // Background tasks: one glyph per kind of run, and the chat's browser page.
    server: glyph('<rect x="2.5" y="2.5" width="11" height="4.5" rx="1"></rect><rect x="2.5" y="9" width="11" height="4.5" rx="1"></rect><path d="M5 4.75h.01M5 11.25h.01"></path>'),
    command: glyph('<path d="m3 4.5 3 3.5-3 3.5M8 11.5h5"></path>'),
    helper: glyph('<circle cx="8" cy="5.5" r="2.5"></circle><path d="M3.5 13.5c.6-2.3 2.4-3.5 4.5-3.5s3.9 1.2 4.5 3.5"></path>'),
    linked: glyph('<path d="M2.5 4a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5V11h-.5a1 1 0 0 1-1-1z"></path>'),
    test: glyph('<path d="M6 2.5h4M6.5 2.5v4L3 12.5a.8.8 0 0 0 .7 1.2h8.6a.8.8 0 0 0 .7-1.2L9.5 6.5v-4"></path>'),
    live: glyph('<path d="M5 3.5v9l7-4.5z"></path>'),
    browser: glyph('<circle cx="8" cy="8" r="5.5"></circle><path d="M2.5 8h11M8 2.5c1.6 1.6 2.3 3.5 2.3 5.5S9.6 11.9 8 13.5C6.4 11.9 5.7 10 5.7 8S6.4 4.1 8 2.5"></path>'),
  });
  const CHEVRON = '<span class="session-rail-chevron inv-disclosure-chevron" aria-hidden="true"></span>';
  const CHEVRON_END = '<svg class="session-rail-chevron session-rail-chevron--end" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m4 6 4 4 4-4"></path></svg>';

  /* ── Jenny's checklist (spec 2026-12-14) ──
     Four 16px state glyphs (todo: hollow circle; now: circle with a filled core that breathes while the chat
     streams; paused: circle with quiet pause bars; done: checked circle) and the 12px header completion check.
     The glyph class carries the state so the stylesheet can key colours and the breathe animation on it. */
  const CHECKLIST_GLYPH = Object.freeze({
    todo: glyph('<circle cx="8" cy="8" r="5"></circle>').replace('class="session-rail-icon-glyph"', 'class="session-rail-icon-glyph checklist-glyph--todo"'),
    now: glyph('<circle cx="8" cy="8" r="5"></circle><circle class="checklist-glyph-core" cx="8" cy="8" r="2"></circle>').replace('class="session-rail-icon-glyph"', 'class="session-rail-icon-glyph checklist-glyph--now"'),
    paused: glyph('<circle cx="8" cy="8" r="5"></circle><path d="M6.7 6.2v3.6M9.3 6.2v3.6"></path>').replace('class="session-rail-icon-glyph"', 'class="session-rail-icon-glyph checklist-glyph--paused"'),
    done: glyph('<circle cx="8" cy="8" r="5.25"></circle><path d="M5.75 8.15 7.3 9.7 10.4 6.5"></path>').replace('class="session-rail-icon-glyph"', 'class="session-rail-icon-glyph checklist-glyph--done"'),
  });
  const CHECKLIST_HEAD_CHECK = '<svg class="checklist-head-check" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 8.5 6.8 11.3 12 5.5"></path></svg>';
  const CARET = '<span class="session-hub-caret inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>';
  const SEP = ' · ';

  const DOT_CLASS = Object.freeze({ active: 'status-dot--active', pending: 'status-dot--pending', error: 'status-dot--error', warn: 'status-dot--warn' });

  function dotHtml(dot) {
    if (!dot || !DOT_CLASS[dot.tone]) return '';
    return `<span class="status-dot ${DOT_CLASS[dot.tone]}${dot.pulse ? ' session-rail-dot-pulse' : ''}" aria-hidden="true"></span>`;
  }

  const countsHtml = (add, del) => `<span class="session-rail-count session-rail-count--add">${escapeHtml(add)}</span> <span class="session-rail-count session-rail-count--del">${escapeHtml(del)}</span>`;

  function valueHtml(section) {
    const dot = dotHtml(section.dot);
    if (section.checklistMeter) { // Jenny's checklist: the compact fraction, a mini bar (green and a check when all done)
      const meter = section.checklistMeter;
      const tone = meter.allDone ? ' data-tone="done"' : '';
      const countCls = `session-rail-value-text session-context-pct session-checklist-count${meter.allDone ? ' session-checklist-count--done' : ''}`;
      // The visible fraction is aria-hidden: the sr-only sentence below is the one assistive tech reads, so the
      // header is never announced twice back-to-back (spec 2026-12-14 review).
      return `${meter.allDone ? CHECKLIST_HEAD_CHECK : ''}<span class="${countCls}" aria-hidden="true">${escapeHtml(section.valueText)}</span>`
        + `<span class="session-context-mini session-checklist-mini"${tone} aria-hidden="true"><span style="inline-size:${Number(meter.pct).toFixed(2)}%"></span></span>`
        + `<span class="sr-only">${escapeHtml(section.valueAria || '')}</span>`;
    }
    if (section.meter) { // Context: the percent and a small bar, toned together (the numbers are the text)
      const tone = section.meter.tone ? ` data-tone="${escapeHtml(section.meter.tone)}"` : '';
      return `<span class="session-rail-value-text session-context-pct"${tone}>${escapeHtml(section.valueText)}</span>`
        + `<span class="session-context-mini"${tone} aria-hidden="true"><span style="inline-size:${Number(section.meter.pct).toFixed(2)}%"></span></span>`;
    }
    if (Array.isArray(section.parts) && section.parts.length && !section.stale) {
      const parts = section.parts.map((part) => `<span class="session-rail-count session-rail-count--${part.tone === 'add' ? 'add' : 'del'}">${escapeHtml(part.text)}</span>`).join(' ');
      return `${dot}${parts}`;
    }
    const textCls = `session-rail-value-text${section.valueMissing ? ' session-hub-branch--missing' : ''}`;
    const tag = section.valueTag ? `<span class="session-hub-branch-tag">${escapeHtml(section.valueTag)}</span>` : '';
    return `${dot}<span class="${textCls}">${escapeHtml(section.valueText)}</span>${tag}`;
  }

  function leadHtml(row) {
    if (row.dot) return `<span class="session-rail-icon">${dotHtml(row.dot)}</span>`;
    return `<span class="session-rail-icon" aria-hidden="true">${ICONS[row.icon] || ''}</span>`;
  }

  const metaHtml = (row) => (row.meta ? `<span class="session-rail-meta">${escapeHtml(row.meta)}</span>` : '<span class="session-rail-meta" aria-hidden="true"></span>');

  function rowInner(row) {
    const trail = row.chevron ? CHEVRON_END : metaHtml(row);
    return `${leadHtml(row)}<span class="session-rail-ellip${row.pathLike ? ' session-rail-ellip--path' : ''}">${escapeHtml(row.text)}</span>${trail}`;
  }

  /* ── Background tasks ──
     A command (its clock or test %, "N waiting · " when other chats wait on it), a server (address, "Up · clock"), any
     other run (its state word for a Live program, a clock where it has a start time) and the browser page (Close).
     A row carries its run id (data-rail-run) so the rail can open that run in the Runs tab; the jobs helper writes the
     ticking text. A job Stop that does not apply is disabled with the reason in its title; a run with no stop has none. */
  function stopButton(row, dataset) {
    const word = row.serverKind === 'browser'; // the browser page keeps its Close word; every other Stop is an icon
    return button({
      plain: true, className: `session-rail-job-stop${word ? '' : ' session-rail-icon-button'}`, label: word ? row.stopLabel : '', ariaLabel: row.stopAria,
      title: row.stopTitle || row.stopAria || row.stopLabel, disabled: row.stopping === true || row.canStop === false,
      dataset: { ...dataset, 'row-key': `${row.key}:stop` }, ...(word ? {} : { trustedHtml: ICONS.stop }),
    });
  }

  function rowDataset(row) {
    const dataset = { 'row-key': row.key, 'rail-surface': row.surface, 'rail-resource': row.resourceRef };
    if (row.runId) dataset['rail-run'] = row.runId;
    if (row.sessionRef) dataset['rail-session'] = row.sessionRef;
    return dataset;
  }

  const clockHtml = (row) => (Number(row.startedAtMs) > 0 ? `<span data-rail-started-at="${Number(row.startedAtMs)}"></span>` : '');

  function taskMeta(row, percent) {
    if (row.kind === 'job') { // Row 100 P2: "N waiting · " when other chats wait on this job (the jobs helper fills it)
      const waiting = `<span data-rail-job-waiting="${escapeHtml(row.jobId)}"></span>`;
      return percent == null ? `${waiting}${clockHtml(row)}` : `${waiting}${Math.floor(percent)}%`;
    }
    if (row.serverKind === 'browser') return escapeHtml(row.meta);
    const word = escapeHtml(row.metaPrefix || row.meta || '');
    const clock = clockHtml(row);
    return word && clock ? `${word}${SEP}${clock}` : `${word}${clock}`;
  }

  function stopHtml(row) {
    if (row.kind === 'job') return stopButton(row, { 'rail-job-stop': row.jobId });
    if (row.kind === 'server') return stopButton(row, { 'rail-server-stop': row.serverKind === 'browser' ? 'browser' : `job:${row.jobId}` });
    return row.runStop ? stopButton(row, { 'rail-run-stop': row.runId }) : '';
  }

  function taskHtml(row) {
    // The markup stays the same between ticks, so a repaint keeps the text the jobs helper wrote.
    // A test run that reports progress (row 96) shows its % instead, and a 2 px bar with a tick per failure below.
    const percent = row.kind === 'job' && Number.isFinite(row.progressPercent) ? Math.min(100, Math.max(0, row.progressPercent)) : null;
    const ticks = (Array.isArray(row.progressMarks) ? row.progressMarks : []).map((at) => `<span class="session-rail-job-tick" style="inset-inline-start:${(Math.min(1, Math.max(0, Number(at) || 0)) * 100).toFixed(2)}%"></span>`).join('');
    const bar = percent == null ? ''
      : `<div class="inv-progress session-rail-job-progress" aria-hidden="true"><div class="inv-progress-track"><div class="inv-progress-fill" style="--progress:${percent.toFixed(2)}%"></div>${ticks}</div></div>`;
    return `<div class="session-rail-job" data-job-state="running"${bar ? ' data-job-progress=""' : ''}>`
      + button({
        plain: true, className: 'session-rail-fact session-rail-row', title: row.title, dataset: rowDataset(row),
        trustedHtml: `${leadHtml(row)}<span class="session-rail-ellip${row.addr ? ' session-rail-ellip--addr' : ''}">${escapeHtml(row.text)}</span><span class="session-rail-meta">${taskMeta(row, percent)}</span>`,
      })
      + `${stopHtml(row)}${bar}</div>`;
  }

  /* ── Environment and the hub's own controls (rows 204, 206) ── */
  const reasonAttr = (row) => (row.reason ? ` title="${escapeHtml(row.reason)}"` : '');
  const hubRow = (row, inner) => `<div class="session-hub-row"${reasonAttr(row)}>${inner}</div>`; // the focusable control inside carries the row key
  const labelHtml = (row) => `<span class="session-hub-label">${escapeHtml(row.label)}</span>`;

  /* The project's name opens the move menu; the host word follows it, muted; the gear opens Settings › Projects. */
  function projectHtml(row) {
    const host = row.host ? `<span class="session-rail-muted session-hub-host" title="${escapeHtml(row.hostTitle || '')}">${escapeHtml(`${SEP}${row.host}`)}</span>` : '';
    return `<div class="session-hub-row session-hub-row--project"${reasonAttr(row)}>${leadHtml(row)}<span class="session-hub-name">`
      + button({
        plain: true, className: 'session-hub-project', title: row.title, disabled: row.disabled, ariaHaspopup: 'menu', ariaLabel: row.ariaLabel,
        dataset: { 'row-key': row.key, 'rail-project': 'move' }, trustedHtml: `<span class="session-rail-ellip">${escapeHtml(row.text)}</span>`,
      })
      + `${host}</span>`
      + button({
        plain: true, className: 'session-rail-icon-button session-hub-gear', ariaLabel: row.gearLabel, title: row.gearOff || row.gearLabel, disabled: Boolean(row.gearOff),
        dataset: { 'row-key': `${row.key}:gear`, 'rail-open-settings': 'runtime' }, trustedHtml: ICONS.gear,
      })
      + '</div>';
  }

  /* The folder: its name, then its full path muted; a click copies the path. A missing worktree folder is muted text. */
  function folderHtml(row) {
    const inner = `${leadHtml(row)}<span class="session-rail-folder"><span class="session-rail-folder-name">${escapeHtml(row.name)}</span>`
      + `<span class="session-rail-muted session-rail-ellip session-rail-ellip--path">${escapeHtml(`${SEP}${row.text}`)}</span></span><span class="session-rail-meta" aria-hidden="true"></span>`;
    if (row.missing) {
      return `<div class="session-rail-fact session-rail-row--off" data-row-key="${escapeHtml(row.key)}"${row.title ? ` title="${escapeHtml(row.title)}"` : ''}>${inner}</div>`;
    }
    return button({
      plain: true, className: 'session-rail-fact session-rail-row', title: row.title, dataset: { 'row-key': row.key, 'rail-copy-path': row.copyPath },
      trustedHtml: inner,
    });
  }

  /* Row 237 Slice 3 (D1 A, D2 B): clickable branch/worktree switcher. Caret sits directly after the branch label;
     "worktree" (or "Switch" when missing) aligns to the right edge inside the same button so the whole row is clickable. */
  function branchHtml(row) {
    const tag = row.tag ? `<span class="session-hub-branch-tag">${escapeHtml(row.tag)}</span>` : '';
    const note = row.showNote && row.reason ? `<p class="session-hub-branch-note">${escapeHtml(row.reason)}</p>` : '';
    return `<div class="session-hub-row session-hub-row--branch"${reasonAttr(row)}>${leadHtml(row)}`
      + button({
        plain: true, className: `session-hub-branch${row.missing ? ' session-hub-branch--missing' : ''}`,
        title: row.title || '', disabled: row.disabled === true, ariaHaspopup: 'menu', ariaExpanded: false, ariaLabel: row.ariaLabel || row.text,
        dataset: { 'row-key': row.key, 'rail-worktree': 'switch' },
        trustedHtml: `<span class="session-rail-ellip">${escapeHtml(row.text)}</span>${CARET}${tag}`,
      })
      + `</div>${note}`;
  }

  function runModeHtml(row) {
    const control = row.fullAuto
      ? `<span class="session-hub-pill">${escapeHtml(row.pillText)}</span>${button({ plain: true, className: 'session-hub-link', label: row.turnOffLabel, disabled: row.disabled, dataset: { 'row-key': row.key, 'rail-fullauto-off': 'true' } })}`
      : segmented({ id: 'session-hub-runmode', ariaLabel: row.label, value: row.value, disabled: row.disabled, className: 'session-hub-segmented',
        options: row.options.map((option) => ({ ...option, disabled: row.disabled })), dataset: { 'rail-runmode': 'true' } })
        || `<span class="session-hub-pill">${escapeHtml((row.options.find((option) => option.value === row.value) || {}).label || '')}</span>`;
    return hubRow(row, labelHtml(row) + `<span class="session-hub-control">${control}</span>`);
  }

  /* Context, open: the Context table when its lazy module is loaded; without it the amount, the bar and Summarize.
     Nothing is built while the section is folded. */
  function contextHtml(row, open) {
    if (!open) return '';
    const table = contextPreview.contextTable();
    if (table) return table.sessionBodyHtml(row);
    const s = row.summarize || {};
    const amount = [row.usedText, row.amountText].filter(Boolean).join(SEP);
    return contextPreview.barHtml(row.projection)
      + `<div class="session-hub-row session-hub-row--used"><span class="session-rail-meta session-hub-used" title="${escapeHtml(amount)}">${escapeHtml(amount)}</span>`
      + button({ plain: true, className: 'session-hub-action', label: s.label, title: s.reason || '', disabled: s.disabled === true, dataset: { 'row-key': 'summarize', 'rail-summarize': 'true' } }) + '</div>';
  }

  /* An Environment link, a link only where it has somewhere to go (a Settings section). */
  function linkHtml(row) {
    const inner = `<span class="session-rail-icon" aria-hidden="true">${ICONS[row.icon] || ''}</span><span class="session-rail-ellip">${escapeHtml(row.text)}</span>${metaHtml(row)}`;
    if (!row.openSettings && !row.openDialog) return `<div class="session-rail-fact" data-row-key="${escapeHtml(row.key)}"${row.title ? ` title="${escapeHtml(row.title)}"` : ''}>${inner}</div>`;
    const dataset = { 'row-key': row.key, ...(row.openSettings ? { 'rail-open-settings': row.openSettings } : {}), ...(row.openDialog ? { 'rail-open-dialog': row.openDialog } : {}) };
    return button({ plain: true, className: 'session-rail-fact session-rail-row', title: row.title || '', dataset, trustedHtml: inner });
  }

  /* Changes: one row, the counts the working tree reports and a Review split button. The row and Review open Changes
     (data-rail-surface="changes"); the caret opens the menu the controller builds. */
  function changesHtml(row) {
    const stale = row.staleWord ? `<span class="session-rail-meta">${escapeHtml(row.staleWord)}</span>` : '';
    return '<div class="session-rail-changes">'
      + button({
        plain: true, className: 'session-rail-changes-main', dataset: { 'row-key': 'changes:main', 'rail-surface': row.surface, 'rail-resource': '' },
        // The title and the counts share one baseline-aligned group (the counts are a size smaller, so
        // centering their boxes left the numbers a pixel off the title's line); the icon stays centered.
        trustedHtml: `<span class="session-rail-icon" aria-hidden="true">${ICONS.diff}</span><span class="session-rail-changes-labels"><span class="session-rail-section-title">${escapeHtml(row.title)}</span>${countsHtml(row.additions, row.deletions)}${stale}</span>`,
      })
      + '<span class="session-rail-split">'
      + button({ plain: true, className: 'session-rail-split-main', label: row.reviewLabel, dataset: { 'row-key': 'changes:review', 'rail-surface': row.surface, 'rail-resource': '' } })
      + button({ plain: true, className: 'session-rail-split-caret', ariaLabel: row.menuLabel, title: row.menuLabel, ariaHaspopup: 'menu', ariaExpanded: false,
        dataset: { 'row-key': 'changes:menu', 'rail-changes-menu': 'true' }, trustedHtml: CARET })
      + '</span></div>';
  }

  function rowHtml(row, section) {
    if (row.kind === 'note') {
      return `<p class="session-rail-note" data-row-key="${escapeHtml(row.key)}">${escapeHtml(row.text)}</p>`;
    }
    if (row.kind === 'job' || row.kind === 'server' || row.kind === 'task') return taskHtml(row);
    if (row.kind === 'project') return projectHtml(row);
    if (row.kind === 'folder') return folderHtml(row);
    if (row.kind === 'branch') return branchHtml(row);
    if (row.kind === 'runmode') return runModeHtml(row);
    if (row.kind === 'context') return contextHtml(row, section?.open === true);
    if (row.kind === 'changes') return changesHtml(row);
    if (row.kind === 'link') return linkHtml(row);
    if (row.kind === 'fact') {
      return `<div class="session-rail-fact" data-row-key="${escapeHtml(row.key)}"${row.title ? ` title="${escapeHtml(row.title)}"` : ''}>${rowInner(row)}</div>`;
    }
    const label = row.meta ? `${row.text}, ${row.meta}` : row.text;
    const dataset = { 'row-key': row.key, 'rail-surface': row.surface };
    if (row.resourceRef) dataset['rail-resource'] = row.resourceRef;
    if (row.runId) dataset['rail-run'] = row.runId;
    if (row.allRuns) dataset['rail-runs'] = 'true';
    if (row.sessionRef) dataset['rail-session'] = row.sessionRef;
    return button({
      plain: true, className: `session-rail-fact session-rail-row${row.disabled ? ' session-rail-row--off' : ''}`, ariaLabel: label, title: row.title || '',
      disabled: row.disabled === true, dataset, trustedHtml: rowInner(row),
    });
  }

  /* Jenny's checklist body: one <ul> of <li> steps. The list carries data-checklist-streaming so the stylesheet's
     breathe animation keys on it and the rail's in-place body patch toggles it when streaming starts or stops
     (no controller edit; the file is at its line cap). Each row: an aria-hidden state glyph, then the step text
     with a screen-reader-only state prefix. No ellipsis, no meta column, no tooltip (the text wraps). */
  function checklistStepHtml(row) {
    const state = CHECKLIST_GLYPH[row.state] ? row.state : 'todo';
    return `<li class="session-checklist-step" data-row-key="${escapeHtml(row.key)}" data-step-state="${escapeHtml(state)}">`
      + `<span class="session-rail-icon session-checklist-icon" aria-hidden="true">${CHECKLIST_GLYPH[state]}</span>`
      + `<span class="session-checklist-text"><span class="sr-only">${escapeHtml(row.stateLabel || '')}: </span>${escapeHtml(row.text)}</span>`
      + '</li>';
  }

  function bodyHtml(section) {
    if (section.key === 'checklist' && section.rows.length && section.rows.every((row) => row.kind === 'checklist_step')) {
      return `<ul class="session-checklist-list" role="list" data-checklist-streaming="${section.streaming === true ? 'true' : 'false'}">`
        + section.rows.map(checklistStepHtml).join('') + '</ul>';
    }
    return section.rows.map((row) => rowHtml(row, section)).join('');
  }

  function headHtml(section, idPrefix) {
    const inner = `${CHEVRON}<span class="session-rail-section-title">${escapeHtml(section.title)}</span>`
      + `<span class="session-rail-section-value" data-rail-value>${valueHtml(section)}</span>`;
    return button({
      plain: true, className: 'session-rail-section-head', domId: `${idPrefix}-head-${section.key.replace(/_/g, '-')}`,
      ariaExpanded: section.open === true, ariaControls: `${idPrefix}-body-${section.key.replace(/_/g, '-')}`,
      dataset: { 'rail-section': section.key }, trustedHtml: inner,
    });
  }

  function sectionHtml(section, idPrefix) {
    const slug = section.key.replace(/_/g, '-');
    const cls = `session-rail-section${section.key === 'checklist' ? ' session-rail-section--checklist' : ''}`;
    const open = `<section class="${cls}" data-section="${escapeHtml(section.key)}" data-state="${escapeHtml(section.state)}">`;
    if (section.flat) return `${open}<div data-rail-body>${bodyHtml(section)}</div></section>`; // no head, no fold
    return open + headHtml(section, idPrefix)
      + `<div class="session-rail-section-body" id="${escapeHtml(idPrefix)}-body-${slug}" role="group" aria-labelledby="${escapeHtml(idPrefix)}-head-${slug}" data-rail-body>${bodyHtml(section)}</div>`
      + '</section>';
  }


  /* ── Row 187 W2: the Performance section's GPU read-outs (renderer-session-rail-performance.js builds the section
     around them; they live here, with the rail's other pure markup builders, so they need no script of their own).
     One closed line per loaded model (snapshot.model_memory_split): name and measured total, opening to its memory
     split (weights, context at the served size, other) or to why the split is not available. "Using the GPU now":
     the managed engine and the other programs in the GPU sample by how busy they keep the GPU, busiest first; a
     share that rounds to 0% is left out; Jenny's engine is named for its model. A missing or bad reading is "not
     available", never 0. ── */
  const GPU_GB = 1024 ** 3;

  function fallbackJt(key, fallback, params) {
    return params
      ? String(fallback).replace(/\{(\w+)\}/g, (match, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match))
      : String(fallback);
  }

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);

  function formatGigabytes(bytes, jt = fallbackJt) {
    return finite(bytes) && bytes >= 0 ? jt('chat.sessionRail.performance.gigabytes', '{value} GB', { value: (bytes / GPU_GB).toFixed(1) }) : '';
  }

  // 65536 -> "64K", 100000 -> "97.7K"; under 1024 the plain number; anything else is no reading.
  function formatContextTokens(tokens) {
    if (!finite(tokens) || tokens <= 0) return '';
    if (tokens < 1024) return String(Math.round(tokens));
    const k = Math.round((tokens / 1024) * 10) / 10;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }

  // ── Describe ─────────────────────────────────────────────────────────────
  function splitUnavailableText(reason, jt) {
    if (reason === 'not_gguf') return jt('chat.sessionRail.performance.splitNotGguf', "Split not available: this engine's model file is not GGUF.");
    if (reason === 'missing_key') return jt('chat.sessionRail.performance.splitMissingKey', "Split not available: this model's file leaves out a value Jenny needs to work it out.");
    if (reason === 'placement_unknown') return jt('chat.sessionRail.performance.splitPlacementUnknown', "Split not available: Jenny can't tell how this model's layers are placed on the GPU.");
    return jt('chat.sessionRail.performance.splitUnavailable', 'Split not available for this model.');
  }

  /* One loaded model as {key, name, pid, total, available, rows, message}. Every field is validated; a bad one reads
     "not available" (never 0). `rows` are {label, value, tip}; `message` is the unavailable sentence. */
  function describeModel(entry, jt) {
    const raw = typeof entry.model_name === 'string' ? entry.model_name : '';
    const pid = finite(entry.pid) ? entry.pid : null;
    const na = jt('chat.sessionRail.performance.notAvailable', 'not available');
    const size = (bytes) => formatGigabytes(bytes, jt) || na;
    const model = {
      key: `model:${pid === null ? '' : pid}:${raw}`, // the engine process and the name: two loaded models never share an open state
      name: raw.trim() || jt('chat.sessionRail.performance.modelUnnamed', 'Local model'),
      pid,
      total: size(entry.total_bytes),
      available: entry.available === true,
      rows: [],
      message: '',
    };
    if (!model.available) {
      model.message = splitUnavailableText(entry.reason, jt);
      return model;
    }
    const tokens = formatContextTokens(isObject(entry.basis) ? entry.basis.context_tokens : null);
    model.rows = [
      { label: jt('chat.sessionRail.performance.splitWeights', 'Weights'), value: size(entry.weights_bytes), tip: jt('chat.sessionRail.performance.splitWeightsTip', 'The model itself. Fixed while it is loaded.') },
      { label: tokens ? jt('chat.sessionRail.performance.splitContext', 'Context \u00b7 {tokens} tokens', { tokens }) : jt('chat.sessionRail.performance.splitContextBare', 'Context'), value: size(entry.context_bytes), tip: jt('chat.sessionRail.performance.splitContextTip', 'Grows with the context size set for this model.') },
      ...(finite(entry.draft_bytes) ? [{ label: jt('chat.sessionRail.performance.splitDraft', 'Draft model'), value: size(entry.draft_bytes), tip: jt('chat.sessionRail.performance.splitDraftTip', 'A small model that guesses ahead so replies come faster.') }] : []),
      ...(finite(entry.vision_bytes) ? [{ label: jt('chat.sessionRail.performance.splitVision', 'Vision model'), value: size(entry.vision_bytes), tip: jt('chat.sessionRail.performance.splitVisionTip', 'Lets the model see pictures.') }] : []),
      { label: jt('chat.sessionRail.performance.splitOther', 'Other'), value: size(entry.other_bytes), tip: jt('chat.sessionRail.performance.splitOtherTip', "The rest of the measured total: the engine's working space.") },
    ];
    return model;
  }

  const describeModels = (list, jt) => (Array.isArray(list) ? list.filter(isObject).map((entry) => describeModel(entry, jt)) : []);

  function engineKindWord(type, jt) {
    if (type === '3D') return jt('chat.sessionRail.performance.engine3d', '3D and display');
    if (type === 'VideoDecode') return jt('chat.sessionRail.performance.engineVideoDecode', 'video playback');
    if (type === 'VideoEncode') return jt('chat.sessionRail.performance.engineVideoEncode', 'video recording');
    if (type === 'Copy') return jt('chat.sessionRail.performance.engineCopy', 'copying memory');
    return type.startsWith('Compute') ? jt('chat.sessionRail.performance.engineCompute', 'compute') : type;
  }

  /* "Using the GPU now": {kind: 'na' | 'nothing' | 'rows', text, title, rows: [{name, share, tip}]}.
     A row is Jenny's engine when it is the managed process or its pid is a loaded model's pid. Only a fresh or
     partial sample counts: a stale one is old news. "Nothing" only when every row listed has a reading. */
  function describeGpuUse(gpu, models, jt) {
    const base = { kind: 'na', text: jt('chat.sessionRail.performance.useNotAvailable', 'Using the GPU now: not available'), title: '', rows: [] };
    if (!isObject(gpu) || (gpu.state !== 'fresh' && gpu.state !== 'partial')) return base;
    const candidates = [];
    if (isObject(gpu.managed_process)) candidates.push({ row: gpu.managed_process, managed: true });
    if (Array.isArray(gpu.external_processes)) for (const row of gpu.external_processes) if (isObject(row)) candidates.push({ row, managed: false });
    const measured = candidates.filter(({ row }) => finite(row.engine_percent) && row.engine_percent >= 0);
    if (!measured.length) return base;
    const busy = measured.filter(({ row }) => Math.round(row.engine_percent) >= 1).sort((a, b) => b.row.engine_percent - a.row.engine_percent);
    if (!busy.length) {
      return measured.length === candidates.length
        ? { ...base, kind: 'nothing', text: jt('chat.sessionRail.performance.useNothing', 'Nothing is using the GPU right now.') }
        : base;
    }
    const rows = busy.map(({ row, managed }) => {
      const byPid = finite(row.pid) ? models.find((model) => model.pid === row.pid) : null;
      const basename = typeof row.basename === 'string' ? row.basename : '';
      const model = byPid || (managed ? models[0] : null);
      let name = basename || jt('chat.sessionRail.performance.useUnknown', 'Unknown program');
      if (managed || byPid) name = model ? jt('chat.sessionRail.performance.useJennyRow', 'Jenny ({model})', { model: model.name }) : jt('chat.sessionRail.performance.useJenny', 'Jenny');
      const kind = typeof row.engine_type === 'string' && row.engine_type ? engineKindWord(row.engine_type, jt) : '';
      const held = formatGigabytes(row.dedicated_bytes, jt);
      const tip = [basename || name,
        kind ? jt('chat.sessionRail.performance.useTipMostly', 'mostly {kind}', { kind }) : '',
        held ? jt('chat.sessionRail.performance.useTipHolds', 'holds {size}', { size: held }) : '',
      ].filter(Boolean).join(' \u00b7 ');
      return { name, share: `${Math.min(100, Math.round(row.engine_percent))}%`, tip };
    });
    return { kind: 'rows', text: '', title: jt('chat.sessionRail.performance.useTitle', 'Using the GPU now'), rows };
  }

  // ── Markup ───────────────────────────────────────────────────────────────
  function modelHtml(model, openDetails) {
    const open = openDetails && openDetails.has(model.key) ? ' open' : '';
    const inner = model.available
      ? `<div class="session-rail-perf-split">${model.rows.map((row) => `<div class="session-rail-perf-split-row" title="${escapeHtml(row.tip)}"><span>${escapeHtml(row.label)}</span><span class="session-rail-perf-split-value">${escapeHtml(row.value)}</span></div>`).join('')}</div>`
      : `<p class="session-rail-perf-detail-line session-rail-perf-split-na">${escapeHtml(model.message)}</p>`;
    return `<details class="session-rail-perf-details session-rail-perf-model inv-disclosure" data-rail-perf-details="${escapeHtml(model.key)}"${open}>`
      + `<summary><span class="session-rail-perf-model-name">${escapeHtml(model.name)}</span><span class="session-rail-perf-model-total">${escapeHtml(model.total)}</span></summary>${inner}</details>`;
  }

  function useHtml(use) {
    if (!use) return '';
    if (use.kind !== 'rows') return `<div class="session-rail-perf-note session-rail-perf-use" data-gpu-cue="use"><p class="session-rail-perf-note-text">${escapeHtml(use.text)}</p></div>`;
    return `<div class="session-rail-perf-note session-rail-perf-use" data-gpu-cue="use"><p class="session-rail-perf-use-title">${escapeHtml(use.title)}</p>`
      + use.rows.map((row) => `<div class="session-rail-perf-use-row" title="${escapeHtml(row.tip)}"><span class="session-rail-perf-use-name">${escapeHtml(row.name)}</span><span class="session-rail-perf-use-share">${escapeHtml(row.share)}</span></div>`).join('') + '</div>';
  }

  function formatCountTokens(tokens) {
    if (!finite(tokens) || tokens < 0) return '0';
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
    if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
    return String(Math.round(tokens));
  }

  function formatRateText(value, jt = fallbackJt) {
    if (!finite(value) || value < 0) return '';
    const shown = value >= 1000 ? `${(value / 1000).toFixed(1)}k` : (value >= 10 ? String(Math.round(value)) : value.toFixed(1));
    return jt('chat.sessionRail.performance.rate', '{value} tok/s', { value: shown });
  }

  // D1 A: live combined throughput strip, shown only while 2+ chats stream concurrently.
  function describeAggregate(raw, jt = fallbackJt) {
    if (!isObject(raw) || !finite(raw.active_count) || raw.active_count < 2) return null;
    const count = Math.trunc(raw.active_count);
    const slots = finite(raw.slots) && raw.slots > 1 ? Math.trunc(raw.slots) : 0;
    const model = typeof raw.model_name === 'string' ? raw.model_name.trim() : '';
    const meta = [model, slots ? jt('chat.sessionRail.performance.slotsCount', '{slots} slots', { slots }) : ''].filter(Boolean).join(' \u00b7 ');
    const writeRate = finite(raw.decode_tps) && raw.decode_tps > 0 ? formatRateText(raw.decode_tps, jt) : '';
    const readRate = finite(raw.prefill_tps) && raw.prefill_tps > 0 ? formatRateText(raw.prefill_tps, jt) : '';
    const header = writeRate
      ? jt('chat.sessionRail.performance.headerConcurrent', '{rate} \u00b7 {count} chats', { rate: writeRate, count })
      : jt('chat.sessionRail.performance.headerConcurrentWarming', '{count} chats running', { count });
    return {
      count,
      title: jt('chat.sessionRail.performance.aggregateTitle', 'All chats \u00b7 {count} running', { count }),
      meta,
      writeText: writeRate
        ? jt('chat.sessionRail.performance.aggregateWriting', '{rate} writing', { rate: writeRate })
        : jt('chat.sessionRail.performance.measuring', 'Measuring\u2026'),
      readText: readRate ? jt('chat.sessionRail.performance.aggregateReading', '{rate} reading', { rate: readRate }) : '',
      header,
    };
  }

  // D2 A: closed disclosure beneath the 2x2 grid for cumulative chat (+ spawned) totals.
  function describeRollup(raw, jt = fallbackJt) {
    if (!isObject(raw) || !finite(raw.turn_count) || raw.turn_count < 1) return null;
    const turns = Math.trunc(raw.turn_count);
    const spawned = finite(raw.spawned_count) && raw.spawned_count > 0 ? Math.trunc(raw.spawned_count) : 0;
    const written = formatCountTokens(finite(raw.generated_tokens) ? raw.generated_tokens : 0);
    const turnWord = turns === 1
      ? jt('chat.sessionRail.performance.rollupTurnOne', '1 turn')
      : jt('chat.sessionRail.performance.rollupTurnMany', '{count} turns', { count: turns });
    const summary = spawned > 0
      ? jt('chat.sessionRail.performance.rollupSummarySpawned', 'This chat & spawned \u00b7 {turns} \u00b7 {written} written', { turns: turnWord, written })
      : jt('chat.sessionRail.performance.rollupSummary', 'This chat \u00b7 {turns} \u00b7 {written} written', { turns: turnWord, written });
    const rows = [];
    if (finite(raw.avg_decode_tps) && raw.avg_decode_tps > 0) {
      const avg = formatRateText(raw.avg_decode_tps, jt);
      const peak = finite(raw.peak_combined_decode_tps) && raw.peak_combined_decode_tps > 0
        ? formatRateText(raw.peak_combined_decode_tps, jt) : '';
      rows.push({
        label: jt('chat.sessionRail.performance.rollupAvgWriting', 'Average writing'),
        value: peak ? jt('chat.sessionRail.performance.rollupAvgWithPeak', '{avg} (peak {peak})', { avg, peak }) : avg,
      });
    } else if (finite(raw.peak_combined_decode_tps) && raw.peak_combined_decode_tps > 0) {
      rows.push({
        label: jt('chat.sessionRail.performance.rollupPeakCombined', 'Peak combined'),
        value: formatRateText(raw.peak_combined_decode_tps, jt),
      });
    }
    if (finite(raw.prompt_tokens) && raw.prompt_tokens > 0) {
      const total = formatCountTokens(raw.prompt_tokens);
      const cached = finite(raw.cached_prompt_tokens) && raw.cached_prompt_tokens >= 0
        ? Math.round(Math.min(raw.cached_prompt_tokens / raw.prompt_tokens, 1) * 100) : null;
      rows.push({
        label: jt('chat.sessionRail.performance.rollupPromptTokens', 'Prompt tokens'),
        value: cached !== null ? jt('chat.sessionRail.performance.rollupPromptCached', '{total} ({pct}% cached)', { total, pct: cached }) : total,
      });
    }
    if (spawned > 0) {
      const titles = Array.isArray(raw.spawned_titles) ? raw.spawned_titles.filter((item) => typeof item === 'string' && item.trim()) : [];
      rows.push({
        label: jt('chat.sessionRail.performance.rollupSpawnedChats', 'Spawned chats'),
        value: titles.length ? titles.join(', ') : String(spawned),
      });
    }
    return { key: 'rollup', summary, rows };
  }

  function aggregateHtml(aggregate) {
    if (!aggregate) return '';
    const meta = aggregate.meta ? `<span class="session-rail-perf-agg-meta">${escapeHtml(aggregate.meta)}</span>` : '';
    const read = aggregate.readText ? `<span class="session-rail-perf-agg-sub"> \u00b7 ${escapeHtml(aggregate.readText)}</span>` : '';
    return '<div class="session-rail-perf-aggregate" data-rail-perf-aggregate="true">'
      + `<div class="session-rail-perf-agg-head"><span class="session-rail-perf-agg-title"><span class="session-rail-perf-live-dot" aria-hidden="true"></span>${escapeHtml(aggregate.title)}</span>${meta}</div>`
      + `<div class="session-rail-perf-agg-values"><span class="session-rail-perf-agg-rate">${escapeHtml(aggregate.writeText)}</span>${read}</div>`
      + '</div>';
  }

  function rollupHtml(rollup, openDetails) {
    if (!rollup) return '';
    const open = openDetails && openDetails.has(rollup.key) ? ' open' : '';
    const inner = rollup.rows.length
      ? `<div class="session-rail-perf-split">${rollup.rows.map((row) => `<div class="session-rail-perf-split-row"><span>${escapeHtml(row.label)}</span><span class="session-rail-perf-split-value">${escapeHtml(row.value)}</span></div>`).join('')}</div>`
      : '';
    return `<details class="session-rail-perf-details inv-disclosure session-rail-perf-rollup" data-rail-perf-details="${escapeHtml(rollup.key)}"${open}>`
      + `<summary>${escapeHtml(rollup.summary)}</summary>${inner}</details>`;
  }

  const performanceGpu = Object.freeze({
    formatGigabytes, describeModels, describeGpuUse, modelHtml, useHtml,
    describeAggregate, describeRollup, aggregateHtml, rollupHtml,
  });

  return { ICONS, CHEVRON, valueHtml, bodyHtml, headHtml, sectionHtml, performanceGpu };
});
