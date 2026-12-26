(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./model-library/model-library-merge'), require('./renderer-model-tuning-rows'));
    return;
  }
  root.rendererModelTuningEngineUtils = factory(root.modelLibraryMerge, root.rendererModelTuningRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (mergeUtils, rows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function modelPathName(path) {
    return String(path || '').split(/[\\/]/).pop() || '';
  }

  function formatGb(mb) {
    return (Math.round(mb / 1024 * 10) / 10) + ' GB';
  }

  // The managed llama-server is ready and serving this model (alias keys match).
  function servesModel(serverStatus, modelId) {
    return serverStatus?.state === 'ready'
      && mergeUtils.managedAliasKey(serverStatus?.alias) === mergeUtils.managedAliasKey(modelId);
  }

  function deriveEngineView(input) {
    var source = input || {};
    var settings = source.engineSettings || {};
    var managed = settings?.localEngines?.openaiCompatible?.managed || {};
    var catalog = settings?.accelerationCatalog || {};
    var key = mergeUtils.managedModelKey(source.activeModelId);
    var persisted = managed?.perModel?.[key] || null;
    var tagEntries = (Array.isArray(source.localGgufs?.entries) ? source.localGgufs.entries : []).filter(function (entry) {
      return mergeUtils.managedModelKey(entry?.tag) === key && String(entry?.mainGguf || '').trim();
    });
    var family = mergeUtils.matchAccelerationFamily(source.activeModelId, {
      enabled: true,
      families: Array.isArray(catalog?.families) ? catalog.families : [],
    });
    var familyHeadroom = Number(family?.vramHeadroomMb);
    var models = Array.isArray(source.shellState?.modelList?.data) ? source.shellState.modelList.data : [];
    var draft = persisted ? {
      engine: persisted.engine,
      mtp: persisted?.mtp?.mode === 'mtp',
      modelPath: persisted.modelPath || '',
    } : {
      engine: source.engineType === 'openai-compatible' ? 'llama-server' : 'ollama',
      mtp: false,
      modelPath: '',
    };
    // The model's own llama-server build ('' runs the bundled one). Main records
    // the build number at pick time; the renderer only ever displays it.
    draft.runtimePath = persisted?.runtimePath || '';
    draft.runtimeBuild = Number(persisted?.runtimeBuild) || 0;
    draft.extraArgs = formatExtraArgs(persisted?.extraArgs); // row 205 S5b: the saved list as one line
    // A persisted/picked path names the directory whose drafter matters: take
    // the scanned entry for THAT path, else synthesize one with no drafter,
    // else fall back to the first entry scanned for the tag.
    var ggufEntry;
    if (draft.modelPath) {
      ggufEntry = tagEntries.find(function (entry) {
        return mergeUtils.joinModelPath(entry.dir, entry.mainGguf) === draft.modelPath;
      }) || {
        dir: draft.modelPath.replace(/[\\/][^\\/]*$/, ''),
        mainGguf: modelPathName(draft.modelPath),
        drafterGguf: '',
        source: '',
        ollamaBlob: false,
      };
    } else {
      ggufEntry = tagEntries[0] || null;
    }
    var effectiveModelPath = draft.modelPath || (ggufEntry
      ? mergeUtils.joinModelPath(ggufEntry.dir, ggufEntry.mainGguf) : '');
    var ollamaFacts = source.engineHints && source.engineHints.ollama;
    var baseline = {
      engine: draft.engine, mtp: draft.mtp, modelPath: draft.modelPath,
      runtimePath: draft.runtimePath, runtimeBuild: draft.runtimeBuild, extraArgs: draft.extraArgs,
    };
    concurrency()?.seedDraft(draft, baseline, persisted);
    return {
      key: key,
      persisted: persisted,
      ggufEntry: ggufEntry,
      eligible: mergeUtils.isEligibleFamily(family),
      familyMtp: String(family && family.mtp || ''),
      lastPickDir: String(managed.lastPickDir || ''),
      libraryRoots: Array.isArray(managed.libraryRoots) ? managed.libraryRoots.slice() : [],
      headroomMb: Number.isFinite(familyHeadroom) && familyHeadroom >= 0
        ? familyHeadroom : (Number(catalog?.defaults?.vramHeadroomMb) || 2048),
      // The library card's merged verdict wins when the caller hands it over;
      // the model-list scan is the fallback for a drawer opened elsewhere.
      ollamaAvailable: ollamaFacts
        ? ollamaFacts.available === true
        : source.engineType === 'ollama' || models.some(function (entry) {
          var id = String(entry?.id || entry?.model || entry || '').trim();
          return id === source.activeModelId
            && String(entry?.engine_type || entry?.engineType || '').toLowerCase() === 'ollama';
        }),
      // The scan can't prove Ollama lacks the model (a served llama-server alias
      // hides Ollama's copy of the same tag): only card facts may say so.
      ollamaFromScan: !ollamaFacts,
      effectiveModelPath: effectiveModelPath,
      serving: servesModel(source.serverStatus, source.activeModelId),
      // No drafter file, yet MTP runs: the server drafts with the GGUF's own head.
      servingEmbeddedHead: servesModel(source.serverStatus, source.activeModelId)
        && source.serverStatus.accelerationReason === 'mtp_embedded',
      runtimeBuild: draft.runtimeBuild,
      draft: draft,
      baseline: baseline,
    };
  }

  // The build is a change (and is sent) only while the model runs on llama-server:
  // another file, or the saved file picked again with a different build (new
  // files copied over it; main takes a fresh pick of the saved path).
  function runtimeChanged(view, draft) {
    if (draft.engine !== 'llama-server') return false;
    var path = String(draft.runtimePath || '');
    var base = view.baseline || {};
    return path !== String(base.runtimePath || '')
      || (path !== '' && (Number(draft.runtimeBuild) || 0) !== (Number(base.runtimeBuild) || 0));
  }

  // Dirty set relative to the draft's own seed (persisted entry, else the
  // engine the model already runs on), so an untouched drawer shows no change.
  function engineDirtyFields(view, draft) {
    var base = view.baseline;
    var dirty = [];
    if (draft.engine !== base.engine) dirty.push('engine');
    if (draft.engine === 'llama-server' && draft.mtp !== base.mtp) dirty.push('mtp');
    if (draft.modelPath !== base.modelPath) dirty.push('modelPath');
    if (runtimeChanged(view, draft)) dirty.push('runtimePath');
    // Only llama-server takes them: under Ollama the box is greyed and nothing is sent.
    if (draft.engine === 'llama-server' && String(draft.extraArgs || '') !== String(base.extraArgs || '')) dirty.push('extraArgs');
    var concDirty = concurrency()?.dirtyFields(view, draft);
    if (concDirty && concDirty.length) dirty.push.apply(dirty, concDirty);
    return dirty;
  }

  // A picked GGUF re-targets the draft AND the drafter lookup: the picked
  // directory decides whether MTP has a drafter file.
  function applyPickedGguf(view, draft, result) {
    draft.modelPath = result.path;
    view.servingEmbeddedHead = false;
    view.effectiveModelPath = result.path;
    view.ggufEntry = {
      dir: String(result.dir || ''),
      mainGguf: modelPathName(result.path),
      drafterGguf: String(result.drafterGguf || ''),
      embeddedMtpLayers: Number.isInteger(result.embeddedMtpLayers) ? result.embeddedMtpLayers : null,
      source: '',
    };
  }

  // Main refuses a pick on another machine (a UNC path); a share works once it
  // is mapped to a drive letter.
  function networkPathText() {
    return jt('models.library.networkPath', 'Jenny can\'t use network locations here. Map the share to a drive letter, then choose it from that drive.');
  }

  // llamaServer.chooseGguf fail-soft shapes: the dialog failed, or it worked
  // and the chosen file was rejected.
  function pickerFailureText(result) {
    if (result && result.reason === 'network_path') return networkPathText();
    return result && result.reason === 'not_gguf' ? jt('models.library.tuning.notGguf', 'That file is not a GGUF model.') : jt('models.library.tuning.pickerFailed', 'Could not open the file picker.');
  }

  function pickerDefaultDir(view, draft) {
    if (!view || !draft) return '';
    if (draft.modelPath) return String(draft.modelPath).replace(/[\\/][^\\/]*$/, '');
    if (view.ggufEntry && view.ggufEntry.source !== 'ollama' && view.ggufEntry.dir) {
      return String(view.ggufEntry.dir);
    }
    if (view.lastPickDir) return String(view.lastPickDir);
    if (view.libraryRoots && view.libraryRoots[0]) return String(view.libraryRoots[0]);
    return '';
  }

  // llamaServer.chooseRuntime: a pick re-targets the draft's build (Apply is the
  // commit). Cancel ({picked:false}) and failures leave the draft alone.
  function applyPickedRuntime(view, draft, result) {
    if (!draft || !result || result.ok !== true || result.picked !== true
        || typeof result.path !== 'string' || !result.path) return false;
    var build = Number(result.build);
    draft.runtimePath = result.path;
    draft.runtimeBuild = Number.isSafeInteger(build) && build > 0 ? build : 0;
    return true;
  }

  function runtimeDir(runtimePath) {
    var path = String(runtimePath || '');
    return /[\\/]/.test(path) ? path.replace(/[\\/][^\\/]*$/, '') : '';
  }

  // The build row's value: "Bundled", the build Jenny picks on its own (row 142), or the runtime's
  // folder name plus its build ("llama-prism-b10683-cuda13.3 · build 10683"); the full path is the title.
  function runtimeValueText(draft) {
    var path = String(draft && draft.runtimePath || '');
    if (!path && draft && draft.runtimeAuto) return jt('models.library.tuning.automaticBuild', 'Automatic · build {build}', { build: draft.runtimeAuto.build });
    if (!path) return jt('models.library.tuning.bundledWithJenny', 'Bundled with Jenny');
    var folder = modelPathName(runtimeDir(path)) || path;
    var build = Number(draft.runtimeBuild);
    return Number.isSafeInteger(build) && build > 0
      ? jt('models.library.tuning.buildValue', '{folder} · build {build}', { folder: folder, build: build })
      : folder;
  }

  function runtimeTitleText(draft) {
    return String(draft && (draft.runtimePath || (draft.runtimeAuto && draft.runtimeAuto.label)) || '');
  }

  // Why the build is automatic: the row note.
  function runtimeNoteText(draft) {
    var auto = draft && !draft.runtimePath ? draft.runtimeAuto : null;
    if (!auto) return '';
    // Row 262: chosen because the bundled build is known to reject this model's vision projector.
    if (auto.reason === 'projector') {
      return auto.projectorType
        ? jt('models.library.tuning.automaticProjectorNote', 'The bundled build can\'t read this model\'s vision projector ({projector}). Build {build} reads it.', { projector: auto.projectorType, build: auto.build })
        : jt('models.library.tuning.automaticProjectorNoteGeneric', 'The bundled build can\'t read this model\'s vision projector. Build {build} reads it.', { build: auto.build });
    }
    return auto.architecture
      ? jt('models.library.tuning.automaticNote', 'The bundled build can\'t read {architecture} models.', { architecture: auto.architecture })
      : jt('models.library.tuning.automaticNoteGeneric', 'The bundled build can\'t read this model.');
  }

  // The build row, patched in place from the draft (no re-render: unapplied inputs survive).
  function paintRuntimeValue(host, draft) {
    var code = host && host.querySelector && host.querySelector('[data-model-tuning-runtime]');
    if (code) {
      code.textContent = runtimeValueText(draft);
      code.title = runtimeTitleText(draft);
      if (code.classList) code.classList.toggle('model-tuning-gguf-path--plain', !draft.runtimePath);
    }
    var note = host && host.querySelector && host.querySelector('[data-model-tuning-row="runtimePath"] [data-model-tuning-note]');
    if (note) note.textContent = runtimeNoteText(draft);
  }

  // With no saved build, asks main whether it picks one on its own for this model; the answer lands on
  // the draft (null when not), then done() repaints. A missing, failed or stale answer changes nothing.
  function loadRuntimeAuto(windowRef, modelTag, draft, isStale, done) {
    var server = windowRef && windowRef.jennyShell && windowRef.jennyShell.llamaServer;
    if (!draft || draft.engine !== 'llama-server' || draft.runtimePath || !server || typeof server.runtimeOptions !== 'function') return;
    Promise.resolve().then(function () { return server.runtimeOptions({ modelTag: modelTag }); }).then(function (answer) {
      if (isStale()) return;
      var current = answer && answer.ok === true && answer.current ? answer.current : null;
      var build = Number(current && current.build);
      draft.runtimeAuto = current && current.source === 'auto' && Number.isSafeInteger(build) && build > 0
        ? {
          build: build, label: String(current.label || ''), architecture: typeof answer.architecture === 'string' ? answer.architecture : '',
          reason: current.reason === 'projector' ? 'projector' : 'architecture',
          projectorType: typeof answer.projectorType === 'string' && /^[a-z0-9][a-z0-9_.-]{0,39}$/i.test(answer.projectorType) ? answer.projectorType : '',
        }
        : null;
      done();
    }, function () { /* today's value stays */ });
  }

  function usingBuildText(build) {
    return jt('models.library.runtime.usingBuildStarting', 'Using build {build} · starting…', { build: build });
  }

  // The Tune footer's "Use build N" buttons (row 142), or null until their module loads.
  function createBuildRemedies(root, windowRef, handlers) {
    var builds = (root && root.modelLibraryRuntimeBuilds)
      || (typeof require === 'function' ? require('./model-library/model-library-runtime-builds') : null);
    return builds && typeof builds.createRemedies === 'function' ? builds.createRemedies({
      windowRef: windowRef, scope: 'tune', actionsTag: 'span', actionsClass: 'model-tuning-drawer-status-actions',
      onChange: handlers.onChange, onSwitched: handlers.onSwitched, noneText: function (base) { return base + ' ' + builds.noOtherBuildRowText(); },
    }) : null;
  }

  // The llama-server launch serving this model now, from a fresh status: its pid (0 for a reused
  // server) and the time it became ready, which any relaunch changes. '' when the model is not
  // served, null when the status could not be read.
  async function servedLaunch(windowRef, modelId) {
    try {
      var status = await windowRef.jennyShell.llamaServer.getStatus();
      return servesModel(status, modelId) ? (Number(status.pid) || 0) + '@' + (Number(status.changedAt) || 0) : '';
    } catch (_error) {
      return null;
    }
  }

  // Row 142: restart() relaunches main's last spec, so a "Use build N" retry must not run while
  // another model is served (it would restart that one). A failed status read is not another model.
  async function otherModelServed(windowRef, modelId) {
    try {
      var status = await windowRef.jennyShell.llamaServer.getStatus();
      return status?.state === 'ready' && !servesModel(status, modelId);
    } catch (_error) {
      return false;
    }
  }

  // Success copy after a restart: 'context' keeps its own; 'engine' names the build it now runs when the
  // build changed (runtimeLabel is main's bounded token, never shown raw). savedNext: the copy for a
  // reused server Jenny did not launch ('unknown'): it never took the new -c or engine settings.
  function restartSucceededText(serverStatus, reason, opts, savedNext) {
    var label = String(serverStatus?.runtimeLabel || '');
    if (label === 'unknown') return savedNext(reason);
    if (reason !== 'engine') return jt('models.tuning.restartSucceeded', 'Restarted llama-server. The new context window is live.');
    var build = /^build ([1-9]\d{0,8})$/.exec(label);
    if (opts?.runtimeChanged && build) return jt('models.tuning.restartSucceededBuild', 'Restarted llama-server. It now runs build {build}.', { build: build[1] });
    if (opts?.runtimeChanged && label === 'bundled') return jt('models.tuning.restartSucceededBundled', 'Restarted llama-server. It now runs the bundled build.');
    return jt('models.tuning.restartSucceededEngine', 'Restarted llama-server. The new engine settings are live.');
  }

  // llamaServer.chooseRuntime {ok:false, reason} -> status copy.
  function runtimePickerFailureText(result) {
    var reason = String(result && result.reason || '');
    if (reason === 'not_llama_server') return jt('models.library.tuning.notLlamaServer', 'That file is not a llama-server program.');
    if (reason === 'runtime_probe_failed') return jt('models.library.tuning.runtimeProbeFailed', 'That llama-server didn\'t report a build number, so Jenny can\'t use it.');
    if (reason === 'runtime_missing') return jt('models.library.tuning.runtimeGone', 'That file is no longer there.');
    if (reason === 'network_path') return networkPathText();
    return jt('models.library.tuning.pickerFailed', 'Could not open the file picker.');
  }

  function runtimePickerDefaultDir(draft) {
    return runtimeDir(draft && draft.runtimePath);
  }

  function buildManagedPatch(activeModelId, view, draft) {
    var entry = {
      engine: draft.engine,
      tag: activeModelId,
      modelPath: draft.modelPath || (draft.engine === 'llama-server' ? view.effectiveModelPath : ''),
      mtp: { mode: draft.engine === 'llama-server' && draft.mtp && view.eligible ? 'mtp' : 'off' },
    };
    // updateManagedLlamaServer REPLACES the entry, so carry the fields this
    // drawer does not edit (draftNMax) instead of resetting them.
    var persistedDraftNMax = Number(view.persisted?.mtp?.draftNMax);
    if (Number.isInteger(persistedDraftNMax) && persistedDraftNMax >= 1) entry.mtp.draftNMax = persistedDraftNMax;
    // The build goes only when it changed: an absent key keeps the saved one
    // (main's reconcile), '' clears it, and main records the build number itself.
    if (runtimeChanged(view, draft)) entry.runtimePath = String(draft.runtimePath || '');
    // Extra arguments go only as main's dialog returned them, and only when the text changed.
    if (Array.isArray(draft.extraArgsList) && engineDirtyFields(view, draft).includes('extraArgs')) entry.extraArgs = draft.extraArgsList;
    concurrency()?.applyToPatch(entry, draft);
    var perModel = {};
    perModel[view.key] = entry;
    var managed = { enabled: true, perModel: perModel };
    if (draft.modelPath) managed.lastPickDir = String(draft.modelPath).replace(/[\\/][^\\/]*$/, '');
    var request = { payload: { managed: managed }, entry: entry };
    // Never sent: the picked build is what the reply must carry back.
    var build = Number(draft.runtimeBuild);
    if (entry.runtimePath && Number.isSafeInteger(build) && build > 0) request.runtimeBuild = build;
    return request;
  }

  function returnedEntryMatches(localEngines, key, expected, expectedBuild) {
    var entry = localEngines?.openaiCompatible?.managed?.perModel?.[key];
    return Boolean(entry && entry.engine === expected.engine && entry.tag === expected.tag
      && String(entry.modelPath || '') === expected.modelPath
      && entry?.mtp?.mode === expected.mtp.mode
      // Only a build the request sent is checked; an omitted one is main's to keep.
      && (!Object.prototype.hasOwnProperty.call(expected, 'runtimePath')
        || String(entry.runtimePath || '') === String(expected.runtimePath))
      && (!expected.extraArgs || JSON.stringify(entry.extraArgs || []) === JSON.stringify(expected.extraArgs))
      && (!concurrency() || concurrency().returnedEntryMatches(entry, expected))
      // A picked build must come back too: an echo main did not take keeps the old number.
      && (!(Number(expectedBuild) > 0) || Number(entry.runtimeBuild) === Number(expectedBuild)));
  }

  function engineStatusText(view, draft, serverStatus) {
    if (view && view.serving) {
      var statusText = jt('models.library.tuning.servingOn', 'Serving on :{port}', { port: serverStatus.port })
        + (serverStatus.accelerationMode === 'mtp' ? jt('models.library.tuning.mtpOnSuffix', ' \u00b7 MTP on') : '');
      if (!draft || !draft.mtp || serverStatus.accelerationMode === 'mtp'
          || !Object.prototype.hasOwnProperty.call(serverStatus, 'accelerationReason')) {
        return statusText;
      }
      if (serverStatus.accelerationMode === 'unknown') return statusText + jt('models.library.tuning.mtpUnknownSuffix', ' \u00b7 MTP state unknown');
      var reason = String(serverStatus.accelerationReason || '');
      if (reason === 'drafter_missing') {
        return statusText + jt('models.library.tuning.mtpNoDrafterSuffix', ' \u00b7 MTP off: no drafter file beside this model');
      }
      if (reason === 'spawn_failed') {
        return statusText + jt('models.library.tuning.mtpSpawnFailedSuffix', ' \u00b7 MTP off: the server would not start with it');
      }
      if (reason.indexOf('mtp_ineligible:') === 0) {
        return statusText + jt('models.library.tuning.mtpUnsupportedSuffix', ' \u00b7 MTP off: unsupported by this build or family');
      }
      return statusText + jt('models.library.tuning.mtpOffSuffix', ' \u00b7 MTP off');
    }
    if (draft && draft.engine === 'llama-server') return jt('models.library.tuning.startsOnUse', 'Starts when you press Load');
    return view && !view.effectiveModelPath ? jt('models.library.tuning.chooseGgufThenApply', 'Choose… the .gguf for this model, then Apply, then Load') : '';
  }

  // The memory plan caps llama-server's context where every layer stays on
  // the GPU; the Context window row says so while this model is served.
  function servedContextNote(view, serverStatus, formatContext) {
    return concurrency()?.servedContextNote?.(view, serverStatus, formatContext) || '';
  }

  function engineNote(view) {
    if (!view.eligible) {
      if (view.familyMtp === 'unverified') return jt('models.library.tuning.mtpFamilyUnverified', 'MTP not verified for this family yet (no separate file needed)');
      if (view.familyMtp === 'no') return jt('models.library.tuning.mtpFamilyUnsupported', 'MTP not supported for this family');
      return jt('models.library.tuning.modelUnverified', 'Not verified for this model');
    }
    if (view.servingEmbeddedHead) return jt('models.library.tuning.mtpEmbeddedHead', 'Uses the MTP head built into this model');
    if (view.ggufEntry && !view.ggufEntry.drafterGguf) {
      if (view.ggufEntry.source === 'ollama' || view.ggufEntry.ollamaBlob === true) {
        return jt('models.library.tuning.ollamaDrafterMissing', 'MTP drafter not found beside Ollama\'s copy · add its folder under GGUF folders');
      }
      // A GGUF with its own MTP head runs MTP without a drafter file, before launch too.
      if (Number(view.ggufEntry.embeddedMtpLayers) > 0) return jt('models.library.tuning.mtpEmbeddedHead', 'Uses the MTP head built into this model');
      return jt('models.library.tuning.drafterMissing', 'No drafter file yet. MTP falls back to plain decoding');
    }
    return jt('models.library.tuning.mtpVramUsage', 'MTP uses about {memory} more VRAM', { memory: formatGb(view.headroomMb) });
  }

  // The Drafter file and Vision rows start hidden and empty: the companions module
  // (renderer-model-tuning-companions.js) fills and shows each one it applies to.
  function companionRowHtml(row, key, label, tip) {
    return row({ key: key, wide: true, hidden: true, label: label, tip: tip });
  }

  function extraArgs() {
    return globalThis.rendererModelTuningExtraArgs || (typeof require === 'function' ? require('./renderer-model-tuning-extra-args') : null);
  }
  function concurrency() {
    return globalThis.rendererModelTuningConcurrency || (typeof require === 'function' ? require('./renderer-model-tuning-concurrency') : null);
  }

  // The saved list as one line; a value with a space or a quote is quoted (main splits it back the same way).
  function formatExtraArgs(list) {
    return (Array.isArray(list) ? list : []).map(function (token) {
      token = String(token);
      if (!/[\s"']/.test(token)) return token;
      if (token.indexOf('"') < 0) return '"' + token + '"';
      return token.indexOf("'") < 0 ? "'" + token + "'" : token.split('"').map(function (part) { return '"' + part + '"'; }).join("'\"'");
    }).join(' ');
  }

  // The engine choice shows or hides the llama-server rows and greys Extra arguments + concurrency rows.
  function syncEngineRows(host, view, draft, extra) {
    ['mtp', 'runtimePath'].forEach(function (key) {
      var row = host?.querySelector?.('[data-model-tuning-row="' + key + '"]');
      if (row) row.hidden = draft.engine !== 'llama-server';
    });
    extraArgs()?.paint(host, view, draft);
    concurrency()?.paint(host, view, draft, extra);
  }

  // Tune drawer > Engine section markup (per-model engine choice + MTP + GGUF
  // picker). Pure: every dependency arrives through ctx so the drawer stays
  // the only owner of state and event wiring.
  function buildEngineSectionHtml(ctx) {
    var view = ctx.view;
    var draft = ctx.draft;
    var escapeHtml = ctx.escapeHtml;
    if (!ctx.segmentedControl || !ctx.toggleSwitch || !ctx.actionButton || !view || !draft) {
      return '<p>' + escapeHtml(jt('models.library.tuning.controlsUnavailable', 'Engine controls are unavailable.')) + '</p>';
    }
    var path = view.effectiveModelPath;
    var llamaServer = draft.engine === 'llama-server';
    var ollamaCopy = (!draft.modelPath && view.ggufEntry && view.ggufEntry.source === 'ollama')
      || /^sha256-[0-9a-f]{64}$/i.test(modelPathName(path));
    var pathLabel = ollamaCopy ? 'Ollama\'s copy' : (modelPathName(path) || jt('models.library.tuning.notFoundForTag', 'Not found for this tag'));
    var chooseGgufText = jt('models.library.tuning.chooseGgufAria', 'Choose a GGUF file');
    var row = function (o) { return rows.rowHtml(Object.assign({ escapeHtml: escapeHtml }, o)); };
    var mtpLabel = jt('models.library.tuning.mtpLabel', 'Multi-token prediction');
    var body = row({
      key: 'engine', label: jt('models.library.tuning.runWith', 'Run with'),
      desc: view.ollamaAvailable || view.ollamaFromScan
        ? jt('models.library.tuning.engineHintShort', 'Ollama, or Jenny\'s own llama-server.')
        : jt('models.library.tuning.engineHintNoOllama', 'Ollama doesn\'t have this model, so it runs on Jenny\'s own llama-server.'),
      tip: jt('models.library.tuning.tip.engine', 'Which program runs this model. Ollama is the shared engine; llama-server is Jenny\'s own copy, which can run multi-token prediction.'),
      controlHtml: ctx.segmentedControl({
        id: 'modelTuningEngine',
        ariaLabel: jt('models.library.tuning.engineLabel', 'Inference engine'),
        value: draft.engine,
        options: [
          { value: 'ollama', label: 'Ollama', disabled: !view.ollamaAvailable },
          { value: 'llama-server', label: 'llama-server', disabled: !path && draft.engine !== 'llama-server' },
        ],
        disabled: ctx.pending,
        dataset: { 'model-tuning-field': 'engine' },
      }),
    })
      + row({
        key: 'mtp', label: mtpLabel, labelId: 'modelTuningLabelMtp', hidden: !llamaServer,
        desc: jt('models.library.tuning.desc.mtp', 'Faster replies, same answers.'),
        tip: jt('models.library.tuning.tip.mtp', 'The model drafts several tokens at once and checks them in one pass. Replies come out the same, usually much faster. Uses about {memory} more VRAM.', { memory: formatGb(view.headroomMb) }),
        note: engineNote(view),
        controlHtml: ctx.toggleSwitch({
          id: 'modelTuningMtp', label: mtpLabel, bare: true, labelledBy: 'modelTuningLabelMtp',
          checked: Boolean(draft.mtp && view.eligible),
          disabled: ctx.pending || !view.eligible,
        }),
      })
      + companionRowHtml(row, 'drafter', jt('models.library.tuning.companion.drafterLabel', 'Drafter file'),
        jt('models.library.tuning.companion.drafterTip', 'A small model file that drafts tokens for multi-token prediction. It sits beside the model file.'))
      + row({
        key: 'modelPath', wide: true, label: jt('models.library.tuning.modelFile', 'Model file'),
        desc: jt('models.library.tuning.desc.modelFile', 'The GGUF file llama-server loads.'),
        tip: jt('models.library.tuning.tip.modelFile', 'The model file llama-server loads. Choose another .gguf to run a different copy or quantization.'),
        controlHtml: '<code class="model-tuning-gguf-path" data-model-tuning-gguf title="' + escapeHtml(path) + '">'
          + escapeHtml(pathLabel) + '</code>'
          + ctx.actionButton({ id: 'choose-model-gguf', label: jt('models.library.tuning.choose', 'Choose…'), ariaLabel: chooseGgufText, title: chooseGgufText, variant: 'ghost', size: 'sm', disabled: ctx.pending }),
      })
      + companionRowHtml(row, 'vision', jt('models.library.tuning.companion.visionLabel', 'Vision'),
        jt('models.library.tuning.companion.visionTip', 'A projector file lets the model read images. It sits beside the model file and uses about 0.9 GB of VRAM.'))
      + buildRuntimeRowHtml(ctx)
      + (concurrency()?.buildRowsHtml(ctx) || '')
      // Row 205 S5b: filled and shown by renderer-model-tuning-extra-args.js once it loads.
      + row({
        key: 'extraArgs', wide: true, hidden: true, label: jt('models.library.tuning.extraArgs.label', 'Extra arguments'),
        desc: jt('models.library.tuning.extraArgs.desc', 'Launch options from the model\'s own guide. Most models need none.'),
        tip: jt('models.library.tuning.extraArgs.tip', 'Options passed to llama-server each time this model starts, after Jenny\'s own. Jenny shows changed options and asks before using them.'),
      });
    return rows.sectionHtml(escapeHtml, jt('models.library.tuning.engineTitle', 'Engine'), ctx.statusText, body,
      ' data-model-tuning-engine');
  }

  // Tune drawer > Engine > "llama-server build", under Model file with the same
  // row grammar; only when the bridge can pick a build. "Use bundled" is always
  // rendered (hidden while unused) so a pick can toggle it without a re-render.
  function buildRuntimeRowHtml(ctx) {
    var draft = ctx && ctx.draft;
    if (!ctx || ctx.runtimeRowAvailable !== true || !draft || typeof ctx.actionButton !== 'function') return '';
    var escapeHtml = ctx.escapeHtml;
    var path = String(draft.runtimePath || '');
    var chooseBuildText = jt('models.library.tuning.chooseBuildAria', 'Choose a llama-server build');
    var useBundled = ctx.actionButton({ id: 'use-bundled-llama-server', label: jt('models.library.tuning.useBundled', 'Use bundled'), variant: 'ghost', size: 'sm', disabled: ctx.pending });
    return rows.rowHtml({
      escapeHtml: escapeHtml, key: 'runtimePath', wide: true, hidden: draft.engine !== 'llama-server',
      label: jt('models.library.tuning.llamaServerBuild', 'llama-server build'),
      desc: jt('models.library.tuning.desc.build', 'Which llama-server program runs it.'),
      tip: jt('models.library.tuning.tip.build', 'Which llama-server program runs this model. Bundled ships with Jenny; choose another build to try a newer llama.cpp.'),
      note: runtimeNoteText(draft),
      controlHtml: '<code class="model-tuning-gguf-path' + (path ? '' : ' model-tuning-gguf-path--plain') + '" data-model-tuning-runtime title="' + escapeHtml(runtimeTitleText(draft)) + '">'
        + escapeHtml(runtimeValueText(draft)) + '</code>'
        + '<span class="model-tuning-row-actions">'
        + ctx.actionButton({ id: 'choose-llama-server-runtime', label: jt('models.library.tuning.choose', 'Choose…'), ariaLabel: chooseBuildText, title: chooseBuildText, variant: 'ghost', size: 'sm', disabled: ctx.pending })
        + (path ? useBundled : rows.hiddenHtml(useBundled))
        + '</span>',
    });
  }

  // Status line after the drawer applies a patch. Preflight warnings refine
  // the 'applied' copy; the null-prototype map keeps 'constructor' & co. inert.
  var APPLY_STATUS_COPY = Object.assign(Object.create(null), {
    rolled_back: jt('models.library.tuning.runtimeRejected', 'The runtime rejected the change. Previous settings were restored.'),
    degraded: jt('models.library.tuning.rollbackUnconfirmed', 'The runtime could not confirm rollback. Check Diagnostics before sending.'),
    hardware_fit_unverified: jt('models.library.tuning.hardwareFitUnverified', 'Applied. Ollama reports this native context limit, but Jenny could not independently verify RAM or VRAM fit.'),
    hardware_fit_estimated: jt('models.library.tuning.hardwareFitEstimated', 'Applied. Fit estimated from model size and your hardware; not yet measured on this machine.'),
  });
  // Refusal reasons with their own next step; any other reads "Not applied: <reason>."
  var APPLY_REASON_COPY = Object.assign(Object.create(null), {
    active_stream: jt('models.library.tuning.finishReplyThenApply', 'Finish the current reply first, then Apply again.'),
  });

  function applyStatusMessage(result) {
    var status = String((result && result.status) || '');
    if (status === 'applied') {
      var warning = String((result && result.preflight && result.preflight.warning) || '');
      return APPLY_STATUS_COPY[warning] || jt('models.library.tuning.appliedAcknowledged', 'Applied. The runtime acknowledged this model profile.');
    }
    // A refusal while an image render holds the GPU says what to wait for.
    if (status === 'rejected' && result && result.reason === 'gpu_lease_held') {
      return jt('models.library.tuning.imageHoldsGpu', 'An image is being drawn. Apply again when it finishes.');
    }
    return APPLY_STATUS_COPY[status]
      || APPLY_REASON_COPY[String((result && result.reason) || '')]
      || jt('models.library.tuning.notApplied', 'Not applied: {reason}.', { reason: String((result && result.reason) || 'validation failed').replaceAll('_', ' ') });
  }

  return {
    applyPickedGguf: applyPickedGguf,
    applyPickedRuntime: applyPickedRuntime,
    applyStatusMessage: applyStatusMessage,
    buildEngineSectionHtml: buildEngineSectionHtml,
    buildRuntimeRowHtml: buildRuntimeRowHtml,
    createBuildRemedies: createBuildRemedies,
    deriveEngineView: deriveEngineView,
    engineDirtyFields: engineDirtyFields,
    engineNote: engineNote,
    engineStatusText: engineStatusText,
    pickerDefaultDir: pickerDefaultDir,
    pickerFailureText: pickerFailureText,
    buildManagedPatch: buildManagedPatch,
    formatGb: formatGb,
    loadRuntimeAuto: loadRuntimeAuto,
    extraArgs: extraArgs,
    concurrency: concurrency,
    formatExtraArgs: formatExtraArgs,
    syncEngineRows: syncEngineRows,
    modelPathName: modelPathName,
    paintRuntimeValue: paintRuntimeValue,
    restartSucceededText: restartSucceededText,
    returnedEntryMatches: returnedEntryMatches,
    runtimePickerDefaultDir: runtimePickerDefaultDir,
    runtimePickerFailureText: runtimePickerFailureText,
    runtimeValueText: runtimeValueText,
    servedContextNote: servedContextNote,
    servedLaunch: servedLaunch,
    servesModel: servesModel,
    otherModelServed: otherModelServed,
    usingBuildText: usingBuildText,
  };
});
