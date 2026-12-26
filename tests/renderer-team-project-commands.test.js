'use strict';

// Row 145 C4: the project page's "Commands" section (TEAM_DOCKER_CONTROL_SPEC 3.2, D2 A): "Commands Jenny runs" (Off, Isolated copy, Synced; Synced asks
// first) and "Dependencies" (Prepare dependencies and its line). An admin changes them with the last read revision; everyone else, and every reason outside
// the project (the host's switch, Docker, the owner's download switch), greys the rows and says why in the help's place. Real module over jsdom with a faked
// host, then on the open project page.
// new-test-file: row 145 C4 project Commands section (renderer/team/renderer-team-project-commands.js), a new surface

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { rowsHtml } = require('./helpers/team-project-brain-harness');

const commandsModule = require('../renderer/team/renderer-team-project-commands');
const { openProjects, projectRow, pageSection, region, flush: pageFlush, P2, P1, MAYA } = require('./helpers/team-project-renderer-host');
const { settle } = require('./helpers/team-settings-harness');
const words = require('../renderer/shell/renderer-settings-team-strings');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const flush = async () => { for (let i = 0; i < 12; i += 1) await settle(); };
const EXEC = (over = {}) => ({ enabled: true, allow_dep_prepare: true, state: 'ready', reason: '', ...over });
const DEPS = (over = {}) => ({ state: 'none', prepared_at: null, prepared_by: null, reason: null, ...over });
const settings = (rev, over = {}) => ({ ok: true, settings: { project_id: PROJECT, rev, pulse: { enabled: false, events: [] }, review_mode: 'any_writer', protected_paths: [],
  approval_ttl_ms: 604800000, default_model: null, updated_by: null, updated_at: null, execution_mode: 'off', deps: DEPS(), ...over } });
const refusal = (reason) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason } });
const DEC10 = new Date(2020, 11, 10, 12).getTime();

const HELP = {
  off: 'Off: Jenny cannot run commands in this project.',
  copy: 'Isolated copy: commands work on a throwaway copy of the project. Nothing they change is kept.',
  synced: 'Synced: commands can change this project’s files. Each changed file can be undone from Changes, and protected paths are never changed.',
};
const ADMINS = 'Only jenny-site’s admins can change these.';
const HOST_OFF = 'The team’s owner has not turned on commands on the host (Settings › Team › Project commands).';
const HOST_DOWN = 'Docker is not running on the team’s host, so commands are paused. The team’s owner can start it in Settings › Team on the host PC.';
const HOST_UNKNOWN = 'Jenny could not check whether commands are available on the team’s host.';
const MODE_OFF = 'Turn on commands in this project to prepare its dependencies.';
const DEPS_OFF = 'The team’s owner has not allowed downloading dependencies on the host (Settings › Team › Project commands).';
const CONFIRM = 'Let commands change jenny-site’s files? Jenny’s commands will then change real files in this project, after a person allows each command. Each changed file can be undone from Changes.';

function open(t, { admin = true, settingsOver = {}, execution = EXEC(), answers = {}, name = 'jenny-site', rev = 4 } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const saved = { window: globalThis.window, document: globalThis.document, inventory: globalThis.inventory, jennyI18n: globalThis.jennyI18n };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.jennyI18n = { tag: () => 'en-US' };
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button'), segmentedControl: require('../renderer/inventory/segmented-control'),
    settingsField: require('../renderer/inventory/settings-field'), statusRow: require('../renderer/inventory/status-row') };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const calls = [];
  const answer = { projectSettingsGet: settings(rev, settingsOver), executionStatus: execution ? { ok: true, execution } : refusal('team_unavailable'), ...answers };
  const call = async (method, payload) => {
    calls.push({ method, payload });
    const next = answer[method];
    return typeof next === 'function' ? next(payload) : next;
  };
  const root = dom.window.document.getElementById('root');
  const feeds = new Set();
  let entry = null;
  const hostFeed = { read: () => entry, listen: (fn) => { feeds.add(fn); return () => feeds.delete(fn); } };
  const pushHost = (next) => { entry = next; for (const fn of [...feeds]) fn(); };
  const commands = commandsModule.createCommands({ teamId: TEAM, projectId: PROJECT, call, isAdmin: () => admin, projectName: () => name, nameOf: (id) => ({ member_maya: 'Maya' })[id] || '',
    errorText: (error) => words.errorText(error), hostFeed, onChange: () => { root.innerHTML = rowsHtml(commands.rows()); } });
  t.after(() => commands.dispose());
  root.innerHTML = rowsHtml(commands.rows());
  root.addEventListener('click', (event) => commands.onClick(event));
  root.addEventListener('keydown', (event) => commands.onKeydown(event));
  const q = (selector) => root.querySelector(selector);
  const sentOf = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  return { commands, root, q, calls, sentOf, answer, doc: dom.window.document, win: dom.window, feeds, pushHost };
}
const option = (h, mode) => h.q('[data-commands-mode] [data-value="' + mode + '"]');
const checked = (h) => [...h.root.querySelectorAll('[data-commands-mode] .inv-segmented-option')].filter((el) => el.getAttribute('aria-checked') === 'true').map((el) => el.dataset.value);
const help = (h, id) => h.q('#' + id).firstChild.textContent;
const modeHelp = (h) => help(h, 'teamProjectCommandsHelp');
const depsHelp = (h) => help(h, 'teamProjectDepsHelp');
const prepare = (h) => h.q('[data-project-action="commands-prepare"]');
const line = (h) => { const el = h.q('.team-relay-state .inv-status-row'); return el ? [el.dataset.statusTone, el.textContent] : null; };
const rows = (h) => [...h.root.querySelectorAll('.settings-field--row')];
const notes = (h) => [...h.root.querySelectorAll('.team-set-note')].map((el) => el.textContent);
const confirmBlock = (h, s) => { const m = h.doc.querySelector('[data-step-modal]'); return s ? (m ? m.querySelector(s) : null) : m; };
const key = (h, el, name) => el.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: name, bubbles: true }));

test('the three-way control shows the saved mode and its own help for each of the three modes', async (t) => {
  for (const mode of ['off', 'copy', 'synced']) {
    const h = open(t, { settingsOver: { execution_mode: mode } });
    await flush();
    assert.equal(h.q('h4.team-sec-quiet').textContent, 'Commands');
    assert.equal(h.q('.team-page__fact').textContent, 'Jenny can run commands in this project, such as its tests, in a locked box on the team’s host PC with no internet. A person allows every command, every time.');
    assert.deepEqual([...h.root.querySelectorAll('[data-commands-mode] .inv-segmented-option')].map((el) => el.textContent), ['Off', 'Isolated copy', 'Synced']);
    assert.equal(h.q('[data-commands-mode]').getAttribute('aria-label'), 'Commands Jenny runs');
    assert.deepEqual(checked(h), [mode], mode);
    assert.equal(modeHelp(h), HELP[mode]);
    assert.equal(h.q('[data-commands-mode]').getAttribute('aria-describedby'), 'teamProjectCommandsHelp');
    assert.equal(rows(h)[0].classList.contains('settings-field--unavailable'), false, 'nothing greyed');
  }
});

test('choosing Isolated copy sends projectExecutionSet with expected_rev and shows the answer', async (t) => {
  const h = open(t, { rev: 4, answers: { projectExecutionSet: settings(5, { execution_mode: 'copy' }) } });
  await flush();
  option(h, 'copy').click();
  await flush();
  assert.deepEqual(h.sentOf('projectExecutionSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 4, mode: 'copy' }]);
  assert.equal(confirmBlock(h), null, 'a narrowing or middle choice never asks');
  assert.deepEqual(checked(h), ['copy']);
  assert.equal(modeHelp(h), HELP.copy);
  assert.equal(h.doc.activeElement, option(h, 'copy'), 'the focus is on the control that was used');
});

test('choosing Synced opens the modal with the focus on Cancel; Cancel leaves the mode and sends nothing; Use Synced sends mode synced', async (t) => {
  const h = open(t, { settingsOver: { execution_mode: 'copy' }, answers: { projectExecutionSet: settings(5, { execution_mode: 'synced' }) } });
  await flush();
  option(h, 'synced').click();
  assert.equal(h.q('.team-set-confirm'), null);
  assert.ok(confirmBlock(h, '[role="dialog"][aria-modal="true"]'));
  assert.equal(confirmBlock(h, '.inv-step-modal-summary').textContent, CONFIRM);
  assert.deepEqual([...confirmBlock(h).querySelectorAll('button')].map((b) => b.textContent), ['Cancel', 'Use Synced']);
  assert.equal(h.doc.activeElement.dataset.stepModalAction, 'cancel', 'the focus is on Cancel');
  assert.deepEqual(checked(h), ['copy'], 'the control still shows the saved mode');
  assert.deepEqual(h.sentOf('projectExecutionSet'), []);
  confirmBlock(h, '[data-step-modal-action="cancel"]').click();
  assert.equal(confirmBlock(h), null);
  assert.deepEqual([checked(h), h.sentOf('projectExecutionSet').length, h.doc.activeElement], [['copy'], 0, option(h, 'copy')], 'Cancel: same mode, no call, the focus on the control');
  option(h, 'synced').click();
  key(h, h.doc.activeElement, 'Escape');
  assert.deepEqual([confirmBlock(h), checked(h), h.sentOf('projectExecutionSet').length, h.doc.activeElement], [null, ['copy'], 0, option(h, 'copy')], 'Escape closes it the same way');
  option(h, 'synced').click();
  confirmBlock(h, '[data-step-modal-action="synced"]').click();
  await flush();
  assert.deepEqual(h.sentOf('projectExecutionSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 4, mode: 'synced' }]);
  assert.deepEqual([confirmBlock(h), checked(h), modeHelp(h)], [null, ['synced'], HELP.synced]);
});

test('Off is always selectable for an admin, even while the host is off; Isolated copy and Synced are not', async (t) => {
  const h = open(t, { execution: EXEC({ enabled: false, state: 'disabled' }), settingsOver: { execution_mode: 'copy' }, answers: { projectExecutionSet: settings(5, { execution_mode: 'off' }) } });
  await flush();
  assert.deepEqual(checked(h), ['copy'], 'the saved value stays visible');
  assert.deepEqual(['off', 'copy', 'synced'].map((mode) => option(h, mode).disabled), [false, true, true]);
  option(h, 'synced').click();
  assert.equal(confirmBlock(h), null, 'a disabled option opens nothing');
  option(h, 'off').click();
  await flush();
  assert.deepEqual(h.sentOf('projectExecutionSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 4, mode: 'off' }]);
  assert.deepEqual(checked(h), ['off']);
});

test('a writer sees both rows greyed with the admins sentence, their saved values visible and no way to send a call', async (t) => {
  const h = open(t, { admin: false, settingsOver: { execution_mode: 'synced', deps: DEPS({ state: 'ready', prepared_at: Date.now(), prepared_by: 'member_maya' }) } });
  await flush();
  assert.deepEqual(rows(h).map((row) => row.classList.contains('settings-field--unavailable')), [true, true]);
  assert.deepEqual([modeHelp(h), depsHelp(h)], [ADMINS, ADMINS]);
  assert.deepEqual(checked(h), ['synced']);
  assert.equal(h.q('[data-commands-mode]').getAttribute('aria-disabled'), 'true');
  assert.equal(prepare(h).disabled, true);
  assert.equal(prepare(h).textContent, 'Prepare again');
  option(h, 'off').click();
  prepare(h).click();
  await flush();
  assert.deepEqual([h.sentOf('projectExecutionSet'), h.sentOf('projectEnvPrepare')], [[], []]);
});

test('a member who is not an admin reads that commands are paused while the host has them off, never "On"', async (t) => {
  for (const admin of [true, false]) {
    const now = async (execution) => {
      const h = open(t, { admin, execution, settingsOver: { execution_mode: 'synced' } });
      await flush();
      return h.commands.rows().commands.now;
    };
    assert.equal(await now(EXEC({ enabled: false, state: 'disabled' })), 'Off on the host'); // the long reason is in the opened row
    assert.equal(await now(EXEC()), 'On, and they can change this project’s files');
  }
});

test('each reason outside the project greys both rows with its own sentence, and keeps the saved values', async (t) => {
  const cases = [
    ['the owner has commands off', EXEC({ enabled: false, state: 'disabled' }), HOST_OFF],
    ['Docker is not running', EXEC({ state: 'unavailable', reason: 'docker_missing' }), HOST_DOWN],
    ['a command did not shut down cleanly', EXEC({ state: 'recovery-required' }), HOST_DOWN],
    ['the host cannot be asked', null, HOST_UNKNOWN],
  ];
  for (const [label, execution, sentence] of cases) {
    const h = open(t, { execution, settingsOver: { execution_mode: 'copy', deps: DEPS({ state: 'ready', prepared_at: Date.now(), prepared_by: 'member_maya' }) } });
    await flush();
    assert.deepEqual(rows(h).map((row) => row.classList.contains('settings-field--unavailable')), [true, true], label);
    assert.deepEqual([modeHelp(h), depsHelp(h)], [sentence, sentence], label);
    assert.deepEqual(checked(h), ['copy'], label);
    assert.equal(prepare(h).disabled, true, label);
    assert.equal(h.q('#teamProjectCommandsHelp').classList.contains('settings-field-reason'), true, label);
  }
});

test('the host’s status comes from the push as well: a new word redraws the rows and auto-closes Synced when unavailable', async (t) => {
  const h = open(t, { settingsOver: { execution_mode: 'copy' } });
  await flush();
  assert.equal(modeHelp(h), HELP.copy);
  assert.equal(h.feeds.size, 1, 'one listener');
  option(h, 'synced').click();
  assert.ok(confirmBlock(h));
  h.pushHost({ enabled: true, allow_dep_prepare: true, state: 'unavailable', reason: 'docker_missing' });
  assert.equal(modeHelp(h), HOST_DOWN);
  assert.equal(confirmBlock(h), null, 'auto-closes when widen() becomes false');
  h.pushHost({ enabled: true, allow_dep_prepare: true, state: 'ready', reason: '' });
  assert.equal(modeHelp(h), HELP.copy);
  option(h, 'synced').click();
  assert.ok(confirmBlock(h));
  h.commands.dispose();
  assert.equal(confirmBlock(h), null, 'dispose closes open modal');
  assert.equal(h.feeds.size, 0, 'disposed');
});

const NAMED = { prepared_at: DEC10, prepared_by: 'member_maya' };
const STATES = [
  ['never prepared', {}, { label: 'Prepare dependencies', disabled: false, help: null, line: null }],
  ['commands off in the project', { execution_mode: 'off' }, { label: 'Prepare dependencies', disabled: true, help: MODE_OFF, line: null }],
  ['the owner has not allowed downloads', { execution_mode: 'copy' }, { label: 'Prepare dependencies', disabled: true, help: DEPS_OFF, line: null }, { allow_dep_prepare: false }],
  ['running', { deps: DEPS({ state: 'running' }) }, { label: 'Preparing…', disabled: true, help: null,
    line: ['default', 'Downloading the packages this project lists. This can take up to 5 minutes; you can leave this page.'] }],
  ['ready', { deps: DEPS({ state: 'ready', ...NAMED }) }, { label: 'Prepare again', disabled: false, help: null,
    line: ['success', 'Ready. Prepared Dec 10, 2020 by Maya, and it matches the project’s current package lists.'] }],
  ['out of date', { deps: DEPS({ state: 'stale', ...NAMED }) }, { label: 'Prepare again', disabled: false, help: null,
    line: ['warning', 'The package lists changed after Maya prepared them on Dec 10, 2020. Prepare again so commands use the new packages.'] }],
  ['failed with an earlier set', { deps: DEPS({ state: 'failed', reason: 'team_dep_pip_failed', ...NAMED }) }, { label: 'Try again', disabled: false, help: null,
    line: ['warning', 'Could not prepare: a Python package has no ready-built version for the host, or could not be downloaded. Nothing was changed, and the set prepared on Dec 10, 2020 is still in use.'] }],
  ['failed with no earlier set', { deps: DEPS({ state: 'failed', reason: 'team_dep_timeout' }) }, { label: 'Try again', disabled: false, help: null,
    line: ['warning', 'Could not prepare: it took longer than 5 minutes. Prepare again to use dependencies.'] }],
];

test('each Dependencies state gives its button label, its disabled state and its line', async (t) => {
  for (const [label, over, want, exec] of STATES) {
    const h = open(t, { settingsOver: { execution_mode: 'copy', ...over }, execution: EXEC(exec || {}) });
    await flush();
    assert.equal(h.q('[data-settings-field="teamProjectDepsRow"] .settings-field-title').textContent, 'Dependencies', label);
    assert.equal(prepare(h).textContent, want.label, label);
    assert.equal(prepare(h).disabled, want.disabled, label);
    assert.deepEqual(line(h), want.line, label);
    const reason = want.help !== null;
    assert.equal(rows(h)[1].classList.contains('settings-field--unavailable'), reason, label);
    assert.equal(depsHelp(h), reason ? want.help : 'Downloads the packages this project lists (package-lock.json, requirements.txt) to the team’s host, so tests can run without the internet. It reads those lists only, never the project’s code.', label);
    assert.equal(prepare(h).getAttribute('aria-description'), reason ? want.help : null, label);
  }
});

test('the failed line names each reason word in its own sentence and falls back to a generic one', async (t) => {
  const SAID = { team_dep_npm_failed: 'the npm packages could not be installed.', team_dep_too_large: 'the packages are larger than 2 GB together.',
    team_dep_interrupted: 'the host restarted while it was running.', whatever_else: 'something went wrong on the host.' };
  for (const [reason, sentence] of Object.entries(SAID)) {
    const h = open(t, { settingsOver: { execution_mode: 'copy', deps: DEPS({ state: 'failed', reason }) } });
    await flush();
    assert.equal(line(h)[1], 'Could not prepare: ' + sentence + ' Prepare again to use dependencies.');
    assert.equal(h.root.textContent.includes(reason), false, 'never the raw word');
  }
});

test('"Ready" and "today at" are only said from the host’s state, with the time of today', async (t) => {
  const h = open(t, { settingsOver: { execution_mode: 'copy', deps: DEPS({ state: 'ready', prepared_at: Date.now(), prepared_by: null }) } });
  await flush();
  assert.match(line(h)[1], /^Ready\. Prepared today at \d{1,2}:\d{2}\s[AP]M by a member, and it matches the project’s current package lists\.$/);
  const none = open(t, { settingsOver: { execution_mode: 'copy' } });
  await flush();
  assert.equal(none.root.textContent.includes('Ready.'), false);
});

test('the button sends projectEnvPrepare and the answer’s running state shows at once', async (t) => {
  const h = open(t, { settingsOver: { execution_mode: 'copy' }, answers: { projectEnvPrepare: { ok: true, deps: DEPS({ state: 'running' }) } } });
  await flush();
  prepare(h).click();
  await flush();
  assert.deepEqual(h.sentOf('projectEnvPrepare'), [{ team_id: TEAM, project_id: PROJECT }]);
  assert.equal(prepare(h).textContent, 'Preparing…');
  assert.equal(prepare(h).disabled, true);
  assert.equal(line(h)[0], 'default');
});

test('each refusal shows its own sentence, never the raw reason word; an unknown word gets the generic sentence', async (t) => {
  const REFUSED = {
    team_execution_off: HOST_OFF, team_execution_unavailable: HOST_DOWN, team_dep_prepare_off: DEPS_OFF,
    team_dep_busy: 'Another download is running on the host. Try again when it has finished.',
    team_dep_no_manifests: 'This project has no package-lock.json or requirements.txt in its top folder or one folder below it, so there is nothing to download.',
    team_dep_manifest_ambiguous: 'More than one folder in this project has package files. Keep one, or move its package files to the project’s top folder.',
    team_dep_manifest_invalid: 'One of this project’s package lists is not a plain file, so it was not read.',
    team_dep_manifests_too_large: 'This project’s package lists are larger than 2 MB together.',
  };
  for (const [reason, sentence] of Object.entries(REFUSED)) {
    const h = open(t, { settingsOver: { execution_mode: 'copy' }, answers: { projectEnvPrepare: refusal(reason) } });
    await flush();
    prepare(h).click();
    await flush();
    assert.deepEqual(notes(h), [sentence], reason);
    assert.equal(h.root.textContent.includes(reason), false, reason);
  }
  const odd = open(t, { settingsOver: { execution_mode: 'copy' }, answers: { projectEnvPrepare: refusal('team_dep_new_thing') } });
  await flush();
  prepare(odd).click();
  await flush();
  assert.deepEqual(notes(odd), ['Something went wrong (CMP-HOST-0001).']);
  const mode = open(t, { answers: { projectExecutionSet: refusal('team_execution_off') } });
  await flush();
  option(mode, 'copy').click();
  await flush();
  assert.deepEqual([notes(mode), checked(mode)], [[HOST_OFF], ['off']], 'a refused mode change says why and the control shows the saved mode');
});

test('a settings conflict reads again and says so', async (t) => {
  const h = open(t, { rev: 4, answers: { projectExecutionSet: refusal('team_settings_conflict') } });
  await flush();
  h.commands.refresh();
  const before = h.sentOf('projectSettingsGet').length;
  option(h, 'copy').click();
  await flush();
  assert.deepEqual(notes(h), ['Someone changed this just now. Try again.']);
  assert.equal(h.sentOf('projectSettingsGet').length > before, true, 'read again');
});

test('the arrow keys move through the three modes and choose, like the control', async (t) => {
  const h = open(t, { settingsOver: { execution_mode: 'copy' }, answers: { projectExecutionSet: (p) => settings(5, { execution_mode: p.mode }) } });
  await flush();
  key(h, option(h, 'copy'), 'ArrowLeft');
  await flush();
  assert.deepEqual([h.sentOf('projectExecutionSet').map((p) => p.mode), checked(h)], [['off'], ['off']]);
  key(h, option(h, 'off'), 'End');
  await flush();
  assert.equal(h.sentOf('projectExecutionSet').length, 1, 'Synced by key asks first, as a click does');
  assert.ok(confirmBlock(h));
});

// ------------------------------------------------------------------ on the open project page

async function openPage(t, { id = P2, settingsFn = null, exec = EXEC(), answers = {} } = {}) {
  const opened = await openProjects({ answers: { projectSettingsGet: settingsFn || (() => ({ ...settings(4, { execution_mode: 'copy' }), settings: { ...settings(4).settings, project_id: id, execution_mode: 'copy' } })),
    executionStatus: { ok: true, execution: exec }, ...answers } });
  t.after(opened.h.restore);
  projectRow(opened.h, id).click();
  await pageFlush();
  region(opened.h).querySelector('.team-page-switch [data-value="settings"]').click();
  await pageFlush();
  return opened;
}
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();

test('on the page: Commands is real, the retired placeholder is gone, and the project’s saved mode reads from its settings', async (t) => {
  const { h } = await openPage(t);
  const section = pageSection(h, 'commands');
  const all = text(region(h));
  for (const gone of ['Not in this version yet', 'Let Jenny run commands in this project']) assert.equal(all.includes(gone), false, gone);
  assert.deepEqual(['off', 'copy', 'synced'].filter((m) => section.querySelector('[data-value="' + m + '"]').getAttribute('aria-checked') === 'true'), ['copy']);
  assert.equal(text(section.querySelector('#teamProjectCommandsHelp')), HELP.copy);
  assert.equal(h.sent('executionStatus').length, 1, 'the host is asked once when the page opens');
  assert.equal(require('../renderer/team/renderer-team-project-home').commandsHtml, undefined);
});

test('on the page: the Synced modal keeps the saved segment selected, survives a redraw, and Escape restores focus', async (t) => {
  const { h, push } = await openPage(t);
  const section = () => pageSection(h, 'commands');
  section().querySelector('[data-value="synced"]').click();
  await pageFlush();
  assert.equal(section().querySelector('.team-set-confirm'), null);
  assert.equal(section().querySelector('[data-value="copy"]').getAttribute('aria-checked'), 'true', 'saved mode stays selected while modal is open');
  assert.equal(section().querySelector('[data-value="synced"]').getAttribute('aria-checked'), 'false');
  assert.equal(text(h.modal('.inv-step-modal-summary')).startsWith('Let commands change palette-tools’s files?'), true);
  assert.equal(h.window.document.activeElement.dataset.stepModalAction, 'cancel');
  push({ kind: 'settings_changed', project_id: P2, rev: 5 });
  await pageFlush();
  push({ kind: 'projects_changed' });
  await pageFlush();
  assert.ok(h.modal('[role="dialog"]'), 'still open after the redraws');
  assert.equal(h.window.document.activeElement.dataset.stepModalAction, 'cancel', 'the focus is still on Cancel');
  h.window.document.activeElement.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await pageFlush();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, section().querySelector('[data-value="copy"]'));
  assert.equal(h.sent('projectExecutionSet').length, 0);
});

test('on the page: a settings push redraws the Dependencies row from running to ready', async (t) => {
  let deps = DEPS({ state: 'running' });
  const { h, push } = await openPage(t, { settingsFn: () => { const s = settings(4, { execution_mode: 'copy', deps }); s.settings.project_id = P2; return s; } });
  const section = () => pageSection(h, 'deps');
  assert.equal(text(section().querySelector('[data-project-action="commands-prepare"]')), 'Preparing…');
  deps = DEPS({ state: 'ready', prepared_at: Date.now(), prepared_by: MAYA });
  push({ kind: 'settings_changed', project_id: P2, rev: 5 });
  await pageFlush();
  assert.equal(text(section().querySelector('[data-project-action="commands-prepare"]')), 'Prepare again');
  assert.match(text(section().querySelector('.team-relay-state')), /^Ready\. Prepared today at .+ by Maya, and it matches/);
});

test('on the page: a writer sees the rows greyed with the admins sentence', async (t) => {
  const { h } = await openPage(t, { id: P1 });
  const section = pageSection(h, 'commands');
  assert.deepEqual([...section.querySelectorAll('.settings-field--row'), ...pageSection(h, 'deps').querySelectorAll('.settings-field--row')].map((row) => row.classList.contains('settings-field--unavailable')), [true, true]);
  assert.equal(section.querySelector('#teamProjectCommandsHelp').firstChild.textContent, ADMINS);
});
