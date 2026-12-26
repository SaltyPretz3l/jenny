/* renderer/shared/model-load-failure.js
 *
 * One reading of a classified model-load failure for every surface that
 * tells it (library row, composer chip and line, Diagnostics). The facts come
 * from Electron's lifecycle (`state.backend.model_lifecycle.failure`, carried
 * only in the `model_unavailable` phase); this module turns them into plain
 * words and the one recovery that matches the cause. No DOM, no state.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.jennyModelLoadFailure = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (key, fallback, params) {
      return params
        ? String(fallback).replace(/\{(\w+)\}/g, (match, name) => (
          Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match))
        : fallback;
    };

  const CAUSES = new Set(['out_of_memory', 'engine_unreachable', 'timeout', 'other']);
  const SMALLER_CONTEXT = 8192;
  // The Tune steps below an attempted window; the retry picks the first one under it.
  const CONTEXT_STEPS = [4096, 8192, 16384, 32768, 65536, 131072];

  // The Live-tab program holding the card (row 197), when the record names one: both fields, bounded.
  function readLiveRun(value) {
    const projectId = typeof value?.project_id === 'string' ? value.project_id.trim() : '';
    const program = typeof value?.program === 'string' ? value.program.trim() : '';
    return projectId && program && projectId.length <= 200 && program.length <= 200 ? { projectId, program } : null;
  }

  // Other programs that hold the card, biggest first, when a free-memory check refused the load.
  function readGpuHolders(value) {
    return (Array.isArray(value) ? value.slice(0, 3) : [])
      .map((entry) => ({ program: typeof entry?.program === 'string' ? entry.program.trim() : '', mb: Number(entry?.mb) }))
      .filter(({ program, mb }) => program && program.length <= 200 && Number.isFinite(mb) && mb > 0);
  }
  const holderNames = (failure) => failure.gpuHolders.map(({ program, mb }) => `${program} (${(mb / 1024).toFixed(1)} GB)`).join(', ');

  function readModelLoadFailure(backend) {
    if (!backend || typeof backend !== 'object' || backend.phase !== 'model_unavailable') return null;
    const failure = backend.model_lifecycle?.failure;
    if (!failure || typeof failure !== 'object' || !CAUSES.has(failure.cause)) return null;
    const model = String(failure.model || backend.model_lifecycle?.requested_model || '').trim();
    if (!model) return null;
    const liveRun = readLiveRun(failure.live_run);
    const gpuHolders = readGpuHolders(failure.gpu_holders);
    const detail = readDetail(failure.detail);
    return {
      cause: failure.cause,
      message: String(failure.message || '').trim(),
      context: Number.isSafeInteger(failure.context) && failure.context > 0 ? failure.context : null,
      at: typeof failure.at === 'string' ? failure.at : '',
      engine: String(failure.engine || backend.model_lifecycle?.engine || '').trim(),
      model,
      // Which managed server the failure belonged to, when Electron stamped one.
      ...(failure.managed === 'ninfer' || failure.managed === 'llama-server' ? { managed: failure.managed } : {}),
      ...(liveRun ? { liveRun } : {}),
      ...(gpuHolders.length ? { gpuHolders } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  // Row 262 D: the managed llama-server's bounded facts about a launch its build could not read.
  // Re-checked here: only known keys with well-formed values reach Copy details.
  const DETAIL_SHAPES = {
    runtime_source: (value) => ['bundled', 'saved', 'auto', 'env'].includes(value),
    runtime_build: (value) => Number.isSafeInteger(value) && value > 0 && value < 1e9,
    projector_type: (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,39}$/.test(value),
    exit_code: (value) => Number.isSafeInteger(value) && Math.abs(value) < 2 ** 32,
    // Reviewed: the build cannot parse the model's chat template either.
    chat_template: (value) => value === 'rejects',
  };
  function readDetail(value) {
    if (!value || typeof value !== 'object') return null;
    const detail = {};
    Object.keys(DETAIL_SHAPES).forEach((key) => { if (DETAIL_SHAPES[key](value[key])) detail[key] = value[key]; });
    return Object.keys(detail).length ? detail : null;
  }

  // `managed` (optional): the server the failure record names ('ninfer' or
  // 'llama-server'), which wins; `snapshot` (optional): the Jenny status
  // snapshot, consulted only for an unstamped record.
  function engineLabel(engine, snapshot, managed) {
    const key = String(engine || '').trim().toLowerCase();
    if (key === 'ollama') return 'Ollama';
    if (key === 'openai-compatible') {
      const kind = ['ninfer', 'llama-server', 'strata'].includes(managed) ? managed : snapshot?.runtime?.managed_server?.kind;
      if (kind === 'strata') return 'Strata';
      return kind === 'ninfer' ? 'NInfer' : 'llama-server';
    }
    return key || jt('loadFailure.engineGeneric', 'The engine');
  }

  // The context the memory retry loads at: the Tune step under the attempted
  // window, or 8K when the attempt is unknown or already small.
  function retryContext(failure) {
    const attempted = failure?.context;
    if (!attempted) return SMALLER_CONTEXT;
    const below = CONTEXT_STEPS.filter((step) => step < attempted);
    return below.length ? below[below.length - 1] : SMALLER_CONTEXT;
  }

  // Plain words, as a sentence (library note, Diagnostics reason).
  function causeSentence(failure) {
    const engine = engineLabel(failure?.engine, null, failure?.managed);
    if (failure?.liveRun) {
      return jt('loadFailure.cause.liveRun', '{program}, started from the Live tab, is using the GPU memory this model needs.',
        { program: failure.liveRun.program });
    }
    if (failure?.gpuHolders) {
      return jt('loadFailure.cause.gpuHolders', 'Other programs are using the GPU memory it needs: {programs}. Close them, then load it again.',
        { programs: holderNames(failure) });
    }
    switch (failure?.cause) {
      case 'out_of_memory':
        return jt('loadFailure.cause.outOfMemory', 'Not enough memory to load it. A smaller context needs less.');
      case 'engine_unreachable':
        return jt('loadFailure.cause.engineUnreachable', "{engine} isn't responding.", { engine });
      case 'timeout':
        return jt('loadFailure.cause.timeout', 'Loading took too long and was stopped.');
      default:
        return failure?.message
          ? jt('loadFailure.cause.other', '{engine}: {message}', { engine, message: failure.message })
          : jt('loadFailure.cause.unknown', '{engine} could not load it.', { engine });
    }
  }

  // The same cause as a short phrase (the composer line: "qwen3:8b didn't load · not enough memory").
  function causePhrase(failure) {
    const engine = engineLabel(failure?.engine, null, failure?.managed);
    if (failure?.liveRun) {
      return jt('loadFailure.phrase.liveRun', '{program} from the Live tab is using the GPU', { program: failure.liveRun.program });
    }
    if (failure?.gpuHolders) return jt('loadFailure.phrase.gpuHolders', '{program} is using the GPU memory', { program: failure.gpuHolders[0].program });
    switch (failure?.cause) {
      case 'out_of_memory': return jt('loadFailure.phrase.outOfMemory', 'not enough memory');
      case 'engine_unreachable': return jt('loadFailure.phrase.engineUnreachable', "{engine} isn't responding", { engine });
      case 'timeout': return jt('loadFailure.phrase.timeout', 'loading took too long');
      default: return failure?.message || jt('loadFailure.phrase.unknown', 'the engine refused it');
    }
  }

  // The recovery that matches the cause, in display order. Ids are the library
  // row actions; the composer line shows the first one and "Other models".
  // Row 262 E: a launch whose build could not read the model's vision projector.
  const PROJECTOR_FAILURE = /llama_server_model_unsupported:(?:bundled|custom):projector\b/;

  function recoveryActions(failure) {
    // A smaller context does not help when another program holds the card: stop it, then retry.
    if (failure?.liveRun) return ['stopLiveRun', 'retry'];
    if (failure?.gpuHolders) return ['retry', 'showFits'];
    // The model still reads text without its projector: offer that for this one load.
    // Not where a reviewed row says the build cannot parse the chat template either.
    if (PROJECTOR_FAILURE.test(String(failure?.message || ''))) {
      return failure?.detail?.chat_template === 'rejects' ? ['retry', 'copyDetails'] : ['retry', 'textOnce', 'copyDetails'];
    }
    switch (failure?.cause) {
      case 'out_of_memory':
        // An attempt at or under the lowest Tune step has no smaller window to offer.
        return failure.context && failure.context <= CONTEXT_STEPS[0] ? ['showFits'] : ['loadSmaller', 'showFits'];
      case 'engine_unreachable': return ['diagnostics', 'retry'];
      case 'timeout': return ['retry'];
      default: return ['retry', 'copyDetails'];
    }
  }

  // What "Copy details" puts on the clipboard: the facts, one per line.
  function failureDetails(failure) {
    const lines = ['model', 'engine', 'cause', 'context', 'at', 'message']
      .filter((key) => failure && failure[key])
      .map((key) => `${key}: ${failure[key]}`);
    if (failure?.liveRun) lines.push(`live_run: ${failure.liveRun.program}`);
    if (failure?.gpuHolders) lines.push(`gpu_holders: ${holderNames(failure)}`);
    const detail = failure?.detail || {};
    Object.keys(DETAIL_SHAPES).forEach((key) => { if (detail[key] !== undefined) lines.push(`${key}: ${detail[key]}`); });
    return lines.join('\n');
  }

  // "Stop <program>" (row 197): asks the Live tab's program to close. It does not retry the load; a refusal or
  // a throw changes nothing. `deps.stopLiveRun` replaces the bridge call in tests.
  function stopLiveRun(failure, deps = {}) {
    if (!failure?.liveRun) return undefined;
    const stop = deps.stopLiveRun || ((request) => deps.windowRef?.jennyShell?.runView?.stop?.(request));
    return stop({ projectId: failure.liveRun.projectId, mode: 'ask' });
  }

  const CLOUD_ENGINES = new Set(['chatgpt', 'codex-cli', 'api-provider']);
  // The presets' names (services/backend/api-provider-presets.js; tests/model-load-failure.test.js keeps the two equal).
  const API_PROVIDER_NAMES = Object.freeze({
    'openai-api': 'OpenAI API', 'anthropic-api': 'Anthropic API', openrouter: 'OpenRouter', groq: 'Groq', deepseek: 'DeepSeek',
    mistral: 'Mistral', xai: 'xAI', together: 'Together', fireworks: 'Fireworks', 'gemini-openai': 'Gemini (OpenAI-compatible)',
  });
  const API_MODEL_ID = /^api-provider\/([a-z][a-z0-9-]{1,31})\/(.+)$/;

  // A cloud engine as a person names it, or '' for any other engine. An API key's model id carries its connection; a custom
  // endpoint's connection id is made from the name the owner typed, so it reads as words again.
  function cloudEngineName(engine, modelId) {
    const key = String(engine || '').trim().toLowerCase();
    if (key === 'chatgpt') return 'ChatGPT';
    if (key === 'codex-cli') return jt('composer.modelPicker.codexCliGroup', 'Codex CLI');
    if (key !== 'api-provider') return '';
    const id = (API_MODEL_ID.exec(String(modelId || '').trim()) || [])[1] || '';
    const words = id.replace(/-+/g, ' ').trim();
    return API_PROVIDER_NAMES[id] || (words ? words[0].toUpperCase() + words.slice(1) : jt('loadFailure.engineApi', 'API provider'));
  }

  // The model's own name, without Jenny's routing prefix for an API key.
  function plainModelId(modelId) {
    const id = String(modelId || '').trim();
    return (API_MODEL_ID.exec(id) || [])[2] || id;
  }

  // Canonical renderer mirror of services/backend/backend-observed-status.js (row 233).
  function resolveBackendRuntimePhase(status) {
    const explicit = String(status?.runtime_phase || '').trim().toLowerCase();
    if (explicit) return explicit;
    const legacy = String(status?.phase || '').trim().toLowerCase();
    if (legacy === 'ready' || legacy === 'model_unavailable') return 'ready';
    if (legacy === 'sidecar_spawned' || legacy === 'model_loading' || legacy === 'model_acquiring') {
      return 'starting';
    }
    return legacy || 'stopped';
  }

  function isBackendRuntimeReady(status) {
    return resolveBackendRuntimePhase(status) === 'ready';
  }

  // Q1 & Q4 (row 233): while runtime is ready and a local model is loading,
  // only Cloud or Team model picks dispatch immediately; local sends keep the
  // Row 62 editable outbox until the load settles.
  function isCloudOrTeamModelId(modelId, modelList) {
    const id = String(modelId || '').trim();
    if (!id) return false;
    if (/^team\//i.test(id) || /^api-provider\/[a-z][a-z0-9-]{1,31}\//i.test(id)
      || /^codex-cli\//i.test(id) || id.toLowerCase() === 'gpt-6-astra'
      || /^gpt-5([.:-]|$)/i.test(id)) return true;
    const entries = Array.isArray(modelList?.data) ? modelList.data : [];
    const entry = entries.find((row) => row && String(row.id || '').trim() === id);
    if (!entry) return false;
    const engine = String(entry.engine_type || '').trim().toLowerCase();
    return CLOUD_ENGINES.has(engine) || entry.team_model === true;
  }

  function isImmediateSendAllowedWhileModelLoads(state, sessionId) {
    if (!isBackendRuntimeReady(state?.backend)) return false;
    const phase = String(state?.backend?.phase || '').trim().toLowerCase();
    if (phase !== 'model_loading' && phase !== 'model_acquiring') return false;
    const sid = String(sessionId || state?.currentSessionId || '').trim();
    const session = (Array.isArray(state?.sessions) ? state.sessions : []).find((s) => s && s.id === sid);
    return isCloudOrTeamModelId(session?.preferred_model, state?.modelList);
  }

  return {
    CAUSES,
    causePhrase,
    causeSentence,
    cloudEngineName,
    engineLabel,
    failureDetails,
    isBackendRuntimeReady,
    isCloudOrTeamModelId,
    isImmediateSendAllowedWhileModelLoads,
    plainModelId,
    readModelLoadFailure,
    recoveryActions,
    resolveBackendRuntimePhase,
    retryContext,
    stopLiveRun,
  };
});
