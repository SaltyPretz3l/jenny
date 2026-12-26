'use strict';

// Slice 3-9 commit 3: the member's project file transfers (services/team/project-transfer.js, transfer-upload.js,
// transfer-download.js) through team-service.js against the real in-process team host with project files
// (tests/helpers/team-client-host.js `projects: true`): an upload end to end, the refusals answered before anything is
// sent, a file that changes, a dropped part and the resume, cancel, a download end to end, a host file that changes,
// and nothing left running after stop or revoke.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { planUpload } = require('../services/team/transfer-upload');
const { createMemorySecureStore, createTeamClientHost, joinAs, tempProfile, waitUntil } = require('./helpers/team-client-host');
const { drained } = require('./helpers/team-project-client-host');
const { hostFailure } = require('../server/api-contract');
const { json } = require('../server/http-server');

const MIB = 1024 * 1024;
const SNAP = 'snap_01ARZ3NDEKTSV4RRFFQ69G5FAV';

function seat(host, t, name, picks) {
  const states = [];
  const pushes = [];
  const store = createMemorySecureStore();
  const service = host.createService({ userDataPath: tempProfile(t, `jenny-transfer-${name}-`), getSecureStore: () => store,
    sendState: (snapshot) => states.push(JSON.parse(JSON.stringify(snapshot))),
    sendProject: (payload) => pushes.push(JSON.parse(JSON.stringify(payload))),
    projectOptions: { transferOptions: { pickFolder: async () => picks.shift() ?? null } } });
  return { name, service, states, pushes, call: (method, value) => service.handle(method, value) };
}

async function online(one, teamId) {
  const row = () => one.states.at(-1)?.teams.find((team) => team.team_id === teamId);
  assert.ok(await waitUntil(() => row()?.state === 'online' && row()?.member_state === 'active', { attempts: 300, interval: 20 }),
    `${one.name} never online`);
}

async function transferTeam(t, files = true) {
  const host = await createTeamClientHost(t, { projects: files });
  const picks = [];
  const owner = seat(host, t, 'owner', picks);
  const me = await joinAs(host, owner.service, { name: 'Olive Owner' });
  const teamId = me.teamId;
  await online(owner, teamId);
  const seats = { owner };
  for (const name of ['writer', 'reader']) {
    seats[name] = seat(host, t, name, picks);
    seats[name].member = await joinAs(host, seats[name].service, { owner: me, name: `${name} member` });
    await online(seats[name], teamId);
  }
  const created = await owner.call('projectCreate', { team_id: teamId, name: 'Atlas' });
  const projectId = created.project_id;
  for (const name of ['writer', 'reader']) {
    assert.equal((await owner.call('projectAddMember', { team_id: teamId, project_id: projectId,
      member_id: seats[name].member.member_id, role: name })).ok, true);
  }
  const seen = [];
  host.env.commandHook = (command) => { seen.push(command); return null; };
  const ids = { team_id: teamId, project_id: projectId };
  return { host, teamId, projectId, ids, picks, seen, parts: host.env.parts, ...seats };
}

// A folder with nested files, an empty file, a two-part file and (where the platform allows) a link to elsewhere.
function sampleFolder(t, name = 'brand-assets') {
  const base = tempProfile(t, 'jenny-transfer-src-');
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(root, 'c.md'), '# c');
  fs.writeFileSync(path.join(root, 'sub', 'b.bin'), crypto.randomBytes(5 * MIB + 123));
  fs.writeFileSync(path.join(root, 'sub', 'deep', 'empty.txt'), '');
  const outside = tempProfile(t, 'jenny-transfer-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not mine to send');
  let linked = false;
  try { fs.symlinkSync(outside, path.join(root, 'link'), 'junction'); linked = true; } catch { /* no link here */ }
  return { root, linked };
}

const files = (root) => {
  const out = {};
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else out[next] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, entry.name))).digest('hex');
    }
  };
  walk(root, '');
  return out;
};

const transferOf = (one, direction) => [...one.pushes].reverse().find((p) => p.kind === 'transfer' && p.direction === direction);
async function ended(one, direction, attempts = 500) {
  assert.ok(await waitUntil(() => ['done', 'failed', 'cancelled'].includes(transferOf(one, direction)?.state),
    { attempts, interval: 20 }), `${one.name} ${direction} never ended: ${JSON.stringify(transferOf(one, direction))}`);
  return transferOf(one, direction);
}
const ops = (seen) => seen.map((command) => command.operation);

test('an upload goes end to end: walked, hashed, begun, sent in parts, committed; the folder is only read', async (t) => {
  const f = await transferTeam(t);
  const { root, linked } = sampleFolder(t);
  const before = files(root);
  const mtimes = fs.statSync(path.join(root, 'sub', 'b.bin')).mtimeMs;
  f.picks.push(root);
  const started = await f.writer.call('uploadFolder', f.ids);
  const { links_skipped: linksSkipped, ...rest } = started;
  assert.deepEqual(rest, { ok: true, started: true, folder: 'brand-assets', files: 4, bytes: 5 * MIB + 123 + 8, unreadable: 0, left_out: [] });
  await t.test('the link is counted and never sent', (st) => {
    if (!linked) { st.skip('no junction or link could be made on this platform'); return; }
    assert.equal(linksSkipped, 1);
  });
  const done = await ended(f.writer, 'upload');
  assert.equal(done.state, 'done', JSON.stringify(done));
  assert.deepEqual([done.files, done.bytes], [4, 5 * MIB + 131]);
  const begin = f.seen.find((c) => c.operation === 'team.project.upload.begin');
  assert.deepEqual(begin.params.files.map((entry) => entry.path), ['a.txt', 'c.md', 'sub/b.bin', 'sub/deep/empty.txt']);
  assert.equal(begin.params.folder_name, 'brand-assets');
  assert.ok(ops(f.seen).includes('team.project.upload.commit'));
  const installed = files(path.join(f.parts.projectsRoot, f.projectId, 'brand-assets'));
  assert.deepEqual(installed, Object.fromEntries(Object.entries(before).filter(([name]) => !name.startsWith('link/'))));
  assert.equal(Object.keys(installed).some((name) => name.includes('secret')), false, 'the link was not followed');
  assert.deepEqual(files(root), before, 'the member folder is unchanged');
  assert.equal(fs.statSync(path.join(root, 'sub', 'b.bin')).mtimeMs, mtimes);
  assert.equal(JSON.stringify(f.writer.pushes).includes(path.dirname(root)), false, 'no local path in an upload push');
  assert.deepEqual(f.writer.service.projectResources().transfers, 0);
});

test('refusals are answered in the call and send nothing', async (t) => {
  const f = await transferTeam(t);
  const before = f.seen.length;
  assert.deepEqual(await f.writer.call('uploadFolder', f.ids), { ok: true, started: false }, 'the dialog was cancelled');
  const empty = path.join(tempProfile(t, 'jenny-transfer-empty-'), 'empty');
  fs.mkdirSync(empty);
  f.picks.push(empty);
  assert.equal((await f.writer.call('uploadFolder', f.ids)).error.reason, 'team_upload_empty');
  const big = path.join(tempProfile(t, 'jenny-transfer-big-'), 'big');
  fs.mkdirSync(big);
  const handle = fs.openSync(path.join(big, 'huge.bin'), 'w');
  fs.ftruncateSync(handle, 64 * MIB + 1);
  fs.closeSync(handle);
  f.picks.push(big);
  assert.equal((await f.writer.call('uploadFolder', f.ids)).error.reason, 'team_upload_size_limit');
  const full = path.join(tempProfile(t, 'jenny-transfer-full-'), 'full');
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, 'x.txt'), 'x');
  f.picks.push(full);
  assert.equal((await f.writer.call('downloadProject', f.ids)).error.reason, 'team_download_folder_not_empty');
  f.picks.push(path.join(full, 'x.txt'));
  assert.equal((await f.writer.call('downloadProject', f.ids)).error.reason, 'team_download_folder_invalid');
  await drained(f.writer, f.seen);
  assert.deepEqual(ops(f.seen.slice(before)).filter((op) => op.startsWith('team.project.')), []);
});

test('the plan refuses with the host words: path, collision, count, total and folder name', async () => {
  const walkOf = (names, size = 1) => async (root, { onFile }) => {
    for (const name of names) onFile(name, path.join(root, name), size);
    return { links: 0, unreadable: 0, truncated: false };
  };
  const plan = (names, size, root = path.resolve('picked')) => planUpload(root, { walk: walkOf(names, size) });
  assert.equal((await plan(['ok.txt', 'con.txt'])).reason, 'team_project_path_invalid');
  assert.equal((await plan(['Dir/a.txt', 'dir/b.txt'])).reason, 'team_upload_manifest_invalid');
  assert.equal((await plan(['A.txt', 'a.txt'])).reason, 'team_upload_manifest_invalid');
  assert.equal((await plan(Array.from({ length: 2001 }, (_, i) => `f${i}.txt`))).reason, 'team_upload_file_limit');
  assert.equal((await plan(Array.from({ length: 9 }, (_, i) => `f${i}.bin`), 60 * MIB)).reason, 'team_upload_size_limit');
  assert.equal((await plan(['ok.txt'], 1, path.resolve('trailing.'))).reason, 'team_project_path_invalid');
  assert.equal((await plan(['b.txt', 'a.txt'])).files[0].path, 'a.txt', 'sorted');
});

test('a file that changes after begin ends the upload and the upload is discarded', async (t) => {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  f.host.env.commandHook = (command) => {
    f.seen.push(command);
    if (command.operation === 'team.project.upload.begin') {
      const target = path.join(root, 'sub', 'b.bin');
      const bytes = fs.readFileSync(target);
      bytes[0] ^= 0xff;
      fs.writeFileSync(target, bytes);
      fs.utimesSync(target, new Date(), new Date(Date.now() + 5000));
    }
    return null;
  };
  f.picks.push(root);
  assert.equal((await f.writer.call('uploadFolder', f.ids)).started, true);
  const end = await ended(f.writer, 'upload');
  assert.deepEqual([end.state, end.reason], ['failed', 'team_upload_changed']);
  assert.ok(await waitUntil(() => ops(f.seen).includes('team.project.upload.discard')), 'discarded');
  assert.equal(fs.existsSync(path.join(f.parts.projectsRoot, f.projectId, 'brand-assets')), false);
});

test('a dropped part resumes from the host status and the upload completes', async (t) => {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  let puts = 0;
  f.parts.partHook = (ctx) => {
    puts += 1;
    if (puts !== 2) return false;
    ctx.response.socket.destroy();
    return true;
  };
  f.picks.push(root);
  await f.writer.call('uploadFolder', f.ids);
  const end = await ended(f.writer, 'upload');
  assert.equal(end.state, 'done', JSON.stringify(end));
  assert.ok(ops(f.seen).includes('team.project.upload.status'), 'resumed from status');
  assert.deepEqual(files(path.join(f.parts.projectsRoot, f.projectId, 'brand-assets'))['sub/b.bin'],
    files(root)['sub/b.bin']);
});

test('cancel stops within one part and discards; a second upload meanwhile is busy', async (t) => {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered = false;
  f.parts.partHook = async () => { entered = true; await held; return false; };
  f.picks.push(root);
  await f.writer.call('uploadFolder', f.ids);
  assert.ok(await waitUntil(() => entered), 'a part is in flight');
  f.picks.push(root);
  assert.equal((await f.writer.call('uploadFolder', f.ids)).error.reason, 'team_transfer_busy');
  const cancelled = f.writer.call('uploadCancel', { team_id: f.teamId });
  release();
  assert.deepEqual(await cancelled, { ok: true });
  assert.equal(transferOf(f.writer, 'upload').state, 'cancelled');
  assert.ok(ops(f.seen).includes('team.project.upload.discard'));
  assert.equal(f.writer.service.projectResources().transfers, 0);
});

test('a download goes end to end into an empty folder the member picked', async (t) => {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  f.picks.push(root);
  await f.writer.call('uploadFolder', f.ids);
  assert.equal((await ended(f.writer, 'upload')).state, 'done');
  const target = tempProfile(t, 'jenny-transfer-dest-');
  f.picks.push(target);
  assert.deepEqual(await f.reader.call('downloadProject', f.ids), { ok: true, started: true });
  const end = await ended(f.reader, 'download');
  assert.equal(end.state, 'done', JSON.stringify(end));
  assert.deepEqual([end.files, end.path], [4, target]);
  const expected = Object.fromEntries(Object.entries(files(root)).filter(([name]) => !name.startsWith('link/'))
    .map(([name, hash]) => [`brand-assets/${name}`, hash]));
  assert.deepEqual(files(target), expected);
  assert.ok(ops(f.seen).includes('team.project.download.manifest'));
});

test('a host file that changes after its listing ends the download with no partial file', async (t) => {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  f.picks.push(root);
  await f.writer.call('uploadFolder', f.ids);
  assert.equal((await ended(f.writer, 'upload')).state, 'done');
  const hostFile = path.join(f.parts.projectsRoot, f.projectId, 'brand-assets', 'sub', 'b.bin');
  f.parts.partHook = (ctx) => {
    if (ctx.pathname.includes('/downloads/') && fs.statSync(hostFile).size === 5 * MIB + 123) {
      fs.appendFileSync(hostFile, 'more');
    }
    return false;
  };
  const target = tempProfile(t, 'jenny-transfer-dest-');
  f.picks.push(target);
  await f.reader.call('downloadProject', f.ids);
  const end = await ended(f.reader, 'download');
  assert.deepEqual([end.state, end.reason], ['failed', 'team_download_changed']);
  assert.equal(Object.keys(files(target)).some((name) => name.endsWith('b.bin')), false, 'no partial file');
});

// A part held at the host while the member is revoked, or leaves: the transfer ends at once, nothing more is sent.
async function endedInFlight(t, end) {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered = 0;
  f.parts.partHook = async () => { entered += 1; await held; return false; };
  f.picks.push(root);
  assert.equal((await f.writer.call('uploadFolder', f.ids)).started, true);
  assert.ok(await waitUntil(() => entered >= 1), 'a part is in flight');
  await end(f);
  assert.ok(await waitUntil(() => f.writer.service.projectResources().transfers === 0, { attempts: 300, interval: 20 }),
    'the transfer ended');
  const sent = f.seen.length;
  release();
  assert.ok(await waitUntil(() => f.parts.partsInFlight === 0, { attempts: 300, interval: 20 }), 'the held part finished');
  assert.deepEqual(ops(f.seen.slice(sent)).filter((op) => op.startsWith('team.project.')), [], 'nothing sent after the end');
  return f;
}

test('a revoke ends a transfer in flight', async (t) => {
  const f = await endedInFlight(t, async (team) => {
    assert.equal((await team.owner.call('memberRevoke', { team_id: team.teamId, member_id: team.writer.member.member_id })).ok, true);
  });
  assert.ok(await waitUntil(() => f.writer.pushes.some((p) => p.kind === 'team_gone'), { attempts: 300, interval: 20 }));
});

test('leaving the team ends a transfer in flight', async (t) => {
  const f = await endedInFlight(t, async (team) => {
    assert.equal((await team.writer.call('leave', { team_id: team.teamId })).ok, true);
  });
  assert.equal(f.writer.service.projectResources().teams, 0);
});

test('stopAll and revoke end every transfer at once and send nothing more', async (t) => {
  const f = await transferTeam(t);
  const { root } = sampleFolder(t);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered = 0;
  f.parts.partHook = async () => { entered += 1; await held; return false; };
  f.picks.push(root);
  await f.writer.call('uploadFolder', f.ids);
  f.picks.push(root);
  await f.reader.call('uploadFolder', f.ids);
  assert.ok(await waitUntil(() => entered >= 1), 'a part is in flight');
  // Revoke the reader (its upload is refused at begin anyway); the writer's app stops.
  assert.equal((await f.owner.call('memberRevoke', { team_id: f.teamId, member_id: f.reader.member.member_id })).ok, true);
  const stopping = f.writer.service.stopAll();
  release();
  await stopping;
  // The host finishes the parts it was holding before the test's teardown removes its folders.
  assert.ok(await waitUntil(() => f.parts.partsInFlight === 0, { attempts: 300, interval: 20 }), 'the held parts finished');
  assert.deepEqual(f.writer.service.projectResources(), { teams: 0, conversations: 0, timers: 0, reads: 0, transfers: 0 });
  assert.equal(ops(f.seen).includes('team.project.upload.discard'), false, 'nothing sent after stop');
  assert.ok(await waitUntil(() => f.reader.pushes.some((p) => p.kind === 'team_gone'), { attempts: 300, interval: 20 }));
  assert.equal(f.reader.service.projectResources().transfers, 0);
});

// A text save whose JSON passes the command body cap goes by the single-file route and answers as a text save. This host
// does not wire the collab host's single-file route, so the test answers it (parts.singleHook) the way it does: the path,
// the body's hash and the expected-hash precondition, closed answer { ok, sha256, size, snapshot_id }.
test('a text save too large for one command goes by the single-file route, with the same answer and precondition', async (t) => {
  const f = await transferTeam(t);
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const commands = () => ops(f.seen).filter((op) => op === 'team.project.files.write').length;
  const stored = new Map();
  const arrived = [];
  f.parts.singleHook = async (ctx) => {
    const chunks = [];
    for await (const chunk of ctx.request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const name = decodeURIComponent(ctx.request.headers['x-jenny-file-path']);
    const expected = ctx.request.headers['x-jenny-expected-sha256'] ?? null;
    arrived.push({ name, expected, hash: ctx.request.headers['x-jenny-file-sha256'], length: body.length });
    const existed = stored.get(name) ?? null;
    if (expected !== null && expected !== (existed ?? 'absent')) {
      json(ctx.response, 409, hostFailure('invalid', 'team_change_conflict'));
      return true;
    }
    stored.set(name, sha(body));
    json(ctx.response, 200, { ok: true, sha256: sha(body), size: body.length, snapshot_id: existed === null ? null : SNAP });
    return true;
  };
  const quotes = '"'.repeat(512 * 1024); // 1 MiB once JSON escapes every quote
  const first = await f.writer.call('projectFileWrite', { ...f.ids, path: 'quotes.txt', text: quotes, expected_sha256: null });
  assert.deepEqual(first, { ok: true, sha256: sha(quotes), size: 512 * 1024, snapshot_id: null });
  assert.deepEqual(arrived[0], { name: 'quotes.txt', expected: 'absent', hash: sha(quotes), length: 512 * 1024 });
  assert.equal(commands(), 0, 'no files.write command carried it');
  // The expected hash is the precondition, as the command's is; the host's refusal reaches the caller as it is.
  const newer = `${'"'.repeat(512 * 1024 - 1)}b`;
  const stale = await f.writer.call('projectFileWrite', { ...f.ids, path: 'quotes.txt', text: newer, expected_sha256: sha('other') });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.reason, 'team_change_conflict');
  const second = await f.writer.call('projectFileWrite', { ...f.ids, path: 'quotes.txt', text: newer, expected_sha256: sha(quotes) });
  assert.deepEqual(second, { ok: true, sha256: sha(newer), size: 512 * 1024, snapshot_id: SNAP });
  assert.equal(arrived.at(-1).expected, sha(quotes));
  assert.equal((await f.writer.call('projectFileWrite', { ...f.ids, path: 'quotes.txt', text: quotes, expected_sha256: null })).ok, false,
    'null means the file must not exist yet');
  // Ordinary text still goes as the command.
  f.host.env.commandHook = (command) => { f.seen.push(command); return command.operation === 'team.project.files.write'
    ? { ok: true, sha256: sha('hello'), size: 5, snapshot_id: null } : null; };
  const small = await f.writer.call('projectFileWrite', { ...f.ids, path: 'small.txt', text: 'hello', expected_sha256: null });
  assert.equal(small.ok, true);
  assert.equal(commands(), 1);
  assert.equal((await f.writer.call('projectFileWrite', { ...f.ids, path: 'plain.txt', text: 'a'.repeat(512 * 1024), expected_sha256: null })).ok, true);
  assert.equal(commands(), 2, 'plain text of the full 512 KiB still fits one command');
  assert.equal(arrived.length, 4, 'neither save used the route');
});

// Row 225: a whole-folder import. The preview answers both choices and sends nothing; the start sends the chosen
// files in parts (2,000 files a part), the first as a new folder and the next as a merge into it.
test('row 225: an import previews both choices, then lands in parts as one folder; a second import of it is refused', async (t) => {
  const f = await transferTeam(t);
  const base = tempProfile(t, 'jenny-import-src-');
  const root = path.join(base, 'site');
  for (const dir of ['src', 'node_modules/pkg', '.git']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (let index = 0; index < 2003; index += 1) fs.writeFileSync(path.join(root, 'src', `f${String(index).padStart(4, '0')}.txt`), '');
  fs.writeFileSync(path.join(root, 'README.md'), '# site');
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;');
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]');
  f.picks.push(root);
  const before = f.seen.length;
  const plan = await f.writer.call('importPlan', f.ids);
  assert.deepEqual({ ...plan, token: typeof plan.token }, { ok: true, started: false, token: 'string', folder: 'site', git: false,
    on: { files: 2004, bytes: 6, ok: true, parts: [{ name: 'src', files: 2003, bytes: 0 }, { name: '', files: 1, bytes: 6 }], more: null },
    off: { files: 2005, bytes: 25, ok: true, parts: [{ name: 'node_modules', files: 1, bytes: 19 }, { name: 'src', files: 2003, bytes: 0 }, { name: '', files: 1, bytes: 6 }], more: null }, left_out: ['.git'], links_skipped: 0, unreadable: 0,
    caps: { files: 10_000, bytes: 2 * 1024 ** 3 } }); // the host's own standard preset, from its projects list (wave 3)
  assert.deepEqual(f.seen.slice(before).filter((c) => c.operation.startsWith('team.project.upload')), [], 'a preview sends nothing');
  assert.equal(JSON.stringify(plan).includes(base), false, 'no local path in the preview');

  assert.equal((await f.writer.call('importStart', { ...f.ids, token: 'f'.repeat(32), leave_out: true, skip: [] })).error.reason, 'team_import_expired');
  const started = await f.writer.call('importStart', { ...f.ids, token: plan.token, leave_out: true, skip: [] });
  assert.deepEqual(started, { ok: true, started: true, folder: 'site', files: 2004, bytes: 6, left_out: ['.git'] });
  const done = await ended(f.writer, 'upload');
  assert.deepEqual([done.state, done.files, done.bytes, done.parts, done.imported], ['done', 2004, 6, 2, true], JSON.stringify(done));
  const begins = f.seen.filter((c) => c.operation === 'team.project.upload.begin');
  assert.deepEqual(begins.map((c) => [c.params.files.length, c.params.merge === true]), [[2000, false], [4, true]]);
  const landed = path.join(f.parts.projectsRoot, f.projectId, 'site');
  assert.equal(fs.readdirSync(path.join(landed, 'src')).length, 2003);
  assert.equal(fs.readFileSync(path.join(landed, 'README.md'), 'utf8'), '# site');
  assert.equal(fs.existsSync(path.join(landed, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(landed, '.git')), false);
  assert.equal((await f.writer.call('importStart', { ...f.ids, token: plan.token, leave_out: true, skip: [] })).error.reason, 'team_import_expired', 'a token starts once');

  // The same folder again: the first part names a folder that is there, so nothing is replaced.
  f.picks.push(root);
  const again = await f.writer.call('importPlan', f.ids);
  f.writer.pushes.length = 0;
  assert.equal((await f.writer.call('importStart', { ...f.ids, token: again.token, leave_out: false, skip: [] })).started, true);
  const refused = await ended(f.writer, 'upload');
  assert.deepEqual([refused.state, refused.reason, refused.arrived], ['failed', 'team_upload_target_exists', false]);
  assert.deepEqual(f.writer.service.projectResources().transfers, 0);
});

// Row 273: the top folders unticked in the preview stay here, for good: neither the import nor a later update sends them.
test('row 273: an import leaves out the unticked top folders, and so does every update of that folder', async (t) => {
  const moved = { ms: 0 };
  const f = await transferTeam(t, { clock: () => Date.now() + moved.ms });
  const root = path.join(tempProfile(t, 'jenny-skip-src-'), 'site');
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  write('src/a.txt', 'a'); write('old/b.txt', 'b'); write('top.txt', 't');
  f.picks.push(root);
  const plan = await f.writer.call('importPlan', f.ids);
  const ask = (skip) => f.writer.call('importStart', { ...f.ids, token: plan.token, leave_out: true, skip });
  for (const bad of [undefined, 'old', ['a/b'], ['old', 'old'], [7]]) assert.equal((await ask(bad)).ok, false, JSON.stringify(bad));
  assert.equal((await ask(['src', 'old', ''])).error.reason, 'team_upload_empty', 'nothing ticked sends nothing, and the plan can be tried again');
  assert.deepEqual(await ask(['old', '']), { ok: true, started: true, folder: 'site', files: 1, bytes: 1, left_out: [] });
  const done = await ended(f.writer, 'upload');
  assert.deepEqual([done.state, done.files], ['done', 1], JSON.stringify(done));
  const landed = path.join(f.parts.projectsRoot, f.projectId, 'site');
  assert.deepEqual(fs.readdirSync(landed), ['src']);
  assert.equal((await f.writer.call('projectLinkStatus', f.ids)).here, 0, 'what was left out is not a change');
  write('old/c.txt', 'c'); write('src/d.txt', 'd');
  const update = await f.writer.call('updatePlan', f.ids);
  assert.deepEqual([update.add_paths, update.skip], [['src/d.txt'], ['old', '']]);
  f.writer.pushes.length = 0;
  await f.writer.call('updateStart', { ...f.ids, token: update.token });
  assert.equal((await ended(f.writer, 'upload')).state, 'done');
  moved.ms += 61_000; // the host builds one listing a minute
  const next = await f.writer.call('updatePlan', f.ids);
  assert.deepEqual([next.add, next.replace], [0, 0], 'the update kept what the import left out');
});

// Row 225 wave 2: the folder is remembered on this PC, and Update from my folder sends only what changed here.
test('row 225: after an import the folder is linked; an update adds new files, replaces what only this PC changed, and leaves the rest', async (t) => {
  // The host's files on a clock the test moves (the listing rule counts a minute).
  const moved = { ms: 0 };
  const f = await transferTeam(t, { clock: () => Date.now() + moved.ms });
  const base = tempProfile(t, 'jenny-update-src-');
  const root = path.join(base, 'site');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const write = (name, text) => fs.writeFileSync(path.join(root, ...name.split('/')), text);
  for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'src/e.txt']) write(name, `first ${name}`);
  assert.deepEqual(await f.writer.call('projectLink', f.ids), { ok: true, linked: false });
  assert.equal((await f.writer.call('updatePlan', f.ids)).error.reason, 'team_link_missing');
  f.picks.push(root);
  const plan = await f.writer.call('importPlan', f.ids);
  await f.writer.call('importStart', { ...f.ids, token: plan.token, leave_out: true, skip: [] });
  const imported = await ended(f.writer, 'upload');
  assert.deepEqual([imported.state, imported.linked], ['done', true], JSON.stringify(imported));
  const link = await f.writer.call('projectLink', f.ids);
  assert.deepEqual([link.linked, link.path, link.folder, link.leave_out], [true, root, 'site', true]);
  assert.deepEqual(await f.reader.call('projectLink', f.ids), { ok: true, linked: false }, 'a link is this PC\'s own');

  // Nothing changed: nothing to send, no token.
  const none = await f.writer.call('updatePlan', f.ids);
  assert.deepEqual([none.ok, none.add, none.replace, none.same, none.token], [true, 0, 0, 5, undefined], JSON.stringify(none));

  // Here: a new file, a changed file, a deleted file, and one changed on both sides. On the team: one changed only there.
  const landed = path.join(f.parts.projectsRoot, f.projectId, 'site');
  write('new.txt', 'brand new');
  write('a.txt', 'second a.txt');
  fs.rmSync(path.join(root, 'b.txt'));
  write('c.txt', 'mine c');
  fs.writeFileSync(path.join(landed, 'c.txt'), 'theirs c');
  fs.writeFileSync(path.join(landed, 'd.txt'), 'theirs d');
  const before = f.seen.length;
  // The host lists a project for one member once a minute: a second look too soon says so in its own word.
  assert.equal((await f.writer.call('updatePlan', f.ids)).error.reason, 'team_update_wait');
  moved.ms += 61_000;
  const update = await f.writer.call('updatePlan', f.ids);
  assert.deepEqual({ ...update, token: typeof update.token }, { ok: true, started: false, token: 'string', folder: 'site', path: root,
    add: 1, replace: 1, later: 0, team_changed: 1, conflict: 1, gone: 1, same: 1, protected_files: 0, bytes: 'brand new'.length + 'second a.txt'.length,
    add_paths: ['new.txt'], replace_paths: ['a.txt'], team_paths: ['d.txt'], conflict_paths: ['c.txt'], gone_paths: ['b.txt'], // row 256
    room: { files: 6, bytes: 63, cap_files: 10_000, cap_bytes: 2 * 1024 * 1024 * 1024 } });
  assert.deepEqual(f.seen.slice(before).filter((c) => c.operation.startsWith('team.project.upload')), [], 'a preview sends nothing');

  // This fixture does not wire the host's one-file route: it is answered here, on the project folder, with the
  // route's own precondition (the file's hash must be the expected one).
  const arrived = [];
  f.parts.singleHook = async (ctx) => {
    const chunks = [];
    for await (const chunk of ctx.request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const name = decodeURIComponent(ctx.request.headers['x-jenny-file-path']);
    const expected = ctx.request.headers['x-jenny-expected-sha256'] ?? null;
    const at = path.join(f.parts.projectsRoot, f.projectId, ...name.split('/'));
    const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
    arrived.push([name, expected === sha(fs.readFileSync(at))]);
    if (expected !== sha(fs.readFileSync(at))) { json(ctx.response, 409, hostFailure('invalid', 'team_change_conflict')); return true; }
    fs.writeFileSync(at, body);
    json(ctx.response, 200, { ok: true, sha256: sha(body), size: body.length, snapshot_id: SNAP });
    return true;
  };
  f.writer.pushes.length = 0;
  assert.deepEqual(await f.writer.call('updateStart', { ...f.ids, token: update.token }), { ok: true, started: true, folder: 'site', files: 2 });
  const done = await ended(f.writer, 'upload');
  assert.deepEqual([done.state, done.updated, done.added, done.replaced, done.refused], ['done', true, 1, 1, 0], JSON.stringify(done));
  const read = (name) => fs.readFileSync(path.join(landed, ...name.split('/')), 'utf8');
  assert.deepEqual(['new.txt', 'a.txt', 'b.txt', 'c.txt', 'd.txt', 'src/e.txt'].map(read),
    ['brand new', 'second a.txt', 'first b.txt', 'theirs c', 'theirs d', 'first src/e.txt'], 'nothing deleted, nothing of the team overwritten');
  assert.equal(fs.readFileSync(path.join(root, 'c.txt'), 'utf8'), 'mine c', 'the member folder is only read');

  // The next preview: the two sent files are the same now; the rest still stand as they were. A file the team
  // deleted since is a change on the team, never sent again as new (review).
  fs.rmSync(path.join(landed, 'src', 'e.txt'));
  moved.ms += 61_000;
  const after = await f.writer.call('updatePlan', f.ids);
  assert.deepEqual([after.add, after.replace, after.team_changed, after.conflict, after.gone, after.same], [0, 0, 2, 1, 1, 2], JSON.stringify(after));

  // One that fails once its new file landed says that something arrived.
  write('later.txt', 'later');
  write('a.txt', 'third a.txt');
  f.parts.singleHook = async (ctx) => { ctx.request.resume(); json(ctx.response, 409, hostFailure('invalid', 'team_file_too_large')); return true; };
  moved.ms += 61_000;
  const half = await f.writer.call('updatePlan', f.ids);
  f.writer.pushes.length = 0;
  await f.writer.call('updateStart', { ...f.ids, token: half.token });
  const broke = await ended(f.writer, 'upload');
  assert.deepEqual([broke.state, broke.arrived, read('later.txt')], ['failed', true, 'later'], JSON.stringify(broke));

  assert.deepEqual(await f.writer.call('projectUnlink', f.ids), { ok: true, linked: false });
  assert.deepEqual(await f.writer.call('projectLink', f.ids), { ok: true, linked: false });
  assert.deepEqual(f.writer.service.projectResources().transfers, 0);
});
