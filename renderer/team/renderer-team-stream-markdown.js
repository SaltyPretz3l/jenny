/* Team tab: shared incremental streaming Markdown helper for Project Chats and Team Channel @Jenny replies (C4).
 * Wraps `markdownUtils.renderStreamingMarkdownUnits` (unit-level incremental parsing: O(tail) instead of O(N^2)),
 * `rendererStreamTokenFadeUtils.createStreamTokenFadeTracker` (soft tail-token fade, skipped under reduced motion),
 * and a ~32 ms (~30 fps) RAF coalescer. Falls back cleanly to plain `renderMarkdown` or escaped text when incremental
 * Markdown utilities are unavailable. All host text stays under Team's untrusted Markdown policy (rawHtml: 'escape',
 * images: 'omit', inlinePaths: false). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamStreamMarkdown = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CADENCE_MS = 32;
  const FADE_MS = 180;
  const TEAM_MARKDOWN_OPTIONS = Object.freeze({ mermaid: 'rich', rawHtml: 'escape', images: 'omit', inlinePaths: false, breaks: true });

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const defaultFrames = {
    request: (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16)),
    cancel: (id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id)),
  };
  const defaultTimers = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };

  function resolveMarkdown(override) {
    if (override !== undefined) return override;
    const win = typeof globalThis !== 'undefined' ? globalThis.window : null;
    return (win && win.markdownUtils) || (typeof globalThis !== 'undefined' && globalThis.markdownUtils) || null;
  }

  function resolveTokenFadeUtils() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererStreamTokenFadeUtils) {
      return globalThis.rendererStreamTokenFadeUtils;
    }
    try { return typeof require === 'function' ? require('../chat/renderer-stream-token-fade-utils') : null; } catch (_err) { return null; }
  }

  function resolveMessageRow() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererTeamMessageRow) {
      return globalThis.rendererTeamMessageRow;
    }
    try { return typeof require === 'function' ? require('./renderer-team-message-row') : null; } catch (_err) { return null; }
  }

  function isReducedMotion(container, option) {
    if (typeof option === 'function') return Boolean(option());
    if (typeof option === 'boolean') return option;
    const win = (container && container.ownerDocument && container.ownerDocument.defaultView)
      || (typeof globalThis !== 'undefined' ? globalThis.window : null);
    return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  const UNTRUSTED_LOCK = Object.freeze({ rawHtml: 'escape', images: 'omit', inlinePaths: false });
  function fallbackHtml(source, doc, md, markdownOptions, fallbackRender) {
    if (typeof fallbackRender === 'function') return String(fallbackRender(source, doc) || '');
    if (md && typeof md.renderMarkdown === 'function') {
      return String(md.renderMarkdown(source, { ...TEAM_MARKDOWN_OPTIONS, ...(markdownOptions || {}), ...UNTRUSTED_LOCK, cachePolicy: 'bypass' }) || '');
    }
    return source ? '<p>' + escapeHtml(source) + '</p>' : '';
  }

  /** Stateless initial Markdown HTML wrapped in `.chat-stream-unit` nodes for first-frame renders (e.g. channel @Jenny). */
  function renderHtml(text, options = {}) {
    const source = String(text || '');
    if (!source) return '';
    const md = resolveMarkdown(options.markdownUtils);
    const mdOpts = { ...TEAM_MARKDOWN_OPTIONS, ...(options.markdownOptions || {}), ...UNTRUSTED_LOCK };
    if (md && typeof md.renderStreamingMarkdownUnits === 'function') {
      const model = md.renderStreamingMarkdownUnits(source, mdOpts);
      if (model && Array.isArray(model.units) && model.units.length) {
        return model.units
          .map((unit, index) => '<div class="chat-stream-unit" data-stream-unit-index="' + index + '">' + String(unit.html || '') + '</div>')
          .join('');
      }
      if (model && typeof model.html === 'string') return model.html;
    }
    return fallbackHtml(source, options.doc || null, md, mdOpts, options.fallbackRender);
  }

  function createStreamMarkdown(options = {}) {
    const cadenceMs = Number.isFinite(Number(options.cadenceMs)) ? Math.max(0, Number(options.cadenceMs)) : CADENCE_MS;
    const fadeMs = Number.isFinite(Number(options.fadeMs)) ? Math.max(0, Number(options.fadeMs)) : FADE_MS;
    const clock = typeof options.clock === 'function' ? options.clock : Date.now;
    const frames = options.frames || defaultFrames;
    const timers = options.timers || defaultTimers;
    const reducedMotion = options.reducedMotion !== undefined ? options.reducedMotion : null;
    const markdownOptions = options.markdownOptions ? { ...TEAM_MARKDOWN_OPTIONS, ...options.markdownOptions, ...UNTRUSTED_LOCK } : TEAM_MARKDOWN_OPTIONS;
    const fallbackRender = typeof options.fallbackRender === 'function' ? options.fallbackRender : null;
    const onPatch = typeof options.onPatch === 'function' ? options.onPatch : null;

    let streamId = '';
    let previousUnits = [];
    let streamState = null;
    let lastText = '';
    let lastPaintAt = -Infinity;
    let fadeTracker = null;
    let frame = null;
    let timer = null;
    let queued = null;
    let disposed = false;

    function cancelScheduled() {
      if (timer !== null) { timers.clear(timer); timer = null; }
      if (frame !== null) { frames.cancel(frame); frame = null; }
    }

    function ensureFadeTracker(sid) {
      const fadeApi = resolveTokenFadeUtils();
      if (!fadeApi || typeof fadeApi.createStreamTokenFadeTracker !== 'function') return null;
      if (!fadeTracker) fadeTracker = fadeApi.createStreamTokenFadeTracker({ fadeMs, nowFn: clock });
      fadeTracker.reset(sid || 'stream');
      return fadeTracker;
    }

    function patchNow(container, text, nextStreamId = '') {
      if (disposed || !container) return { changed: false, mode: 'none', unitCount: 0 };
      const source = String(text || '');
      const sid = String(nextStreamId || '');
      if (sid !== streamId) {
        streamId = sid;
        previousUnits = [];
        streamState = null;
        lastText = '';
        if (fadeTracker) fadeTracker.reset(sid);
      }

      const existing = Array.from(container.children || []).filter((el) => el.hasAttribute && el.hasAttribute('data-stream-unit-index'));
      if (source === lastText && existing.length > 0 && existing.length === previousUnits.length) {
        lastPaintAt = clock();
        return { changed: false, mode: 'noop', unitCount: existing.length };
      }

      if (!source) {
        container.textContent = '';
        previousUnits = [];
        streamState = null;
        lastText = '';
        if (fadeTracker) fadeTracker.reset('');
        lastPaintAt = clock();
        return { changed: true, mode: 'empty', unitCount: 0 };
      }

      const md = resolveMarkdown(options.markdownUtils);
      if (md && typeof md.renderStreamingMarkdownUnits === 'function') {
        const model = md.renderStreamingMarkdownUnits(source, {
          ...markdownOptions,
          previousUnits,
          previousStreamState: streamState,
        });
        const units = Array.isArray(model && model.units) ? model.units : [];
        const changedStart = typeof (model && model.changedStartIndex) === 'number' ? model.changedStartIndex : 0;
        previousUnits = units;
        streamState = (model && model.streamState) || null;
        lastText = source;
        lastPaintAt = clock();

        if (!units.length) {
          container.innerHTML = String((model && model.html) || '');
          return { changed: true, mode: (model && model.renderMode) || 'full', unitCount: 0 };
        }

        const doc = container.ownerDocument;
        const canReuse = existing.length > 0 && changedStart <= existing.length;
        if (canReuse && changedStart === -1 && existing.length === units.length) {
          return { changed: false, mode: (model && model.renderMode) || 'incremental', unitCount: units.length };
        }

        const startIndex = canReuse ? Math.max(0, changedStart) : 0;
        if (!canReuse) container.textContent = '';
        const useFade = !isReducedMotion(container, reducedMotion);
        const tracker = useFade ? ensureFadeTracker(sid) : null;

        for (let i = startIndex; i < units.length; i += 1) {
          const html = String(units[i].html || '');
          const isTail = i === units.length - 1;
          if (canReuse && i < existing.length) {
            if (isTail && tracker) tracker.applyTailUnit(existing[i], html, i);
            else existing[i].innerHTML = html;
          } else {
            const el = doc.createElement('div');
            el.className = 'chat-stream-unit';
            el.setAttribute('data-stream-unit-index', String(i));
            if (isTail && tracker) tracker.applyTailUnit(el, html, i);
            else el.innerHTML = html;
            container.appendChild(el);
          }
        }
        if (canReuse) {
          for (let i = existing.length - 1; i >= units.length; i -= 1) existing[i].remove();
        }
        const mr = resolveMessageRow();
        if (mr && typeof mr.hydrateRichBlocks === 'function') mr.hydrateRichBlocks(container, { isStreaming: true });
        return { changed: true, mode: (model && model.renderMode) || 'incremental', unitCount: units.length };
      }

      container.innerHTML = fallbackHtml(source, container.ownerDocument, md, markdownOptions, fallbackRender);
      previousUnits = [];
      streamState = null;
      lastText = source;
      lastPaintAt = clock();
      return { changed: true, mode: 'fallback', unitCount: 0 };
    }

    function commitQueued() {
      if (disposed || !queued) return;
      const next = queued;
      queued = null;
      const container = typeof next.getTarget === 'function' ? next.getTarget() : next.getTarget;
      if (!container || container.isConnected === false) return;
      const result = patchNow(container, next.text, next.streamId);
      if (onPatch) onPatch({ container, text: next.text, streamId: next.streamId, ...result });
    }

    function requestPaint() {
      if (frame !== null || disposed) return;
      frame = frames.request(() => { frame = null; commitQueued(); });
    }

    function schedule(getTarget, text, nextStreamId = '') {
      if (disposed) return;
      queued = { getTarget, text: String(text || ''), streamId: String(nextStreamId || '') };
      if (frame !== null || timer !== null) return;
      const elapsed = clock() - lastPaintAt;
      const wait = cadenceMs > 0 ? cadenceMs - elapsed : 0;
      if (wait > 0) {
        timer = timers.set(() => { timer = null; if (!disposed && queued) requestPaint(); }, wait);
      } else {
        requestPaint();
      }
    }

    function flush() {
      cancelScheduled();
      commitQueued();
    }

    function reset() {
      cancelScheduled();
      queued = null;
      streamId = '';
      previousUnits = [];
      streamState = null;
      lastText = '';
      lastPaintAt = -Infinity;
      if (fadeTracker) fadeTracker.reset('');
    }

    function dispose() {
      disposed = true;
      reset();
      fadeTracker = null;
    }

    return {
      patchNow,
      schedule,
      flush,
      reset,
      dispose,
      pending: () => frame !== null || timer !== null,
      state: () => ({ streamId, unitCount: previousUnits.length, lastText }),
    };
  }

  return { CADENCE_MS, FADE_MS, TEAM_MARKDOWN_OPTIONS, renderHtml, createStreamMarkdown };
});
