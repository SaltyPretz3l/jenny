/* renderer/chat/renderer-admission-wait-line.js -- the timeline line for a send held behind another chat (UMD) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'));
    return;
  }
  root.rendererAdmissionWaitLine = factory(root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  /* F20 (owner option A): a send the runtime has not admitted because another
     chat holds the model (`admission_wait` model_busy, past the grace that
     renderer-stuck-send.js applies) showed only its user bubble. One quiet line
     where the reply will appear names that chat and links to it. It wears the
     in-stream waiting line's grammar (renderer-stream-waiting-line.js); the
     queue strip keeps Withdraw. It goes once the wait ends: admitted work is
     no longer pending, so its wait is null. Q13 (owner, 2026-10-20): a known
     blocker also gets "Stop it", the same path as that chat's Stop button, so
     a send can get past a long reply without leaving this chat. */
  const LINE_ATTR = 'data-admission-wait-line';
  const mountedLines = new WeakMap(); // timeline -> the line this module mounted there
  // Stands in for the title inside the translated sentence (see the waiting line).
  const TITLE_TOKEN = '';

  function normalizeId(value) {
    return String(value == null ? '' : value).trim();
  }

  // A chat paused on an approval waits for the person, not for its reply.
  function isPausedOnApproval(state, sessionId) {
    const approvals = typeof state?.pendingToolApprovals?.values === 'function' ? [...state.pendingToolApprovals.values()] : [];
    return approvals.some((approval) => normalizeId(approval?.sessionId) === sessionId);
  }

  // The stored placeholder of a chat not titled yet ('New Chat'; the localized
  // label is display-only) names nothing, so it reads as untitled.
  function isPlaceholderTitle(title) {
    return title === 'New Chat' || title === jt('session.defaultTitle.chat', 'New Chat');
  }

  function sessionTitle(state, sessionId) {
    const session = (Array.isArray(state?.sessions) ? state.sessions : []).find((entry) => entry?.id === sessionId);
    const title = normalizeId(session?.title);
    return isPlaceholderTitle(title) ? '' : title;
  }

  // The words of the line: `before` + linked title + `after`. Also read by the
  // queue strip, so both surfaces say the same thing about the same wait.
  // `helperTitle` (a string, '' untitled) marks a hidden helper blocker: plain text, nothing to open.
  function waitCopy(state, blockingSessionId, helperTitle = null) {
    if (blockingSessionId && typeof helperTitle === 'string') {
      return { before: helperTitle
        ? jt('chat.streamActivity.modelWait.helper', 'Waiting for "{title}"\'s current reply step to finish.', { title: helperTitle })
        : jt('chat.streamActivity.modelWait.helperUntitled', 'Waiting for a helper\'s current reply step to finish.'),
      linked: '', after: '', helper: true };
    }
    const title = blockingSessionId ? sessionTitle(state, blockingSessionId) : '';
    const approval = Boolean(blockingSessionId) && isPausedOnApproval(state, blockingSessionId);
    if (!title) {
      return { before: approval
        ? jt('chat.admissionWait.approvalUntitled', 'Waiting for another chat that is paused on your approval.')
        : jt('chat.admissionWait.otherChatUntitled', 'Waiting for another chat to finish its reply.'), linked: '', after: '' };
    }
    const sentence = approval
      ? jt('chat.admissionWait.approval', 'Waiting for another chat: "{title}" is paused on your approval.', { title: TITLE_TOKEN })
      : jt('chat.admissionWait.otherChat', 'Waiting for "{title}" to finish its reply.', { title: TITLE_TOKEN });
    const at = sentence.indexOf(TITLE_TOKEN);
    if (at < 0) return { before: sentence, linked: '', after: '' };
    return { before: sentence.slice(0, at), linked: title, after: sentence.slice(at + TITLE_TOKEN.length) };
  }

  function waitText(state, blockingSessionId, helperTitle = null) {
    const copy = waitCopy(state, blockingSessionId, helperTitle);
    return copy.before + copy.linked + copy.after;
  }

  // The line's one place that turns the inventory button's markup into an element.
  function actionElement(documentRef, options) {
    const wrapper = documentRef.createElement('span');
    wrapper.innerHTML = actionButton({ ...options, plain: true });
    return wrapper.firstElementChild;
  }

  // "Stop it": stops the blocking chat's reply (its Stop button's path). One
  // press; the line goes or rebuilds when the wait ends or changes.
  function stopButton(documentRef, blockingSessionId, onStopChat) {
    const button = actionElement(documentRef, { label: jt('chat.admissionWait.stopIt', 'Stop it'),
      className: 'turn-activity-wait-action',
      title: jt('chat.admissionWait.stopItTitle', 'Stop that chat’s reply so this one can go next') });
    button.setAttribute('data-wait-stop', 'true');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      try { onStopChat(blockingSessionId); } catch (_error) { /* affordance only */ }
    });
    return button;
  }

  // "Stop helper" (1C's in-stream control): disabled while the call is pending, enabled again if refused.
  function stopHelperButton(documentRef, helperSessionId, onStopHelper) {
    const button = actionElement(documentRef, { label: jt('chat.streamActivity.modelWait.stopHelper', 'Stop helper'),
      className: 'turn-activity-wait-action' });
    button.setAttribute('data-wait-stop', 'helper');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      (async () => onStopHelper(helperSessionId))().then((result) => {
        if (result && result.ok === false && result.reason === 'disabled') {
          // Stopping is turned off: retrying cannot help, so the button stays disabled and says why.
          const why = jt('chat.streamActivity.modelWait.stopHelperOff', 'Stopping helpers is turned off.');
          button.title = why;
          button.setAttribute('aria-description', why);
        } else if (!result || result.ok !== true) button.disabled = false;
      }, () => { button.disabled = false; });
    });
    return button;
  }

  function buildLine(documentRef, copy, blockingSessionId, onOpenChat, onStopChat, onStopHelper) {
    const node = documentRef.createElement('div');
    node.className = 'turn-activity-row';
    node.setAttribute(LINE_ATTR, 'true');
    node.setAttribute('data-turn-activity-kind', 'waiting');
    node.setAttribute('role', 'status');
    const dot = documentRef.createElement('span');
    dot.className = 'status-dot status-dot--active turn-activity-dot';
    dot.setAttribute('aria-hidden', 'true');
    node.appendChild(dot);
    const label = documentRef.createElement('span');
    label.className = 'turn-activity-label';
    const why = documentRef.createElement('span');
    why.className = 'turn-activity-wait-why';
    why.appendChild(documentRef.createTextNode(copy.before));
    if (copy.linked) {
      const link = actionElement(documentRef, { label: copy.linked, className: 'turn-activity-wait-link',
        title: jt('chat.runtimeQueue.openBlocking', 'Open that chat') });
      link.addEventListener('click', (event) => {
        event.preventDefault();
        try { onOpenChat?.(blockingSessionId); } catch (_error) { /* affordance only */ }
      });
      why.appendChild(link);
      why.appendChild(documentRef.createTextNode(copy.after));
    }
    label.appendChild(why);
    // A helper is stopped as a helper; the chat Stop path cannot reach a hidden session.
    const stop = copy.helper
      ? typeof onStopHelper === 'function' && stopHelperButton(documentRef, blockingSessionId, onStopHelper)
      : typeof onStopChat === 'function' && stopButton(documentRef, blockingSessionId, onStopChat);
    if (blockingSessionId && stop) {
      label.appendChild(documentRef.createTextNode(' '));
      label.appendChild(stop);
    }
    node.appendChild(label);
    return node;
  }

  // The element that scrolls `timeline`, when it is at its end (within a few lines); else null.
  function scrollerAtEnd(timeline) {
    let el = timeline;
    while (el && !(el.scrollHeight > el.clientHeight && el.scrollTop > 0)) el = el.parentElement;
    return el && el.scrollHeight - el.scrollTop - el.clientHeight < 96 ? el : null;
  }

  /**
   * Shows, refreshes or removes the line in `timeline` for the conversation's
   * pending sends (`rows` from the durable send controller's listPending, whose
   * `wait` is already past its grace). Rebuilt only when its words change, so a
   * render never replaces the link under the pointer or the keyboard.
   */
  function syncAdmissionWaitLine({ timeline, state, rows, onOpenChat, onStopChat, onStopHelper } = {}) {
    if (!timeline || typeof timeline.querySelector !== 'function') return null;
    const held = (Array.isArray(rows) ? rows : []).find((row) => row?.wait?.reason === 'model_busy');
    if (!held) {
      // This runs on every composer render (each keystroke); only this function
      // mounts the line, so with none mounted there is nothing to look up.
      mountedLines.get(timeline)?.remove();
      mountedLines.delete(timeline);
      return null;
    }
    const existing = timeline.querySelector(`[${LINE_ATTR}]`);
    const blockingSessionId = normalizeId(held.wait.blockingSessionId);
    const copy = waitCopy(state, blockingSessionId, held.wait.blockingHelperTitle);
    const key = [blockingSessionId, copy.before, copy.linked, copy.after, copy.helper ? 'helper' : ''].join('\n');
    let node = existing;
    if (!node || node.getAttribute('data-wait-key') !== key) {
      existing?.remove();
      node = buildLine(timeline.ownerDocument, copy, blockingSessionId, onOpenChat, onStopChat, onStopHelper);
      node.setAttribute('data-wait-key', key);
    }
    // Where the reply will appear: after everything the timeline renders.
    if (node.parentNode !== timeline || node !== timeline.lastElementChild) {
      const scroller = existing ? null : scrollerAtEnd(timeline);
      timeline.appendChild(node);
      // The line adds height below the last message: a reader at the end stays there, else it sits under the composer.
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    }
    mountedLines.set(timeline, node);
    return node;
  }

  /** The line of one pane: its session's pending `rows`, with the send controller behind its buttons. */
  function syncPaneWaitLine({ timeline, state, rows }) {
    const controller = () => state.runtimeSendController;
    return syncAdmissionWaitLine({
      timeline, state, rows,
      onOpenChat: (sessionId) => controller()?.openChat?.(sessionId),
      onStopChat: (sessionId) => controller()?.stopChat?.(sessionId),
      onStopHelper: async (helperSessionId) => {
        const bridge = globalThis.jennyShell?.subagentControl;
        return typeof bridge?.stopHelper === 'function' ? bridge.stopHelper({ helperSessionId }) : { ok: false, reason: 'unavailable' };
      },
    });
  }

  return { syncAdmissionWaitLine, syncPaneWaitLine, waitCopy, waitText };
});
