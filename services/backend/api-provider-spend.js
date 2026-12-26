'use strict';

// Row 166 P2c: estimated spend of a user-key API turn from the bundled catalog's list
// prices. Pure arithmetic plus a price resolver over the shell-config state. It reads
// instance ids and model ids only, never a key, and a price it cannot find is null: no
// guessed or default price. The result is an estimate from list prices, not the invoice.

const {
  findInstance,
  normalizeApiProvidersConfig,
  parseNamespacedModelId,
} = require('./api-provider-config');
const { resolveSelectionCost } = require('./api-provider-sidecar-config');

// The prompt-cache counters a turn carries from chat.done into the usage history.
const CACHE_COUNTER_FIELDS = Object.freeze([
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'cache_creation_1h_input_tokens',
]);
// The counts of the turn's requests whose prompt was over 100,000 tokens (api_provider_anthropic_stream.py),
// under a prefix. Priced and not stored.
const LONG_PROMPT_PREFIX = 'long_prompt_';
const LONG_PROMPT_FIELDS = Object.freeze(['input_tokens', 'output_tokens', ...CACHE_COUNTER_FIELDS]
  .map((field) => LONG_PROMPT_PREFIX + field));
// Models that charge every token of such a request at a multiple of the list price. The bundled
// catalog has no field for it. https://platform.claude.com/docs/en/about-claude/pricing (2026-12-25)
const LONG_PROMPT_MULTIPLIERS = Object.freeze({ 'claude-haiku-5-5': 5 });
// Only the Messages transport reports the counters the estimate needs; another transport's
// cached share would be priced as uncached input, so it stays unavailable.
const PRICED_TRANSPORT = 'anthropic_messages_v1';
const TOKENS_PER_MILLION = 1e6;
const COST_DECIMALS = 1e6;
// A 1-hour cache write is billed at twice the base input price.
const WRITE_1H_INPUT_MULTIPLIER = 2;

function count(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
}

function validPrice(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// `prices` is the catalog shape { input, output, cache_read, cache_write } in USD per
// million tokens, with `long_prompt_multiplier` for a model that has one. `counters` holds non-negative integers (missing reads as 0). Returns
// USD rounded to 6 decimals, or null when a price a non-zero count needs is unusable.
function estimateTurnCostUsd(counters, prices) {
  if (!prices || typeof prices !== 'object') return null;
  const source = counters && typeof counters === 'object' ? counters : {};
  const total = listPriceUsd(source, prices);
  if (total === null) return null;
  const long = {};
  for (const field of LONG_PROMPT_FIELDS) long[field.slice(LONG_PROMPT_PREFIX.length)] = source[field];
  const extra = (prices.long_prompt_multiplier || 1) - 1;
  const surcharge = extra > 0 ? extra * listPriceUsd(long, prices) : 0;
  return Math.round(((total + surcharge) / TOKENS_PER_MILLION) * COST_DECIMALS) / COST_DECIMALS;
}

// The counts at the list price, in millionths of a USD; null when a price they need is unusable.
function listPriceUsd(source, prices) {
  const input = count(source.input_tokens);
  const output = count(source.output_tokens);
  const read = count(source.cache_read_input_tokens);
  const write = count(source.cache_creation_input_tokens);
  const write1h = Math.min(count(source.cache_creation_1h_input_tokens), write);
  const write5m = write - write1h;
  const uncached = Math.max(0, input - read - write);
  const lines = [
    [uncached, prices.input, 1],
    [read, prices.cache_read, 1],
    [write5m, prices.cache_write, 1],
    [write1h, prices.input, WRITE_1H_INPUT_MULTIPLIER],
    [output, prices.output, 1],
  ];
  let total = 0;
  for (const [tokens, price, multiplier] of lines) {
    if (tokens === 0) continue;
    if (!validPrice(price)) return null;
    total += tokens * price * multiplier;
  }
  return total;
}

// (modelId) => catalog prices or null. Only a namespaced `api-provider/<instance>/<model>`
// id names a priced model; custom endpoints and unlisted models resolve to null. Never throws.
function createApiProviderPriceResolver(getShellState) {
  return function resolvePrices(modelId) {
    try {
      const parsed = parseNamespacedModelId(modelId);
      if (!parsed) return null;
      const state = typeof getShellState === 'function' ? getShellState() : null;
      const config = normalizeApiProvidersConfig(state?.apiProviders);
      const instance = findInstance(config, parsed.instanceId);
      if (!instance || instance.transport !== PRICED_TRANSPORT) return null;
      const prices = resolveSelectionCost({ instance, modelId: parsed.modelId });
      const multiplier = LONG_PROMPT_MULTIPLIERS[parsed.modelId];
      return prices && multiplier ? { ...prices, long_prompt_multiplier: multiplier } : prices || null;
    } catch (_error) {
      return null;
    }
  };
}

module.exports = {
  CACHE_COUNTER_FIELDS,
  LONG_PROMPT_FIELDS,
  createApiProviderPriceResolver,
  estimateTurnCostUsd,
};
