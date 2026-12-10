/* renderer/chat/renderer-steady-line-motion.js -- the steady line's small motions (row 206, thinking row pace).
 * crossfadeText: one thinking sentence dissolves into the next (out 120 ms, in 200 ms), latest call wins,
 * and no motion at all under prefers-reduced-motion. patchParagraphs: the open thinking window grows its
 * paragraphs in place (a tail appended to the last <p>), so the reader's position and selection hold. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSteadyLineMotion = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const FADE_OUT_MS = 120;
  const FADE_IN_MS = 200;
  const MAX_TEXT_NODES = 64;

  // The fade in flight on each node: { target, anims: [animation], onWritten }.
  const fades = new WeakMap();

  const prefersReducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;

  /** Ends a fade in flight; the node keeps the text it has, at full opacity. */
  function cancelFade(node) {
    const fade = node && fades.get(node);
    if (!fade) return;
    fades.delete(node);
    fade.anims.forEach((anim) => { anim.onfinish = null; anim.cancel(); });
  }

  /** Writes `text` into `node` with a short dissolve; the newest call wins and the node never ends stale or faded. */
  // `reduceMotion` is a boolean or a function read only when a fade would start.
  function crossfadeText(node, text, { reduceMotion = false, onWritten } = {}) {
    if (!node) return;
    const fade = fades.get(node);
    if (fade && fade.target === text) { fade.onWritten = onWritten; return; }
    cancelFade(node);
    if (node.textContent === text) return;
    if ((typeof reduceMotion === 'function' ? reduceMotion() : reduceMotion) === true || typeof node.animate !== 'function') {
      node.textContent = text;
      if (typeof onWritten === 'function') onWritten();
      return;
    }
    const state = { target: text, from: node.textContent, anims: [], onWritten };
    fades.set(node, state);
    const out = node.animate(
      [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-3px)' }],
      { duration: FADE_OUT_MS, easing: 'ease-in', fill: 'forwards' },
    );
    state.anims = [out];
    out.onfinish = () => {
      // A full render rewrote the label mid-fade (a wait card, a step): its words win, the old sentence is not written over them.
      if (node.textContent !== state.from) { cancelFade(node); return; }
      node.textContent = text;
      const incoming = node.animate(
        [{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
        { duration: FADE_IN_MS, easing: 'ease-out' },
      );
      incoming.onfinish = () => { if (fades.get(node) === state) fades.delete(node); };
      state.anims = [incoming];
      out.onfinish = null;
      out.cancel();
      if (typeof state.onWritten === 'function') state.onWritten();
    };
  }

  /** Writes a label: a dissolve when `fade`, else plainly (and any dissolve in flight ends). */
  function writeLabel(node, text, { fade = false, onWritten } = {}) {
    if (fade) { crossfadeText(node, text, { reduceMotion: prefersReducedMotion, onWritten }); return; }
    cancelFade(node);
    if (node && node.textContent !== text) node.textContent = text;
  }

  /** How long the words on the line stay: reading pace for a thinking sentence after a thinking sentence, else `shortMs`. */
  function holdFor(clockModule, shown, next, shortMs) {
    const reading = next.kind === 'thinking' && shown && shown.kind === 'thinking' && shown.label && typeof clockModule.readingHoldMs === 'function';
    return reading ? clockModule.readingHoldMs(shown.label) : shortMs;
  }

  // Merging text nodes would drop a reader's selection inside the paragraph; it waits until there is none.
  function selectionInside(node) {
    const selection = node.ownerDocument?.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && node.contains(selection.anchorNode));
  }

  /** Makes `win`'s children the paragraphs, touching as little as it can: a paragraph that only grew gets its tail appended. */
  function patchParagraphs(win, paragraphs, className) {
    const list = Array.isArray(paragraphs) ? paragraphs : [];
    list.forEach((paragraph, index) => {
      const existing = win.children[index];
      if (!existing) {
        const created = win.ownerDocument.createElement('p');
        created.className = className;
        created.textContent = paragraph;
        win.appendChild(created);
        return;
      }
      const current = existing.textContent;
      if (current === paragraph) return;
      if (current && paragraph.startsWith(current)) {
        existing.appendChild(win.ownerDocument.createTextNode(paragraph.slice(current.length)));
        if (existing.childNodes.length > MAX_TEXT_NODES && !selectionInside(existing)) existing.normalize();
      } else {
        existing.textContent = paragraph;
      }
    });
    while (win.children.length > list.length) win.lastElementChild.remove();
  }

  /** Collects plain text from a rendered markdown unit, skipping interactive UI controls (Copy buttons, toolbars). */
  function plainUnitText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType === 1) {
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || node.classList?.contains('inv-codeblock-toolbar')) return '';
    }
    if (!node.childNodes || !node.childNodes.length) return node.textContent || '';
    let out = '';
    for (let i = 0; i < node.childNodes.length; i += 1) out += plainUnitText(node.childNodes[i]);
    return out;
  }

  return { crossfadeText, writeLabel, holdFor, patchParagraphs, plainUnitText };
});
