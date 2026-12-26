/* renderer/shell/renderer-remote-watch.js - Remote Control on the title bar (row 229 C7 and C8, UMD, lazy).

   Loaded after startup (never a boot script). One plain getState() (never { detail: true }, so a Remote Control that
   is off loads nothing in main), then the remote.onState pushes. It keeps the last snapshot and does two things with it:
   - rowHtml(): the health popover's "Phones" row ("N connected · first name", or "None connected", and a Manage link
     that opens Settings at the remote section). '' unless Remote Control is on. A pushed change replaces an open row in
     place. The facts module reads the live instance (globalThis.rendererRemoteWatchLive) while it builds the popover.
   - the "added" toast, raised when a push holds a device id the previous snapshot did not. Never for the first
     snapshot, never for a removal. A new log line saying a phone turned on Full Auto, opened a terminal or let Jenny use the
     browser or this PC (row 277) gets a toast that ends it.
   A phone's label is untrusted text: it is a jt() parameter and escaped, never markup. A missing bridge, a refused or
   throwing getState leaves it inert. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-health-pill-facts'), require('../inventory/action-button'));
    return;
  }
  root.rendererRemoteWatch = factory(root.stringUtils, root.rendererHealthPillFacts, root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, facts, actionButtonModule) {
  'use strict';
  const fallbackJt = function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jt = function (k, d, p) { return ((globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || fallbackJt)(k, d, p); };
  const jtn = function (k, count, params, one, other) {
    const tn = globalThis.jennyI18n && globalThis.jennyI18n.tn;
    return tn ? tn(k, count, params, one, other) : jt.call(null, k, count === 1 ? one : other, params); // .call: the ledger reads literal keys only
  };

  const escapeHtml = stringUtils.escapeHtml;
  const LIVE = 'rendererRemoteWatchLive';
  const NAME_MAX = 80;

  function createRemoteWatch({ bridge, primaryChat, showToastMessage, openSettingsSection, documentRef, closePopover } = {}) {
    let last = null; // the last snapshot seen; null until the first one
    let known = null; // its device ids; null until the first snapshot (that one never toasts)
    let unsubscribe = null;
    let listening = false;
    let started = false;
    let logSeen = null; // when the newest known log line was written; null until the first snapshot with a log
    let version = 0; // a getState answer older than a push is dropped

    const devicesOf = (snapshot) => (snapshot && Array.isArray(snapshot.devices)
      ? snapshot.devices.filter((entry) => entry && typeof entry === 'object' && typeof entry.device_id === 'string')
      : []);
    const nameOf = (entry) => String(entry.label || '').trim().slice(0, NAME_MAX) || jt('remote.phones.unnamed', 'A phone');

    function manageLink() {
      const make = facts.resolvePrimitive('actionButton', 'inventoryActionButton', actionButtonModule);
      return make
        ? make({ plain: true, className: 'workbench-health-popover-link', label: jt('remote.phones.manage', 'Manage'), dataset: { 'remote-manage': 'open' } })
        : '';
    }

    function rowHtml() {
      if (!last || last.enabled !== true) return '';
      const connected = devicesOf(last).filter((entry) => entry.connected === true);
      const text = connected.length > 0
        ? jtn('remote.phones.connected', connected.length, { count: connected.length, name: nameOf(connected[0]) }, '{count} connected · {name}', '{count} connected · {name}')
        : jt('remote.phones.none', 'None connected');
      const row = facts.buildPopoverRow(jt('remote.phones.label', 'Phones'), escapeHtml(text) + ' ' + manageLink());
      return row.replace('<div class="workbench-health-popover-row">', '<div class="workbench-health-popover-row" data-remote-phones="true">');
    }

    // An open popover: the row is replaced where it stands (or dropped when Remote Control went off).
    function repaint() {
      if (!documentRef || typeof documentRef.querySelectorAll !== 'function') return;
      const present = Array.from(documentRef.querySelectorAll('[data-remote-phones]'));
      if (present.length === 0) return;
      const html = rowHtml();
      if (html) present[0].insertAdjacentHTML('beforebegin', html);
      present.forEach((node) => node.remove());
    }

    function toastFor(entry) {
      if (typeof showToastMessage !== 'function') return;
      const id = entry.device_id;
      const onClick = () => {
        try {
          const done = bridge.revokeDevice({ device_id: id });
          return done && typeof done.catch === 'function' ? done.catch(() => null) : done;
        } catch (_error) { return null; }
      };
      try {
        showToastMessage(jt('remote.toast.added', '{name} was added and can now use Jenny.', { name: nameOf(entry) }), {
          title: jt('remote.toast.eyebrow', 'Remote Control'),
          tone: 'success',
          dedupeKey: 'remote-paired-' + id,
          actions: [{ id: 'remote-remove-phone', label: jt('remote.toast.remove', 'Remove it'), onClick }],
        });
      } catch (_error) { /* a toast is a courtesy */ }
    }

    // Something a phone turned on that goes on by itself: the person at this PC hears it at once and can end it here.
    function warnToast(message, dedupeKey, id, label, end) {
      if (typeof showToastMessage !== 'function') return;
      const onClick = () => Promise.resolve().then(end).catch(() => null);
      try {
        showToastMessage(message, { title: jt('remote.toast.eyebrow', 'Remote Control'), tone: 'warning', dedupeKey, actions: [{ id, label, onClick }] });
      } catch (_error) { /* a toast is a courtesy */ }
    }

    const fullAutoToast = (entry) => warnToast(
      jt('remote.toast.fullAuto', '{name} turned on Full Auto in the Jenny chat.', { name: nameOf(entry) }), 'remote-full-auto',
      'remote-stop-full-auto', jt('remote.toast.turnOff', 'Turn it off'), () => primaryChat && primaryChat.disarmFullAuto && primaryChat.disarmFullAuto({ schema_version: 1 }),
    );
    const terminalToast = (entry) => warnToast(
      jt('remote.toast.terminal', '{name} opened a terminal on this PC.', { name: nameOf(entry) }), 'remote-terminal-' + entry.device_id,
      'remote-end-terminal', jt('remote.toast.endTerminal', 'End it'), () => bridge.setFullControl({ device_id: entry.device_id, step: 'end_terminal' }),
    );

    const pcToolsToast = (entry) => warnToast(
      jt('remote.toast.pcTools', '{name} let Jenny use the browser or this PC.', { name: nameOf(entry) }), 'remote-pc-tools-' + entry.device_id,
      'remote-stop-pc-tools', jt('remote.toast.stopPcTools', 'Stop it'), () => bridge.setFullControl({ device_id: entry.device_id, step: 'end_pc_tools' }),
    );

    function followLog(snapshot) {
      const log = snapshot.full_control && Array.isArray(snapshot.full_control.log) ? snapshot.full_control.log : null;
      if (!log) return;
      const since = logSeen;
      logSeen = log.reduce((newest, entry) => Math.max(newest, Number(entry.at) || 0), since || 0);
      if (since === null) return;
      const fresh = log.filter((entry) => entry.at > since);
      const armed = fresh.find((entry) => entry.action === 'full_auto_arm');
      if (armed) fullAutoToast(armed);
      fresh.filter((entry) => entry.action === 'terminal_open').forEach(terminalToast);
      fresh.filter((entry) => entry.action === 'pc_tools').forEach(pcToolsToast);
    }

    function apply(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return;
      const devices = devicesOf(snapshot);
      // An idle Remote Control answers without a device list, and so does a secure store that is not ready: neither says
      // which phones exist, so neither counts as "the snapshot before" (or every paired phone would toast as new).
      const listed = snapshot.loaded === true && snapshot.secure_store_ready !== false;
      const fresh = known === null || !listed ? [] : devices.filter((entry) => !known.has(entry.device_id));
      if (listed) known = new Set(devices.map((entry) => entry.device_id));
      last = snapshot;
      repaint();
      fresh.forEach(toastFor);
      followLog(snapshot);
    }

    function onClick(event) {
      const target = event && event.target;
      const link = target && typeof target.closest === 'function' ? target.closest('[data-remote-manage]') : null;
      if (!link) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      try { if (typeof closePopover === 'function') closePopover(); } catch (_error) { /* best effort */ }
      if (typeof openSettingsSection === 'function') openSettingsSection('remote');
    }

    function start() {
      if (started || !bridge || typeof bridge.getState !== 'function') return Promise.resolve();
      started = true;
      globalThis[LIVE] = api;
      const mine = version;
      let asked;
      try { asked = Promise.resolve(bridge.getState()); } catch (_error) { asked = Promise.resolve(null); }
      if (typeof bridge.onState === 'function') {
        try {
          const off = bridge.onState((snapshot) => { version += 1; apply(snapshot); });
          if (typeof off === 'function') unsubscribe = off;
        } catch (_error) { /* a push is optional */ }
      }
      if (documentRef && typeof documentRef.addEventListener === 'function') {
        documentRef.addEventListener('click', onClick);
        listening = true;
      }
      return asked.then((answer) => {
        if (started && version === mine && answer && answer.ok === true) apply(answer.state);
      }, () => null);
    }

    function stop() {
      if (!started) return;
      started = false;
      if (unsubscribe) { try { unsubscribe(); } catch (_error) { /* gone */ } unsubscribe = null; }
      if (listening) { documentRef.removeEventListener('click', onClick); listening = false; }
      if (globalThis[LIVE] === api) delete globalThis[LIVE];
    }

    const api = { start, stop, snapshot: () => last, rowHtml };
    return api;
  }

  return { createRemoteWatch };
});
