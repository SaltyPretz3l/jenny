'use strict';

// new-test-file: row 223 Phase 6's project Changes, a new surface: what the host hears about Jenny's writes
// (server/team/project-changes-track.js: the pre-write copy, the finalize on tool_result, attribution, the card digest,
// the collision guard), the operations (server/team/project-changes.js: list, one change with its diff, revert,
// files.write, the kill switch) and the single-file route (server/team/project-file-single-route.js). The storage
// layers are in team-project-changes-store.test.js.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { hostFailure } = require('../../server/api-contract');
const { createProjectChanges } = require('../../server/team/project-changes');
const { createProjectFileSingleRoute } = require('../../server/team/project-file-single-route');
const { readState } = require('../../server/team/project-changes-track');
const { createProjectFileWrite } = require('../../server/team/project-file-write');
const { createProjectFolders } = require('../../server/team/project-folders');

const P = 'project_alpha';
const S1 = 'sess_one';
const S2 = 'sess_two';
const MAYA = 'member_maya';
const DOT = 'member_dot';
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const reasonOf = (answer) => answer?.error?.reason;

// Timers the test fires by hand: `fire()` runs every pending callback, `windows` lists the waits asked for.
function manualTimers() {
  const pending = new Map();
  const timers = { pending, windows: [], next: 1,
    setTimeout: (fn, ms) => { const id = timers.next; timers.next += 1; pending.set(id, fn); timers.windows.push(ms); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    fire: () => { const run = [...pending.values()]; pending.clear(); run.forEach((fn) => fn()); } };
  return timers;
}

function setup(t, { enabled = true, pending = new Map(), parked = [], audit = true, ports = {}, heldMaxBytes, room = () => null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-changes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'projects');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(dir, 'profile'));
  const folders = createProjectFolders({ projectsRoot: root });
  assert.equal(folders.create(P).ok, true);
  const events = [];
  const timers = manualTimers();
  const audited = [];
  const wrote = [];
  // The host's one project chain; `chain.held` is true while a link of it runs.
  const chain = { held: false, tail: Promise.resolve() };
  const serialized = (fn) => {
    const run = chain.tail.then(async () => { chain.held = true; try { return await fn(); } finally { chain.held = false; } });
    chain.tail = run.catch(() => {});
    return run;
  };
  let clock = Date.parse('2026-12-07T15:00:00.000Z');
  const backend = new EventEmitter();
  backend.pendingToolApprovals = pending;
  const titles = { [S1]: 'Release notes colours', [S2]: 'Token audit' };
  backend.sessionStore = { peekSessionSummary: (id) => (Object.hasOwn(titles, id) ? { project_id: P, title: titles[id] } : null) };
  const changes = createProjectChanges({
    config: { userDataPath: path.join(dir, 'profile') },
    approvals: { projectOf: (id) => (id === S1 || id === S2 ? P : null), prompterFor: () => MAYA,
      append: (entry) => { audited.push(entry); return { ok: audit }; } },
    review: { targetPathOf: (_p, tool, input) => (['write_file', 'edit_file'].includes(tool) && typeof input?.path === 'string' ? input.path : null) },
    folders: { readListed: folders.readListed, writeFile: folders.writeFile, removeFile: folders.removeFile, stageFile: folders.stageFile,
      dropStaged: folders.dropStaged, serialized, ...ports },
    single: () => ({ gate: () => null, room: async () => room(), wrote: (...args) => wrote.push(args) }),
    directory: { activeMemberIds: () => [], memberActor: () => null },
    authorize: (actor) => ({ ok: actor.device_id !== 'device_outsider' }),
    backend: () => backend, parkedTargets: () => parked, publish: (type, payload) => events.push([type, payload]),
    clock: () => clock, enabled, heldMaxBytes, timers,
  });
  const detach = changes.attach(backend);
  t.after(() => detach.forEach((stop) => stop()));
  const file = (rel) => path.join(root, P, ...rel.split('/'));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); fs.writeFileSync(file(rel), text); };
  // The command's own check, asked again before a write: `access.refusal` is what it answers now.
  const access = { refusal: null };
  const call = (member = DOT, device = 'device_dot') => ({ actor: { member_id: member, device_id: device }, recheck: () => access.refusal });
  const run = (operation, params, who) => changes.dispatch({ operation }, { ...call(who), params });
  // One Jenny write through the ports: approved, written by "the sidecar", then its tool_result.
  async function jennyWrites(rel, text, { sessionId = S1, callId = 'call_1', approver = DOT, ruleSeq = null } = {}) {
    if (ruleSeq) backend.emit('chat-stream', { type: 'tool_use', sessionId, callId, approvalId: 'a', status: 'approved', teamRuleSeq: ruleSeq });
    else changes.noteApprover({ sessionId, callId, memberId: approver });
    await backend.teamChanges.beforeWrite({ sessionId, streamId: 'stream_1', callId, toolName: 'write_file', input: { path: rel } });
    put(rel, text);
    backend.emit('chat-stream', { type: 'tool_result', sessionId, callId, toolName: 'write_file', isError: false });
    await new Promise((resolve) => { setTimeout(resolve, 30); });
  }
  return { access, changes, folders, backend, events, timers, audited, wrote, chain, root, file, put, run, jennyWrites, titles, advance: (ms) => { clock += ms; } };
}

test('a Jenny write is listed with who asked and who allowed, and its diff', async (t) => {
  const h = setup(t);
  h.put('src/tokens.css', ':root {\n  --a: 1;\n}\n');
  await h.jennyWrites('src/tokens.css', ':root {\n  --a: 1;\n  --b: 2;\n}\n');
  const listed = await h.run('team.project.changes.list', { project_id: P, scope: 'session', session_id: S1 });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.changes.length, 1);
  const [change] = listed.changes;
  assert.deepEqual([change.path, change.status, change.prompter_member_id, change.approver_member_id, change.rule, change.revert,
    change.lines_added, change.lines_removed, change.session_title], ['src/tokens.css', 'modified', MAYA, DOT, false, null, 1, 0,
    'Release notes colours']);
  h.timers.fire();
  assert.deepEqual([h.events.at(-1)[0], h.events.at(-1)[1].session_id, h.events.at(-1)[1].paths.length > 0], ['team_project_changes_changed', S1, true]);
  const one = await h.run('team.project.changes.list', { project_id: P, scope: 'project', snapshot_id: change.snapshot_id });
  assert.equal(one.change.revert, null);
  assert.equal(one.diff.additions, 1);
  assert.ok(one.diff.hunks[0].lines.includes('+  --b: 2;'));
});

test('a rule-allowed write names the rule, a created file has no earlier bytes, an unchanged one adds nothing', async (t) => {
  const h = setup(t);
  await h.jennyWrites('notes.md', '# Notes\n', { ruleSeq: 4 });
  h.put('same.txt', 'x');
  await h.jennyWrites('same.txt', 'x', { callId: 'call_2' });
  const listed = await h.run('team.project.changes.list', { project_id: P, scope: 'project' });
  assert.equal(listed.changes.length, 1);
  assert.deepEqual([listed.changes[0].status, listed.changes[0].rule, listed.changes[0].approver_member_id], ['created', true, null]);
});

test('revert puts the earlier bytes back, is itself listed, and marks the change reverted', async (t) => {
  const h = setup(t);
  h.put('a.txt', 'one\n');
  await h.jennyWrites('a.txt', 'two\n');
  const id = (await h.run('team.project.changes.list', { project_id: P, scope: 'project' })).changes[0].snapshot_id;
  const reverted = await h.run('team.project.changes.revert', { project_id: P, snapshot_id: id });
  assert.equal(reverted.ok, true, JSON.stringify(reverted));
  assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'one\n');
  assert.deepEqual(h.audited.at(-1), { kind: 'file_reverted', project_id: P, actor_member_id: DOT, detail: { bytes: 4 } });
  const listed = (await h.run('team.project.changes.list', { project_id: P, scope: 'session', session_id: S1 })).changes;
  assert.deepEqual(listed.map((c) => [c.source, c.reverted?.by ?? null, c.revert]), [['revert', null, null], ['write_file', DOT, 'reverted']]);
  assert.equal(reasonOf(await h.run('team.project.changes.revert', { project_id: P, snapshot_id: id })), 'team_change_not_revertable');
  // The revert itself can be put back.
  assert.equal((await h.run('team.project.changes.revert', { project_id: P, snapshot_id: reverted.snapshot_id })).ok, true);
  assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'two\n');
});

test('revert never clobbers a newer edit, and removes a file the change created', async (t) => {
  const h = setup(t);
  h.put('a.txt', 'one');
  await h.jennyWrites('a.txt', 'two');
  const [first] = (await h.run('team.project.changes.list', { project_id: P, scope: 'project' })).changes;
  h.put('a.txt', 'someone else');
  assert.equal((await h.run('team.project.changes.list', { project_id: P, scope: 'project', snapshot_id: first.snapshot_id })).change.revert, 'changed');
  assert.equal(reasonOf(await h.run('team.project.changes.revert', { project_id: P, snapshot_id: first.snapshot_id })), 'team_change_conflict');
  assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'someone else');
  await h.jennyWrites('made.txt', 'new', { callId: 'call_2' });
  const made = (await h.run('team.project.changes.list', { project_id: P, scope: 'project' })).changes[0];
  assert.equal(made.status, 'created');
  assert.equal((await h.run('team.project.changes.revert', { project_id: P, snapshot_id: made.snapshot_id })).ok, true);
  assert.equal(fs.existsSync(h.file('made.txt')), false);
  assert.equal(reasonOf(await h.run('team.project.changes.revert', { project_id: P, snapshot_id: 'snap_missing' })), 'team_change_not_found');
});

test('a person write waits while an approval targets the same file', async (t) => {
  const pending = new Map([['approval_x', { sessionId: S2, toolName: 'edit_file', toolInput: { path: 'a.txt' } }]]);
  const h = setup(t, { pending });
  h.put('a.txt', 'one');
  const written = await h.run('team.project.files.write', { project_id: P, path: 'a.txt', text: 'mine', expected_sha256: sha('one') });
  assert.equal(reasonOf(written), 'team_change_pending');
  assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'one');
});

test('a person write waits while an allowed Jenny write has not reported its result (revert shares the check)', async (t) => {
  const h = setup(t);
  h.put('a.txt', 'one');
  await h.backend.teamChanges.beforeWrite({ sessionId: S1, streamId: 'stream_1', callId: 'call_9', toolName: 'write_file', input: { path: 'a.txt' } });
  const params = { project_id: P, path: 'a.txt', text: 'mine', expected_sha256: sha('one') };
  assert.equal(reasonOf(await h.run('team.project.files.write', params)), 'team_change_pending');
  h.advance(3 * 60 * 1000); // a turn that never reported its result stops holding the file
  assert.equal((await h.run('team.project.files.write', params)).ok, true);
});

test('files.write: create, expected hash, conflict, not text, sensitive path, audit first', async (t) => {
  const h = setup(t);
  const created = await h.run('team.project.files.write', { project_id: P, path: 'notes/meeting.md', text: '# Hi\n', expected_sha256: null });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.sha256, sha('# Hi\n'));
  assert.deepEqual(h.audited.at(-1), { kind: 'file_edited_inline', project_id: P, actor_member_id: DOT, detail: { bytes: 5 } });
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: 'notes/meeting.md', text: 'x', expected_sha256: null })),
    'team_change_conflict');
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: 'notes/meeting.md', text: 'x', expected_sha256: sha('old') })),
    'team_change_conflict');
  const saved = await h.run('team.project.files.write', { project_id: P, path: 'notes/meeting.md', text: '# Hi there\n', expected_sha256: created.sha256 });
  assert.equal(saved.ok, true);
  assert.equal(fs.readFileSync(h.file('notes/meeting.md'), 'utf8'), '# Hi there\n');
  h.put('bin.dat', Buffer.from([1, 0, 2]));
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: 'bin.dat', text: 'x', expected_sha256: sha(Buffer.from([1, 0, 2])) })),
    'team_file_not_text');
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: '.env', text: 'x', expected_sha256: null })),
    'team_project_path_invalid');
  const listed = (await h.run('team.project.changes.list', { project_id: P, scope: 'project' })).changes;
  assert.deepEqual(listed.map((c) => [c.source, c.session_id, c.prompter_member_id, c.status]),
    [['inline_edit', null, DOT, 'modified'], ['inline_edit', null, DOT, 'created']]);
  assert.equal(listed[1].revert, 'newer');
});

test('an audit that cannot be written refuses the write and changes nothing', async (t) => {
  const h = setup(t, { audit: false });
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: 'a.md', text: 'x', expected_sha256: null })),
    'team_audit_unavailable');
  assert.equal(fs.existsSync(h.file('a.md')), false);
});

test('a conversation list needs the conversation, in this project, readable by the caller', async (t) => {
  const h = setup(t);
  assert.equal(reasonOf(await h.run('team.project.changes.list', { project_id: P, scope: 'session', session_id: 'sess_elsewhere' })), 'team_not_found');
  assert.equal(reasonOf(await h.changes.dispatch({ operation: 'team.project.changes.list' },
    { actor: { member_id: DOT, device_id: 'device_outsider' }, params: { project_id: P, scope: 'session', session_id: S1 } })), 'team_not_found');
});

test('collision: a change in another conversation within a day, and another approval waiting on the file', async (t) => {
  const pending = new Map();
  const h = setup(t, { pending });
  h.put('src/tokens.css', 'a');
  await h.jennyWrites('src/tokens.css', 'b', { sessionId: S2, approver: MAYA });
  const warned = h.changes.collisionFor(P, S1, 'edit_file', { path: 'src/tokens.css' });
  assert.deepEqual([warned.path, warned.edited.session_id, warned.edited.title, warned.edited.approver_member_id, warned.pending],
    ['src/tokens.css', S2, 'Token audit', MAYA, null]);
  assert.equal(h.changes.collisionFor(P, S2, 'edit_file', { path: 'src/tokens.css' }), null, 'its own conversation is no collision');
  h.titles[S2] = 'Token\u2028audit\u2029';
  assert.equal(h.changes.collisionFor(P, S1, 'edit_file', { path: 'src/tokens.css' }).edited.title, 'Token audit', 'one line on the client');
  h.titles[S2] = 'Token audit';
  assert.equal(h.changes.collisionFor(P, S1, 'read_file', { path: 'src/tokens.css' }), null);
  pending.set('approval_y', { sessionId: S2, toolName: 'write_file', toolInput: { path: 'SRC/tokens.css' } });
  assert.deepEqual(h.changes.collisionFor(P, S1, 'edit_file', { path: 'src/tokens.css' }).pending, { session_id: S2, title: 'Token audit' });
  pending.clear();
  h.advance(25 * 60 * 60 * 1000);
  assert.equal(h.changes.collisionFor(P, S1, 'edit_file', { path: 'src/tokens.css' }), null, 'past the window');
});

test('the card digest: an Allow finds the file changed since its card opened', async (t) => {
  const pending = new Map();
  const h = setup(t, { pending });
  h.put('a.txt', 'one');
  pending.set('approval_1', { sessionId: S1, toolName: 'write_file', toolInput: { path: 'a.txt' } });
  h.backend.emit('chat-stream', { type: 'tool_approval_needed', sessionId: S1, approvalId: 'approval_1', toolName: 'write_file', input: {} });
  const ask = { approvalId: 'approval_1', projectId: P, toolName: 'write_file', input: { path: 'a.txt' } };
  assert.equal(await h.changes.targetChanged(ask), false);
  h.put('a.txt', 'two');
  assert.equal(await h.changes.targetChanged(ask), true);
  assert.equal(await h.changes.targetChanged({ ...ask, approvalId: 'approval_unknown' }), true, 'a digest that was dropped is not allowed blind (JB-597)');
  assert.equal(await h.changes.targetChanged({ ...ask, approvalId: 'approval_unknown', input: {} }), false, 'a call without a file');
  assert.equal(await h.changes.targetChanged({ ...ask, input: { path: 'b.txt' } }), true, 'a target nobody read at card open is not allowed blind');
});

test('off: no copies, no collision, every operation answers team_changes_off', async (t) => {
  const h = setup(t, { enabled: false });
  assert.equal(h.backend.teamChanges.beforeWrite.length >= 0, true);
  await h.jennyWrites('a.txt', 'x');
  assert.equal(reasonOf(await h.run('team.project.changes.list', { project_id: P, scope: 'project' })), 'team_changes_off');
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: 'b.md', text: 'x', expected_sha256: null })), 'team_changes_off');
  assert.equal(h.changes.collisionFor(P, S1, 'edit_file', { path: 'a.txt' }), null);
  assert.equal(h.changes.enabled(), false);
});

// ---- the single-file route ----

function request(method, url, headers, body) {
  // Paused as Node's request is: the body flows once a data listener or resume() asks for it.
  const req = new EventEmitter();
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    setImmediate(() => { if (body.length) req.emit('data', body); req.emit('end'); });
  };
  Object.assign(req, { method, url, headers, socket: { destroy() {} }, resume: start, destroy() {} });
  req.on = function on(event, listener) { EventEmitter.prototype.on.call(this, event, listener); if (event === 'data') start(); return this; };
  return req;
}
function response() {
  const res = new EventEmitter();
  Object.assign(res, { statusCode: 0, headers: {}, body: '', headersSent: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers); this.headersSent = true; },
    end(chunk) { this.body += chunk ? String(chunk) : ''; this.headersSent = true; this.emit('finish'); },
    once: EventEmitter.prototype.once });
  return res;
}
async function putFile(h, rel, body, { expected, sha256: digest = sha(body), length = String(body.length), guard = () => ({ ok: true }) } = {}) {
  const route = createProjectFileSingleRoute({ single: () => ({ gate: () => null }), changes: () => h.changes, maxBytes: 1024 });
  const headers = { 'content-length': length, 'x-jenny-file-path': encodeURIComponent(rel), 'x-jenny-file-sha256': digest,
    ...(expected === undefined ? {} : { 'x-jenny-expected-sha256': expected }) };
  const res = response();
  const finished = new Promise((resolve) => { res.once('finish', resolve); });
  const handled = await route({ pathname: `/api/v1/projects/${P}/files/single`, request: request('PUT', '', headers, body), response: res,
    authorized: true, guard, actor: { member_id: DOT }, deviceId: 'device_dot' });
  assert.equal(handled, true);
  await finished;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

test('route: one file in, replaced in place with its copy kept, refused on bad input', async (t) => {
  const h = setup(t);
  const added = await putFile(h, 'docs/a.txt', Buffer.from('hello'), { expected: 'absent' });
  assert.equal(added.status, 200, JSON.stringify(added));
  assert.equal(fs.readFileSync(h.file('docs/a.txt'), 'utf8'), 'hello');
  assert.deepEqual(h.audited.at(-1).detail, { files: 1, bytes: 5, skipped: 0 });
  assert.equal((await putFile(h, 'docs/a.txt', Buffer.from('again'), { expected: 'absent' })).body.error.reason, 'team_change_conflict');
  assert.equal((await putFile(h, 'docs/a.txt', Buffer.from('world'))).status, 200);
  const listed = (await h.run('team.project.changes.list', { project_id: P, scope: 'project' })).changes;
  assert.deepEqual(listed.map((c) => [c.source, c.status]), [['upload', 'modified'], ['upload', 'created']]);
  assert.equal((await putFile(h, '.git/config', Buffer.from('x'))).body.error.reason, 'team_project_path_invalid');
  assert.equal((await putFile(h, 'b.txt', Buffer.from('x'), { sha256: sha('y') })).body.error.reason, 'team_upload_hash_mismatch');
  assert.equal((await putFile(h, 'b.txt', Buffer.from('x'), { length: '2048' })).body.error.reason, 'team_upload_size_limit');
  assert.equal((await putFile(h, 'b.txt', Buffer.from('x'), { expected: 'nope' })).body.error.reason, 'team_upload_manifest_invalid');
  assert.equal(fs.existsSync(h.file('b.txt')), false);
});

// ---------------------------------------------------------------- row 223 closeout (ledger L29, L30, L32, L71, L74)

const tick = (ms = 30) => new Promise((resolve) => { setTimeout(resolve, ms); });
const listed = async (h) => (await h.run('team.project.changes.list', { project_id: P, scope: 'project' })).changes;

// JB-440: the role ended while the write was staged, waited for the chain or measured the project's room.
test('a write, an upload and a revert whose member lost the right on the way write, audit and keep nothing', async (t) => {
  const refusal = hostFailure('forbidden', 'role_forbidden');
  let onRoom = () => {};
  const h = setup(t, { room: () => { onRoom(); return null; } });
  h.put('a.txt', 'one');
  await h.jennyWrites('a.txt', 'two');
  const [change] = await listed(h);
  const before = h.audited.length;
  onRoom = () => { h.access.refusal = refusal; };
  const lost = async (name, run) => {
    h.access.refusal = null;
    assert.equal(reasonOf(await run()), 'role_forbidden', name);
    h.access.refusal = null;
    assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'two', name);
    assert.equal(fs.existsSync(h.file('new.txt')), false, name);
    assert.equal(h.audited.length, before, `${name}: nothing audited`);
    assert.deepEqual((await listed(h)).map((item) => item.snapshot_id), [change.snapshot_id], `${name}: no change kept`);
    assert.deepEqual(fs.readdirSync(h.root).filter((entry) => entry.startsWith('.jenny-write-')), [], `${name}: the staged file is dropped`);
  };
  await lost('the editor', () => h.run('team.project.files.write', { project_id: P, path: 'new.txt', text: 'x', expected_sha256: null }));
  await lost('a revert', () => h.run('team.project.changes.revert', { project_id: P, snapshot_id: change.snapshot_id }));
  await lost('an upload', async () => (await putFile(h, 'a.txt', Buffer.from('mine'),
    { guard: () => (h.access.refusal ?? { ok: true }) })).body);
  onRoom = () => {};
  assert.equal((await h.run('team.project.changes.revert', { project_id: P, snapshot_id: change.snapshot_id })).ok, true, 'a member who kept the right');
});

test('a write or a revert with no recheck is a programming error, not a pass (JB-440)', async (t) => {
  const h = setup(t);
  h.put('a.txt', 'one');
  await h.jennyWrites('a.txt', 'two');
  const [change] = await listed(h);
  const actor = { member_id: DOT, device_id: 'device_dot' };
  await assert.rejects(h.changes.writeOne({ projectId: P, path: 'b.txt', bytes: Buffer.from('x'), expected: null, memberId: DOT, source: 'upload',
    audit: { kind: 'files_uploaded', detail: { bytes: 1 } } }), TypeError);
  await assert.rejects(h.changes.dispatch({ operation: 'team.project.files.write' },
    { actor, params: { project_id: P, path: 'b.txt', text: 'x', expected_sha256: null } }), TypeError);
  await assert.rejects(h.changes.dispatch({ operation: 'team.project.changes.revert' },
    { actor, params: { project_id: P, snapshot_id: change.snapshot_id } }), TypeError);
  assert.deepEqual([fs.existsSync(h.file('b.txt')), fs.readFileSync(h.file('a.txt'), 'utf8'), h.audited], [false, 'two', []]);
});

test('a person write already running when a Jenny write is allowed is not credited to Jenny (L32)', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let running;
  const started = new Promise((resolve) => { running = resolve; });
  let folders;
  const h = setup(t, { ports: { writeFile: async (...args) => { running(); await gate; return folders.writeFile(...args); } } });
  folders = h.folders;
  h.put('a.txt', 'one');
  const person = h.run('team.project.files.write', { project_id: P, path: 'a.txt', text: 'mine', expected_sha256: sha('one') });
  await started;
  const held = h.backend.teamChanges.beforeWrite({ sessionId: S1, streamId: 'stream_1', callId: 'call_1', toolName: 'edit_file', input: { path: 'a.txt' } });
  await tick();
  release();
  assert.equal((await person).ok, true);
  await held;
  // Jenny's edit fails on the changed text: the file is as the person left it.
  h.backend.emit('chat-stream', { type: 'tool_result', sessionId: S1, callId: 'call_1', toolName: 'edit_file', isError: true });
  await tick();
  assert.deepEqual((await listed(h)).map((change) => change.source), ['inline_edit']);
});

test('the bytes held for allowed writes stay within their bound when writes are allowed together (L30)', async (t) => {
  const h = setup(t, { heldMaxBytes: 10 });
  h.put('a.txt', '12345678');
  h.put('b.txt', 'abcdefgh');
  const before = (rel, callId) => h.backend.teamChanges.beforeWrite({ sessionId: S1, streamId: 'stream_1', callId, toolName: 'write_file', input: { path: rel } });
  await Promise.all([before('a.txt', 'call_a'), before('b.txt', 'call_b')]);
  h.put('a.txt', 'changed a');
  h.put('b.txt', 'changed b');
  for (const callId of ['call_a', 'call_b']) h.backend.emit('chat-stream', { type: 'tool_result', sessionId: S1, callId, toolName: 'write_file', isError: false });
  // Both records are written after the event; a busy machine can take longer than any fixed wait.
  for (let i = 0; i < 100 && (await listed(h)).length < 2; i += 1) await tick(20);
  assert.deepEqual((await listed(h)).map((change) => change.revert).sort(), ['not_kept', null].sort());
});

test('a person write puts its bytes on disk before it takes the project chain (L29)', async (t) => {
  const staged = [];
  let folders;
  const h = setup(t, { ports: { stageFile: (bytes) => { staged.push(h.chain.held); return folders.stageFile(bytes); } } });
  folders = h.folders;
  const written = await h.run('team.project.files.write', { project_id: P, path: 'notes/a.txt', text: 'mine', expected_sha256: null });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.deepEqual(staged, [false]);
  assert.equal(fs.readFileSync(h.file('notes/a.txt'), 'utf8'), 'mine');
  assert.deepEqual(fs.readdirSync(h.root).filter((name) => name.startsWith('.jenny-write-')), [], 'no staged file is left');
  // A refused write leaves no staged file either.
  assert.equal(reasonOf(await h.run('team.project.files.write', { project_id: P, path: 'notes/a.txt', text: 'x', expected_sha256: null })), 'team_change_conflict');
  assert.deepEqual(fs.readdirSync(h.root).filter((name) => name.startsWith('.jenny-write-')), []);
});

test('a replaced file keeps its mode, and a new file on a volume without hard links is renamed into place (L71, L74)', async (t) => {
  const h = setup(t);
  h.put('a.txt', 'one');
  const modes = [];
  const writer = createProjectFileWrite({ projects: h.root, gate: () => null, chmod: (file, mode) => modes.push([path.basename(file).slice(0, 13), mode]) });
  const now = await h.folders.readListed(P, 'a.txt', 64);
  assert.equal((await writer.write(P, 'a.txt', Buffer.from('two'), now.identity)).ok, true);
  assert.deepEqual(modes, [['.jenny-write-', fs.statSync(h.file('a.txt')).mode & 0o777]]);
  const link = fs.linkSync;
  const rename = fs.renameSync;
  const renamed = [];
  fs.linkSync = () => { throw Object.assign(new Error('no links'), { code: 'EPERM' }); };
  fs.renameSync = (from, to) => { renamed.push(path.basename(to)); return rename(from, to); };
  t.after(() => { fs.linkSync = link; fs.renameSync = rename; });
  assert.equal((await writer.write(P, 'new.txt', Buffer.from('fresh'), { absent: true })).ok, true);
  fs.linkSync = link;
  fs.renameSync = rename;
  assert.deepEqual(renamed, ['new.txt']);
  assert.equal(fs.readFileSync(h.file('new.txt'), 'utf8'), 'fresh');
});

test('a file past the keep limit is told apart by all of its bytes (L74)', async (t) => {
  const h = setup(t);
  const big = Buffer.alloc(33 * 1024 * 1024, 7);
  fs.writeFileSync(h.file('big.bin'), big);
  const first = await readState(h.folders, P, 'big.bin');
  big[big.length - 1] = 8;
  fs.writeFileSync(h.file('big.bin'), big);
  const second = await readState(h.folders, P, 'big.bin');
  assert.deepEqual([first.ok, first.bytes, second.ok, second.size], [true, null, true, big.length]);
  assert.notEqual(first.sha256, second.sha256);
  assert.equal(second.sha256, crypto.createHash('sha256').update(big).digest('hex'));
});

test('an Allow does not read an unchanged file again (L74)', async (t) => {
  const reads = [];
  let folders;
  const h = setup(t, { ports: { readListed: (project, rel, max, options) => { reads.push(max); return folders.readListed(project, rel, max, options); } } });
  folders = h.folders;
  h.put('a.txt', 'one');
  h.backend.emit('chat-stream', { type: 'tool_approval_needed', sessionId: S1, approvalId: 'approval_1', toolName: 'edit_file', input: { path: 'a.txt' } });
  await tick();
  const check = { approvalId: 'approval_1', projectId: P, toolName: 'edit_file', input: { path: 'a.txt' } };
  assert.equal(await h.changes.targetChanged(check), false);
  assert.equal(reads.filter((max) => max > 0).length, 1, 'one read of the bytes, at card open');
  h.put('a.txt', 'two!');
  assert.equal(await h.changes.targetChanged(check), true);
});

// L37. Fault: the host ended every request that had not arrived in full after its 120 s request timeout, so a 64 MiB
// file over a slow relay was cut however long the member's client waited.
test('one whole file may take longer to arrive than a command, by its declared size (L37)', () => {
  const { singleReceiveMs } = require('../../server/team/project-file-single-route');
  const { singleFileTimeoutMs } = require('../../services/team/http-client');
  const MIB = 1024 * 1024;
  const put = (length, url = '/api/v1/projects/project_a/files/single', method = 'PUT') =>
    ({ method, url, headers: { 'content-length': String(length) } });
  assert.equal(singleReceiveMs(put(64 * MIB), 120_000), 120_000 + 64 * 4_000);
  assert.equal(singleReceiveMs(put(1), 120_000), 124_000);
  assert.equal(singleReceiveMs(put(64 * MIB), 590_000), 600_000, 'never past ten minutes');
  assert.equal(singleReceiveMs(put(64 * MIB), 700_000), 700_000, 'never below what the owner configured');
  // A declared size past the route's own limit buys no more time than the limit does (the route refuses it anyway).
  assert.equal(singleReceiveMs(put(4096 * MIB), 120_000), 120_000 + 64 * 4_000);
  // Every other request keeps the plain deadline.
  assert.equal(singleReceiveMs(put(64 * MIB, '/api/v1/commands', 'POST'), 120_000), 120_000);
  assert.equal(singleReceiveMs(put(64 * MIB, '/api/v1/projects/project_a/files/single', 'POST'), 120_000), 120_000);
  assert.equal(singleReceiveMs({ method: 'PUT', url: '/api/v1/projects/project_a/files/single', headers: {} }, 120_000), 120_000);
  // The member's client never gives up before the host does.
  for (const size of [1, MIB, 16 * MIB, 64 * MIB]) assert.ok(singleFileTimeoutMs(size) >= singleReceiveMs(put(size), 120_000));
});

// L31. Fault: every file of one tool run or one upload told the project's viewers to read the Changes list again.
test('a burst of changes makes one announce per project, a later change a second one, and dispose drops the wait (L31)', async (t) => {
  const h = setup(t);
  for (let n = 0; n < 10; n += 1) {
    const done = await h.changes.writeOne({ projectId: P, path: `burst/f${n}.txt`, bytes: Buffer.from(`v${n}`), expected: null,
      memberId: MAYA, source: 'upload', recheck: () => null, audit: { kind: 'files_uploaded', detail: { bytes: 2 } } });
    assert.equal(done.ok, true, JSON.stringify(done));
  }
  assert.deepEqual(h.events, [], 'nothing is sent while the window is open');
  assert.equal(h.timers.pending.size, 1, 'one wait for the project, not one per change');
  assert.ok(h.timers.windows[0] <= 250, 'a short window');
  h.timers.fire();
  assert.deepEqual(h.events, [['team_project_changes_changed', { project_id: P, session_id: null,
    paths: Array.from({ length: 10 }, (_v, n) => `burst/f${n}.txt`) }]], 'row 271: with what changed, newest last');
  const later = await h.changes.writeOne({ projectId: P, path: 'later.txt', bytes: Buffer.from('x'), expected: null,
    memberId: MAYA, source: 'upload', recheck: () => null, audit: { kind: 'files_uploaded', detail: { bytes: 1 } } });
  assert.equal(later.ok, true);
  h.timers.fire();
  assert.equal(h.events.length, 2, 'a change after the window announces again');
  // Row 271: a folder upload's files are told and never kept as changes; the newest 16 are named, one named again moves last.
  h.changes.placed(P, Array.from({ length: 20 }, (_v, n) => `site/p${n}.html`));
  h.changes.placed(P, ['site/p10.html']);
  h.timers.fire();
  const told = h.events.pop()[1];
  assert.deepEqual([told.paths.length, told.paths[0], told.paths.at(-1), told.session_id], [16, 'site/p4.html', 'site/p10.html', null]);
  await h.changes.writeOne({ projectId: P, path: 'last.txt', bytes: Buffer.from('y'), expected: null,
    memberId: MAYA, source: 'upload', recheck: () => null, audit: { kind: 'files_uploaded', detail: { bytes: 1 } } });
  assert.equal(h.timers.pending.size, 1);
  h.changes.dispose();
  assert.equal(h.timers.pending.size, 0, 'dispose clears the wait');
  h.timers.fire();
  assert.equal(h.events.length, 2, 'and nothing is sent after it');
});

test('a burst across conversations names none, a burst in one names it (L31)', async (t) => {
  const h = setup(t);
  h.put('a.txt', 'one');
  await h.jennyWrites('a.txt', 'two', { sessionId: S1, callId: 'call_a' });
  h.put('b.txt', 'one');
  await h.jennyWrites('b.txt', 'two', { sessionId: S1, callId: 'call_b' });
  h.timers.fire();
  assert.deepEqual(h.events.map(([, payload]) => payload.session_id), [S1]);
  h.put('c.txt', 'one');
  await h.jennyWrites('c.txt', 'two', { sessionId: S1, callId: 'call_c' });
  h.put('d.txt', 'one');
  await h.jennyWrites('d.txt', 'two', { sessionId: S2, callId: 'call_d' });
  h.timers.fire();
  assert.deepEqual(h.events.map(([, payload]) => payload.session_id), [S1, null]);
});
