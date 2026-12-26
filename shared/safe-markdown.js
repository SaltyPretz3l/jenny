/**
 * shared/safe-markdown.js — Isomorphic Markdown sanitization, raw-HTML protection,
 * streaming block splitting, and renderer factory shared across Desktop, Hosted Browser,
 * and Remote PWA frontends.
 *
 * Pure isomorphic UMD: zero Node built-ins, zero renderer/services/server imports,
 * and zero DOM globals assumed at load time.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  root.sharedSafeMarkdown = api;
  root.markdownSanitizePolicy = api;
  root.markdownRawHtmlPolicy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ── DOMPurify tag/attribute allowlist and attribute hardening ── */

  const config = {
    ALLOWED_TAGS: [
      'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'ul', 'ol', 'li', 'input', 'a', 'code', 'pre', 'blockquote',
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
      'hr', 'span', 'div', 'img', 'sup', 'sub', 'mark', 'kbd',
    ],
    ALLOWED_ATTR: [
      'class', 'href', 'target', 'rel', 'alt', 'src', 'title',
      'type', 'checked', 'disabled', 'start', 'align',
    ],
    FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick'],
    ALLOW_DATA_ATTR: false,
  };
  // Deliberate exclusions: Marked has no footnote extension here, and
  // interactive <details> content is not part of Jenny's prose contract.

  const SAFE_LANGUAGE_CLASS_RE = /^(?:language|lang)-[a-z0-9][a-z0-9_+.-]{0,39}$/i;
  const MAX_ORDERED_LIST_START = 999999999;
  const LANGUAGE_LABELS = {
    bash: 'Bash', javascript: 'JavaScript', js: 'JavaScript', mermaid: 'Mermaid',
    py: 'Python', python: 'Python', sh: 'Bash', shell: 'Bash', ts: 'TypeScript', typescript: 'TypeScript',
  };

  function sanitizeClasses(node, tagName) {
    const safeClasses = String(node.getAttribute('class') || '')
      .split(/\s+/)
      .map((token) => token.trim())
      .filter(Boolean)
      .filter((token) => {
        if (tagName === 'code') return SAFE_LANGUAGE_CLASS_RE.test(token);
        if (tagName === 'ul' || tagName === 'ol') return token === 'contains-task-list';
        if (tagName === 'li') return token === 'task-list-item';
        return false;
      });
    if (safeClasses.length) node.setAttribute('class', safeClasses.join(' '));
    else node.removeAttribute('class');
  }

  const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

  // Rendered Markdown lives in the app's file:// page, so a protocol-relative
  // (`//host/x.png`) or UNC-style (`\\host\share`) image source resolves to
  // `file://host/...`, which Chromium on Windows fetches over SMB and so leaks
  // the user's NTLM hash. Drop any image source that could reach a file host;
  // data:, relative and http(s) sources are unaffected. The main process also
  // cancels host-bearing file:// requests (services/main/default-session-wiring.js).
  const FILE_RESOLUTION_BASE = 'file:///jenny/index.html';
  const LEADING_SEPARATORS_RE = /^(?:[\\/]|%5c|%2f)+/i;
  const SEPARATOR_RE = /[\\/]|%5c|%2f/gi;

  function reachesFileHost(rawValue) {
    // Mirror the URL parser: tabs/newlines vanish anywhere, C0/space trims at the start.
    let value = String(rawValue || '').replace(/[\t\n\r]/g, '');
    let start = 0;
    while (start < value.length && value.charCodeAt(start) <= 0x20) start += 1;
    value = value.slice(start);
    const lead = (LEADING_SEPARATORS_RE.exec(value) || [''])[0];
    if ((lead.match(SEPARATOR_RE) || []).length >= 2 || /\\|%5c/i.test(lead)) return true;
    let parsed;
    try {
      parsed = new URL(value, FILE_RESOLUTION_BASE);
    } catch (_error) {
      return true;
    }
    if (parsed.protocol !== 'file:') return false;
    const host = parsed.hostname.toLowerCase();
    return (host !== '' && host !== 'localhost') || /^\/(?:[\\/]|%5c|%2f)/i.test(parsed.pathname);
  }

  // A link that resolves to a file: URL (any relative href, `?query`, `index.html?x`, an absolute file: URL) would
  // navigate or reload the app window itself: the page is file://, and a new query re-runs the boot scripts with the
  // link's language and appearance (team review R13-F01). Only an in-page `#` link stays; web and mail links resolve
  // to their own scheme and are handed out by the main window's navigation guard.
  function navigatesAppWindow(rawValue) {
    let value = String(rawValue || '').replace(/[\t\n\r]/g, '');
    let start = 0;
    while (start < value.length && value.charCodeAt(start) <= 0x20) start += 1;
    value = value.slice(start);
    if (value.startsWith('#')) return false;
    try {
      return new URL(value, FILE_RESOLUTION_BASE).protocol === 'file:';
    } catch (_error) {
      return true;
    }
  }

  // The project file a dropped relative link names ("docs/README.md", "src/a.js:12", "src/a.js#L12"), as `path[:line[:col]]`,
  // or ''. Text for the page's path chips (markdown-inline-paths.js), which open it beside the chat; never a URL. A query,
  // an absolute path, a parent step or a name with no extension is not one.
  const FILE_HREF_RE = /^(?:\.\/)?((?:[^\\/:*?"<>|#\s]+\/)*[^\\/:*?"<>|#\s]*\.[A-Za-z0-9_-]{1,16})(?::(\d{1,8})(?::(\d{1,6}))?|#L(\d{1,8})(?:-L?\d{1,8})?)?$/;
  // "example.com" and "www.example.com/index.html" are web addresses somebody wrote without https://.
  const WEB_HOST_RE = /^(?:www\.|[^/]+\.(?:com|org|net|io|dev|ai|app|co|edu|gov)(?:\/|$))/i;
  function projectFileOfHref(rawValue) {
    let value = String(rawValue || '').trim();
    if (!value || value.length > 1024) return '';
    try { value = decodeURIComponent(value); } catch (_error) { return ''; }
    const match = FILE_HREF_RE.exec(value);
    if (!match || WEB_HOST_RE.test(match[1]) || match[1].split('/').some((part) => part === '..' || part === '.')) return '';
    const line = match[2] || match[4] || '';
    return `${match[1]}${line ? `:${line}` : ''}${match[3] ? `:${match[3]}` : ''}`;
  }

  function hardenAttributes(node) {
    if (!node || typeof node.getAttribute !== 'function') return;
    // Installed as an afterSanitizeAttributes hook on the SHARED DOMPurify
    // instance, so this also runs for the Mermaid SVG sanitizer
    // (renderer-mermaid-sanitize-utils.js). SVG elements never survive the
    // Markdown allowlist above, and Mermaid's palette bake-in
    // (normalizeMermaidLabelContainers) selects nodes by class, so leave
    // SVG-namespace elements untouched instead of stripping their classes.
    if (node.namespaceURI === SVG_NAMESPACE) return;
    const tagName = String(node.tagName || '').toLowerCase();
    sanitizeClasses(node, tagName);
    if (node.getAttribute('target')) node.setAttribute('rel', 'noopener noreferrer');

    if (tagName === 'input') {
      if (String(node.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
        node.remove();
        return;
      }
      node.setAttribute('type', 'checkbox');
      node.setAttribute('disabled', '');
    }

    if (tagName === 'ol' && node.hasAttribute('start')) {
      const rawStart = String(node.getAttribute('start') || '');
      const parsedStart = Number(rawStart);
      if (!/^\d{1,9}$/.test(rawStart) || !Number.isSafeInteger(parsedStart) || parsedStart > MAX_ORDERED_LIST_START) {
        node.removeAttribute('start');
      }
    }

    if ((tagName === 'th' || tagName === 'td') && node.hasAttribute('align')) {
      const align = String(node.getAttribute('align') || '').toLowerCase();
      if (align === 'left' || align === 'center' || align === 'right') node.setAttribute('align', align);
      else node.removeAttribute('align');
    }

    // A link resolves against the same page, so a click would open a share or
    // navigate the app window: the anchor keeps its text and loses the href,
    // like a disallowed scheme.
    if (tagName === 'a' && node.hasAttribute('href')) {
      const href = node.getAttribute('href');
      if (reachesFileHost(href) || navigatesAppWindow(href)) {
        node.removeAttribute('href');
        const file = projectFileOfHref(href);
        if (file) node.setAttribute('data-md-file', file);
      }
    }

    if (tagName === 'img') {
      if (node.hasAttribute('src') && reachesFileHost(node.getAttribute('src'))) node.removeAttribute('src');
      node.setAttribute('loading', 'lazy');
      node.setAttribute('decoding', 'async');
    }
  }

  function protocolOf(href) {
    try { return new URL(href).protocol; } catch (_error) { return ''; }
  }

  function webLinksOnly(node) {
    if (!node || typeof node.getAttribute !== 'function') return;
    if (node.namespaceURI === SVG_NAMESPACE) return;
    if (String(node.tagName || '').toLowerCase() !== 'a' || !node.hasAttribute('href')) return;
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

  function getLanguageLabel(codeNode) {
    const classTokens = String(codeNode?.getAttribute?.('class') || '')
      .split(/\s+/)
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean);
    for (const token of classTokens) {
      const normalized = token.replace(/^(?:language|lang)-/, '');
      if (LANGUAGE_LABELS[normalized]) return LANGUAGE_LABELS[normalized];
      if (/^[a-z0-9][a-z0-9_+.-]{0,39}$/i.test(normalized)) return normalized.slice(0, 40);
    }
    return 'Code';
  }

  /* ── Raw HTML rendering policy ── */

  // Unanchored: a raw-text tag nested inside a block HTML token still swallows the document.
  const RAW_TEXT_TAG_RE = /<(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)(?=[\s/>])/i;

  function escapeHtmlText(text) {
    return String(text ?? '').replace(/[&<>"]/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    })[character]);
  }

  function hasUnclosedComment(text) {
    const openIndex = text.lastIndexOf('<!--');
    return openIndex >= 0 && text.indexOf('-->', openIndex + 4) < 0;
  }

  function escapedTokenHtml(token) {
    const escaped = escapeHtmlText(token?.text);
    return token?.block === true ? `<p>${escaped}</p>` : escaped;
  }

  function answerHtmlRenderer(token) {
    const text = String(token?.text ?? '');
    const trimmed = text.trim();
    if (RAW_TEXT_TAG_RE.test(trimmed) || hasUnclosedComment(trimmed)) return escapedTokenHtml(token);
    return text;
  }

  function plainHtmlRenderer(token) {
    return escapedTokenHtml(token);
  }

  function createPlainMarked(markedModule, sharedUseOptions) {
    if (typeof markedModule?.Marked !== 'function') return null;
    const markedPlain = new markedModule.Marked();
    markedPlain.setOptions({ gfm: true, breaks: false });
    if (sharedUseOptions) markedPlain.use(sharedUseOptions);
    markedPlain.use({ renderer: { html: plainHtmlRenderer } });
    return markedPlain;
  }

  // User messages show what was typed. CommonMark reads a backslash before
  // ASCII punctuation as an escape, which ate the "\" of Windows paths such as
  // C:\repo\.venv in the user bubble (dogfood HB-041). This instance keeps an
  // inline escape as its two typed characters at the tokenizer, so code spans,
  // fences and table pipes still follow the parser's own rules. Raw HTML the
  // user typed is text, not markup (live recheck 2026-10-06: a typed paragraph
  // tag became a paragraph and a typed button tag vanished): the plain renderer
  // escapes every HTML token, where an assistant reply keeps allowed tags for
  // the sanitizer.
  const LITERAL_ESCAPE_RE = /^\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/;
  function createUserMarked(markedModule, sharedUseOptions) {
    if (typeof markedModule?.Marked !== 'function') return null;
    const markedUser = new markedModule.Marked();
    markedUser.setOptions({ gfm: true, breaks: false });
    if (sharedUseOptions) markedUser.use(sharedUseOptions);
    markedUser.use({
      renderer: {
        html: plainHtmlRenderer,
        text(token) {
          if (token.tokens) return this.parser.parseInline(token.tokens);
          return token.escaped ? token.text : escapeHtmlText(token.text);
        },
      },
      tokenizer: {
        escape(src) {
          const match = LITERAL_ESCAPE_RE.exec(src);
          return match ? { type: 'text', raw: match[0], text: match[0], escaped: false } : false;
        },
        inlineText(src) {
          // Encode typed entities once, including text inside typed raw-text tags.
          const match = this.rules.inline.text.exec(src);
          return match ? { type: 'text', raw: match[0], text: match[0], escaped: false } : false;
        },
      },
    });
    return markedUser;
  }

  /* ── Shared streaming block splitter ── */

  const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

  // Splits a streaming Markdown reply into frozen top-level blocks (before blank lines outside fences)
  // plus one active trailing block so live streaming does not re-parse or destroy earlier paragraphs.
  function splitSettledMarkdownBlocks(source) {
    const text = typeof source === 'string' ? source : '';
    if (!text) return { settled: [], tail: '' };
    const lines = text.split('\n');
    const settled = [];
    let current = [];
    let fenceChar = '';
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const fence = FENCE_RE.exec(line);
      if (fence) {
        const marker = fence[1];
        if (!fenceChar) {
          fenceChar = marker[0];
          fenceLen = marker.length;
        } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
          fenceChar = '';
          fenceLen = 0;
        }
      }
      if (!fenceChar && line.trim() === '' && current.length > 0 && i < lines.length - 1) {
        settled.push(current.join('\n'));
        current = [];
        continue;
      }
      current.push(line);
    }
    return { settled, tail: current.join('\n') };
  }

  /* ── Shared Markdown + DOMPurify renderer factory ── */

  function createSafeMarkdownRenderer(options) {
    const opts = options || {};
    const markedModule = opts.marked || null;
    const domPurifyModule = opts.domPurify || null;
    const policy = opts.policy || { config, hardenAttributes };
    const rawHtmlMode = opts.rawHtmlMode === 'escape' ? 'escape' : 'answer';
    const escapeImages = opts.escapeImages === true;
    const enforceWebLinks = opts.webLinksOnly === true;
    const defaultBreaks = opts.breaks === true;
    const defaultReturnFragment = opts.returnDomFragment === true;
    const forbidTags = Array.isArray(opts.forbidTags) && opts.forbidTags.length ? opts.forbidTags : null;

    const htmlRenderer = rawHtmlMode === 'escape' ? plainHtmlRenderer : answerHtmlRenderer;
    const rendererOverrides = { html: htmlRenderer };
    if (escapeImages) rendererOverrides.image = (token) => escapeHtmlText(token?.text);

    let parser = null;
    if (typeof markedModule?.Marked === 'function') {
      parser = new markedModule.Marked();
      parser.setOptions({ gfm: true, breaks: defaultBreaks });
      parser.use({ renderer: rendererOverrides });
    }

    const purifiersByWindow = new WeakMap();
    function ensureHooks(purifier) {
      if (!purifier || typeof purifier.addHook !== 'function') return purifier;
      if (policy.hardenAttributes && !purifier.__jennyMarkdownPolicyHook) {
        purifier.addHook('afterSanitizeAttributes', policy.hardenAttributes);
        purifier.__jennyMarkdownPolicyHook = true;
      }
      if (enforceWebLinks && !purifier.__jennyWebLinksOnlyHook) {
        purifier.addHook('afterSanitizeAttributes', webLinksOnly);
        purifier.__jennyWebLinksOnlyHook = true;
      }
      return purifier;
    }

    function resolvePurifier(win) {
      const targetWindow = win || (typeof globalThis !== 'undefined' ? globalThis.window : null);
      if (typeof domPurifyModule === 'function' && targetWindow) {
        let cached = purifiersByWindow.get(targetWindow);
        if (!cached) {
          cached = ensureHooks(domPurifyModule(targetWindow));
          purifiersByWindow.set(targetWindow, cached);
        }
        return cached;
      }
      if (domPurifyModule && typeof domPurifyModule.sanitize === 'function') {
        return ensureHooks(domPurifyModule);
      }
      return null;
    }

    const baseSanitizeConfig = {
      ...(policy.config || { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }),
      ...(forbidTags ? { FORBID_TAGS: forbidTags } : {}),
    };

    function render(source, callOptions) {
      const text = typeof source === 'string' ? source : '';
      const call = callOptions || {};
      const wantsFragment = call.returnDomFragment === undefined ? defaultReturnFragment : call.returnDomFragment === true;
      if (!text && !wantsFragment) return '';
      if (!parser || typeof parser.parse !== 'function') return null;
      const purifier = resolvePurifier(call.window || call.document?.defaultView || null);
      if (!purifier || typeof purifier.sanitize !== 'function' || purifier.isSupported === false) return null;
      const parseOpts = {
        gfm: true,
        breaks: call.breaks === undefined ? defaultBreaks : call.breaks === true,
        async: false,
      };
      let rawHtml;
      try {
        rawHtml = parser.parse(text, parseOpts);
      } catch (_error) {
        return null;
      }
      if (typeof rawHtml !== 'string') return null;
      const sanitizeConfig = wantsFragment
        ? { ...baseSanitizeConfig, RETURN_DOM_FRAGMENT: true }
        : baseSanitizeConfig;
      return purifier.sanitize(wantsFragment ? rawHtml.trim() : rawHtml, sanitizeConfig);
    }

    return { render, parser, resolvePurifier };
  }

  return {
    config,
    hardenAttributes,
    getLanguageLabel,
    reachesFileHost,
    navigatesAppWindow,
    projectFileOfHref,
    escapeHtmlText,
    RAW_TEXT_TAG_RE,
    answerHtmlRenderer,
    plainHtmlRenderer,
    createPlainMarked,
    createUserMarked,
    webLinksOnly,
    createSafeMarkdownRenderer,
    splitSettledMarkdownBlocks,
  };
});
