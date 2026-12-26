'use strict';

// new-test-file: a project's files over the real sockets, router, stores and backend (row 277, Wave 4): what the unit
// tests of the adapters cannot see is the two secrets, the raw upload, the headers of a read and the log.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');
const { createFakeAuthenticator } = require('./helpers/fake-authenticator');
const {
  API, JSON_POST, ORIGIN, call, command, pairPhone, refused, setup,
} = require('./helpers/remote-e2e-world');

test.afterEach(async () => cleanupTrackedResources());

async function fullPhone(t) {
  const w = await setup(t);
  const phone = await pairPhone(w);
  const key = createFakeAuthenticator();
  const secrets = {};
  let count = 0;
  const post = (operation, params = {}) => {
    count += 1;
    return call(w.port, {
      method: 'POST', path: `${API}/command`,
      headers: { ...JSON_POST, Cookie: phone.cookie, 'x-jenny-csrf': phone.csrf, ...secrets },
      body: { v: 1, request_id: `req_full_${String(count).padStart(4, '0')}`, operation, params },
    });
  };
  const ok = async (operation, params) => {
    const answer = await post(operation, params);
    assert.equal(answer.status, 200, `${operation} ${JSON.stringify(answer.json)}`);
    return answer.json.data;
  };
  const step = (payload) => w.service.handle('setFullControl', { device_id: phone.deviceId, ...payload });
  await step({ step: 'open' });
  const made = await ok('full.enroll', key.create(await ok('full.enroll_options')));
  assert.equal((await step({ step: 'confirm', code: made.code })).ok, true);
  secrets['x-jenny-full'] = made.phone_key;
  return {
    w, phone, post, ok, step,
    check: async () => { secrets['x-jenny-check'] = (await ok('full.check', key.get(await ok('full.check_options')))).check_token; },
    read: (assetId) => call(w.port, { path: `${API}/assets/${assetId}`, headers: { Cookie: phone.cookie } }),
    upload: (name, bytes, scope = 'project_file', given = secrets) => call(w.port, {
      method: 'POST', path: `${API}/assets/upload`, body: bytes,
      headers: {
        ...given, Origin: ORIGIN, Cookie: phone.cookie, 'x-jenny-csrf': phone.csrf, 'Content-Type': 'application/octet-stream',
        'x-jenny-asset-kind': 'raw', 'x-jenny-asset-name': encodeURIComponent(name), 'x-jenny-asset-scope': scope, 'x-jenny-asset-target': '',
      },
    }),
    log: async () => (await w.service.handle('getState', { detail: true })).state.full_control.log.map((row) => row.action),
  };
}

// The PC's own way to make a project: a phone may not name a folder under the temp folder.
const projectAt = (w, root) => w.fixture.backend.ensureWorkspaceProject(root, 'test').project.id;

test('a phone with Full control works on a project; its cookie alone, and a phone without, cannot', async (t) => {
  const p = await fullPhone(t);
  const root = createTrackedTempDir('jenny-remote-e2e-files-');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'one\r\n');
  fs.writeFileSync(path.join(root, '.env'), 'KEY=secret');

  const target = { project_id: projectAt(p.w, root) };
  assert.deepEqual((await p.ok('files.list', target)).entries.map((entry) => entry.name).sort(), ['.env', 'notes.txt']);

  // The cookie and its CSRF token, without this phone's two secrets.
  for (const [operation, params] of [['files.list', {}], ['files.open', { path: 'notes.txt' }], ['git.status', {}], ['files.trash', { path: 'notes.txt' }]]) {
    refused(await command(p.w, p.phone, operation, { ...target, ...params }), 403, 'desktop_only');
  }

  const open = await p.ok('files.open', { ...target, path: 'notes.txt' });
  refused(await p.post('files.save', { ...target, path: 'notes.txt', version: open.version, text: 'x' }), 403, 'check_needed');
  await p.check();
  await p.ok('files.save', { ...target, path: 'notes.txt', version: open.version, text: 'two\n' });
  assert.equal(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'two\r\n');
  refused(await p.post('files.save', { ...target, path: 'notes.txt', version: open.version, text: 'three\n' }), 409, 'stale_approval');
  refused(await p.post('files.open', { ...target, path: '.env' }), 403, 'desktop_only');

  const bytes = Buffer.from([0, 255, 1, 2]);
  const sent = await p.upload('data.bin', bytes);
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  await p.ok('files.put', { ...target, path: 'in/data.bin', asset_id: sent.json.data.asset_id });
  assert.deepEqual(fs.readFileSync(path.join(root, 'in', 'data.bin')), bytes);
  assert.equal((await p.upload('data.bin', bytes, 'personal')).status, 400);
  refused(await p.upload('data.bin', bytes, 'project_file', {}), 403, 'desktop_only');

  const got = await p.ok('files.get', { ...target, path: 'in/data.bin' });
  const read = await p.read(got.asset_id);
  assert.equal(read.status, 200);
  assert.match(read.headers['content-disposition'], /^attachment/);
  assert.equal(read.headers['x-content-type-options'], 'nosniff');
  assert.equal((await p.read(got.asset_id)).status, 404, 'read once');

  const log = await p.log();
  for (const action of ['files_project', 'files_save', 'files_put']) assert.ok(log.includes(action), `${action} in ${log.join(' ')}`);
  assert.equal(log.filter((action) => action === 'files_project').length, 1, 'reading is one line for a while');

  // Taken away on the PC: at once, with both secrets still in the phone. A file put aside before goes too (JB-512).
  const waiting = await p.ok('files.get', { ...target, path: 'in/data.bin' });
  await p.step({ step: 'remove' });
  assert.equal((await p.read(waiting.asset_id)).status, 404);
  refused(await p.post('files.list', target), 403, 'desktop_only');
  refused(await p.post('files.trash', { ...target, path: 'notes.txt' }), 403, 'desktop_only');
});

test('a page Jenny made is served to run apart: no origin, no network, only in a frame of this page', async (t) => {
  const p = await fullPhone(t);
  const root = createTrackedTempDir('jenny-remote-e2e-page-');
  const { backend } = p.w.fixture;
  const project = projectAt(p.w, root);
  const sessionId = (await backend.createSession({ title: 'Pages', projectId: project })).data.id;
  const file = path.join(root, '.jenny', 'artifacts', sessionId, 'page.html');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '<h1>Hi</h1><script>parent.x = 1</script>');
  backend.sessionStore.appendMessage(sessionId, {
    id: 'm1', role: 'tool', kind: 'tool_result', content: '', timestamp: new Date().toISOString(),
    tool_result: { call_id: 'call_1', tool_name: 'write_artifact', generated_artifacts: [{
      artifact_id: 'artifact_page', artifact_kind: 'html', title: 'Page', file_name: 'page.html', display_path: `.jenny/artifacts/${sessionId}/page.html`,
      absolute_path: file, editable: true, status: 'available',
    }] },
  });
  const { artifacts } = await p.ok('artifacts.list', { session_id: sessionId });
  assert.deepEqual(artifacts.map((item) => item.artifact_id), ['artifact_page']);
  const page = await p.ok('artifacts.open', { session_id: sessionId, artifact_id: 'artifact_page' });
  assert.equal(page.kind, 'page');
  const { headers, status } = await p.read(page.asset_id);
  assert.equal(status, 200);
  assert.match(headers['content-type'], /^text\/html/);
  assert.equal(headers['x-frame-options'], 'SAMEORIGIN');
  assert.match(headers['content-security-policy'], /default-src 'none'.*sandbox allow-scripts; frame-ancestors 'self'$/);
  // Saved instead: the same bytes as a download, which no browser runs.
  const saved = await p.read((await p.ok('artifacts.open', { session_id: sessionId, artifact_id: 'artifact_page', as_file: true })).asset_id);
  assert.match(saved.headers['content-disposition'], /^attachment/);
  assert.match(saved.headers['content-security-policy'], /frame-ancestors 'none'/);
});
