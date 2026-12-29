/* renderer/shared/stylesheet-manifest.js - the main window's stylesheet cascade, top to bottom (row 236 W1.1).
 *
 * One ordered list is the single source for index.html's boot links (the block between #startupOverlay and
 * #appShell), the boot container sheets' @imports (styles.css and styles/boot-core-<n>.css), the slots
 * stylesheet-loader-utils.js inserts lazy sheets at, and the startup stylesheet tests
 * (tests/renderer-startup-css-budget.test.js). Each entry is one sheet:
 *   - via 'link': a boot <link> in that index.html block (a container sheet is one of these);
 *   - via '<container href>': a boot @import of that container, which holds only @import lines;
 *   - slot: a lazy sheet of a group, inserted on first need right after the element carrying
 *     data-jenny-css-slot="<slot>": the boot <link> just before its run, or a <meta> when no boot link
 *     precedes it.
 * The loader places lazy sheets in list order whatever order their surfaces open in, so any two loaded sheets
 * keep the order they had when every sheet loaded at boot. No slot sits in <head>: the curtain paints first.
 *
 * Groups: `team` (renderer-team-tab-gate.js ensureTeamAssets, Settings > Team), `palettes` (only the active
 * palette loads at boot, from theme-bootstrap.js; a switch waits for its sheet), `katex` (the first formula,
 * renderer-katex-runtime-loader.js), `terminal` (xterm.css, with the xterm runtime), `helpers` (the Helpers list, launcher and navigator, with
 * their lazy modules), `runs` (a reply's timeline page, with the Runs panel), `chats-search`
 * (the Chats sidebar's search results, on the first use of its box), `image-viewer` (the picture viewer and Mark up,
 * with their lazy modules), and the views in
 * VIEW_GROUPS, each held hidden until its sheets load (and loaded under the curtain when a profile restores
 * into it). A sheet a boot surface reads stays in boot, or hands those rules to a named boot sheet just before it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.jennyStylesheetManifest = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LINK = 'link';
  const CORE = 'styles.css';
  const boot = (href, via) => Object.freeze({ href, group: 'boot', via });
  const lazy = (href, group, slot) => Object.freeze({ href, group, slot });
  // A boot container sheet linked from index.html, then the sheets it @imports, in order.
  const container = (href, sheets) => [boot(href, LINK), ...sheets.map((sheet) => boot(sheet, href))];
  const lazyRun = (group, slot, sheets) => sheets.map((sheet) => lazy(sheet, group, slot));

  // Midnight is the foundation tokens and has no sheet of its own.
  const PALETTE_IDS = Object.freeze(['paper', 'woolly', 'lexicon', 'rocko', 'jenny-day', 'jenny-night', 'pewter', 'obsidian', 'darkroom', 'slate', 'chalk', 'aurora']);

  const CASCADE = Object.freeze([
    // Before every boot sheet, where the Team sheets landed when they were appended to <head>.
    ...lazyRun('team', 'before-core', [
      'team-settings', 'team-tab',
      'team-chat-shell', 'team-chat-timeline', 'team-avatars', 'team-chat-threads-dm', 'team-chat-reactions-files', 'team-chat-previews-channels', 'team-chat-jenny',
      'team-projects-page', 'team-projects-transfer', 'team-projects-conversation', 'team-projects-side', 'team-live', 'team-projects-tools-files', 'team-composer', 'team-projects-settings', 'team-set-rows', 'team-motion',
      'team-tickets', 'board-team',
    ].map((name) => `styles/${name}.css`)),
    boot('styles/foundation-widget-tokens.css', LINK),
    boot('styles/motion.css', LINK),
    ...lazyRun('palettes', 'after-motion', PALETTE_IDS.map((id) => `styles/palette-${id}.css`)),
    // KaTeX's fonts resolve relative to the sheet inside node_modules/katex/dist/ (font-src 'self').
    lazy('node_modules/katex/dist/katex.min.css', 'katex', 'after-motion'),
    ...container('styles.css', [
      'styles/components/buttons.css',
      'styles/components/skeleton.css',
      'styles/shell-chrome.css',
      'styles/toprail.css',
      'styles/sidebar.css',
      'styles/view-panel.css',
      'styles/chats-panel.css',
      'styles/chats-panel-tree.css',
      'styles/chats-panel-row-trail.css',
      'styles/chats-panel-projects.css',
      'styles/attention-inbox.css',
      'styles/away-digest.css',
      'styles/chats-panel-selection.css',
      'styles/toast.css',
      'styles/workspace-rail.css',
      'styles/chat-timeline-tokens.css',
      'styles/code-syntax-tokens.css',
      'styles/chat-thread.css',
      'styles/chat-thread-rail.css',
      'styles/chat-thread-presets.css',
      'styles/chat-a11y-v2.css',
      'styles/chat-interactive.css',
      'styles/chat-ask-card-v2.css',
      'styles/chat-bubble-v2.css',
      'styles/chat-bubble-editor-v2.css',
      'styles/chat-selection-v2.css',
      'styles/chat-timeline-orientation-v2.css',
      'styles/chat-sprite-dot.css',
      'styles/chat-hero-v2.css',
      'styles/chat-tools.css',
      'styles/chat-approval-card.css',
      'styles/chat-calendar-block.css',
      'styles/chat-review-findings.css',
      'styles/chat-tool-diff.css',
      'styles/chat-proposal-cards.css',
      'styles/chat-next-step.css',
      'styles/chat-session-messages.css',
      'styles/chat-messages.css',
      'styles/primary-chat.css',
      'styles/chat-tool-markers.css',
      'styles/chat-tool-block-v2.css',
      'styles/chat-machinery.css',
      'styles/chat-activity-row.css',
      'styles/chat-thinking-steps.css',
      'styles/chat-plan-document.css',
      'styles/chat-test-progress.css',
      'styles/chat-hover-actions-v2.css',
      'styles/chat-commentary-v2.css',
      'renderer/inventory/inventory.css',
      'renderer/inventory/inventory-status-row.css',
      'renderer/inventory/inventory-disclosure.css',
      'renderer/inventory/inventory-artifact-figure.css',
      'renderer/inventory/inventory-chip-popover.css',
      'renderer/inventory/inventory-segmented.css',
      'renderer/inventory/inventory-heatmap.css',
      'renderer/inventory/inventory-anchored-listbox.css',
      'renderer/inventory/inventory-compare-slider.css',
      'styles/chat-help-overlay-v2.css',
      'styles/capture-source-picker.css',
      'styles/chat-search-v2.css',
      'styles/chat-citation-v2.css',
      'styles/chat-citation-chips.css',
      'styles/chat-source-card.css',
      'styles/chat-composer.css',
      'styles/chat-composer-menus.css',
      'styles/chat-composer-meta-affordances.css',
      'styles/chat-composer-v2-affordances.css',
      'styles/chat-composer-v2.css',
      'styles/chat-composer-shell-v2.css',
      'styles/chat-composer-fit.css',
      'styles/chat-composer-dictation.css',
      'styles/chat-attachments-v2.css',
      'styles/views-home-artifacts.css',
      'styles/views-surface-effects.css',
      'styles/views-home-board.css',
    ]),
    ...lazyRun('home', 'home-a', [
      'styles/views-home-dashboard.css',
      'styles/views-home-hero.css',
      'styles/views-home-usage-stats.css',
    ]),
    boot('styles/calendar-tokens.css', LINK),
    ...lazyRun('home', 'home-b', [
      'styles/views-home-calendar.css',
      'styles/views-home-calendar-agenda.css',
      'styles/views-home-calendar-week.css',
      'styles/views-home-calendar-month.css',
      'styles/views-home-calendar-form.css',
    ]),
    ...container('styles/boot-core-2.css', [
      'styles/views-artifacts.css',
      'styles/components/inventory-fields.css',
      'styles/views-home-setup.css',
      // Row 206 wave 7: after views-home-setup.css on purpose; the Instructions editor ties with its inventory
      // field rules and must win them (display: grid, 40vh).
      'renderer/inventory/inventory-master-detail-dialog.css',
      'styles/chat-memory-dialog.css',
      'styles/chat-instructions-dialog.css',
      'styles/components/confirm-dialog.css',
    ]),
    ...lazyRun('ide', 'ide-a', [
      'styles/ide-view.css',
      'styles/ide-tabs.css',
      'styles/ide-statusbar-quickpick.css',
      'styles/ide-environment.css',
      'styles/ide-location.css',
      'styles/ide-targets.css',
      'styles/ide-lsp.css',
      'styles/ide-debug.css',
    ]),
    ...container('styles/boot-core-3.css', [
      'styles/ide-workbench.css',
      'styles/chat-workbench.css',
      'styles/chat-right-rail.css',
    ]),
    ...lazyRun('ide', 'ide-b', [
      'styles/ide-view-replace.css',
      'styles/ide-diff-toolbar.css',
      'styles/ide-chrome.css',
      'styles/ide-explorer.css',
      'styles/ide-source-control.css',
      'styles/ide-source-control-chrome.css',
      'styles/ide-problems.css',
      'styles/ide-test-runner.css',
      'styles/ide-preview.css',
    ]),
    boot('styles/ide-presentation.css', LINK),
    ...lazyRun('ide', 'ide-c', [
      'styles/ide-follow.css',
      'styles/ide-file-map.css',
      'styles/ide-file-map-atlas-fit.css',
      'styles/ide-file-map-components.css',
      'styles/ide-explode-view.css',
    ]),
    boot('styles/ide-active-file-context.css', LINK),
    ...lazyRun('ide', 'ide-d', [
      'styles/ide-gutter.css',
    ]),
    ...container('styles/boot-core-4.css', [
      // W1-5: the home of the SHARED review-panel styles (.artifact-review-panel vars, .dirty-badge,
      // .provenance-entry, .catalog-entry); do not drop it.
      'styles/artifacts-studio.css',
      'styles/artifact-document.css',
      'styles/artifact-html-preview.css',
    ]),
    ...lazyRun('diagnostics', 'diagnostics', [
      'styles/diagnostics-page.css',
      'styles/diagnostics-activity.css',
      'styles/diagnostics-performance.css',
      'styles/diagnostics-overview.css',
    ]),
    ...container('styles/boot-core-5.css', [
      'styles/chat-media-queries.css',
      'styles/chat-subagent-monitor.css',
      'styles/chat-subagent-monitor-detail.css',
      'styles/chat-subagent-transcript.css',
      'styles/ide-chat-dock.css',
      'styles/changes-view.css',
      'styles/change-pictures.css',
      'styles/chat-changes-detail.css',
      'styles/suggestion-bar.css',
      'styles/ide-chat-session-picker.css',
      'styles/settings.css',
      'styles/settings-editor-setup.css',
      'styles/context-panel.css',
      'styles/artifact-panel.css',
      'styles/chat-panes.css',
      'styles/artifact-panel-text.css',
      'styles/chat-session-rail.css',
      'styles/chat-session-rail-checklist.css',
      'styles/chat-session-rail-worktrees.css',
      'styles/chat-session-bar.css',
      'styles/chat-session-bar-menu.css',
      'styles/chat-session-rail-performance.css',
      'styles/task-rail.css',
      'styles/background-tasks-panel.css',
      'styles/chat-terminal-panel.css',
      'styles/project-notes-rail.css',
      'styles/browser-use-panel.css',
      'styles/live-run-panel.css',
      'styles/workbench-health-pill.css',
      'styles/workbench-health-popover-card.css',
      'styles/surface-states.css',
      'styles/origin-chip.css',
      'styles/chat-system-notices-v2.css',
      'styles/command-palette.css',
      'styles/quick-settings.css',
      'styles/scratchpad-capture.css',
      'styles/scratchpad-pin.css',
      'styles/activity-monitor.css',
      'styles/chat-user-questions.css',
      'styles/activity.css',
      'styles/settings-model-library.css',
    ]),
    lazy('styles/image-viewer.css', 'image-viewer', 'after-model-library'), // the picture viewer and Mark up (row 279)
    lazy('styles/chats-panel-search.css', 'chats-search', 'after-model-library'), // row 278: results in the Chats sidebar
    lazy('styles/run-timeline.css', 'runs', 'after-model-library'), // row 270: a reply's timeline page in Runs
    lazy('styles/project-recap-rail.css', 'project-recap', 'after-model-library'), // row 280: personal project Recap rail
    lazy('styles/skill-authoring-dialog.css', 'skill-authoring', 'after-model-library'), // row 281: Save as skill review dialog
    ...lazyRun('settings', 'after-model-library', [
      'styles/settings-knowledge-folders.css',
      'styles/settings-model-library-folders.css',
      'styles/settings-model-library-image-engine.css',
      'styles/settings-models-page.css',
    ]),
    boot('styles/model-memory-meter.css', LINK),
    // Row 257 Wave 2: the Helpers list, launcher and navigator, painted only by lazily loaded modules.
    lazy('styles/chat-subagent-helpers.css', 'helpers', 'after-models-page'),
    lazy('styles/settings-mcp-servers.css', 'settings', 'after-models-page'),
    boot('styles/composer-model-picker-hint.css', LINK),
    ...lazyRun('settings', 'after-picker-hint', [
      'styles/settings-api-providers.css', 'styles/settings-runs.css', 'styles/settings-changed.css',
      // Row 252's Permissions > File access: its own class names, so it loads with Settings rather than at boot.
      'styles/settings-file-access.css',
      // Row 244's Permissions > Project hooks, after the File access sheet whose rows it reuses.
      'styles/settings-project-hooks.css',
      // Row 257 Wave 5: Extensions > Specialists and its notes on the Memory page.
      'styles/settings-specialists.css',
      // Row 260 D3 A's Settings > Appearance grouped palette picker: lazy with Settings, zero boot cost.
      'styles/settings-appearance-picker.css',
    ]),
    ...container('styles/boot-core-6.css', [
      'styles/markdown.css',
      'styles/composer-workspace-nudge.css',
      'styles/chat-send-outbox.css',
    ]),
    lazy('styles/data-lifecycle.css', 'settings', 'after-send-outbox'),
    lazy('styles/settings-data-storage.css', 'settings', 'after-send-outbox'),
    // xterm.css (PTY terminal), vendored from node_modules under CSP 'self'.
    lazy('node_modules/@xterm/xterm/css/xterm.css', 'terminal', 'tail'),
  ]);

  // A view whose sheets are lazy, and the element held hidden until they load.
  const VIEW_GROUPS = Object.freeze({
    home: Object.freeze({ group: 'home', element: 'homeView' }),
    ide: Object.freeze({ group: 'ide', element: 'ideView' }),
    logs: Object.freeze({ group: 'diagnostics', element: 'logsView' }),
    settings: Object.freeze({ group: 'settings', element: 'settingsView' }),
  });

  const CONTAINERS = Object.freeze([...new Set(CASCADE.filter((entry) => entry.via && entry.via !== LINK).map((entry) => entry.via))]);
  // Every sheet with styles of its own, boot or lazy, in cascade order (the containers left out).
  const SHEET_ORDER = Object.freeze(CASCADE.filter((entry) => !CONTAINERS.includes(entry.href)).map((entry) => entry.href));
  const RANKS = new Map(CASCADE.map((entry, index) => [entry.href, index]));

  function normalizeHref(href) {
    return String(href || '').trim().replace(/^\.\//, '');
  }

  function rankOf(href) {
    const rank = RANKS.get(normalizeHref(href));
    return rank === undefined ? -1 : rank;
  }

  function entryFor(href) {
    const rank = rankOf(href);
    return rank < 0 ? null : CASCADE[rank];
  }

  function groupSheets(group) {
    return CASCADE.filter((entry) => entry.group === group && entry.group !== 'boot').map((entry) => entry.href);
  }

  // The repo-relative sheets a boot container @imports, in order.
  function containerImports(href) {
    return CASCADE.filter((entry) => entry.via === href).map((entry) => entry.href);
  }

  // '' for Midnight and for an id with no sheet.
  function paletteHref(paletteId) {
    const id = String(paletteId || '').trim();
    return PALETTE_IDS.includes(id) ? `styles/palette-${id}.css` : '';
  }

  function viewGroup(viewId) {
    return Object.prototype.hasOwnProperty.call(VIEW_GROUPS, viewId) ? VIEW_GROUPS[viewId] : null;
  }

  return Object.freeze({
    CASCADE,
    CONTAINERS,
    CORE_IMPORTS: Object.freeze(containerImports(CORE)),
    LINK,
    PALETTE_IDS,
    SHEET_ORDER,
    VIEW_GROUPS,
    containerImports,
    entryFor,
    groupSheets,
    normalizeHref,
    paletteHref,
    rankOf,
    viewGroup,
  });
});
