'use strict';

// new-test-file: new module renderer-settings-changed-model.js
const test = require('node:test');
const assert = require('node:assert/strict');

const descriptors = require('../renderer/shell/renderer-settings-field-descriptors.js');
const model = require('../renderer/shell/renderer-settings-changed-model.js');

const all = descriptors.listSettingDescriptors();
const WORDS = { on: 'On', off: 'Off' };
const ALL_PAGES = Array.from(new Set(all.map((d) => d.sectionId)));

function build(overrides, extra) {
  const values = overrides || {};
  return model.buildChangedModel(Object.assign({
    descriptors: all,
    readValue: (d) => ({ known: true, value: Object.prototype.hasOwnProperty.call(values, d.id) ? values[d.id] : d.default }),
    liveDefault: () => undefined,
    reasonFor: () => '',
    restartOwed: () => false,
    pageOf: (d) => d.sectionId,
    pageOrder: ALL_PAGES,
    pageLabel: (pageId) => 'Page ' + pageId,
    labelOf: (d) => d.id,
    isModified: descriptors.isSettingModified,
    describeValue: descriptors.describeSettingDefaultValue,
    words: WORDS,
  }, extra || {}));
}

test('nothing changed: every record read at its default lists nothing', () => {
  const result = build({}, {});
  assert.equal(result.count, 0);
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.groups, []);
  assert.equal(result.resettable, 0);
});

test('a choice lists the default and the current choice by name', () => {
  const result = build({ defaultRunModeSelect: 'auto' });
  assert.equal(result.count, 1);
  const entry = result.entries[0];
  assert.equal(entry.id, 'defaultRunModeSelect');
  assert.equal(entry.defaultText, 'Ask');
  assert.equal(entry.valueText, 'Auto');
  assert.equal(entry.typed, false);
  assert.equal(entry.descriptor, descriptors.getSettingDescriptor('defaultRunModeSelect'));
});

test('a switch uses the caller words', () => {
  const result = build({ modelStartupLoadToggle: false });
  assert.equal(result.count, 1);
  assert.equal(result.entries[0].defaultText, 'On');
  assert.equal(result.entries[0].valueText, 'Off');
});

test('rail order wins over record order', () => {
  const pageOf = (d) => d.sectionId;
  const first = all.findIndex((d) => d.sectionId === 'models' && d.id === 'modelStartupLoadToggle');
  const second = all.findIndex((d) => d.id === 'defaultRunModeSelect');
  assert.ok(first >= 0 && second >= 0);
  const modelsFirst = all[first].sectionId;
  const permsPage = all[second].sectionId;
  const laterInRegistry = first < second ? permsPage : modelsFirst;
  const earlierInRegistry = first < second ? modelsFirst : permsPage;
  const result = build(
    { modelStartupLoadToggle: false, defaultRunModeSelect: 'auto' },
    { pageOf, pageOrder: [laterInRegistry, earlierInRegistry] },
  );
  assert.equal(result.count, 2);
  const expectedFirst = laterInRegistry === permsPage ? 'defaultRunModeSelect' : 'modelStartupLoadToggle';
  assert.equal(result.entries[0].id, expectedFirst);
  assert.deepEqual(result.groups.map((g) => g.page), [laterInRegistry, earlierInRegistry]);
  assert.deepEqual(result.groups.map((g) => g.label), ['Page ' + laterInRegistry, 'Page ' + earlierInRegistry]);
  assert.equal(result.groups[0].entries.length, 1);
});

test('a record with no default words is never listed', () => {
  const result = build({ editorLspProgramCppField: 'clangd-18' });
  assert.equal(result.count, 0);
});

test('a page missing from pageOrder is skipped', () => {
  const result = build(
    { modelStartupLoadToggle: false, defaultRunModeSelect: 'auto' },
    { pageOrder: ALL_PAGES.filter((id) => id !== 'permissions') },
  );
  assert.deepEqual(result.entries.map((e) => e.id), ['modelStartupLoadToggle']);
});

test('an unreadable store skips its record, and a throwing read skips only that record', () => {
  const values = { modelStartupLoadToggle: false, defaultRunModeSelect: 'auto' };
  const unknown = build(values, {
    readValue: (d) => (d.id === 'defaultRunModeSelect' ? { known: false } : { known: true, value: Object.prototype.hasOwnProperty.call(values, d.id) ? values[d.id] : d.default }),
  });
  assert.deepEqual(unknown.entries.map((e) => e.id), ['modelStartupLoadToggle']);
  const throwing = build(values, {
    readValue: (d) => {
      if (d.id === 'defaultRunModeSelect') throw new Error('store gone');
      return { known: true, value: Object.prototype.hasOwnProperty.call(values, d.id) ? values[d.id] : d.default };
    },
  });
  assert.deepEqual(throwing.entries.map((e) => e.id), ['modelStartupLoadToggle']);
});

test('a limit is listed only once the running app reports its default', () => {
  const values = { runtime_limit_local_runnable_turns: 2 };
  const without = build(values, { liveDefault: () => undefined });
  assert.equal(without.count, 0);
  const withLive = build(values, { liveDefault: (d) => (d.id === 'runtime_limit_local_runnable_turns' ? 1 : undefined) });
  assert.equal(withLive.count, 1);
  assert.equal(withLive.entries[0].defaultText, '1');
  assert.equal(withLive.entries[0].valueText, '2');
  assert.equal(withLive.entries[0].liveDefault, 1);
});

test('reason and restart pass through and resettable counts entries without a reason', () => {
  const result = build(
    { modelStartupLoadToggle: false, defaultRunModeSelect: 'auto' },
    {
      reasonFor: (d) => (d.id === 'defaultRunModeSelect' ? '  Locked by policy  ' : ''),
      restartOwed: (d) => d.id === 'modelStartupLoadToggle',
    },
  );
  const byId = Object.fromEntries(result.entries.map((e) => [e.id, e]));
  assert.equal(byId.defaultRunModeSelect.reason, 'Locked by policy');
  assert.equal(byId.defaultRunModeSelect.restart, false);
  assert.equal(byId.modelStartupLoadToggle.reason, '');
  assert.equal(byId.modelStartupLoadToggle.restart, true);
  assert.equal(result.count, 2);
  assert.equal(result.resettable, 1);
});

test('formatChangedText: header, typed text stand-in, and the choice line', () => {
  const result = build(
    { defaultRunModeSelect: 'auto', compactionPromptField: 'my own prompt text' },
    { pageLabel: (pageId) => (pageId === 'permissions' ? 'Permissions' : 'Page ' + pageId) },
  );
  const typed = result.entries.find((e) => e.id === 'compactionPromptField');
  assert.ok(typed && typed.typed);
  const text = model.formatChangedText(result, { header: 'Changed settings', typedText: '(text you typed)' });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Changed settings');
  assert.equal(lines.length, 3);
  assert.ok(lines.includes('Permissions > defaultRunModeSelect: Ask → Auto'));
  assert.ok(lines.some((line) => line.endsWith(': None → (text you typed)')));
  assert.ok(!text.includes('my own prompt text'));
  assert.ok(!text.endsWith('\n'));
});

test('bad input yields an empty model', () => {
  for (const bad of [undefined, null, {}, { descriptors: 'x' }]) {
    assert.deepEqual(model.buildChangedModel(bad), { entries: [], groups: [], count: 0, resettable: 0 });
  }
});
