'use strict';

// Remote Control uploads (row 229): content-sniffed types, caps, per-device ownership, single use, file text.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createRemoteAssets } = require('../../services/remote/remote-assets');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { RemoteError } = require('../../services/remote/remote-errors');
const { MAX_IMAGE_SIZE_BYTES } = require('../../services/attachment-asset-store');

const PHONE = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });
const OTHER = createDeviceActor({ deviceId: 'rdev_BBBBBBBBBBBBBBBB', transport: 'lan_http', sessionEpoch: 'e2' });

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(10, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(8, 2)]);
const ID3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([4, 0, 0, 0, 0, 0, 10]), Buffer.alloc(10, 0x55)]);
const MP3_FRAME = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(8, 0)]);
const OGG = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(12, 0)]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 1, 0, 0, 0]);

function wav({ rate = 16000, channels = 1, bits = 16, ms = 500 } = {}) {
  const dataBytes = Math.round(rate * channels * (bits / 8) * (ms / 1000));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * (bits / 8), 28);
  header.writeUInt16LE(channels * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes, 0)]);
}

function fakeStore() {
  return {
    saved: [],
    deleted: [],
    fail: false,
    saveImageBuffer(bytes, options) {
      if (this.fail) throw new Error('disk full at C:\\Users\\x');
      const entry = { id: `image_${this.saved.length}`, kind: 'image', displayName: options.displayName, mimeType: 'image/png',
        sizeBytes: bytes.length, width: 1, height: 1, assetPath: `C:/assets/images/${this.saved.length}.png`, sourceKind: options.sourceKind };
      this.saved.push(entry);
      return entry;
    },
    saveAudioBuffer(bytes, options) {
      const entry = { id: `audio_${this.saved.length}`, kind: 'audio', displayName: options.displayName, mimeType: 'audio/wav',
        sizeBytes: bytes.length, durationMs: options.durationMs, assetPath: `C:/assets/audio/${this.saved.length}.wav`, sourceKind: options.sourceKind };
      this.saved.push(entry);
      return entry;
    },
    deleteAssets(paths) { this.deleted.push(...paths); return { deletedPaths: paths }; },
  };
}

function fakeAuthority() {
  return {
    scopes: [],
    registered: [],
    fail: false,
    captureImportScope(sessionId) { this.scopes.push(sessionId); return Object.freeze({ sessionId }); },
    registerImportedAssets(scope, accepted) {
      if (this.fail) throw new Error('scope changed');
      this.registered.push({ scope, accepted });
    },
  };
}

function setup({ visible = () => true, media = true, maxPendingBytes } = {}) {
  const clock = { at: 1_800_000_000_000 };
  const store = fakeStore();
  const authority = fakeAuthority();
  const backendService = { attachmentAssetStore: store, featureFlags: { media_attachments: media } };
  let counter = 0;
  const assets = createRemoteAssets({
    backendService,
    now: () => clock.at,
    randomBytes: (n) => { counter += 1; return Buffer.alloc(n, counter); },
    isVisibleSession: visible,
    getAttachmentAuthority: () => authority,
    ...(maxPendingBytes ? { maxPendingBytes } : {}),
  });
  return { clock, store, authority, assets };
}

function meta(kind, name, targetId = 's1') {
  return { kind, name, scope: 'personal', targetId };
}

async function refusal(fn) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err && err.stack}`);
    return err;
  }
  assert.fail('expected a refusal');
}

test('each magic-byte family is accepted by content', () => {
  const { assets } = setup();
  for (const [kind, bytes] of [['image', PNG], ['image', JPEG], ['image', GIF], ['image', WEBP], ['audio', wav()]]) {
    const result = assets.upload(PHONE, meta(kind, 'clip'), bytes);
    assert.match(result.asset_id, /^rasset_[0-9a-f]{32}$/);
    assert.equal(result.kind, kind);
    assert.equal(result.size, bytes.length);
  }
  const file = assets.upload(PHONE, meta('file', 'notes.md'), Buffer.from('# hi\nthere', 'utf8'));
  assert.deepEqual({ kind: file.kind, name: file.name }, { kind: 'file', name: 'notes.md' });
  assert.equal(assets.size(), 6);
});

test('L3: audio the send path cannot use is refused at upload, so it is never held', async () => {
  const { assets } = setup();
  const sixteenMiB = Buffer.concat([OGG, Buffer.alloc(16 * 1024 * 1024, 0)]);
  const cases = [ID3, MP3_FRAME, M4A, OGG, WEBM, sixteenMiB, wav({ rate: 44100, channels: 2 }), wav({ ms: 100 })];
  for (const [index, bytes] of cases.entries()) {
    const err = await refusal(() => assets.upload(PHONE, meta('audio', 'x'), bytes));
    assert.equal(`${err.reason}/${err.detail}`, 'invalid_request/audio_unavailable', String(index));
  }
  assert.equal(assets.size(), 0);
  // Not an audio container at all is still a bad type; a usable WAV is still held.
  assert.equal((await refusal(() => assets.upload(PHONE, meta('audio', 'x'), Buffer.from('nope', 'utf8')))).detail, 'bad_file_type');
  assert.ok(assets.upload(PHONE, meta('audio', 'voice.wav'), wav()).asset_id);
  assert.equal(assets.size(), 1);
});

test('a type mismatch is refused whatever the name says', async () => {
  const { assets } = setup();
  const cases = [
    ['file', 'photo.txt', PNG],
    ['image', 'logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')],
    ['image', 'page.png', Buffer.from('<html><body>hi</body></html>', 'utf8')],
    ['image', 'old.bmp', Buffer.concat([Buffer.from('BM', 'latin1'), Buffer.alloc(20, 0)])],
    ['file', 'blob.txt', Buffer.from([0x68, 0x69, 0x00, 0x01, 0x02])],
    ['file', 'bad.txt', Buffer.from([0x61, 0xc3, 0x28, 0x62])],
    ['file', 'script.exe', Buffer.from('MZ text', 'utf8')],
    ['file', 'logo.svg', Buffer.from('<svg></svg>', 'utf8')],
    ['audio', 'song.mp3', Buffer.from('not audio at all', 'utf8')],
  ];
  for (const [kind, name, bytes] of cases) {
    const err = await refusal(() => assets.upload(PHONE, meta(kind, name), bytes));
    assert.equal(err.reason, 'invalid_request', name);
    assert.equal(err.detail, 'bad_file_type', name);
  }
  assert.equal(assets.size(), 0);
});

test('size caps per kind, the image cap is the smaller of the two stores', async () => {
  const { assets } = setup();
  const imageCap = Math.min(REMOTE_LIMITS.UPLOAD_IMAGE_MAX_BYTES, MAX_IMAGE_SIZE_BYTES);
  const bigImage = Buffer.concat([PNG, Buffer.alloc(imageCap + 1 - PNG.length, 0)]);
  assert.equal((await refusal(() => assets.upload(PHONE, meta('image', 'big.png'), bigImage))).reason, 'payload_too_large');
  const bigAudio = Buffer.concat([OGG, Buffer.alloc(REMOTE_LIMITS.UPLOAD_AUDIO_MAX_BYTES + 1 - OGG.length, 0)]);
  assert.equal((await refusal(() => assets.upload(PHONE, meta('audio', 'big.ogg'), bigAudio))).reason, 'payload_too_large');
  const bigFile = Buffer.alloc(REMOTE_LIMITS.UPLOAD_FILE_MAX_BYTES + 1, 0x61);
  assert.equal((await refusal(() => assets.upload(PHONE, meta('file', 'big.txt'), bigFile))).reason, 'payload_too_large');
  assert.equal((await refusal(() => assets.upload(PHONE, meta('file', 'empty.txt'), Buffer.alloc(0)))).reason, 'invalid_request');
});

test('scope, target chat and kind are checked', async () => {
  const { assets } = setup({ visible: (id) => id === 's1' });
  assert.equal((await refusal(() => assets.upload(PHONE, { ...meta('image', 'a.png'), scope: 'team' }, PNG))).reason, 'team_unavailable');
  assert.equal((await refusal(() => assets.upload(PHONE, meta('image', 'a.png', 'hidden'), PNG))).reason, 'not_found');
  assert.equal((await refusal(() => assets.upload(PHONE, meta('video', 'a.mp4'), PNG))).reason, 'invalid_request');
});

test('names are cleaned to a bounded base name', () => {
  const { assets } = setup();
  assert.equal(assets.upload(PHONE, meta('file', '..\\..\\evil.txt'), Buffer.from('x')).name, 'evil.txt');
  assert.equal(assets.upload(PHONE, meta('file', '../../etc/passwd.txt'), Buffer.from('x')).name, 'passwd.txt');
  const long = assets.upload(PHONE, meta('file', `${'a'.repeat(500)}.txt`), Buffer.from('x')).name;
  assert.ok(long.length <= REMOTE_LIMITS.UPLOAD_NAME_MAX);
  assert.ok(long.endsWith('.txt'));
  const control = assets.upload(PHONE, meta('file', `a${String.fromCharCode(0)}b${String.fromCharCode(0x202e)}c\n.txt`), Buffer.from('x')).name;
  assert.equal(control, 'abc.txt');
  assert.equal(assets.upload(PHONE, meta('image', '///'), PNG).name, 'upload');
});

test('a device may hold a bounded number of waiting uploads', async () => {
  const { assets } = setup();
  for (let i = 0; i < REMOTE_LIMITS.ASSETS_PER_DEVICE; i += 1) assets.upload(PHONE, meta('image', `p${i}.png`), PNG);
  const err = await refusal(() => assets.upload(PHONE, meta('image', 'one-more.png'), PNG));
  assert.equal(err.reason, 'rate_limited');
  assert.equal(err.detail, 'too_many_uploads');
  assets.upload(OTHER, meta('image', 'other.png'), PNG);
});

test('uploads expire', async () => {
  const { assets, clock } = setup();
  const { asset_id: id } = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  clock.at += REMOTE_LIMITS.ASSET_TTL_MS + 1;
  assert.equal((await refusal(() => assets.read(PHONE, id))).reason, 'not_found');
  assets.sweep();
  assert.equal(assets.size(), 0);
});

test('another device cannot take or read an asset, and nothing is consumed', async () => {
  const { assets } = setup();
  const { asset_id: id } = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  assert.equal((await refusal(() => assets.read(OTHER, id))).reason, 'not_found');
  assert.equal((await refusal(() => assets.take(OTHER, [id], 's1'))).reason, 'not_found');
  const read = assets.read(PHONE, id);
  assert.deepEqual({ mime: read.mime, inline: read.inline }, { mime: 'image/png', inline: true });
  assert.ok(read.bytes.equals(PNG));
  assert.equal(assets.size(), 1);
});

test('an asset uploaded for chat A cannot be sent to chat B', async () => {
  const { assets } = setup();
  const a = assets.upload(PHONE, meta('image', 'a.png', 'chat_a'), PNG);
  const b = assets.upload(PHONE, meta('image', 'b.png', 'chat_b'), PNG);
  assert.equal((await refusal(() => assets.take(PHONE, [a.asset_id, b.asset_id], 'chat_b'))).reason, 'not_found');
  assert.equal(assets.size(), 2);
});

test('images are stored through the desktop store and authorized for the chat; take is single use', async () => {
  const { assets, store, authority } = setup();
  const { asset_id: id } = assets.upload(PHONE, meta('image', 'shot.png'), PNG);
  const taken = await assets.take(PHONE, [id], 's1');
  assert.equal(taken.appendedText, '');
  assert.deepEqual(taken.attachments, [store.saved[0]]);
  assert.equal(store.saved[0].displayName, 'shot.png');
  assert.deepEqual(authority.scopes, ['s1']);
  assert.deepEqual(authority.registered[0].accepted, [store.saved[0]]);
  assert.equal((await refusal(() => assets.take(PHONE, [id], 's1'))).reason, 'not_found');
  assert.equal((await refusal(() => assets.read(PHONE, id))).reason, 'not_found');
});

test('a failed registration deletes what was saved and says attachments', async () => {
  const { assets, store, authority } = setup();
  const one = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  const two = assets.upload(PHONE, meta('image', 'b.png'), JPEG);
  authority.fail = true;
  const err = await refusal(() => assets.take(PHONE, [one.asset_id, two.asset_id], 's1'));
  assert.equal(err.reason, 'not_reachable');
  assert.equal(err.detail, 'attachments');
  assert.deepEqual(store.deleted, store.saved.map((entry) => entry.assetPath));
  assert.ok(!JSON.stringify(err).includes('scope changed'));
});

test('a failed save deletes nothing it did not save', async () => {
  const { assets, store } = setup();
  const one = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  store.fail = true;
  const err = await refusal(() => assets.take(PHONE, [one.asset_id], 's1'));
  assert.equal(err.detail, 'attachments');
  assert.deepEqual(store.deleted, []);
});

test('file text is appended in a fenced block and cut per file and in total', async () => {
  const { assets } = setup();
  const small = assets.upload(PHONE, meta('file', 'a.txt'), Buffer.from('hello ``` world', 'utf8'));
  const big = assets.upload(PHONE, meta('file', 'b.txt'), Buffer.from('b'.repeat(13_000), 'utf8'));
  const { attachments, appendedText } = await assets.take(PHONE, [small.asset_id, big.asset_id], 's1');
  assert.deepEqual(attachments, []);
  assert.ok(appendedText.startsWith('\n\nAttached file: a.txt\n````\nhello ``` world\n````'));
  assert.ok(appendedText.includes(`Attached file: b.txt\n\`\`\`\n${'b'.repeat(12_000)}\n[cut]\n\`\`\``));
  assert.ok(!appendedText.includes('b'.repeat(12_001)));
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push(assets.upload(PHONE, meta('file', `f${i}.md`), Buffer.from('x'.repeat(12_000))).asset_id);
  const total = await assets.take(PHONE, ids, 's1');
  assert.equal((total.appendedText.match(/x/g) || []).length, 40_000);
  assert.equal((total.appendedText.match(/\[cut\]/g) || []).length, 1);
});

test('steer takes images only and consumes nothing when refused', async () => {
  const { assets } = setup();
  const image = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  const file = assets.upload(PHONE, meta('file', 'a.txt'), Buffer.from('x'));
  const err = await refusal(() => assets.take(PHONE, [image.asset_id, file.asset_id], 's1', { imagesOnly: true }));
  assert.equal(err.detail, 'steer_images_only');
  assert.equal(assets.size(), 2);
});

test('audio: a 16 kHz mono PCM16 WAV is attached as a file clip; other audio is refused at upload', async () => {
  const { assets, store } = setup();
  const clip = assets.upload(PHONE, meta('audio', 'voice.wav'), wav({ ms: 1500 }));
  const taken = await assets.take(PHONE, [clip.asset_id], 's1');
  assert.equal(taken.attachments[0].kind, 'audio');
  assert.equal(store.saved[0].sourceKind, 'file');
  assert.equal(store.saved[0].durationMs, 1500);
  for (const bytes of [wav({ rate: 44100, channels: 2 }), OGG, wav({ ms: 100 })]) {
    const err = await refusal(() => assets.upload(PHONE, meta('audio', 'x'), bytes));
    assert.equal(err.detail, 'audio_unavailable');
  }
  assert.equal(assets.size(), 0);
});

test('audio is unavailable while media attachments are off', async () => {
  const { assets } = setup({ media: false });
  assert.equal((await refusal(() => assets.upload(PHONE, meta('audio', 'voice.wav'), wav()))).detail, 'audio_unavailable');
  assert.equal(assets.size(), 0);
});

test('read marks only images inline; dispose drops everything', () => {
  const { assets } = setup();
  const file = assets.upload(PHONE, meta('file', 'a.json'), Buffer.from('{}'));
  const read = assets.read(PHONE, file.asset_id);
  assert.equal(read.inline, false);
  assert.match(read.mime, /^text\/plain/);
  assets.dispose();
  assert.equal(assets.size(), 0);
});

test('R5.2: precheck settles the headers-only checks without any bytes', async () => {
  const { assets } = setup({ visible: (id) => id === 's1' });
  assert.equal(assets.precheck(PHONE, meta('image', 'a.png')), undefined);
  assert.equal((await refusal(() => assets.precheck(PHONE, { ...meta('image', 'a.png'), scope: 'team' }))).reason, 'team_unavailable');
  assert.equal((await refusal(() => assets.precheck(PHONE, meta('image', 'a.png', 'hidden')))).reason, 'not_found');
  assert.equal((await refusal(() => assets.precheck(PHONE, meta('image', 'a.png', '')))).reason, 'not_found');
  assert.equal((await refusal(() => assets.precheck(PHONE, meta('video', 'a.mp4')))).reason, 'invalid_request');
  assert.equal((await refusal(() => assets.precheck({}, meta('image', 'a.png')))).reason, 'unauthorized');
  // A declared size over the kind's cap is refused too; nothing is stored by any of this.
  assert.equal((await refusal(() => assets.precheck(PHONE, meta('image', 'a.png'), { size: REMOTE_LIMITS.UPLOAD_IMAGE_MAX_BYTES + 1 }))).reason, 'payload_too_large');
  assert.equal(assets.size(), 0);
  for (let i = 0; i < REMOTE_LIMITS.ASSETS_PER_DEVICE; i += 1) assets.upload(PHONE, meta('image', `p${i}.png`), PNG);
  assert.equal((await refusal(() => assets.precheck(PHONE, meta('image', 'more.png')))).detail, 'too_many_uploads');
});

test('R5.2: a total byte cap holds across the waiting uploads of every device', async () => {
  const room = PNG.length * 3 + 10;
  const { assets, clock } = setup({ maxPendingBytes: room });
  const first = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  assets.upload(OTHER, meta('image', 'b.png'), PNG);
  assets.upload(PHONE, meta('image', 'c.png'), PNG);
  const over = await refusal(() => assets.upload(OTHER, meta('image', 'd.png'), PNG));
  assert.equal(over.reason, 'payload_too_large');
  assert.equal((await refusal(() => assets.precheck(OTHER, meta('image', 'd.png'), { size: PNG.length }))).reason, 'payload_too_large');
  assert.equal(assets.size(), 3);
  // Room comes back when an upload is taken ...
  await assets.take(PHONE, [first.asset_id], 's1');
  assets.upload(OTHER, meta('image', 'd.png'), PNG);
  assert.equal((await refusal(() => assets.upload(OTHER, meta('image', 'e.png'), PNG))).reason, 'payload_too_large');
  // ... or when the waiting ones expire.
  clock.at += REMOTE_LIMITS.ASSET_TTL_MS + 1;
  assets.upload(OTHER, meta('image', 'f.png'), PNG);
  assert.equal(assets.size(), 1);
  assert.ok(REMOTE_LIMITS.UPLOAD_PENDING_MAX_BYTES >= REMOTE_LIMITS.UPLOAD_IMAGE_MAX_BYTES);
});

test('JB-012: uploads still being read hold their bytes against the cap, two at a time per device', async () => {
  const { assets } = setup({ maxPendingBytes: 1000 });
  const first = assets.reserve(PHONE.device_id, { kind: 'image' }, 400);
  const second = assets.reserve(PHONE.device_id, { kind: 'image' }, 400);
  // A third body in flight for the same phone is refused before it is read.
  assert.equal((await refusal(() => assets.reserve(PHONE.device_id, { kind: 'image' }, 1))).reason, 'rate_limited');
  // Reserved bytes count against the cap for every device, stored or not.
  assert.equal((await refusal(() => assets.reserve(OTHER.device_id, { kind: 'image' }, 300))).reason, 'payload_too_large');
  assets.upload(OTHER, meta('image', 'a.png'), PNG);
  assert.equal((await refusal(() => assets.reserve(OTHER.device_id, { kind: 'image' }, 200 - PNG.length + 1))).reason, 'payload_too_large');
  // Release frees them, once: a second call gives nothing back twice.
  first();
  first();
  const third = assets.reserve(OTHER.device_id, { kind: 'image' }, 400);
  assert.equal((await refusal(() => assets.reserve(OTHER.device_id, { kind: 'image' }, 200))).reason, 'payload_too_large');
  // A body with no declared length holds the kind's whole cap.
  second();
  third();
  assert.equal((await refusal(() => assets.reserve(PHONE.device_id, { kind: 'file' }, undefined))).reason, 'payload_too_large');
  assets.reserve(PHONE.device_id, { kind: 'image' }, 999 - PNG.length)();
  const roomy = setup({ maxPendingBytes: 5 * 1024 * 1024 }).assets;
  roomy.reserve(PHONE.device_id, { kind: 'raw', scope: 'team_file' }, undefined)();
  assert.equal((await refusal(() => roomy.reserve(PHONE.device_id, { kind: 'raw', scope: 'project_file' }, undefined))).reason, 'payload_too_large');
});

test('R5.2: release deletes the images a failed turn saved, and only those', async () => {
  const { assets, store } = setup();
  const one = assets.upload(PHONE, meta('image', 'a.png'), PNG);
  const taken = await assets.take(PHONE, [one.asset_id], 's1');
  assert.equal(assets.release(taken.attachments), 1);
  assert.deepEqual(store.deleted, [taken.attachments[0].assetPath]);
  assert.equal(assets.release([]), 0);
  assert.equal(assets.release(undefined), 0);
  assert.equal(assets.release([{ id: 'x' }, { assetPath: 7 }]), 0);
  store.deleteAssets = () => { throw new Error('locked'); };
  assert.equal(assets.release(taken.attachments), 1);
});

test('v1.1: readSessionImage serves verified images of visible chats and refuses hidden, unowned or non-image files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const goodPath = path.join(dir, 'ok.png');
  const svgPath = path.join(dir, 'bad.svg');
  fs.writeFileSync(goodPath, PNG);
  fs.writeFileSync(svgPath, '<svg></svg>', 'utf8');
  let visible = true;
  const backendService = {
    attachmentAssetStore: {
      resolveManagedAssetRealPath: (p) => (p === goodPath || p === svgPath ? p : ''),
    },
    getSessionMessages: async (id) => (id === 's1' ? {
      data: [{
        id: 'm1', role: 'user', content: 'hi',
        attachments: [
          { id: 'image_ok', kind: 'image', assetPath: goodPath },
          { id: 'image_svg', kind: 'image', assetPath: svgPath },
          { id: 'image_escape', kind: 'image', assetPath: 'C:\\outside\\x.png' },
        ],
      }],
    } : { data: [] }),
  };
  const assets = createRemoteAssets({ backendService, isVisibleSession: (id) => visible && id === 's1' });
  const found = await assets.readSessionImage(PHONE, 's1', 'image_ok');
  assert.equal(found.mime, 'image/png');
  assert.equal(found.inline, true);
  assert.deepEqual(found.bytes, PNG);
  assert.equal((await refusal(() => assets.readSessionImage(PHONE, 's1', 'image_svg'))).reason, 'not_found');
  assert.equal((await refusal(() => assets.readSessionImage(PHONE, 's1', 'image_escape'))).reason, 'not_found');
  assert.equal((await refusal(() => assets.readSessionImage(PHONE, 's1', 'unknown'))).reason, 'not_found');
  assert.equal((await refusal(() => assets.readSessionImage(PHONE, 's2', 'image_ok'))).reason, 'not_found');
  visible = false;
  assert.equal((await refusal(() => assets.readSessionImage(PHONE, 's1', 'image_ok'))).reason, 'not_found');
});

test('staged uploads arm an unref timer for expiry and clear it when empty or disposed', async () => {
  const clock = { at: 1_800_000_000_000 };
  const scheduled = [];
  let unrefCalled = 0;
  let cleared = 0;
  const assets = createRemoteAssets({
    backendService: { attachmentAssetStore: fakeStore(), featureFlags: { media_attachments: true } },
    isVisibleSession: () => true,
    now: () => clock.at,
    getAttachmentAuthority: () => fakeAuthority(),
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false, unref() { unrefCalled += 1; } };
      scheduled.push(handle);
      return handle;
    },
    clearTimer: (handle) => { handle.cleared = true; cleared += 1; },
  });
  assert.equal(scheduled.length, 0, 'no timer armed when empty');
  const uploaded = assets.upload(PHONE, meta('image', 'photo.png'), PNG);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, REMOTE_LIMITS.ASSET_TTL_MS);
  assert.equal(unrefCalled, 1);
  assert.equal(assets.size(), 1);
  // Advancing past TTL and firing the timer frees abandoned uploads with zero further requests.
  clock.at += REMOTE_LIMITS.ASSET_TTL_MS;
  scheduled[0].fn();
  assert.equal(assets.size(), 0);
  assert.equal(scheduled.length, 1, 'no further timer armed once empty');
  // Consuming via take() cancels the timer immediately.
  const second = assets.upload(PHONE, meta('file', 'note.txt'), Buffer.from('hello', 'utf8'));
  assert.equal(scheduled.length, 2);
  await assets.take(PHONE, [second.asset_id], 's1');
  assert.equal(scheduled[1].cleared, true);
  assert.equal(assets.size(), 0);
  assert.ok(cleared >= 1);
  assert.ok(uploaded.asset_id);
  assets.dispose();
});

test('JB-512: a phone that lost its rights keeps no uploads and no staged files', () => {
  const { assets } = setup({ maxPendingBytes: PNG.length * 2 });
  assets.upload(PHONE, meta('image', 'a.png'), PNG);
  const mine = assets.stage(PHONE, { bytes: PNG, name: 'b.png', mime: 'image/png' });
  assets.dropDevice(PHONE.device_id);
  assert.equal(assets.size(), 0, 'the bytes no longer fill the cap of every phone');
  const theirs = assets.upload(OTHER, meta('image', 'c.png'), PNG);
  assets.dropDevice(PHONE.device_id);
  assert.equal(assets.size(), 1, 'another phone keeps its own');
  assets.stage(OTHER, { bytes: PNG, name: 'd.png', mime: 'image/png' });
  assets.dropStaged();
  assert.equal(assets.size(), 1, 'reading off takes staged files, not uploads');
  assert.ok(assets.read(OTHER, theirs.asset_id));
  assets.clear();
  assert.equal(assets.size(), 0);
  assert.ok(mine.asset_id);
});

test('JB-512: a staged file is checked again when it is read', async () => {
  const world = { full: true, files: true, visible: true };
  const assets = createRemoteAssets({
    backendService: {}, mayReadStaged: (_actor, context) => world.full && context.origin === 'https://pc', isFilesEnabled: () => world.files,
  });
  const staged = () => assets.stage(PHONE, { bytes: PNG, name: 'a.png', mime: 'image/png', stillAllowed: () => world.visible }).asset_id;
  const here = { origin: 'https://pc' };
  assert.equal(assets.read(PHONE, staged(), here).mime, 'image/png');
  for (const key of ['full', 'files', 'visible']) {
    const id = staged();
    world[key] = false;
    await refusal(() => assets.read(PHONE, id, here));
    world[key] = true;
    await refusal(() => assets.read(PHONE, id, here));
    assert.equal(assets.size(), 0, `refused once ${key} is gone, and not kept`);
  }
  await refusal(() => assets.read(PHONE, staged(), { origin: 'http://192.168.1.20:41720' }));
  assets.dispose();
});
