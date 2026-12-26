/* renderer/chat/renderer-subagent-background-list.js -- the chat's background helpers inside the Helpers monitor (row 257 1E, UMD). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'));
    return;
  }
  root.rendererSubagentBackgroundList = factory(root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const MAX_PROMOTIONS = 64;

  function reasonText(reason) {
    if (reason === 'disabled') return jt('chat.subagentMonitor.background.reasonDisabled', 'stopping is turned off');
    if (reason === 'not_found') return jt('chat.subagentMonitor.background.reasonNotFound', 'no longer running');
    return jt('chat.subagentMonitor.background.reasonOther', 'could not be stopped');
  }

  // "2 stopped, 1 already finished, 1 not stopped: stopping is turned off." One count per outcome kind.
  function outcomeLine(outcomes) {
    const counts = { stopped: 0, stopping: 0, already_finished: 0 };
    const refused = new Map();
    for (const entry of outcomes) {
      const kind = entry && entry.outcome;
      if (kind in counts) counts[kind] += 1;
      else { const text = reasonText(entry && entry.reason); refused.set(text, (refused.get(text) || 0) + 1); }
    }
    const parts = [];
    if (counts.stopped) parts.push(jt('chat.subagentMonitor.background.outcomeStopped', '{count} stopped', { count: counts.stopped }));
    if (counts.stopping) parts.push(jt('chat.subagentMonitor.background.outcomeStopping', '{count} stopping', { count: counts.stopping }));
    if (counts.already_finished) parts.push(jt('chat.subagentMonitor.background.outcomeFinished', '{count} already finished', { count: counts.already_finished }));
    for (const [reason, count] of refused) parts.push(jt('chat.subagentMonitor.background.outcomeRefused', '{count} not stopped: {reason}', { count, reason }));
    return parts.length ? jt('chat.subagentMonitor.background.outcomeLine', '{parts}.', { parts: parts.join(', ') }) : '';
  }

  function dialogConfirm(windowRef, documentRef) {
    let dialog = null;
    return (spec) => {
      const factory = windowRef.rendererIdeConfirmDialog && windowRef.rendererIdeConfirmDialog.createIdeConfirmDialog;
      const overlay = windowRef.inventoryHelpOverlay && windowRef.inventoryHelpOverlay.createHelpOverlay;
      if (!dialog && typeof factory === 'function' && typeof overlay === 'function') {
        dialog = factory({ document: documentRef, actionButton: windowRef.inventoryActionButton || actionButton, helpOverlayFactory: overlay, hostId: 'subagentBackgroundConfirmOverlay' });
      }
      return dialog ? dialog.confirm(spec) : Promise.resolve(false); // no dialog: never stop without asking
    };
  }

  // The unified Helpers list owns rendering and reads. Keep only the actions and their outcomes here.
  function createBackgroundList(options = {}) {
    const windowRef = options.windowRef || globalThis;
    const documentRef = options.documentRef || windowRef.document;
    const getSessionId = typeof options.getSessionId === 'function' ? () => String(options.getSessionId() || '').trim() : () => '';
    const confirm = typeof options.confirm === 'function' ? options.confirm : dialogConfirm(windowRef, documentRef);
    const bridge = () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;
    const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
    const onSettled = typeof options.onSettled === 'function' ? options.onSettled : null;
    const outcomes = new Map(); // helper session id -> { outcome, reason, fresh }: what the backend said for that helper

    let outcome = '';
    let busy = false;

    async function stop(ids) {
      const api = bridge();
      const sessionId = getSessionId();
      if (busy || !ids.length || !sessionId || typeof (api && api.stopBackground) !== 'function') return;
      busy = true;
      for (const id of ids) outcomes.set(id, { outcome: 'stopping', pending: true }); // asked, not yet answered: never Stopped before the backend says so
      onChange();
      const res = await Promise.resolve().then(() => api.stopBackground({ sessionId, helperSessionIds: ids })).catch(() => null);
      busy = false;
      // JB-332: the owner moved to another chat meanwhile; its list says nothing about these helpers.
      if (getSessionId() !== sessionId) { for (const id of ids) outcomes.delete(id); onChange(); return; }
      const answered = res && Array.isArray(res.outcomes) ? res.outcomes : [];
      // An answer that names no outcome for an id counts as refused: the line never claims a stop that was not reported.
      const byId = new Map(answered.map((entry) => [entry && entry.helperSessionId, entry]));
      const results = ids.map((id) => byId.get(id) || { outcome: 'refused', reason: (res && res.reason) || 'unavailable' });
      outcome = outcomeLine(results);
      ids.forEach((id, index) => outcomes.set(id, { outcome: String(results[index].outcome || 'refused'), reason: results[index].reason, fresh: true }));
      onChange();
      onSettled?.();
    }

    // After a read: an outcome stays while its helper is live, and survives the one read the stop itself caused.
    function pruneOutcomes(isLive) {
      for (const [id, entry] of [...outcomes]) {
        if (isLive(id)) continue;
        if (entry.pending) continue;
        // A settled runtime row supersedes an asynchronous Stop acknowledgement immediately.
        if (entry.fresh && entry.outcome !== 'stopping') entry.fresh = false; else outcomes.delete(id);
      }
      if (!outcomes.size) outcome = '';
    }
    function clearOutcomes() { outcomes.clear(); outcome = ''; }

    // Background on a running foreground helper: pending, accepted or refused, kept per child for the monitor's paint.
    const promotions = new Map();
    function notePromotion(key, entry) {
      promotions.set(key, entry);
      for (const [old, value] of promotions) {
        if (promotions.size <= MAX_PROMOTIONS) break;
        if (!value.pending && old !== key) promotions.delete(old);
      }
    }
    async function promote(key, child, sessionId, repaint) {
      const api = bridge();
      const controlRef = String((child && child.controlRef) || '').trim();
      const prior = promotions.get(key);
      if (!key || !controlRef || !sessionId || (prior && (prior.pending || prior.done)) || typeof (api && api.promote) !== 'function') return;
      notePromotion(key, { pending: true });
      repaint();
      const res = await Promise.resolve().then(() => api.promote({ sessionId, controlRef })).catch(() => null);
      if (res && res.ok === true && res.status !== 'rejected') notePromotion(key, { done: true });
      else notePromotion(key, { reason: String((res && res.reason) || 'failed').slice(0, 40) }); // a code; the view words it
      repaint();
    }

    async function stopAll(shown) {
      const ids = Array.isArray(shown) ? shown.slice() : []; // the set the owner saw when the dialog opened
      if (ids.length < 2) return;
      const asked = getSessionId();
      const ok = await confirm({
        title: jt('chat.subagentMonitor.background.confirmTitle', 'Stop {count} background helpers?', { count: ids.length }),
        message: jt('chat.subagentMonitor.background.confirmMessage', 'These helpers will be asked to stop.'),
        confirmLabel: jt('chat.subagentMonitor.background.confirmStop', 'Stop helpers'),
        cancelLabel: jt('common.cancel', 'Cancel'),
        variant: 'danger',
      });
      if (ok === true && getSessionId() === asked) await stop(ids);
    }

    return {
      promote, promotions, stop, stopAll,
      busy: () => busy, clearOutcomes, outcomes: () => outcomes, pruneOutcomes, summary: () => outcome,
    };
  }

  return { createBackgroundList, outcomeLine, reasonText };
});
