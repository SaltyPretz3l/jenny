/* renderer/shell/renderer-model-tuning-drawer-view.js
 * The model tuning drawer's markup (engine section, body, status line) and its dirty-field bookkeeping
 * (which rows changed, what Apply says). Split out of renderer-model-tuning-drawer.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-model-tuning-engine-utils'), require('./renderer-model-tuning-rows'));
    return;
  }
  root.rendererModelTuningDrawerView = factory(root.rendererModelTuningEngineUtils, root.rendererModelTuningRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (engineUtils, rows) {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  // The drawer's markup and its dirty-field bookkeeping. `s` reads (and, for advancedOpen, writes) the drawer's
  // state; the rest are the drawer's own helpers.
  function createTuningView(ctx) {
    var s = ctx.s;
    var inventory = ctx.inventory, windowRef = ctx.windowRef, apiTuning = ctx.apiTuning;
    var bundledNumberInput = ctx.bundledNumberInput, escapeHtml = ctx.escapeHtml;
    var PROFILE_KEYS = ctx.PROFILE_KEYS;
    var managedSection = ctx.managedSection, engineSectionEnabled = ctx.engineSectionEnabled, resolveEngineType = ctx.resolveEngineType;
    var resolveProfile = ctx.resolveProfile, supportsTuning = ctx.supportsTuning, supportsContextTuning = ctx.supportsContextTuning;
    var profileBounds = ctx.profileBounds, formatContextLength = ctx.formatContextLength, engineLabel = ctx.engineLabel;

    function buildEngineSection() {
      var segmented = inventory.segmentedControl || windowRef.inventorySegmentedControl;
      var toggleModule = inventory.toggleSwitch || windowRef.inventoryToggleSwitch;
      if (managedSection()) {
        var selectFieldModule = inventory.selectField || windowRef.inventorySelectField;
        return managedSection().html({
          selectField: selectFieldModule, pending: s.pending, segmentedControl: typeof segmented === 'function' ? segmented : segmented?.segmentedControl,
          toggleSwitch: typeof toggleModule === 'function' ? toggleModule : toggleModule?.toggleSwitch,
          actionButton: inventory.actionButton || windowRef.inventoryActionButton,
          rowHtml: rows.rowHtml, sectionHtml: rows.sectionHtml,
        });
      }
      if (!engineSectionEnabled() || !s.engineView) return '';
      return engineUtils.buildEngineSectionHtml({
        view: s.engineView,
        draft: s.engineDraft,
        pending: s.pending,
        serverStatus: s.serverStatus,
        perChatContext: Number(s.activeState?.contextLengthByModel?.[s.activeModelId]) || (s.engineView?.serving ? Number(s.serverStatus?.contextSize) : 0) || 0,
        formatContextLength: formatContextLength,
        statusText: engineUtils.engineStatusText(s.engineView, s.engineDraft, s.serverStatus),
        segmentedControl: typeof segmented === 'function' ? segmented : segmented?.segmentedControl,
        toggleSwitch: typeof toggleModule === 'function' ? toggleModule : toggleModule?.toggleSwitch,
        actionButton: inventory.actionButton || windowRef.inventoryActionButton,
        escapeHtml: escapeHtml,
        runtimeRowAvailable: typeof windowRef?.jennyShell?.llamaServer?.chooseRuntime === 'function',
      });
    }

    function contextBounds() {
      var b = s.activeState?.contextLengthBounds || {};
      return { min: Number(b.min) || rows.CONTEXT_BOUNDS.min, max: Number(b.max) || rows.CONTEXT_BOUNDS.max };
    }

    function savedAnything() {
      return Object.keys(resolveProfile()).length > 0 || s.activeState?.ratioByModel?.[s.activeModelId] != null
        || (supportsContextTuning() && s.activeState?.contextLengthByModel?.[s.activeModelId] != null) || s.activeState?.compactTokensByModel?.[s.activeModelId] != null;
    }

    function buildBodyHtml() {
      var selectField = inventory.selectField || windowRef.inventorySelectField;
      var numberInput = inventory.numberInput || windowRef.inventoryNumberInput || bundledNumberInput;
      var actionButton = inventory.actionButton || windowRef.inventoryActionButton;
      if (!selectField || !numberInput || !actionButton) return '<p>' + escapeHtml(jt('models.tuning.controlsUnavailable', 'Model tuning controls are unavailable.')) + '</p>';
      var engineType = resolveEngineType();
      var engineUnknown = !engineType;
      if (engineType && !supportsTuning()) {
        return '<p class="model-tuning-drawer-copy">' + escapeHtml(jt('models.tuning.advancedUnavailableFor', 'Advanced generation tuning is not available for'))
          + ' <strong>' + escapeHtml(s.activeModelId) + '</strong>' + escapeHtml(jt('models.tuning.engineOwnsControlsSuffix', '. This engine owns its generation controls.')) + '</p>';
      }
      var controlsDisabled = s.pending || engineUnknown;
      var profile = resolveProfile();
      // Decided once the profile has loaded (the loading render must not close it).
      if (s.advancedOpen == null && s.activeState) s.advancedOpen = rows.advancedHasValues(profile);
      var sections = rows.tuningSectionsHtml(apiTuning.extend(engineType, s.activeState, s.activeModelId, {
        escapeHtml: escapeHtml, actionButton: actionButton, selectField: selectField, numberInput: numberInput,
        disabled: controlsDisabled, profile: profile, profileBounds: profileBounds,
        ratioValue: s.activeState?.ratioByModel?.[s.activeModelId],
        ratioBounds: s.activeState?.ratioBounds || { min: 0.1, max: 0.99 },
        showContext: engineUnknown || supportsContextTuning(),
        contextSteps: Array.isArray(s.activeState?.contextLengthSteps) ? s.activeState.contextLengthSteps : [],
        contextValue: s.activeState?.contextLengthByModel?.[s.activeModelId] || '',
        contextBounds: contextBounds(), formatContextLength: formatContextLength,
        contextNote: engineUtils.servedContextNote(s.engineView, s.serverStatus, formatContextLength),
        advancedOpen: s.advancedOpen === true,
      }));
      var engineSection = buildEngineSection();
      return ''
        // No Engine section to name the engine: one line does.
        + (engineSection || engineUnknown ? '' : '<p class="model-tuning-drawer-subtitle">'
          + escapeHtml(engineType === 'api-provider' ? apiTuning.subtitle(s.activeModelId) : jt('models.tuning.runsOn', 'Runs on {engine}.', { engine: engineLabel(engineType) })) + '</p>')
        + (engineUnknown
          ? '<div class="model-tuning-drawer-warning" role="status"><span>' + escapeHtml(jt('models.tuning.engineUnverified', 'Jenny can\'t verify this model\'s engine yet, so tuning is paused.')) + '</span>'
            + actionButton({ id: 'recheck-model-tuning-engine', label: jt('models.tuning.recheck', 'Re-check'), variant: 'ghost', size: 'sm' })
            + '</div>'
          : '')
        // One block-level wrapper: the drawer body is a grid, and a sticky footer
        // placed directly in a grid cell has no travel. Also the container-query root.
        + '<div class="model-tuning-drawer-scroll">'
        // data-engine-type: the engine Jenny resolved for this model (drivers read it).
        + '<div class="model-tuning-drawer-grid" data-engine-type="' + escapeHtml(engineType) + '"' + (engineUnknown ? ' data-disabled="true"' : '') + '>'
        + engineSection + sections
        + '</div>'
        + '<div class="model-tuning-drawer-footer">'
        + '<p class="model-tuning-drawer-status" aria-live="polite">' + statusHtml() + '</p>'
        + '<div class="model-tuning-drawer-actions">'
        + actionButton({ id: 'save-model-tuning', label: s.pending ? jt('models.tuning.applying', 'Applying…') : jt('models.tuning.noChanges', 'No changes'), variant: 'primary', disabled: true })
        + rows.hiddenHtml(actionButton({ id: 'discard-model-tuning', label: jt('models.tuning.discard', 'Discard'), variant: 'secondary', disabled: s.pending }))
        + actionButton({ id: 'reset-model-tuning', label: jt('models.tuning.resetToDefaults', 'Reset to defaults'), variant: 'secondary', className: 'model-tuning-reset',
          title: jt('models.tuning.resetHint', 'Clears every sampling and memory value for this model. The engine choice stays. Apply to save.'),
          disabled: controlsDisabled || !savedAnything() })
        + '</div></div>'
        + '</div>';
    }

    function statusHtml() {
      var shown = s.buildRemedies && s.buildRemedies.view(s.activeModelId, s.statusMessage);
      return shown ? escapeHtml(shown.text) + shown.actionsHtml : escapeHtml(s.statusMessage);
    }

    function numericValuesMatch(left, right) {
      var leftEmpty = left == null || String(left).trim() === '';
      var rightEmpty = right == null || String(right).trim() === '';
      if (leftEmpty || rightEmpty) return leftEmpty && rightEmpty;
      var leftNumber = Number(left);
      var rightNumber = Number(right);
      if (!Number.isFinite(leftNumber) || !Number.isFinite(rightNumber)) return false;
      return leftNumber === rightNumber;
    }

    function dirtyFields(host) {
      var dirty = [];
      var profile = resolveProfile();
      PROFILE_KEYS.forEach(function (key) {
        var input = host?.querySelector?.('[data-model-tuning-field="' + key + '"]');
        if (input && !numericValuesMatch(input.value, profile[key])) dirty.push(key);
      });
      // Summarize at is a percentage field over a stored ratio (an api-provider model's is a token point).
      var ratio = host?.querySelector?.('#modelTuningRatio');
      if (ratio && !numericValuesMatch(ratio.value, rows.ratioPercent(s.activeState?.ratioByModel?.[s.activeModelId]))) dirty.push('ratio');
      var contextValue = rows.readContextValue(host);
      if (contextValue != null && !numericValuesMatch(contextValue, s.activeState?.contextLengthByModel?.[s.activeModelId])) dirty.push('contextLength');
      if (apiTuning.dirty(host, s.activeState, s.activeModelId)) dirty.push('compactTokens');
      if (engineSectionEnabled() && s.engineDraft) {
        dirty.push.apply(dirty, engineUtils.engineDirtyFields(s.engineView, s.engineDraft));
      }
      dirty.push.apply(dirty, managedSection()?.dirtyRows() || []);
      return dirty;
    }

    function updateDirtyState(host) {
      var dirty = dirtyFields(host);
      var dirtySet = new Set(dirty);
      var busy = s.pending || Boolean(managedSection()?.busy());
      var contextInvalid = rows.contextValueInvalid(host, contextBounds()) || apiTuning.sync(host, s.activeState, s.activeModelId);
      var profileInvalid = rows.syncProfileFieldStates(host, PROFILE_KEYS, profileBounds);
      var saveButton = host?.querySelector?.('[data-action="save-model-tuning"]');
      if (saveButton) {
        saveButton.textContent = busy
          ? jt('models.tuning.applying', 'Applying…')
          : dirty.length
            ? jtn('models.tuning.applyChanges', dirty.length, { count: dirty.length }, 'Apply {count} change', 'Apply {count} changes')
            : jt('models.tuning.noChanges', 'No changes');
        saveButton.disabled = busy || !supportsTuning() || dirty.length === 0 || contextInvalid || profileInvalid || Boolean(engineUtils.extraArgs()?.invalid(s.engineDraft));
      }
      var discard = host?.querySelector?.('[data-action="discard-model-tuning"]');
      if (discard) Object.assign(discard, { hidden: dirty.length === 0, disabled: busy });
      host?.querySelectorAll?.('[data-model-tuning-row]').forEach(function (row) {
        var changed = row.querySelector('[data-model-tuning-changed]');
        if (changed) changed.hidden = !dirtySet.has(row.dataset.modelTuningRow);
        var revert = row.querySelector('[data-model-tuning-revert]');
        var input = revert && row.querySelector('[data-model-tuning-field]');
        // Revert follows its field: hidden when empty, disabled while the grid is locked.
        if (revert) Object.assign(revert, { hidden: !input || String(input.value || '').trim() === '', disabled: busy || !resolveEngineType() });
      });
      var contextNote = host?.querySelector?.('[data-model-tuning-row="contextLength"] [data-model-tuning-note]');
      if (contextNote) {
        contextNote.textContent = contextInvalid
          ? rows.contextInvalidText(contextBounds())
          : engineUtils.servedContextNote(s.engineView, s.serverStatus, formatContextLength);
        contextNote.dataset.invalid = contextInvalid ? 'true' : 'false';
      }
      if (engineSectionEnabled() && s.engineDraft) {
        engineUtils.concurrency()?.paint(host, s.engineView, s.engineDraft, {
          pending: s.pending, serverStatus: s.serverStatus, activeState: s.activeState,
          activeModelId: s.activeModelId, formatContextLength: formatContextLength,
        });
      }
    }

    return { buildBodyHtml: buildBodyHtml, statusHtml: statusHtml, dirtyFields: dirtyFields, updateDirtyState: updateDirtyState, contextBounds: contextBounds };
  }

  return { createTuningView: createTuningView };
});
