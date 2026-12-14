'use strict';

// new-test-file: Settings > Team's "Project commands" group (row 145 E1, spec section 3.1) is a new module with its own
// surface (renderer-settings-team-execution.js); the files, section and strings tests sit near the line cap. The group:
// its place on the owner's page, each state of the host's command status, the turn-on confirm, the calls, Force local,
// the stopped server, the read-only projects list, a pushed status and a refused call. Real modules over the shared team
// harness; the host's answers are faked.

const test = require('node:test');
const assert = require('node:assert/strict');
const { TEAM, flush, snapshot, hostState, harness, pushed } = require('./helpers/team-settings-harness');

const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const OFF = { enabled: false, allow_dep_prepare: false, state: 'disabled', reason: null };
const on = (state, reason = null, more = {}) => ({ enabled: true, allow_dep_prepare: false, state, reason, ...more });
const STORAGE = { preset: 'standard', pending: false };

const COPY = 'When a member asks in a project’s conversation, Jenny can run commands there, such as the project’s tests. They run in a locked box on this PC (it needs Docker), with no internet, on a copy of the project’s files.';
const HELP = 'A person has to allow every command, every time; nothing is ever always allowed. Each project’s admin still turns commands on for their own project.';
const DEPS_HELP = 'A project’s admin can have this PC download the packages that project lists (npm and Python), so its tests can run. This is the only step that uses the internet. It reads the package lists, never the project’s code, and runs no install scripts.';
const DEPS_REASON = 'Turn on “Let Jenny run commands in team projects” to change this.';
const NO_DOCKER = 'Docker is not running on this PC. Install Docker Desktop, start it, then press Check again.';
const CONFIRM = 'Turn on project commands? Jenny will be able to run commands in a locked box on this PC, once a project’s admin turns them on for that project and a person allows each one. The box has no internet and reaches nothing on this PC except a copy of that project’s files.';

async function ownerPage(t, execution, { host = {}, answers = {}, teams = [snapshot()] } = {}) {
  const h = harness({ host: hostState({ file_tools: { on: false, state: 'off', reason: null }, storage: STORAGE, ...host }), teams, answers: { executionStatus: () => ({ ok: true, execution }), ...answers } });
  t.after(h.restore);
  await flush();
  await flush();
  return h;
}
const group = (h) => h.q('[data-team-group="commands"]');
const line = (h) => { const el = group(h).querySelector('.team-relay-state'); return el ? text(el.querySelector('.inv-status-row-message') || el) : null; };
const lineTone = (h) => { const el = group(h).querySelector('.team-relay-state .inv-status-row'); return el ? el.getAttribute('data-status-tone') : null; };
const button = (h) => { const el = group(h).querySelector('[data-team-action="exec-retry"]'); return el ? text(el) : null; };
const toggle = (h, id) => h.q('#' + id);
const checked = (h, id = 'teamExec') => toggle(h, id).getAttribute('aria-checked');
const disabled = (h, id = 'teamExec') => { const el = toggle(h, id); return el.disabled === true || el.getAttribute('aria-disabled') === 'true'; };
// The help or the reason a row shows (the replaced help stays in a screen-reader-only span beside a reason).
const help = (h, id = 'teamExecHelp') => { const el = h.q('#' + id).cloneNode(true); el.querySelectorAll('.settings-field-help-original').forEach((n) => n.remove()); return text(el); };
const rowUnavailable = (h, id) => h.q('[data-settings-field="' + id + '"]').classList.contains('settings-field--unavailable');

test('the group sits after Project storage on the owner\'s page, with its heading, copy and two titled rows', async (t) => {
  const h = await ownerPage(t, OFF);
  const headings = h.headings();
  assert.equal(headings.indexOf('Project commands'), headings.indexOf('Project storage') + 1, headings.join('|'));
  assert.equal(text(group(h).querySelector('.settings-group-copy')), COPY);
  assert.equal(text(h.q('#teamExecTitle')), 'Let Jenny run commands in team projects');
  assert.equal(text(h.q('#teamExecDepsTitle')), 'Let project admins download dependencies');
  assert.equal(h.sent('executionSet').length, 0, 'nothing is set by drawing');
  assert.deepEqual(h.sent('executionStatus').map((c) => c.payload), [{ team_id: TEAM }], 'one read when the page shows');
});

// The nine states of section 3.1: [name, execution, checked, disabled, row 1 help or reason, line, tone, button].
const STATES = [
  ['off, Docker fine', OFF, 'false', false, HELP, null, null, null],
  ['off, no Docker', { ...OFF, state: 'unavailable', reason: 'docker_missing' }, 'false', true, NO_DOCKER, null, null, 'Check again'],
  ['off, Docker unavailable (same sentence)', { ...OFF, state: 'unavailable', reason: 'docker_unavailable' }, 'false', true, NO_DOCKER, null, null, 'Check again'],
  ['off, the PC cannot run it', { ...OFF, state: 'unavailable', reason: 'platform_unsupported' }, 'false', true,
    'This PC cannot run the command box: its Docker uses a kind of processor the box is not built for. It needs a 64-bit Intel, AMD or ARM computer.', null, null, null],
  ['off, the team runs inside a container', { ...OFF, state: 'unavailable', reason: 'team_host_in_container' }, 'false', true,
    'This team runs inside a container, which cannot start the command box. Run the team from the Jenny desktop app to use commands.', null, null, null],
  ['getting ready', on('preparing'), 'true', true, HELP, 'Getting the command box ready. The first time can take a few minutes.', 'default', null],
  ['on and ready', on('ready'), 'true', false, HELP, 'On and ready.', 'success', null],
  ['on, Docker stopped later', on('unavailable', 'docker_missing'), 'true', false, HELP,
    'On, but Docker is not running on this PC. Start Docker, then press Check again. Until then nobody can run commands; chats and file tools keep working.', 'warning', 'Check again'],
  ['on, needs a clean-up', on('recovery-required'), 'true', false, HELP,
    'A command did not shut down cleanly, so nothing else runs yet.', 'warning', 'Clean up and check again'],
];
for (const [name, execution, isChecked, isDisabled, said, lineText, tone, label] of STATES) {
  test('state: ' + name, async (t) => {
    const h = await ownerPage(t, execution);
    assert.equal(checked(h), isChecked);
    assert.equal(disabled(h), isDisabled);
    assert.equal(help(h), said);
    assert.equal(rowUnavailable(h, 'teamExecRow'), said !== HELP, 'a reason greys the row');
    assert.equal(line(h), lineText);
    assert.equal(lineTone(h), tone);
    assert.equal(button(h), label);
    assert.equal(group(h).querySelector('.team-set-confirm'), null);
  });
}

test('state: turning on asks first, with focus on Cancel; Cancel sends nothing; Turn on sends enabled: true', async (t) => {
  const h = await ownerPage(t, OFF, { answers: { executionSet: (p) => ({ ok: true, execution: { ...OFF, enabled: p.enabled, state: 'preparing' } }) } });
  h.q('#teamExec').click();
  await flush();
  const ask = group(h).querySelector('.team-set-confirm');
  assert.equal(text(ask.querySelector('p')), CONFIRM);
  assert.deepEqual([...ask.querySelectorAll('button')].map(text), ['Turn on', 'Cancel']);
  assert.equal(h.window.document.activeElement, ask.querySelector('[data-team-action="confirm-cancel"]'), 'focus starts on Cancel');
  assert.equal(h.sent('executionSet').length, 0, 'asked, not done');
  ask.querySelector('[data-team-action="confirm-cancel"]').click();
  await flush();
  assert.equal(group(h).querySelector('.team-set-confirm'), null);
  assert.equal(h.window.document.activeElement, h.q('#teamExec'), 'Cancel gives focus back to the switch');
  assert.equal(h.sent('executionSet').length, 0);
  h.q('#teamExec').click();
  await flush();
  group(h).querySelector('[data-team-action="exec-confirm-on"]').click();
  await flush();
  assert.deepEqual(h.sent('executionSet').map((c) => c.payload), [{ team_id: TEAM, enabled: true }]);
  assert.equal(group(h).querySelector('.team-set-confirm'), null, 'an answer closes the question');
  assert.equal(checked(h), 'true', 'the page redraws from the answer');
  assert.equal(line(h), 'Getting the command box ready. The first time can take a few minutes.');
});

test('Escape closes the question and returns focus to the switch that opened it', async (t) => {
  const h = await ownerPage(t, OFF);
  h.q('#teamExec').click();
  await flush();
  const cancel = group(h).querySelector('[data-team-action="confirm-cancel"]');
  cancel.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.equal(group(h).querySelector('.team-set-confirm'), null);
  assert.equal(h.window.document.activeElement, h.q('#teamExec'));
  assert.equal(h.sent('executionSet').length, 0);
});

test('an open question and its focus survive a redraw from a pushed status', async (t) => {
  const h = await ownerPage(t, OFF);
  h.q('#teamExec').click();
  await flush();
  h.listeners.state({ teams: [snapshot()], executions: { [TEAM]: { ...OFF, state: 'disabled', allow_dep_prepare: false } } });
  await flush();
  assert.ok(group(h).querySelector('.team-set-confirm'), 'the question stays');
  assert.equal(h.window.document.activeElement.getAttribute('data-team-action'), 'confirm-cancel');
});

test('turning off asks nothing and sends at once', async (t) => {
  const h = await ownerPage(t, on('ready'), { answers: { executionSet: (p) => ({ ok: true, execution: { ...OFF, enabled: p.enabled } }) } });
  h.q('#teamExec').click();
  await flush();
  assert.deepEqual(h.sent('executionSet').map((c) => c.payload), [{ team_id: TEAM, enabled: false }]);
  assert.equal(group(h).querySelector('.team-set-confirm'), null);
  assert.equal(checked(h), 'false');
});

test('row 2 is greyed with the "Turn on" reason while row 1 is off, and works once it is on', async (t) => {
  const off = await ownerPage(t, OFF);
  assert.equal(disabled(off, 'teamExecDeps'), true);
  assert.equal(checked(off, 'teamExecDeps'), 'false');
  assert.equal(help(off, 'teamExecDepsHelp'), DEPS_REASON);
  assert.equal(rowUnavailable(off, 'teamExecDepsRow'), true);
  off.restore();
  const h = await ownerPage(t, on('ready'), { answers: { executionSet: (p) => ({ ok: true, execution: on('ready', null, { allow_dep_prepare: p.allow_dep_prepare }) }) } });
  assert.equal(disabled(h, 'teamExecDeps'), false);
  assert.equal(help(h, 'teamExecDepsHelp'), DEPS_HELP);
  h.q('#teamExecDeps').click();
  await flush();
  assert.deepEqual(h.sent('executionSet').map((c) => c.payload), [{ team_id: TEAM, allow_dep_prepare: true }]);
  assert.equal(checked(h, 'teamExecDeps'), 'true');
});

test('Check again and Clean up and check again send retry: true and redraw from the answer', async (t) => {
  let answer = on('unavailable', 'docker_missing');
  const h = await ownerPage(t, answer, { answers: { executionStatus: () => ({ ok: true, execution: answer }), executionSet: () => ({ ok: true, execution: on('recovery-required') }) } });
  group(h).querySelector('[data-team-action="exec-retry"]').click();
  await flush();
  assert.deepEqual(h.sent('executionSet').map((c) => c.payload), [{ team_id: TEAM, retry: true }]);
  assert.equal(button(h), 'Clean up and check again');
  answer = on('ready');
  group(h).querySelector('[data-team-action="exec-retry"]').click();
  await flush();
  assert.equal(h.sent('executionSet').length, 2);
  assert.deepEqual(h.sent('executionSet')[1].payload, { team_id: TEAM, retry: true });
});

test('an off row with no Docker offers Check again under the row, and it sends retry: true', async (t) => {
  const h = await ownerPage(t, { ...OFF, state: 'unavailable', reason: 'docker_missing' }, { answers: { executionSet: () => ({ ok: true, execution: OFF }) } });
  h.q('#teamExec').click();
  await flush();
  assert.equal(h.sent('executionSet').length, 0, 'a greyed switch does nothing');
  assert.equal(group(h).querySelector('.team-set-confirm'), null);
  group(h).querySelector('[data-team-action="exec-retry"]').click();
  await flush();
  assert.deepEqual(h.sent('executionSet').map((c) => c.payload), [{ team_id: TEAM, retry: true }]);
  assert.equal(checked(h), 'false');
  assert.equal(disabled(h), false, 'the answer\'s state is drawn');
});

test('other reason words say their own sentence; an unknown word says the generic one and is never shown raw', async (t) => {
  const said = new Map([
    ['docker_local_daemon_required', 'Docker on this PC is set to a remote machine. Jenny needs Docker running on this PC.'],
    ['docker_linux_cgroup_v2_required', 'This PC’s Docker uses an older resource-limits mode the command box cannot use (it needs cgroup v2).'],
    ['a_reason_nobody_knows', 'Jenny could not start the command box.'],
  ]);
  for (const [reason, sentence] of said) {
    const h = await ownerPage(t, { ...OFF, state: 'unavailable', reason });
    assert.equal(help(h), sentence, reason);
    assert.equal(button(h), 'Check again', reason + ' can be checked again');
    assert.equal(h.container.innerHTML.includes(reason), false, reason + ' is not in the page');
    h.restore();
  }
});

test('an on switch stays usable in the stopped-Docker state, so it can be turned off', async (t) => {
  const h = await ownerPage(t, on('unavailable', 'docker_local_daemon_required'), { answers: { executionSet: () => ({ ok: true, execution: OFF }) } });
  assert.equal(disabled(h), false);
  assert.match(line(h), /^On, but /);
  h.q('#teamExec').click();
  await flush();
  assert.deepEqual(h.sent('executionSet').map((c) => c.payload), [{ team_id: TEAM, enabled: false }]);
});

test('Force local greys both switches with the page\'s sentence, an on switch included, and sends nothing', async (t) => {
  const forced = require('../renderer/shell/renderer-settings-team-strings').forceLocalText();
  for (const execution of [OFF, on('ready')]) {
    const h = await ownerPage(t, execution, { host: { force_local: true } });
    assert.equal(disabled(h), true);
    assert.equal(disabled(h, 'teamExecDeps'), true);
    assert.equal(help(h), forced);
    assert.equal(help(h, 'teamExecDepsHelp'), forced);
    h.q('#teamExec').click();
    await flush();
    assert.equal(h.sent('executionSet').length, 0);
    h.restore();
  }
});

test('with the server stopped the group shows where Project files shows, both switches greyed, and asks the host nothing', async (t) => {
  const h = await ownerPage(t, OFF, { host: { state: 'stopped', owner: true, file_tools: { on: false, state: 'off', reason: null } } });
  const headings = h.headings();
  assert.ok(headings.includes('Project commands'), headings.join('|'));
  assert.equal(headings.indexOf('Project commands'), headings.indexOf('Project storage') + 1);
  assert.equal(disabled(h), true);
  assert.equal(disabled(h, 'teamExecDeps'), true);
  assert.equal(help(h), 'Takes effect when you start the server.');
  assert.equal(h.sent('executionStatus').length, 0);
  h.q('#teamExec').click();
  await flush();
  assert.equal(h.sent('executionSet').length, 0);
});

const PROJECTS = [
  { project_id: 'project_1', name: 'palette-tools', mode: 'copy', deps: 'ready' },
  { project_id: 'project_2', name: 'jenny-site', mode: 'synced', deps: 'none' },
  { project_id: 'project_3', name: 'field-notes', mode: 'off', deps: 'none' },
  { project_id: 'project_4', name: 'old-site', mode: 'copy', deps: 'stale' },
];

test('the projects list shows only when on and ready: one read-only row per project, with its fact and the count', async (t) => {
  const h = await ownerPage(t, on('ready', null, { projects: PROJECTS }));
  const list = group(h).querySelector('ul.team-exec-projects');
  assert.deepEqual([...list.querySelectorAll('li.team-set-person')].map((li) => [text(li.querySelector('.team-set-person__name')), text(li.querySelector('.team-set-person__fact'))]), [
    ['palette-tools', 'Isolated copy · dependencies ready'],
    ['jenny-site', 'Synced · commands can change its files'],
    ['field-notes', 'Off'],
    ['old-site', 'Isolated copy · dependencies out of date'],
  ]);
  assert.equal(text(group(h).querySelector('h5.team-review__sub')), 'Projects 3 of 4 use commands');
  assert.equal(list.querySelectorAll('button, a, input, [role="button"]').length, 0, 'no buttons or links');
  assert.match(text(group(h)), /Each project’s admin chooses this in the project’s Settings\. Turning the switch above off stops commands in all of them\.$/);
  h.restore(); // one page at a time: what a page read is forgotten when it is left
  const states = [OFF, on('preparing', null, { projects: PROJECTS }), on('unavailable', 'docker_missing', { projects: PROJECTS }), on('recovery-required', null, { projects: PROJECTS }),
    { ...OFF, state: 'unavailable', reason: 'docker_missing', projects: PROJECTS }, on('ready')];
  for (const execution of states) {
    const other = await ownerPage(t, execution);
    assert.equal(group(other).querySelector('.team-exec-projects'), null, JSON.stringify(execution));
    assert.equal(group(other).querySelector('h5.team-review__sub'), null);
    other.restore();
  }
});

test('a project name is shown as text, never as markup', async (t) => {
  const h = await ownerPage(t, on('ready', null, { projects: [{ project_id: 'project_9', name: '<img src=x onerror=alert(1)>', mode: 'off', deps: 'none' }] }));
  assert.equal(group(h).querySelector('.team-exec-projects img'), null);
  assert.equal(text(group(h).querySelector('.team-set-person__name')), '<img src=x onerror=alert(1)>');
});

test('a team_execution_status event redraws the group, and the host is asked again for the project list', async (t) => {
  let now = OFF;
  const h = await ownerPage(t, OFF, { answers: { executionStatus: () => ({ ok: true, execution: now }) } });
  assert.equal(checked(h), 'false');
  now = on('ready', null, { projects: PROJECTS });
  const { projects, ...event } = now;
  void projects;
  h.listeners.state({ teams: [snapshot()], executions: { [TEAM]: event } });
  await pushed(() => {});
  await flush();
  assert.equal(checked(h), 'true');
  assert.equal(line(h), 'On and ready.');
  assert.equal(group(h).querySelectorAll('.team-exec-projects li').length, 4, 'the read brought the projects');
  assert.equal(h.sent('executionStatus').length, 2);
});

test('an event that matches what is shown asks nothing more', async (t) => {
  const h = await ownerPage(t, on('ready'));
  h.listeners.state({ teams: [snapshot()], executions: { [TEAM]: on('ready') } });
  await flush();
  assert.equal(h.sent('executionStatus').length, 1);
  assert.equal(line(h), 'On and ready.');
});

test('a refused call shows its sentence and gives the control back', async (t) => {
  const refuse = (reason) => ({ executionSet: () => ({ ok: false, error: { code: 'CMP-TEAM-0009', reason } }) });
  const cases = [
    ['team_execution_busy', 'A command or a dependency download is running. Try again when it has finished.'],
    ['team_execution_no_projects_root', 'This team has no projects folder yet, so commands cannot be turned on.'],
  ];
  for (const [reason, sentence] of cases) {
    const h = await ownerPage(t, on('ready'), { answers: refuse(reason) });
    h.q('#teamExec').click();
    await flush();
    assert.equal(text(group(h).querySelector('.team-set-note')), sentence, reason);
    assert.equal(checked(h), 'true', 'nothing changed');
    assert.equal(disabled(h), false);
    h.restore();
  }
  const generic = await ownerPage(t, on('ready'), { answers: refuse('team_audit_unavailable') });
  generic.q('#teamExec').click();
  await flush();
  assert.equal(text(group(generic).querySelector('.team-set-note')), 'The team’s host cannot write its activity log right now, so nothing was changed.');
  generic.restore();
  const unknown = await ownerPage(t, on('ready'), { answers: refuse('team_some_new_word') });
  unknown.q('#teamExec').click();
  await flush();
  assert.equal(text(group(unknown).querySelector('.team-set-note')), 'The team server refused this change.');
  assert.equal(unknown.container.innerHTML.includes('team_some_new_word'), false);
});

test('a failed read greys the switches and says why, and asks again only when the page is opened again', async (t) => {
  const h = await ownerPage(t, OFF, { answers: { executionStatus: () => ({ ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_connection_reset' } }) } });
  assert.equal(disabled(h), true);
  assert.equal(disabled(h, 'teamExecDeps'), true);
  assert.ok(text(group(h).querySelector('.team-set-note')).length > 0);
  await flush();
  assert.equal(h.sent('executionStatus').length, 1, 'no polling');
});

test('leaving the page forgets what was read: showing it again asks the host again', async (t) => {
  const h = await ownerPage(t, on('ready'));
  assert.equal(h.sent('executionStatus').length, 1);
  h.section.leaveTeamSection();
  h.section.showTeamSection({ container: h.container });
  await flush();
  await flush();
  assert.equal(h.sent('executionStatus').length, 2);
  assert.equal(line(h), 'On and ready.');
});
