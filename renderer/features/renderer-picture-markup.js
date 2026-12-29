/* renderer/features/renderer-picture-markup.js: the Mark up editor (row 279): crop, cover, arrow, box and words on one
 * picture. It draws on a canvas and hands the finished marks to `onDone`, which saves; a save that fails leaves the editor
 * open with every mark, so an uncovered picture is never taken for a covered one. Lazy-loaded by
 * renderer/app/renderer-app-image-viewer-binding.js; which picture and where it goes: renderer-picture-markup-queue.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/picture-markup'), require('./renderer-picture-marks'));
    return;
  }
  root.rendererPictureMarkup = factory(root.inventoryPictureMarkup, root.rendererPictureMarks);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (inventory, marksUtils) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback
    || ((key, fallback, params) => (params ? fallback.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : fallback));
  const TOOLS = new Set(marksUtils.TYPES);
  const OVERLAY_ID = 'pictureMarkup';
  const KEEP_PX = 96; // a pan keeps at least this much of the picture on the stage
  const MAX_ZOOM = 8;

  function labels() {
    const words = {
      close: jt('pictureMarkup.close', 'Close without changing the picture'),
      tools: jt('pictureMarkup.tools', 'Mark up tools'),
      stage: jt('pictureMarkup.stage', 'Picture. Drag to use the chosen tool. With the keyboard, Space adds a mark, arrow keys move it, Shift and arrow keys resize it, Delete removes it and Enter finishes.'),
      crop: jt('pictureMarkup.crop', 'Crop'), cover: jt('pictureMarkup.cover', 'Cover'), arrow: jt('pictureMarkup.arrow', 'Arrow'),
      box: jt('pictureMarkup.box', 'Box'), text: jt('pictureMarkup.words', 'Words'),
      undo: jt('pictureMarkup.undo', 'Undo'), redo: jt('pictureMarkup.redo', 'Redo'),
      cancel: jt('pictureMarkup.cancel', 'Cancel'), done: jt('pictureMarkup.done', 'Done'),
    };
    const withKey = (label, key) => jt('imageViewer.withKey', '{label} ({key})', { label, key });
    return { ...words, closeTip: withKey(words.close, 'Esc'), undoTip: withKey(words.undo, 'Ctrl+Z'), redoTip: withKey(words.redo, 'Ctrl+Y') };
  }

  const hints = () => ({
    crop: jt('pictureMarkup.hintCrop', 'Drag around the part to keep.'),
    cover: jt('pictureMarkup.hintCover', 'Drag over anything that should not be sent.'),
    arrow: jt('pictureMarkup.hintArrow', 'Drag towards what you want to point at.'),
    box: jt('pictureMarkup.hintBox', 'Drag a box around it.'),
    text: jt('pictureMarkup.hintWords', 'Choose where the words should go.'),
  });

  function createPictureMarkup({ documentRef: doc, windowRef: win, overlayManager, fallbackFocusTo }) {
    let view = null; let request = null; let detach = [];
    let picture = null; let size = null; let ctx = null;
    let marks = []; let past = []; let future = []; let selected = -1; let tool = 'cover';
    let drag = null; let words = null; let busy = false; let changed = false;
    let zoom = 1; let panX = 0; let panY = 0; let fitted = true;
    const touches = new Map(); let pinch = null; // fingers down on the picture, and the last middle and spread of two

    const control = (action) => view.buttons.find((button) => button.dataset.pictureMarkupAction === action);
    function listen(node, type, callback, options) {
      node.addEventListener(type, callback, options);
      detach.push(() => node.removeEventListener(type, callback, options));
    }

    /* ── Painting ── */

    function paintPicture(extra) {
      if (view) marksUtils.paintEditor(ctx, picture, size, extra ? marksUtils.add(marks, extra) : marks, extra ? -1 : selected);
    }
    function paintPlace() {
      const rect = view.stage.getBoundingClientRect();
      const keep = (pan, stage, length) => { const most = Math.max(0, (stage + length) / 2 - Math.min(KEEP_PX, length)); return Math.max(-most, Math.min(most, pan)); };
      panX = keep(panX, rect.width, size.width * zoom); panY = keep(panY, rect.height, size.height * zoom);
      view.canvas.style.transform = `translate(-50%, -50%) translate(${panX}px, ${panY}px) scale(${zoom})`;
    }
    function fit() {
      const rect = view.stage.getBoundingClientRect();
      // The room above the tools and the hint; the picture sits in the middle of it.
      const under = Math.max(128, (view.pill.offsetHeight || 0) + 84);
      zoom = Math.min(1, Math.max(1, rect.width - 48) / size.width, Math.max(1, rect.height - under - 16) / size.height);
      panX = 0; panY = -(under - 16) / 2; fitted = true;
      paintPlace();
    }
    function setZoom(next, point = { x: 0, y: 0 }) {
      const before = zoom;
      zoom = Math.max(0.01, Math.min(MAX_ZOOM, next));
      panX = point.x - (point.x - panX) * zoom / before; panY = point.y - (point.y - panY) * zoom / before;
      fitted = false;
      paintPlace();
    }
    function hint(text, error = false) {
      view.hint.textContent = text;
      view.hint.classList.toggle('image-viewer-status--error', error);
    }
    function paintControls() {
      for (const button of view.buttons) {
        const action = button.dataset.pictureMarkupAction;
        if (TOOLS.has(action)) button.setAttribute('aria-pressed', String(action === tool));
        button.disabled = busy || (action === 'undo' && !past.length) || (action === 'redo' && !future.length);
      }
      if (!doc.activeElement || doc.activeElement === doc.body || doc.activeElement.disabled) view.stage.focus({ preventScroll: true }); // Undo greyed itself out: the keys still work
      view.hint.style.insetBlockEnd = `${(view.pill.offsetHeight || 44) + 32}px`;
    }
    function paint() { paintPicture(); paintControls(); }

    /* ── Changes ── */

    function commit(next, nextSelected = -1) {
      past.push(marks); future = [];
      marks = next; selected = nextSelected; changed = true;
      hint(hints()[tool]);
      paint();
    }
    function step(from, to) {
      if (!from.length) return;
      to.push(marks); marks = from.pop(); selected = -1; changed = true;
      paint();
    }
    function choose(next) {
      tool = next; selected = -1;
      hint(hints()[tool]);
      paint();
    }

    /* ── Pointer ── */

    const stagePoint = (event) => { const rect = view.stage.getBoundingClientRect(); return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 }; };
    function picturePoint(event) {
      const at = stagePoint(event);
      return [Math.max(0, Math.min(size.width, (at.x - panX) / zoom + size.width / 2)), Math.max(0, Math.min(size.height, (at.y - panY) / zoom + size.height / 2))].map(Math.round);
    }

    /* Two fingers zoom around their middle and pan with it. */
    function spread() {
      const [a, b] = [...touches.values()];
      return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2, far: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
    }
    function startPinch(event) {
      event.preventDefault();
      try { view.stage.setPointerCapture?.(event.pointerId); } catch (_error) { /* a finger keeps its own capture */ }
      if (drag) { if (drag.moving) marks = drag.from; drag = null; paint(); } // the mark being drawn is not meant
      pinch = spread();
    }
    function movePinch() {
      const next = spread();
      if (pinch.far > 0 && next.far > 0) setZoom(zoom * next.far / pinch.far, stagePoint(pinch));
      panX += next.clientX - pinch.clientX; panY += next.clientY - pinch.clientY; fitted = false;
      pinch = next;
      paintPlace();
    }
    function liftFinger(id) {
      if (touches.delete(id)) pinch = touches.size > 1 ? spread() : null;
    }
    function onPointerDown(event) {
      if (event.pointerType === 'touch' && !busy && !event.target.closest('button, input, .image-viewer-pill')) {
        touches.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
        if (touches.size > 1) { startPinch(event); return; }
      }
      if (busy || drag || (event.button !== 0 && event.button !== 1) || event.target.closest('button, input, .image-viewer-pill')) return;
      event.preventDefault();
      if (words) { words.finish(true); return; }
      try { view.stage.setPointerCapture?.(event.pointerId); } catch (_error) { return; }
      view.stage.focus({ preventScroll: true });
      const point = picturePoint(event);
      if (event.button === 1) drag = { id: event.pointerId, pan: { x: event.clientX, y: event.clientY } };
      else if (selected >= 0 && marksUtils.hit([marks[selected]], point, size) === 0) drag = { id: event.pointerId, point, moving: marks[selected], from: marks };
      else drag = { id: event.pointerId, point, mark: { type: tool, a: point, b: point } };
    }
    function onPointerMove(event) {
      if (touches.has(event.pointerId)) {
        touches.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
        if (pinch) { movePinch(); return; }
      }
      if (!drag || drag.id !== event.pointerId) return;
      if (drag.pan) {
        panX += event.clientX - drag.pan.x; panY += event.clientY - drag.pan.y;
        drag.pan = { x: event.clientX, y: event.clientY }; fitted = false;
        paintPlace();
        return;
      }
      const point = picturePoint(event);
      if (drag.moving) {
        const moved = marksUtils.move(drag.moving, point[0] - drag.point[0], point[1] - drag.point[1], size);
        drag.moved = true;
        marks = drag.from.map((mark, index) => (index === selected ? moved : mark));
        paintPicture();
      } else if (drag.mark.type !== 'text') {
        drag.mark = { ...drag.mark, b: point };
        paintPicture(drag.mark);
      }
    }
    function onPointerEnd(event) {
      // A child losing its capture to the stage is not a finger lifting.
      if (event.type !== 'lostpointercapture' || event.target === view.stage) liftFinger(event.pointerId);
      if (!drag || drag.id !== event.pointerId) return;
      const ended = drag; drag = null;
      const cancelled = event.type !== 'pointerup';
      if (ended.pan) return;
      if (ended.moving) {
        const next = marks;
        marks = ended.from;
        if (ended.moved && !cancelled) commit(next, selected); else paint();
        return;
      }
      if (cancelled) { paint(); return; }
      if (ended.mark.type !== 'text' && marksUtils.isMeant(ended.mark, size)) { commit(marksUtils.add(marks, ended.mark)); return; }
      selected = marksUtils.hit(marks, ended.point, size); // a click selects what is there
      if (selected < 0 && tool === 'text') askWords(ended.point);
      paint();
    }

    /* The words field. It closes once: by Enter, by Escape, or by leaving it (which keeps what was typed). */
    function askWords(point) {
      const input = inventory.createWords(doc, { label: jt('pictureMarkup.words', 'Words'), placeholder: jt('pictureMarkup.wordsPlaceholder', 'Type, then press Enter'), maxLength: marksUtils.MAX_TEXT });
      const rect = view.stage.getBoundingClientRect();
      const left = rect.width / 2 + panX + (point[0] - size.width / 2) * zoom; const top = rect.height / 2 + panY + (point[1] - size.height / 2) * zoom;
      input.style.left = `${Math.max(8, Math.min(rect.width - 200, left))}px`;
      input.style.top = `${Math.max(8, top - 40)}px`;
      const field = { finish(keep, refocus = true) {
        if (words !== field) return;
        words = null;
        const mark = { type: 'text', a: point, text: input.value.trim() };
        input.remove();
        if (refocus) view.stage.focus({ preventScroll: true });
        if (keep && marksUtils.isMeant(mark, size)) commit(marksUtils.add(marks, mark), marks.length);
      } };
      words = field;
      input.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.isComposing) return;
        if (event.key === 'Enter') { event.preventDefault(); field.finish(true); }
      });
      input.addEventListener('blur', () => field.finish(true, false));
      view.stage.appendChild(input);
      input.focus();
    }

    /* ── Keyboard ── */

    function onArrow(event, direction) {
      event.preventDefault();
      const by = Math.max(1, Math.round(4 * marksUtils.unit(size)));
      if (!marks[selected]) { panX -= direction[0] * 40; panY -= direction[1] * 40; fitted = false; paintPlace(); return; }
      const change = event.shiftKey ? marksUtils.resize : marksUtils.move;
      commit(marks.map((mark, index) => (index === selected ? change(mark, direction[0] * by, direction[1] * by, size) : mark)), selected);
    }
    function onKeydown(event) {
      if (event.isComposing || busy || drag) return;
      const key = event.key; const onButton = Boolean(event.target.closest?.('button'));
      if (event.ctrlKey || event.metaKey) {
        const redo = key.toLowerCase() === 'y' || (event.shiftKey && key.toLowerCase() === 'z');
        if (redo) { event.preventDefault(); step(future, past); } else if (key.toLowerCase() === 'z') { event.preventDefault(); step(past, future); }
        return;
      }
      if (event.altKey) return;
      const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
      if (direction) onArrow(event, direction);
      else if (key === 'Enter' && !onButton) { event.preventDefault(); void done(); }
      else if (key === ' ' && !onButton) {
        event.preventDefault();
        if (tool === 'text') askWords([Math.round(size.width * 0.4), Math.round(size.height / 2)]);
        else { const next = marksUtils.add(marks, marksUtils.middle(tool, size)); commit(next, next.length - 1); }
      } else if ((key === 'Delete' || key === 'Backspace') && marks[selected]) { event.preventDefault(); commit(marks.filter((_mark, index) => index !== selected)); }
      else if (key === '+' || key === '=') setZoom(zoom * 1.25);
      else if (key === '-') setZoom(zoom / 1.25);
      else if (key === '0') fit();
    }

    /* ── Finishing ── */

    async function done() {
      if (!view || busy) return;
      words?.finish(true);
      if (!changed) { close('unchanged'); return; }
      busy = true;
      const mine = view;
      hint(jt('pictureMarkup.saving', 'Saving…'));
      paintControls();
      let saved = false;
      await new Promise((resolve) => { win.setTimeout(resolve, 32); }); // "Saving…" shows before the export holds the page
      if (view !== mine) return;
      try {
        await request.onDone(marksUtils.clone(marks), { picture, size });
        saved = true;
      } catch (_error) { /* said below, with every mark still here */ }
      if (view !== mine) return;
      busy = false;
      if (saved) { close('done'); return; }
      paintControls();
      hint(jt('pictureMarkup.saveFailed', 'Could not save the marked-up picture. The attached picture is not changed. Try Done again.'), true);
    }

    function teardown() {
      if (!view) return null;
      const ended = request;
      detach.forEach((remove) => remove());
      detach = []; words = null; drag = null; busy = false; pinch = null; touches.clear();
      view.canvas.width = view.canvas.height = 0;
      picture?.close?.();
      overlayManager.close(OVERLAY_ID);
      view.root.remove();
      view = request = picture = size = ctx = null;
      marks = []; past = []; future = [];
      return ended;
    }
    function close(reason = 'cancelled') { teardown()?.onClose?.(reason); }
    function requestClose() {
      if (words) words.finish(false);
      else if (!busy) close();
    }
    function act(action) {
      if (busy) return;
      if (words) words.finish(true);
      if (TOOLS.has(action)) choose(action);
      else if (action === 'undo') step(past, future);
      else if (action === 'redo') step(future, past);
      else if (action === 'done') void done();
      else close();
    }

    /* `target`: { picture (a decoded bitmap, closed here), title, caption, marks, tool, contextNode, onDone, onClose }. */
    function open(target) {
      if (!target?.picture?.width) return false;
      teardown();
      request = target;
      picture = target.picture; size = { width: picture.width, height: picture.height };
      marks = marksUtils.clone(target.marks); selected = -1; changed = false;
      tool = TOOLS.has(target.tool) ? target.tool : 'cover';
      view = inventory.createView(doc, labels());
      view.title.textContent = target.title || jt('pictureMarkup.title', 'Mark up a picture');
      view.meta.textContent = target.caption || '';
      view.canvas.width = size.width; view.canvas.height = size.height;
      ctx = view.canvas.getContext('2d');
      doc.body.appendChild(view.root);
      overlayManager.open({ id: OVERLAY_ID, root: view.root, onRequestClose: requestClose, restoreFocusTo: target.contextNode, fallbackFocusTo,
        inertTargets: [doc.getElementById('appShell')].filter(Boolean) });
      listen(view.root, 'click', (event) => { const button = event.target.closest('[data-picture-markup-action]'); if (button) { if (!button.disabled) act(button.dataset.pictureMarkupAction); }
        else if (event.target.closest('.image-viewer-header')) view.stage.focus({ preventScroll: true }); }); // the keys go on working
      listen(view.root, 'keydown', onKeydown);
      listen(view.stage, 'pointerdown', onPointerDown);
      listen(view.stage, 'pointermove', onPointerMove);
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(view.stage, type, onPointerEnd);
      listen(view.stage, 'wheel', (event) => {
        if (!event.deltaY) return;
        event.preventDefault();
        const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
        setZoom(zoom * Math.exp(-Math.max(-500, Math.min(500, delta)) * 0.002), stagePoint(event));
      }, { passive: false });
      if (win.ResizeObserver) {
        const observer = new win.ResizeObserver(() => { if (!view) return; if (fitted) fit(); else paintPlace(); paintControls(); });
        observer.observe(view.stage);
        detach.push(() => observer.disconnect());
      }
      hint(hints()[tool]);
      paint(); fit();
      view.stage.focus({ preventScroll: true });
      return true;
    }

    return { open, isOpen: () => Boolean(view), dispose: () => { teardown(); } };
  }

  return { createPictureMarkup };
});
