'use strict';

// The launch spec a caller may hand the managed llama-server (llama-server-manager.js):
// the normalizer every IPC payload, restart and refreshed last spec passes through, and
// the MTP comparison the relaunch check uses. Pure; no process or config state.

const { isManagedModelPath } = require('../shell-config-engines');

const MTP_MODES = Object.freeze(['off', 'mtp', 'ngram']);

// Only the five keys a caller may steer; everything else is dropped so an IPC
// payload can never smuggle launch arguments in, and never an executable: the
// binary is the model's saved runtime (accepted only from a main-owned pick) or
// the bundled build. Mirrors the persisted-config normalizer in
// shell-config-engines.js (a local absolute .gguf or Ollama blob path, never a
// network one; bounded draft).
function normalizeSpec(spec, { platform = process.platform } = {}) {
  const source = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null;
  if (!source) {
    return null;
  }
  const normalized = {};
  const modelTag = String(source.modelTag || '').trim();
  const modelPath = String(source.modelPath || '').trim();
  const profileId = String(source.profileId || '').trim().toLowerCase();
  if (modelTag && !/[\r\n\0]/.test(modelTag)) normalized.modelTag = modelTag;
  if (isManagedModelPath(modelPath, { platform })) {
    normalized.modelPath = modelPath;
  }
  if (profileId && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(profileId)) normalized.profileId = profileId;
  if (Number.isInteger(source.contextSize)
      && source.contextSize >= 1024 && source.contextSize <= 1_048_576) {
    normalized.contextSize = source.contextSize;
  }
  const mtp = source.mtp && typeof source.mtp === 'object' ? source.mtp : null;
  const mtpMode = mtp ? String(mtp.mode || '').trim().toLowerCase() : '';
  if (mtp && MTP_MODES.includes(mtpMode)) {
    const draftNMax = Number(mtp.draftNMax);
    normalized.mtp = {
      mode: mtpMode,
      ...(Number.isInteger(draftNMax) && draftNMax >= 1 && draftNMax <= 6 ? { draftNMax } : {}),
    };
  }
  const slotsRaw = Number(source.slots);
  if (Number.isInteger(slotsRaw) && slotsRaw >= 1 && slotsRaw <= 4) normalized.slots = slotsRaw;
  const kvRaw = typeof source.kvCacheType === 'string' ? source.kvCacheType.trim().toLowerCase() : '';
  if (kvRaw === 'f16' || kvRaw === 'q8_0' || kvRaw === 'q4_0') normalized.kvCacheType = kvRaw;
  if (typeof source.skipFitCap === 'boolean') normalized.skipFitCap = source.skipFitCap;
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function sameMtp(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.mode === right.mode && (left.draftNMax || null) === (right.draftNMax || null);
}

module.exports = {
  MTP_MODES,
  normalizeSpec,
  sameMtp,
};
