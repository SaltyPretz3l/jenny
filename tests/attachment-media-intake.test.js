'use strict';

// Row 143 S2: picked or dropped audio is decoded by the media worker into a managed WAV attachment.
// The worker is faked; the asset store is the real one on a temp dir.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AttachmentAssetStore } = require('../services/attachment-asset-store');
const {
  MAX_AUDIO_CLIPS,
  MAX_AUDIO_SOURCE_BYTES,
  MEDIA_AUDIO_EXTENSIONS,
  isMediaPath,
  prepareMediaEntries,
  prepareMixedEntries,
} = require('../services/attachment-media-intake');

function wavBytes() {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + 320, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(320, 40);
  return Buffer.concat([header, Buffer.alloc(320)]);
}

function fixture(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-media-intake-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const assetStore = new AttachmentAssetStore({ rootDir, nativeImage: null });
  const audioFile = (name) => {
    const file = path.join(rootDir, name);
    fs.writeFileSync(file, 'not really audio');
    return file;
  };
  return { rootDir, assetStore, audioFile };
}

function fakeWorker({ durationMs = 4200, fail = null, delayMs = 0 } = {}) {
  const calls = [];
  let running = 0;
  let overlapped = false;
  return {
    calls,
    get overlapped() { return overlapped; },
    worker: {
      async decodeAudio(filePath) {
        calls.push(filePath);
        running += 1;
        if (running > 1) overlapped = true;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        running -= 1;
        if (fail) throw Object.assign(new Error('worker failed'), { code: fail });
        return { wav: wavBytes(), durationMs };
      },
    },
  };
}

test('the media extension set is the audio extensions with their dots', () => {
  for (const extension of ['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.webm']) {
    assert.ok(MEDIA_AUDIO_EXTENSIONS.has(extension), extension);
  }
  assert.equal(isMediaPath('C:/x/Song.MP3'), true);
  assert.equal(isMediaPath('C:/x/notes.txt'), false);
  assert.equal(MAX_AUDIO_SOURCE_BYTES, 100 * 1024 * 1024);
});

test('an accepted clip becomes a managed audio attachment with the worker duration', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const fake = fakeWorker({ durationMs: 4200 });
  const result = await prepareMediaEntries([audioFile('talk.mp3')], { getMediaWorker: () => fake.worker, assetStore });
  assert.equal(result.rejected.length, 0);
  assert.equal(result.accepted.length, 1);
  const [entry] = result.accepted;
  assert.equal(entry.kind, 'audio');
  assert.equal(entry.sourceKind, 'file');
  assert.equal(entry.durationMs, 4200);
  assert.equal(entry.displayName, 'talk.mp3');
  assert.ok(assetStore.isManagedAssetPath(entry.assetPath));
  assert.ok(fs.existsSync(entry.assetPath));
});

test('a sensitive path is rejected without calling the worker', async (t) => {
  const { assetStore, rootDir } = fixture(t);
  const sensitiveDir = path.join(rootDir, '.ssh');
  fs.mkdirSync(sensitiveDir);
  const file = path.join(sensitiveDir, 'voice.mp3');
  fs.writeFileSync(file, 'x');
  const fake = fakeWorker();
  const result = await prepareMediaEntries([file], { getMediaWorker: () => fake.worker, assetStore });
  assert.equal(result.accepted.length, 0);
  assert.match(result.rejected[0].reason, /Sensitive credential/);
  assert.equal(fake.calls.length, 0);
});

test('a link whose target is a credential file is rejected without calling the worker', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const fake = fakeWorker();
  const fsImpl = {
    realpathSync: () => path.join(os.homedir(), '.ssh', 'id_ed25519'),
    statSync: () => ({ isFile: () => true, size: 10 }),
  };
  const result = await prepareMediaEntries([audioFile('song.mp3')], { getMediaWorker: () => fake.worker, assetStore, fsImpl });
  assert.equal(result.accepted.length, 0);
  assert.match(result.rejected[0].reason, /Sensitive credential/);
  assert.equal(fake.calls.length, 0);
});

test('a third clip is refused before it is decoded', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const fake = fakeWorker();
  const files = [audioFile('a.mp3'), audioFile('b.mp3'), audioFile('c.mp3')];
  const result = await prepareMediaEntries(files, { getMediaWorker: () => fake.worker, assetStore });
  assert.equal(MAX_AUDIO_CLIPS, 2);
  assert.equal(result.accepted.length, 2);
  assert.equal(result.rejected[0].reason, 'Up to 2 audio clips per message.');
  assert.deepEqual(fake.calls, files.slice(0, 2), 'the third file never reached the worker');
});

test('a missing file and a directory are rejected without calling the worker', async (t) => {
  const { assetStore, rootDir } = fixture(t);
  const dir = path.join(rootDir, 'folder.mp3');
  fs.mkdirSync(dir);
  const fake = fakeWorker();
  const result = await prepareMediaEntries([path.join(rootDir, 'gone.mp3'), dir], { getMediaWorker: () => fake.worker, assetStore });
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected.length, 2);
  assert.match(result.rejected[1].reason, /Only files can be attached/);
  assert.equal(fake.calls.length, 0);
});

test('an over-size source is rejected with the limit text without calling the worker', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const fake = fakeWorker();
  const fsImpl = { statSync: () => ({ isFile: () => true, size: MAX_AUDIO_SOURCE_BYTES + 1 }) };
  const result = await prepareMediaEntries([audioFile('big.wav')], { getMediaWorker: () => fake.worker, assetStore, fsImpl });
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected[0].reason, 'Audio file is larger than 100 MB.');
  assert.equal(fake.calls.length, 0);
});

test('worker errors map to their user texts', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const file = audioFile('clip.ogg');
  const reasonFor = async (getMediaWorker) => (await prepareMediaEntries([file], { getMediaWorker, assetStore })).rejected[0].reason;
  const failing = (code) => () => fakeWorker({ fail: code }).worker;
  assert.equal(await reasonFor(failing('decode_failed')), 'Jenny could not decode this audio file.');
  assert.equal(await reasonFor(failing('too_long')), 'Audio is longer than 10 minutes.');
  assert.equal(await reasonFor(failing('too_short')), 'Audio clip is too short to send.');
  assert.equal(await reasonFor(failing('timeout')), "Audio can't be prepared right now. Try again.");
  assert.equal(await reasonFor(failing('unavailable')), "Audio can't be prepared right now. Try again.");
  assert.equal(await reasonFor(failing('something_else')), "Audio can't be prepared right now. Try again.");
  assert.equal(await reasonFor(() => { throw new Error('no worker'); }), "Audio can't be prepared right now. Try again.");
});

test('two clips are decoded one at a time, in order', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const fake = fakeWorker({ delayMs: 15 });
  const first = audioFile('a.mp3');
  const second = audioFile('b.mp3');
  const result = await prepareMediaEntries([first, second], { getMediaWorker: () => fake.worker, assetStore });
  assert.deepEqual(fake.calls, [first, second]);
  assert.equal(fake.overlapped, false);
  assert.deepEqual(result.accepted.map((entry) => entry.displayName), ['a.mp3', 'b.mp3']);
});

test('a log line carries the kind and the error code, never the path', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const lines = [];
  const file = audioFile('secret-name.mp3');
  await prepareMediaEntries([file], {
    getMediaWorker: () => fakeWorker({ fail: 'decode_failed' }).worker,
    assetStore,
    log: (...args) => lines.push(JSON.stringify(args)),
  });
  assert.ok(lines.length >= 1);
  assert.ok(lines.every((line) => !line.includes('secret-name') && line.includes('decode_failed')));
});

test('mixed intake keeps the input order and enforces eight across both kinds', async (t) => {
  const { assetStore, audioFile } = fixture(t);
  const fake = fakeWorker();
  const syncPrepare = (paths) => ({
    accepted: paths.map((p) => ({ kind: 'text', path: path.resolve(p), displayName: path.basename(p) })),
    rejected: [],
  });
  const texts = Array.from({ length: 7 }, (_, index) => path.join('C:\\docs', `t${index}.txt`));
  const clips = [audioFile('one.mp3'), audioFile('two.mp3')];
  const result = await prepareMixedEntries([...texts, ...clips], {
    prepareSync: syncPrepare, getMediaWorker: () => fake.worker, assetStore,
  });
  assert.equal(result.accepted.length, 8);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].reason, /Attachment limit reached/);
  const overCap = assetStore.listManagedAssetPaths({ minAgeMs: 0 });
  assert.equal(overCap.length, 1, 'the over-cap clip asset is deleted');
  assert.equal(result.accepted[7].kind, 'audio');
});
