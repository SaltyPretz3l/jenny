// The retired History scope setting (row 230) is ignored and dropped here, so a session saved with
// it still loads: every send, preview and compaction payload carries the whole session history.
const DEFAULT_CONTEXT_PREFERENCES = Object.freeze({
  include_personality: true,
  include_memory: true,
  include_git_context: true,
  include_codebase_context: true,
  include_active_file_context: true,
  // Memory v2: "Don't remember this chat" (capture off for this session only).
  memory_opt_out: false,
});

function normalizeBoolean(value, fallback) {
  if (value === true || value === false) {
    return value;
  }
  return fallback;
}

// [snake_case key, camelCase alias] for every boolean preference, in warning order.
const BOOLEAN_PREFERENCE_KEYS = Object.freeze([
  ['include_personality', 'includePersonality'],
  ['include_memory', 'includeMemory'],
  ['include_git_context', 'includeGitContext'],
  ['include_codebase_context', 'includeCodebaseContext'],
  ['include_active_file_context', 'includeActiveFileContext'],
  ['memory_opt_out', 'memoryOptOut'],
]);

function readPreference(source, key, alias) {
  return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : source[alias];
}

function inspectContextPreferences(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const warnings = [];
  const normalized = {};
  for (const [key, alias] of BOOLEAN_PREFERENCE_KEYS) {
    const raw = readPreference(source, key, alias);
    normalized[key] = normalizeBoolean(raw, DEFAULT_CONTEXT_PREFERENCES[key]);
    if (typeof raw !== 'undefined' && typeof raw !== 'boolean') {
      warnings.push(`context_preferences.${key}`);
    }
  }
  return {
    normalized,
    warnings,
  };
}

function normalizeContextPreferences(value) {
  return inspectContextPreferences(value).normalized;
}

module.exports = {
  DEFAULT_CONTEXT_PREFERENCES,
  inspectContextPreferences,
  normalizeContextPreferences,
};
