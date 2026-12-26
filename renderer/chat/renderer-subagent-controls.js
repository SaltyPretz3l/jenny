/* renderer/chat/renderer-subagent-controls.js -- shared live helper controls, drafts, and composer pill (row 257, UMD). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-subagent-monitor-view'),
      require('../inventory/action-button')
    );
    return;
  }
  root.rendererSubagentControls = factory(
    root.rendererSubagentMonitorView || {},
    root.inventoryActionButton
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (monitorView, actionButton) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn)
    || globalThis.jennyI18nPluralFallback
    || function (_k, count, params, one, other) { return String(count === 1 ? one : other).replace(/\{(\w+)\}/g, function (m, n) { return params && Object.prototype.hasOwnProperty.call(params, n) ? String(params[n]) : m; }); };

  const liveByAttempt = new Map(), settledAttempts = new Set(), settledAtSeq = new Map();
  const messagesByAttempt = new Map(), draftsByAttempt = new Map(), draftSessionByAttempt = new Map();
  const stopActionByAttempt = new Map(), noticeByAttempt = new Map(), sendingByAttempt = new Set(), pendingUnknownByAttempt = new Map();
  // Messages and notices outlive a helper's turn (a settled helper still shows them), so they are bounded like
  // settledAttempts instead of cleared on settle: the oldest goes past MAX_ATTEMPT_CACHE (JB-262).
  const MAX_ATTEMPT_CACHE = 256;
  const remember = (map, attemptId, value) => {
    map.delete(attemptId); map.set(attemptId, value);
    if (map.size > MAX_ATTEMPT_CACHE) map.delete(map.keys().next().value);
  };
  const NON_RETRYABLE_STOP = new Set(['write_helper_unsupported', 'capability_disabled', 'host_not_allowed', 'stopping']);
  const listeners = new Set();
  let unsubscribe = null, scrollListener = null, boundWin = null, boundState = null;
  let isBound = false, bindEpoch = 0, eventSeq = 0;
  // Background helpers of the chats on screen, by chat. A helper the owner started has no message row and no live
  // binding, and one whose turn is over loses its binding; this read is what the pill knows of either.
  const BACKGROUND_REREAD_MS = 4000;
  const backgroundByChat = new Map();
  let backgroundTimer = null;

  function api() {
    return (boundWin || globalThis)?.jennyShell?.subagentControl || null;
  }

  function notify() {
    for (const fn of [...listeners]) {
      try { fn(); } catch { /* advisory */ }
    }
    if (boundWin && boundState) syncComposerPills({ documentRef: boundWin.document, state: boundState });
    try { boundWin?.rendererSubagentHelpers?.refresh?.(); } catch { /* advisory */ }
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function mergeReceipts(a, b) {
    const map = new Map();
    for (const list of [a, b]) {
      for (const item of Array.isArray(list) ? list : []) {
        if (item && item.action_id) map.set(item.action_id, { ...map.get(item.action_id), ...item });
      }
    }
    return [...map.values()].sort((x, y) => (Number(x.sequence) || 0) - (Number(y.sequence) || 0));
  }

  function applyEvent(event) {
    if (!event || typeof event !== 'object') return;
    eventSeq += 1;
    if (event.sessionId && backgroundByChat.has(event.sessionId) && event.kind !== 'messages') void readBackground(event.sessionId);
    if ((event.kind === 'added' || event.kind === 'updated') && event.binding?.attemptId) {
      settledAttempts.delete(event.binding.attemptId); settledAtSeq.delete(event.binding.attemptId);
      liveByAttempt.set(event.binding.attemptId, event.binding);
      if (Array.isArray(event.binding.messages)) {
        remember(messagesByAttempt, event.binding.attemptId, event.binding.messages);
      }
      notify();
      return;
    }
    if ((event.kind === 'removed' || event.kind === 'settled') && event.attemptId) {
      liveByAttempt.delete(event.attemptId); stopActionByAttempt.delete(event.attemptId);
      settledAttempts.add(event.attemptId); settledAtSeq.set(event.attemptId, eventSeq);
      if (settledAttempts.size > 256) { const old = settledAttempts.values().next().value; settledAttempts.delete(old); settledAtSeq.delete(old); }
      if (Array.isArray(event.messages)) {
        remember(messagesByAttempt, event.attemptId, event.messages);
      }
      notify();
      return;
    }
    if (event.kind === 'messages' && event.attemptId && Array.isArray(event.messages)) {
      remember(messagesByAttempt, event.attemptId, event.messages);
      notify();
      return;
    }
    if (event.kind === 'session_cleared' && event.sessionId) {
      for (const [attemptId, binding] of [...liveByAttempt.entries()]) {
        if (binding.sessionId === event.sessionId) {
          liveByAttempt.delete(attemptId);
          stopActionByAttempt.delete(attemptId);
          noticeByAttempt.delete(attemptId);
          messagesByAttempt.delete(attemptId);
        }
      }
      for (const attemptId of [...draftsByAttempt.keys()]) {
        const ownerSession = draftSessionByAttempt.get(attemptId) || '';
        if (!ownerSession || ownerSession === event.sessionId) { draftsByAttempt.delete(attemptId); draftSessionByAttempt.delete(attemptId); pendingUnknownByAttempt.delete(attemptId); }
      }
      notify();
      return;
    }
    if (event.kind === 'project_cleared') {
      draftsByAttempt.clear(); draftSessionByAttempt.clear(); pendingUnknownByAttempt.clear(); notify();
    }
  }

  async function refreshLive(sessionId) {
    const bridge = api();
    if (typeof bridge?.listLive !== 'function') return [];
    const epoch = bindEpoch, startSeq = eventSeq;
    try {
      const res = await bridge.listLive(sessionId ? { sessionId } : {});
      if (epoch !== bindEpoch || res?.ok !== true || !Array.isArray(res.bindings)) return [];
      const seen = new Set();
      for (const binding of res.bindings) {
        if (!binding?.attemptId || (settledAtSeq.get(binding.attemptId) || 0) > startSeq) continue;
        seen.add(binding.attemptId);
        settledAttempts.delete(binding.attemptId); settledAtSeq.delete(binding.attemptId);
        liveByAttempt.set(binding.attemptId, binding);
        if (Array.isArray(binding.messages)) remember(messagesByAttempt, binding.attemptId, binding.messages);
      }
      for (const [attemptId, binding] of [...liveByAttempt.entries()]) {
        if ((!sessionId || binding.sessionId === sessionId) && !seen.has(attemptId)) {
          liveByAttempt.delete(attemptId);
        }
      }
      notify();
      return res.bindings;
    } catch {
      return [];
    }
  }

  async function readBackground(sessionId) {
    const bridge = api();
    if (typeof bridge?.listBackground !== 'function') return;
    const epoch = bindEpoch;
    if (!backgroundByChat.has(sessionId)) backgroundByChat.set(sessionId, []);
    const res = await Promise.resolve().then(() => bridge.listBackground({ sessionId })).catch(() => null);
    if (epoch !== bindEpoch || !backgroundByChat.has(sessionId)) return;
    if (!res && !backgroundByChat.get(sessionId).length) { backgroundByChat.delete(sessionId); return; } // asked again on the next sync
    const said = (helpers) => helpers.map((h) => `${h.helperSessionId}|${h.state}|${h.callKey}`).join();
    if (res?.ok === true && Array.isArray(res.helpers) && said(res.helpers) !== said(backgroundByChat.get(sessionId))) {
      backgroundByChat.set(sessionId, res.helpers);
      if (boundWin && boundState) syncComposerPills({ documentRef: boundWin.document, state: boundState });
    }
    rereadWhileRunning();
  }

  // An owner's Stop ends a background helper with no event, so a chat with one is read again until it has none.
  function rereadWhileRunning() {
    if (backgroundTimer !== null || !boundWin || ![...backgroundByChat.values()].some((helpers) => helpers.length)) return;
    backgroundTimer = boundWin.setTimeout(() => {
      backgroundTimer = null;
      for (const [id, helpers] of [...backgroundByChat]) if (helpers.length) void readBackground(id);
    }, BACKGROUND_REREAD_MS);
  }

  // Reads a chat once when it comes on screen and forgets the chats that left it.
  function watchBackground(shown) {
    for (const id of [...backgroundByChat.keys()]) if (!shown.has(id)) backgroundByChat.delete(id);
    for (const id of shown) if (!backgroundByChat.has(id)) void readBackground(id);
  }

  function overlayChild(child, sessionId) {
    if (!child || typeof child !== 'object') return child;
    const attemptId = String(child.attemptId || '').trim();
    const live = attemptId ? liveByAttempt.get(attemptId) : null;
    const cachedMessages = attemptId ? messagesByAttempt.get(attemptId) : null;
    const messages = mergeReceipts(child.messages, cachedMessages);
    const said = attemptId ? (noticeByAttempt.get(attemptId) || '') : '';
    const notice = child.terminal && said === jt('chat.subagentMonitor.stopping', 'Stopping…') ? '' : said; // it has stopped
    if (child.source === 'session') return { ...child, messages, controlNotice: notice }; // a helper shown from its own session (2C): no stream binding to merge
    if (child.terminal || !attemptId || (live && sessionId && live.sessionId !== sessionId)) {
      return { ...child, controlRef: '', canStop: false, canMessage: false, canPromote: false, messages, controlNotice: notice };
    }
    if (settledAttempts.has(attemptId)) {
      return { ...child, controlRef: '', canStop: false, canMessage: false, canPromote: false, uncertain: false, messages, controlNotice: notice };
    }
    if (live) {
      const stopping = live.status === 'stopping' || child.stopping === true;
      return {
        ...child,
        status: stopping ? 'stopping' : (live.status || child.status),
        statusLabel: stopping ? jt('chat.subagentMonitor.stopping', 'Stopping…') : child.statusLabel,
        stopping,
        controlRef: live.controlRef || '',
        canStop: live.canStop === true && !stopping,
        canMessage: live.canMessage === true && !stopping,
        canPromote: live.canPromote === true && !stopping,
        stopReason: live.stopReason || '',
        messageReason: live.messageReason || '',
        routeBound: live.routeBound === true,
        provider: live.provider || child.provider,
        model: live.model || child.model,
        uncertain: live.uncertain === true,
        messages,
        controlNotice: notice,
      };
    }
    return { ...child, messages, controlNotice: notice };
  }

  function overlayModel(model, sessionId) {
    if (!model || !Array.isArray(model.children)) return model;
    const children = model.children.map((child) => overlayChild(child, sessionId));
    const selected = model.selected ? (children.find((c) => c.key === model.selected.key) || model.selected) : null;
    return { ...model, children, selected };
  }

  function randomActionId(prefix) {
    const rand = typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    return `${prefix}_${rand}`;
  }

  function stopReasonCopy(reason) {
    if (reason === 'write_helper_unsupported') return jt('chat.subagentMonitor.stopWriteUnsupported', 'Stopping a writing helper is not available yet. Stop the turn to stop it.');
    if (reason === 'connection_uncertain') return jt('chat.subagentMonitor.stopUncertain', 'Connection lost — helper status is uncertain until reconciled.');
    if (reason === 'stopping') return jt('chat.subagentMonitor.stopping', 'Stopping…');
    return jt('chat.subagentMonitor.stopUnavailable', 'Stopping one helper is not available yet. Stop the turn to stop them all.');
  }

  async function stopHelper(child, sessionId, { announce, rerender } = {}) {
    const say = typeof announce === 'function' ? announce : () => {};
    const repaint = typeof rerender === 'function' ? rerender : notify;
    const bridge = api();
    const attemptId = String(child?.attemptId || '').trim();
    const controlRef = String(child?.controlRef || '').trim();
    if (!child || !attemptId || !controlRef || !sessionId || typeof bridge?.stop !== 'function') {
      say(stopReasonCopy(child?.stopReason));
      return { ok: false, reason: 'unavailable' };
    }
    let actionId = stopActionByAttempt.get(attemptId);
    if (!actionId) {
      actionId = randomActionId('stop');
      stopActionByAttempt.set(attemptId, actionId);
    }
    const epoch = bindEpoch;
    const existing = liveByAttempt.get(attemptId);
    if (existing) liveByAttempt.set(attemptId, { ...existing, status: 'stopping', canStop: false, canMessage: false, stopReason: 'stopping' });
    say(jt('chat.subagentMonitor.stoppingNamed', 'Stopping {label}…', { label: child.label || jt('chat.subagentMonitor.defaultHelper', 'helper') }));
    repaint();
    let res;
    try {
      res = await bridge.stop({ sessionId, controlRef, actionId });
    } catch {
      res = { ok: false, status: 'unknown', reason: 'transport_unavailable' };
    }
    if (epoch !== bindEpoch || settledAttempts.has(attemptId)) return res || { ok: false, status: 'already_settled' };
    if (res?.status === 'unknown') {
      if (existing) liveByAttempt.set(attemptId, { ...existing, status: existing.status, uncertain: true, canStop: false, stopReason: 'connection_uncertain' });
      const msg = jt('chat.subagentMonitor.stopUncertain', 'Connection lost — helper status is uncertain until reconciled.');
      remember(noticeByAttempt, attemptId, msg); say(msg); repaint(); return res;
    }
    if (res?.status === 'already_settled') {
      liveByAttempt.delete(attemptId); stopActionByAttempt.delete(attemptId); settledAttempts.add(attemptId); settledAtSeq.set(attemptId, ++eventSeq);
      say(jt('chat.subagentMonitor.alreadyFinished', 'That helper already finished.')); repaint(); return res;
    }
    if (res?.ok !== true) {
      const permanent = NON_RETRYABLE_STOP.has(res?.reason);
      if (existing) liveByAttempt.set(attemptId, { ...existing, canStop: !permanent, stopReason: permanent ? (res?.reason || '') : '' });
      stopActionByAttempt.delete(attemptId);
      const msg = stopReasonCopy(res?.reason);
      remember(noticeByAttempt, attemptId, msg); say(msg); repaint(); return res || { ok: false, reason: 'rejected' };
    }
    noticeByAttempt.delete(attemptId);
    notify();
    return res;
  }

  function messageReasonCopy(reason) {
    if (reason === 'empty_message') return jt('chat.subagentMonitor.msgEmpty', 'Enter a message before sending.');
    if (reason === 'message_too_large') return jt('chat.subagentMonitor.msgTooLarge', 'Messages to a helper can be at most 4 KiB.');
    if (reason === 'queue_full') return jt('chat.subagentMonitor.msgQueueFull', 'This helper already has the maximum of 8 messages queued.');
    if (reason === 'route_unbound') return jt('chat.subagentMonitor.msgRouteUnbound', 'Draft is saved here. Send enables once this helper starts and its model is chosen.');
    if (reason === 'route_mismatch') return jt('chat.subagentMonitor.msgRouteMismatch', 'This helper moved to a different model. Review the destination and try again.');
    if (reason === 'write_helper_unsupported') return jt('chat.subagentMonitor.msgWriteUnsupported', 'Messaging a writing helper is not available yet.');
    return jt('chat.subagentMonitor.messagesUnavailable', 'A helper cannot take messages while it works. It reports back to Jenny when it finishes.');
  }

  async function sendMessage(child, sessionId, text, { actionId, announce, rerender } = {}) {
    const say = typeof announce === 'function' ? announce : () => {};
    const repaint = typeof rerender === 'function' ? rerender : notify;
    const bridge = api();
    const attemptId = String(child?.attemptId || '').trim();
    const controlRef = String(child?.controlRef || '').trim();
    const helperSessionId = controlRef ? '' : String(child?.helperSessionId || '').trim(); // no stream binding: the helper's session takes the message (2C)
    if (!child || !attemptId || !(controlRef || helperSessionId) || !sessionId || typeof bridge?.[helperSessionId ? 'messageHelper' : 'sendMessage'] !== 'function') {
      say(messageReasonCopy(child?.messageReason));
      return { ok: false, status: 'not_delivered', reason: 'unavailable' };
    }
    if (sendingByAttempt.has(attemptId)) return { ok: false, status: 'not_delivered', reason: 'send_in_flight' };
    const bodyText = String(text || '');
    const prevUnknown = pendingUnknownByAttempt.get(attemptId);
    const id = actionId || (prevUnknown?.text === bodyText ? prevUnknown.actionId : randomActionId('msg'));
    const epoch = bindEpoch;
    sendingByAttempt.add(attemptId);
    let res;
    try {
      res = await (helperSessionId ? bridge.messageHelper({ sessionId, helperSessionId, actionId: id, text: bodyText }) : bridge.sendMessage({
        sessionId, controlRef, actionId: id, text: bodyText,
        ...(child.provider ? { expectedProvider: child.provider } : {}),
        ...(child.model ? { expectedModel: child.model } : {}),
      }));
    } catch {
      res = { ok: false, status: 'delivery_unknown', reason: 'transport_unavailable' };
    } finally {
      sendingByAttempt.delete(attemptId);
    }
    if (epoch !== bindEpoch) return res;
    if (res?.ok === true) {
      clearDraft(attemptId); pendingUnknownByAttempt.delete(attemptId); noticeByAttempt.delete(attemptId);
      say(jt('chat.subagentMonitor.msgQueued', 'Message queued for {label}.', { label: child.label || jt('chat.subagentMonitor.defaultHelper', 'helper') }));
    } else if (res?.status === 'delivery_unknown') {
      setDraft(attemptId, bodyText, sessionId); pendingUnknownByAttempt.set(attemptId, { actionId: id, text: bodyText });
      const msg = jt('chat.subagentMonitor.msgUnknown', 'Connection lost — delivery is unknown. Do not assume it was sent.');
      remember(noticeByAttempt, attemptId, msg); say(msg);
    } else {
      const msg = messageReasonCopy(res?.reason);
      remember(noticeByAttempt, attemptId, msg); say(msg);
    }
    repaint();
    return res;
  }

  // The detail's notice line for one helper (Stop's outcome for a helper shown from its session).
  function setNotice(attemptId, text) {
    if (!attemptId) return;
    if (text) remember(noticeByAttempt, attemptId, String(text)); else noticeByAttempt.delete(attemptId);
  }

  function getDraft(attemptId) { return attemptId ? (draftsByAttempt.get(attemptId) || '') : ''; }
  function setDraft(attemptId, text, sessionId) {
    if (!attemptId) return;
    if (text) {
      draftsByAttempt.set(attemptId, String(text));
      const sid = String(sessionId || liveByAttempt.get(attemptId)?.sessionId || boundState?.currentSessionId || '').trim();
      if (sid) draftSessionByAttempt.set(attemptId, sid);
    } else {
      draftsByAttempt.delete(attemptId);
      draftSessionByAttempt.delete(attemptId);
    }
  }
  function clearDraft(attemptId) {
    if (!attemptId) return;
    draftsByAttempt.delete(attemptId);
    draftSessionByAttempt.delete(attemptId);
  }

  function activeHelperCounts(state, sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { total: 0, running: 0, queued: 0 };
    const byKey = new Map();
    const view = monitorView || globalThis.rendererSubagentMonitorView || {};
    const messages = state?.messagesBySession?.get?.(sid) || [];
    const rows = typeof view.helperRuns === 'function' ? view.helperRuns(messages) : [];
    const calls = new Set();
    for (const row of rows) {
      if (!row || !row.live || (row.attemptId && settledAttempts.has(row.attemptId))) continue;
      const key = row.attemptId || row.childKey || row.id;
      if (key) byKey.set(key, row.status === 'queued' ? 'queued' : 'running');
      calls.add(`${row.toolCallId}|${Number(row.ordinal)}`);
    }
    for (const binding of liveByAttempt.values()) {
      if (binding.sessionId !== sid || settledAttempts.has(binding.attemptId)) continue;
      byKey.set(binding.attemptId, binding.status === 'queued' ? 'queued' : 'running');
      calls.add(`${binding.toolCallId}|${/:task:(\d+)$/.exec(binding.childTaskId)?.[1]}`);
    }
    for (const helper of backgroundByChat.get(sid) || []) {
      if (!helper.callKey || !calls.has(helper.callKey)) byKey.set(helper.helperSessionId, helper.state === 'queued' ? 'queued' : 'running');
    }
    let running = 0;
    let queued = 0;
    for (const st of byKey.values()) {
      if (st === 'queued') queued += 1;
      else running += 1;
    }
    return { total: running + queued, running, queued };
  }

  function pillSummaryText({ total, running, queued }) {
    const head = jtn('chat.subagentControls.pillCount', total, { count: total }, '{count} helper', '{count} helpers');
    const parts = [head];
    if (running > 0 && queued > 0) {
      parts.push(jt('chat.subagentControls.pillRunningQueued', '{running} running · {queued} queued', { running, queued }));
    } else if (running > 0) {
      parts.push(jt('chat.subagentControls.pillRunning', 'running'));
    } else if (queued > 0) {
      parts.push(jt('chat.subagentControls.pillQueued', 'queued'));
    }
    return parts.join(' · ');
  }

  function syncComposerPills({ documentRef, state } = {}) {
    const doc = documentRef || boundWin?.document;
    if (!doc?.querySelectorAll) return;
    const wraps = [...doc.querySelectorAll('.composer-wrap')];
    const shown = new Set();
    for (const wrap of wraps) {
      const paneEl = wrap.closest?.('[data-pane-id]');
      const paneId = paneEl ? Number(paneEl.getAttribute('data-pane-id')) : -1;
      const paneSession = paneId >= 0 && Array.isArray(state?.panes?.panes) ? state.panes.panes[paneId]?.sessionId : '';
      const sid = String(paneSession || state?.currentSessionId || '').trim();
      if (sid) shown.add(sid);
      const counts = activeHelperCounts(state, sid);
      let host = wrap.querySelector?.(':scope > .subagent-composer-pill');
      if (counts.total === 0) {
        if (host) { host.hidden = true; host.replaceChildren(); }
        continue;
      }
      if (!host) {
        host = doc.createElement('div');
        host.className = 'subagent-composer-pill';
        const composer = wrap.querySelector(':scope > .composer');
        if (composer) wrap.insertBefore(host, composer);
        else wrap.appendChild(host);
      }
      const label = pillSummaryText(counts);
      const nextKey = `${sid}|${label}`;
      if (host.dataset.pillKey !== nextKey || host.hidden) {
        host.dataset.pillKey = nextKey;
        host.hidden = false;
        const btn = actionButton || globalThis.inventoryActionButton;
        const dot = '<span class="status-dot status-dot--active session-rail-dot-pulse" aria-hidden="true"></span>';
        const aria = jt('chat.subagentControls.pillAriaHelpers', 'Open Helpers: {summary}', { summary: label });
        const esc = ((globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null))?.escapeHtml) || ((v) => String(v));
        host.innerHTML = typeof btn === 'function'
          ? btn({
            id: paneId >= 0 ? `subagent-composer-pill-${paneId}` : 'subagent-composer-pill', plain: true, className: 'subagent-composer-pill-btn',
            ariaLabel: aria, title: aria, dataset: { 'subagent-composer-pill': sid },
            trustedHtml: `${dot}<span class="subagent-composer-pill-text">${esc(label)}</span>`,
          })
          : '';
        const buttonEl = host.querySelector('[data-subagent-composer-pill]');
        if (buttonEl) {
          buttonEl.addEventListener('click', (event) => {
            event.preventDefault();
            const target = boundWin || globalThis;
            if (typeof target.rendererSubagentHelpers?.open === 'function') {
              target.rendererSubagentHelpers.open({ sessionId: sid, opener: buttonEl });
            } else {
              target.rendererChatWorkbenchController?.openView?.('helpers', { opener: buttonEl });
            }
          });
        }
      }
    }
    if (isBound) watchBackground(shown);
  }

  // Row 257 C9: the reader's place in the detail body, per helper and tab. A running Transcript is kept at its end after a
  // paint when it was there before it (or on that tab's first paint), its last paint included; a reader who scrolled up,
  // selected text or is inside an opened row stays where they are.
  const END_PX = 48, MAX_PLACES = 128;
  const places = new Map(), shownByHost = new WeakMap();
  const atEnd = (body) => body.scrollHeight - body.scrollTop - body.clientHeight <= END_PX;
  const detailBody = (host) => host?.querySelector?.('.subagent-monitor-body[data-subagent-page="detail"]') || null;

  function isReading(body) {
    const doc = body.ownerDocument;
    const selection = doc.defaultView?.getSelection?.();
    if (selection && !selection.isCollapsed && body.contains(selection.anchorNode)) return true;
    const active = doc.activeElement;
    if (!active || !body.contains(active)) return false;
    return [...body.querySelectorAll('[data-inv-collapsible][aria-expanded="true"]')]
      .some((row) => row === active || doc.getElementById(row.getAttribute('aria-controls'))?.contains(active));
  }

  // `write` paints `host`; `place` is what it paints ({ key, tab, running }), null when that is no helper's detail.
  function keepPlace(host, place, write) {
    const before = detailBody(host);
    const { key: shown = '', running: ran = false } = (before && shownByHost.get(host)) || {};
    if (shown) rememberPlace(shown, before);
    const key = place ? `${place.key}|${place.tab}` : '';
    const follows = Boolean(place?.running) && place.tab === 'transcript';
    const stayedAtEnd = place?.tab === 'transcript' && (follows || ran) && shown === key && atEnd(before) && !isReading(before);
    write();
    const body = detailBody(host);
    if (!body || !key) { shownByHost.delete(host); return; }
    if (shown !== key) {
      const kept = places.get(key);
      if (follows && (!kept || kept.end)) body.scrollTop = body.scrollHeight;
      else if (kept) body.scrollTop = kept.top;
      else if (shown) body.scrollTop = 0; // another tab's place is not this one's
    } else if (stayedAtEnd) body.scrollTop = body.scrollHeight;
    shownByHost.set(host, { key, running: place.running });
    if (place.tab === 'transcript') syncJumpToLatest(host);
  }

  function rememberPlace(key, body) {
    places.delete(key);
    places.set(key, { top: Number(body.scrollTop) || 0, end: atEnd(body) });
    if (places.size > MAX_PLACES) places.delete(places.keys().next().value);
  }

  function bind({ windowRef, state } = {}) {
    const targetWin = windowRef || globalThis;
    if (isBound && boundWin === targetWin) return;
    dispose();
    isBound = true;
    boundWin = targetWin;
    boundState = state || null;
    const bridge = api();
    if (typeof bridge?.onChanged === 'function') unsubscribe = bridge.onChanged(applyEvent);
    if (boundWin?.document?.addEventListener) {
      scrollListener = (event) => {
        const target = event?.target;
        if (!target?.classList?.contains?.('subagent-monitor-body')) return;
        syncJumpToLatest(target.closest?.('.subagent-monitor-shell') || target.parentElement);
      };
      boundWin.document.addEventListener('scroll', scrollListener, { capture: true, passive: true });
    }
    void refreshLive();
    // Ctrl+B / palette helper promotion (2E) loads only once a chat has helpers, never at boot.
    void Promise.resolve(targetWin.scriptLoaderUtils?.ensureScript?.({ src: 'renderer/chat/renderer-subagent-promote-shortcut.js', isReady: () => Boolean(targetWin.rendererSubagentPromoteShortcut) })).catch(() => {});
    if (boundState) syncComposerPills({ documentRef: boundWin.document, state: boundState });
  }

  function dispose() {
    if (typeof unsubscribe === 'function') { try { unsubscribe(); } catch { /* ignore */ } }
    unsubscribe = null;
    if (scrollListener && boundWin?.document?.removeEventListener) {
      try { boundWin.document.removeEventListener('scroll', scrollListener, true); } catch { /* ignore */ }
    }
    bindEpoch += 1;
    if (backgroundTimer !== null) boundWin?.clearTimeout?.(backgroundTimer);
    backgroundTimer = null; backgroundByChat.clear();
    isBound = false; scrollListener = null; boundWin = null; boundState = null;
    liveByAttempt.clear(); settledAttempts.clear(); settledAtSeq.clear();
    messagesByAttempt.clear(); draftsByAttempt.clear(); draftSessionByAttempt.clear();
    stopActionByAttempt.clear(); noticeByAttempt.clear(); sendingByAttempt.clear(); pendingUnknownByAttempt.clear();
    listeners.clear(); places.clear();
  }

  function submitMessageFromRoot({ child, sessionId, rootEl, announce, rerender }) {
    const input = rootEl?.querySelector?.('textarea[data-subagent-message]');
    if (!input || !child) return false;
    const text = input.value;
    void sendMessage(child, sessionId, text, { announce, rerender }).then((res) => {
      if (res?.ok === true && input.isConnected) input.value = '';
    });
    return true;
  }

  function handleMonitorClick(event, ctx) {
    const sendBtn = event.target?.closest?.('[data-subagent-message-send]');
    if (sendBtn) {
      event.preventDefault();
      if (sendBtn.getAttribute('aria-disabled') === 'true') {
        ctx.announce?.(sendBtn.getAttribute('title') || '');
        return true;
      }
      return submitMessageFromRoot(ctx);
    }
    if (event.target?.closest?.('[data-subagent-jump-latest]')) {
      event.preventDefault();
      const body = ctx.rootEl?.querySelector?.('.subagent-monitor-body');
      if (body) body.scrollTop = body.scrollHeight;
      const wrap = ctx.rootEl?.querySelector?.('.subagent-jump-wrap');
      if (wrap) wrap.hidden = true;
      return true;
    }
    return false;
  }

  function handleMonitorKeydown(event, ctx) {
    const input = event.target?.closest?.('textarea[data-subagent-message]');
    if (!input) return false;
    if (event.key === 'Enter' && !event.shiftKey) {
      if (event.isComposing || event.keyCode === 229) return true;
      event.preventDefault();
      const sendBtn = ctx.rootEl?.querySelector?.('[data-subagent-message-send]');
      if (!sendBtn || sendBtn.getAttribute('aria-disabled') === 'true') {
        ctx.announce?.(sendBtn?.getAttribute('title') || '');
        return true;
      }
      return submitMessageFromRoot(ctx);
    }
    return false;
  }

  function handleMonitorInput(event, child) {
    const input = event.target?.closest?.('textarea[data-subagent-message]');
    if (!input) return false;
    const attemptId = String(input.getAttribute('data-subagent-message') || child?.attemptId || '').trim();
    if (attemptId && attemptId !== 'true') setDraft(attemptId, input.value);
    return true;
  }

  function syncJumpToLatest(rootEl) {
    const body = rootEl?.querySelector?.('.subagent-monitor-body');
    const wrap = rootEl?.querySelector?.('.subagent-jump-wrap');
    if (!body || !wrap) return;
    const away = (body.scrollHeight - body.scrollTop - body.clientHeight) > 48;
    wrap.hidden = !away;
  }

  return {
    activeHelperCounts, applyEvent, bind, clearDraft, dispose,
    getBoundSessionId: () => String(boundState?.currentSessionId || '').trim(),
    getDraft, getLive: (attemptId) => liveByAttempt.get(attemptId) || null,
    liveBindings: (sessionId) => [...liveByAttempt.values()].filter((b) => b.sessionId === sessionId).map((b) => ({ ...b })),
    getMessages: (attemptId) => messagesByAttempt.get(attemptId) || [],
    handleMonitorClick, handleMonitorInput, handleMonitorKeydown, keepPlace, messageReasonCopy,
    onChange, overlayChild, overlayModel, refreshLive,
    sendMessage, setDraft, setNotice, stopHelper, stopReasonCopy, syncComposerPills, syncJumpToLatest,
  };
});
