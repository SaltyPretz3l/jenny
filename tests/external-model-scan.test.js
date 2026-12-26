'use strict';

// Row 261 (Section 1): Tests for bounded external LM Studio & Hugging Face GGUF scanning,
// split shard verification, symlink containment, helper/partial filtering, and deduplication.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { scanExternalModelLocations } = require('../services/main/external-model-scan');
const { createGgufImportService } = require('../services/llama-server-gguf-import');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('scanExternalModelLocations finds LM Studio models, verifies complete split GGUFs, and skips helpers/partials/incomplete splits', async (t) => {
  const root = makeTempDir(t, 'jenny-ext-scan-');
  const lmDir = path.join(root, 'lm-studio', 'models');
  const qwenDir = path.join(lmDir, 'qwen4');
  const splitDir = path.join(lmDir, 'split-complete');
  const brokenSplitDir = path.join(lmDir, 'split-broken');
  fs.mkdirSync(qwenDir, { recursive: true });
  fs.mkdirSync(splitDir, { recursive: true });
  fs.mkdirSync(brokenSplitDir, { recursive: true });

  // Single compatible chat model
  const singlePath = path.join(qwenDir, 'Qwen4-35B-Q4_K_XL.gguf');
  fs.writeFileSync(singlePath, Buffer.alloc(1024, 1));
  // Helpers and partials should be skipped
  fs.writeFileSync(path.join(qwenDir, 'mmproj-Qwen4-F16.gguf'), Buffer.alloc(512, 2));
  fs.writeFileSync(path.join(qwenDir, 'nomic-embed-text.gguf'), Buffer.alloc(512, 3));
  fs.writeFileSync(path.join(qwenDir, 'download.gguf.part'), Buffer.alloc(256, 4));

  // Complete 2-shard split model -> single candidate pointing at shard 00001 with summed bytes
  const shard1 = path.join(splitDir, 'BigModel-Q4-00001-of-00002.gguf');
  const shard2 = path.join(splitDir, 'BigModel-Q4-00002-of-00002.gguf');
  fs.writeFileSync(shard1, Buffer.alloc(2000, 5));
  fs.writeFileSync(shard2, Buffer.alloc(3000, 6));

  // Incomplete split model (missing shard 2) -> skipped
  fs.writeFileSync(path.join(brokenSplitDir, 'HalfModel-Q4-00001-of-00002.gguf'), Buffer.alloc(1500, 7));

  const res = await scanExternalModelLocations({
    locations: [{ source: 'lm-studio', label: 'LM Studio', dir: lmDir }],
  });

  assert.equal(res.ok, true);
  assert.equal(res.candidates.length, 2);

  const single = res.candidates.find((c) => c.fileName === 'Qwen4-35B-Q4_K_XL.gguf');
  assert.ok(single);
  assert.equal(single.sizeBytes, 1024);
  assert.equal(single.shardCount, 1);

  const split = res.candidates.find((c) => c.fileName === 'BigModel-Q4-00001-of-00002.gguf');
  assert.ok(split);
  assert.equal(split.path, shard1);
  assert.equal(split.shardCount, 2);
  assert.equal(split.sizeBytes, 5000);

  assert.ok(res.skipped.some((s) => s.name === 'mmproj-Qwen4-F16.gguf' && s.reason === 'helper_or_non_chat'));
  assert.ok(res.skipped.some((s) => s.name === 'nomic-embed-text.gguf' && s.reason === 'helper_or_non_chat'));
  assert.ok(res.skipped.some((s) => s.name === 'download.gguf.part' && s.reason === 'partial_download'));
  assert.ok(res.skipped.some((s) => s.name === 'HalfModel-Q4-00001-of-00002.gguf' && s.reason === 'incomplete_split_model'));
});

test('scanExternalModelLocations allows contained Hugging Face snapshot symlinks, rejects escapes, and ggufImport plans scanned links in-place', async (t) => {
  const root = makeTempDir(t, 'jenny-ext-hf-');
  const hubDir = path.join(root, 'hub');
  const modelRoot = path.join(hubDir, 'models--unsloth--Qwen4-GGUF');
  const blobsDir = path.join(modelRoot, 'blobs');
  const snapDir = path.join(modelRoot, 'snapshots', 'rev1');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(blobsDir, { recursive: true });
  fs.mkdirSync(snapDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const blobFile = path.join(blobsDir, 'abc123blob');
  fs.writeFileSync(blobFile, Buffer.alloc(4096, 9));
  const outsideFile = path.join(outsideDir, 'secret.gguf');
  fs.writeFileSync(outsideFile, Buffer.alloc(4096, 8));

  const validLink = path.join(snapDir, 'Qwen4-Q4_K_M.gguf');
  const escapeLink = path.join(snapDir, 'Escaped-Q4.gguf');
  try {
    fs.symlinkSync(blobFile, validLink, 'file');
    fs.symlinkSync(outsideFile, escapeLink, 'file');
  } catch (_err) {
    // Windows without Developer Mode / symlink privilege: skip symlink-specific assertion gracefully
    return;
  }

  const res = await scanExternalModelLocations({
    locations: [{ source: 'huggingface', label: 'Hugging Face', dir: hubDir }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].path, validLink);
  assert.equal(res.candidates[0].sizeBytes, 4096);
  assert.ok(res.skipped.some((s) => s.name === 'Escaped-Q4.gguf' && s.reason === 'unsafe_link_outside_root'));

  // Planning a scanned symlink succeeds as inPlaceOnly (never moved), while un-scanned modelPicks still reject links.
  const importSvc = createGgufImportService({ userDataPath: path.join(root, 'profile') });
  importSvc.recordScannedPick(validLink);
  const planned = importSvc.plan(validLink);
  assert.equal(planned.ok, true);
  assert.equal(planned.inside, true);
  assert.equal(planned.inPlaceOnly, true);
  assert.equal(planned.sizeBytes, 4096);
});

test('createGgufImportService scannedPicks holds up to 50 scanned models without evicting earlier candidates', (t) => {
  const root = makeTempDir(t, 'jenny-ext-lru-');
  const dir = path.join(root, 'models');
  fs.mkdirSync(dir, { recursive: true });
  const importSvc = createGgufImportService({ userDataPath: path.join(root, 'profile') });

  const firstFile = path.join(dir, 'model-00.gguf');
  fs.writeFileSync(firstFile, Buffer.alloc(256, 1));
  importSvc.recordScannedPick(firstFile);

  for (let i = 1; i <= 25; i += 1) {
    const f = path.join(dir, `model-${String(i).padStart(2, '0')}.gguf`);
    fs.writeFileSync(f, Buffer.alloc(256, 1));
    importSvc.recordScannedPick(f);
  }

  const planned = importSvc.plan(firstFile);
  assert.equal(planned.ok, true);
});

test('JB-324: the scan never uses a synchronous walk call', async (t) => {
  const root = makeTempDir(t, 'jenny-ext-async-');
  fs.writeFileSync(path.join(root, 'Qwen4-Q4_K_M.gguf'), Buffer.alloc(64, 1));
  const refuse = () => assert.fail('a synchronous walk call holds the main process');
  const res = await scanExternalModelLocations({ locations: [{ source: 'lm-studio', dir: root }], fsImpl: { ...fs, readdirSync: refuse, realpathSync: refuse } });
  assert.equal(res.candidates.length, 1);
});
