/* Settings > Remote Control, Full control (row 277): the row under each phone, its waiting and code trays, the log of what
 * phones did with it, and the one timer a tray needs. The view passes in its own primitives (`h`), so this file loads
 * before it. The set-up and its code come from the service's snapshot; a tray shows only while the set-up is still open. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-remote-strings'));
    return;
  }
  root.rendererSettingsRemoteFull = factory(root.rendererSettingsRemoteStrings);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words) {
  'use strict';

  const esc = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const SWITCH = 'remoteFull-';

  // The open set-up, or null. An expired one is over here even before the PC says so.
  function openSetup(snap, now) {
    const setup = snap && snap.full_control && snap.full_control.setup;
    return setup && setup.expires_at > now ? setup : null;
  }

  function tray(v, deviceId, name, setup, h) {
    const cancel = h.btn(v, 'full-cancel', words.cancel(), { deviceId });
    let body;
    if (setup.step === 'confirm') {
      const code = String(setup.code);
      // The button carries the code drawn above it, so a press never confirms one the owner did not see.
      body = '<p class="remote-set-full__line" role="status"><strong>' + esc(words.fullAsk(name)) + '</strong></p>'
        + '<output class="remote-set-pair__code" aria-label="' + esc(code.split('').join(' ')) + '">' + esc(code.slice(0, 3) + ' ' + code.slice(3)) + '</output>'
        + '<p class="remote-set-pair__wait">' + esc(words.fullWrongCode()) + '</p><div class="remote-set-full__acts">'
        + h.btn(v, 'full-confirm', words.fullYes(), { variant: 'primary', deviceId, code }) + cancel + '</div>';
    } else {
      body = '<p class="remote-set-pair__wait"><strong>' + esc(words.fullOpenOn(name)) + '</strong> <span data-remote-full-left></span></p>'
        + '<div class="remote-set-full__acts">' + cancel + '</div>';
    }
    return '<div class="remote-set-pair remote-set-full-tray" data-remote-full-tray="' + esc(deviceId) + '" data-remote-until="' + Number(setup.expires_at) + '">' + body + '</div>';
  }

  function phoneBlock(v, device, h) {
    const id = device.device_id;
    const setup = openSetup(v.s, v.now);
    const mine = setup && setup.device_id === id ? setup : null;
    const on = Boolean(device.full_control);
    const https = (Array.isArray(device.sessions) ? device.sessions : []).some((s) => String(s.origin).startsWith('https://'));
    // Off (and giving up a set-up) is one tap whatever locks the page; only turning it on is ever greyed.
    const why = on || mine ? '' : h.startReason(v) || (!https ? words.fullNeedsHttps() : setup ? words.fullOtherFirst() : '');
    const key = SWITCH + id;
    const control = h.sw(v, key, on || Boolean(mine), why !== '', key + 'Title ' + key + 'Phone', key + 'Help');
    return '<div class="remote-set-full">' + h.row(key, words.fullLabel(), on ? words.fullHelpOn() : words.fullHelpOff(), control, why)
      + h.note(v.notes['full:' + id]) + (mine ? tray(v, id, typeof device.label === 'string' ? device.label : '', mine, h) : '') + '</div>';
  }

  function logFold(v, h) {
    const log = v.s.full_control && Array.isArray(v.s.full_control.log) ? v.s.full_control.log : [];
    const lines = log.map((entry) => '<li><span>' + esc(h.whenText(entry.at, v.now)) + '</span><span>'
      + esc(words.fullLogLine(String(entry.label || ''), words.fullDid(String(entry.action)))) + '</span></li>').join('');
    return '<details class="settings-fold inv-disclosure" data-remote-fold="log"' + (v.folds.log ? ' open' : '') + '><summary data-remote-summary="log">'
      + esc(words.fullLogSummary()) + '</summary>'
      + (lines ? '<ul class="remote-set-log">' + lines + '</ul>' : '<p class="settings-group-copy">' + esc(words.fullLogNone()) + '</p>') + '</details>';
  }

  // One timer while a tray is on the page. It reads the tray that is drawn, so any redraw without one ends it.
  // deps: now(), timers, body() -> the page's mount, clock(ms) -> "m:ss", expired(deviceId).
  function createCountdown({ now, timers, body, clock, expired }) {
    let timer = null;
    const shown = () => (body() ? body().querySelector('[data-remote-full-tray]') : null);

    function stop() {
      if (timer) timers.clearInterval(timer);
      timer = null;
    }

    function tick() {
      const el = shown();
      if (!el) { stop(); return; }
      const remaining = Number(el.getAttribute('data-remote-until')) - now();
      if (remaining <= 0) { stop(); expired(el.getAttribute('data-remote-full-tray')); return; }
      const left = el.querySelector('[data-remote-full-left]');
      if (left) left.textContent = words.fullWaiting(clock(remaining));
    }

    // After each page write: fill the time at once, then once a second.
    function after() {
      tick();
      if (!timer && shown()) timer = timers.setInterval(tick, 1000);
    }

    return { after, stop };
  }

  return { SWITCH, openSetup, phoneBlock, logFold, createCountdown };
});
