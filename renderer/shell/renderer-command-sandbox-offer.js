/* renderer/shell/renderer-command-sandbox-offer.js - the one-time offer of the command sandbox (row 214 Q3, UMD, lazy).

   Loaded after startup (never a boot script). Main's commandSandbox state says `offer: true` only for a profile that has
   the sandbox off, has not answered yet and has a Docker CLI on this computer. This module shows the existing sticky toast
   once for that state, with two answers: "Turn it on" and "Keep commands on this computer" (either answer is recorded in
   the profile by setEnabled). The localStorage mark is written before the toast shows, so closing it never brings it back.
   A missing bridge, a refused or throwing getState leaves it inert.

   Audit J5: an optional `deferWhile()` says a page that needs the person's whole attention is on screen (the Team
   first-visit page, Team settings: `teamSetupOnScreen`). While it is true the offer waits without being spent: the next
   state change re-checks, and so does a timer every `recheckMs` for at most `maxRechecks` rounds (about five minutes). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererCommandSandboxOffer = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const fallbackJt = function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jt = function (k, d, p) { return ((globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || fallbackJt)(k, d, p); };

  const SHOWN_KEY = 'jenny.commandSandbox.offerShown.v1';
  const RECHECK_MS = 3000;
  const MAX_RECHECKS = 100;

  // The Team first-visit page, or Settings > Team, is the view the person is in.
  function teamSetupOnScreen(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    return Boolean(doc.querySelector('#teamView.active-view .team-start') || doc.querySelector('#settingsView.active-view #teamSettingsSection.settings-section-active'));
  }

  function createCommandSandboxOffer({ bridge, showToastMessage, openSettingsSection, storage, deferWhile, recheckMs = RECHECK_MS, maxRechecks = MAX_RECHECKS } = {}) {
    let started = false;
    let shown = false;
    let answered = false;
    let unsubscribe = null;
    let timer = null; // the re-check while the offer is held back
    let rounds = 0;
    const deferred = () => {
      try { return typeof deferWhile === 'function' && deferWhile() === true; } catch (_error) { return false; }
    };
    const drop = () => { clearTimeout(timer); timer = null; };

    const alreadyAnswered = () => {
      try { return Boolean(storage) && storage.getItem(SHOWN_KEY) === '1'; } catch (_error) { return false; }
    };

    // A rejected or throwing call never escapes; the result is the settled answer or null.
    const settle = (call) => {
      try { return Promise.resolve(call()).catch(() => null); } catch (_error) { return Promise.resolve(null); }
    };

    function markAnswered() {
      if (answered) return Promise.resolve(null);
      answered = true;
      return settle(() => bridge.setEnabled({ enabled: false })).then(() => null);
    }

    function turnOn() {
      answered = true;
      return settle(() => bridge.setEnabled({ enabled: true })).then((answer) => {
        if ((!answer || answer.ok === false) && typeof openSettingsSection === 'function') openSettingsSection('tools');
      });
    }

    function openTools() {
      const done = markAnswered();
      if (typeof openSettingsSection === 'function') openSettingsSection('tools');
      return done;
    }

    function onExpire() {
      return markAnswered();
    }

    // Held back: look again after `recheckMs`, up to `maxRechecks` timer rounds (a state change looks again either way and
    // does not spend a round).
    function hold(state) {
      drop();
      if (rounds >= maxRechecks) return;
      timer = setTimeout(() => { rounds += 1; consider(state); }, recheckMs);
    }

    function consider(state) {
      if (!started || shown || !state || state.offer !== true || typeof showToastMessage !== 'function' || alreadyAnswered()) { drop(); return; }
      if (deferred()) { hold(state); return; }
      drop();
      shown = true;
      try { if (storage) storage.setItem(SHOWN_KEY, '1'); } catch (_error) { /* a mark that cannot be kept is not a reason to skip the offer */ }
      try {
        showToastMessage(jt('commandSandbox.offer.body', 'Commands can run offline inside Docker instead of directly on this PC.'), {
          title: jt('commandSandbox.offer.title', 'Docker sandbox available'),
          tone: 'info',
          sticky: true, // waits for an answer; closing it runs onExpire: "not now"
          dedupeKey: 'command-sandbox-offer',
          onExpire,
          actions: [
            { id: 'command_sandbox_offer_turn_on', label: jt('commandSandbox.offer.turnOn', 'Turn on'), kind: 'secondary', onClick: turnOn },
            { id: 'command_sandbox_offer_settings', label: jt('commandSandbox.offer.settings', 'Open Settings \u203A Tools'), onClick: openTools },
          ],
        });
      } catch (_error) { /* a toast is a courtesy */ }
    }

    function start() {
      if (started || !bridge || typeof bridge.getState !== 'function') return Promise.resolve();
      started = true;
      const asked = settle(() => bridge.getState());
      if (typeof bridge.onChanged === 'function') {
        try {
          const off = bridge.onChanged(consider);
          if (typeof off === 'function') unsubscribe = off;
        } catch (_error) { /* a push is optional */ }
      }
      return asked.then(consider);
    }

    function stop() {
      started = false;
      drop();
      if (unsubscribe) { try { unsubscribe(); } catch (_error) { /* gone */ } unsubscribe = null; }
    }

    return { start, stop };
  }

  return { createCommandSandboxOffer, teamSetupOnScreen };
});
