'use strict';

// Mark up on the phone page (row 279): brings the shared editor and its sheet on first use, and puts the editor on the
// page's own layer stack, so the phone's Back and Escape are its Cancel. The caller keeps the waiting file and swaps it.
const { loadChunk } = require('../remote-chunk');
const { openLayer } = require('../remote-overlay');

// The same three as the shared module's canMarkUp, which is not on the page until the first use.
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
// A phone cannot draw a larger canvas.
const MAX_PIXELS = 12_000_000;

const canMarkUp = (mimeType) => TYPES.has(String(mimeType || '').toLowerCase());

const sheets = new WeakMap();
// The editor's look, waited for: unstyled it would lie over the page as a heap of buttons.
function loadSheet(doc) {
  if (sheets.has(doc)) return sheets.get(doc);
  const asked = new Promise((resolve, reject) => {
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/markup.css';
    link.addEventListener('load', () => resolve());
    link.addEventListener('error', () => { link.remove(); sheets.delete(doc); reject(new Error('markup.css')); });
    doc.head.append(link);
  });
  sheets.set(doc, asked);
  return asked;
}

// What the editor asks of an overlay manager, on openLayer. A layer's close (Back, a screen change) only asks the editor
// to cancel; it may answer by closing its words field, or not at all while it saves.
function layerManager(doc, host, force) {
  let shut = null;
  return {
    open({ root, onRequestClose }) {
      root.classList.add('rp-markup');
      const layer = openLayer({ doc, host: host(), node: root, leave: (remove) => remove() });
      const close = layer.close;
      let refused = false;
      shut = () => { shut = null; close(); };
      layer.close = () => {
        // Asked again in the same turn: everything over the page is being cleared, which must not wait (or loop).
        if (refused) { force(); return; }
        onRequestClose('back');
        if (!shut) return;
        refused = true;
        queueMicrotask(() => { refused = false; });
      };
      // Before the words field and the layer see it: Escape drops the words first, then the editor.
      root.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onRequestClose('escape');
      }, true);
    },
    close() { if (shut) shut(); },
  };
}

function createPhoneMarkup(doc, { jt, host, onProblem }) {
  let editor = null;
  let opening = false;
  let gone = false;

  /* `opener` gets the focus back; the rest is markUpBlob's (features/renderer-picture-markup-blob.js). */
  async function open({ opener, isShown, ...target }) {
    if (opening || gone || editor?.isOpen()) return;
    opening = true;
    opener?.focus({ preventScroll: true }); // a tap does not focus a button on every phone
    try {
      const [chunk] = await Promise.all([loadChunk(doc, 'markup'), loadSheet(doc)]);
      if (gone) return;
      const windowRef = doc.defaultView;
      editor = editor || chunk.createPictureMarkup({
        documentRef: doc, windowRef, overlayManager: layerManager(doc, host, () => editor.dispose()),
      });
      await chunk.markUpBlob({
        ...target, editor, windowRef, maxPixels: MAX_PIXELS, isShown: () => !gone && isShown(),
      });
    } catch {
      if (!gone) onProblem(jt('remote.pwa.markup.failed', 'Mark up could not be opened.'));
    } finally {
      opening = false;
    }
  }

  return Object.freeze({
    open,
    dispose() {
      gone = true;
      editor?.dispose();
    },
  });
}

module.exports = { createPhoneMarkup, canMarkUp };
