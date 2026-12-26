'use strict';
// new-test-file: a new surface (renderer/team/renderer-team-project-data.js, row 223 Phase 7 C8: the one cached read of a project's settings, brief and decisions).

const test = require('node:test');
const assert = require('node:assert/strict');

const data = require('../renderer/team/renderer-team-project-data');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const IDS = { team_id: TEAM, project_id: PROJECT };
const settle = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

// A bridge whose answers are held until the test releases them, so two callers can overlap.
function bridge(answer = (method, n) => ({ ok: true, method, n })) {
  const calls = [];
  const waiting = [];
  const call = (method, payload) => {
    calls.push({ method, payload });
    return new Promise((resolve) => { waiting.push(() => resolve(answer(method, calls.length))); });
  };
  const release = async () => { for (const go of waiting.splice(0)) go(); await settle(); };
  return { call, calls, release, of: (method) => calls.filter((c) => c.method === method).length };
}

test('five sections reading at once make one settings read and one brief and one decisions read; later readers get the cached answer', async () => {
  const b = bridge();
  const reader = data.createReader({ call: b.call });
  const first = [1, 2, 3, 4, 5].map(() => reader.read('settings', IDS));
  const brief = [reader.read('brief', IDS), reader.read('brief', IDS)];
  const decisions = [reader.read('decisions', IDS), reader.read('decisions', IDS)];
  await b.release();
  const answers = await Promise.all([...first, ...brief, ...decisions]);
  assert.deepEqual([b.of('projectSettingsGet'), b.of('projectBriefGet'), b.of('projectDecisionsList')], [1, 1, 1]);
  assert.equal(new Set(first.map((p) => p)).size, 1, 'one flight');
  assert.equal(answers[0], answers[4], 'the same answer');
  assert.equal(await reader.read('settings', IDS), answers[0], 'a later reader gets the cached answer');
  assert.equal(b.calls.length, 3);
  assert.deepEqual(b.calls.map((c) => c.payload), [IDS, IDS, IDS]);
});

test('a settings push makes the next settings read fresh and leaves the brief alone; a brain push drops the brief and the decisions', async () => {
  const b = bridge();
  const reader = data.createReader({ call: b.call });
  const all = () => Promise.all([reader.read('settings', IDS), reader.read('brief', IDS), reader.read('decisions', IDS)]);
  const held = all();
  await b.release();
  await held;
  assert.equal(reader.hear({ type: 'settings', team_id: TEAM, project_id: PROJECT, rev: 3 }), true);
  const again = all();
  await b.release();
  await again;
  assert.deepEqual([b.of('projectSettingsGet'), b.of('projectBriefGet'), b.of('projectDecisionsList')], [2, 1, 1]);
  assert.equal(reader.hear({ type: 'brain', team_id: TEAM, project_id: PROJECT, rev: 9 }), true);
  const last = all();
  await b.release();
  await last;
  assert.deepEqual([b.of('projectSettingsGet'), b.of('projectBriefGet'), b.of('projectDecisionsList')], [2, 2, 2]);
  assert.equal(reader.hear({ type: 'rules', team_id: TEAM, project_id: PROJECT }), false, 'a change that outdates nothing here');
  assert.equal(reader.hear({ type: 'settings', team_id: TEAM, project_id: 'project_zzzzzzzzzzzz' }), true);
  await reader.read('settings', IDS);
  assert.equal(b.calls.length, 6, 'another project’s change drops nothing of this one');
});

test('a read that was out when the cache was dropped is not kept and not joined', async () => {
  let n = 0;
  const b = bridge(() => ({ ok: true, n: (n += 1) }));
  const reader = data.createReader({ call: b.call });
  const stale = reader.read('settings', IDS);
  reader.invalidate(IDS, ['settings']);
  const fresh = reader.read('settings', IDS);
  assert.notEqual(stale, fresh, 'the new reader starts its own read');
  await b.release();
  await Promise.all([stale, fresh]);
  assert.equal(b.of('projectSettingsGet'), 2);
  assert.equal((await reader.read('settings', IDS)).n, 2, 'the cache holds the later read, not the one the push outdated');
});

test('a failed or refused read is not cached: the next reader asks again', async () => {
  let n = 0;
  const b = bridge((method) => { n += 1; return n === 1 ? { ok: false, error: { reason: 'team_unavailable' } } : { ok: true, method }; });
  const reader = data.createReader({ call: b.call });
  const first = reader.read('brief', IDS);
  await b.release();
  assert.equal((await first).ok, false);
  const second = reader.read('brief', IDS);
  await b.release();
  assert.equal((await second).ok, true);
  assert.equal(b.of('projectBriefGet'), 2);
  const thrown = data.createReader({ call: () => { throw new Error('no bridge'); } });
  assert.equal((await thrown.read('settings', IDS)).ok, false, 'a bridge that throws reads as not read');
  const rejected = data.createReader({ call: () => Promise.reject(new Error('gone')) });
  assert.equal((await rejected.read('decisions', IDS)).ok, false);
  assert.equal((await reader.read('nonsense', IDS)).ok, false, 'an unknown kind reads nothing');
});

test('a reader without a team id (Save as decision) is dropped by a change of that project; the store’s push reaches `listen`', async () => {
  const b = bridge();
  let hear = null;
  let stopped = 0;
  const reader = data.createReader({ call: b.call, listen: (fn) => { hear = fn; return () => { stopped += 1; }; } });
  const held = reader.read('decisions', { project_id: PROJECT });
  await b.release();
  await held;
  hear({ type: 'brain', team_id: TEAM, project_id: PROJECT, rev: 4 });
  const next = reader.read('decisions', { project_id: PROJECT });
  await b.release();
  await next;
  assert.equal(b.of('projectDecisionsList'), 2);
  reader.dispose();
  assert.equal(stopped, 1);
});

test('the bounds table is the host’s and text is counted in code points', () => {
  assert.deepEqual({ ...data.BOUNDS }, { BRIEF_MAX: 12000, TITLE_MAX: 120, BODY_MAX: 1000, DECISIONS_MAX: 30 });
  assert.equal(data.points('😀'.repeat(120)), 120);
  assert.equal('😀'.repeat(120).length, 240);
  assert.equal(data.points(null), 0);
});

// ------------------------------------------------------------------ the brain part over a reader (the page's sections read through one)

const { JSDOM } = require('jsdom');
const { rowsHtml } = require('./helpers/team-project-brain-harness');
const brainModule = require('../renderer/team/renderer-team-project-brain');

const MAYA = 'member_maya';
const dec = (id, title, day, over = {}) => ({ id, title, body: '', created_by: MAYA, created_at: day + 'T09:00:00.000Z', updated_at: day + 'T09:00:00.000Z', source_ref: null, archived: false, ...over });
const LIST = () => [dec('dec_mid', 'Node 22 is the floor', '2026-12-03'), dec('dec_gone', 'Webpack', '2026-11-01', { archived: true })];
const briefOf = (rev) => ({ ok: true, rev, brief: { text: 'The **site**.', updated_by: MAYA, updated_at: '2026-12-05T10:00:00.000Z', rev: 3, include_jenny_md: false }, jenny_md_available: true });

function brainEnv(t, { call, reader } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const saved = ['window', 'document', 'inventory', 'inventoryTextField', 'markdownUtils'].map((k) => [k, globalThis[k]]);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button'), toggleSwitch: require('../renderer/inventory/toggle-switch').toggleSwitch };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  globalThis.markdownUtils = require('../renderer/shared/markdown-utils');
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  const root = dom.window.document.getElementById('root');
  const draws = [];
  const brain = brainModule.createBrain({ teamId: TEAM, projectId: PROJECT, call, reader, isAdmin: () => true, canWrite: () => true, projectName: () => 'jenny-site', nameOf: () => 'Maya',
    conversationTitle: () => '', timeText: () => 'now', errorText: () => '', onChange: () => { draws.push(1); root.innerHTML = rowsHtml(brain.rows()); } });
  root.innerHTML = rowsHtml(brain.rows());
  return { brain, root, draws, doc: dom.window.document };
}

test('the brain reads through the page’s reader: what was read is not read again, and a read that brings the same data redraws nothing and renders the markdown once', async (t) => {
  const calls = [];
  const call = async (method) => { calls.push(method); return method === 'projectBriefGet' ? briefOf(7) : { ok: true, rev: 7, decisions: LIST() }; };
  const reader = data.createReader({ call });
  await Promise.all([reader.read('brief', IDS), reader.read('decisions', IDS)]);
  const e = brainEnv(t, { call: async () => { throw new Error('read through the reader'); }, reader });
  await settle();
  assert.deepEqual(calls, ['projectBriefGet', 'projectDecisionsList'], 'one read of each, whoever asked');
  assert.match(e.root.textContent, /Node 22 is the floor/);
  const render = t.mock.method(globalThis.markdownUtils, 'renderMarkdown');
  e.brain.rows();
  assert.equal(render.mock.callCount(), 1, 'a new renderer renders the brief once');
  e.brain.rows();
  e.brain.rows();
  assert.equal(render.mock.callCount(), 1, 'the same brief is not rendered again');
  const seen = e.draws.length;
  reader.invalidate(IDS);
  await e.brain.refresh(9);
  assert.equal(e.draws.length, seen, 'the same data in a newer revision: nothing is redrawn');
  assert.equal(calls.length, 4, 'but it was read');
});

test('reveal: a decision named before the read lands is focused and tinted for 2.4 s; an archived one opens its fold first', async (t) => {
  const call = async (method) => (method === 'projectBriefGet' ? briefOf(7) : { ok: true, rev: 7, decisions: LIST() });
  const e = brainEnv(t, { call });
  e.brain.reveal('dec_mid');
  await settle();
  const row = (id) => e.root.querySelector('li[data-decision-id="' + id + '"]');
  assert.equal(e.doc.activeElement, row('dec_mid'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  e.brain.reveal('dec_gone');
  assert.equal(e.root.querySelector('details[data-brain-fold="archived"]').open, true);
  assert.equal(e.doc.activeElement, row('dec_gone'));
  assert.equal(row('dec_gone').getAttribute('data-jumped'), 'true');
  t.mock.timers.tick(2400);
  assert.equal(row('dec_gone').hasAttribute('data-jumped'), false);
});
