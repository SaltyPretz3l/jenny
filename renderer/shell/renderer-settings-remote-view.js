/* Settings > Remote Control markup (row 229). Pure: the service's state snapshot plus what the page itself holds (pending
 * switches, busy keys, sentences, drafts, open folds, the pairing tray's markup) in, one HTML string out. Built from
 * inventory primitives only; phone labels come from a phone and are escaped. Design law: no side bars, one soft tray,
 * a control that does not apply is greyed with its reason, never hidden. The pairing tray is renderer-settings-remote-pairing.js,
 * Full control's rows, trays and log are renderer-settings-remote-full.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-remote-strings'), require('./renderer-settings-remote-full'));
    return;
  }
  root.rendererSettingsRemoteView = factory(root.rendererSettingsRemoteStrings, root.rendererSettingsRemoteFull);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, full) {
  'use strict';

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const MAX_PHONES = 5;
  // The renderer cannot require services/: these two repeat services/shell-config-remote-control.js (MIN_PORT, MAX_PORT) and
  // services/remote/remote-limits.js (DEVICE_LABEL_MAX). tests/remote/remote-settings-view.test.js asserts they match.
  const PORT_LIMITS = Object.freeze({ min: 1024, max: 65535 });
  const LABEL_MAX = 48;
  const inv = () => globalThis.inventory || {};
  const textFieldFn = () => globalThis.inventoryTextField || inv().textField;
  const esc = escapeHtml;

  // ------------------------------------------------------------------ the model

  const EMPTY = Object.freeze({ phase: 'off', enabled: false, force_local: false, error_reason: '', settings: {}, has_webhook_token: false,
    has_webhook_url: false, webhook_url_display: '', port: null, origins: [], lan: {}, tailscale: null, devices: [], device_limit: MAX_PHONES, pairing: { open: false }, tray: {} });

  function normalize(snap) {
    const s = { ...EMPTY, ...(snap && typeof snap === 'object' ? snap : {}) };
    s.settings = s.settings && typeof s.settings === 'object' ? s.settings : {};
    s.origins = Array.isArray(s.origins) ? s.origins : [];
    s.devices = Array.isArray(s.devices) ? s.devices : [];
    s.lan = s.lan && typeof s.lan === 'object' ? s.lan : {};
    s.tray = s.tray && typeof s.tray === 'object' ? s.tray : {};
    s.device_limit = Number.isInteger(s.device_limit) && s.device_limit > 0 ? s.device_limit : MAX_PHONES;
    return s;
  }

  // `off`: '' for a live page, else 'flag' (the feature flag is off) or 'bridge' (this window has no bridge).
  function vm(snap, live = {}, off = '', now = Date.now()) {
    const s = normalize(snap);
    const phase = typeof s.phase === 'string' ? s.phase : 'off';
    const l = live || {};
    return {
      s, off, now, phase,
      pending: l.pending || {}, busy: l.busy instanceof Set ? l.busy : new Set(l.busy || []), notes: l.notes || {}, drafts: l.drafts || {},
      folds: l.folds || {}, editing: typeof l.editing === 'string' ? l.editing : '', confirmAll: l.confirmAll === true, lan: Array.isArray(l.lan) ? l.lan : [], copied: l.copied || '',
      trayHtml: l.tray && typeof l.tray.html === 'string' ? l.tray.html : '',
      isOff: phase === 'off' || s.enabled !== true,
      held: phase === 'held' || s.force_local === true,
      running: phase === 'running',
    };
  }

  // The reason a row cannot be used now, in the order the page gives them; '' when it can.
  function lockReason(v) {
    if (v.isOff) return words.turnOnFirst();
    if (v.held) return words.forceLocal();
    return '';
  }
  // Also while it cannot answer yet: what a phone is given needs Remote Control running.
  const startReason = (v) => lockReason(v) || (v.phase === 'starting' ? words.starting() : v.phase === 'error' ? words.notStarted() : '');
  const locked = (v) => v.off !== '' || lockReason(v) !== '';
  const setting = (v, key) => (Object.hasOwn(v.pending, key) ? v.pending[key] : v.s.settings[key]);

  function kindOf(v, session) {
    const hit = v.s.origins.find((o) => o.origin === session.origin);
    if (hit) return hit.kind;
    if (session.transport === 'lan_http') return 'lan';
    try { return new URL(session.origin).hostname.endsWith('.ts.net') ? 'tailscale' : 'custom'; } catch (_error) { return 'custom'; }
  }

  // ----------------------------------------------------------------- primitives

  function btn(v, name, label, { variant = 'secondary', disabled = false, deviceId = '', ariaLabel = '', ariaExpanded, copy, code } = {}) {
    const dataset = { 'remote-action': name };
    if (deviceId) dataset['device-id'] = deviceId;
    if (copy !== undefined) dataset['remote-copy'] = copy;
    if (code !== undefined) dataset['remote-code'] = code;
    return inv().actionButton({ label, variant, size: 'sm', dataset, disabled: disabled || v.off !== '' || v.busy.has(name + deviceId),
      ...(ariaLabel ? { ariaLabel } : {}), ...(ariaExpanded === undefined ? {} : { ariaExpanded }) });
  }

  function copyBtn(v, value) {
    return btn(v, 'copy', v.copied === value ? words.copied() : words.copy(), { copy: value });
  }

  function sw(v, id, checked, disabled, titleId, helpId) {
    return inv().toggleSwitch({ id, domId: id, bare: true, checked: Boolean(checked), disabled: disabled || v.off !== '' || v.busy.has(id),
      labelledBy: titleId, describedBy: helpId });
  }

  function textInput(v, id, value, ariaLabel, { placeholder = '', maxLength = 300, type = 'text', disabled = false } = {}) {
    return textFieldFn()({ id, value: value || '', ariaLabel, placeholder, maxLength, type, disabled: disabled || v.off !== '' });
  }

  // `reason` takes the help's place (the Settings idiom for a greyed row); `help` stays as the description.
  function row(id, label, help, controlHtml, reason = '', className = '') {
    return inv().settingsField({ id: id + 'Row', variant: 'row', label, help, controlHtml, titleId: id + 'Title', helpId: id + 'Help', className, ...(reason ? { reason } : {}) });
  }

  function note(text, extra = '') {
    return text ? '<p class="settings-field-note remote-set-note" role="status"' + extra + '>' + esc(text) + '</p>' : '';
  }

  function group(id, heading, body, count = '') {
    return '<div class="settings-group remote-set-group" role="group" aria-labelledby="remoteGroup-' + id + '" data-remote-group="' + id + '">'
      + '<h4 class="settings-group-heading" id="remoteGroup-' + id + '">' + esc(heading)
      + (count ? ' <span class="team-set-count">' + esc(count) + '</span>' : '') + '</h4>' + body + '</div>';
  }

  const codeLine = (v, lead, value) => '<div class="remote-set-detail__line"><span>' + esc(lead) + '</span><code>' + esc(value) + '</code>' + copyBtn(v, value) + '</div>';

  // ------------------------------------------------------------------- status

  function kindsKey(v) {
    const present = new Set(v.s.origins.map((o) => o.kind));
    return ['tailscale', 'lan', 'custom'].filter((k) => present.has(k)).join('+');
  }

  function statusInfo(v) {
    const s = v.s;
    if (v.off) return { tone: 'idle', value: words.disabledValue(), note: words.disabledReason(v.off) };
    if (v.held) return { tone: 'blocked', value: words.heldValue(), note: words.heldNote() };
    if (v.phase === 'error') return { tone: 'blocked', value: words.errorValue(), note: words.errorNote(s.error_reason, s.settings.port || s.port), retry: true };
    if (v.phase === 'starting') return { tone: 'idle', value: words.startingValue(), note: '' };
    if (v.phase !== 'running') return { tone: 'idle', value: words.offValue(), note: words.offNote() };
    if (!s.origins.length) return { tone: 'blocked', value: words.noOriginValue(), note: words.noOriginNote() };
    const connected = s.devices.filter((d) => d.connected === true).length;
    return { tone: 'ready', value: words.runningOn(kindsKey(v)), note: words.runningNote(s.devices.length, s.device_limit, connected) };
  }

  function statusLine(v) {
    const i = statusInfo(v);
    return '<div class="settings-page-status remote-set-status" role="status" data-state="' + i.tone + '">'
      + '<span class="settings-page-status-dot" aria-hidden="true"></span>'
      + '<span class="settings-page-status-label">' + esc(words.statusLabel()) + '</span>'
      + '<span class="settings-page-status-value">' + esc(i.value) + '</span>'
      + '<span class="settings-page-status-note">' + esc(i.note) + '</span>'
      + (i.retry ? btn(v, 'retry', words.tryAgain()) : '') + '</div>' + note(v.notes.status);
  }

  function masterRow(v) {
    const checked = Object.hasOwn(v.pending, 'enabled') ? v.pending.enabled : v.s.enabled === true;
    const help = v.held && !v.off ? words.masterHelp() + ' ' + words.forceLocal() : words.masterHelp();
    return row('remoteMaster', words.masterLabel(), help, sw(v, 'remoteMaster', checked, v.held, 'remoteMasterTitle', 'remoteMasterHelp')) + note(v.notes.master);
  }

  // ------------------------------------------------------------------- reach

  function tailscaleInfo(v) {
    const t = v.s.tailscale;
    let key;
    if (!v.running) key = v.phase === 'starting' || v.phase === 'error' ? 'wait' : 'off';
    else if (!t) key = 'wait';
    else key = t.reason ? t.reason : 'ready';
    if (key !== 'ready' && key !== 'off' && key !== 'wait' && !words.tailscaleDetail(key)) key = 'probe_failed';
    const tone = key === 'ready' ? 'ready' : key === 'off' || key === 'wait' ? 'idle' : 'blocked';
    const auto = v.running && Boolean(t) && key !== 'ready';
    const open = v.running && !v.off && (Object.hasOwn(v.folds, 'ts') ? v.folds.ts === true : auto);
    return { key, tone, open, t };
  }

  function tailscaleDetail(v, info) {
    const { t, key } = info;
    const said = words.tailscaleDetail(key);
    let html = said ? '<p class="' + (key === 'funnel_on' ? 'remote-set-warn' : 'remote-set-detail__text') + '">' + esc(said) + '</p>' : '';
    const https = v.s.origins.filter((x) => x.kind === 'tailscale' || x.kind === 'custom');
    for (const o of https) html += codeLine(v, words.phoneOpens(), o.origin);
    if (https.length) html += '<p class="remote-set-detail__text">' + esc(words.onlyJenny()) + '</p>';
    if (t && t.installed && t.running && t.command) html += codeLine(v, words.runOnce(), t.command);
    const typed = Object.hasOwn(v.drafts, 'custom') ? v.drafts.custom : v.s.settings.custom_https_origin;
    html += '<div class="remote-set-detail__line">' + textInput(v, 'remoteCustomOrigin', typed, words.customLabel(), { placeholder: words.customPlaceholder() })
      + btn(v, 'custom-save', words.save()) + '</div>' + note(v.notes.custom)
      + '<div class="remote-set-detail__line">' + btn(v, 'ts-check', words.checkAgain()) + '</div>';
    return '<div class="remote-set-detail" data-remote-detail="ts">' + html + '</div>';
  }

  function lanDetail(v) {
    const lanOrigin = v.s.origins.find((o) => o.kind === 'lan');
    // While a change is saving the picker shows what the person picked, not the old saved value.
    const chosen = setting(v, 'lan_interface') || '';
    const options = [{ value: '', label: words.networkAuto() }].concat(v.lan.map((i) => ({ value: i.address,
      label: i.virtual ? words.networkVirtual(i.name, i.address) : words.networkOption(i.name, i.address) })));
    if (chosen && !options.some((o) => o.value === chosen)) options.push({ value: chosen, label: chosen });
    const pick = inv().selectField({ id: 'remoteLanInterface', ariaLabel: words.networkLabel(), value: chosen, options, disabled: locked(v) || v.busy.has('lan') });
    return '<p class="remote-set-warn" role="note">' + esc(words.wifiWarn()) + '</p>'
      + '<div class="remote-set-detail" data-remote-detail="lan"><div class="remote-set-detail__line">' + pick + '</div>'
      + (lanOrigin ? codeLine(v, words.phoneOpens(), lanOrigin.origin) : '')
      + (words.lanReason(v.s.lan.reason) ? '<p class="remote-set-detail__text">' + esc(words.lanReason(v.s.lan.reason)) + '</p>' : '')
      + '<p class="remote-set-detail__text">' + esc(words.firewall()) + '</p></div>' + note(v.notes.wifi);
  }

  function reachGroup(v) {
    const info = tailscaleInfo(v);
    const state = '<span class="remote-set-state" data-state="' + info.tone + '">' + esc(words.tailscaleState(info.key)) + '</span>';
    const setUp = btn(v, 'ts-setup', info.open ? words.hideDetail() : words.setUp(), { disabled: !v.running, ariaExpanded: info.open });
    const why = lockReason(v);
    const wifiOn = Boolean(setting(v, 'allow_lan'));
    const wifi = row('remoteReachWifi', words.wifiLabel(), words.wifiHelp(), sw(v, 'remoteWifi', wifiOn, why !== '', 'remoteReachWifiTitle', 'remoteReachWifiHelp'), why);
    return group('reach', words.reachHeading(), row('remoteReachTs', words.awayLabel(), words.awayHelp(), state + setUp)
      + (info.open ? tailscaleDetail(v, info) : '') + note(v.notes.reach) + wifi + (wifiOn ? lanDetail(v) : ''));
  }

  // ------------------------------------------------------------------ phones

  const clock = (ms) => new Date(ms).toLocaleTimeString(globalThis.jennyI18n?.tag?.(), { hour: 'numeric', minute: '2-digit' });
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

  // "yesterday, 9:12 PM", "today, 9:12 PM", else the date.
  function whenText(ms, now) {
    const days = Math.round((dayStart(now) - dayStart(ms)) / 86_400_000);
    if (days === 0) return words.dayToday(clock(ms));
    if (days === 1) return words.dayYesterday(clock(ms));
    const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
    return new Date(ms).toLocaleDateString(globalThis.jennyI18n?.tag?.(), sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function factOf(v, d) {
    const sessions = (Array.isArray(d.sessions) ? d.sessions : []).slice().sort((a, b) => (b.last_seen_at || 0) - (a.last_seen_at || 0));
    const via = sessions.length ? words.via(kindOf(v, sessions[0])) : '';
    if (d.connected === true) return words.connectedNow(via);
    if (!(d.last_seen_at > d.created_at)) return words.neverConnected(via);
    return words.lastSeen(whenText(d.last_seen_at, v.now), via);
  }

  // A phone that has no session on an address that exists now can be given one (it is not a new phone).
  function lacksAnAddress(v, d) {
    const seen = new Set((Array.isArray(d.sessions) ? d.sessions : []).map((x) => x.origin));
    return v.s.origins.length >= 2 && v.s.origins.some((o) => !seen.has(o.origin));
  }

  // What renderer-settings-remote-full.js draws with.
  const primitives = { btn, sw, row, note, startReason, whenText };

  function phoneRow(v, d) {
    const label = typeof d.label === 'string' ? d.label : '';
    const fact = '<span class="team-set-person__fact">' + esc(factOf(v, d)) + '</span>';
    const hint = v.notes['device:' + d.device_id];
    const hintHtml = hint ? '<p class="team-set-person__hint" role="status">' + esc(hint) + '</p>' : '';
    if (v.editing === d.device_id) {
      const draft = Object.hasOwn(v.drafts, 'rename') ? v.drafts.rename : label;
      return '<li class="team-set-person" data-device-id="' + esc(d.device_id) + '"><div class="team-set-person__who">'
        + textFieldFn()({ id: 'remoteRenameInput', value: draft, ariaLabel: words.renameField(label), maxLength: LABEL_MAX, disabled: v.off !== '' })
        + fact + '</div><div class="team-set-person__acts">'
        + btn(v, 'device-rename-save', words.save(), { variant: 'primary', deviceId: d.device_id })
        + btn(v, 'device-rename-cancel', words.cancel(), { deviceId: d.device_id }) + '</div>' + hintHtml + full.phoneBlock(v, d, primitives) + '</li>';
    }
    const another = lacksAnAddress(v, d)
      ? btn(v, 'pair-another', words.addAnother(), { variant: 'ghost', deviceId: d.device_id, ariaLabel: words.addAnotherNamed(label), disabled: lockReason(v) !== '' || v.trayHtml !== '' }) : '';
    const rename = btn(v, 'device-rename', words.rename(), { variant: 'ghost', deviceId: d.device_id, ariaLabel: words.renameNamed(label) });
    return '<li class="team-set-person" data-device-id="' + esc(d.device_id) + '"><div class="team-set-person__who"><span class="team-set-person__name" id="' + esc(full.SWITCH + d.device_id) + 'Phone">' + esc(label)
      + '</span>' + fact + '</div><div class="team-set-person__acts">' + another + rename
      + btn(v, 'device-remove', words.remove(), { deviceId: d.device_id, ariaLabel: words.removeNamed(label) }) + '</div>' + hintHtml
      + full.phoneBlock(v, d, primitives) + '</li>';
  }

  // Add a phone's reason, in the order the page gives: off, held, no address, five phones.
  function addReason(v) {
    const why = startReason(v);
    if (why) return why;
    if (!v.s.origins.length) return words.addNoOrigin();
    return v.s.devices.length >= v.s.device_limit ? words.addFull() : '';
  }

  function forgetBlock(v) {
    const ask = v.confirmAll
      ? '<div class="team-set-confirm" role="group" data-remote-confirm aria-label="' + esc(words.forgetLabel()) + '"><p>' + esc(words.forgetConfirm()) + '</p><div class="team-set-inline">'
        + btn(v, 'forget-confirm', words.forgetButton(), { variant: 'danger' }) + btn(v, 'forget-cancel', words.keepThem()) + '</div></div>' : '';
    return row('remoteForget', words.forgetLabel(), words.forgetHelp(), btn(v, 'forget-open', words.forgetButton(), { variant: 'danger', disabled: v.confirmAll })) + ask + note(v.notes.forget);
  }

  function phonesGroup(v) {
    const devices = v.s.devices;
    const why = addReason(v);
    const open = v.trayHtml !== '';
    const add = row('remotePair', words.addLabel(), words.addHelp(), open ? btn(v, 'pair-toggle', words.cancel())
      : btn(v, 'pair-toggle', words.addLabel(), { variant: 'primary', disabled: why !== '' }), open ? '' : why);
    const list = devices.length ? '<ul class="team-set-list" data-remote-devices>' + devices.map((d) => phoneRow(v, d)).join('') + '</ul>'
      : '<p class="settings-group-copy">' + esc(words.noPhones()) + '</p>';
    return group('phones', words.phonesHeading(), add + v.trayHtml + note(v.notes.add) + list + note(v.notes.phones) + (devices.length ? forgetBlock(v) : '') + full.logFold(v, primitives),
      words.phonesCount(devices.length, v.s.device_limit));
  }

  // -------------------------------------------------------------------- away

  function hookFold(v, why) {
    // The saved address is never sent to this page (JB-238): only where it points, shown as the placeholder.
    const url = Object.hasOwn(v.drafts, 'hookUrl') ? v.drafts.hookUrl : '';
    const urlHint = v.s.has_webhook_url ? words.hookAddressSaved(v.s.webhook_url_display || '') : words.hookAddressPlaceholder();
    const lock = why !== '';
    const on = row('remoteWebhookOn', words.hookOn(), '', sw(v, 'remoteWebhookOn', setting(v, 'webhook_enabled'), lock, 'remoteWebhookOnTitle', 'remoteWebhookOnHelp'), why);
    const fields = '<div class="remote-set-detail"><div class="remote-set-detail__line">'
      + textInput(v, 'remoteWebhookUrl', url, words.hookAddress(), { placeholder: urlHint, maxLength: 512, disabled: lock })
      + textInput(v, 'remoteWebhookToken', '', words.hookToken(), { placeholder: v.s.has_webhook_token ? words.hookTokenSaved() : words.hookTokenOptional(), maxLength: 256, type: 'password', disabled: lock })
      + btn(v, 'hook-save', words.save(), { disabled: lock })
      + (v.s.has_webhook_url ? btn(v, 'hook-clear-url', words.hookRemoveAddress(), { disabled: lock }) : '')
      + (v.s.has_webhook_token ? btn(v, 'hook-clear', words.hookRemoveToken(), { disabled: lock }) : '') + '</div>'
      + '<span>' + esc(words.hookNote()) + '</span></div>';
    return '<details class="settings-fold inv-disclosure" data-remote-fold="hook"' + (v.folds.hook ? ' open' : '') + '><summary data-remote-summary="hook">' + esc(words.hookSummary()) + '</summary>'
      + on + fields + note(v.notes.hook) + '</details>';
  }

  function awayGroup(v) {
    const why = lockReason(v);
    const pick = inv().selectField({ id: 'remoteKeepAwake', ariaLabel: words.awakeLabel(), value: setting(v, 'keep_awake') || 'off', disabled: locked(v) || v.busy.has('remoteKeepAwake'),
      options: [{ value: 'off', label: words.awakeNever() }, { value: 'plugged_in', label: words.awakePluggedIn() }, { value: 'always', label: words.awakeAlways() }] });
    const awake = row('remoteAwake', words.awakeLabel(), words.awakeHelp(), pick, why, 'settings-field--fit-select');
    const noTray = v.s.tray.reason === 'unavailable';
    const trayWhy = noTray ? words.trayUnavailable() : why;
    const tray = row('remoteTray', words.trayLabel(), words.trayHelp(), sw(v, 'remoteTray', setting(v, 'keep_in_tray'), noTray || why !== '', 'remoteTrayTitle', 'remoteTrayHelp'), trayWhy);
    const files = row('remoteFiles', words.filesLabel(), words.filesHelp(), sw(v, 'remoteFiles', setting(v, 'files_enabled'), why !== '', 'remoteFilesTitle', 'remoteFilesHelp'), why);
    const wifiOnly = v.s.origins.length > 0 && v.s.origins.every((o) => o.kind === 'lan');
    const pushOn = Boolean(setting(v, 'push_enabled'));
    const alerts = row('remoteAlerts', words.alertsLabel(), wifiOnly ? words.alertsNeedTailscale() : words.alertsHelp(),
      sw(v, 'remoteAlerts', pushOn, why !== '', 'remoteAlertsTitle', 'remoteAlertsHelp'), why);
    const under = pushOn && !v.off ? '<div class="remote-set-detail"><div class="remote-set-detail__line"><span>' + esc(words.alertsEach()) + '</span>'
      + btn(v, 'alert-test', words.testAlert(), { disabled: why !== '' || !v.running }) + '</div></div>' : '';
    return group('away', words.awayHeading(), awake + note(v.notes.awake) + tray + note(v.notes.tray) + files + note(v.notes.files) + alerts + under + note(v.notes.alerts) + hookFold(v, why));
  }

  // ---------------------------------------------------------------- advanced

  // One fold, closed until opened, at the foot of the page. The port is the only thing in it.
  function advancedFold(v) {
    const typed = Object.hasOwn(v.drafts, 'port') ? v.drafts.port : v.s.settings.port;
    const control = textFieldFn()({ id: 'remotePortInput', type: 'number', min: PORT_LIMITS.min, max: PORT_LIMITS.max, step: 1,
      value: typed === undefined || typed === null ? '' : String(typed), ariaLabel: words.portLabel(), disabled: v.off !== '' })
      + btn(v, 'port-save', words.save());
    return '<details class="settings-fold inv-disclosure" data-remote-fold="advanced"' + (v.folds.advanced ? ' open' : '') + '><summary data-remote-summary="advanced">'
      + esc(words.advancedSummary()) + '</summary>' + row('remotePort', words.portLabel(), words.portHelp(), control) + note(v.notes.port) + '</details>';
  }

  // -------------------------------------------------------------------- page

  function page(v) {
    return '<div class="settings-card-header"><h3>' + esc(words.heading()) + '</h3></div><p class="settings-copy">' + esc(words.intro()) + '</p>'
      + statusLine(v) + masterRow(v) + reachGroup(v) + phonesGroup(v) + awayGroup(v) + advancedFold(v);
  }

  // Where focus was, as a selector that outlives a redraw.
  const FOCUS_ATTRS = ['data-remote-action', 'data-device-id', 'data-inv-toggle', 'data-value', 'data-remote-summary', 'data-remote-code'];
  function focusSelector(el) {
    const own = FOCUS_ATTRS.filter((name) => el.hasAttribute(name)).map((name) => '[' + name + '="' + String(el.getAttribute(name)).replace(/["\\]/g, '\\$&') + '"]').join('');
    return own ? el.localName + own : '';
  }

  // Remembers the focused control (and a text field's selection) inside `target`; the function it returns puts focus back
  // after `target.innerHTML` was rewritten.
  function keepFocus(target) {
    const doc = target.ownerDocument;
    const active = doc && doc.activeElement && target.contains(doc.activeElement) ? doc.activeElement : null;
    if (!active) return () => {};
    const id = active.id;
    const selector = id ? '' : focusSelector(active);
    const selection = typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    return () => {
      const again = id ? doc.getElementById(id) : selector ? target.querySelector(selector) : null;
      if (!again || typeof again.focus !== 'function') return;
      again.focus({ preventScroll: true });
      if (selection && typeof again.setSelectionRange === 'function') { try { again.setSelectionRange(selection[0], selection[1]); } catch (_error) { /* not a text field */ } }
    };
  }

  // Shown until the first answer: the heading and one line, so a wrong state never flashes.
  function loading() {
    return '<div class="settings-card-header"><h3>' + esc(words.heading()) + '</h3></div><p class="settings-copy" role="status">' + esc(words.loading()) + '</p>';
  }

  return { vm, page, loading, normalize, keepFocus, addReason, kindOf, MAX_PHONES, PORT_LIMITS, LABEL_MAX };
});
