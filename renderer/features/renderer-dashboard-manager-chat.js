/* renderer/features/renderer-dashboard-manager-chat.js
 * The Home dashboard's hand-off into chat: the scratchpad's "Send to chat"
 * path. Split out of renderer-dashboard-manager.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardManagerChat = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ctx: { documentRef, windowRef, setActiveView, renderAll }
  function createChatHandoff(ctx) {
    const { documentRef, windowRef, setActiveView, renderAll } = ctx;

    // Scratchpad "Send to chat": append below any existing composer draft
    // (collecting snippets is a feature), navigate to chat, focus — never
    // auto-send. Mirrors the IDE send-to-Jenny prefill, minus session creation.
    function sendScratchpadToChat(text) {
      const body = String(text || '');
      if (!body.trim()) {
        return false;
      }
      const chatInput = documentRef?.getElementById?.('chatInput');
      if (!chatInput) {
        return false;
      }
      const existing = String(chatInput.value || '');
      chatInput.value = existing.trim()
        ? `${existing.replace(/\s+$/, '')}\n\n${body}`
        : body;
      try {
        // The DOCUMENT's own view first: node's global Event is a different
        // realm's constructor and JSDOM refuses to dispatch it, so the
        // composer's resize/persist listeners would never hear this.
        const EventCtor = documentRef?.defaultView?.Event
          || windowRef.Event
          || (typeof Event !== 'undefined' ? Event : null);
        if (EventCtor) {
          chatInput.dispatchEvent(new EventCtor('input', { bubbles: true }));
        }
      } catch (_error) {
        // Event construction is best-effort; the value is already set.
      }
      setActiveView('chat');
      try {
        chatInput.focus();
      } catch (_error) {
        // focus is best-effort.
      }
      renderAll();
      return true;
    }

    return { sendScratchpadToChat: sendScratchpadToChat };
  }

  return { createChatHandoff: createChatHandoff };
});
