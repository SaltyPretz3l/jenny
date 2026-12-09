'use strict';
// new-test-file: new surface, the Workspace status-bar item "Setup: n missing" (renderer-ide-setup-status.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const setupStatus = require('../renderer/features/renderer-ide-setup-status');

const tool = (id, extra) => ({ id, kind: 'k', found: false, where: '', version: '', source: '', needs: '', uses: false, ...extra });
const answer = (tools, project) => ({ ok: true, enabled: true, project: project || { open: true, name: 'app' }, tools });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('statusView counts the tools the project uses that are not found', () => {
  const view = setupStatus.statusView(answer([
    tool('pyright', { uses: true }), tool('debugpy', { uses: true }), tool('node', { uses: true, found: true }), tool('clangd'),
  ]));
  assert.deepEqual(view, { text: 'Setup: 2 missing', title: 'Tools this project can use that are not on this PC', count: 2 });
});

test('statusView is null with no project, nothing missing, a failed or switched-off check, or no data', () => {
  const tools = [tool('pyright', { uses: true })];
  assert.equal(setupStatus.statusView(null), null);
  assert.equal(setupStatus.statusView(undefined), null);
  assert.equal(setupStatus.statusView({ ok: false, code: 'unavailable' }), null);
  assert.equal(setupStatus.statusView({ ...answer(tools), enabled: false }), null);
  assert.equal(setupStatus.statusView(answer(tools, { open: false, name: '' })), null);
  assert.equal(setupStatus.statusView(answer([tool('pyright', { uses: true, found: true }), tool('clangd')])), null, 'only used tools count');
  assert.equal(setupStatus.statusView(answer([])), null);
  assert.equal(setupStatus.statusView({ ok: true, enabled: true, project: { open: true }, tools: 'x' }), null);
});

test('refresh asks once, stores the view and tells the bar; an error means no item', async () => {
  let changes = 0;
  let next = answer([tool('pyright', { uses: true })]);
  const item = setupStatus.createSetupStatus({ api: { describe: async () => next }, onChange: () => { changes += 1; } });
  assert.equal(item.getStatus(), null);
  await item.refresh();
  assert.equal(item.getStatus().text, 'Setup: 1 missing');
  assert.equal(changes, 1);
  next = Promise.reject(new Error('boom'));
  next.catch(() => {});
  await item.refresh();
  assert.equal(item.getStatus(), null);
  assert.equal(changes, 2);
  const none = setupStatus.createSetupStatus({ api: null, onChange: () => { changes += 1; } });
  await none.refresh();
  assert.equal(none.getStatus(), null);
});

test('a stale answer is ignored, and a disposed item stays quiet', async () => {
  const waiting = [];
  let changes = 0;
  const item = setupStatus.createSetupStatus({
    api: { describe: () => new Promise((resolve) => { waiting.push(resolve); }) },
    onChange: () => { changes += 1; },
  });
  const first = item.refresh();
  const second = item.refresh();
  waiting[1](answer([tool('pyright', { uses: true }), tool('debugpy', { uses: true })]));
  await second;
  waiting[0](answer([tool('pyright', { uses: true })]));
  await first;
  assert.equal(item.getStatus().count, 2);
  assert.equal(changes, 1);
  const third = item.refresh();
  item.dispose();
  waiting[2](answer([tool('pyright', { uses: true })]));
  await third;
  assert.equal(changes, 1);
});

test('getStatus asks again when the project folder changes, and not at all with no folder', async () => {
  let root = '';
  let calls = 0;
  const item = setupStatus.createSetupStatus({
    api: { describe: async () => { calls += 1; return answer([tool('pyright', { uses: true })]); } },
    getRootKey: () => root,
    onChange: () => {},
  });
  assert.equal(item.getStatus(), null);
  assert.equal(calls, 0, 'no project: nothing is asked');
  root = 'C:\\one';
  assert.equal(item.getStatus(), null);
  await flush();
  assert.equal(calls, 1);
  assert.equal(item.getStatus().count, 1);
  assert.equal(item.getStatus().count, 1);
  assert.equal(calls, 1, 'the same folder is not asked twice');
  root = 'C:\\two';
  assert.equal(item.getStatus(), null, 'the old answer is not about the new folder');
  await flush();
  assert.equal(calls, 2);
});

test('open asks the Settings group to take focus (when loaded) and then opens the editor settings', () => {
  const order = [];
  const previous = globalThis.rendererSettingsEditorSetup;
  globalThis.rendererSettingsEditorSetup = { requestFocus: () => order.push('focus') };
  try {
    const item = setupStatus.createSetupStatus({ api: null, onOpen: () => order.push('open') });
    item.open();
    assert.deepEqual(order, ['focus', 'open']);
  } finally {
    globalThis.rendererSettingsEditorSetup = previous;
  }
  // Settings not loaded yet: the request waits for the group, and the editor settings still open.
  order.length = 0;
  const item = setupStatus.createSetupStatus({ api: null, onOpen: () => order.push('open') });
  item.open();
  assert.deepEqual(order, ['open']);
  assert.equal(setupStatus.takeFocusRequest(), true);
  assert.equal(setupStatus.takeFocusRequest(), false);
});

test('notifyChanged hands the group\'s answer to every live item without asking again, and a disposed item no longer listens', async () => {
  let calls = 0;
  let changes = 0;
  const item = setupStatus.createSetupStatus({ api: { describe: async () => { calls += 1; return answer([]); } }, onChange: () => { changes += 1; } });
  setupStatus.notifyChanged(answer([tool('pyright', { uses: true })]));
  assert.equal(item.getStatus().count, 1);
  assert.equal(calls, 0);
  assert.equal(changes, 1);
  setupStatus.notifyChanged(null);
  assert.equal(item.getStatus(), null);
  item.dispose();
  setupStatus.notifyChanged(answer([tool('pyright', { uses: true })]));
  assert.equal(item.getStatus(), null);
  await flush();
});

test('after a project change the item answer wins over an older one from the Settings group, and Settings is told to ask again', async () => {
  const previous = globalThis.rendererSettingsEditorSetup;
  let invalidated = 0;
  globalThis.rendererSettingsEditorSetup = { invalidate: () => { invalidated += 1; } };
  try {
    let release = null;
    let rootKey = 'a';
    const item = setupStatus.createSetupStatus({
      getRootKey: () => rootKey,
      getApi: () => ({ describe: () => new Promise((resolve) => { release = resolve; }) }),
    });
    assert.equal(item.getStatus(), null);
    assert.equal(invalidated, 1);
    await flush();
    // The group's answer for the project that was open arrives while this item's own question is out.
    setupStatus.notifyChanged(answer([tool('pyright', { uses: true }), tool('debugpy', { uses: true })]));
    assert.equal(item.getStatus(), null);
    release(answer([tool('pyright', { uses: true })]));
    await flush();
    assert.equal(item.getStatus().count, 1);
    rootKey = 'b';
    item.getStatus();
    assert.equal(invalidated, 2);
    item.dispose();
  } finally {
    globalThis.rendererSettingsEditorSetup = previous;
  }
});
