'use strict';

// Everything that sits over the page: the bottom sheet and any full-screen layer (the photo viewer). One stack per
// page, so Back, Escape, a tap outside and a downward drag all close the top one, focus goes in on open and back to
// where it was on close, and what is behind cannot be reached meanwhile.
const { el, button } = require('./remote-dom');
const { icon } = require('./remote-icons');
const { jt } = require('./remote-i18n');
const { animate, enter } = require('./remote-motion');

const DRAG_START_PX = 6;
const CLOSE_FRACTION = 0.3;
const CLOSE_SPEED = 0.5; // px per ms

const pages = new WeakMap();

function pageOf(doc) {
  if (!pages.has(doc)) pages.set(doc, { stack: [], listeners: new Set() });
  return pages.get(doc);
}

function changed(doc) {
  for (const listener of [...pageOf(doc).listeners]) listener();
}

// The layer lives beside the shell, never inside a screen: a screen that slides away must not take it along, and the
// page's own box (not the window) is what the on-screen keyboard shrinks.
function rootFor(host) {
  return (typeof host.closest === 'function' && host.closest('.rp-app')) || host;
}

function fence(root, layer, on) {
  for (const child of root.children) {
    if (child === layer || child.hasAttribute('data-layer')) continue;
    if (on) child.setAttribute('inert', ''); else if (!child.hasAttribute('data-leaving')) child.removeAttribute('inert');
  }
}

// What had focus before a layer, or the control drawn again in its place under the same `data-key`.
function openerNow(root, opener) {
  if (!opener || opener === root.ownerDocument.body) return null;
  if (opener.isConnected) return opener;
  const key = opener.getAttribute('data-key');
  return key ? [...root.querySelectorAll('[data-key]')].find((node) => node.getAttribute('data-key') === key) : null;
}

// openLayer({ doc, host, node, focus, leave, onClose }) puts `node` on top. `leave(remove)` plays the way out and then
// calls remove; without it the layer fades. Returns { close, node }. close() may be called any number of times.
function openLayer({
  doc, host, node, focus = null, leave = null, onClose = null,
}) {
  const page = pageOf(doc);
  const root = rootFor(host);
  const opener = doc.activeElement;
  let open = true;
  const layer = {
    node,
    close() {
      if (!open) return;
      open = false;
      page.stack = page.stack.filter((entry) => entry !== layer);
      if (!page.stack.length) fence(root, node, false);
      node.setAttribute('data-leaving', 'true');
      openerNow(root, opener)?.focus?.({ preventScroll: true });
      const remove = () => node.remove();
      if (leave) leave(remove); else animate(node, [{ opacity: 1 }, { opacity: 0 }], { duration: 'fast', ease: 'standard' }, remove);
      if (onClose) onClose();
      changed(doc);
    },
  };
  node.setAttribute('data-layer', 'true');
  node.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || page.stack.at(-1) !== layer) return;
    event.stopPropagation();
    layer.close();
  });
  root.appendChild(node);
  fence(root, node, true);
  page.stack.push(layer);
  if (focus) focus.focus({ preventScroll: true });
  changed(doc);
  return layer;
}

// Follows a finger down from anywhere on the panel while the panel is scrolled to its top.
function followDrag(panel, scrim, close) {
  let start = null;
  let offset = 0;
  const release = () => {
    start = null;
    offset = 0;
    panel.style.transform = '';
    scrim.style.removeProperty('--rp-scrim');
  };
  panel.addEventListener('touchstart', (event) => {
    const inField = event.target.closest && event.target.closest('textarea, input');
    start = event.touches.length === 1 && !inField && panel.scrollTop <= 0
      ? { x: event.touches[0].clientX, y: event.touches[0].clientY, at: event.timeStamp, dragging: false } : null;
  }, { passive: true });
  panel.addEventListener('touchmove', (event) => {
    if (!start) return;
    const down = event.touches[0].clientY - start.y;
    const across = Math.abs(event.touches[0].clientX - start.x);
    if (!start.dragging) {
      // Up is a scroll and sideways belongs to a wide diff: neither is a drag.
      if (down < -DRAG_START_PX || across > Math.max(down, DRAG_START_PX)) { start = null; return; }
      if (down < DRAG_START_PX) return;
      start.dragging = true;
    }
    if (event.cancelable) event.preventDefault();
    offset = Math.max(0, down);
    panel.style.transform = `translateY(${offset}px)`;
    scrim.style.setProperty('--rp-scrim', String(Math.max(0, 1 - offset / Math.max(1, panel.offsetHeight))));
  }, { passive: false });
  panel.addEventListener('touchend', (event) => {
    if (!start || !start.dragging) { start = null; return; }
    const speed = offset / Math.max(1, event.timeStamp - start.at);
    if (offset > panel.offsetHeight * CLOSE_FRACTION || speed > CLOSE_SPEED) { close(offset); return; }
    const from = offset;
    release();
    animate(panel, [{ transform: `translateY(${from}px)` }, { transform: 'none' }], {});
  });
  panel.addEventListener('touchcancel', release);
}

// A sheet rising from the bottom over a dimmed page. Returns { node, panel, close }.
function openSheet(doc, host, { title, children = [], onClose = null }) {
  const closer = button(doc, {
    id: 'sheet-close', plain: true, className: 'rp-roundbtn', ariaLabel: jt('remote.pwa.shell.closeSheet', 'Close'), children: [icon(doc, 'x')],
  });
  closer.addEventListener('click', () => layer.close());
  const panel = el(doc, 'div', {
    className: 'rp-sheet', data: { role: 'sheet' }, attrs: { role: 'dialog', tabindex: '-1' }, aria: { modal: 'true', label: title },
  }, [
    el(doc, 'div', { className: 'rp-sheet__grab', aria: { hidden: 'true' } }),
    el(doc, 'div', { className: 'rp-sheet__head' }, [el(doc, 'h2', { text: title }), closer]),
    ...children,
  ]);
  const scrim = el(doc, 'div', { className: 'rp-scrim' }, [panel]);
  let from = 0;
  const layer = openLayer({
    doc,
    host,
    node: scrim,
    focus: panel,
    onClose,
    leave: (remove) => {
      animate(scrim, [{ backgroundColor: 'transparent' }], { duration: 'regular', ease: 'standard' });
      animate(panel, [{ transform: `translateY(${from}px)` }, { transform: 'translateY(100%)' }], { duration: 'regular' }, remove);
    },
  });
  scrim.addEventListener('click', (event) => { if (event.target === scrim) layer.close(); });
  followDrag(panel, scrim, (offset) => { from = offset; layer.close(); });
  enter(scrim, 'fade', { duration: 'fast', ease: 'standard' });
  animate(panel, [{ transform: 'translateY(100%)' }, { transform: 'none' }], { duration: 'emphasis' });
  return { node: scrim, panel, close: layer.close };
}

const overlayOpen = (doc) => pageOf(doc).stack.length > 0;

function closeTopOverlay(doc) {
  const top = pageOf(doc).stack.at(-1);
  if (top) top.close();
  return Boolean(top);
}

function closeAllOverlays(doc) {
  while (closeTopOverlay(doc)) { /* the next one down */ }
}

function onOverlayChange(doc, listener) {
  const { listeners } = pageOf(doc);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

module.exports = {
  openSheet, openLayer, overlayOpen, closeTopOverlay, closeAllOverlays, onOverlayChange,
};
