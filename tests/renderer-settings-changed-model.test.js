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
    assert.deepEqual(model.buildRecentChangesModel(bad), { entries: [], days: [], count: 0 });
  }
});

test('buildRecentChangesModel groups by day, words values, and enables Put back only while current value matches after', () => {
  const currentValues = {
    defaultRunModeSelect: 'auto',
    modelStartupLoadToggle: true,
    appearancePaletteSelect: 'obsidian',
  };
  const now = new Date(2026, 11, 17, 15, 0, 0);
  const todayAt = new Date(2026, 11, 17, 14, 2, 0).toISOString();
  const yesterdayAt = new Date(2026, 11, 16, 18, 20, 0).toISOString();
  const earlierAt = new Date(2026, 11, 9, 11, 5, 0).toISOString();
  const rawEntries = [
    { id: 'e1', at: todayAt, settingId: 'defaultRunModeSelect', before: 'ask', after: 'auto', who: 'you' },
    { id: 'e2', at: todayAt, settingId: 'modelStartupLoadToggle', before: true, after: false, who: 'jenny' },
    { id: 'e3', at: yesterdayAt, settingId: 'appearancePaletteSelect', before: 'slate', after: 'obsidian', who: 'put_back' },
    { id: 'e4', at: earlierAt, settingId: 'defaultRunModeSelect', before: 'plan', after: 'auto', who: 'reset' },
    { id: 'e5', at: earlierAt, settingId: 'unknownSettingId', before: 1, after: 2, who: 'you' },
  ];
  const recent = model.buildRecentChangesModel({
    rawEntries,
    getDescriptor: (id) => descriptors.getSettingDescriptor(id),
    readValue: (d) => ({ known: true, value: currentValues[d.id] }),
    reasonFor: () => '',
    pageOf: (d) => d.sectionId,
    pageOrder: ['permissions', 'models', 'appearance'],
    pageLabel: (id) => id,
    labelOf: (d) => d.id,
    describeValue: descriptors.describeSettingDefaultValue,
    words: { on: 'On', off: 'Off' },
    now,
    use24HourTime: true,
    localeTag: 'en-US',
    dayLabels: { today: 'Today', yesterday: 'Yesterday' },
  });
  assert.equal(recent.count, 4, 'unknown descriptor is skipped');
  assert.deepEqual(recent.days.map((d) => d.dayLabel), ['Today', 'Yesterday', 'December 9']);
  assert.equal(recent.entries[0].beforeText, 'Ask');
  assert.equal(recent.entries[0].afterText, 'Auto');
  assert.equal(recent.entries[0].canPutBack, true, 'current value still holds after');
  assert.equal(recent.entries[1].beforeText, 'On');
  assert.equal(recent.entries[1].afterText, 'Off');
  assert.equal(recent.entries[1].canPutBack, false, 'current value moved on from false to true');
  assert.equal(recent.entries[2].canPutBack, false, 'put_back entries never offer Put back');
  assert.equal(recent.entries[3].canPutBack, true, 'reset entries can be put back while value holds');
});

test('buildRecentChangesModel formats null defaults and noMeta enums, and disables Put back when truncated or custom bundle', () => {
  const now = new Date(2026, 11, 17, 15, 0, 0);
  const at = now.toISOString();
  const recent = model.buildRecentChangesModel({
    rawEntries: [
      { id: 'n1', at, settingId: 'advancedTuningField-tokenBudgetWarningRatio', before: null, after: 0.75, who: 'you' },
      { id: 'n2', at, settingId: 'commandSandboxMode', before: 'copy', after: 'synced', who: 'you' },
      { id: 'n3', at, settingId: 'compactionPromptField', before: 'truncated', after: '', who: 'you', truncated: true },
      { id: 'n4', at, settingId: 'appearanceThemeBundleSelect', before: 'custom', after: 'jenny-default', who: 'you' },
    ],
    getDescriptor: (id) => descriptors.getSettingDescriptor(id),
    readValue: (d) => ({
      known: true,
      value: d.id === 'compactionPromptField' ? '' : d.id === 'appearanceThemeBundleSelect' ? 'jenny-default' : d.id === 'commandSandboxMode' ? 'synced' : 0.75,
    }),
    reasonFor: () => '',
    pageOf: (d) => d.sectionId,
    pageOrder: ['advanced', 'tools', 'context', 'appearance'],
    pageLabel: (id) => id,
    labelOf: (d) => d.id,
    describeValue: descriptors.describeSettingDefaultValue,
    words: { on: 'On', off: 'Off' },
    now,
    use24HourTime: true,
    localeTag: 'en-US',
    dayLabels: { today: 'Today', yesterday: 'Yesterday' },
  });
  assert.equal(recent.entries[0].beforeText, 'Auto', 'null renders its defaultLabel');
  assert.equal(recent.entries[1].beforeText, 'Isolated copy', 'noMeta enum renders its human label');
  assert.equal(recent.entries[1].afterText, 'Synced workspace');
  assert.equal(recent.entries[2].canPutBack, false, 'truncated entries disable Put back');
  assert.equal(recent.entries[3].canPutBack, false, 'custom theme bundle disables Put back');
});

test('row 261: with the 24-hour setting off a change time follows the system format', () => {
  const at = new Date(2026, 11, 17, 14, 2, 0);
  const label = (use24HourTime, localeTag) => model.buildRecentChangesModel({
    rawEntries: [{ id: 't1', at: at.toISOString(), settingId: 'commandSandboxMode', before: 'copy', after: 'synced', who: 'you' }],
    getDescriptor: (id) => descriptors.getSettingDescriptor(id),
    readValue: () => ({ known: true, value: 'synced' }),
    pageOf: (d) => d.sectionId,
    pageOrder: ['tools'],
    describeValue: descriptors.describeSettingDefaultValue,
    now: at,
    use24HourTime,
    localeTag,
  }).entries[0].timeLabel;
  const expected = (localeTag, extra) => new Intl.DateTimeFormat(localeTag, { hour: '2-digit', minute: '2-digit', ...extra }).format(at);
  for (const localeTag of ['en-US', 'de-DE']) {
    assert.equal(label(false, localeTag), expected(localeTag, {}), `${localeTag} off`);
    assert.equal(label(true, localeTag), expected(localeTag, { hourCycle: 'h23' }), `${localeTag} on`);
  }
});
