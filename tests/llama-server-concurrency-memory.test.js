'use strict';

const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeState } = require('../services/shell-config-service');
const {
  FLOOR_CONTEXT,
  memoryDefaultArgs,
  planLaunchMemory,
  resolveSlotCount,
} = require('../services/backend/llama-server-memory-fit');
const {
  parseSupportsCacheRam,
  parseSupportsChatInputSpecial,
  parseSupportsKvUnified,
} = require('../services/backend/llama-server-capabilities');
const { createLlamaServerFitCache } = require('../services/backend/llama-server-fit-cache');
const { estimateLlamaServerMb } = require('../services/backend/vram-load-preflight');
const { chatInputArgs, concurrencyLaunchArgs } = require('../services/main/llama-server-launch-plan');
const { normalizeSpec } = require('../services/main/llama-server-manager');
const concurrencyUi = require('../renderer/shell/renderer-model-tuning-concurrency');
const engineUtils = require('../renderer/shell/renderer-model-tuning-engine-utils');
const segmentedControl = require('../renderer/inventory/segmented-control');
const { toggleSwitch } = require('../renderer/inventory/toggle-switch');

const BINARY = path.join('G:', 'runtime', 'llama-server.exe');
const TOOL = path.join('G:', 'runtime', 'llama-fit-params.exe');
const MODEL = 'G:/models/qwen4/model.gguf';
const MIB = 1024 * 1024;

function makeFs(files = { [TOOL]: 1 }) {
  return {
    statSync(filePath) {
      if (!Object.prototype.hasOwnProperty.call(files, filePath)) {
        const error = new Error('ENOENT');
        error.code = 'ENOENT';
        throw error;
      }
      return { size: files[filePath], isFile: () => true };
    },
  };
}

function makeExec(stdout) {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    setImmediate(() => callback(null, stdout, ''));
  };
  return { calls, execFileImpl };
}

test('shell-config-engines persists non-default slots, kvCacheType, and skipFitCap while omitting defaults', () => {
  const normalized = normalizeState({
    localEngines: {
      openaiCompatible: {
        managed: {
          perModel: {
            'qwen4-35b': {
              engine: 'llama-server',
              slots: 2,
              kvCacheType: 'q4_0',
              skipFitCap: true,
            },
            'default-model': {
              engine: 'llama-server',
              slots: 1,
              kvCacheType: 'q8_0',
              skipFitCap: false,
            },
            'bad-model': {
              engine: 'llama-server',
              slots: 99,
              kvCacheType: 'bogus',
              skipFitCap: 'yes',
            },
          },
        },
      },
    },
  }).localEngines.openaiCompatible.managed.perModel;

  assert.equal(normalized['qwen4-35b'].slots, 2);
  assert.equal(normalized['qwen4-35b'].kvCacheType, 'q4_0');
  assert.equal(normalized['qwen4-35b'].skipFitCap, true);

  assert.equal('slots' in normalized['default-model'], false);
  assert.equal('kvCacheType' in normalized['default-model'], false);
  assert.equal('skipFitCap' in normalized['default-model'], false);

  assert.equal('slots' in normalized['bad-model'], false);
  assert.equal('kvCacheType' in normalized['bad-model'], false);
  assert.equal('skipFitCap' in normalized['bad-model'], false);
});

test('planLaunchMemory scales total context and --fit-ctx by slots and honors skipFitCap', async () => {
  const execAuto = makeExec('-c 367104 -ngl -1\n');
  const capped = await planLaunchMemory({
    binaryPath: BINARY,
    modelPath: MODEL,
    requestedContext: 262_144,
    slots: 2,
    kvCacheType: 'q8_0',
    skipFitCap: false,
    platform: 'win32',
    fsImpl: makeFs(),
    execFileImpl: execAuto.execFileImpl,
  });

  assert.equal(capped.reason, 'context_reduced');
  assert.equal(capped.contextSize, 367_104);
  assert.equal(capped.fittedContext, 367_104);
  assert.deepEqual(capped.extraArgs, ['-np', '2', '-ctk', 'q8_0', '-ctv', 'q8_0', '-ngl', 'all', '--fit-target', '2560']);
  assert.ok(execAuto.calls[0].args.includes(String(FLOOR_CONTEXT * 2)), '--fit-ctx scales with slots');

  // Multi-slot + projector adds extra runtime headroom on top of projector file size so WDDM does not spill.
  const projPath = 'G:\\models\\mmproj.gguf';
  const execProj = makeExec('-c 300000 -ngl -1\n');
  const withProj = await planLaunchMemory({
    binaryPath: BINARY,
    modelPath: MODEL,
    projectorPath: projPath,
    requestedContext: 262_144,
    slots: 2,
    kvCacheType: 'q8_0',
    skipFitCap: false,
    platform: 'win32',
    fsImpl: { statSync(target) { if (target === projPath) return { isFile: () => true, size: 858 * 1024 * 1024 }; return makeFs().statSync(target); } },
    execFileImpl: execProj.execFileImpl,
  });
  assert.equal(withProj.marginMb, 1024 + 858 + 1536 + 512);
  assert.ok(withProj.extraArgs.includes(String(1024 + 858 + 1536 + 512)));

  // With skipFitCap=true, full 2 x 256K = 512K is requested even though GPU-only fit is 367104.
  const execCustom = makeExec('-c 367104 -ngl -1\n');
  const custom = await planLaunchMemory({
    binaryPath: BINARY,
    modelPath: MODEL,
    requestedContext: 262_144,
    slots: 2,
    kvCacheType: 'q8_0',
    skipFitCap: true,
    platform: 'win32',
    fsImpl: makeFs(),
    execFileImpl: execCustom.execFileImpl,
  });

  assert.equal(custom.reason, 'custom_override');
  assert.equal(custom.contextSize, 524_288);
  assert.equal(custom.fittedContext, 367_104);
  assert.equal(custom.extraArgs.includes('-ngl'), false, 'do not pin -ngl all when exceeding GPU-only fit');

  // With q4_0 KV where 524288 fits on GPU, skipFitCap=true still pins -ngl all and reports fits.
  const execQ4 = makeExec('-c 600000 -ngl -1\n');
  const q4 = await planLaunchMemory({
    binaryPath: BINARY,
    modelPath: MODEL,
    requestedContext: 262_144,
    slots: 2,
    kvCacheType: 'q4_0',
    skipFitCap: true,
    platform: 'win32',
    fsImpl: makeFs(),
    execFileImpl: execQ4.execFileImpl,
  });
  assert.equal(q4.reason, 'fits');
  assert.equal(q4.contextSize, 524_288);
  assert.deepEqual(q4.extraArgs, ['-np', '2', '-ctk', 'q4_0', '-ctv', 'q4_0', '-ngl', 'all', '--fit-target', '2560']);
  assert.equal(resolveSlotCount(1, ['--parallel', '2']), 2);
  assert.deepEqual(memoryDefaultArgs([], { slots: 4, kvCacheType: 'f16' }), ['-np', '4', '-ctk', 'f16', '-ctv', 'f16']);
});

test('capabilities and concurrencyLaunchArgs emit --kv-unified and --cache-ram only when multi-slot and supported', async () => {
  const help = '  -kvu, --kv-unified  use single unified KV buffer\n  -cram, --cache-ram N  prompt cache RAM MiB\n';
  assert.equal(parseSupportsKvUnified(help), true);
  assert.equal(parseSupportsCacheRam(help), true);
  assert.equal(parseSupportsKvUnified(''), false);
  assert.equal(parseSupportsCacheRam(''), false);

  const probe = async () => ({ ok: true, supportsKvUnified: true, supportsCacheRam: true });
  assert.deepEqual(await concurrencyLaunchArgs({ slots: 1, binaryPath: BINARY, probeImpl: probe, totalMemBytes: 64 * 1024 ** 3 }), []);
  assert.deepEqual(
    await concurrencyLaunchArgs({ slots: 2, binaryPath: BINARY, probeImpl: probe, totalMemBytes: 64 * 1024 ** 3 }),
    ['--kv-unified', '--cache-ram', '16384']
  );
  // Honors user overrides in extraArgs.
  assert.deepEqual(
    await concurrencyLaunchArgs({
      slots: 2,
      ownArgs: ['--no-kv-unified', '--cache-ram', '4096'],
      binaryPath: BINARY,
      probeImpl: probe,
      totalMemBytes: 64 * 1024 ** 3,
    }),
    []
  );
  // Skips --cache-ram bump on smaller-RAM systems.
  assert.deepEqual(
    await concurrencyLaunchArgs({ slots: 2, binaryPath: BINARY, probeImpl: probe, totalMemBytes: 32 * 1024 ** 3 }),
    ['--kv-unified']
  );
});

test('fit cache key changes when slots, kvCacheType, or skipFitCap changes', async () => {
  const cache = createLlamaServerFitCache({
    statImpl: async () => ({ size: 100, mtimeMs: 1000 }),
  });
  const base = {
    modelPath: MODEL, binaryPath: BINARY, requestedContext: 262_144, totalVramMb: 32_768,
    slots: 1, kvCacheType: 'q8_0', skipFitCap: false,
  };
  const kBase = await cache.keyFor(base);
  assert.notEqual(await cache.keyFor({ ...base, slots: 2 }), kBase);
  assert.notEqual(await cache.keyFor({ ...base, kvCacheType: 'q4_0' }), kBase);
  assert.notEqual(await cache.keyFor({ ...base, skipFitCap: true }), kBase);
});

test('vram-load-preflight scales llama-server floor with slot count and normalizeSpec keeps concurrency fields', () => {
  const fsImpl = makeFs({ [MODEL]: 20_000 * MIB });
  const solo = estimateLlamaServerMb({ modelPath: MODEL, slots: 1 }, fsImpl);
  const dual = estimateLlamaServerMb({ modelPath: MODEL, slots: 2 }, fsImpl);
  const quad = estimateLlamaServerMb({ modelPath: MODEL, slots: 4 }, fsImpl);
  assert.equal(dual - solo, 1024);
  assert.equal(quad - solo, 3072);

  const spec = normalizeSpec({ modelTag: 'qwen4', slots: 2, kvCacheType: 'q4_0', skipFitCap: true });
  assert.deepEqual(spec, { modelTag: 'qwen4', slots: 2, kvCacheType: 'q4_0', skipFitCap: true });
});

test('Tune drawer concurrency helper renders disabled-not-hidden on Ollama, plan summary on llama-server, and builds clean patch', () => {
  const llamaView = engineUtils.deriveEngineView({
    activeModelId: 'qwen4:35b',
    engineType: 'openai-compatible',
    engineSettings: {
      localEngines: {
        openaiCompatible: {
          managed: {
            perModel: {
              'qwen4-35b': { engine: 'llama-server', modelPath: MODEL, slots: 2, kvCacheType: 'q8_0', skipFitCap: true },
            },
          },
        },
      },
    },
    serverStatus: { state: 'ready', alias: 'qwen4:35b', contextSize: 262_144, servedContextSize: 367_104, servedPerSlotContextSize: 183_552, slots: 2, fittedContextSize: 367_104 },
  });
  assert.equal(llamaView.draft.slots, 2);
  assert.equal(llamaView.draft.kvCacheType, 'q8_0');
  assert.equal(llamaView.draft.skipFitCap, true);

  const warnPlan = concurrencyUi.planSummaryState({
    view: llamaView,
    draft: llamaView.draft,
    serverStatus: { fittedContextSize: 367_104 },
    perChatContext: 262_144,
    formatContextLength: (n) => `${Math.round(n / 1024)}K`,
  });
  assert.equal(warnPlan.tone, 'warn');
  assert.match(warnPlan.text, /2 chats × 256K = 512K total/);
  assert.match(warnPlan.text, /Exceeds last GPU-only fit/);

  const servedNote = engineUtils.servedContextNote(
    llamaView,
    { contextSize: 262_144, servedContextSize: 367_104, servedPerSlotContextSize: 183_552, slots: 2 },
    (n) => `${Math.round(n / 1024)}K`,
  );
  assert.match(servedNote, /179K\/chat \(359K total across 2 chats\)/);

  // Disabled-not-hidden on Ollama.
  const ollamaHtml = concurrencyUi.buildRowsHtml({
    draft: { engine: 'ollama', slots: 1, kvCacheType: 'q8_0', skipFitCap: false },
    escapeHtml: (s) => String(s),
    segmentedControl,
    toggleSwitch,
    pending: false,
  });
  assert.match(ollamaHtml, /Only llama-server supports per-model concurrency slots/);
  assert.match(ollamaHtml, /Only llama-server configures KV cache format per model/);
  assert.match(ollamaHtml, /Only llama-server uses Jenny's GPU memory cap/);
  assert.match(ollamaHtml, /inv-segmented--disabled/);

  // Dirty detection and managed patch.
  const draft = { ...llamaView.draft, kvCacheType: 'q4_0' };
  assert.deepEqual(engineUtils.engineDirtyFields(llamaView, draft), ['kvCacheType']);
  const patch = engineUtils.buildManagedPatch('qwen4:35b', llamaView, draft);
  assert.equal(patch.entry.slots, 2);
  assert.equal(patch.entry.kvCacheType, 'q4_0');
  assert.equal(patch.entry.skipFitCap, true);
  assert.equal(
    engineUtils.returnedEntryMatches({ openaiCompatible: { managed: { perModel: { 'qwen4-35b': patch.entry } } } }, 'qwen4-35b', patch.entry),
    true
  );
});

test('chatInputArgs reads chat message text as text on builds that can, unless the user chose', async () => {
  // Verbatim from llama-server b13514 --help (2026-12-21).
  const help = '--chat-input-special, --no-chat-input-special\n'
    + '                                        experimental: whether to parse special tokens from user input messages\n'
    + '                                        in chat completions, does not affect the raw /completions endpoint\n'
    + '                                        (default: enabled)\n';
  assert.equal(parseSupportsChatInputSpecial(help), true);
  assert.equal(parseSupportsChatInputSpecial(help.replace(/\n/g, '\r\n')), true);
  assert.equal(parseSupportsChatInputSpecial('  -sp,   --special   special tokens output enabled\n'), false);
  assert.equal(parseSupportsChatInputSpecial('see --chat-input-special, --no-chat-input-special in prose'), false);
  assert.equal(parseSupportsChatInputSpecial(''), false);

  const supported = async () => ({ ok: true, supportsChatInputSpecial: true });
  assert.deepEqual(await chatInputArgs({ binaryPath: BINARY, probeImpl: supported }), ['--no-chat-input-special']);
  assert.deepEqual(await chatInputArgs({ binaryPath: BINARY, probeImpl: async () => ({ ok: true }) }), []);
  assert.deepEqual(await chatInputArgs({ binaryPath: BINARY, probeImpl: async () => ({ ok: false, supportsChatInputSpecial: true }) }), []);
  assert.deepEqual(await chatInputArgs({ binaryPath: BINARY, probeImpl: async () => { throw new Error('probe'); } }), []);
  for (const own of [['--chat-input-special'], ['--no-chat-input-special'], ['--chat_input_special']]) {
    assert.deepEqual(await chatInputArgs({ ownArgs: own, binaryPath: BINARY, probeImpl: supported }), []);
  }
});
