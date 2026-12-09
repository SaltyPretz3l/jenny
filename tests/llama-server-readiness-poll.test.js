'use strict';

// new-test-file: services/llama-server-readiness.js and waitForNinferHealth had no test file; this is the readiness poll cadence lane (P5).

const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');

const { waitForReadiness } = require('../services/llama-server-readiness');
const { waitForNinferHealth } = require('../services/ninfer-lifecycle');

async function countHits(run) {
  let hits = 0;
  const server = http.createServer((_request, response) => {
    hits += 1;
    response.statusCode = 503;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/v1`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return hits;
}

test('waitForReadiness polls adaptively unless the caller names an interval', async () => {
  const adaptive = await countHits((baseUrl) => waitForReadiness({ baseUrl, timeoutMs: 500 }));
  const explicit = await countHits((baseUrl) => waitForReadiness({ baseUrl, timeoutMs: 500, pollIntervalMs: 250 }));
  assert.ok(adaptive >= 5, `adaptive polling probes about every 50 ms in the first second (saw ${adaptive})`);
  assert.ok(explicit <= 3, `an explicit 250 ms interval wins (saw ${explicit})`);
});

test('waitForNinferHealth polls adaptively unless the caller names an interval', async () => {
  const run = (extra) => {
    let calls = 0;
    const fetchImpl = async () => { calls += 1; return { ok: false }; };
    return waitForNinferHealth({ healthUrl: 'http://127.0.0.1:1/health', timeoutMs: 500, fetchImpl, ...extra }).then(() => calls);
  };
  const adaptive = await run({});
  const explicit = await run({ pollIntervalMs: 250 });
  assert.ok(adaptive >= 5, `saw ${adaptive}`);
  assert.ok(explicit <= 3, `saw ${explicit}`);
});
