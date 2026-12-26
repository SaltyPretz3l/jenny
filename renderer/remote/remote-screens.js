'use strict';

// What is on screen: one view in the list column and at most one in the detail column. Opening a screen on a phone
// slides it over the list and closing slides it away (the view is unmounted once it is out of sight); on a tablet the
// columns stand side by side and only the content changes. A second move finishes the first one at once.
const { el, clear } = require('./remote-dom');
const { animate, enter, canAnimate } = require('./remote-motion');

const TABLET = '(min-width: 700px)';
const PARALLAX = 0.24;

function createScreens({ doc, shell }) {
  const { root, list, detail } = shell;
  let listOpen = null;
  let detailOpen = null;
  let moves = [];
  let mounting = false;

  function sideBySide() {
    const win = doc.defaultView;
    return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia(TABLET).matches);
  }

  // Where a screen comes from: the end edge of the page, whichever side that is.
  function endSign() {
    return doc.documentElement.getAttribute('dir') === 'rtl' ? -1 : 1;
  }

  function finishMoves() {
    const running = moves;
    moves = [];
    for (const move of running) move.finish();
  }

  function put(column, view) {
    const host = el(doc, 'div', { className: 'rp-view' });
    column.stage.appendChild(host);
    return { view, host };
  }

  function drop(open) {
    open.view.unmount();
    open.host.remove();
  }

  function slide(opening, done) {
    const sign = endSign();
    const away = `translateX(${sign * 100}%)`;
    const aside = { transform: `translateX(${sign * -100 * PARALLAX}%)`, opacity: 0.5 };
    const rest = { transform: 'none', opacity: 1 };
    root.setAttribute('data-moving', 'true');
    const end = () => { root.removeAttribute('data-moving'); done(); };
    moves = [
      animate(list.node, opening ? [rest, aside] : [aside, rest], { duration: 'emphasis' }),
      animate(detail.node, opening ? [{ transform: away }, { transform: 'none' }] : [{ transform: 'none' }, { transform: away }], { duration: 'emphasis' }, end),
    ];
  }

  function openDetail(view, params, { animated = true } = {}) {
    finishMoves();
    const before = detailOpen;
    if (before) drop(before);
    root.setAttribute('data-detail', 'open');
    const opened = put(detail, view);
    detailOpen = opened;
    mounting = true;
    view.mount(opened.host, params);
    mounting = false;
    // A screen whose item is already gone closes itself while it mounts.
    if (detailOpen !== opened) return;
    if (!animated || !canAnimate(root)) return;
    if (before || sideBySide()) moves = [enter(detailOpen.host, before ? 'fade' : 'rise')];
    else slide(true, () => {});
  }

  function closeDetail({ animated = true } = {}) {
    finishMoves();
    if (!detailOpen) return;
    const closing = detailOpen;
    detailOpen = null;
    root.setAttribute('data-detail', 'closed');
    if (mounting || !animated || sideBySide() || !canAnimate(root)) { drop(closing); return; }
    closing.host.setAttribute('inert', '');
    slide(false, () => drop(closing));
  }

  // `step` says which way the switcher moved (-1, 0 or 1), so the new list arrives from that side.
  function showList(view, step = 0) {
    finishMoves();
    if (listOpen) drop(listOpen);
    clear(list.stage);
    listOpen = put(list, view);
    view.mount(listOpen.host, {});
    if (step === 0) return;
    const from = `translateX(${step * endSign() * 18}px)`;
    animate(listOpen.host, [{ opacity: 0, transform: from }, { opacity: 1, transform: 'none' }], { duration: 'regular' });
  }

  function dispose() {
    finishMoves();
    if (detailOpen) drop(detailOpen);
    detailOpen = null;
    if (listOpen) drop(listOpen);
    listOpen = null;
  }

  return Object.freeze({
    openDetail, closeDetail, showList, dispose,
  });
}

module.exports = { createScreens };
