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

  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn)
    || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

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
        + escapeHtml(jt('settings.defaultsAdoption.nowThen', 'Now: {before} \u2192 New: {after}', { before: item.before, after: item.after }))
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

    // A group of the Readiness page, never a `settings-card`: that class is a whole page, hidden unless it is the open one.
    return '<section class="settings-group settings-defaults-adoption" data-defaults-adoption-card aria-labelledby="settingsDefaultsAdoptionHeading">'
      + '<h4 class="settings-group-heading" id="settingsDefaultsAdoptionHeading">' + escapeHtml(jt('settings.defaultsAdoption.newDefaults', 'New defaults')) + '</h4>'
      + '<p class="settings-note">'
      + escapeHtml(jt('settings.defaultsAdoption.kept', 'Jenny\'s defaults have changed. Yours were kept. Tick any you want to take.'))
      + '</p>'
      + '<div class="settings-adoption-list">' + rowsHtml + '</div>'
      + errorHtml
      + '<div class="settings-actions">' + applyBtn + dismissBtn + '</div>'
      + '</section>';
  }

  // A failed preview read is tried again on a later mount, at most this often (JB-260).
  const LOAD_RETRY_MS = 30 * 1000;

  // Which control has focus, by what identifies it across a repaint: a row's key or a button's action.
  const rowKeyOf = (el) => (el?.name === 'defaultsAdoptionItem' ? String(el.dataset?.adoptionKey || el.value || '') : '');
  function focusedControl(host) {
    const active = host.ownerDocument?.activeElement;
    if (!active || active === host || !host.contains(active)) return null;
    if (rowKeyOf(active)) return { key: rowKeyOf(active) };
    if (active.dataset?.adoptionAction) return { action: active.dataset.adoptionAction };
    return null;
  }

  function findControl(host, control) {
    const controls = Array.from(host.querySelectorAll('input[name="defaultsAdoptionItem"], [data-adoption-action]'));
    const same = controls.find((el) => (control.key ? rowKeyOf(el) === control.key
      : el.dataset.adoptionAction === control.action));
    // Apply can be disabled once nothing is selected: the first control still enabled takes focus instead.
    return same && !same.disabled ? same : controls.find((el) => !el.disabled) || null;
  }

  function createDefaultsAdoptionController(deps = {}) {
    const windowRef = deps.windowRef || globalThis;
    const onApplied = typeof deps.onApplied === 'function' ? deps.onApplied : () => {};
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    let preview = null;
    let loaded = false;
    let loading = false;
    let retryAt = 0;
    let busy = false;
    let errorMessage = '';
    let appliedCount = 0; // the last Apply's result, said until the next choice
    const selectedKeys = new Set();
    let hostEl = null;
    // The control focused before a repaint whose controls were all disabled (busy), focused again after it.
    let heldFocus = null;

    function featuresApi() {
      return windowRef?.jennyShell?.features || null;
    }

    // The card is rebuilt from markup, so a keyboard or screen-reader user's focus is put back on the same
    // control after each toggle, Apply or Dismiss instead of falling to the page body (JB-260).
    function paint() {
      if (!hostEl) return;
      const appliedHtml = appliedCount
        ? '<p class="settings-note" role="status">' + escapeHtml(jtn('settings.defaultsAdoption.applied', appliedCount,
          { count: appliedCount }, 'Applied {count} setting', 'Applied {count} settings')) + '</p>'
        : '';
      const html = renderAdoptionCardMarkup(preview, selectedKeys, {
        busy,
        errorMessage,
        actionButton: deps.actionButton,
        radioGroup: deps.radioGroup,
        badge: deps.badge,
      }) + appliedHtml;
      // A held focus comes back only if the user has not moved focus elsewhere meanwhile.
      const active = hostEl.ownerDocument?.activeElement;
      const focusFree = !active || active === hostEl.ownerDocument?.body || hostEl.contains(active);
      const focus = focusedControl(hostEl) || (focusFree ? heldFocus : null);
      if (hostEl.innerHTML !== html) hostEl.innerHTML = html;
      hostEl.hidden = !html;
      if (!focus || !html) { heldFocus = null; return; }
      if (busy) { heldFocus = focus; return; }
      heldFocus = null;
      const target = findControl(hostEl, focus);
      if (target && hostEl.ownerDocument?.activeElement !== target) target.focus({ preventScroll: true });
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
        if (!res || res.ok !== true) {
          // A preview that answers ok:false is a failed read too (JB-278/JB-260): try again on a later mount.
          retryAt = now() + LOAD_RETRY_MS;
          applyPreview(null);
          return;
        }
        loaded = true;
        applyPreview(res.preview);
      } catch (_error) {
        // Not loaded: a later mount reads it again, so one failed read does not hide the card until restart.
        retryAt = now() + LOAD_RETRY_MS;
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
        appliedCount = 0;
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
        appliedCount = 0;
        paint();
        try {
          const keys = Array.from(selectedKeys);
          const remaining = (preview?.items || []).filter((i) => !selectedKeys.has(i.key));
          const res = await api.applyDefaultsAdoption({ keys, dismiss: remaining.length === 0 });
          if (res && res.ok) {
            selectedKeys.clear();
            appliedCount = keys.length;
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
      appliedCount = 0;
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
      if (!loaded && now() >= retryAt) void refresh();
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
    const page = setupSettingsActions.closest?.('[data-settings-section]') || setupSettingsActions.parentElement;
    let adoptionHost = page.querySelector?.('[data-defaults-adoption-host]');
    if (!adoptionHost && setupSettingsActions.ownerDocument?.createElement) {
      adoptionHost = setupSettingsActions.ownerDocument.createElement('div');
      adoptionHost.dataset.defaultsAdoptionHost = 'true';
      adoptionHost.hidden = true;
      const group = setupSettingsActions.closest?.('.settings-group');
      if (group?.parentElement) group.parentElement.insertBefore(adoptionHost, group);
      else setupSettingsActions.parentElement.insertBefore(adoptionHost, setupSettingsActions.parentElement.firstChild);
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
