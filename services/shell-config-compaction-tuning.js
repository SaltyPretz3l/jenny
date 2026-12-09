// Per-model context-window and compaction tunability settings. Additive
// object/string settings with safe defaults - no CONFIG_VERSION bump needed
// (normalizeState backfills on read, same pattern as other settings /
// webSearch). These values flow one-way into the managed-sidecar config
// (context_length_override / token_budget_auto_compact_ratio_by_model /
// token_budget_auto_compact_tokens_by_model /
// compaction_custom_prompt);
// tunability changes apply on the next sidecar (re)initialize, same as every
// other managed-sidecar config field.

const RATIO_MIN = 0.1;
const RATIO_MAX = 0.99;
// Row 166 D3: a per-model compaction point in tokens (the lower of it and the ratio wins).
// Lockstep with sidecar/ai/config_models.py (COMPACT_TOKENS_MIN/MAX): the floor leaves
// room for history beside the tool schemas.
const COMPACT_TOKENS_MIN = 65_536;
const COMPACT_TOKENS_MAX = 10_000_000;
const CUSTOM_PROMPT_MAX_CHARS = 20_000;
const MAX_MODEL_TUNING_ENTRIES = 128;
const MAX_MODEL_ID_CHARS = 240;
// The drawer's presets; any whole number in [MIN, MAX] is accepted too (a
// custom window). MAX is the sidecar's context_length_override ceiling
// (sidecar/ai/config_sections.py): the largest window a local model is trained
// for today (row 205 D3). The tuning preflight holds a model to its own trained
// length and the launch plan to what fits. MIN stays clear of llama-server's
// 1024 floor.
const CONTEXT_LENGTH_STEPS = Object.freeze([
  4096, 8192, 16_384, 32_768, 65_536, 131_072, 262_144,
]);
const CONTEXT_LENGTH_MIN = 2048;
const CONTEXT_LENGTH_MAX = 1_048_576;

function normalizeRatio(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  if (parsed < RATIO_MIN || parsed > RATIO_MAX) {
    return null;
  }
  return parsed;
}

// modelId -> ratio (in [0.1, 0.99]). Entries with an invalid modelId or ratio
// are dropped rather than clamped, so a stale/garbage entry silently
// disappears instead of persisting a surprising clamped value.
function normalizeRatioByModel(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalized = {};
  for (const [modelId, rawRatio] of Object.entries(source)) {
    const key = String(modelId || '').trim().slice(0, MAX_MODEL_ID_CHARS);
    if (!key) {
      continue;
    }
    const ratio = normalizeRatio(rawRatio);
    if (ratio == null) {
      continue;
    }
    normalized[key] = ratio;
    if (Object.keys(normalized).length >= MAX_MODEL_TUNING_ENTRIES) break;
  }
  return normalized;
}

function normalizeCompactTokens(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value < COMPACT_TOKENS_MIN || value > COMPACT_TOKENS_MAX ? null : value;
}

// modelId -> whole-prompt tokens; invalid entries are dropped, not clamped.
function normalizeCompactTokensByModel(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalized = {};
  for (const [modelId, rawTokens] of Object.entries(source)) {
    const key = String(modelId || '').trim().slice(0, MAX_MODEL_ID_CHARS);
    const tokens = normalizeCompactTokens(rawTokens);
    if (!key || tokens == null) continue;
    normalized[key] = tokens;
    if (Object.keys(normalized).length >= MAX_MODEL_TUNING_ENTRIES) break;
  }
  return normalized;
}

function normalizeContextLength(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < CONTEXT_LENGTH_MIN || parsed > CONTEXT_LENGTH_MAX) return null;
  return parsed;
}

function normalizeContextLengthByModel(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalized = {};
  for (const [modelId, rawLength] of Object.entries(source)) {
    const key = String(modelId || '').trim().slice(0, MAX_MODEL_ID_CHARS);
    const contextLength = normalizeContextLength(rawLength);
    if (!key || contextLength == null) continue;
    normalized[key] = contextLength;
    if (Object.keys(normalized).length >= MAX_MODEL_TUNING_ENTRIES) break;
  }
  return normalized;
}

function normalizeCustomPrompt(value) {
  const text = typeof value === 'string' ? value : '';
  return text.trim().slice(0, CUSTOM_PROMPT_MAX_CHARS);
}

function normalizeCompactionTuning(value = {}, legacyState = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    ratioByModel: normalizeRatioByModel(
      source.ratioByModel
      ?? source.ratio_by_model
      ?? legacyState.compactionAutoCompactRatioByModel
      ?? legacyState.compaction_auto_compact_ratio_by_model
    ),
    compactTokensByModel: normalizeCompactTokensByModel(source.compactTokensByModel),
    contextLengthByModel: normalizeContextLengthByModel(
      source.contextLengthByModel
      ?? source.context_length_by_model
      ?? legacyState.contextLengthByModel
      ?? legacyState.context_length_by_model
    ),
    customPrompt: normalizeCustomPrompt(
      source.customPrompt
      ?? source.custom_prompt
      ?? legacyState.compactionCustomPrompt
      ?? legacyState.compaction_custom_prompt
    ),
  };
}

// ShellConfigService methods, installed on its prototype (shell-config-service.js).
const compactionTuningMethods = {
  // Per-model Ollama context window and auto-compact ratio, plus the custom
  // summarization prompt. Applies on the next sidecar (re)initialize.
  getCompactionTuning() {
    return normalizeCompactionTuning(this.state.compactionTuning);
  },

  setCompactionTuning(patch = {}) {
    const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const { modelId, ratio, contextLength, customPrompt, compactTokens } = source;
    const current = this.getCompactionTuning();
    const nextRatioByModel = { ...current.ratioByModel };
    const nextContextLengthByModel = { ...current.contextLengthByModel };
    const nextCompactTokensByModel = { ...current.compactTokensByModel };
    const normalizedModelId = String(modelId || '').trim();
    const hasRatio = Object.prototype.hasOwnProperty.call(source, 'ratio');
    const hasContextLength = Object.prototype.hasOwnProperty.call(source, 'contextLength');
    const normalizedRatio = ratio == null ? null : normalizeRatio(ratio);
    if (normalizedModelId && hasRatio) {
      if (normalizedRatio == null) delete nextRatioByModel[normalizedModelId];
      else nextRatioByModel[normalizedModelId] = normalizedRatio;
    }
    if (normalizedModelId && Object.prototype.hasOwnProperty.call(source, 'compactTokens')) {
      const normalizedTokens = compactTokens == null ? null : normalizeCompactTokens(compactTokens);
      if (compactTokens == null) delete nextCompactTokensByModel[normalizedModelId];
      else if (normalizedTokens != null) nextCompactTokensByModel[normalizedModelId] = normalizedTokens;
    }
    if (normalizedModelId && hasContextLength) {
      if (contextLength == null) delete nextContextLengthByModel[normalizedModelId];
      else {
        const normalizedContextLength = normalizeContextLength(contextLength);
        if (normalizedContextLength != null) {
          nextContextLengthByModel[normalizedModelId] = normalizedContextLength;
        }
      }
    }
    const nextTuning = normalizeCompactionTuning({
      ratioByModel: nextRatioByModel,
      compactTokensByModel: nextCompactTokensByModel,
      contextLengthByModel: nextContextLengthByModel,
      customPrompt: customPrompt === undefined ? current.customPrompt : customPrompt,
    });
    if (JSON.stringify(nextTuning) === JSON.stringify(current)) {
      return current;
    }
    const contextLengthChanged = JSON.stringify(nextTuning.contextLengthByModel)
      !== JSON.stringify(current.contextLengthByModel);
    return this._writeState(
      { ...this.state, compactionTuning: nextTuning },
      contextLengthChanged ? 'context_length_tuning_updated' : 'compaction_tuning_updated'
    ).compactionTuning;
  },
};

module.exports = {
  compactionTuningMethods,
  RATIO_MIN,
  RATIO_MAX,
  CUSTOM_PROMPT_MAX_CHARS,
  COMPACT_TOKENS_MIN,
  COMPACT_TOKENS_MAX,
  CONTEXT_LENGTH_STEPS,
  CONTEXT_LENGTH_MIN,
  CONTEXT_LENGTH_MAX,
  normalizeRatio,
  normalizeRatioByModel,
  normalizeCompactTokensByModel,
  normalizeContextLength,
  normalizeContextLengthByModel,
  normalizeCustomPrompt,
  normalizeCompactionTuning,
};
