'use strict';

// new-test-file: renderer-team-list-prefs.js is a new module (row 221, the list spec's C7): what a member set for one
// team's list on this PC (width, the right-hand column's width, hidden, folded sections, open projects).

const test = require('node:test');
const assert = require('node:assert/strict');

const prefs = require('../renderer/team/renderer-team-list-prefs');

const T1 = 'team_one';
const T2 = 'team_two';
const DEFAULTS = { width: 288, side: 0, hidden: false, folds: { channels: false, directs: false, projects: false, at_work: false, gpus: false, people: false }, projects: {}, resolved: {} };

// A window with a localStorage of its own for one test; `fail` makes every write throw.
function storage(t, { seed = null, fail = false } = {}) {
  const data = new Map(seed === null ? [] : [[prefs.KEY, typeof seed === 'string' ? seed : JSON.stringify(seed)]]);
  const before = globalThis.window;
  globalThis.window = { localStorage: { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => { if (fail) throw new Error('full'); data.set(key, String(value)); } } };
  prefs.reset();
  t.after(() => { globalThis.window = before; prefs.reset(); });
  return { raw: () => data.get(prefs.KEY), saved: () => JSON.parse(data.get(prefs.KEY)) };
}

test('a team with nothing kept reads the defaults; a write is kept per team and comes back after a reload', (t) => {
  const store = storage(t);
  assert.deepEqual(prefs.read(T1), DEFAULTS);
  assert.equal(store.raw(), undefined, 'reading writes nothing');
  prefs.write(T1, { width: 340, hidden: true, folds: { people: true } });
  prefs.write(T1, { side: 500, folds: { channels: true } });
  prefs.write(T2, { width: 250 });
  const kept = { ...DEFAULTS, width: 340, side: 500, hidden: true, folds: { ...DEFAULTS.folds, people: true, channels: true } };
  assert.deepEqual(prefs.read(T1), kept, 'folds are merged by section');
  assert.deepEqual(store.saved(), { v: 1, teams: { [T1]: kept, [T2]: { ...DEFAULTS, width: 250 } } }, 'one versioned record per team');
  prefs.reset(); // the app starts again: what it reads is what storage holds
  assert.deepEqual(prefs.read(T1), kept);
  assert.deepEqual(prefs.read(T2).width, 250);
  assert.deepEqual(prefs.read('team_three'), DEFAULTS, 'another team has its own');
  assert.ok(Object.isFrozen(prefs.read(T1)) && Object.isFrozen(prefs.read(T1).folds), 'a record is never changed in place');
});

test('values are clamped and typed: the width to 220..420, the side to 320..640 or 0, anything else to its default', (t) => {
  storage(t);
  assert.deepEqual([prefs.write(T1, { width: 100 }).width, prefs.write(T1, { width: 9000 }).width, prefs.write(T1, { width: 300.6 }).width, prefs.write(T1, { width: 'wide' }).width], [220, 420, 301, 288]);
  assert.deepEqual([prefs.write(T1, { side: 10 }).side, prefs.write(T1, { side: 9000 }).side, prefs.write(T1, { side: 0 }).side, prefs.write(T1, { side: null }).side], [320, 640, 0, 0]);
  assert.deepEqual([prefs.write(T1, { hidden: 'yes' }).hidden, prefs.write(T1, { hidden: true }).hidden], [false, true]);
  assert.deepEqual(prefs.write(T1, { folds: { projects: 1, people: true, gpus: true, other: true } }).folds, { ...DEFAULTS.folds, people: true, gpus: true }, 'only the six sections, only true folds');
  assert.deepEqual([prefs.clampWidth(NaN), prefs.clampSide(-5), prefs.WIDTH.base, prefs.SECTIONS.length], [288, 0, 288, 6]);
});

test('a bad stored record falls back to defaults: not JSON, another version, a wrong shape, values out of range', (t) => {
  for (const seed of ['{not json', { v: 2, teams: { [T1]: { width: 400 } } }, { v: 1, teams: [] }, [1, 2], 'null', { v: 1, teams: { [T1]: 'x' } }]) {
    storage(t, { seed });
    assert.deepEqual(prefs.read(T1), DEFAULTS, JSON.stringify(seed));
  }
  storage(t, { seed: { v: 1, teams: { [T1]: { width: 9999, side: 'x', hidden: 1, folds: { channels: 'true', people: true }, projects: { 'm|p1': true, 'm|p2': 'open', ['k'.repeat(301)]: true } } } } });
  assert.deepEqual(prefs.read(T1), { width: 420, side: 0, hidden: false, folds: { ...DEFAULTS.folds, people: true }, projects: { 'm|p1': true }, resolved: {} }, 'each bad value reads as its default');
  // A record of another version is replaced by the next write, never merged.
  const store = storage(t, { seed: { v: 2, teams: { [T2]: { width: 400 } } } });
  prefs.write(T1, { width: 300 });
  assert.deepEqual(Object.keys(store.saved().teams), [T1]);
});

test('bounded: at most 64 teams (the one written longest ago goes first) and 128 project folds per team', (t) => {
  const store = storage(t);
  for (let i = 0; i < 70; i += 1) prefs.write('team_' + i, { width: 300 });
  prefs.write('team_10', { width: 310 }); // written again: it is the newest now
  const teams = Object.keys(store.saved().teams);
  assert.deepEqual([teams.length, teams[0], teams[teams.length - 1]], [64, 'team_6', 'team_10']);
  for (let i = 0; i < 140; i += 1) prefs.setProjectOpen(T1, 'm|p' + i, i % 2 === 0);
  const projects = Object.keys(prefs.read(T1).projects);
  assert.deepEqual([projects.length, projects[0], projects[127]], [128, 'm|p12', 'm|p139']);
});

test('project folds: unknown is undefined, a set one is kept, and a prune drops only that member\'s projects that are gone', (t) => {
  const store = storage(t);
  assert.equal(prefs.projectOpen(T1, 'dot|p1'), undefined, 'never folded or opened: the list decides');
  prefs.setProjectOpen(T1, 'dot|p1', false);
  prefs.setProjectOpen(T1, 'dot|p2', true);
  prefs.setProjectOpen(T1, 'maya|p1', true);
  assert.deepEqual([prefs.projectOpen(T1, 'dot|p1'), prefs.projectOpen(T1, 'dot|p2'), prefs.projectOpen(T2, 'dot|p1')], [false, true, undefined]);
  const before = store.raw();
  prefs.pruneProjects(T1, 'dot|', ['p1', 'p2']);
  assert.equal(store.raw(), before, 'nothing gone: nothing written');
  prefs.pruneProjects(T1, 'dot|', ['p2']);
  assert.deepEqual(prefs.read(T1).projects, { 'dot|p2': true, 'maya|p1': true });
  assert.equal(prefs.projectOpen(T1, 'toString'), undefined, 'a key is never read off the prototype');
});

test('best effort: with no storage, or one that refuses a write, the values hold for this run of the app', (t) => {
  storage(t, { fail: true });
  assert.equal(prefs.write(T1, { width: 360, hidden: true }).width, 360);
  assert.deepEqual([prefs.read(T1).width, prefs.read(T1).hidden], [360, true]);
  globalThis.window = undefined;
  prefs.reset();
  assert.deepEqual(prefs.read(T1), DEFAULTS);
  prefs.write(T1, { folds: { projects: true } });
  assert.equal(prefs.read(T1).folds.projects, true);
});

test('C10: the Resolved fold is kept per member and project, shut until opened, bounded like the project folds, and pruned with them', (t) => {
  const store = storage(t);
  assert.equal(prefs.resolvedOpen(T1, 'dot|p1'), false, 'never opened: shut');
  prefs.setResolvedOpen(T1, 'dot|p1', true);
  prefs.setResolvedOpen(T1, 'dot|p2', true);
  prefs.setResolvedOpen(T1, 'maya|p1', true);
  prefs.setProjectOpen(T1, 'dot|p1', true);
  assert.deepEqual([prefs.resolvedOpen(T1, 'dot|p1'), prefs.resolvedOpen(T1, 'maya|p2'), prefs.resolvedOpen(T2, 'dot|p1')], [true, false, false], 'per member, project and team');
  assert.deepEqual(prefs.read(T1).resolved, { 'dot|p1': true, 'dot|p2': true, 'maya|p1': true });
  assert.deepEqual(prefs.read(T1).projects, { 'dot|p1': true }, 'a separate map from the project folds');
  prefs.setResolvedOpen(T1, 'dot|p2', false);
  assert.deepEqual(Object.keys(prefs.read(T1).resolved), ['dot|p1', 'maya|p1'], 'shut again: nothing left to keep');
  prefs.reset();
  assert.equal(prefs.resolvedOpen(T1, 'dot|p1'), true, 'kept across a reload');
  assert.deepEqual(store.saved().teams[T1].resolved, { 'dot|p1': true, 'maya|p1': true });
  const before = store.raw();
  prefs.pruneProjects(T1, 'dot|', ['p1']);
  assert.equal(store.raw(), before, 'a project that exists keeps its entry: nothing written');
  prefs.pruneProjects(T1, 'dot|', ['p9']);
  assert.deepEqual(prefs.read(T1).resolved, { 'maya|p1': true }, 'a deleted project entry goes, another member entry stays');
  assert.deepEqual(prefs.read(T1).projects, {}, 'the project fold of the same project went too');
  for (let i = 0; i < 140; i += 1) prefs.setResolvedOpen(T1, 'm|p' + i, true);
  const kept = Object.keys(prefs.read(T1).resolved);
  assert.deepEqual([kept.length, kept[0], kept[127]], [128, 'm|p12', 'm|p139']);
  assert.equal(prefs.resolvedOpen(T1, 'toString'), false, 'a key is never read off the prototype');
});

test('C10: a record stored before the Resolved fold existed stays valid; a bad stored fold reads as shut', (t) => {
  storage(t, { seed: { v: 1, teams: { [T1]: { width: 300, side: 0, hidden: false, folds: { channels: true }, projects: { 'm|p1': true } } } } });
  assert.deepEqual(prefs.read(T1), { ...DEFAULTS, width: 300, folds: { ...DEFAULTS.folds, channels: true }, projects: { 'm|p1': true } });
  assert.equal(prefs.resolvedOpen(T1, 'm|p1'), false);
  storage(t, { seed: { v: 1, teams: { [T1]: { resolved: { 'm|p1': true, 'm|p2': 'open', ['k'.repeat(301)]: true } } } } });
  assert.deepEqual(prefs.read(T1).resolved, { 'm|p1': true });
  storage(t, { seed: { v: 1, teams: { [T1]: { resolved: ['m|p1'] } } } });
  assert.deepEqual(prefs.read(T1).resolved, {});
});
