(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererToastUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  var TOAST_ALERT_TONES = { warning: true, danger: true };

  // These titles restate the message ("Action Failed" above "Copy failed: …").
  // The tone mark already carries the meaning, so they render no eyebrow.
  var GENERIC_TITLES = {
    'action failed': true,
    'session action failed': true,
    'composer action failed': true,
  };

  // Render-key field separator; never appears in a rendered string.
  var SEP = '\u001f';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var MARK_ATTRIBUTES = {
    class: 'inv-toast__mark', viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  };
  // Shape-distinct marks so the tone does not depend on colour alone.
  var TONE_MARK_PATHS = {
    info: ['M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 0 0 0-12.5', 'M8 7.4v3.9', 'M8 4.8v.7'],
    success: ['M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 0 0 0-12.5', 'M5.3 8.2 7.2 10.1 10.8 6.3'],
    warning: ['M8 2.4 14.6 13.6H1.4Z', 'M8 6.5v3.1', 'M8 11.4v.7'],
    danger: ['M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 0 0 0-12.5', 'M6.1 6.1 9.9 9.9', 'M9.9 6.1 6.1 9.9'],
  };

  // FNV-1a. Only needs to be stable and cheap — it scopes a dedupe key, it is
  // not a security primitive.
  function hashMessage(value) {
    var hash = 0x811c9dc5;
    var text = String(value || '');
    for (var index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
    }
    return hash.toString(36);
  }

  function createToastController(deps) {
    const { toastStore, toastActionHandlers } = deps;

    const { TOAST_SOURCE } = deps.constants;

    const { toastViewport } = deps.dom;

    // Live DOM nodes keyed by toast id. Reusing nodes across renders is what
    // keeps focus, entrance animations, and screen-reader announcements from
    // being destroyed every time an unrelated toast arrives or leaves.
    const nodesById = new Map();
    const toastIdsByDedupeKey = new Map();
    // Toast id -> action ids that keep their toast open.
    const keepOpenByToastId = new Map();
    let overflowNode = null;

    function enqueueToast(input) {
      return toastStore.enqueue(input);
    }

    function registerToastActions(toastId, actions) {
      if (!toastId) {
        return;
      }
      const nextHandlers = new Map();
      const keepOpen = new Set();
      (Array.isArray(actions) ? actions : []).forEach((action) => {
        const actionId = String(action?.id || '').trim();
        if (!actionId || typeof action.onClick !== 'function') return;
        nextHandlers.set(actionId, action.onClick);
        if (action.keepOpen === true) keepOpen.add(actionId);
      });
      if (keepOpen.size) keepOpenByToastId.set(toastId, keepOpen);
      else keepOpenByToastId.delete(toastId);
      if (nextHandlers.size) toastActionHandlers.set(toastId, nextHandlers);
      else toastActionHandlers.delete(toastId);
    }

    function pruneToastActionHandlers(toasts) {
      const activeToastIds = new Set(
        (Array.isArray(toasts) ? toasts : []).map((toast) => String(toast?.id || '').trim()).filter(Boolean)
      );
      [toastActionHandlers, keepOpenByToastId].forEach((byToastId) => {
        [...byToastId.keys()].forEach((toastId) => {
          if (!activeToastIds.has(toastId)) byToastId.delete(toastId);
        });
      });
    }

    function getOverflowCount() {
      return typeof toastStore.getOverflowCount === 'function' ? toastStore.getOverflowCount() : 0;
    }

    function resolveEyebrow(toast) {
      const title = String(toast.title || '').trim();
      if (!title || GENERIC_TITLES[title.toLowerCase()]) {
        return '';
      }
      return title;
    }

    function resolveMessage(toast) {
      const message = String(toast.message || '').trim();
      const repeatCount = Number(toast.repeatCount) || 1;
      return repeatCount > 1 ? `${message} ×${repeatCount}` : message;
    }

    // Built from what is actually on screen — after eyebrow suppression and the
    // repeat suffix — so the key cannot go stale against the rendered text.
    function buildRenderKey(toast) {
      const actions = (Array.isArray(toast.actions) ? toast.actions : [])
        .map((action) => [action.id, action.label, action.kind].join(SEP))
        .join(SEP);
      return [
        toast.tone,
        resolveEyebrow(toast),
        resolveMessage(toast),
        toast.dismissible ? '1' : '0',
        actions,
      ].join(SEP);
    }

    function createToneMark(tone) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      Object.keys(MARK_ATTRIBUTES).forEach((name) => svg.setAttribute(name, MARK_ATTRIBUTES[name]));
      (TONE_MARK_PATHS[tone] || TONE_MARK_PATHS.info).forEach((definition) => {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', definition);
        svg.appendChild(path);
      });
      return svg;
    }

    function createDismissControl(toastId) {
      const actionBtn = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
        || (typeof require === 'function' ? require('../inventory/action-button') : null);
      return actionBtn.createElement(document, {
        plain: true,
        className: 'inv-toast__dismiss',
        dataset: { 'toast-dismiss': toastId },
        ariaLabel: jt('toast.dismissNotification', 'Dismiss notification'),
        title: jt('toast.dismissNotification', 'Dismiss notification'),
        textContent: '×',
      });
    }

    // Drains in CSS, paused while the stack is held, as the store's clock is.
    function syncCountdown(node, toast) {
      const existing = node.querySelector(':scope > .inv-toast__countdown');
      const countdownMs = Number(toast.countdownMs) || 0;
      const key = countdownMs > 0 ? `${toast.createdAt}:${countdownMs}` : '';
      if (existing && existing.dataset.countdownKey === key) return;
      if (existing) existing.remove();
      if (!key) return;
      // A promoted toast gets a new node: start from the time left.
      const remainingMs = Math.min(countdownMs, Number(toastStore.getRemainingMs?.(toast.id)) || countdownMs);
      const line = document.createElement('div');
      line.className = 'inv-toast__countdown';
      line.setAttribute('aria-hidden', 'true');
      line.dataset.countdownKey = key;
      line.style.setProperty('--toast-countdown-ms', `${Math.round(remainingMs)}ms`);
      line.style.setProperty('--toast-countdown-from', String(Math.round((remainingMs / countdownMs) * 1000) / 1000));
      node.appendChild(line);
    }

    function syncToastStructure(node, toast) {
      const mark = createToneMark(toast.tone);
      const existingMark = node.querySelector('.inv-toast__mark');
      if (existingMark) existingMark.replaceWith(mark);
      else node.insertBefore(mark, node.firstChild);

      const dismiss = node.querySelector('.inv-toast__dismiss');
      if (toast.dismissible && !dismiss) node.appendChild(createDismissControl(toast.id));
      else if (!toast.dismissible && dismiss) dismiss.remove();
    }

    function buildToastNode(toast) {
      const node = document.createElement('section');
      node.className = `inv-toast inv-toast--${toast.tone}`;
      node.setAttribute('role', TOAST_ALERT_TONES[toast.tone] ? 'alert' : 'status');
      node.dataset.toastId = toast.id;

      node.appendChild(createToneMark(toast.tone));

      const body = document.createElement('div');
      body.className = 'inv-toast__body';
      node.appendChild(body);

      if (toast.dismissible) {
        node.appendChild(createDismissControl(toast.id));
      }
      return node;
    }

    // Refills the body of an existing (or freshly built) node. Never touches
    // the node itself, so identity and focus survive.
    function paintToastBody(node, toast) {
      const body = node.querySelector('.inv-toast__body');
      if (!body) {
        return;
      }
      body.textContent = '';

      const eyebrow = resolveEyebrow(toast);
      if (eyebrow) {
        const eyebrowNode = document.createElement('p');
        eyebrowNode.className = 'inv-toast__eyebrow';
        eyebrowNode.textContent = eyebrow;
        body.appendChild(eyebrowNode);
      }

      const message = document.createElement('p');
      message.className = 'inv-toast__message';
      // A message can quote user or model text (a memory suggestion) in another script.
      message.dir = 'auto';
      message.textContent = resolveMessage(toast);
      body.appendChild(message);

      const actions = Array.isArray(toast.actions) ? toast.actions : [];
      if (!actions.length) {
        return;
      }
      const actionRow = document.createElement('div');
      actionRow.className = 'inv-toast__actions';
      actions.forEach((action) => {
        const kind = String(action.kind || 'secondary');
        const button = createTextAction(`inv-toast__action inv-toast__action--${kind}`, String(action.label || 'Action'));
        button.dataset.toastId = toast.id;
        button.dataset.toastActionId = String(action.id || '');
        actionRow.appendChild(button);
      });
      body.appendChild(actionRow);
    }

    function createTextAction(className, label) {
      const actionBtn = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
        || (typeof require === 'function' ? require('../inventory/action-button') : null);
      return actionBtn.createElement(document, {
        plain: true,
        className,
        textContent: label,
      });
    }

    function detachToastNode(toastId, node) {
      nodesById.delete(toastId);
      toastActionHandlers.delete(toastId);
      keepOpenByToastId.delete(toastId);
      if (node && node.parentNode) {
        node.parentNode.removeChild(node);
      }
    }

    // One exit path for both manual dismissal and timer expiry, so an
    // auto-dismissed toast animates out instead of being yanked.
    function beginNodeExit(toastId, node) {
      if (!node || node.classList.contains('toast-exiting')) {
        return;
      }
      // In environments without CSS animation support (jsdom tests) and under
      // prefers-reduced-motion, animationName computes to 'none' and the node
      // is removed synchronously rather than waiting for an animationend that
      // will never fire.
      const view = typeof globalThis !== 'undefined' ? globalThis.window : null;
      const style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(node) : null;
      if (!style || !style.animationName || style.animationName === 'none') {
        detachToastNode(toastId, node);
        return;
      }

      node.classList.add('toast-exiting');
      let fallbackTimer = null;
      let cleaned = false;
      const cleanup = (event) => {
        if (cleaned || (event && event.target !== node)) return;
        cleaned = true;
        clearTimeout(fallbackTimer);
        node.removeEventListener('animationend', cleanup);
        detachToastNode(toastId, node);
      };
      // animationend bubbles; only the toast's own exit counts, not its countdown line.
      node.addEventListener('animationend', cleanup);
      // Derived from the live exit animation so preset-scaled durations (e.g.
      // calm 180ms) never race the timer into a mid-animation removal; the
      // buffer covers event-delivery slop.
      const exitSeconds = parseFloat(view.getComputedStyle(node).animationDuration);
      fallbackTimer = setTimeout(() => cleanup(), Number.isFinite(exitSeconds) ? exitSeconds * 1000 + 60 : 150);
    }

    // Queued count, plus Clear all once sticky toasts can pile up. Rebuilt
    // only on a content change, so a focused Clear all keeps focus.
    function renderOverflowLine(count, canClearAll) {
      if (count <= 0 && !canClearAll) {
        if (overflowNode && overflowNode.parentNode) {
          overflowNode.parentNode.removeChild(overflowNode);
        }
        overflowNode = null;
        return;
      }
      const label = count > 0
        ? jtn('toast.moreNotifications', count, { count }, '1 more notification', '{count} more notifications')
        : '';
      const key = `${label}${SEP}${canClearAll ? '1' : '0'}`;
      overflowNode = overflowNode || document.createElement('p');
      if (overflowNode.dataset.renderKey !== key) {
        overflowNode.dataset.renderKey = key;
        overflowNode.className = `toast-viewport__overflow${canClearAll ? ' toast-viewport__overflow--actions' : ''}`;
        // Promoted toasts announce themselves; the count would be noise.
        if (canClearAll) overflowNode.removeAttribute('aria-hidden');
        else overflowNode.setAttribute('aria-hidden', 'true');
        overflowNode.textContent = '';
        const countNode = canClearAll ? document.createElement('span') : overflowNode;
        if (canClearAll) countNode.setAttribute('aria-hidden', 'true');
        countNode.textContent = label;
        if (canClearAll) {
          if (label) overflowNode.appendChild(countNode);
          const clearAll = createTextAction('inv-toast__action', jt('toast.clearAll', 'Clear all'));
          clearAll.dataset.toastClearAll = '';
          overflowNode.appendChild(clearAll);
        }
      }
      if (toastViewport.lastChild !== overflowNode) toastViewport.appendChild(overflowNode);
    }

    // Like each ×: an Undo toast's work goes through.
    function clearAllToasts() {
      toastIdsByDedupeKey.clear();
      toastStore.dismissAll?.();
      renderToastViewport();
    }

    // Split view (gate D14, 2026-09-26): with two panes on the chat view the stack starts below
    // pane 1's header row (styles/toast.css reads --toast-split-top). Measured per render: the
    // row's position follows the font scale, and toasts are rare.
    function syncSplitOffset() {
      const doc = toastViewport.ownerDocument;
      const headerRow = doc?.documentElement?.dataset?.activeView === 'chat'
        ? doc.querySelector('#chatView[data-pane-count="2"] > .chat-pane[data-pane-id="1"] > .chat-timeline-utility-cluster')
        : null;
      const bottom = headerRow ? headerRow.getBoundingClientRect().bottom : 0;
      if (bottom > 0) toastViewport.style.setProperty('--toast-split-top', `${Math.ceil(bottom) + 8}px`);
      else toastViewport.style.removeProperty('--toast-split-top');
    }

    function renderToastViewport() {
      if (!toastViewport) {
        return;
      }
      syncSplitOffset();
      const toasts = toastStore.getSnapshot();
      pruneToastActionHandlers(toasts);

      const liveIds = new Set(toasts.map((toast) => toast.id));
      [...nodesById.keys()].forEach((toastId) => {
        if (!liveIds.has(toastId)) {
          beginNodeExit(toastId, nodesById.get(toastId));
        }
      });

      let cursor = toastViewport.firstChild;
      toasts.forEach((toast) => {
        let node = nodesById.get(toast.id);
        if (!node) {
          node = buildToastNode(toast);
          nodesById.set(toast.id, node);
        }
        const renderKey = buildRenderKey(toast);
        if (node.dataset.renderKey !== renderKey) {
          node.className = `inv-toast inv-toast--${toast.tone}`;
          node.setAttribute('role', TOAST_ALERT_TONES[toast.tone] ? 'alert' : 'status');
          syncToastStructure(node, toast);
          paintToastBody(node, toast);
          node.dataset.renderKey = renderKey;
        }
        syncCountdown(node, toast);
        if (cursor === node) {
          cursor = node.nextSibling;
          return;
        }
        toastViewport.insertBefore(node, cursor);
      });

      const overflowCount = getOverflowCount();
      const canClearAll = toasts.length + overflowCount >= 2
        && typeof toastStore.hasSticky === 'function' && toastStore.hasSticky();
      renderOverflowLine(overflowCount, canClearAll);
    }

    function dismissToast(ref, options = {}) {
      // A toast id, or the dedupeKey it was shown with (the store dismisses by
      // id only; ids are generated, keys are `source:...`, so they never clash).
      // With options.shownBefore (a Date.now() value) a keyed toast shown or
      // re-shown at or after that moment stays: a turn's completion clears the
      // failure before it, never one a queued send raised meanwhile.
      const keyed = toastIdsByDedupeKey.get(ref) || null;
      if (keyed && Number.isFinite(options.shownBefore) && keyed.shownAt >= options.shownBefore) return;
      const toastId = keyed ? keyed.id : ref;
      // The store emits, the reconcile pass notices the departure, and
      // beginNodeExit animates the node out.
      toastStore.dismiss(toastId);
      toastIdsByDedupeKey.forEach((entry, key) => {
        if (entry.id === toastId) toastIdsByDedupeKey.delete(key);
      });
      renderToastViewport();
    }

    function showToastMessage(message, options = {}) {
      const nextMessage = String(message || '').trim();
      if (!nextMessage) {
        return '';
      }
      const actions = (Array.isArray(options.actions) ? options.actions : []).map((action, index) => {
        const source = action && typeof action === 'object' ? action : {};
        const label = String(source.label || '').trim();
        return label ? {
          id: String(source.id || `toast_action_${index + 1}`).trim() || `toast_action_${index + 1}`,
          label,
          kind: String(source.kind || '').trim() === 'primary' ? 'primary' : 'secondary',
          onClick: typeof source.onClick === 'function' ? source.onClick : null,
          keepOpen: source.keepOpen === true,
        } : null;
      }).filter(Boolean);
      const payload = {
        message: nextMessage,
        title: String(options.title || '').trim(),
        tone: String(options.tone || 'info').trim() || 'info',
        source: String(options.source || '').trim(),
        sessionId: String(options.sessionId || '').trim(),
        dedupeKey: String(options.dedupeKey || '').trim(),
        dismissible: !Object.prototype.hasOwnProperty.call(options, 'dismissible') || Boolean(options.dismissible),
        actions: actions.map((action) => ({
          id: action.id,
          label: action.label,
          kind: action.kind,
        })),
      };
      // Forward these ONLY when the caller supplied them. Passing them
      // unconditionally defeats the store's hasOwnProperty check and silently
      // overrides every per-tone default.
      if (Object.prototype.hasOwnProperty.call(options, 'sticky')) {
        payload.sticky = Boolean(options.sticky);
      }
      if (Object.prototype.hasOwnProperty.call(options, 'durationMs')) {
        payload.durationMs = options.durationMs;
      }
      if (options.countdown === true) payload.countdown = true;
      if (typeof options.onExpire === 'function') payload.onExpire = options.onExpire;
      const toastId = enqueueToast(payload);
      if (payload.dedupeKey) {
        toastIdsByDedupeKey.set(payload.dedupeKey, { id: toastId, shownAt: Date.now() });
      }
      registerToastActions(toastId, actions);
      return toastId;
    }

    function showShellErrorToast(message, options = {}) {
      const source = String(options.source || TOAST_SOURCE.shellAction || TOAST_SOURCE.composerAction).trim();
      const nextMessage = String(message || '').trim();
      return showToastMessage(nextMessage, {
        title: String(options.title || jt('toast.errors.actionFailedTitle', 'Action Failed')).trim(),
        tone: 'danger',
        sticky: true,
        source,
        // Scoped to the message, not just the source: a bare `${source}:error`
        // key makes "Export failed" silently replace "Delete failed".
        dedupeKey: String(options.dedupeKey || `${source}:${hashMessage(nextMessage)}`).trim(),
      });
    }

    function toErrorMessage(error, fallback) {
      const direct = String(error && error.message || error || '').trim();
      return direct || String(fallback || jt('toast.errors.somethingWentWrong', 'Something went wrong.')).trim();
    }

    function showSessionActionError(error, title) {
      const message = toErrorMessage(error, jt('toast.errors.sessionActionFailed', 'Session action failed.'));
      return showShellErrorToast(message, {
        title: String(title || jt('toast.errors.sessionActionFailedTitle', 'Session Action Failed')).trim(),
        source: TOAST_SOURCE.sessionAction,
        dedupeKey: `${TOAST_SOURCE.sessionAction}:${hashMessage(message)}`,
      });
    }

    function showComposerActionError(error, title) {
      const message = toErrorMessage(error, jt('toast.errors.composerActionFailed', 'Composer action failed.'));
      return showShellErrorToast(message, {
        title: String(title || jt('toast.errors.composerActionFailedTitle', 'Composer Action Failed')).trim(),
        source: TOAST_SOURCE.composerAction,
        dedupeKey: `${TOAST_SOURCE.composerAction}:${hashMessage(message)}`,
      });
    }

    // Handler first, then the toast closes (unless keepOpen). An Undo must
    // cancel the onExpire work synchronously, before this dismissal.
    function runToastAction(toastId, actionId, reportActionError) {
      const handler = toastActionHandlers.get(toastId)?.get(actionId);
      if (typeof handler !== 'function') return;
      const source = String(toastStore.getSnapshot().find((toast) => toast.id === toastId)?.source || '').trim();
      const keepOpen = keepOpenByToastId.get(toastId)?.has(actionId) === true;
      let result;
      try { result = handler(); } catch (error) { result = Promise.reject(error); }
      if (!keepOpen) dismissToast(toastId);
      Promise.resolve(result).catch((error) => {
        const report = typeof reportActionError === 'function' ? reportActionError : showShellErrorToast;
        report(toErrorMessage(error, jt('toast.actionFailedMessage', 'Toast action failed.')), {
          title: jt('chat.settings.actionFailedTitle', 'Action Failed'),
          ...(source ? { source } : {}),
        });
      });
    }

    // Hovering or tabbing into the stack holds every countdown, so a toast can
    // actually be read (and its actions clicked) before it expires.
    // options.reportActionError: where a failed action is reported.
    function installToastViewportListeners(options = {}) {
      if (!toastViewport || typeof toastViewport.addEventListener !== 'function') {
        return function noopDispose() {};
      }
      const onClick = (event) => {
        const target = typeof event.target?.closest === 'function' ? event.target : null;
        const dismissButton = target?.closest('[data-toast-dismiss]');
        const actionButton = target?.closest('[data-toast-action-id]');
        const clearAll = target?.closest('[data-toast-clear-all]');
        if (!dismissButton && !actionButton && !clearAll) return;
        event.preventDefault();
        if (dismissButton) dismissToast(dismissButton.dataset.toastDismiss);
        else if (clearAll) clearAllToasts();
        else runToastAction(String(actionButton.dataset.toastId || '').trim(),
          String(actionButton.dataset.toastActionId || '').trim(), options.reportActionError);
      };
      const pause = () => { toastStore.pauseAll?.(); };
      const resume = () => { toastStore.resumeAll?.(); };
      const onKeyDown = (event) => {
        if (event.key !== 'Escape') {
          return;
        }
        const host = event.target && typeof event.target.closest === 'function'
          ? event.target.closest('[data-toast-id]')
          : null;
        if (!host) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        dismissToast(host.dataset.toastId);
      };
      const listeners = [
        ['pointerenter', pause], ['pointerleave', resume], ['focusin', pause], ['focusout', resume],
        ['keydown', onKeyDown], ['click', onClick],
      ];
      listeners.forEach(([type, listener]) => toastViewport.addEventListener(type, listener));
      return function disposeToastViewportListeners() {
        listeners.forEach(([type, listener]) => toastViewport.removeEventListener(type, listener));
      };
    }

    return {
      enqueueToast,
      dismissToast,
      clearAllToasts,
      runToastAction,
      renderToastViewport,
      installToastViewportListeners,
      showToastMessage,
      showShellErrorToast,
      toErrorMessage,
      showSessionActionError,
      showComposerActionError,
    };
  }

  return { createToastController };
});
