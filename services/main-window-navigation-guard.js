'use strict';

/*
 * main-window-navigation-guard.js — pins the main app window to its own document.
 *
 * The chat renderer shows model- and user-authored markdown that routinely
 * contains http(s) links (citations, references, pasted URLs). The main window
 * is loaded via loadFile('index.html'), is frameless, and has no in-app back
 * button, so a plain top-level navigation (clicking `<a href="https://…">`)
 * would replace the entire app UI with the external page and strand the user.
 * window.open / target="_blank" links would likewise spawn uncontrolled child
 * windows.
 *
 * Electron does not block this by default, and the page CSP governs sub-resource
 * loads, not top-level navigation. The browser TOOL guards its own BrowserView
 * (services/backend/browser-session-service.js); this module attaches the
 * canonical "limit navigation + handle window.open" guards
 * (https://www.electronjs.org/docs/latest/tutorial/security) to the MAIN window
 * only:
 *   - same-document navigations (an exact reload, hash routing) are allowed;
 *     a query change of the app's own page is not (see isSameDocumentNavigation),
 *   - http(s) targets are opened in the OS default browser,
 *   - everything else is denied.
 *
 * `will-navigate` is the main frame only. The window's own frames (the HTML
 * preview, the sketch frame and the Mermaid frame) run model-authored content
 * whose script can navigate the frame itself, so `will-frame-navigate` holds a
 * frame to the app's frame documents (JB-423). A frame is stopped silently: it
 * has no click behind it, so it never opens the OS browser.
 *
 * Note: only renderer-initiated navigations fire `will-navigate` /
 * `will-redirect`; programmatic loadFile/reload and in-page hash routing do not,
 * so this guard never interferes with the app's own loading or routing.
 */

const { ARTIFACT_FRAME_SCHEME } = require('./artifact-frame-protocol');
const { SKETCH_FRAME_SCHEME } = require('./sketch-frame-protocol');

const FRAME_SCHEMES = new Set([`${ARTIFACT_FRAME_SCHEME}:`, `${SKETCH_FRAME_SCHEME}:`]);
const FRAME_HOST = 'frame'; // both schemes serve this one host
const INLINE_FRAME_URLS = new Set(['about:blank', 'about:srcdoc']);
const MERMAID_FRAME_FILE = 'mermaid-frame.html';

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function urlScheme(value) {
  const raw = String(value || '').trim();
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  return match ? match[1].toLowerCase() : '';
}

/* The parts of a URL that name one loaded document: protocol + host + pathname
 * (lowercased: Windows file paths are case-insensitive) and the query, exactly. */
function documentParts(value) {
  try {
    const u = new URL(value);
    return { path: `${u.protocol}//${u.host}${u.pathname}`.toLowerCase(), search: u.search, hash: u.hash };
  } catch (_e) {
    return null;
  }
}

/* A navigation that keeps us on our own loaded document: the exact current URL
 * (the app's own location.reload()) or a hash-only change of it. A query change
 * is a new load of index.html with someone else's query — the boot scripts then
 * persist the language and appearance it names (team review R13-F01) — and a
 * different local file (report.html resolved against the app's file:// base)
 * would replace the frameless window and strand the user, so both are blocked
 * exactly like an external http(s) link. The app's own loads with a query are
 * main's loadFile(index.html, { query }) and reloadIgnoringCache(): programmatic,
 * they never fire will-navigate, so this guard never sees them. */
function isSameDocumentNavigation(targetUrl, currentUrl) {
  const target = String(targetUrl || '').trim();
  const current = String(currentUrl || '').trim();
  if (!target) return true;
  if (target === current) return true;
  const to = documentParts(target);
  const from = documentParts(current);
  if (!to || !from || to.path !== from.path || to.search !== from.search) return false;
  return target.includes('#') || to.hash === from.hash;
}

/* The documents a frame of the app window may hold. Electron asks for a frame's
 * first load too, so this is also what lets the app's own frames start. */
function isAppFrameDocument(targetUrl, currentUrl) {
  const target = String(targetUrl || '');
  if (INLINE_FRAME_URLS.has(target)) return true;
  try {
    const url = new URL(target);
    if (FRAME_SCHEMES.has(url.protocol)) return url.host === FRAME_HOST;
    const mermaid = documentParts(new URL(MERMAID_FRAME_FILE, currentUrl).href);
    const to = documentParts(target);
    return to.path === mermaid.path && to.search === '';
  } catch (_error) {
    return false;
  }
}

function attachMainWindowNavigationGuards({ windowRef, shell, log = () => {} } = {}) {
  if (!windowRef || (typeof windowRef.isDestroyed === 'function' && windowRef.isDestroyed())) {
    return false;
  }
  const webContents = windowRef.webContents;
  if (!webContents || typeof webContents.on !== 'function') {
    return false;
  }

  function openExternal(url) {
    if (!shell || typeof shell.openExternal !== 'function') {
      return;
    }
    try {
      Promise.resolve(shell.openExternal(url)).catch(() => {});
    } catch (_error) {
      /* opening externally is best-effort; never throw from a guard */
    }
  }

  function getCurrentUrl() {
    try {
      return typeof webContents.getURL === 'function' ? webContents.getURL() : '';
    } catch (_error) {
      return '';
    }
  }

  function handleAttemptedNavigation(event, url) {
    if (isSameDocumentNavigation(url, getCurrentUrl())) {
      return;
    }
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const external = isHttpUrl(url);
    if (external) {
      openExternal(String(url).trim());
    }
    // Redaction (AGENTS.md §7): log the scheme + whether we handed it off, never
    // the full URL — chat links can carry tokens or PII in the query string.
    log('WARN', 'window.navigation_blocked', {
      external,
      scheme: urlScheme(url),
    });
  }

  function handleFrameNavigation(event, url) {
    if (isAppFrameDocument(url, getCurrentUrl())) {
      return;
    }
    event.preventDefault();
    log('WARN', 'window.frame_navigation_blocked', { scheme: urlScheme(url) });
  }

  webContents.on('will-navigate', handleAttemptedNavigation);
  webContents.on('will-frame-navigate', (event) => {
    // The main frame gets its own will-navigate right after this one.
    if (event.isMainFrame !== true) handleFrameNavigation(event, event.url);
  });
  webContents.on('will-redirect', (event, legacyUrl, _isInPlace, legacyIsMainFrame) => {
    const url = event.url ?? legacyUrl;
    if ((event.isMainFrame ?? legacyIsMainFrame) === false) handleFrameNavigation(event, url);
    else handleAttemptedNavigation(event, url);
  });

  if (typeof webContents.setWindowOpenHandler === 'function') {
    webContents.setWindowOpenHandler((details = {}) => {
      const url = String(details.url || '').trim();
      const external = isHttpUrl(url);
      if (external) {
        openExternal(url);
      }
      log('WARN', 'window.window_open_denied', {
        external,
        scheme: urlScheme(url),
      });
      return { action: 'deny' };
    });
  }

  return true;
}

module.exports = {
  attachMainWindowNavigationGuards,
  isHttpUrl,
  isSameDocumentNavigation,
};
