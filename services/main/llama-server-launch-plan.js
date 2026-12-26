'use strict';

/* services/main/llama-server-launch-plan.js - the memory plan of one managed llama-server launch.
 *
 * Split out of llama-server-manager.js (at its line cap): the manager asks for
 * a plan, spawns with it, and wraps the spawn in `startWithFitRetry`. A plan
 * comes from the remembered ones (backend/llama-server-fit-cache.js) when the
 * files, context, arguments and card are the same and the card has at least the
 * free VRAM the plan was made under; otherwise the build's `llama-fit-params`
 * runs live and its result is remembered. A launch that used a REMEMBERED plan
 * and then fails at startup with an out-of-memory error drops that entry and is
 * retried once on a live plan; a launch on a live plan is never retried here.
 */

const os = require('os');
const { probeCapabilitiesAsync } = require('../backend/llama-server-capabilities');
const { classifyLoadFailure } = require('../backend/load-failure-classifier');
const { largestGpuDevice, probeNvidiaSmiVram } = require('../gpu-vram-probe');

// The preflight refusal comes before any spawn: it says nothing about a plan.
const NOT_A_STARTUP_FAILURE = new Set(['vram_in_use', 'readiness_aborted']);

function isStartupOutOfMemory(error) {
  const message = String(error && error.message || error);
  if (NOT_A_STARTUP_FAILURE.has(message)) return false;
  // The lifecycle flags an exit whose stderr said the card could not hold the plan; the classifier reads the rest.
  return error?.loadFailure === 'out_of_memory' || classifyLoadFailure(message) === 'out_of_memory';
}

// One free/total reading of the card the server will land on, or null.
async function sampleCard(probeVram) {
  try {
    const sample = await probeVram();
    const device = largestGpuDevice(sample);
    const totalMb = Number(device && device.totalMb);
    const usedMb = Number(device && device.usedMb);
    return totalMb > 0 && Number.isFinite(usedMb) ? { totalMb, freeVramMb: Math.max(totalMb - usedMb, 0), device } : null;
  } catch (_error) {
    return null;
  }
}

// `options` is exactly what planLaunchMemory takes (its `signal` included).
// Resolves { memory, cached, replan(signal), takeCardSample() }: `memory` is the plan to spawn
// with; after a replan it is the live plan and `cached` is false. takeCardSample() hands the
// start check the device this plan was keyed on, once (a retry after a failed launch takes the
// replan's fresh one, never a reading from before that launch); undefined without a cache.
async function planLaunchFit({
  options, planImpl, cache = null, probeVram = probeNvidiaSmiVram, accelArgs = [], log = () => {},
}) {
  const fit = { memory: null, cached: false };
  let key = '';
  let card = null;
  let unclaimed = null;
  const run = async (useCache, signal) => {
    if (cache && !key) {
      card = await sampleCard(probeVram);
      unclaimed = card ? card.device : null;
      key = card ? await cache.keyFor({
        modelPath: options.modelPath,
        projectorPath: options.projectorPath,
        binaryPath: options.binaryPath,
        requestedContext: options.requestedContext,
        args: options.profileExtraArgs,
        accelArgs,
        headroomMb: options.headroomMb,
        totalVramMb: card.totalMb,
        slots: options.slots,
        kvCacheType: options.kvCacheType,
        skipFitCap: options.skipFitCap,
      }) : '';
    }
    const hit = useCache && key ? cache.get(key, { freeVramMb: card.freeVramMb }) : null;
    if (hit) {
      Object.assign(fit, { memory: hit, cached: true });
    } else {
      const memory = await planImpl({ ...options, signal });
      if (key && !signal?.aborted) cache.set(key, memory, { freeVramMb: card.freeVramMb });
      Object.assign(fit, { memory, cached: false });
    }
    const { memory } = fit;
    log(memory.reason === 'spill' ? 'WARN' : 'INFO', 'llama.server.memory_plan', {
      reason: memory.reason, requestedContext: options.requestedContext, contextSize: memory.contextSize,
      fittedContext: memory.fittedContext, gpuLayers: memory.gpuLayers, marginMb: memory.marginMb, cached: fit.cached,
    });
  };
  await run(true, options.signal);
  fit.takeCardSample = () => {
    const device = unclaimed || undefined;
    unclaimed = null;
    return device;
  };
  fit.replan = async (signal) => {
    if (key) cache.invalidate(key);
    key = ''; // a fresh reading: the failed launch says the card is tighter than it looked
    await run(false, signal);
    return fit.memory;
  };
  return fit;
}

// Runs `start()`; when a cached plan's launch fails out of memory, replans live and runs it once more.
// True when a start that failed on a remembered plan is retried on a live one. The manager
// asks the same question to keep its unaccelerated retry out of the way.
function shouldReplanLive(fit, error) {
  return fit.cached === true && isStartupOutOfMemory(error) && error?.cleanupUnconfirmed !== true;
}

async function startWithFitRetry(fit, start, { getSignal, log = () => {} }) {
  try {
    return await start();
  } catch (error) {
    if (!shouldReplanLive(fit, error) || getSignal().aborted) {
      throw error;
    }
    log('WARN', 'llama.server.fit_cache_retry', { message: String(error && error.message || error) });
    await fit.replan(getSignal());
    return start();
  }
}

// How the weights are read. llama.cpp memory-maps the file by default and keeps it resident in
// RAM even when every layer is on the GPU: on a PC whose RAM is near the model's size the load
// pages against itself (a 22 GB model: 21 to 55 s mapped, 9 to 12 s read directly, measured
// 2026-12-07). A plan with every layer on the GPU is therefore read with direct I/O. A plan that
// keeps layers on the CPU keeps the default (those weights stay in RAM either way), and so does a
// build without the option or a launch whose own arguments already choose how to load.
const LOAD_CHOICE_FLAGS = new Set([
  '-lm', '--load-mode', '--mmap', '--no-mmap', '--mlock', '-dio', '--direct-io', '-ndio', '--no-direct-io',
]);

function planIsAllOnGpu(memory) {
  const args = Array.isArray(memory?.extraArgs) ? memory.extraArgs : [];
  const at = args.indexOf('-ngl');
  return at >= 0 && args[at + 1] === 'all';
}

async function directLoadArgs({ memory, ownArgs = [], binaryPath, probeImpl = probeCapabilitiesAsync }) {
  if (!planIsAllOnGpu(memory)) return [];
  if ((ownArgs || []).some((arg) => LOAD_CHOICE_FLAGS.has(String(arg).split('=')[0]))) return [];
  try {
    const capability = await probeImpl({ binaryPath });
    return capability?.ok === true && capability.supportsDirectLoad === true ? ['-lm', 'dio'] : [];
  } catch (_error) {
    return [];
  }
}

const KV_UNIFIED_FLAGS = new Set(['-kvu', '--kv-unified', '--no-kv-unified']);
const CACHE_RAM_FLAGS = new Set(['-cram', '--cache-ram']);
const GIB = 1024 * 1024 * 1024;

// Multi-slot launches benefit from a unified KV buffer (one shared pool instead
// of rigid per-slot splits) and a larger RAM prompt-cache budget on machines
// with ample host memory so starting a second chat doesn't evict the first
// chat's cached prompt. Always capability-probed and skipped if user args set them.
async function concurrencyLaunchArgs({
  slots = 1, ownArgs = [], binaryPath, probeImpl = probeCapabilitiesAsync, totalMemBytes = os.totalmem(),
} = {}) {
  if (!(Number.isInteger(slots) && slots > 1)) return [];
  const names = new Set((ownArgs || []).map((arg) => String(arg).split('=')[0].replace(/_/g, '-')));
  const wantKvUnified = ![...names].some((name) => KV_UNIFIED_FLAGS.has(name));
  const wantCacheRam = ![...names].some((name) => CACHE_RAM_FLAGS.has(name)) && totalMemBytes >= 48 * GIB;
  if (!wantKvUnified && !wantCacheRam) return [];
  try {
    const capability = await probeImpl({ binaryPath });
    if (capability?.ok !== true) return [];
    const out = [];
    if (wantKvUnified && capability.supportsKvUnified === true) out.push('--kv-unified');
    if (wantCacheRam && capability.supportsCacheRam === true) out.push('--cache-ram', '16384');
    return out;
  } catch (_error) {
    return [];
  }
}

const CHAT_INPUT_SPECIAL_FLAGS = new Set(['--chat-input-special', '--no-chat-input-special']);

// Builds from llama.cpp v1.2.0 parse special-token text in chat messages as control tokens by
// default, so a pasted or attached `<|im_end|>` could forge a turn boundary (measured on b13514,
// 2026-12-21: one token, against plain text with the flag). Media markers are unaffected. Jenny's
// templates add every control token themselves, so managed launches read message text as text.
// Capability-probed; a user's own flag wins.
async function chatInputArgs({ ownArgs = [], binaryPath, probeImpl = probeCapabilitiesAsync } = {}) {
  // llama.cpp reads `_` as `-` in option names, so `--chat_input_special` is the user's choice too.
  if ((ownArgs || []).some((arg) => CHAT_INPUT_SPECIAL_FLAGS.has(String(arg).split('=')[0].replace(/_/g, '-')))) return [];
  try {
    const capability = await probeImpl({ binaryPath });
    return capability?.ok === true && capability.supportsChatInputSpecial === true ? ['--no-chat-input-special'] : [];
  } catch (_error) {
    return [];
  }
}

// The start option that carries the plan's card sample to the lifecycle's own check ({} when none).
function cardSampleOption(fit) {
  const cardSample = fit.takeCardSample();
  return cardSample ? { cardSample } : {};
}

// Why a model cannot start here, as its launch error, or '': the causes that are known before a spawn
// (a file the chat gate refuses, no build). A load asks before it stops the model that is running.
function createLaunchBlocker({ runtimeChooser, chatModelGate, managedSettings, settingsFor, resolveModelPair, resolveRuntimeFor }) {
  return async function launchBlocker({ modelTag, modelPath = '' }) {
    await runtimeChooser.prepare();
    const modelError = String(chatModelGate({ modelTag, modelPath }) || '');
    if (modelError) return modelError;
    const managed = managedSettings();
    const { runtime } = resolveRuntimeFor(settingsFor(managed), managed, modelTag, resolveModelPair(modelTag, modelPath));
    return runtime.error || (runtime.binaryPath ? '' : 'llama_server_binary_not_found');
  };
}

module.exports = {
  cardSampleOption, chatInputArgs, concurrencyLaunchArgs, createLaunchBlocker, directLoadArgs, isStartupOutOfMemory, planLaunchFit, shouldReplanLive, startWithFitRetry,
};
