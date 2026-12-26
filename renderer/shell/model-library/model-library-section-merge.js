/* Model Library section › merge inputs: the flag readers, the state the card
 * grid depends on (its signature), and the merged card list built from the
 * loaded sources. The section owns the loaded sources; this helper owns the
 * signature of the state its last merge read. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.modelLibrarySectionMerge = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // deps: { state, windowRef, sourcesModule, mergeModule, loadFailureReader,
  //   getSourceData(), getEngineBlocks(), getMerged() }
  function createModelLibrarySectionMerge(deps) {
    var d = deps || {};
    var state = d.state || {};
    var windowRef = d.windowRef;
    var sourcesModule = d.sourcesModule;
    var mergeModule = d.mergeModule;
    var loadFailureReader = d.loadFailureReader;
    var contextSignature = '';

    // Whether Jenny's own llama-server runs this model and is down: a failed load stopped it, or it crashed. The
    // app still names the model it last used, but nothing holds the GPU. Parked for an image render is not down.
    function isDown(model) {
      var managed = state.localEngines?.openaiCompatible?.managed;
      var server = accelerationFlagEnabled() ? d.getSourceData()?.llamaServer : null;
      return Boolean(server) && server.identityRetained !== true && (server.state === 'stopped' || server.state === 'crashed')
        && managed?.enabled === true && managed.perModel?.[mergeModule.managedModelKey(model)]?.engine === 'llama-server';
    }

    function activeModel() {
      var model = String(state && state.status && state.status.model || '').trim();
      return model && isDown(model) ? '' : model;
    }

    // The model a load names while it runs (the start of the app, a chat turn): no card action started it.
    function loadingModel() {
      var backend = state && state.backend || {};
      return backend.phase === 'model_loading' || backend.phase === 'model_acquiring'
        ? String(backend.model_lifecycle?.requested_model || '').trim() : '';
    }

    function preferredLocalModel() {
      return String(state && state.offline && state.offline.preferredLocalModel || '').trim();
    }

    function accelerationFlagEnabled() {
      return state.features?.featureFlags?.llama_server_acceleration === true;
    }

    // The Image engine section follows the image_generate tool's kill switch.
    function imageEngineFlagEnabled() {
      return state.features?.featureFlags?.tools_image_generate_enabled === true;
    }

    // The NInfer block (row 54) follows its own kill switch; an ineligible GPU renders nothing.
    function ninferFlagEnabled() { return state.features?.featureFlags?.ninfer === true; }
    function ninferLibraryInput() { return d.getEngineBlocks()?.ninfer()?.libraryInput() || null; }

    // The Strata block (row 200) follows its own kill switch; an ineligible state renders nothing.
    function strataFlagEnabled() { return state.features?.featureFlags?.strata === true; }
    function strataLibraryInput() { return d.getEngineBlocks()?.strata()?.libraryInput() || null; }

    function mergeSignature() {
      return [
        activeModel(),
        loadingModel(),
        preferredLocalModel(),
        JSON.stringify(loadFailureReader.readModelLoadFailure(state.backend)),
        JSON.stringify(state.localEngines?.openaiCompatible?.managed || null),
        Boolean(state.accelerationCatalog),
        JSON.stringify(ninferLibraryInput()),
        JSON.stringify(strataLibraryInput()),
      ].join('\n');
    }

    // True when the state the last merge read has not changed since.
    function signatureUnchanged() {
      return mergeSignature() === contextSignature;
    }

    // GGUFs added to the library are cards of their own (flag on only). One
    // keyed apart (its name would share another model's card) takes its
    // served alias along, and is the active or default model by its exact tag
    // only, which the canonical match would pin on the other card.
    function libraryView(sourceData, managed) {
      var active = activeModel();
      var preferred = preferredLocalModel();
      if (!accelerationFlagEnabled()) return { installed: sourceData.installed, active: active, preferred: preferred };
      var rows = sourcesModule.projectLibraryGgufs({
        managed: managed,
        localGgufs: sourceData.localGgufs || [],
        ollamaTags: sourceData.ollamaTags,
        installed: sourceData.installed,
        recommendations: sourceData.recommendations,
      });
      var own = rows.filter(function (row) { return row.ownCardKey; }).map(function (row) { return row.id; });
      rows.forEach(function (row) { if (row.ownCardKey && row.id === active) row.loaded = true; });
      return {
        installed: sourceData.installed.filter(function (row) {
          return row.engine_type === 'ollama' || own.indexOf(String(row.id || '').toLowerCase()) < 0;
        }).concat(rows),
        active: own.indexOf(active) < 0 ? active : '',
        preferred: own.indexOf(preferred) < 0 ? preferred : '',
      };
    }

    function buildMerged() {
      var sourceData = d.getSourceData();
      if (!sourceData) return null;
      contextSignature = mergeSignature();
      var managed = state.localEngines?.openaiCompatible?.managed || null;
      var library = libraryView(sourceData, managed);
      var result = mergeModule.mergeModelLibrary({
        installed: library.installed,
        ollamaTags: sourceData.ollamaTags,
        recommendations: sourceData.recommendations,
        fitEstimates: sourceData.fitEstimates,
        hardware: sourceData.hardware,
        memory: sourceData.memory,
        catalogMeta: sourceData.catalogMeta,
        activeModel: library.active,
        loadFailure: loadFailureReader.readModelLoadFailure(state.backend),
        preferredLocalModel: library.preferred,
        // Kill switch: with the flag off none of the per-model engine inputs are
        // projected (no engine or Serving pills), so the library renders exactly
        // as it did before W4.
        managed: accelerationFlagEnabled() ? managed : null,
        localGgufs: accelerationFlagEnabled() ? (sourceData.localGgufs || []) : [],
        llamaServer: accelerationFlagEnabled() ? (sourceData.llamaServer || null) : null,
        acceleration: {
          enabled: accelerationFlagEnabled() && Boolean(state.accelerationCatalog),
          headroomMb: Number(state.accelerationCatalog?.defaults?.vramHeadroomMb) || 2048,
          families: state.accelerationCatalog?.families || [],
        },
        ninfer: ninferLibraryInput(),
        strata: strataLibraryInput(),
      });
      // The pull-recommendation an empty chat offers is an Ollama tag; an NInfer row downloads through its block.
      var recommended = result.cards.find(function (card) { return card.recommended === true && card.fitState === 'fits' && card.installed !== true && card.selectedEngine !== 'ninfer' && card.selectedEngine !== 'strata'; });
      var previousTag = state.modelRecommendation?.tag;
      state.modelRecommendation = recommended ? { tag: recommended.tag, downloadSizeMb: recommended.downloadSizeMb } : null;
      if (previousTag !== state.modelRecommendation?.tag) windowRef.dispatchEvent(new windowRef.CustomEvent('jenny:model-state-changed'));
      return result;
    }

    // The llama-server row of Engines and providers: serving or idle, and how many GGUF files it runs.
    function llamaServerInfo() {
      var source = d.getSourceData() || {};
      var server = source.llamaServer;
      var merged = typeof d.getMerged === 'function' ? d.getMerged() : null;
      var cards = merged && Array.isArray(merged.cards) ? merged.cards : [];
      return {
        running: Boolean(server) && server.state === 'ready' && server.port > 0,
        port: server ? server.port : 0,
        unavailable: Boolean(source.unavailable && source.unavailable.llamaServer),
        fileCount: cards.filter(function (card) { return card.installed === true && card.selectedEngine === 'llama-server'; }).length,
      };
    }

    return {
      llamaServerInfo: llamaServerInfo,
      activeModel: activeModel,
      loadingModel: loadingModel,
      preferredLocalModel: preferredLocalModel,
      accelerationFlagEnabled: accelerationFlagEnabled,
      imageEngineFlagEnabled: imageEngineFlagEnabled,
      ninferFlagEnabled: ninferFlagEnabled,
      ninferLibraryInput: ninferLibraryInput,
      strataFlagEnabled: strataFlagEnabled,
      strataLibraryInput: strataLibraryInput,
      signatureUnchanged: signatureUnchanged,
      buildMerged: buildMerged,
    };
  }

  return { createModelLibrarySectionMerge: createModelLibrarySectionMerge };
});
