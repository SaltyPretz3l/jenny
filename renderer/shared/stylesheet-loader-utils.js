/**
 * renderer/shared/stylesheet-loader-utils.js - lazy, idempotent stylesheet <link>s at their cascade slots.
 *
 * The boot core loads from index.html; a surface's own sheets load here on its first open (row 236 W1.1).
 * Each lazy sheet is inserted after its slot's anchor, the boot <link> or <meta> carrying data-jenny-css-slot (in
 * <body>, after #startupOverlay), behind any sheet of the slot that comes earlier in stylesheet-manifest.js,
 * so the cascade order matches the manifest whatever order the surfaces open in. A request made while the
 * document is still parsing (theme-bootstrap.js runs in <head>) waits for its slot to be parsed.
 *
 * Every promise resolves: true once the sheet has loaded, false when it failed (logged once per sheet), so a
 * surface waiting for its sheets is never stuck. Concurrent and repeat requests share one <link> per document.
 * A document with no slot for the sheet (a test page) gets it appended to <head>, logged, and not waited for.
 *
 * In the renderer: globalThis.stylesheetLoaderUtils. In Node tests: require(), and pass `document` to aim it
 * at a test document (otherwise globalThis.document).
 */
/* global document */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./stylesheet-manifest'));
    return;
  }
  root.stylesheetLoaderUtils = factory(root.jennyStylesheetManifest);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (manifest) {
  'use strict';

  // Per document: href -> Promise<boolean> (one per sheet), and the hrefs whose load or failure was seen.
  const documents = new WeakMap();
  const waiting = []; // { doc, link, slot, settle } requested before their slot was parsed
  const logged = new Set();
  let observer = null;

  function log(event, href) {
    const key = event + ' ' + href;
    if (logged.has(key)) return;
    logged.add(key);
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[renderer.stylesheet-loader]', event, { href });
    }
  }

  function resolveDocument(options) {
    if (options && options.document) return options.document;
    return typeof document !== 'undefined' ? document : null;
  }

  function stateFor(doc) {
    let state = documents.get(doc);
    if (!state) {
      state = { loads: new Map(), settled: new Set() };
      documents.set(doc, state);
    }
    return state;
  }

  // After the slot's anchor (a sheet this loader added carries the slot too, so it is skipped), behind every
  // earlier-ranked sheet already in the same slot.
  function place(doc, link, slot) {
    const anchor = doc.querySelector('[data-jenny-css-slot="' + slot + '"]:not([data-jenny-css])');
    if (!anchor || !anchor.parentNode) return false;
    const rank = manifest.rankOf(link.getAttribute('data-jenny-css'));
    let before = anchor.nextSibling;
    while (before && before.nodeType === 1 && before.tagName === 'LINK' && before.getAttribute('data-jenny-css-slot') === slot) {
      const otherRank = manifest.rankOf(before.getAttribute('data-jenny-css'));
      if (rank >= 0 && (otherRank < 0 || otherRank > rank)) break;
      before = before.nextSibling;
    }
    anchor.parentNode.insertBefore(link, before);
    return true;
  }

  function placeWithoutSlot(entry) {
    log('stylesheet_slot_missing', entry.link.getAttribute('data-jenny-css'));
    (entry.doc.head || entry.doc.documentElement).appendChild(entry.link);
    entry.settle(true);
  }

  // In request order, so sheets that end up without a slot are appended in the order they were asked for.
  function flushWaiting(finished) {
    for (const entry of [...waiting]) {
      const placed = place(entry.doc, entry.link, entry.slot);
      if (placed || finished) waiting.splice(waiting.indexOf(entry), 1);
      if (!placed && finished) placeWithoutSlot(entry);
    }
    if (!waiting.length && observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function waitForSlot(entry) {
    waiting.push(entry);
    if (!observer && typeof MutationObserver === 'function') {
      observer = new MutationObserver(() => flushWaiting(false));
      observer.observe(entry.doc.documentElement, { childList: true, subtree: true });
    }
    entry.doc.addEventListener('DOMContentLoaded', () => flushWaiting(true), { once: true });
  }

  function existingLink(doc, href) {
    return [...doc.querySelectorAll('link[rel="stylesheet"]')].find((link) => manifest.normalizeHref(link.getAttribute('href')) === href) || null;
  }

  /**
   * Load one sheet at its manifest slot (or `options.slot` for a sheet the manifest does not list).
   * @param {string} href
   * @param {{ slot?: string, marker?: string, document?: Document }} [options] `marker`: an attribute set to the href.
   * @returns {Promise<boolean>}
   */
  function ensureStylesheet(href, options = {}) {
    const key = manifest.normalizeHref(href);
    const doc = resolveDocument(options);
    if (!key || !doc || typeof doc.createElement !== 'function') return Promise.resolve(false);
    const state = stateFor(doc);
    if (state.loads.has(key)) return state.loads.get(key);
    if (existingLink(doc, key)) {
      state.settled.add(key);
      state.loads.set(key, Promise.resolve(true));
      return state.loads.get(key);
    }
    const entry = manifest.entryFor(key);
    const slot = (entry && entry.slot) || String(options.slot || '');
    if (!slot) {
      log('stylesheet_slot_unknown', key);
      return Promise.resolve(false);
    }
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.setAttribute('href', key);
    link.setAttribute('data-jenny-css', key);
    link.setAttribute('data-jenny-css-slot', slot);
    if (options.marker) link.setAttribute(String(options.marker), key);
    let settle = null;
    const promise = new Promise((resolve) => {
      settle = (ok) => {
        state.settled.add(key);
        resolve(ok);
      };
    });
    link.addEventListener('load', () => settle(true), { once: true });
    link.addEventListener('error', () => {
      log('stylesheet_load_failed', key);
      settle(false);
    }, { once: true });
    state.loads.set(key, promise);
    if (!place(doc, link, slot)) {
      if (doc.readyState === 'loading') waitForSlot({ doc, link, slot, settle });
      else placeWithoutSlot({ doc, link, settle });
    }
    return promise;
  }

  function ensureStylesheets(hrefs, options = {}) {
    const list = Array.isArray(hrefs) ? hrefs : [];
    return Promise.all(list.map((href) => ensureStylesheet(href, options))).then((results) => results.every(Boolean));
  }

  function isStylesheetReady(href, options) {
    const key = manifest.normalizeHref(href);
    const doc = resolveDocument(options);
    if (!doc || typeof doc.querySelectorAll !== 'function') return false;
    const state = stateFor(doc);
    return state.settled.has(key) || (!state.loads.has(key) && Boolean(existingLink(doc, key)));
  }

  function ensureGroup(group, options) {
    return ensureStylesheets(manifest.groupSheets(group), options);
  }

  function isGroupReady(group, options) {
    return manifest.groupSheets(group).every((href) => isStylesheetReady(href, options));
  }

  // Midnight (no sheet) is always ready.
  function ensurePaletteStylesheet(paletteId, options) {
    const href = manifest.paletteHref(paletteId);
    return href ? ensureStylesheet(href, options) : Promise.resolve(true);
  }

  function isPaletteStylesheetReady(paletteId, options) {
    const href = manifest.paletteHref(paletteId);
    return !href || isStylesheetReady(href, options);
  }

  // The view's element stays visibility:hidden until its group has loaded or failed. null when nothing waits.
  function holdViewUntilStyled(viewId, options) {
    const view = manifest.viewGroup(viewId);
    if (!view || isGroupReady(view.group, options)) return null;
    const doc = resolveDocument(options);
    const element = doc && typeof doc.getElementById === 'function' ? doc.getElementById(view.element) : null;
    if (element) element.style.visibility = 'hidden';
    return ensureGroup(view.group, options).then((ok) => {
      if (element && element.style.visibility === 'hidden') element.style.visibility = '';
      return ok;
    });
  }

  // What the boot curtain waits for: the active palette and the restored view's sheets. null when nothing waits.
  function whenBootStyled(paletteId, viewId, options) {
    const waits = [];
    if (!isPaletteStylesheetReady(paletteId, options)) waits.push(ensurePaletteStylesheet(paletteId, options));
    const view = manifest.viewGroup(viewId);
    if (view && !isGroupReady(view.group, options)) waits.push(ensureGroup(view.group, options));
    return waits.length ? Promise.all(waits).then((results) => results.every(Boolean)) : null;
  }

  function _resetForTests() {
    waiting.length = 0;
    logged.clear();
    if (observer) observer.disconnect();
    observer = null;
  }

  return {
    ensureGroup,
    ensurePaletteStylesheet,
    ensureStylesheet,
    ensureStylesheets,
    holdViewUntilStyled,
    isGroupReady,
    isPaletteStylesheetReady,
    isStylesheetReady,
    whenBootStyled,
    _resetForTests,
  };
});
