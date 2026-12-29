/* renderer/features/renderer-picture-markup-queue.js: Mark up for a picture waiting in a message box (row 279).
 * Reads the picture through main (a canvas drawn from a file: picture cannot be exported), opens the editor, saves the
 * result as a new picture and swaps the waiting one for it. The original is kept here, by the new picture's id, for "Start
 * over"; it is never part of a message. `drop` deletes an original when its picture is removed; `settle`, with every tray
 * redraw, once its picture is in no message box (sent, chat deleted). One left when the app closes goes with the store's own
 * sweep of old unsent files, as any unsent picture does.
 * Lazy-loaded by renderer/app/renderer-app-image-viewer-binding.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-picture-marks'));
    return;
  }
  root.rendererPictureMarkupQueue = factory(root.rendererPictureMarks);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (marksUtils) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || ((key, fallback) => fallback);
  const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg' };
  const PLAIN_NAME = /^Picture \d+\.[a-z]+$/i;

  function createPictureMarkupQueue({ state, windowRef, editor, showToast = () => {}, log = () => {} }) {
    const originals = new Map(); // the marked-up picture's id -> { entry, marks }
    let editing = null; // { id, sessionId } while the editor is open
    let generation = 0;
    const pictures = () => windowRef.rendererComposerPictures; // the message boxes' queue controller
    const bridge = () => windowRef.jennyShell?.attachments;
    const createCanvas = () => windowRef.document.createElement('canvas');
    const decode = (bytes, mimeType) => windowRef.createImageBitmap(new windowRef.Blob([bytes], { type: mimeType }), { imageOrientation: 'from-image' });
    const warn = (message) => showToast(message, { tone: 'warning', dedupeKey: 'picture-markup' });

    function release(entry) {
      const path = String(entry?.assetPath || '').trim();
      const paths = path ? state.sendReceiptController?.filterReleasableAssetPaths?.([path]) || [path] : [];
      if (paths.length) Promise.resolve(bridge()?.releaseAssets?.(paths)).catch(() => {});
    }

    function waitingIds() {
      const lists = [state.attachments?.queued, ...[...(state.composerSessionState?.values?.() || [])].map((record) => record?.attachments)];
      return new Set(lists.flatMap((list) => (Array.isArray(list) ? list : [])).map((entry) => entry?.id));
    }
    function settle() {
      if (!originals.size) return;
      const waiting = waitingIds();
      for (const [id, original] of originals) {
        if (waiting.has(id)) continue;
        originals.delete(id);
        release(original.entry);
      }
    }

    // Taken out of its message box: the uncovered original goes with it, at once.
    function drop(entries) {
      for (const { id } of entries) {
        const kept = originals.get(id);
        originals.delete(id);
        if (kept) release(kept.entry);
      }
    }

    // A covered picture gets a plain name: the file name goes to the model with it.
    function nameFor(entry, original, marks, mimeType, sessionId) {
      const extension = EXTENSIONS[mimeType] || 'png';
      const retyped = (name) => `${String(name || 'Picture').replace(/\.[a-z0-9]{1,5}$/i, '')}.${extension}`;
      if (!marks.some((mark) => mark.type === 'cover')) return retyped(original.displayName);
      if (PLAIN_NAME.test(entry.displayName || '')) return retyped(entry.displayName);
      return pictures().pastedPictureName(mimeType, sessionId);
    }

    /* `edit` names the picture being marked up: `follow` gives it the new id when "Make them smaller" replaces the picture
     * meanwhile. A picture that cannot be found but is still waiting somewhere is a failed save, never a silent one. */
    async function save({ edit, marks, drawn, mimeType }) {
      const find = () => pictures()?.queuedPicture(edit.id, edit.sessionId) || null;
      const originalOf = (entry) => originals.get(edit.id)?.entry || entry;
      const before = find();
      let made = null;
      if (before && marks.length) {
        const drawnUp = marksUtils.exportPicture({ ...drawn, marks, mimeType, createCanvas });
        made = await bridge().saveImageAsset({ bytes: drawnUp.bytes, mimeType: drawnUp.mimeType, sourceKind: before.sourceKind,
          displayName: nameFor(before, originalOf(before), marks, drawnUp.mimeType, edit.sessionId) }, { session_id: edit.sessionId });
      }
      const current = find();
      if (!current) {
        if (made) release(made);
        if (waitingIds().has(edit.id)) throw new Error('The picture is in another message box.');
        warn(jt('pictureMarkup.gone', 'That picture is no longer attached, so your marks were not used.'));
        return;
      }
      const original = originalOf(current);
      const next = made || original;
      originals.delete(edit.id);
      if (made) originals.set(made.id, { entry: original, marks });
      pictures().swapPicture(edit.id, next, edit.sessionId);
      if (current.id !== original.id) release(current); // the earlier marked-up copy
      edit.id = next.id;
    }

    /* Opens the editor on a waiting picture; one that is open keeps its marks. `isShown`: whether its message box still shows
     * it once it has been read. `onClose(reason, id)` gets the id now in the message box. */
    async function markUp({ id, sessionId = '', tool, contextNode, isShown = () => true, onClose }) {
      const entry = pictures()?.queuedPicture(id, sessionId);
      if (!entry || !bridge()?.readPicture || editor.isOpen()) return false;
      const mine = ++generation;
      const kept = originals.get(id);
      const original = kept?.entry || entry;
      let picture; let mimeType;
      try {
        const read = await bridge().readPicture({ id: original.id, assetPath: original.assetPath }, { session_id: sessionId });
        mimeType = read.mimeType;
        picture = await decode(read.bytes, mimeType);
      } catch (error) {
        log('WARN', 'composer.picture_markup.open_failed', { message: String(error?.message || error) });
        if (mine === generation) warn(jt('pictureMarkup.openFailed', 'This picture could not be opened to mark up. It is still attached as it was.'));
        return false;
      }
      // Meanwhile another picture was opened, this one left the message box, or the person went to another chat.
      if (mine !== generation || editor.isOpen() || !pictures()?.queuedPicture(id, sessionId) || !isShown()) { picture.close?.(); return false; }
      const edit = editing = { id, sessionId };
      return editor.open({ picture, title: entry.displayName, caption: `${picture.width} × ${picture.height}`, marks: kept?.marks, tool, contextNode,
        onDone: async (marks, drawn) => {
          try { await save({ edit, marks, drawn, mimeType }); } catch (error) {
            log('WARN', 'composer.picture_markup.save_failed', { message: String(error?.message || error) });
            throw error;
          }
        },
        onClose: (reason) => { editing = null; onClose?.(reason, edit.id); } });
    }

    // Puts the original back and deletes the marked-up copy; the id now in the message box, or ''.
    function startOver(id, sessionId = '') {
      const kept = originals.get(id); const current = pictures()?.queuedPicture(id, sessionId);
      if (!kept || !current) return '';
      originals.delete(id);
      pictures().swapPicture(id, kept.entry, sessionId);
      release(current);
      return kept.entry.id;
    }

    // "Make them smaller" replaced the picture with a smaller copy: an open editor saves over that copy, and a marked-up
    // picture's original stays its original.
    function follow(from, to) {
      if (to && editing?.id === from) editing.id = to;
      const kept = originals.get(from);
      if (!kept || !to) return;
      originals.delete(from);
      originals.set(to, kept);
    }

    return { markUp, startOver, settle, drop, follow, isMarked: (id) => originals.has(id), dispose() { generation += 1; for (const kept of originals.values()) release(kept.entry); originals.clear(); } };
  }

  return { createPictureMarkupQueue };
});
