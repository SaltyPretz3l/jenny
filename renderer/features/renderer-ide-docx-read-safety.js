/* renderer/features/renderer-ide-docx-read-safety.js - the DOCX Read view's
 * handling of untrusted document output (renderer-ide-docx-views.js): which
 * resources a docx-preview render may keep, which blob URLs it leaves to
 * revoke, and links that never navigate the window. Pure DOM helpers. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDocxReadSafety = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // The CSP allows file: images and inline styles: a crafted style
  // (docx-preview copies VML style text verbatim) or a linked picture could
  // reach a network share or probe local files. Only what stays inside the
  // document survives; links keep their href because clicks never navigate.
  const SAFE_TARGET = /^[\t\n\f\r ]*(?:blob:|data:image\/|#)/i;
  // The CSS functions a document may call. url() is judged by its target; anything not listed is
  // dropped, image-set() and its kind among them, which take a bare string as an address.
  const SAFE_FUNCTIONS = new RegExp('^(?:var|calc|min|max|clamp|counter|counters|rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|'
    + 'linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|repeating-radial-gradient|'
    + 'repeating-conic-gradient|rect|inset|circle|ellipse|polygon|path|matrix|matrix3d|translate|translatex|'
    + 'translatey|translate3d|scale|scalex|scaley|rotate|skew|skewx|skewy|local|format|not|is|where|has|nth-child|'
    + 'nth-last-child|nth-of-type|nth-last-of-type|lang|dir)$');
  // Attributes that load what they name. srcset and srcdoc are never kept: docx-preview writes neither.
  const LOADING_ATTRIBUTES = new Set(['src', 'srcset', 'href', 'poster', 'background', 'data', 'srcdoc']);
  const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
  // CSS as a browser splits it: a comment, a string (a line break ends it), a name with its "@" or "("
  // (escapes and all), or any other character. No part can be split two ways, so none backtracks.
  const CSS_TOKEN = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\\r\n|\\[\s\S]|[^"\\\r\n\f])*"?|'(?:\\\r\n|\\[\s\S]|[^'\\\r\n\f])*'?|(@?)((?:[\w\-\u0080-\uffff]|\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f]))+)(\(?)|[\s\S]/g;
  // What may follow "url(": a string or a bare address, then ")".
  const URL_ARGUMENT = /[ \t\r\n\f]*(?:("(?:\\[\s\S]|[^"\\\r\n\f])*"|'(?:\\[\s\S]|[^'\\\r\n\f])*'|(?:\\[^\r\n\f]|[^\\"'( \t\r\n\f)])+)[ \t\r\n\f]*)?\)/y;

  function unescapeCss(text) {
    return text.replace(/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\s\S]))/g, (_match, hex, char) => {
      if (!hex) return /^[\r\n\f]/.test(char) ? '' : char;
      const code = parseInt(hex, 16);
      return String.fromCodePoint(code > 0 && code <= 0x10ffff ? code : 0xfffd);
    });
  }

  // Where the block opened just before `from` ends.
  function blockEnd(text, from) {
    const token = new RegExp(CSS_TOKEN);
    token.lastIndex = from;
    let depth = 1;
    for (let match = token.exec(text); match; match = token.exec(text)) {
      if (match[3] || match[0] === '(') depth += 1;
      else if (match[0] === ')' && (depth -= 1) === 0) return token.lastIndex;
    }
    return text.length;
  }

  // The end of a url() whose target stays inside the document; 0 for any other.
  function allowedUrlEnd(text, from) {
    URL_ARGUMENT.lastIndex = from;
    const match = URL_ARGUMENT.exec(text);
    const target = String(match?.[1] || '').replace(/^(["'])([\s\S]*)\1$/, '$2');
    return match && SAFE_TARGET.test(unescapeCss(target)) ? URL_ARGUMENT.lastIndex : 0;
  }

  function cleanCss(text) {
    if (!/[(@]/.test(text)) return text; // no function call and no at-rule: nothing below would change it
    const token = new RegExp(CSS_TOKEN);
    let out = '';
    for (let match = token.exec(text); match; match = token.exec(text)) {
      const [part, at, name, open] = match;
      if (at && unescapeCss(name).toLowerCase() === 'import') {
        out += `@-blocked${open}`;
        continue;
      }
      const call = !at && open ? unescapeCss(name).toLowerCase() : '';
      if (!call || SAFE_FUNCTIONS.test(call)) {
        out += part;
        continue;
      }
      const kept = call === 'url' ? allowedUrlEnd(text, token.lastIndex) : 0;
      const end = kept || blockEnd(text, token.lastIndex);
      out += kept ? part + text.slice(token.lastIndex, end) : 'none';
      token.lastIndex = end;
    }
    return out;
  }

  function neutralizeAttribute(element, attribute) {
    const name = attribute.localName;
    if (LOADING_ATTRIBUTES.has(name)) {
      if (name === 'href' && element.localName === 'a') return;
      if (name === 'srcset' || name === 'srcdoc' || !SAFE_TARGET.test(attribute.value)) element.removeAttributeNode(attribute);
      return;
    }
    // Every SVG and MathML attribute is read as CSS: paint, filter, mask and marker ones take url().
    if (name !== 'style' && element.namespaceURI === HTML_NAMESPACE) return;
    const cleaned = cleanCss(attribute.value);
    if (cleaned !== attribute.value) attribute.value = cleaned;
  }

  function neutralizeExternalResources(rootElement) {
    for (const element of rootElement.querySelectorAll('*')) {
      if (element.localName === 'style') {
        const cleaned = cleanCss(element.textContent);
        if (cleaned !== element.textContent) element.textContent = cleaned;
      }
      for (const attribute of [...element.attributes]) neutralizeAttribute(element, attribute);
    }
  }

  // An <img> of the live document fetches as soon as it has a src, attached or not, so docx-preview
  // draws into an inert document, which loads nothing (JB-463). `h` is its `options.h` element
  // factory, the library's own with that document in place of the global one.
  function createInertRender(liveDocument) {
    const inert = liveDocument.implementation.createHTMLDocument('');
    function h(node) {
      if (typeof node === 'string') return inert.createTextNode(node);
      if (node.nodeType) return node;
      const { ns, tagName, className, style, children, ...props } = node;
      if (tagName === '#comment') return inert.createComment(children ? children[0] : '');
      let result;
      if (tagName === '#fragment') {
        result = inert.createDocumentFragment();
      } else {
        result = ns ? inert.createElementNS(ns, tagName) : inert.createElement(tagName);
        if (className) result.setAttribute('class', className);
        if (typeof style === 'string') result.setAttribute('style', style);
        else if (style) Object.assign(result.style, style);
        for (const [key, value] of Object.entries(props)) {
          if (value !== undefined) result[key] = value;
        }
      }
      for (const child of children || []) result.appendChild(h(child));
      return result;
    }
    return { document: inert, h };
  }

  // docx-preview never revokes its blob URLs: img src, the SVG image href of
  // VML pictures, and picture bullets inside style text.
  function collectBlobUrls(node) {
    const urls = new Set();
    if (node?.nodeType !== 1) return urls;
    for (const element of [node, ...node.querySelectorAll('[src^="blob:"], [href^="blob:"], style')]) {
      for (const name of ['src', 'href']) {
        const value = element.getAttribute(name);
        if (value?.startsWith('blob:')) urls.add(value);
      }
      if (element.localName === 'style') (element.textContent.match(/blob:[^)"'\s]+/g) || []).forEach((url) => urls.add(url));
    }
    return urls;
  }

  // Click and auxclick on the shadow root: `#anchor` hrefs scroll inside the
  // document; nothing else navigates.
  function handleReadLink(event) {
    const anchor = event.target?.closest?.('a');
    if (!anchor) return;
    event.preventDefault();
    const href = anchor.getAttribute('href') || '';
    if (event.type !== 'click' || !href.startsWith('#') || href.length < 2) return;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch (_error) {
      /* use it as written */
    }
    const scope = anchor.getRootNode();
    let target = scope.getElementById?.(id) || null;
    try {
      target ||= scope.querySelector?.(`[name="${id.replace(/["\\]/g, '\\$&')}"]`);
    } catch (_error) {
      /* a name no selector can express */
    }
    target?.scrollIntoView?.({ block: 'start' });
  }

  return { collectBlobUrls, createInertRender, handleReadLink, neutralizeExternalResources };
});
