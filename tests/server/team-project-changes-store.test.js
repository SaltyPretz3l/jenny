'use strict';

// new-test-file: row 223 Phase 6's two storage layers, a new surface: the pre-edit copies behind the Changes tab
// (server/team/project-snapshots-store.js) and the one-file write and removal of a project folder
// (server/team/project-file-write.js, through project-folders.js). The operations, ports and collision registry are in
// team-project-changes.test.js.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LIMITS } = require('../../server/team/collab-contract');
const { newCollabId } = require('../../server/team/collab-schemas');
const { createProjectFolders } = require('../../server/team/project-folders');
const { createProjectSnapshotsStore } = require('../../server/team/project-snapshots-store');

const PROJECT = 'project_alpha';
const OTHER_PROJECT = 'project_beta';
const SESSION = 'sess_one';
const T1 = '2026-12-07T10:00:00.000Z';
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
let serial = 0;
const snapId = () => { serial += 1; return newCollabId('snap_', 1_800_000_000_000 + serial, () => Buffer.alloc(10, serial % 256)); };

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jenny-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function entryFor(bytes, extra = {}) {
  const existed = bytes !== null;
  return {
    snapshot_id: snapId(), session_id: SESSION, source: 'write_file', path: 'src/a.txt', existed,
    pre_sha256: existed ? sha(bytes) : null, post_sha256: 'b'.repeat(64), size_bytes: existed ? bytes.length : 0,
    prompter_member_id: 'member_alice', approver_member_id: 'member_bob', at: T1, reverted: null, kept: true,
    rule_seq: null, lines_added: null, lines_removed: null, ...extra,
  };
}

// ---- the snapshot store ----

test('a kept copy is written before the manifest names it and reads back checked', (t) => {
  const profile = tempDir(t, 'snaps');
  const store = createProjectSnapshotsStore({ userDataPath: profile });
  const bytes = Buffer.from('before\n');
  const entry = entryFor(bytes);
  const added = store.add(PROJECT, entry, bytes);
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(added.dropped, []);
  const blob = path.join(profile, 'team-project-snapshots', PROJECT, SESSION, `${entry.snapshot_id}.bin`);
  assert.equal(fs.readFileSync(blob, 'utf8'), 'before\n');
  assert.deepEqual(store.bytesOf(PROJECT, entry), bytes);
  // A fresh store (a restart) reads the manifest from disk.
  const again = createProjectSnapshotsStore({ userDataPath: profile });
  const read = again.read(PROJECT);
  assert.equal(read.ok, true);
  assert.equal(read.manifest.entries.length, 1);
  assert.equal(read.manifest.total_bytes, bytes.length);
  // A copy whose bytes changed on disk is not handed back.
  fs.writeFileSync(blob, 'BEFORE\n');
  assert.equal(again.bytesOf(PROJECT, entry), null);
});

test('a copy that does not match its entry is refused and nothing is named', (t) => {
  const store = createProjectSnapshotsStore({ userDataPath: tempDir(t, 'snaps') });
  const bytes = Buffer.from('x');
  assert.equal(store.add(PROJECT, entryFor(bytes), Buffer.from('y')).error?.reason, 'team_file_write_failed');
  assert.equal(store.read(PROJECT).manifest.entries.length, 0);
  // A change of a file that did not exist keeps no bytes; one too large to keep (kept false) neither.
  assert.equal(store.add(PROJECT, entryFor(null)).ok, true);
  assert.equal(store.add(PROJECT, entryFor(null, { existed: true, kept: false, pre_sha256: 'c'.repeat(64) })).ok, true);
  assert.equal(store.read(PROJECT).manifest.entries.length, 2);
});

test('past the byte cap the oldest changes go first, with their copies', (t) => {
  const profile = tempDir(t, 'snaps');
  const store = createProjectSnapshotsStore({ userDataPath: profile, maxBytes: 4096 });
  const big = Buffer.alloc(2048, 1);
  const first = entryFor(big);
  const second = entryFor(big);
  assert.equal(store.add(PROJECT, first, big).ok, true);
  assert.equal(store.add(PROJECT, second, big).ok, true);
  const third = entryFor(Buffer.from('z'));
  const added = store.add(PROJECT, third, Buffer.from('z'));
  assert.deepEqual(added.dropped, [first.snapshot_id]);
  assert.equal(fs.existsSync(path.join(profile, 'team-project-snapshots', PROJECT, SESSION, `${first.snapshot_id}.bin`)), false);
  const read = store.read(PROJECT).manifest;
  assert.deepEqual(read.entries.map((e) => e.snapshot_id), [second.snapshot_id, third.snapshot_id]);
  assert.equal(read.total_bytes, big.length + 1);
});

test('a broken manifest is set aside once and the project starts empty; stray copies are tidied', async (t) => {
  const profile = tempDir(t, 'snaps');
  const dir = path.join(profile, 'team-project-snapshots', PROJECT);
  fs.mkdirSync(path.join(dir, SESSION), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{ not json');
  const stray = path.join(dir, SESSION, `${snapId()}.bin`);
  fs.writeFileSync(stray, 'left over');
  const store = createProjectSnapshotsStore({ userDataPath: profile, now: () => 42 });
  const read = store.read(PROJECT);
  assert.equal(read.ok, true);
  assert.equal(read.manifest.entries.length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'manifest.refused-42.json')));
  // The empty manifest was not written, so tidy waits for a manifest; the first add writes one and the next start tidies.
  assert.equal(store.add(PROJECT, entryFor(null)).ok, true);
  createProjectSnapshotsStore({ userDataPath: profile }).read(PROJECT);
  assert.equal(fs.existsSync(stray), true, 'the read itself does not tidy');
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(fs.existsSync(stray), false);
});

test('tidy runs on the next turn against the manifest as it is then, and never after remove or prune', async (t) => {
  const profile = tempDir(t, 'snaps');
  const wait = () => new Promise((resolve) => { setImmediate(resolve); });
  const dir = (project) => path.join(profile, 'team-project-snapshots', project);
  const first = createProjectSnapshotsStore({ userDataPath: profile });
  const kept = entryFor(Buffer.from('one'));
  const gone = entryFor(null);
  for (const project of [PROJECT, OTHER_PROJECT]) {
    assert.equal(first.add(project, project === PROJECT ? kept : gone, project === PROJECT ? Buffer.from('one') : null).ok, true);
  }
  const copy = path.join(dir(PROJECT), SESSION, `${kept.snapshot_id}.bin`);
  const strayIn = (project) => { const file = path.join(dir(project), SESSION, `${snapId()}.bin`); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'left'); return file; };
  // A fresh store reads the manifest, then an add lands before the tidy turn: its new copy is named, so it stays.
  const second = createProjectSnapshotsStore({ userDataPath: profile });
  const stray = strayIn(PROJECT);
  assert.equal(second.read(PROJECT).ok, true);
  const late = entryFor(Buffer.from('late'));
  assert.equal(second.add(PROJECT, late, Buffer.from('late')).ok, true);
  await wait();
  assert.equal(fs.existsSync(stray), false);
  assert.equal(fs.existsSync(copy), true);
  assert.equal(fs.existsSync(path.join(dir(PROJECT), SESSION, `${late.snapshot_id}.bin`)), true);
  // A project removed, or pruned, before its tidy turn is not touched again.
  const third = createProjectSnapshotsStore({ userDataPath: profile });
  assert.equal(third.read(PROJECT).ok, true);
  assert.equal(third.read(OTHER_PROJECT).ok, true);
  third.remove(PROJECT);
  assert.equal(third.prune((id) => id === PROJECT), 1);
  await wait();
  assert.equal(fs.existsSync(dir(OTHER_PROJECT)), false);
  assert.equal(fs.existsSync(dir(PROJECT)), false);
});

test('a newer schema is never touched and reads as unavailable', (t) => {
  const profile = tempDir(t, 'snaps');
  const dir = path.join(profile, 'team-project-snapshots', PROJECT);
  fs.mkdirSync(dir, { recursive: true });
  const doc = JSON.stringify({ schema_version: 99, project_id: PROJECT, total_bytes: 0, entries: [] });
  fs.writeFileSync(path.join(dir, 'manifest.json'), doc);
  const store = createProjectSnapshotsStore({ userDataPath: profile });
  assert.equal(store.read(PROJECT).error?.reason, 'team_changes_unavailable');
  assert.equal(store.add(PROJECT, entryFor(null)).error?.reason, 'team_changes_unavailable');
  assert.equal(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), doc);
});

test('markReverted, remove and prune', (t) => {
  const profile = tempDir(t, 'snaps');
  const store = createProjectSnapshotsStore({ userDataPath: profile });
  const entry = entryFor(null);
  store.add(PROJECT, entry);
  store.add(OTHER_PROJECT, entryFor(null));
  assert.equal(store.markReverted(PROJECT, entry.snapshot_id, { by: 'member_bob', at: T1 }).ok, true);
  assert.deepEqual(store.read(PROJECT).manifest.entries[0].reverted, { by: 'member_bob', at: T1 });
  assert.equal(store.markReverted(PROJECT, snapId(), { by: 'member_bob', at: T1 }).error?.reason, 'team_change_not_found');
  assert.equal(store.prune((id) => id === PROJECT), 1);
  assert.equal(fs.existsSync(path.join(profile, 'team-project-snapshots', OTHER_PROJECT)), false);
  assert.equal(store.remove(PROJECT), true);
  assert.equal(fs.existsSync(path.join(profile, 'team-project-snapshots', PROJECT)), false);
  assert.equal(store.read(PROJECT).manifest.entries.length, 0);
  assert.equal(store.read('../escape').error?.reason, 'team_changes_unavailable');
});

// ---- the one-file write ----

function folders(t) {
  const root = tempDir(t, 'projects');
  const made = createProjectFolders({ projectsRoot: root });
  assert.equal(made.create(PROJECT).ok, true);
  return { root, folders: made, file: (rel) => path.join(root, PROJECT, ...rel.split('/')) };
}

test('a new file lands whole, folders on the way are made, and nothing is left in the projects root', async (t) => {
  const h = folders(t);
  const wrote = await h.folders.writeFile(PROJECT, 'notes/2026/meeting.md', Buffer.from('# Notes\n'), { absent: true });
  assert.equal(wrote.ok, true, wrote.reason);
  assert.equal(fs.readFileSync(h.file('notes/2026/meeting.md'), 'utf8'), '# Notes\n');
  assert.equal(fs.statSync(h.file('notes/2026/meeting.md')).nlink, 1);
  assert.deepEqual(fs.readdirSync(h.root), [PROJECT]);
  // Writing it again as new is a conflict: something is there.
  assert.equal((await h.folders.writeFile(PROJECT, 'notes/2026/meeting.md', Buffer.from('x'), { absent: true })).reason,
    'team_change_conflict');
  assert.deepEqual(fs.readdirSync(h.root), [PROJECT]);
});

test('a replace lands only over the very file that was read', async (t) => {
  const h = folders(t);
  await h.folders.writeFile(PROJECT, 'a.txt', Buffer.from('one'), { absent: true });
  const read = await h.folders.readListed(PROJECT, 'a.txt', 1024);
  assert.equal(read.ok, true);
  const wrote = await h.folders.writeFile(PROJECT, 'a.txt', Buffer.from('two'), read.identity);
  assert.equal(wrote.ok, true, wrote.reason);
  assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'two');
  // The old identity no longer names the file.
  assert.equal((await h.folders.writeFile(PROJECT, 'a.txt', Buffer.from('three'), read.identity)).reason, 'team_change_conflict');
  assert.equal(fs.readFileSync(h.file('a.txt'), 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(h.root), [PROJECT]);
  // A missing file cannot be replaced.
  assert.equal((await h.folders.writeFile(PROJECT, 'gone/b.txt', Buffer.from('x'), wrote.identity)).reason, 'team_change_conflict');
});

test('the folder upload name rules hold: sensitive names, bad paths, a folder in the way', async (t) => {
  const h = folders(t);
  for (const bad of ['.git/config', 'src/.env', '../out.txt', 'a//b.txt', '', 'C:/x.txt']) {
    assert.equal((await h.folders.writeFile(PROJECT, bad, Buffer.from('x'), { absent: true })).reason, 'team_project_path_invalid', bad);
  }
  fs.writeFileSync(h.file('plain'), 'a file, not a folder');
  assert.equal((await h.folders.writeFile(PROJECT, 'plain/inner.txt', Buffer.from('x'), { absent: true })).reason, 'team_project_path_invalid');
  assert.equal((await h.folders.writeFile('project_missing', 'a.txt', Buffer.from('x'), { absent: true })).reason, 'team_project_root_unavailable');
});

test('a link on the way is never written through', { skip: process.platform === 'win32' ? 'POSIX symlink case' : false }, async (t) => {
  const h = folders(t);
  const outside = tempDir(t, 'outside');
  fs.symlinkSync(outside, h.file('linked'));
  assert.equal((await h.folders.writeFile(PROJECT, 'linked/x.txt', Buffer.from('x'), { absent: true })).reason, 'team_project_path_invalid');
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.symlinkSync(path.join(outside, 'target.txt'), h.file('dangling.txt'));
  assert.equal((await h.folders.writeFile(PROJECT, 'dangling.txt', Buffer.from('x'), { absent: true })).reason, 'team_change_conflict');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a junction on the way is never written through', { skip: process.platform !== 'win32' ? 'Windows junction case' : false }, async (t) => {
  const h = folders(t);
  const outside = tempDir(t, 'outside');
  fs.symlinkSync(outside, h.file('linked'), 'junction');
  assert.equal((await h.folders.writeFile(PROJECT, 'linked/x.txt', Buffer.from('x'), { absent: true })).reason, 'team_project_path_invalid');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('remove takes only the file that was read; sweep clears write leftovers', async (t) => {
  const h = folders(t);
  await h.folders.writeFile(PROJECT, 'a.txt', Buffer.from('one'), { absent: true });
  const read = await h.folders.readListed(PROJECT, 'a.txt', 1024);
  fs.writeFileSync(h.file('a.txt'), 'changed underneath');
  assert.equal(h.folders.removeFile(PROJECT, 'a.txt', read.identity).reason, 'team_change_conflict');
  const fresh = await h.folders.readListed(PROJECT, 'a.txt', 1024);
  assert.equal(h.folders.removeFile(PROJECT, 'a.txt', fresh.identity).ok, true);
  assert.equal(fs.existsSync(h.file('a.txt')), false);
  assert.equal(h.folders.removeFile(PROJECT, 'a.txt', fresh.identity).reason, 'team_change_conflict');
  fs.writeFileSync(path.join(h.root, `.jenny-write-${'0'.repeat(24)}`), 'left');
  fs.writeFileSync(path.join(h.root, '.jenny-write-notours'), 'kept');
  assert.equal(h.folders.sweepWrites(), 1);
  assert.deepEqual(fs.readdirSync(h.root).sort(), ['.jenny-write-notours', PROJECT]);
});

test('a project keeps sixteen files of the keep limit before the oldest copy goes (ledger L70)', () => {
  const KEEP_MAX_BYTES = 32 * 1024 * 1024;
  assert.equal(LIMITS.SNAPSHOTS_PER_PROJECT_MAX_BYTES, 16 * KEEP_MAX_BYTES);
});
