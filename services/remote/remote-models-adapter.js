'use strict';

// Models and Jenny's engine from a phone with Full control (row 277, G15): what is loaded, loading and unloading,
// restarting the engine, the default model, and downloads. A load or a restart takes minutes, so those answer at once
// and the phone reads the state again; how the last one ended is kept here, as a word.
const { remoteError } = require('./remote-errors');
const { cleanText, projectModel, word } = require('./remote-snapshot-projector');

const MODELS_MAX = 200;
const TEAM_MODEL_PREFIX = 'team/';
const PULLS_MAX = 8;
const VERSIONS_MAX = 32;
const ENGINE_KINDS = Object.freeze([['llama-server', 'getLlamaServerManager'], ['ninfer', 'getNinferManager'], ['strata', 'getStrataManager']]);
const LIVE_ENGINE = new Set(['starting', 'ready']);
const ENDED = new Set(['completed', 'done', 'failed', 'cancelled']);
// Listing the models reads disks and the engine; while a download runs the phone asks every few seconds.
const LIST_FRESH_MS = 30_000;

const size = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
const percentOf = (value) => (Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0);

function createRemoteModelsAdapter({ backendService, appServices = {}, now = Date.now } = {}) {
  if (!backendService) throw new TypeError('the models adapter needs the backend');
  // The one load, unload or restart asked for from a phone, and how it ended.
  let job = { action: '', model: '', state: '', reason: '' };
  const pulls = new Map();
  let followed = null;
  let listed = { at: 0, models: [] };

  const offline = () => appServices.offlineIntelligenceService || null;
  const hf = () => appServices.getHfDownloads?.() || null;

  function followPulls() {
    const setup = backendService.setupService;
    if (followed || typeof setup?.on !== 'function') return;
    const onProgress = (state) => {
      const model = cleanText(state?.model, 256);
      if (!model) return;
      pulls.delete(model);
      pulls.set(model, { model, state: word(state.status) || 'running', percent: percentOf(state.percent), reason: word(state.code) });
      while (pulls.size > PULLS_MAX) pulls.delete(pulls.keys().next().value);
    };
    setup.on('model-pull-progress', onProgress);
    followed = () => setup.off?.('model-pull-progress', onProgress);
  }

  function runningEngine() {
    for (const [kind, getter] of ENGINE_KINDS) {
      let manager = null;
      try { manager = backendService.options?.[getter]?.() || null; } catch { /* not set up */ }
      let state = '';
      try { state = String(manager?.getStatus?.()?.state || ''); } catch { /* unreadable */ }
      if (manager && LIVE_ENGINE.has(state)) return { kind, manager };
    }
    return null;
  }

  function hfState() {
    const status = hf()?.service?.status?.();
    if (!status || status.state === 'idle') return null;
    return {
      repo: cleanText(status.repo, 300), state: word(status.state), reason: word(status.reason),
      percent: status.totalBytes > 0 ? percentOf((status.receivedBytes / status.totalBytes) * 100) : 0,
      received_bytes: size(status.receivedBytes), total_bytes: size(status.totalBytes),
    };
  }

  // Read again unless something is still running and the last answer is recent.
  async function modelRows(download) {
    const working = job.state === 'running' || [...pulls.values(), ...(download ? [download] : [])].some((row) => !ENDED.has(row.state));
    if (working && listed.at && now() - listed.at < LIST_FRESH_MS) return listed.models;
    let entries;
    try { entries = (await backendService.listModels())?.data || []; } catch { return []; /* the engine is not up: no models to show */ }
    listed = { at: now(), models: entries.map(projectModel).filter((model) => model && !model.id.startsWith(TEAM_MODEL_PREFIX)).slice(0, MODELS_MAX) };
    return listed.models;
  }

  async function status() {
    followPulls();
    const download = hfState();
    const models = await modelRows(download);
    let preferred = '';
    try { preferred = String(offline()?.getPreferredLocalModel?.() || ''); } catch { /* unknown */ }
    return {
      current: cleanText(backendService.currentModel, 512),
      default_model: cleanText(preferred, 512),
      models,
      job: { ...job },
      pulls: [...pulls.values()].reverse(),
      hf_download: download,
      can_download_hf: Boolean(hf()),
    };
  }

  // Desktop refuses in words of its own for a running reply or a busy card; a phone hears one of three.
  function reasonOf(err) {
    const text = `${err?.code || ''} ${err?.reason || ''}`.toLowerCase();
    if (/busy|stream|response|lease/.test(text)) return 'busy';
    if (/key|credential|auth/.test(text)) return 'needs_key';
    return 'failed';
  }

  function start(action, model, run) {
    if (job.state === 'running') throw remoteError('session_busy', 'engine_busy');
    const mine = { action, model, state: 'running', reason: '' };
    job = mine;
    const end = (state, reason = '') => { if (job === mine) job = { ...mine, state, reason }; };
    void Promise.resolve().then(run).then(() => end('done'), (err) => {
      // Another load came in between: that one's state is the one to read.
      if (err?.superseded === true) end('done'); else end('failed', reasonOf(err));
    });
    return { job: { ...job } };
  }

  async function known(model) {
    let entries;
    try { entries = (await backendService.listModels())?.data || []; } catch { throw remoteError('not_reachable', 'backend'); }
    const row = entries.map(projectModel).find((entry) => entry?.id === model && !model.startsWith(TEAM_MODEL_PREFIX));
    if (!row) throw remoteError('not_found');
    if (!row.available) throw remoteError('invalid_request', 'model_unavailable');
    return row;
  }

  async function load(_actor, params) {
    const { id } = await known(params.model);
    return start('load', id, () => backendService.loadModel(id));
  }

  function restart() {
    const engine = runningEngine();
    if (!engine) return start('restart', '', () => backendService.retryStart());
    return start('restart', '', () => backendService.runManagedEngineAction({
      kind: engine.kind, action: 'restart', call: () => engine.manager.restart(),
    }).then((answer) => {
      // A server that would not start again says so in its answer.
      if (answer?.state && answer.state !== 'ready') throw new Error('not_ready');
    }));
  }

  async function setDefault(_actor, params) {
    const { id } = await known(params.model);
    if (!offline()) throw remoteError('not_reachable', 'backend');
    try { await offline().updateSettings({ preferredLocalModel: id }); } catch { throw remoteError('invalid_request', 'not_a_local_model'); }
    return { default_model: id };
  }

  function download(_actor, params) {
    followPulls();
    const answer = backendService.setupService?.startOllamaPullPublic?.({ model: params.model });
    if (!answer) throw remoteError('not_reachable', 'backend');
    if (answer.status === 'failed') {
      throw remoteError('invalid_request', answer.code === 'local_only' ? 'local_only' : 'bad_model_name');
    }
    return { started: true };
  }

  async function cancelDownload(_actor, params) {
    const answer = await backendService.setupService?.cancelOllamaPull?.({ model: params.model });
    if (!answer || answer.code === 'not_found') throw remoteError('invalid_request', 'not_running');
    return { cancelled: answer.cancelled === true };
  }

  function hfRefusal(answer) {
    const reason = word(answer?.reason);
    return ['network', 'timeout', ''].includes(reason) ? remoteError('not_reachable', 'download') : remoteError('invalid_request', `hf_${reason}`.slice(0, 48));
  }

  async function versions(_actor, params) {
    const { parseHfAddress } = require('../hf-gguf-repo');
    if (!hf()) throw remoteError('not_reachable', 'backend');
    const parsed = parseHfAddress(params.repo);
    if (!parsed) throw remoteError('invalid_request', 'hf_invalid_repo');
    const answer = await hf().lister.list(parsed.repo);
    if (answer?.ok !== true) throw hfRefusal(answer);
    return {
      repo: cleanText(answer.repo || parsed.repo, 300),
      versions: (Array.isArray(answer.versions) ? answer.versions : []).slice(0, VERSIONS_MAX).map((version) => ({
        version_id: cleanText(version.id, 96), bytes: size(version.downloadBytes), fits: answer.budgetMb > 0 ? version.fitsAtReference === true : null,
      })),
    };
  }

  async function startHf(_actor, params) {
    if (!hf()) throw remoteError('not_reachable', 'backend');
    const answer = await hf().service.start({ repo: params.repo, versionId: params.version_id });
    if (answer?.ok !== true) throw hfRefusal(answer);
    return { started: true };
  }

  const handlers = Object.freeze({
    'models.status': status,
    'models.load': load,
    'models.unload': () => start('unload', '', () => backendService.unloadModel({ stopManagedServer: true })),
    'models.set_default': setDefault,
    'models.restart_engine': restart,
    'models.download': download,
    'models.download_cancel': cancelDownload,
    'models.hf_versions': versions,
    'models.hf_download': startHf,
    'models.hf_cancel': () => { hf()?.service?.cancel?.(); return { cancelled: true }; },
  });
  return Object.freeze({ handlers, dispose: () => { followed?.(); followed = null; } });
}

module.exports = { createRemoteModelsAdapter };
