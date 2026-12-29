'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const descriptors = require('../renderer/shell/renderer-settings-field-descriptors.js');
const fieldCopy = require('../renderer/shell/renderer-settings-field-copy.js');
const registry = require('../renderer/shell/renderer-settings-section-registry.js');
const schema = require('../shared/engine-tuning-schema.js');

const all = descriptors.listSettingDescriptors();

test('every descriptor names a registry section, a unique control id, a persistence owner and resolvable copy', () => {
  const sectionIds = new Set(registry.getSettingsSections().map((section) => section.id));
  const controlIds = new Map();
  assert.ok(all.length >= 90, `expected the full preference table, got ${all.length}`);
  for (const descriptor of all) {
    assert.ok(sectionIds.has(descriptor.sectionId), `${descriptor.id}: section "${descriptor.sectionId}" is not a registry section`);
    assert.ok(descriptors.KINDS.includes(descriptor.kind), `${descriptor.id}: kind`);
    assert.ok(descriptor.adapterId && descriptor.key, `${descriptor.id}: adapterId + key`);
    for (const controlId of [descriptor.controlId]) {
      assert.equal(controlIds.get(controlId), undefined, `${descriptor.id}: control id "${controlId}" already used by ${controlIds.get(controlId)}`);
      controlIds.set(controlId, descriptor.id);
    }
    if (typeof descriptor.copy === 'string') {
      const entry = fieldCopy.getSettingsFieldCopy(descriptor.copy.slice('field-copy:'.length));
      assert.ok(entry && entry.label, `${descriptor.id}: field-copy reference "${descriptor.copy}" does not resolve`);
      assert.equal(entry.sectionId, descriptor.sectionId, `${descriptor.id}: copy section must match`);
    } else {
      assert.ok(descriptor.copy.label.trim(), `${descriptor.id}: inline copy needs a label`);
    }
    assert.equal(descriptors.getSettingDescriptorByControlId(descriptor.controlId), descriptor);
  }
});

test('the control follows the value type unless an override states its reason', () => {
  for (const descriptor of all) {
    const derived = descriptors.resolveControlKind(descriptor);
    if (descriptor.control !== derived) {
      assert.ok(descriptor.controlReason, `${descriptor.id}: control "${descriptor.control}" differs from "${derived}" without a reason`);
    }
    if (descriptor.kind === 'boolean') assert.equal(descriptor.control, 'toggle', `${descriptor.id}: booleans are toggles, never Off/On selects`);
  }
  assert.equal(descriptors.resolveControlKind({ kind: 'enum', options: [{ value: 'a' }, { value: 'b' }] }), 'segmented');
  assert.equal(descriptors.resolveControlKind({ kind: 'enum', options: [1, 2, 3, 4, 5].map((value) => ({ value })) }), 'select');
  assert.equal(descriptors.resolveControlKind({ kind: 'enum', options: 'source:palettes' }), 'select');
  assert.equal(descriptors.resolveControlKind({ kind: 'optionalInteger' }), 'optionalNumber');
});

test('the Off/On selects and the personality search ghost are gone; the 24-hour row is a toggle', () => {
  assert.equal(descriptors.getSettingDescriptor('use24HourTime').control, 'toggle');
  assert.equal(descriptors.getSettingDescriptor('use24HourTime').controlId, 'use24HourTimeToggle');
  assert.equal(fieldCopy.getSettingsFieldCopy('use24HourTimeSelect'), null);
  assert.equal(fieldCopy.getSettingsFieldCopy('personalityResetButton'), null);
  assert.equal(descriptors.getSettingDescriptor('unattendedGuardMinutesInput').control, 'choice');
  assert.equal(descriptors.getSettingDescriptor('homeContextualTipsToggle'), null, 'the contextual-tips control is retired (checkpoint 1, D2)');
});

test('row 257 1E: Wake Jenny when helpers finish is a Chat toggle on chatUi, on by default, with its copy', () => {
  const descriptor = descriptors.getSettingDescriptor('helpersWakeJennyToggle');
  assert.equal(descriptor.sectionId, 'chat');
  assert.equal(descriptor.adapterId, 'chatUi');
  assert.equal(descriptor.key, 'helpersWakeJenny');
  assert.equal(descriptor.control, 'toggle');
  assert.equal(descriptor.default, true);
  assert.equal(descriptor.enabledWhen, '', 'no descriptor flag condition: the Chat mount greys the row with its reason while the helper flags are off (row 257 2H)');
  assert.equal(descriptor.copy.label, 'Wake Jenny when helpers finish');
  assert.equal(descriptor.copy.description, 'When a background helper finishes, Jenny reads its result and replies. Turn off to have results wait for your next message.');
  assert.equal(descriptors.normalizeSettingValue(descriptor, false), false);
  assert.equal(descriptors.normalizeSettingValue(descriptor, true), true);
  assert.ok(descriptors.listDescriptorCopyEntries().some((entry) => entry.id === 'helpersWakeJennyToggle'), 'search reaches the row');
});

test('row 257 3D: Let Jenny resume helpers is a Chat toggle on chatUi, on by default, with its copy and search keywords', () => {
  const descriptor = descriptors.getSettingDescriptor('helpersModelResumeToggle');
  assert.equal(descriptor.sectionId, 'chat');
  assert.equal(descriptor.adapterId, 'chatUi');
  assert.equal(descriptor.key, 'helpersModelResume');
  assert.equal(descriptor.control, 'toggle');
  assert.equal(descriptor.default, true);
  assert.equal(descriptor.copy.label, 'Let Jenny resume helpers');
  assert.equal(descriptor.copy.description, 'Jenny can continue one of its finished helpers where it left off instead of starting over. Turn off to have Jenny always start new helpers.');
  assert.deepEqual(descriptor.copy.keywords, ['helpers', 'resume', 'continue', 'subagents']);
  assert.equal(descriptors.normalizeSettingValue(descriptor, false), false);
  assert.equal(descriptors.normalizeSettingValue(descriptor, true), true);
  assert.ok(descriptors.listDescriptorCopyEntries().some((entry) => entry.id === 'helpersModelResumeToggle'), 'search reaches the row');
});

test('rows 257 Wave 6 and 286: the helper message, web and command switches sit on chatUi, on by default, and search reaches them', () => {
  for (const [id, key, label] of [['helpersMessageToggle', 'helpersMessage', 'Let helpers message each other'],
    ['helpersWebToggle', 'helpersWeb', 'Let helpers use the web'], ['helpersCommandsToggle', 'helpersCommands', 'Let helpers run commands']]) {
    const descriptor = descriptors.getSettingDescriptor(id);
    assert.deepEqual([descriptor.sectionId, descriptor.adapterId, descriptor.key, descriptor.control, descriptor.default, descriptor.copy.label],
      ['chat', 'chatUi', key, 'toggle', true, label]);
    assert.equal(descriptors.normalizeSettingValue(descriptor, false), false, id);
    assert.ok(descriptors.listDescriptorCopyEntries().some((entry) => entry.id === id), `search reaches ${id}`);
  }
});

test('hydration normalizes without clamping and preserves zero, Off and Auto', () => {
  const cap = descriptors.getSettingDescriptor('autoApproveStreakCapInput');
  assert.equal(descriptors.normalizeSettingValue(cap, 10001), 1000, 'out of range falls back to the default, never clamps');
  assert.equal(descriptors.normalizeSettingValue(cap, 0), 0, 'zero is a value, not a missing one');
  assert.equal(descriptors.normalizeSettingValue(cap, '7'), 1000, 'strings are not numbers');
  const guard = descriptors.getSettingDescriptor('unattendedGuardMinutesInput');
  assert.equal(descriptors.normalizeSettingValue(guard, 0), 0, 'Off survives');
  assert.equal(descriptors.normalizeSettingValue(guard, 45), 45);
  assert.equal(descriptors.normalizeSettingValue(guard, 1000), 0);
  const mode = descriptors.getSettingDescriptor('safetyModeSelect');
  assert.equal(descriptors.normalizeSettingValue(mode, 'bogus'), 'normal');
  assert.equal(descriptors.normalizeSettingValue(mode, 'strict'), 'strict');
  const flag = descriptors.getSettingDescriptor('notificationsSoundToggle');
  assert.equal(descriptors.normalizeSettingValue(flag, 'yes'), false);
  assert.equal(descriptors.normalizeSettingValue(flag, true), true);
  const ratio = descriptors.getSettingDescriptor('advancedTuningField-tokenBudgetWarningRatio');
  assert.equal(descriptors.normalizeSettingValue(ratio, null), null, 'Auto stays Auto');
  assert.equal(descriptors.normalizeSettingValue(ratio, 0.5), 0.5);
});

test('edits validate and are rejected with a field error, never coerced', () => {
  const cap = descriptors.getSettingDescriptor('autoApproveStreakCapInput');
  assert.deepEqual(descriptors.validateSettingValue(cap, 75), { ok: true, value: 75 });
  assert.deepEqual(descriptors.validateSettingValue(cap, 1000), { ok: true, value: 1000 });
  const tooBig = descriptors.validateSettingValue(cap, 10001);
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /1 to 10000/);
  assert.equal(descriptors.validateSettingValue(cap, 7.5).ok, false, 'integers reject fractions');
  assert.equal(descriptors.validateSettingValue(cap, NaN).ok, false);
  const ratio = descriptors.getSettingDescriptor('advancedTuningField-tokenBudgetWarningRatio');
  assert.deepEqual(descriptors.validateSettingValue(ratio, 0.85), { ok: true, value: 0.85 });
  assert.match(descriptors.validateSettingValue(ratio, 2).error, /10 to 99/);
  const mode = descriptors.getSettingDescriptor('safetyModeSelect');
  assert.equal(descriptors.validateSettingValue(mode, 'lenient').ok, false);
  const guard = descriptors.getSettingDescriptor('unattendedGuardMinutesInput');
  assert.deepEqual(descriptors.validateSettingValue(guard, 0), { ok: true, value: 0 });
  assert.equal(descriptors.validateSettingValue(guard, 121).ok, false);
});

test('Modified and the default meta follow the owner semantics', () => {
  const cap = descriptors.getSettingDescriptor('autoApproveStreakCapInput');
  assert.equal(descriptors.isSettingModified(cap, 1000), false);
  assert.equal(descriptors.isSettingModified(cap, 0), true);
  assert.equal(descriptors.describeSettingDefaultValue(cap), '1000');
  const auto = descriptors.getSettingDescriptor('advancedTuningField-tokenBudgetWarningRatio');
  assert.equal(descriptors.isSettingModified(auto, null), false, 'no override means not modified');
  assert.equal(descriptors.isSettingModified(auto, 0.7), true, 'an override present means modified');
  assert.equal(descriptors.describeSettingDefaultValue(auto), 'Auto');
  assert.equal(descriptors.getSettingDescriptor('advancedTuningField-maxBudgetUsd'), null);
  assert.equal(descriptors.describeSettingDefaultValue(descriptors.getSettingDescriptor('advancedTuningField-maxToolsPerTurn')), 'No limit');
  assert.equal(descriptors.describeSettingDefaultValue(descriptors.getSettingDescriptor('advancedTuningField-maxLoopWallSeconds')), 'No limit');
  assert.equal(descriptors.describeSettingDefaultValue(descriptors.getSettingDescriptor('advancedTuningField-maxSubAgentConcurrency')), '1', 'a number stays a number');
  assert.equal(descriptors.describeSettingDefaultValue(descriptors.getSettingDescriptor('safetyModeSelect')), 'Normal', 'enum defaults show the option label');
  assert.equal(descriptors.describeSettingDefaultValue(descriptors.getSettingDescriptor('notificationsSoundToggle')), '', 'booleans carry no meta');
  const limit = descriptors.getSettingDescriptor('runtime_limit_local_runnable_turns');
  assert.equal(descriptors.describeSettingDefaultValue(limit), '', 'an adapter-sourced default is unknown until hydrated');
  assert.equal(descriptors.describeSettingDefaultValue(limit, 4), '4');
  assert.equal(descriptors.isSettingModified(limit, 9), false, 'the adapter decides');
});

test('Advanced search stubs mirror the engine-tuning schema while taking display units and copy from the page', () => {
  const retired = ['maxLoopIterations', 'tokenBudgetReservedForSummary', 'tokenBudgetToolOverhead', 'tokenBudgetAutoCompactRatio', 'maxBudgetUsd'];
  for (const key of retired) assert.equal(descriptors.getSettingDescriptor('advancedTuningField-' + key), null);
  for (const field of schema.ENGINE_TUNING_FIELDS.filter(field => !retired.includes(field.key))) {
    const stub = descriptors.getSettingDescriptor('advancedTuningField-' + field.key);
    assert.ok(stub, `${field.key}: stub missing`);
    assert.equal(stub.searchOnly, true);
    assert.equal(stub.sectionId, 'advanced');
    assert.equal(stub.default, field.default, `${field.key}: default`);
    assert.equal(stub.validation.min, field.min, `${field.key}: min`);
    assert.equal(stub.validation.max, field.max, `${field.key}: max`);
    assert.equal(stub.validation.step, field.step, `${field.key}: step`);
    const units = { seconds: 'sec', calls: '', rounds: '', agents: '', bytes: 'KB', ratio: '%' };
    assert.equal(stub.presentation.unit, field.key === 'maxLoopWallSeconds' ? 'min' : (units[field.unit] ?? field.unit));
    assert.equal(stub.kind, field.type === 'number' ? 'decimal' : 'integer', `${field.key}: kind follows the schema type`);
    assert.deepEqual(stub.presentation.presets.map(pick => pick.value), field.presets.map(pick => pick.value));
    assert.ok(stub.copy.label);
  }
  const stubs = descriptors.listSettingDescriptors({ sectionId: 'advanced', searchOnly: true });
  assert.equal(stubs.length, schema.ENGINE_TUNING_FIELDS.length - retired.length + 9, 'engine stubs plus limit stubs');
  assert.equal(descriptors.listSettingDescriptors({ sectionId: 'runtimeLimits' }).length, 0);
  const limit = descriptors.getSettingDescriptor('runtime_limit_resources_tests');
  assert.equal(descriptors.isSettingModified(limit, 4), false, 'adapter-sourced default unknown: never Modified');
  assert.equal(descriptors.isSettingModified(limit, 4, 4), false, 'equal to the live default');
  assert.equal(descriptors.isSettingModified(limit, 6, 4), true, 'differs from the live default');
});

test('the search projection includes every descriptor once and reaches Advanced and Runtime limits', () => {
  const entries = fieldCopy.listSettingsSearchEntries();
  const ids = entries.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length, 'entries are deduplicated by id');
  for (const descriptor of all) {
    assert.ok(ids.includes(descriptor.controlId), `${descriptor.id}: not searchable`);
  }
  const cloud = entries.find((entry) => entry.id === 'advancedTuningField-cloudMaxToolsPerTurn');
  assert.equal(cloud.label, 'Tool calls per reply, Cloud');
  assert.equal(entries.find((entry) => entry.id === 'runtime_limit_resources_tests').sectionId, 'advanced');
  assert.equal(ids.includes('personalityResetButton'), false);
  assert.ok(ids.includes('saveLocalProfileButton'), 'legacy action entries stay searchable');
});

test('defineSettingDescriptor rejects malformed descriptors', () => {
  const base = { sectionId: 'tools', kind: 'integer', default: 1, adapterId: 'x', key: 'k', copy: { label: 'L' } };
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 'autoApproveStreakCapInput' }), /duplicate/);
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 't1', kind: 'float' }), /unknown kind/);
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 't2', control: 'select' }), /controlReason/);
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 't3', default: null }), /defaultLabel/);
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 't4', kind: 'enum' }), /options/);
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 't5', kind: 'optionalInteger' }), /offValue/);
  assert.throws(() => descriptors.defineSettingDescriptor({ ...base, id: 't6', adapterId: '' }), /adapterId/);
  const ok = descriptors.defineSettingDescriptor({ ...base, id: 't7' });
  assert.equal(ok.control, 'number');
  assert.ok(Object.isFrozen(ok));
});


test('row defaults name off states, choices and scaled units without the prefix', () => {
  const guard = descriptors.getSettingDescriptor('unattendedGuardMinutesInput');
  assert.equal(descriptors.describeSettingDefaultValue(guard), 'Never');
  assert.equal(descriptors.describeSettingDefaultValue({ ...guard, default: 60 }), '1 hour');
  assert.equal(descriptors.getSettingDescriptorByControlId('unattendedGuardToggle'), null);
  assert.equal('toggleControlId' in guard, false);
  assert.equal('enableValue' in guard, false);
  assert.equal(descriptors.getSettingDescriptor('contextHistoryScopeSelect'), null, 'the History scope row is retired');
  const scaled = descriptors.defineSettingDescriptor({ id: 'defaultScaled', sectionId: 'tools', kind: 'integer', default: 3600, adapterId: 'test', key: 'time', presentation: { scale: 60, unit: 'min' }, copy: { label: 'Time' } });
  assert.equal(descriptors.describeSettingDefaultValue(scaled), '60 min');
  const ranged = descriptors.defineSettingDescriptor({ id: 'rangeScaled', sectionId: 'tools', kind: 'integer', default: 3600, adapterId: 'test', key: 'range', validation: { min: 60, max: 7200 }, presentation: { scale: 60, unit: 'min' }, copy: { label: 'Range' } });
  assert.match(descriptors.validateSettingValue(ranged, 12000).error, /from 1 to 120\./, 'the range reads in the units the field shows');
  assert.equal(descriptors.getSettingDescriptor('autoApproveStreakCapInput').presentation.scale, 1);
});

// Fresh copies of the descriptor and binding modules built under a stand-in translator,
// the way the app builds them once the catalog has loaded.
function loadWithTranslator(t) {
  const paths = ['../renderer/shell/renderer-settings-field-descriptors.js', '../renderer/shell/renderer-settings-field-binding.js'].map((p) => require.resolve(p));
  const cached = paths.map((p) => require.cache[p]);
  const saved = globalThis.jennyI18n;
  paths.forEach((p) => { delete require.cache[p]; });
  globalThis.jennyI18n = { t };
  try {
    return paths.map((p) => require(p));
  } finally {
    globalThis.jennyI18n = saved;
    paths.forEach((p, i) => { if (cached[i]) require.cache[p] = cached[i]; else delete require.cache[p]; });
  }
}

test('units reach the translators: number boxes, Revert and quick picks show the catalog unit', () => {
  const fill = (d, p) => (p ? String(d).replace(/\{(\w+)\}/g, (m, n) => (n in p ? String(p[n]) : m)) : d);
  const [fresh, binding] = loadWithTranslator((k, d, p) => (k.startsWith('settings.unit.') ? `<${k}>` : fill(d, p)));
  const seconds = fresh.getSettingDescriptor('advancedTuningField-toolsExecutionTimeoutSeconds');
  assert.equal(seconds.presentation.unit, '<settings.unit.sec>');
  const revert = new JSDOM(binding.buildSettingRevertHtml(seconds, 300, {})).window.document.querySelector('[data-setting-revert]');
  assert.equal(revert.getAttribute('data-setting-revert-default'), '120 <settings.unit.sec>');
  assert.equal(fresh.getSettingDescriptor('advancedTuningField-maxLoopWallSeconds').presentation.unit, '<settings.unit.min>');
  assert.equal(fresh.getSettingDescriptor('unattendedGuardMinutesInput').presentation.unit, '<settings.unit.min>');
  assert.equal(fresh.getSettingDescriptor('advancedTuningField-toolsPythonRuntimeMaxMemoryMb').presentation.unit, '<settings.unit.mb>');
  assert.equal(fresh.getSettingDescriptor('advancedTuningField-toolsDatasetMaxSpillGb').presentation.unit, '<settings.unit.gb>');
  const payload = fresh.getSettingDescriptor('advancedTuningField-maxInlinePayloadBytes');
  assert.equal(payload.presentation.unit, '<settings.unit.kb>');
  assert.deepEqual(payload.presentation.presets.map((pick) => pick.label), ['16 <settings.unit.kb>', '64 <settings.unit.kb>', '256 <settings.unit.kb>']);
  assert.equal(fresh.getSettingDescriptor('advancedTuningField-tokenBudgetWarningRatio').presentation.unit, '%');
});

test('every Limits search stub takes its label and help from the page row that shows it', () => {
  const rows = descriptors.LIMITS_PAGE_GROUPS.flatMap((group) => group.rows);
  const lines = rows.flatMap((row) => row.lines.map((line) => [line.tuning ? 'advancedTuningField-' + line.tuning : 'runtime_' + line.limit, row]));
  const stubs = descriptors.listSettingDescriptors({ sectionId: 'advanced', searchOnly: true });
  assert.equal(stubs.length, lines.length, 'one stub per line on the page');
  for (const stub of stubs) {
    const row = (lines.find(([id]) => id === stub.id) || [])[1];
    assert.ok(row, `${stub.id}: no page row shows it`);
    assert.ok(stub.copy.label.startsWith(row.label), `${stub.id}: "${stub.copy.label}" does not start with "${row.label}"`);
    assert.equal(stub.copy.description, row.help, `${stub.id}: description`);
  }
  for (const key of ['maxLoopIterations', 'tokenBudgetAutoCompactRatio', 'tokenBudgetReservedForSummary', 'tokenBudgetToolOverhead', 'maxBudgetUsd']) {
    assert.equal(descriptors.getSettingDescriptor('advancedTuningField-' + key), null, key);
  }
  assert.ok(Object.isFrozen(descriptors.LIMITS_PAGE_GROUPS[0].rows[0].lines[0]));
});

test('row 123 2a-6c: the team notification switch sits with the categories, needs a team, and Settings search finds it', () => {
  const team = descriptors.getSettingDescriptorByControlId('notificationsCategoryTeamToggle');
  assert.deepEqual([team.sectionId, team.adapterId, team.key, team.default, team.enabledWhen], ['notifications', 'windowUi.notifications', 'categories.team', true, 'team']);
  assert.equal(team.copy.label, 'Someone messages you in a team');
  const ids = all.map((d) => d.controlId);
  // Row 175 (D2): Project activity follows the Team row, needs it on, and is the last category, just before the preview.
  const project = descriptors.getSettingDescriptorByControlId('notificationsCategoryTeamProjectToggle');
  assert.deepEqual([project.key, project.default, project.enabledWhen, project.copy.label], ['categories.teamProject', true, 'teamProject', 'Project activity']);
  assert.deepEqual([ids.indexOf('notificationsCategoryTeamToggle') + 1, ids.indexOf('notificationsCategoryTeamProjectToggle') + 1],
    [ids.indexOf('notificationsCategoryTeamProjectToggle'), ids.indexOf('notificationsReplyPreviewToggle')]);
  assert.equal(fieldCopy.listSettingsSearchEntries().find((e) => e.id === 'notificationsCategoryTeamProjectToggle').label, 'Project activity');
  assert.equal(fieldCopy.listSettingsSearchEntries().find((e) => e.id === 'notificationsCategoryTeamToggle').label, 'Someone messages you in a team');
  const preview = descriptors.getSettingDescriptorByControlId('notificationsReplyPreviewToggle');
  const copy = typeof preview.copy === 'string' ? fieldCopy.getSettingsFieldCopy(preview.copy.slice('field-copy:'.length)) : preview.copy;
  assert.equal(copy.label, 'Show the first line of the reply or message');
});

test('the terminal start folder preference has a workspaceIde descriptor that search reaches by its keywords', () => {
  const descriptor = descriptors.getSettingDescriptor('editorTerminalStartFolderField');
  assert.equal(descriptor.adapterId, 'workspaceIde');
  assert.equal(descriptor.key, 'terminalStartFolder');
  assert.equal(descriptor.sectionId, 'editor');
  assert.equal(descriptor.default, '');
  assert.equal(descriptor.validation.maxLength, 512);
  assert.deepEqual([...descriptor.copy.keywords], ['terminal start folder', 'downloads']);
  assert.equal(descriptors.validateSettingValue(descriptor, 'D:\\Installs').ok, true);
  assert.equal(descriptors.validateSettingValue(descriptor, '').ok, true, 'empty means the Downloads folder');
  assert.equal(descriptors.validateSettingValue(descriptor, 'x'.repeat(513)).ok, false);
  assert.ok(fieldCopy.listSettingsSearchEntries().some((entry) => entry.id === descriptor.controlId && entry.keywords.includes('downloads')));
});

test('each language server program has a workspaceIde descriptor that search reaches by its server name', () => {
  const rows = [['editorLspProgramCppField', 'lspProgramCpp', 'clangd'], ['editorLspProgramPythonField', 'lspProgramPython', 'pyright'],
    ['editorLspProgramTypescriptField', 'lspProgramTypescript', 'tsserver'], ['editorLspProgramRustField', 'lspProgramRust', 'rust-analyzer']];
  rows.forEach(([id, key, keyword]) => {
    const descriptor = descriptors.getSettingDescriptor(id);
    assert.deepEqual([descriptor.adapterId, descriptor.key, descriptor.sectionId, descriptor.default], ['workspaceIde', key, 'editor', '']);
    assert.equal(descriptors.validateSettingValue(descriptor, '').ok, true, 'empty means find it automatically');
    assert.equal(descriptors.validateSettingValue(descriptor, 'x'.repeat(1024)).ok, true);
    assert.equal(descriptors.validateSettingValue(descriptor, 'x'.repeat(1025)).ok, false);
    assert.ok(fieldCopy.listSettingsSearchEntries().some((entry) => entry.id === id && entry.keywords.includes(keyword) && entry.keywords.includes('language server')));
  });
});

test('each debug adapter program has a workspaceIde descriptor that search reaches by its adapter name', () => {
  const rows = [['editorDebugAdapterPythonField', 'debugAdapterPython', 'debugpy'], ['editorDebugAdapterLldbField', 'debugAdapterLldb', 'lldb-dap'],
    ['editorDebugAdapterGdbField', 'debugAdapterGdb', 'gdb']];
  rows.forEach(([id, key, keyword]) => {
    const descriptor = descriptors.getSettingDescriptor(id);
    assert.deepEqual([descriptor.adapterId, descriptor.key, descriptor.sectionId, descriptor.default], ['workspaceIde', key, 'editor', '']);
    assert.equal(descriptors.validateSettingValue(descriptor, '').ok, true, 'empty means find it automatically');
    assert.equal(descriptors.validateSettingValue(descriptor, 'x'.repeat(1024)).ok, true);
    assert.equal(descriptors.validateSettingValue(descriptor, 'x'.repeat(1025)).ok, false);
    assert.ok(fieldCopy.listSettingsSearchEntries().some((entry) => entry.id === id && entry.keywords.includes(keyword) && entry.keywords.includes('debugger')));
  });
});

test('the Limits page shows the three data file query limits beside the Python ones (row 238)', () => {
  const rows = (id) => descriptors.LIMITS_PAGE_GROUPS.find((group) => group.id === id).rows.map((row) => row.id);
  assert.deepEqual(rows('timeouts').slice(rows('timeouts').indexOf('pythonRun')).slice(0, 2), ['pythonRun', 'datasetRun']);
  assert.deepEqual(rows('rare').slice(rows('rare').indexOf('pythonMemory')).slice(0, 3), ['pythonMemory', 'datasetMemory', 'datasetSpill']);
  const all = descriptors.LIMITS_PAGE_GROUPS.flatMap((group) => group.rows);
  for (const [id, tuning] of [['datasetRun', 'toolsDatasetTimeoutSeconds'], ['datasetMemory', 'toolsDatasetMaxMemoryMb'], ['datasetSpill', 'toolsDatasetMaxSpillGb']]) {
    const row = all.find((entry) => entry.id === id);
    assert.deepEqual(row.lines.map((line) => ({ ...line })), [{ side: 'both', tuning }]);
    assert.ok(row.label && row.help, id);
    assert.ok(descriptors.getSettingDescriptor('advancedTuningField-' + tuning), `${tuning} has its search stub`);
  }
});

// Row 202 S0: the stated default of every record agrees with what a fresh install gets. Each record's value is read the
// way Settings reads it (the section's adapter, then the binding's registry.read), from a fresh config built by the
// function the main process uses for an empty or absent config file. A mismatch would show a setting as "Modified"
// on a fresh install, and the row 202 "what I've changed" list would name it.
const { normalizeState } = require('../services/shell-config-state.js');
const { buildFeatureStatePayload } = require('../services/feature-settings-service.js');
const { normalizeContextPreferences } = require('../services/backend/context-preferences.js');
const { chatgptModelsEnabled } = require('../services/backend/chatgpt-models-enabled.js');
const settingsSupport = require('../renderer/shell/renderer-settings-support.js');
const toolConfigModel = require('../renderer/shell/renderer-settings-tool-config.js');
const fieldBinding = require('../renderer/shell/renderer-settings-field-binding.js');
const editorSection = require('../renderer/shell/renderer-settings-editor-section.js');
const appearanceModel = require('../shared/appearance-utils.js');
const ideState = require('../renderer/features/renderer-ide-state.js');
const { withGlobals, makeContainer } = require('./helpers/settings-editor-section-harness');

// Records whose default is only known live (defaultSource 'adapter': the runtime hands Settings the default through
// `liveDefault`), so no static value exists to compare. The test requires this list to be exactly those records.
const SKIPPED_LIVE_DEFAULT = Object.freeze({
  'runtime_limit_local_runnable_turns': 'default comes from the runtime through liveDefault',
  'runtime_limit_cloud_runnable_turns': 'default comes from the runtime through liveDefault',
  'runtime_limit_local_inference_requests': 'default comes from the runtime through liveDefault',
  'runtime_limit_cloud_inference_requests': 'default comes from the runtime through liveDefault',
  'runtime_limit_local_descendants': 'default comes from the runtime through liveDefault',
  'runtime_limit_cloud_descendants': 'default comes from the runtime through liveDefault',
  'runtime_limit_resources_tool_operations': 'default comes from the runtime through liveDefault',
  'runtime_limit_resources_native_processes': 'default comes from the runtime through liveDefault',
  'runtime_limit_resources_tests': 'default comes from the runtime through liveDefault',
});

// Disagreements that are not a plain wrong number: neither side is changed here. Each entry says why.
const KNOWN_DISAGREEMENTS = Object.freeze({});

// What each adapter's read() hands the binding on a fresh install, one function per adapter id.
// The workspaceIde adapter is not here: the test binds the real editor section for it.
function freshAdapterReaders(fresh) {
  const features = settingsSupport.normalizeFeatureState(buildFeatureStatePayload({
    shellConfigService: { getState: () => fresh, getWorkspaceRootStatus: () => ({ state: 'missing', message: '' }) },
    backendService: null, env: {}, platform: 'win32',
  }));
  const tools = features.tools || {};
  const toolConfig = Object.fromEntries(toolConfigModel.getToolConfigFieldsForRender(features)
    .map((field) => [field.key, Object.prototype.hasOwnProperty.call(tools, field.key) ? tools[field.key] === true : field.default]));
  const context = normalizeContextPreferences({});
  const stored = appearanceModel.loadAppearancePreferences({ getItem: () => null }); // an empty store
  const chatUiKeys = ['use24HourTime', 'helpersWakeJenny', 'helpersModelResume', 'helpersWrite', 'helpersWeb', 'helpersCommands', 'helpersMessage', 'specialistMemoryReview', 'drawingInstructions', 'defaultRunMode', 'uiLanguage', 'safetyMode', 'unattendedGuardMinutes', 'autoApproveStreakCap', 'digestQuietStart', 'digestQuietEnd'];
  return {
    chatUi: () => ({ ...fresh.chatUi, ...Object.fromEntries(chatUiKeys.map((key) => [key, fresh[key]])) }),
    features: () => ({ ...features, toolConfig }),
    commandSandbox: () => ({ enabled: fresh.commandSandbox.enabled === true }),
    commandSandboxMode: () => ({ mode: fresh.commandSandbox.mode === 'synced' ? 'synced' : 'copy' }),
    engines: () => ({ ...fresh.localEngines }),
    cloudModels: () => ({ chatgptEnabled: chatgptModelsEnabled({ getState: () => fresh }) }),
    runtimePreferences: () => ({ contextPreferences: { includePersonality: context.include_personality, includeMemory: context.include_memory, memoryOptOut: context.memory_opt_out } }),
    compactionTuning: () => ({ customPrompt: String(fresh.compactionTuning.customPrompt || '') }),
    skills: () => ({ userEnabled: fresh.skills.userEnabled === true, projectEnabled: fresh.skills.projectEnabled === true, autoIndex: fresh.skills.autoIndex }),
    // The appearance store is renderer-local (no main-process normalizer): loading an empty store is the fresh value.
    appearance: () => ({ ...stored, composerHoloId: stored.composerHoloId !== 'off', themeBundleId: appearanceModel.detectActiveThemeBundle(stored)?.id || 'custom' }),
    performance: () => ({ show_counter: fresh.performanceTelemetry.showCounter, gpu_warnings_enabled: fresh.performanceTelemetry.gpuWarningsEnabled }),
    windowUi: () => ({ appZoomPercent: Number(fresh.windowUi.appZoomPercent) || 110 }),
    'windowUi.notifications': () => fresh.windowUi.notifications,
    home: () => ({ captureMode: fresh.home.scratchpad.settings.captureMode, globalCapture: fresh.home.scratchpad.settings.globalCapture !== false }),
    offline: () => ({ localOnly: fresh.offlineIntelligence.mode === 'local_only' }),
    memory: () => features.memory,
    // No override on a fresh install; the schema default is what the page then shows.
    engineTuning: () => Object.fromEntries(schema.ENGINE_TUNING_FIELDS.map((field) => [field.key, fresh.engineTuning[field.key] ?? field.default])),
  };
}

// Reads every record the way the binding does: registry.read(descriptor) over the adapter's fresh read().
function readFreshValues() {
  const fresh = normalizeState({}, { isFreshProfile: true });
  const readers = freshAdapterReaders(fresh);
  const registry = fieldBinding.createSettingsAdapterRegistry();
  Object.keys(readers).forEach((id) => registry.register({
    id, mode: 'patch', optimistic: false, read: readers[id], normalize: (value) => value,
    write: () => {}, ack: () => {}, apply: () => {},
  }));
  const dom = makeContainer().dom;
  const values = new Map();
  return withGlobals(() => {
    const prevWindow = globalThis.window;
    globalThis.window = dom.window;
    dom.window.jennyShell = { workspaceIde: { getState: async () => ({}) } };
    try {
      // The real editor section registers the workspaceIde adapter (and its dev container record) on the shared registry.
      const state = { ui: { ide: { ...fresh.workspaceIde.preferences } } };
      editorSection.bindEditorSection({ container: dom.window.document.getElementById('host'), state, renderSettings: () => {}, registerListener: () => true });
      const ide = fieldBinding.sharedRegistryFor(state, 'workspaceIde').registry;
      // The records at load, plus the editor records the section adds when it binds; earlier cases define throwaway ones.
      const records = all.concat(descriptors.listSettingDescriptors({ adapterId: 'workspaceIde' }).filter((d) => !all.includes(d)));
      records.forEach((descriptor) => {
        if (descriptor.defaultSource === 'adapter') return;
        const owner = descriptor.adapterId === 'workspaceIde' ? ide : registry;
        values.set(descriptor.id, owner.has(descriptor.adapterId) ? owner.read(descriptor) : { unreadable: true });
      });
      return { records, values };
    } finally {
      globalThis.window = prevWindow;
    }
  });
}

test('row 202 S0: every checkable record\'s stated default is the value a fresh install gets', () => {
  const { records, values } = readFreshValues();
  const liveDefault = records.filter((d) => d.defaultSource === 'adapter').map((d) => d.id).sort();
  assert.deepEqual(Object.keys(SKIPPED_LIVE_DEFAULT).sort(), liveDefault, 'the skip list is exactly the records whose default is only known live');
  const disagreements = new Map();
  let checked = 0;
  for (const descriptor of records) {
    if (SKIPPED_LIVE_DEFAULT[descriptor.id]) continue;
    const fromConfig = values.get(descriptor.id);
    assert.ok(!(fromConfig && fromConfig.unreadable), `${descriptor.id}: no reader for adapter "${descriptor.adapterId}"; add one or list the record with a reason`);
    checked += 1;
    if (descriptors.isSettingModified(descriptor, fromConfig)) {
      disagreements.set(descriptor.id, `${descriptor.id}: stated default ${JSON.stringify(descriptor.default)}, normalizer ${JSON.stringify(fromConfig)}`);
    }
  }
  assert.equal(checked + Object.keys(SKIPPED_LIVE_DEFAULT).length, records.length, 'every record is checked or skipped');
  for (const id of Object.keys(KNOWN_DISAGREEMENTS)) assert.ok(disagreements.has(id), `${id}: listed as a known disagreement but it now agrees; remove it`);
  const unexpected = [...disagreements].filter(([id]) => !KNOWN_DISAGREEMENTS[id]).map(([, message]) => message);
  assert.deepEqual(unexpected, [], `stated defaults the fresh config does not give:\n${unexpected.join('\n')}`);
});
