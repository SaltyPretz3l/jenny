const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_CONTEXT_PREFERENCES,
  inspectContextPreferences,
  normalizeContextPreferences,
} = require('../services/backend/context-preferences');

/* ── normalizeContextPreferences ── */

test('normalizeContextPreferences returns defaults for empty input', () => {
  const result = normalizeContextPreferences({});
  assert.deepEqual(result, DEFAULT_CONTEXT_PREFERENCES);
});

test('normalizeContextPreferences returns defaults for null', () => {
  const result = normalizeContextPreferences(null);
  assert.deepEqual(result, DEFAULT_CONTEXT_PREFERENCES);
});

test('normalizeContextPreferences returns defaults for array', () => {
  const result = normalizeContextPreferences([]);
  assert.deepEqual(result, DEFAULT_CONTEXT_PREFERENCES);
});

test('normalizeContextPreferences normalizes valid input', () => {
  const result = normalizeContextPreferences({
    include_personality: false,
    include_memory: false,
  });
  assert.equal(result.include_personality, false);
  assert.equal(result.include_memory, false);
});

test('normalizeContextPreferences accepts camelCase aliases', () => {
  const result = normalizeContextPreferences({
    includePersonality: false,
    includeMemory: false,
  });
  assert.equal(result.include_personality, false);
  assert.equal(result.include_memory, false);
});

test('normalizeContextPreferences prefers snake_case over camelCase', () => {
  const result = normalizeContextPreferences({
    include_personality: true,
    includePersonality: false,
  });
  assert.equal(result.include_personality, true);
});

test('normalizeContextPreferences falls back booleans for non-boolean values', () => {
  const result = normalizeContextPreferences({
    include_personality: 'yes',
    include_memory: 1,
  });
  assert.equal(result.include_personality, DEFAULT_CONTEXT_PREFERENCES.include_personality);
  assert.equal(result.include_memory, DEFAULT_CONTEXT_PREFERENCES.include_memory);
});

/* ── inspectContextPreferences ── */

test('inspectContextPreferences returns warnings for invalid values', () => {
  const { normalized, warnings } = inspectContextPreferences({
    include_personality: 'not_boolean',
    include_memory: 42,
  });
  assert.equal(normalized.include_personality, true);
  assert.ok(warnings.some((w) => w.includes('include_personality')));
  assert.ok(warnings.some((w) => w.includes('include_memory')));
});

test('inspectContextPreferences returns no warnings for valid input', () => {
  const { warnings } = inspectContextPreferences({
    include_personality: true,
    include_memory: false,
  });
  assert.equal(warnings.length, 0);
});

// Row 230 R2: the History scope setting is retired. A session saved with it still loads, the key is
// dropped, and nothing about it is worth a warning.
test('normalizeContextPreferences drops a stale history_scope and keeps the other preferences', () => {
  for (const stale of ['recent', 'fresh', 'session', 'galaxy']) {
    const result = normalizeContextPreferences({ history_scope: stale, historyScope: stale, include_memory: false });
    assert.equal('history_scope' in result, false, `${stale} is dropped`);
    assert.equal('historyScope' in result, false);
    assert.equal(result.include_memory, false);
    assert.equal(result.include_personality, true);
  }
  assert.equal('history_scope' in DEFAULT_CONTEXT_PREFERENCES, false);
});

test('inspectContextPreferences emits no warning for a stale history_scope', () => {
  const { normalized, warnings } = inspectContextPreferences({ history_scope: 'galaxy', include_memory: 42 });
  assert.deepEqual(warnings, ['context_preferences.include_memory']);
  assert.equal('history_scope' in normalized, false);
});

test('inspectContextPreferences does not warn for missing keys', () => {
  const { warnings } = inspectContextPreferences({});
  assert.equal(warnings.length, 0);
});

test('normalizeContextPreferences drops retired research compatibility keys', () => {
  const result = normalizeContextPreferences({
    include_research_mode: true,
    includeResearchMode: true,
  });
  assert.equal(Object.hasOwn(result, 'include_research_mode'), false);
  assert.equal(Object.hasOwn(result, 'includeResearchMode'), false);
});

/* ── include_codebase_context ── */

test('normalizeContextPreferences defaults include_codebase_context to true', () => {
  const result = normalizeContextPreferences({});
  assert.equal(result.include_codebase_context, true);
});

test('normalizeContextPreferences preserves include_codebase_context false', () => {
  const result = normalizeContextPreferences({ include_codebase_context: false });
  assert.equal(result.include_codebase_context, false);
});

test('normalizeContextPreferences accepts camelCase includeCodebaseContext', () => {
  const result = normalizeContextPreferences({ includeCodebaseContext: false });
  assert.equal(result.include_codebase_context, false);
});

test('normalizeContextPreferences prefers snake_case include_codebase_context over camelCase', () => {
  const result = normalizeContextPreferences({
    include_codebase_context: true,
    includeCodebaseContext: false,
  });
  assert.equal(result.include_codebase_context, true);
});

test('inspectContextPreferences warns on non-boolean include_codebase_context', () => {
  const { warnings } = inspectContextPreferences({ include_codebase_context: 'yes' });
  assert.ok(warnings.some((w) => w.includes('include_codebase_context')));
});

test('inspectContextPreferences does not warn for boolean include_codebase_context', () => {
  const { warnings } = inspectContextPreferences({ include_codebase_context: false });
  assert.ok(!warnings.some((w) => w.includes('include_codebase_context')));
});

/* ── include_active_file_context ── */

test('normalizeContextPreferences defaults include_active_file_context to true', () => {
  const result = normalizeContextPreferences({});
  assert.equal(result.include_active_file_context, true);
});

test('normalizeContextPreferences preserves include_active_file_context false', () => {
  const result = normalizeContextPreferences({ include_active_file_context: false });
  assert.equal(result.include_active_file_context, false);
});

test('normalizeContextPreferences accepts camelCase includeActiveFileContext', () => {
  const result = normalizeContextPreferences({ includeActiveFileContext: false });
  assert.equal(result.include_active_file_context, false);
});

test('normalizeContextPreferences prefers snake_case include_active_file_context over camelCase', () => {
  const result = normalizeContextPreferences({
    include_active_file_context: true,
    includeActiveFileContext: false,
  });
  assert.equal(result.include_active_file_context, true);
});

test('inspectContextPreferences warns on non-boolean include_active_file_context', () => {
  const { warnings } = inspectContextPreferences({ include_active_file_context: 'yes' });
  assert.ok(warnings.some((w) => w.includes('include_active_file_context')));
});

test('inspectContextPreferences does not warn for boolean include_active_file_context', () => {
  const { warnings } = inspectContextPreferences({ include_active_file_context: false });
  assert.ok(!warnings.some((w) => w.includes('include_active_file_context')));
});

/* ── memory_opt_out (memory v2, row 58) ── */

test('memory_opt_out defaults to false and round-trips both spellings', () => {
  assert.equal(DEFAULT_CONTEXT_PREFERENCES.memory_opt_out, false);
  assert.equal(normalizeContextPreferences({}).memory_opt_out, false);
  assert.equal(normalizeContextPreferences({ memory_opt_out: true }).memory_opt_out, true);
  assert.equal(normalizeContextPreferences({ memoryOptOut: true }).memory_opt_out, true);
  assert.equal(normalizeContextPreferences({ memory_opt_out: false, memoryOptOut: true }).memory_opt_out, false);
});

test('a malformed memory_opt_out falls back to false with a warning', () => {
  const { normalized, warnings } = inspectContextPreferences({ memory_opt_out: 'yes' });
  assert.equal(normalized.memory_opt_out, false);
  assert.ok(warnings.includes('context_preferences.memory_opt_out'));
});
