/* Team tab: the list's own controls (row 221, the list spec's C1 and C2).
 *
 * - `hideHtml()` and `showHtml(teamId)`: "Hide the list" (in the list's head) and "Show the list" (at the start of the
 *   main area's head, drawn by whichever view draws that head, only while this team's list is hidden). The show
 *   button carries the amber pending dot and says so in its name while an approval waits somewhere in the hidden
 *   list (`setWaiting`, told by the tab from the project rows it already holds). Both are the tab's own actions
 *   (`data-team-tab-action="list-hide"` and `"list-show"`). The glyph is the Files pane's panel glyph; no new icon.
 * - `createGrip(options)`: a column's drag edge, a `role="separator"` a pointer drags and a keyboard moves.
 *
 * Whether a list is hidden, and how wide it is, is the member's own setting for that team on this PC
 * (renderer-team-list-prefs.js). Under 720px the list is its own screen: the stylesheet draws neither control there. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-list-prefs'));
    return;
  }
  root.rendererTeamListRail = factory(root.rendererTeamListPrefs);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (prefs) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };

  const PANEL = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6.5 3v10"/></svg>';
  const DOT = '<span class="status-dot status-dot--pending" aria-hidden="true"></span>';
  const WAITING_MAX = 64;
  const STEP = 16; // what one arrow key moves an edge, in px
  const waiting = new Map(); // team id -> approvals waiting in its list, for this run of the app

  function inv() { return globalThis.inventory || {}; }
  function toggle(action, label, title, extra = '') {
    return inv().actionButton({ plain: true, className: 'team-icon-btn team-rail-toggle', ariaLabel: label, title, dataset: { 'team-tab-action': action }, trustedHtml: PANEL + extra });
  }

  /** How many approvals wait in a team's list. True when the number changed (the head that shows it is drawn again). */
  function setWaiting(teamId, count) {
    const id = String(teamId || '');
    const next = Number.isInteger(count) && count > 0 ? count : 0;
    if ((waiting.get(id) || 0) === next) return false;
    waiting.delete(id);
    if (next) waiting.set(id, next);
    while (waiting.size > WAITING_MAX) waiting.delete(waiting.keys().next().value);
    return true;
  }
  const waitingOf = (teamId) => waiting.get(String(teamId || '')) || 0;

  /** "Hide the list", for the list's head. */
  function hideHtml() {
    const label = jt('team.list.hide', 'Hide the list');
    return toggle('list-hide', label, label);
  }

  /** "Show the list", for the start of the main area's head; '' while this team's list is shown. */
  function showHtml(teamId) {
    if (!prefs.read(teamId).hidden) return '';
    const count = waitingOf(teamId);
    const title = jt('team.list.show', 'Show the list');
    const label = count ? jtn('team.list.showWaiting', count, {}, 'Show the list, {count} approval waiting', 'Show the list, {count} approvals waiting') : title;
    return toggle('list-show', label, title, count ? DOT : '');
  }

  /** A column's drag edge, appended to `options.host`: a vertical `role="separator"` the pointer drags and the arrow keys
   *  move. `side` says where the column sits: 'start' (default) grows as the edge moves toward the inline end, 'end' as it
   *  moves toward the inline start; a right-to-left host flips both. `set(px | null)` is told each width while it changes,
   *  `commit(px | null)` once when a drag ends or a key is pressed (the caller saves it); a cancelled drag calls
   *  `restore()` when given (the caller puts back what it had set), else `set(startWidth)`, and no commit. `base: null` makes Home mean "the column's own width" (`set(null)`, `commit(null)`). */
  function createGrip(options) {
    const host = options.host;
    const node = host.ownerDocument.createElement('div');
    const min = options.min;
    const max = options.max;
    const side = options.side === 'end' ? 'end' : 'start';
    const label = String(options.label || '');
    const listeners = [];
    let drag = null;
    let disposed = false;

    node.className = 'team-rail-grip';
    node.tabIndex = 0;
    node.setAttribute('role', 'separator');
    node.setAttribute('aria-orientation', 'vertical');
    node.setAttribute('aria-label', label);
    node.setAttribute('title', label);
    if (options.controls) node.setAttribute('aria-controls', String(options.controls));
    node.setAttribute('aria-valuemin', String(min));
    node.setAttribute('aria-valuemax', String(max));
    node.setAttribute('data-side', side);
    host.appendChild(node);

    const clamp = (px) => Math.round(Math.max(min, Math.min(max, px)));
    const active = () => !disposed && (!options.enabled || options.enabled());
    // +1 when moving the edge toward the physical right widens the column.
    function sign() {
      let rtl;
      try { rtl = host.ownerDocument.defaultView.getComputedStyle(host).direction === 'rtl'; } catch { rtl = false; }
      return (side === 'end' ? -1 : 1) * (rtl ? -1 : 1);
    }
    function sync() { node.setAttribute('aria-valuenow', String(Math.round(options.measure()))); }
    function apply(px) {
      options.set(px);
      sync();
    }
    function finish(cancel) {
      if (!drag) return;
      const done = drag;
      drag = null;
      node.removeAttribute('data-resizing');
      if (cancel && options.restore) { options.restore(); sync(); } else if (cancel) apply(done.start);
      else if (done.last !== done.start) options.commit(done.last); // a click that moved nothing saves nothing
      if (node.hasPointerCapture && node.hasPointerCapture(done.id)) node.releasePointerCapture(done.id);
    }
    function listen(type, callback) {
      node.addEventListener(type, callback);
      listeners.push(() => node.removeEventListener(type, callback));
    }
    function move(event) {
      if (!drag || event.pointerId !== drag.id) return;
      if (!active()) { finish(true); return; }
      drag.last = clamp(drag.start + drag.sign * (event.clientX - drag.x));
      apply(drag.last);
    }

    listen('pointerdown', (event) => {
      if (!active() || drag || event.button !== 0 || event.isPrimary === false) return;
      const start = Math.round(options.measure());
      drag = { id: event.pointerId, x: event.clientX, start, last: start, sign: sign() };
      if (node.setPointerCapture) node.setPointerCapture(event.pointerId);
      node.setAttribute('data-resizing', '');
      node.focus({ preventScroll: true });
      event.preventDefault();
    });
    listen('pointermove', move);
    listen('pointerup', (event) => { if (drag && event.pointerId === drag.id) { move(event); finish(false); } });
    listen('pointercancel', (event) => { if (drag && event.pointerId === drag.id) finish(true); });
    listen('lostpointercapture', (event) => { if (drag && event.pointerId === drag.id) finish(false); });
    listen('keydown', (event) => {
      if (event.key === 'Escape' && drag) { event.preventDefault(); finish(true); return; }
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return; // chords belong to the app
      if (!active() || drag || !['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
      event.preventDefault();
      const home = event.key === 'Home';
      const value = home ? (options.base === null || options.base === undefined ? null : clamp(options.base))
        : clamp(Math.round(options.measure()) + sign() * (event.key === 'ArrowRight' ? STEP : -STEP));
      apply(value);
      options.commit(value);
    });

    sync();
    return {
      element: node,
      sync,
      dispose() {
        if (disposed) return;
        finish(true);
        disposed = true;
        listeners.forEach((remove) => remove());
        node.remove();
      },
    };
  }

  // ------------------------------------------------------------ the Team tab's two edges

  // A width onto the shell as a custom property; the stylesheet's own value stands when there is none to set (`0`).
  function setVar(shell, name, width) {
    if (width) shell.style.setProperty(name, String(width) + 'px'); else shell.style.removeProperty(name);
  }
  const listVar = (shell, width) => setVar(shell, '--team-list-w', width === prefs.WIDTH.base ? 0 : width);
  const widthOf = (element) => (element ? element.getBoundingClientRect().width : 0);

  /** The widths this member set for a team, onto its shell: the list's, and the right-hand column's when one was set
   *  (Files and a conversation's work panel share it; unset, each keeps its own). */
  function applyWidths(shell, teamId) {
    const kept = prefs.read(teamId);
    listVar(shell, kept.width);
    setVar(shell, '--team-side-w', kept.side);
  }

  /** The list's drag edge, on the shell. `panel`: the list's column. */
  function listGrip(shell, teamId, panel) {
    const label = jt('team.list.resize', 'Resize the list');
    return createGrip({ host: shell, label, controls: panel.id, side: 'start', min: prefs.WIDTH.min, max: prefs.WIDTH.max, base: prefs.WIDTH.base,
      measure: () => widthOf(panel) || prefs.read(teamId).width,
      set: (width) => listVar(shell, width),
      restore: () => listVar(shell, prefs.read(teamId).width),
      commit: (width) => prefs.write(teamId, { width }) });
  }

  /** The right-hand column's drag edge, appended to `host` (the element the column is laid out in). `column()` is the
   *  column's element while it is one, else null (the edge does nothing then). Home gives the column its own width back. */
  function sideGrip({ shell, host, teamId, column }) {
    const label = jt('team.list.resizeSide', 'Resize this panel');
    return createGrip({ host, label, side: 'end', min: prefs.SIDE.min, max: prefs.SIDE.max, base: null,
      enabled: () => Boolean(column()),
      measure: () => widthOf(column()),
      set: (width) => setVar(shell, '--team-side-w', width || 0),
      restore: () => setVar(shell, '--team-side-w', prefs.read(teamId).side),
      commit: (width) => prefs.write(teamId, { side: width || 0 }) });
  }

  return { hideHtml, showHtml, setWaiting, waitingOf, createGrip, applyWidths, listGrip, sideGrip };
});
