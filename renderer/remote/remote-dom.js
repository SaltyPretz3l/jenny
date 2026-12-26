'use strict';

// Small DOM helpers shared by the phone page's views. Every form control comes from an inventory primitive
// (renderer/inventory/), which escapes what it is given; everything else is built from text nodes. Nothing
// here ever puts untrusted text through innerHTML except inside a primitive's own escaping.
const actionButton = require('../inventory/action-button.js');
const textField = require('../inventory/text-field.js');

// Tags the helper refuses: form controls come from primitives, and the rest have no use on this page.
const REFUSED_TAGS = new Set(['button', 'input', 'select', 'textarea', 'script', 'style', 'iframe', 'img', 'svg', 'link', 'object']);

function appendAll(node, children) {
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? node.ownerDocument.createTextNode(child) : child);
  }
}

// el(doc, 'div', { className, text, data: { role }, aria: { label }, attrs: { role } }, [children])
function el(doc, tag, props = {}, children = []) {
  if (REFUSED_TAGS.has(String(tag).toLowerCase())) throw new Error(`remote-dom: ${tag} is not built by hand`);
  if (Object.hasOwn(props, 'class')) throw new Error('remote-dom: pass className, not class');
  const node = doc.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== undefined) node.textContent = String(props.text);
  for (const [key, value] of Object.entries(props.data || {})) node.setAttribute(`data-${key}`, String(value));
  for (const [key, value] of Object.entries(props.aria || {})) node.setAttribute(`aria-${key}`, String(value));
  for (const [key, value] of Object.entries(props.attrs || {})) {
    if (/^on/i.test(key) || key === 'style') continue;
    node.setAttribute(key, String(value));
  }
  appendAll(node, children);
  return node;
}

function fromHtml(doc, html) {
  const holder = doc.createElement('div');
  holder.innerHTML = html;
  return holder.firstElementChild;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// An inventory action button. `children` (nodes or strings) replaces the plain label.
function button(doc, options = {}) {
  const { children, ...primitive } = options;
  const node = fromHtml(doc, actionButton(children ? { ...primitive, label: '' } : primitive));
  if (children) appendAll(node, children);
  return node;
}

// An inventory text field. Returns the label element and its control.
function field(doc, options = {}) {
  const root = fromHtml(doc, textField(options));
  return { root, control: root.querySelector('.inv-text-field-control') };
}

// A list row: a title, one fact line and one signal. Returns the row button.
function rowButton(doc, { title, fact, tone, trailing, data }) {
  const text = el(doc, 'span', { className: 'rp-row__text' }, [
    el(doc, 'span', { className: 'rp-row__title', text: title }),
    fact ? el(doc, 'span', { className: 'rp-row__fact', text: fact }) : null,
  ]);
  return button(doc, {
    plain: true,
    className: 'rp-row',
    dataset: data || {},
    children: [tone ? el(doc, 'span', { className: 'rp-dot', data: { tone } }) : null, text, trailing || null],
  });
}

// Writes a text only where it differs, so a screen that is drawn again every second leaves the rest alone.
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function formatClock(millis) {
  try {
    return new Date(millis).toLocaleTimeString(globalThis.jennyI18n?.tag?.(), { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

// Has a screen reader say something that is on screen only a moment. The place for it is part of the frame (remote-shell.js).
function announce(doc, text) {
  const place = doc.querySelector('[data-role="announcer"]');
  if (place) place.textContent = text;
}

module.exports = {
  el, announce, fromHtml, clear, button, field, rowButton, setText, formatClock,
};
