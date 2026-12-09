'use strict';

// A managed GPU server is about to take the card: models still resident in Jenny's own Ollama
// daemon are evicted over loopback first.
const test = require('node:test');
const assert = require('node:assert/strict');

const { evictStrayOllamaResidents } = require('../services/backend/ollama-stray-eviction');

function fakeFetch({ residents = [], psOk = true, psThrows = false, evictFails = new Set() } = {}) {
  const requests = [];
  const impl = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/api/ps')) {
      if (psThrows) throw new Error('connect ECONNREFUSED');
      return { ok: psOk, json: async () => ({ models: residents }) };
    }
    const { model } = JSON.parse(init.body);
    return { ok: !evictFails.has(model) };
  };
  return { impl, requests };
}

const ownedService = (extra = {}) => ({
  ollamaManager: { _ownedProcess: { pid: 4242 }, _host: '127.0.0.1', _port: 11500 },
  logs: [],
  _emitServiceLog(level, event, details) { this.logs.push({ level, event, details }); },
  ...extra,
});

test('nothing is fetched when Jenny did not start the Ollama daemon', async () => {
  const { impl, requests } = fakeFetch({ residents: [{ name: 'a:1' }] });
  for (const service of [ownedService({ ollamaManager: { _host: '127.0.0.1', _port: 11434 } }), ownedService({ ollamaManager: null }), {}]) {
    assert.equal(await evictStrayOllamaResidents(service, { fetchImpl: impl }), 0);
  }
  assert.deepEqual(requests, []);
});

test('every resident model is unloaded with keep_alive 0 on the daemon\'s own port', async () => {
  const { impl, requests } = fakeFetch({ residents: [{ name: 'qwen3:8b' }, { model: 'gemma4:12b' }, { name: '' }] });
  const service = ownedService();

  assert.equal(await evictStrayOllamaResidents(service, { fetchImpl: impl }), 2);

  assert.deepEqual(requests, [
    { url: 'http://127.0.0.1:11500/api/ps', method: 'GET', body: null },
    { url: 'http://127.0.0.1:11500/api/generate', method: 'POST', body: { model: 'qwen3:8b', keep_alive: 0 } },
    { url: 'http://127.0.0.1:11500/api/generate', method: 'POST', body: { model: 'gemma4:12b', keep_alive: 0 } },
  ]);
  assert.deepEqual(service.logs.map(({ level, event, details }) => [level, event, details]), [
    ['INFO', 'backend.engine_switch_stray_ollama_evicted', { resident: 2, evicted: 2 }],
  ]);
});

test('an eviction that does not confirm is counted and logged as a warning, never thrown', async () => {
  const { impl } = fakeFetch({ residents: [{ name: 'a:1' }, { name: 'b:1' }], evictFails: new Set(['b:1']) });
  const service = ownedService();

  assert.equal(await evictStrayOllamaResidents(service, { fetchImpl: impl }), 1);
  assert.deepEqual(service.logs[0].details, { resident: 2, evicted: 1 });
  assert.equal(service.logs[0].level, 'WARN');
});

test('a daemon that does not answer has nothing resident: 0, no throw, no eviction request', async () => {
  for (const options of [{ psThrows: true }, { psOk: false }]) {
    const { impl, requests } = fakeFetch({ residents: [{ name: 'a:1' }], ...options });
    const service = ownedService();
    assert.equal(await evictStrayOllamaResidents(service, { fetchImpl: impl }), 0, JSON.stringify(options));
    assert.deepEqual(requests.map(({ url }) => url), ['http://127.0.0.1:11500/api/ps']);
    assert.deepEqual(service.logs, []);
  }
});

test('at most eight residents are evicted in one pass', async () => {
  const { impl, requests } = fakeFetch({ residents: Array.from({ length: 12 }, (_, index) => ({ name: `m${index}:1` })) });
  assert.equal(await evictStrayOllamaResidents(ownedService(), { fetchImpl: impl }), 8);
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 8);
});
