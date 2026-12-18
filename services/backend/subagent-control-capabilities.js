'use strict';

// Independent subagent-control capability negotiation (row 257 Wave 0: A+B).
// Each control (stop, message) is negotiated separately from chat_workspace_capabilities
// and intersected with what this desktop process's feature flags allow. Hosted or legacy
// sidecars resolve to all-false so callers fail closed without falling back to session Stop.

const SUBAGENT_CONTROL_VERSION = 1;
const SUBAGENT_CONTROL_FLAGS = Object.freeze([
  'stop',
  'message',
]);
const ALLOWED_KEYS = new Set(['schema_version', ...SUBAGENT_CONTROL_FLAGS]);
const FEATURE_FLAG_BY_CAPABILITY = Object.freeze({
  stop: 'subagent_stop',
  message: 'subagent_message',
});

function freezeCapabilities(source = {}) {
  const result = { schema_version: SUBAGENT_CONTROL_VERSION };
  for (const key of SUBAGENT_CONTROL_FLAGS) {
    result[key] = source[key] === true;
  }
  return Object.freeze(result);
}

const EMPTY_SUBAGENT_CONTROL_CAPABILITIES = freezeCapabilities({});

function isCapabilityEnabledByFlags(key, featureFlags = {}) {
  const flags = featureFlags && typeof featureFlags === 'object' ? featureFlags : {};
  const flagKey = FEATURE_FLAG_BY_CAPABILITY[key];
  if (!flagKey) return false;
  return flags[flagKey] !== false;
}

function buildRequestedSubagentControlCapabilities(featureFlags = {}) {
  const requested = {};
  for (const key of SUBAGENT_CONTROL_FLAGS) {
    requested[key] = isCapabilityEnabledByFlags(key, featureFlags);
  }
  return freezeCapabilities(requested);
}

function isClosedCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (value.schema_version !== SUBAGENT_CONTROL_VERSION) return false;
  if (!keys.every((key) => ALLOWED_KEYS.has(key))) return false;
  for (const key of SUBAGENT_CONTROL_FLAGS) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return false;
  }
  return true;
}

function intersectSubagentControlCapabilities(requested, ack) {
  if (!isClosedCapabilities(requested) || !isClosedCapabilities(ack)) {
    return EMPTY_SUBAGENT_CONTROL_CAPABILITIES;
  }
  const merged = {};
  for (const key of SUBAGENT_CONTROL_FLAGS) {
    merged[key] = requested[key] === true && ack[key] === true;
  }
  return freezeCapabilities(merged);
}

module.exports = {
  EMPTY_SUBAGENT_CONTROL_CAPABILITIES,
  FEATURE_FLAG_BY_CAPABILITY,
  SUBAGENT_CONTROL_FLAGS,
  SUBAGENT_CONTROL_VERSION,
  buildRequestedSubagentControlCapabilities,
  intersectSubagentControlCapabilities,
  isCapabilityEnabledByFlags,
};
