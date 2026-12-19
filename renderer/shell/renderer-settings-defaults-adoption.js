/* renderer/shell/renderer-settings-defaults-adoption.js
 * Row 261 (Section 2): Dismissible, selective before/after preview card in Settings
 * for existing profiles upgraded to v64. Never applies anything automatically; flags
 * autonomy-increasing choices explicitly; keeps selections on write failure.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsDefaultsAdoption = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (k, d, p) {
      return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) {
        return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m;
      }) : d;
    };

  const escapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null))?.escapeHtml
    || ((s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  function renderAdoptionCardMarkup(preview, selectedKeys, deps = {}) {
    if (!preview || preview.available !== true || !Array.isArray(preview.items) || !preview.items.length) {
      return '';
    }
    const actionButton = deps.actionButton || globalThis.inventoryActionButton
      || (typeof require === 'function' ? require('../inventory/action-button') : null);
    const radioGroup = deps.radioGroup || globalThis.inventoryRadioGroup
      || (typeof require === 'function' ? require('../inventory/radio-group') : null);
    const badge = deps.badge || globalThis.inventoryBadge
      || (typeof require === 'function' ? require('../inventory/badge') : null);
    const busy = deps.busy === true;
    const errorMsg = String(deps.errorMessage || '').trim();
    const chosen = selectedKeys instanceof Set ? selectedKeys : new Set();

    const rowsHtml = preview.items.map((item) => {
      const checked = chosen.has(item.key);
      const inputHtml = radioGroup && typeof radioGroup.choiceInput === 'function'
        ? radioGroup.choiceInput({
          type: 'checkbox',
          name: 'defaultsAdoptionItem',
          value: item.key,
          checked,
          disabled: busy,
          dataset: { 'adoption-key': item.key },
        })
        : '';
      const autonomyBadge = item.increasesAutonomy && badge
        ? ' ' + (typeof badge.render === 'function'
          ? badge.render({ text: jt('settings.defaultsAdoption.moreAutonomy', 'More autonomy'), tone: 'warning' })
          : (typeof badge === 'function' ? badge({ text: jt('settings.defaultsAdoption.moreAutonomy', 'More autonomy'), tone: 'warning' }) : ''))
        : '';
      return '<label class="settings-adoption-item" data-adoption-row="' + escapeHtml(item.key) + '">'
        + inputHtml
        + '<span class="settings-adoption-copy">'
        + '<span class="settings-adoption-title"><strong>' + escapeHtml(item.title) + '</strong>' + autonomyBadge + '</span>'
        + '<span class="settings-adoption-diff">'
        + escapeHtml(jt('settings.defaultsAdoption.beforeAfter', 'Now: {before} -> New default: {after}', { before: item.before, after: item.after }))
        + '</span>'
        + (item.note ? '<span class="settings-adoption-note">' + escapeHtml(item.note) + '</span>' : '')
        + '</span></label>';
    }).join('');

    const applyBtn = typeof actionButton === 'function'
      ? actionButton({
        id: 'defaultsAdoptionApply',
        domId: 'settingsDefaultsAdoptionApply',
        label: jt('settings.defaultsAdoption.applySelected', 'Apply selected'),
        variant: 'primary',
        disabled: busy || chosen.size === 0,
        dataset: { 'adoption-action': 'apply' },
      })
      : '';
    const dismissBtn = typeof actionButton === 'function'
      ? actionButton({
        id: 'defaultsAdoptionDismiss',
        domId: 'settingsDefaultsAdoptionDismiss',
        label: jt('settings.defaultsAdoption.dismiss', 'Keep my current setup'),
        variant: 'ghost',
        disabled: busy,
        dataset: { 'adoption-action': 'dismiss' },
      })
      : '';
    const errorHtml = errorMsg
      ? '<p class="settings-adoption-error" role="alert">' + escapeHtml(errorMsg) + '</p>'
      : '';

    return '<section class="settings-card settings-defaults-adoption" data-defaults-adoption-card>'
      + '<div class="settings-card-header">'
      + '<h3>' + escapeHtml(jt('settings.defaultsAdoption.title', 'Review updated desktop defaults')) + '</h3>'
      + '<p class="settings-card-subtitle">'
      + escapeHtml(jt('settings.defaultsAdoption.subtitle', 'Your existing settings were preserved. Choose any new defaults you want to adopt, or keep your current setup.'))
      + '</p></div>'
      + '<div class="settings-adoption-list">' + rowsHtml + '</div>'
      + errorHtml
      + '<div class="settings-actions">' + applyBtn + dismissBtn + '</div>'
      + '</section>';
  }

  function createDefaultsAdoptionController(deps = {}) {
    const windowRef = deps.windowRef || globalThis;
    const onApplied = typeof deps.onApplied === 'function' ? deps.onApplied : () => {};
    let preview = null;
    let loaded = false;
    let loading = false;
    let busy = false;
    let errorMessage = '';
    const selectedKeys = new Set();
    let hostEl = null;

    function featuresApi() {
      return windowRef?.jennyShell?.features || null;
    }

    function paint() {
      if (!hostEl) return;
      const html = renderAdoptionCardMarkup(preview, selectedKeys, {
        busy,
        errorMessage,
        actionButton: deps.actionButton,
        radioGroup: deps.radioGroup,
        badge: deps.badge,
      });
      if (hostEl.innerHTML !== html) hostEl.innerHTML = html;
      hostEl.hidden = !html;
    }

    function applyPreview(nextPreview) {
      preview = nextPreview && typeof nextPreview === 'object' ? nextPreview : null;
      const validKeys = new Set((preview?.items || []).map((i) => i.key));
      for (const k of Array.from(selectedKeys)) {
        if (!validKeys.has(k)) selectedKeys.delete(k);
      }
      paint();
    }

    async function refresh() {
      const api = featuresApi();
      if (!api || typeof api.getDefaultsAdoptionPreview !== 'function' || loading) return;
      loading = true;
      try {
        const res = await api.getDefaultsAdoptionPreview();
        loaded = true;
        applyPreview(res && res.ok ? res.preview : null);
      } catch (_error) {
        loaded = true;
      } finally {
        loading = false;
      }
    }

    async function handleClick(event) {
      const btn = event.target?.closest?.('[data-adoption-action]');
      if (!btn || busy) return;
      const action = btn.dataset.adoptionAction;
      const api = featuresApi();
      if (!api) return;
      if (action === 'dismiss' && typeof api.dismissDefaultsAdoption === 'function') {
        busy = true;
        errorMessage = '';
        paint();
        try {
          const res = await api.dismissDefaultsAdoption();
          if (res && res.ok) applyPreview(res.preview);
          else errorMessage = String(res?.message || jt('settings.defaultsAdoption.saveFailed', 'Could not save your choice. Try again.'));
        } catch (err) {
          errorMessage = String(err?.message || jt('settings.defaultsAdoption.saveFailed', 'Could not save your choice. Try again.'));
        } finally {
          busy = false;
          paint();
        }
      } else if (action === 'apply' && typeof api.applyDefaultsAdoption === 'function') {
        if (selectedKeys.size === 0) return;
        busy = true;
        errorMessage = '';
        paint();
        try {
          const keys = Array.from(selectedKeys);
          const remaining = (preview?.items || []).filter((i) => !selectedKeys.has(i.key));
          const res = await api.applyDefaultsAdoption({ keys, dismiss: remaining.length === 0 });
          if (res && res.ok) {
            selectedKeys.clear();
            applyPreview(res.preview);
            onApplied(res);
          } else {
            errorMessage = String(res?.message || jt('settings.defaultsAdoption.saveFailed', 'Could not save your choice. Try again.'));
          }
        } catch (err) {
          errorMessage = String(err?.message || jt('settings.defaultsAdoption.saveFailed', 'Could not save your choice. Try again.'));
        } finally {
          busy = false;
          paint();
        }
      }
    }

    function handleChange(event) {
      const input = event.target;
      if (!input || input.name !== 'defaultsAdoptionItem') return;
      const key = String(input.dataset?.adoptionKey || input.value || '');
      if (!key) return;
      if (input.checked) selectedKeys.add(key);
      else selectedKeys.delete(key);
      errorMessage = '';
      paint();
    }

    function mount(container) {
      if (!container) return;
      if (hostEl !== container) {
        if (hostEl) {
          hostEl.removeEventListener('click', handleClick);
          hostEl.removeEventListener('change', handleChange);
        }
        hostEl = container;
        hostEl.addEventListener('click', handleClick);
        hostEl.addEventListener('change', handleChange);
      }
      if (!loaded) void refresh();
      else paint();
    }

    function dispose() {
      if (hostEl) {
        hostEl.removeEventListener('click', handleClick);
        hostEl.removeEventListener('change', handleChange);
        hostEl = null;
      }
    }

    return { mount, refresh, dispose, getPreview: () => preview };
  }

  function mountInSettings({ state, setupSettingsActions, renderSettings }) {
    if (!state || !setupSettingsActions?.parentElement) return;
    let adoptionHost = setupSettingsActions.parentElement.querySelector?.('[data-defaults-adoption-host]');
    if (!adoptionHost && setupSettingsActions.ownerDocument?.createElement) {
      adoptionHost = setupSettingsActions.ownerDocument.createElement('div');
      adoptionHost.dataset.defaultsAdoptionHost = 'true';
      adoptionHost.hidden = true;
      setupSettingsActions.parentElement.insertBefore(adoptionHost, setupSettingsActions.parentElement.firstChild);
    }
    if (!adoptionHost) return;
    if (!state.__defaultsAdoptionController) {
      state.__defaultsAdoptionController = createDefaultsAdoptionController({
        windowRef: setupSettingsActions.ownerDocument?.defaultView || globalThis,
        onApplied: (res) => {
          const next = res?.state;
          if (next && typeof next === 'object') {
            if (typeof next.autoApproveStreakCap === 'number') state.autoApproveStreakCap = next.autoApproveStreakCap;
            if (next.windowUi && typeof next.windowUi === 'object') state.windowUi = next.windowUi;
            if (next.workspaceIde && typeof next.workspaceIde === 'object') state.workspaceIde = next.workspaceIde;
          }
          if (typeof renderSettings === 'function') renderSettings();
        },
      });
    }
    state.__defaultsAdoptionController.mount(adoptionHost);
  }

  return {
    createDefaultsAdoptionController,
    mountInSettings,
    renderAdoptionCardMarkup,
  };
});
