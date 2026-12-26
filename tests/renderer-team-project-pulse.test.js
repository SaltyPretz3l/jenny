'use strict';

// Row 223 Phase 3: the project page's "Channel" section, the milestone pulse switch (D4 A): one switch, then four checkboxes
// when it is on; an admin changes it, everyone else sees it greyed with a reason; each change saves at once with the
// last read revision; a conflict reads again and says so; a settings push reads again. Real module over jsdom.
// new-test-file: a new surface (renderer-team-project-pulse.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { rowsHtml } = require('./helpers/team-project-brain-harness');

const pulseModule = require('../renderer/team/renderer-team-project-pulse');
const { openProjects, projectRow, pageSection, P1, P2, OTHER } = require('./helpers/team-project-renderer-host');
const { settle } = require('./helpers/team-settings-harness');
const words = require('../renderer/shell/renderer-settings-team-strings');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const ALL = ['plan', 'upload', 'conversation', 'approval'];
const settings = (rev, enabled, events) => ({ ok: true, settings: { project_id: PROJECT, rev, pulse: { enabled, events }, review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: 604800000, default_model: null, updated_by: 'member_maya', updated_at: 1 } });
const refusal = (reason) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason } });
const flush = async () => { for (let i = 0; i < 12; i += 1) await settle(); };

function open(t, { admin = true, answers = {}, name = 'jenny-site' } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const saved = { window: globalThis.window, document: globalThis.document, inventory: globalThis.inventory };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { toggleSwitch: require('../renderer/inventory/toggle-switch').toggleSwitch, checkbox: require('../renderer/inventory/checkbox').checkbox,
    settingsField: require('../renderer/inventory/settings-field') };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const calls = [];
  const answer = { projectSettingsGet: settings(0, false, []), ...answers };
  const call = async (method, payload) => {
    calls.push({ method, payload });
    const next = answer[method];
    return typeof next === 'function' ? next(payload) : next;
  };
  const root = dom.window.document.getElementById('root');
  const pulse = pulseModule.createPulse({ teamId: TEAM, projectId: PROJECT, call, isAdmin: () => admin, projectName: () => name, errorText: (error) => words.errorText(error),
    onChange: () => { root.innerHTML = rowsHtml(pulse.rows()); } });
  root.innerHTML = rowsHtml(pulse.rows());
  root.addEventListener('click', (event) => pulse.onClick(event));
  root.addEventListener('change', (event) => pulse.onChange(event));
  const q = (selector) => root.querySelector(selector);
  const sentOf = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  return { pulse, root, q, calls, sentOf, answer };
}
const ROW = '[data-settings-field="teamPulseRow"]';
const track = (h) => h.q('[data-inv-toggle="teamPulseSwitch"]');
const boxes = (h) => [...h.root.querySelectorAll('input[data-pulse-kind]')];

test('read lazily with the project ids; off by default: the switch alone, with its copy, no checkboxes', async (t) => {
  const h = open(t);
  assert.deepEqual(h.calls, [{ method: 'projectSettingsGet', payload: { team_id: TEAM, project_id: PROJECT } }], 'one read when the section is made');
  await flush();
  assert.equal(h.q('[data-team-project-section="pulse"] > h4').textContent, 'Channel');
  assert.ok(h.q('[data-team-project-section="pulse"] > h4').classList.contains('team-sec-quiet'), 'the row names the section: the heading is for screen readers');
  assert.equal(track(h).getAttribute('aria-checked'), 'false');
  assert.ok(track(h).closest(ROW), 'the switch sits in the Settings row');
  assert.equal(h.q(ROW + ' .settings-field-title').textContent, 'Milestones in #jenny-site');
  assert.equal(track(h).getAttribute('aria-labelledby'), h.q(ROW + ' .settings-field-title').id, 'the row’s title names the switch');
  assert.equal(h.q(ROW + ' .settings-field-help').textContent, 'A quiet line in the channel when something happens in this project’s chats. Never a ping. Off until an admin turns it on.');
  assert.equal(h.q(ROW).classList.contains('settings-field--unavailable'), false);
  assert.equal(boxes(h).length, 0);
  assert.equal(track(h).disabled, false, 'an admin may change it');
});

test('turning it on with no events saved sends all four, with the last read revision', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(4, false, []), projectSettingsSet: settings(5, true, ALL) } });
  await flush();
  track(h).click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 4, pulse: { enabled: true, events: ALL } }]);
  assert.equal(track(h).getAttribute('aria-checked'), 'true');
  assert.deepEqual(boxes(h).map((box) => box.dataset.pulseKind), ALL, 'the four kinds in the spec order');
  assert.deepEqual(h.root.querySelectorAll('.team-pulse-kinds .inv-checkbox__label').length, 4);
  assert.deepEqual([...h.root.querySelectorAll('.inv-checkbox__label')].map((el) => el.textContent),
    ['A plan is accepted', 'Files are uploaded', 'A Project Chat is started', 'Jenny waits for an approval with nobody watching']);
  assert.ok(boxes(h).every((box) => box.checked));
});

test('turning it on keeps the events that were saved; each checkbox saves at once with the revision it last read', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(2, false, ['plan', 'upload']), projectSettingsSet: (p) => settings(p.expected_rev + 1, p.pulse.enabled, p.pulse.events) } });
  await flush();
  track(h).click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[0].pulse, { enabled: true, events: ['plan', 'upload'] });
  const box = boxes(h).find((b) => b.dataset.pulseKind === 'approval');
  box.checked = true;
  box.dispatchEvent(new h.root.ownerDocument.defaultView.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[1], { team_id: TEAM, project_id: PROJECT, expected_rev: 3, pulse: { enabled: true, events: ['plan', 'upload', 'approval'] } });
  const plan = boxes(h).find((b) => b.dataset.pulseKind === 'plan');
  plan.checked = false;
  plan.dispatchEvent(new h.root.ownerDocument.defaultView.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[2].pulse, { enabled: true, events: ['upload', 'approval'] });
  track(h).click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[3], { team_id: TEAM, project_id: PROJECT, expected_rev: 5, pulse: { enabled: false, events: ['upload', 'approval'] } }, 'off keeps what was chosen');
  assert.equal(boxes(h).length, 0);
});

test('while saving every control is disabled, and the focus comes back to the control', async (t) => {
  let release = null;
  const h = open(t, { answers: { projectSettingsGet: settings(1, true, ALL), projectSettingsSet: () => new Promise((resolve) => { release = () => resolve(settings(2, true, ['plan'])); }) } });
  await flush();
  const box = boxes(h)[1];
  box.checked = false;
  box.dispatchEvent(new h.root.ownerDocument.defaultView.Event('change', { bubbles: true }));
  assert.equal(track(h).disabled, true);
  assert.ok(boxes(h).every((b) => b.disabled), 'the checkboxes too');
  track(h).click();
  assert.equal(h.sentOf('projectSettingsSet').length, 1, 'a second change does not start while one is out');
  release();
  await flush();
  assert.equal(track(h).disabled, false);
  assert.ok(boxes(h).every((b) => !b.disabled));
  assert.equal(h.root.ownerDocument.activeElement, boxes(h)[1], 'the focus is on the control that was used');
});

test('a writer or reader sees every control disabled with the reason; a click sends nothing', async (t) => {
  const h = open(t, { admin: false, answers: { projectSettingsGet: settings(3, true, ['plan']) } });
  await flush();
  assert.equal(track(h).disabled, true);
  assert.equal(h.q('.inv-toggle').getAttribute('title'), 'Only jenny-site’s admins can change this.', 'the switch’s tooltip');
  assert.ok(boxes(h).length === 4 && boxes(h).every((b) => b.disabled));
  assert.deepEqual([...h.root.querySelectorAll('.team-set-note')].map((el) => el.textContent), [], 'no visible “Only …” line: the page says it once for the group');
  const why = h.q('#teamPulseWhy');
  assert.ok(why.classList.contains('sr-only'), 'a screen-reader description');
  assert.equal(why.textContent, 'Only jenny-site’s admins can change this.');
  assert.equal(track(h).getAttribute('aria-describedby'), 'teamPulseWhy');
  assert.ok(h.q(ROW).classList.contains('settings-field--unavailable'), 'the greyed row look');
  track(h).click();
  boxes(h)[0].dispatchEvent(new h.root.ownerDocument.defaultView.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), []);
});

test('a conflict reads again and says so; another refusal is said with the host’s sentence', async (t) => {
  let reads = 0;
  const h = open(t, { answers: { projectSettingsGet: () => { reads += 1; return reads === 1 ? settings(1, false, []) : settings(2, true, ['plan']); },
    projectSettingsSet: refusal('team_settings_conflict') } });
  await flush();
  track(h).click();
  await flush();
  assert.equal(reads, 2, 'the page read what it lost to');
  assert.equal(h.q('.team-set-note').textContent, 'Someone changed this just now. Try again.');
  assert.equal(track(h).getAttribute('aria-checked'), 'true', 'and shows what is saved now');
  assert.equal(track(h).disabled, false);
  h.answer.projectSettingsSet = refusal('team_chat_channel_cap');
  track(h).click();
  await flush();
  assert.equal(h.q('.team-set-note').textContent, words.errorText(refusal('team_chat_channel_cap').error));
});

test('a settings push reads again; a failed first read says why and leaves the controls off', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(1, false, []) } });
  await flush();
  h.answer.projectSettingsGet = settings(2, true, ['upload']);
  await h.pulse.refresh();
  assert.equal(track(h).getAttribute('aria-checked'), 'true');
  assert.deepEqual(boxes(h).filter((b) => b.checked).map((b) => b.dataset.pulseKind), ['upload']);
  const failed = open(t, { answers: { projectSettingsGet: refusal('team_unavailable') } });
  await flush();
  assert.equal(track(failed), null, 'no control');
  assert.ok(failed.q('[data-row="pulse"] [data-now]').textContent.length > 0, 'the line says why');
});

test('the project name is text, and nothing is read after dispose', async (t) => {
  const h = open(t, { name: '<img src=x onerror=alert(1)>' });
  await flush();
  assert.equal(h.root.querySelectorAll('img').length, 0);
  assert.match(h.q(ROW + ' .settings-field-title').textContent, /<img src=x/);
  h.pulse.dispose();
  const before = h.calls.length;
  await h.pulse.refresh();
  track(h).click();
  await flush();
  assert.equal(h.calls.length, before);
});

test('on the open project page: read when the page opens (never at startup), greyed for a writer, read again on this project’s settings push only', async (t) => {
  let reads = 0;
  const { h, push } = await openProjects({ answers: { projectSettingsGet: () => { reads += 1; return reads === 1 ? settings(1, false, []) : settings(2, true, ['plan']); } } });
  t.after(h.restore);
  assert.equal(h.sent('projectSettingsGet').length, 0, 'nothing is read before a project page is shown');
  projectRow(h, P1).click();
  await flush();
  h.view.q('.team-page-switch [data-value="settings"]').click(); // the page opens on Home
  assert.deepEqual(h.sent('projectSettingsGet').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  const section = () => pageSection(h, 'pulse');
  assert.ok(section(), 'every member of the project has the section');
  const order = [...h.view.qa('[data-team-region="project"] [data-team-project-section]')].map((el) => el.dataset.teamProjectSection);
  assert.ok(order.indexOf('pulse') === order.indexOf('model') + 1, order.join(','));
  assert.equal(section().querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
  assert.equal(section().querySelector('[role="switch"]').disabled, true, 'a writer cannot change it');
  assert.match(section().textContent, /Only jenny-site’s admins can change this\./);
  push({ kind: 'settings_changed', project_id: P2, rev: 5 });
  await flush();
  assert.equal(h.sent('projectSettingsGet').length, 1, 'another project’s change reads nothing');
  push({ kind: 'settings_changed', project_id: P1, rev: 2 });
  await flush();
  assert.equal(h.sent('projectSettingsGet').length, 2);
  assert.equal(section().querySelector('[role="switch"]').getAttribute('aria-checked'), 'true');
  assert.equal(section().querySelectorAll('input[data-pulse-kind]:checked').length, 1);
});
