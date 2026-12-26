'use strict';

const { jpegStill } = require('./helpers/jpeg-still');
const { pngBytes } = require('./helpers/png-bytes');
const { isVideoStill, jpegDimensions } = require('../services/attachment-video-group');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { fileSymlinkSkip } = require('./helpers/platform-skips');
const {
  AttachmentAssetStore,
  MAX_AUDIO_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
} = require('../services/attachment-asset-store');
const {
  cleanupTrackedResources,
  createTrackedTempDir,
} = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function wavBytes() {
  return Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(4)]);
}

test('audio intake rejects unsupported bytes without creating an asset file', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-audio-invalid-');
  const store = new AttachmentAssetStore({ rootDir });
  const audioDir = store.ensureKindDir('audio');
  for (const bytes of [Buffer.from('not audio at all'), Buffer.from('RIFF'),
    Buffer.from('RIFF0000WEBP'), Buffer.from([0xff]), Buffer.from('Ogg'),
    Buffer.from('xxxxID3'), Buffer.from('ftyp'), Buffer.from('0000ftyp'),
    Buffer.from('0000ftypavif'), Buffer.from('0000ftypheic')]) {
    assert.throws(() => store.saveAudioBufferSync(bytes, { mimeType: 'audio/wav' }),
      /^Error: Attachment is not a supported audio clip\.$/);
    assert.deepEqual(fs.readdirSync(audioDir), []);
  }
});

for (const [label, bytes, mimeType, extension] of [
  ['WAV', wavBytes(), 'audio/wav', '.wav'],
  ['EBML', Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), 'audio/webm', '.webm'],
  ['Ogg', Buffer.from('OggS'), 'audio/ogg', '.ogg'],
  ['ID3', Buffer.from('ID3'), 'audio/mpeg', '.mp3'],
  ['MPEG frame', Buffer.from([0xff, 0xe0]), 'audio/mpeg', '.mp3'],
  ['MP4', Buffer.from('0000ftypM4A '), 'audio/mp4', '.m4a'],
  ['MP4 (isom)', Buffer.from('0000ftypisom'), 'audio/mp4', '.m4a'],
  ['FLAC', Buffer.from('fLaC'), 'audio/flac', '.flac'],
]) {
  test(`audio intake derives ${label} MIME and extension from bytes`, () => {
    const rootDir = createTrackedTempDir('jenny-attachment-audio-mime-');
    const store = new AttachmentAssetStore({ rootDir });
    const saved = store.saveAudioBufferSync(bytes, {
      mimeType: mimeType === 'audio/wav' ? 'audio/mpeg' : 'audio/wav',
      displayName: 'Claimed.mp3',
      durationMs: 1200,
      transcriptText: ' spoken words ',
      transcriptStatus: 'COMPLETE',
      transcriptLanguage: 'EN',
      sourceKind: 'import',
    });
    assert.equal(saved.mimeType, mimeType);
    assert.equal(path.extname(saved.assetPath), extension);
    assert.deepEqual(fs.readFileSync(saved.assetPath), bytes);
    assert.equal(saved.sizeBytes, bytes.length);
    assert.equal(saved.displayName, 'Claimed.mp3');
    assert.equal(saved.durationMs, 1200);
    assert.equal(saved.transcriptText, 'spoken words');
    assert.equal(saved.transcriptStatus, 'complete');
    assert.equal(saved.transcriptLanguage, 'en');
    assert.equal(saved.sourceKind, 'import');
  });
}

test('AttachmentAssetStore leaves an empty root unconfigured instead of resolving to the current working directory', () => {
  const store = new AttachmentAssetStore({ rootDir: '' });

  assert.equal(store.rootDir, '');
  assert.equal(store.isManagedAssetPath(process.cwd()), false);
  assert.throws(
    () => store.saveAudioBufferSync(wavBytes(), { mimeType: 'audio/wav' }),
    /not configured/i
  );
});

test('image intake stores signature MIME for a PNG named jpg', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-mime-');
  const file = path.join(rootDir, 'photo.jpg');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9ZkAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(file, bytes);
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveImportedImage(file, { mimeType: 'image/jpeg' });
  assert.equal(saved.mimeType, 'image/png');
  assert.equal(path.extname(saved.assetPath), '.png');
  assert.deepEqual(fs.readFileSync(saved.assetPath), bytes);
});

test('image import rejects growth without an unbounded read', (t) => {
  const rootDir = createTrackedTempDir('jenny-attachment-read-cap-');
  const file = path.join(rootDir, 'large.png');
  fs.writeFileSync(file, Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 1));
  const store = new AttachmentAssetStore({ rootDir });
  const realRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw new Error('unbounded image read');
    return realRead(target, ...args);
  });
  assert.throws(() => store.saveImportedImage(file), /exceeds/);
});

test('AttachmentAssetStore writes managed audio assets under the configured root', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-');
  const store = new AttachmentAssetStore({ rootDir });

  const saved = store.saveAudioBufferSync(wavBytes(), {
    displayName: 'Voice Clip',
    mimeType: 'audio/wav',
  });

  assert.equal(store.isManagedAssetPath(saved.assetPath), true);
  assert.equal(fs.existsSync(saved.assetPath), true);
  assert.equal(path.dirname(saved.assetPath), path.join(rootDir, 'audio'));
});

test('AttachmentAssetStore writes image assets with the size their header gives', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-image-');
  const store = new AttachmentAssetStore({ rootDir });

  const saved = store.saveImageBufferSync(pngBytes(), {
    displayName: 'Capture.png',
    mimeType: 'image/png',
  });

  assert.equal(store.isManagedAssetPath(saved.assetPath), true);
  assert.equal(fs.existsSync(saved.assetPath), true);
  assert.equal(saved.width, 32);
  assert.equal(saved.height, 16);
});

test('AttachmentAssetStore rejects invalid image bytes', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-bad-image-');
  const store = new AttachmentAssetStore({ rootDir });
  const refused = (bytes) => assert.throws(() => store.saveImageBufferSync(bytes, { mimeType: 'image/png' }), /not a supported image/i);
  refused(Buffer.from('not-an-image'));
  refused(Buffer.from('89504e470d0a1a0a', 'hex'));
  refused(pngBytes('half a download').subarray(0, 40));
  refused(Buffer.from('BM'));
});

test('JB-361: a small file that declares a huge picture is refused before anything decodes it', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-huge-');
  const store = new AttachmentAssetStore({ rootDir });
  assert.throws(() => store.saveImageBufferSync(pngBytes('', { width: 40000, height: 40000 })), /larger than 40 megapixels/);
  assert.deepEqual(fs.readdirSync(path.join(rootDir, 'images')), []);
  assert.equal(store.saveImageBufferSync(pngBytes('', { width: 8000, height: 5000 })).width, 8000, 'exactly the limit');
});

test('JB-361: GIF, WebP and BMP pictures attach with their size', () => {
  const store = new AttachmentAssetStore({ rootDir: createTrackedTempDir('jenny-attachment-assets-kinds-') });
  const gif = Buffer.from('R0lGODlhAwACAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
  const bmp = Buffer.alloc(58);
  bmp.write('BM');
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(5, 18);
  bmp.writeInt32LE(-4, 22);
  const saved = [gif, webp, bmp].map((bytes) => store.saveImageBufferSync(bytes));
  assert.deepEqual(saved.map((item) => [item.mimeType, item.width, item.height]),
    [['image/gif', 3, 2], ['image/webp', 1, 1], ['image/bmp', 5, 4]]);
});

test('AttachmentAssetStore rejects empty and oversized buffers', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-size-');
  const store = new AttachmentAssetStore({ rootDir });

  assert.throws(
    () => store.saveAudioBufferSync(Buffer.alloc(0), { mimeType: 'audio/wav' }),
    /bytes are empty/i
  );
  assert.throws(
    () => store.saveAudioBufferSync(Buffer.alloc(MAX_AUDIO_SIZE_BYTES + 1), { mimeType: 'audio/wav' }),
    /exceeds/i
  );
  assert.throws(
    () => store.saveImageBufferSync(Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 1), { mimeType: 'image/png' }),
    /exceeds/i
  );
});

test('AttachmentAssetStore deleteAssets ignores paths outside the managed root', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-delete-');
  const outsideDir = createTrackedTempDir('jenny-attachment-assets-delete-outside-');
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveAudioBufferSync(wavBytes(), {
    displayName: 'Voice Clip',
    mimeType: 'audio/wav',
  });
  const outsidePath = path.join(outsideDir, 'keep.wav');
  fs.writeFileSync(outsidePath, 'outside');

  const result = store.deleteAssets([saved.assetPath, outsidePath]);

  assert.equal(result.deletedCount, 1);
  assert.equal(fs.existsSync(saved.assetPath), false);
  assert.equal(fs.existsSync(outsidePath), true);
});

test('AttachmentAssetStore deleteAssets separates removed, already-absent and failed paths', (t) => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-delete-outcomes-');
  const store = new AttachmentAssetStore({ rootDir });
  const imageDir = store.ensureKindDir('image');
  const existing = path.join(imageDir, 'existing.png');
  const missing = path.join(imageDir, 'missing.png');
  const denied = path.join(imageDir, 'denied.png');
  fs.writeFileSync(existing, 'a');
  fs.writeFileSync(denied, 'b');
  const realUnlink = fs.unlinkSync;
  fs.unlinkSync = (target, ...rest) => {
    if (path.resolve(String(target)) === denied) {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    }
    return realUnlink.call(fs, target, ...rest);
  };
  t.after(() => { fs.unlinkSync = realUnlink; });

  const result = store.deleteAssets([existing, missing, denied]);

  assert.equal(result.deletedCount, 1);
  assert.deepEqual(result.deletedPaths, [existing]);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(result.failedCodes, ['EACCES']);
  assert.equal(fs.existsSync(existing), false);
  assert.equal(fs.existsSync(denied), true);
});

test('AttachmentAssetStore prunes unreferenced managed assets from disk', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-prune-');
  const store = new AttachmentAssetStore({ rootDir });
  const referenced = store.saveAudioBufferSync(wavBytes(), {
    displayName: 'Keep.wav',
    mimeType: 'audio/wav',
  });
  const orphaned = store.saveAudioBufferSync(wavBytes(), {
    displayName: 'Remove.wav',
    mimeType: 'audio/wav',
  });

  const result = store.pruneUnreferencedAssets([referenced.assetPath], { minAgeMs: 0 });

  assert.equal(result.deletedCount, 1);
  assert.equal(fs.existsSync(referenced.assetPath), true);
  assert.equal(fs.existsSync(orphaned.assetPath), false);
});

test('AttachmentAssetStore resolves only managed asset paths for export', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-safe-');
  const outsideDir = createTrackedTempDir('jenny-attachment-assets-outside-');
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveAudioBufferSync(wavBytes(), {
    displayName: 'Voice Clip',
    mimeType: 'audio/wav',
  });
  const outsidePath = path.join(outsideDir, 'secret.wav');
  fs.writeFileSync(outsidePath, 'secret', 'utf8');

  assert.equal(store.resolveSafePath(saved.assetPath), saved.assetPath);
  assert.equal(store.resolveSafePath(outsidePath), '');
});

test('AttachmentAssetStore rejects symlinked managed audio paths that resolve outside the root', { skip: fileSymlinkSkip() }, () => {
  const rootDir = createTrackedTempDir('jenny-attachment-assets-realpath-');
  const outsideDir = createTrackedTempDir('jenny-attachment-assets-realpath-outside-');
  const store = new AttachmentAssetStore({ rootDir });
  const audioDir = store.ensureKindDir('audio');
  const outsidePath = path.join(outsideDir, 'secret.wav');
  const symlinkPath = path.join(audioDir, 'linked-secret.wav');
  fs.writeFileSync(outsidePath, 'secret', 'utf8');
  fs.symlinkSync(outsidePath, symlinkPath, 'file');

  assert.equal(store.isManagedAssetPath(symlinkPath), true);
  assert.equal(store.resolveManagedAssetRealPath(symlinkPath, { kind: 'audio' }), '');
});

// Row 216 step 1.2: conversations keep the absolute asset path of the profile
// they were written in. After the profile moves, those saved paths name the old
// root, while the files live under the new one.
function movedProfile(prefix) {
  const base = createTrackedTempDir(prefix);
  const oldRoot = path.join(base, 'old-profile', 'attachments');
  const rootDir = path.join(base, 'new-profile', 'attachments');
  const store = new AttachmentAssetStore({ rootDir });
  const imagesDir = store.ensureKindDir('image');
  const audioDir = store.ensureKindDir('audio');
  const write = (dir, name, ageDays) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, 'bytes');
    const when = (Date.now() - ageDays * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(filePath, when, when);
    return filePath;
  };
  return { base, oldRoot, rootDir, store, imagesDir, audioDir, write };
}

test('the startup sweep keeps moved images referenced by their old-root paths and still sweeps true orphans', () => {
  const { oldRoot, store, imagesDir, audioDir, write } = movedProfile('jenny-attachment-moved-sweep-');
  const kept = write(imagesDir, '1700000000000_aaaaaaaaaaaa.png', 90);
  const keptAudio = write(audioDir, '1700000000001_bbbbbbbbbbbb.wav', 90);
  const orphan = write(imagesDir, '1700000000002_cccccccccccc.png', 90);
  const references = [
    path.join(oldRoot, 'images', path.basename(kept)),
    path.join(oldRoot, 'audio', path.basename(keptAudio)),
  ];

  const result = store.pruneUnreferencedAssets(references);

  assert.deepEqual(result.deletedPaths, [orphan]);
  assert.equal(fs.existsSync(kept), true);
  assert.equal(fs.existsSync(keptAudio), true);
});

test('an old-root image path resolves, reads and deletes under the current root', () => {
  const { oldRoot, store, imagesDir, write } = movedProfile('jenny-attachment-moved-read-');
  const file = write(imagesDir, '1700000000000_dddddddddddd.png', 1);
  const saved = path.join(oldRoot, 'images', path.basename(file));
  const real = fs.realpathSync.native(file);

  assert.equal(store.normalizeAssetPath(saved), file);
  assert.equal(store.isManagedAssetPath(saved), true);
  assert.equal(store.resolveManagedAssetRealPath(saved, { kind: 'image' }), real);
  assert.equal(store.resolveSafePath(saved), real);
  assert.equal(store.resolveManagedAssetRealPath(saved, { kind: 'audio' }), '', 'an image is not an audio asset');
  assert.deepEqual(store.deleteAssets([saved]).deletedPaths, [file]);
  assert.equal(fs.existsSync(file), false);
});

test('old-root mapping refuses dot-dot tails, extra segments, other kinds and other folder names', () => {
  const { base, oldRoot, store, imagesDir, write } = movedProfile('jenny-attachment-moved-refuse-');
  const name = '1700000000000_eeeeeeeeeeee.png';
  write(imagesDir, name, 1);
  fs.mkdirSync(path.join(imagesDir, 'sub'));
  write(path.join(imagesDir, 'sub'), name, 1);
  const refused = [
    `${path.join(oldRoot, 'images', 'x')}${path.sep}..${path.sep}${name}`,
    path.join(oldRoot, 'images', 'sub', name),
    path.join(oldRoot, 'other', name),
    path.join(base, 'old-profile', 'not-attachments', 'images', name),
    path.join(oldRoot, 'images'),
  ];
  for (const saved of refused) {
    assert.equal(store.normalizeAssetPath(saved), path.resolve(saved), saved);
    assert.equal(store.isManagedAssetPath(saved), false, saved);
    assert.equal(store.resolveManagedAssetRealPath(saved, { kind: 'image' }), '', saved);
  }
  assert.equal(store.normalizeAssetPath(''), '');
});

test('an old-root path naming a link inside the kind folder is refused', { skip: process.platform !== 'win32' && 'junctions are Windows-only' }, () => {
  const { oldRoot, store, imagesDir } = movedProfile('jenny-attachment-moved-link-');
  const outside = createTrackedTempDir('jenny-attachment-moved-link-outside-');
  fs.symlinkSync(outside, path.join(imagesDir, 'linked.png'), 'junction');

  assert.equal(store.resolveManagedAssetRealPath(path.join(oldRoot, 'images', 'linked.png'), { kind: 'image' }), '');
});

test('a relative saved path is never mapped to the current root', () => {
  const { store } = movedProfile('jenny-attachment-moved-relative-');
  const relative = path.join('attachments', 'images', '1700000000000_ffffffffffff.png');
  assert.equal(store.normalizeAssetPath(relative), path.resolve(relative));
});

// Row 143 S3: a video is stored as a group of files sharing one name stem in `video/`: its stills
// and its soundtrack. The first still is the group's one asset path; the store expands it.
const JPEG_STILL = jpegStill();
function videoInput(overrides = {}) {
  return {
    stills: Array.from({ length: 8 }, () => JPEG_STILL), wav: wavBytes(), displayName: 'Trip.mp4',
    durationMs: 8000, width: 1920, height: 1080, ...overrides,
  };
}

test('a video is saved as eight stills and a soundtrack under video/, named by its first still', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-video-');
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveVideoDerivatives(videoInput());
  assert.equal(saved.kind, 'video');
  assert.match(saved.id, /^video_/);
  assert.equal(saved.mimeType, 'video/mp4');
  assert.deepEqual([saved.stillCount, saved.hasSound, saved.durationMs, saved.width, saved.height], [8, true, 8000, 1920, 1080]);
  assert.equal(path.dirname(saved.assetPath), path.join(rootDir, 'video'));
  const group = store.resolveVideoGroup(saved.assetPath);
  assert.equal(group.stills.length, 8);
  assert.equal(group.stills[0], fs.realpathSync.native(saved.assetPath));
  assert.ok(group.soundPath.endsWith('_sound.wav'));
  assert.equal(fs.readdirSync(path.join(rootDir, 'video')).length, 9);
  assert.equal(saved.sizeBytes, 8 * JPEG_STILL.length + wavBytes().length);
  assert.ok(store.resolveManagedAssetRealPath(saved.assetPath, { kind: 'video' }));
  assert.equal(store.resolveManagedAssetRealPath(saved.assetPath, { kind: 'image' }), '', 'a still never passes as an image');
  assert.equal(store.resolveVideoGroup(group.soundPath), null, 'only the first still names a group');
});

test('a video with no soundtrack keeps its stills and says so', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-video-mute-');
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveVideoDerivatives(videoInput({ wav: null }));
  assert.equal(saved.hasSound, false);
  assert.equal(store.resolveVideoGroup(saved.assetPath).soundPath, '');
  assert.equal(fs.readdirSync(path.join(rootDir, 'video')).length, 8);
});

test('a bad still or soundtrack stores nothing', () => {
  for (const input of [
    videoInput({ stills: [...videoInput().stills.slice(1), Buffer.from('GIF89a')] }),
    videoInput({ stills: [...videoInput().stills.slice(1), jpegStill({ width: 4000, height: 3000 })] }),
    videoInput({ stills: [...videoInput().stills.slice(1), Buffer.from([0xff, 0xd8, 0xff, 0xd9])] }),
    videoInput({ wav: Buffer.from('OggS') }),
    videoInput({ stills: [] }),
    videoInput({ stills: Array.from({ length: 17 }, () => JPEG_STILL) }),
  ]) {
    const rootDir = createTrackedTempDir('jenny-attachment-video-bad-');
    const store = new AttachmentAssetStore({ rootDir });
    assert.throws(() => store.saveVideoDerivatives(input));
    assert.deepEqual(fs.readdirSync(path.join(rootDir, 'video')), []);
  }
});

test('deleting or pruning a video acts on its whole group', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-video-prune-');
  const store = new AttachmentAssetStore({ rootDir });
  const kept = store.saveVideoDerivatives(videoInput());
  const orphan = store.saveVideoDerivatives(videoInput());
  const pruned = store.pruneUnreferencedAssets([kept.assetPath], { minAgeMs: 0 });
  assert.equal(pruned.deletedCount, 9);
  assert.equal(store.resolveVideoGroup(kept.assetPath).stills.length, 8);
  assert.equal(fs.existsSync(orphan.assetPath), false);
  const deleted = store.deleteAssets([kept.assetPath]);
  assert.equal(deleted.deletedCount, 9);
  assert.deepEqual(fs.readdirSync(path.join(rootDir, 'video')), []);
});

test('a missing middle still breaks the group instead of shrinking it', () => {
  const rootDir = createTrackedTempDir('jenny-attachment-video-gap-');
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveVideoDerivatives(videoInput());
  fs.unlinkSync(saved.assetPath.replace(/_s01\.jpg$/, '_s03.jpg'));
  assert.equal(store.resolveVideoGroup(saved.assetPath), null);
});

test('a still is sized from its JPEG header, never decoded, and fails closed without one', () => {
  assert.deepEqual(jpegDimensions(jpegStill({ width: 768, height: 432 })), { width: 768, height: 432 });
  assert.equal(jpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), null);
  assert.equal(jpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00])), null, 'a cut header');
  assert.equal(isVideoStill(jpegStill({ width: 769, height: 10 })), false);
  assert.equal(isVideoStill(jpegStill({ width: 0, height: 10 })), false);
  const store = new AttachmentAssetStore({ rootDir: createTrackedTempDir('jenny-attachment-video-nodec-') });
  assert.throws(() => store.saveVideoDerivatives(videoInput({ stills: [jpegStill({ width: 4000, height: 3000 })] })),
    /not a supported video still/);
});

test('a group member that links outside the video folder breaks the group', { skip: fileSymlinkSkip() }, () => {
  const rootDir = createTrackedTempDir('jenny-attachment-video-link-');
  const outside = createTrackedTempDir('jenny-attachment-video-outside-');
  const store = new AttachmentAssetStore({ rootDir });
  const saved = store.saveVideoDerivatives(videoInput());
  const third = saved.assetPath.replace(/_s01\.jpg$/, '_s03.jpg');
  const target = path.join(outside, 'secret.jpg');
  fs.writeFileSync(target, JPEG_STILL);
  fs.unlinkSync(third);
  fs.symlinkSync(target, third);
  assert.equal(store.resolveVideoGroup(saved.assetPath), null);
});
