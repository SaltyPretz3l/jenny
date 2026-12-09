'use strict';

// The phone's Markdown renderer (row 229, phone C6). Model text is untrusted: it goes through marked (GitHub
// flavour, raw HTML shown as text and never passed through) and then DOMPurify with the desktop's shared policy
// (renderer/shared/markdown-sanitize-policy.js). On top of that policy the phone keeps only http and https links
// (opened in a new tab with rel=noopener noreferrer) and shows no images at all: the page's Content Security
// Policy allows no remote image, so an image becomes its alt text.
const { Marked } = require('marked');
const createDOMPurify = require('dompurify');
const policy = require('../shared/markdown-sanitize-policy');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ESCAPES[char]);

const parser = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html: (token) => escapeHtml(token.text),
    image: (token) => escapeHtml(token.text),
  },
});

const SANITIZE = { ...policy.config, FORBID_TAGS: ['img', 'picture', 'source', 'video', 'audio'], RETURN_DOM_FRAGMENT: true };

function protocolOf(href) {
  try { return new URL(href).protocol; } catch { return ''; }
}

function webLinksOnly(node) {
  if (!node || String(node.tagName || '').toLowerCase() !== 'a' || !node.hasAttribute('href')) return;
  const protocol = protocolOf(node.getAttribute('href'));
  if (protocol === 'http:' || protocol === 'https:') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  } else {
    node.removeAttribute('href');
    node.removeAttribute('target');
    node.removeAttribute('rel');
  }
}

// One sanitiser per window, with the shared policy's hook and the phone's link rule installed once.
const purifiers = new WeakMap();
function purifierFor(win) {
  let purify = purifiers.get(win);
  if (!purify) {
    purify = createDOMPurify(win);
    purify.addHook('afterSanitizeAttributes', policy.hardenAttributes);
    purify.addHook('afterSanitizeAttributes', webLinksOnly);
    purifiers.set(win, purify);
  }
  return purify;
}

function textFragment(doc, text) {
  const fragment = doc.createDocumentFragment();
  const block = doc.createElement('p');
  block.textContent = text;
  fragment.appendChild(block);
  return fragment;
}

// Returns a fragment of sanitised nodes for `text`. Anything that cannot be rendered is shown as plain text.
function renderMarkdown(doc, text) {
  const source = typeof text === 'string' ? text : '';
  const win = doc.defaultView;
  const purify = win ? purifierFor(win) : null;
  if (!purify || purify.isSupported === false) return textFragment(doc, source);
  let html;
  try { html = parser.parse(source, { async: false }).trim(); } catch { return textFragment(doc, source); }
  const fragment = purify.sanitize(html, SANITIZE);
  return fragment.ownerDocument === doc ? fragment : doc.adoptNode(fragment);
}

module.exports = { renderMarkdown };
