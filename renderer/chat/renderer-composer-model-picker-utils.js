(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererComposerModelPickerUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // Row 201 C1 / OD-1: a team model (team/<teamId>/<modelId>) is a third source class beside local and cloud.
  // The renderer's one predicate: a well-formed team id, or a catalog entry that carries team_id.
  var TEAM_MODEL_ID = /^team\/(team_[A-Za-z0-9_-]{1,64})\/(.+)$/;
  function parseTeamModel(value) {
    var match = TEAM_MODEL_ID.exec(String(value || '').trim());
    return match ? { teamId: match[1], modelId: match[2] } : null;
  }
  function isTeamModel(value) {
    if (value && typeof value === 'object') {
      return (typeof value.team_id === 'string' && value.team_id.trim() !== '') || parseTeamModel(value.id) !== null;
    }
    return parseTeamModel(value) !== null;
  }

  // api-provider/<instance>/<modelId> shows the provider's own model id; a team model shows the team's own model id.
  function displayModelId(value) {
    var id = String(value || '').trim();
    var team = parseTeamModel(id);
    if (team) return team.modelId;
    var match = /^api-provider\/[a-z][a-z0-9-]{1,31}\/(.+)$/.exec(id);
    return match ? match[1] : id;
  }

  function splitModelId(value) {
    if (typeof value !== 'string' || !value.trim()) {
      return { id: '', family: '', tag: '', tagHead: '', org: '', engineHint: '' };
    }

    var id = value.trim();
    var remainder = displayModelId(id);
    var org = '';
    var engineHint = '';
    if (parseTeamModel(id)) {
      engineHint = 'team';
    } else if (/^codex-cli\//i.test(remainder)) {
      engineHint = 'codex-cli';
      remainder = remainder.replace(/^codex-cli\//i, '');
    } else if (/^(?:hf\.co|huggingface\.co)\//i.test(remainder)) {
      engineHint = 'huggingface';
      remainder = remainder.replace(/^(?:hf\.co|huggingface\.co)\//i, '');
      var slashIndex = remainder.indexOf('/');
      org = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
      remainder = slashIndex === -1 ? '' : remainder.slice(slashIndex + 1);
    }

    var colonIndex = remainder.indexOf(':');
    var family = colonIndex === -1 ? remainder : remainder.slice(0, colonIndex);
    var tag = colonIndex === -1 ? '' : remainder.slice(colonIndex + 1);
    var tagHead = tag
      .split('-')
      .slice(0, 2)
      .join('-')
      .slice(0, 12)
      .replace(/-+$/, '');
    return { id: id, family: family, tag: tag, tagHead: tagHead, org: org, engineHint: engineHint };
  }

  function resolveModelGroup(input) {
    var source = input || {};
    var id = typeof source.id === 'string' ? source.id.trim() : '';
    var engineType = String(source.engineType || '').trim().toLowerCase();
    if (/^codex-cli\//i.test(id) || engineType === 'codex-cli') {
      return { key: 'codex-cli', label: jt('composer.modelPicker.codexCliGroup', 'Codex CLI'), order: 50 };
    }
    if (engineType === 'chatgpt') {
      return { key: 'chatgpt', label: 'ChatGPT', order: 40 };
    }
    // Row 123: each team is its own group, named by the team.
    var teamId = String(source.teamId || '').trim();
    if (teamId && engineType === 'openai-compatible') {
      return { key: 'team:' + teamId, label: String(source.teamName || '').trim() || jt('settings.team.joined.unnamed', 'Unnamed team'), order: 65 };
    }
    // Row 78: each API-key provider is its own group, named by the user's label.
    if (engineType === 'api-provider') {
      var instanceId = String(source.apiProviderInstanceId || '').trim();
      var providerLabel = String(source.provider || '').trim();
      return { key: 'api-provider:' + instanceId, label: providerLabel || instanceId, order: 60 };
    }
    if (/^(?:hf\.co|huggingface\.co)\//i.test(id)) {
      return { key: 'huggingface', label: jt('composer.modelPicker.huggingFaceGroup', 'Hugging Face'), order: 30 };
    }
    if (engineType === 'ollama') {
      return { key: 'ollama', label: 'Ollama', order: 10 };
    }
    if (engineType === 'vllm') {
      return { key: 'vllm', label: 'vLLM', order: 20 };
    }
    // A managed server's model is not a user-run endpoint: name the runtime.
    if (engineType === 'openai-compatible' && source.managed === 'ninfer') {
      return { key: 'ninfer', label: 'NInfer', order: 22 };
    }
    if (engineType === 'openai-compatible' && source.managed === 'llama-server') {
      return { key: 'llama-server', label: 'llama-server', order: 23 };
    }
    if (engineType === 'openai-compatible') {
      return { key: 'openai-compatible', label: jt('composer.modelPicker.openAiCompatibleGroup', 'OpenAI-compatible'), order: 25 };
    }
    // Name heuristic only when the catalog did not say which engine serves
    // the model: gpt-oss:20b on Ollama must stay in the Ollama group.
    if (/^gpt-/i.test(id)) {
      return { key: 'chatgpt', label: 'ChatGPT', order: 40 };
    }
    return { key: 'other', label: jt('composer.modelPicker.otherGroup', 'Other'), order: 90 };
  }

  function defaultCanonicalize(value) {
    return String(value || '').trim().toLowerCase();
  }

  function normalizeCatalogEntry(raw, options) {
    var config = options || {};
    var source = typeof raw === 'string'
      ? { id: raw }
      : (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
    var id = typeof source.id === 'string' ? source.id.trim() : '';
    if (!id) {
      return null;
    }

    var engineType = String(source.engine_type || source.engineType || '').trim().toLowerCase();
    var capabilities = source.capabilities && typeof source.capabilities === 'object'
      ? source.capabilities
      : {};
    var loadedModel = String(config.loadedModel || '').trim();
    var canonicalize = config.canonicalize || defaultCanonicalize;
    // A provider row shows the provider's own model id, not the namespaced one.
    var split = engineType === 'api-provider'
      ? { family: String(source.apiProviderModelId || source.label || id), tag: '', tagHead: '', org: '', engineHint: '' }
      : splitModelId(id);
    return {
      id: id,
      engineType: engineType,
      available: source.available !== false,
      reason: String(source.reason || '').trim(),
      sizeBytes: Number.isFinite(source.size) && source.size > 0 ? source.size : 0,
      parameterSize: String(source.parameter_size || ''),
      quantizationLevel: String(source.quantization_level || ''),
      vision: capabilities.vision === true,
      thinking: capabilities.thinking === true || capabilities.reasoning_effort === true,
      insert: capabilities.insert === true,
      defaultReasoningEffort: String(capabilities.default_reasoning_effort || '').trim().toLowerCase(),
      loaded: Boolean(loadedModel) && canonicalize(id) === canonicalize(loadedModel),
      family: split.family,
      tag: split.tag,
      tagHead: split.tagHead,
      org: split.org,
      engineHint: split.engineHint,
      group: resolveModelGroup({
        id: id,
        engineType: engineType,
        managed: source.managed,
        apiProviderInstanceId: source.apiProviderInstanceId,
        provider: source.provider,
        teamId: source.team_id,
        teamName: source.team_name,
      }),
      hint: apiProviderHint(engineType, source),
    };
  }

  // The notice (D7): who can read what a team model is sent. The picker draws it once per team (groupSectionHtml), not per row.
  function teamNotice() {
    return jt('team.engine.notice', 'The team’s host and the person whose hardware responds can read your prompts and replies.');
  }

  // A group's heading, plus (layout D4) a team group's one notice, wrapped as a labelled group the note describes.
  // `divided` (row 255): the caller's visible group index says this is not the first group shown, so the heading
  // carries the one hairline between groups, in either structure; it is never inferred from the row above.
  function groupSectionHtml(group, optionsHtml, opts) {
    var esc = opts.escapeHtml;
    var heading = opts.showHeading
      ? '<div class="composer-model-picker-group' + (opts.divided ? ' composer-model-picker-group--divided' : '') + '" role="presentation" id="' + opts.id + '-h">' + esc(group.label) + '</div>'
      : '';
    if (!/^team:/.test(group.key) || !group.entries.length) return heading + optionsHtml;
    return '<div role="group" aria-label="' + esc(group.label) + '" aria-describedby="' + opts.id + '-n">' + heading
      + '<div class="composer-model-picker-group-note" role="note" id="' + opts.id + '-n">'
      + esc(teamNotice())
      + '</div>' + optionsHtml + '</div>';
  }

  // One line under an API-key provider row that cannot run as listed.
  function apiProviderHint(engineType, source) {
    if (engineType !== 'api-provider') return '';
    if (source.hasKey === false) {
      return jt('composer.modelPicker.apiProviderNoKey', 'Add a key in Settings › Models');
    }
    return source.limitsUnknown === true
      ? jt('composer.modelPicker.apiProviderLimitsUnknown', 'Limits unknown: set them in Settings')
      : '';
  }

  function groupCatalogEntries(models, options) {
    var buckets = new Map();
    var catalog = Array.isArray(models) ? models : [];
    catalog.forEach(function (raw) {
      var entry = normalizeCatalogEntry(raw, options);
      if (!entry) {
        return;
      }
      var bucket = buckets.get(entry.group.key);
      if (!bucket) {
        bucket = {
          key: entry.group.key,
          label: entry.group.label,
          order: entry.group.order,
          entries: [],
          firstSeen: buckets.size,
        };
        buckets.set(entry.group.key, bucket);
      }
      bucket.entries.push(entry);
    });

    return Array.from(buckets.values())
      .sort(function (left, right) {
        return left.order - right.order || left.firstSeen - right.firstSeen;
      })
      .map(function (bucket) {
        return {
          key: bucket.key,
          label: bucket.label,
          order: bucket.order,
          entries: bucket.entries,
        };
      });
  }

  function filterGroups(groups, query) {
    var normalizedQuery = String(query || '').trim().toLowerCase();
    if (!normalizedQuery) {
      return groups;
    }
    return groups
      .map(function (group) {
        return {
          key: group.key,
          label: group.label,
          order: group.order,
          entries: group.entries.filter(function (entry) {
            return entry.id.toLowerCase().includes(normalizedQuery);
          }),
        };
      })
      .filter(function (group) {
        return group.entries.length > 0;
      });
  }

  // The effort select names "none" Minimal for a model that cannot turn thinking off.
  function effortSegmentLabel(value, fullLabel) {
    var input = String(value || '').trim();
    if (input === 'none' && fullLabel === 'Minimal') input = 'minimal';
    var labels = {
      default: 'Default',
      none: 'Off',
      minimal: 'Min',
      low: 'Low',
      medium: 'Med',
      high: 'High',
      xhigh: 'X-high',
      max: 'Max',
    };
    return labels[input.toLowerCase()] || input || 'Default';
  }

  function selectedEffortLabel(source) {
    var selected = (source.effortOptions || []).find(function (option) { return option.value === source.effort; });
    return effortSegmentLabel(source.effort, selected && selected.label);
  }

  function getEffortSuffix(source) {
    var normalizedEffort = String(source.effort || '').trim().toLowerCase();
    if (source.effortSupported !== true || !normalizedEffort || normalizedEffort === 'default') {
      return '';
    }
    return ' · ' + selectedEffortLabel(source);
  }

  // The model a Default chat runs on: the model loaded on this PC (a cloud, mock or team model is not; owner
  // 2026-12-04), else the Settings default (row 194). Mirrors backend-chat-model-resolution.js.
  function resolveDefaultChatModel(state) {
    var source = state || {};
    var status = source.status || {};
    var modelList = source.modelList || {};
    var loaded = String(status.model || modelList.active_model || '').trim();
    var loadedEngine = String(status.engine || status.engine_type || modelList.engine_type || '').trim().toLowerCase();
    if (loaded && loadedEngine !== 'mock' && !/^mock/i.test(loaded) && !isTeamModel(loaded) && !resolveCloudProvider(loaded, loadedEngine, modelList.data)) {
      return { model: loaded, engineType: loadedEngine };
    }
    var preferred = String((source.offline && source.offline.preferredLocalModel) || '').trim();
    if (isTeamModel(preferred)) preferred = ''; // row 201: a saved team id is no default on this PC; it reads as unset
    var unloaded = !loaded || loadedEngine === 'mock' || /^mock/i.test(loaded);
    // No default under a cloud engine (owner 2026-11-26) or before a local model loads:
    // use the backend fallback or the configured managed boot target so the composer
    // pill and effort selector know which model will load on the first message.
    var fallback = String(modelList.default_local_fallback || '').trim();
    if (!preferred && fallback && (CLOUD_ENGINES[loadedEngine] === 1 || unloaded)) preferred = fallback;
    var models = Array.isArray(modelList.data) ? modelList.data : [];
    if (!preferred && unloaded && source.localEngines && typeof source.localEngines === 'object') {
      var engines = source.localEngines;
      if (engines.strata && engines.strata.lastUsed === true) {
        var strataRow = models.find(function (m) { return m && m.managed === 'strata'; });
        if (strataRow && strataRow.id) preferred = String(strataRow.id).trim();
      } else if (engines.ninfer && String(engines.ninfer.lastUsedArtifactId || '').trim()) {
        var ninferRow = models.find(function (m) { return m && m.managed === 'ninfer'; });
        if (ninferRow && ninferRow.id) preferred = String(ninferRow.id).trim();
      } else if (engines.openaiCompatible && engines.openaiCompatible.managed && engines.openaiCompatible.managed.enabled === true) {
        var managed = engines.openaiCompatible.managed;
        var lastKey = String(managed.lastUsedTag || '').trim();
        var lastEntry = lastKey && managed.perModel ? managed.perModel[lastKey] : null;
        if (lastEntry && lastEntry.engine === 'llama-server') preferred = String(lastEntry.tag || lastKey).trim();
      }
    }
    if (!preferred) return { model: loaded, engineType: loadedEngine };
    // The catalog lists one engine family at a time, so an unlisted default (NInfer while Ollama
    // runs) is still the default; its engine is known only when listed.
    var lowerPreferred = preferred.toLowerCase();
    var entry = models.find(function (model) { return String((model && (model.id || model.name)) || '') === preferred; })
      || models.find(function (model) { return String((model && (model.id || model.name)) || '').toLowerCase() === lowerPreferred; });
    return { model: preferred, engineType: String((entry && (entry.engine_type || entry.engineType)) || '').trim().toLowerCase() };
  }

  function formatComposerModelPillLabel(input) {
    var source = input || {};
    var preferredModel = String(source.preferredModel || '').trim();
    var backendModel = String(source.backendModel || '').trim();
    var effortSuffix = getEffortSuffix(source);
    if (preferredModel) {
      var preferred = splitModelId(preferredModel);
      return preferred.family + (preferred.tagHead ? ' · ' + preferred.tagHead : '') + effortSuffix;
    }
    if (backendModel) {
      var family = splitModelId(backendModel).family;
      return (source.loadedNotDefault === true ? jt('composer.modelPicker.pillLoaded', 'Loaded · {model}', { model: family }) : 'Default · ' + family) + effortSuffix;
    }
    return 'Default' + effortSuffix;
  }

  function buildPillTitle(input) {
    var source = input || {};
    var preferredModel = String(source.preferredModel || '').trim();
    var backendModel = String(source.backendModel || '').trim();
    // Row 194: a Default chat runs on this PC; say so, and say when the model still has to load.
    var local = backendModel && source.defaultLocal === true;
    var waits = local && String(source.loadedModel || '').trim() !== backendModel;
    var title = preferredModel
      ? 'Model: ' + displayModelId(preferredModel)
      : local ? (waits
        ? jt('composer.modelPicker.pillDefaultLocalWaits', 'Default: {model}, on this PC. Jenny loads it with your next message', { model: displayModelId(backendModel) })
        : source.loadedNotDefault === true
          ? jt('composer.modelPicker.pillLoadedLocal', 'Loaded: {model}, on this PC. It is not your default model', { model: displayModelId(backendModel) })
          : jt('composer.modelPicker.pillDefaultLocal', 'Default: {model}, on this PC', { model: displayModelId(backendModel) }))
        : (backendModel ? 'Model: default (' + displayModelId(backendModel) + ')' : 'Model: default');
    if (source.effortSupported === true) {
      title += '. Thinking: ' + selectedEffortLabel(source);
    }
    return title;
  }

  // Row 144: port of services/model-size-class.js (a test compares the two).
  var CLOUD_ENGINES = { chatgpt: 1, 'codex-cli': 1, 'api-provider': 1 };
  function positive(value) { return value > 0 && Number.isFinite(value) ? value : null; }
  function sizeFromText(text) {
    var best = null;
    String(text || '').replace(/(?:(\d+)x)?(\d+(?:\.\d+)?)b(?![a-z0-9])/gi, function (all, experts, size) {
      var value = positive(parseFloat(size) * (experts ? Number(experts) : 1));
      if (value !== null && (best === null || value > best)) best = value;
      return all;
    });
    return best;
  }
  function sizeFromLabel(label) {
    var text = typeof label === 'string' ? label.trim() : '';
    var match = /^(\d+(?:\.\d+)?)\s*([BM])/i.exec(text);
    if (/^\d+x/i.test(text)) return sizeFromText(text);
    return match ? positive(parseFloat(match[1]) / (/m/i.test(match[2]) ? 1000 : 1)) : null;
  }
  function classifyCheckModel(input) {
    var source = input || {};
    if (CLOUD_ENGINES[String(source.engineType || '').trim().toLowerCase()] === 1) return { fit: true, params_b: null, source: 'cloud' };
    var engine = sizeFromLabel(source.parameterSize);
    var size = engine !== null ? engine : sizeFromText(source.model);
    if (size === null) return { fit: false, params_b: null, source: 'unknown' };
    return { fit: size >= 7, params_b: Math.round(size * 10) / 10, source: engine !== null ? 'engine' : 'name' };
  }

  /* Row 192 C14: a model that runs on a cloud engine is marked on the model
     button. The provider is the picker's group label for that engine (a team
     model is a local endpoint, not a cloud engine). '' for a local model. */
  var CLOUD_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.6 12.5a3 3 0 0 1-.4-5.97 4 4 0 0 1 7.7 1.02A2.5 2.5 0 0 1 11.5 12.5z"/></svg>';
  function resolveCloudProvider(modelId, engineType, catalog) {
    var id = String(modelId || '').trim();
    var raw = id ? (Array.isArray(catalog) ? catalog : []).find(function (entry) { return entry && String(entry.id || '') === id; }) : null;
    var source = raw && typeof raw === 'object' ? raw : { id: id };
    var apiMatch = /^api-provider\/([a-z][a-z0-9-]{1,31})\//.exec(id);
    var engine = String(source.engine_type || source.engineType || engineType || '').trim().toLowerCase()
      || (/^codex-cli\//i.test(id) ? 'codex-cli' : apiMatch ? 'api-provider' : /^gpt-(?!oss)/i.test(id) ? 'chatgpt' : ''); // gpt-oss is a local model
    if (!id || CLOUD_ENGINES[engine] !== 1) return '';
    return resolveModelGroup({
      id: id, engineType: engine, provider: source.provider,
      apiProviderInstanceId: source.apiProviderInstanceId || (apiMatch ? apiMatch[1] : ''),
    }).label;
  }

  // True when a Default chat runs on the loaded model and the chosen default is another one.
  function runsLoadedNotDefault(state) {
    var model = resolveDefaultChatModel(state).model;
    var chosen = String((state && state.offline && state.offline.preferredLocalModel) || '').trim();
    var loaded = String((state && ((state.status && state.status.model) || (state.modelList && state.modelList.active_model))) || '').trim();
    var tag = function (id) { return id.toLowerCase().replace(/:latest$/, ''); };
    return Boolean(chosen) && !isTeamModel(chosen) && model === loaded && tag(chosen) !== tag(loaded);
  }

  // { label, title, ariaTitle } for the pill of a chat whose resolved model is a cloud one; null otherwise.
  function describeCloudPill(inputs, state) {
    var source = inputs || {};
    var preferred = String(source.preferredModel || '').trim();
    var resolved = preferred ? { model: preferred, engineType: '' } : resolveDefaultChatModel(state);
    var provider = resolveCloudProvider(resolved.model, resolved.engineType, state && state.modelList && state.modelList.data);
    if (!provider) return null;
    var title = jt('composer.modelPicker.cloudPillTitle', 'Cloud model. Your messages leave this computer and go to {provider}.', { provider: provider });
    return {
      label: jt('composer.modelPicker.cloudPillLabel', '{provider} · {model}', { provider: provider, model: formatComposerModelPillLabel(source) }),
      title: title,
      ariaTitle: buildPillTitle(source) + '. ' + title,
    };
  }

  // The cloud class and the leading cloud icon on a model pill; both leave with a local model.
  function syncCloudMark(pill, cloud) {
    if (!pill) return;
    if (pill.classList.contains('composer-model-pill--cloud') !== Boolean(cloud)) pill.classList.toggle('composer-model-pill--cloud', Boolean(cloud));
    var icon = pill.querySelector('.composer-model-pill-cloud-icon');
    if (cloud && !icon) pill.insertAdjacentHTML('afterbegin', '<span class="inv-chip-icon composer-model-pill-cloud-icon" aria-hidden="true">' + CLOUD_ICON + '</span>');
    else if (!cloud && icon) icon.remove();
  }

  // Jenny's pinned model, for the Jenny chat's session only.
  function resolvePinnedModel(snapshot, sessionId) {
    var snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
    if (snap.status !== 'ready' || !sessionId || snap.session_id !== sessionId) return '';
    return typeof snap.model === 'string' ? snap.model.trim() : '';
  }

  // A model menu opens upward from its pill, so its room runs from just under the top rail to its own bottom edge (the
  // stylesheet's fallback guesses the composer below it at 190 px). The room is set as --composer-model-popover-room on
  // `holder` (the menu, or an ancestor that outlives a redraw of it) and removed when a hidden menu measures nothing.
  // Answers the room in px, or 0.
  var MENU_ROOM_PROPERTY = '--composer-model-popover-room';
  var MENU_ROOM_MARGIN = 8;
  var MENU_ROOM_FLOOR = 120;
  function fitMenuRoom(menuEl, holder) {
    var target = holder || menuEl;
    if (!target || !target.style) return 0;
    var rect = menuEl && typeof menuEl.getBoundingClientRect === 'function' ? menuEl.getBoundingClientRect() : null;
    if (!rect || !(rect.bottom > 0)) { target.style.removeProperty(MENU_ROOM_PROPERTY); return 0; }
    var rail = menuEl.ownerDocument ? menuEl.ownerDocument.querySelector('.titlebar') : null;
    var top = rail ? Math.max(0, rail.getBoundingClientRect().bottom) : 0;
    var room = Math.max(MENU_ROOM_FLOOR, Math.floor(rect.bottom - top - MENU_ROOM_MARGIN));
    target.style.setProperty(MENU_ROOM_PROPERTY, room + 'px');
    return room;
  }

  // The room kept while a menu is open: the function it answers, called with true, measures now and on every resize of
  // `view`; with false it stops and removes the room. `menuOf()` answers the open menu, or null.
  function menuRoomWatcher(view, menuOf, holder) {
    var fit = function () { var menu = menuOf(); if (menu) fitMenuRoom(menu, holder); };
    return function (on) {
      if (view && typeof view.removeEventListener === 'function') {
        view.removeEventListener('resize', fit);
        if (on) view.addEventListener('resize', fit);
      }
      var kept = holder || menuOf();
      if (on) fit(); else if (kept && kept.style) kept.style.removeProperty(MENU_ROOM_PROPERTY);
    };
  }

  return {
    fitMenuRoom: fitMenuRoom,
    menuRoomWatcher: menuRoomWatcher,
    sizeFromText: sizeFromText,
    sizeFromLabel: sizeFromLabel,
    classifyCheckModel: classifyCheckModel,
    resolvePinnedModel: resolvePinnedModel,
    displayModelId: displayModelId,
    isTeamModel: isTeamModel,
    parseTeamModel: parseTeamModel,
    splitModelId: splitModelId,
    resolveModelGroup: resolveModelGroup,
    normalizeCatalogEntry: normalizeCatalogEntry,
    groupCatalogEntries: groupCatalogEntries,
    groupSectionHtml: groupSectionHtml,
    filterGroups: filterGroups,
    effortSegmentLabel: effortSegmentLabel,
    formatComposerModelPillLabel: formatComposerModelPillLabel,
    buildPillTitle: buildPillTitle,
    resolveDefaultChatModel: resolveDefaultChatModel,
    resolveCloudProvider: resolveCloudProvider,
    describeCloudPill: describeCloudPill,
    runsLoadedNotDefault: runsLoadedNotDefault,
    syncCloudMark: syncCloudMark,
  };
});
