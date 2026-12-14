'use strict';

// Jenny's short list of models for her built-in engine (row 191 C3). This file only names models
// and picks one for this computer; the live listing (`llamaServer.listHfGgufRepo`) and the download
// (`startHfGgufDownload`) do the rest later. The config is read as untrusted input: strict
// validation, every array and string bounded, and a failure logs a short code only.

const { parseHfAddress } = require('./hf-gguf-repo');

const VERSION_ID = /^[A-Za-z0-9._-]{1,96}$/;
const MAX_MODELS = 5;
const MAX_ID_CHARS = 64;
const MAX_LABEL_CHARS = 120;

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function shortString(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Returns a clean copy of the list, or throws an error whose `code` names the first fault.
function validateBuiltinModels(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw failure('not_object');
  if (json.version !== 1) throw failure('bad_version');
  const list = json.models;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_MODELS) throw failure('bad_models');
  const seen = new Set();
  return list.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw failure('bad_entry');
    if (!shortString(raw.id, MAX_ID_CHARS) || !shortString(raw.label, MAX_LABEL_CHARS)) throw failure('bad_entry');
    if (typeof raw.hfAddress !== 'string' || !parseHfAddress(raw.hfAddress)) throw failure('bad_address');
    if (typeof raw.versionId !== 'string' || !VERSION_ID.test(raw.versionId)) throw failure('bad_version_id');
    if (!count(raw.downloadBytes) || !count(raw.minVramBytes)) throw failure('bad_number');
    if (seen.has(raw.id)) throw failure('duplicate_id');
    seen.add(raw.id);
    return {
      id: raw.id, label: raw.label, hfAddress: raw.hfAddress, versionId: raw.versionId,
      downloadBytes: raw.downloadBytes, minVramBytes: raw.minVramBytes,
    };
  });
}

// The pick is the largest entry that fits the card. `fit`: 'fits' (memory known and more than the
// smallest entry fits), 'small_card' (memory known but only the smallest fits, or nothing does: the
// smallest is offered), 'unknown_card' (memory unreadable: the smallest).
// `vramBytes` is the card's memory whenever it is known, for "fits your {n} GB graphics card".
function pickModel(models, vramBytes) {
  const sorted = [...models].sort((a, b) => a.minVramBytes - b.minVramBytes);
  const toPick = (model, fit, extra) => ({
    id: model.id, label: model.label, hfAddress: model.hfAddress, versionId: model.versionId,
    downloadBytes: model.downloadBytes, fit, ...extra,
  });
  if (!count(vramBytes)) return toPick(sorted[0], 'unknown_card');
  const fitting = sorted.filter((model) => model.minVramBytes <= vramBytes);
  if (fitting.length <= 1) return toPick(sorted[0], 'small_card', { vramBytes });
  return toPick(fitting[fitting.length - 1], 'fits', { vramBytes });
}

function createBuiltinOffer({ loadModels, resolveEngineBinary, readVramBytes, logger = null } = {}) {
  const warn = (code) => {
    try { logger?.('WARN', 'setup.builtin_offer_unavailable', { code }); } catch (_error) { /* diagnostics only */ }
  };
  async function getOffer() {
    let models;
    try {
      models = validateBuiltinModels(await loadModels());
    } catch (error) {
      warn(typeof error?.code === 'string' && /^[a-z_]{1,32}$/.test(error.code) ? error.code : 'unreadable');
      return { ok: false, code: 'builtin_offer_unavailable' };
    }
    let binary;
    try { binary = String((await resolveEngineBinary()) || ''); } catch (_error) { binary = ''; }
    if (!binary) return { ok: true, available: false, pick: null, reason: 'engine_missing' };
    let vramBytes;
    try { vramBytes = await readVramBytes(); } catch (_error) { vramBytes = null; }
    return { ok: true, available: true, pick: pickModel(models, vramBytes), reason: '' };
  }
  return { getOffer };
}

// The offer wired to this app: the shipped list, the engine program the llama-server manager
// resolves (same arguments as services/main/llama-server-manager.js resolveBundledPath), and the
// graphics memory the Library's fit maths already reads from the sidecar's hardware profile.
function createAppBuiltinOffer({ backendService = null, processRef = process, repoRoot, logger = null } = {}) {
  return createBuiltinOffer({
    loadModels: () => require('../config/first-run-builtin-models.json'),
    resolveEngineBinary: () => require('./llama-server-lifecycle').resolveBinaryPath({
      repoRoot, resourcesPath: processRef.resourcesPath,
    }),
    readVramBytes: async () => {
      if (!backendService) return null;
      const { getHardwareProfile } = require('./backend/backend-runtime');
      const { cardBudgetMb } = require('./model-fit-estimator');
      const megabytes = cardBudgetMb(await getHardwareProfile(backendService, { maxAgeMs: 60_000 }));
      return megabytes > 0 ? megabytes * 1024 * 1024 : null;
    },
    logger,
  });
}

module.exports = { createAppBuiltinOffer, createBuiltinOffer, pickModel, validateBuiltinModels };
