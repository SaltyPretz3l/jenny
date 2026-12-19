/* renderer/shell/renderer-settings-appearance-picker.js
 *
 * Lazy Settings > Appearance controller for the grouped mini-theme palette picker (row 260 D3 A).
 * Keeps #appearancePaletteSelect mounted as the single persistence/Revert/Changed-settings owner,
 * drives live non-persisting hover and keyboard-focus preview, and commits only on explicit
 * click, Enter, or Space.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsAppearancePicker = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (k, d, p) {
      return p
        ? String(d).replace(/\{(\w+)\}/g, function (m, n) {
          return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m;
        })
        : d;
    };

  const HOST_STATE = new WeakMap();
  const FALLBACK_ROW_STRIDE = 3;

  function palettePickerPrimitive() {
    return (typeof globalThis !== 'undefined' && globalThis.inventoryPalettePicker)
      || (typeof require === 'function' ? require('../inventory/palette-picker') : null);
  }

  function defaultHintText() {
    return jt(
      'settings.appearance.palettePicker.hint',
      'Hover or focus a palette to preview live. Click or press Enter to apply.'
    );
  }

  function previewStatusText(presetLabel) {
    return jt(
      'settings.appearance.palettePicker.previewing',
      'Previewing {name} — click or press Enter to apply, or press Escape to cancel.',
      { name: presetLabel }
    );
  }

  function labelForPalette(state, paletteId) {
    const found = (state.presets || []).find((preset) => preset.id === paletteId);
    return found ? String(found.label || found.id) : String(paletteId || '');
  }

  function syncHostVisuals(state) {
    const primitive = palettePickerPrimitive();
    if (!primitive || !state || !state.host) return;
    const statusText = state.previewId && state.previewId !== state.committedValue
      ? previewStatusText(labelForPalette(state, state.previewId))
      : state.baseHint;
    primitive.syncPalettePicker(state.host, state.committedValue, state.previewId, { statusText });
  }

  function applyPreview(state, paletteId) {
    const next = String(paletteId || '').trim();
    if (!next || next === state.committedValue) {
      cancelPreview(state);
      return;
    }
    if (state.previewId === next) return;
    state.previewId = next;
    state.previewPalette?.(next);
    syncHostVisuals(state);
  }

  function cancelPreview(state) {
    state.previewId = null;
    state.clearPreview?.();
    syncHostVisuals(state);
  }

  function commitPalette(state, paletteId) {
    const next = String(paletteId || '').trim();
    if (!next || !state.select) return;
    const wasPreview = state.previewId !== null;
    state.previewId = null;
    if (state.select.value === next && state.followSystemTheme !== true) {
      if (wasPreview) state.clearPreview?.();
      state.committedValue = next;
      syncHostVisuals(state);
      return;
    }
    state.committedValue = next;
    state.select.value = next;
    if (state.select.dataset) state.select.dataset.explicitPalettePick = 'true';
    const win = state.select.ownerDocument?.defaultView || globalThis;
    const EventCtor = win.Event || Event;
    state.select.dispatchEvent(new EventCtor('change', { bubbles: true }));
    syncHostVisuals(state);
  }

  function findVerticalTarget(cards, currentIndex, direction) {
    const current = cards[currentIndex];
    if (!current || typeof current.getBoundingClientRect !== 'function') {
      return (currentIndex + direction * FALLBACK_ROW_STRIDE + cards.length) % cards.length;
    }
    const rects = cards.map((card) => card.getBoundingClientRect());
    const hasLayout = rects.some((rect) => rect.width > 0 && rect.height > 0);
    if (!hasLayout) {
      const stepped = currentIndex + direction * FALLBACK_ROW_STRIDE;
      return Math.max(0, Math.min(cards.length - 1, stepped));
    }
    const curRect = rects[currentIndex];
    const curX = curRect.left + curRect.width / 2;
    const curY = curRect.top + curRect.height / 2;
    let bestIndex = -1;
    let bestDy = Infinity;
    let bestDx = Infinity;
    for (let i = 0; i < rects.length; i += 1) {
      if (i === currentIndex) continue;
      const rect = rects[i];
      const dy = (rect.top + rect.height / 2) - curY;
      if (direction > 0 ? dy <= 4 : dy >= -4) continue;
      const absDy = Math.abs(dy);
      const absDx = Math.abs((rect.left + rect.width / 2) - curX);
      // Prefer the nearest row in the target direction, then closest horizontal center.
      if (absDy < bestDy - 12 || (Math.abs(absDy - bestDy) <= 12 && absDx < bestDx)) {
        bestDy = absDy;
        bestDx = absDx;
        bestIndex = i;
      }
    }
    return bestIndex >= 0 ? bestIndex : currentIndex;
  }

  function focusCard(state, card) {
    if (!card || !state.host) return;
    const cards = state.host.querySelectorAll('[data-palette-card]');
    cards.forEach((item) => item.setAttribute('tabindex', item === card ? '0' : '-1'));
    card.focus?.();
  }

  function bindHostEvents(state) {
    const { host, mount, select } = state;

    const onClick = (event) => {
      const card = event.target?.closest?.('[data-palette-card]');
      if (!card || !host.contains(card)) return;
      event.preventDefault();
      focusCard(state, card);
      commitPalette(state, card.getAttribute('data-palette-card'));
    };

    const onMouseOver = (event) => {
      const card = event.target?.closest?.('[data-palette-card]');
      if (!card || !host.contains(card)) return;
      const id = card.getAttribute('data-palette-card') || '';
      if (!id || state.hoveredId === id) return;
      state.hoveredId = id;
      applyPreview(state, id);
    };

    const onMouseLeave = () => {
      state.hoveredId = null;
      if (state.focusedId && state.focusedId !== state.committedValue) {
        applyPreview(state, state.focusedId);
        return;
      }
      cancelPreview(state);
    };

    const onFocusIn = (event) => {
      const card = event.target?.closest?.('[data-palette-card]');
      if (!card || !host.contains(card)) return;
      const id = card.getAttribute('data-palette-card') || '';
      if (!id) return;
      state.focusedId = id;
      applyPreview(state, id);
    };

    const onFocusOut = (event) => {
      const nextTarget = event.relatedTarget;
      if (nextTarget && host.contains(nextTarget)) return;
      state.focusedId = null;
      if (state.hoveredId && state.hoveredId !== state.committedValue) {
        applyPreview(state, state.hoveredId);
        return;
      }
      cancelPreview(state);
    };

    const onKeyDown = (event) => {
      const card = event.target?.closest?.('[data-palette-card]');
      if (!card || !host.contains(card)) return;
      const key = event.key;
      if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        commitPalette(state, card.getAttribute('data-palette-card'));
        return;
      }
      if (key === 'Escape') {
        if (state.previewId !== null) {
          event.preventDefault();
          event.stopPropagation();
          state.hoveredId = null;
          cancelPreview(state);
          const committedCard = host.querySelector(`[data-palette-card="${state.committedValue}"]`);
          if (committedCard && committedCard !== card) {
            state.focusedId = state.committedValue;
            focusCard(state, committedCard);
          }
        }
        return;
      }
      const cards = Array.from(host.querySelectorAll('[data-palette-card]'));
      const currentIndex = cards.indexOf(card);
      if (currentIndex < 0 || !cards.length) return;
      let targetIndex = -1;
      if (key === 'ArrowRight') targetIndex = (currentIndex + 1) % cards.length;
      else if (key === 'ArrowLeft') targetIndex = (currentIndex - 1 + cards.length) % cards.length;
      else if (key === 'ArrowDown') targetIndex = findVerticalTarget(cards, currentIndex, 1);
      else if (key === 'ArrowUp') targetIndex = findVerticalTarget(cards, currentIndex, -1);
      else if (key === 'Home') targetIndex = 0;
      else if (key === 'End') targetIndex = cards.length - 1;
      if (targetIndex >= 0 && targetIndex < cards.length) {
        event.preventDefault();
        const targetCard = cards[targetIndex];
        const targetId = targetCard.getAttribute('data-palette-card') || '';
        state.focusedId = targetId;
        focusCard(state, targetCard);
        applyPreview(state, targetId);
      }
    };

    const onSelectChange = () => {
      state.committedValue = String(select.value || state.committedValue);
      state.previewId = null;
      syncHostVisuals(state);
    };

    const label = mount.querySelector('label[for="appearancePaletteSelect"]');
    const onLabelClick = (event) => {
      event.preventDefault();
      const target = host.querySelector(`[data-palette-card="${state.committedValue}"]`)
        || host.querySelector('[data-palette-card]');
      if (target) focusCard(state, target);
    };

    host.addEventListener('click', onClick);
    host.addEventListener('mouseover', onMouseOver);
    host.addEventListener('mouseleave', onMouseLeave);
    host.addEventListener('focusin', onFocusIn);
    host.addEventListener('focusout', onFocusOut);
    host.addEventListener('keydown', onKeyDown);
    select.addEventListener('change', onSelectChange);
    label?.addEventListener('click', onLabelClick);

    state.dispose = () => {
      cancelPreview(state);
      host.removeEventListener('click', onClick);
      host.removeEventListener('mouseover', onMouseOver);
      host.removeEventListener('mouseleave', onMouseLeave);
      host.removeEventListener('focusin', onFocusIn);
      host.removeEventListener('focusout', onFocusOut);
      host.removeEventListener('keydown', onKeyDown);
      select.removeEventListener('change', onSelectChange);
      label?.removeEventListener('click', onLabelClick);
    };
  }

  function renderPalettePicker(options) {
    const opts = options || {};
    const mount = opts.mount;
    if (!mount || typeof mount.querySelector !== 'function') return null;
    const select = mount.querySelector('#appearancePaletteSelect');
    const control = mount.querySelector('.settings-field-control');
    const primitive = palettePickerPrimitive();
    if (!select || !control || !primitive) return null;

    // Keep the native select element mounted and single-owner for persistence, Revert,
    // rollback, and existing DOM contracts, while removing it from tab/AT flow.
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    const selectShell = select.closest('.inv-select-field');
    if (selectShell) selectShell.classList.add('appearance-palette-native-shell');

    const committedValue = String(opts.value || select.value || 'slate');
    const groups = Array.isArray(opts.groups) ? opts.groups : [];
    const presets = Array.isArray(opts.presets) ? opts.presets : [];
    const baseHint = String(opts.hint || defaultHintText());

    let host = control.querySelector('.inv-palette-picker-host');
    if (!host) {
      host = mount.ownerDocument.createElement('div');
      host.className = 'inv-palette-picker-host';
      host.innerHTML = primitive.buildPalettePickerMarkup({
        id: 'appearancePalettePicker',
        value: committedValue,
        groups,
        presets,
        ariaLabel: select.getAttribute('aria-label') || jt('settings.fieldCopy.appearancePaletteSelect.label', 'Palette'),
        hint: baseHint,
      });
      control.appendChild(host);
    }
    let state = HOST_STATE.get(host);
    if (!state) {
      state = {
        mount,
        select,
        host,
        presets,
        committedValue,
        followSystemTheme: opts.followSystemTheme === true,
        previewId: null,
        hoveredId: null,
        focusedId: null,
        baseHint,
        previewPalette: typeof opts.previewPalette === 'function' ? opts.previewPalette : null,
        clearPreview: typeof opts.clearPreview === 'function' ? opts.clearPreview : null,
        dispose: null,
      };
      HOST_STATE.set(host, state);
      bindHostEvents(state);
    } else {
      state.presets = presets;
      state.committedValue = committedValue;
      state.followSystemTheme = opts.followSystemTheme === true;
      state.baseHint = baseHint;
      state.previewPalette = typeof opts.previewPalette === 'function' ? opts.previewPalette : state.previewPalette;
      state.clearPreview = typeof opts.clearPreview === 'function' ? opts.clearPreview : state.clearPreview;
    }

    if (opts.active === false) {
      state.hoveredId = null;
      state.focusedId = null;
      cancelPreview(state);
    } else {
      syncHostVisuals(state);
    }
    return host;
  }

  function clearActivePreview(rootContainer) {
    if (!rootContainer || typeof rootContainer.querySelector !== 'function') return;
    const host = rootContainer.querySelector('.inv-palette-picker-host');
    const state = host ? HOST_STATE.get(host) : null;
    if (!state) return;
    state.hoveredId = null;
    state.focusedId = null;
    cancelPreview(state);
  }

  function syncMountedPicker(rootContainer, committedValue, options) {
    if (!rootContainer || typeof rootContainer.querySelector !== 'function') return;
    const host = rootContainer.querySelector('.inv-palette-picker-host');
    const state = host ? HOST_STATE.get(host) : null;
    if (!state) return;
    const force = Boolean(options && options.force === true);
    const next = String(committedValue || state.committedValue);
    const changed = next !== state.committedValue;
    // Background snapshot polls re-sync the row with the same committed value:
    // preserve any live hover/focus preview so preview state never desyncs.
    if (!force && !changed) {
      syncHostVisuals(state);
      return;
    }
    state.committedValue = next;
    const hadPreview = state.previewId !== null;
    state.previewId = null;
    if (hadPreview) {
      state.clearPreview?.();
    }
    if (force) {
      const doc = host.ownerDocument;
      const activeEl = doc ? doc.activeElement : null;
      const focusInHost = Boolean(activeEl && host.contains(activeEl));
      if (state.focusedId && state.focusedId !== next) {
        state.focusedId = focusInHost ? next : null;
      }
      if (focusInHost && activeEl.getAttribute?.('data-palette-card') !== next) {
        const committedCard = host.querySelector(`[data-palette-card="${next}"]`);
        if (committedCard) {
          state.focusedId = next;
          focusCard(state, committedCard);
        }
      }
    }
    syncHostVisuals(state);
  }

  function disposePalettePicker(rootContainer) {
    if (!rootContainer || typeof rootContainer.querySelector !== 'function') return;
    const host = rootContainer.querySelector('.inv-palette-picker-host');
    const state = host ? HOST_STATE.get(host) : null;
    if (!state) return;
    state.hoveredId = null;
    state.focusedId = null;
    state.dispose?.();
    HOST_STATE.delete(host);
  }

  function formatThemeBundleOptions(bundles, { activeBundle } = {}) {
    const formatted = (Array.isArray(bundles) ? bundles : []).map((bundle) => {
      if (bundle.id === 'jenny-default') {
        return { value: bundle.id, label: jt('settings.appearance.bundle.jennyDefaultOption', 'Jenny Default · Technical') };
      }
      if (bundle.id === 'slate') {
        return { value: bundle.id, label: jt('settings.appearance.bundle.slateOption', 'Slate · System') };
      }
      return { value: bundle.id, label: bundle.label };
    });
    return activeBundle
      ? formatted
      : formatted.concat([{ value: 'custom', label: jt('settings.appearance.custom', 'Custom') }]);
  }

  function buildGroupedPaletteOptions(presets, groups) {
    const list = Array.isArray(presets) ? presets : [];
    const groupList = Array.isArray(groups) ? groups : [];
    if (!groupList.length) return list.map((preset) => ({ value: preset.id, label: preset.label }));
    const byId = new Map(list.map((preset) => [preset.id, preset]));
    const seen = new Set();
    const result = [];
    for (const group of groupList) {
      const ids = Array.isArray(group.paletteIds) && group.paletteIds.length
        ? group.paletteIds
        : list.filter((preset) => preset.group === group.id).map((preset) => preset.id);
      const options = [];
      for (const id of ids) {
        const preset = byId.get(id);
        if (!preset || seen.has(preset.id)) continue;
        seen.add(preset.id);
        options.push({ value: preset.id, label: preset.label });
      }
      if (options.length) result.push({ label: group.label, options });
    }
    for (const preset of list) {
      if (!seen.has(preset.id)) result.push({ value: preset.id, label: preset.label });
    }
    return result;
  }

  const PALETTE_ROW_CLASS = [
    'settings-field--wide-control',
    'settings-field--block',
    'settings-field--palette-picker',
  ].join(' ');

  function registerAppearanceOptionSources(fieldDescriptors, deps) {
    if (!fieldDescriptors || typeof fieldDescriptors.registerOptionSource !== 'function') return;
    const {
      state, appearanceUtils, getThemeBundles, getPalettePresets, getTypographyPresets,
      getFontScalePresets, getChatWidthPresets, getSurfaceEffectPresets,
      detectActiveThemeBundle, normalizeAppearancePreferences,
    } = deps;
    const presetOptions = (presets) => presets.map((preset) => ({ value: preset.id, label: preset.label }));
    const sources = {
      themeBundles: () => formatThemeBundleOptions(getThemeBundles(), {
        activeBundle: detectActiveThemeBundle(normalizeAppearancePreferences(state.ui.appearance)),
      }),
      palettes: () => buildGroupedPaletteOptions(
        getPalettePresets(),
        typeof appearanceUtils?.getPaletteGroups === 'function' ? appearanceUtils.getPaletteGroups() : [],
      ),
      typography: () => presetOptions(getTypographyPresets()),
      fontScales: () => presetOptions(getFontScalePresets()),
      chatWidths: () => presetOptions(getChatWidthPresets()),
      surfaceEffects: () => presetOptions(getSurfaceEffectPresets()),
      // Overall app zoom (Electron webContents.setZoomFactor), persisted via jennyShell.windowUi.
      // The Ctrl +/- steps, plus a stored value between them (the service keeps any 5% step from 80 to 150).
      appZoomPresets: () => [...new Set([80, 90, 100, 110, 125, 150, Number(state.ui.appZoomPercent) || 110])]
        .sort((left, right) => left - right).map((percent) => ({ value: percent, label: `${percent}%` })),
    };
    Object.keys(sources).forEach((name) => fieldDescriptors.registerOptionSource(name, sources[name]));
  }

  function mountAppearanceThemeRows({
    section, mountSettingRow, activeThemeBundle, appearancePreferences,
    groups, presets, previewPalette, clearPreview, active,
  }) {
    const win = section?.ownerDocument?.defaultView || globalThis;
    const effectivePaletteId = typeof globalThis.appearanceUtils?.resolveEffectivePaletteId === 'function'
      ? globalThis.appearanceUtils.resolveEffectivePaletteId(appearancePreferences, win)
      : appearancePreferences.paletteId;
    mountSettingRow(section, 'appearanceThemeBundleSelect', activeThemeBundle ? activeThemeBundle.id : 'custom', {
      rowClassName: 'settings-field--wide-control',
    });
    const paletteMount = mountSettingRow(section, 'appearancePaletteSelect', effectivePaletteId, {
      rowClassName: PALETTE_ROW_CLASS,
    });
    renderPalettePicker({
      mount: paletteMount, value: effectivePaletteId,
      followSystemTheme: appearancePreferences.followSystemTheme === true,
      groups, presets, previewPalette, clearPreview, active,
    });
    mountSettingRow(section, 'appearanceFollowSystemThemeToggle', appearancePreferences.followSystemTheme === true, {
      afterId: 'appearancePaletteSelect',
    });
  }

  return Object.freeze({
    buildGroupedPaletteOptions,
    formatThemeBundleOptions,
    registerAppearanceOptionSources,
    mountAppearanceThemeRows,
    renderPalettePicker,
    clearActivePreview,
    syncMountedPicker,
    disposePalettePicker,
  });
});
