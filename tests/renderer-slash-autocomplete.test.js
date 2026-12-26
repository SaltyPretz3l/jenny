'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const autocompleteUtils = require('../renderer/chat/renderer-slash-autocomplete');
const { createSlashCommandRegistry } = require('../renderer/shell/renderer-slash-command-registry');
const { createSendSlashDispatch } = require('../renderer/chat/renderer-skill-slash-commands');
const composerState = require('../renderer/chat/renderer-composer-v2-state');

function harness(t) {
  const dom = new JSDOM('<textarea id="chatInput"></textarea><button id="composerAttachShortcut">+</button>');
  const doc = dom.window.document;
  const input = doc.getElementById('chatInput');
  // Row 63: the + menu's Commands row asks the composer's menu to open under the + button.
  const button = doc.getElementById('composerAttachShortcut');
  button.addEventListener('click', () => {
    input.dispatchEvent(new dom.window.CustomEvent(autocompleteUtils.SLASH_MENU_EVENT, { cancelable: true, detail: { anchor: button } }));
  });
  const state = { currentSessionId: 's1', ui: { activeView: 'chat' }, composerSessionState: new Map([['s1', { generation: 1 }]]) };
  let runs = 0, selections = 0, submits = 0, inputEvents = 0;
  const registry = createSlashCommandRegistry({ state });
  registry.register('/help', 'List commands', () => { runs++; }, { requiresSession: false });
  registry.register('/context', 'Show context', () => { runs++; });
  registry.register('/verify', 'Check context evidence', null, { action: 'attach', skill: { id: 'bundled/verify', name: 'Verifier', command: 'verify', scope: 'bundled' } });
  let controller;
  const dispatch = createSendSlashDispatch({ state, registry, chatInput: input,
    autocompleteUtils: { createSlashAutocomplete(options) { controller = autocompleteUtils.createSlashAutocomplete(options); return controller; } },
    selectSlashCommand() { selections++; }, submitPrompt() { submits++; }
  });
  let sends = 0;
  input.addEventListener('input', () => { inputEvents++; });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.defaultPrevented && !event.shiftKey && !event.isComposing) { sends++; dispatch.dispatch(input.value, {}); }
  });
  function type(value, target = input, caret = value.length) {
    target.value = value;
    if (target === input) target.setSelectionRange(caret, caret);
    target.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  }
  function key(key, target = input, extra = {}) {
    const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(event);
    return event;
  }
  t.after(() => { dispatch.dispose(); dom.window.close(); });
  return { dom, doc, input, button, state, registry, controller, dispatch, type, key,
    counts: () => ({ runs, selections, submits, sends, inputEvents }) };
}

test('bare slash includes full live catalog and exact/prefix names outrank descriptions', (t) => {
  const h = harness(t);
  for (let i = 0; i < 14; i++) h.registry.register('/skill' + i, 'context helper', null, { action: 'attach' });
  h.type('/');
  assert.equal(h.doc.querySelectorAll('[role="option"]').length, 17);
  h.type('/CONTEXT');
  assert.match(h.doc.querySelector('[role="option"]').textContent, /^\/context/);
  h.type('/con');
  assert.match(h.doc.querySelector('[role="option"]').textContent, /^\/context/);
  h.type('/Verifier');
  assert.match(h.doc.querySelector('[role="option"]').textContent, /^\/verify/);
});

for (const entryPoint of ['inline', 'button']) {
  for (const acceptance of ['Enter', 'Tab', 'mouse']) {
    test(`${entryPoint} ${acceptance} completes only; subsequent explicit Enter executes once`, async (t) => {
      const h = harness(t);
      let target = h.input;
      if (entryPoint === 'button') {
        h.type('draft arguments');
        h.button.click();
        assert.equal(h.input.value, 'draft arguments');
        target = h.doc.querySelector('.slash-autocomplete-search');
        assert.equal(h.doc.activeElement, target);
        h.type('context', target);
      } else h.type('/con');
      if (acceptance === 'mouse') h.doc.querySelector('[role="option"]').click();
      else h.key(acceptance, target);
      assert.equal(h.input.value, entryPoint === 'button' ? '/context draft arguments' : '/context ');
      assert.equal(h.controller.isOpen(), false);
      assert.equal(h.doc.activeElement, h.input);
      assert.equal(h.counts().runs + h.counts().selections + h.counts().submits + h.counts().sends, 0);
      assert.ok(h.counts().inputEvents >= 2, 'completion emits input for persistence/layout');
      h.key('Enter');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(h.counts().runs, 1);
      assert.equal(h.counts().sends, 1);
    });
  }
}

test('skill selection neither attaches nor submits until Enter, which runs it with nothing armed', (t) => {
  const h = harness(t);
  h.type('/ver'); h.key('Tab');
  assert.equal(h.input.value, '/verify ');
  assert.equal(composerState.getPendingSkillInvocation(h.state), null);
  assert.equal(h.counts().submits, 0);
  h.key('Enter');
  assert.equal(composerState.getPendingSkillInvocation(h.state), null);
});

test('caret completion preserves arguments and does not trigger in prose or arguments', (t) => {
  const h = harness(t);
  for (const value of ['hello /ver', ' /ver', '/verify arguments', '@file']) {
    h.type(value); assert.equal(h.controller.isOpen(), false);
  }
  h.type('/con  argument\nnext', h.input, 4);
  assert.equal(h.controller.isOpen(), true);
  h.key('Tab');
  assert.equal(h.input.value, '/context  argument\nnext');
  assert.equal(h.input.selectionStart, 8);
});

test('empty and unavailable results cannot send or complete; Escape restores button focus', (t) => {
  const h = harness(t);
  h.type('/zzzz');
  assert.equal(h.doc.querySelectorAll('[role="option"]').length, 0);
  assert.equal(h.key('Enter').defaultPrevented, true);
  assert.equal(h.counts().sends, 0);
  h.key('Escape');
  h.state.currentSessionId = '';
  h.button.click();
  const search = h.doc.querySelector('input[type="search"]');
  h.type('context', search);
  assert.equal(h.doc.querySelector('[role="option"]').getAttribute('aria-disabled'), 'true');
  assert.match(h.doc.querySelector('[role="option"]').textContent, /Start a conversation/);
  h.key('Tab', search);
  assert.equal(h.input.value, '/zzzz');
  h.key('Escape', search);
  assert.equal(h.doc.activeElement, h.button);
});

test('modifiers, Shift+Enter and IME are not captured by menu', (t) => {
  const h = harness(t); h.type('/con');
  for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }]) {
    // Target-level sender is excluded here; verify the controller key policy alone.
    assert.equal(h.key('Tab', h.input, extra).defaultPrevented, false);
  }
  assert.equal(h.key('Enter', h.input, { shiftKey: true }).defaultPrevented, false);
  assert.equal(h.input.value, '/con');
});

test('open button menu refreshes skills and closes on view changes without reopening', async (t) => {
  const h = harness(t);
  h.type('keep my draft'); h.button.click();
  await h.dispatch.refreshSkills({ scopes: [{ scope: 'bundled', enabled: true, entries: [
    { id: 'bundled/live', name: 'Live Skill', command: 'live', description: 'Live update', enabled: true }
  ] }] });
  assert.match(h.doc.querySelector('[role="listbox"]').textContent, /Live Skill/);
  h.state.ui.activeView = 'settings';
  await new Promise((resolve) => h.dom.window.setTimeout(resolve, 200));
  assert.equal(h.controller.isOpen(), false);
  assert.equal(h.input.value, 'keep my draft');
});

test('returning focus to the draft dismisses button search without changing text', (t) => {
  const h = harness(t); h.type('keep this'); h.button.click();
  assert.equal(h.controller.isOpen(), true);
  h.input.focus();
  assert.equal(h.controller.isOpen(), false);
  assert.equal(h.input.value, 'keep this');
});

test('pressing the + button again closes the search menu so the + menu opens alone', (t) => {
  const h = harness(t); h.button.click();
  assert.equal(h.controller.isOpen(), true);
  h.button.dispatchEvent(new h.dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(h.controller.isOpen(), false);
});

test('small viewport clamps menu width and duplicate disposal restores attributes', (t) => {
  const h = harness(t);
  Object.defineProperty(h.dom.window, 'innerWidth', { value: 300 });
  Object.defineProperty(h.dom.window, 'innerHeight', { value: 240 });
  h.input.getBoundingClientRect = () => ({ top: 200, bottom: 225, left: 280, width: 500 });
  h.type('/');
  const menu = h.doc.querySelector('.slash-autocomplete-popover');
  assert.equal(menu.style.width, '284px');
  assert.equal(menu.style.left, '8px');
  assert.equal(menu.style.maxHeight, '186px');
  h.controller.dispose(); h.controller.dispose();
  assert.equal(h.input.getAttribute('aria-expanded'), null);
});

test('live registry updates, session fencing, ARIA and teardown', (t) => {
  const h = harness(t); h.type('/');
  h.registry.register('/new', 'New command', () => {});
  assert.equal(h.doc.querySelectorAll('[role="option"]').length, 4);
  h.registry.unregister('/new');
  assert.equal(h.doc.querySelectorAll('[role="option"]').length, 3);
  assert.equal(h.input.getAttribute('aria-expanded'), 'true');
  assert.ok(h.doc.getElementById(h.input.getAttribute('aria-activedescendant')));
  h.state.currentSessionId = 's2'; h.key('Tab');
  assert.equal(h.controller.isOpen(), false);
  assert.equal(h.input.value, '/');
  h.controller.dispose();
  assert.equal(h.doc.querySelector('.slash-autocomplete-popover'), null);
  assert.equal(h.input.getAttribute('role'), null);
});

// Split view gate §D side finding: typing "/" in pane 1 showed no menu (the
// command still ran on Enter). Each pane's send dispatch builds a menu; pane
// 1's bound #chatInput (pane 0's) instead of its own textarea. It now binds
// its own composer and session, anchors there, and leaves pane 0's alone.
test('split view: a second pane gets its own menu on its textarea, keyed to its session, disposed with it', (t) => {
  const dom = new JSDOM('<textarea id="chatInput"></textarea>'
    + '<section class="chat-pane" data-pane-id="1"><textarea class="composer-input" data-chat-node="chatInput"></textarea></section>');
  const doc = dom.window.document;
  const input0 = doc.getElementById('chatInput');
  const input1 = doc.querySelector('[data-chat-node="chatInput"]');
  const state = { currentSessionId: 's2', ui: { activeView: 'chat' }, composerSessionState: new Map() };
  const registry0 = createSlashCommandRegistry({ state });
  registry0.register('/help', 'List commands', () => {}, { requiresSession: false });
  const registry1 = createSlashCommandRegistry({ state });
  registry1.register('/help', 'List commands', () => {}, { requiresSession: false });
  registry1.register('/context', 'Show context', () => {}, { requiresSession: false });
  const menus = [];
  const autocomplete = { createSlashAutocomplete(options) { const menu = autocompleteUtils.createSlashAutocomplete(options); menus.push(menu); return menu; } };
  const pane0 = createSendSlashDispatch({ state, registry: registry0, chatInput: input0, autocompleteUtils: autocomplete });
  const pane1 = createSendSlashDispatch({ state, registry: registry1, chatInput: input1, autocompleteUtils: autocomplete,
    sessionContext: { paneId: 1, getSessionId: () => 's2' } });
  t.after(() => { pane0.dispose(); dom.window.close(); });
  input1.getBoundingClientRect = () => ({ left: 500, top: 400, bottom: 440, right: 800, width: 300, height: 40 });
  const type = (target, value) => {
    target.value = value;
    target.setSelectionRange(value.length, value.length);
    target.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };

  type(input1, '/');
  assert.equal(input1.getAttribute('role'), 'combobox', 'pane 1 textarea is the combobox');
  assert.equal(input1.getAttribute('aria-expanded'), 'true', 'typing "/" in pane 1 opens its menu');
  assert.equal(input0.getAttribute('aria-expanded'), 'false', 'pane 0 menu stays closed');
  assert.notEqual(input1.getAttribute('aria-controls'), input0.getAttribute('aria-controls'), 'each pane has its own listbox');
  const listbox1 = doc.getElementById(input1.getAttribute('aria-controls'));
  assert.deepEqual([...listbox1.querySelectorAll('[role="option"] .slash-autocomplete-command')].map((node) => node.textContent), ['/help', '/context'],
    'pane 1 lists its own registry');
  const popover1 = listbox1.closest('.slash-autocomplete-popover');
  assert.equal(popover1.style.left, '500px', 'anchored to pane 1\'s composer');

  state.currentSessionId = 's1'; // focus moved to pane 0 while pane 1's menu is open
  type(input1, '/c');
  assert.equal(input1.getAttribute('aria-expanded'), 'true', 'pane 1 fences on its own session, not the focused mirror');

  input1.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const request = new dom.window.CustomEvent(autocompleteUtils.SLASH_MENU_EVENT, { cancelable: true, detail: { anchor: input0 } });
  assert.equal(input0.dispatchEvent(request), false, 'pane 0\'s menu claims a request on its own composer');
  assert.equal(input0.getAttribute('aria-expanded'), 'false');
  assert.equal(input1.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.querySelectorAll('.slash-autocomplete-popover:not(.hidden)').length, 1, 'one menu open: pane 0\'s search menu');

  pane1.dispose();
  assert.equal(input1.hasAttribute('role'), false, 'pane 1 close restores its textarea');
  assert.equal(popover1.isConnected, false, 'and removes its menu');
  assert.equal(input0.getAttribute('role'), 'combobox', 'pane 0 keeps its menu');
});

// Gate §D follow-up: the popover's surface named an undefined token (--bg-elevated), so it
// rendered see-through over the transcript in either pane. Every var() without a fallback in
// the composer v2 sheet must name a custom property some stylesheet defines.
test('slash popover: an opaque popover surface, and no undefined tokens in the composer v2 sheet', () => {
  // Every top-level styles/*.css counts as a definition site, including sheets the boot cascade does not list
  // (foundation.css holds the base tokens).
  const stylesDir = path.join(__dirname, '..', 'styles');
  const css = loadCascade({ sheets: fs.readdirSync(stylesDir).filter((file) => file.endsWith('.css')).map((file) => `styles/${file}`) });
  const defined = new Set([
    ...css.rules.flatMap((rule) => rule.declarations.map(([prop]) => prop)).filter((prop) => prop.startsWith('--')),
    ...css.atBlocks('@property').map((block) => block.prelude.split(/\s+/)[1]),
  ]);
  const sheetValues = css.rules.filter((rule) => rule.sheet === 'styles/chat-composer-v2.css').flatMap((rule) => rule.declarations.map(([, value]) => value));
  assert.ok(sheetValues.length > 0, 'the composer v2 sheet is in the cascade');
  const undefinedTokens = [...new Set(sheetValues.flatMap((value) => [...value.matchAll(/var\((--[\w-]+)\s*\)/g)].map((m) => m[1])))].filter((name) => !defined.has(name));
  assert.deepEqual(undefinedTokens, []);
  assertDeclares(css, '.slash-autocomplete-popover', { background: 'var(--surface-popover-background)' });
});

test('a skills request narrows the search menu to skills and Escape returns to the + button', (t) => {
  const h = harness(t);
  h.input.dispatchEvent(new h.dom.window.CustomEvent(autocompleteUtils.SLASH_MENU_EVENT, {
    cancelable: true, detail: { anchor: h.button, kind: 'skills' },
  }));
  const search = h.doc.querySelector('.slash-autocomplete-search');
  assert.equal(h.doc.activeElement, search);
  assert.equal(search.placeholder, 'Search skills…');
  assert.deepEqual([...h.doc.querySelectorAll('[role="option"] .slash-autocomplete-command')].map((node) => node.textContent), ['/verify']);
  h.key('Escape', search);
  assert.equal(h.controller.isOpen(), false);
  assert.equal(h.doc.activeElement, h.button);
  // A later Commands request lists everything again.
  h.button.click();
  assert.equal(h.doc.querySelector('.slash-autocomplete-search').placeholder, 'Search commands and skills…');
  assert.equal(h.doc.querySelectorAll('[role="option"]').length, 3);
});

test('a specialist row is tagged Specialist, shows its name and is found by it; the skills menu leaves it out', (t) => {
  const h = harness(t);
  h.registry.register('/helper-docs', 'Writes the manual', () => {}, { action: 'insert', kind: 'specialist', label: 'Quartermaster <b>' });
  h.button.click();
  h.type('Quartermaster', h.doc.querySelector('.slash-autocomplete-search'));
  const rows = [...h.doc.querySelectorAll('[role="option"]')];
  assert.equal(rows.length, 1);
  assert.deepEqual(['.slash-autocomplete-command', '.slash-autocomplete-copy', '.slash-autocomplete-tag'].map((selector) => rows[0].querySelector(selector).textContent),
    ['/helper-docs', 'Quartermaster <b> — Writes the manual', 'Specialist']);
  h.input.dispatchEvent(new h.dom.window.CustomEvent(autocompleteUtils.SLASH_MENU_EVENT, { cancelable: true, detail: { anchor: h.button, kind: 'skills' } }));
  assert.deepEqual([...h.doc.querySelectorAll('[role="option"] .slash-autocomplete-command')].map((node) => node.textContent), ['/verify']);
});
