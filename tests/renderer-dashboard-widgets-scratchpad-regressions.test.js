const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createScratchpadWidget } = require('../renderer/features/renderer-dashboard-widgets-scratchpad.js');
const textField = require('../renderer/inventory/text-field.js');
const actionButton = require('../renderer/inventory/action-button.js');
const { twoNotesActive, flagOnCtx } = require('./helpers/scratchpad-fixtures.js');

const SCRATCHPAD_ACTIONS_PATH = require.resolve('../renderer/features/renderer-dashboard-scratchpad-actions.js');
const SCRATCHPAD_WIDGET_PATH = require.resolve('../renderer/features/renderer-dashboard-widgets-scratchpad.js');
// The widget's parts that build localized strings load fresh with it.
const SCRATCHPAD_WIDGET_PART_PATHS = ['markup', 'status', 'menus', 'events']
  .map((part) => require.resolve(`../renderer/features/renderer-dashboard-widgets-scratchpad-${part}.js`));

test.afterEach(() => {
  delete globalThis.jennyI18n;
  delete require.cache[SCRATCHPAD_ACTIONS_PATH];
  delete require.cache[SCRATCHPAD_WIDGET_PATH];
  SCRATCHPAD_WIDGET_PART_PATHS.forEach((file) => { delete require.cache[file]; });
});

test('HOM-04 widget keeps the outgoing draft until a note switch is acknowledged', async (t) => {
  const dom = new JSDOM('<section id="body"></section>');
  const body = dom.window.document.getElementById('body');
  let acknowledge;
  const widget = createScratchpadWidget({ textField, actionButton,
    actions: { setActiveNote: () => new Promise((resolve) => { acknowledge = resolve; }) } });
  t.after(() => { widget.dispose(); dom.window.close(); });
  widget.render(body, flagOnCtx(twoNotesActive('note-1')));
  const textarea = body.querySelector('#homeScratchpadInput');
  textarea.value = 'Unsaved outgoing draft';
  body.querySelector('[data-scratchpad-tab="note-2"]').click();
  assert.equal(body.querySelector('#homeScratchpadInput'), textarea);
  assert.equal(textarea.value, 'Unsaved outgoing draft');
  acknowledge({ error: 'Could not save the note.' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(body.querySelector('#homeScratchpadInput').value, 'Unsaved outgoing draft');
  assert.match(body.textContent, /Could not save the note/);
  body.querySelector('[data-scratchpad-tab="note-2"]').click();
  acknowledge({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(body.querySelector('#homeScratchpadInput').value, 'B');
});

test('HOM-04 widget and actions retry the visible draft before persisting a note switch', async (t) => {
  const { createScratchpadActions } = require(SCRATCHPAD_ACTIONS_PATH);
  const { createTimerStub, createShellStub } = require('./helpers/scratchpad-fixtures');
  let current = twoNotesActive('note-1');
  const { shell } = createShellStub(() => current);
  const update = shell.home.updateConfig;
  let failing = true;
  shell.home.updateConfig = async (patch) => {
    if (failing) throw new Error('disk full');
    return update(patch);
  };
  const dom = new JSDOM('<section id="body"></section>');
  const body = dom.window.document.getElementById('body');
  const actions = createScratchpadActions({ shell, getScratchpad: () => current, ...createTimerStub(),
    onHomeConfig: (config) => { current = config.scratchpad; widget.render(body, flagOnCtx(current)); } });
  const widget = createScratchpadWidget({ textField, actionButton, actions });
  t.after(() => { widget.dispose(); actions.dispose(); dom.window.close(); });
  widget.render(body, flagOnCtx(current));
  const textarea = body.querySelector('#homeScratchpadInput');
  textarea.value = 'Retained draft';
  textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  body.querySelector('[data-scratchpad-tab="note-2"]').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(body.querySelector('#homeScratchpadInput').value, 'Retained draft');
  assert.equal(current.activeNoteId, 'note-1');
  failing = false;
  body.querySelector('[data-scratchpad-tab="note-2"]').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(current.notes[0].text, 'Retained draft');
  assert.equal(current.activeNoteId, 'note-2');
  assert.equal(body.querySelector('#homeScratchpadInput').value, 'B');
});

test('generated titles persist canonical English and translate only in the tab presentation', async () => {
  const i18n = require('../shared/i18n-utils').createI18n();
  i18n.load({ tag: 'qps-ploc', strings: {
    'dashboard.scratchpad.actions.noteNumber': 'Åçţïøñ {number}',
    'dashboard.widgets.scratchpad.noteNumber': 'Ðïşþļåý {number}',
  } });
  globalThis.jennyI18n = i18n;
  delete require.cache[SCRATCHPAD_ACTIONS_PATH];
  delete require.cache[SCRATCHPAD_WIDGET_PATH];
  SCRATCHPAD_WIDGET_PART_PATHS.forEach((file) => { delete require.cache[file]; });
  const { createScratchpadActions } = require(SCRATCHPAD_ACTIONS_PATH);
  const { createScratchpadWidget: createLocalizedWidget } = require(SCRATCHPAD_WIDGET_PATH);
  let state = {
    notes: [{ id: 'note-1', title: 'Note 1', text: '', updatedAt: '', appendLog: false }],
    activeNoteId: 'note-1', settings: { rows: 6, font: 'prose', captureMode: 'overwrite' }, pins: [],
  };
  const updates = [];
  const shell = { home: { updateConfig: async (patch) => {
    updates.push(patch);
    return { links: [], widgets: {}, calendar: {}, focusMode: false,
      showContextualTips: true, scratchpad: { ...state, ...patch.scratchpad } };
  } } };
  const actions = createScratchpadActions({ shell, getScratchpad: () => state,
    onHomeConfig: (config) => { state = config.scratchpad; } });

  await actions.addNote();

  assert.equal(updates[0].scratchpad.notes[1].title, 'Note 2');
  const dom = new JSDOM('<section id="body"></section>');
  const body = dom.window.document.getElementById('body');
  const widget = createLocalizedWidget({ textField, actionButton, actions });
  widget.render(body, flagOnCtx(state));
  assert.equal(body.querySelector('[data-scratchpad-tab="note-2"]').textContent, 'Ðïşþļåý 2');
  widget.dispose();
  actions.dispose();
  dom.window.close();
});

test('a throwing legacy clipboard copy always removes its temporary textarea', () => {
  const dom = new JSDOM('<section id="body"></section>');
  const documentRef = dom.window.document;
  const body = documentRef.getElementById('body');
  let menu = null;
  documentRef.execCommand = () => { throw new Error('copy blocked'); };
  const widget = createScratchpadWidget({
    textField,
    actionButton,
    actions: {},
    contextMenu: { show: (options) => { menu = options; } },
    menuModule: {
      buildScratchpadMenu: (options) => [{ label: 'Copy', action: () => options.copyText('copy me') }],
    },
  });
  widget.render(body, flagOnCtx(twoNotesActive('note-1')));
  assert.equal(body.querySelector('[data-scratchpad-actions]').title, 'Note actions');
  body.querySelector('[data-scratchpad-actions]')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.ok(menu);
  assert.equal(documentRef.body.querySelectorAll('textarea').length, 1);

  assert.equal(menu.items[0].action(), false);

  assert.equal(documentRef.body.querySelectorAll('textarea').length, 1);
});

test('a replacement scratchpad owns the reused body listeners and can tear them down', () => {
  const dom = new JSDOM('<section id="body"></section>');
  const body = dom.window.document.getElementById('body');
  let oldCalls = 0;
  let newCalls = 0;
  const oldWidget = createScratchpadWidget({
    textField,
    actionButton,
    actions: { queueSave: () => { oldCalls += 1; } },
  });
  const replacement = createScratchpadWidget({
    textField,
    actionButton,
    actions: { queueSave: () => { newCalls += 1; } },
  });
  const ctx = flagOnCtx(twoNotesActive('note-1'));
  oldWidget.render(body, ctx);
  replacement.render(body, ctx);

  const input = body.querySelector('#homeScratchpadInput');
  input.value = 'new owner';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  assert.equal(oldCalls, 0);
  assert.equal(newCalls, 1);
  replacement.dispose();
  assert.equal(body.hasAttribute('data-scratchpad-bound'), false);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(newCalls, 1);
});
