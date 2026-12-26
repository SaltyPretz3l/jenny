'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_ENTRIES,
  createLlamaServerFitCache,
  isCacheablePlan,
} = require('../services/backend/llama-server-fit-cache');
const { TOLERANCE_MB } = require('../services/backend/vram-load-preflight');

const PLAN = Object.freeze({
  contextSize: 131_072,
  extraArgs: ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '-ngl', 'all', '--fit-target', '1024'],
  reason: 'fits',
  fittedContext: 131_072,
  gpuLayers: -1,
  marginMb: 1024,
});

function makeFiles(stats = {}) {
  const files = {
    'G:/models/a.gguf': { size: 100, mtimeMs: 1000 },
    'G:/models/mmproj.gguf': { size: 10, mtimeMs: 2000 },
    'G:/runtime/llama-server.exe': { size: 5, mtimeMs: 3000 },
    ...stats,
  };
  return {
    files,
    statImpl: async (file) => {
      if (!files[file]) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[file];
    },
  };
}

function launch(overrides = {}) {
  return {
    modelPath: 'G:/models/a.gguf',
    projectorPath: '',
    binaryPath: 'G:/runtime/llama-server.exe',
    requestedContext: 262_144,
    args: ['-ctk', 'f16'],
    totalVramMb: 32_768,
    ...overrides,
  };
}

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fit-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'llama-server-fit-cache.json');
}

test('a draft model file replaced in place misses the stored plan', async () => {
  const drafter = 'G:/models/dflash.gguf';
  const { files, statImpl } = makeFiles({ [drafter]: { size: 50, mtimeMs: 4000 } });
  const cache = createLlamaServerFitCache({ statImpl });
  const drafted = launch({ args: ['--spec-type', 'draft-dflash2', '--spec-draft-model', drafter] });
  const key = await cache.keyFor(drafted);
  assert.match(key, /^[0-9a-f]{64}$/);
  files[drafter] = { size: 90, mtimeMs: 5000 };
  assert.notEqual(await cache.keyFor(drafted), key);
});

test('a stored plan comes back for the same launch and misses for each key component', async () => {
  const { files, statImpl } = makeFiles();
  const cache = createLlamaServerFitCache({ statImpl });
  const key = await cache.keyFor(launch());
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(cache.set(key, PLAN, { freeVramMb: 30_000 }), true);
  assert.deepEqual(cache.get(key, { freeVramMb: 30_000 }), PLAN);
  assert.equal(await cache.keyFor(launch()), key, 'the key is stable');

  const variants = {
    context: launch({ requestedContext: 131_072 }),
    args: launch({ args: ['-ctk', 'q4_0'] }),
    'acceleration args': launch({ accelArgs: ['--spec-type', 'draft-mtp'] }),
    'acceleration headroom': launch({ headroomMb: 1024 }),
    'arg order': launch({ args: ['f16', '-ctk'] }),
    'total vram': launch({ totalVramMb: 24_576 }),
    'model path': launch({ modelPath: 'G:/models/b.gguf' }),
    projector: launch({ projectorPath: 'G:/models/mmproj.gguf' }),
    binary: launch({ binaryPath: 'G:/runtime/other.exe' }),
  };
  files['G:/models/b.gguf'] = { size: 100, mtimeMs: 1000 };
  files['G:/runtime/other.exe'] = { size: 5, mtimeMs: 3000 };
  for (const [name, parts] of Object.entries(variants)) {
    const other = await cache.keyFor(parts);
    assert.notEqual(other, key, `${name} changes the key`);
    assert.equal(cache.get(other, { freeVramMb: 30_000 }), null, `${name} misses`);
  }

  files['G:/models/a.gguf'] = { size: 100, mtimeMs: 1001 };
  assert.notEqual(await cache.keyFor(launch()), key, 'a changed model mtime changes the key');
  files['G:/models/a.gguf'] = { size: 101, mtimeMs: 1000 };
  assert.notEqual(await cache.keyFor(launch()), key, 'a changed model size changes the key');
  files['G:/models/a.gguf'] = { size: 100, mtimeMs: 1000 };
  files['G:/runtime/llama-server.exe'] = { size: 5, mtimeMs: 3001 };
  assert.notEqual(await cache.keyFor(launch()), key, 'a changed binary mtime changes the key');
  files['G:/runtime/llama-server.exe'] = { size: 5, mtimeMs: 3000 };
  files['G:/models/mmproj.gguf'] = { size: 10, mtimeMs: 2000 };
  const withProjector = await cache.keyFor(launch({ projectorPath: 'G:/models/mmproj.gguf' }));
  files['G:/models/mmproj.gguf'] = { size: 11, mtimeMs: 2000 };
  assert.notEqual(await cache.keyFor(launch({ projectorPath: 'G:/models/mmproj.gguf' })), withProjector, 'a changed projector size changes the key');
});

test('a file that cannot be stat-ed, or no total VRAM, means no key', async () => {
  const { statImpl } = makeFiles();
  const cache = createLlamaServerFitCache({ statImpl });
  assert.equal(await cache.keyFor(launch({ modelPath: 'G:/models/missing.gguf' })), '');
  assert.equal(await cache.keyFor(launch({ projectorPath: 'G:/models/missing-mmproj.gguf' })), '');
  assert.equal(await cache.keyFor(launch({ binaryPath: 'G:/runtime/missing.exe' })), '');
  assert.equal(await cache.keyFor(launch({ totalVramMb: 0 })), '');
  assert.equal(await cache.keyFor(launch({ totalVramMb: Number.NaN })), '');
  assert.equal(await cache.keyFor(launch({ modelPath: '' })), '');
  assert.equal(cache.get('', { freeVramMb: 30_000 }), null);
});

test('the free-VRAM floor: below the floor misses, at or above hits', async () => {
  const { statImpl } = makeFiles();
  const cache = createLlamaServerFitCache({ statImpl });
  const key = await cache.keyFor(launch());
  cache.set(key, PLAN, { freeVramMb: 30_000 });
  const floor = 30_000 - TOLERANCE_MB;
  assert.deepEqual(cache.get(key, { freeVramMb: floor }), PLAN);
  assert.deepEqual(cache.get(key, { freeVramMb: 31_000 }), PLAN, 'more free memory is fine');
  assert.equal(cache.get(key, { freeVramMb: floor - 1 }), null);
  assert.equal(cache.get(key, { freeVramMb: Number.NaN }), null);
  assert.equal(cache.get(key, {}), null);
  // The floor never goes below zero.
  cache.set(key, PLAN, { freeVramMb: 100 });
  assert.deepEqual(cache.get(key, { freeVramMb: 0 }), PLAN);
});

test('invalidate removes the entry; only plans the dry run produced are kept', async () => {
  const { statImpl } = makeFiles();
  const cache = createLlamaServerFitCache({ statImpl });
  const key = await cache.keyFor(launch());
  // A reduced context or a spill was shaped by what held the card that day: planned live every time.
  for (const reason of ['fit_failed', 'fit_unparsed', 'fit_tool_missing', 'profile_owns_placement', 'context_reduced', 'spill']) {
    assert.equal(cache.set(key, { ...PLAN, reason }, { freeVramMb: 30_000 }), false, reason);
    assert.equal(isCacheablePlan({ reason }), false);
  }
  assert.equal(cache.set(key, PLAN, { freeVramMb: Number.NaN }), false, 'no sample, no entry');
  assert.equal(cache.size(), 0);
  cache.set(key, PLAN, { freeVramMb: 30_000 });
  assert.equal(cache.invalidate(key), true);
  assert.equal(cache.get(key, { freeVramMb: 30_000 }), null);
  assert.equal(cache.invalidate(key), false);
});

test('least recently used entries are evicted beyond 32', () => {
  const cache = createLlamaServerFitCache({});
  const keys = Array.from({ length: MAX_ENTRIES + 1 }, (_unused, index) => index.toString(16).padStart(64, '0'));
  for (const key of keys.slice(0, MAX_ENTRIES)) cache.set(key, PLAN, { freeVramMb: 30_000 });
  assert.equal(cache.size(), MAX_ENTRIES);
  assert.notEqual(cache.get(keys[0], { freeVramMb: 30_000 }), null, 'the oldest entry is read, so it is now the newest');
  cache.set(keys[MAX_ENTRIES], PLAN, { freeVramMb: 30_000 });
  assert.equal(cache.size(), MAX_ENTRIES);
  assert.equal(cache.get(keys[1], { freeVramMb: 30_000 }), null, 'the least recently used entry was evicted');
  assert.notEqual(cache.get(keys[0], { freeVramMb: 30_000 }), null, 'the entry just read stays');
  assert.notEqual(cache.get(keys[MAX_ENTRIES], { freeVramMb: 30_000 }), null);
});

test('entries persist across instances, and the file holds a hash, never a path', async (t) => {
  const filePath = tempFile(t);
  const { statImpl } = makeFiles();
  const first = createLlamaServerFitCache({ filePath, statImpl });
  const key = await first.keyFor(launch({ projectorPath: 'G:/models/mmproj.gguf' }));
  first.set(key, PLAN, { freeVramMb: 30_000 });

  const raw = fs.readFileSync(filePath, 'utf8');
  const stored = JSON.parse(raw);
  assert.equal(stored.version, 1);
  assert.equal(stored.entries.length, 1);
  assert.equal(stored.entries[0].key, key);
  assert.doesNotMatch(raw, /models|runtime|gguf|llama-server\.exe/i, 'no raw path in the file');

  const second = createLlamaServerFitCache({ filePath, statImpl });
  assert.deepEqual(second.get(key, { freeVramMb: 30_000 }), PLAN);
  assert.equal(second.get(key, { freeVramMb: 1000 }), null, 'the floor survives a restart');
  second.invalidate(key);
  assert.equal(createLlamaServerFitCache({ filePath, statImpl }).size(), 0, 'an invalidation is written');
});

test('a corrupt file, an unknown version or bad entries read as an empty cache', async (t) => {
  const { statImpl } = makeFiles();
  const goodKey = 'a'.repeat(64);
  const cases = {
    corrupt: '{ not json',
    'unknown version': JSON.stringify({ version: 2, entries: [{ key: goodKey, minFreeVramMb: 0, plan: PLAN }] }),
    'no entries list': JSON.stringify({ version: 1 }),
    'bad entries only': JSON.stringify({
      version: 1,
      entries: [
        null,
        { key: 'short', minFreeVramMb: 0, plan: PLAN },
        { key: goodKey, minFreeVramMb: 'x', plan: PLAN },
        { key: goodKey, minFreeVramMb: 0, plan: { ...PLAN, extraArgs: [1] } },
        // The file feeds a server's argv: only the planner's own flags and plain values come back.
        { key: goodKey, minFreeVramMb: 0, plan: { ...PLAN, extraArgs: ['--host', '0.0.0.0'] } },
        { key: goodKey, minFreeVramMb: 0, plan: { ...PLAN, extraArgs: ['-ngl', '--log-file'] } },
        { key: goodKey, minFreeVramMb: 0, plan: { ...PLAN, extraArgs: ['-ngl'] } },
        { key: goodKey, minFreeVramMb: 0, plan: { ...PLAN, contextSize: -5 } },
      ],
    }),
  };
  for (const [name, body] of Object.entries(cases)) {
    const filePath = tempFile(t);
    fs.writeFileSync(filePath, body);
    const cache = createLlamaServerFitCache({ filePath, statImpl });
    assert.equal(cache.size(), 0, name);
    assert.equal(cache.get(goodKey, { freeVramMb: 30_000 }), null, name);
    assert.equal(cache.set(goodKey, PLAN, { freeVramMb: 30_000 }), true, `${name}: still usable`);
  }
});

test('a write failure degrades to a memory-only cache and never throws', async () => {
  const { statImpl } = makeFiles();
  let writes = 0;
  const store = {
    readWithStatus: (fallback) => ({ value: fallback }),
    write: () => { writes += 1; throw new Error('EACCES'); },
  };
  const warnings = [];
  const cache = createLlamaServerFitCache({ store, statImpl, logger: (...args) => warnings.push(args) });
  const key = await cache.keyFor(launch());
  assert.equal(cache.set(key, PLAN, { freeVramMb: 30_000 }), true);
  assert.deepEqual(cache.get(key, { freeVramMb: 30_000 }), PLAN, 'the memory mirror still serves');
  cache.invalidate(key);
  assert.equal(writes, 1, 'one failed write is not retried on every launch');
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].slice(0, 2), ['WARN', 'llama.server.fit_cache_write_failed']);

  const unreadable = createLlamaServerFitCache({
    store: { readWithStatus: () => { throw new Error('EIO'); }, write: () => {} },
  });
  assert.equal(unreadable.size(), 0);
});
