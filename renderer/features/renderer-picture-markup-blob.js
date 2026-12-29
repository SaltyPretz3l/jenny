/* renderer/features/renderer-picture-markup-blob.js: Mark up for a picture held in memory (row 279): a file waiting in a
 * Team message box, or a photo on the phone page. Decodes it, opens the shared editor, and hands back a finished picture.
 * The caller keeps the original for "Start over" and swaps the waiting file; nothing here is stored or sent.
 * The desktop's own message box goes through renderer-picture-markup-queue.js, whose pictures are files on disk. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-picture-marks'));
    return;
  }
  root.rendererPictureMarkupBlob = factory(root.rendererPictureMarks);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (marksUtils) {
  'use strict';
  const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg' };

  const canMarkUp = (mimeType) => TYPES.has(String(mimeType || '').toLowerCase());

  // The file name travels with the picture, so a covered one loses the name it had.
  function nameFor(name, marks, mimeType) {
    const covered = marks.some((mark) => mark.type === 'cover');
    const base = covered ? 'Picture' : String(name || 'Picture').replace(/\.[a-z0-9]{1,5}$/i, '');
    return `${base}.${EXTENSIONS[mimeType]}`;
  }

  // Turned the right way up. A picture over `maxPixels` (a phone cannot draw a larger canvas) is decoded smaller.
  async function decode(windowRef, blob, maxPixels) {
    const upright = { imageOrientation: 'from-image' };
    const picture = await windowRef.createImageBitmap(blob, upright);
    const pixels = picture.width * picture.height;
    if (!maxPixels || pixels <= maxPixels) return picture;
    const scale = Math.sqrt(maxPixels / pixels);
    const size = { resizeWidth: Math.floor(picture.width * scale), resizeHeight: Math.floor(picture.height * scale) };
    picture.close?.();
    return windowRef.createImageBitmap(blob, { ...upright, ...size, resizeQuality: 'high' });
  }

  /* Opens `editor` on `blob`, always the original with `marks` put back. Resolves false when it did not open (another
   * picture is open, or `isShown()` says the waiting file is gone), and rejects when the picture cannot be read.
   * `onDone({ blob, name, mimeType, marks })` swaps the waiting file; with every mark taken away it gets null: put the
   * original back. A throw from it keeps the editor open with every mark. `onClose(reason)`: 'done', 'unchanged', 'cancelled'. */
  async function markUpBlob({ editor, windowRef, blob, name, mimeType, marks = [], tool, maxBytes, maxPixels, contextNode,
    isShown = () => true, onDone, onClose }) {
    const type = String(mimeType || blob?.type || '').toLowerCase();
    if (!blob || !canMarkUp(type) || editor.isOpen()) return false;
    const picture = await decode(windowRef, blob, maxPixels);
    if (editor.isOpen() || !isShown()) { picture.close?.(); return false; }
    return editor.open({ picture, title: name, caption: `${picture.width} × ${picture.height}`, marks, tool, contextNode, onClose,
      onDone: async (next, drawn) => {
        if (!next.length) { await onDone(null); return; }
        const made = marksUtils.exportPicture({ ...drawn, marks: next, mimeType: type, maxBytes,
          createCanvas: () => windowRef.document.createElement('canvas') });
        await onDone({ blob: new windowRef.Blob([made.bytes], { type: made.mimeType }), name: nameFor(name, next, made.mimeType), mimeType: made.mimeType, marks: next });
      } });
  }

  return { canMarkUp, markUpBlob };
});
