/* renderer/chat/renderer-approval-dock.js -- the permission dock of one chat pane (row 206 C11, C15).
 *
 * A tool approval that waits for an answer is drawn in a dock directly above the pane's message
 * box, never as a row of the chat. The row builder stays the one producer of a card: for a live
 * pending approval it writes an empty row that carries the card's markup in an attribute
 * (renderer-turn-row-approval-gap-markup.js). This module mirrors those rows into the dock, so
 * the chat's rows are the single source of what waits: a row that resolves or leaves takes its card
 * out of the dock. An attribute and not a <template>: the timeline's morph syncs attributes, and
 * never looks inside a template, so a card whose content changes while it waits is drawn again.
 *
 * Several waiting (D11 A): every card is in the dock's DOM, one shown, with "1 of 3" and two arrow
 * buttons in its head. The batch bar may answer its cards together only after each of them has been
 * shown. A card that arrives while another is read does not take its place. A card that takes the
 * place is stamped with the time, and the card click handler ignores an answer that lands right
 * after it (renderer-chat-approval-card-bindings.js).
 *
 * `extraCards()` adds cards that are no row of the chat, after the chat's own: a helper's waiting
 * request (row 257 Wave 4). The pane calls sync() when those change.
 *
 * The explanation of a card (row 289, renderer-approval-explain.js) is told through three optional
 * calls: `onCardDrawn(card, held)` for a card just built (`held` had the keyboard in the card it
 * replaced), `onCardsChanged(refs)` after a change, `onRowsTouched()` when a chat row changed.
 *
 * One instance per pane timeline, created and disposed by the pane's approval card bindings. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalDock = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const DOCKED_STATUS = 'docked';
  const DOCKED_ROW_SELECTOR = `.approval-gap-row[data-approval-status="${DOCKED_STATUS}"]`;
  const DOCKED_CARD_ATTRIBUTE = 'data-approval-docked-card';
  const DOCK_TURN_ATTRIBUTE = 'data-approval-dock-turn';
  const DOCK_TURN_SELECTOR = `[${DOCK_TURN_ATTRIBUTE}]`;
  const CARD_SELECTOR = '.approval-gap-row';
  const CARDS_HOST_CLASS = 'approval-dock-cards';
  const SHOWN_AT_ATTRIBUTE = 'data-approval-shown-at';
  const TIMELINE_TURN_SELECTOR = '.chat-thread-node[data-thread-message-id]';
  // An answer that lands this soon after a card took the place was aimed at what stood there before.
  const PLACE_GUARD_MS = 500;
  const FOLLOW_SLACK_PX = 4;

  const stringUtils = globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null);
  if (!stringUtils || typeof stringUtils.escapeHtml !== 'function') {
    throw new Error('renderer/shared/string-utils.js must load before renderer/chat/renderer-approval-dock.js');
  }
  const { escapeHtml } = stringUtils;
  // The inventory's button: a startup script, loaded before this lazy module.
  const actionButton = globalThis.inventoryActionButton || (typeof require === 'function' ? require('../inventory/action-button') : null);

  /** The placeholder row a docked card leaves in the chat: no height, no words, the card's markup in an attribute. */
  function dockedRowMarkup(identityAttrs, cardMarkup) {
    return `<div class="approval-gap-row"${identityAttrs} data-approval-status="${DOCKED_STATUS}" ${DOCKED_CARD_ATTRIBUTE}="${escapeHtml(cardMarkup)}"></div>`;
  }

  function callIdOf(node) {
    if (!node || typeof node.getAttribute !== 'function') return '';
    return String(node.getAttribute('data-tool-call-id') || node.getAttribute('data-call-id') || '').trim();
  }

  /** True when the card took its place too recently for this click to have been meant for it. */
  function tookPlaceJustNow(button, now) {
    const card = button && typeof button.closest === 'function' ? button.closest(`[${SHOWN_AT_ATTRIBUTE}]`) : null;
    if (!card) return false;
    const shownAt = Number(card.getAttribute(SHOWN_AT_ATTRIBUTE));
    const current = typeof now === 'function' ? now() : Date.now();
    return Number.isFinite(shownAt) && current - shownAt < PLACE_GUARD_MS && current >= shownAt;
  }

  function createApprovalDock(options) {
    const opts = options || {};
    const chatTimeline = opts.chatTimeline;
    const doc = opts.doc || chatTimeline?.ownerDocument || null;
    const composerWrap = opts.composerWrap || null;
    const extraCards = typeof opts.extraCards === 'function' ? opts.extraCards : () => [];
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const Observer = (doc && doc.defaultView && doc.defaultView.MutationObserver) || null;
    if (!chatTimeline || !doc || !composerWrap || !composerWrap.parentNode) return null;

    const element = doc.createElement('div');
    element.className = 'approval-dock';
    element.setAttribute('data-approval-dock', '');
    element.setAttribute('role', 'region');
    element.setAttribute('aria-label', jt('approval.dock.label', 'Permission requests'));
    element.hidden = true;
    // The batch bar reads the dock as one turn: the bar goes above the cards, inside the turn.
    const group = doc.createElement('div');
    group.className = 'approval-dock-turn';
    group.setAttribute(DOCK_TURN_ATTRIBUTE, '');
    const list = doc.createElement('div');
    list.className = CARDS_HOST_CLASS;
    group.appendChild(list);
    element.appendChild(group);
    composerWrap.parentNode.insertBefore(element, composerWrap);
    const scroller = typeof chatTimeline.closest === 'function' ? chatTimeline.closest('.chat-thread-scroll') : null;

    const sourceByCard = new WeakMap(); // the markup a card was built from
    const seen = new Set(); // call ids whose card has been the one shown
    let order = []; // call ids, in the chat's order
    let shownId = '';
    let onShownChange = null;
    let observer = null;
    let disposed = false;

    function cards() {
      return Array.from(list.children).filter((node) => node.matches && node.matches(CARD_SELECTOR));
    }

    function cardFor(callId) {
      return cards().find((card) => callIdOf(card) === callId) || null;
    }

    function readDocked() {
      const rows = typeof chatTimeline.querySelectorAll === 'function' ? chatTimeline.querySelectorAll(DOCKED_ROW_SELECTOR) : [];
      const docked = [];
      const taken = new Set();
      rows.forEach((row) => {
        const callId = callIdOf(row);
        const markup = row.getAttribute(DOCKED_CARD_ATTRIBUTE);
        if (!callId || !markup || taken.has(callId)) return;
        taken.add(callId);
        const turnNode = row.closest(TIMELINE_TURN_SELECTOR);
        docked.push({ callId, markup, turnId: turnNode ? String(turnNode.getAttribute('data-thread-message-id') || '') : '' });
      });
      for (const extra of extraCards()) {
        if (!extra || !extra.callId || !extra.markup || taken.has(extra.callId)) continue;
        taken.add(extra.callId);
        docked.push({ callId: extra.callId, markup: extra.markup, turnId: '' });
      }
      return docked;
    }

    function buildCard(markup) {
      const holder = doc.createElement('template');
      holder.innerHTML = markup;
      const card = holder.content.firstElementChild;
      if (!card || !card.matches(CARD_SELECTOR)) return null;
      const node = doc.importNode(card, true);
      sourceByCard.set(node, markup);
      return node;
    }

    // An open "Why Jenny asks" survives the card being drawn again, and so does the time it took the
    // place: the same request drawn again is not a new card under the pointer.
    function carryOpenState(from, to) {
      if (from.hasAttribute(SHOWN_AT_ATTRIBUTE)) to.setAttribute(SHOWN_AT_ATTRIBUTE, from.getAttribute(SHOWN_AT_ATTRIBUTE));
      const open = from.querySelector('[data-approval-why][aria-expanded="true"]');
      const button = open ? to.querySelector('[data-approval-why]') : null;
      const sentence = button ? to.querySelector('[data-approval-why-text]') : null;
      if (!sentence) return;
      button.setAttribute('aria-expanded', 'true');
      sentence.hidden = false;
    }

    const isFollowing = () => Boolean(scroller) && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= FOLLOW_SLACK_PX;

    // The dock takes its room from the chat. A pane that stands at its end is set to its end again
    // at once, with no glide; a pane that is reading higher up keeps its rows where they are.
    function keepPlace(following) {
      if (following && scroller) scroller.scrollTop = scroller.scrollHeight;
    }

    function navMarkup(index, count) {
      const arrow = (direction, label) => actionButton({
        plain: true, className: 'approval-dock-nav-btn', ariaLabel: label, title: label, dataset: { 'approval-dock-nav': direction },
        trustedHtml: `<span class="approval-dock-nav-icon approval-dock-nav-icon--${direction}" aria-hidden="true"></span>`,
      });
      return `<span class="tool-approval-count" role="status">${escapeHtml(jt('approval.dock.count', '{index} of {count}', { index, count }))}</span>`
        + arrow('previous', jt('approval.dock.previous', 'Previous request')) + arrow('next', jt('approval.dock.next', 'Next request'));
    }

    // One card shown; the count and the arrows live in its head while more than one waits. The
    // arrows are made again on every paint: an arrow that held the keyboard holds it again.
    function paint(focusNav) {
      const all = cards();
      const active = doc.activeElement;
      const focus = focusNav || (active && element.contains(active) && active.getAttribute('data-approval-dock-nav')) || '';
      group.querySelectorAll('.approval-dock-nav').forEach((node) => node.remove());
      all.forEach((card) => {
        const shown = callIdOf(card) === shownId;
        card.hidden = !shown;
        if (!shown) card.removeAttribute(SHOWN_AT_ATTRIBUTE);
      });
      const shownCard = cardFor(shownId);
      if (shownCard && all.length > 1) {
        const head = shownCard.querySelector('.tool-approval-head') || shownCard.querySelector('.tool-approval-block') || shownCard;
        const nav = doc.createElement('span');
        nav.className = 'approval-dock-nav';
        nav.innerHTML = navMarkup(order.indexOf(shownId) + 1, all.length);
        head.appendChild(nav);
        if (focus) nav.querySelector(`[data-approval-dock-nav="${focus}"]`)?.focus?.();
      }
      const empty = all.length === 0;
      if (element.hidden === empty) return;
      element.hidden = empty;
      // A first request, or the last one answered: a maximized detail pane's header says whether Jenny waits.
      try { doc.defaultView?.dispatchEvent(new doc.defaultView.Event('jenny:side-signals-changed')); } catch (_error) { /* no listener, no event */ }
    }

    function show(callId, focusNav) {
      const changed = callId !== shownId;
      shownId = callId;
      if (callId) seen.add(callId);
      paint(focusNav);
      const card = cardFor(callId);
      if (card && (changed || !card.hasAttribute(SHOWN_AT_ATTRIBUTE))) card.setAttribute(SHOWN_AT_ATTRIBUTE, String(now()));
      if (changed && typeof onShownChange === 'function') onShownChange();
    }

    // The card after the one that left, in the order they stood; else the first that remains.
    function successor(previousOrder) {
      const from = previousOrder.indexOf(shownId);
      if (from >= 0) {
        for (let index = from + 1; index < previousOrder.length; index += 1) {
          if (order.includes(previousOrder[index])) return previousOrder[index];
        }
      }
      return order[0] || '';
    }

    // The message box can be moved to another host (the Workspace's chat dock): the dock stays directly above it.
    function keepAboveComposer() {
      if (composerWrap.parentNode && element.nextElementSibling !== composerWrap) composerWrap.parentNode.insertBefore(element, composerWrap);
    }

    function sync() {
      if (disposed) return;
      keepAboveComposer();
      const docked = readDocked();
      const wanted = new Set(docked.map((entry) => entry.callId));
      const current = cards();
      const unchanged = current.length === docked.length
        && current.every((card, index) => callIdOf(card) === docked[index].callId && sourceByCard.get(card) === docked[index].markup);
      if (unchanged) return;
      const following = isFollowing();
      const previousOrder = order;
      for (const card of current) {
        if (!wanted.has(callIdOf(card))) card.remove();
      }
      let anchor = null; // the card the next one goes after
      for (const entry of docked) {
        let card = cardFor(entry.callId);
        if (!card || sourceByCard.get(card) !== entry.markup) {
          const held = card && card.contains(doc.activeElement) ? doc.activeElement : null;
          const fresh = buildCard(entry.markup);
          if (!fresh) { if (card) card.remove(); continue; }
          if (card) { carryOpenState(card, fresh); card.replaceWith(fresh); } else list.insertBefore(fresh, anchor ? anchor.nextSibling : list.firstChild);
          card = fresh;
          opts.onCardDrawn?.(card, held);
        } else if ((anchor ? anchor.nextSibling : list.firstChild) !== card) {
          list.insertBefore(card, anchor ? anchor.nextSibling : list.firstChild);
        }
        anchor = card;
      }
      order = cards().map(callIdOf);
      for (const id of [...seen]) if (!order.includes(id)) seen.delete(id);
      group.setAttribute(DOCK_TURN_ATTRIBUTE, docked.length ? docked[0].turnId || 'current' : '');
      show(order.includes(shownId) ? shownId : successor(previousOrder));
      keepPlace(following);
      opts.onCardsChanged?.(cards().map((card) => card.querySelector('[data-approval-explain]')?.getAttribute('data-approval-explain')).filter(Boolean));
    }

    function step(direction) {
      if (order.length < 2) return;
      const index = order.indexOf(shownId);
      const following = isFollowing();
      show(order[(index + (direction === 'previous' ? order.length - 1 : 1)) % order.length], direction);
      keepPlace(following);
    }

    /** The dock's own clicks: the two arrows. True when the click was one. */
    function handleClick(event) {
      const nav = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-approval-dock-nav]') : null;
      if (!nav || !element.contains(nav)) return false;
      event.preventDefault();
      step(nav.getAttribute('data-approval-dock-nav'));
      return true;
    }

    // Only a mutation that touches an approval row can change the dock; a streaming reply's writes
    // are passed over without a scan.
    function touchesApprovals(record) {
      if (record.type === 'attributes') return true;
      if (record.target?.closest?.(CARD_SELECTOR)) return true;
      return [...record.addedNodes, ...record.removedNodes].some((node) => node.nodeType === 1
        && (node.matches?.(CARD_SELECTOR) || node.querySelector?.(CARD_SELECTOR)));
    }

    if (Observer) {
      observer = new Observer((records) => { if (records.some(touchesApprovals)) { sync(); opts.onRowsTouched?.(); } });
      observer.observe(chatTimeline, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-approval-status', DOCKED_CARD_ATTRIBUTE] });
    }
    sync();

    const unseenCount = (rows) => Array.from(rows || []).filter((row) => !seen.has(callIdOf(row))).length;

    // "Allow all once" answers only cards that have each been shown (D11 A); until then it is greyed
    // out and the bar says why. "Deny all" always works.
    function decorateBanner(banner, rows) {
      const allow = banner && banner.querySelector('[data-approval-batch-action="approve-all-once"]');
      if (!allow) return;
      const left = unseenCount(rows);
      const note = banner.querySelector('[data-approval-batch-note]');
      if (!left) {
        if (note) note.remove();
        if (!allow.hasAttribute('data-approval-unseen')) return;
        allow.removeAttribute('data-approval-unseen');
        allow.removeAttribute('title');
        const busy = banner.getAttribute('data-approval-batch-busy') === 'true';
        allow.disabled = busy;
        allow.setAttribute('aria-disabled', String(busy));
        return;
      }
      const reason = jt('approval.dock.lookFirst', 'Look at each request first ({count} left)', { count: left });
      allow.disabled = true;
      allow.setAttribute('aria-disabled', 'true');
      allow.setAttribute('data-approval-unseen', String(left));
      allow.setAttribute('title', reason);
      const line = note || doc.createElement('span');
      if (!note) {
        line.className = 'approval-batch-banner-note';
        line.setAttribute('data-approval-batch-note', '');
        (banner.querySelector('.approval-batch-banner-body') || banner).appendChild(line);
      }
      if (line.textContent !== reason) line.textContent = reason;
    }

    const dock = {
      element,
      /** How the batch bar reads the dock: one turn, its cards under the bar. */
      batchTurn: { selector: DOCK_TURN_SELECTOR, idAttribute: DOCK_TURN_ATTRIBUTE, hostSelector: `.${CARDS_HOST_CLASS}` },
      sync,
      handleClick,
      contains: (node) => Boolean(node && element.contains(node)),
      /** How many of these batch rows have not been the card shown yet. */
      unseenCount,
      decorateBanner,
      /** Where the keyboard goes when this card is answered: the card that takes its place, else the message box. */
      focusFallback(row) {
        const next = dock.nextCard(row);
        return (next && next.querySelector('.tool-approve-btn:not([data-approval-round]), .tool-deny-btn'))
          || composerWrap.querySelector('textarea, [contenteditable="true"]') || null;
      },
      /** The card that takes the place when this one leaves, or null. */
      nextCard(row) {
        const index = order.indexOf(callIdOf(row));
        const nextId = order.length > 1 && index >= 0 ? order[(index + 1) % order.length] : '';
        return nextId ? cardFor(nextId) : null;
      },
      setShownChangeListener(listener) { onShownChange = typeof listener === 'function' ? listener : null; },
      dispose() {
        if (disposed) return;
        disposed = true;
        if (observer) observer.disconnect();
        observer = null;
        element.remove();
      },
    };
    return dock;
  }

  return {
    DOCKED_STATUS,
    PLACE_GUARD_MS,
    createApprovalDock,
    dockedRowMarkup,
    tookPlaceJustNow,
  };
});
