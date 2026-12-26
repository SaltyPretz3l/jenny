'use strict';

// new-test-file: row 223 Phase 6 client changes, a new surface
//
// Row 223 Phase 6 on the member client: three project methods (the Changes list, Revert, an inline file write), their
// closed answers, the changes_changed push and the transport limits. Payloads run through the real validator, the answers
// and the push through project-answers.js; nothing is sent anywhere.

const assert = require('node:assert/strict');
const test = require('node:test');

const TEAM_DESCRIPTORS = require('../services/ipc-contract/descriptors-team');
const { PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { checkedRuleEvent, projectAnswer } = require('../services/team/project-answers');
const { COMMAND_LIMITS } = require('../services/team/team-session');
const { SNAPSHOT_SOURCES } = require('../server/team/collab-schemas-work');
const { MAX_DIFF_HUNKS, MAX_DIFF_LINES, MAX_DIFF_LINE_CHARS } = require('../services/tools/structured-diff');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SNAP = 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SNAP2 = 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const MEMBER = 'member_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AT = '2026-12-07T10:00:00.000Z';
const SHA = 'a'.repeat(64);
const BASE = { team_id: TEAM, project_id: PROJECT };
const MIB = 1024 * 1024;

const ok = (method, payload) => validatePayload(method, payload);
const asked = { project_id: PROJECT };
const invalid = (answer) => answer.ok === false && answer.error.reason === 'team_answer_invalid';

// ----------------------------------------------------------------------------- the tables

test('the three methods each name one host operation, a descriptor and a transport limit', () => {
  const expected = { projectChangesList: 'team.project.changes.list', projectChangeRevert: 'team.project.changes.revert',
    projectFileWrite: 'team.project.files.write' };
  for (const [method, operation] of Object.entries(expected)) assert.equal(PROJECT_OPERATIONS[method], operation, method);
  const channels = { projectChangesList: 'team:project-changes-list', projectChangeRevert: 'team:project-change-revert',
    projectFileWrite: 'team:project-file-write' };
  for (const [method, channel] of Object.entries(channels)) {
    assert.deepEqual({ ...TEAM_DESCRIPTORS[`team.${method}`] }, { kind: 'invoke', channel }, method);
  }
  assert.deepEqual({ ...COMMAND_LIMITS['team.project.files.write'] }, { maxRequestBytes: MIB, timeoutMs: 45_000 });
  assert.deepEqual({ ...COMMAND_LIMITS['team.project.changes.list'] }, { maxResponseBytes: 2 * MIB, timeoutMs: 45_000 });
  assert.deepEqual({ ...COMMAND_LIMITS['team.project.changes.revert'] }, { timeoutMs: 45_000 });
});

// ----------------------------------------------------------------------------- payloads

test('projectChangesList: a scope, a conversation for the session scope only, and at most one cursor', () => {
  const good = [{ ...BASE, scope: 'project' }, { ...BASE, scope: 'session', session_id: SESSION },
    { ...BASE, scope: 'project', snapshot_id: SNAP }, { ...BASE, scope: 'session', session_id: SESSION, before: SNAP }];
  for (const payload of good) assert.deepEqual(ok('projectChangesList', payload), { ok: true, value: payload }, JSON.stringify(payload));
  const bad = [{ ...BASE, scope: 'session' }, { ...BASE, scope: 'project', session_id: SESSION }, { ...BASE, scope: 'team' },
    { ...BASE }, { ...BASE, scope: 'project', snapshot_id: 'snap_nope' }, { ...BASE, scope: 'project', before: 'snap_01ARZ3NDEKTSV4RRFFQ69G5FA' },
    { ...BASE, scope: 'project', snapshot_id: SNAP, before: SNAP2 }, { ...BASE, scope: 'project', extra: 1 },
    { ...BASE, scope: 'session', session_id: 'nope' }, { team_id: TEAM, scope: 'project' }, null, []];
  for (const payload of bad) assert.equal(ok('projectChangesList', payload).ok, false, JSON.stringify(payload));
});

test('projectChangeRevert takes a project and one snapshot id', () => {
  const good = { ...BASE, snapshot_id: SNAP };
  assert.deepEqual(ok('projectChangeRevert', good), { ok: true, value: good });
  for (const bad of [{ ...BASE }, { ...good, snapshot_id: 'snap_nope' }, { ...good, snapshot_id: SNAP.toLowerCase() },
    { ...good, extra: 1 }, { ...good, snapshot_id: null }]) assert.equal(ok('projectChangeRevert', bad).ok, false, JSON.stringify(bad));
});

test('projectFileWrite: a path, text within 512 KiB of UTF-8 without NUL, and an expected hash or null; all four keys', () => {
  const good = { ...BASE, path: 'src/a.txt', text: 'line\n\ttab', expected_sha256: SHA };
  assert.deepEqual(ok('projectFileWrite', good), { ok: true, value: good });
  assert.equal(ok('projectFileWrite', { ...good, expected_sha256: null, text: '' }).ok, true);
  assert.equal(ok('projectFileWrite', { ...good, text: 'x'.repeat(524_288) }).ok, true, '512 KiB exactly');
  assert.equal(ok('projectFileWrite', { ...good, text: '€'.repeat(174_762) }).ok, true, '174,762 three-byte characters fit');
  const { path: _path, ...noPath } = good;
  const { expected_sha256: _sha, ...noSha } = good;
  const bad = [{ ...good, text: 'x'.repeat(524_289) }, { ...good, text: '€'.repeat(174_763) }, { ...good, text: 'a\u0000b' },
    { ...good, text: 'a\ud800' }, { ...good, text: 5 }, { ...good, expected_sha256: 'abc' }, { ...good, expected_sha256: SHA.toUpperCase() },
    { ...good, expected_sha256: undefined }, { ...good, path: '../x' }, { ...good, path: '.env' }, { ...good, path: '' },
    { ...good, extra: 1 }, noPath, noSha, { ...BASE, path: good.path, text: 'x' }];
  for (const payload of bad) assert.equal(ok('projectFileWrite', payload).ok, false, JSON.stringify(payload).slice(0, 80));
});

// ----------------------------------------------------------------------------- answers

const CHANGE = (extra = {}) => ({ snapshot_id: SNAP, session_id: SESSION, session_title: 'Fix the build', source: 'write_file', path: 'src/a.js',
  status: 'modified', prompter_member_id: MEMBER, approver_member_id: null, rule: false, at: AT, reverted: null, lines_added: 3,
  lines_removed: 1, revert: null, ...extra });
const DIFF = (extra = {}) => ({ additions: 1, deletions: 1, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
  lines: [' keep', '-old', '+new', '\\ No newline at end of file'] }], ...extra });
const PAGE = (extra = {}) => ({ ok: true, changes: [CHANGE(), CHANGE({ snapshot_id: SNAP2, session_id: null, session_title: null, source: 'inline_edit',
  status: 'created', reverted: { by: MEMBER, at: AT }, lines_added: null, lines_removed: null, revert: 'reverted' })], more: true, total_bytes: 4096, ...extra });
const ONE = (extra = {}) => ({ ok: true, change: CHANGE(), diff: DIFF(), diff_reason: null, ...extra });
const list = (answer) => projectAnswer('team.project.changes.list', answer, asked);

test('a Changes page is rebuilt field by field, top-level extras dropped', () => {
  const page = PAGE();
  assert.deepEqual(list({ ...page, leak: 1 }), page);
  assert.deepEqual(list(PAGE({ changes: [], more: false, total_bytes: 0 })), PAGE({ changes: [], more: false, total_bytes: 0 }));
  assert.equal(list(PAGE({ changes: Array.from({ length: 100 }, () => CHANGE()) })).ok, true);
  for (const source of SNAPSHOT_SOURCES) assert.equal(list(PAGE({ changes: [CHANGE({ source })] })).ok, true, source);
  for (const revert of ['reverted', 'not_kept', 'newer', 'changed', 'cleared', 'pending', null]) {
    assert.equal(list(PAGE({ changes: [CHANGE({ revert })] })).ok, true, String(revert));
  }
});

test('one change with its diff, or with the reason it has none, is rebuilt', () => {
  assert.deepEqual(list({ ...ONE(), leak: 1 }), ONE());
  for (const reason of ['cleared', 'too_large', 'unknown', 'binary']) {
    const answer = ONE({ diff: null, diff_reason: reason });
    assert.deepEqual(list(answer), answer, reason);
  }
  const full = DIFF({ hunks: Array.from({ length: MAX_DIFF_HUNKS }, () => ({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1,
    lines: Array.from({ length: MAX_DIFF_LINES }, () => `+${'x'.repeat(MAX_DIFF_LINE_CHARS)}`) })) });
  assert.equal(list(ONE({ diff: full })).ok, true, 'a diff at every bound');
  assert.equal(list(ONE({ diff: DIFF({ hunks: [] }) })).ok, true);
});

test('every broken variant of a Changes answer refuses the whole answer', () => {
  const hunk = (extra) => DIFF({ hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+a'], ...extra }] });
  const refusedAnswers = [
    PAGE({ changes: [{ ...CHANGE(), extra: 1 }] }), PAGE({ changes: [CHANGE({ snapshot_id: 'snap_nope' })] }),
    PAGE({ changes: [CHANGE({ source: 'nope' })] }), PAGE({ changes: [CHANGE({ status: 'deleted' })] }),
    PAGE({ changes: [CHANGE({ path: '' })] }), PAGE({ changes: [CHANGE({ path: 'a\u0007b' })] }), PAGE({ changes: [CHANGE({ path: 'a'.repeat(1025) })] }),
    PAGE({ changes: [CHANGE({ session_title: '' })] }), PAGE({ changes: [CHANGE({ session_title: 'a\nb' })] }),
    PAGE({ changes: [CHANGE({ session_title: 'a'.repeat(121) })] }), PAGE({ changes: [CHANGE({ rule: 'no' })] }),
    PAGE({ changes: [CHANGE({ at: 'yesterday' })] }), PAGE({ changes: [CHANGE({ prompter_member_id: 'someone' })] }),
    PAGE({ changes: [CHANGE({ reverted: { by: MEMBER } })] }), PAGE({ changes: [CHANGE({ reverted: { by: MEMBER, at: AT, extra: 1 } })] }),
    PAGE({ changes: [CHANGE({ lines_added: -1 })] }), PAGE({ changes: [CHANGE({ revert: 'maybe' })] }),
    PAGE({ changes: [CHANGE({ session_id: 'nope' })] }), PAGE({ changes: Array.from({ length: 101 }, () => CHANGE()) }),
    PAGE({ more: 'yes' }), PAGE({ total_bytes: -1 }), { ok: true, changes: [], more: false },
    { ...PAGE(), change: CHANGE() }, { ...PAGE(), diff: null, diff_reason: 'binary' }, { ok: true },
    { ...ONE(), more: false }, ONE({ diff: null, diff_reason: null }), ONE({ diff_reason: 'binary' }), ONE({ diff: null, diff_reason: 'maybe' }),
    ONE({ change: { ...CHANGE(), extra: 1 } }), { ok: true, change: CHANGE() },
    ONE({ diff: { ...DIFF(), extra: 1 } }), ONE({ diff: hunk({ lines: ['xbad'] }) }), ONE({ diff: hunk({ lines: [''] }) }),
    ONE({ diff: hunk({ lines: [7] }) }), ONE({ diff: hunk({ extra: 1 }) }), ONE({ diff: hunk({ oldStart: -1 }) }),
    ONE({ diff: hunk({ lines: [`+${'x'.repeat(MAX_DIFF_LINE_CHARS + 1)}`] }) }),
    ONE({ diff: hunk({ lines: Array.from({ length: MAX_DIFF_LINES + 1 }, () => '+a') }) }),
    ONE({ diff: DIFF({ hunks: Array.from({ length: MAX_DIFF_HUNKS + 1 }, () => ({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+a'] })) }) }),
    ONE({ diff: DIFF({ additions: -1 }) }),
  ];
  refusedAnswers.forEach((answer, index) => assert.ok(invalid(list(answer)), `refused #${index}`));
});

test('revert and write answers are closed', () => {
  const revert = (answer) => projectAnswer('team.project.changes.revert', answer, asked);
  assert.deepEqual(revert({ ok: true, snapshot_id: SNAP, leak: 1 }), { ok: true, snapshot_id: SNAP });
  assert.deepEqual(revert({ ok: true, snapshot_id: null }), { ok: true, snapshot_id: null });
  for (const bad of [{ ok: true }, { ok: true, snapshot_id: 'maybe' }, { ok: true, snapshot_id: 'snap_nope' }, { ok: true, snapshot_id: 5 }]) {
    assert.ok(invalid(revert(bad)), JSON.stringify(bad));
  }
  const write = (answer) => projectAnswer('team.project.files.write', answer, asked);
  assert.deepEqual(write({ ok: true, sha256: SHA, size: 12, snapshot_id: SNAP, leak: 1 }), { ok: true, sha256: SHA, size: 12, snapshot_id: SNAP });
  assert.equal(write({ ok: true, sha256: SHA, size: 0, snapshot_id: null }).ok, true);
  for (const bad of [{ ok: true, sha256: 'abc', size: 1, snapshot_id: null }, { ok: true, sha256: SHA, size: -1, snapshot_id: null },
    { ok: true, sha256: SHA, size: 1 }, { ok: true, size: 1, snapshot_id: null }, { ok: true, sha256: SHA, size: 1, snapshot_id: 'x' }]) {
    assert.ok(invalid(write(bad)), JSON.stringify(bad));
  }
});

test('a failed host answer keeps the existing failure path', () => {
  const answer = projectAnswer('team.project.changes.revert', { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_change_not_found' } }, asked);
  assert.equal(answer.ok, false);
  assert.equal(answer.error.reason, 'team_change_not_found');
});

// ----------------------------------------------------------------------------- the push

test('team_project_changes_changed is pushed as kind changes_changed with its project and conversation only', () => {
  assert.deepEqual(checkedRuleEvent('team_project_changes_changed', { project_id: PROJECT, session_id: SESSION, leak: 1 }),
    { kind: 'changes_changed', project_id: PROJECT, session_id: SESSION });
  assert.deepEqual(checkedRuleEvent('team_project_changes_changed', { project_id: PROJECT, session_id: null }),
    { kind: 'changes_changed', project_id: PROJECT, session_id: null });
  // Row 271: the paths that changed, bounded; one bad path refuses the event.
  assert.deepEqual(checkedRuleEvent('team_project_changes_changed', { project_id: PROJECT, session_id: null, paths: ['site/a.html'] }).paths, ['site/a.html']);
  for (const paths of ['a', [''], ['a\u0000b'], Array(17).fill('a')]) {
    assert.equal(checkedRuleEvent('team_project_changes_changed', { project_id: PROJECT, session_id: null, paths }), null, JSON.stringify(paths).slice(0, 40));
  }
  for (const bad of [{ project_id: 'nope', session_id: null }, { project_id: PROJECT }, { project_id: PROJECT, session_id: 'nope' }, null, 'x']) {
    assert.equal(checkedRuleEvent('team_project_changes_changed', bad), null, JSON.stringify(bad));
  }
});

// ----------------------------------------------------------------------------- one file up (the Files pane's upload)

const crypto = require('node:crypto');
const net = require('node:net');
const { createTeamHttp, singleFileTimeoutMs } = require('../services/team/http-client');
const { createTeamSession } = require('../services/team/team-session');
const { createSingleUpload, writtenOf } = require('../services/team/transfer-single');

test('projectFileUpload: a project path, 1 byte to 64 MiB, and replace as a boolean; it is a local method', () => {
  const good = { ...BASE, path: 'notes/a.md', bytes: new Uint8Array([1, 2]), replace: false };
  assert.equal(ok('projectFileUpload', good).ok, true);
  assert.equal(TEAM_DESCRIPTORS['team.projectFileUpload'].channel, 'team:project-file-upload');
  for (const bad of [{ bytes: new Uint8Array(0) }, { bytes: new Uint8Array(64 * MIB + 1) }, { bytes: 'text' }, { replace: 'yes' },
    { path: '../x' }, { path: '/abs' }, { extra: 1 }]) {
    assert.equal(ok('projectFileUpload', { ...good, ...bad }).ok, false, Object.keys(bad).join());
  }
});

test('the http client sends one file only to a project’s single-file route, 1 byte to 64 MiB', async () => {
  const http = createTeamHttp({ port: 9, launchSecret: new Uint8Array(crypto.randomBytes(32)) });
  const route = `/api/v1/projects/${PROJECT}/files/single`;
  const refused = (error) => error.reason === 'team_request_invalid' || error.reason === 'team_request_too_large';
  for (const bad of ['/api/v1/projects/nope/files/single', `/api/v1/projects/${PROJECT}/files/single/x`, `/api/v1/projects/${PROJECT}/uploads`]) {
    await assert.rejects(http.putSingleFile(bad, Buffer.from('a')), refused, bad);
  }
  for (const body of [Buffer.alloc(0), Buffer.alloc(64 * MIB + 1), 'text']) await assert.rejects(http.putSingleFile(route, body), refused);
  await assert.rejects(http.request('PUT', route, { body: {} }), refused);
  await assert.rejects(http.putPart(route, Buffer.from('a')), refused);
  http.dispose();
});

test('the session names the path, the body hash and absent unless the member chose Replace', async () => {
  const sent = [];
  const fakeHttp = { putSingleFile: async (path, bytes, options) => { sent.push({ path, options }); return { json: { ok: true } }; } };
  const session = createTeamSession({ http: fakeHttp, appVersion: '1.7.0' });
  const client = { client_id: 'cid', client_token: 'tok' };
  await session.putSingleFile(client, { projectId: PROJECT, path: 'a b/ü.md', bytes: Buffer.from('x'), sha256: SHA, replace: false, timeoutMs: 5 });
  await session.putSingleFile(client, { projectId: PROJECT, path: 'a.md', bytes: Buffer.from('x'), sha256: SHA, replace: true, timeoutMs: 5 });
  assert.equal(sent[0].path, `/api/v1/projects/${PROJECT}/files/single`);
  assert.deepEqual(sent[0].options.headers, { 'X-Client-Id': 'cid', 'X-Client-Token': 'tok', 'X-Jenny-File-Path': 'a%20b%2F%C3%BC.md',
    'X-Jenny-File-Sha256': SHA, 'X-Jenny-Expected-Sha256': 'absent' });
  assert.equal(Object.hasOwn(sent[1].options.headers, 'X-Jenny-Expected-Sha256'), false);
});

function linked(putSingleFile, { online = true } = {}) {
  const link = { client: { client_id: 'cid', client_token: 'tok' }, session: { putSingleFile } };
  return { borrow: () => ({ online, link, ensureClient: async () => null }) };
}

test('a single upload hashes the bytes, answers the host’s closed answer, and holds one upload per team', async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = linked(async (_client, args) => { calls.push(args); await gate; return { ok: true, sha256: SHA, size: 2, snapshot_id: SNAP }; });
  const single = createSingleUpload({ manager, teamId: TEAM });
  const first = single.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array([104, 105]), replace: false });
  await new Promise(setImmediate);
  assert.equal((await single.upload({ project_id: PROJECT, path: 'b.md', bytes: new Uint8Array([1]), replace: false })).error.reason, 'team_transfer_busy');
  release();
  assert.deepEqual(await first, { ok: true, sha256: SHA, size: 2, snapshot_id: SNAP });
  assert.equal(calls[0].sha256, crypto.createHash('sha256').update('hi').digest('hex'));
  assert.equal(calls[0].replace, false);
  assert.equal(single.busy(), false);
  // A refusal is the host's reason; an answer with an extra key or a bad hash is not trusted.
  const refusing = createSingleUpload({ manager: linked(async () => ({ ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_change_conflict' } })), teamId: TEAM });
  assert.equal((await refusing.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array([1]), replace: true })).error.reason, 'team_change_conflict');
  assert.equal(writtenOf({ ok: true, sha256: SHA, size: 2, snapshot_id: SNAP, path: 'x' }), null);
  assert.equal(writtenOf({ ok: true, sha256: 'abc', size: 2, snapshot_id: null }), null);
  assert.deepEqual(writtenOf({ ok: true, sha256: SHA, size: 2, snapshot_id: null }), { ok: true, sha256: SHA, size: 2, snapshot_id: null });
});

test('a single upload offline, with no answer, or stopped sends nothing more and says why', async () => {
  const offline = createSingleUpload({ manager: linked(async () => { throw new Error('unreached'); }, { online: false }), teamId: TEAM });
  assert.equal((await offline.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array([1]), replace: false })).error.reason, 'team_not_connected');
  const lost = createSingleUpload({ manager: linked(async () => { throw new Error('reset'); }), teamId: TEAM });
  assert.equal((await lost.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array([1]), replace: false })).error.reason, 'team_not_connected');
  let seen = null;
  const stopping = createSingleUpload({ manager: linked((_client, args) => new Promise((_resolve, reject) => {
    seen = args.signal; args.signal.addEventListener('abort', () => reject(new Error('aborted')));
  })), teamId: TEAM });
  const pending = stopping.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array([1]), replace: false });
  await new Promise(setImmediate);
  stopping.stop();
  assert.equal(seen.aborted, true);
  assert.equal((await pending).error.reason, 'team_disposed');
  assert.equal((await stopping.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array([1]), replace: false })).error.reason, 'team_disposed');
  assert.equal((await stopping.upload({ project_id: PROJECT, path: 'a.md', bytes: new Uint8Array(0), replace: false })).error.reason, 'team_disposed');
});

// ----------------------------------------------------------------------------- the upload's bound follows its size

test('a single upload’s time bound is a floor plus time per MiB at a minimum speed, up to a maximum', async () => {
  const bounds = [];
  const manager = linked(async (_client, args) => { bounds.push(args.timeoutMs); return { ok: true, sha256: SHA, size: 1, snapshot_id: null }; });
  const single = createSingleUpload({ manager, teamId: TEAM });
  for (const size of [1, 20 * MIB, 64 * MIB]) {
    assert.equal((await single.upload({ project_id: PROJECT, path: 'a.bin', bytes: new Uint8Array(size), replace: true })).ok, true);
  }
  assert.deepEqual(bounds, [134_000, 210_000, 386_000], 'a 130 s floor and 4 s a MiB (a minimum of 256 KiB/s)');
  assert.equal(singleFileTimeoutMs(10 ** 12), 600_000, 'never past ten minutes');
});

test('the http client lets one file’s call run past 130 s when asked and stops it at the maximum', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let heard = 0;
  const server = net.createServer(() => { heard += 1; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const http = createTeamHttp({ port: server.address().port, launchSecret: new Uint8Array(crypto.randomBytes(32)), timeoutMs: 150 });
  t.after(() => http.dispose());
  const route = `/api/v1/projects/${PROJECT}/files/single`;
  const outcome = (promise) => { const seen = { error: null }; promise.then(() => { seen.error = 'resolved'; }, (e) => { seen.error = e.reason; }); return seen; };
  const idle = () => new Promise((resolve) => setImmediate(resolve));
  const asked = outcome(http.putSingleFile(route, Buffer.from('a'), { timeoutMs: 386_000 }));
  const greedy = outcome(http.putSingleFile(route, Buffer.from('a'), { timeoutMs: 10 ** 9 }));
  while (heard < 2) await idle();
  t.mock.timers.tick(386_000 - 1);
  await idle();
  assert.deepEqual([asked.error, greedy.error], [null, null], 'both still waiting just before 386 s');
  t.mock.timers.tick(1);
  await idle();
  assert.deepEqual([asked.error, greedy.error], ['team_request_timeout', null], 'the asked bound, no more');
  t.mock.timers.tick(600_000 - 386_000);
  await idle();
  assert.equal(greedy.error, 'team_request_timeout', 'a longer ask is cut at ten minutes');
});
