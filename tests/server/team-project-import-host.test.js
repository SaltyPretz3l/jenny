'use strict';

// new-test-file: row 225 (Team project import) on a real team host start: a merge upload (files into a folder that is
// already there), the storage preset's caps, and the per-project carried names. A new surface, and
// team-project-files-host.test.js sits at the line cap; both share helpers/team-files-host.js.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { waitFor } = require('./helpers/fake-team-transport');
const { filesHost, putThroughHost, sendAs } = require('./helpers/team-files-host');

const BOUNDED = { timeout: 30_000 };
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// Row 225: a merge upload places files into a folder that is already there and never replaces one.
const sendWith = sendAs;
async function uploadInto(context, member, projectId, folder, entries, merge) {
  const files = Object.entries(entries).map(([name, bytes]) => ({ path: name, size: bytes.length, sha256: sha(bytes) }));
  // One registered client for the whole upload: a device holds a bounded number of clients.
  const auth = uploadInto.auth ??= new WeakMap();
  if (!auth.has(context)) auth.set(context, context.clients.register(member.device_id));
  const sendAs = (c, m, operation, params) => sendWith(c, m, operation, params, auth.get(context));
  const begun = await sendAs(context, member, 'team.project.upload.begin', { project_id: projectId, folder_name: folder, files,
    ...(merge ? { merge: true } : {}) });
  if (!begun.ok) return begun;
  for (const [index, bytes] of Object.values(entries).entries()) {
    if (bytes.length === 0) continue;
    const put = await putThroughHost(context, member, `/api/v1/projects/${projectId}/uploads/${begun.upload_id}/files/${index}/parts/0`, bytes);
    assert.equal(put.status, 200);
  }
  return sendAs(context, member, 'team.project.upload.commit', { project_id: projectId, upload_id: begun.upload_id });
}

test('row 225: a merge upload adds files to a folder that is there, refuses a name it holds, and replaces nothing', BOUNDED, async (t) => {
  const p = filesHost(t);
  const seeded = await p.fx.seedMembers(p.fx.client().deviceKey);
  const host = await p.start();
  t.after(() => host.stop());
  const context = p.fx.context();
  const member = seeded.member;
  const created = await sendAs(context, member, 'team.project.create', { name: 'Shared' });
  const projectId = created.project_id;
  const first = crypto.randomBytes(900);
  const folder = path.join(p.projectsRoot, projectId, 'Hosted');
  const reason = (answer) => (answer.ok ? 'ok' : answer.error.reason);

  assert.equal(reason(await uploadInto(context, member, projectId, 'Hosted', { 'dir/a.bin': first }, false)), 'ok');
  // Without merge a folder that is there is still refused.
  assert.equal(reason(await uploadInto(context, member, projectId, 'Hosted', { 'dir/b.bin': first }, false)), 'team_upload_target_exists');

  const second = crypto.randomBytes(700);
  const third = crypto.randomBytes(40);
  const merged = await uploadInto(context, member, projectId, 'Hosted', { 'dir/b.bin': second, 'new/deep/c.bin': third, 'empty.txt': Buffer.alloc(0) }, true);
  assert.deepEqual([merged.ok, merged.files, merged.bytes, merged.stopped], [true, 3, 740, undefined], JSON.stringify(merged));
  assert.deepEqual(fs.readFileSync(path.join(folder, 'dir', 'a.bin')), first);
  assert.deepEqual(fs.readFileSync(path.join(folder, 'dir', 'b.bin')), second);
  assert.deepEqual(fs.readFileSync(path.join(folder, 'new', 'deep', 'c.bin')), third);
  assert.equal(fs.statSync(path.join(folder, 'empty.txt')).size, 0);

  // A name the folder holds, a folder spelled another way, and a file where a folder is needed: refused at begin.
  for (const entries of [{ 'dir/a.bin': second }, { 'DIR/z.bin': second }, { 'dir/A.BIN': second }, { 'empty.txt/x.bin': second }, { 'fresh.bin': second, 'new/deep/c.bin': second }]) {
    assert.equal(reason(await uploadInto(context, member, projectId, 'Hosted', entries, true)), 'team_upload_target_exists', Object.keys(entries).join());
  }
  assert.deepEqual(fs.readFileSync(path.join(folder, 'dir', 'a.bin')), first);
  assert.equal(fs.existsSync(path.join(folder, 'fresh.bin')), false, 'a refused merge places nothing');

  // A merge upload to a folder that is not there is a plain new folder.
  assert.equal(reason(await uploadInto(context, member, projectId, 'Other', { 'x.bin': third }, true)), 'ok');
  assert.deepEqual(fs.readFileSync(path.join(p.projectsRoot, projectId, 'Other', 'x.bin')), third);

  const manifest = await sendAs(context, member, 'team.project.download.manifest', { project_id: projectId });
  assert.deepEqual(manifest.entries.map((row) => row.path).sort(), ['Hosted/dir/a.bin', 'Hosted/dir/b.bin', 'Hosted/empty.txt', 'Hosted/new/deep/c.bin', 'Other/x.bin']);
  await waitFor(() => fs.readdirSync(p.staging).length === 0);
});

test('row 225: a merge install that is stopped part-way keeps what it placed and says how much', BOUNDED, async (t) => {
  const { createProjectFolders } = require('../../server/team/project-folders');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-merge-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projects = path.join(root, 'projects');
  const staged = path.join(root, 'staged');
  const projectId = `project_${'1'.repeat(32)}`;
  fs.mkdirSync(path.join(projects, projectId, 'Site'), { recursive: true });
  fs.mkdirSync(staged);
  const folders = createProjectFolders({ projectsRoot: projects });
  const files = Array.from({ length: 70 }, (_unused, index) => {
    const stagedPath = path.join(staged, `f${index}`);
    fs.writeFileSync(stagedPath, `file ${index}`);
    return { path: `sub/f${index}.txt`, size: fs.statSync(stagedPath).size, stagedPath };
  });
  let asked = 0;
  // The turn rule answers busy the second time it is asked: after the first 64 files.
  const stopped = await folders.mergeInstall(projectId, 'Site', `upload_${'A'.repeat(22)}`, files, { ready: () => ((asked += 1) > 1 ? 'team_project_busy' : null) });
  assert.deepEqual([stopped.ok, stopped.reason, stopped.placed.files], [false, 'team_project_busy', 64]);
  assert.equal(fs.readdirSync(path.join(projects, projectId, 'Site', 'sub')).length, 64);
  assert.equal(fs.readFileSync(path.join(projects, projectId, 'Site', 'sub', 'f3.txt'), 'utf8'), 'file 3');
  // The rest goes in with a later merge; the files already there are refused, not replaced.
  assert.equal((await folders.mergeInstall(projectId, 'Site', `upload_${'B'.repeat(22)}`, files.slice(60), {})).reason, 'team_upload_target_exists');
  const rest = await folders.mergeInstall(projectId, 'Site', `upload_${'C'.repeat(22)}`, files.slice(64), {});
  assert.deepEqual([rest.ok, rest.files], [true, 6]);
  assert.equal(fs.readdirSync(path.join(projects, projectId, 'Site', 'sub')).length, 70);
});

// Row 225 wave 3 (owner decision D3): the storage preset sets what a project may hold; a caller may only lower it.
test('row 225: the storage preset sets the project caps the list answers; standard without one', () => {
  const { createProjectFiles } = require('../../server/team/project-files');
  const { STORAGE_PRESETS } = require('../../server/team/storage-presets');
  const build = (options) => createProjectFiles({ folders: {}, store: {}, authorize: () => null, serialized: (run) => run(), ...options });
  assert.deepEqual(build({}).caps(), { files: 10_000, bytes: 2 * 1024 ** 3 });
  assert.deepEqual(build({ storage: 'large' }).caps(), { files: STORAGE_PRESETS.large.projectFiles, bytes: STORAGE_PRESETS.large.projectBytes });
  assert.deepEqual(build({ storage: 'nope' }).caps(), { files: 10_000, bytes: 2 * 1024 ** 3 }, 'an unknown name is standard');
  assert.deepEqual(build({ storage: 'large', limits: { projectFiles: 7 } }).caps().files, 7);
  assert.throws(() => build({ limits: { projectFiles: 10_001 } }), /invalid_project_file_limit/);
});

// Row 225 wave 4 (owner decision D4): a project admin may switch on `.github` and `.vscode`; the rest never travel.
test('row 225: a project carries .github only once its admin switches it on; .git and .env never; switching off hides it again', BOUNDED, async (t) => {
  const p = filesHost(t);
  const seeded = await p.fx.seedMembers(p.fx.client().deviceKey);
  const host = await p.start();
  t.after(() => host.stop());
  const context = p.fx.context();
  const member = seeded.member;
  const projectId = (await sendAs(context, member, 'team.project.create', { name: 'Shared' })).project_id;
  const reason = (answer) => (answer.ok ? 'ok' : answer.error.reason);
  const ci = Buffer.from('on: push\n');
  // One registered client for every command here (a device holds a bounded number of clients).
  const kept = context.clients.register(member.device_id);
  (uploadInto.auth ??= new WeakMap()).set(context, kept);
  const send = (operation, params) => sendWith(context, member, operation, params, kept);
  const listed = async () => JSON.stringify(await send('team.project.files.list', { project_id: projectId }));
  const row = async () => (await send('projects.list', {})).projects.find((entry) => entry.id === projectId);

  assert.equal(reason(await uploadInto(context, member, projectId, 'site', { '.github/workflows/ci.yml': ci })), 'team_project_path_invalid');
  assert.equal(Object.hasOwn(await row(), 'carried'), false);
  const on = await send('team.project.settings.set', { project_id: projectId, expected_rev: 0, carried_names: ['.github'] });
  assert.equal(reason(on), 'ok');
  assert.deepEqual((await row()).carried, ['.github']);
  assert.equal(reason(await uploadInto(context, member, projectId, 'site', { '.github/workflows/ci.yml': ci, 'a.txt': Buffer.from('a') })), 'ok');
  assert.match(await listed(), /\.github/);
  // The other carriable name is still off here, and the three fixed names are refused whatever is switched on.
  for (const name of ['.vscode/settings.json', '.git/config', '.env', '.jenny/x', '.GIT/config']) {
    assert.equal(reason(await uploadInto(context, member, projectId, 'more', { [name]: ci })), 'team_project_path_invalid', name);
  }
  assert.equal(reason(await send('team.project.settings.set', { project_id: projectId, expected_rev: 1, carried_names: ['.git'] })) === 'ok', false);
  // Off again: the file stays on disk and is no longer listed.
  assert.equal(reason(await send('team.project.settings.set', { project_id: projectId, expected_rev: 1, carried_names: [] })), 'ok');
  assert.doesNotMatch(await listed(), /\.github/);
  assert.match(await listed(), /a\.txt/);
  assert.equal(fs.existsSync(path.join(p.projectsRoot, projectId, 'site', '.github', 'workflows', 'ci.yml')), true);
});
