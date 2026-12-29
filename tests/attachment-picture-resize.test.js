'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { smallerPicture, withExif } = require('../services/attachment-picture-resize');
const { AttachmentAssetStore } = require('../services/attachment-asset-store');
const { createAttachmentIpcHandlers } = require('../services/main/attachment-ipc-handlers');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function fakeImage(width, height, resizes) {
  return { isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => PNG, toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    resize: (options) => { resizes.push(options); return fakeImage(1, 1, resizes); } };
}

test('the longest side is what shrinks; a small picture is not enlarged; an unreadable one is refused', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-smaller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(file, PNG);
  const resizes = [];
  const run = (width, height, edge) => smallerPicture(file, edge, { readImage: () => fakeImage(width, height, resizes) });
  assert.equal((await run(3000, 2000, 1024)).mimeType, 'image/png');
  await run(2000, 3000, 1024);
  await run(300, 200, 1024);
  await run(3000, 2000, 1);
  assert.deepEqual(resizes, [{ width: 1024, quality: 'best' }, { height: 1024, quality: 'best' }, { width: 256, quality: 'best' }]);
  fs.writeFileSync(file, 'not a picture');
  await assert.rejects(run(10, 10, 512), /cannot be opened/);
});

test('a phone photo keeps the block that says which way up it is', () => {
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x0a]), Buffer.from('Exif\0\0AB', 'latin1')]);
  const jfif = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x01, 0x02]);
  const original = Buffer.concat([Buffer.from([0xff, 0xd8]), jfif, exif, Buffer.from([0xff, 0xda, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0])]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  assert.deepEqual(withExif(jpeg, original), Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]));
  assert.equal(withExif(jpeg, PNG), jpeg);
  assert.equal(withExif(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff])), jpeg, 'a cut-off block is left alone');
});

test('only a picture of the app\'s own store can be made smaller', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-smaller-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, 'outside.png');
  fs.writeFileSync(outside, PNG);
  const handlers = createAttachmentIpcHandlers({ attachmentAssetStore: new AttachmentAssetStore({ rootDir: path.join(dir, 'store') }), log: () => {} });
  await assert.rejects(async () => handlers['attachments.makePictureSmaller'](null, { id: 'image_1', assetPath: outside, maxEdge: 512 }), /unavailable/);
  await assert.rejects(async () => handlers['attachments.readPicture'](null, { id: 'image_1', assetPath: outside }), /unavailable/);
});

test('JB-397: with project access on but nobody to ask whose picture it is, none is made smaller', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-smaller-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AttachmentAssetStore({ rootDir: dir });
  const saved = store.saveImageBuffer(PNG, { displayName: 'Picture 1.png' });
  const handlers = createAttachmentIpcHandlers({ attachmentAssetStore: store, backendService: { projectAuthority: {} }, log: () => {} });
  await assert.rejects(async () => handlers['attachments.makePictureSmaller'](null, { id: saved.id, assetPath: saved.assetPath, maxEdge: 512 }), /unavailable/);
  await assert.rejects(async () => handlers['attachments.readPicture'](null, { id: saved.id, assetPath: saved.assetPath }), /unavailable/);
});

test('a picture another chat attached is not made smaller for this one', (t) => {
  const { SessionAttachmentAuthority } = require('../services/projects/session-attachment-authority');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-smaller-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AttachmentAssetStore({ rootDir: dir });
  const saved = store.saveImageBuffer(PNG, { displayName: 'Picture 1.png' });
  const sessions = new Map(['a', 'b'].map((id) => [id, { id, project_id: 'p', created_at: '2026-12-23' }]));
  const authority = new SessionAttachmentAuthority({ sessionStore: { getSession: (id) => sessions.get(id) || null }, attachmentAssetStore: store });
  authority.registerImportedAssets(authority.captureImportScope('a'), [saved]);
  assert.equal(authority.importedInScope(authority.captureImportScope('a'), saved), true);
  assert.equal(authority.importedInScope(authority.captureImportScope('b'), saved), false);
  assert.equal(authority.importedInScope(authority.captureImportScope(''), saved), false);
});

test('Mark up reads a queued picture\'s bytes, and refuses one too large to decode', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-markup-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AttachmentAssetStore({ rootDir: dir });
  const saved = store.saveImageBuffer(PNG, { displayName: 'Picture 1.png' });
  const handlers = createAttachmentIpcHandlers({ attachmentAssetStore: store, log: () => {} });
  const read = () => handlers['attachments.readPicture'](null, { id: saved.id, assetPath: saved.assetPath });
  const { bytes, mimeType } = await read();
  assert.deepEqual([Buffer.compare(bytes, PNG), mimeType], [0, 'image/png']);
  const huge = Buffer.from(PNG); huge.writeUInt32BE(60000, 16); huge.writeUInt32BE(60000, 20);
  fs.writeFileSync(saved.assetPath, huge);
  await assert.rejects(read, /cannot be opened/);
});
