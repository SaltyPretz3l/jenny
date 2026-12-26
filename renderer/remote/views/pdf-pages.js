'use strict';

// A PDF's pages, one under another, drawn by pdf.js (loaded only now). A page is drawn when it comes near the view and
// its canvas is given back once it is far again: an iPhone allows only so much canvas memory.
const { el, setText } = require('../remote-dom');
const { loadChunk } = require('../remote-chunk');
const { skeleton } = require('../remote-skeleton');

const DRAWN_WITHOUT_OBSERVER = 10;
const MAX_PIXEL_RATIO = 2;
const FALLBACK_WIDTH = 360;

function renderPdf(doc, blob, { jt }) {
  const win = doc.defaultView;
  const count = el(doc, 'p', { className: 'rp-note', data: { role: 'pdf-pages' } });
  const node = el(doc, 'div', { className: 'rp-pdf' }, [count, skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'))]);
  // What each page that is wanted has: its canvas and the drawing under way.
  const drawn = new Map();
  let task = null;
  let observer = null;
  let stopped = false;

  const failed = () => el(doc, 'p', {
    className: 'rp-note', data: { role: 'pdf-problem' }, text: jt('remote.pwa.files.pdfFailed', 'This PDF cannot be opened here.'),
  });

  function release(holder) {
    const state = drawn.get(holder);
    if (!state) return;
    drawn.delete(holder);
    state.render?.cancel();
    if (state.canvas) {
      state.canvas.width = 0;
      state.canvas.height = 0;
    }
    holder.textContent = '';
  }

  async function draw(pdf, holder, number) {
    if (drawn.has(holder)) return;
    const state = { canvas: null, render: null };
    drawn.set(holder, state);
    try {
      const page = await pdf.getPage(number);
      if (drawn.get(holder) !== state) return;
      const base = page.getViewport({ scale: 1 });
      holder.style.aspectRatio = `${base.width} / ${base.height}`;
      const ratio = Math.min(MAX_PIXEL_RATIO, win.devicePixelRatio || 1);
      const viewport = page.getViewport({ scale: ((holder.clientWidth || FALLBACK_WIDTH) * ratio) / base.width });
      const canvas = doc.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      state.canvas = canvas;
      holder.textContent = '';
      holder.append(canvas);
      state.render = page.render({ canvas, viewport });
      await state.render.promise;
    } catch {
      // A cancelled drawing is not a failure: the page is no longer wanted.
      if (drawn.get(holder) === state) holder.replaceChildren(failed());
    }
  }

  function show(pdf, first) {
    const total = pdf.numPages;
    setText(count, total === 1 ? jt('remote.pwa.files.onePage', '1 page') : jt('remote.pwa.files.pages', '{count} pages', { count: total }));
    const size = first.getViewport({ scale: 1 });
    const holders = Array.from({ length: total }, (_, index) => {
      const holder = el(doc, 'div', { className: 'rp-pdf__page', data: { page: index + 1 } });
      // Until a page is read it is taken to be as large as the first one, so the scroll bar is about right.
      holder.style.aspectRatio = `${size.width} / ${size.height}`;
      return holder;
    });
    node.replaceChildren(count, ...holders);
    if (typeof win.IntersectionObserver !== 'function') {
      for (const [index, holder] of holders.slice(0, DRAWN_WITHOUT_OBSERVER).entries()) void draw(pdf, holder, index + 1);
      return;
    }
    observer = new win.IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) void draw(pdf, entry.target, Number(entry.target.getAttribute('data-page')));
        else release(entry.target);
      }
    }, { root: node.closest('.rp-body'), rootMargin: '100% 0px' });
    for (const holder of holders) observer.observe(holder);
  }

  async function open() {
    const pdfjs = await loadChunk(doc, 'pdf');
    const data = new Uint8Array(await blob.arrayBuffer());
    if (stopped) return;
    task = pdfjs.getDocument({
      data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
    });
    const pdf = await task.promise;
    const first = await pdf.getPage(1);
    if (!stopped) show(pdf, first);
  }

  open().catch(() => { if (!stopped) node.replaceChildren(failed()); });

  return {
    node,
    stop() {
      stopped = true;
      observer?.disconnect();
      for (const holder of [...drawn.keys()]) release(holder);
      void task?.destroy();
    },
  };
}

module.exports = { renderPdf };
