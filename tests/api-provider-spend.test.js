'use strict';

// new-test-file: api-provider-spend.js is a new surface (row 166 P2c pricing), no existing test file covers it.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createApiProviderPriceResolver,
  estimateTurnCostUsd,
} = require('../services/backend/api-provider-spend');

const PRICES = Object.freeze({ input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 });

test('the worked example prices a cached turn with a 1h write split at 0.258 USD', () => {
  const cost = estimateTurnCostUsd({
    input_tokens: 100000,
    output_tokens: 2000,
    cache_read_input_tokens: 60000,
    cache_creation_input_tokens: 30000,
    cache_creation_1h_input_tokens: 30000,
  }, PRICES);
  assert.equal(cost, 0.258);
});

test('5-minute writes use cache_write and the 1h share is clamped to the writes', () => {
  assert.equal(estimateTurnCostUsd({
    input_tokens: 40000,
    output_tokens: 0,
    cache_creation_input_tokens: 40000,
  }, PRICES), 0.15);
  // 1h count above the write count is clamped, so the whole write is 1h at 2x input.
  assert.equal(estimateTurnCostUsd({
    input_tokens: 10000,
    output_tokens: 0,
    cache_creation_input_tokens: 10000,
    cache_creation_1h_input_tokens: 99999,
  }, PRICES), 0.06);
});

test('a plain turn with no cache counters costs input plus output and rounds to 6 decimals', () => {
  assert.equal(estimateTurnCostUsd({ input_tokens: 1000, output_tokens: 500 }, PRICES), 0.0105);
  assert.equal(estimateTurnCostUsd({ input_tokens: 1, output_tokens: 1 }, { input: 0.123456789, output: 0 }), 0.000000);
  assert.equal(estimateTurnCostUsd({ input_tokens: 7, output_tokens: 0 }, { input: 0.123457, output: 0 }), 0.000001);
  assert.equal(estimateTurnCostUsd({}, PRICES), 0);
});

test('cache counters above the reported prompt never make the uncached share negative', () => {
  const cost = estimateTurnCostUsd({
    input_tokens: 1000,
    output_tokens: 0,
    cache_read_input_tokens: 5000,
  }, PRICES);
  assert.equal(cost, 0.0015);
});

test('a request over 100,000 tokens is charged at the long-prompt price, the rest of the turn is not', () => {
  const haiku = { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, long_prompt_multiplier: 5 };
  const long = {
    long_prompt_input_tokens: 170640, long_prompt_output_tokens: 8, long_prompt_cache_read_input_tokens: 30377,
    long_prompt_cache_creation_input_tokens: 140263, long_prompt_cache_creation_1h_input_tokens: 140263,
  };
  const turn = {
    input_tokens: 170640, output_tokens: 8, cache_read_input_tokens: 30377,
    cache_creation_input_tokens: 140263, cache_creation_1h_input_tokens: 140263,
  };
  assert.equal(estimateTurnCostUsd({ ...turn, ...long }, haiku), 0.141802);
  assert.equal(estimateTurnCostUsd(turn, haiku), 0.02836, 'several short requests that add up to as much');
  assert.equal(estimateTurnCostUsd({ ...turn, input_tokens: 270640, ...long }, haiku), 0.151802, 'a short request beside it');
  const { long_prompt_multiplier: _none, ...flat } = haiku;
  assert.equal(estimateTurnCostUsd({ ...turn, ...long }, flat), 0.02836, 'a model with one price');
});

test('null prices or a missing price the counts need give null; unused prices may be absent', () => {
  assert.equal(estimateTurnCostUsd({ input_tokens: 10, output_tokens: 10 }, null), null);
  assert.equal(estimateTurnCostUsd({ input_tokens: 10, output_tokens: 10 }, undefined), null);
  assert.equal(estimateTurnCostUsd({ input_tokens: 10, output_tokens: 10 }, { input: 1 }), null);
  assert.equal(estimateTurnCostUsd({ input_tokens: 10, output_tokens: 0 }, { input: 1, output: 2 }), 0.00001);
  assert.equal(estimateTurnCostUsd({
    input_tokens: 10,
    output_tokens: 0,
    cache_read_input_tokens: 5,
  }, { input: 1, output: 2 }), null);
  assert.equal(estimateTurnCostUsd({
    input_tokens: 10,
    output_tokens: 0,
    cache_creation_input_tokens: 5,
  }, { input: 1, output: 2 }), null);
  // The 1h write price is derived from input, so it needs no cache_write price.
  assert.equal(estimateTurnCostUsd({
    input_tokens: 10,
    output_tokens: 0,
    cache_creation_input_tokens: 10,
    cache_creation_1h_input_tokens: 10,
  }, { input: 1, output: 2 }), 0.00002);
});

test('a non-finite or negative price needed by the counts gives null', () => {
  for (const bad of [-1, Number.NaN, Infinity, '3', null]) {
    assert.equal(estimateTurnCostUsd({ input_tokens: 10, output_tokens: 0 }, { input: bad, output: 1 }), null);
    assert.equal(estimateTurnCostUsd({ input_tokens: 0, output_tokens: 10 }, { input: 1, output: bad }), null);
  }
});

test('invalid counters read as zero', () => {
  assert.equal(estimateTurnCostUsd({
    input_tokens: -5,
    output_tokens: 'x',
    cache_read_input_tokens: Number.NaN,
  }, PRICES), 0);
});

function shellState(extra = {}) {
  return {
    apiProviders: {
      instances: [
        {
          id: 'anth',
          presetId: 'anthropic-api',
          label: 'Anthropic',
          models: [{ id: 'claude-sonnet-5-5', enabled: true }],
        },
        {
          id: 'local',
          presetId: null,
          label: 'Custom',
          endpoint: 'http://127.0.0.1:8000/v1',
          transport: 'openai_chat_completions_v1',
          authProfile: 'none',
          models: [{ id: 'm', enabled: true }],
        },
      ],
      ...extra,
    },
  };
}

test('the resolver returns catalog prices for a namespaced catalog model', () => {
  const resolve = createApiProviderPriceResolver(() => shellState());
  const prices = resolve('api-provider/anth/claude-sonnet-5-5');
  assert.ok(prices);
  for (const field of ['input', 'output', 'cache_read', 'cache_write']) {
    assert.ok(Number.isFinite(prices[field]) && prices[field] >= 0, field);
  }
  assert.equal(prices.long_prompt_multiplier, undefined);
  assert.equal(resolve('api-provider/anth/claude-haiku-5-5').long_prompt_multiplier, 5, 'priced by prompt length');
});

test('the resolver gives null for plain ids, unknown instances, custom endpoints and unlisted models', () => {
  const resolve = createApiProviderPriceResolver(() => shellState());
  assert.equal(resolve('claude-sonnet-5-5'), null);
  assert.equal(resolve('qwen3:8b'), null);
  assert.equal(resolve('api-provider/missing/claude-sonnet-5-5'), null);
  assert.equal(resolve('api-provider/local/m'), null);
  assert.equal(resolve('api-provider/anth/not-a-listed-model'), null);
  assert.equal(resolve(undefined), null);
  assert.equal(resolve(42), null);
});

test('the resolver prices only the Messages transport', () => {
  const resolve = createApiProviderPriceResolver(() => shellState({ instances: [
    { id: 'router', presetId: 'openrouter', label: 'OpenRouter', models: [{ id: 'aion-labs/aion-2.0', enabled: true }] },
  ] }));
  assert.equal(resolve('api-provider/router/aion-labs/aion-2.0'), null);
});

test('the resolver never throws: a throwing getter or a missing state gives null', () => {
  const throwing = createApiProviderPriceResolver(() => { throw new Error('boom'); });
  assert.equal(throwing('api-provider/anth/claude-sonnet-5-5'), null);
  const empty = createApiProviderPriceResolver(() => null);
  assert.equal(empty('api-provider/anth/claude-sonnet-5-5'), null);
  const notAFunction = createApiProviderPriceResolver(null);
  assert.equal(notAFunction('api-provider/anth/claude-sonnet-5-5'), null);
});

test('the resolver reads the state on each call so a changed instance list is seen', () => {
  let state = { apiProviders: { instances: [] } };
  const resolve = createApiProviderPriceResolver(() => state);
  assert.equal(resolve('api-provider/anth/claude-sonnet-5-5'), null);
  state = shellState();
  assert.ok(resolve('api-provider/anth/claude-sonnet-5-5'));
});
