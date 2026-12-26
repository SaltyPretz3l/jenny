/* Settings > Remote Control (row 229): the page's state, events and lifecycle. The markup is renderer-settings-remote-view.js,
 * the sentences are renderer-settings-remote-strings.js, the pairing tray is renderer-settings-remote-pairing.js, Full control's
 * rows and countdown are renderer-settings-remote-full.js. This file is loaded on the first open of the section (renderer-settings-utils.js `syncRemoteSettingsSection`); nothing here runs
 * before then. Opening reads `remote.getState({ detail: true })` once and subscribes `remote.onState`; leaving (or the
 * renderer's disposal) unsubscribes, stops the countdown and drops any code on screen. Every call that fails puts one
 * plain sentence in its row. A redraw keeps the focused control and any text typed but not saved. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-remote-strings'), require('./renderer-settings-remote-view'), require('./renderer-settings-remote-pairing'),
      require('./renderer-settings-remote-full'));
    return;
  }
  root.rendererSettingsRemoteSection = factory(root.rendererSettingsRemoteStrings, root.rendererSettingsRemoteView, root.rendererSettingsRemotePairing, root.rendererSettingsRemoteFull);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, view, pairing, full) {
  'use strict';

  const COPIED_MS = 1500;
  // A switch: the settings key it writes and the row whose sentence a failure goes to.
  const TOGGLES = {
    remoteMaster: ['enabled', 'master'], remoteWifi: ['allow_lan', 'wifi'], remoteTray: ['keep_in_tray', 'tray'],
    remoteAlerts: ['push_enabled', 'alerts'], remoteWebhookOn: ['webhook_enabled', 'hook'], remoteFiles: ['files_enabled', 'files'],
  };

  function freshLive() {
    return { pending: {}, busy: new Set(), notes: {}, drafts: {}, folds: {}, editing: '', confirmAll: false, lan: [], lanAsked: false, copied: '' };
  }

  let live = freshLive();
  let container = null;
  let mount = null;
  let win = null;
  let bridge = null;
  let snap = null;
  let off = '';
  let loaded = false;
  let lastHtml = null;
  let tray = null;
  let countdown = null;
  let unsubscribe = null;
  let copyTimer = null;
  const removeListeners = [];
  let now = Date.now;
  let clipboard = null;

  const alive = (s) => s === live && container !== null;
  const q = (selector) => (mount ? mount.querySelector(selector) : null);
  const fieldValue = (id) => { const el = q('#' + id); return el ? String(el.value || '') : ''; };

  // ---------------------------------------------------------------- render

  function currentVm() {
    return view.vm(snap, { ...live, tray: { html: tray ? tray.html() : '' } }, off, now());
  }

  // Writes the page only when its markup changed, so an idle push keeps an open select and the focus. The token field's
  // text is kept by the field alone, across the rewrite.
  function render(force = false) {
    if (!mount) return;
    const html = loaded ? view.page(currentVm()) : view.loading();
    if (force || html !== lastHtml) {
      const refocus = view.keepFocus(mount);
      const token = fieldValue('remoteWebhookToken');
      mount.innerHTML = html;
      const field = q('#remoteWebhookToken');
      if (field && token) field.value = token;
      lastHtml = html;
      refocus();
    }
    if (tray) tray.after();
    if (countdown) countdown.after();
    ensureNetworks();
  }

  // The network picker is fed once per visit, when Home Wi-Fi shows.
  function ensureNetworks() {
    const wanted = loaded && !off && snap && (Object.hasOwn(live.pending, 'allow_lan') ? live.pending.allow_lan : snap.settings && snap.settings.allow_lan);
    if (!wanted || live.lanAsked || !bridge || typeof bridge.listLanInterfaces !== 'function') return;
    const s = live;
    s.lanAsked = true;
    Promise.resolve(bridge.listLanInterfaces()).then((answer) => {
      if (!alive(s) || !answer || answer.ok !== true || !Array.isArray(answer.interfaces)) return;
      s.lan = answer.interfaces.filter((i) => i && typeof i.address === 'string');
      render();
    }, () => {});
  }

  function focusAdd() {
    if (!container) return;
    const doc = mount && mount.ownerDocument;
    const active = doc && doc.activeElement;
    // A person typing in another field keeps their place; otherwise focus goes back to Add a phone.
    if (active && active !== doc.body && active.getAttribute('data-remote-action') !== 'pair-toggle') return;
    const button = q('[data-remote-action="pair-toggle"]');
    if (button && !button.disabled) button.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------- calls

  // One call per key at a time; a failure puts its sentence in `noteKey`, and the state it answers with is the page's state.
  async function run(key, noteKey, task, { settle = null, context = {} } = {}) {
    const s = live;
    if (s.busy.has(key)) return null;
    s.busy.add(key);
    s.notes[noteKey] = '';
    // The control is drawn disabled while its call is out, which drops keyboard focus; it gets it back afterwards.
    const refocus = mount ? view.keepFocus(mount) : () => {};
    render();
    let answer;
    try { answer = await task(); } catch (_error) { answer = null; }
    if (!alive(s)) return null;
    s.busy.delete(key);
    if (settle) settle(s);
    const ok = Boolean(answer && answer.ok === true);
    if (ok && answer.state && typeof answer.state === 'object') snap = answer.state;
    if (!ok) s.notes[noteKey] = words.failure(answer, context);
    render();
    const doc = mount && mount.ownerDocument;
    if (doc && (!doc.activeElement || doc.activeElement === doc.body)) refocus();
    return ok ? answer : null;
  }

  function setSetting(id, key, noteKey, value, context) {
    if (live.busy.has(id)) return Promise.resolve(null);
    live.pending[key] = value;
    if (key === 'allow_lan' && value) live.lanAsked = false;
    return run(id, noteKey, () => bridge.updateSettings({ [key]: value }), { settle: (s) => { delete s.pending[key]; }, context });
  }

  function flip(id) {
    const [key, noteKey] = TOGGLES[id];
    const was = Object.hasOwn(live.pending, key) ? live.pending[key] : Boolean(snap && snap.settings && snap.settings[key]);
    return setSetting(id, key, noteKey, !was);
  }

  async function saveCustom() {
    const typed = fieldValue('remoteCustomOrigin').trim();
    const answer = await run('custom-save', 'custom', () => bridge.updateSettings({ custom_https_origin: typed }), { context: { origin: 'custom' } });
    if (!answer) return;
    // An address the service turned into nothing was not an https address: it stays in the field with the sentence.
    if (typed && snap && snap.settings && !snap.settings.custom_https_origin) live.notes.custom = words.notHttps();
    else delete live.drafts.custom;
    render(true);
  }

  async function saveHook() {
    const url = fieldValue('remoteWebhookUrl').trim();
    const token = fieldValue('remoteWebhookToken');
    const done = (answer) => answer !== null;
    let ok = true;
    // The saved address never reaches this page, so a blank field means "keep it"; Remove address clears it.
    if (url) ok = done(await run('hook-save', 'hook', () => bridge.updateSettings({ webhook_url: url })));
    if (ok && token) ok = done(await run('hook-save', 'hook', () => bridge.setWebhookToken({ token })));
    if (!ok) return;
    delete live.drafts.hookUrl;
    const field = q('#remoteWebhookToken');
    if (field) field.value = '';
    live.notes.hook = words.hookSaved();
    render(true);
  }

  async function removeDevice(deviceId) {
    const answer = await run('device-remove' + deviceId, 'device:' + deviceId, () => bridge.revokeDevice({ device_id: deviceId }));
    if (answer) { live.notes.phones = words.removedHint(); render(); }
  }

  // Rename (desktop only): one phone's name is a field at a time. The typed text lives in drafts.rename, so a redraw keeps it.
  const renameButton = (deviceId) => q('[data-remote-action="device-rename"][data-device-id="' + deviceId + '"]');

  function startRename(deviceId) {
    if (live.editing) live.notes['device:' + live.editing] = '';
    live.editing = deviceId;
    delete live.drafts.rename;
    live.notes['device:' + deviceId] = '';
    render();
    const field = q('#remoteRenameInput');
    if (field) { field.focus({ preventScroll: true }); if (typeof field.select === 'function') field.select(); }
  }

  function stopRename(deviceId) {
    live.editing = '';
    delete live.drafts.rename;
    live.notes['device:' + deviceId] = '';
    render();
    const button = renameButton(deviceId);
    if (button && !button.disabled) button.focus({ preventScroll: true });
  }

  async function saveRename(deviceId) {
    const label = fieldValue('remoteRenameInput').trim();
    if (!label) {
      live.notes['device:' + deviceId] = words.renameFailed();
      render();
      return;
    }
    const answer = await run('device-rename-save' + deviceId, 'device:' + deviceId, () => bridge.renameDevice({ device_id: deviceId, label }), { context: { rename: true } });
    if (answer) stopRename(deviceId);
  }

  async function savePort() {
    const typed = fieldValue('remotePortInput').trim();
    const { min, max } = view.PORT_LIMITS;
    if (!/^\d+$/.test(typed) || Number(typed) < min || Number(typed) > max) {
      live.notes.port = words.portRange(min, max);
      render();
      return;
    }
    const answer = await run('port-save', 'port', () => bridge.updateSettings({ port: Number(typed) }));
    if (!answer) return;
    delete live.drafts.port;
    live.notes.port = words.portSaved();
    render(true);
  }

  function copy(text) {
    const s = live;
    if (!text || typeof clipboard !== 'function') return;
    Promise.resolve(clipboard(text)).then(() => {
      if (!alive(s)) return;
      s.copied = text;
      render();
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copyTimer = null; if (alive(s)) { s.copied = ''; render(); } }, COPIED_MS);
    }, () => {});
  }

  function toggleSetUp() {
    live.folds.ts = !q('[data-remote-detail="ts"]');
    render();
  }

  function askForgetAll(open) {
    live.confirmAll = open;
    render();
    const button = q(open ? '[data-remote-action="forget-cancel"]' : '[data-remote-action="forget-open"]');
    if (button && !button.disabled) button.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------- Full control

  const setFull = (key, deviceId, step, code) => run(key, 'full:' + deviceId,
    () => bridge.setFullControl({ device_id: deviceId, step, ...(code ? { code } : {}) }));
  const phoneOf = (deviceId) => view.normalize(snap).devices.find((d) => d.device_id === deviceId) || {};

  // A tray's own button goes with the tray; the keyboard lands back on that phone's switch.
  function focusSwitch(deviceId) {
    const doc = mount && mount.ownerDocument;
    if (!doc || (doc.activeElement && doc.activeElement !== doc.body)) return;
    const el = q('#' + full.SWITCH + deviceId);
    if (el && !el.disabled) el.focus({ preventScroll: true });
  }

  function flipFull(deviceId) {
    const setup = full.openSetup(snap, now());
    const step = phoneOf(deviceId).full_control ? 'remove' : setup && setup.device_id === deviceId ? 'cancel' : 'open';
    return setFull(full.SWITCH + deviceId, deviceId, step);
  }

  async function cancelFull(deviceId) {
    if (await setFull('full-cancel' + deviceId, deviceId, 'cancel')) focusSwitch(deviceId);
  }

  async function confirmFull(deviceId, code) {
    if (!await setFull('full-confirm' + deviceId, deviceId, 'confirm', code)) return;
    live.notes['full:' + deviceId] = words.fullOn(phoneOf(deviceId).label || '');
    render();
    focusSwitch(deviceId);
  }

  // ---------------------------------------------------------------- events

  const ACTIONS = {
    retry: () => setSetting('retry', 'enabled', 'status', true),
    'ts-setup': toggleSetUp,
    'ts-check': () => run('ts-check', 'reach', () => bridge.probeTailscale()),
    'custom-save': saveCustom,
    'pair-toggle': () => tray.toggle(),
    'forget-open': () => askForgetAll(true),
    'forget-cancel': () => askForgetAll(false),
    'forget-confirm': async () => {
      const answer = await run('forget-confirm', 'forget', () => bridge.forgetAll());
      if (answer) { live.confirmAll = false; live.notes.phones = words.removedAllHint(); render(); focusAdd(); }
    },
    'alert-test': async () => {
      const answer = await run('alert-test', 'alerts', () => bridge.sendTestAlert());
      if (answer) { const r = answer.result || {}; live.notes.alerts = words.testSent(Number(r.push) || 0, r.webhook === true); render(); }
    },
    'hook-save': saveHook,
    'port-save': savePort,
    'hook-clear-url': async () => {
      const answer = await run('hook-clear-url', 'hook', () => bridge.updateSettings({ webhook_url: '' }));
      if (answer) { delete live.drafts.hookUrl; live.notes.hook = words.hookAddressRemoved(); render(true); }
    },
    'hook-clear': async () => {
      const answer = await run('hook-clear', 'hook', () => bridge.setWebhookToken({ token: null }));
      if (answer) { live.notes.hook = words.hookTokenRemoved(); render(); }
    },
  };

  function onClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function' || !bridge || off) return;
    const track = target.closest('[data-inv-toggle]');
    if (track) {
      const id = track.getAttribute('data-inv-toggle') || '';
      if (!track.disabled && (TOGGLES[id] || id.startsWith(full.SWITCH))) {
        void (TOGGLES[id] ? flip(id) : flipFull(id.slice(full.SWITCH.length)));
        render(true); // the shared switch handler flips the node it was given; the page draws the state
      }
      return;
    }
    const segment = target.closest('[data-inv-segmented="remotePairOrigin"] [data-value]');
    if (segment) { if (!segment.disabled) void tray.choose(segment.getAttribute('data-value')); return; }
    const button = target.closest('[data-remote-action]');
    if (!button || button.disabled) return;
    const name = button.getAttribute('data-remote-action');
    const deviceId = button.getAttribute('data-device-id');
    if (name === 'copy') copy(button.getAttribute('data-remote-copy'));
    else if (name === 'device-remove') void removeDevice(deviceId);
    else if (name === 'device-rename') startRename(deviceId);
    else if (name === 'device-rename-save') void saveRename(deviceId);
    else if (name === 'device-rename-cancel') stopRename(deviceId);
    else if (name === 'pair-another') void tray.another(deviceId);
    else if (name === 'full-cancel') void cancelFull(deviceId);
    else if (name === 'full-confirm') void confirmFull(deviceId, button.getAttribute('data-remote-code'));
    else if (ACTIONS[name]) void ACTIONS[name]();
  }

  function onInput(event) {
    const id = event.target && event.target.id;
    if (id === 'remoteCustomOrigin') live.drafts.custom = String(event.target.value || '');
    else if (id === 'remoteWebhookUrl') live.drafts.hookUrl = String(event.target.value || '');
    else if (id === 'remoteRenameInput') live.drafts.rename = String(event.target.value || '');
    else if (id === 'remotePortInput') live.drafts.port = String(event.target.value || '');
  }

  function onChange(event) {
    if (!bridge || off || !event.target) return;
    const { id, value } = event.target;
    if (id === 'remoteLanInterface') void setSetting('lan', 'lan_interface', 'wifi', value || null);
    else if (id === 'remoteKeepAwake') void setSetting(id, 'keep_awake', 'awake', value);
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      if (event.target && event.target.id === 'remoteRenameInput' && live.editing) { event.stopPropagation(); stopRename(live.editing); return; }
      const set = event.target && event.target.closest && event.target.closest('[data-remote-full-tray]');
      if (set) { event.stopPropagation(); void cancelFull(set.getAttribute('data-remote-full-tray')); return; }
      if (tray && tray.isOpen()) { event.stopPropagation(); void tray.cancel(); } else if (live.confirmAll) { event.stopPropagation(); askForgetAll(false); }
      return;
    }
    const id = event.target && event.target.id;
    const submit = { remoteCustomOrigin: 'custom-save', remoteWebhookUrl: 'hook-save', remoteWebhookToken: 'hook-save', remoteRenameInput: 'device-rename-save', remotePortInput: 'port-save' }[id];
    if (event.key === 'Enter' && submit && !event.isComposing) {
      event.preventDefault();
      const go = q('[data-remote-action="' + submit + '"]');
      if (go && !go.disabled) go.click();
    }
  }

  // A fold's own `toggle` (it does not bubble) keeps what the person left open or closed across a redraw.
  function onToggle(event) {
    const el = event.target;
    const name = el && el.tagName === 'DETAILS' ? el.getAttribute('data-remote-fold') : '';
    if (name) live.folds[name] = el.open === true;
  }

  // ------------------------------------------------------------- lifecycle

  function onPush(next) {
    if (!container || !next || typeof next !== 'object' || off) return;
    snap = next;
    loaded = true;
    tray.onSnapshot(snap);
    render();
  }

  function applyFirst(answer) {
    if (loaded) return; // a push already told the page more recently
    if (answer && answer.ok === true && answer.state && typeof answer.state === 'object') {
      snap = answer.state;
    } else {
      off = answer && answer.reason === 'disabled' ? 'flag' : 'bridge';
      if (unsubscribe) { try { unsubscribe(); } catch (_error) { /* gone */ } unsubscribe = null; }
    }
    loaded = true;
    render();
  }

  function showRemoteSection(next, deps = {}) {
    if (!next || typeof next.querySelector !== 'function') return;
    if (next === container) return;
    if (container) leaveRemoteSection();
    container = next;
    mount = next.querySelector('#remoteSettingsMount') || next;
    win = deps.windowRef || (next.ownerDocument && next.ownerDocument.defaultView) || globalThis;
    bridge = deps.remote || (win.jennyShell && win.jennyShell.remote) || null;
    now = typeof deps.now === 'function' ? deps.now : Date.now;
    const write = deps.clipboard || (win.jennyShell && win.jennyShell.clipboard && win.jennyShell.clipboard.writeText);
    clipboard = typeof write === 'function' ? (text) => write(text) : null;
    snap = null;
    off = '';
    loaded = false;
    lastHtml = null;
    const s = live;
    tray = pairing.createTray({
      win, now, timers: deps.timers, getSnap: () => view.normalize(snap), body: () => mount, render: () => render(), focusAdd,
      call: (method, payload) => (bridge && typeof bridge[method] === 'function' ? bridge[method](payload) : Promise.resolve(null)),
      note: (key, text) => { s.notes[key] = text; },
    });
    countdown = full.createCountdown({
      now, clock: pairing.clock, body: () => mount,
      timers: deps.timers || { setInterval: (fn, ms) => win.setInterval(fn, ms), clearInterval: (id) => win.clearInterval(id) },
      expired: (deviceId) => { s.notes['full:' + deviceId] = words.fullClosed(); render(); },
    });
    for (const [type, handler, capture] of [['click', onClick], ['input', onInput], ['change', onChange], ['keydown', onKeydown], ['toggle', onToggle, true]]) {
      container.addEventListener(type, handler, capture === true);
      removeListeners.push(() => next.removeEventListener(type, handler, capture === true));
    }
    render();
    if (!bridge || typeof bridge.getState !== 'function') { off = 'bridge'; loaded = true; render(); return; }
    if (typeof bridge.onState === 'function') {
      const off_ = bridge.onState(onPush);
      if (typeof off_ === 'function') unsubscribe = off_;
    }
    Promise.resolve(bridge.getState({ detail: true })).then((answer) => { if (alive(s)) applyFirst(answer); }, () => { if (alive(s)) applyFirst(null); });
  }

  // Leaving drops everything the page held: the subscription, the timers, a code on screen, drafts, confirms and the markup.
  function leaveRemoteSection() {
    if (!container) return; // called on every Settings pass that is not this page
    if (tray) tray.dispose();
    tray = null;
    if (countdown) countdown.stop();
    countdown = null;
    if (unsubscribe) { try { unsubscribe(); } catch (_error) { /* best effort */ } }
    unsubscribe = null;
    removeListeners.splice(0).forEach((fn) => fn());
    clearTimeout(copyTimer);
    copyTimer = null;
    if (mount) mount.replaceChildren();
    live = freshLive();
    container = null;
    mount = null;
    bridge = null;
    snap = null;
    lastHtml = null;
    loaded = false;
    off = '';
  }

  return { showRemoteSection, leaveRemoteSection, get _live() { return live; } };
});
