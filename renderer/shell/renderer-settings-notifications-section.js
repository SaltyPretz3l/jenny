/* Settings › Notifications: desktop toasts while Jenny is in the background.
 * The preferences live under the persisted windowUi block (main gates and
 * shows the toasts; the renderer only edits the switches). Rows render from
 * their descriptors; writes go through the shared settings coordinator and
 * are adopted only after windowUi.updateSettings acknowledges the same object
 * back. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
  root.rendererSettingsNotificationsSection = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const ADAPTER_ID = 'windowUi.notifications';
  // The settings shape (categories, defaults, the total normalizer) is owned by
  // the desktop-notifications module, which the page shell loads first.
  const { NOTIFICATION_CATEGORIES, DEFAULT_NOTIFICATION_SETTINGS, normalizeNotificationSettings } = globalThis.rendererDesktopNotifications
    || require('./renderer-desktop-notifications');

  function isRecord(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
  function fieldModules() {
    const load = (path) => (typeof require === 'function' ? require(path) : null);
    return {
      descriptors: globalThis.rendererSettingsFieldDescriptors || load('./renderer-settings-field-descriptors'),
      binding: globalThis.rendererSettingsFieldBinding || load('./renderer-settings-field-binding'),
      surfaces: globalThis.rendererSettingsV2Surfaces || load('./renderer-settings-v2-surfaces'),
    };
  }

  function sameSettings(left, right) {
    return JSON.stringify(normalizeNotificationSettings(left)) === JSON.stringify(normalizeNotificationSettings(right));
  }
  // Normalizing fills a missing field with its default, so an echo counts only
  // when every written field (and category) actually came back.
  function hasEveryKey(echo, expected) {
    if (!isRecord(echo) || !isRecord(expected)) return false;
    return Object.keys(expected).every((key) => Object.prototype.hasOwnProperty.call(echo, key)
      && (!isRecord(expected[key]) || hasEveryKey(echo[key], expected[key])));
  }

  function readSettings(state) {
    return normalizeNotificationSettings(state?.ui?.notifications);
  }

  /* A descriptor's `enabledWhen` (slice 2a-6c). `team`: this Jenny has joined or hosts a team, which is when the
   * Team tab exists; with the `team` flag off the tab never does. `teamProject` (row 175): that, and the Team row on. */
  function teamHolds(state) {
    const shell = globalThis.rendererTopNavShellController;
    return state?.features?.featureFlags?.team === true && typeof shell?.isTeamTabAvailable === 'function' && shell.isTeamTabAvailable() === true;
  }
  function conditionHolds(condition, state) {
    if (condition === 'teamProject') return teamHolds(state) && readSettings(state).categories.team === true;
    return condition !== 'team' || teamHolds(state);
  }

  /* A setting that cannot be used yet keeps its place (owner, 2026-11-12): greyed out, switched off, not operable
   * (`disabled` and `aria-disabled` on the switch) and saying what makes it available; Settings search still finds it. */
  // Why the row cannot be used right now, or '' when it can (also read by the Changed settings page, row 202).
  function unavailableReason(descriptor, state) {
    if (!descriptor?.enabledWhen || conditionHolds(descriptor.enabledWhen, state)) return '';
    return descriptor.enabledWhen === 'teamProject' && teamHolds(state)
      ? jt('settings.notifications.teamProjectUnavailable', 'Available while Someone messages you in a team is on.')
      : jt('settings.notifications.teamUnavailable', 'Available once this Jenny has joined or hosts a team.');
  }
  function unavailableRow(binding, descriptor, toggleSwitch, state) {
    return binding.renderSettingRow(descriptor, false, { inventory: { toggleSwitch }, disabled: true, rowClassName: 'settings-field--unavailable',
      description: unavailableReason(descriptor, state) });
  }

  /* `container` is the card; the three lists are found inside it so the
   * markup keeps its headings in index.html with data-i18n like every card.
   * Every dependent switch is disabled while the master switch is off (the reason is written once, on the master row),
   * and the reply preview also while neither replies, Jenny's own turns nor (in a team) team messages notify (its own reason). */
  function renderNotificationsSection({ container, state } = {}) {
    if (!container || typeof container.querySelector !== 'function') return;
    const toggleSwitch = globalThis.inventory?.toggleSwitch || globalThis.inventoryToggleSwitch?.toggleSwitch;
    const { binding, descriptors, surfaces } = fieldModules();
    if (typeof toggleSwitch !== 'function' || !binding || !descriptors) return;
    const settings = readSettings(state);
    const off = settings.enabled !== true;
    const lists = { '#notificationsGeneralList': [], '#notificationsCategoryList': [], '#notificationsContentList': [] };
    // The preview governs reply, Jenny and team toasts; team counts only while its row can be used.
    const previewUnused = settings.categories.replies !== true && settings.categories.jenny !== true && !(settings.categories.team === true && conditionHolds('team', state));
    const label = (id) => binding.resolveSettingCopy(descriptors.getSettingDescriptor(id)).label;
    const previewReason = !off && previewUnused ? jt('settings.notifications.previewReason', 'Turn on "{a}" or "{b}" to use this.', { a: label('notificationsCategoryRepliesToggle'), b: label('notificationsCategoryJennyToggle') }) : '';
    descriptors.listSettingDescriptors({ adapterId: ADAPTER_ID }).forEach((descriptor) => {
      const reply = descriptor.key === 'replyPreview';
      const list = descriptor.key.startsWith('categories.') ? '#notificationsCategoryList' : (reply ? '#notificationsContentList' : '#notificationsGeneralList');
      if (descriptor.enabledWhen && !conditionHolds(descriptor.enabledWhen, state)) { lists[list].push(unavailableRow(binding, descriptor, toggleSwitch, state)); return; }
      const disabled = descriptor.key !== 'enabled' && (off || (reply && previewUnused));
      lists[list].push(binding.renderSettingRow(descriptor, binding.getPath(settings, descriptor.key), { inventory: { toggleSwitch }, disabled, disabledReason: reply ? previewReason : '' }));
    });
    Object.keys(lists).forEach((selector) => {
      surfaces.paintSlot(container.querySelector(selector), lists[selector].join(''));
    });
    const master = container.querySelector('[data-settings-field="notificationsEnabledToggle"]');
    binding.applyGroupOffReason(master, Array.from(container.querySelectorAll(Object.keys(lists).map((selector) => selector + ' .settings-field').join(','))).filter((row) => row !== master), { off });
  }

  function windowUiApi() { return (typeof window !== 'undefined' && window.jennyShell?.windowUi) || null; }

  /* Adapter for the shared coordinator (renderer-settings-field-binding.js):
   * optimistic whole-object writes, adopted only when windowUi.updateSettings
   * echoes the same object back; a refused batch rolls back its own keys. */
  function createNotificationsAdapter(live) {
    return {
      id: ADAPTER_ID,
      mode: 'object',
      optimistic: true,
      read: () => readSettings(live.state),
      normalize: normalizeNotificationSettings,
      write: (payload) => {
        const api = windowUiApi();
        if (typeof api?.updateSettings !== 'function') throw new Error(jt('settings.notifications.unavailable', 'Notification settings are unavailable.'));
        return api.updateSettings({ notifications: payload });
      },
      ack: (result, payload) => {
        if (!isRecord(result) || !hasEveryKey(result.notifications, payload) || !sameSettings(result.notifications, payload)) {
          throw new Error(jt('settings.notifications.saveFailed', 'Could not save notification settings. Your previous setting was restored.'));
        }
        return result.notifications;
      },
      apply: (next) => {
        if (!isRecord(live.state.ui)) live.state.ui = {};
        live.state.ui.notifications = next;
        live.rerender();
      },
      onError: (error) => live.showStatus(error?.message || String(error), true),
      onSettled: (ok) => { if (ok) live.showStatus('', false); },
    };
  }

  function bindNotificationsSection({ container, status, state, renderSettings, registerListener, listenerOptions } = {}) {
    if (!container || !state || typeof registerListener !== 'function') return;
    const { binding, descriptors } = fieldModules();
    if (typeof binding?.bindSettingFields !== 'function' || typeof descriptors?.listSettingDescriptors !== 'function') return;
    const rerender = typeof renderSettings === 'function' ? renderSettings : function noop() {};
    const showStatus = (message, error) => {
      if (!status) return;
      status.textContent = message;
      status.dataset.state = error ? 'error' : '';
    };
    // One coordinator per app state across bind generations; the adapter reads
    // the current binding's callbacks through `live` (see the binding module).
    const shared = binding.sharedRegistryFor(state, ADAPTER_ID);
    Object.assign(shared.live, { state, rerender, showStatus });
    const adapterRegistry = shared.registry;
    if (!adapterRegistry.has(ADAPTER_ID)) adapterRegistry.register(createNotificationsAdapter(shared.live));
    binding.bindSettingFields({
      container,
      descriptors: descriptors.listSettingDescriptors({ adapterId: ADAPTER_ID }),
      registry: adapterRegistry,
      registerListener,
      listenerOptions,
    });
  }

  return {
    NOTIFICATION_CATEGORIES,
    DEFAULT_NOTIFICATION_SETTINGS,
    normalizeNotificationSettings,
    renderNotificationsSection,
    createNotificationsAdapter,
    bindNotificationsSection,
    unavailableReason,
  };
});
