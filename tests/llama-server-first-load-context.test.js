'use strict';

// new-test-file: a new surface, services/llama-server-first-load-context.js.
//
// Row 205 C2: the context a new llama-server model first loads with.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createFirstLoadContextSource,
  firstLoadContext,
  savedContextForFile,
  scanFirstLoadField,
} = require('../services/llama-server-first-load-context');

// The measured model (row 205): a 24.7 GB card shard plus an 11.5 GB embedding shard held in system memory.
const CARD_BYTES = 24_719_106_144;
const RAM_BYTES = 11_500_000_000;
const RTX_5090 = Object.freeze({ gpu: { type: 'cuda', vram_mb: 32607 } });

function headerReader({ trainedContext = 262144, sizeLabel = '35B-A3B', architecture = 'qwen4moe' } = {}) {
  const calls = [];
  const read = (modelPath) => {
    calls.push(modelPath);
    const kv = { 'general.architecture': architecture };
    if (sizeLabel) kv['general.size_label'] = sizeLabel;
    if (trainedContext) kv[`${architecture}.context_length`] = trainedContext;
    return { architecture, kv };
  };
  read.calls = calls;
  return read;
}

const measured = (overrides = {}) => ({
  modelPath: 'G:/models/Qwen4/Qwen4-UD-Q4_K_XL-00001-of-00002.gguf',
  sizeBytes: CARD_BYTES + RAM_BYTES,
  ramBytes: RAM_BYTES,
  hardware: RTX_5090,
  readHeader: headerReader(),
  ...overrides,
});

test('the measured model on its card loads at 128K, and the trained context caps the step', () => {
  assert.equal(firstLoadContext(measured()), 131072);
  assert.equal(firstLoadContext(measured({ readHeader: headerReader({ trainedContext: 40960 }) })), 32768);
  assert.equal(firstLoadContext(measured({ readHeader: headerReader({ trainedContext: 131072 }) })), 131072);
});

test('a smaller card picks a lower step', () => {
  assert.equal(firstLoadContext(measured({ hardware: { gpu: { type: 'cuda', vram_mb: 28500 } } })), 65536);
  assert.equal(firstLoadContext(measured({ hardware: { gpu: { type: 'cuda', vram_mb: 27700 } } })), 32768);
});

test('the system-memory shard is not counted against the card', () => {
  assert.equal(firstLoadContext(measured()), 131072);
  assert.equal(firstLoadContext(measured({ ramBytes: 0 })), 32768, 'the whole set on the card does not fit');
});

test('unreadable header, missing trained context, missing hardware and nothing-fits give the fallback', () => {
  const unreadable = () => { throw new Error('bad_magic'); };
  assert.equal(firstLoadContext(measured({ readHeader: unreadable })), 32768);
  assert.equal(firstLoadContext(measured({ readHeader: headerReader({ trainedContext: 0 }) })), 32768);
  assert.equal(firstLoadContext(measured({ hardware: null })), 32768);
  assert.equal(firstLoadContext(measured({ hardware: { gpu: { type: 'cpu', vram_mb: 0 } } })), 32768);
  assert.equal(firstLoadContext(measured({ hardware: { gpu: { type: 'cuda', vram_mb: 8000 } } })), 32768);
  assert.equal(firstLoadContext(measured({ hardware: { gpu: { type: 'cuda', vram_mb: 8000 } }, fallback: 16384 })), 16384);
});

test('the size class comes from the header, else the file name; an unknown size class gives the fallback', () => {
  const noLabel = headerReader({ sizeLabel: '' });
  assert.equal(firstLoadContext(measured({ readHeader: noLabel, modelPath: 'G:/m/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf' })), 131072);
  assert.equal(firstLoadContext(measured({ readHeader: noLabel, modelPath: 'G:/m/mystery-model.gguf' })), 32768);
});

test('the source reads the hardware once, sizes a model from its folder and rereads only a changed header', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-first-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modelPath = path.join(dir, 'Tiny-9B-Q4_K_M.gguf');
  fs.writeFileSync(modelPath, Buffer.alloc(64));
  let asked = 0;
  const readHeader = headerReader({ sizeLabel: '9B', trainedContext: 1_048_576 });
  const source = createFirstLoadContextSource({
    // 600 MB of runtime plus the 9B cache term: 65,536 needs about 895 MB, 131,072 about 1,190 MB.
    getHardwareProfile: async () => { asked += 1; return { gpu: { type: 'cuda', vram_mb: 1000 } }; },
    readHeader,
  });

  assert.equal(source.contextFor({ modelPath }), 32768, 'no hardware before prepare');
  await source.prepare();
  await source.prepare();
  assert.equal(asked, 1);
  assert.equal(source.contextFor({ modelPath }), 65536);
  assert.equal(source.contextFor({ modelPath }), 65536);
  assert.equal(readHeader.calls.length, 1, 'no header read without hardware, and an unchanged header is read once');

  fs.writeFileSync(modelPath, Buffer.alloc(128));
  assert.equal(source.contextFor({ modelPath }), 65536);
  assert.equal(readHeader.calls.length, 2, 'a changed file is read again');
});

test('a hardware read that fails or hangs gives the fallback and is not retried at once', async () => {
  let asked = 0;
  let clock = 0;
  const hanging = createFirstLoadContextSource({
    getHardwareProfile: () => { asked += 1; return new Promise(() => {}); },
    timeoutMs: 10,
    retryMs: 1000,
    now: () => clock,
    readHeader: headerReader(),
  });
  await hanging.prepare();
  assert.equal(hanging.contextFor(measured()), 32768);
  await hanging.prepare();
  assert.equal(asked, 1, 'inside the retry window');
  clock = 2000;
  await hanging.prepare();
  assert.equal(asked, 2);

  const failing = createFirstLoadContextSource({
    getHardwareProfile: async () => { throw new Error('sidecar down'); },
    readHeader: headerReader(),
  });
  await failing.prepare();
  assert.equal(failing.contextFor(measured()), 32768);
});

const STAT_ONLY = { statSync: () => ({ size: 1, mtimeMs: 1 }) };

test('a slow hardware answer is kept for the next launch, and "not ready yet" is asked again at once', async () => {
  let release;
  let clock = 0;
  const slow = createFirstLoadContextSource({
    getHardwareProfile: () => new Promise((resolve) => { release = resolve; }),
    timeoutMs: 10,
    retryMs: 1000,
    now: () => clock,
    readHeader: headerReader(),
    fsImpl: STAT_ONLY,
  });
  await slow.prepare();
  assert.equal(slow.contextFor(measured()), 32768, 'timed out: the fallback');
  release(RTX_5090);
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(slow.contextFor(measured()), 32768, 'the late answer is used');

  let asked = 0;
  const notReady = createFirstLoadContextSource({
    getHardwareProfile: async () => { asked += 1; return asked < 2 ? null : RTX_5090; },
    retryMs: 60_000,
    now: () => clock,
    readHeader: headerReader(),
    fsImpl: STAT_ONLY,
  });
  await notReady.prepare();
  await notReady.prepare();
  assert.equal(asked, 2, 'a sidecar that was not ready is asked again without waiting out the retry window');
  assert.notEqual(notReady.contextFor(measured()), 32768);
});

test('the scan shows the saved context of the model a file is saved as, else the first-load choice', () => {
  const modelPath = path.join(os.tmpdir(), 'Models', 'Qwen4-35B-A3B-Q4_K_M.gguf');
  const config = (byModel) => ({
    getLocalEngines: () => ({ openaiCompatible: { managed: { perModel: {
      a: { engine: 'llama-server', tag: 'qwen4-35b-a3b-q4_k_m', modelPath: process.platform === 'win32' ? modelPath.toUpperCase() : modelPath },
      b: { engine: 'ollama', tag: 'other', modelPath },
    } } } }),
    getState: () => ({ compactionTuning: { contextLengthByModel: byModel } }),
  });
  assert.equal(savedContextForFile(config({ 'qwen4-35b-a3b-q4_k_m': 262144 }), modelPath), 262144);
  assert.equal(savedContextForFile(config({ 'qwen4-35b-a3b-q4_k_m': 12 }), modelPath), 0, 'out of bounds, as the launch treats it');
  assert.equal(savedContextForFile(config({ other: 65536 }), modelPath), 0);
  assert.equal(savedContextForFile(config({}), path.join(os.tmpdir(), 'elsewhere.gguf')), 0);
  assert.equal(savedContextForFile(null, modelPath), 0);
  const dir = path.dirname(modelPath);
  const main = path.basename(modelPath);
  const manager = { firstLoad: { contextFor: () => 131072, shownFor: () => 262144 } };
  assert.deepEqual(scanFirstLoadField(manager, dir, main, { sizeBytes: 1 }), { firstLoadContext: 262144 });
  assert.deepEqual(scanFirstLoadField({ firstLoad: { contextFor: () => 131072 } }, dir, main, { sizeBytes: 1 }), { firstLoadContext: 131072 });
});

// Row 205 follow-up: the card reading is remembered across launches, so the first launch after boot
// does not wait for a sidecar that is not up yet.
const REMEMBERED = Object.freeze({
  version: 1,
  card: { gpuType: 'cuda', vramMb: 32607, unifiedMemoryMb: 0, memoryArchitecture: '', budgetMb: 0, totalMemoryMb: 65536 },
});

function memoryStore(value = null) {
  const store = { value, writes: [], read: () => store.value, write: (next) => { store.writes.push(next); store.value = next; } };
  return store;
}

const sourceWith = (store, overrides = {}) => createFirstLoadContextSource({
  getHardwareProfile: () => new Promise(() => {}), store, timeoutMs: 20, readHeader: headerReader(), fsImpl: STAT_ONLY, ...overrides,
});

test('a remembered card gives the larger context at once, prepare does not wait, and the live reading replaces it', async () => {
  let release;
  const store = memoryStore(REMEMBERED);
  const source = sourceWith(store, {
    getHardwareProfile: () => new Promise((resolve) => { release = resolve; }), timeoutMs: 5000,
  });
  assert.equal(source.contextFor(measured()), 131072, 'before any live read');
  const outcome = await Promise.race([source.prepare().then(() => 'returned'), new Promise((resolve) => setTimeout(resolve, 500, 'waited'))]);
  assert.equal(outcome, 'returned');
  assert.equal(source.contextFor(measured()), 131072);
  release({ gpu: { type: 'cuda', vram_mb: 28500 }, memory: { total_mb: 65536 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.contextFor(measured()), 65536, 'the live card replaces the remembered one');
  assert.equal(store.writes.length, 1);
  assert.equal(store.writes[0].card.vramMb, 28500);
});

test('a live reading equal to the remembered one is not written again', async () => {
  const store = memoryStore(REMEMBERED);
  const source = sourceWith(store, {
    getHardwareProfile: async () => ({ gpu: { type: 'CUDA', vram_mb: 32607.4, name: 'RTX 5090' }, memory: { total_mb: 65536 } }),
  });
  await source.prepare();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.contextFor(measured()), 131072);
  assert.equal(store.writes.length, 0);
});

test('only the card fields are written: no device name, serial or other profile data', async () => {
  const store = memoryStore();
  const source = sourceWith(store, {
    getHardwareProfile: async () => ({
      gpu: { type: 'cuda', vram_mb: 32607, unified_memory_mb: 0, memory_architecture: 'discrete', name: 'NVIDIA GeForce RTX 5090', serial: 'GPU-1234', driver: '580.1' },
      memory: { total_mb: 65536, available_mb: 1000 },
      hostname: 'owner-pc', budgetMb: 30000,
    }),
  });
  assert.equal(source.contextFor(measured()), 32768, 'nothing remembered, nothing live yet');
  await source.prepare();
  assert.deepEqual(store.writes, [{
    version: 1,
    card: { gpuType: 'cuda', vramMb: 32607, unifiedMemoryMb: 0, memoryArchitecture: '', budgetMb: 30000, totalMemoryMb: 65536 },
  }]);
  assert.equal(Object.keys(store.writes[0].card).length, 6);
});

test('a corrupt, oversized or wrong-version remembered card is ignored', async () => {
  const card = REMEMBERED.card;
  const bad = [
    'text', 42, [], { version: 2, card }, { version: 1 }, { version: 1, card: null },
    { version: 1, card: { ...card, vramMb: 1e12 } }, { version: 1, card: { ...card, vramMb: -5 } },
    { version: 1, card: { ...card, vramMb: '32607' } }, { version: 1, card: { ...card, totalMemoryMb: Number.NaN } },
    { version: 1, card: { ...card, gpuType: 'x'.repeat(100) } }, { version: 1, card: { ...card, memoryArchitecture: 'whatever' } },
  ];
  for (const value of bad) {
    const source = sourceWith(memoryStore(value));
    assert.equal(source.contextFor(measured()), 32768, JSON.stringify(value));
    await source.prepare();
    assert.equal(source.contextFor(measured()), 32768, `${JSON.stringify(value)} after a hardware read that never answers`);
  }
  const throwing = sourceWith({ read: () => { throw new Error('disk'); }, write: () => { throw new Error('disk'); } });
  assert.equal(throwing.contextFor(measured()), 32768);
});

test('with nothing remembered the launch waits for the hardware as before, and a failing store changes nothing', async () => {
  let asked = 0;
  const source = sourceWith(memoryStore(), {
    getHardwareProfile: async () => { asked += 1; return RTX_5090; }, store: { read: () => null, write: () => { throw new Error('read-only'); } },
  });
  assert.equal(source.contextFor(measured()), 32768);
  await source.prepare();
  assert.equal(asked, 1);
  assert.equal(source.contextFor(measured()), 131072);
});

function writeTinyGguf(file, pairs) {
  const str = (text) => { const bytes = Buffer.from(text); const head = Buffer.alloc(8); head.writeBigUInt64LE(BigInt(bytes.length)); return Buffer.concat([head, bytes]); };
  const u32 = (number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(number); return bytes; };
  const count = Buffer.alloc(8);
  count.writeBigUInt64LE(BigInt(pairs.length));
  const body = pairs.map(([key, value]) => Buffer.concat([str(key), typeof value === 'string' ? Buffer.concat([u32(8), str(value)]) : Buffer.concat([u32(4), u32(value)])]));
  fs.writeFileSync(file, Buffer.concat([Buffer.from('GGUF'), u32(3), Buffer.alloc(8), count, ...body]));
}

test('the main-process source keeps the card in the user-data folder and uses it when the sidecar is not ready', async (t) => {
  const { firstLoadSourceFor, createCardFileStore } = require('../services/llama-server-first-load-context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modelPath = path.join(dir, 'Tiny-9B-Q4_K_M.gguf');
  writeTinyGguf(modelPath, [['general.architecture', 'qwen4'], ['general.size_label', '9B'], ['qwen4.context_length', 1_048_576]]);
  const model = { modelPath, sizeBytes: 5_000_000_000 };
  const ready = { sidecarManager: { getStatus: () => ({ phase: 'ready' }) }, sidecarClient: { hardwareProfile: async () => RTX_5090 } };
  const first = firstLoadSourceFor(() => ready, () => dir);
  await first.prepare();
  const cardFile = path.join(dir, 'llama-server-card.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(cardFile, 'utf8')).card.vramMb, 32607);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'written by rename, no temp left');
  const expected = first.contextFor(model);
  assert.ok(expected > 32768);

  const booting = firstLoadSourceFor(() => ({ sidecarManager: { getStatus: () => ({ phase: 'starting' }) } }), () => dir);
  await booting.prepare();
  assert.equal(booting.contextFor(model), expected, 'the remembered card, with the sidecar still starting');

  fs.writeFileSync(cardFile, JSON.stringify({ version: 2, card: REMEMBERED.card }));
  assert.equal(createCardFileStore(() => cardFile).read()?.version, 2, 'the store reads; the source rejects the version');
  const wrong = firstLoadSourceFor(() => null, () => dir);
  await wrong.prepare();
  assert.equal(wrong.contextFor(model), 32768);
  fs.writeFileSync(cardFile, `${JSON.stringify(REMEMBERED)}${' '.repeat(5000)}`);
  assert.equal(createCardFileStore(() => cardFile).read(), null, 'a file over the bound is ignored');
  fs.writeFileSync(cardFile, '{not json');
  assert.equal(createCardFileStore(() => cardFile).read(), null);
});
