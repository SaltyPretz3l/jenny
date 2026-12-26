/**
 * renderer/features/setup-scenes/ollama-setup-model.js
 *
 * The Ollama check / install / cancel state machine, with no markup and no
 * user-facing strings. The first-run sheet's Ollama row draws from the one
 * `view` object this model keeps (the old engine gate it was extracted from
 * retired in row 191 C9). createCatalog adds the installed models, the catalog's downloadable ones and
 * the download in flight (the pull controller in
 * renderer/shell/model-library/model-library-sources.js) for the sheet's row.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererOllamaSetupModel = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var asyncFence = (root && root.rendererAsyncFence)
    || (typeof require === 'function' ? require('../../shared/async-fence') : null);
  if (!asyncFence || typeof asyncFence.createGenerationGate !== 'function') {
    throw new Error('Ollama setup model requires the renderer async-fence.');
  }

  function generateRequestId(prefix) {
    if (typeof globalThis !== 'undefined'
      && globalThis.crypto
      && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return (prefix || 'req') + '_' + Date.now().toString(16) + '_' + Math.random().toString(16).slice(2, 10);
  }

  function detectPhase(ollama, plan) {
    if (ollama.installed === true && ollama.upgradeRequired === true) return 'upgradeRequired';
    if (ollama.installed === true && ollama.running !== true) return 'stopped';
    if (ollama.installed === true && ollama.running === true && ollama.versionSupported === false) return 'unverified';
    if (ollama.installed === true) return 'running';
    return plan.available === true ? 'missingInstallable' : 'missingManual';
  }

  // d: { setupService, appendClientLog, windowRef, onChange(kind) }. onChange('progress')
  // is an install progress tick; any other kind means the view changed shape.
  function createModel(deps) {
    var d = deps || {};
    var setupService = d.setupService || null;
    var windowRef = d.windowRef || root;
    var appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : function () {};
    var onChange = typeof d.onChange === 'function' ? d.onChange : function () {};
    var unsubscribeProgress = null;
    var disposed = true;
    var lifecycleGate = asyncFence.createGenerationGate();
    var detectGeneration = 0;
    var installCompletionPromise = null;

    var view = {
      phase: 'checking',
      ollama: { installed: false, running: false, version: '' },
      installPlan: { available: false, url: '', sizeBytes: 0, sha256: '', manualFallbackUrl: '', format: '', installDir: '' },
      trayStatus: null,
      managedFallback: false, externalDaemon: null, stopping: false, stopFailed: false,
      optInInstall: false,
      progressPercent: 0,
      progressLabel: '',
      // Raw facts about why phase is 'error' (the caller words them): { kind: 'detect' | 'install',
      // thrown, summary, error, code, manualFallbackUrl }.
      failure: null,
      installRequestId: '',
      cancelFailed: false,
      cancelFailureCode: '',
    };

    function staleGeneration(token) {
      return disposed || !lifecycleGate.isCurrent(token);
    }

    function notify(kind) {
      if (!disposed) onChange(kind || 'view');
    }

    function teardownProgress() {
      if (typeof unsubscribeProgress === 'function') {
        try { unsubscribeProgress(); } catch (_error) { /* ignore */ }
      }
      unsubscribeProgress = null;
    }

    function settleDetectionStep(label, call) {
      return Promise.resolve().then(call).then(function success(value) {
        return { ok: true, value: value };
      }, function failure(error) {
        appendClientLog('WARN', 'setup.ollama_engine_detect_step_failed', {
          step: label,
          message: error && error.message ? error.message : String(error),
        });
        return { ok: false, value: null };
      });
    }

    async function detect() {
      if (disposed) return;
      var myGeneration = lifecycleGate.capture();
      var myDetectGeneration = ++detectGeneration;
      view.phase = 'checking';
      view.failure = null;
      notify();
      var results = await Promise.all([
        settleDetectionStep('ollama_detection', function () {
          return setupService && typeof setupService.detectOllama === 'function'
            ? setupService.detectOllama() : null;
        }),
        settleDetectionStep('ollama_install_plan', function () {
          return setupService && typeof setupService.getOllamaInstallPlan === 'function'
            ? setupService.getOllamaInstallPlan() : null;
        }),
        settleDetectionStep('ollama_tray', function () {
          return windowRef && windowRef.jennyShell && windowRef.jennyShell.ollamaTray
            && typeof windowRef.jennyShell.ollamaTray.status === 'function'
            ? windowRef.jennyShell.ollamaTray.status() : null;
        }),
      ]);
      if (staleGeneration(myGeneration) || myDetectGeneration !== detectGeneration) return;
      view.trayStatus = results[2].value;
      if (!results[0].ok) {
        view.phase = 'error';
        view.failure = { kind: 'detect' };
        notify();
        return;
      }
      view.ollama = results[0].value || { installed: false, running: false, version: '' };
      // A re-check may find a restarted or different holder; never act on the old identity.
      if (view.managedFallback) view.externalDaemon = view.ollama.daemon || null;
      view.installPlan = results[1].value || view.installPlan;
      view.optInInstall = false;
      view.cancelFailed = false;
      view.cancelFailureCode = '';
      view.phase = detectPhase(view.ollama, view.installPlan);
      notify();
    }

    function completeInstall() {
      if (!installCompletionPromise) {
        view.installRequestId = '';
        view.managedFallback = false;
        teardownProgress();
        installCompletionPromise = Promise.resolve(detect());
      }
      return installCompletionPromise;
    }

    function applyInstallFailure(payload) {
      view.phase = 'error';
      view.failure = {
        kind: 'install',
        thrown: false,
        summary: payload.summary || '',
        error: typeof payload.error === 'string' ? payload.error.trim().slice(0, 240) : '',
        code: String(payload.code || ''),
        manualFallbackUrl: payload.manualFallbackUrl || '',
      };
      view.installRequestId = '';
      teardownProgress();
      notify();
    }

    async function install() {
      if (!view.optInInstall || !view.installPlan.available || view.phase === 'installing'
        || (view.managedFallback && view.ollama.port?.state !== 'free')) return;
      var myGeneration = lifecycleGate.capture();
      view.phase = 'installing';
      view.progressPercent = 0;
      view.progressLabel = '';
      view.cancelFailed = false;
      view.cancelFailureCode = '';
      view.failure = null;
      view.installRequestId = generateRequestId('install');
      var myRequestId = view.installRequestId;
      installCompletionPromise = null;
      notify();
      teardownProgress();
      if (setupService && typeof setupService.subscribeOllamaInstallProgress === 'function') {
        unsubscribeProgress = setupService.subscribeOllamaInstallProgress(function onProgress(payload) {
          if (staleGeneration(myGeneration)) return;
          if (!payload || payload.requestId !== view.installRequestId) return;
          if (Number.isFinite(payload.percent)) view.progressPercent = payload.percent;
          view.progressLabel = payload.summary || (payload.phase ? payload.phase : view.progressLabel);
          if (payload.status === 'completed') {
            completeInstall().catch(function ignoreDetectFailure() {});
            return;
          }
          if (payload.status === 'failed' || payload.status === 'cancelled') {
            applyInstallFailure(payload);
            return;
          }
          notify('progress');
        });
      }
      try {
        var result = await setupService.installOllama({ confirmed: true, requestId: view.installRequestId });
        if (staleGeneration(myGeneration)) return;
        var requestIsCurrent = view.installRequestId === myRequestId;
        var completedByStream = view.installRequestId === '' && installCompletionPromise !== null;
        if (result && result.requestId && view.phase === 'installing' && requestIsCurrent) {
          view.installRequestId = result.requestId;
        }
        if (result && result.status === 'completed' && (requestIsCurrent || completedByStream)) {
          if (completedByStream) {
            await installCompletionPromise;
          } else if (view.phase === 'installing') {
            await completeInstall();
          }
        } else if (result && view.phase === 'installing'
          && (requestIsCurrent || completedByStream)
          && (result.status === 'failed' || result.status === 'cancelled')) {
          applyInstallFailure(result);
        }
      } catch (error) {
        if (staleGeneration(myGeneration)) return;
        appendClientLog('WARN', 'setup.flow_install_failed', {
          message: error && error.message ? error.message : String(error),
        });
        view.phase = 'error';
        view.failure = { kind: 'install', thrown: true };
        view.installRequestId = '';
        teardownProgress();
        notify();
      }
    }

    async function cancelInstall() {
      if (view.phase !== 'installing') return;
      var myGeneration = lifecycleGate.capture();
      var result = { cancelled: false, code: 'bridge_unavailable' };
      try {
        if (setupService && typeof setupService.cancelOllamaInstall === 'function') {
          result = await setupService.cancelOllamaInstall({ requestId: view.installRequestId });
        }
      } catch (_error) {
        result = { cancelled: false, code: 'request_failed' };
      }
      if (staleGeneration(myGeneration)) return;
      if (!result || result.cancelled !== true) {
        view.cancelFailed = true;
        view.cancelFailureCode = result && result.code ? String(result.code) : '';
        notify();
        return;
      }
      view.installRequestId = '';
      view.cancelFailed = false;
      view.cancelFailureCode = '';
      teardownProgress();
      await detect();
    }

    async function remediateTray(methodName) {
      var bridge = windowRef && windowRef.jennyShell && windowRef.jennyShell.ollamaTray;
      if (!bridge || typeof bridge[methodName] !== 'function') return;
      var myGeneration = lifecycleGate.capture();
      try {
        await bridge[methodName]();
        if (staleGeneration(myGeneration)) return;
        detect();
      } catch (error) {
        if (staleGeneration(myGeneration)) return;
        appendClientLog('WARN', 'setup.ollama_tray_remediation_failed', {
          action: methodName,
          message: error && error.message ? error.message : String(error),
        });
      }
    }

    async function stopUserDaemon() {
      if (view.stopping) return;
      var daemon = view.externalDaemon;
      var bridge = windowRef && windowRef.jennyShell && windowRef.jennyShell.ollamaDaemon;
      if (!daemon || !bridge || typeof bridge.stopUserProcess !== 'function') return;
      var token = lifecycleGate.capture();
      view.stopping = true; notify();
      try {
        var result = await bridge.stopUserProcess({ pid: daemon.pid, startTime: daemon.startTime, program: daemon.program });
        if (staleGeneration(token)) return;
        view.stopFailed = !result || result.stopped !== true;
      } catch (_error) {
        if (staleGeneration(token)) return;
        view.stopFailed = true;
      } finally {
        if (!staleGeneration(token)) { view.stopping = false; await detect(); }
      }
    }

    return {
      view: view,
      start: function start() {
        disposed = false;
        lifecycleGate.bump();
      },
      detect: detect,
      install: install,
      cancelInstall: cancelInstall,
      remediateTray: remediateTray,
      stopUserDaemon: stopUserDaemon,
      setOptIn: function setOptIn(value) {
        view.optInInstall = value === true;
        notify();
      },
      useManagedFallback: function useManagedFallback() {
        view.externalDaemon = view.ollama.daemon;
        view.managedFallback = true;
        view.optInInstall = false;
        notify();
      },
      dispose: function dispose() {
        disposed = true;
        lifecycleGate.bump();
        detectGeneration += 1;
        teardownProgress();
        view.installRequestId = '';
      },
    };
  }

  function resolveShared(globalKey, requirePath) {
    if (root && typeof root[globalKey] !== 'undefined') return root[globalKey];
    if (typeof require === 'function') {
      try { return require(requirePath); } catch (_error) { return null; }
    }
    return null;
  }

  // The installed Ollama models, the catalog's downloadable ones, and the one download in flight.
  // d: { setupService, shellState, windowRef, appendClientLog, onChange(), isRunning() }.
  // The Model Library scene reads the same sources; a download keeps reporting to shellState
  // (which Chat reads) after dispose() until it ends.
  function createCatalog(deps) {
    var d = deps || {};
    var shellState = d.shellState || {};
    var windowRef = d.windowRef || root;
    var appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : function () {};
    var onChange = typeof d.onChange === 'function' ? d.onChange : function () {};
    var isRunning = typeof d.isRunning === 'function' ? d.isRunning : function () { return true; };
    var sources = resolveShared('modelLibrarySources', '../../shell/model-library/model-library-sources');
    var mergeLib = resolveShared('modelLibraryMerge', '../../shell/model-library/model-library-merge');
    var loadFailure = resolveShared('jennyModelLoadFailure', '../../shared/model-load-failure');
    var ranking = resolveShared('rendererFirstRunModelRanking', './first-run-model-ranking');
    if (!sources || !mergeLib) throw new Error('Ollama setup model catalog requires the model library sources.');
    var disposed = false;
    var source = null;
    var pullController = null;
    var unsubscribeBackend = null;
    var retryTimer = null;
    var RETRY_DELAYS_MS = [750, 1500, 2500, 3500];
    var lastRuntimeReady = false;
    var readyDuringLoad = false;
    var lib = { token: 0, loading: false, loaded: false, failed: false, retries: 0, merged: null, requested: false, preferTag: '' };
    var picked = { model: '', download: '', others: false, userSelectedModel: false, userSelectedDownload: false };

    function notify() {
      if (!disposed) onChange();
    }

    function cards() {
      return lib.merged && Array.isArray(lib.merged.cards) ? lib.merged.cards : [];
    }

    function installed() {
      var list = cards().filter(function (card) {
        return card.installed === true && card.engineVisible === true && card.available !== false
          && (card.engineType === '' || card.engineType === 'ollama');
      });
      if (ranking && typeof ranking.rankInstalledModels === 'function') {
        // An embedding or helper model cannot answer a chat, so with only those there is no model yet.
        return ranking.rankInstalledModels(list, hardware().budgetMb).filter(function (card) { return card._chatUsable; });
      }
      return list;
    }

    function topScore() {
      var list = installed();
      return list.length && Number.isFinite(list[0]._rankScore) ? list[0]._rankScore : 0;
    }

    function downloadable() {
      return cards().filter(function (card) { return card.installed !== true && card.downloadSizeMb > 0; });
    }

    function hardware() {
      return lib.merged && lib.merged.hardware || {};
    }

    // The recommended card that fits; with no card read (or none that fits) the smallest download.
    function suggestion() {
      var list = downloadable();
      var fits = hardware().budgetMb > 0
        ? list.filter(function (card) { return card.recommended === true && card.fitState === 'fits'; })[0] : null;
      return fits || list.slice().sort(function (a, b) { return a.downloadSizeMb - b.downloadSizeMb; })[0] || null;
    }

    function sync() {
      var have = installed();
      var wanted = have.filter(function (card) { return card.tag === lib.preferTag; })[0];
      if (wanted) {
        picked.model = wanted.tag;
        picked.userSelectedModel = true;
      }
      lib.preferTag = '';
      if (!have.some(function (card) { return card.tag === picked.model; })) {
        picked.userSelectedModel = false;
        var best = have.filter(function (card) { return card._firstRunRecommended === true || card.recommended === true; })[0] || have[0];
        picked.model = best ? best.tag : '';
      } else if (!picked.userSelectedModel) {
        var rankedBest = have.filter(function (card) { return card._firstRunRecommended === true || card.recommended === true; })[0] || have[0];
        if (rankedBest) picked.model = rankedBest.tag;
      }
      if (!downloadable().some(function (card) { return card.tag === picked.download; })) {
        picked.userSelectedDownload = false;
        var first = suggestion();
        picked.download = first ? first.tag : '';
      }
    }

    function clearRetryTimer() {
      if (retryTimer !== null && windowRef && typeof windowRef.clearTimeout === 'function') {
        windowRef.clearTimeout(retryTimer);
      }
      retryTimer = null;
    }

    function scheduleRetryOrFail(token) {
      if (disposed || token !== lib.token) return;
      if (lib.retries < RETRY_DELAYS_MS.length && isRunning() && windowRef && typeof windowRef.setTimeout === 'function') {
        var delay = RETRY_DELAYS_MS[lib.retries];
        lib.retries += 1;
        clearRetryTimer();
        retryTimer = windowRef.setTimeout(function retryLoad() {
          retryTimer = null;
          if (!disposed && !lib.loaded && isRunning()) void load();
        }, delay);
        return;
      }
      lib.failed = true;
      notify();
    }

    function load() {
      clearRetryTimer();
      var token = ++lib.token;
      lib.loading = true;
      lib.failed = false;
      readyDuringLoad = false;
      if (!source) source = sources.createModelLibrarySource({ windowRef: windowRef, appendClientLog: appendClientLog });
      return source.load({ force: true }).then(function (result) {
        if (disposed || token !== lib.token) return null;
        lib.loading = false;
        // Read before the engine attached or while Ollama was warming up: retry with bounded backoff
        // instead of hanging forever when backend.status already transitioned to ready.
        if (result.backendPending) {
          if (readyDuringLoad) return load();
          scheduleRetryOrFail(token);
          return null;
        }
        lib.merged = mergeLib.mergeModelLibrary({
          installed: result.installed,
          ollamaTags: result.ollamaTags,
          recommendations: result.recommendations,
          fitEstimates: result.fitEstimates,
          hardware: result.hardware,
          memory: result.memory,
          catalogMeta: result.catalogMeta,
          activeModel: shellState.status && shellState.status.model || '',
          preferredLocalModel: shellState.offline && shellState.offline.preferredLocalModel || '',
        });
        lib.loaded = true;
        lib.failed = false;
        lib.retries = 0;
        sync();
        notify();
        return result;
      }).catch(function () {
        if (disposed || token !== lib.token) return null;
        lib.loading = false;
        appendClientLog('WARN', 'setup.first_run_ollama_library_failed', {});
        scheduleRetryOrFail(token);
        return null;
      });
    }

    function onBackendStatus(payload) {
      var ready = loadFailure && typeof loadFailure.isBackendRuntimeReady === 'function'
        ? loadFailure.isBackendRuntimeReady(payload)
        : String(payload && payload.phase || '') === 'ready';
      var becameReady = ready && !lastRuntimeReady;
      lastRuntimeReady = ready;
      if (disposed || !becameReady) return;
      if (lib.loading) readyDuringLoad = true;
      else if (!lib.loaded && isRunning()) void load();
    }

    function pulls() {
      var controllerPulls = pullController ? pullController.getPulls() : {};
      var sharedPulls = shellState && shellState.modelPulls && typeof shellState.modelPulls === 'object' ? shellState.modelPulls : {};
      if (Object.keys(controllerPulls).length || !Object.keys(sharedPulls).length) return controllerPulls;
      if (!pullController && !disposed) {
        pullController = sources.createPullController({
          state: shellState, windowRef: windowRef, setupService: d.setupService,
          onChange: onPullChange, appendClientLog: appendClientLog,
        });
      }
      return sharedPulls;
    }

    // The running download, else a failed one.
    function activePull() {
      var all = pulls();
      var records = Object.keys(all).map(function (key) { return all[key]; });
      return records.filter(function (pull) { return pull.status === 'running'; })[0]
        || records.filter(function (pull) { return pull.status === 'error'; })[0] || null;
    }

    function onPullChange(key) {
      var all = pulls();
      if (disposed) {
        var live = Object.keys(all).some(function (name) { return all[name].status === 'running' || all[name].status === 'done'; });
        if (!live && pullController) { pullController.dispose(); pullController = null; }
        return;
      }
      if (all[key] && all[key].status === 'done') {
        lib.preferTag = all[key].tag;
        void load();
      }
      notify();
    }

    function startDownload() {
      var current = activePull();
      if ((current && current.status === 'running') || !picked.download) return Promise.resolve(null);
      if (!pullController) {
        pullController = sources.createPullController({
          state: shellState, windowRef: windowRef, setupService: d.setupService,
          onChange: onPullChange, appendClientLog: appendClientLog,
        });
      }
      return pullController.start(picked.download);
    }

    return {
      picked: picked,
      installed: installed,
      downloadable: downloadable,
      suggestion: suggestion,
      hardware: hardware,
      activePull: activePull,
      sync: sync,
      loaded: function isLoaded() { return lib.loaded; },
      failed: function isFailed() { return lib.failed; },
      topScore: topScore,
      // One read per Ollama check: the row asks when the check says "running"; a new check forgets it.
      requestOnce: function requestOnce() {
        if (lib.requested) return;
        lib.requested = true;
        lib.retries = 0;
        lib.failed = false;
        void load();
      },
      forget: function forget() {
        clearRetryTimer();
        lib.requested = false;
        lib.loaded = false;
        lib.failed = false;
        lib.retries = 0;
      },
      watchBackend: function watchBackend() {
        var backend = windowRef && windowRef.jennyShell && windowRef.jennyShell.backend;
        if (backend && typeof backend.onStatus === 'function') unsubscribeBackend = backend.onStatus(onBackendStatus);
      },
      startDownload: startDownload,
      cancelDownload: function cancelDownload() {
        var pull = activePull();
        return pull && pullController ? pullController.cancel(pull.tag) : null;
      },
      dispose: function dispose() {
        if (disposed) return;
        disposed = true;
        clearRetryTimer();
        lib.token += 1;
        if (typeof unsubscribeBackend === 'function') unsubscribeBackend();
        unsubscribeBackend = null;
        // A running download is the main process's: its record keeps reporting (see onPullChange).
        var running = activePull();
        if (pullController && !(running && running.status === 'running')) { pullController.dispose(); pullController = null; }
      },
    };
  }

  return { createModel: createModel, createCatalog: createCatalog, detectPhase: detectPhase };
});
