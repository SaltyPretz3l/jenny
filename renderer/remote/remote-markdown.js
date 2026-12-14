'use strict';

// The phone's Markdown renderer (row 229, phone C6 + v1.1 polish). Model text is untrusted: it goes through the
// shared safe-markdown renderer (shared/safe-markdown.js) with raw HTML shown as text, only http/https links
// surviving, and remote images rendered as alt text. Completed blocks wrap tables in a scrollable container and
// fenced code blocks in a header with a 1-tap Copy button.
const markedModule = require('marked');
const createDOMPurify = require('dompurify');
const { createSafeMarkdownRenderer, splitSettledMarkdownBlocks } = require('../../shared/safe-markdown');
const { el, button } = require('./remote-dom');
const { icon } = require('./remote-icons');

const LANG_RE = /^language-([a-z0-9_+-]{1,24})$/i;

const safeRenderer = createSafeMarkdownRenderer({
  marked: markedModule,
  domPurify: createDOMPurify,
  rawHtmlMode: 'escape',
  escapeImages: true,
  forbidTags: ['img', 'picture', 'source', 'video', 'audio'],
  webLinksOnly: true,
  returnDomFragment: true,
});

function textFragment(doc, text) {
  const fragment = doc.createDocumentFragment();
  const block = doc.createElement('p');
  block.textContent = text;
  fragment.appendChild(block);
  return fragment;
}

async function copyText(doc, value) {
  const str = String(value == null ? '' : value);
  const win = doc && doc.defaultView;
  const clip = win && win.navigator && win.navigator.clipboard;
  if (clip && typeof clip.writeText === 'function') {
    try { await clip.writeText(str); return true; } catch { /* fallback below */ }
  }
  try {
    if (typeof doc.execCommand === 'function') {
      const box = doc.createElement('textarea');
      box.value = str;
      box.setAttribute('readonly', '');
      box.style.position = 'fixed';
      box.style.opacity = '0';
      doc.body.appendChild(box);
      box.select();
      const ok = doc.execCommand('copy');
      box.remove();
      return Boolean(ok);
    }
  } catch { /* clipboard unavailable */ }
  return false;
}

function languageOf(codeNode) {
  const cls = String((codeNode && codeNode.getAttribute && codeNode.getAttribute('class')) || '');
  for (const token of cls.split(/\s+/)) {
    const match = LANG_RE.exec(token);
    if (match) return match[1].toLowerCase();
  }
  return 'code';
}

function enhanceFragment(doc, fragment, { jt: translate } = {}) {
  const jt = typeof translate === 'function' ? translate : (_k, fallback) => fallback;
  for (const table of [...fragment.querySelectorAll('table')]) {
    const wrap = el(doc, 'div', { className: 'rp-tablewrap' });
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  }
  for (const pre of [...fragment.querySelectorAll('pre')]) {
    const code = pre.querySelector('code');
    const lang = languageOf(code);
    const label = el(doc, 'span', { text: jt('remote.pwa.md.copy', 'Copy') });
    const copy = button(doc, {
      id: 'copy-code',
      plain: true,
      className: 'rp-copybtn',
      ariaLabel: jt('remote.pwa.md.copyCode', 'Copy code'),
      children: [icon(doc, 'copy'), label],
    });
    copy.addEventListener('click', () => {
      void copyText(doc, (code || pre).textContent || '').then((ok) => {
        if (!ok) return;
        copy.setAttribute('data-copied', 'true');
        label.textContent = jt('remote.pwa.md.copied', 'Copied');
        const resetTimer = setTimeout(() => {
          copy.removeAttribute('data-copied');
          label.textContent = jt('remote.pwa.md.copy', 'Copy');
        }, 1200);
        if (resetTimer && typeof resetTimer.unref === 'function') resetTimer.unref();
      });
    });
    const wrap = el(doc, 'div', { className: 'rp-codewrap' }, [
      el(doc, 'div', { className: 'rp-codehead' }, [el(doc, 'span', { text: lang }), copy]),
    ]);
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
  }
}

// Returns a fragment of sanitised nodes for `text`. Anything that cannot be rendered is shown as plain text.
function renderMarkdown(doc, text, options = {}) {
  const source = typeof text === 'string' ? text : '';
  const fragment = safeRenderer.render(source, { document: doc });
  if (!fragment) return textFragment(doc, source);
  const adopted = fragment.ownerDocument === doc ? fragment : doc.adoptNode(fragment);
  if (options.enhance !== false) enhanceFragment(doc, adopted, options);
  return adopted;
}

module.exports = { renderMarkdown, splitSettledMarkdownBlocks, copyText };
