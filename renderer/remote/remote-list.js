'use strict';

// Keyed lists for the phone page. A list that is told its items again keeps every row whose signature did not change
// (same node, so a tap, a selection or a running pulse survives), swaps the ones that did, opens the new ones and
// closes the ones that left. The first fill never animates.
const {
  animate, enter, expand, collapse, canAnimate,
} = require('./remote-motion');

const lists = new WeakMap();
// More new rows than this at once (an earlier page, a long time away) fade in together instead of each opening.
const OPEN_MAX = 6;

function place(host, nodes) {
  let cursor = host.firstChild;
  let moved = false;
  for (const node of nodes) {
    while (cursor && cursor.nodeType === 1 && cursor.hasAttribute('data-leaving')) cursor = cursor.nextSibling;
    if (cursor === node) {
      cursor = cursor.nextSibling;
    } else {
      host.insertBefore(node, cursor);
      moved = true;
    }
  }
  return moved;
}

// The same rows in another order is the one change that slides, and so the only one that needs their old places.
function onlyReordered(known, ids) {
  const was = [...known.keys()];
  return ids.length === was.length && ids.some((id, index) => id !== was[index]) && ids.every((id) => known.has(id));
}

function slide(nodes, before) {
  const moves = [];
  for (const node of nodes) {
    const was = before.get(node);
    const delta = was === undefined ? 0 : was - node.getBoundingClientRect().top;
    if (Math.abs(delta) >= 1) moves.push([node, delta]);
  }
  for (const [node, delta] of moves) animate(node, [{ transform: `translateY(${delta}px)` }, { transform: 'none' }], { duration: 'emphasis' });
}

// reconcileList(ul, rows, { key: (row) => id, signature: (row) => text, build: (row) => node, motion: true })
// `signature` must cover everything `build` shows. `onLeave(node, id)` may change a row that is about to close and return
// animation options for it ({ delay }). Returns true when anything in the list changed.
function reconcileList(host, items, {
  key, signature, build, motion = true, onLeave = () => ({}),
}) {
  const known = lists.get(host) || null;
  const next = new Map();
  const entering = [];
  let changed = false;
  const moving = motion && known !== null && canAnimate(host);
  const before = moving && onlyReordered(known, items.map((item) => String(key(item)))) ? new Map([...known.values()].map(({ node }) => [node, node.getBoundingClientRect().top])) : null;

  for (const item of items) {
    const id = String(key(item));
    if (next.has(id)) continue;
    const sig = String(signature(item));
    const old = known && known.get(id);
    if (old && old.sig === sig) { next.set(id, old); continue; }
    const node = build(item);
    changed = true;
    if (old) {
      old.node.replaceWith(node);
      if (before && before.has(old.node)) before.set(node, before.get(old.node));
    } else {
      entering.push(node);
    }
    next.set(id, { sig, node });
  }

  const leaving = known ? [...known].filter(([id]) => !next.has(id)).map(([id, entry]) => ({ id, node: entry.node })) : [];
  for (const { node } of leaving) node.setAttribute('data-leaving', 'true');
  const nodes = [...next.values()].map((entry) => entry.node);
  const reordered = place(host, nodes);
  lists.set(host, next);

  for (const { id, node } of leaving) { if (moving) collapse(node, onLeave(node, id) || {}); else node.remove(); }
  if (moving) {
    // Rows that open or close push the others along by themselves; only a pure change of order needs a slide.
    if (entering.length > OPEN_MAX) for (const node of entering) enter(node, 'fade');
    else if (entering.length || leaving.length) for (const node of entering) expand(node);
    else if (reordered && before) slide(nodes, before);
  }
  return changed || reordered || leaving.length > 0;
}

module.exports = { reconcileList };
