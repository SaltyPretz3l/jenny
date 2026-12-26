/* Team tab: the Live tab, how each kind is drawn (row 271).
 * Owns the layers in the stage: a web page in the sealed frame, a picture, a 3D model in live-3d.bundle.js's view. A new
 * version is built hidden over the old one and takes its place only when it is ready, so the view is never blank; a failed
 * one leaves the old one. A page runs nowhere but in `createHtmlArtifactFrame`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../features/renderer-html-artifact-frame-utils'), require('../shared/script-loader-utils'));
    return;
  }
  root.rendererTeamProjectLiveStage = factory(root.rendererHtmlArtifactFrameUtils, root.scriptLoaderUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (frames, loader) {
  'use strict';

  const BUNDLE = 'live-3d.bundle.js';
  // Past the fade (the motion token is a few hundred ms, and zero under reduced motion): the old layer goes even if no
  // `animationend` came.
  const FADE_FALLBACK_MS = 1000;
  const STALE = Object.freeze({ ok: false, stale: true });

  const library = () => globalThis.jennyLive3d;
  async function loadLibrary() {
    if (library()) return true;
    return Boolean(await loader.ensureScript({ src: BUNDLE, isReady: () => Boolean(library()) }));
  }

  /** `host`: the element the layers go in. `onViewError(reason)`: the 3D view gave up. `onNavigatedAway()`: the page left the frame. */
  function createStage({ host, doc, frameUtils = frames, onViewError, onNavigatedAway }) {
    const win = doc.defaultView;
    let current = null; // { kind, path, node, handle, view, dead }
    let pending = null; // the same, plus `settle`
    let scroll = { path: '', y: 0 };
    let onPick = null; // set while the person points (renderer-team-project-live-point.js)
    const leaving = new Set();

    function destroy(entry) {
      if (!entry || entry.dead) return;
      entry.dead = true;
      if (entry.timer) win.clearTimeout(entry.timer);
      leaving.delete(entry);
      if (entry.handle) entry.handle.dispose();
      if (entry.view) entry.view.dispose();
      entry.node.remove();
    }

    function cancel() {
      const entry = pending;
      pending = null;
      if (!entry) return;
      destroy(entry);
      entry.settle(STALE);
    }

    // The old layer stays under the new one while that fades in.
    function retire(old, over) {
      leaving.add(old);
      old.timer = win.setTimeout(() => destroy(old), FADE_FALLBACK_MS);
      over.addEventListener('animationend', () => destroy(old), { once: true });
    }

    function swap(entry) {
      if (entry !== pending) return;
      const old = current;
      pending = null;
      current = entry;
      entry.node.classList.remove('team-live__layer--pending');
      entry.node.classList.add('team-live__layer--in');
      if (old) retire(old, entry.node);
      entry.settle({ ok: true });
      if (wantsRedraw()) void draw(entry.content); // pointing began or ended while it was built
    }

    function fail(entry, reason) {
      if (entry !== pending) return;
      pending = null;
      destroy(entry);
      entry.settle({ ok: false, reason });
    }

    // A hidden layer over the current one; `start(entry)` builds into it and ends with `swap` or `fail`.
    function stage(content, tag, start) {
      const node = doc.createElement(tag);
      node.className = 'team-live__layer team-live__layer--pending team-live__' + content.kind;
      host.appendChild(node);
      const entry = { kind: content.kind, path: content.path, node, handle: null, view: null, content: null, picks: false, dead: false, timer: 0, settle: () => {} };
      pending = entry;
      return new Promise((resolve) => {
        entry.settle = resolve;
        start(entry);
      });
    }

    function page(content) {
      const { path, html } = content;
      return stage(content, 'div', (entry) => {
        // Pointing is part of the page's own document, so it is built again for it.
        Object.assign(entry, { content, picks: Boolean(onPick) });
        const handle = frameUtils.createHtmlArtifactFrame(entry.node, html, {
          requestKey: path,
          sizing: 'fill',
          restoreScrollY: scroll.path === path ? scroll.y : undefined,
          onScroll: (y) => { if (entry === current) scroll = { path, y }; },
          onSuccess: () => swap(entry),
          onFailure: () => fail(entry, 'unreadable'),
          onLinkBlocked: () => {},
          onPick: entry.picks ? (pick) => { if (entry === current && onPick) onPick(pick); } : undefined,
          onNavigatedAway: () => { if (!entry.dead) onNavigatedAway(); },
        });
        if (entry.dead) handle.dispose(); else entry.handle = handle;
      });
    }

    function image(content) {
      return stage(content, 'img', (entry) => {
        const img = entry.node;
        img.alt = content.name;
        // The load events only where there is no decode(): a promise nobody waits on would reject unheard (JB-544).
        const events = typeof img.decode === 'function' ? null : new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
        img.src = content.dataUrl;
        (events || img.decode()).then(() => swap(entry), () => fail(entry, 'unreadable'));
      });
    }

    async function loadInto(view, content) {
      let answer;
      try { answer = await view.load({ format: content.format, bytes: content.bytes, name: content.name, resolve: content.resolve }); } catch (_error) { answer = null; }
      if (answer && answer.ok === true) return { ok: true };
      const reason = (answer && answer.reason) || 'unreadable';
      return reason === 'superseded' ? STALE : { ok: false, reason };
    }

    async function firstModel(entry, content) {
      if (!(await loadLibrary())) { fail(entry, 'no_bundle'); return; }
      if (entry.dead) return;
      try {
        entry.view = library().createModelView(entry.node, { background: null, onError: (reason) => { if (!entry.dead) onViewError(reason); } });
      } catch (_error) { fail(entry, 'no_gpu'); return; }
      const result = await loadInto(entry.view, content);
      if (result.ok) swap(entry); else fail(entry, result.reason);
    }

    // The same path keeps its view, so the camera stays where the person left it; the view swaps the model itself.
    function model(content) {
      if (current && current.kind === 'model' && current.path === content.path) return loadInto(current.view, content);
      return stage(content, 'div', (entry) => { void firstModel(entry, content); });
    }

    const DRAW = { page, image, model };
    function draw(content) {
      cancel();
      return DRAW[content.kind](content);
    }
    // The page on show was built for the other mode.
    function wantsRedraw() { return Boolean(current && current.kind === 'page' && current.picks !== Boolean(onPick)); }

    function clear() {
      cancel();
      for (const entry of Array.from(leaving)) destroy(entry);
      destroy(current);
      current = null;
    }

    return {
      /** -> { ok: true }, or { ok: false, reason } with the old drawing kept, or { ok: false, stale: true } when a newer draw took over. */
      draw,
      cancel,
      clear,
      /** `fn(pick)` while the person points, else null. A page is built again for it, over the one shown; a version being
       * built is let finish first (`swap`). */
      setPick(fn) {
        onPick = fn;
        if (!pending && wantsRedraw()) void draw(current.content);
      },
      wantsRedraw,
      pickModel: (x, y) => (current && current.view ? current.view.pick(x, y) : null),
      path: () => (current ? current.path : ''),
      kind: () => (current ? current.kind : ''),
      resetView() { if (current && current.view) current.view.resetView(); },
      dispose() { clear(); scroll = { path: '', y: 0 }; },
    };
  }

  return { createStage };
});
