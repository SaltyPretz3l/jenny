'use strict';

// new-test-file: row 256, the linked folder's quick check (project-link-status.js), its richer base and link fields
// (project-links.js), the Git note (link-git-note.js), the finished-only time rule and the update preview's lists and room,
// against fakes and temp folders. The transfers' end-to-end tests stay in tests/team-project-transfer.test.js.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { readGitNote } = require('../services/team/link-git-note');
const { createLinkStatus } = require('../services/team/project-link-status');
const { createProjectLinks } = require('../services/team/project-links');
const { createProjectTransfers } = require('../services/team/project-transfer');
const { TransferEnd } = require('../services/team/transfer-common');
const { planImport } = require('../services/team/transfer-import');

const P = 'project_aaaaaaaaaaaa';
const TEAM = 'team_a';
const T0 = Date.parse('2026-12-10T00:00:00.000Z');
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const HEX = 'a'.repeat(40);

function tempDir(t, prefix = 'jenny-link-status-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync.native(dir);
}

const write = (root, name, text = name) => {
  const at = path.join(root, ...name.split('/'));
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
};

// The base entry of each named file as it is on disk now.
const entryOn = (root, name) => {
  const at = path.join(root, ...name.split('/'));
  const stat = fs.lstatSync(at);
  return { sha256: sha(fs.readFileSync(at)), size: stat.size, mtime_ms: stat.mtimeMs };
};
const baseOn = (root, names) => new Map(names.map((name) => [name, entryOn(root, name)]));

// A profile with a team directory, the links store on a clock the test moves, and a linked folder `site`.
function world(t, { files = {}, leaveOut = false, linked = true, base } = {}) {
  const userDataPath = tempDir(t, 'jenny-link-profile-');
  fs.mkdirSync(path.join(userDataPath, 'team', TEAM), { recursive: true });
  const clock = { ms: 1000 };
  const links = createProjectLinks({ userDataPath, clock: () => clock.ms });
  const root = path.join(tempDir(t, 'jenny-link-src-'), 'site');
  fs.mkdirSync(root);
  for (const [name, text] of Object.entries(files)) write(root, name, text);
  const seed = (entries = base ?? baseOn(root, Object.keys(files).filter((name) => !name.startsWith('.')))) =>
    links.set(TEAM, P, { folderPath: root, folder: 'site', leaveOut, hostMark: '' }, entries);
  if (linked) assert.equal(seed(), true);
  return { userDataPath, clock, links, root, seed, baseFile: path.join(userDataPath, 'team', TEAM, `project-link-${P}.json`) };
}

// A fake team manager. `changes` is the project's history, newest first; a page is `pageSize` of them.
function fakeManager({ changes = [], pageSize = 100, member = 'member_me', fail = null, wait = null } = {}) {
  const sent = [];
  return {
    sent,
    snapshot: () => ({ member_id: member }),
    command: async (operation, params) => {
      sent.push([operation, params]);
      if (wait) await wait;
      if (fail === 'throw') throw new Error('link lost');
      if (fail) return { ok: false, error: { code: 'CMP-HOST-0005', reason: fail } };
      const from = typeof params.before === 'string' ? changes.findIndex((c) => c.snapshot_id === params.before) + 1 : 0;
      const page = changes.slice(from, from + pageSize);
      return { ok: true, changes: page, more: from + pageSize < changes.length };
    },
  };
}

let serial = 0;
const change = (path_, { by = 'member_x', source = 'inline_edit', at = T0 + 5000 } = {}) => {
  serial += 1;
  return { snapshot_id: `snap_${String(serial).padStart(26, '0')}`, source, path: path_, prompter_member_id: by, at: new Date(at).toISOString() };
};

const noGit = async () => null;
const statusOf = (w, manager, options = {}) => createLinkStatus({ manager, teamId: TEAM, links: w.links, git: noGit, online: () => true, ...options });

// ---------------------------------------------------------------- C1, C2: the base and the link record

test('C1: an old bare-hash base reads with no size or time; one quick check fills them in, and only for what still matches', async (t) => {
  const w = world(t, { files: { 'a.txt': 'aaa', 'b.txt': 'bbb', 'c.txt': 'ccc' }, linked: false });
  const old = { 'a.txt': sha('aaa'), 'b.txt': sha('bbb'), 'c.txt': sha('not what c holds') };
  w.seed(new Map());
  fs.writeFileSync(w.baseFile, JSON.stringify({ schema_version: 1, files: old })); // as an old build left it
  assert.deepEqual(w.links.readBase(TEAM, P).get('a.txt'), { sha256: sha('aaa'), size: null, mtime_ms: null });
  const status = statusOf(w, fakeManager(), { online: () => false });
  const first = await status.check(P);
  assert.deepEqual([first.here, first.team_known], [1, false], 'c.txt differs from its base; a and b match');
  const after = w.links.readBase(TEAM, P);
  assert.deepEqual(after.get('a.txt'), entryOn(w.root, 'a.txt'));
  assert.deepEqual(after.get('b.txt'), entryOn(w.root, 'b.txt'));
  assert.deepEqual(after.get('c.txt'), { sha256: sha('not what c holds'), size: null, mtime_ms: null }, 'a file that differs is not filled in');
  const disk = JSON.parse(fs.readFileSync(w.baseFile, 'utf8'));
  assert.equal(disk.schema_version, 2, 'the upgrade is explicit: a version marker');
  assert.deepEqual(await status.check(P), first, 'the second check gives the same answer');
});

test('C1: the base keeps its bounds: a bad hash or a bad size is dropped, a string entry is accepted by writeBase', (t) => {
  const w = world(t, { linked: false });
  const hash = sha('x');
  assert.equal(w.links.writeBase(TEAM, P, new Map([['ok.txt', hash], ['obj.txt', { sha256: hash, size: 3, mtime_ms: 12.5 }],
    ['bad.txt', 'nope'], ['badsize.txt', { sha256: hash, size: -1, mtime_ms: 1 }]])), true);
  const read = w.links.readBase(TEAM, P);
  assert.deepEqual([...read.keys()].sort(), ['obj.txt', 'ok.txt']);
  assert.deepEqual(read.get('ok.txt'), { sha256: hash, size: null, mtime_ms: null });
  assert.deepEqual(read.get('obj.txt'), { sha256: hash, size: 3, mtime_ms: 12.5 });
});

test('C2: last and git round-trip; undefined keeps, null clears; a record without them stays valid; a malformed value is dropped', (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  assert.equal(w.links.get(TEAM, P).last, undefined);
  const where = { folderPath: w.root, folder: 'site', leaveOut: false };
  const git = { branch: 'main', commit: HEX };
  w.clock.ms = 2000;
  w.links.set(TEAM, P, { ...where, last: { added: 2, replaced: 1 }, git }, baseOn(w.root, ['a.txt']));
  assert.deepEqual([w.links.get(TEAM, P).last, w.links.get(TEAM, P).git, w.links.get(TEAM, P).updated_at], [{ added: 2, replaced: 1 }, git, 2000]);
  w.clock.ms = 3000;
  w.links.set(TEAM, P, where, baseOn(w.root, ['a.txt'])); // nothing named: both kept, the time moves
  assert.deepEqual([w.links.get(TEAM, P).last, w.links.get(TEAM, P).git, w.links.get(TEAM, P).updated_at], [{ added: 2, replaced: 1 }, git, 3000]);
  w.links.set(TEAM, P, { ...where, last: { imported: 4 }, git: { branch: null, commit: HEX } }, baseOn(w.root, ['a.txt']));
  assert.deepEqual([w.links.get(TEAM, P).last, w.links.get(TEAM, P).git], [{ imported: 4 }, { branch: null, commit: HEX }]);
  w.links.set(TEAM, P, { ...where, git: null }, baseOn(w.root, ['a.txt']));
  assert.equal(w.links.get(TEAM, P).git, undefined, 'null clears it');
  assert.deepEqual(w.links.get(TEAM, P).last, { imported: 4 });
  // A record on disk with malformed optional values: the record is kept, the values are dropped.
  const file = path.join(w.userDataPath, 'team', TEAM, 'project-links.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.links[0].last = { added: 'many', replaced: 1 };
  stored.links[0].git = { branch: 'main', commit: 'XYZ' };
  fs.writeFileSync(file, JSON.stringify(stored));
  const damaged = w.links.get(TEAM, P);
  assert.deepEqual([damaged.project_id, damaged.folder, damaged.last, damaged.git], [P, 'site', undefined, undefined]);
});

// ---------------------------------------------------------------- C4: the local side

test('C4: new and changed files count, unchanged ones and what the leave-out rule leaves out do not; a gone file is not counted', async (t) => {
  const w = world(t, { leaveOut: true, files: { 'a.txt': 'aaa', 'b.txt': 'bbb', 'sub/c.txt': 'ccc', 'gone.txt': 'g' } });
  write(w.root, 'node_modules/dep/index.js', 'dep');
  write(w.root, '.git/config', 'cfg');
  write(w.root, '.env', 'SECRET=1');
  fs.rmSync(path.join(w.root, 'gone.txt'));
  write(w.root, 'new.txt', 'new');
  write(w.root, 'b.txt', 'bbb but longer'); // a new size
  const stamped = path.join(w.root, 'sub', 'c.txt');
  fs.utimesSync(stamped, new Date(T0), new Date(T0)); // the same size, another time
  const answer = await statusOf(w, fakeManager(), { online: () => false }).check(P);
  assert.deepEqual(answer, { ok: true, linked: true, missing: false, here: 3, team: 0, both: 0, team_by: [], capped: false, team_known: false });
});

test('C4: with the leave-out choice off, only the sensitive names go; a dependency folder counts', async (t) => {
  const w = world(t, { leaveOut: false, files: { 'a.txt': 'a' } });
  write(w.root, 'node_modules/dep/index.js', 'dep');
  write(w.root, '.git/config', 'cfg');
  write(w.root, '.env', 'x');
  assert.equal((await statusOf(w, fakeManager()).check(P)).here, 1);
});

test('C4: with Git answering, only what Git lists counts (an ignored file is not new), less the dependency folders', async (t) => {
  const w = world(t, { leaveOut: true, files: { 'a.txt': 'a' } });
  write(w.root, 'kept.txt', 'k');
  write(w.root, 'ignored.log', 'i');
  write(w.root, 'node_modules/x.js', 'x');
  const git = async () => ['a.txt', 'kept.txt', 'node_modules/x.js', '.env', 'listed-but-gone.txt'];
  const answer = await statusOf(w, fakeManager(), { git }).check(P);
  assert.equal(answer.here, 1, 'kept.txt only');
});

test('C4: a folder that is not there is missing; no link is not linked; a stop or an abort ends the check', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  const status = statusOf(w, fakeManager());
  fs.rmSync(w.root, { recursive: true });
  assert.deepEqual(await status.check(P), { ok: true, linked: true, missing: true });
  w.links.remove(TEAM, P);
  assert.deepEqual(await status.check(P), { ok: true, linked: false });
  const w2 = world(t, { files: { 'a.txt': 'a', 'b.txt': 'b' } });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await statusOf(w2, fakeManager()).check(P, { signal: aborted.signal }), { ok: false, error: { code: 'invalid_request', reason: 'team_disposed' } });
  const stopping = statusOf(w2, fakeManager());
  stopping.stop();
  assert.equal((await stopping.check(P)).ok, false);
});

test('C4: the hash bound holds: at most the file and byte limits are hashed per check, the rest read as unchanged', async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e'].map((name) => `${name}.txt`);
  const files = Object.fromEntries(names.map((name) => [name, `${name}-body`]));
  const old = () => new Map(names.map((name) => [name, sha(files[name])]));
  const byCount = world(t, { files, linked: false });
  byCount.seed(old());
  assert.equal((await statusOf(byCount, fakeManager(), { limits: { files: 2, bytes: 1e9 } }).check(P)).here, 0);
  const filled = (links) => [...links.readBase(TEAM, P).values()].filter((entry) => entry.size !== null).length;
  assert.equal(filled(byCount.links), 2, 'two hashed and filled in; the rest wait for a later check');
  assert.equal((await statusOf(byCount, fakeManager(), { limits: { files: 2, bytes: 1e9 } }).check(P)).here, 0);
  assert.equal(filled(byCount.links), 4, 'the next check goes on from where the first stopped');
  const byBytes = world(t, { files, linked: false });
  byBytes.seed(old());
  await statusOf(byBytes, fakeManager(), { limits: { files: 100, bytes: 'a.txt-body'.length * 2 - 1 } }).check(P);
  assert.equal(filled(byBytes.links), 1, 'a second file would pass the byte limit');
  const huge = world(t, { files, linked: false });
  huge.seed(old());
  await statusOf(huge, fakeManager(), { limits: { files: 100, bytes: 1 } }).check(P);
  assert.equal(filled(huge.links), 1, 'a file larger than the whole budget is hashed when it comes first, so none waits for ever');
});

// ---------------------------------------------------------------- C5: the team side

test('C5: changes after the link time under the folder count by distinct path; own uploads are skipped; Jenny is named; three actors at most; both is computed', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a', 'b.txt': 'b', 'mine.txt': 'm' } });
  const link = w.links.get(TEAM, P);
  const at = (n) => Math.max(link.updated_at, 0) + 10_000 - n * 1000;
  write(w.root, 'a.txt', 'a changed here too');
  write(w.root, 'fresh.txt', 'new here');
  const changes = [
    change('SITE/a.txt', { by: 'member_x', at: 1 }),
    change('site/a.txt', { by: 'member_y', at: at(2) }),
    change('site/mine.txt', { by: 'member_me', source: 'upload', at: at(3) }),
    change('other/c.txt', { by: 'member_x', at: at(4) }),
    change('site/d.txt', { by: 'member_z', source: 'write_file', at: at(5) }),
    change('site/e.txt', { by: 'member_w', source: 'upload', at: at(6) }),
    change('site/mine.txt', { by: 'member_me', source: 'inline_edit', at: at(7) }), // my own edit by hand counts: only uploads are mine
    change('site/f.txt', { by: 'member_v', at: link.updated_at }), // not after the link: the history is read no further
    change('site/g.txt', { by: 'member_v', at: at(9) }),
  ];
  w.links.set(TEAM, P, { folderPath: w.root, folder: 'site', leaveOut: link.leave_out,
    hostMark: changes[7].snapshot_id }, w.links.readBase(TEAM, P));
  const manager = fakeManager({ changes });
  const answer = await statusOf(w, manager).check(P);
  assert.deepEqual(manager.sent[0], ['team.project.changes.list', { project_id: P, scope: 'project' }]);
  assert.equal(manager.sent.length, 1);
  assert.deepEqual(answer, { ok: true, linked: true, missing: false, here: 2, team: 4, both: 1, capped: false, team_known: true,
    team_by: ['member_x', 'member_y', 'jenny'] }, 'a, d, e and mine.txt (edited by hand); other/ and the old ones are not counted');
});

test('C5: edits by Jenny of every kind name jenny; a change that names no member is counted but not named', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  const now = w.links.get(TEAM, P).updated_at + 5000;
  const changes = ['write_file', 'edit_file', 'git_checkout', 'git_revert', 'synced_writeback'].map((source, n) => change(`site/j${n}.txt`, { source, by: 'member_p', at: now }));
  changes.push(change('site/unnamed.txt', { by: null, at: now }));
  const answer = await statusOf(w, fakeManager({ changes })).check(P);
  assert.deepEqual([answer.team, answer.team_by], [6, ['jenny']]);
});

test('C5: the history is read for at most five pages, then it is capped; a page passes the last change as `before`', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  const when = w.links.get(TEAM, P).updated_at + 5000;
  const changes = Array.from({ length: 700 }, (_, n) => change(`site/f${n}.txt`, { at: when }));
  const manager = fakeManager({ changes });
  const answer = await statusOf(w, manager).check(P);
  assert.deepEqual([answer.capped, answer.team, answer.team_known, manager.sent.length], [true, 500, true, 5]);
  assert.equal(manager.sent[1][1].before, changes[99].snapshot_id);
  const short = fakeManager({ changes: changes.slice(0, 450) }); // history ends inside the fifth page: not capped
  assert.equal((await statusOf(w, short).check(P)).capped, false);
});

test('C5: offline the local part still answers; a failed or refused history read says the team is not known', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  write(w.root, 'new.txt', 'n');
  const offline = fakeManager({ changes: [change('site/a.txt', { at: w.links.get(TEAM, P).updated_at + 5000 })] });
  assert.deepEqual(await statusOf(w, offline, { online: () => false }).check(P),
    { ok: true, linked: true, missing: false, here: 1, team: 0, both: 0, team_by: [], capped: false, team_known: false });
  assert.equal(offline.sent.length, 0, 'nothing is sent while offline');
  for (const fail of ['throw', 'role_forbidden']) {
    const answer = await statusOf(w, fakeManager({ fail })).check(P);
    assert.deepEqual([answer.ok, answer.here, answer.team, answer.both, answer.team_by, answer.team_known], [true, 1, 0, 0, [], false], fail);
  }
  const badShape = { snapshot: () => ({}), command: async () => ({ ok: true, changes: 'many' }) };
  assert.equal((await statusOf(w, badShape).check(P)).team_known, false);
});

// ---------------------------------------------------------------- C4, C7: busy, one in flight, the method

function transfersOf(t, w, extra = {}) {
  const { manager = fakeManager(), ...rest } = extra;
  const pushes = [];
  const one = createProjectTransfers({ manager, teamId: TEAM, online: () => true, links: w.links, clock: () => w.clock.ms,
    importOptions: { git: noGit }, push: (payload) => pushes.push(payload), ...rest });
  t.after(() => one.stop());
  return { one, pushes, manager };
}

test('C4/C7: projectLinkStatus answers offline, is refused while a transfer runs, and a second call shares the one in flight', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const manager = fakeManager({ wait });
  let online = false;
  let picked;
  const dialog = new Promise((resolve) => { picked = resolve; });
  const { one } = transfersOf(t, w, { manager, online: () => online, pickFolder: () => dialog });
  const offline = await one.call('projectLinkStatus', { project_id: P });
  assert.deepEqual([offline.ok, offline.here, offline.team_known], [true, 0, false], 'local, before the online check');
  online = true;
  const first = one.call('projectLinkStatus', { project_id: P });
  const second = one.call('projectLinkStatus', { project_id: P });
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(manager.sent.length, 1, 'one history read for both calls');
  // The import's slot is claimed before its folder dialog: a check is refused meanwhile.
  const planning = one.call('importPlan', { project_id: P });
  assert.deepEqual(await one.call('projectLinkStatus', { project_id: P }), { ok: false, error: { code: 'invalid_request', reason: 'team_transfer_busy' } });
  picked(null);
  assert.deepEqual(await planning, { ok: true, started: false });
  assert.equal((await one.call('projectLinkStatus', { project_id: P })).ok, true, 'free again');
});

test('C7: the method is closed: a bad project id or an extra field is refused in main; it is one of the project methods', () => {
  const ids = { team_id: TEAM, project_id: P };
  assert.equal(validatePayload('projectLinkStatus', ids).ok, true);
  assert.equal(validatePayload('projectLinkStatus', { ...ids, project_id: 'nope' }).ok, false);
  assert.equal(validatePayload('projectLinkStatus', { ...ids, path: 'C:\\x' }).ok, false);
  assert.equal(validatePayload('projectLinkStatus', { team_id: TEAM }).ok, false);
  assert.equal(Object.hasOwn(PROJECT_OPERATIONS, 'projectLinkStatus'), true);
});

// ---------------------------------------------------------------- C3: the time moves only on success

const page = (entries, extra = {}) => ({ ok: true, manifest_id: 'manifest_1', part_size: 1024, total_files: entries.length,
  total_bytes: entries.reduce((sum, entry) => sum + entry.size, 0), skipped: 0, capped: false, entries, next_cursor: null, ...extra });
const teamEntry = (name, text) => ({ index: 0, path: `site/${name}`, size: Buffer.byteLength(text), sha256: sha(text) });

// The team's listing as the answer of `team.project.download.manifest`; `put` and `sendAdds` are the update's own test seams.
function updater(t, w, { listing, put, sendAdds = async () => ({}), caps = null,
  changes = async () => ({ ok: true, changes: [{ snapshot_id: 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAV' }] }) }) {
  const manager = { snapshot: () => ({}), command: async (op) => {
    if (op === 'team.project.changes.list') return changes();
    return op === 'team.project.download.manifest' ? listing : { ok: false };
  } };
  return transfersOf(t, w, { manager, importCaps: () => caps, randomToken: () => 'a'.repeat(32),
    updateOptions: { put, sendAdds, plan: (root, options) => planImport(root, { ...options, git: noGit }) } });
}

function gitFolder(root, text = 'ref: refs/heads/main\n') {
  write(root, '.git/HEAD', text);
  write(root, '.git/refs/heads/main', `${HEX}\n`);
}

test('C3: a failed update and a cancelled one write the base and leave the time, last and git as they were; a finished one moves them', async (t) => {
  const w = world(t, { files: { 'a.txt': 'old a', 'keep.txt': 'keep' } });
  w.links.set(TEAM, P, { folderPath: w.root, folder: 'site', leaveOut: false, last: { imported: 2 }, git: { branch: 'dev', commit: 'b'.repeat(40) } }, baseOn(w.root, ['a.txt', 'keep.txt']));
  const before = w.links.get(TEAM, P);
  gitFolder(w.root);
  write(w.root, 'a.txt', 'new a');
  write(w.root, 'b.txt', 'brand new b');
  const outcome = async (put, listing, expected) => {
    w.clock.ms += 61_000;
    const { one } = updater(t, w, { listing, put });
    const plan = await one.call('updatePlan', { project_id: P });
    assert.deepEqual([plan.ok, plan.add, plan.replace], [true, ...expected], JSON.stringify(plan));
    assert.equal((await one.call('updateStart', { project_id: P, token: plan.token })).started, true);
    return one;
  };
  const stale = [teamEntry('a.txt', 'old a'), teamEntry('keep.txt', 'keep')];

  const failing = await outcome(async () => ({ ok: false, error: { reason: 'team_upload_stale' } }), page(stale), [1, 1]);
  await failing.settled();
  assert.deepEqual(w.links.get(TEAM, P), before, 'a failed run leaves the row as it was');
  assert.deepEqual(w.links.readBase(TEAM, P).get('b.txt')?.sha256, sha('brand new b'), 'what landed (the new file) is the base now');

  const hanging = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new TransferEnd('aborted'))));
  const landed = page([...stale, teamEntry('b.txt', 'brand new b')]);
  const cancelling = await outcome(hanging, landed, [0, 1]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await cancelling.call('uploadCancel', { project_id: P });
  await cancelling.settled();
  assert.deepEqual(w.links.get(TEAM, P), before, 'a cancelled run does too');

  write(w.root, 'c.txt', 'one more');
  const finishing = await outcome(async () => ({ ok: true }), landed, [1, 1]);
  await finishing.settled();
  const done = w.links.get(TEAM, P);
  assert.equal(createProjectLinks({ userDataPath: w.userDataPath }).get(TEAM, P).host_mark, 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAV');
  assert.deepEqual([done.updated_at, done.last, done.git], [w.clock.ms, { added: 1, replaced: 1 }, { branch: 'main', commit: HEX }]);
  assert.equal(w.links.readBase(TEAM, P).get('a.txt').sha256, sha('new a'));
});

test('C3: an update that finds nothing to send moves the time and keeps last and git', async (t) => {
  const w = world(t, { files: { 'a.txt': 'same' } });
  const git = { branch: 'main', commit: HEX };
  w.links.set(TEAM, P, { folderPath: w.root, folder: 'site', leaveOut: false, last: { added: 3, replaced: 0 }, git }, baseOn(w.root, ['a.txt']));
  assert.equal((await statusOf(w, fakeManager()).check(P)).team_known, false, 'a legacy link has no comparable host mark');
  w.clock.ms = 90_000;
  const { one } = updater(t, w, { listing: page([teamEntry('a.txt', 'same')]), put: async () => ({ ok: true }) });
  const plan = await one.call('updatePlan', { project_id: P });
  assert.deepEqual([plan.ok, plan.token, plan.same], [true, undefined, 1]);
  const link = w.links.get(TEAM, P);
  assert.deepEqual([link.updated_at, link.last, link.git], [90_000, { added: 3, replaced: 0 }, git]);
  assert.equal(w.links.readBase(TEAM, P).get('a.txt').size, 4, 'the base holds the size it read');
});

test('JB-080: transient historyHead failure during a no-op updatePlan preserves existing host_mark', async (t) => {
  const w = world(t, { files: { 'a.txt': 'same' } });
  const existingMark = 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  w.links.set(TEAM, P, {
    folderPath: w.root, folder: 'site', leaveOut: false, hostMark: existingMark,
  }, baseOn(w.root, ['a.txt']));
  const { one } = updater(t, w, {
    listing: page([teamEntry('a.txt', 'same')]),
    put: async () => ({ ok: true }),
    changes: async () => { throw new Error('transient network error'); },
  });
  const plan = await one.call('updatePlan', { project_id: P });
  assert.equal(plan.ok, true);
  assert.equal(w.links.get(TEAM, P).host_mark, existingMark);
});

test('an update that leaves the team\'s changes alone keeps the host mark, so the card still counts them', async (t) => {
  const mark = 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const newest = 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAW';
  for (const [theirs, expected] of [['theirs', mark], ['same', newest]]) {
    const w = world(t, { files: { 'a.txt': 'same' } });
    w.links.set(TEAM, P, { folderPath: w.root, folder: 'site', leaveOut: false, hostMark: mark }, baseOn(w.root, ['a.txt']));
    const { one } = updater(t, w, { listing: page([teamEntry('a.txt', theirs)]), put: async () => ({ ok: true }),
      changes: async () => ({ ok: true, more: false, changes: [{ snapshot_id: newest, path: 'site/a.txt', source: 'edit', prompter_member_id: 'member_x' }] }) });
    assert.equal((await one.call('updatePlan', { project_id: P })).team_changed, theirs === 'same' ? 0 : 1);
    assert.equal(w.links.get(TEAM, P).host_mark, expected);
  }
});

test('C3: projectLink answers last and git when it has them', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a' } });
  const { one } = transfersOf(t, w);
  assert.deepEqual(Object.keys(await one.call('projectLink', { project_id: P })).sort(), ['folder', 'leave_out', 'linked', 'ok', 'path', 'updated_at']);
  w.links.set(TEAM, P, { folderPath: w.root, folder: 'site', leaveOut: false, last: { imported: 1 }, git: { branch: null, commit: HEX } }, baseOn(w.root, ['a.txt']));
  const link = await one.call('projectLink', { project_id: P });
  assert.deepEqual([link.last, link.git, link.updated_at], [{ imported: 1 }, { branch: null, commit: HEX }, 1000]);
});

// ---------------------------------------------------------------- C6: the preview's lists and room

test('C6: the preview names the first 50 paths of each bucket (the counts stay the totals) and the room after the update', async (t) => {
  const files = { 'changed.txt': 'mine now', 'teamside.txt': 'same here', 'both.txt': 'mine too' };
  for (let n = 0; n < 60; n += 1) files[`new/f${String(n).padStart(3, '0')}.txt`] = `n${n}`;
  const w = world(t, { files, linked: false });
  const was = { 'changed.txt': 'was', 'teamside.txt': 'same here', 'both.txt': 'was both', 'old.txt': 'old' };
  w.seed(new Map(Object.entries(was).map(([name, text]) => [name, { sha256: sha(text), size: text.length, mtime_ms: 1 }])));
  const listing = page([teamEntry('changed.txt', 'was'), teamEntry('teamside.txt', 'THEIRS'), teamEntry('both.txt', 'theirs both'), teamEntry('old.txt', 'old')], { total_files: 7, total_bytes: 700 });
  const { one } = updater(t, w, { listing, put: async () => ({ ok: true }), caps: { files: 100, bytes: 1000 } });
  const plan = await one.call('updatePlan', { project_id: P });
  assert.deepEqual([plan.add, plan.replace, plan.team_changed, plan.conflict, plan.gone], [60, 1, 1, 1, 1], JSON.stringify(plan));
  assert.equal(plan.add_paths.length, 50);
  assert.deepEqual([plan.add_paths[0], plan.add_paths[49]], ['new/f000.txt', 'new/f049.txt']);
  assert.deepEqual([plan.replace_paths, plan.team_paths, plan.conflict_paths, plan.gone_paths], [['changed.txt'], ['teamside.txt'], ['both.txt'], ['old.txt']]);
  const added = Object.entries(files).filter(([name]) => name.startsWith('new/')).reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0);
  assert.deepEqual(plan.room, { files: 7 + 60, bytes: 700 + added + ('mine now'.length - 'was'.length), cap_files: 100, cap_bytes: 1000 });
});

test('C6: without the host\'s caps there is no room', async (t) => {
  const w = world(t, { files: { 'a.txt': 'a', 'b.txt': 'b' }, linked: false });
  w.seed(baseOn(w.root, ['a.txt']));
  const { one } = updater(t, w, { listing: page([teamEntry('a.txt', 'a')]), put: async () => ({ ok: true }) });
  const plan = await one.call('updatePlan', { project_id: P });
  assert.deepEqual([plan.add, plan.add_paths, Object.hasOwn(plan, 'room')], [1, ['b.txt'], false]);
});

// ---------------------------------------------------------------- C8: the Git note

test('C8: the Git note: a branch, a detached HEAD, packed refs, and every case that gives none', async (t) => {
  const folder = (setup) => { const root = tempDir(t, 'jenny-git-'); setup(root); return root; };
  const branch = folder((root) => gitFolder(root));
  assert.deepEqual(await readGitNote(branch), { branch: 'main', commit: HEX });
  const slashed = folder((root) => { write(root, '.git/HEAD', 'ref: refs/heads/feat/x\r\n'); write(root, '.git/refs/heads/feat/x', `${'c'.repeat(40)}\r\n`); });
  assert.deepEqual(await readGitNote(slashed), { branch: 'feat/x', commit: 'c'.repeat(40) });
  const detached = folder((root) => write(root, '.git/HEAD', `${'d'.repeat(40)}\n`));
  assert.deepEqual(await readGitNote(detached), { branch: null, commit: 'd'.repeat(40) });
  const packed = folder((root) => {
    write(root, '.git/HEAD', 'ref: refs/heads/main\n');
    write(root, '.git/packed-refs', `# pack-refs\n${'1'.repeat(40)} refs/heads/other\n${HEX} refs/heads/main\n^${'2'.repeat(40)}\n`);
  });
  assert.deepEqual(await readGitNote(packed), { branch: 'main', commit: HEX });
  const aFile = folder((root) => write(root, '.git', `gitdir: ../elsewhere\n`));
  const plain = folder((root) => write(root, 'a.txt', 'x'));
  const bigHead = folder((root) => write(root, '.git/HEAD', `ref: refs/heads/${'m'.repeat(2000)}\n`));
  const badHash = folder((root) => { write(root, '.git/HEAD', 'ref: refs/heads/main\n'); write(root, '.git/refs/heads/main', `${'G'.repeat(40)}\n`); });
  const badDetached = folder((root) => write(root, '.git/HEAD', `${'D'.repeat(40)}\n`));
  const traversal = folder((root) => { write(root, '.git/HEAD', 'ref: refs/heads/../../x\n'); write(root, '.git/x', HEX); });
  const unborn = folder((root) => write(root, '.git/HEAD', 'ref: refs/heads/main\n'));
  const otherRef = folder((root) => write(root, '.git/HEAD', 'ref: refs/remotes/origin/main\n'));
  const bigPacked = folder((root) => { write(root, '.git/HEAD', 'ref: refs/heads/main\n'); write(root, '.git/packed-refs', `${HEX} refs/heads/main\n${'#'.repeat(1024 * 1024)}`); });
  for (const [name, root] of Object.entries({ aFile, plain, bigHead, badHash, badDetached, traversal, unborn, otherRef, bigPacked })) {
    assert.equal(await readGitNote(root), null, name);
  }
  assert.equal(await readGitNote(path.join(plain, 'no-such-folder')), null);
  const linked = folder(() => {});
  const outside = folder((root) => gitFolder(root));
  try {
    fs.symlinkSync(path.join(outside, '.git'), path.join(linked, '.git'), 'junction');
    assert.equal(await readGitNote(linked), null, 'a .git that is a link is not followed');
  } catch (error) { if (error.code !== 'EPERM') throw error; }
});
