/* The renderer's startup stylesheet budget (row 236 W1.1).
 *
 * What this guards: the stylesheets the main window loads before the boot curtain lifts. That is the
 * two <head> links, every <link> between #startupOverlay and #appShell (the boot container sheets among
 * them), everything those sheets @import (followed recursively), and the one palette sheet
 * theme-bootstrap.js loads for the active palette. Sheets that load on first open of their surface
 * (renderer/shared/stylesheet-manifest.js) are not counted.
 *
 * Both ceilings go down only. When one trips, move a sheet behind its surface's group in the
 * manifest, or the owner re-bases the ceiling to the measured figure plus the headroom below.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// 2026-12-11: measured 166 boot stylesheets (211 before W1.1, 194 after W1.1, 167 after W1.1b and after W1.6; 166
// after W1.6b, which freed five more sheets and added four named shared sheets), plus 2 headroom.
const MAX_BOOT_CSS_FILES = 168;
// 2026-12-11: measured 1,266,788 canonical bytes at boot (1,742,765 before W1.1, 1,547,666 after W1.1, 1,309,091
// before W1.6, 1,292,227 after W1.6, which freed views-home-calendar.css and ide-view.css; W1.6b also freed
// settings-models-page.css, settings-data-storage.css, settings-knowledge-folders.css, settings-api-providers.css
// and settings-runs.css), plus ~0.75%. Re-based by the owner 2026-12-11: 1,276,021 measured after a9e2548d0's
// unified inline diffs (chat-changes-detail.css +2,963, change-pictures.css +102; the Changes drawer is part
// of the boot Chat view and has no lazy group), plus ~0.75%. Re-based by the owner 2026-12-14 for the checklist
// spec's new boot sheet styles/chat-session-rail-checklist.css (3,613 bytes measured; the rail column is part of
// the boot Chat view and has no lazy group), plus ~0.75%.
const MAX_BOOT_CSS_BYTES = 1_290_000;

function read(relativePath) {
  // Canonical (LF) text: the on-disk bytes depend on the checkout's line-ending settings.
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function linkedSheets(markup) {
  return [...markup.matchAll(/<link rel="stylesheet" href="([^"]+)"[^>]*>/g)].map((match) => match[1]);
}

function bootLinks() {
  const html = read('index.html').replace(/<!--[\s\S]*?-->/g, '');
  const head = html.slice(0, html.indexOf('</head>'));
  const afterCurtain = html.slice(html.indexOf('id="startupOverlay"'), html.indexOf('id="appShell"'));
  return [...linkedSheets(head), ...linkedSheets(afterCurtain)];
}

function measureBootCss() {
  const sizes = new Map();
  const visit = (file) => {
    if (sizes.has(file)) return;
    const text = read(file);
    sizes.set(file, Buffer.byteLength(text, 'utf8'));
    for (const match of text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/@import url\("([^"]+)"\)/g)) {
      visit(path.posix.join(path.posix.dirname(file), match[1]));
    }
  };
  bootLinks().forEach(visit);
  // The active palette's sheet loads at boot too; count the largest one unless the static set has them.
  const palettes = fs.readdirSync(path.join(ROOT, 'styles')).filter((name) => /^palette-.+\.css$/.test(name)).map((name) => `styles/${name}`);
  if (!palettes.some((file) => sizes.has(file))) {
    const largest = palettes.map((file) => [file, Buffer.byteLength(read(file), 'utf8')]).sort((a, b) => b[1] - a[1])[0];
    sizes.set(largest[0], largest[1]);
  }
  let bytes = 0;
  for (const size of sizes.values()) bytes += size;
  return { files: sizes.size, bytes, sheets: [...sizes.keys()] };
}

test('boot stylesheet count stays within MAX_BOOT_CSS_FILES', () => {
  const { files } = measureBootCss();
  assert.ok(files <= MAX_BOOT_CSS_FILES, `boot loads ${files} stylesheets; the ceiling is ${MAX_BOOT_CSS_FILES}`);
});

test('boot stylesheet bytes stay within MAX_BOOT_CSS_BYTES', () => {
  const { bytes } = measureBootCss();
  assert.ok(bytes <= MAX_BOOT_CSS_BYTES, `boot loads ${bytes} stylesheet bytes; the ceiling is ${MAX_BOOT_CSS_BYTES}`);
});

// The cascade below the curtain before row 236 W1.1, when every sheet loaded at boot: styles.css's 173
// @imports, then index.html's 16 other links after #startupOverlay. The Team sheets were appended to <head>
// on demand and are not in it. Row 236 W1.6's shared sheets sit where their rules were: next to the sheet they
// left (model-memory-meter.css just after it, the rest just before).
const PRE_W11_CASCADE = Object.freeze([
  'styles/foundation-widget-tokens.css',
  'styles/motion.css',
  'styles/palette-paper.css',
  'styles/palette-woolly.css',
  'styles/palette-lexicon.css',
  'styles/palette-rocko.css',
  'styles/palette-jenny-day.css',
  'styles/palette-jenny-night.css',
  'styles/palette-pewter.css',
  'styles/palette-obsidian.css',
  'styles/palette-darkroom.css',
  'styles/palette-slate.css',
  'styles/palette-chalk.css',
  'styles/palette-aurora.css',
  'node_modules/katex/dist/katex.min.css',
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
  'styles/views-home-dashboard.css',
  'styles/views-home-hero.css',
  'styles/views-home-usage-stats.css',
  'styles/calendar-tokens.css',
  'styles/views-home-calendar.css',
  'styles/views-home-calendar-agenda.css',
  'styles/views-home-calendar-week.css',
  'styles/views-home-calendar-month.css',
  'styles/views-home-calendar-form.css',
  'styles/views-artifacts.css',
  'styles/components/inventory-fields.css',
  'styles/views-home-setup.css',
  'renderer/inventory/inventory-master-detail-dialog.css',
  'styles/chat-memory-dialog.css',
  'styles/chat-instructions-dialog.css',
  'styles/components/confirm-dialog.css',
  'styles/ide-view.css',
  'styles/ide-tabs.css',
  'styles/ide-statusbar-quickpick.css',
  'styles/ide-environment.css',
  'styles/ide-location.css',
  'styles/ide-targets.css',
  'styles/ide-lsp.css',
  'styles/ide-debug.css',
  'styles/ide-workbench.css',
  'styles/chat-workbench.css',
  'styles/chat-right-rail.css',
  'styles/ide-view-replace.css',
  'styles/ide-diff-toolbar.css',
  'styles/ide-chrome.css',
  'styles/ide-explorer.css',
  'styles/ide-source-control.css',
  'styles/ide-source-control-chrome.css',
  'styles/ide-problems.css',
  'styles/ide-test-runner.css',
  'styles/ide-preview.css',
  'styles/ide-presentation.css',
  'styles/ide-follow.css',
  'styles/ide-file-map.css',
  'styles/ide-file-map-atlas-fit.css',
  'styles/ide-file-map-components.css',
  'styles/ide-explode-view.css',
  'styles/ide-active-file-context.css',
  'styles/ide-gutter.css',
  'styles/artifacts-studio.css',
  'styles/artifact-document.css',
  'styles/artifact-html-preview.css',
  'styles/diagnostics-page.css',
  'styles/diagnostics-activity.css',
  'styles/diagnostics-performance.css',
  'styles/diagnostics-overview.css',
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
  'styles/chat-session-rail-checklist.css', // added by the 2026-12-14 checklist spec, in this position
  'styles/chat-session-rail-worktrees.css', // added on main by row 237, in this position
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
  'styles/image-viewer.css', // lazy with the first picture opened, since row 279
  'styles/chats-panel-search.css', // row 278: lazy with the first search
  'styles/run-timeline.css', // row 270: a reply's timeline page, lazy with the Runs panel
  'styles/project-recap-rail.css', // row 280: personal project Recap rail, lazy on first open
  'styles/skill-authoring-dialog.css', // row 281: Save as skill dialog, lazy on first open
  'styles/settings-knowledge-folders.css',
  'styles/settings-model-library-folders.css',
  'styles/settings-model-library-image-engine.css',
  'styles/settings-models-page.css',
  'styles/model-memory-meter.css',
  'styles/chat-subagent-helpers.css', // row 257 Wave 2: Helpers list, launcher and navigator, lazy with their modules
  'styles/settings-mcp-servers.css',
  'styles/composer-model-picker-hint.css',
  'styles/settings-api-providers.css',
  'styles/settings-runs.css',
  'styles/settings-changed.css', // row 202: Changed settings, lazy with Settings, after the rows it reuses
  'styles/settings-file-access.css', // row 252: Permissions > File access, lazy with Settings
  'styles/settings-project-hooks.css', // row 244: Permissions > Project hooks, lazy with Settings
  'styles/settings-specialists.css', // row 257 Wave 5: Extensions > Specialists, lazy with Settings
  'styles/settings-appearance-picker.css', // row 260 D3 A: Settings > Appearance palette picker, lazy with Settings
  'styles/markdown.css',
  'styles/composer-workspace-nudge.css',
  'styles/chat-send-outbox.css',
  'styles/data-lifecycle.css',
  'styles/settings-data-storage.css',
  'node_modules/@xterm/xterm/css/xterm.css',
]);

const manifest = require('../renderer/shared/stylesheet-manifest');

function afterCurtainTags() {
  const html = read('index.html').replace(/<!--[\s\S]*?-->/g, '');
  const block = html.slice(html.indexOf('id="startupOverlay"'), html.indexOf('id="appShell"'));
  return [...block.matchAll(/<link rel="stylesheet" href="[^"]+"[^>]*>|<meta data-jenny-css-slot="[^"]+">/g)].map((match) => match[0]);
}

test('every pair of sheets keeps its pre-W1.1 cascade order, lazy or not', () => {
  const sheets = manifest.CASCADE.filter((entry) => !manifest.CONTAINERS.includes(entry.href) && entry.group !== 'team').map((entry) => entry.href);
  assert.deepEqual([...sheets].sort(), [...PRE_W11_CASCADE].sort(), 'the same sheets, none dropped or added');
  const positions = sheets.map((href) => PRE_W11_CASCADE.indexOf(href));
  positions.forEach((position, index) => {
    if (index > 0) assert.ok(position > positions[index - 1], `${sheets[index]} moved ahead of ${sheets[index - 1]}`);
  });
});

test('index.html after the curtain is exactly the manifest\'s boot links and slots, in order', () => {
  // A lazy run's slot is carried by the boot <link> just before it, or by a <meta> when none precedes it.
  const expected = [];
  let lastSlot = '';
  let anchor = -1;
  for (const entry of manifest.CASCADE) {
    if (entry.via === manifest.LINK) {
      anchor = expected.push(`<link rel="stylesheet" href="${entry.href}">`) - 1;
      lastSlot = '';
    } else if (entry.slot && entry.slot !== lastSlot) {
      if (anchor < 0) expected.push(`<meta data-jenny-css-slot="${entry.slot}">`);
      else expected[anchor] = expected[anchor].replace('>', ` data-jenny-css-slot="${entry.slot}">`);
      lastSlot = entry.slot;
      anchor = -1;
    }
  }
  assert.deepEqual(afterCurtainTags(), expected);
  const head = read('index.html').slice(0, read('index.html').indexOf('</head>'));
  assert.doesNotMatch(head, /data-jenny-css-slot/, 'no slot in <head>: the curtain paints first');
});

test('each boot container holds only @import lines and comments, and imports exactly the manifest\'s sheets', () => {
  assert.equal(manifest.CONTAINERS[0], 'styles.css');
  for (const container of manifest.CONTAINERS) {
    const lines = read(container).split('\n').filter((line) => line.trim());
    const stray = lines.filter((line) => !/^@import url\("[^"]+"\);$/.test(line) && !/^\/\*.*\*\/$/.test(line));
    assert.deepEqual(stray, [], `${container} holds no CSS rule`);
    const imports = lines.map((line) => /^@import url\("([^"]+)"\);$/.exec(line)).filter(Boolean)
      .map((match) => path.posix.join(path.posix.dirname(container), match[1]));
    assert.deepEqual(imports, manifest.containerImports(container), `${container} imports`);
  }
  assert.deepEqual(manifest.CORE_IMPORTS, manifest.containerImports('styles.css'));
});

test('every manifest sheet exists, and every lazy sheet belongs to a group with a slot', () => {
  for (const entry of manifest.CASCADE) {
    assert.ok(fs.existsSync(path.join(ROOT, entry.href)), `${entry.href} exists`);
    if (entry.group !== 'boot') assert.ok(entry.slot, `${entry.href} has a slot`);
  }
  for (const id of manifest.PALETTE_IDS) assert.equal(manifest.entryFor(manifest.paletteHref(id)).group, 'palettes');
  assert.equal(manifest.paletteHref('midnight'), '', 'Midnight has no sheet');
  const { sheets } = measureBootCss();
  const lazyAtBoot = manifest.CASCADE.filter((entry) => entry.group !== 'boot' && entry.group !== 'palettes' && sheets.includes(entry.href));
  assert.deepEqual(lazyAtBoot, [], 'no lazy sheet is also linked or imported at boot');
});

// ---- Boot surfaces read only boot sheets (row 236 W1.6) ----

// The selectors of every style rule in a sheet, each selector list split at its top-level commas.
function cssSelectors(text) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const selectors = [];
  let start = 0;
  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    if (char === '"' || char === '\'') {
      index = css.indexOf(char, index + 1);
      if (index < 0) break;
    } else if (char === '{') {
      const prelude = css.slice(start, index).trim();
      if (!prelude.startsWith('@')) selectors.push(...splitSelectorList(prelude));
      start = index + 1;
    } else if (char === '}' || char === ';') {
      start = index + 1;
    }
  }
  return selectors;
}

function splitSelectorList(prelude) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let index = 0; index < prelude.length; index += 1) {
    if (prelude[index] === '(' || prelude[index] === '[') depth += 1;
    else if (prelude[index] === ')' || prelude[index] === ']') depth -= 1;
    else if (prelude[index] === ',' && depth === 0) {
      parts.push(prelude.slice(from, index));
      from = index + 1;
    }
  }
  parts.push(prelude.slice(from));
  return parts.map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function selectorClasses(selector) {
  return [...selector.replace(/\[[^\]]*\]/g, '').matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map((match) => match[1]);
}

// Each manifest sheet with what it @imports (followed recursively), as boot or lazy selectors.
function selectorsByLoad() {
  const boot = new Set();
  const lazy = new Map();
  const visit = (file, isBoot, seen) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = read(file);
    for (const match of text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/@import url\("([^"]+)"\)/g)) {
      visit(path.posix.join(path.posix.dirname(file), match[1]), isBoot, seen);
    }
    for (const selector of cssSelectors(text)) {
      if (isBoot) boot.add(selector);
      else if (!lazy.has(selector)) lazy.set(selector, file);
    }
  };
  for (const entry of manifest.CASCADE) {
    if (!manifest.CONTAINERS.includes(entry.href)) visit(entry.href, entry.group === 'boot', new Set());
  }
  return { boot, lazy };
}

// Rules a boot surface renders from script, which W1.6 moved out of a surface sheet that turned lazy. Each must
// still resolve from a boot sheet. Reader: the confirm dialog (renderer-ide-confirm-dialog.js, used by Chat,
// Settings and the window-exit prompt); the Chat calendar block (renderer-calendar-chat-block.js); the health pill's
// graphics-memory meter (renderer-health-pill-gpu.js through buildMemoryMeter); the composer model picker's hint
// (renderer-composer-model-picker.js).
const BOOT_READ_SELECTORS = Object.freeze([
  '.ide-confirm-message',
  '.ide-confirm-list',
  '.ide-confirm-actions',
  '.cal-chat',
  '.cal-event--default',
  '.cal-event--work',
  '.cal-event--personal',
  '.cal-event--focus',
  '.cal-event--meeting',
  '.cal-event--errand',
  '[class*="cal-event--"]',
  '.mm-bar',
  '.mm-fill',
  '.mm--loading .mm-fill',
  '.mm-ghost',
  '.mm-ghost--over',
  '.mm-tick',
  '.mm-tick span',
  '.mm-legend',
  '.mm-free',
  '.mm-preview',
  '.mm-preview--over',
  '.composer-model-picker-hint',
]);

test('every selector a boot surface renders from script resolves from a boot sheet', () => {
  const { boot, lazy } = selectorsByLoad();
  const missing = BOOT_READ_SELECTORS.filter((selector) => !boot.has(selector))
    .map((selector) => `${selector} (${lazy.has(selector) ? `only in lazy ${lazy.get(selector)}` : 'in no sheet'})`);
  assert.deepEqual(missing, [], 'boot-read selectors outside the boot sheets');
});

test('no class in the boot markup of #appShell is styled only by a lazy sheet', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM(read('index.html'));
  const documentRef = dom.window.document;
  // The lazy surfaces' containers: the held views, plus Team and Board, whose own gates load their sheets.
  const lazyRoots = [...Object.values(manifest.VIEW_GROUPS).map((view) => view.element), 'teamView', 'boardView'];
  for (const id of lazyRoots) {
    assert.ok(documentRef.getElementById(id), `#${id} is in index.html`);
    documentRef.getElementById(id).remove();
  }
  const shell = documentRef.getElementById('appShell');
  const used = new Set([...shell.classList]);
  for (const element of shell.querySelectorAll('[class]')) element.classList.forEach((name) => used.add(name));
  dom.window.close();
  const { boot, lazy } = selectorsByLoad();
  const bootClasses = new Set([...boot].flatMap(selectorClasses));
  const lazyClasses = new Map();
  for (const [selector, file] of lazy) for (const name of selectorClasses(selector)) if (!lazyClasses.has(name)) lazyClasses.set(name, file);
  const lazyOnly = [...used].filter((name) => !bootClasses.has(name) && lazyClasses.has(name)).map((name) => `.${name} (${lazyClasses.get(name)})`);
  assert.deepEqual(lazyOnly, [], 'boot markup classes styled only after a surface opens');
});
