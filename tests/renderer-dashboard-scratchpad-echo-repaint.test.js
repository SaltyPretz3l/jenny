'use strict';

// A scratchpad autosave echo repaints only the pad card; an echo that also moved
// another home section still repaints the whole dashboard.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createDashboardManager, pinnedNotesStructureKey } = require('../renderer/features/renderer-dashboard-manager.js');
const dashboardRegistryModule = require('../renderer/features/renderer-dashboard-registry.js');
const scratchpadWidgetModule = require('../renderer/features/renderer-dashboard-widgets-scratchpad.js');
const scratchpadActionsModule = require('../renderer/features/renderer-dashboard-scratchpad-actions.js');
const inventoryActionButton = require('../renderer/inventory/action-button.js');
const inventoryTextField = require('../renderer/inventory/text-field.js');

function homeConfig() {
  return {
    links: [],
    widgets: { order: [], hidden: [] },
    layout: { railWidth: 360 },
    scratchpad: {
      notes: [{ id: 'note-1', title: 'Note 1', text: 'start', updatedAt: '', appendLog: false }],
      activeNoteId: 'note-1',
      settings: { rows: 6, font: 'prose', captureMode: 'append', markdown: false, globalCapture: true },
      pins: [],
    },
    calendar: { feeds: [] },
    focusMode: false,
    showContextualTips: true,
  };
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('a scratchpad-only echo repaints the pad card, not the rest of Home', async () => {
  const dom = new JSDOM('<main><div id="homeInfoStrip"></div><section id="homeDashboardGrid"></section></main>');
  const documentRef = dom.window.document;
  globalThis.inventoryActionButton = inventoryActionButton;
  globalThis.inventoryTextField = inventoryTextField;
  let calendarRenders = 0;
  let echoExtra = {};
  const state = { ui: { activeView: 'home' }, homeConfig: homeConfig() };
  try {
    const manager = createDashboardManager({
      state,
      documentRef,
      shell: {
        home: {
          updateConfig: async (patch) => ({
            ...state.homeConfig,
            ...echoExtra,
            scratchpad: { ...state.homeConfig.scratchpad, ...patch.scratchpad },
          }),
        },
      },
      dom: { homeInfoStrip: documentRef.getElementById('homeInfoStrip'), homeDashboardGrid: documentRef.getElementById('homeDashboardGrid') },
      modules: {
        dashboardRegistry: dashboardRegistryModule,
        dashboardWidgetsScratchpad: scratchpadWidgetModule,
        dashboardScratchpadActions: scratchpadActionsModule,
        dashboardCalendar: {
          createCalendarWidget: () => ({ id: 'calendar', title: 'Calendar', render: () => { calendarRenders += 1; } }),
        },
      },
      callbacks: { appendClientLog: () => {} },
    });
    manager.bind();
    manager.render();
    await settle(); // the first render's async state priming repaints too
    const baseline = calendarRenders;
    assert.ok(baseline >= 1, 'the calendar card painted');

    const textarea = documentRef.getElementById('homeScratchpadInput');
    textarea.value = 'typed';
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    textarea.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
    await settle();
    assert.equal(state.homeConfig.scratchpad.notes[0].text, 'typed');
    assert.equal(calendarRenders, baseline, 'the calendar card was not repainted');

    // An echo that also carries a concurrent change to another section is still
    // an acknowledged save, and repaints everything.
    echoExtra = { focusMode: true };
    textarea.value = 'typed again';
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    textarea.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
    await settle();
    manager.dispose();
    assert.equal(state.homeConfig.scratchpad.notes[0].text, 'typed again');
    assert.equal(state.homeConfig.focusMode, true);
    assert.ok(calendarRenders > baseline, 'the calendar card was repainted');
  } finally {
    delete globalThis.inventoryActionButton;
    delete globalThis.inventoryTextField;
  }
});

function mountHome({ pinned = false, shellOverrides = {} } = {}) {
  const dom = new JSDOM('<main><div id="homeInfoStrip"></div><section id="homeDashboardGrid"></section></main>');
  const documentRef = dom.window.document;
  globalThis.inventoryActionButton = inventoryActionButton;
  globalThis.inventoryTextField = inventoryTextField;
  const config = homeConfig();
  if (pinned) config.scratchpad.pins = ['note-1'];
  const state = { ui: { activeView: 'home' }, homeConfig: config };
  const log = { renderAll: 0, updates: [], pinRepaints: 0 };
  documentRef.addEventListener('jenny:pinned-notes-repaint', () => { log.pinRepaints += 1; });
  const manager = createDashboardManager({
    state,
    documentRef,
    shell: {
      home: {
        updateConfig: async (patch) => {
          log.updates.push(patch);
          return { ...state.homeConfig, scratchpad: { ...state.homeConfig.scratchpad, ...patch.scratchpad } };
        },
      },
      ...shellOverrides,
    },
    dom: { homeInfoStrip: documentRef.getElementById('homeInfoStrip'), homeDashboardGrid: documentRef.getElementById('homeDashboardGrid') },
    modules: {
      dashboardRegistry: dashboardRegistryModule,
      dashboardWidgetsScratchpad: scratchpadWidgetModule,
      dashboardScratchpadActions: scratchpadActionsModule,
    },
    callbacks: { appendClientLog: () => {}, renderAll: () => { log.renderAll += 1; } },
  });
  return {
    dom, documentRef, state, log, manager,
    cleanup() {
      manager.dispose();
      delete globalThis.inventoryActionButton;
      delete globalThis.inventoryTextField;
    },
  };
}

function typeInto(dom, text) {
  const textarea = dom.window.document.getElementById('homeScratchpadInput');
  textarea.value = text;
  textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  return textarea;
}

test('autosaving a pinned note repaints only the pin overlay, not the whole app', async () => {
  const home = mountHome({ pinned: true });
  try {
    home.manager.bind();
    home.manager.render();
    await settle();
    const baseline = home.log.renderAll;
    const textarea = typeInto(home.dom, 'typed into a pinned note');
    textarea.dispatchEvent(new home.dom.window.FocusEvent('focusout', { bubbles: true }));
    await settle();
    assert.equal(home.state.homeConfig.scratchpad.notes[0].text, 'typed into a pinned note');
    assert.equal(home.log.renderAll, baseline, 'a text-only change to a pinned note does not renderAll');
    assert.ok(home.log.pinRepaints >= 1, 'the pin overlay is asked to repaint');
  } finally {
    home.cleanup();
  }
});

test('the pinned-notes structure key moves with the pin set or a pinned title, not with a pinned note text', () => {
  const base = homeConfig().scratchpad;
  const pinned = { ...base, pins: ['note-1'] };
  const key = pinnedNotesStructureKey(pinned);
  assert.notEqual(key, '', 'a pinned note has a key');
  assert.equal(pinnedNotesStructureKey({ ...pinned, notes: [{ ...base.notes[0], text: 'other text' }] }), key);
  assert.notEqual(pinnedNotesStructureKey({ ...pinned, notes: [{ ...base.notes[0], title: 'Renamed' }] }), key);
  assert.notEqual(pinnedNotesStructureKey(base), key);
  assert.equal(pinnedNotesStructureKey(base), '', 'no pins, no key');
});

test('pending scratchpad edits flush when the page hides, and the dashboard stays live', async () => {
  const home = mountHome();
  try {
    home.manager.bind();
    home.manager.render();
    await settle();
    typeInto(home.dom, 'unsaved at pagehide');
    assert.equal(home.log.updates.length, 0, 'the debounce has not fired yet');
    home.dom.window.dispatchEvent(new home.dom.window.Event('pagehide'));
    await settle();
    assert.equal(home.log.updates.length, 1);
    assert.equal(home.log.updates[0].scratchpad.notes[0].text, 'unsaved at pagehide');
    // beforeunload stays flush-only: a blocked navigation must not leave the pad dead.
    typeInto(home.dom, 'typed after a blocked navigation');
    home.dom.window.dispatchEvent(new home.dom.window.Event('beforeunload'));
    await settle();
    assert.equal(home.log.updates.at(-1).scratchpad.notes[0].text, 'typed after a blocked navigation');
    assert.ok(home.dom.window.document.getElementById('homeScratchpadInput'), 'the pad is still mounted');
  } finally {
    home.cleanup();
  }
});
