'use strict';

// new-test-file: services/hf-gguf-repo.js is a new surface (row 205 C3, a Hugging Face repo's GGUF versions).

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseHfAddress, createHfGgufRepoLister, CONTEXT_STEPS } = require('../services/hf-gguf-repo');

const GB = 1000 * 1000 * 1000;
const MIB = 1024 * 1024;
const SHA = (n) => String(n % 10).repeat(64);

function integer(value, bytes = 4) {
  const buffer = Buffer.alloc(bytes);
  if (bytes === 8) buffer.writeBigUInt64LE(BigInt(value));
  else buffer.writeUInt32LE(value);
  return buffer;
}

function str(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([integer(bytes.length, 8), bytes]);
}

// A GGUF v3 prefix: string and uint32 keys, then tensor infos.
function gguf({ kv = [], tensors = [] } = {}) {
  const pairs = kv.map(([key, val]) => (typeof val === 'string'
    ? Buffer.concat([str(key), integer(8), str(val)])
    : Buffer.concat([str(key), integer(4), integer(val)])));
  const infos = tensors.map((name, index) => Buffer.concat([
    str(name), integer(2), integer(64, 8), integer(32, 8), integer(1), integer(index * 4096, 8),
  ]));
  return Buffer.concat([Buffer.from('GGUF'), integer(3), integer(tensors.length, 8), integer(kv.length, 8), ...pairs, ...infos]);
}

function reply(status, body = Buffer.alloc(0), headers = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const lower = Object.fromEntries(Object.entries(headers).map(([key, val]) => [key.toLowerCase(), String(val)]));
  return {
    status,
    headers: { get: (name) => (Object.hasOwn(lower, name.toLowerCase()) ? lower[name.toLowerCase()] : null) },
    body: {
      async* [Symbol.asyncIterator]() {
        for (let offset = 0; offset < buffer.length; offset += 4096) yield buffer.subarray(offset, offset + 4096);
      },
      cancel: async () => {},
    },
  };
}

const lfs = (path, size, n) => ({ type: 'file', path, size, oid: 'f'.repeat(40), lfs: { oid: SHA(n), size, pointerSize: 134 } });

const QWEN_TREE = [
  { type: 'file', path: 'README.md', size: 2000, oid: 'a'.repeat(40) },
  { type: 'directory', path: 'UD-Q4_K_XL', size: 0, oid: 'b'.repeat(40) },
  lfs('UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 20 * GB, 1),
  lfs('UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 10 * GB, 2),
  lfs('Q8_0/Qwen4-35B-A3B-Q8_0-00001-of-00002.gguf', 35 * GB, 3),
  lfs('Q8_0/Qwen4-35B-A3B-Q8_0-00002-of-00002.gguf', 11 * GB, 4),
  lfs('Qwen4-35B-A3B-Q2_K.gguf', 12 * GB, 5),
  lfs('Q6_K/Qwen4-35B-A3B-Q6_K-00001-of-00003.gguf', 15 * GB, 6), // an incomplete set
  lfs('mmproj-F16.gguf', 1 * GB, 7),
  lfs('mmproj-F32.gguf', 2 * GB, 8),
];

const HEADER = gguf({ kv: [['general.architecture', 'qwen4'], ['qwen4.context_length', 1048576]] });
const EMBEDDING_ONLY = gguf({ kv: [['split.no', 1]], tensors: ['per_layer_token_embd.weight'] });
const MIXED = gguf({ kv: [['split.no', 1]], tensors: ['per_layer_token_embd.weight', 'blk.40.ffn_up.weight'] });

const TREE_URL = (repo, revision = 'main') => `https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=true`;
const INFO_URL = (repo) => `https://huggingface.co/api/models/${repo}?expand%5B%5D=sha`;
const COMMIT = 'c0ffee0123456789abcdef0123456789abcdef01';

// A fetch stub: the tree for the repo, and Range reads served from `files` by repo path. `infoSha` is what the
// model-info request reports (null: the request is a 404); the tree and the files are served at `revision`.
function stubFetch({
  tree = QWEN_TREE, treeReply = null, files = {}, repo = 'unsloth/Qwen4-35B-A3B-GGUF', onRange,
  infoSha = null, infoReply = null, revision = 'main',
} = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url) === INFO_URL(repo)) {
      if (infoReply) return infoReply();
      return infoSha ? reply(200, { id: repo, sha: infoSha }) : reply(404);
    }
    if (String(url) === TREE_URL(repo, revision)) return treeReply ? treeReply() : reply(200, tree);
    const prefix = `https://huggingface.co/${repo}/resolve/${revision}/`;
    if (String(url).startsWith(prefix)) {
      const file = decodeURIComponent(String(url).slice(prefix.length));
      if (onRange) return onRange(file, options);
      return Object.hasOwn(files, file) ? reply(206, files[file]) : reply(404);
    }
    return reply(404);
  };
  return { fetchImpl, calls };
}

const QWEN_FILES = {
  'Qwen4-35B-A3B-Q2_K.gguf': HEADER,
  'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf': EMBEDDING_ONLY,
  'Q8_0/Qwen4-35B-A3B-Q8_0-00002-of-00002.gguf': MIXED,
};

// Need = card bytes in MiB plus 1 MiB per 1K of context: easy to reason about.
const estimateModelFit = ({ sizeBytes, contextLength }) => ({ vramRequiredMb: Math.round(sizeBytes / MIB + contextLength / 1024) });
const largestContextThatFits = ({ sizeBytes, budgetMb, ceiling, steps }) => steps
  .filter((step) => step <= ceiling && estimateModelFit({ sizeBytes, contextLength: step }).vramRequiredMb <= budgetMb)
  .reduce((best, step) => Math.max(best, step), 0);

function lister(overrides = {}) {
  return createHfGgufRepoLister({
    getHardware: async () => ({ gpu: { type: 'cuda', vram_mb: 32768 }, memory: { total_mb: 65536 } }),
    estimateModelFit, largestContextThatFits, ...overrides,
  });
}

test('parseHfAddress accepts the host, scheme, suffix and bare forms', () => {
  const repo = 'unsloth/Qwen4-35B-A3B-GGUF';
  for (const text of [
    'hf.co/unsloth/Qwen4-35B-A3B-GGUF', 'huggingface.co/unsloth/Qwen4-35B-A3B-GGUF',
    'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF', 'http://hf.co/unsloth/Qwen4-35B-A3B-GGUF/',
    'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main', '  HTTPS://hf.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main/  ',
  ]) assert.deepEqual(parseHfAddress(text), { repo, explicit: true }, text);
  assert.deepEqual(parseHfAddress('unsloth/Qwen4-35B-A3B-GGUF'), { repo, explicit: false });
  assert.deepEqual(parseHfAddress('a.b_c/d-e.f'), { repo: 'a.b_c/d-e.f', explicit: false });
});

test('parseHfAddress rejects tags, other hosts, unsafe characters and long names', () => {
  for (const text of [
    '', '   ', 'qwen3:8b', 'hf.co/unsloth/Qwen4:latest', 'https://hf.co:443/a/b', 'hf.co/a b/c', 'a/b c', 'a b/c',
    'https://example.com/a/b', 'example.com/a/b', 'hf.co/a', 'hf.co/a/b/c', 'a/b/c', 'a', '../b', 'a/..', './b',
    'hf.co/a/b/tree/dev', 'hf.co/a/b?x=1', 'hf.co/a/b#x', 'a\\b', 'a/b%2f', 'ftp://hf.co/a/b', 'https://a/b',
    `${'o'.repeat(97)}/r`, `o/${'r'.repeat(97)}`, null, 42, {},
  ]) assert.equal(parseHfAddress(text), null, String(text));
  assert.deepEqual(parseHfAddress(`${'o'.repeat(96)}/${'r'.repeat(96)}`)?.explicit, false);
});

test('a split repo lists each quant once with the vision file, the system-memory shard and the fit', async () => {
  const { fetchImpl, calls } = stubFetch({ files: QWEN_FILES });
  const result = await lister({ fetchImpl }).list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(result.ok, true);
  assert.equal(result.repo, 'unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(result.hasProjector, true);
  assert.equal(result.trainedContext, 1048576);
  assert.equal(result.referenceContext, 262144);
  assert.equal(result.budgetMb, 32768);
  assert.deepEqual(result.versions.map((version) => version.id), ['Q2_K', 'UD-Q4_K_XL', 'Q8_0']);
  const [q2, q4, q8] = result.versions;
  // The F16 projector is the vision file each version carries.
  assert.equal(q2.downloadBytes, 13 * GB);
  assert.equal(q4.downloadBytes, 31 * GB);
  assert.deepEqual([q4.cardBytes, q4.ramBytes], [20 * GB, 10 * GB]);
  assert.deepEqual([q8.cardBytes, q8.ramBytes], [46 * GB, 0], 'a shard with more than the embedding table stays on the card');
  assert.deepEqual([q2.cardBytes, q2.ramBytes], [12 * GB, 0]);
  assert.equal(q4.needMb, Math.round(20 * GB / MIB + 256));
  assert.equal(q4.fitsAtReference, true);
  assert.equal(q4.fitsUpTo, 1048576, '19,073 MiB of weights plus 1 GiB of context fits a 32 GiB card');
  assert.equal(q8.fitsAtReference, false);
  assert.equal(q8.fitsUpTo, 0);
  assert.deepEqual(CONTEXT_STEPS, [8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576]);
  for (const version of result.versions) {
    assert.deepEqual(Object.keys(version).sort(),
      ['cardBytes', 'downloadBytes', 'fitsAtReference', 'fitsUpTo', 'id', 'needMb', 'ramBytes'], 'no URL, path or hash reaches the renderer');
  }
  // Only later shards are probed, and the smallest version's first shard for the header.
  const ranged = calls.filter((call) => call.options.headers?.Range).map((call) => [decodeURIComponent(call.url.split('/resolve/main/')[1]), call.options.headers.Range]);
  assert.deepEqual(ranged.sort(), [
    ['Q8_0/Qwen4-35B-A3B-Q8_0-00002-of-00002.gguf', 'bytes=0-65535'],
    ['Qwen4-35B-A3B-Q2_K.gguf', 'bytes=0-1048575'],
    ['UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 'bytes=0-65535'],
  ]);
});

test('every request goes to https://huggingface.co/ with no Authorization header', async () => {
  const { fetchImpl, calls } = stubFetch({ files: QWEN_FILES });
  await lister({ fetchImpl }).list('hf.co/unsloth/Qwen4-35B-A3B-GGUF');
  assert.ok(calls.length >= 4);
  for (const call of calls) {
    assert.ok(call.url.startsWith('https://huggingface.co/'), call.url);
    const headers = call.options.headers || {};
    assert.equal(Object.keys(headers).some((key) => key.toLowerCase() === 'authorization'), false);
    assert.equal(call.options.credentials === 'include', false);
    assert.ok(call.options.signal, 'every request can time out');
  }
});

test('an unreadable header falls back to a 32K reference and unknown shards count as on the card', async () => {
  const { fetchImpl } = stubFetch({ files: {} });
  const result = await lister({ fetchImpl }).list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(result.trainedContext, 0);
  assert.equal(result.referenceContext, 32768);
  const q4 = result.versions.find((version) => version.id === 'UD-Q4_K_XL');
  assert.deepEqual([q4.cardBytes, q4.ramBytes], [30 * GB, 0]);
});

test('single-file versions in the repo root, sorted by size and capped at 32', async () => {
  const tree = Array.from({ length: 40 }, (_, index) => lfs(`Model-7B-v${index}-Q4_K_M.gguf`, (40 - index) * GB, index));
  const { fetchImpl } = stubFetch({ tree, repo: 'someone/Model-7B-GGUF' });
  const result = await lister({ fetchImpl }).list('someone/Model-7B-GGUF');
  assert.equal(result.ok, true);
  assert.equal(result.hasProjector, false);
  assert.equal(result.versions.length, 32);
  const sizes = result.versions.map((version) => version.downloadBytes);
  assert.deepEqual(sizes, [...sizes].sort((a, b) => a - b));
  assert.equal(sizes[0], 1 * GB);
  assert.equal(new Set(result.versions.map((version) => version.id)).size, 32, 'ids are unique');
  for (const version of result.versions) assert.match(version.id, /^[A-Za-z0-9._-]{1,96}$/);
});

test('names with traversal, a backslash, too many folders or an unsafe character are dropped', async () => {
  const tree = [
    lfs('../evil-Q4_K_M.gguf', GB, 1), lfs('a/../b-Q4_K_M.gguf', GB, 2), lfs('sub\\evil-Q5_K_M.gguf', GB, 3),
    lfs('a/b/deep-Q6_K.gguf', GB, 4), lfs('bad:name-Q8_0.gguf', GB, 5), lfs('CON.gguf', GB, 6),
    lfs('.hidden-Q3_K.gguf', GB, 7), lfs('ok-Q4_0.gguf', 2 * GB, 8), lfs('notgguf.bin', GB, 9),
    { type: 'file', path: 'nosize-Q2_K.gguf', oid: 'c'.repeat(40) },
  ];
  const { fetchImpl } = stubFetch({ tree, repo: 'o/r' });
  const result = await lister({ fetchImpl }).list('o/r');
  assert.deepEqual(result.versions.map((version) => version.id), ['Q4_0']);
});

test('HTTP and body failures map to gated, not_found, network, not_gguf and too_large', async () => {
  const cases = [
    [() => reply(401), 'not_found'], [() => reply(403), 'gated'], [() => reply(404), 'not_found'],
    [() => reply(500), 'network'], [() => reply(200, 'not json'), 'network'], [() => reply(200, { files: [] }), 'network'],
    [() => { throw new Error('offline'); }, 'network'],
    [() => reply(200, [{ type: 'file', path: 'README.md', size: 10, oid: 'a'.repeat(40) }]), 'not_gguf'],
    [() => reply(200, Buffer.alloc(9 * MIB, 0x20)), 'too_large'],
    [() => reply(200, [], { 'content-length': String(64 * MIB) }), 'too_large'],
    [() => reply(200, [], { link: '<https://huggingface.co/api/models/o/r/tree/main?cursor=x>; rel="next"' }), 'too_large'],
    [() => reply(200, Array.from({ length: 6000 }, (_, index) => ({ type: 'file', path: `f${index}`, size: 1 }))), 'too_large'],
  ];
  for (const [treeReply, reason] of cases) {
    const { fetchImpl } = stubFetch({ treeReply, repo: 'o/r' });
    assert.deepEqual(await lister({ fetchImpl }).list('o/r'), { ok: false, reason }, reason);
  }
});

test('an anonymous 401 for a missing repo is not_found; X-Error-Code GatedRepo and a bare 403 are gated', async () => {
  const cases = [
    [() => reply(401, {}, { 'x-error-code': 'RepoNotFound' }), 'not_found'],
    [() => reply(403, {}, { 'X-Error-Code': 'RepoNotFound' }), 'not_found'],
    [() => reply(401, {}, { 'x-error-code': 'GatedRepo' }), 'gated'],
    [() => reply(403, {}, { 'x-error-code': 'GatedRepo' }), 'gated'],
    [() => reply(401, {}, { 'x-error-code': 'Other' }), 'not_found'],
  ];
  for (const [treeReply, reason] of cases) {
    const { fetchImpl } = stubFetch({ treeReply, repo: 'o/r' });
    assert.deepEqual(await lister({ fetchImpl }).list('o/r'), { ok: false, reason }, reason);
  }
});

test('Local only and an invalid repo make no request at all', async () => {
  const { fetchImpl, calls } = stubFetch({ files: QWEN_FILES });
  assert.deepEqual(await lister({ fetchImpl, isLocalOnly: () => true }).list('unsloth/Qwen4-35B-A3B-GGUF'),
    { ok: false, reason: 'local_only' });
  assert.deepEqual(await lister({ fetchImpl }).list('qwen3:8b'), { ok: false, reason: 'invalid_repo' });
  assert.deepEqual(await lister({ fetchImpl }).list({ repo: 'a/b' }), { ok: false, reason: 'invalid_repo' });
  assert.equal(calls.length, 0);
});

test('the main process keeps the listing with names, sizes and hashes for a bounded time', async () => {
  let clock = 1000;
  const { fetchImpl } = stubFetch({ files: QWEN_FILES });
  const repos = lister({ fetchImpl, now: () => clock, ttlMs: 60_000 });
  assert.equal(repos.listing('unsloth/Qwen4-35B-A3B-GGUF'), null);
  await repos.list('unsloth/Qwen4-35B-A3B-GGUF');
  const kept = repos.listing('hf.co/unsloth/Qwen4-35B-A3B-GGUF');
  const q4 = kept.versions.find((version) => version.id === 'UD-Q4_K_XL');
  assert.deepEqual(q4.files.map((file) => [file.path, file.name, file.bytes, file.sha256]), [
    ['UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 20 * GB, SHA(1)],
    ['UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 10 * GB, SHA(2)],
    ['mmproj-F16.gguf', 'mmproj-F16.gguf', 1 * GB, SHA(7)],
  ]);
  clock += 61_000;
  assert.equal(repos.listing('unsloth/Qwen4-35B-A3B-GGUF'), null, 'an old listing is not used');
});

test('a Range probe follows a redirect only to a Hugging Face storage host', async () => {
  const seen = [];
  const onRange = (file, options) => {
    if (file.endsWith('00002-of-00002.gguf') && file.startsWith('UD-')) {
      return reply(302, '', { location: 'https://cas-bridge.xethub.hf.co/x?sig=1' });
    }
    if (file.startsWith('Q8_0/') && file.endsWith('00002-of-00002.gguf')) return reply(302, '', { location: 'https://evil.example/x' });
    return file === 'Qwen4-35B-A3B-Q2_K.gguf' ? reply(206, HEADER) : reply(404);
  };
  const base = stubFetch({ onRange });
  const fetchImpl = async (url, options = {}) => {
    seen.push(String(url));
    if (String(url).startsWith('https://cas-bridge.xethub.hf.co/')) {
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Range, 'bytes=0-65535');
      return reply(206, EMBEDDING_ONLY);
    }
    assert.ok(String(url).startsWith('https://huggingface.co/'), 'the evil host is never contacted');
    return base.fetchImpl(url, options);
  };
  const result = await lister({ fetchImpl }).list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(result.versions.find((version) => version.id === 'UD-Q4_K_XL').ramBytes, 10 * GB);
  assert.equal(result.versions.find((version) => version.id === 'Q8_0').ramBytes, 0);
  assert.equal(seen.some((url) => url.includes('evil')), false);
});

test('probes past the overall deadline report unknowns as 0 and the listing still answers', async () => {
  const onRange = (file, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const { fetchImpl } = stubFetch({ onRange });
  const started = Date.now();
  const result = await lister({ fetchImpl, probeDeadlineMs: 50 }).list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.ok, true);
  assert.equal(result.trainedContext, 0);
  assert.ok(result.versions.every((version) => version.ramBytes === 0));
});

test('unknown hardware gives a zero budget and nothing fits', async () => {
  const { fetchImpl } = stubFetch({ files: QWEN_FILES });
  const result = await lister({ fetchImpl, getHardware: async () => null }).list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(result.budgetMb, 0);
  assert.ok(result.versions.every((version) => version.fitsUpTo === 0 && version.fitsAtReference === false));
  const metal = await lister({ fetchImpl, getHardware: async () => ({ gpu: { type: 'metal', unified_memory_mb: 65536 } }) })
    .list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(metal.budgetMb, 32768, 'unified memory gives half, as the Library computes it');
});

const rangedFiles = (calls, revision = 'main') => calls.filter((call) => call.options.headers?.Range)
  .map((call) => decodeURIComponent(call.url.split(`/resolve/${revision}/`)[1]));

test('the listing is pinned to the commit the model-info request reports, for the tree, the probes and the kept record', async () => {
  const { fetchImpl, calls } = stubFetch({ files: QWEN_FILES, infoSha: COMMIT, revision: COMMIT });
  const repos = lister({ fetchImpl });
  const result = await repos.list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(result.ok, true);
  assert.equal(result.versions.find((version) => version.id === 'UD-Q4_K_XL').ramBytes, 10 * GB);
  assert.equal(calls.some((call) => call.url.includes('/resolve/main/') || call.url.includes('/tree/main')), false,
    'nothing is read from the moving branch');
  assert.ok(rangedFiles(calls, COMMIT).length >= 3);
  assert.equal(repos.listing('unsloth/Qwen4-35B-A3B-GGUF').revision, COMMIT);
  assert.equal(Object.keys(result).includes('revision'), false, 'the renderer result keeps its fields');
});

test('an unreadable or invalid commit id is not used: the listing falls back to main and still works', async () => {
  const unreadable = [
    () => reply(500), () => { throw new Error('offline'); }, () => reply(200, 'not json'), () => reply(200, { id: 'x' }),
    () => reply(200, { sha: 42 }), () => reply(200, { sha: 'c0ffee' }), () => reply(200, { sha: COMMIT.toUpperCase() }),
    () => reply(200, { sha: `${COMMIT}0` }), () => reply(200, { sha: '../main' }),
  ];
  for (const infoReply of unreadable) {
    const { fetchImpl, calls } = stubFetch({ files: QWEN_FILES, infoReply });
    const repos = lister({ fetchImpl });
    const result = await repos.list('unsloth/Qwen4-35B-A3B-GGUF');
    assert.equal(result.ok, true);
    assert.equal(repos.listing('unsloth/Qwen4-35B-A3B-GGUF').revision, 'main');
    assert.ok(rangedFiles(calls).length >= 3);
    assert.equal(calls.some((call) => call.url.includes('0123456789abcdef') || call.url.includes('/tree/..')), false);
  }
});

test('every later shard is read, as the local scan does: the embedding table need not be the second shard', async () => {
  const shard = (index) => `Big/Big-35B-Q8_0-0000${index}-of-00005.gguf`;
  const tree = [1, 2, 3, 4, 5].map((index) => lfs(shard(index), 10 * GB + index, index));
  const files = { [shard(1)]: HEADER, [shard(2)]: MIXED, [shard(3)]: EMBEDDING_ONLY };
  const { fetchImpl, calls } = stubFetch({ tree, files, repo: 'o/big' });
  const result = await lister({ fetchImpl }).list('o/big');
  assert.equal(rangedFiles(calls).length, 1 + 4);
  assert.equal(result.versions[0].ramBytes, 10 * GB + 3, 'the table in shard 3 is found behind a weights shard');
  const second = stubFetch({ tree, files: { ...files, [shard(2)]: EMBEDDING_ONLY, [shard(3)]: MIXED }, repo: 'o/big' });
  const again = await lister({ fetchImpl: second.fetchImpl }).list('o/big');
  assert.equal(rangedFiles(second.calls).length, 1 + 4);
  assert.equal(again.versions[0].ramBytes, 10 * GB + 2);
});

test('versions whose later shards have identical sizes share one probe answer (by size: an estimate)', async () => {
  const quants = ['Q4_K_M', 'Q5_K_M', 'Q6_K'];
  const tree = quants.flatMap((quant, index) => [
    lfs(`${quant}/M-${quant}-00001-of-00002.gguf`, (20 + index) * GB, index + 1),
    lfs(`${quant}/M-${quant}-00002-of-00002.gguf`, 10 * GB, index + 4),
  ]);
  const files = { 'Q4_K_M/M-Q4_K_M-00001-of-00002.gguf': HEADER };
  for (const quant of quants) files[`${quant}/M-${quant}-00002-of-00002.gguf`] = EMBEDDING_ONLY;
  const { fetchImpl, calls } = stubFetch({ tree, files, repo: 'o/m' });
  const result = await lister({ fetchImpl }).list('o/m');
  assert.equal(rangedFiles(calls).length, 2, 'one header read and one shard read, not one per quant');
  assert.deepEqual(result.versions.map((version) => version.ramBytes), [10 * GB, 10 * GB, 10 * GB]);
  // Different sizes are different shards: each is read.
  const odd = tree.map((entry, index) => (index === 3 ? { ...entry, lfs: { ...entry.lfs, size: 10 * GB + 1 }, size: 10 * GB + 1 } : entry));
  const other = stubFetch({ tree: odd, files, repo: 'o/m' });
  await lister({ fetchImpl: other.fetchImpl }).list('o/m');
  assert.equal(rangedFiles(other.calls).length, 3);
});

test('the hardware is read while the tree request is in flight, not after the probes', async () => {
  let hardwareAsked = false;
  let askedWhenTreeAnswered = null;
  const base = stubFetch({ files: QWEN_FILES });
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/tree/')) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      askedWhenTreeAnswered = hardwareAsked;
    }
    return base.fetchImpl(url, options);
  };
  const result = await lister({ fetchImpl, getHardware: async () => { hardwareAsked = true; return { gpu: { type: 'cuda', vram_mb: 32768 } }; } })
    .list('unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(askedWhenTreeAnswered, true);
  assert.equal(result.budgetMb, 32768);
});

test('a listing for another repo aborts the one in flight; the same repo shares one request', async () => {
  const seen = [];
  const hung = [];
  const fetchImpl = async (url, options = {}) => {
    seen.push(String(url));
    if (String(url).startsWith('https://huggingface.co/api/models/a/slow/')) {
      return new Promise((resolve, reject) => {
        hung.push(options.signal);
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    if (String(url) === TREE_URL('b/quick')) return reply(200, [lfs('Quick-Q4_K_M.gguf', GB, 1)]);
    return reply(404);
  };
  const repos = lister({ fetchImpl });
  const first = repos.list('a/slow');
  while (hung.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const second = await repos.list('b/quick');
  assert.equal(second.ok, true);
  assert.deepEqual(await first, { ok: false, reason: 'network' });
  assert.equal(hung[0].aborted, true, 'the superseded request itself was aborted');
  assert.equal(repos.listing('a/slow'), null, 'a superseded listing is not kept');
  assert.ok(repos.listing('b/quick'));

  const base = stubFetch({ files: QWEN_FILES });
  const shared = lister({ fetchImpl: base.fetchImpl });
  const [one, two] = await Promise.all([shared.list('unsloth/Qwen4-35B-A3B-GGUF'), shared.list('hf.co/unsloth/Qwen4-35B-A3B-GGUF')]);
  assert.equal(base.calls.filter((call) => call.url.includes('/tree/')).length, 1);
  assert.equal(one.ok && two.ok, true);
  assert.deepEqual(one, two);
});
