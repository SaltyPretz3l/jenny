/* renderer/chat/renderer-approval-explain.js -- "Explain this" on a waiting permission card (row 289 C7).
 *
 * The card carries the link (renderer-approval-card-layout.js); this module asks the main process, holds
 * what came back per request, and draws it inside the card. It answers nothing: the text is shown and
 * never read to decide anything. The words are a model's, so they are written as text only; a name in
 * backticks sits in a code element, itself filled as text.
 *
 * One instance per pane, made by the pane's approval card bindings. The dock says which cards it drew
 * and which it still holds; a card that waits in the chat itself is read from `timeline`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalExplain = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // The inventory's button: a startup script, loaded before this lazy module.
  const actionButton = globalThis.inventoryActionButton || (typeof require === 'function' ? require('../inventory/action-button') : null);

  const MAX_REQUESTS = 16;
  const BUSY_POLL_MS = 3000;
  // Reasons that grey the link; only a busy model is asked about again.
  const GREYED_REASONS = new Set(['model_busy', 'model_not_loaded', 'chat_locked', 'force_local_blocked', 'team_model_active']);
  const LINK = '[data-approval-explain]';
  const CONTROL = '[data-approval-explain-control]';
  const PANEL = '.tool-approval-explain';
  const NOTE = '[data-approval-explain-note]';
  // Where the keyboard goes when the control that held it is gone.
  const NEXT_CONTROL = Object.freeze({ writing: 'stop', done: 'hide', failed: 'retry' });

  const readyText = () => jt('approval.explain.ready', 'Jenny’s explanation is ready');
  const failedText = () => jt('approval.explain.failed', 'Jenny couldn’t write an explanation. The request is still waiting for you.');

  /** The greyed link's title, and the words after it. */
  function greyedCopy(reason, holder) {
    switch (reason) {
      case 'model_busy':
        return holder === 'helper'
          ? [jt('approval.explain.busyHelperTitle', 'A helper is using the model. Try again when it is done.'),
            jt('approval.explain.busyHelperNote', '(a helper is using the model)')]
          : [jt('approval.explain.busyChatTitle', 'Another chat is using the model. Try again when it is done.'),
            jt('approval.explain.busyChatNote', '(another chat is using the model)')];
      case 'model_not_loaded':
        return [jt('approval.explain.notLoadedTitle', 'This chat’s model isn’t loaded, so Jenny can’t explain this now.'),
          jt('approval.explain.notLoadedNote', '(This chat’s model isn’t loaded, so Jenny can’t explain this now)')];
      case 'chat_locked':
        return [jt('approval.explain.chatLockedTitle', 'This chat is locked to this PC, so a cloud model can’t explain this.'),
          jt('approval.explain.chatLockedNote', '(This chat is locked to this PC, so a cloud model can’t explain this)')];
      case 'force_local_blocked':
        return [jt('approval.explain.forceLocalTitle', 'Force local is on, so a cloud model can’t explain this.'),
          jt('approval.explain.forceLocalNote', '(Force local is on, so a cloud model can’t explain this)')];
      default:
        return [jt('approval.explain.teamModelTitle', 'Jenny can’t use a team model to explain this.'),
          jt('approval.explain.teamModelNote', '(Jenny can’t use a team model to explain this)')];
    }
  }

  function footText({ model, provider, local, truncated }) {
    const params = { model, provider };
    if (local) {
      return truncated
        ? jt('approval.explain.footLocalPart', 'Read the first part of this request and the last few steps · {model} on this PC · Only you see this, and it is not added to the chat.', params)
        : jt('approval.explain.footLocal', 'Read this request and the last few steps · {model} on this PC · Only you see this, and it is not added to the chat.', params);
    }
    return truncated
      ? jt('approval.explain.footCloudPart', 'Read the first part of this request and the last few steps · {model} at {provider} · Only you see this, and it is not added to the chat.', params)
      : jt('approval.explain.footCloud', 'Read this request and the last few steps · {model} at {provider} · Only you see this, and it is not added to the chat.', params);
  }

  /** The bridge's answer as what the panel shows, or null when it is not a whole explanation. */
  function readResult(result) {
    const text = result && result.ok === true ? result.explanation : null;
    const rows = text ? [text.does, text.affects, text.if_allowed] : [];
    if (rows.length !== 3 || !rows.every((row) => typeof row === 'string' && row)) return null;
    return { rows, model: String(result.model || ''), provider: String(result.provider || ''), local: result.local === true, truncated: result.request_truncated === true };
  }

  function createApprovalExplain(options) {
    const opts = options || {};
    const doc = opts.doc;
    const bridge = opts.bridge || null;
    const timeline = opts.timeline || null;
    const announce = typeof opts.announce === 'function' ? opts.announce : () => {};
    const setTimeoutFn = opts.setTimeoutFn || ((run, ms) => setTimeout(run, ms));
    const clearTimeoutFn = opts.clearTimeoutFn || ((timer) => clearTimeout(timer));
    const requests = new Map(); // ref -> { ref, phase, result, reason, holder, stamp, cards }; every phase change has its own stamp
    const linkTitles = new WeakMap(); // the title a link was built with
    let sequence = 0;
    let pollTimer = null;
    let polling = false;
    let disposed = false;

    // Never throws and never rejects: a missing method or a failed call answers null.
    function ask(method, ref) {
      return new Promise((resolve) => { resolve(bridge[method]({ ref })); }).catch(() => null);
    }

    function element(tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function answerRow(text) {
      const row = element('dd', '');
      text.split(/`([^`\n]+)`/).forEach((part, index) => { if (part) row.append(index % 2 ? element('code', '', part) : part); });
      return row;
    }

    const controlButton = (name, label) => actionButton.createElement(doc, {
      plain: true, className: 'tool-approval-why-btn', label, dataset: { 'approval-explain-control': name },
    });

    function buildPanel(request) {
      const panel = element('section', 'tool-approval-explain');
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', jt('approval.explain.title', 'Jenny’s explanation'));
      // The card's row is already a live region: the panel stays out of it and speaks through `announce`.
      panel.setAttribute('aria-live', 'off');
      panel.setAttribute('data-approval-explain-stamp', String(request.stamp));
      const head = element('div', 'tool-approval-explain-head');
      const [title, button] = request.phase === 'writing'
        ? [jt('approval.explain.writing', 'Jenny is writing an explanation'), controlButton('stop', jt('approval.explain.stop', 'Stop'))]
        : request.phase === 'failed'
          ? [failedText(), controlButton('retry', jt('approval.explain.retry', 'Try again'))]
          : [jt('approval.explain.title', 'Jenny’s explanation'), controlButton('hide', jt('approval.explain.hide', 'Hide'))];
      head.append(element('span', 'tool-approval-explain-line', title), button);
      panel.append(head);
      if (request.phase !== 'done') return panel;
      const list = element('dl', 'tool-approval-explain-list');
      const names = [jt('approval.explain.does', 'What it does'), jt('approval.explain.affects', 'What it affects'),
        jt('approval.explain.ifAllowed', 'If you allow it')];
      names.forEach((name, index) => list.append(element('dt', '', name), answerRow(request.result.rows[index])));
      panel.append(list, element('p', 'tool-approval-explain-foot', footText(request.result)));
      return panel;
    }

    // Writes only what differs: the dock's observer sees writes in a chat row and asks for a draw again.
    function drawLink(link, request) {
      const greyed = request?.phase === 'blocked';
      let note = link.parentElement.querySelector(NOTE);
      if (!greyed) {
        if (!link.hasAttribute('aria-disabled')) return;
        link.removeAttribute('aria-disabled');
        if (linkTitles.has(link)) link.setAttribute('title', linkTitles.get(link));
        note?.remove();
        return;
      }
      const [title, words] = greyedCopy(request.reason, request.holder);
      if (!linkTitles.has(link)) linkTitles.set(link, link.getAttribute('title') || '');
      if (link.getAttribute('aria-disabled') !== 'true') link.setAttribute('aria-disabled', 'true');
      if (link.getAttribute('title') !== title) link.setAttribute('title', title);
      if (!note) {
        note = element('span', '');
        note.setAttribute('data-approval-explain-note', '');
        note.setAttribute('aria-live', 'off');
        link.after(note);
      }
      if (note.textContent !== ` ${words}`) note.textContent = ` ${words}`;
    }

    /** `replaced` had the keyboard in the card this one replaces. */
    function draw(card, replaced) {
      const block = card.querySelector('.tool-approval-block');
      const link = block?.querySelector(LINK);
      if (!link) return;
      const request = requests.get(link.getAttribute('data-approval-explain'));
      const active = doc.activeElement;
      const held = replaced || (card.contains(active) ? active : null);
      drawLink(link, request);
      const panel = block.querySelector(PANEL);
      const wanted = Boolean(request && NEXT_CONTROL[request.phase]);
      if (panel && (!wanted || panel.getAttribute('data-approval-explain-stamp') !== String(request.stamp))) panel.remove();
      if (wanted && !block.querySelector(PANEL)) {
        block.insertBefore(buildPanel(request), block.querySelector(':scope > .tool-approval-scope-note, :scope > .tool-approval-actions'));
      }
      if (!held || (held.isConnected && doc.activeElement === held)) return;
      const name = held.getAttribute?.('data-approval-explain-control');
      if (!name && !held.hasAttribute?.('data-approval-explain')) return;
      const control = name && (block.querySelector(`[data-approval-explain-control="${name}"]`)
        || block.querySelector(`[data-approval-explain-control="${NEXT_CONTROL[request?.phase]}"]`));
      (control || link).focus?.();
    }

    const isOnScreen = (request) => Array.from(request.cards).some((card) => card.isConnected);

    function show(request, phase) {
      request.phase = phase;
      sequence += 1;
      request.stamp = sequence;
      for (const card of request.cards) {
        if (card.isConnected) draw(card);
        else request.cards.delete(card);
      }
    }

    const busyRequests = () => Array.from(requests.values())
      .filter((request) => request.phase === 'blocked' && request.reason === 'model_busy' && isOnScreen(request));

    // One chain for every greyed link, so two questions are never out at once.
    function schedulePoll() {
      if (disposed || polling || pollTimer !== null || !busyRequests().length) return;
      pollTimer = setTimeoutFn(poll, BUSY_POLL_MS);
    }

    function stopPoll() {
      if (pollTimer !== null) clearTimeoutFn(pollTimer);
      pollTimer = null;
    }

    async function poll() {
      pollTimer = null;
      polling = true;
      for (const request of busyRequests()) {
        const stamp = request.stamp;
        const status = await ask('approvalExplainStatus', request.ref);
        if (requests.get(request.ref) !== request || request.stamp !== stamp) continue;
        if (status?.ok === true) show(request, 'idle');
        else refuse(request, status?.reason, status?.holder);
      }
      polling = false;
      schedulePoll();
    }

    function refuse(request, reason, holder) {
      if (reason === 'cancelled') {
        show(request, 'idle');
      } else if (GREYED_REASONS.has(reason)) {
        request.reason = reason;
        request.holder = holder;
        show(request, 'blocked');
        schedulePoll();
      } else {
        show(request, 'failed');
        announce(failedText());
      }
    }

    function start(request) {
      request.result = null;
      show(request, 'writing');
      const { stamp } = request;
      void ask('explainApproval', request.ref).then((answer) => {
        // A stopped, dropped or disposed request takes no late answer.
        if (requests.get(request.ref) !== request || request.stamp !== stamp) return;
        request.result = readResult(answer);
        if (!request.result) {
          refuse(request, answer?.ok === true ? 'generation_failed' : answer?.reason, answer?.holder);
          return;
        }
        show(request, 'done');
        announce(readyText());
      });
    }

    function drop(request) {
      if (request.phase === 'writing') void ask('cancelApprovalExplain', request.ref);
      requests.delete(request.ref);
    }

    function requestFor(ref) {
      let request = requests.get(ref);
      if (request) return request;
      if (requests.size >= MAX_REQUESTS) {
        const all = Array.from(requests.values());
        const oldest = all.find((entry) => entry.phase !== 'writing') || all[0];
        drop(oldest);
        show(oldest, 'idle');
      }
      request = { ref, phase: 'idle', result: null, reason: '', holder: '', stamp: 0, cards: new Set() };
      requests.set(ref, request);
      return request;
    }

    function decorate(card, replaced) {
      if (disposed || !card) return;
      requests.get(card.querySelector(LINK)?.getAttribute('data-approval-explain'))?.cards.add(card);
      draw(card, replaced);
      schedulePoll();
    }

    function handleClick(event) {
      const control = event?.target?.closest?.(CONTROL);
      const pressed = control || event?.target?.closest?.(LINK);
      if (!pressed) return false;
      event.preventDefault();
      const card = pressed.closest('.approval-gap-row');
      const ref = card?.querySelector(LINK)?.getAttribute('data-approval-explain');
      if (disposed || !ref) return true;
      const request = requestFor(ref);
      request.cards.add(card);
      const name = control?.getAttribute('data-approval-explain-control');
      if (name === 'stop') {
        void ask('cancelApprovalExplain', ref);
        show(request, 'idle');
      } else if (request.phase === 'done') {
        show(request, 'idle');
      } else if (request.phase !== 'writing' && request.phase !== 'blocked') {
        const heldFocus = doc.activeElement === pressed;
        if (request.result) show(request, 'done');
        else start(request);
        if (heldFocus && request.phase === 'writing') card.querySelector('[data-approval-explain-control="stop"]')?.focus?.();
      }
      return true;
    }

    /** A chat row changed: a card that waits in the chat itself may have been drawn again. */
    function redrawRows() {
      if (!requests.size) return;
      timeline?.querySelectorAll(`.approval-gap-row ${LINK}`).forEach((link) => decorate(link.closest('.approval-gap-row')));
    }

    /** Forgets every request whose card is neither among `refsStillShown` nor in the chat itself. */
    function release(refsStillShown) {
      if (!requests.size) return;
      const kept = new Set(refsStillShown || []);
      timeline?.querySelectorAll(LINK).forEach((link) => kept.add(link.getAttribute('data-approval-explain')));
      for (const request of Array.from(requests.values())) {
        if (!kept.has(request.ref)) drop(request);
      }
      if (!busyRequests().length) stopPoll();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (const request of Array.from(requests.values())) drop(request);
      stopPoll();
    }

    return { decorate, handleClick, redrawRows, release, dispose };
  }

  return { createApprovalExplain };
});
