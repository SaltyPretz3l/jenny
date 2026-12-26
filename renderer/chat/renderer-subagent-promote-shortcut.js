/* renderer/chat/renderer-subagent-promote-shortcut.js -- Ctrl+B moves a focused foreground helper to the background (row 257 Wave 2, 2E; UMD).
   Loaded lazily by renderer-subagent-controls.js bind(), only once a chat has helpers. Precedence (plan 10.2): the global shortcut
   controller already stood down for modals and text surfaces; here a focused eligible helper (detail, tree row, delegation card,
   composer pill) is promoted and claims the key, several eligible for one card or pill open a chooser (never a guessed detach),
   and anything else returns false so the existing panel toggle runs. Helper labels are model text: menu items and the live region
   take them as plain text only. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, require('./renderer-subagent-monitor-view'));
    return;
  }
  root.rendererSubagentPromoteShortcut = factory(root, root.rendererSubagentMonitorView || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, monitorView) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const ANNOUNCE_ID = 'subagentPromoteAnnounce';
  const inFlight = new Set();

  const view = () => (typeof monitorView?.promoteRefusalCopy === 'function' ? monitorView : (root.rendererSubagentMonitorView || {}));
  const labelOf = (helper) => String(helper?.label || '').trim() || jt('chat.subagentMonitor.background.helperFallback', 'Helper');
  const closestOf = (el, selector) => (el && typeof el.closest === 'function' ? el.closest(selector) : null);

  // Foreground helpers of one session that can still be moved, in a stable order. `toolCallId` narrows to one delegate call.
  function eligibleFor({ controls, sessionId, toolCallId } = {}) {
    const sid = String(sessionId || '').trim();
    const list = sid && typeof controls?.liveBindings === 'function' ? controls.liveBindings(sid) : [];
    return (Array.isArray(list) ? list : [])
      .filter((b) => b && b.canPromote === true && b.status !== 'stopping' && String(b.controlRef || '').trim()
        && (toolCallId === undefined || toolCallId === null || toolCallId === '' || b.toolCallId === toolCallId))
      .map((b) => ({ attemptId: b.attemptId, controlRef: b.controlRef, sessionId: b.sessionId || sid, label: String(b.label || '') }))
      .sort((a, b) => String(a.label).localeCompare(String(b.label)) || String(a.attemptId).localeCompare(String(b.attemptId)));
  }

  // The pane's session, as syncComposerPills reads it.
  function sessionFor(el, state) {
    const paneEl = closestOf(el, '[data-pane-id]');
    const paneId = paneEl ? Number(paneEl.getAttribute('data-pane-id')) : -1;
    const paneSession = paneId >= 0 && Array.isArray(state?.panes?.panes) ? state.panes.panes[paneId]?.sessionId : '';
    return String(paneSession || state?.currentSessionId || '').trim();
  }

  function shapeFor(helpers, sessionId, anchor) {
    if (helpers.length === 0) return null;
    return helpers.length === 1 ? { kind: 'one', helper: helpers[0], sessionId } : { kind: 'many', helpers, sessionId, anchor };
  }

  function resolveTarget({ activeElement, state, controls } = {}) {
    const el = activeElement;
    if (!el || typeof el.closest !== 'function') return null;
    const shell = closestOf(el, '.subagent-monitor-shell[data-subagent-page="detail"]');
    if (shell) {
      const button = shell.querySelector('[data-subagent-promote]');
      return button && button.disabled !== true && button.getAttribute('aria-disabled') !== 'true' ? { kind: 'button', button } : null;
    }
    const row = closestOf(el, '[data-subagent-promote-ref]');
    if (row) {
      const sessionId = sessionFor(row, state);
      const ref = row.getAttribute('data-subagent-promote-ref');
      const helper = eligibleFor({ controls, sessionId }).find((h) => h.controlRef === ref);
      return helper ? { kind: 'one', helper, sessionId } : null;
    }
    const card = closestOf(el, '[data-subagent-open]');
    if (card) {
      const sessionId = sessionFor(card, state);
      return shapeFor(eligibleFor({ controls, sessionId, toolCallId: card.getAttribute('data-subagent-open') }), sessionId, card);
    }
    const pill = closestOf(el, '[data-subagent-composer-pill]');
    if (pill) {
      const sessionId = String(pill.getAttribute('data-subagent-composer-pill') || '').trim();
      return shapeFor(eligibleFor({ controls, sessionId }), sessionId, pill);
    }
    return null;
  }

  // One polite live region for the whole page: the result of a keyboard move is announced once.
  function announce(doc, text) {
    if (!doc?.body) return;
    let region = doc.getElementById(ANNOUNCE_ID);
    if (!region) {
      region = doc.createElement('div');
      region.id = ANNOUNCE_ID;
      region.className = 'sr-only';
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('role', 'status');
      doc.body.appendChild(region);
    }
    region.textContent = String(text);
  }

  async function promote(helper, sessionId, { windowRef } = {}) {
    const win = windowRef || root;
    const ref = String(helper?.controlRef || '');
    if (inFlight.has(ref)) return { ok: false, status: 'rejected', reason: 'in_flight' };
    inFlight.add(ref);
    let answer;
    try {
      answer = await win.jennyShell.subagentControl.promote({ sessionId, controlRef: ref });
    } catch (_err) {
      answer = { ok: false, status: 'rejected', reason: 'unavailable' };
    } finally {
      inFlight.delete(ref);
    }
    // There is no app-wide toast global the renderer exposes to modules, so the result goes through the live region only.
    if (answer?.ok === true && answer.status === 'detached') {
      announce(win.document, jt('chat.subagentMonitor.background.promoted', 'Moved {label} to the background.', { label: labelOf(helper) }));
    } else {
      announce(win.document, view().promoteRefusalCopy?.(answer?.reason));
    }
    return answer;
  }

  function openChooser({ helpers, sessionId, anchor, placement, windowRef }) {
    const menu = windowRef?.inventoryContextMenu;
    if (!menu || typeof menu.show !== 'function') return false;
    const items = helpers.map((helper) => ({ label: labelOf(helper), action: () => promote(helper, sessionId, { windowRef }) }));
    items.push({
      label: jt('chat.subagentMonitor.background.promoteAll', 'Background all waiting'),
      action: async () => { for (const helper of helpers) await promote(helper, sessionId, { windowRef }); },
    });
    menu.show({
      items, anchorEl: anchor, placement, restoreFocusTo: anchor,
      heading: jt('chat.subagentMonitor.background.chooserHeading', 'Move to the background'),
    });
    return true;
  }

  function handleShortcut({ documentRef, state } = {}) {
    try {
      const win = documentRef?.defaultView || root;
      const controls = win.rendererSubagentControls;
      if (!controls || !documentRef) return false;
      const target = resolveTarget({ activeElement: documentRef.activeElement, documentRef, state, controls });
      if (!target) return false;
      if (target.kind === 'button') { target.button.click(); return true; }
      if (target.kind === 'one') { void promote(target.helper, target.sessionId, { windowRef: win }); return true; }
      const placement = closestOf(target.anchor, '[data-subagent-composer-pill]') ? 'above' : 'below';
      return openChooser({ helpers: target.helpers, sessionId: target.sessionId, anchor: target.anchor, placement, windowRef: win });
    } catch (_err) {
      return false;
    }
  }

  // The command palette entry: the current chat's helpers; several open the chooser over the composer.
  function runPalette({ documentRef, state } = {}) {
    try {
      const win = documentRef?.defaultView || root;
      const sessionId = String(state?.currentSessionId || '').trim();
      const helpers = eligibleFor({ controls: win.rendererSubagentControls, sessionId });
      if (helpers.length === 0) return false;
      if (helpers.length === 1) { void promote(helpers[0], sessionId, { windowRef: win }); return true; }
      const pill = [...documentRef.querySelectorAll('[data-subagent-composer-pill]')]
        .find((el) => el.getAttribute('data-subagent-composer-pill') === sessionId && !closestOf(el, '[hidden]'));
      const anchor = pill || documentRef.querySelector('[data-chat-node="chatInput"]'); // the composer, never a new id lookup
      return openChooser({ helpers, sessionId, anchor, placement: 'above', windowRef: win });
    } catch (_err) {
      return false;
    }
  }

  return { eligibleFor, resolveTarget, handleShortcut, runPalette, promote };
});
