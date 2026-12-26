/* renderer/chat/renderer-runtime-queue-view.js -- durable queue strip (UMD) */
/**
 * The visible projection of the durable pending list: what is waiting, in what
 * order, and what can still be done about it. Places in line come from the
 * runtime's own submission order (renderer-durable-send.js), never from this
 * view — when the position is unknown the row says "queued" rather than
 * inventing a number, and paused work shows Resume instead of a place in line.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'));
    return;
  }
  root.rendererRuntimeQueueView = factory(root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const VIEW = Symbol('runtimeQueueView');
  const PREVIEW_CHARS = 160;
  /* A turn already running, or one already being withdrawn, cannot be withdrawn again. */
  const WITHDRAW_LOCKED = ['running', 'withdrawing'];

  function rowDomKey(value, taken) {
    const slug = String(value || 'row').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'row';
    let key = slug;
    let count = 1;
    while (taken.has(key)) { count += 1; key = `${slug}-${count}`; }
    taken.add(key);
    return key;
  }

  function element(doc, tag, className, text) {
    const node = doc.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(doc, parent, id, label, className, handler, cleanup, disabled = false) {
    const wrapper = doc.createElement('span');
    wrapper.innerHTML = actionButton({ id, domId: id, label, className: `runtime-queue__action ${className}`, plain: true, disabled });
    const node = wrapper.firstElementChild;
    node.addEventListener('click', handler);
    cleanup.push(() => node.removeEventListener('click', handler));
    parent.appendChild(node);
    return node;
  }

  function focusControl(host, id) {
    const node = id ? host.ownerDocument.getElementById(id) : null;
    if (!node || !host.contains(node) || node.disabled) return;
    node.focus({ preventScroll: true });
  }

  function positionLabel(row) {
    if (row.position === 1) return jt('chat.runtimeQueue.runsNext', 'Runs next');
    if (Number.isSafeInteger(row.position) && row.position > 1) {
      return jt('chat.runtimeQueue.inLine', '#{position} in line', { position: String(row.position) });
    }
    /* Unknown place in line (paused, running, or past the first page). */
    return jt('chat.runtimeQueue.queued', 'Queued');
  }

  /* HB-009: why a sent message has not started (renderer-stuck-send.js decides
   * when a wait is worth showing). A normal wait is calm; only unconfirmed
   * cleanup, which nothing but a restart resolves, is a warning. */
  function waitStatus(state, row) {
    if (row.wait?.reason === 'cleanup_unconfirmed') {
      return jt('chat.runtimeQueue.cleanupUnconfirmed', "The last reply's cleanup hasn't been confirmed, so nothing new can start on this model.");
    }
    if (row.wait?.reason !== 'model_busy') return '';
    // F20: the timeline's waiting line owns these words (a chat paused on an approval says so).
    const shared = globalThis.rendererAdmissionWaitLine?.waitText;
    if (typeof shared === 'function') return shared(state, row.wait.blockingSessionId, row.wait.blockingHelperTitle);
    const blocker = (Array.isArray(state.sessions) ? state.sessions : []).find((entry) => entry?.id === row.wait.blockingSessionId);
    const title = String(blocker?.title || '').trim();
    return title ? jt('chat.runtimeQueue.modelBusy', 'Starts when "{title}" finishes its reply on this model.', { title })
      : jt('chat.runtimeQueue.modelBusyUntitled', 'Starts when another chat finishes its reply on this model.');
  }

  function statusLabel(row) {
    const status = row.status;
    if (status === 'running') return jt('chat.runtimeQueue.running', 'Running');
    if (status === 'withdrawing') return jt('chat.runtimeQueue.withdrawing', 'Withdrawing…');
    // The runtime never acknowledged this send; the poller is re-asking it.
    if (status === 'unconfirmed') return jt('chat.runtimeQueue.confirming', 'Confirming…');
    // F2: a paused reply that already ran was interrupted; the snapshot row
    // says when a restart did it. Otherwise it cannot say why work is paused
    // (user pause, runtime off), only whether the runtime can continue it, so
    // the label states the status the runtime reports and, when it cannot, says so.
    // A reply the owner paused (no recovery kind) keeps the plain paused wording below.
    if (status === 'paused' && row.interrupted === true && row.recoveryKind) {
      return row.recoveryKind === 'restart_paused'
        ? jt('chat.runtimeQueue.interruptedRestart', 'Interrupted by a restart')
        : jt('chat.runtimeQueue.interrupted', 'Interrupted');
    }
    if (status === 'paused') {
      return row.resumable === false
        ? jt('chat.runtimeQueue.pausedUnresumable', 'Paused, cannot continue')
        : jt('runtime.ui.paused', 'Paused');
    }
    return '';
  }

  /**
   * Render the composer queue strip.
   * @param {Object} options
   * @param {Object} options.state - Renderer state (current session, sessions)
   * @param {HTMLElement} options.host - The #runtimeQueue host element
   * @param {Array<Object>} options.rows - Frozen row views from listPending()
   * @param {Object} [options.actions] - { withdraw(row), resume(row), restartEngine(row), openChat(row) }
   * @returns {number} rendered row count
   */
  function renderRuntimeQueue(options = {}) {
    const { state, host } = options;
    const actions = options.actions || {};
    if (!state || !host) return 0;
    const rows = Array.isArray(options.rows) ? options.rows : [];
    const closing = options.closing === true;
    const view = host[VIEW] || (host[VIEW] = { collapsed: false, cleanup: [] });
    view.options = options;
    const sessionId = String(state.currentSessionId || '').trim();
    const session = (Array.isArray(state.sessions) ? state.sessions : []).find((entry) => entry?.id === sessionId);
    const signature = JSON.stringify([sessionId, session?.title, view.collapsed, closing,
      rows.map((row) => [row.key, row.workId, row.prompt, row.position, row.status, row.resumable, row.interrupted, row.recoveryKind,
        row.wait?.blockingSessionId, waitStatus(state, row)])]);
    const sameActions = ['withdraw', 'resume', 'restartEngine', 'openChat'].every((name) => view.actions?.[name] === actions[name]);
    // Streaming chrome refreshes must not rebuild an unchanged strip (focus, hover).
    if (view.signature === signature && sameActions) return rows.length;
    view.signature = signature;
    view.actions = actions;
    const doc = host.ownerDocument;
    const active = doc.activeElement;
    const focused = host.contains(active) ? active.id : '';
    while (view.cleanup.length) view.cleanup.pop()();
    host.replaceChildren();
    host.hidden = !rows.length;
    if (!rows.length) return 0;
    const redraw = (focusId) => {
      view.signature = null;
      renderRuntimeQueue(view.options);
      focusControl(host, focusId);
    };
    const heading = element(doc, 'div', 'runtime-queue__heading');
    // The direct send alone is not "queued" behind anything the person sent.
    // An interrupted reply is not queued: a strip holding only those says so.
    const summary = element(doc, 'span', 'runtime-queue__summary', rows.length === 1 && rows[0].wait
      ? jt('chat.runtimeQueue.notStarted', 'Not started')
      : rows.every((row) => row.interrupted === true && row.recoveryKind) ? jt('chat.runtimeQueue.interrupted', 'Interrupted')
        : jtn('chat.runtimeQueue.summary', rows.length, { count: String(rows.length) }, '{count} queued', '{count} queued'));
    summary.setAttribute('role', 'status');
    heading.appendChild(summary);
    const toggle = button(doc, heading, 'runtime-queue-toggle',
      view.collapsed ? jt('common.show', 'Show') : jt('common.hide', 'Hide'), 'runtime-queue__toggle', () => {
        view.collapsed = !view.collapsed;
        redraw('runtime-queue-toggle');
      }, view.cleanup);
    toggle.setAttribute('aria-expanded', String(!view.collapsed));
    toggle.setAttribute('aria-controls', 'runtime-queue-list');
    host.appendChild(heading);
    const list = element(doc, 'div', 'runtime-queue__list');
    list.id = 'runtime-queue-list';
    list.hidden = view.collapsed;
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', jt('chat.runtimeQueue.listLabel', 'Queued messages for {title}, run in order',
      { title: String(session?.title || sessionId) }));
    host.appendChild(list);
    const taken = new Set();
    for (const row of rows) renderRow({ row, key: rowDomKey(row.key, taken), view, actions, doc, list, closing, state });
    focusControl(host, focused);
    return rows.length;
  }

  function renderRow({ row, key, view, actions, doc, list, closing, state }) {
    const stuck = row.wait?.reason === 'cleanup_unconfirmed';
    const node = element(doc, 'div', `runtime-queue__row runtime-queue__row--${stuck ? 'stuck' : row.status}`);
    node.id = `runtime-queue-row-${key}`;
    node.dataset.runtimeWorkKey = String(row.key || '');
    // The place in line is real information, so assistive tech hears it too.
    // An interrupted reply has no place in line: its status line says what it is.
    if (row.interrupted !== true) {
      node.appendChild(element(doc, 'span', 'runtime-queue__position',
        stuck ? jt('chat.runtimeQueue.waiting', 'Waiting') : positionLabel(row)));
    }
    const content = element(doc, 'div', 'runtime-queue__content');
    node.appendChild(content);
    const prompt = String(row.prompt || '').trim();
    const preview = element(doc, 'div', 'runtime-queue__preview', prompt.slice(0, PREVIEW_CHARS));
    preview.title = prompt;
    content.appendChild(preview);
    // The runtime has no checkpoint it can continue this reply from: a Resume
    // would only be refused (runtime_checkpoint_required), so the row says so
    // with the refusal map's own hint and offers Discard alone.
    const unresumable = row.status === 'paused' && row.resumable === false;
    const status = waitStatus(state, row) || statusLabel(row);
    if (status) {
      const line = element(doc, 'div', 'runtime-queue__status', status);
      if (unresumable) {
        line.title = jt('chat.runtimeRefusal.checkpointRequired.hint',
          'There is no saved checkpoint to continue from. Discard this reply and send the message again.');
      }
      content.appendChild(line);
    }
    if (stuck && actions.restartEngine) {
      const restart = button(doc, content, `runtime-queue-restart-${key}`, jt('chat.stuckSend.restartEngine', 'Restart engine'),
        'runtime-queue__action--restart', () => actions.restartEngine(row), view.cleanup);
      restart.title = jt('chat.runtimeQueue.restartTitle', 'Restart the engine so this message can start');
    } else if (row.wait?.reason === 'model_busy' && row.wait.blockingSessionId && actions.openChat
      && typeof row.wait.blockingHelperTitle !== 'string') { // a hidden helper has no chat to open
      button(doc, content, `runtime-queue-open-${key}`, jt('chat.runtimeQueue.openBlocking', 'Open that chat'),
        'runtime-queue__action--open', () => actions.openChat(row), view.cleanup);
    }
    // A detached row is a paused reply the composer never queued: it is
    // discarded rather than withdrawn, and its copy says reply, not message.
    // One another device put in line (row 277) is still a queued message.
    const detached = row.detached === true && row.elsewhere !== true;
    if (row.status === 'paused' && !unresumable) {
      // Paused work never auto-resumes: the only honest affordance is Resume.
      // Nothing new can start while the runtime closes, so Resume says why.
      const resume = button(doc, content, `runtime-queue-resume-${key}`, jt('chat.runtimeQueue.resume', 'Resume'),
        'runtime-queue__action--resume', () => actions.resume?.(row), view.cleanup, !actions.resume || closing === true);
      resume.title = closing === true
        ? jt('chat.runtimeQueue.resumeClosing', 'Jenny is shutting down')
        : detached ? jt('chat.runtimeQueue.resumeReplyTitle', 'Resume this paused reply')
          : jt('chat.runtimeQueue.resumeTitle', 'Resume this queued message');
    }
    // Nothing can be withdrawn before the runtime has acknowledged the send
    // (no work_id yet), while it runs, or while a withdrawal is in flight.
    const withdrawTitle = detached
      ? jt('chat.runtimeQueue.discardTitle', 'Discard this paused reply')
      : jt('chat.runtimeQueue.withdrawTitle', 'Withdraw this queued message');
    const withdraw = button(doc, node, `runtime-queue-withdraw-${key}`,
      detached ? jt('chat.runtimeQueue.discard', 'Discard') : jt('chat.runtimeQueue.withdraw', 'Withdraw'),
      'runtime-queue__action--withdraw', () => actions.withdraw?.(row), view.cleanup,
      WITHDRAW_LOCKED.includes(row.status) || !row.workId || !actions.withdraw);
    withdraw.title = withdrawTitle;
    withdraw.setAttribute('aria-label', !detached && Number.isSafeInteger(row.position)
      ? jt('chat.runtimeQueue.withdrawLabel', 'Withdraw queued message {position}', { position: String(row.position) })
      : withdrawTitle);
    list.appendChild(node);
  }

  /* Owner option C (2026-10-20): a queued send is shown
   * where it was typed, as its own user bubble greyed out until it starts, with
   * one quiet line under it: what it is waiting as, and its actions. Withdraw
   * puts the text back in the composer as a draft; Up in an empty composer
   * takes every queued message back at once. The strip above keeps only what
   * has no bubble here (a paused reply the composer never queued, or a bubble
   * the timeline has not drawn). */
  const QUEUED_ATTR = 'data-queued-send';
  const META_ATTR = 'data-queued-send-meta';
  // Per timeline: the composer's last syncQueuedBubbles input, re-applied after timeline writes.
  const lastSync = new WeakMap();
  // Bubbles this module left marked per timeline: with none wanted and none
  // marked, a composer render (every keystroke) skips the timeline scan.
  const markedCount = new WeakMap();

  function bubbleRow(row) {
    // F2: a reply that already ran (interrupted) is never greyed as a queued send.
    return Boolean(row) && row.queued !== false && row.detached !== true && row.interrupted !== true
      && row.status !== 'running' && Boolean(row.userId);
  }

  function canWithdraw(row) {
    return Boolean(row.workId) && !WITHDRAW_LOCKED.includes(row.status);
  }

  function cssId(value) {
    const escape = globalThis.CSS?.escape;
    return typeof escape === 'function' ? escape(String(value)) : String(value).replace(/["\\]/g, '\\$&');
  }

  function bubbleState(row) {
    if (row.wait?.reason === 'cleanup_unconfirmed') return 'stuck';
    return ['withdrawing', 'unconfirmed', 'paused'].includes(row.status) ? row.status : 'queued';
  }

  function bubbleLabel(row) {
    if (row.wait?.reason === 'cleanup_unconfirmed') return waitStatus(null, row);
    return statusLabel(row) || jt('chat.runtimeQueue.queued', 'Queued');
  }

  /* The composer gets the texts back ahead of anything already typed, one per
   * line, through the same input event typing raises (height, state, draft). */
  function aheadOfTyped(texts, typed) {
    const lines = (Array.isArray(texts) ? texts : []).map((text) => String(text || '').trim()).filter(Boolean);
    return lines.length ? lines.join('\n') + (typed.trim() ? `\n${typed}` : '') : '';
  }

  function putBackInComposer(input, texts, { focus = true } = {}) {
    const next = input ? aheadOfTyped(texts, String(input.value || '')) : '';
    if (!next) return false;
    input.value = next;
    const EventCtor = input.ownerDocument?.defaultView?.Event || globalThis.Event;
    if (typeof EventCtor === 'function') input.dispatchEvent(new EventCtor('input', { bubbles: true }));
    if (focus) input.focus?.({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange?.(end, end);
    return true;
  }

  /* The words go back only once the send is confirmed out of the line, and to the chat it was sent in (JB-507):
   * `putDraft` gets that chat's id. A withdrawal confirmed after its call has answered puts them back then. */
  function withdrawRow(row, actions) {
    return actions.withdraw(row, () => actions.putDraft?.([row.prompt], row.sessionId));
  }

  async function withdrawToComposer(row, actions) {
    if (!canWithdraw(row) || typeof actions?.withdraw !== 'function') return false;
    if (await withdrawRow(row, actions) !== true) return false;
    actions.putDraft?.([row.prompt], row.sessionId);
    return true;
  }

  /* Up in an empty composer: every withdrawable queued send, in order. A send
   * the runtime refuses to withdraw stays queued and stays out of the draft. */
  async function takeBackQueued(rows, actions) {
    const taken = [];
    for (const row of (Array.isArray(rows) ? rows : []).filter((entry) => bubbleRow(entry) && canWithdraw(entry))) {
      if (typeof actions?.withdraw === 'function' && await withdrawRow(row, actions) === true) taken.push(row.prompt);
    }
    if (taken.length) actions.putDraft?.(taken, rows[0].sessionId); // one chat's queue
    return taken.length;
  }

  function wantsTakeBack(event, input) {
    return Boolean(event) && event.key === 'ArrowUp' && !event.defaultPrevented && !event.isComposing
      && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && Boolean(input) && String(input.value || '') === '';
  }

  /* Returns true when it took the key (something was queued to take back). */
  function handleTakeBackKeydown(event, { input, rows, actions } = {}) {
    if (!wantsTakeBack(event, input)) return false;
    const candidates = (Array.isArray(rows) ? rows : []).filter((row) => bubbleRow(row) && canWithdraw(row));
    if (!candidates.length) return false;
    event.preventDefault();
    takeBackQueued(candidates, actions).catch(() => {});
    return true;
  }

  function metaButton(doc, parent, id, label, className, handler) {
    const wrapper = doc.createElement('span');
    wrapper.innerHTML = actionButton({ id, domId: id, label, className: `queued-send-meta__action ${className}`, plain: true });
    const node = wrapper.firstElementChild;
    node.addEventListener('click', (event) => {
      event.preventDefault();
      if (node.disabled) return;
      handler(node);
    });
    parent.appendChild(node);
    return node;
  }

  function buildMeta(doc, row, key, actions, closing) {
    const meta = element(doc, 'div', 'queued-send-meta');
    meta.setAttribute(META_ATTR, 'true');
    const label = element(doc, 'span', 'queued-send-meta__label', bubbleLabel(row));
    label.setAttribute('role', 'status');
    meta.appendChild(label);
    if (row.wait?.reason === 'cleanup_unconfirmed' && actions.restartEngine) {
      metaButton(doc, meta, `queued-send-restart-${key}`, jt('chat.stuckSend.restartEngine', 'Restart engine'),
        'queued-send-meta__action--restart', () => actions.restartEngine(row));
    }
    if (row.status === 'paused' && row.resumable !== false) {
      const resume = metaButton(doc, meta, `queued-send-resume-${key}`, jt('chat.runtimeQueue.resume', 'Resume'),
        'queued-send-meta__action--resume', () => actions.resume?.(row));
      resume.disabled = !actions.resume || closing === true;
      resume.title = closing === true ? jt('chat.runtimeQueue.resumeClosing', 'Jenny is shutting down')
        : jt('chat.runtimeQueue.resumeTitle', 'Resume this queued message');
    }
    const withdraw = metaButton(doc, meta, `queued-send-withdraw-${key}`, jt('chat.runtimeQueue.withdraw', 'Withdraw'),
      'queued-send-meta__action--withdraw', (node) => {
        node.disabled = true;
        withdrawToComposer(row, actions).then((done) => { if (!done) node.disabled = !canWithdraw(row); }, () => { node.disabled = false; });
      });
    withdraw.disabled = !canWithdraw(row) || !actions.withdraw;
    withdraw.title = jt('chat.runtimeQueue.withdrawToDraftTitle', 'Withdraw it and put it back in the composer to edit (Up in an empty composer takes them all back)');
    return meta;
  }

  /* Pressing a button in the pane without focus focuses that pane, and the redraw can replace the line between
   * press and release: the browser then sends no click. Released on the same button drawn anew, it still counts.
   * The focus moves on pointerdown, so by mousedown the button that was pressed can already be gone. */
  function trackPress(timeline) {
    let pressed = null;
    const actionAt = (event) => (event.button === 0 && event.target?.closest?.('.queued-send-meta__action')) || null;
    timeline.addEventListener('pointerdown', (event) => { pressed = actionAt(event); }, true);
    timeline.addEventListener('mouseup', (event) => {
      const released = actionAt(event), start = pressed;
      pressed = null;
      if (start && released && released !== start && released.id === start.id) released.click();
    }, true);
  }

  /**
   * Grey the user bubble of each queued send in `timeline` and give it its
   * line; clear bubbles whose send has started or gone. Rebuilt only when the
   * line's content changes, so a render never replaces a button under focus.
   * @returns {Set<string>} keys of the rows now shown as bubbles
   */
  function syncQueuedBubbles({ timeline, rows, actions = {}, closing = false } = {}) {
    const shown = new Set();
    if (!timeline || typeof timeline.querySelectorAll !== 'function') return shown;
    lastSync.set(timeline, { rows, actions, closing });
    const wanted = new Map();
    for (const row of (Array.isArray(rows) ? rows : []).filter(bubbleRow)) {
      const article = timeline.querySelector(`.chat-entry[data-message-id="${cssId(row.userId)}"]`);
      if (article && !wanted.has(article)) wanted.set(article, row);
    }
    if (!wanted.size && markedCount.get(timeline) === 0) return shown;
    if (!markedCount.has(timeline)) trackPress(timeline);
    markedCount.set(timeline, wanted.size);
    for (const node of timeline.querySelectorAll(`[${QUEUED_ATTR}]`)) {
      if (wanted.has(node)) continue;
      node.removeAttribute(QUEUED_ATTR);
      node.querySelector(`[${META_ATTR}]`)?.remove();
    }
    const taken = new Set();
    for (const [article, row] of wanted) {
      const key = rowDomKey(row.key, taken);
      const signature = JSON.stringify([key, bubbleState(row), bubbleLabel(row), row.resumable, canWithdraw(row), closing,
        Boolean(actions.withdraw), Boolean(actions.resume), Boolean(actions.restartEngine)]);
      article.setAttribute(QUEUED_ATTR, bubbleState(row));
      const existing = article.querySelector(`[${META_ATTR}]`);
      if (existing?.getAttribute('data-queued-signature') === signature && existing.parentNode === article) {
        shown.add(row.key);
        continue;
      }
      const doc = article.ownerDocument;
      const focused = existing?.contains(doc.activeElement) ? doc.activeElement.id : '';
      existing?.remove();
      const meta = buildMeta(doc, row, key, actions, closing);
      meta.setAttribute('data-queued-signature', signature);
      article.appendChild(meta);
      if (focused) focusControl(meta, focused);
      shown.add(row.key);
    }
    return shown;
  }

  /* A timeline write (full-render morph, virtualizer remount) rebuilds a bubble
   * from its own markup, which carries neither the attribute nor the line, and
   * mid-stream the next composer render can be minutes away. Each timeline
   * commit re-applies the composer's last rows (`lastSync`); a timeline with
   * no queued bubble wanted skips the DOM entirely. */
  function resyncQueuedBubbles(timeline) {
    const last = timeline ? lastSync.get(timeline) : null;
    if (!last || !(Array.isArray(last.rows) && last.rows.some(bubbleRow))) return new Set();
    return syncQueuedBubbles({ timeline, ...last });
  }

  function disposeRuntimeQueueRender(host) {
    const view = host?.[VIEW];
    if (!view) return;
    while (view.cleanup.length) view.cleanup.pop()();
    delete host[VIEW];
    // Listeners are gone, so the controls must go with them.
    host.replaceChildren();
    host.hidden = true;
  }

  return { aheadOfTyped, disposeRuntimeQueueRender, handleTakeBackKeydown, putBackInComposer, renderRuntimeQueue, resyncQueuedBubbles,
    syncQueuedBubbles, takeBackQueued, withdrawToComposer };
});
