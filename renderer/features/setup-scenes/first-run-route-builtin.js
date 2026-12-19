/**
 * renderer/features/setup-scenes/first-run-route-builtin.js
 *
 * Row 191 C6: the "Jenny's built-in engine" row of the first-run sheet. One recommended model download
 * (Jenny's own list, via setup.getBuiltinOffer), or a model file kept where it is. Every request goes
 * through the bridges Settings > Models already uses (llamaServer.*HfGguf*, chooseGguf, planGgufImport,
 * engines.updateSettings); nothing new crosses the bridge.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererFirstRunRouteBuiltin = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var sceneUtils = (root && root.rendererSetupSceneUtils)
    || (typeof require === 'function' ? require('./scene-utils') : null);
  function inventory(globalKey, path) {
    return sceneUtils && sceneUtils.resolveDependency ? sceneUtils.resolveDependency(globalKey, path) : null;
  }
  var actionButton = inventory('inventoryActionButton', '../../inventory/action-button');
  var badgeBuilder = inventory('inventoryBadge', '../../inventory/badge');
  var spinnerBuilder = inventory('inventorySpinner', '../../inventory/spinner');
  var progressBuilder = inventory('inventoryProgressBar', '../../inventory/progress-bar');
  var radioGroup = inventory('inventoryRadioGroup', '../../inventory/radio-group');
  var formatUtils = inventory('rendererModelLibraryFormatUtils', '../../shell/renderer-model-library-format-utils');
  var sources = inventory('modelLibrarySources', '../../shell/model-library/model-library-sources');
  var mergeUtils = inventory('modelLibraryMerge', '../../shell/model-library/model-library-merge');
  var ranking = inventory('rendererFirstRunModelRanking', './first-run-model-ranking');
  var builtinHelpers = inventory('rendererFirstRunRouteBuiltinHelpers', './first-run-route-builtin-helpers');

  var POLL_MS = 1000;
  var NAME = /^[A-Za-z0-9._-]{1,96}$/;
  var FITS = { fits: true, small_card: true, unknown_card: true };
  var MIB = 1024 * 1024;
  var GIB = MIB * 1024;

  function positive(value) {
    var number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  function size(bytes) { return (formatUtils && formatUtils.formatHumanSize(bytes)) || ''; }

  function lastSegment(value) {
    var parts = String(value || '').split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  // Copied from renderer/shell/renderer-model-library-folders.js: llama.cpp loads a split model from its
  // first shard, so any shard stands for its "-00001-of-NNNNN" sibling.
  function firstShardPath(filePath) {
    return String(filePath == null ? '' : filePath).replace(/-\d{5}(-of-\d{5}\.gguf)$/i, '-00001$1');
  }

  // Copied from the same file: main keeps lastPickDir only for an absolute folder.
  function usableFolder(dir) {
    var value = typeof dir === 'string' ? dir.trim() : '';
    return /^(?:[a-z]:[\\/]|[\\/])/i.test(value) ? value : '';
  }

  // "owner/repo", also from "hf.co/owner/repo" or "https://huggingface.co/owner/repo" (as model-library-hf.js reads it).
  function repoOf(address) {
    var rest = String(address == null ? '' : address).trim().replace(/^https?:\/\//i, '').replace(/^(?:hf\.co|huggingface\.co)\//i, '').replace(/\/$/, '');
    var parts = rest.split('/');
    return parts.length === 2 && parts.every(function (part) { return NAME.test(part) && !/^\.+$/.test(part); }) ? parts.join('/') : '';
  }

  // The offer as the row reads it, or null: untrusted fields typed and bounded.
  function cleanPick(raw) {
    var source = raw && typeof raw === 'object' ? raw : null;
    if (!source) return null;
    var repo = repoOf(source.hfAddress);
    var versionId = typeof source.versionId === 'string' && NAME.test(source.versionId) ? source.versionId : '';
    if (!repo || !versionId) return null;
    var label = typeof source.label === 'string' ? source.label.trim().slice(0, 96) : '';
    return {
      label: label || String(source.id || versionId).slice(0, 96), repo: repo, versionId: versionId,
      downloadBytes: positive(source.downloadBytes), fit: FITS[source.fit] ? source.fit : 'unknown_card', cardBytes: positive(source.vramBytes),
    };
  }

  function createRoute(deps) {
    var d = deps || {};
    var win = d.windowRef || globalThis;
    var esc = d.escapeHtml || (sceneUtils && sceneUtils.escapeHtml) || function (value) { return String(value == null ? '' : value); };
    var log = typeof d.appendClientLog === 'function' ? d.appendClientLog : function () {};
    var disposed = true;
    var offerState = 'loading'; // loading | ok | failed | unavailable
    var pick = null;
    var listLoaded = false;
    var existingList = []; // ranked llama-server models Jenny already has
    var existing = null; // selected entry from existingList
    var userSelectedExisting = false;
    var destInfo = null; // { destination, freeBytes, tight, suggestedDrive }
    var lastRefusal = null; // { reason, needBytes, freeBytes }
    var unsubscribeProgress = null;
    var phase = 'idle'; // idle | downloading | dlfailed | downloaded | checking | file | rejected | addfailed
    var dl = null; // { repo, versionId, received, total }
    var downloaded = '';
    var file = null; // { name, tag, bytes, fit: 'fits' | 'slow' | 'unknown', cardGb }
    var problem = null; // { kind: 'helper' | 'generic', file }
    var checkingName = '';
    var localOnlyRefused = false;
    var starting = false; // main has not answered startHfGgufDownload yet
    var cancelWanted = false;
    var cancelRequested = false;
    var polling = null;
    var readAfterEngineReady = false; // the offer and model list were read with Jenny's engine running

    // Before the engine is up, the card's memory and the model list read as unknown or empty; the sheet's
    // refresh() on a backend status change reads them again once, when it is ready.
    function engineReady() {
      var backend = d.shellState && d.shellState.backend;
      var mod = root && root.jennyModelLoadFailure;
      if (!backend || typeof backend !== 'object') return true;
      return mod && typeof mod.isBackendRuntimeReady === 'function'
        ? mod.isBackendRuntimeReady(backend)
        : String(backend.phase || '').toLowerCase() === 'ready';
    }

    function readOfferAndModels() {
      readAfterEngineReady = engineReady();
      Promise.resolve().then(function () { return d.setupService.getBuiltinOffer(); }).then(applyOffer, function () { applyOffer(null); });
      void loadExisting();
    }
    var checkingStatus = false;
    var choosing = false;

    function notify() { if (!disposed && typeof d.onChange === 'function') d.onChange(); }

    function call(group, method, payload) {
      var shell = win.jennyShell;
      var owner = shell && shell[group];
      if (!owner || typeof owner[method] !== 'function') return Promise.resolve(null);
      return Promise.resolve().then(function () { return payload === undefined ? owner[method]() : owner[method](payload); })
        .catch(function () { return null; });
    }

    function localOnly() { return localOnlyRefused || (typeof d.isLocalOnly === 'function' && d.isLocalOnly() === true); }
    function cardMb() { return pick ? pick.cardBytes / MIB : 0; }
    function cardGb() { return pick && pick.cardBytes ? Math.round((pick.cardBytes / GIB) * 10) / 10 : 0; }

    // ---- the offer, the existing models, the download status ----

    function loadDestination() {
      var req = pick && pick.downloadBytes > 0 ? pick.downloadBytes : 0;
      return call('llamaServer', 'getDownloadDestination', { requiredBytes: req }).then(function (res) {
        if (disposed || !res || res.ok !== true) return;
        destInfo = res;
        notify();
      });
    }

    function applyOffer(result) {
      if (disposed) return;
      var source = result && typeof result === 'object' ? result : null;
      if (source && source.ok !== false && source.available === false) {
        offerState = 'unavailable';
      } else if (source && source.ok !== false) {
        pick = cleanPick(source.pick);
        offerState = pick ? 'ok' : 'failed';
        if (pick) void loadDestination();
      } else {
        offerState = 'failed';
      }
      notify();
    }

    function loadModels() {
      return call('models', 'list').then(function (payload) {
        var data = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.data) ? payload.data : []);
        return data.filter(function (entry) { return entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.trim(); });
      });
    }

    function loadExisting() {
      return loadModels().then(function (entries) {
        if (disposed) return;
        var raw = entries.filter(function (entry) { return entry.managed === 'llama-server' && entry.available !== false; })
          .map(function (entry) {
            return { tag: entry.id.trim(), bytes: positive(entry.size), sizeBytes: positive(entry.size), recommended: entry.recommended === true };
          });
        var ranked = ranking && typeof ranking.rankInstalledModels === 'function'
          ? ranking.rankInstalledModels(raw, cardMb())
          : raw;
        existingList = ranked;
        if (userSelectedExisting && existing) {
          var kept = existingList.filter(function (item) { return item.tag === existing.tag; })[0];
          existing = kept || existingList[0] || null;
          if (!kept) userSelectedExisting = false;
        } else {
          existing = existingList[0] || null;
        }
        listLoaded = true;
        notify();
      });
    }

    function startPolling() {
      if (polling !== null || disposed) return;
      polling = win.setInterval(function () { void checkStatus(); }, POLL_MS);
    }

    function stopPolling() {
      if (polling !== null) win.clearInterval(polling);
      polling = null;
    }

    function checkStatus() {
      if (checkingStatus || disposed) return Promise.resolve();
      checkingStatus = true;
      return call('llamaServer', 'hfGgufDownloadStatus').then(function (status) {
        checkingStatus = false;
        if (!disposed) applyStatus(status);
      });
    }

    function applyStatus(status) {
      if (starting) return; // main has no job for this start yet
      var source = status && typeof status === 'object' ? status : {};
      var versionId = typeof source.versionId === 'string' && NAME.test(source.versionId) ? source.versionId : '';
      if (source.state === 'running' && versionId) {
        var repo = typeof source.repo === 'string' ? repoOf(source.repo) || source.repo.slice(0, 96) : '';
        var before = dl;
        dl = { repo: repo, versionId: versionId, received: positive(source.receivedBytes), total: positive(source.totalBytes) || (before && before.versionId === versionId ? before.total : 0) };
        var moved = phase !== 'downloading' || !before || before.received !== dl.received || before.total !== dl.total;
        phase = 'downloading';
        startPolling();
        if (moved) notify();
        return;
      }
      if (phase !== 'downloading') { stopPolling(); return; } // a status from before this sheet has nothing to show
      stopPolling();
      if (source.state === 'done') {
        downloaded = typeof source.modelTag === 'string' && source.modelTag.length <= 200 ? source.modelTag : '';
        if (downloaded) phase = 'downloaded';
        else { phase = 'idle'; void loadExisting(); }
      } else if (source.state === 'cancelled' && cancelRequested) {
        phase = 'idle';
      } else if (source.state === 'failed' || source.state === 'cancelled') {
        phase = 'dlfailed';
        lastRefusal = { reason: typeof source.reason === 'string' ? source.reason.slice(0, 64) : '' };
        log('WARN', 'setup.first_run_builtin_download_stopped', { reason: lastRefusal.reason });
      } else {
        phase = 'idle'; // main no longer has the job
      }
      cancelRequested = false;
      notify();
    }

    // ---- the download ----

    function stopped(refusal) {
      starting = false;
      if (disposed) return;
      lastRefusal = refusal && typeof refusal === 'object' ? refusal : null;
      if (refusal && refusal.reason === 'local_only') { localOnlyRefused = true; phase = 'idle'; } else phase = 'dlfailed';
      notify();
    }

    var destScan = builtinHelpers && typeof builtinHelpers.createDestinationAndScanController === 'function'
      ? builtinHelpers.createDestinationAndScanController({
        call: call,
        isDisposed: function () { return disposed; },
        isDownloading: function () { return phase === 'downloading'; },
        onDestRefusal: function (res) { lastRefusal = res; phase = 'dlfailed'; notify(); },
        reloadDest: loadDestination,
        onExternalChange: notify,
        onConfirmPath: function (chosenPath) { void checkFile(chosenPath, ''); },
      })
      : null;

    function startDownload() {
      if (disposed || starting || phase === 'downloading' || !pick || localOnly()) return;
      var target = pick;
      starting = true;
      cancelWanted = false;
      cancelRequested = false;
      phase = 'downloading';
      dl = { repo: target.repo, versionId: target.versionId, received: 0, total: target.downloadBytes };
      notify();
      call('llamaServer', 'listHfGgufRepo', { repo: target.repo }).then(function (listing) {
        if (disposed) return null;
        var versions = listing && listing.ok === true && Array.isArray(listing.versions) ? listing.versions : null;
        var entry = versions ? versions.filter(function (item) { return item && item.id === target.versionId; })[0] : null;
        if (!entry) return stopped(listing || {});
        dl.total = positive(entry.downloadBytes) || dl.total;
        return call('llamaServer', 'startHfGgufDownload', { repo: target.repo, versionId: target.versionId }).then(function (result) {
          if (disposed) return null;
          starting = false;
          if (result && result.ok === true) {
            startPolling();
            if (cancelWanted) cancelDownload();
            return null;
          }
          if (result && result.reason === 'busy') { phase = 'idle'; return checkStatus(); } // another one runs: show it
          return stopped(result || {});
        });
      });
    }

    function cancelDownload() {
      if (phase !== 'downloading') return;
      if (starting) { cancelWanted = true; return; }
      cancelWanted = false;
      cancelRequested = true;
      call('llamaServer', 'cancelHfGgufDownload').then(function () { if (!disposed) void checkStatus(); });
    }

    // ---- a model file kept where it is ----

    function reject(kind, name) {
      phase = 'rejected';
      problem = { kind: kind, file: name };
      notify();
    }

    function echoMatches(result, key, entry) {
      var saved = result && result.localEngines && result.localEngines.openaiCompatible && result.localEngines.openaiCompatible.managed
        && result.localEngines.openaiCompatible.managed.perModel && result.localEngines.openaiCompatible.managed.perModel[key];
      return Boolean(saved && saved.engine === entry.engine && saved.tag === entry.tag && String(saved.modelPath || '') === entry.modelPath);
    }

    // The same entry Settings > Models writes for "Add where it is"; only what main echoes back counts.
    function writeEntry(tag, key, modelPath, pickedDir) {
      var entry = { engine: 'llama-server', tag: tag, modelPath: modelPath, mtp: { mode: 'off' } };
      var perModel = {};
      perModel[key] = entry;
      var managed = { enabled: true, perModel: perModel };
      var folder = usableFolder(pickedDir);
      if (folder) managed.lastPickDir = folder;
      return call('engines', 'updateSettings', { managed: managed }).then(function (result) { return echoMatches(result, key, entry); });
    }

    function checkFile(path, pickedDir) {
      var name = lastSegment(path);
      phase = 'checking';
      checkingName = name;
      notify();
      if (sources.isAuxiliaryGguf(path)) return reject('helper', name);
      var modelPath = firstShardPath(path);
      var tag = sources.libraryTagFromPath(modelPath);
      var key = tag ? mergeUtils.managedModelKey(tag) : '';
      if (!tag || !key) return reject('generic', name);
      return Promise.all([loadModels(), call('llamaServer', 'planGgufImport', { path: path })]).then(function (answers) {
        if (disposed) return null;
        var entries = answers[0];
        var plan = answers[1] && answers[1].ok === true ? answers[1] : null;
        var own = entries.some(function (entry) { return entry.managed === 'llama-server' && entry.id.trim() === tag; });
        var taken = !own && entries.some(function (entry) { return sources.sharesModelName(entry.id, tag); });
        if (taken) return reject('generic', name);
        return (own ? Promise.resolve(true) : writeEntry(tag, key, modelPath, pickedDir)).then(function (saved) {
          if (disposed) return null;
          if (!saved) { phase = 'addfailed'; problem = { kind: 'generic', file: name }; notify(); return null; }
          var bytes = plan ? positive(plan.sizeBytes) : 0;
          var needMb = plan && plan.fit ? positive(plan.fit.needMb) : 0;
          var fit = needMb > 0 && cardMb() > 0 ? (needMb > cardMb() ? 'slow' : 'fits') : 'unknown';
          file = { name: name, tag: tag, bytes: bytes, fit: fit };
          phase = 'file';
          notify();
          return null;
        });
      });
    }

    function chooseFile() {
      if (disposed || choosing || phase === 'checking' || phase === 'downloading') return;
      choosing = true;
      call('llamaServer', 'chooseGguf', { defaultPath: '' }).then(function (result) {
        choosing = false;
        if (disposed) return null;
        var path = result && result.ok !== false && typeof result.path === 'string' ? result.path : '';
        if (result && result.ok !== false && !path) return null; // the dialog was cancelled: nothing changes
        if (!path) return reject('generic', '');
        return checkFile(path, result.dir);
      }).catch(function () {
        choosing = false;
        if (!disposed) reject('generic', '');
      });
    }

    // ---- what the sheet reads ----

    function readyModel() {
      if (phase === 'file' && file) return { tag: file.tag };
      if (phase === 'downloaded' && downloaded) return { tag: downloaded };
      if (phase === 'idle' && existing) return { tag: existing.tag };
      return null;
    }

    function presence() {
      if (offerState === 'unavailable') return 'unavailable';
      if (readyModel()) return 'ready';
      if (offerState === 'loading' || !listLoaded) return 'unknown';
      return 'absent';
    }

    function button(label, action, variant, disabled, title) {
      return actionButton({ label: label, variant: variant || 'secondary', size: 'sm', disabled: disabled === true, title: title || '', dataset: { action: action } });
    }

    function actions(html) { return '<div class="first-run-actions">' + html + '</div>'; }
    function note(html) { return '<p class="setup-scene-note">' + html + '</p>'; }
    function problemLine(text) { return '<p class="first-run-problem" role="alert">' + esc(text) + '</p>'; }
    function badge(tone, text) { return badgeBuilder({ tone: tone, size: 'sm', text: text }); }
    function checkingBadge() {
      var text = jt('setup.firstRun.builtin.checking', 'Checking…');
      return spinnerBuilder({ size: 'sm', label: text }) + ' <span class="first-run-model-meta">' + esc(text) + '</span>';
    }
    function chooseButton(label, variant) { return button(label, 'builtin.chooseFile', variant); }
    function chooseLabel() { return jt('setup.firstRun.builtin.chooseFile', 'Use a file I already have…'); }
    function chooseAnother(variant) { return chooseButton(jt('setup.firstRun.builtin.chooseAnother', 'Choose another file'), variant); }
    function localOnlyNote() {
      return localOnly() ? note(esc(jt('setup.firstRun.builtin.localOnlyLine', 'Local only is on, so Jenny downloads nothing. Turn it off in Settings to download.'))) : '';
    }
    function downloadButton(label) {
      var lo = localOnly();
      return button(label, 'builtin.download', 'primary', lo, lo ? jt('setup.firstRun.builtin.localOnlyTip', 'Local only is on, so Jenny downloads nothing.') : '');
    }
    function modelLine(name, meta) {
      return '<div class="first-run-model"><span class="first-run-model-copy"><span>' + esc(name) + '</span>'
        + (meta ? '<span class="first-run-model-meta">' + esc(meta) + '</span>' : '') + '</span></div>';
    }
    function recommendation() { return builtinHelpers ? builtinHelpers.recommendationHtml(pick, cardGb(), esc, size) : ''; }
    function downloadLabel() {
      if (pick && dl && dl.versionId === pick.versionId) return pick.label;
      return dl ? (dl.versionId || dl.repo) : '';
    }

    function downloadingDetail() {
      var total = dl.total || (pick ? pick.downloadBytes : 0);
      var received = total ? Math.min(dl.received, total) : dl.received;
      var label = downloadLabel();
      return progressBuilder({
        value: total ? Math.min(100, Math.round((received / total) * 100)) : 0, max: 100,
        label: jt('setup.firstRun.builtin.progressFor', 'Download progress for {model}', { model: label }),
        warningThreshold: 2, dangerThreshold: 2, // download progress is neutral
      }) + '<p class="first-run-progress-text">' + esc(jt('setup.firstRun.builtin.progressText', '{model} · {done} of {size}', {
        model: label, done: size(received) || '0 KB', size: size(total),
      })) + '</p>' + actions(button(jt('setup.firstRun.builtin.cancelDownload', 'Cancel download'), 'builtin.cancel'));
    }

    function fileDetail() {
      return builtinHelpers ? builtinHelpers.fileDetailHtml(file, cardGb(), esc, size, note, modelLine, actions, chooseAnother) : '';
    }

    function problemDetail() {
      return builtinHelpers ? builtinHelpers.problemDetailHtml(phase, problem, problemLine, actions, chooseAnother) : '';
    }

    function idleDetail() {
      var scanButton = button(jt('setup.firstRun.builtin.scanExternal', 'Scan LM Studio & Hugging Face'), 'builtin.scanExternal', 'ghost');
      var scanState = destScan ? destScan.getExternalScan() : null;
      var extHtml = builtinHelpers ? builtinHelpers.externalScanHtml(scanState, esc, size, radioGroup, button) : '';
      if (existing) {
        var listHtml = builtinHelpers
          ? builtinHelpers.installedModelsHtml(existingList, existing, esc, size, radioGroup, modelLine)
          : modelLine(existing.tag, size(existing.bytes));
        return listHtml + extHtml + actions(chooseButton(chooseLabel(), 'ghost') + scanButton);
      }
      if (offerState === 'failed') return extHtml + actions(chooseButton(chooseLabel(), 'primary') + scanButton);
      var destHtml = builtinHelpers ? builtinHelpers.destinationNoteHtml(destInfo, esc, size, button) : '';
      return note(recommendation()) + destHtml + localOnlyNote() + extHtml
        + actions(downloadButton(jt('setup.firstRun.builtin.download', 'Download {model}', { model: pick.label })) + chooseButton(chooseLabel(), 'ghost') + scanButton);
    }

    function reason() {
      if (readyModel() || offerState === 'unavailable') return '';
      if (phase === 'checking') return jt('setup.firstRun.builtin.reasonChecking', 'Checking the file.');
      if (phase === 'downloading') return jt('setup.firstRun.builtin.reasonDownloading', 'Starts when the download finishes. It keeps going if you set up later.');
      if (phase === 'dlfailed') return jt('setup.firstRun.builtin.reasonDownloadFailed', 'Try the download again, or pick another option.');
      if (phase === 'rejected' || phase === 'addfailed' || offerState === 'failed' || localOnly()) {
        return jt('setup.firstRun.builtin.reasonChooseFile', 'Choose a model file to start.');
      }
      return jt('setup.firstRun.builtin.reasonFirst', 'Download the model or choose a file to start.');
    }

    function view() {
      var ready = readyModel();
      var score = existing && Number.isFinite(existing._rankScore) ? existing._rankScore : 0;
      var result = { glyph: 'pending', badgeHtml: '', detailHtml: '', ready: Boolean(ready), topScore: score, startTarget: ready ? ready.tag : '', reason: reason(), unavailableReason: '' };
      if (offerState === 'unavailable') {
        result.glyph = 'muted';
        result.badgeHtml = badge('muted', jt('setup.firstRun.builtin.notAvailable', 'Not available'));
        result.unavailableReason = jt('setup.firstRun.builtin.unavailableReason', 'This build of Jenny has no built-in engine. Use Ollama or a server.');
        return result;
      }
      if (phase === 'downloading' && dl) {
        result.badgeHtml = badge('pending', jt('setup.firstRun.builtin.downloading', 'Downloading'));
        result.detailHtml = downloadingDetail();
      } else if (phase === 'dlfailed') {
        result.glyph = 'warning';
        result.badgeHtml = badge('danger', jt('setup.firstRun.builtin.downloadStopped', 'Download stopped'));
        var failText = builtinHelpers
          ? builtinHelpers.refusalMessage(lastRefusal, downloadLabel(), size)
          : jt('setup.firstRun.builtin.downloadFailed', 'The download of {model} stopped. Check your internet connection, then try again.', { model: downloadLabel() });
        var destHtmlFail = builtinHelpers ? builtinHelpers.destinationNoteHtml(destInfo, esc, size, button) : '';
        result.detailHtml = problemLine(failText)
          + destHtmlFail
          + localOnlyNote()
          + actions(downloadButton(jt('setup.firstRun.builtin.tryAgain', 'Try again')) + chooseButton(chooseLabel(), 'ghost'));
      } else if (phase === 'downloaded') {
        result.glyph = 'success';
        result.badgeHtml = badge('success', jt('setup.firstRun.builtin.ready', 'Ready'));
        result.detailHtml = modelLine(downloaded, pick ? size(pick.downloadBytes) : '') + actions(chooseButton(chooseLabel(), 'ghost'));
      } else if (phase === 'checking') {
        result.badgeHtml = checkingBadge();
        result.detailHtml = note(esc(jt('setup.firstRun.builtin.checkingFile', 'Checking {file}…', { file: checkingName })));
      } else if (phase === 'file') {
        var slow = file.fit === 'slow';
        result.glyph = slow ? 'warning' : 'success';
        result.badgeHtml = slow ? badge('warning', jt('setup.firstRun.builtin.willBeSlow', 'Will be slow')) : badge('success', jt('setup.firstRun.builtin.ready', 'Ready'));
        result.detailHtml = fileDetail();
      } else if (phase === 'rejected' || phase === 'addfailed') {
        result.glyph = 'warning';
        result.badgeHtml = badge('danger', phase === 'rejected' ? jt('setup.firstRun.builtin.notAModel', 'Not a model') : jt('setup.firstRun.builtin.couldNotAdd', 'Could not add'));
        result.detailHtml = problemDetail();
      } else if ((offerState === 'loading' || !listLoaded) && !existing) {
        result.badgeHtml = checkingBadge();
      } else {
        if (existing) {
          result.glyph = 'success';
          result.badgeHtml = badge('success', jt('setup.firstRun.builtin.ready', 'Ready'));
        }
        result.detailHtml = idleDetail();
      }
      return result;
    }

    return {
      id: 'builtin',
      title: function () { return jt('setup.firstRun.builtin.title', 'Jenny\'s built-in engine'); },
      description: function () { return jt('setup.firstRun.builtin.description', 'Jenny runs one model file herself. Nothing else to install.'); },
      mount: function mount() {
        disposed = false;
        var ls = win && win.jennyShell && win.jennyShell.llamaServer;
        if (ls && typeof ls.onHfGgufDownloadProgress === 'function' && !unsubscribeProgress) {
          unsubscribeProgress = ls.onHfGgufDownloadProgress(function (snapshot) {
            if (!disposed) applyStatus(snapshot);
          });
        }
        readOfferAndModels();
        void checkStatus();
      },
      refresh: function refresh() {
        if (disposed || readAfterEngineReady || dl || !engineReady()) return;
        readOfferAndModels();
      },
      // A running download or install keeps going in the main process: nothing here cancels it.
      dispose: function dispose() {
        disposed = true;
        stopPolling();
        if (typeof unsubscribeProgress === 'function') unsubscribeProgress();
        unsubscribeProgress = null;
      },
      presence: presence,
      view: view,
      handleAction: function handleAction(actionId) {
        if (actionId === 'builtin.download') startDownload();
        else if (actionId === 'builtin.cancel') cancelDownload();
        else if (actionId === 'builtin.chooseFile') chooseFile();
        else if (actionId === 'builtin.changeDest') destScan && destScan.changeDestination();
        else if (actionId === 'builtin.useSuggestedDest') destScan && destScan.useSuggestedDestination(destInfo);
        else if (actionId === 'builtin.scanExternal') destScan && destScan.scanExternal();
        else if (actionId === 'builtin.confirmExternal') destScan && destScan.confirmExternalSelection();
        else if (actionId === 'builtin.dismissExternal') destScan && destScan.dismissExternal();
        else return false;
        return true;
      },
      handleInput: function handleInput(event) {
        var target = event && event.target;
        if (!target) return false;
        if (target.name === 'firstRunBuiltinModel') {
          var chosen = existingList.filter(function (item) { return item.tag === target.value; })[0];
          if (chosen) { existing = chosen; userSelectedExisting = true; notify(); return true; }
        }
        if (target.name === 'firstRunExternalModel' && destScan) {
          destScan.selectExternal(target.value);
          return true;
        }
        return false;
      },
      commit: function commit() {
        var ready = readyModel();
        if (!ready) return Promise.reject(new Error('The built-in engine row has no model to start with.'));
        var persist = typeof d.persistPreferredModel === 'function' ? d.persistPreferredModel : function () { return Promise.resolve(null); };
        var mark = typeof d.markStep === 'function' ? d.markStep : function () { return Promise.resolve(null); };
        return Promise.resolve().then(function () { return persist(ready.tag); }).then(function () { return mark('localModel', 'done'); }).then(function () {});
      },
    };
  }

  return { createRoute: createRoute };
});
