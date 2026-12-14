/* renderer/features/renderer-dashboard-manager-chat.js
 * The Home dashboard's hand-offs into chat: the scratchpad's "Send to chat" and the ask pill's
 * open-a-chat-and-send path. Split out of renderer-dashboard-manager.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardManagerChat = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ctx: { state, documentRef, windowRef, handleCreateSession, appendClientLog, setActiveView, renderAll }
  function createChatHandoff(ctx) {
    const { state, documentRef, windowRef, handleCreateSession, appendClientLog, setActiveView, renderAll } = ctx;

    // Enter on the pill: bare New chat (reuses an untouched empty chat), then
    // prefill and press the composer's own send; the composer owns model,
    // effort and tools. send:false only prefills. The daybook's latch spans
    // the promise, so a second Enter cannot open a second chat.
    function startAskFromPill(text, options = {}) {
      const body = String(text || '');
      if (!body.trim() || typeof handleCreateSession !== 'function') {
        return sendScratchpadToChat(body, { allowEmpty: true });
      }
      return openChatAndSend(body, options);
    }

    async function openChatAndSend(body, options) {
      let sessionId;
      try {
        sessionId = String(await handleCreateSession() || '').trim();
      } catch (error) {
        appendClientLog('WARN', 'home.ask_open_chat_failed', { message: String(error?.message || error || '') });
        return false;
      }
      // Write only into the chat this ask opened; otherwise the question
      // stays in the pill rather than landing in another chat's composer.
      if (!sessionId || String(state.currentSessionId || '').trim() !== sessionId) {
        appendClientLog('WARN', 'home.ask_chat_not_opened', {
          reason: sessionId ? 'session_changed' : 'missing_session_id',
        });
        return false;
      }
      if (!sendScratchpadToChat(body)) {
        return false;
      }
      if (options.send === false) return true;
      // The prefilled composer's own send control (same pane as the text).
      const trigger = documentRef?.getElementById?.('chatInput')
        ?.closest?.('.composer')?.querySelector?.('[data-chat-node="sendButton"]') || null;
      if (!trigger || trigger.disabled === true) {
        // The text is already safe in the composer; the user presses send.
        appendClientLog('WARN', 'home.ask_send_unavailable', {});
        return true;
      }
      trigger.click();
      return true;
    }

    // Scratchpad "Send to chat": append below any existing composer draft
    // (collecting snippets is a feature), navigate to chat, focus — never
    // auto-send. Mirrors the IDE send-to-Jenny prefill, minus session creation.
    // allowEmpty is the ask pill's "just take me to chat" path: same navigate +
    // focus + renderAll semantics, no composer write.
    function sendScratchpadToChat(text, options = {}) {
      const body = String(text || '');
      if (!body.trim() && options.allowEmpty !== true) {
        return false;
      }
      const chatInput = documentRef?.getElementById?.('chatInput');
      if (!chatInput) {
        return false;
      }
      if (body.trim()) {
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

    return { sendScratchpadToChat: sendScratchpadToChat, startAskFromPill: startAskFromPill };
  }

  return { createChatHandoff: createChatHandoff };
});
