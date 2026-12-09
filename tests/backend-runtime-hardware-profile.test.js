'use strict';

// new-test-file: backend-runtime.test.js is over the 600-line cap; this is the hardware-profile coalescing and boot-reading lane (P2).

const test = require('node:test');
const assert = require('node:assert/strict');

const { getHardwareProfile } = require('../services/backend/backend-runtime');
const { firstLoadSourceFor } = require('../services/llama-server-first-load-context');

const PROFILE = Object.freeze({ gpu: { type: 'cuda', vram_mb: 32_768 }, memory: { total_mb: 65_536 } });

function makeService({ phase = 'ready', rpc } = {}) {
  const calls = [];
  const service = {
    sidecarManager: { getStatus: () => ({ phase }) },
    sidecarClient: {
      hardwareProfile: async (params) => {
        calls.push(params);
        await new Promise((resolve) => setImmediate(resolve));
        return rpc ? rpc(params, calls.length) : { ...PROFILE };
      },
    },
    logs: [],
    _emitServiceLog: (...args) => service.logs.push(args),
  };
  return { service, calls };
}

test('concurrent identical calls share one sidecar request and one result', async () => {
  const { service, calls } = makeService();
  const [first, second, third] = await Promise.all([
    getHardwareProfile(service, {}),
    getHardwareProfile(service),
    getHardwareProfile(service, {}),
  ]);
  assert.equal(calls.length, 1);
  assert.equal(first, second);
  assert.equal(second, third);
  assert.deepEqual(first, PROFILE);
  await getHardwareProfile(service, {});
  assert.equal(calls.length, 2, 'a later call asks again: only calls in flight together coalesce');
});

test('calls with different catalogs do not share, and the same catalog does', async () => {
  const { service, calls } = makeService();
  const catalogA = [{ id: 'a' }];
  const catalogB = [{ id: 'b' }];
  await Promise.all([
    getHardwareProfile(service, { modelCatalog: catalogA }),
    getHardwareProfile(service, { modelCatalog: catalogA }),
    getHardwareProfile(service, { modelCatalog: catalogB }),
    getHardwareProfile(service, {}),
  ]);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((params) => params.model_catalog), [catalogA, catalogB, undefined]);
});

test('a failed request is shared, logged once and not remembered', async () => {
  const { service, calls } = makeService({ rpc: (params, count) => { if (count === 1) throw new Error('sidecar busy'); return { ...PROFILE }; } });
  assert.deepEqual(await Promise.all([getHardwareProfile(service), getHardwareProfile(service)]), [null, null]);
  assert.equal(calls.length, 1);
  assert.equal(service.logs.length, 1);
  assert.deepEqual(await getHardwareProfile(service, { maxAgeMs: 60_000 }), PROFILE, 'a failure left nothing to reuse');
  assert.equal(calls.length, 2);
});

test('maxAgeMs reuses the last reading without a request; without it the sidecar is asked', async () => {
  const { service, calls } = makeService();
  const boot = await getHardwareProfile(service, {});
  assert.equal(await getHardwareProfile(service, { maxAgeMs: 60_000 }), boot);
  assert.equal(calls.length, 1);
  await getHardwareProfile(service, {});
  assert.equal(calls.length, 2, 'a caller that names no age always asks');
  service._hardwareProfileLast.at -= 120_000;
  await getHardwareProfile(service, { maxAgeMs: 60_000 });
  assert.equal(calls.length, 3, 'an older reading is asked again');
  await getHardwareProfile(service, { maxAgeMs: 60_000, modelCatalog: [{ id: 'a' }] });
  assert.equal(calls.length, 4, 'a catalog request is never answered from the reading');
});

test('an unready sidecar still answers null', async () => {
  const { service, calls } = makeService({ phase: 'starting' });
  assert.equal(await getHardwareProfile(service, {}), null);
  assert.equal(calls.length, 0);
});

test('the first load reads the boot reading instead of asking the sidecar again', async () => {
  const { service, calls } = makeService();
  await getHardwareProfile(service, {}); // boot
  await getHardwareProfile(service, { modelCatalog: [{ id: 'a' }] }); // the second boot reader
  const before = calls.length;
  const source = firstLoadSourceFor(() => service);
  await source.prepare();
  assert.equal(calls.length, before, 'the launch did not add a sidecar request');
  assert.notEqual(source.contextFor({ modelPath: '' }), 0);
});
