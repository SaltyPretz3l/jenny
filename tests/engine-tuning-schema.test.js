const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ENGINE_TUNING_FIELDS,
  ENGINE_TUNING_GROUPS,
  SCOPE_CLOUD,
  SCOPE_LOCAL,
  getFieldDefinition,
  isEngineTuningValueInRange,
  normalizeEngineTuningValue,
} = require('../shared/engine-tuning-schema');

const ENGINE_TUNING_KEYS = ENGINE_TUNING_FIELDS.map((field) => field.key);

const CONFIG_PY_PATH = path.join(__dirname, '..', 'sidecar', 'ai', 'config.py');
const CONFIG_PY_SOURCE = fs.readFileSync(CONFIG_PY_PATH, 'utf8');

/* Identifiers the sidecar uses as a `default=` instead of a numeric literal,
 * mapped to the value the UI must show. None today: the chat limit stopped
 * defaulting to `max_loop_iterations` on 2026-11-11. */
const SYMBOLIC_DEFAULTS = Object.freeze({});

/* Bounds the schema INTENTIONALLY narrows relative to config.py. Each entry needs
 * a reason: the guard's whole value is that an unexplained divergence fails. */
const INTENTIONAL_BOUND_OVERRIDES = Object.freeze({
  token_budget_tool_overhead: Object.freeze({
    min: 1,
    reason: 'config.py parses min_value=0 but then applies `... or None`, so a stored '
      + '0 is indistinguishable from unset. Offering 0 in the UI would be a control '
      + 'whose value silently means "no override".',
  }),
});

/* A key is parsed either by an explicit coercer call on raw_config.get("key") or by a row of
 * a field table (`"key": partial(_as_bounded_int, default=..., ...)`, read by parse_field_table). */
function sidecarReadsKey(rawKey) {
  return CONFIG_PY_SOURCE.includes(`raw_config.get("${rawKey}")`)
    || new RegExp(`^\\s*"${rawKey}":\\s*(?:partial\\(\\s*)?_as_\\w+`, 'm').test(CONFIG_PY_SOURCE);
}

/* Pull the bounds the sidecar actually parses for one raw_config key. Returns
 * null for keys parsed by a helper that carries no default (the optional
 * ratio/budget fields), which the caller asserts about separately. */
function parseSidecarBounds(rawKey) {
  const callRe = new RegExp(
    `_as_(?:optional_)?bounded_(?:int|float)\\(\\s*raw_config\\.get\\(\\s*"${rawKey}"\\s*\\)\\s*,([^)]*)\\)`,
    'm'
  );
  const rowRe = new RegExp(
    `^\\s*"${rawKey}":\\s*partial\\(\\s*_as_(?:optional_)?bounded_(?:int|float)\\s*,([^)]*)\\)`,
    'm'
  );
  const match = CONFIG_PY_SOURCE.match(callRe) || CONFIG_PY_SOURCE.match(rowRe);
  if (!match) return null;
  const body = match[1];
  const read = (name) => {
    const found = body.match(new RegExp(`${name}\\s*=\\s*([A-Za-z0-9_.]+)`));
    if (!found) return undefined;
    const token = found[1];
    if (Object.prototype.hasOwnProperty.call(SYMBOLIC_DEFAULTS, token)) {
      return SYMBOLIC_DEFAULTS[token];
    }
    const numeric = Number(token.replace(/_/g, ''));
    return Number.isFinite(numeric) ? numeric : undefined;
  };
  return { default: read('default'), min: read('min_value'), max: read('max_value') };
}

test('every schema field names a raw_config key the sidecar actually parses', () => {
  for (const field of ENGINE_TUNING_FIELDS) {
    assert.ok(field.rawKey, `${field.key} must declare a rawKey`);
    assert.ok(
      sidecarReadsKey(field.rawKey),
      `${field.key}: sidecar/ai/config.py never reads raw_config["${field.rawKey}"]`
    );
  }
});

/* THE drift guard. The schema is hand-written but its numbers are not opinions -
 * they mirror sidecar/ai/config.py. An exploration pass already got
 * tools_python_runtime_max_memory_mb wrong (claimed 1-8192, actually 64-4096),
 * which is exactly the failure this test exists to catch. */
test('schema bounds and defaults mirror sidecar/ai/config.py exactly', () => {
  const checked = [];
  for (const field of ENGINE_TUNING_FIELDS) {
    const sidecar = parseSidecarBounds(field.rawKey);
    if (!sidecar) continue;
    checked.push(field.key);
    const intentional = INTENTIONAL_BOUND_OVERRIDES[field.rawKey] || {};
    if (sidecar.min !== undefined) {
      const expectedMin = intentional.min !== undefined ? intentional.min : sidecar.min;
      assert.equal(field.min, expectedMin, `${field.key}: min drifted from config.py`);
    }
    if (sidecar.max !== undefined) {
      const expectedMax = intentional.max !== undefined ? intentional.max : sidecar.max;
      assert.equal(field.max, expectedMax, `${field.key}: max drifted from config.py`);
    }
    // The optional-ratio helpers carry no default, and the two `... or None`
    // int fields declare default=0 purely to mean "unset" - the schema models
    // both as `default: null`, so only compare where a real default exists.
    if (sidecar.default !== undefined && field.default !== null && sidecar.default !== 0) {
      assert.equal(
        field.default,
        sidecar.default,
        `${field.key}: default drifted from config.py`
      );
    }
  }
  // Guard the guard: if the regex stops matching, this test would silently
  // check nothing at all.
  assert.ok(
    checked.length >= 24,
    `expected to verify most fields against config.py, only matched ${checked.length}: ${checked.join(', ')}`
  );
});

test('every intentional bound override still diverges and still explains itself', () => {
  // Without this, an allowlist entry outlives the divergence it excused and
  // silently stops guarding the field it names.
  for (const [rawKey, override] of Object.entries(INTENTIONAL_BOUND_OVERRIDES)) {
    assert.ok(override.reason, `${rawKey}: an intentional override must state why`);
    const field = ENGINE_TUNING_FIELDS.find((candidate) => candidate.rawKey === rawKey);
    assert.ok(field, `${rawKey}: allowlisted but no schema field uses it`);
    const sidecar = parseSidecarBounds(rawKey);
    assert.ok(sidecar, `${rawKey}: allowlisted but config.py no longer parses it`);
    for (const bound of ['min', 'max']) {
      if (override[bound] === undefined) continue;
      assert.notEqual(
        override[bound],
        sidecar[bound],
        `${rawKey}: ${bound} override now matches config.py - delete the allowlist entry`
      );
    }
  }
});

test('local and cloud twin scopes stay separated and cloud defaults remain cost-bounded', () => {
  const pairs = [
    ['maxChatLoopIterations', 'cloudMaxChatLoopIterations'],
    ['maxTaskLoopIterations', 'cloudMaxTaskLoopIterations'],
    ['maxToolsPerTurn', 'cloudMaxToolsPerTurn'],
    ['maxToolCallsPerSession', 'cloudMaxToolCallsPerSession'],
    ['maxWebToolCallsPerTurn', 'cloudMaxWebToolCallsPerTurn'],
    ['toolsExecutionTimeoutSeconds', 'cloudToolsExecutionTimeoutSeconds'],
  ];
  for (const [localKey, cloudKey] of pairs) {
    const local = getFieldDefinition(localKey);
    const cloud = getFieldDefinition(cloudKey);
    assert.ok(local && cloud, `${localKey}/${cloudKey} must both exist`);
    assert.equal(local.scope, SCOPE_LOCAL, `${localKey} belongs on the local pane`);
    assert.equal(cloud.scope, SCOPE_CLOUD, `${cloudKey} belongs on the cloud pane`);
    assert.ok(cloud.default > 0, `${cloudKey} retains a positive default (${cloud.default})`);
  }
});

test('field keys are unique and every field carries renderable metadata', () => {
  assert.equal(new Set(ENGINE_TUNING_KEYS).size, ENGINE_TUNING_KEYS.length);
  const groupIds = new Set(ENGINE_TUNING_GROUPS.map((group) => group.id));
  for (const field of ENGINE_TUNING_FIELDS) {
    assert.ok(field.label, `${field.key} needs a label`);
    assert.ok(groupIds.has(field.group), `${field.key} references unknown group ${field.group}`);
    assert.ok(['local', 'cloud', 'shared'].includes(field.scope), `${field.key} scope`);
    assert.ok(['A', 'B', 'C'].includes(field.tier), `${field.key} tier`);
    assert.ok(Number.isFinite(field.min) && Number.isFinite(field.max), `${field.key} bounds`);
    assert.ok(field.min < field.max, `${field.key}: min must be below max`);
    if (field.default !== null) {
      assert.ok(
        field.default >= field.min && field.default <= field.max,
        `${field.key}: default ${field.default} sits outside its own bounds`
      );
    }
  }
});

test('normalizeEngineTuningValue drops rather than clamps, matching the sidecar', () => {
  // Out of range must NOT clamp to the bound: config.py's _as_bounded_int
  // returns `default` for an out-of-range value, so clamping here would make
  // the UI show a value the engine never received.
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', 100001), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', -1), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', 0), null); // default (explicit unlimited)
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', 100), 100);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', 1), 1);
});

test('normalizeEngineTuningValue drops values equal to the default', () => {
  // The "Modified" badge and reset-enablement are defined as
  // hasOwnProperty(values, key), which only holds if defaults never persist.
  for (const field of ENGINE_TUNING_FIELDS) {
    if (field.default === null) continue;
    assert.equal(
      normalizeEngineTuningValue(field.key, field.default),
      null,
      `${field.key}: default value must never persist as an override`
    );
  }
});

test('normalizeEngineTuningValue rejects malformed and unknown input', () => {
  assert.equal(normalizeEngineTuningValue('nopeNotAField', 5), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', null), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', ''), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', 'abc'), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', NaN), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', Infinity), null);
  assert.equal(normalizeEngineTuningValue('maxToolsPerTurn', 7.5), null);
  // A float field accepts fractional input where an integer field would not.
  assert.equal(normalizeEngineTuningValue('tokenBudgetAutoCompactRatio', 0.85), 0.85);
});

test('isEngineTuningValueInRange separates invalid from merely-default', () => {
  // The service needs this distinction: writing the default is a legitimate
  // reset, while an out-of-bounds value is a rejection.
  assert.equal(isEngineTuningValueInRange('maxToolsPerTurn', 20), true);
  assert.equal(isEngineTuningValueInRange('maxToolsPerTurn', 0), true);
  assert.equal(isEngineTuningValueInRange('maxToolsPerTurn', 100001), false);
  assert.equal(isEngineTuningValueInRange('nopeNotAField', 5), false);
  assert.equal(isEngineTuningValueInRange('maxToolsPerTurn', 7.5), false);
});

test('every field carries plain-language help and valid quick picks', () => {
  for (const field of ENGINE_TUNING_FIELDS) {
    assert.ok(field.help.length >= 20, `${field.key} help is a real sentence`);
    assert.ok(Array.isArray(field.presets) && field.presets.length >= 2, `${field.key} has quick picks`);
    for (const preset of field.presets) {
      assert.ok(isEngineTuningValueInRange(field.key, preset.value), `${field.key} preset ${preset.value} in range`);
      assert.equal(typeof preset.label, 'string');
      assert.ok(preset.label.length > 0);
    }
    const values = field.presets.map((preset) => preset.value);
    assert.equal(new Set(values).size, values.length, `${field.key} presets are distinct`);
    assert.deepEqual(values, [...values].sort((a, b) => a - b), `${field.key} presets ascend`);
  }
  for (const group of ENGINE_TUNING_GROUPS) {
    assert.ok(group.help && group.help.length >= 20, `group ${group.id} explains itself`);
  }
});

test('every field persists through the one owned storage path', () => {
  // maxBudgetUsd used to be a bare top-level key with no setter anywhere. Folding
  // it into the owned block leaves exactly one write path, and the
  // managed-sidecar resolver's legacy-key fallback keeps old configs readable.
  for (const field of ENGINE_TUNING_FIELDS) {
    assert.equal(
      field.storage,
      'engineTuning',
      `${field.key}: a second storage path would reintroduce two sources of truth`
    );
  }
});

test('local turn working-time limit is schema-owned and defaults to explicit unlimited (0)', () => {
  const field = getFieldDefinition('maxLoopWallSeconds');

  assert.equal(field.rawKey, 'max_loop_wall_seconds');
  assert.equal(field.default, 0);
  assert.equal(field.min, 0);
  assert.equal(field.max, 86_400);
  assert.deepEqual(field.presets.map((preset) => preset.value), [0, 3_600, 7_200]);
  assert.match(field.help, /approval.*does not count/i);
  assert.equal(
    ENGINE_TUNING_KEYS.some((key) => getFieldDefinition(key).rawKey === 'cloud_max_loop_wall_seconds'),
    false,
    'cloud timing remains an internal engine profile rather than a misleading local setting'
  );
});

test('W2-4: code intelligence is shared and local conversation picks include explicit unlimited', () => {
  assert.equal(getFieldDefinition('maxCodeIntelligenceToolCallsPerTurn').scope, 'shared');
  assert.deepEqual(getFieldDefinition('maxToolCallsPerSession').presets.map(pick => pick.value), [0, 2000, 10000]);
  for (const key of ['maxLoopIterations', 'tokenBudgetReservedForSummary', 'tokenBudgetToolOverhead', 'tokenBudgetAutoCompactRatio', 'maxBudgetUsd']) assert.ok(getFieldDefinition(key));
});

/* Row 261: local work budgets represent unlimited explicitly via 0; cloud budgets
 * stay cost-bounded with their pre-261 defaults unchanged. */
const WORK_BUDGET_TABLE = Object.freeze({
  maxToolsPerTurn: { default: 0, max: 100000, presets: [0, 100, 500], explicitUnlimited: true },
  cloudMaxToolsPerTurn: { default: 500, max: 1000, presets: [100, 500, 1000], explicitUnlimited: false },
  maxChatLoopIterations: { default: 0, max: 10000, presets: [0, 40, 300], explicitUnlimited: true },
  cloudMaxChatLoopIterations: { default: 300, max: 1000, presets: [40, 300, 1000], explicitUnlimited: false },
  maxTaskLoopIterations: { default: 0, max: 10000, presets: [0, 100, 300], explicitUnlimited: true },
  cloudMaxTaskLoopIterations: { default: 300, max: 1000, presets: [100, 300, 1000], explicitUnlimited: false },
  maxWebToolCallsPerTurn: { default: 0, max: 1000, presets: [0, 30, 100], explicitUnlimited: true },
  cloudMaxWebToolCallsPerTurn: { default: 100, max: 500, presets: [30, 100, 500], explicitUnlimited: false },
  maxCodeIntelligenceToolCallsPerTurn: { default: 50, max: 500, presets: [16, 50, 500], explicitUnlimited: false },
  maxSubAgentLoopIterations: { default: 60, max: 200, presets: [25, 60, 200], explicitUnlimited: false },
  maxToolCallsPerSession: { default: 0, max: 100000, presets: [0, 2000, 10000], explicitUnlimited: true },
  cloudMaxToolCallsPerSession: { default: 10000, max: 100000, presets: [2000, 10000, 100000], explicitUnlimited: false },
});

test('every work budget carries its bounds and explicit No limit representation', () => {
  for (const [key, expected] of Object.entries(WORK_BUDGET_TABLE)) {
    const field = getFieldDefinition(key);
    assert.equal(field.default, expected.default, `${key} default`);
    assert.equal(field.max, expected.max, `${key} max`);
    assert.deepEqual(field.presets.map((preset) => preset.value), expected.presets, `${key} presets`);
    if (expected.explicitUnlimited) {
      assert.equal(field.presets[0].value, 0, `${key}: explicit unlimited is 0`);
      assert.equal(field.presets[0].label, 'No limit', `${key}: 0 chip is labelled No limit`);
    } else {
      const last = field.presets[field.presets.length - 1];
      assert.equal(last.value, field.max, `${key}: the last chip is the field maximum`);
      assert.equal(last.label, String(field.max), `${key}: finite ceilings display their honest numeric limit, never 'No limit'`);
    }
    assert.equal(normalizeEngineTuningValue(key, field.max + 1), null, `${key}: one past the ceiling is rejected`);
  }
});

test('the turn working-time limit supports explicit unlimited (0) and finite user caps', () => {
  const field = getFieldDefinition('maxLoopWallSeconds');
  assert.equal(field.max, 86_400);
  assert.equal(field.presets[0].value, 0);
  assert.equal(field.presets[0].label, 'No limit');
  assert.equal(normalizeEngineTuningValue('maxLoopWallSeconds', 3600), 3600);
});

test('the data file query limits (row 238) carry the sidecar bounds and sit with the other tool timeouts', () => {
  const expected = {
    toolsDatasetTimeoutSeconds: { rawKey: 'tools_dataset_timeout_seconds', unit: 'seconds', min: 5, max: 600, step: 5, default: 120, presets: [60, 120, 300], group: 'timeouts' },
    toolsDatasetMaxMemoryMb: { rawKey: 'tools_dataset_max_memory_mb', unit: 'MB', min: 512, max: 16384, step: 256, default: 2048, presets: [1024, 2048, 4096], group: 'timeouts' },
    toolsDatasetMaxSpillGb: { rawKey: 'tools_dataset_max_spill_gb', unit: 'GB', min: 1, max: 64, step: 1, default: 8, presets: [4, 8, 16], group: 'timeouts' },
  };
  for (const [key, want] of Object.entries(expected)) {
    const field = getFieldDefinition(key);
    assert.ok(field, `${key} is in the schema`);
    assert.equal(field.rawKey, want.rawKey);
    assert.equal(field.type, 'integer');
    assert.equal(field.unit, want.unit);
    assert.equal(field.min, want.min);
    assert.equal(field.max, want.max);
    assert.equal(field.step, want.step);
    assert.equal(field.default, want.default);
    assert.deepEqual(field.presets.map((preset) => preset.value), want.presets);
    assert.equal(field.group, want.group);
    assert.equal(normalizeEngineTuningValue(key, want.max + 1), null, `${key}: one past the maximum is rejected`);
    assert.equal(normalizeEngineTuningValue(key, want.min - 1), null, `${key}: one under the minimum is rejected`);
    assert.equal(normalizeEngineTuningValue(key, want.default), null, `${key}: the default is not stored`);
  }
});
