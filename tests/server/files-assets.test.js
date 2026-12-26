'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const { AttachmentAssetStore } = require('../../services/attachment-asset-store');
const { readJson, writeJson } = require('../../services/host/durable-json');
const {
  MAX_SELECTED_ATTACHMENTS,
  MAX_SELECTED_SERIALIZED_BYTES,
  MAX_STAGED_IMAGE_BYTES,
  STAGED_TTL_MS,
  createAssetCommands,
} = require('../../services/host/asset-commands');
const { MEMBER_MAX_BYTES, MEMBER_MAX_RECORDS, TEAM_MAX_MEMBERS } = require('../../services/host/asset-member-quota');
const { HOST_TEXT_MAX_BYTES, HOST_TEXT_PREVIEW_CHARS } = require('../../services/host/attachment-content-store');
const { createAssetRoutes } = require('../../server/asset-routes');

function pngBytes() {
  return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
}

function makeBackend(userDataPath, messages = {}) {
  return {
    attachmentAssetStore: new AttachmentAssetStore({
      rootDir: path.join(userDataPath, 'attachments'),
    }),
    sessionStore: { listSessions: () => Object.keys(messages).map((id) => ({ id, message_count: messages[id].length })), getSessionIds: () => Object.keys(messages), getSessionMessages: (id) => messages[id] || [] },
    async getSessionMessages(sessionId) {
      return { data: messages[sessionId] || [] };
    },
  };
}

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-host-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function responseStub() {
  return {
    headers: {},
    statusCode: null,
    body: null,
    destroyed: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers); },
    end(body) { this.body = body; this.writableEnded = true; },
  };
}

function getContext({ request, response, pathname, authorized = true }) {
  return { request, response, pathname, deviceId: 'device_1', clientId: 'client_1', authorized };
}

test('asset routes translate semantic service failures without a route-specific kind', async () => {
  const { hostFailure, ERROR_CODES } = require('../../server/api-contract');
  const statuses = { invalid: 400, unauthorized: 401, forbidden: 403, conflict: 409,
    limit: 429, persistence: 503, unavailable: 503 };
  for (const [kind, code] of Object.entries(ERROR_CODES)) {
    const result = hostFailure(kind, 'asset_test_failure', 'service_request', true);
    Object.assign(result.error, { limit_bytes: 0, actual_bytes: 1 });
    for (const mode of ['upload', 'readAttachment', 'readMessage']) {
      const commands = { upload: async () => result, readAttachment: async () => result,
        readMessage: async () => result };
      const response = responseStub();
      const request = mode === 'upload'
        ? { method: 'POST', headers: { 'content-type': 'text/plain' }, body: Buffer.from('x') }
        : { method: 'GET', headers: {} };
      const pathname = mode === 'upload' ? '/api/v1/attachments'
        : `/api/v1/sessions/session_1/${mode === 'readMessage' ? 'messages' : 'attachments'}/value_1`;
      await createAssetRoutes({ commands })({ ...getContext({ request, response, pathname }), requestId: 'route_request' });
      assert.equal(response.statusCode, statuses[kind], `${mode} ${kind} uses the semantic status`);
      assert.deepEqual(JSON.parse(response.body), {
        ...hostFailure(kind, 'asset_test_failure', 'route_request', true),
        error: { ...hostFailure(kind, 'asset_test_failure', 'route_request', true).error,
          limit_bytes: 0, actual_bytes: 1 },
      });
      assert.equal(JSON.parse(response.body).error.code, code);
    }
  }
});

test('asset service failures carry semantic host error codes before routing', (t) => {
  const commands = createAssetCommands({ backend: makeBackend(makeTemp(t)), userDataPath: makeTemp(t) });
  const invalid = commands.upload({ deviceId: 'device_1', bytes: Buffer.from('x'), mimeType: 'bad' });
  assert.equal(invalid.error.code, 'CMP-HOST-0001');
  const forbidden = commands.upload({ deviceId: '', bytes: pngBytes(), mimeType: 'image/png' });
  assert.equal(forbidden.error.kind, 'forbidden');
  assert.equal(forbidden.error.code, 'CMP-HOST-0003', 'service envelope must agree with its forbidden kind');
});

test('staged image uses the real asset store and survives command-surface restart', async (t) => {
  const userDataPath = makeTemp(t);
  const backend = makeBackend(userDataPath);
  const first = createAssetCommands({ backend, userDataPath });
  const uploaded = first.upload({ deviceId: 'device_1', bytes: pngBytes(), displayName: 'capture.png', mimeType: 'image/png' });
  assert.equal(uploaded.ok, true);
  assert.equal(Object.hasOwn(uploaded.attachment, 'asset_path'), false);
  const second = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  const resolved = await second.resolveAttachments([uploaded.attachment.id], { deviceId: 'device_1', sessionId: 'session_1' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.attachments[0].kind, 'image');
  assert.equal(fs.existsSync(resolved.attachments[0].assetPath), true);
  assert.equal(fs.readFileSync(resolved.attachments[0].assetPath).subarray(0, 8).equals(pngBytes().subarray(0, 8)), true);
});

test('text upload reuses attachment preparation limits and does not expose a path', async (t) => {
  const userDataPath = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  const uploaded = commands.upload({ deviceId: 'device_1', bytes: Buffer.from('x'.repeat(HOST_TEXT_PREVIEW_CHARS + 100)), displayName: 'notes.txt', mimeType: 'text/plain' });
  assert.equal(uploaded.ok, true);
  assert.equal(Object.hasOwn(uploaded.attachment, 'path'), false);
  const resolved = await commands.resolveAttachments([uploaded.attachment.id], { deviceId: 'device_1', sessionId: 'session_1' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.attachments[0].truncated, true);
  assert.equal(resolved.attachments[0].text.length, HOST_TEXT_PREVIEW_CHARS);
  assert.equal(Object.hasOwn(resolved.attachments[0], 'path'), false);
});

test('upload validates MIME, signatures, sensitive names, and staged byte bounds', (t) => {
  const userDataPath = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  assert.equal(commands.upload({ deviceId: 'device_1', bytes: Buffer.from('<html>'), displayName: 'x.html', mimeType: 'text/html' }).error.reason, 'mime_type_unsupported');
  assert.equal(commands.upload({ deviceId: 'device_1', bytes: Buffer.from('not png'), displayName: 'x.png', mimeType: 'image/png' }).error.reason, 'image_signature_invalid');
  assert.equal(commands.upload({ deviceId: 'device_1', bytes: Buffer.from('secret'), displayName: '..\\.env', mimeType: 'text/plain' }).error.reason, 'display_name_invalid');
  assert.equal(commands.upload({ deviceId: 'device_1', bytes: Buffer.alloc(MAX_STAGED_IMAGE_BYTES + 1), displayName: 'x.webp', mimeType: 'image/webp' }).error.reason, 'attachment_size_limit');
});

test('staged records are device-bound, selected-count bounded, and expired records fail closed', async (t) => {
  const userDataPath = makeTemp(t);
  const backend = makeBackend(userDataPath);
  const commands = createAssetCommands({ backend, userDataPath });
  const uploaded = commands.upload({ deviceId: 'device_1', bytes: Buffer.from('hello'), displayName: 'x.txt', mimeType: 'text/plain' });
  assert.equal((await commands.resolveAttachments([uploaded.attachment.id], { deviceId: 'device_2', sessionId: 'session_1' })).error.reason, 'attachment_not_owned');
  const metadataPath = path.join(userDataPath, 'host-attachments.json');
  const metadata = readJson(metadataPath);
  metadata.records[0].expires_at = Date.now() - 1;
  metadata.records[0].created_at = metadata.records[0].expires_at - STAGED_TTL_MS;
  writeJson(metadataPath, metadata);
  const restarted = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  assert.equal((await restarted.resolveAttachments([uploaded.attachment.id], { deviceId: 'device_1', sessionId: 'session_1' })).error.reason, 'attachment_not_owned');
  const ids = [];
  for (let index = 0; index < MAX_SELECTED_ATTACHMENTS; index += 1) {
    const item = restarted.upload({ deviceId: 'device_1', bytes: Buffer.from(`x${index}`), displayName: `x${index}.txt`, mimeType: 'text/plain' });
    ids.push(item.attachment.id);
  }
  assert.equal((await restarted.resolveAttachments([...ids, 'extra'], { deviceId: 'device_1', sessionId: 'session_1' })).error.reason, 'attachment_selection_limit');
  assert.equal(STAGED_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(MAX_SELECTED_SERIALIZED_BYTES, 8 * 1024 * 1024);
});

test('future or malformed staged metadata is fail-closed', (t) => {
  const userDataPath = makeTemp(t);
  const metadataPath = path.join(userDataPath, 'host-attachments.json');
  writeJson(metadataPath, { schema_version: 2, records: [] });
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  assert.equal(commands.upload({ deviceId: 'device_1', bytes: Buffer.from('x'), displayName: 'x.txt', mimeType: 'text/plain' }).error.reason, 'asset_metadata_unavailable');
});

test('canonical attachment reads require an exact session reference and never return a private path', async (t) => {
  const userDataPath = makeTemp(t);
  const messages = { session_1: [] };
  const backend = makeBackend(userDataPath, messages);
  const commands = createAssetCommands({ backend, userDataPath });
  const uploaded = commands.upload({ deviceId: 'device_1', bytes: pngBytes(), displayName: 'capture.png', mimeType: 'image/png' });
  const resolved = await commands.resolveAttachments([uploaded.attachment.id], { deviceId: 'device_1', sessionId: 'session_1' });
  messages.session_1.push({ id: 'message_1', role: 'user', attachments: resolved.attachments });
  const read = await commands.readAttachment('session_1', uploaded.attachment.id);
  assert.equal(read.ok, true);
  assert.equal(read.bytes[0], 0x89);
  assert.equal(Object.hasOwn(read.attachment, 'assetPath'), false);
  assert.equal((await commands.readAttachment('session_2', uploaded.attachment.id)).error.reason, 'attachment_reference_not_found');
});

test('asset routes recheck authorization after reading upload bytes and project canonical turn events', async (t) => {
  const userDataPath = makeTemp(t);
  const messages = { session_1: [{
    id: 'message_1', role: 'assistant', content: 'done',
    turn_events: [{ kind: 'assistant_text_segment', payload: { text: 'done' } }],
    attachments: [],
  }] };
  const backend = makeBackend(userDataPath, messages);
  const commands = createAssetCommands({ backend, userDataPath });
  const routes = createAssetRoutes({ commands });
  const body = Buffer.from('hello');
  const deniedResponse = responseStub();
  let checks = 0;
  const deniedRequest = Readable.from([body]);
  deniedRequest.method = 'POST';
  deniedRequest.headers = { 'content-type': 'text/plain', 'content-length': String(body.length), 'x-file-name': encodeURIComponent('notes.txt') };
  await routes(getContext({ request: deniedRequest, response: deniedResponse, pathname: '/api/v1/attachments', authorized: () => ++checks < 2 }));
  assert.equal(deniedResponse.statusCode, 403);
  const messageResponse = responseStub();
  const messageRequest = { method: 'GET', headers: {} };
  await routes(getContext({ request: messageRequest, response: messageResponse, pathname: '/api/v1/sessions/session_1/messages/message_1' }));
  assert.equal(messageResponse.statusCode, 200);
  const payload = JSON.parse(messageResponse.body);
  assert.deepEqual(payload.message.turn_events, messages.session_1[0].turn_events);
  assert.equal(JSON.stringify(payload).includes('assetPath'), false);
});

test('asset routes reject traversal names and oversized declared bodies', async (t) => {
  const userDataPath = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  const routes = createAssetRoutes({ commands });
  const traversalResponse = responseStub();
  const traversal = Readable.from([Buffer.from('x')]);
  traversal.method = 'POST';
  traversal.headers = { 'content-type': 'text/plain', 'content-length': '1', 'x-file-name': encodeURIComponent('../secret.txt') };
  await routes(getContext({ request: traversal, response: traversalResponse, pathname: '/api/v1/attachments' }));
  assert.equal(traversalResponse.statusCode, 400);
  const tooLargeResponse = responseStub();
  const tooLarge = Readable.from([]);
  tooLarge.method = 'POST';
  tooLarge.headers = { 'content-type': 'text/plain', 'content-length': String(MAX_STAGED_IMAGE_BYTES + 1) };
  await routes(getContext({ request: tooLarge, response: tooLargeResponse, pathname: '/api/v1/attachments' }));
  assert.equal(tooLargeResponse.statusCode, 429);
});

test('text bytes and later-turn context survive canonical normalization, restart, and staging expiry', async (t) => {
  const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
  const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
  const userDataPath = makeTemp(t);
  const storePath = path.join(userDataPath, 'sessions.json');
  let sessionStore = new ElectronSessionStore(storePath, { writeDebounceMs: 0 });
  const backend = makeBackend(userDataPath);
  backend.sessionStore = sessionStore;
  backend.getSessionMessages = async (id) => ({ data: backend.sessionStore.getSessionMessages(id) });
  const session = sessionStore.createSession({ title: 'Durable attachment' });
  const commands = createAssetCommands({ backend, userDataPath });
  const bytes = Buffer.from('A durable document with Unicode: café.');
  const uploaded = commands.upload({ deviceId: 'device_1', bytes, displayName: 'notes.txt', mimeType: 'text/plain' });
  const resolved = await commands.resolveAttachments([uploaded.attachment.id], { deviceId: 'device_1', sessionId: session.id });
  sessionStore.appendMessage(session.id, { id: 'message_document', role: 'user', content: 'Read this', attachments: resolved.attachments });
  await sessionStore.flushAsync(); sessionStore.dispose();
  sessionStore = new ElectronSessionStore(storePath, { writeDebounceMs: 0 });
  backend.sessionStore = sessionStore;
  t.after(() => sessionStore.dispose());
  const metadataPath = path.join(userDataPath, 'host-attachments.json');
  const metadata = readJson(metadataPath);
  metadata.records[0].expires_at = Date.now() - 1;
  metadata.records[0].created_at = metadata.records[0].expires_at - STAGED_TTL_MS;
  writeJson(metadataPath, metadata);
  const restarted = createAssetCommands({ backend, userDataPath });
  restarted.pruneExpired();
  assert.deepEqual((await restarted.readAttachment(session.id, uploaded.attachment.id)).bytes, bytes);
  const history = sessionStore.getSessionMessages(session.id);
  assert.equal(history[0].attachments[0].text, undefined, 'Canonical schema remains owned by its normalizer');
  const hydrated = createAttachmentContentStore(userDataPath).hydrateHistory(history);
  assert.ok(hydrated[0].content.includes(bytes.toString()));
  assert.equal(history[0].content, 'Read this', 'Prompt hydration does not mutate canonical history');
});

test('all asset result routes fence revocation after await', async () => {
  for (const mode of ['upload', 'readAttachment', 'readMessage']) {
    let active = true;
    const commands = { upload() {}, readAttachment() {}, readMessage() {} };
    commands[mode] = async () => { active = false; return { ok: true, bytes: Buffer.from('private'),
      attachment: { display_name: 'private', mime_type: 'text/plain' }, message: { content: 'private' } }; };
    const response = responseStub();
    const request = { method: mode === 'upload' ? 'POST' : 'GET', body: Buffer.from('x'), headers: { 'content-type': 'text/plain' } };
    const pathname = mode === 'upload' ? '/api/v1/attachments'
      : `/api/v1/sessions/session_1/${mode === 'readMessage' ? 'messages' : 'attachments'}/value_1`;
    await createAssetRoutes({ commands })(getContext({ request, response, pathname, authorized: () => active }));
    assert.equal(response.statusCode, 403);
    assert.equal(String(response.body).includes('private'), false);
  }
});

test('download filenames are valid Node headers for Unicode and punctuation', () => {
  const { validateHeaderValue } = require('node:http');
  const { downloadDisposition } = require('../../server/download-headers');
  for (const name of ['😀 café.txt', "owner's (notes).txt", 'a\\b.txt', '\ud800.txt']) {
    const value = downloadDisposition(name);
    assert.doesNotThrow(() => validateHeaderValue('Content-Disposition', value));
    assert.ok(value.includes('filename*=UTF-8'));
  }
});

test('five images and oversized aggregate text are rejected before turn admission', async (t) => {
  const userDataPath = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  const upload = (bytes, mimeType, displayName) => commands.upload({ deviceId: 'device_1', bytes, mimeType, displayName }).attachment.id;
  const images = Array.from({ length: 5 }, () => upload(pngBytes(), 'image/png', 'x.png'));
  const context = { deviceId: 'device_1', sessionId: 'session_1' };
  assert.equal((await commands.resolveAttachments(images, context)).error.reason, 'image_selection_limit');
  assert.equal((await commands.resolveAttachments(images.slice(0, 4), context)).ok, true);
  const texts = Array.from({ length: 4 }, () => upload(Buffer.from('x'.repeat(HOST_TEXT_PREVIEW_CHARS)), 'text/plain', 'x.txt'));
  assert.equal((await commands.resolveAttachments(texts, context)).error.reason, 'text_selection_limit');
});

test('expiry deletes abandoned image bytes and corrupt metadata remains untouched', (t) => {
  const userDataPath = makeTemp(t);
  const backend = makeBackend(userDataPath);
  const commands = createAssetCommands({ backend, userDataPath });
  commands.upload({ deviceId: 'device_1', bytes: pngBytes(), mimeType: 'image/png', displayName: 'x.png' });
  const file = path.join(userDataPath, 'host-attachments.json');
  const metadata = readJson(file);
  const assetPath = metadata.records[0].attachment.assetPath;
  metadata.records[0].expires_at = Date.now() - 1;
  metadata.records[0].created_at = metadata.records[0].expires_at - STAGED_TTL_MS;
  writeJson(file, metadata);
  createAssetCommands({ backend, userDataPath }).pruneExpired();
  assert.equal(fs.existsSync(assetPath), false);
  fs.writeFileSync(file, '{broken');
  const invalid = createAssetCommands({ backend, userDataPath });
  assert.throws(() => invalid.pruneExpired());
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('missing legacy text is explicit and original bytes remain the sole text source', (t) => {
  const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
  const root = makeTemp(t);
  const store = createAttachmentContentStore(root);
  const reference = { id: 'attachment_legacy', kind: 'text', displayName: 'legacy.txt', sizeBytes: 3 };
  const history = [{ role: 'user', content: 'Read it', attachments: [reference] }];
  assert.match(store.hydrateHistory(history)[0].content, /content unavailable/);
  store.save({ id: reference.id, text: 'forged' }, Buffer.from('real'));
  assert.equal(store.read(reference.id).text, 'real');
  assert.throws(() => store.read(reference.id, reference.sizeBytes), /invalid_text_asset/);
});

test('text attachment sweep refuses a linked managed directory', (t) => {
  const root = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(root), userDataPath: root });
  const directory = path.join(root, 'attachments', 'host-text');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(root, 'elsewhere');
  fs.mkdirSync(target);
  const victim = path.join(target, 'victim.json');
  fs.writeFileSync(victim, '{}');
  const old = new Date(Date.now() - STAGED_TTL_MS - 60000);
  fs.utimesSync(victim, old, old);
  fs.rmdirSync(directory);
  fs.symlinkSync(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
  commands.pruneExpired();
  assert.equal(fs.existsSync(victim), true);
});

test('text attachment sweep refuses a linked attachments ancestor', (t) => {
  const root = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(root), userDataPath: root });
  const target = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(target, 'host-text'), { recursive: true });
  const victim = path.join(target, 'host-text', 'victim.json');
  fs.writeFileSync(victim, '{}');
  const old = new Date(Date.now() - STAGED_TTL_MS - 60000);
  fs.utimesSync(victim, old, old);
  fs.symlinkSync(target, path.join(root, 'attachments'), process.platform === 'win32' ? 'junction' : 'dir');
  commands.pruneExpired();
  assert.equal(fs.existsSync(victim), true);
});

test('text attachment removal refuses a linked attachments ancestor', (t) => {
  const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
  const root = makeTemp(t);
  const store = createAttachmentContentStore(root);
  store.save({ id: 'victim' }, Buffer.from('keep'));
  const target = path.join(root, 'elsewhere');
  fs.renameSync(path.join(root, 'attachments'), target);
  fs.symlinkSync(target, path.join(root, 'attachments'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => store.remove('victim'), /^Error: attachment_directory_unavailable$/);
  assert.equal(fs.existsSync(path.join(target, 'host-text', 'victim.json')), true);
});

test('text attachment removal refuses a linked managed directory', (t) => {
  const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
  const root = makeTemp(t);
  const store = createAttachmentContentStore(root);
  store.save({ id: 'victim' }, Buffer.from('keep'));
  const directory = path.join(root, 'attachments', 'host-text');
  const target = path.join(root, 'elsewhere');
  fs.renameSync(directory, target);
  fs.symlinkSync(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => store.remove('victim'), /^Error: attachment_directory_unavailable$/);
  assert.equal(fs.existsSync(path.join(target, 'victim.json')), true);
});

test('canonical inline text reads prefer managed bytes and bound the legacy fallback', async (t) => {
  const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
  const root = makeTemp(t);
  const reference = { id: 'attachment_inline', kind: 'text', displayName: 'legacy.txt',
    mimeType: 'text/plain', sizeBytes: 4, text: 'fake' };
  const messages = { session_1: [{ id: 'message_1', role: 'user', attachments: [reference] }] };
  const commands = createAssetCommands({ backend: makeBackend(root, messages), userDataPath: root });
  createAttachmentContentStore(root).save(reference, Buffer.from('real'));
  assert.equal((await commands.readAttachment('session_1', reference.id)).bytes.toString('utf8'), 'real');

  createAttachmentContentStore(root).remove(reference.id);
  assert.equal((await commands.readAttachment('session_1', reference.id)).bytes.toString('utf8'), 'fake');
  reference.text = 'x'.repeat(HOST_TEXT_MAX_BYTES + 1);
  assert.equal((await commands.readAttachment('session_1', reference.id)).error.reason, 'attachment_size_limit');
});

test('upload commit ambiguity retains content; expiry commit failure never deletes content first', (t) => {
  const root = makeTemp(t);
  const backend = makeBackend(root);
  let commands = createAssetCommands({ backend, userDataPath: root });
  commands.pruneExpired();
  const metadataPath = path.join(root, 'host-attachments.json');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { rename(from, to); if (to === metadataPath) throw new Error('simulated post-rename fsync failure'); };
  let result;
  try { result = commands.upload({ deviceId: 'device_1', bytes: pngBytes(), mimeType: 'image/png', displayName: 'x.png' }); }
  finally { fs.renameSync = rename; }
  assert.equal(result.ok, false);
  const metadata = readJson(metadataPath);
  const assetPath = metadata.records[0].attachment.assetPath;
  assert.equal(fs.existsSync(assetPath), true);
  metadata.records[0].expires_at = Date.now() - 1;
  metadata.records[0].created_at = metadata.records[0].expires_at - STAGED_TTL_MS;
  writeJson(metadataPath, metadata);
  commands = createAssetCommands({ backend, userDataPath: root });
  fs.renameSync = () => { throw new Error('simulated metadata commit failure'); };
  try { assert.throws(() => commands.pruneExpired()); }
  finally { fs.renameSync = rename; }
  assert.equal(fs.existsSync(assetPath), true);
  fs.unlinkSync(assetPath);
  const restarted = createAssetCommands({ backend, userDataPath: root });
  assert.doesNotThrow(() => restarted.pruneExpired(), 'Missing expired content can be discarded safely');
});

test('orphan cleanup refuses an incomplete canonical session reference scan', (t) => {
  const root = makeTemp(t);
  const backend = makeBackend(root);
  backend.sessionStore = { listSessions: () => [{ id: 'sess_unreadable', message_count: 1 }],
    peekSession: () => ({ messages: [] }) };
  const commands = createAssetCommands({ backend, userDataPath: root });
  assert.throws(() => commands.pruneExpired(), /empty stub/);
  assert.equal(fs.existsSync(path.join(root, 'host-attachments.json')), false);
});


test('expired staged images remain owned by durable paused work across reconstruction', async t => {
  const { RuntimeStore } = require('../../services/session-runtime/store');
  const root = makeTemp(t); const backend = makeBackend(root);
  let commands = createAssetCommands({ backend, userDataPath: root });
  const selected = commands.upload({ deviceId: 'device_1', bytes: pngBytes(), displayName: 'kept.png', mimeType: 'image/png' });
  const orphan = commands.upload({ deviceId: 'device_1', bytes: pngBytes(), displayName: 'orphan.png', mimeType: 'image/png' });
  const resolved = await commands.resolveAttachments([selected.attachment.id], { deviceId: 'device_1', sessionId: 'session_1' });
  const orphanResolved = await commands.resolveAttachments([orphan.attachment.id], { deviceId: 'device_1', sessionId: 'session_1' });
  const storePath = path.join(root, 'session-runtime');
  backend.sessionRuntime = { store: new RuntimeStore(storePath) };
  const work = backend.sessionRuntime.store.submit({ idempotencyKey: 'durable_image', projectId: 'project_1',
    sessionId: 'session_1', purpose: 'chat', workId: 'work_image', turnId: 'turn_image',
    input: { schema_version: 1, kind: 'immediate_chat', request: { attachments: resolved.attachments } },
    authority: { project_id: 'project_1', root_path: root, root_id: 'root_1', root_revision: 1, device_id: '1', inode: '2' } }).record;
  const metadataPath = path.join(root, 'host-attachments.json');
  const metadata = readJson(metadataPath);
  for (const record of metadata.records) {
    record.expires_at = Date.now() - 1; record.created_at = record.expires_at - STAGED_TTL_MS;
  }
  writeJson(metadataPath, metadata);
  backend.sessionRuntime.store = new RuntimeStore(storePath);
  assert.equal(backend.sessionRuntime.store.get(work.work_id).status, 'paused');
  commands = createAssetCommands({ backend, userDataPath: root }); commands.pruneExpired();
  assert.equal(fs.existsSync(resolved.attachments[0].assetPath), true);
  assert.equal(fs.existsSync(orphanResolved.attachments[0].assetPath), false);
  backend.sessionRuntime.store.readOnly = true;
  assert.throws(() => createAssetCommands({ backend, userDataPath: root }).pruneExpired(), /runtime_references_unavailable/);
  backend.sessionRuntime.store.readOnly = false;
  const paused = backend.sessionRuntime.store.get(work.work_id);
  backend.sessionRuntime.store.transition(work.work_id, { expectedRevision: paused.revision, to: 'cancelled', reason: 'owner_cancel' });
  const old = new Date(Date.now() - STAGED_TTL_MS - 60000);
  fs.utimesSync(resolved.attachments[0].assetPath, old, old);
  createAssetCommands({ backend, userDataPath: root }).pruneExpired();
  assert.equal(fs.existsSync(resolved.attachments[0].assetPath), false, 'terminal unreferenced media returns to normal expiry');
});

// Row 249 D6: Team redo resolves canonical stored image and text attachments even after staged TTL expires.
test('resolveStoredAttachments hydrates canonical image and text entries after staged expiry and fails closed on gaps', async (t) => {
  const { normalizeAttachmentMetadataList } = require('../../services/attachment-metadata');
  const root = makeTemp(t);
  const messages = { session_1: [] };
  const backend = makeBackend(root, messages);
  let commands = createAssetCommands({ backend, userDataPath: root });
  const imgUp = commands.upload({ deviceId: 'device_a', bytes: pngBytes(), displayName: 'shot.png', mimeType: 'image/png' });
  const txtUp = commands.upload({ deviceId: 'device_a', bytes: Buffer.from('hello redo', 'utf8'), displayName: 'notes.txt', mimeType: 'text/plain' });
  const initial = await commands.resolveAttachments([imgUp.attachment.id, txtUp.attachment.id], { deviceId: 'device_a', sessionId: 'session_1' });
  assert.equal(initial.ok, true);
  const stored = normalizeAttachmentMetadataList(initial.attachments);
  messages.session_1.push({ id: 'm1', role: 'user', content: 'see files', attachments: stored });
  // Expire staged metadata and prune; referenced canonical files survive.
  const metadataPath = path.join(root, 'host-attachments.json');
  const metadata = readJson(metadataPath);
  for (const record of metadata.records) {
    record.expires_at = Date.now() - 1; record.created_at = record.expires_at - STAGED_TTL_MS;
  }
  writeJson(metadataPath, metadata);
  commands = createAssetCommands({ backend, userDataPath: root });
  commands.pruneExpired();
  const hydrated = await commands.resolveStoredAttachments(stored, { sessionId: 'session_1', messageId: 'm1' });
  assert.equal(hydrated.ok, true, JSON.stringify(hydrated));
  assert.equal(hydrated.attachments.length, 2);
  assert.equal(hydrated.attachments[0].kind, 'image');
  assert.equal(hydrated.attachments[0].id, imgUp.attachment.id);
  assert.equal(fs.existsSync(hydrated.attachments[0].assetPath), true);
  assert.equal(hydrated.attachments[1].kind, 'text');
  assert.equal(hydrated.attachments[1].id, txtUp.attachment.id);
  assert.equal(hydrated.attachments[1].text, 'hello redo');
  // Cross-session or wrong-message reference fails closed (canonical reference required).
  assert.equal((await commands.resolveStoredAttachments(stored, { sessionId: 'session_other' })).error.reason, 'attachment_reference_not_found');
  assert.equal((await commands.resolveStoredAttachments(stored, { sessionId: 'session_1', messageId: 'm_other' })).error.reason, 'attachment_reference_not_found');
  // Unsupported kind, invalid sizeBytes, or missing content fails closed.
  messages.session_1.push({ id: 'm_bad', role: 'user', content: 'bad', attachments: [
    { id: 'aud_1', kind: 'audio', displayName: 'clip.wav', mimeType: 'audio/wav', sizeBytes: 12, assetPath: stored[0].assetPath },
    { id: txtUp.attachment.id, kind: 'text', displayName: 'notes.txt', sizeBytes: 0 },
  ] });
  assert.equal((await commands.resolveStoredAttachments([messages.session_1[1].attachments[0]], { sessionId: 'session_1', messageId: 'm_bad' })).ok, false);
  assert.equal((await commands.resolveStoredAttachments([messages.session_1[1].attachments[1]], { sessionId: 'session_1', messageId: 'm_bad' })).error.reason, 'attachment_file_invalid');
  fs.unlinkSync(stored[0].assetPath);
  assert.equal((await commands.resolveStoredAttachments(stored, { sessionId: 'session_1', messageId: 'm1' })).ok, false, 'missing image fails closed');
  fs.unlinkSync(path.join(root, 'attachments', 'host-text', `${txtUp.attachment.id}.json`));
  assert.equal((await commands.resolveStoredAttachments([stored[1]], { sessionId: 'session_1', messageId: 'm1' })).ok, false, 'missing text fails closed');
});

test('a team member cannot fill the staged pool: each member has a share and others are unaffected', (t) => {
  const userDataPath = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  const upload = (deviceId, memberId, index) => commands.upload({ deviceId, memberId, bytes: Buffer.from(`x${index}`),
    displayName: `x${index}.txt`, mimeType: 'text/plain' });
  for (let index = 0; index < MEMBER_MAX_RECORDS; index += 1) assert.equal(upload('device_a', 'member_a', index).ok, true);
  const over = upload('device_a2', 'member_a', 99);
  assert.equal(over.ok, false);
  assert.equal(over.error.reason, 'staged_attachment_member_quota', 'a second device of the same member shares the member quota');
  assert.equal(upload('device_b', 'member_b', 1).ok, true, 'another member keeps their own share');
});

test('JB-276: a full team of shares fits the pool, and a revoked member stops counting', (t) => {
  assert.equal(MEMBER_MAX_RECORDS * TEAM_MAX_MEMBERS, 128);
  assert.equal(MEMBER_MAX_BYTES * TEAM_MAX_MEMBERS, 64 * 1024 * 1024);
  assert.ok(MEMBER_MAX_BYTES >= MAX_STAGED_IMAGE_BYTES, 'a member can still stage the largest image');
  const userDataPath = makeTemp(t);
  const active = new Set(Array.from({ length: TEAM_MAX_MEMBERS }, (_, index) => `member_${index}`));
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath, isActiveMember: (id) => active.has(id) });
  const upload = (memberId, index) => commands.upload({ deviceId: `device_${memberId}`, memberId, bytes: Buffer.from(`z${index}`),
    displayName: `z${index}.txt`, mimeType: 'text/plain' });
  // Seven members fill their shares; the eighth still has all of its own.
  for (let member = 0; member < TEAM_MAX_MEMBERS - 1; member += 1) {
    for (let index = 0; index < MEMBER_MAX_RECORDS; index += 1) assert.equal(upload(`member_${member}`, index).ok, true);
  }
  for (let index = 0; index < MEMBER_MAX_RECORDS; index += 1) assert.equal(upload(`member_${TEAM_MAX_MEMBERS - 1}`, index).ok, true);
  assert.equal(upload('member_9', 0).error.reason, 'staged_attachment_capacity', 'the pool is full now');
  // Revoking a member frees their room for everyone at once.
  active.delete('member_0');
  active.add('member_9');
  assert.equal(upload('member_9', 1).ok, true);
  // JB-285: the upload rewrote the stored list without the revoked member's records, so a newcomer filling the
  // freed room keeps the list on disk within its bounds and a host restart still loads it.
  for (let index = 2; index <= MEMBER_MAX_RECORDS; index += 1) assert.equal(upload('member_9', index).ok, true);
  const stored = JSON.parse(fs.readFileSync(path.join(userDataPath, 'host-attachments.json'), 'utf8'));
  assert.equal(stored.records.length, 128);
  assert.equal(stored.records.some((record) => record.member_id === 'member_0'), false);
  const restarted = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath, isActiveMember: (id) => active.has(id) });
  assert.equal(restarted.upload({ deviceId: 'device_member_1', memberId: 'member_1', bytes: Buffer.from('after'),
    displayName: 'after.txt', mimeType: 'text/plain' }).error.reason, 'staged_attachment_capacity');
});

test('the single-owner upload path carries no member and keeps the global cap only', (t) => {
  const userDataPath = makeTemp(t);
  const commands = createAssetCommands({ backend: makeBackend(userDataPath), userDataPath });
  for (let index = 0; index < MEMBER_MAX_RECORDS + 1; index += 1) {
    assert.equal(commands.upload({ deviceId: 'device_1', bytes: Buffer.from(`y${index}`), displayName: `y${index}.txt`, mimeType: 'text/plain' }).ok, true);
  }
});

test('asset routes pass the acting team member to the upload command and never the single-owner member', async () => {
  const seen = [];
  const routes = createAssetRoutes({ commands: { upload: async (params) => { seen.push(params.memberId); return { ok: true, attachment: { id: 'a' } }; },
    readAttachment: async () => ({ ok: false }), readMessage: async () => ({ ok: false }) }, guardRequired: true });
  for (const actor of [{ member_id: 'member_a', device_id: 'device_1', role: 'member', state: 'active' },
    { member_id: 'member_single_owner', device_id: 'device_1', role: 'owner', state: 'active' }]) {
    const response = responseStub();
    const request = Object.assign(Readable.from([Buffer.from('hello')]), { method: 'POST', headers: { 'content-type': 'text/plain' } });
    await routes({ ...getContext({ request, response, pathname: '/api/v1/attachments' }), actor, guard: () => ({ ok: true }) });
    assert.equal(response.statusCode, 201);
  }
  assert.deepEqual(seen, ['member_a', undefined]);
});
