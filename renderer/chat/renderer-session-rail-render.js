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
    module.exports = factory(require('../shared/string-utils'), require('../inventory/action-button'), require('../inventory/segmented-control'), require('./renderer-context-preview'));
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
  const CHEVRON = '<svg class="session-rail-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m4 6 4 4 4-4"></path></svg>';
  const CHEVRON_END = '<svg class="session-rail-chevron session-rail-chevron--end" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m4 6 4 4 4-4"></path></svg>';
  const CARET = '<svg class="session-hub-caret" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m4 6 4 4 4-4"></path></svg>';
  const SEP = ' · ';

  const DOT_CLASS = Object.freeze({ active: 'status-dot--active', pending: 'status-dot--pending', error: 'status-dot--error', warn: 'status-dot--warn' });

  function dotHtml(dot) {
    if (!dot || !DOT_CLASS[dot.tone]) return '';
    return `<span class="status-dot ${DOT_CLASS[dot.tone]}${dot.pulse ? ' session-rail-dot-pulse' : ''}" aria-hidden="true"></span>`;
  }

  const countsHtml = (add, del) => `<span class="session-rail-count session-rail-count--add">${escapeHtml(add)}</span> <span class="session-rail-count session-rail-count--del">${escapeHtml(del)}</span>`;

  function valueHtml(section) {
    const dot = dotHtml(section.dot);
    if (section.meter) { // Context: the percent and a small bar, toned together (the numbers are the text)
      const tone = section.meter.tone ? ` data-tone="${escapeHtml(section.meter.tone)}"` : '';
      return `<span class="session-rail-value-text session-context-pct"${tone}>${escapeHtml(section.valueText)}</span>`
        + `<span class="session-context-mini"${tone} aria-hidden="true"><span style="inline-size:${Number(section.meter.pct).toFixed(2)}%"></span></span>`;
    }
    if (Array.isArray(section.parts) && section.parts.length && !section.stale) {
      const parts = section.parts.map((part) => `<span class="session-rail-count session-rail-count--${part.tone === 'add' ? 'add' : 'del'}">${escapeHtml(part.text)}</span>`).join(' ');
      return `${dot}${parts}`;
    }
    return `${dot}<span class="session-rail-value-text">${escapeHtml(section.valueText)}</span>`;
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

  /* The folder: its name, then its full path muted; a click copies the path. */
  function folderHtml(row) {
    return button({
      plain: true, className: 'session-rail-fact session-rail-row', title: row.title, dataset: { 'row-key': row.key, 'rail-copy-path': row.copyPath },
      trustedHtml: `${leadHtml(row)}<span class="session-rail-folder"><span class="session-rail-folder-name">${escapeHtml(row.name)}</span>`
        + `<span class="session-rail-muted session-rail-ellip session-rail-ellip--path">${escapeHtml(`${SEP}${row.text}`)}</span></span><span class="session-rail-meta" aria-hidden="true"></span>`,
    });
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
        trustedHtml: `<span class="session-rail-icon" aria-hidden="true">${ICONS.diff}</span><span class="session-rail-section-title">${escapeHtml(row.title)}</span>${countsHtml(row.additions, row.deletions)}${stale}`,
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

  function bodyHtml(section) {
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
    const open = `<section class="session-rail-section" data-section="${escapeHtml(section.key)}" data-state="${escapeHtml(section.state)}">`;
    if (section.flat) return `${open}<div data-rail-body>${bodyHtml(section)}</div></section>`; // no head, no fold
    return open + headHtml(section, idPrefix)
      + `<div class="session-rail-section-body" id="${escapeHtml(idPrefix)}-body-${slug}" role="group" aria-labelledby="${escapeHtml(idPrefix)}-head-${slug}" data-rail-body>${bodyHtml(section)}</div>`
      + '</section>';
  }

  return { ICONS, CHEVRON, valueHtml, bodyHtml, headHtml, sectionHtml };
});
