'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  OWNED_ENGINE_TUNING_KEYS,
  cloneEngineTuning,
  engineTuningMethods,
  harvestLegacyEngineTuning,
  normalizeEngineTuning,
  stripLegacyEngineTuningKeys,
} = require('../services/shell-config-engine-tuning');
const { getFieldDefinition } = require('../shared/engine-tuning-schema');
const { CONFIG_VERSION, normalizeState } = require('../services/shell-config-state');

/* Minimal stand-in for ShellConfigService: the methods are installed onto a
 * prototype in production, so exercising them against a bare host with a
 * recording _writeState keeps this a unit test of the methods themselves. */
function createHost(engineTuning = {}) {
  const host = {
    state: { engineTuning: { ...engineTuning } },
    writes: [],
    ...engineTuningMethods,
  };
  host._writeState = (nextState, reason) => {
    host.state = nextState;
    host.writes.push(reason);
    return nextState;
  };
  return host;
}

test('normalizeEngineTuning keeps only in-bounds non-default overrides', () => {
  const normalized = normalizeEngineTuning({
    maxToolsPerTurn: 7,
    maxSubAgentConcurrency: 4,
  });
  assert.deepEqual(normalized, { maxToolsPerTurn: 7, maxSubAgentConcurrency: 4 });
});

test('normalizeEngineTuning drops out-of-bounds values instead of clamping', () => {
  // Clamping here would show the user a value the sidecar never received:
  // config.py's _as_bounded_int falls back to its default for out-of-range input.
  const normalized = normalizeEngineTuning({ maxToolsPerTurn: 200000, maxSubAgentConcurrency: 0 });
  assert.deepEqual(normalized, {});
});

test('normalizeEngineTuning drops values equal to the sidecar default', () => {
  // This is what makes "modified" equivalent to hasOwnProperty downstream.
  const field = getFieldDefinition('maxToolsPerTurn');
  const normalized = normalizeEngineTuning({ maxToolsPerTurn: field.default });
  assert.deepEqual(normalized, {});
});

test('normalizeEngineTuning ignores unknown keys and malformed input', () => {
  assert.deepEqual(normalizeEngineTuning({ notAField: 3 }), {});
  assert.deepEqual(normalizeEngineTuning({ maxToolsPerTurn: 'seven' }), {});
  assert.deepEqual(normalizeEngineTuning({ maxToolsPerTurn: null }), {});
  assert.deepEqual(normalizeEngineTuning(null), {});
  assert.deepEqual(normalizeEngineTuning([1, 2, 3]), {});
  assert.deepEqual(normalizeEngineTuning('nope'), {});
});

test('maxBudgetUsd is owned by this block like every other field', () => {
  // It previously lived as a bare top-level key that nothing could write. One
  // owned storage path means one write path; the managed-sidecar resolver's
  // legacy-key fallback is what keeps an old config readable.
  assert.ok(OWNED_ENGINE_TUNING_KEYS.includes('maxBudgetUsd'));
  assert.deepEqual(normalizeEngineTuning({ maxBudgetUsd: 5 }), { maxBudgetUsd: 5 });
});

test('a legacy top-level maxBudgetUsd is harvested into the block', () => {
  const harvested = harvestLegacyEngineTuning({ maxBudgetUsd: 12.5 });
  assert.equal(harvested.maxBudgetUsd, 12.5);
});

test('cloneEngineTuning returns a detached copy', () => {
  const source = { maxToolsPerTurn: 7 };
  const clone = cloneEngineTuning(source);
  clone.maxToolsPerTurn = 99;
  assert.equal(source.maxToolsPerTurn, 7);
});

test('harvestLegacyEngineTuning rescues both flat spellings', () => {
  const harvested = harvestLegacyEngineTuning({
    maxToolsPerTurn: 7,
    max_sub_agent_concurrency: 4,
    maxLoopIterations: 999,
  });
  assert.equal(harvested.maxToolsPerTurn, 7);
  assert.equal(harvested.maxSubAgentConcurrency, 4);
  // Out-of-bounds legacy junk is dropped rather than migrated forward.
  assert.ok(!('maxLoopIterations' in harvested));
});

test('harvestLegacyEngineTuning is idempotent over an already-nested block', () => {
  // Every `if (version < N)` block runs in sequence for an old file, so the
  // harvest must survive being handed its own output.
  const once = harvestLegacyEngineTuning({ maxToolsPerTurn: 7 });
  const twice = harvestLegacyEngineTuning({ engineTuning: once });
  assert.deepEqual(twice, once);
});

test('harvestLegacyEngineTuning prefers the nested block over a stale flat key', () => {
  const harvested = harvestLegacyEngineTuning({
    engineTuning: { maxToolsPerTurn: 7 },
    maxToolsPerTurn: 3,
  });
  assert.equal(harvested.maxToolsPerTurn, 7);
});

test('stripLegacyEngineTuningKeys removes both spellings', () => {
  const target = { maxToolsPerTurn: 7, max_tools_per_turn: 7, keepMe: 1 };
  stripLegacyEngineTuningKeys(target);
  assert.deepEqual(target, { keepMe: 1 });
});

test('updateEngineTuning stores an override and writes once', () => {
  const host = createHost();
  const next = host.updateEngineTuning({ maxToolsPerTurn: 7 });
  assert.equal(next.maxToolsPerTurn, 7);
  assert.deepEqual(host.writes, ['engine_tuning_updated']);
});

test('updateEngineTuning short-circuits an identical write', () => {
  // A redundant write would trigger a needless sidecar reinitialise.
  const host = createHost({ maxToolsPerTurn: 7 });
  host.updateEngineTuning({ maxToolsPerTurn: 7 });
  assert.deepEqual(host.writes, []);
});

test('updateEngineTuning treats null as a reset for that key', () => {
  const host = createHost({ maxToolsPerTurn: 7, maxSubAgentConcurrency: 4 });
  const next = host.updateEngineTuning({ maxToolsPerTurn: null });
  assert.ok(!('maxToolsPerTurn' in next));
  assert.equal(next.maxSubAgentConcurrency, 4);
});

test('updateEngineTuning clears rather than retains on an invalid value', () => {
  // Retaining the old override would leave the UI and the engine disagreeing
  // about a field the user just tried to change.
  const host = createHost({ maxToolsPerTurn: 7 });
  const next = host.updateEngineTuning({ maxToolsPerTurn: 200000 });
  assert.ok(!('maxToolsPerTurn' in next));
});

test('resetEngineTuning with no scope clears everything in one write', () => {
  const host = createHost({ maxToolsPerTurn: 7, maxSubAgentConcurrency: 4 });
  const next = host.resetEngineTuning();
  assert.deepEqual(next, {});
  assert.deepEqual(host.writes, ['engine_tuning_reset'], 'exactly one write, not one per key');
});

test('resetEngineTuning scoped to a pane spares the other pane', () => {
  const host = createHost({
    maxToolsPerTurn: 7,             // local
    cloudMaxToolsPerTurn: 150,      // cloud
    maxSubAgentLoopIterations: 12,  // shared
  });
  const next = host.resetEngineTuning('local');
  assert.ok(!('maxToolsPerTurn' in next), 'local field cleared');
  assert.ok(!('maxSubAgentLoopIterations' in next), 'shared field clears from either pane');
  assert.equal(next.cloudMaxToolsPerTurn, 150, 'cloud field untouched');
});

test('resetEngineTuning keeps a value that has no control on any page', () => {
  const host = createHost({ maxToolsPerTurn: 7, maxBudgetUsd: 5 });
  assert.deepEqual(host.resetEngineTuning(), { maxBudgetUsd: 5 });
  assert.deepEqual(host.resetEngineTuning('cloud'), { maxBudgetUsd: 5 }, 'a pane reset keeps it too');
  assert.deepEqual(host.writes, ['engine_tuning_reset'], 'and a reset with nothing else to clear does not write');
});

test('resetEngineTuning on an already-clean block does not write', () => {
  const host = createHost();
  host.resetEngineTuning();
  assert.deepEqual(host.writes, []);
});

test('resolveEngineTuningValue distinguishes an override from unset', () => {
  const host = createHost({ maxToolsPerTurn: 7 });
  assert.equal(host.resolveEngineTuningValue('maxToolsPerTurn'), 7);
  assert.equal(host.resolveEngineTuningValue('maxLoopIterations'), null);
  assert.equal(host.resolveEngineTuningValue('notAField'), null);
});

// Row-less owner decision 2026-12-09: the work budgets were raised, so stored
// raises and old defaults (including pre-Nov-11 raises such as maxToolsPerTurn: 40)
// are dropped once by v61/v62, while lowerings below the original default stay.
test('v61/v62 drop stored work-budget overrides in [originalDefault, newDefault)', () => {
  const state = normalizeState({
    version: 60,
    engineTuning: {
      maxToolsPerTurn: 400,
      maxChatLoopIterations: 100,
      maxSubAgentLoopIterations: 32,
      maxWebToolCallsPerTurn: 30,
      maxCodeIntelligenceToolCallsPerTurn: 8,
      maxToolCallsPerSession: 1500,
    },
  });
  assert.equal(state.version, CONFIG_VERSION);
  // v61/v62 dropped overrides in [originalDefault, newDefault); v64 preserves legacy defaults for unset local budgets.
  assert.deepEqual(state.engineTuning, {
    maxCodeIntelligenceToolCallsPerTurn: 8,
    maxToolCallsPerSession: 1500,
    maxTaskLoopIterations: 300,
    maxLoopWallSeconds: 7200,
  });
});

test('v62 migrates already-v61 profiles with pre-Nov-11 raises, old defaults, and session/task/wall budgets', () => {
  const state = normalizeState({
    version: 61,
    engineTuning: {
      maxToolsPerTurn: 40,
      cloudMaxToolsPerTurn: 200,
      maxChatLoopIterations: 16,
      cloudMaxChatLoopIterations: 40,
      maxTaskLoopIterations: 60,
      maxWebToolCallsPerTurn: 25,
      cloudMaxWebToolCallsPerTurn: 30,
      maxCodeIntelligenceToolCallsPerTurn: 16,
      maxSubAgentLoopIterations: 25,
      maxToolCallsPerSession: 2000,
      cloudMaxToolCallsPerSession: 5000,
      maxLoopWallSeconds: 3600,
    },
  });
  assert.equal(state.version, CONFIG_VERSION);
  assert.deepEqual(state.engineTuning, {});

  const loweredAndRaised = normalizeState({
    version: 61,
    engine_tuning: {
      maxToolsPerTurn: 10,
      cloudMaxToolsPerTurn: 700,
      maxChatLoopIterations: 5,
      maxTaskLoopIterations: 20,
      maxWebToolCallsPerTurn: 5,
      maxSubAgentLoopIterations: 12,
      maxToolCallsPerSession: 1500,
      maxLoopWallSeconds: 1800,
    },
  });
  assert.deepEqual(loweredAndRaised.engineTuning, {
    maxToolsPerTurn: 10,
    cloudMaxToolsPerTurn: 700,
    maxChatLoopIterations: 5,
    maxTaskLoopIterations: 20,
    maxWebToolCallsPerTurn: 5,
    maxSubAgentLoopIterations: 12,
    maxToolCallsPerSession: 1500,
    maxLoopWallSeconds: 1800,
  });
});

test('v61/v62 keep a lowered value below the original default and values at or above the new default', () => {
  const state = normalizeState({
    version: 60,
    engine_tuning: {
      maxToolsPerTurn: 700,
      cloudMaxToolsPerTurn: 250,
      cloudMaxChatLoopIterations: 41,
      cloudMaxWebToolCallsPerTurn: 99,
      maxSubAgentLoopIterations: 12,
      maxChatLoopIterations: '120',
    },
  });
  assert.deepEqual(state.engineTuning, {
    maxToolsPerTurn: 700,
    maxSubAgentLoopIterations: 12,
    maxTaskLoopIterations: 300,
    maxToolCallsPerSession: 10000,
    maxWebToolCallsPerTurn: 100,
    maxLoopWallSeconds: 7200,
  });
});

test('a config already at v62 is not migrated again', () => {
  const state = normalizeState({ version: 62, engineTuning: { maxToolsPerTurn: 100, maxChatLoopIterations: 40 } });
  assert.deepEqual(state.engineTuning, {
    maxToolsPerTurn: 100,
    maxChatLoopIterations: 40,
    maxTaskLoopIterations: 300,
    maxToolCallsPerSession: 10000,
    maxWebToolCallsPerTurn: 100,
    maxLoopWallSeconds: 7200,
  });
});
