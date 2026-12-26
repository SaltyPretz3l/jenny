'use strict';

// One short line that says what just happened and goes away by itself. A new one replaces the one that is showing. A
// plain line is only ever a comment and takes no tap. A line with an action carries a button beside its words; it
// never takes the focus, so nothing the person is doing is interrupted.
const { el, button, announce } = require('./remote-dom');
const { animate, enter } = require('./remote-motion');

const SHOWN_MS = 4000;
const showing = new WeakMap();

function showToast(doc, text, {
  action = null, ms = SHOWN_MS, setTimer = (fn, wait) => setTimeout(fn, wait), clearTimer = (id) => clearTimeout(id),
} = {}) {
  const page = doc.querySelector('.rp-app');
  const root = (!action && doc.querySelector('.rp-shell')) || page;
  if (!root || !text) return;
  showing.get(doc)?.remove();
  const node = el(doc, 'p', { className: 'rp-toast', text: action ? undefined : text, data: { role: 'toast' } });
  let timer = null;
  const remove = () => { clearTimer(timer); node.remove(); };
  if (action) {
    // Marked as a layer, so an open sheet does not make the button unreachable.
    node.classList.add('rp-toast--act');
    node.setAttribute('data-layer', 'true');
    const pick = button(doc, { id: 'toast-action', variant: 'ghost', size: 'sm', label: action.label });
    pick.addEventListener('click', () => { showing.delete(doc); remove(); action.onPick(); });
    node.append(el(doc, 'span', { text }), pick);
  } else node.setAttribute('aria-hidden', 'true');
  root.appendChild(node);
  enter(node, 'rise');
  announce(doc, text);
  timer = setTimer(() => {
    if (showing.get(doc)?.node === node) showing.delete(doc);
    animate(node, [{ opacity: 1 }, { opacity: 0 }], { duration: 'fast', ease: 'standard' }, () => node.remove());
  }, ms);
  timer?.unref?.();
  showing.set(doc, { node, remove });
}

module.exports = { showToast };
