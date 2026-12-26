/* renderer/shell/renderer-model-tuning-drawer-apply.js
 * The model tuning drawer's Apply path: the profile and engine writes, the draft kept when the runtime is
 * busy, and the restarts that follow (the llama-server restart flow: the served-model gate, the restart, the
 * restarts a busy server owes and the "Use build N" re-run). Split out of renderer-model-tuning-drawer.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-model-tuning-engine-utils'), require('./renderer-model-tuning-rows'), require('./renderer-model-library-format-utils'));
    return;
  }
  root.rendererModelTuningDrawerApply = factory(root.rendererModelTuningEngineUtils, root.rendererModelTuningRows, root.rendererModelLibraryFormatUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (engineUtils, rows, formatUtils) {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  // Apply: the generation-profile and engine writes, the draft that survives a refused Apply and the follow-up
  // restarts. `s` is the drawer's state; `restart` is the restart flow.
  function createTuningApply(ctx) {
    var s = ctx.s, d = ctx.d;
    var windowRef = ctx.windowRef, documentRef = ctx.documentRef, apiTuning = ctx.apiTuning;
    var owedRestarts = ctx.owedRestarts, PROFILE_KEYS = ctx.PROFILE_KEYS;
    var render = ctx.render, supportsTuning = ctx.supportsTuning, api = ctx.api, resolveEngineType = ctx.resolveEngineType;
    var managedSection = ctx.managedSection, deriveEngineState = ctx.deriveEngineState, syncContextCustom = ctx.syncContextCustom;
    var updateDirtyState = ctx.updateDirtyState, dirtyFields = ctx.dirtyFields, contextBounds = ctx.contextBounds;
    var restart = ctx.restart;
    var restartGate = restart.restartGate, takeOwedRestart = restart.takeOwedRestart, restartManagedServer = restart.restartManagedServer;
    var settleDetachedRestart = restart.settleDetachedRestart, oweRestart = restart.oweRestart, dropOwedRestart = restart.dropOwedRestart;
    var notServedText = restart.notServedText, appliedPressUseText = restart.appliedPressUseText, savedNextRestartText = restart.savedNextRestartText;

    function collectProfile(host) {
      var profile = {};
      PROFILE_KEYS.forEach(function (key) {
        var input = host?.querySelector?.('[data-model-tuning-field="' + key + '"]');
        var value = String(input?.value || '').trim();
        if (value) profile[key] = Number(value);
      });
      return profile;
    }
    // because the runtime is busy (an image render holds the GPU, or a reply is
    // streaming) puts the user's pending values back: its copy says to Apply
    // again, so the change must still be there (other failures re-render from
    // the stored profile, as before).
    var DRAFT_KEEPING_REFUSALS = { gpu_lease_held: true, active_stream: true };
    function readTuningDraft(host) {
      var draft = {};
      host?.querySelectorAll?.('[data-model-tuning-field]').forEach(function (control) {
        draft[control.dataset.modelTuningField] = control.value;
      });
      return draft;
    }
    function restoreTuningDraft(draft) {
      var host = documentRef?.getElementById?.('modelTuningDrawer');
      Object.keys(draft || {}).forEach(function (key) {
        var control = host?.querySelector?.('[data-model-tuning-field="' + key + '"]');
        if (control) control.value = draft[key];
      });
      syncContextCustom(host, false);
      updateDirtyState(host);
    }
    async function applyPatch(patch, draft) {
      if (s.pending || s.disposed) return false;
      if (!supportsTuning()) {
        s.statusMessage = jt('models.tuning.engineOwnsControls', 'This engine owns its generation controls.');
        render();
        return false;
      }
      var operationGeneration = s.generation;
      var operationModelId = s.activeModelId;
      var pendingDraft = draft || readTuningDraft(documentRef?.getElementById?.('modelTuningDrawer'));
      var keepDraft = false;
      s.pending = true;
      s.statusMessage = jt('models.tuning.applyingCheckingRuntime', 'Applying and checking the runtime…');
      render();
      try {
        var result = await api()?.update?.(Object.assign({ modelId: operationModelId }, patch));
        if (result?.status === 'applied' && Object.hasOwn(patch, 'contextLength')) d.onContextApplied?.(); // the library's rows show it, even if this drawer closed
        if (s.disposed || !s.visible || s.generation !== operationGeneration || s.activeModelId !== operationModelId) return false;
        s.activeState = result?.state || s.activeState;
        s.statusMessage = apiTuning.status(resolveEngineType(), result) || engineUtils.applyStatusMessage(result);
        // D7: main restarted the server in the same update (restart 'done'), or saved the value for the next start ('pending'),
        // or put the old value and launch back (rolled_back reads as "The runtime rejected the change. Previous settings were restored.").
        if (result?.status === 'applied' && result.restart) s.statusMessage = result.restart === 'done' ? jt('models.tuning.restartSucceeded', 'Restarted llama-server. The new context window is live.') : savedNextRestartText('context');
        if (result?.restart === 'done' || result?.reason === 'llama_server_restart_failed') {
          try { s.serverStatus = await windowRef.jennyShell.llamaServer.getStatus(); deriveEngineState(); } catch (_error) { /* the next open reads it */ }
        }
        // update() resolves with an object for every outcome, rejections included;
        // only 'applied' means the setting was written.
        keepDraft = result?.status === 'rejected' && DRAFT_KEEPING_REFUSALS[result?.reason] === true;
        return result?.status === 'applied';
      } catch (_error) {
        if (!s.disposed && s.visible && s.generation === operationGeneration && s.activeModelId === operationModelId) {
          s.statusMessage = jt('models.tuning.changeApplyFailed', 'The change could not be applied.');
        }
        return false;
      } finally {
        if (!s.disposed) {
          s.pending = false;
          if (s.visible) render();
          if (keepDraft && s.visible && s.generation === operationGeneration && s.activeModelId === operationModelId) {
            restoreTuningDraft(pendingDraft);
          }
        }
      }
    }
    async function save() {
      if (s.pending || s.disposed || managedSection()?.busy()) return;
      var operationGeneration = s.generation, operationModelId = s.activeModelId;
      var stale = function () {
        return s.disposed || !s.visible || s.generation !== operationGeneration || s.activeModelId !== operationModelId;
      };
      var host = documentRef?.getElementById?.('modelTuningDrawer');
      if (resolveEngineType() === 'api-provider') return apiTuning.sync(host, s.activeState, s.activeModelId) ? undefined : applyPatch({ compactTokens: apiTuning.value(host) }, readTuningDraft(host));
      // NInfer and Strata rows count toward "Apply N changes": Apply commits them too, after the profile.
      var ninferRows = managedSection()?.dirtyRows() || [];
      var dirty = dirtyFields(host).filter(function (field) { return !ninferRows.includes(field); });
      var draft = readTuningDraft(host);
      var tuningDirty = dirty.filter(function (field) {
        return !['engine', 'mtp', 'modelPath', 'runtimePath', 'extraArgs', 'slots', 'kvCacheType', 'skipFitCap'].includes(field);
      });
      if (rows.contextValueInvalid(host, contextBounds())) return;
      var ratioRaw = String(host?.querySelector?.('#modelTuningRatio')?.value || '').trim();
      var patch = dirty.length === 1 && dirty[0] === 'ratio' ? {} : { generationProfile: collectProfile(host) }; // row 206 C26: the ratio alone is set live
      // Whole percents only: the field shows a rounded percent, so a stored 85.5 could never be typed back.
      if (dirty.includes('ratio')) patch.ratio = ratioRaw ? Math.round(Number(ratioRaw)) / 100 : null;
      var contextRaw = rows.readContextValue(host);
      if (contextRaw != null) {
        var contextLength = contextRaw ? Number(contextRaw) : null;
        var hydratedContextLength = s.activeState?.contextLengthByModel?.[s.activeModelId];
        hydratedContextLength = hydratedContextLength == null ? null : Number(hydratedContextLength);
        if (contextLength !== hydratedContextLength) patch.contextLength = contextLength;
      }
      var contextChanged = Object.hasOwn(patch, 'contextLength');
      if (ninferRows.length) { // no Engine section beside a managed engine: nothing else restarts
        var profileApplied = dirty.length ? await applyPatch(patch, draft) : true;
        if (!dirty.length) s.statusMessage = '';
        return profileApplied && !stale() ? managedSection().apply(function () { if (s.visible && !s.disposed) render(); }) : profileApplied;
      }
      if (tuningDirty.length === dirty.length) {
        // D7: a context change on a served model is one update that main restarts the server for (and rolls back there when it
        // does not come up); the gate runs first. An engine restart this model still owes covers the context, so it keeps the old flow.
        var viaMain = contextChanged && s.engineView && !owedRestarts.has(s.engineView.key);
        var gate = null;
        if (viaMain) { s.pending = true; try { gate = await restartGate('context', null, stale, operationModelId); } finally { s.pending = false; } }
        var gateText = s.statusMessage; // what the gate said when it said no
        var applied = await applyPatch(gate ? Object.assign({}, patch, { restart: true, forceDuringStream: gate.forced }) : patch, draft);
        if (viaMain && !gate && applied && !stale()) { s.statusMessage = gateText; render(); }
        // An engine restart this model still owes runs once now (it covers the context too).
        // Pending while it is checked: a second Apply would cancel the restart below.
        var owedRestart = null;
        if (applied && s.engineView && !s.pending) {
          s.pending = true;
          try { owedRestart = await takeOwedRestart(s.engineView.key, operationModelId, stale); } finally { s.pending = false; }
        }
        if (owedRestart) await restartManagedServer('engine', owedRestart);
        return applied;
      }
      // Row 205 S5b: changed extra arguments are shown in main's dialog first; Cancel leaves the draft as typed.
      // Pending while it is open: a second Apply would stack a second dialog.
      if (dirty.includes('extraArgs')) {
        s.pending = true;
        var accepted;
        try { accepted = await engineUtils.extraArgs()?.confirm(windowRef, s.activeModelId, host, s.engineView, s.engineDraft); } finally { s.pending = false; }
        if (!accepted || stale()) return;
      }
      var request = engineUtils.buildManagedPatch(s.activeModelId, s.engineView, s.engineDraft);
      var requestKey = s.engineView.key;
      // Engine write first; the tuning patch follows ONLY when the runtime reflected
      // the entry. `finally` clears pending even for a stale (closed/re-targeted) result.
      // A reflected write on llama-server restarts its model once, after the
      // follow-up, while it is served: engine, MTP, GGUF-file and build changes go
      // live right away.
      var toLlamaServer = request.entry.engine === 'llama-server';
      var buildSent = Object.hasOwn(request.entry, 'runtimePath');
      var restartOptions = null;
      var followUp = null;
      s.pending = true; s.statusMessage = jt('models.tuning.applyingCheckingRuntime', 'Applying and checking the runtime…'); render();
      try {
        var result = await windowRef.jennyShell.engines.updateSettings(request.payload);
        // The write landed: the library (app-wide state) hears it even if this drawer went stale.
        if (result?.localEngines) d.onEngineSettingsChanged?.(result.localEngines);
        var reflected = engineUtils.returnedEntryMatches(result?.localEngines, requestKey, request.entry, request.runtimeBuild);
        if (stale()) {
          // Closed or moved on: the write still settles what its model owed, and a
          // served model still gets its restart (no drawer UI).
          if (reflected && !s.disposed) {
            var owedBefore = dropOwedRestart(requestKey);
            if (toLlamaServer) {
              void settleDetachedRestart(operationModelId, requestKey, { runtimeChanged: buildSent || owedBefore?.runtimeChanged === true });
            }
          }
          return;
        }
        if (!reflected) {
          s.statusMessage = jt('models.tuning.engineSettingsUpdateFailed', 'Could not update the engine settings.'); // draft kept: Apply stays live for a retry
        } else {
          s.engineSettings = Object.assign({}, s.engineSettings || {}, { localEngines: result.localEngines });
          deriveEngineState();
          // This write's own restart (if any) supersedes an owed one and keeps its build
          // copy; a write off llama-server drops it.
          var owed = dropOwedRestart(requestKey);
          restartOptions = toLlamaServer ? { runtimeChanged: buildSent || owed?.runtimeChanged === true } : null;
          if (tuningDirty.length) followUp = patch;
          else if (!toLlamaServer) s.statusMessage = appliedPressUseText();
        }
      } catch (_error) {
        if (!stale()) s.statusMessage = jt('models.tuning.engineSettingsApplyFailed', 'The engine settings could not be applied.');
      } finally {
        if (!s.disposed) {
          s.pending = false;
          if (s.visible && !followUp) render();
        }
      }
      if (followUp) {
        var followUpApplied = await applyPatch(followUp, draft);
        if (restartOptions) {
          if (stale()) {
            if (!s.disposed) await settleDetachedRestart(operationModelId, requestKey, restartOptions); // closed mid follow-up
          } else if (followUpApplied) {
            await restartManagedServer('engine', restartOptions); // exactly one restart, context included
          } else {
            // The follow-up's message stays; the model's next successful Apply restarts, after a reopen too.
            await oweRestart(operationModelId, requestKey, restartOptions);
          }
        } else if (followUpApplied && contextChanged && !stale()) {
          // Off llama-server nothing restarts: the context goes live with the next
          // Use, on the new engine (said as for any context window when it was not served).
          s.statusMessage = s.engineView?.serving ? appliedPressUseText() : notServedText('context');
          render();
        }
        return followUpApplied;
      }
      if (restartOptions) await restartManagedServer('engine', restartOptions);
    }

    return { save: save, applyPatch: applyPatch };
  }


  // The llama-server restart flow: the gate (is the model served, is a chat streaming), the restart itself, the
  // restarts a busy server owes, and the "Use build N" re-run. `s` is the drawer's state.
  function createTuningRestart(ctx) {
    var s = ctx.s;
    var windowRef = ctx.windowRef, root = ctx.root;
    var owedRestarts = ctx.owedRestarts, confirmDialog = ctx.confirmDialog, getStreamingSessionIds = ctx.getStreamingSessionIds;
    var render = ctx.render, paintStatus = ctx.paintStatus, deriveEngineState = ctx.deriveEngineState, resolveEngineType = ctx.resolveEngineType;

    // Nothing new is live yet: the restart was declined, reused a server, or its
    // model is no longer served.
    function savedNextRestartText(reason) {
      return reason === 'engine'
        ? jt('models.tuning.engineSavedNextRestart', 'Setting saved. The new engine settings will take effect on the next llama-server restart.')
        : jt('models.tuning.contextSavedNextRestart', 'Setting saved. The new context window will take effect on the next llama-server restart.');
    }

    function appliedPressUseText() {
      return rowShowsRetry()
        ? jt('models.tuning.appliedPressRetry', 'Applied. Press Retry on this model to run it with these settings.')
        : jt('models.tuning.appliedPressUse', 'Applied. Press Load on this model to run it with these settings.');
    }

    // After a failed load the model's row offers Retry where Load was.
    function rowShowsRetry() {
      var reader = globalThis.jennyModelLoadFailure || require('../shared/model-load-failure');
      var format = globalThis.rendererModelLibraryFormatUtils || require('./renderer-model-library-format-utils');
      var failure = reader.readModelLoadFailure(ctx.shellState?.backend);
      return Boolean(failure) && format.canonicalOllamaTag(failure.model) === format.canonicalOllamaTag(s.activeModelId)
        && reader.recoveryActions(failure).indexOf('retry') >= 0;
    }

    // Not served now, so nothing restarts. Where the drawer showed the model
    // serving, the setting waits for a restart. Otherwise an engine write waits
    // for the model's next Use, and a context window is live at once on Ollama
    // but read by llama-server only as -c at launch: say when it takes effect.
    function notServedText(reason) {
      if (s.engineView?.serving) return savedNextRestartText(reason);
      if (reason === 'engine') return appliedPressUseText();
      return resolveEngineType() === 'openai-compatible'
        ? jt('models.tuning.contextSavedNextStart', 'Saved. The new context window applies the next time llama-server starts.')
        : s.statusMessage;
    }

    function streamingCount() {
      var ids = getStreamingSessionIds();
      return Array.isArray(ids) ? ids.filter(Boolean).length : 0;
    }

    function servedLaunch(modelId) {
      return engineUtils.servedLaunch(windowRef, modelId);
    }

    function dropOwedRestart(key) {
      var owed = owedRestarts.get(key) || null;
      owedRestarts.delete(key);
      return owed;
    }

    // Owed to the launch serving the model now; nothing when it is not served
    // (its next launch reads the saved entry).
    async function oweRestart(modelId, key, opts, launch) {
      launch = launch || await servedLaunch(modelId);
      if (!launch || s.disposed) return;
      var prior = owedRestarts.get(key);
      owedRestarts.set(key, {
        launch: launch,
        runtimeChanged: opts?.runtimeChanged === true || (prior?.launch === launch && prior.runtimeChanged === true),
      });
    }

    // An owed restart runs only while the launch it was owed on still serves its
    // model, checked on a fresh status (never open()'s): a relaunch already read
    // the saved entry, and restart() without a spec relaunches main's last spec,
    // which may be another model. Dropped otherwise; kept if the drawer went
    // stale or the status could not be read.
    async function takeOwedRestart(key, modelId, stale) {
      var owed = owedRestarts.get(key);
      if (!owed) return null;
      var launch = await servedLaunch(modelId);
      if (stale() || owedRestarts.get(key) !== owed || launch === null) return null;
      owedRestarts.delete(key);
      return launch && launch === owed.launch ? owed : null;
    }

    // A reflected engine write whose drawer closed or moved on still goes live,
    // with no drawer UI: restart now, or, while a chat streams, owe it. Only
    // while llama-server still serves that very model.
    async function settleDetachedRestart(modelId, key, opts) {
      var launch = await servedLaunch(modelId);
      if (!launch || s.disposed) return;
      if (streamingCount()) return oweRestart(modelId, key, opts, launch);
      try {
        await windowRef.jennyShell.llamaServer.restart();
      } catch (_error) { /* fail-soft: the saved entry applies at the next launch */ }
    }

    // May a restart run now? Only while a fresh status shows this model served (an owed restart brings
    // the launch it checked), never open()'s: restart() relaunches main's last spec, which may be another
    // model by now. A failed fetch is not served; no Engine section: no restart. A streaming chat is
    // confirmed first. null: no (statusMessage says why); else { forced }: yes, forced when the user
    // confirmed ending a stream. reason 'context' (context window) or 'engine' picks the copy.
    async function restartGate(reason, opts, stale, operationModelId) {
      var served = s.engineView && (opts?.launch || opts?.retry || await servedLaunch(operationModelId));
      if (stale()) return null;
      if (!served) { s.statusMessage = notServedText(reason); return null; }
      var streaming = streamingCount();
      if (streaming) {
        var confirmed = false;
        if (typeof confirmDialog?.confirm === 'function') {
          try {
            confirmed = await confirmDialog.confirm({
              title: jt('models.tuning.restartConfirmTitle', 'Restart llama-server?'),
              message: reason === 'engine'
                ? jtn('models.tuning.restartStreamingWarningEngine', streaming, { count: streaming }, 'A chat is still streaming. Restarting llama-server will end that response. The new engine settings only take effect after a restart.', '{count} chats are still streaming. Restarting llama-server will end those responses. The new engine settings only take effect after a restart.')
                : jtn('models.tuning.restartStreamingWarning', streaming, { count: streaming }, 'A chat is still streaming. Restarting llama-server will end that response. The new context window only takes effect after a restart.', '{count} chats are still streaming. Restarting llama-server will end those responses. The new context window only takes effect after a restart.'),
              confirmLabel: jt('models.tuning.restartAnyway', 'Restart anyway'), cancelLabel: jt('models.tuning.cancelRestart', 'Cancel'), variant: 'danger',
            });
          } catch (_error) { /* unavailable confirmations cancel safely */ }
        }
        if (!confirmed) {
          if (!stale()) s.statusMessage = savedNextRestartText(reason);
          return null;
        }
        // The dialog can stay open while llama-server moves on: check again. An
        // owed restart still needs its own launch, and drops silently otherwise.
        served = await servedLaunch(operationModelId);
        if (stale()) return null;
        if ((!served && !opts?.retry) || (opts?.launch && served !== opts.launch)) {
          if (!opts?.launch) s.statusMessage = notServedText(reason);
          return null;
        }
      }
      return { forced: streaming > 0 };
    }

    // Makes a saved setting live on the served model: restartGate, then restart().
    async function restartManagedServer(reason, opts) {
      if (s.pending || s.disposed) return false;
      var operationGeneration = s.generation;
      var operationModelId = s.activeModelId;
      var stale = function () {
        return s.disposed || !s.visible || s.generation !== operationGeneration || s.activeModelId !== operationModelId;
      };
      s.pending = true;
      try {
        if (!(await restartGate(reason, opts, stale, operationModelId))) return false;
        s.statusMessage = opts?.status || jt('models.tuning.restartingLlamaServer', 'Restarting llama-server…');
        render();
        var restartFailed = false;
        var restartResult = await Promise.resolve().then(function () { return windowRef.jennyShell.llamaServer.restart(); }).catch(function () { restartFailed = true; return null; });
        if (restartResult && typeof restartResult === 'object') s.serverStatus = restartResult;
        else try { s.serverStatus = await windowRef.jennyShell.llamaServer.getStatus(); } catch (_error) { s.serverStatus = null; restartFailed = true; }
        if (stale()) return false;
        deriveEngineState();
        var restarted = !restartFailed && s.serverStatus?.ok !== false && s.engineView?.serving;
        // A launch code (missing build, unreadable file) names its fix instead.
        s.statusMessage = restarted
          ? engineUtils.restartSucceededText(s.serverStatus, reason, opts, savedNextRestartText)
          : formatUtils?.llamaServerFailureText?.(s.serverStatus?.lastError, s.activeModelId)
            || jt('models.tuning.restartFailedSettingSaved', 'llama-server restart failed. The setting was saved and is not live yet.');
        if (!restarted && formatUtils?.isBuildFailure?.(s.serverStatus?.lastError)) void (s.buildRemedies ||= engineUtils.createBuildRemedies(root, windowRef, { onChange: paintStatus, onSwitched: restartOnBuild }))?.begin(s.activeModelId, s.statusMessage);
        return restarted;
      } finally {
        s.pending = false;
        if (!s.disposed && s.visible) render();
      }
    }

    // A "Use build N" click saved that build for this model: re-read the saved entry, then run the usual restart.
    async function restartOnBuild(tag, build) {
      if (s.disposed || !s.visible || tag !== s.activeModelId) return;
      s.statusMessage = engineUtils.usingBuildText(build); paintStatus();
      try { s.engineSettings = await windowRef.jennyShell.engines.getSettings(); } catch (_error) { /* the saved build applies at the next launch */ }
      if (s.disposed || !s.visible || tag !== s.activeModelId) return; deriveEngineState();
      if (await engineUtils.otherModelServed(windowRef, tag)) { s.statusMessage = savedNextRestartText('engine'); return render(); }
      await restartManagedServer('engine', { runtimeChanged: true, retry: true, status: s.statusMessage });
    }

    return {
      savedNextRestartText: savedNextRestartText, appliedPressUseText: appliedPressUseText, notServedText: notServedText,
      streamingCount: streamingCount,
      dropOwedRestart: dropOwedRestart, oweRestart: oweRestart, takeOwedRestart: takeOwedRestart,
      settleDetachedRestart: settleDetachedRestart, restartGate: restartGate, restartManagedServer: restartManagedServer,
      restartOnBuild: restartOnBuild,
    };
  }

  return { createTuningApply: createTuningApply, createTuningRestart: createTuningRestart };
});
