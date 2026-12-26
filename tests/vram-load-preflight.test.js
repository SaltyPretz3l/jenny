const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  TOLERANCE_MB,
  checkManagedLoad,
  checkOllamaLoad,
  createVramLoadPreflight,
  estimateLlamaServerMb,
  estimateNinferMb,
  estimateStrataMb,
  liveRunOf,
  ownServersCreditMb,
  refusalMessageForStatus,
  withVramPreflight,
} = require('../services/backend/vram-load-preflight');
const { holderMbOnCard, listGpuMemoryHolders, parseLinuxHolders, parseWindowsHolders } = require('../services/gpu-memory-holders');

const MIB = 1024 * 1024;

function vramSample(usedMb, totalMb = 32607) {
  return { available: true, usedMb, totalMb, devices: [{ index: 0, usedMb, totalMb }] };
}

function holder(pid, name, mb, parents = []) {
  return { pid, name, mb, chain: [{ pid, name }, ...parents] };
}

function preflight({ samples, holders = [], enabled = true, onHolders, liveRunPids } = {}) {
  const queue = [...samples];
  let clock = 0;
  const logs = [];
  const instance = createVramLoadPreflight({
    probeVram: async () => (queue.length > 1 ? queue.shift() : queue[0]),
    listHolders: async () => {
      onHolders?.();
      return holders;
    },
    isEnabled: () => enabled,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    log: (level, event, payload) => logs.push({ level, event, payload }),
    ...(liveRunPids ? { liveRunPids } : {}),
  });
  return { instance, logs };
}

function fakeFs(sizes, dirs = {}) {
  return {
    statSync(filePath) {
      if (!(filePath in sizes)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { size: sizes[filePath] };
    },
    readdirSync(dir) {
      if (!(dir in dirs)) throw new Error('ENOENT');
      return dirs[dir];
    },
  };
}

test('2026-11-13 replay: NInfer at 196K beside a 24 GB foreign server is refused and the server is named', async () => {
  const fs = fakeFs({ 'G:/m/qwen.ninfer': 23719715844 });
  const requiredMb = estimateNinferMb({
    artifactPath: 'G:/m/qwen.ninfer', contextSize: 196608, kvDtype: 'fp8', vision: true, mtp: true,
  }, fs);
  // Measured on the card: ~30.1 GB in use after load at this window (config/ninfer-artifacts.json).
  assert.ok(requiredMb > 29500 && requiredMb < 30700, String(requiredMb));
  const { instance, logs } = preflight({
    samples: [vramSample(24445)],
    holders: [holder(25432, 'llama-server.exe', 23496), holder(2516, 'dwm.exe', 510, [{ pid: 2060, name: 'winlogon.exe' }])],
  });
  const verdict = await instance.check({ engine: 'ninfer', model: 'qwen3.8-27b-nvfp4', requiredMb });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'vram_in_use');
  assert.deepEqual(verdict.holders.map((entry) => entry.name), ['llama-server.exe', 'dwm.exe']);
  assert.match(verdict.message, /qwen3\.8-27b-nvfp4 needs about 29\.\d GB/);
  assert.match(verdict.message, /only 8\.0 GB is free/);
  assert.match(verdict.message, /llama-server\.exe \(22\.9 GB\)/);
  assert.equal(instance.getLastRefusal().requiredMb, requiredMb);
  assert.equal(logs.at(-1).event, 'vram_preflight.refused');
});

test('row 197: a program the Live tab started is named as such, by itself or as a parent', async () => {
  const game = holder(7100, 'client.exe', 1400);
  const child = holder(7200, 'renderer.exe', 300, [{ pid: 7100, name: 'client.exe' }]);
  const other = holder(8000, 'blender.exe', 9000);
  const { instance } = preflight({ samples: [vramSample(30000)], holders: [other, game, child], liveRunPids: () => [7100] });
  const verdict = await instance.check({ engine: 'ninfer', model: 'm', requiredMb: 20000 });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.holders.map((h) => [h.name, h.liveRun === true]),
    [['blender.exe', false], ['client.exe', true], ['renderer.exe', true]]);
  assert.match(verdict.message, /client\.exe was started from the Live tab: stop it there to free its memory\.$/);

  const plain = preflight({ samples: [vramSample(30000)], holders: [other], liveRunPids: () => { throw new Error('gone'); } });
  const quiet = await plain.instance.check({ engine: 'ninfer', model: 'm', requiredMb: 20000 });
  assert.equal(quiet.holders[0].liveRun, undefined);
  assert.doesNotMatch(quiet.message, /Live tab/);
});

test('row 197 R3b: the refusal records which live pid matched, and liveRunOf maps it to a project', async () => {
  const game = holder(7100, 'client.exe', 1400);
  const child = holder(7200, 'renderer.exe', 300, [{ pid: 7100, name: 'client.exe' }]);
  const { instance } = preflight({ samples: [vramSample(30000)], holders: [child, game], liveRunPids: () => [7100] });
  const verdict = await instance.check({ engine: 'ninfer', model: 'm', requiredMb: 20000 });
  assert.deepEqual(verdict.holders.map((h) => [h.name, h.liveRunPid]), [['client.exe', 7100], ['renderer.exe', 7100]]);
  const asked = [];
  const service = { runView: { projectForPid: (pid) => { asked.push(pid); return pid === 7100 ? 'proj-1' : ''; } } };
  assert.deepEqual(liveRunOf(service, verdict), { project_id: 'proj-1', program: 'client.exe' });
  assert.deepEqual(asked, [7100]);
  const unnamed = { holders: [{ pid: 55, name: '', mb: 9, liveRun: true, liveRunPid: 55 }] };
  assert.equal(liveRunOf({ runView: { projectForPid: () => 'p' } }, unnamed).program, 'PID 55');
  const long = { holders: [{ pid: 55, name: 'x'.repeat(300), mb: 9, liveRun: true, liveRunPid: 55 }] };
  assert.equal(liveRunOf({ runView: { projectForPid: () => 'p' } }, long).program.length, 200);
  // No project for the pid, no live holder, no lookup, or garbage: nothing, and never a throw.
  assert.equal(liveRunOf({ runView: { projectForPid: () => '' } }, verdict), null);
  assert.equal(liveRunOf(service, { holders: [{ pid: 1, name: 'a.exe', mb: 1 }] }), null);
  assert.equal(liveRunOf({}, verdict), null);
  assert.equal(liveRunOf({ runView: { projectForPid: () => { throw new Error('gone'); } } }, verdict), null);
  for (const garbage of [null, undefined, 'x', 7, {}, { holders: 'x' }, { holders: [null, 3] }]) {
    assert.equal(liveRunOf(service, garbage), null);
  }
  assert.equal(liveRunOf(null, verdict), null);
});

test('a load that fits never lists holders', async () => {
  const { instance } = preflight({
    samples: [vramSample(1500)],
    onHolders: () => assert.fail('holders listed on a load that fits'),
  });
  assert.deepEqual(await instance.check({ engine: 'ninfer', requiredMb: 30000 }), { ok: true, reason: 'fits' });
});

test('a shortfall inside the tolerance is admitted', async () => {
  const { instance } = preflight({ samples: [vramSample(32607 - 20000)] });
  const verdict = await instance.check({ engine: 'llama-server', requiredMb: 20000 + TOLERANCE_MB });
  assert.equal(verdict.ok, true);
});

test('memory freed while the previous engine exits is waited for', async () => {
  const { instance } = preflight({ samples: [vramSample(26000), vramSample(26000), vramSample(1500)] });
  assert.deepEqual(await instance.check({ engine: 'ninfer', requiredMb: 30000 }), { ok: true, reason: 'settled' });
});

test('only the processes the load frees count as free, by their parent chain', async () => {
  const replaced = holder(900, 'llama-server.exe', 23000, [{ pid: 4242, name: 'electron.exe' }]);
  const jennyGpu = holder(950, 'electron.exe', 900, [{ pid: 4242, name: 'electron.exe' }]);
  const { instance } = preflight({ samples: [vramSample(25000)], holders: [replaced, jennyGpu] });
  assert.deepEqual(await instance.check({ engine: 'ollama', requiredMb: 28000, reclaimPids: [900] }), { ok: true, reason: 'reclaimable' });
  // Jenny's own GPU process is not freed by a load: without the replaced server the load is refused.
  const refused = await preflight({ samples: [vramSample(25000)], holders: [replaced, jennyGpu] })
    .instance.check({ engine: 'ollama', requiredMb: 28000, reclaimPids: [0, null] });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.holders.map((entry) => entry.pid), [900, 950]);
});

test('a credit (Ollama resident models) is used before any process lookup, and admitIf before both', async () => {
  const credited = preflight({ samples: [vramSample(25000)], onHolders: () => assert.fail('holders listed') });
  assert.deepEqual(await credited.instance.check({ requiredMb: 20000, creditMb: async () => 14000 }), { ok: true, reason: 'credited' });
  const skipped = preflight({ samples: [vramSample(30000)], onHolders: () => assert.fail('holders listed') });
  assert.deepEqual(await skipped.instance.check({
    requiredMb: 20000, admitIf: async () => 'port_answering', creditMb: () => assert.fail('credit read'),
  }), { ok: true, reason: 'port_answering' });
  let estimated = 0;
  await preflight({ samples: [vramSample(1000)] }).instance.check({ requiredMb: () => { estimated += 1; return 1000; } });
  assert.equal(estimated, 1);
  const off = preflight({ samples: [vramSample(1000)], enabled: false });
  assert.equal((await off.instance.check({ requiredMb: () => assert.fail('estimate computed with the check off') })).reason, 'disabled');
});

test('a model larger than the whole card is left to the engine fit', async () => {
  const { instance } = preflight({ samples: [vramSample(1500, 16303)] });
  assert.deepEqual(await instance.check({ engine: 'llama-server', requiredMb: 22000 }), { ok: true, reason: 'exceeds_card' });
});

test('no estimate, no GPU, or a failing probe admits the load', async () => {
  assert.equal((await preflight({ samples: [vramSample(30000)] }).instance.check({ requiredMb: 0 })).reason, 'no_estimate');
  const noGpu = preflight({ samples: [{ available: false }] });
  assert.equal((await noGpu.instance.check({ requiredMb: 20000 })).reason, 'probe_unavailable');
  const broken = createVramLoadPreflight({ probeVram: async () => { throw new Error('boom'); }, isEnabled: () => true });
  assert.equal((await broken.check({ requiredMb: 20000 })).ok, true);
});

test('an unnamed refusal still says what to do', async () => {
  const { instance } = preflight({ samples: [vramSample(24000)], holders: [] });
  const verdict = await instance.check({ engine: 'llama-server', model: 'big', requiredMb: 25000 });
  assert.equal(verdict.ok, false);
  assert.match(verdict.message, /Close other programs that use the GPU/);
});

test('llama-server estimate sums every shard, the projector and the drafter; CPU placement is not checked', () => {
  const dir = path.resolve('models', 'qwen');
  const file = (name) => path.join(dir, name);
  const fs = fakeFs({
    ['mtp.gguf']: 700 * MIB,
    [file('Q-00001-of-00002.gguf')]: 10000 * MIB,
    [file('Q-00002-of-00002.gguf')]: 8000 * MIB,
    [file('mmproj.gguf')]: 900 * MIB,
    [file('mtp.gguf')]: 500 * MIB,
  }, { [dir]: ['Q-00001-of-00002.gguf', 'Q-00002-of-00002.gguf', 'mmproj.gguf', 'mtp.gguf', 'Other-00001-of-00002.gguf'] });
  const model = file('Q-00001-of-00002.gguf');
  assert.equal(estimateLlamaServerMb({ modelPath: model, projectorPath: file('mmproj.gguf') }, fs), 18000 + 900 + 1024);
  assert.equal(estimateLlamaServerMb({
    modelPath: model, extraArgs: ['--spec-type', 'draft-mtp', '-md', file('mtp.gguf')],
  }, fs), 18000 + 500 + 1024 + 1024);
  // Every spelling of the draft model option counts, in both forms llama-server reads.
  for (const args of [['--spec-draft-model', file('mtp.gguf')], [`--model-draft=${file('mtp.gguf')}`]]) {
    assert.equal(
      estimateLlamaServerMb({ modelPath: model, extraArgs: ['--spec-type', 'draft-dflash2', ...args] }, fs),
      18000 + 500 + 1024 + 1024,
      args.join(' ')
    );
  }
  assert.equal(estimateLlamaServerMb({ modelPath: model, extraArgs: ['--spec-type', 'draft-mtp', '-md', 'mtp.gguf'] }, fs), 18000 + 1024 + 1024,
    'JB-357: a relative draft is left out, not read from the folder Jenny runs in');
  // ngram speculation loads no draft model.
  assert.equal(estimateLlamaServerMb({ modelPath: model, extraArgs: ['--spec-type', 'ngram-cache'] }, fs), 18000 + 1024);
  assert.equal(estimateLlamaServerMb({ modelPath: file('missing.gguf') }, fs), 0);
  // A profile that keeps layers or experts on the CPU is the owner's offload choice.
  for (const extraArgs of [['-ngl', '20'], ['--n-cpu-moe', '12'], ['-ot', 'exps=CPU'], ['-ngl', '0']]) {
    assert.equal(estimateLlamaServerMb({ modelPath: model, extraArgs }, fs), 0, extraArgs.join(' '));
  }
  // The memory plan's own `-ngl all` and `--fit-target` keep the check on.
  assert.ok(estimateLlamaServerMb({ modelPath: model, extraArgs: ['-ngl', 'all', '--fit-target', '1024'] }, fs) > 0);
});

test('NInfer estimate follows the KV dtype, vision and the LM-head draft', () => {
  const fs = fakeFs({ a: 22000 * MIB });
  assert.equal(estimateNinferMb({ artifactPath: 'a', contextSize: 65536 }, fs), 22000 + 4096);
  assert.equal(estimateNinferMb({ artifactPath: 'a', contextSize: 65536, kvDtype: 'fp8', vision: true, mtp: true }, fs), 22000 + 2048 + 1024 + 370);
  assert.equal(estimateNinferMb({ artifactPath: 'a', contextSize: 65536, mtp: true, lmHeadDraft: false }, fs), 22000 + 4096);
});

test('Strata estimate: experts on the card, trunk, vision and the KV at the capped context (row 200 S2 step 6)', () => {
  const fs = fakeFs({ native: 18450 * MIB });
  const args = (extra = []) => ['--native', 'native', '--max-context', '114432', ...extra];
  // The owner's default (4 slots, k8v8, 114,432 tokens, vision, Setup's 14.66 GiB of experts) is
  // close to the 21 GB S0b measured after load plus the KV the engine grows into.
  const full = estimateStrataMb({ slots: 4, config: { args: args(['--vision', 'v', '--kv', 'k8v8', '--vram-experts-gb', '14.66']) } }, fs);
  assert.equal(full, Math.ceil(14.66 * 1024 + 3500 + 607 + 114432 * 4 * 0.0274));
  assert.ok(full > 30000 && full < 32607);
  // No expert flag: every expert is on the card (the pack minus its trunk).
  assert.equal(estimateStrataMb({ slots: 1, config: { args: ['--native', 'native', '--max-context', '32768'] } }, fs),
    Math.ceil(18450 + 32768 * 0.0541));
  assert.equal(estimateStrataMb({ slots: 4, config: { args: ['--native', 'missing', '--max-context', '32768'] } }, fs), 0);
  assert.equal(estimateStrataMb({}, fs), 0);
});

test('the launch wrapper refuses before the spawn, skips identity restores, adopts, and honours a stop', async () => {
  const refusal = { ok: false, reason: 'vram_in_use', message: 'copy', holders: [] };
  const spawned = [];
  const checks = [];
  const lifecycle = { startLlamaServer: async (options) => { spawned.push(options); return { pid: 1 }; }, DEFAULT_PORT: 8033 };
  let portOpen = false;
  const wrapped = withVramPreflight(lifecycle, {
    startKey: 'startLlamaServer', engine: 'llama-server', estimate: () => 25000, pidFileName: 'none.pid',
    getPreflight: () => ({ check: async (request) => {
      checks.push(request);
      return (await request.admitIf()) ? { ok: true } : refusal;
    } }),
    isPortAnswering: async () => portOpen,
  });
  assert.equal(wrapped.DEFAULT_PORT, 8033);
  await assert.rejects(wrapped.startLlamaServer({ port: 8033 }), (error) => {
    assert.equal(error.message, 'vram_in_use');
    assert.equal(error.vramRefusal.message, 'copy');
    return true;
  });
  assert.equal(spawned.length, 0);
  assert.equal(checks[0].requiredMb(), 25000);
  assert.deepEqual(checks[0].reclaimPids, [0]);
  await wrapped.startLlamaServer({ port: 8033, retainedApiKey: 'k', adopt: false });
  portOpen = true;
  await wrapped.startLlamaServer({ port: 8033 });
  await assert.rejects(wrapped.startLlamaServer({ port: 8033, adopt: false }), /vram_in_use/);
  const controller = new AbortController();
  controller.abort();
  await wrapped.startLlamaServer({ port: 8033, adopt: false, abortSignal: controller.signal });
  assert.equal(spawned.length, 3);
  const unchecked = withVramPreflight(lifecycle, { startKey: 'startLlamaServer', estimate: () => 1, getPreflight: () => null });
  await unchecked.startLlamaServer({});
  assert.equal(spawned.length, 4);
});

test("the orphan named in Jenny's pidfile is passed as reclaimable", async (t) => {
  const os = require('node:os');
  const fsReal = require('node:fs');
  const dir = fsReal.mkdtempSync(path.join(os.tmpdir(), 'vram-preflight-'));
  t.after(() => fsReal.rmSync(dir, { recursive: true, force: true }));
  fsReal.writeFileSync(path.join(dir, 'ninfer-serve.pid'), JSON.stringify({ pid: 31337, command: 'x' }));
  let seen = null;
  const wrapped = withVramPreflight({ startNinferServer: async () => ({ pid: 2 }) }, {
    startKey: 'startNinferServer', engine: 'ninfer', estimate: () => 1, pidFileName: 'ninfer-serve.pid',
    getPreflight: () => ({ check: async (request) => { seen = request; return { ok: true }; } }),
  });
  await wrapped.startNinferServer({ userDataPath: dir });
  assert.deepEqual(seen.reclaimPids, [31337]);
});

test('a managed status the check refused maps to the refusal copy; any other status maps to nothing', () => {
  const service = { vramLoadPreflight: { getLastRefusal: () => ({ message: 'Close game.exe (9.0 GB).' }) } };
  assert.equal(refusalMessageForStatus(service, { lastError: 'vram_in_use' }), 'Close game.exe (9.0 GB).');
  assert.equal(refusalMessageForStatus(service, { lastError: 'llama_server_exited:1' }), '');
  assert.equal(refusalMessageForStatus({}, { lastError: 'vram_in_use' }), '');
});

test('an Ollama load needs its reported weights and gets its resident models as credit', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const body = String(url).endsWith('/api/tags')
      ? { models: [{ name: 'gemma4:12b', size: 9000 * MIB }, { name: 'other:latest', size: 1 }] }
      : { models: [{ name: 'old:latest', size_vram: 12000 * MIB }] };
    return { ok: true, json: async () => body };
  };
  const requests = [];
  const service = {
    ollamaManager: { _host: '127.0.0.1', _port: 11500 },
    vramLoadPreflight: { check: async (request) => {
      requests.push(request);
      return { ok: true, credit: await request.creditMb() };
    } },
  };
  const verdict = await checkOllamaLoad(service, 'gemma4:12b', { reclaimPids: [77] });
  assert.equal(requests[0].requiredMb, 9000 + 1024);
  assert.deepEqual(requests[0].reclaimPids, [77]);
  assert.equal(verdict.credit, 12000);
  assert.ok(urls.every((url) => url.startsWith('http://127.0.0.1:11500/')));
  await checkOllamaLoad(service, 'missing:tag');
  assert.equal(requests[1].requiredMb, 0);
  assert.deepEqual(await checkOllamaLoad({}, 'gemma4:12b'), { ok: true, reason: 'no_preflight' });
});

test('an Ollama load starts its card sample, tag list and resident list together, not one after another', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const gates = new Map();
  const inFlight = [];
  const gate = (name) => {
    let release;
    gates.set(name, new Promise((resolve) => { release = resolve; }));
    return () => release();
  };
  const releases = { tags: gate('tags'), ps: gate('ps'), card: gate('card') };
  globalThis.fetch = async (url) => {
    const name = String(url).endsWith('/api/tags') ? 'tags' : 'ps';
    inFlight.push(name);
    await gates.get(name);
    return { ok: true, json: async () => (name === 'tags'
      ? { models: [{ name: 'gemma4:12b', size: 9000 * MIB }] } : { models: [{ name: 'old:latest', size_vram: 12000 * MIB }] }) };
  };
  const instance = createVramLoadPreflight({
    probeVram: async () => { inFlight.push('card'); await gates.get('card'); return vramSample(30000); },
    listHolders: async () => [],
    isEnabled: () => true,
    sleep: async () => {},
    now: () => 0,
  });
  const service = { ollamaManager: { _host: '127.0.0.1', _port: 11500 }, vramLoadPreflight: instance };

  const checking = checkOllamaLoad(service, 'gemma4:12b');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...inFlight].sort(), ['card', 'ps', 'tags'], 'all three reads are in flight before any resolves');

  releases.tags(); releases.ps(); releases.card();
  const verdict = await checking;
  assert.deepEqual([verdict.ok, verdict.reason], [true, 'credited'], 'the resident models still count as free');
  assert.equal(inFlight.filter((name) => name === 'card').length, 1, 'the check reuses the sample it was handed');
});

test('a managed load is refused while another program holds the card, before anything is stopped', async () => {
  const { instance } = preflight({ samples: [vramSample(30000)], holders: [holder(8000, 'blender.exe', 28000)] });
  const verdict = await checkManagedLoad({ vramLoadPreflight: instance }, { engine: 'llama-server', model: 'ornith:9b', requiredMb: 20000 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'vram_in_use');
  assert.deepEqual(verdict.holders.map((entry) => entry.name), ['blender.exe']);
  assert.deepEqual(await checkManagedLoad({}, { engine: 'ninfer', requiredMb: 20000 }), { ok: true, reason: 'no_preflight' });
});

test('a managed load counts the servers it replaces as free: reclaimPids by pid or by parent chain', async () => {
  const server = holder(7000, 'llama-server.exe', 28000);
  const child = holder(7001, 'worker.exe', 28000, [{ pid: 7000, name: 'llama-server.exe' }]);
  for (const [holders, reclaimPids] of [[[server], [7000]], [[child], [undefined, 7000]]]) {
    const { instance } = preflight({ samples: [vramSample(30000)], holders });
    const verdict = await checkManagedLoad({ vramLoadPreflight: instance }, { engine: 'ninfer', model: 'm', requiredMb: 20000, reclaimPids });
    assert.deepEqual([verdict.ok, verdict.reason], [true, 'reclaimable']);
  }
  const { instance } = preflight({ samples: [vramSample(30000)], holders: [server] });
  const other = await checkManagedLoad({ vramLoadPreflight: instance }, { engine: 'ninfer', model: 'm', requiredMb: 20000, reclaimPids: [9999] });
  assert.equal(other.ok, false, 'a server that is not the one being replaced stays a holder');
});

test('a managed load takes the resident Ollama memory as free only when it evicts Ollama', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, json: async () => ({ models: [{ name: 'old:latest', size_vram: 25000 * MIB }] }) };
  };
  const service = (instance) => ({ ollamaManager: { _host: '127.0.0.1', _port: 11500 }, vramLoadPreflight: instance });
  const refused = preflight({ samples: [vramSample(30000)] });
  const without = await checkManagedLoad(service(refused.instance), { engine: 'llama-server', model: 'm', requiredMb: 20000 });
  assert.equal(without.ok, false);
  assert.deepEqual(urls, [], 'Ollama is not asked when the chat is not on it');

  const admitted = preflight({ samples: [vramSample(30000)] });
  const credited = await checkManagedLoad(service(admitted.instance), { engine: 'llama-server', model: 'm', requiredMb: 20000, evictsOllama: true });
  assert.deepEqual([credited.ok, credited.reason], [true, 'credited']);
  assert.deepEqual(urls, ['http://127.0.0.1:11500/api/ps']);
});

test('holder parsers keep names and parent chains and drop small or malformed rows', () => {
  const windows = parseWindowsHolders(JSON.stringify([
    { pid: 25432, mb: 23496, chain: [{ pid: 25432, name: 'llama-server.exe' }] },
    { pid: 3, mb: 100, chain: [] },
    { pid: 'x', mb: 9000 },
  ]));
  assert.deepEqual(windows, [{ pid: 25432, mb: 23496, name: 'llama-server.exe', chain: [{ pid: 25432, name: 'llama-server.exe' }], cards: [] }]);
  assert.deepEqual(parseWindowsHolders('{"pid":7,"mb":4000,"chain":[{"pid":7,"name":"a.exe"}]}').map((entry) => entry.name), ['a.exe']);
  assert.deepEqual(parseWindowsHolders('not json'), []);
  const proc = {
    '/proc/50/stat': '50 (llama server) S 40 50 50 0',
    '/proc/40/stat': '40 (ollama) S 1 40 40 0',
    '/proc/1/stat': '1 (systemd) S 0 1 1 0',
  };
  const linux = parseLinuxHolders('50, 12000\n60, 100\n', { readFileSync: (file) => {
    if (!(file in proc)) throw new Error('ENOENT');
    return proc[file];
  } });
  assert.equal(linux.length, 1);
  assert.equal(linux[0].name, 'llama server');
  assert.deepEqual(linux[0].chain.map((link) => link.name), ['llama server', 'ollama', 'systemd']);
});

// Row 187 G1. Two cards: nvidia-smi lists the 5090 as index 0 at 01:00.0 and a second card as index 1 at 05:00.0;
// an integrated GPU at 00:02.0 is in the Windows counters and not in nvidia-smi.
const CARD_ROWS = '0, 00000000:01:00.0\n1, 00000000:05:00.0\n';
const helperRows = () => JSON.stringify([
  { pid: 900, mb: 21000, chain: [{ pid: 900, name: 'game.exe' }], cards: [{ bus: '05:00.0', mb: 20400 }, { bus: '01:00.0', mb: 600 }] },
  { pid: 950, mb: 700, chain: [{ pid: 950, name: 'dwm.exe' }], cards: [{ bus: '00:02.0', mb: 400 }, { bus: '01:00.0', mb: 300 }] },
]);

test('G1: holders are grouped per card with the card’s nvidia-smi index; unmatched cards leave the lists empty', () => {
  const holders = parseWindowsHolders(helperRows(), CARD_ROWS);
  assert.deepEqual(holders.map((entry) => [entry.pid, entry.mb, entry.cards]), [
    [900, 21000, [{ index: 1, mb: 20400 }, { index: 0, mb: 600 }]],
    [950, 700, [{ index: null, mb: 400 }, { index: 0, mb: 300 }]],
  ]);
  assert.deepEqual([holderMbOnCard(holders[0], { index: 0 }), holderMbOnCard(holders[0], { index: 1 }), holderMbOnCard(holders[1], { index: 1 })], [600, 20400, 0]);
  assert.equal(holderMbOnCard(holders[0], { usedMb: 1, totalMb: 2 }), 21000, 'a summed sample has no card: all of it');
  for (const rows of ['', 'garbage']) {
    const blind = parseWindowsHolders(helperRows(), rows);
    assert.deepEqual(blind.map((entry) => entry.cards), [[], []], 'nvidia-smi listed no card: ' + rows);
    assert.equal(holderMbOnCard(blind[0], { index: 0 }), 21000, 'cards not told apart: all of it');
  }
  // Only an integrated GPU's holder is listed: it is on another card, not on the one nvidia-smi lists.
  const igpu = parseWindowsHolders(JSON.stringify([{ pid: 5, mb: 600, chain: [{ pid: 5, name: 'msedge.exe' }], cards: [{ bus: '00:02.0', mb: 600 }] }]), '0, 00000000:02:00.0\n');
  assert.deepEqual([igpu[0].cards, holderMbOnCard(igpu[0], { index: 0 })], [[{ index: null, mb: 600 }], 0]);
  // A card whose address could not be read is counted wherever the model loads, as before the cards were told apart.
  const lost = parseWindowsHolders(JSON.stringify([{ pid: 6, mb: 9000, chain: [{ pid: 6, name: 'game.exe' }], cards: [{ bus: '', mb: 8000 }, { bus: '05:00.0', mb: 1000 }] }]), CARD_ROWS);
  assert.deepEqual([holderMbOnCard(lost[0], { index: 0 }), holderMbOnCard(lost[0], { index: 1 })], [8000, 9000]);
  const proc = { '/proc/50/stat': '50 (llama server) S 1 50 50 0', '/proc/1/stat': '1 (systemd) S 0 1 1 0' };
  const linux = parseLinuxHolders('50, 9000, 00000000:05:00.0\n50, 500, 00000000:01:00.0\n', { readFileSync: (file) => proc[file] }, CARD_ROWS);
  assert.deepEqual([linux[0].mb, linux[0].cards], [9500, [{ index: 1, mb: 9000 }, { index: 0, mb: 500 }]]);
});

test('G1: the Windows lookup reads the helper’s rows and the card list together; a failed helper names nobody', async () => {
  const calls = [];
  const execFile = (file, args, _options, done) => {
    calls.push(file);
    if (file === 'nvidia-smi') return done(null, CARD_ROWS);
    return done(null, helperRows());
  };
  const holders = await listGpuMemoryHolders({ platform: 'win32', execFile });
  assert.deepEqual(calls.sort(), ['nvidia-smi', 'powershell.exe']);
  assert.deepEqual(holders.map((entry) => [entry.name, holderMbOnCard(entry, { index: 0 })]), [['game.exe', 600], ['dwm.exe', 300]]);
  const noCards = await listGpuMemoryHolders({ platform: 'win32', execFile: (file, _a, _o, done) => (file === 'nvidia-smi' ? done(new Error('missing')) : done(null, helperRows())) });
  assert.deepEqual(noCards.map((entry) => [entry.mb, entry.cards]), [[21000, []], [700, []]], 'no nvidia-smi: holders are still named, by their whole memory');
  assert.deepEqual(await listGpuMemoryHolders({ platform: 'win32', execFile: (_f, _a, _o, done) => done(new Error('constrained')) }), []);
});

test('G1: memory a program holds on another card is neither named nor credited on the loading card', async () => {
  const holders = parseWindowsHolders(helperRows(), CARD_ROWS);
  const refused = await preflight({ samples: [vramSample(25000)], holders }).instance.check({ engine: 'ollama', requiredMb: 28000, reclaimPids: [900] });
  assert.equal(refused.ok, false, 'the 20.4 GB the replaced program holds on the other card frees nothing here');
  assert.deepEqual(refused.holders.map((entry) => [entry.name, entry.mb]), [['dwm.exe', 300]], 'named with what it holds on this card; the reclaimed one is not named');
  assert.equal(refused.freeMb, 32607 - 25000 + 600, 'its 600 MB on this card is credited');
  const admitted = await preflight({ samples: [vramSample(25000)], holders }).instance.check({ engine: 'ollama', requiredMb: 9000, reclaimPids: [900] });
  assert.deepEqual(admitted, { ok: true, reason: 'reclaimable' });
});

test('own-server credit: a switch between managed models that do not fit side by side never scans processes', async () => {
  let scans = 0;
  const { instance, logs } = preflight({ samples: [vramSample(30000)], onHolders: () => { scans += 1; } });
  const verdict = await checkManagedLoad({ vramLoadPreflight: instance }, {
    engine: 'llama-server', model: 'm', requiredMb: 20000, reclaimPids: [7000], ownCreditMb: async () => 28000,
  });
  assert.deepEqual([verdict.ok, verdict.reason], [true, 'credited']);
  assert.equal(scans, 0);
  assert.equal(logs[0].payload.creditMb, 28000);
  // A card another program fills is still scanned and refused with the holders named.
  const foreign = preflight({ samples: [vramSample(31000)], holders: [holder(8000, 'blender.exe', 20000)] });
  const refused = await checkManagedLoad({ vramLoadPreflight: foreign.instance }, {
    engine: 'llama-server', model: 'm', requiredMb: 20000, reclaimPids: [7000], ownCreditMb: async () => 8000,
  });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.holders.map((entry) => entry.name), ['blender.exe']);
});

test('own-server credit adds to the Ollama resident credit and is read only when the card is short', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ models: [{ name: 'old:latest', size_vram: 10000 * MIB }] }) });
  const service = (instance) => ({ vramLoadPreflight: instance });
  const both = preflight({ samples: [vramSample(30000)], onHolders: () => assert.fail('holders listed') });
  const verdict = await checkManagedLoad(service(both.instance), {
    engine: 'llama-server', model: 'm', requiredMb: 20000, evictsOllama: true, ownCreditMb: async () => 8000,
  });
  assert.deepEqual([verdict.ok, verdict.reason], [true, 'credited']);
  const fits = preflight({ samples: [vramSample(1000)] });
  assert.equal((await checkManagedLoad(service(fits.instance), {
    engine: 'ninfer', model: 'm', requiredMb: 20000, ownCreditMb: () => assert.fail('credit read for a load that fits'),
  })).reason, 'fits');
});

test('own-server credit: live servers this load stops, estimated from their status; anything unknown is 0', async () => {
  const sizes = { 'G:/m/a.gguf': 8000 * MIB, 'G:/m/a-mm.gguf': 500 * MIB, 'G:/art/n.bin': 20000 * MIB };
  const fsImpl = fakeFs(sizes);
  const status = (patch) => ({ getStatus: () => ({ state: 'ready', reused: false, ...patch }) });
  const llama = status({ modelPath: 'G:/m/a.gguf', mmproj: 'G:/m/a-mm.gguf' });
  const service = { ninferRuntime: { artifacts: { resolveArtifactPath: async (id) => (id === 'art' ? { ok: true, path: 'G:/art/n.bin' } : { ok: false }) } } };
  const ninfer = status({ artifactId: 'art', contextSize: 1024, vision: false, mtp: false });
  const llamaMb = estimateLlamaServerMb({ modelPath: 'G:/m/a.gguf', projectorPath: 'G:/m/a-mm.gguf' }, fsImpl);
  const ninferMb = estimateNinferMb({ artifactPath: 'G:/art/n.bin', contextSize: 1024 }, fsImpl);
  assert.equal(await ownServersCreditMb(service, { llama }, fsImpl)(), llamaMb);
  assert.equal(await ownServersCreditMb(service, { llama, ninfer }, fsImpl)(), llamaMb + ninferMb);
  assert.equal(await ownServersCreditMb(service, { llama: status({ state: 'starting', modelPath: 'G:/m/a.gguf' }) }, fsImpl)() > 0, true);
  for (const quiet of [status({ state: 'stopped', modelPath: 'G:/m/a.gguf' }), status({ reused: true, modelPath: 'G:/m/a.gguf' }),
    status({ modelPath: '' }), status({ modelPath: 'G:/m/missing.gguf' }), { getStatus: () => { throw new Error('boom'); } }, null, false]) {
    assert.equal(await ownServersCreditMb(service, { llama: quiet }, fsImpl)(), 0);
  }
  assert.equal(await ownServersCreditMb(service, { ninfer: status({ artifactId: 'gone' }) }, fsImpl)(), 0, 'an artifact that cannot be located');
  assert.equal(await ownServersCreditMb({}, { ninfer }, fsImpl)(), 0, 'no artifact resolver');
});

test('a card sample handed to the wrapped start is the check sample: the card is not probed again', async () => {
  let probes = 0;
  const instance = createVramLoadPreflight({
    probeVram: async () => { probes += 1; return vramSample(1000); },
    listHolders: async () => [],
    sleep: async () => {},
    settleTimeoutMs: 0,
    isEnabled: () => true,
  });
  const received = [];
  const wrapped = withVramPreflight({ startLlamaServer: async (options) => { received.push(options); return { pid: 1 }; } }, {
    startKey: 'startLlamaServer', engine: 'llama-server', estimate: () => 20000, pidFileName: 'none.pid', getPreflight: () => instance,
  });
  await wrapped.startLlamaServer({ port: 0, adopt: false, cardSample: { index: 0, usedMb: 2000, totalMb: 32607 } });
  assert.equal(probes, 0, 'the manager already sampled the card for this launch');
  assert.equal('cardSample' in received[0], false, 'the sample is the check\'s, not the server\'s');
  // The sample is what the check judged by: a card that sample shows full is refused without a second probe.
  await assert.rejects(wrapped.startLlamaServer({ port: 0, adopt: false, cardSample: { index: 0, usedMb: 31000, totalMb: 32607 } }), /vram_in_use/);
  assert.equal(probes, 0, 'the refusal came from the handed sample');
  await wrapped.startLlamaServer({ port: 0, adopt: false });
  assert.equal(probes, 1, 'without a sample the check takes its own');
  await wrapped.startLlamaServer({ port: 0, adopt: false, cardSample: 'garbage' });
  assert.equal(probes, 2, 'a malformed sample is ignored');
});

test('a refused load names the programs worth closing, or the Live-tab program when one is to blame', () => {
  const { refusalFacts } = require('../services/backend/vram-load-preflight');
  const { buildLoadFailure } = require('../services/backend/load-failure-classifier');
  const service = { runView: { projectForPid: () => 'proj-1' } };
  const server = { pid: 7, name: 'llama-server.exe', mb: 11082 };
  const desktop = { pid: 8, name: 'dwm.exe', mb: 671 };
  assert.deepEqual(refusalFacts(service, { holders: [server, desktop] }), { gpu_holders: [{ program: 'llama-server.exe', mb: 11082 }] });
  assert.deepEqual(refusalFacts(service, { holders: [desktop] }), { gpu_holders: [{ program: 'dwm.exe', mb: 671 }] });
  assert.deepEqual(refusalFacts(service, { holders: [{ ...server, liveRun: true, liveRunPid: 7 }] }), { live_run: { project_id: 'proj-1', program: 'llama-server.exe' } });
  assert.deepEqual(refusalFacts(service, null), {});
  const failure = buildLoadFailure({ cause: 'out_of_memory', message: 'm', engine: 'e', model: 'x', ...refusalFacts(service, { holders: [server] }) });
  assert.deepEqual(failure.gpu_holders, [{ program: 'llama-server.exe', mb: 11082 }]);
});
