/**
 * renderer/features/renderer-html-artifact-frame-utils.js — sandboxed HTML
 * preview frame factory. Stages documents via single-use jenny-artifact://
 * (never srcdoc) with sandbox="allow-scripts", strict CSP, and inlined init.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererHtmlArtifactFrameUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // No fallback copy: without these no page may be built.
  const { HTML_ARTIFACT_FRAME_CSP, HTML_ARTIFACT_NO_WEBRTC_SCRIPT } =
    globalThis.jennyHtmlArtifactCsp || require('../../shared/html-artifact-csp');
  const HTML_ARTIFACT_FRAME_FILL_CLASS = 'html-artifact-frame-fill';

  const HOST_DISPOSE_KEY = '__jennyHtmlArtifactFrameDispose';
  const DEFAULT_HEIGHT_PX = 160;
  const DEFAULT_MIN_HEIGHT_PX = 120;
  // Upper clamp on frame-reported heights: the child is untrusted, so a
  // hostile artifact must not be able to grow the iframe without bound.
  const MAX_HEIGHT_PX = 10000;
  // Same untrusted-child bound for scroll offsets (reported and restored).
  const SCHEMES = new Set(['light', 'dark']);
  const MAX_SCROLL_Y = 10_000_000;
  const DEFAULT_TIMEOUT_MS = 8000;
  const disconnectRegistries = new WeakMap();
  let requestSequence = 0;

  function toFiniteNumber(value, fallback = 0) {
    const parsed = Number.parseFloat(String(value ?? '').trim());
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function clampHeight(value, fallback) {
    const floored = Math.max(Math.ceil(toFiniteNumber(value, fallback)), Math.ceil(toFiniteNumber(fallback, DEFAULT_HEIGHT_PX)));
    return Math.min(floored, MAX_HEIGHT_PX);
  }

  // What a pointed-at element says of itself: one line, bounded, no control or bidi characters (the child is untrusted).
  function pickText(value) {
    return typeof value === 'string'
      ? value.slice(0, 400).replace(/[\p{Cc}\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
      : '';
  }

  function pickToken(value) {
    return typeof value === 'string' ? value.trim().replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 48) : '';
  }

  function sanitizeToken(value, fallback) {
    const normalized = String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    return normalized || String(fallback || 'preview');
  }

  function resolveFrameInit() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererHtmlArtifactFrameInit) {
      return globalThis.rendererHtmlArtifactFrameInit;
    }
    if (typeof require === 'function') {
      try { return require('../frames/html-artifact-frame-init'); } catch (_error) { /* unavailable */ }
    }
    return null;
  }

  // The script that links picks to a page's source; only the workspace preview brings rules, and the file with it.
  function sourcePickScript(cssRules) {
    let sourcePick = globalThis.rendererHtmlArtifactFrameSourcePick || null;
    if (!sourcePick && typeof require === 'function') {
      try { sourcePick = require('../frames/html-artifact-frame-source-pick'); } catch (_error) { /* unavailable */ }
    }
    return sourcePick
      ? `(${sourcePick.initSourcePick.toString()})(${JSON.stringify(sourcePick.sanitizePickCssRules(cssRules)).replace(/</g, '\\u003c')})`
      : '';
  }

  function buildHtmlArtifactDocument(htmlBody, requestId, documentOptions) {
    const frameInit = resolveFrameInit();
    const initFn = frameInit && typeof frameInit.initHtmlArtifactFrame === 'function'
      ? frameInit.initHtmlArtifactFrame
      : null;
    if (!initFn) {
      return '';
    }
    const safeRequestId = String(requestId || '').replace(/[^a-zA-Z0-9_-]+/g, '-');
    const restoreRaw = documentOptions && documentOptions.restoreScrollY;
    const restoreY = typeof restoreRaw === 'number' && Number.isFinite(restoreRaw) && restoreRaw > 0
      ? Math.min(Math.floor(restoreRaw), MAX_SCROLL_Y)
      : 0;
    // The page's own scheme, when it must sit on the chat's background: a frame whose scheme is not its host element's is
    // painted on an opaque white sheet.
    const scheme = SCHEMES.has(documentOptions && documentOptions.colorScheme) ? documentOptions.colorScheme : '';
    const pickEnabled = Boolean(documentOptions && documentOptions.pick === true);
    const sourcePick = pickEnabled && Array.isArray(documentOptions.pickCssRules) ? sourcePickScript(documentOptions.pickCssRules) : '';
    const initOptions = {
      ...(restoreY ? { restoreScrollY: restoreY } : {}),
      ...(pickEnabled ? { pick: true } : {}),
    };
    const initArgs = Object.keys(initOptions).length
      ? `${JSON.stringify(safeRequestId)}, ${JSON.stringify(initOptions).replace(/</g, '\\u003c')}`
      : JSON.stringify(safeRequestId);
    return '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="UTF-8">\n'
      + `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_FRAME_CSP}">\n`
      + `${HTML_ARTIFACT_NO_WEBRTC_SCRIPT}\n`
      + `<style>${scheme ? `:root { color-scheme: ${scheme}; } ` : ''}html, body { margin: 0; padding: 0; background: transparent; }</style>\n`
      + `<script>(${initFn.toString()})(${initArgs}${sourcePick ? `, ${sourcePick}` : ''});</script>\n`
      + '</head>\n<body>\n'
      + String(htmlBody || '')
      + '\n</body>\n</html>';
  }

  /* Default staging transport: the preload bridge's artifactFrame.stage
   * (services/artifact-frame-protocol.js). Injectable via
   * options.stageDocument so tests (and any future host) never need IPC. */
  function resolveBridgeStageDocument(windowRef) {
    const bridge = windowRef && windowRef.jennyShell && windowRef.jennyShell.artifactFrame;
    if (!bridge || typeof bridge.stage !== 'function') {
      return null;
    }
    return function stageViaBridge(html) {
      return bridge.stage(html);
    };
  }

  function getDisconnectRegistry(windowRef, ownerDocument) {
    if (!windowRef || !ownerDocument || typeof windowRef.MutationObserver !== 'function' || !ownerDocument.body) {
      return null;
    }
    let registry = disconnectRegistries.get(ownerDocument);
    if (registry) {
      return registry;
    }
    const entries = new Set();
    const observer = new windowRef.MutationObserver(function handleDisconnectMutations() {
      for (const entry of Array.from(entries)) {
        if (!entry.isConnected()) {
          entries.delete(entry);
          entry.onDisconnect();
        }
      }
      if (!entries.size) {
        observer.disconnect();
        disconnectRegistries.delete(ownerDocument);
      }
    });
    observer.observe(ownerDocument.body, { childList: true, subtree: true });
    registry = { entries, observer };
    disconnectRegistries.set(ownerDocument, registry);
    return registry;
  }

  function registerDocumentDisconnect(windowRef, ownerDocument, isConnected, onDisconnect) {
    const registry = getDisconnectRegistry(windowRef, ownerDocument);
    if (!registry || typeof onDisconnect !== 'function') {
      return function noopUnregister() {};
    }
    const entry = { isConnected, onDisconnect };
    registry.entries.add(entry);
    return function unregister() {
      registry.entries.delete(entry);
      if (!registry.entries.size) {
        registry.observer.disconnect();
        disconnectRegistries.delete(ownerDocument);
      }
    };
  }

  function createHtmlArtifactFrame(host, htmlBody, options = {}) {
    const onSuccess = typeof options.onSuccess === 'function' ? options.onSuccess : null;
    const onFailure = typeof options.onFailure === 'function' ? options.onFailure : null;
    const onLinkBlocked = typeof options.onLinkBlocked === 'function' ? options.onLinkBlocked : null;
    const onScroll = typeof options.onScroll === 'function' ? options.onScroll : null;
    const onNavigatedAway = typeof options.onNavigatedAway === 'function' ? options.onNavigatedAway : null;
    // Pointing mode (Team's Live tab): onPick({ element, inside, text }) for a click, onPick(null) for Escape.
    const onPick = typeof options.onPick === 'function' ? options.onPick : null;

    function failedHandle(error) {
      if (onFailure) {
        onFailure({ ok: false, error });
      }
      return { dispose: function noopDispose() {}, requestId: '' };
    }

    if (!host || typeof host.appendChild !== 'function' || typeof host.innerHTML !== 'string') {
      return failedHandle(jt('artifacts.htmlFrame.hostUnavailable', 'HTML preview host is unavailable.'));
    }
    const previousDispose = host[HOST_DISPOSE_KEY];
    if (typeof previousDispose === 'function') {
      previousDispose();
    }
    const ownerDocument = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const windowRef = ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
    if (!ownerDocument || !windowRef) {
      return failedHandle(jt('artifacts.htmlFrame.documentUnavailable', 'HTML preview document is unavailable.'));
    }
    const body = String(htmlBody || '');
    if (!body.trim()) {
      return failedHandle(jt('artifacts.htmlFrame.sourceEmpty', 'HTML artifact source is empty.'));
    }

    const requestId = `html-artifact-frame-${++requestSequence}-${sanitizeToken(options.requestKey || '', 'preview')}`;
    const documentHtml = buildHtmlArtifactDocument(body, requestId, { restoreScrollY: options.restoreScrollY, pick: Boolean(onPick), pickCssRules: options.pickCssRules, colorScheme: options.colorScheme });
    if (!documentHtml) {
      return failedHandle(jt('artifacts.htmlFrame.initUnavailable', 'HTML preview frame init is unavailable.'));
    }
    const stageDocument = typeof options.stageDocument === 'function'
      ? options.stageDocument
      : resolveBridgeStageDocument(windowRef);
    if (!stageDocument) {
      return failedHandle(jt('artifacts.htmlFrame.stagingBridgeUnavailable', 'HTML preview staging bridge is unavailable in this build.'));
    }

    const initialHeight = clampHeight(options.initialHeight, DEFAULT_HEIGHT_PX);
    const minHeight = clampHeight(options.minHeight, DEFAULT_MIN_HEIGHT_PX);
    const timeoutMs = Math.max(Math.floor(toFiniteNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS)), 1);
    const sizing = options.sizing === 'fill' ? 'fill' : 'content';
    const iframeSandbox = 'allow-scripts';
    let disposed = false;
    let renderSettled = false;
    let timeoutId = 0;
    let unregisterDisconnect = null;
    let srcAssigned = false;
    let loadsSinceSrc = 0;

    host.replaceChildren();

    const iframe = ownerDocument.createElement('iframe');
    // sandbox (not the URL scheme) pins the opaque origin; src is assigned
    // asynchronously below once the document is staged. The boot timeout is
    // already armed, so a staging stall still lands in the bounded failure.
    iframe.setAttribute('sandbox', iframeSandbox);
    iframe.setAttribute('aria-label', jt('artifacts.htmlPreview.frameLabel', 'HTML artifact live preview'));
    iframe.setAttribute('scrolling', sizing === 'fill' ? 'auto' : 'no');
    iframe.style.width = '100%';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    iframe.style.background = 'transparent';
    if (SCHEMES.has(options.colorScheme)) iframe.style.colorScheme = options.colorScheme; // the page's own, so its sheet stays clear
    if (sizing === 'fill') {
      iframe.style.height = '100%';
      iframe.style.minHeight = '0';
      iframe.style.flex = '1 1 auto';
      host.classList?.add(HTML_ARTIFACT_FRAME_FILL_CLASS);
    } else {
      iframe.style.minHeight = `${minHeight}px`;
      iframe.style.height = `${initialHeight}px`;
    }
    host.appendChild(iframe);

    function clearPendingTimeout() {
      if (timeoutId) {
        windowRef.clearTimeout(timeoutId);
        timeoutId = 0;
      }
    }

    function setHeight(value) {
      if (sizing === 'fill') {
        return;
      }
      iframe.style.height = `${clampHeight(value, initialHeight)}px`;
    }

    function teardown(removeFrame) {
      if (disposed) {
        return;
      }
      disposed = true;
      clearPendingTimeout();
      windowRef.removeEventListener('message', handleMessage);
      iframe.removeEventListener('load', handleLoad);
      unregisterDisconnect?.();
      unregisterDisconnect = null;
      if (host[HOST_DISPOSE_KEY] === dispose) {
        delete host[HOST_DISPOSE_KEY];
      }
      if (sizing === 'fill') {
        // Always strip the marker, even on the disconnect path (teardown(false)),
        // so a re-attached host can never leak fill layout into a content frame.
        host.classList?.remove(HTML_ARTIFACT_FRAME_FILL_CLASS);
      }
      if (removeFrame && iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    }

    function fail(payload) {
      if (renderSettled || disposed) {
        return;
      }
      renderSettled = true;
      teardown(true);
      if (onFailure) {
        onFailure(payload || { ok: false, error: jt('artifacts.htmlFrame.previewFailed', 'HTML artifact preview failed.') });
      }
    }

    function markRendered(payload) {
      if (disposed) {
        return;
      }
      if (payload && payload.height != null) {
        setHeight(payload.height);
      }
      if (!renderSettled) {
        renderSettled = true;
        clearPendingTimeout();
        if (onSuccess) {
          onSuccess(payload || { ok: true });
        }
      }
    }

    function handleMessage(event) {
      if (disposed || event.source !== iframe.contentWindow) {
        return;
      }
      const payload = event && event.data && typeof event.data === 'object' ? event.data : null;
      if (!payload || payload.requestId !== requestId) {
        return;
      }
      if (payload.type === 'height') {
        setHeight(payload.height);
        return;
      }
      if (payload.type === 'link-blocked') {
        onLinkBlocked?.();
        return;
      }
      if (payload.type === 'pick' || payload.type === 'pick-cancel') {
        if (payload.type === 'pick') {
          const cssRuleIds = Array.isArray(payload.cssRuleIds)
            ? payload.cssRuleIds.slice(0, 20).map(pickToken).filter(Boolean)
            : [];
          const srcId = pickToken(payload.srcId);
          const containerSrcId = pickToken(payload.containerSrcId);
          onPick?.({
            element: pickText(payload.element),
            inside: pickText(payload.inside),
            text: pickText(payload.text),
            ...(srcId ? { srcId } : {}),
            ...(containerSrcId ? { containerSrcId } : {}),
            ...(cssRuleIds.length ? { cssRuleIds } : {}),
          });
        } else {
          onPick?.(null);
        }
        return;
      }
      if (payload.type === 'scroll') {
        const y = Number(payload.y);
        if (onScroll && Number.isFinite(y)) {
          onScroll(Math.min(Math.max(Math.floor(y), 0), MAX_SCROLL_Y));
        }
        return;
      }
      if (payload.type === 'rendered' && payload.ok === true) {
        markRendered(payload);
        return;
      }
      if (payload.type === 'error' || payload.type === 'rendered') {
        fail(payload);
      }
    }

    // The first load after src assignment is the staged document; any later
    // one means the frame navigated away (the initial about:blank load fires
    // before src is set and is ignored).
    function handleLoad() {
      if (disposed || !srcAssigned || ++loadsSinceSrc < 2) {
        return;
      }
      iframe.removeEventListener('load', handleLoad);
      renderSettled = true;
      clearPendingTimeout();
      onNavigatedAway();
    }

    function dispose() {
      teardown(true);
    }

    unregisterDisconnect = registerDocumentDisconnect(windowRef, ownerDocument, () => host.isConnected && iframe.isConnected, function handleDisconnect() {
      teardown(false);
    });

    timeoutId = windowRef.setTimeout(function handleTimeout() {
      fail({
        type: 'error',
        requestId,
        ok: false,
        error: jt('artifacts.htmlFrame.previewTimedOut', 'HTML artifact preview timed out.'),
      });
    }, timeoutMs);

    windowRef.addEventListener('message', handleMessage);
    if (onNavigatedAway) {
      iframe.addEventListener('load', handleLoad);
    }
    host[HOST_DISPOSE_KEY] = dispose;

    Promise.resolve()
      .then(function stage() { return stageDocument(documentHtml); })
      .then(function applyStagedUrl(result) {
        if (disposed || renderSettled) {
          return;
        }
        const url = result && result.ok === true ? String(result.url || '') : '';
        // Only the one-shot artifact scheme may ever be loaded: a compromised
        // or misbehaving stager must not be able to point the frame at
        // file:// (or anything else with a real origin).
        if (!url.startsWith('jenny-artifact://')) {
          fail({
            type: 'error',
            requestId,
            ok: false,
            error: String((result && result.error) || jt('artifacts.htmlFrame.stagingFailed', 'HTML preview document staging failed.')),
          });
          return;
        }
        srcAssigned = true;
        iframe.src = url;
      })
      .catch(function handleStageFailure(error) {
        fail({
          type: 'error',
          requestId,
          ok: false,
          error: String((error && error.message) || error || jt('artifacts.htmlFrame.stagingFailed', 'HTML preview document staging failed.')),
        });
      });

    return { dispose, requestId };
  }

  return {
    HTML_ARTIFACT_FRAME_CSP,
    HTML_ARTIFACT_FRAME_FILL_CLASS,
    buildHtmlArtifactDocument,
    createHtmlArtifactFrame,
    registerDocumentDisconnect,
  };
});
