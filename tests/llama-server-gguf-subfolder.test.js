'use strict';

// new-test-file: the two files these cases belong to (llama-server-gguf-files.test.js and
// llama-server-ipc-handlers-discovery.test.js) sit at the 600-line ceiling.
//
// A model one subfolder below its model folder (a Hugging Face quant subfolder,
// row 205 S2): the launch resolver and the library scan read it the same way.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { getBridgeChannel } = require('../services/ipc-contract');
const { resolveGgufPath, resolveProjectorPath, systemMemoryShardBytes } = require('../services/llama-server-gguf-files');
const { createFirstLoadContextSource } = require('../services/llama-server-first-load-context');
const { registerLlamaServerIpcHandlers } = require('../services/main/llama-server-ipc-handlers');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { makeUserDataDir } = require('./helpers/llama-server-lifecycle-fixtures');

afterEach(async () => {
  await cleanupTrackedResources();
});

// `<userData>/models/<tag>/` holding an empty file per name.
function makeModelDir(tag, names) {
  const userDataPath = makeUserDataDir('jenny-gguf-subfolder-');
  const dir = path.join(userDataPath, 'models', tag);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  return { userDataPath, dir, repoRoot: path.join(userDataPath, 'repo') };
}

function createFakeIpcMain() {
  const invoke = new Map();
  return {
    handle(channel, handler) {
      invoke.set(channel, handler);
    },
    on() {},
    invoke,
  };
}

const invokeChannel = (methodPath) => getBridgeChannel(methodPath, 'invoke');

// A Hugging Face snapshot: the quant in its own subfolder, the projector at the repo root.
const QUANT_SHARDS = ['M-UD-Q5_K_XL-00001-of-00002.gguf', 'M-UD-Q5_K_XL-00002-of-00002.gguf'];
function makeQuantRepo(tag, { rootNames = ['mmproj-F16.gguf'], quantDir = 'UD-Q5_K_XL' } = {}) {
  const made = makeModelDir(tag, rootNames);
  fs.mkdirSync(path.join(made.dir, quantDir), { recursive: true });
  for (const name of QUANT_SHARDS) fs.writeFileSync(path.join(made.dir, quantDir, name), '');
  return made;
}

test('a quant one subfolder below its tag folder resolves and pairs the root projector', () => {
  const { userDataPath, dir, repoRoot } = makeQuantRepo('qwen-sub');

  assert.deepEqual(resolveGgufPath({ modelTag: 'qwen-sub', userDataPath, repoRoot }), {
    path: path.join(dir, 'UD-Q5_K_XL', QUANT_SHARDS[0]),
    projectorPath: path.join(dir, 'mmproj-F16.gguf'),
    reason: 'resolved',
  });
});

test('a top-level main model wins over a subfolder model', () => {
  const { userDataPath, dir, repoRoot } = makeQuantRepo('qwen-top');
  fs.writeFileSync(path.join(dir, 'Top-Q4_K_M.gguf'), '');

  const result = resolveGgufPath({ modelTag: 'qwen-top', userDataPath, repoRoot });
  assert.equal(result.path, path.join(dir, 'Top-Q4_K_M.gguf'));
});

test('a dot subfolder or a linked subfolder is never searched for a model', (t) => {
  const hidden = makeModelDir('qwen-hidden', []);
  fs.mkdirSync(path.join(hidden.dir, '.cache'));
  fs.writeFileSync(path.join(hidden.dir, '.cache', 'M-Q4_K_M.gguf'), '');
  assert.equal(resolveGgufPath({ modelTag: 'qwen-hidden', ...hidden }).reason, 'not_found');

  const linked = makeModelDir('qwen-linked', []);
  const outside = path.join(linked.userDataPath, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'M-Q4_K_M.gguf'), '');
  try {
    fs.symlinkSync(outside, path.join(linked.dir, 'quant'), 'junction');
  } catch (error) {
    t.diagnostic(`link not created: ${error.code}`);
    return;
  }
  const result = resolveGgufPath({ modelTag: 'qwen-linked', ...linked });
  assert.equal(result.reason, 'not_found');
  assert.equal(result.path, '');
});

test('a projector-only tag folder with no model below it stays not_found', () => {
  const made = makeModelDir('qwen-proj-only', ['mmproj-F16.gguf']);
  fs.mkdirSync(path.join(made.dir, 'empty'));
  assert.deepEqual(resolveGgufPath({ modelTag: 'qwen-proj-only', ...made }), {
    path: '', projectorPath: '', reason: 'not_found',
  });
});

test('resolveProjectorPath falls back to the parent folder only when the parent holds no model', () => {
  const { dir } = makeQuantRepo('qwen-parent');
  const model = path.join(dir, 'UD-Q5_K_XL', QUANT_SHARDS[0]);
  assert.equal(resolveProjectorPath({ modelPath: model }), path.join(dir, 'mmproj-F16.gguf'));

  // The parent's own model owns the parent's projector.
  fs.writeFileSync(path.join(dir, 'Other-Q4_K_M.gguf'), '');
  assert.equal(resolveProjectorPath({ modelPath: model }), '');
});

// A library root with a loose projector: it belongs to no model folder beside it.
test('resolveProjectorPath looks one level up only from a folder named for a quant', () => {
  const { dir } = makeQuantRepo('qwen-stray');
  fs.mkdirSync(path.join(dir, 'gemma'));
  fs.writeFileSync(path.join(dir, 'gemma', 'gemma-3-Q4_K_M.gguf'), '');
  assert.equal(resolveProjectorPath({ modelPath: path.join(dir, 'gemma', 'gemma-3-Q4_K_M.gguf') }), '');
});

// Hugging Face layout: shards in a quant subfolder, the projector at the folder root.
function writeQuantFolder(folder, quantDir, stem, shardBytes) {
  const dir = path.join(folder, quantDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${stem}-00001-of-00002.gguf`), 'a'.repeat(shardBytes));
  fs.writeFileSync(path.join(dir, `${stem}-00002-of-00002.gguf`), 'b'.repeat(shardBytes + 1));
  return dir;
}
async function listEntries(root, getLibraryRoots = () => []) {
  const ipc = createFakeIpcMain();
  registerLlamaServerIpcHandlers(ipc, {
    authorization: { authorize: () => true },
    getManager: () => null,
    userDataPath: path.join(root, 'user-data'),
    repoRoot: path.join(root, 'repo'),
    getLibraryRoots,
  });
  return (await ipc.invoke.get(invokeChannel('llamaServer.listLocalGgufs'))()).entries;
}

test('listLocalGgufs lists a quant one subfolder below its model folder once, with its projector', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-quant-sub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'user-data', 'models', 'qwen-sub');
  const quantDir = writeQuantFolder(folder, 'UD-Q5_K_XL', 'M-UD-Q5_K_XL', 10);
  fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf'), 'p');
  fs.mkdirSync(path.join(folder, '.cache'));
  fs.writeFileSync(path.join(folder, '.cache', 'Z-Q4_K_M.gguf'), 'z');

  assert.deepEqual(await listEntries(root), [{
    tag: 'qwen-sub',
    dir: quantDir,
    mainGguf: 'M-UD-Q5_K_XL-00001-of-00002.gguf',
    drafterGguf: '',
    mmproj: true,
    sizeBytes: 21,
    source: 'root',
  }]);
});

test('a library root lists each quant subfolder of a tag folder by file stem', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-quant-lib-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const libraryRoot = path.join(root, 'library');
  const folder = path.join(libraryRoot, 'qwen-multi');
  writeQuantFolder(folder, 'Q4_K_M', 'M-Q4_K_M', 3);
  writeQuantFolder(folder, 'UD-Q5_K_XL', 'M-UD-Q5_K_XL', 10);
  fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf'), 'p');

  const entries = await listEntries(root, () => [libraryRoot]);
  assert.deepEqual(entries.map((entry) => [entry.tag, path.basename(entry.dir), entry.sizeBytes, entry.mmproj]), [
    ['M-Q4_K_M', 'Q4_K_M', 7, true],
    ['M-UD-Q5_K_XL', 'UD-Q5_K_XL', 21, true],
  ]);

  // Two subfolders holding the same file name stay two rows with two tags.
  writeQuantFolder(folder, 'Q8_0', 'M-Q4_K_M', 4);
  const again = await listEntries(root, () => [libraryRoot]);
  assert.deepEqual(again.map((entry) => entry.tag), ['M-Q4_K_M-Q4_K_M', 'M-Q4_K_M-Q8_0', 'M-UD-Q5_K_XL']);
});

test('a top-level model is listed as before and its quant subfolders are not read', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-quant-top-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'user-data', 'models', 'qwen-top');
  writeQuantFolder(folder, 'UD-Q5_K_XL', 'M-UD-Q5_K_XL', 10);
  fs.writeFileSync(path.join(folder, 'Top-Q4_K_M.gguf'), 'top');

  assert.deepEqual(await listEntries(root), [{
    tag: 'qwen-top', dir: folder, mainGguf: 'Top-Q4_K_M.gguf', drafterGguf: '', mmproj: false, sizeBytes: 3, source: 'root',
  }]);
});

// Row 205 F9: a tiny GGUF v3 file holding only tensor infos with these names, plus padding bytes.
function tensorShard(names, padding = 0) {
  const u32 = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
  const u64 = (value) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes; };
  return Buffer.concat([
    Buffer.from('GGUF'), u32(3), u64(names.length), u64(0),
    ...names.map((name) => Buffer.concat([u64(Buffer.byteLength(name)), Buffer.from(name), u32(1), u64(8), u32(0), u64(0)])),
    Buffer.alloc(padding),
  ]);
}

test('systemMemoryShardBytes counts only a later shard that holds nothing but an embedding table', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-sysmem-shard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, bytes) => { fs.writeFileSync(path.join(dir, name), bytes); return fs.statSync(path.join(dir, name)).size; };
  const first = put('A-Q4_K_M-00001-of-00002.gguf', tensorShard(['token_embd.weight'], 40));
  const embedding = put('A-Q4_K_M-00002-of-00002.gguf', tensorShard(['per_layer_token_embd.weight'], 100));
  const weights = put('B-Q4_K_M-00002-of-00003.gguf', tensorShard(['blk.0.attn_q.weight'], 100));
  const bare = put('C-Q4_K_M-00002-of-00002.gguf', tensorShard(['token_embd.weight'], 60));
  const mixed = put('D-Q4_K_M-00002-of-00002.gguf', tensorShard(['per_layer_token_embd.weight', 'blk.0.attn_q.weight']));
  put('B-Q4_K_M-00003-of-00003.gguf', '');
  assert.ok(first > 0 && weights > 0 && mixed > 0);

  assert.equal(systemMemoryShardBytes(dir, ['A-Q4_K_M-00001-of-00002.gguf', 'A-Q4_K_M-00002-of-00002.gguf']), embedding);
  assert.ok(bare > 0);
  assert.equal(systemMemoryShardBytes(dir, ['C-Q4_K_M-00002-of-00002.gguf']), 0, 'a bare token_embd.weight may also sit on the card');
  assert.equal(systemMemoryShardBytes(dir, ['B-Q4_K_M-00002-of-00003.gguf']), 0, 'an ordinary weight shard');
  assert.equal(systemMemoryShardBytes(dir, ['D-Q4_K_M-00002-of-00002.gguf']), 0, 'embedding plus another tensor');
  assert.equal(systemMemoryShardBytes(dir, ['A-Q4_K_M-00001-of-00002.gguf']), 0, 'the first shard is never counted');
  assert.equal(systemMemoryShardBytes(dir, ['B-Q4_K_M-00003-of-00003.gguf']), 0, 'a zero-byte shard');
  assert.equal(systemMemoryShardBytes(dir, ['E-Q4_K_M-00002-of-00002.gguf']), 0, 'a missing shard');
  assert.equal(systemMemoryShardBytes(dir, ['A-Q4_K_M-00002-of-00002.gguf', 'C-Q4_K_M-00002-of-00002.gguf']), embedding, 'only the embedding table');
});

test('a scan entry carries ramBytes for an embedding-only shard and no key for an ordinary split model', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-sysmem-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'user-data', 'models');
  const writeSet = (tag, secondShardTensor) => {
    const folder = path.join(models, tag);
    fs.mkdirSync(folder, { recursive: true });
    const first = tensorShard(['token_embd.weight', 'blk.0.attn_q.weight'], 300);
    const second = tensorShard([secondShardTensor], 200);
    fs.writeFileSync(path.join(folder, `${tag}-Q4_K_M-00001-of-00002.gguf`), first);
    fs.writeFileSync(path.join(folder, `${tag}-Q4_K_M-00002-of-00002.gguf`), second);
    return { first: first.length, second: second.length };
  };
  const split = writeSet('qwen4-emb', 'per_layer_token_embd.weight');
  writeSet('plain-split', 'blk.1.attn_q.weight');

  const entries = await listEntries(root);
  const embedding = entries.find((entry) => entry.tag === 'qwen4-emb');
  assert.equal(embedding.ramBytes, split.second);
  assert.equal(embedding.sizeBytes, split.first + split.second);
  const ordinary = entries.find((entry) => entry.tag === 'plain-split');
  assert.equal(Object.hasOwn(ordinary, 'ramBytes'), false);
  assert.equal(ordinary.sizeBytes > 0, true);
});

// Row 205 D3 and C8: scan entries carry the first-load context, and a scanned file is added by its tag.
function registerScan(root, { getManager = () => null } = {}) {
  const ipc = createFakeIpcMain();
  registerLlamaServerIpcHandlers(ipc, {
    authorization: { authorize: () => true },
    getManager,
    userDataPath: path.join(root, 'user-data'),
    repoRoot: path.join(root, 'repo'),
  });
  return (methodPath, payload) => ipc.invoke.get(invokeChannel(methodPath))({}, payload);
}

test('scan entries carry the context a launch would first load them with', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-first-load-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'user-data', 'models', 'tiny');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'Tiny-9B-Q4_K_M.gguf'), 'x');
  const firstLoad = createFirstLoadContextSource({
    // 65,536 needs about 895 MB of a 1,000 MB card at 9B; 131,072 about 1,190 MB.
    getHardwareProfile: async () => ({ gpu: { type: 'cuda', vram_mb: 1000 } }),
    readHeader: () => ({ architecture: 'llama', kv: { 'general.size_label': '9B', 'llama.context_length': 262144 } }),
  });

  const call = registerScan(root, { getManager: () => ({ firstLoad }) });
  const [entry] = (await call('llamaServer.listLocalGgufs')).entries;
  assert.equal(entry.firstLoadContext, 65536);

  const [bare] = (await listEntries(root)).filter((item) => item.tag === 'tiny');
  assert.equal(Object.hasOwn(bare, 'firstLoadContext'), false, 'no manager, no choice to report');
});

test('addScannedGguf adds a scanned file by its tag and ignores a payload path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-add-scanned-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'user-data', 'models', 'qwen-add');
  fs.mkdirSync(folder, { recursive: true });
  const modelPath = path.join(folder, 'Qwen-9B-Q4_K_M.gguf');
  fs.writeFileSync(modelPath, 'model');
  const elsewhere = path.join(root, 'Downloads', 'Other-Q4_K_M.gguf');
  fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
  fs.writeFileSync(elsewhere, 'other');
  const call = registerScan(root);

  // No scan yet: the handler scans for itself.
  const added = await call('llamaServer.addScannedGguf', { tag: 'qwen-add', path: elsewhere });
  assert.equal(added.ok, true);
  assert.equal(added.inside, true);
  assert.equal(added.modelPath, modelPath);
  assert.deepEqual(added.moved, []);
  assert.deepEqual(fs.readdirSync(path.dirname(elsewhere)), ['Other-Q4_K_M.gguf'], 'the payload path is never touched');

  assert.deepEqual(await call('llamaServer.addScannedGguf', { tag: 'nope', path: elsewhere }), { ok: false, reason: 'not_found' });
  assert.deepEqual(await call('llamaServer.addScannedGguf', { path: elsewhere }), { ok: false, reason: 'invalid_tag' });
});
