'use strict';

// Jenny's own settings from a phone with Full control (row 277, G14): exactly the closed list Jenny's settings tool may
// change (primary-settings-contract.js), read and written by the same entries. No secret, no permission and no Remote
// Control setting is on it, and a key it does not name is refused here.
const { remoteError } = require('./remote-errors');
const { cleanText } = require('./remote-snapshot-projector');
const { PRIMARY_SETTINGS_ALLOWLIST, getPrimarySettingEntry } = require('../primary-settings-allowlist');

const OPTIONS_MAX = 80;

function createRemoteSettingsAdapter({ backendService, appServices = {} } = {}) {
  if (!backendService) throw new TypeError('the settings adapter needs the backend');

  // The appearance entries ask the PC's window, which exists only after Remote Control was set up.
  const context = () => ({
    shellConfigService: backendService.configService,
    applyFeatureSettingsPatch: appServices.applyFeatureSettingsPatch,
    appearanceRelay: appServices.getAppearanceRelay?.() || { read: async () => ({ ok: false }), apply: async () => ({ ok: false, reason: 'unavailable' }) },
  });

  async function row(entry, ctx) {
    const base = { key: entry.id, group: entry.group, label: cleanText(entry.label, 120), kind: entry.kind };
    try {
      const [value, options] = await Promise.all([entry.read(ctx), entry.options(ctx)]);
      return {
        ...base, available: true, value,
        options: Array.isArray(options)
          ? options.slice(0, OPTIONS_MAX).map((option) => ({ value: option.value, label: cleanText(option.label, 80) })) : null,
      };
    } catch {
      // The PC has no window open to ask, or the setting cannot be read: shown grey, never as a guess.
      return { ...base, available: false, value: null, options: null };
    }
  }

  async function list() {
    const relay = context();
    // One question to the window for its four settings, not eight.
    let asked = null;
    const ctx = { ...relay, appearanceRelay: { ...relay.appearanceRelay, read: () => (asked ||= Promise.resolve().then(() => relay.appearanceRelay.read())) } };
    return { settings: await Promise.all(PRIMARY_SETTINGS_ALLOWLIST.map((entry) => row(entry, ctx))) };
  }

  async function change(_actor, params) {
    const entry = getPrimarySettingEntry(params.key);
    if (!entry) throw remoteError('desktop_only');
    const ctx = context();
    try {
      const checked = await entry.validate(params.value, ctx);
      if (!checked.ok) throw remoteError('invalid_request', checked.reason === 'not_allowed' ? 'setting_not_allowed' : 'bad_setting');
      await entry.apply(ctx, checked.value);
    } catch (err) {
      if (err?.code && err?.status) throw err;
      throw remoteError('invalid_request', err?.reason === 'unavailable' ? 'needs_window' : 'setting_not_saved');
    }
    return { setting: await row(entry, ctx) };
  }

  return Object.freeze({ handlers: Object.freeze({ 'settings.list': list, 'settings.change': change }) });
}

module.exports = { createRemoteSettingsAdapter };
