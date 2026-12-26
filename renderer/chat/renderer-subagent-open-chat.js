/* renderer/chat/renderer-subagent-open-chat.js -- "Open as full chat" in the helper detail (row 257 2F, plan D16, UMD).

   The detail's button (renderer-subagent-monitor-view.js) carries `data-subagent-open-chat`; the monitor controller hands
   its clicks here. A disabled button says its reason in the detail's live region and asks nothing. Otherwise the owner
   confirms, Electron re-checks everything and changes the helper into an ordinary chat (`subagentControl.openAsChat`), the
   monitor closes and the chat opens the way the sidebar opens one (the app's own opener on the app state). Cancel sends
   nothing and gives focus back to the button. A refusal is one line in the live region. Loaded lazily with the monitor. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'));
    return;
  }
  root.rendererSubagentOpenChat = factory(root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const MARK = 'data-subagent-open-chat';
  const dialogs = new WeakMap(); // document -> its confirm dialog
  const inFlight = new Set(); // helper keys being opened: a second click waits for the first

  function refusalCopy(reason) {
    if (reason === 'still_running') return jt('chat.subagentMonitor.openChat.waiting', 'Available when this helper finishes.');
    if (reason === 'project_unavailable') return jt('chat.subagentMonitor.openChat.projectGone', 'This helper\'s project is no longer available.');
    if (reason === 'not_found') return jt('chat.subagentMonitor.openChat.gone', 'This helper is no longer available.');
    return jt('chat.subagentMonitor.openChat.failed', 'This helper could not be opened as a chat.');
  }

  // The shared confirm dialog (rendererIdeConfirmDialog), one per document. No dialog: never open without asking.
  function confirmWith(windowRef, documentRef) {
    let dialog = dialogs.get(documentRef);
    const factory = windowRef.rendererIdeConfirmDialog && windowRef.rendererIdeConfirmDialog.createIdeConfirmDialog;
    const overlay = windowRef.inventoryHelpOverlay && windowRef.inventoryHelpOverlay.createHelpOverlay;
    if (!dialog && typeof factory === 'function' && typeof overlay === 'function') {
      dialog = factory({ document: documentRef, actionButton: windowRef.inventoryActionButton || actionButton, helpOverlayFactory: overlay, hostId: 'subagentOpenChatConfirmOverlay' });
      dialogs.set(documentRef, dialog);
    }
    return (spec) => (dialog ? dialog.confirm(spec) : Promise.resolve(false));
  }

  // The helper session a child names: its own, else the one the chat's helper list gives for its work id ('' when none).
  async function helperSessionOf(api, sessionId, child) {
    if (typeof child.helperSessionId === 'string' && child.helperSessionId) return child.helperSessionId;
    if (!child.helperId || typeof api.listHelpers !== 'function') return '';
    const res = await Promise.resolve().then(() => api.listHelpers({ sessionId })).catch(() => null);
    const hit = res && res.ok === true && Array.isArray(res.helpers) ? res.helpers.find((entry) => entry && entry.workId === child.helperId) : null;
    return hit && typeof hit.helperSessionId === 'string' ? hit.helperSessionId : '';
  }

  // Opens the chat as the sidebar does: the list is read again, the Chat view shown, then the chat activated by id.
  async function openChatById(ctx, chatId) {
    const actions = ctx.state && ctx.state.harness && ctx.state.harness.agentActions;
    try {
      if (actions && typeof actions.loadSessions === 'function') await actions.loadSessions();
      if (actions && typeof actions.setActiveView === 'function') actions.setActiveView('chat');
      if (actions && typeof actions.openSession === 'function') await actions.openSession(chatId);
    } catch (_error) {
      if (typeof ctx.log === 'function') ctx.log('WARN', 'subagent_monitor.open_chat_failed', {});
    }
  }

  function refocus(ctx, trigger) {
    const target = trigger.isConnected ? trigger : ctx.rootEl && ctx.rootEl.querySelector && ctx.rootEl.querySelector(`[${MARK}]`);
    if (target && typeof target.focus === 'function') target.focus();
  }

  async function run(trigger, ctx) {
    const api = ctx.windowRef && ctx.windowRef.jennyShell && ctx.windowRef.jennyShell.subagentControl;
    const child = ctx.child;
    const sessionId = String(ctx.sessionId || '').trim();
    if (!child || !child.terminal || !sessionId || !api || typeof api.openAsChat !== 'function' || inFlight.has(child.key)) return;
    inFlight.add(child.key);
    try {
      const confirm = typeof ctx.confirm === 'function' ? ctx.confirm : confirmWith(ctx.windowRef, ctx.documentRef);
      const accepted = await Promise.resolve().then(() => confirm({
        title: jt('chat.subagentMonitor.openChat.confirmTitle', 'Open as a full chat?'),
        message: jt('chat.subagentMonitor.openChat.confirmMessage', 'This helper becomes an ordinary chat in your Chats list, with this project\'s usual permissions. It stays when you delete this chat.'),
        confirmLabel: jt('chat.subagentMonitor.openChat.confirm', 'Open as chat'),
        cancelLabel: jt('common.cancel', 'Cancel'),
        variant: 'primary',
      })).catch(() => false);
      if (accepted !== true) { refocus(ctx, trigger); return; }
      const helperSessionId = await helperSessionOf(api, sessionId, child);
      const res = helperSessionId
        ? await Promise.resolve().then(() => api.openAsChat({ sessionId, helperSessionId })).catch(() => null)
        : { ok: false, reason: 'not_found' };
      if (!res || res.ok !== true || typeof res.chatSessionId !== 'string' || !res.chatSessionId) {
        ctx.announce(refusalCopy(res && res.reason));
        return;
      }
      ctx.close();
      await openChatById(ctx, res.chatSessionId);
    } finally {
      inFlight.delete(child.key);
    }
  }

  // A click in the monitor. ctx: { windowRef, documentRef, state, sessionId, child, rootEl, announce, close, log, confirm? }.
  // -> true when it was the button's (the controller then stops looking).
  function handleClick(event, ctx) {
    const trigger = event && event.target && event.target.closest ? event.target.closest(`[${MARK}]`) : null;
    if (!trigger) return false;
    event.preventDefault();
    if (trigger.getAttribute('aria-disabled') === 'true') { ctx.announce(trigger.getAttribute('title') || ''); return true; }
    void run(trigger, ctx);
    return true;
  }

  return { handleClick, refusalCopy };
});
