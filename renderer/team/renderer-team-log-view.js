/* Team tab: what a #team channel's log and a Project Chat's log share. It keeps the reader's place through a change of
 * size, owns the "Jump to latest" button, draws the placeholder rows of a first page on its way, and says what arrived.
 *
 * - `createLogView({ scroller, button, label, content(), frames, always() })`: `pinned` is whether the reader is at the
 *   bottom, as their last scroll (or `note()`) left it. One ResizeObserver over the scroller and `content()` then keeps
 *   the bottom, or the first row the reader sees, once a frame (`first()` answering true has moved the log itself). The
 *   button shows past a screen (400 px at most) from the bottom or while unseen messages wait; `always()` shows it for a
 *   channel that does not hold the newest.
 * - `createLoading({ log, host, timers })`: after 150 ms, quiet placeholder rows over the log, never read out.
 * - `createSay(region)`: a live arrival, once, in a polite region outside the log. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamLogView = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const SLACK = 24;
  const FAR_PX = 400;
  const SAID_CHARS = 120;
  const DELAY_MS = 150;
  const FADE_MS = 400;
  const ROWS = 5;
  const bone = (name) => ['skeleton', name].join(' ');
  const BAR = bone('skeleton--text');
  const FACE = bone('team-loading__avatar');
  const ARROW = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M4 8.5l4 4 4-4"/></svg>';
  // The button's inside, written once by its owner; only the words change afterwards.
  const jumpHtml = () => ARROW + '<span data-jump-words></span>';
  const MARKED = '.team-msg';
  const keyOf = (el) => el.getAttribute('data-message-id') || el.getAttribute('data-turn-id') || el.getAttribute('data-outbox') || '';

  function createLogView({ scroller, button, label = '', content = () => [], frames = null, always = () => false, first = () => false }) {
    const view = scroller.ownerDocument.defaultView;
    const paint = frames || { request: (fn) => view.requestAnimationFrame(fn), cancel: (id) => view.cancelAnimationFrame(id) };
    const words = button.querySelector('[data-jump-words]');
    let pinned = true;
    let unseen = 0;
    let jumping = false;
    let lastTop = 0;
    let lastHeight = 0;
    let anchor = null; // { el, key, at }: the first row seen, and how far below the top of the log it starts
    let frame = null;
    let disposed = false;
    const watched = new Set();

    const distance = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const atBottom = () => distance() <= SLACK;
    const topOf = (el) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

    function remember() {
      anchor = null;
      if (pinned) return;
      const top = scroller.getBoundingClientRect().top;
      const rows = scroller.querySelectorAll(MARKED);
      let from = 0;
      let to = rows.length;
      while (from < to) { // the rows are in order: halve, a scroll event reads a few and not all of them
        const middle = (from + to) >> 1;
        if (rows[middle].getBoundingClientRect().bottom <= top) from = middle + 1; else to = middle;
      }
      const el = rows[from];
      if (el) anchor = { el, key: keyOf(el), at: topOf(el) };
    }

    function sync() {
      const height = scroller.clientHeight;
      const away = height > 0 ? distance() : 0;
      if (unseen && height > 0 && away <= SLACK) unseen = 0;
      const show = always() || away > Math.min(height, FAR_PX) || unseen > 0;
      if (button.classList.contains('chat-jump-latest')) {
        const visible = String(show);
        if (button.dataset.visible !== visible) button.dataset.visible = visible;
        button.toggleAttribute('inert', !show);
      } else if (button.hidden === show) button.hidden = !show;
      const said = unseen > 99 ? jt('team.log.jumpNewMany', '99+ new') : unseen ? jtn('team.log.jumpNew', unseen, {}, '{count} new', '{count} new') : jt('team.chat.jump', 'Jump to latest');
      if (words && words.textContent !== said) words.textContent = said;
      const name = unseen ? said : label;
      if (name && button.getAttribute('aria-label') !== name) { button.setAttribute('aria-label', name); button.title = name; }
    }

    function hold() {
      frame = null;
      if (disposed || scroller.clientHeight <= 0) return;
      if (first()) { sync(); return; }
      if (pinned) scroller.scrollTop = scroller.scrollHeight;
      else if (anchor) {
        const el = anchor.el.isConnected ? anchor.el : Array.from(scroller.querySelectorAll(MARKED)).find((one) => anchor.key && keyOf(one) === anchor.key);
        const moved = el ? topOf(el) - anchor.at : 0;
        if (Math.abs(moved) >= 1) scroller.scrollTop += moved;
      }
      lastTop = scroller.scrollTop;
      lastHeight = scroller.scrollHeight;
      sync();
    }

    const Observer = view && view.ResizeObserver;
    const observer = Observer ? new Observer(() => { if (frame === null && !disposed) frame = paint.request(hold); }) : null;
    function watch() {
      if (!observer) return;
      const now = new Set([scroller, ...content()]);
      for (const el of watched) if (!now.has(el)) { observer.unobserve(el); watched.delete(el); }
      for (const el of now) if (!watched.has(el)) { watched.add(el); observer.observe(el); }
    }
    watch();

    return {
      pinned: () => pinned,
      atBottom,
      // Still pinned although the log is short of the bottom: only its own box changed size (no new content, no scroll up).
      stayed: () => pinned && scroller.scrollHeight === lastHeight && scroller.scrollTop >= lastTop,
      unseen: () => unseen,
      // To the bottom from here on (a message of your own, a fresh open).
      pin() { pinned = true; unseen = 0; anchor = null; },
      follow() { if (pinned && !jumping) scroller.scrollTop = scroller.scrollHeight; },
      // Messages that arrived below what the reader sees.
      arrived(count) { if (!pinned && count > 0) { unseen += count; sync(); } },
      clear() { unseen = 0; },
      // The reader scrolled. A smooth jump stays pinned on its way down; a scroll up ends it.
      scrolled() {
        const top = scroller.scrollTop;
        if (jumping && !atBottom() && top >= lastTop) { lastTop = top; return pinned; }
        jumping = false;
        lastTop = top;
        pinned = atBottom();
        if (pinned) unseen = 0;
        remember();
        sync();
        return pinned;
      },
      // After the owner moved or redrew the log itself.
      note() {
        if (!jumping && scroller.clientHeight > 0) { pinned = atBottom(); lastTop = scroller.scrollTop; lastHeight = scroller.scrollHeight; }
        remember();
        watch();
        sync();
      },
      keep() { remember(); watch(); sync(); },
      // Smooth when it is near (under two screens) and motion is allowed. Answers whether it is there already.
      jump() {
        const still = Boolean(view.matchMedia && view.matchMedia('(prefers-reduced-motion: reduce)').matches);
        const smooth = !still && typeof scroller.scrollTo === 'function' && distance() < 2 * scroller.clientHeight;
        pinned = true;
        unseen = 0;
        anchor = null;
        jumping = smooth;
        lastTop = scroller.scrollTop;
        if (smooth) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }); else scroller.scrollTop = scroller.scrollHeight;
        sync();
        return !smooth;
      },
      dispose() {
        disposed = true;
        if (observer) observer.disconnect();
        watched.clear();
        if (frame !== null) paint.cancel(frame);
        frame = null;
      },
    };
  }

  function createLoading({ log, host, timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) } }) {
    let loading = false;
    let wait = null;
    let fade = null;
    let drawn = null;
    const clear = () => { if (wait !== null) timers.clear(wait); if (fade !== null) timers.clear(fade); wait = null; fade = null; };
    function draw() {
      wait = null;
      const doc = host.ownerDocument;
      const make = (name, tag = 'div') => Object.assign(doc.createElement(tag), { className: name });
      drawn = make('team-loading');
      drawn.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < ROWS; i += 1) {
        const row = make('team-loading__row');
        const lines = make('team-loading__lines');
        lines.append(make(BAR, 'span'), ...(i % 2 ? [] : [make(BAR, 'span')]));
        row.append(make(FACE, 'span'), lines);
        drawn.appendChild(row);
      }
      host.appendChild(drawn);
    }
    function set(next) {
      if (Boolean(next) === loading) return;
      loading = Boolean(next);
      clear();
      log.removeAttribute('data-loaded-in');
      if (loading) {
        log.setAttribute('aria-busy', 'true');
        wait = timers.set(draw, DELAY_MS);
        return;
      }
      log.removeAttribute('aria-busy');
      if (!drawn) return;
      drawn.remove();
      drawn = null;
      // The messages fade in where the placeholders stood; nothing moves.
      log.setAttribute('data-loaded-in', 'true');
      fade = timers.set(() => { fade = null; log.removeAttribute('data-loaded-in'); }, FADE_MS);
    }
    return { set, dispose() { set(false); clear(); } };
  }

  // `entries`: [{ who, text }] of one arrival; text as the host holds it, mention tokens named by `nameOf`.
  function createSay(region, nameOf = (id) => id) {
    return (entries) => {
      if (!region || !entries.length) return;
      const [one] = entries;
      const text = Array.from(String(one.text || '').replace(/<@([A-Za-z0-9_-]+)>/g, (_m, id) => '@' + nameOf(id)).replace(/\s+/g, ' ').trim()).slice(0, SAID_CHARS).join('');
      region.textContent = entries.length > 1 ? jtn('team.log.arrivedMany', entries.length, {}, '{count} new messages', '{count} new messages')
        : text ? jt('team.log.arrived', '{name}: {text}', { name: one.who, text }) : jt('team.log.arrivedNoText', '{name} sent a message', { name: one.who });
    };
  }

  return { createLogView, createLoading, createSay, jumpHtml };
});
