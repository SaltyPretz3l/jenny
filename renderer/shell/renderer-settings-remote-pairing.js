/* Settings > Remote Control: the pairing tray under "Add a phone" (row 229). One tray at most. It holds the pairing
 * address, the 8-character code and the picture only while it is open, in this module's own memory: the page markup
 * carries them while the tray shows and nothing else does. The tray ends on use (a pushed state whose pairing is no
 * longer open, or a phone that was not there before), on expiry, on Cancel and when the page is left; each time the
 * markup, the picture and the code are gone. The countdown text sits in one span a timer rewrites, so the markup does not
 * change every second. The picture is drawn by the Team invite encoder, loaded on first use; where it cannot be drawn
 * the address and the code stand alone, never an error. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-remote-strings'));
    return;
  }
  root.rendererSettingsRemotePairing = factory(root.rendererSettingsRemoteStrings);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words) {
  'use strict';

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const QR_SRC = 'renderer/team/renderer-team-qr.js';
  const MAX_PICTURE_CHARS = 512;
  const RANK = { tailscale: 0, custom: 1, lan: 2 };

  // The Team invite encoder, loaded once on first use. Null where it cannot be had.
  function qrLoader(win) {
    let load = null;
    return function loadQr() {
      if (!load) {
        const ready = () => Boolean(win.jennyTeamQr);
        const loader = win.scriptLoaderUtils;
        const loaded = ready() ? Promise.resolve(true) : Promise.resolve(loader && typeof loader.ensureScript === 'function' ? loader.ensureScript({ src: QR_SRC, isReady: ready }) : false);
        load = loaded.then((ok) => (ok && ready() ? win.jennyTeamQr.ensure() : false)).then((ok) => (ok ? win.jennyTeamQr : null)).catch(() => null)
          .then((qr) => { if (!qr) load = null; return qr; });
      }
      return load;
    };
  }

  const ranked = (origins) => origins.slice().sort((a, b) => (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9));
  // What each phone had when the window opened: how many addresses it has a session on, and when each was last seen.
  const signature = (snap) => new Map((snap.devices || []).map((d) => [d.device_id,
    { count: (d.sessions || []).length, seen: new Map((d.sessions || []).map((x) => [x.origin, x.last_seen_at])) }]));
  // A phone was added: a new phone, a new address, or (for a phone this window was opened for) a fresh session on the address
  // it already had. The service replaces that session on use, which moves its last-seen time and not the count.
  function grew(before, snap, mine) {
    return (snap.devices || []).some((d) => {
      const was = before.get(d.device_id);
      if (!was || (d.sessions || []).length > was.count) return true;
      if (!mine || mine.forDeviceId !== d.device_id || !was.seen.has(mine.origin)) return false;
      return (d.sessions || []).some((x) => x.origin === mine.origin && Number(x.last_seen_at) > Number(was.seen.get(mine.origin)));
    });
  }
  const clock = (ms) => { const secs = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0'); };

  // deps: call(method, payload) -> answer, render(), getSnap(), body() -> the page's mount, note(key, text), focusAdd(),
  // win (the window: the script loader and the encoder come from it), now(), timers ({ setInterval, clearInterval }, else the window's).
  function createTray(deps) {
    const win = deps.win || globalThis;
    const now = deps.now || Date.now;
    const loadQr = qrLoader(win);
    const timers = deps.timers || { setInterval: (fn, ms) => win.setInterval(fn, ms), clearInterval: (id) => win.clearInterval(id) };
    let st = null; // { phase: 'opening' | 'open', origin, forDeviceId, before, pairing, svg } while a tray shows
    let timer = null;

    const inv = () => globalThis.inventory || {};

    function stopTick() {
      if (timer) timers.clearInterval(timer);
      timer = null;
    }

    // Ends the tray: its state, picture and code are dropped, the page is redrawn without them, focus goes back to Add a phone.
    function close(message = '') {
      stopTick();
      st = null;
      if (message) deps.note('add', message);
      deps.render();
      deps.focusAdd();
    }

    function tick() {
      const left = st && st.phase === 'open' && deps.body() ? deps.body().querySelector('[data-remote-left]') : null;
      if (!left) { stopTick(); return; }
      const remaining = st.pairing.expiresAt - now();
      if (remaining <= 0) {
        // The window has ended on its own; close it in the service too in case its own clock is a moment behind.
        void Promise.resolve(deps.call('closePairing')).catch(() => null);
        close(words.pairEnded());
        return;
      }
      left.textContent = words.pairLeft(clock(remaining));
    }

    // After each page write: fill the countdown at once, and keep it ticking once a second while the tray shows.
    function after() {
      if (!st || st.phase !== 'open') { stopTick(); return; }
      tick();
      if (st && !timer) timer = timers.setInterval(tick, 1000);
    }

    async function draw(url, mine) {
      if (url.length > MAX_PICTURE_CHARS) return;
      try {
        const qr = await loadQr();
        if (!qr || st !== mine) return;
        mine.svg = qr.drawInvite(url, { label: words.pairPictureLabel() }).svg;
      } catch (_error) {
        mine.svg = '';
      }
      if (st === mine) deps.render();
    }

    async function begin(origin, forDeviceId) {
      const mine = { phase: 'opening', origin, forDeviceId, before: signature(deps.getSnap()), pairing: null, svg: '' };
      st = mine;
      stopTick();
      deps.note('add', '');
      deps.render();
      let answer;
      try {
        answer = await deps.call('openPairing', { origin, ...(forDeviceId ? { for_device_id: forDeviceId } : {}) });
      } catch (_error) {
        answer = null;
      }
      const p = answer && answer.ok === true && answer.pairing;
      if (st !== mine) { // cancelled or left while the call was out: a window it opened is closed again
        if (p && !st) void Promise.resolve(deps.call('closePairing')).catch(() => null);
        return;
      }
      if (!p || typeof p.code !== 'string' || typeof p.url !== 'string') {
        close(words.failure(answer));
        return;
      }
      mine.phase = 'open';
      mine.pairing = { url: p.url, code: p.code, origin: p.origin || origin, expiresAt: Number.isFinite(p.expires_at) ? p.expires_at : now() + 180_000 };
      deps.render();
      void draw(p.url, mine);
    }

    // Add a phone / Cancel.
    function toggle() {
      if (st) return cancel();
      const origin = ranked(deps.getSnap().origins || [])[0];
      if (origin) return begin(origin.origin, '');
      return undefined;
    }

    // "Add another way to connect": the first address this phone has no session on.
    function another(deviceId) {
      if (st) return undefined;
      const snap = deps.getSnap();
      const device = (snap.devices || []).find((d) => d.device_id === deviceId);
      const seen = new Set(((device && device.sessions) || []).map((x) => x.origin));
      const origin = ranked(snap.origins || []).find((o) => !seen.has(o.origin));
      return device && origin ? begin(origin.origin, deviceId) : undefined;
    }

    // The two-way switch above the picture: a new window for the other address.
    function choose(origin) {
      if (!st || st.origin === origin) return undefined;
      return begin(origin, st.forDeviceId);
    }

    async function cancel() {
      if (!st) return;
      close('');
      try { await deps.call('closePairing'); } catch (_error) { /* the window ends by itself in three minutes */ }
    }

    // A pushed state: the window was used or ended elsewhere.
    function onSnapshot(snap) {
      if (!st || st.phase !== 'open') return;
      const used = grew(st.before, snap, st);
      if (used) close(words.pairUsed());
      else if (!(snap.pairing && snap.pairing.open)) close('');
    }

    function html() {
      if (!st) return '';
      const snap = deps.getSnap();
      const origins = ranked(snap.origins || []);
      const which = origins.length > 1 && inv().segmentedControl
        ? '<div class="remote-set-pair__which">' + inv().segmentedControl({ id: 'remotePairOrigin', ariaLabel: words.pairWhich(), value: st.origin,
          options: origins.map((o) => ({ value: o.origin, label: words.via(o.kind) })) }) + '</div>' : '';
      if (st.phase !== 'open') return '<div class="remote-set-pair" data-remote-tray>' + which + '<p class="remote-set-pair__wait" role="status">' + escapeHtml(words.pairOpening()) + '</p></div>';
      const { pairing, svg } = st;
      const steps = svg
        ? '<ol class="remote-set-pair__steps"><li>' + escapeHtml(words.pairStepCamera()) + '</li><li>' + escapeHtml(words.pairStepCode()) + '</li></ol>'
        : '<p class="remote-set-pair__steps">' + escapeHtml(words.pairStepCodeOnly()) + '</p>';
      return '<div class="remote-set-pair" data-remote-tray>' + which
        + '<div class="remote-set-pair__body">' + (svg ? '<div class="remote-set-pair__qr">' + svg + '</div>' : '')
        + '<div class="remote-set-pair__main">' + steps
        + '<code class="remote-set-pair__address" aria-label="' + escapeHtml(words.pairAddressLabel()) + '">' + escapeHtml(pairing.origin) + '</code>'
        + '<output class="remote-set-pair__code" aria-label="' + escapeHtml(words.pairCodeLabel()) + '">' + escapeHtml(pairing.code) + '</output>'
        + '<span class="remote-set-pair__left" data-remote-left></span></div></div></div>';
    }

    // The page was left: the timer stops, everything the tray held goes, and a window still open is closed in the service.
    function dispose() {
      const was = st;
      stopTick();
      st = null;
      if (was) { try { void Promise.resolve(deps.call('closePairing')).catch(() => null); } catch (_error) { /* gone */ } }
    }

    return { toggle, another, choose, cancel, onSnapshot, html, after, dispose, isOpen: () => st !== null, tick, get state() { return st; } };
  }

  return { createTray, qrLoader, clock };
});
