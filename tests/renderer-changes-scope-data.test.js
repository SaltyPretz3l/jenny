'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const scopeData = require('../renderer/features/renderer-changes-scope-data');

const settle = () => new Promise((resolve) => setImmediate(resolve));

const listing = (files, extra = {}) => ({ ok: true, state: 'available', data: { workspace_id: 'w', files, ...extra } });
const file = (path, extra = {}) => ({ path, change: 'modified', binary: false, additions: 1, deletions: 0, ...extra });

test('Working tree requests omit scope and branch requests name it', () => {
  assert.deepEqual(scopeData.listRequest('s1', 'working_tree'), { schema_version: 1, session_id: 's1' });
  assert.deepEqual(scopeData.listRequest('s1', 'branch'), { schema_version: 1, session_id: 's1', scope: 'branch' });
  assert.deepEqual(scopeData.diffRequest('s1', 'a.js', 'branch'), { schema_version: 1, session_id: 's1', scope: 'branch', path: 'a.js' });
  assert.deepEqual(scopeData.diffRequest('s1', 'a.js', 'working_tree'), { schema_version: 1, session_id: 's1', path: 'a.js' });
  assert.equal(scopeData.normalizeScope('branch'), 'branch');
  assert.equal(scopeData.normalizeScope('this_chat'), 'this_chat');
  assert.equal(scopeData.normalizeScope('anything'), 'working_tree');
});

test('applyListing reads each envelope into the slice and keeps open files only while they stay listed', () => {
  const slice = scopeData.createSlice('branch');
  assert.equal(scopeData.applyListing(slice, listing([file('a.js'), file('b.js')])), 'ready');
  assert.deepEqual(Array.from(slice.expanded), ['a.js'], 'the first file opens on the first load');
  slice.expanded.add('b.js');
  slice.diffs.set('b.js', { state: 'ready', sig: 'x' });
  assert.equal(scopeData.applyListing(slice, listing([file('b.js')])), 'ready');
  assert.deepEqual(Array.from(slice.expanded), ['b.js']);
  assert.equal(slice.diffs.has('b.js'), true);
  assert.equal(scopeData.applyListing(slice, listing([])), 'empty');
  assert.equal(scopeData.applyListing(slice, { ok: true, state: 'not_applicable', reason: 'on_base_branch', data: null }), 'not_applicable');
  assert.equal(scopeData.applyListing(slice, { ok: false }), 'unavailable');
  assert.equal(scopeData.applyListing(slice, { ok: true, state: 'available', data: null }), 'unavailable');
  assert.deepEqual(slice.files, []);
});

test('countNotFromChat is null unless the chat paths are a Set, and counts the listed files outside it', () => {
  const files = [file('a.js'), file('b.js'), file('c.js')];
  assert.equal(scopeData.countNotFromChat(files, null), null);
  assert.equal(scopeData.countNotFromChat(files, ['a.js']), null);
  assert.equal(scopeData.countNotFromChat(files, new Set(['a.js'])), 2);
  assert.equal(scopeData.countNotFromChat(files, new Set(['a.js', 'b.js', 'c.js'])), 0);
});

test('the diff loader keeps one request per file, a shared parallel limit, and scope on branch reads', async () => {
  const requests = [];
  const resolvers = [];
  const slices = { working_tree: scopeData.createSlice('working_tree'), branch: scopeData.createSlice('branch') };
  slices.working_tree.files = [file('a.js'), file('b.js')];
  slices.branch.files = [file('a.js'), file('c.js')];
  const settled = [];
  const loader = scopeData.createDiffLoader({
    getBridge: () => ({ getChangeDiff: (request) => { requests.push(request); return new Promise((resolve) => resolvers.push(() => resolve({ ok: true, binary: false, diff: '' }))); } }),
    parse: () => ({ hunks: [], truncated: false }),
    maxParallel: 2,
    log: () => {},
    isLive: (slice) => slices[slice.scope] === slice,
    onSettled: (slice) => settled.push(slice.scope),
  });
  loader.ensure(slices.working_tree, 's1', 'a.js');
  loader.ensure(slices.working_tree, 's1', 'a.js');
  loader.ensure(slices.branch, 's1', 'a.js');
  loader.ensure(slices.branch, 's1', 'c.js');
  assert.deepEqual(requests.map((request) => `${request.scope || 'working_tree'}:${request.path}`), ['working_tree:a.js', 'branch:a.js'], 'two in flight, the rest queued, a repeat ignored');
  loader.dropQueued();
  assert.equal(slices.branch.diffs.has('c.js'), false, 'a dropped queued diff is forgotten so it is asked for again');
  resolvers.forEach((resolve) => resolve());
  await settle();
  await settle();
  assert.deepEqual(settled.sort(), ['branch', 'working_tree']);
  assert.equal(slices.working_tree.diffs.get('a.js').state, 'ready');
  assert.equal(slices.branch.diffs.get('a.js').state, 'ready');
  // A replaced slice (new owner) drops the late result.
  loader.ensure(slices.branch, 's1', 'c.js');
  const orphan = slices.branch;
  slices.branch = scopeData.createSlice('branch');
  resolvers[resolvers.length - 1]();
  await settle();
  assert.equal(orphan.diffs.get('c.js').state, 'loading', 'nothing written for a slice that is no longer the page\'s');
});

// Row 206 (C29): the facts for opening unmodified lines, and the range reads that open them.
const FP = 'a'.repeat(64);
const NO_FACTS = { oldLineCount: null, newLineCount: null, fingerprint: null };
const factsOf = (entry) => ({ oldLineCount: entry.oldLineCount, newLineCount: entry.newLineCount, fingerprint: entry.fingerprint });

test('the diff loader keeps the two line counts and the fingerprint only when all three are valid', async () => {
  const slice = scopeData.createSlice('working_tree');
  const answers = {
    'a.js': { ok: true, binary: false, diff: '', old_line_count: 29, new_line_count: 30, fingerprint: FP },
    'b.js': { ok: true, binary: false, diff: '', old_line_count: 29, new_line_count: null, fingerprint: FP },
    'c.js': { ok: true, binary: false, diff: '', old_line_count: 1, new_line_count: 2, fingerprint: 'not-a-fingerprint' },
    'd.js': { ok: true, binary: false, diff: '', old_line_count: -1, new_line_count: 2, fingerprint: FP },
  };
  slice.files = Object.keys(answers).map((path) => file(path));
  const loader = scopeData.createDiffLoader({
    getBridge: () => ({ getChangeDiff: async (request) => answers[request.path] }),
    parse: () => ({ hunks: [], truncated: false }), maxParallel: 4, log: () => {}, isLive: () => true, onSettled: () => {},
  });
  for (const path of Object.keys(answers)) loader.ensure(slice, 's1', path);
  await settle();
  await settle();
  assert.deepEqual(factsOf(slice.diffs.get('a.js')), { oldLineCount: 29, newLineCount: 30, fingerprint: FP });
  for (const path of ['b.js', 'c.js', 'd.js']) assert.deepEqual(factsOf(slice.diffs.get(path)), NO_FACTS, path);
  assert.deepEqual(scopeData.gapsFor(slice, 'a.js'), { oldLineCount: 29, newLineCount: 30, opened: [], states: {} });
  assert.deepEqual(scopeData.gapsFor(slice, 'b.js'), { oldLineCount: null, newLineCount: null, opened: [], states: {} }, 'unknown length: labels only');
  assert.equal(scopeData.gapsFor(slice, 'missing.js'), null);
});

test('one click asks for a whole small gap, else the 400 nearest the change below it, or the first 400 under the last change', () => {
  assert.deepEqual(scopeData.rangeFor({ from: 14, to: 20, tail: false }), { start: 14, count: 7 });
  assert.deepEqual(scopeData.rangeFor({ from: 1, to: 1000, tail: false }), { start: 601, count: 400 });
  assert.deepEqual(scopeData.rangeFor({ from: 22, to: 1000, tail: true }), { start: 22, count: 400 });
  assert.deepEqual(scopeData.parseGap('14-20', false), { from: 14, to: 20, tail: false });
  assert.deepEqual(scopeData.parseGap('22-30', true), { from: 22, to: 30, tail: true });
  for (const bad of ['20-14', '0-3', 'x', '', '1-2-3']) assert.equal(scopeData.parseGap(bad), null, bad);
});

test('the range loader: one request per gap, lines kept apart from the hunks, and short, stale and failed answers', async () => {
  const slice = scopeData.createSlice('branch');
  const hunks = [{ oldStart: 950, oldLines: 1, newStart: 950, newLines: 1, lines: ['-a', '+b'] }];
  slice.files = [file('a.js')];
  slice.diffs.set('a.js', { state: 'ready', sig: 'x', hunks, truncated: false, oldLineCount: 1000, newLineCount: 1000, fingerprint: FP });
  const requests = [];
  const answers = [];
  const loader = scopeData.createRangeLoader({
    getBridge: () => ({ getFileRange: (request) => { requests.push(request); return new Promise((resolve) => answers.push(resolve)); } }),
    log: () => {}, isLive: () => true, onSettled: () => {},
  });
  const gaps = () => scopeData.gapsFor(slice, 'a.js');
  const first = loader.open(slice, 's1', 'a.js', { from: 1, to: 949, tail: false });
  loader.open(slice, 's1', 'a.js', { from: 1, to: 949, tail: false });
  assert.equal(requests.length, 1, 'a second click while it loads does nothing');
  assert.deepEqual(requests[0], { schema_version: 1, session_id: 's1', path: 'a.js', scope: 'branch', start_line: 550, line_count: 400, fingerprint: FP });
  assert.deepEqual(gaps().states, { '1-949': 'busy' });
  // A short answer: what came back is shown and the rest stays closed.
  answers[0]({ schema_version: 1, ok: true, path: 'a.js', scope: 'branch', start_line: 550, lines: Array.from({ length: 300 }, (_, i) => `line ${550 + i}`), total_lines: 1000, fingerprint: FP });
  assert.equal(await first, true);
  assert.deepEqual(gaps().states, {});
  assert.deepEqual(gaps().opened.map((range) => [range.start, range.lines.length]), [[550, 300]]);
  assert.equal(slice.diffs.get('a.js').hunks, hunks, 'the hunks are untouched');
  // A neighbouring answer merges into one range.
  const next = loader.open(slice, 's1', 'a.js', { from: 850, to: 949, tail: false });
  answers[1]({ ok: true, start_line: 850, lines: Array.from({ length: 100 }, (_, i) => `line ${850 + i}`) });
  await next;
  assert.deepEqual(gaps().opened.map((range) => [range.start, range.lines.length]), [[550, 400]]);
  // The file moved on: no lines, the gap says so.
  const stale = loader.open(slice, 's1', 'a.js', { from: 951, to: 1000, tail: true });
  answers[2]({ ok: false, reason: 'file_changed', retryable: true });
  assert.equal(await stale, false);
  assert.deepEqual(gaps().states, { '951-1000': 'file_changed' });
  // Any other refusal, or an answer that is not lines, reads as could not read.
  const failed = loader.open(slice, 's1', 'a.js', { from: 1, to: 549, tail: false });
  answers[3]({ ok: false, reason: 'file_unreadable', retryable: false });
  await failed;
  assert.equal(gaps().states['1-549'], 'failed');
  const odd = loader.open(slice, 's1', 'a.js', { from: 1, to: 549, tail: false });
  answers[4]({ ok: true, start_line: 7, lines: ['wrong place'] });
  await odd;
  assert.equal(gaps().states['1-549'], 'failed');
  // An answer that lands after the diff was read again (another version) is dropped.
  const late = loader.open(slice, 's1', 'a.js', { from: 1, to: 549, tail: false });
  slice.opened.delete('a.js');
  answers[5]({ ok: true, start_line: 150, lines: ['late'] });
  assert.equal(await late, false);
  assert.equal(slice.opened.has('a.js'), false);
});

test('a diff read again with another fingerprint drops what was opened; a listing without the file drops it too', async () => {
  const slice = scopeData.createSlice('working_tree');
  scopeData.applyListing(slice, listing([file('a.js'), file('b.js')]));
  slice.diffs.set('a.js', { state: 'ready', sig: 'old', hunks: [], fingerprint: FP });
  slice.opened.set('a.js', { fingerprint: FP, ranges: [{ start: 1, lines: ['x'] }], states: new Map() });
  slice.opened.set('b.js', { fingerprint: FP, ranges: [{ start: 1, lines: ['y'] }], states: new Map() });
  const loader = scopeData.createDiffLoader({
    getBridge: () => ({ getChangeDiff: async () => ({ ok: true, binary: false, diff: '', old_line_count: 1, new_line_count: 1, fingerprint: 'b'.repeat(64) }) }),
    parse: () => ({ hunks: [], truncated: false }), maxParallel: 1, log: () => {}, isLive: () => true, onSettled: () => {},
  });
  loader.ensure(slice, 's1', 'a.js');
  await settle();
  await settle();
  assert.equal(slice.opened.has('a.js'), false, 'another version of the file');
  scopeData.applyListing(slice, listing([file('a.js')]));
  assert.equal(slice.opened.has('b.js'), false, 'the file left the listing');
  slice.opened.set('a.js', { fingerprint: FP, ranges: [{ start: 1, lines: ['x'] }], states: new Map() });
  scopeData.applyListing(slice, { ok: true, state: 'available', data: { workspace_id: 'other', files: [file('a.js')] } });
  assert.equal(slice.opened.size, 0, 'another workspace starts clean');
});
