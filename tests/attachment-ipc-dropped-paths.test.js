const test = require('node:test');
const assert = require('node:assert/strict');

const { createAttachmentIpcHandlers } = require('../services/main/attachment-ipc-handlers');

function createHandlers({ workspaceRoot = 'C:/workspace', projectAuthority = null } = {}) {
  const preparedCalls = [];
  const handlers = createAttachmentIpcHandlers({
    backendService: projectAuthority ? { projectAuthority } : {},
    shellConfigService: { getState: () => ({ toolsWorkspaceRoot: workspaceRoot }) },
    dialog: {},
    getMainWindow: () => null,
    prepareAttachmentEntries: (paths, options) => {
      preparedCalls.push({ paths, options });
      return { accepted: paths.map((p) => ({ kind: 'text', path: p, displayName: p })), rejected: [] };
    },
    attachmentAssetStore: null,
    processRef: { cwd: () => 'C:/cwd' },
    isChildPath: (root, candidate) => Boolean(root) && String(candidate || '').startsWith(`${root}/`),
    log: () => null,
  });
  return { handlers, preparedCalls };
}

test('prepareDroppedPaths treats user-dropped files like a picker selection', async () => {
  const { handlers, preparedCalls } = createHandlers();
  const result = await handlers['attachments.prepareDroppedPaths']({}, ['D:/outside/notes.txt', '', 42, null], { session_id: 's1' });

  assert.deepEqual(preparedCalls.map((call) => call.paths), [['D:/outside/notes.txt']]);
  // The picker's rules: no textRoot containment, the process cwd.
  assert.equal(preparedCalls[0].options.textRoot, undefined);
  assert.equal(preparedCalls[0].options.cwd, 'C:/cwd');
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected.length, 0);
});

test('the page-facing prepare keeps rejecting the same out-of-root text', async () => {
  const { handlers, preparedCalls } = createHandlers();
  const result = await handlers['attachments.prepare']({}, ['D:/outside/notes.txt']);

  assert.deepEqual(preparedCalls.map((call) => call.paths), [[]]);
  assert.equal(result.accepted.length, 0);
  assert.match(result.rejected[0].reason, /outside the tools workspace root/i);
});

test('prepareDroppedPaths tolerates a missing path list', async () => {
  const { handlers, preparedCalls } = createHandlers();
  const result = await handlers['attachments.prepareDroppedPaths']({}, undefined);
  assert.deepEqual(preparedCalls.map((call) => call.paths), [[]]);
  assert.deepEqual(result.accepted, []);
});

// Row 143 S2: audio intake behind the media_attachments flag.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AttachmentAssetStore } = require('../services/attachment-asset-store');
const { prepareAttachmentEntries } = require('../services/attachment-service');
const { SessionAttachmentAuthority } = require('../services/projects/session-attachment-authority');

function wavBuffer() {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  return header;
}

function mediaFixture(t, { enabled = true, owner = null } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-media-ipc-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const attachmentAssetStore = new AttachmentAssetStore({ rootDir, nativeImage: null });
  const decoded = [];
  const worker = { decodeAudio: async (file) => { decoded.push(file); return { wav: wavBuffer(), durationMs: 1500 }; } };
  const handlers = createAttachmentIpcHandlers({
    backendService: owner
      ? { projectAuthority: {}, sessionAttachmentAuthority: Object.assign(Object.create(SessionAttachmentAuthority.prototype), owner) }
      : {},
    shellConfigService: { getState: () => ({ toolsWorkspaceRoot: '' }) },
    dialog: {},
    getMainWindow: () => null,
    prepareAttachmentEntries,
    attachmentAssetStore,
    processRef: { cwd: () => rootDir },
    isChildPath: () => false,
    log: () => null,
    isMediaAttachmentsEnabled: () => enabled,
    getMediaWorker: () => worker,
  });
  const file = (name, body = 'hello') => {
    const filePath = path.join(rootDir, name);
    fs.writeFileSync(filePath, body);
    return filePath;
  };
  return { handlers, attachmentAssetStore, decoded, file, rootDir };
}

test('flag on: dropped text, audio and an image come back in the input order', async (t) => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');
  const { handlers, decoded, file } = mediaFixture(t);
  const text = file('a.txt');
  const clip = file('b.mp3');
  const image = file('c.png', png);
  const result = await handlers['attachments.prepareDroppedPaths']({}, [text, clip, image]);
  assert.deepEqual(result.accepted.map((entry) => entry.kind), ['text', 'audio', 'image']);
  assert.deepEqual(result.accepted.map((entry) => entry.displayName), ['a.txt', 'b.mp3', 'c.png']);
  assert.deepEqual(decoded, [clip]);
});

test('flag on: eight accepted at most across both kinds, and the over-cap clip asset is deleted', async (t) => {
  const { handlers, attachmentAssetStore, file } = mediaFixture(t);
  const texts = Array.from({ length: 7 }, (_, index) => file(`t${index}.txt`));
  const clips = [file('one.mp3'), file('two.mp3')];
  const result = await handlers['attachments.prepareDroppedPaths']({}, [...texts, ...clips]);
  assert.equal(result.accepted.length, 8);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].reason, /Attachment limit reached/);
  assert.equal(result.rejected[0].displayName, 'two.mp3');
  assert.deepEqual(attachmentAssetStore.listManagedAssetPaths({ minAgeMs: 0 }), [result.accepted[7].assetPath]);
});

test('flag off: an mp3 is rejected by the sync path and the worker is never called', async (t) => {
  const { handlers, decoded, file } = mediaFixture(t, { enabled: false });
  const result = await handlers['attachments.prepareDroppedPaths']({}, [file('voice.mp3')]);
  assert.equal(result.accepted.length, 0);
  assert.match(result.rejected[0].reason, /Audio attachments are not supported/);
  assert.equal(decoded.length, 0);
});

test('flag on: the page-facing prepare lets an audio file bypass the root check', async (t) => {
  const { handlers, file } = mediaFixture(t);
  const clip = file('outside.flac');
  const note = file('outside.txt');
  const result = await handlers['attachments.prepare']({}, [clip, note]);
  assert.deepEqual(result.accepted.map((entry) => entry.kind), ['audio']);
  assert.match(result.rejected[0].reason, /tools workspace root/);
});

test('flag off: the page-facing prepare keeps an audio file out of the bypass', async (t) => {
  const { handlers, decoded, file } = mediaFixture(t, { enabled: false });
  const result = await handlers['attachments.prepare']({}, [file('outside.flac')]);
  assert.equal(result.accepted.length, 0);
  assert.match(result.rejected[0].reason, /tools workspace root/);
  assert.equal(decoded.length, 0);
});

test('the picker offers the audio extensions only with the flag on', async (t) => {
  for (const enabled of [true, false]) {
    let filters = null;
    const withDialog = createAttachmentIpcHandlers({
      backendService: {}, shellConfigService: {}, getMainWindow: () => null, prepareAttachmentEntries,
      dialog: { showOpenDialog: async (_window, options) => { filters = options.filters; return { canceled: true }; } },
      attachmentAssetStore: null, processRef: { cwd: () => '.' }, isChildPath: () => false, log: () => null,
      isMediaAttachmentsEnabled: () => enabled, getMediaWorker: () => ({}),
    });
    await withDialog['attachments.pick']({}, {});
    assert.equal(filters[0].extensions.includes('mp3'), enabled);
    assert.equal(filters[0].extensions.includes('flac'), enabled);
  }
});

test('imports register audio receipts and a failed registration deletes the audio assets', async (t) => {
  const registered = [];
  const owner = {
    captureImportScope: (sessionId) => ({ sessionId }),
    registerImportedAssets: (token, entries) => { registered.push({ token, kinds: entries.map((entry) => entry.kind) }); return entries.length; },
    registerImportedImages: () => { throw new Error('the images-only wrapper must not be used'); },
  };
  const ok = mediaFixture(t, { owner });
  const result = await ok.handlers['attachments.prepareDroppedPaths']({}, [ok.file('x.mp3')], { session_id: 's1' });
  assert.deepEqual(registered, [{ token: { sessionId: 's1' }, kinds: ['audio'] }]);
  assert.equal(result.accepted.length, 1);

  const failing = mediaFixture(t, { owner: { ...owner, registerImportedAssets: () => { throw new Error('refused'); } } });
  await assert.rejects(() => failing.handlers['attachments.prepareDroppedPaths']({}, [failing.file('y.mp3')], { session_id: 's1' }), /refused/);
  assert.deepEqual(failing.attachmentAssetStore.listManagedAssetPaths({ minAgeMs: 0 }), []);
});
