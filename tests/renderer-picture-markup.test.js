'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createPictureMarkup } = require('../renderer/features/renderer-picture-markup');
const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager');
const { createAttachmentQueueController } = require('../renderer/features/renderer-attachment-queue-utils');
const { createPictureMarkupQueue } = require('../renderer/features/renderer-picture-markup-queue');
const { canMarkUp, markUpBlob } = require('../renderer/features/renderer-picture-markup-blob');
const marks = require('../renderer/features/renderer-picture-marks');

const tick = () => new Promise((resolve) => setTimeout(resolve, 60)); // past the pause that lets "Saving…" show

function harness(t, target = {}) {
  const dom = new JSDOM('<main id="appShell"><button id="origin"></button></main>');
  const doc = dom.window.document;
  const ctx = new Proxy({}, { get: (store, key) => store[key] || (() => {}), set: (store, key, value) => { store[key] = value; return true; } });
  dom.window.HTMLCanvasElement.prototype.getContext = () => ctx;
  const calls = { done: [], closed: [], released: 0 };
  const editor = createPictureMarkup({ documentRef: doc, windowRef: dom.window, overlayManager: createOverlayManager({ documentRef: doc }) });
  t.after(() => { editor.dispose(); dom.window.close(); });
  // jsdom has no layout: the stage is 0 by 0, so the picture's middle is at 0,0 and fits at 1 / 1000.
  editor.open({ picture: { width: 1000, height: 1000, close: () => { calls.released += 1; } }, title: 'Shot.png', contextNode: doc.getElementById('origin'),
    onDone: async (marks) => { calls.done.push(marks); }, onClose: (reason) => calls.closed.push(reason), ...target });
  const stage = doc.querySelector('.image-viewer-stage');
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1048, height: 1144 });
  const key = (name, extra = {}) => stage.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
  key('0'); // fits: scale 1, the picture's top left at 24,16
  const pointer = (type, x, y, button = 0) => {
    const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button, clientX: x + 24, clientY: y + 16 });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    stage.dispatchEvent(event);
  };
  const drag = (from, to) => { pointer('pointerdown', ...from); pointer('pointermove', ...to); pointer('pointerup', ...to); };
  const button = (action) => doc.querySelector(`[data-picture-markup-action="${action}"]`);
  const hint = () => doc.querySelector('.image-viewer-status');
  const done = async () => { button('done').click(); await tick(); return calls.done.at(-1); };
  return { dom, doc, editor, calls, stage, key, pointer, drag, button, hint, done };
}

test('Cover is chosen first; a drag covers, and Done hands the marks on', async (t) => {
  const h = harness(t);
  assert.equal(h.button('cover').getAttribute('aria-pressed'), 'true');
  assert.equal(h.hint().textContent, 'Drag over anything that should not be sent.');
  h.drag([100, 100], [300, 200]);
  assert.deepEqual(await h.done(), [{ type: 'cover', a: [100, 100], b: [300, 200] }]);
  assert.deepEqual(h.calls.closed, ['done']);
  assert.equal(h.calls.released, 1, 'the decoded picture is let go');
  assert.equal(h.doc.getElementById('pictureMarkup'), null);
});

test('a capture opens on Crop; Enter with no marks leaves the picture as it was', async (t) => {
  const h = harness(t, { tool: 'crop' });
  assert.equal(h.button('crop').getAttribute('aria-pressed'), 'true');
  h.key('Enter'); await tick();
  assert.deepEqual(h.calls, { done: [], closed: ['unchanged'], released: 1 });
});

test('undo, redo and delete; a click selects a mark and a drag moves it', async (t) => {
  const h = harness(t);
  assert.equal(h.button('undo').disabled, true);
  h.drag([100, 100], [300, 200]);
  h.button('undo').focus(); h.button('undo').click();
  assert.equal(h.button('undo').disabled, true);
  assert.equal(h.doc.activeElement, h.stage, 'the keys still work after Undo greys itself out');
  h.key('y', { ctrlKey: true });
  h.drag([200, 150], [200, 150]);
  h.drag([200, 150], [250, 160]);
  h.key('ArrowRight'); h.key('ArrowDown', { shiftKey: true });
  assert.deepEqual(await h.done(), [{ type: 'cover', a: [154, 110], b: [354, 214] }]);
});

test('the keyboard adds, moves and deletes a mark', async (t) => {
  const h = harness(t);
  h.key(' '); h.key('Delete'); h.button('box').click(); h.stage.focus(); h.key(' ');
  assert.deepEqual((await h.done()).map((mark) => mark.type), ['box']);
});

test('words: Enter keeps them, Escape drops them and leaves the editor open', async (t) => {
  const h = harness(t);
  h.button('text').click();
  const type = (text) => { h.pointer('pointerdown', 400, 400); h.pointer('pointerup', 400, 400); const input = h.doc.querySelector('.image-markup-text'); input.value = text; return input; };
  type('no').dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.doc.querySelector('.image-markup-text'), null);
  assert.equal(h.editor.isOpen(), true);
  type(' this one ').dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(await h.done(), [{ type: 'text', a: [400, 400], text: 'this one' }]);
});

test('a save that fails keeps the editor and every mark, and nothing closes it while it saves', async (t) => {
  let fail; const sent = [];
  const h = harness(t, { onDone: (marks) => { sent.push(marks); return sent.length === 1 ? new Promise((_resolve, reject) => { fail = reject; }) : Promise.resolve(); } });
  h.drag([100, 100], [300, 200]);
  h.button('done').click(); await tick();
  h.doc.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.editor.isOpen(), true, 'Escape waits for the save');
  fail(new Error('disk full')); await tick();
  assert.match(h.hint().textContent, /not changed\. Try Done again/);
  assert.deepEqual(h.calls.closed, []);
  h.button('done').click(); await tick();
  assert.deepEqual(sent[1], sent[0]);
  assert.deepEqual(h.calls.closed, ['done']);
});

test('Escape cancels; earlier marks come back to be changed', async (t) => {
  const h = harness(t, { marks: [{ type: 'cover', a: [1, 1], b: [50, 50] }] });
  h.drag([100, 100], [300, 200]);
  h.key('z', { ctrlKey: true });
  assert.equal((await h.done()).length, 1);
  const other = harness(t);
  other.drag([100, 100], [300, 200]);
  other.doc.dispatchEvent(new other.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.deepEqual([other.calls.done.length, other.calls.closed], [0, ['cancelled']]);
});

/* ── Geometry, painting and export ── */

let canvasLibrary = null;
try { canvasLibrary = require('@napi-rs/canvas'); } catch (_error) { /* optional dependency of pdfjs-dist */ }

const size = { width: 200, height: 100 };

test('a crop rounds outward to whole pixels and stays inside the picture', () => {
  assert.deepEqual(marks.cropOf([{ type: 'crop', a: [50.6, 40.2], b: [10.4, 20.9] }], size), { x: 10, y: 20, width: 41, height: 21 });
  assert.deepEqual(marks.cropOf([{ type: 'crop', a: [-5, -5], b: [500, 500] }], size), { x: 0, y: 0, width: 200, height: 100 });
  assert.deepEqual(marks.cropOf([], size), { x: 0, y: 0, width: 200, height: 100 });
});

test('there is one crop, and a click is not a mark', () => {
  const first = { type: 'crop', a: [0, 0], b: [50, 50] }; const cover = { type: 'cover', a: [1, 1], b: [20, 20] };
  const second = { type: 'crop', a: [10, 10], b: [90, 90] };
  assert.deepEqual(marks.add([first, cover], second), [cover, second]);
  assert.equal(marks.isMeant({ type: 'cover', a: [5, 5], b: [5, 5] }, size), false);
  const capture = { width: 3840, height: 2160 };
  assert.equal(marks.isMeant({ type: 'cover', a: [100, 100], b: [900, 112] }, capture), true, 'a thin cover over small text on a large capture');
  assert.equal(marks.isMeant({ type: 'cover', a: [100, 100], b: [104, 103] }, capture), false);
  assert.equal(marks.isMeant({ type: 'arrow', a: [5, 5], b: [60, 5] }, size), true, 'a level arrow has no height');
  assert.equal(marks.isMeant({ type: 'text', a: [5, 5], text: '  ' }, size), false);
});

test('a mark moves and resizes inside the picture, and the top one is hit', () => {
  const box = { type: 'box', a: [20, 20], b: [60, 60] };
  assert.deepEqual(marks.move(box, -100, 5, size), { type: 'box', a: [0, 25], b: [40, 65] });
  assert.deepEqual(marks.resize(box, 500, 0, size).b, [200, 60]);
  assert.equal(marks.resize(box, -39, -39, size), box, 'never shrinks to nothing');
  assert.equal(marks.hit([box, { ...box }], [30, 30], size), 1);
  assert.equal(marks.hit([box], [150, 90], size), -1);
  assert.equal(marks.hit([{ type: 'crop', a: [0, 0], b: [200, 100] }], [30, 30], size), -1, 'the crop is replaced, not dragged');
});

test('the marks handed on are copies', () => {
  const list = [{ type: 'cover', a: [1, 2], b: [3, 4] }]; const copy = marks.clone(list);
  copy[0].a[0] = 99;
  assert.equal(list[0].a[0], 1);
});

test('a PNG over the size limit is saved as a JPEG, at a lower quality when that is too large as well', () => {
  const asked = [];
  const ctx = new Proxy({}, { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => { target[key] = value; return true; } });
  const createCanvas = () => ({ getContext: () => ctx, toDataURL(type, quality) {
    asked.push([type, quality]);
    return `data:${type};base64,${'A'.repeat(quality === 0.8 ? 8 : 13_333_340)}`;
  } });
  assert.equal(marks.exportPicture({ picture: {}, size, marks: [], mimeType: 'image/png', createCanvas }).mimeType, 'image/jpeg');
  assert.deepEqual(asked, [['image/png', undefined], ['image/jpeg', 0.92], ['image/jpeg', 0.8]]);
  assert.throws(() => marks.exportPicture({ picture: {}, size, marks: [], mimeType: 'image/png', createCanvas: () => ({ getContext: () => ctx, toDataURL: () => 'data:,' }) }), /could not be written/);
});

for (const mimeType of ['image/png', 'image/jpeg']) {
  test(`${mimeType}: covered pixels are black in the saved file and what the crop drops is not in it`, { skip: !canvasLibrary && '@napi-rs/canvas is not installed' }, async () => {
    const { createCanvas, loadImage } = canvasLibrary;
    const source = createCanvas(size.width, size.height); const paint = source.getContext('2d');
    paint.fillStyle = '#ffee00'; paint.fillRect(0, 0, size.width, size.height);
    const made = marks.exportPicture({ picture: source, size, mimeType,
      marks: [{ type: 'cover', a: [40.5, 30.5], b: [79.5, 59.5] }, { type: 'crop', a: [20, 10], b: [120, 90] }],
      createCanvas: () => createCanvas(1, 1) });
    assert.equal(made.mimeType, mimeType);
    const saved = await loadImage(Buffer.from(made.bytes));
    assert.deepEqual([saved.width, saved.height], [100, 80]);
    const check = createCanvas(100, 80); const read = check.getContext('2d'); read.drawImage(saved, 0, 0);
    // The cover is x 40..80, y 30..60 of the original, so 20..60 and 20..50 of the crop.
    const covered = read.getImageData(20, 20, 40, 30).data;
    let brightest = 0;
    for (let at = 0; at < covered.length; at += 4) brightest = Math.max(brightest, covered[at], covered[at + 1], covered[at + 2]);
    assert.ok(brightest <= (mimeType === 'image/png' ? 0 : 40), `brightest covered pixel ${brightest}`);
    const open = read.getImageData(5, 5, 1, 1).data;
    assert.ok(open[0] > 240 && open[1] > 220 && open[2] < 30, 'the rest of the picture is unchanged');
  });
}

/* ── The waiting picture, and its kept original ── */

const COVER = { type: 'cover', a: [1, 1], b: [50, 50] };
const ARROW = { type: 'arrow', a: [1, 1], b: [50, 50] };
const original = () => ({ id: 'image_1', kind: 'image', displayName: 'my bank statement.png', mimeType: 'image/png', assetPath: '/m/1.png', path: 'C:/Users/me/bank.png', sourceKind: 'picker' });

function rig(queued = [original()]) {
  const released = []; const saves = []; const toasts = [];
  const state = { currentSessionId: 's', attachments: { queued }, messagesBySession: new Map(), composerSessionState: new Map() };
  let fail = false;
  const attachments = {
    readPicture: async () => ({ bytes: new Uint8Array(4), mimeType: 'image/png' }),
    saveImageAsset: async (request, scope) => {
      if (fail) throw new Error('disk full');
      saves.push([request.displayName, request.mimeType, scope.session_id]);
      return { id: `marked_${saves.length}`, kind: 'image', displayName: request.displayName, mimeType: request.mimeType, assetPath: `/m/marked-${saves.length}.png` };
    },
    releaseAssets: async (paths) => { released.push(...paths); },
  };
  const ctx = new Proxy({}, { get: (store, key) => store[key] || (() => {}), set: (store, key, value) => { store[key] = value; return true; } });
  const windowRef = { rendererComposerVisionGate: require('../renderer/chat/renderer-composer-vision-gate'), jennyShell: { attachments }, Blob: class {}, createImageBitmap: async () => ({ width: 100, height: 100, close() {} }),
    document: { createElement: () => ({ getContext: () => ctx, toDataURL: (type) => `data:${type};base64,AAAA` }) } };
  const queueController = createAttachmentQueueController({ state, windowRef, constants: { TOAST_SOURCE: {} }, callbacks: { showToastMessage: (text) => toasts.push(text) } });
  let opened = null; let isOpen = false;
  const markup = createPictureMarkupQueue({ state, windowRef, editor: { open: (target) => { opened = target; return true; }, isOpen: () => isOpen }, showToast: (text) => toasts.push(text) });
  windowRef.rendererPictureMarkupController = markup;
  const mark = async (id, marks) => { await markup.markUp({ id, sessionId: 's' }); await opened.onDone(marks, { picture: {}, size: { width: 100, height: 100 } }); };
  return { state, markup, mark, released, saves, toasts, attachments, queueController, pictures: () => windowRef.rendererComposerPictures, opened: () => opened, setOpen: (value) => { isOpen = value; }, setFail: (value) => { fail = value; }, waiting: () => state.attachments.queued.map((entry) => entry.id) };
}

test('Done swaps the picture; the original is kept, is not in the queue, and goes once the picture is gone', async () => {
  const h = rig();
  await h.mark('image_1', [COVER]);
  assert.deepEqual(h.waiting(), ['marked_1']);
  assert.equal(JSON.stringify(h.state.attachments.queued).includes('bank'), false, 'neither its name nor its path is left');
  assert.deepEqual(h.saves, [['Picture 1.png', 'image/png', 's']]);
  h.markup.settle();
  assert.deepEqual(h.released, [], 'kept while the picture waits');
  h.state.attachments.queued = [];
  h.markup.settle();
  assert.deepEqual(h.released, ['/m/1.png']);
});

test('a picture waiting in a chat that is not showing keeps its original', async () => {
  const h = rig();
  await h.mark('image_1', [COVER]);
  h.state.composerSessionState.set('s', { attachments: h.state.attachments.queued });
  h.state.attachments.queued = [];
  h.markup.settle();
  assert.deepEqual(h.released, []);
  h.state.composerSessionState.delete('s');
  h.markup.settle();
  assert.deepEqual(h.released, ['/m/1.png']);
});

test('marking up again starts from the original with the marks, and the earlier copy goes', async () => {
  const h = rig();
  await h.mark('image_1', [COVER]);
  await h.mark('marked_1', [COVER, ARROW]);
  assert.deepEqual(h.opened().marks, [COVER]);
  assert.deepEqual(h.waiting(), ['marked_2']);
  assert.deepEqual(h.released, ['/m/marked-1.png']);
  assert.equal(h.saves[1][0], 'Picture 1.png', 'the plain name stays');
});

test('Start over, or taking every mark away, puts the original back', async () => {
  const h = rig();
  await h.mark('image_1', [COVER]);
  assert.equal(h.markup.startOver('marked_1', 's'), 'image_1');
  assert.deepEqual([h.waiting(), h.released, h.markup.isMarked('image_1')], [['image_1'], ['/m/marked-1.png'], false]);
  await h.mark('image_1', [ARROW]);
  await h.mark('marked_2', []);
  assert.deepEqual([h.waiting(), h.saves.length], [['image_1'], 2]);
  assert.equal(h.released.includes('/m/1.png'), false);
});

test('without a cover the picture keeps its own name', async () => {
  const h = rig();
  await h.mark('image_1', [ARROW]);
  assert.equal(h.saves[0][0], 'my bank statement.png');
});

test('a save that fails changes nothing and says so to the editor', async () => {
  const h = rig(); h.setFail(true);
  await assert.rejects(h.mark('image_1', [COVER]), /disk full/);
  assert.deepEqual([h.waiting(), h.released, h.markup.isMarked('image_1')], [['image_1'], [], false]);
});

test('a picture removed while the editor was open is not put back, and its new copy goes', async () => {
  const h = rig();
  await h.markup.markUp({ id: 'image_1', sessionId: 's' });
  const save = h.attachments.saveImageAsset;
  h.attachments.saveImageAsset = async (...args) => { h.state.attachments.queued = []; return save(...args); };
  await h.opened().onDone([COVER], { picture: {}, size: { width: 100, height: 100 } });
  assert.deepEqual([h.waiting(), h.released, h.toasts.length], [[], ['/m/marked-1.png'], 1]);
  await h.opened().onDone([COVER], { picture: {}, size: { width: 100, height: 100 } });
  assert.equal(h.saves.length, 1, 'already gone: nothing is written');
});

test('a picture that cannot be read stays attached and is said', async () => {
  const h = rig();
  h.attachments.readPicture = async () => { throw new Error('gone'); };
  assert.equal(await h.markup.markUp({ id: 'image_1', sessionId: 's' }), false);
  assert.match(h.toasts[0], /still attached/);
});

test('"Make them smaller" on a marked-up picture keeps its original for Start over', async () => {
  const h = rig();
  await h.mark('image_1', [COVER]);
  const smaller = { ...h.state.attachments.queued[0], id: 'small_1', assetPath: '/m/small.png' };
  h.state.attachments.queued = [smaller];
  h.markup.follow('marked_1', 'small_1');
  h.markup.settle();
  assert.deepEqual(h.released, []);
  assert.equal(h.markup.startOver('small_1', 's'), 'image_1');
});

test('"Make them smaller" while the editor is open: the marks go on the smaller copy, never lost', async () => {
  const h = rig();
  h.state.attachments.queued[0] = { ...original(), width: 3000, height: 2000 };
  await h.markup.markUp({ id: 'image_1', sessionId: 's' });
  h.attachments.makePictureSmaller = async () => ({ ...original(), id: 'small_1', assetPath: '/m/small.png' });
  h.state.status = { effective_context_length: 100 };
  const fit = require('../renderer/chat/renderer-composer-vision-gate');
  const measure = fit.measure; fit.measure = () => ({ smallerEdge: 512 });
  try { await h.pictures().makePicturesSmaller('s'); } finally { fit.measure = measure; }
  assert.deepEqual(h.waiting(), ['small_1']);
  await h.opened().onDone([COVER], { picture: {}, size: { width: 100, height: 100 } });
  assert.deepEqual(h.waiting(), ['marked_1']);
  assert.equal(h.markup.startOver('marked_1', 's'), 'small_1', 'the original is the copy that still exists');
});

test('a picture found only in another message box is a failed save, not a lost one', async () => {
  const h = rig();
  await h.markup.markUp({ id: 'image_1', sessionId: 's' });
  h.state.composerSessionState.set('renamed', { attachments: h.state.attachments.queued });
  h.state.attachments.queued = [];
  await assert.rejects(h.opened().onDone([COVER], { picture: {}, size: { width: 100, height: 100 } }), /another message box/);
});

test('an open editor is not replaced, and one is not opened over another chat', async () => {
  const h = rig();
  assert.equal(await h.markup.markUp({ id: 'image_1', sessionId: 's', isShown: () => false }), false);
  h.setOpen(true);
  assert.equal(await h.markup.markUp({ id: 'image_1', sessionId: 's' }), false);
  assert.equal(h.opened(), null);
});

test('removing a marked-up picture deletes its original at once, though a stale record still lists it', async () => {
  const h = rig();
  await h.mark('image_1', [COVER]);
  h.state.composerSessionState.set('s', { attachments: h.state.attachments.queued });
  h.queueController.removeQueuedAttachment('marked_1');
  assert.deepEqual(h.released.sort(), ['/m/1.png', '/m/marked-1.png']);
});

/* ── A picture held in memory (Team message boxes, the phone page) ── */

function blobRig({ width = 100, height = 100 } = {}) {
  const ctx = new Proxy({}, { get: (store, key) => store[key] || (() => {}), set: (store, key, value) => { store[key] = value; return true; } });
  const decoded = []; let closed = 0;
  const windowRef = { Blob, createImageBitmap: async (_blob, options) => { decoded.push(options); return { width: options.resizeWidth || width, height: options.resizeHeight || height, close: () => { closed += 1; } }; },
    document: { createElement: () => ({ getContext: () => ctx, toDataURL: (type) => `data:${type};base64,${'A'.repeat(type === 'image/png' ? 400 : 40)}` }) } };
  let target = null; let isOpen = false;
  const editor = { open: (request) => { target = request; return true; }, isOpen: () => isOpen };
  const answers = [];
  const open = (extra = {}) => markUpBlob({ editor, windowRef, blob: new Blob(['x'], { type: 'image/png' }), name: 'my bank.png', onDone: async (made) => { answers.push(made); }, ...extra });
  const done = (next) => target.onDone(next, { picture: {}, size: { width, height } });
  return { open, done, answers, decoded, closed: () => closed, target: () => target, setOpen: (value) => { isOpen = value; } };
}

test('in memory: a covered picture loses its name, an arrow keeps it, and no marks means the original', async () => {
  const h = blobRig();
  assert.equal(await h.open({ marks: [ARROW] }), true);
  assert.deepEqual(h.target().marks, [ARROW], 'earlier marks come back');
  await h.done([COVER]); await h.done([ARROW]); await h.done([]);
  assert.deepEqual(h.answers.map((made) => made && made.name), ['Picture.png', 'my bank.png', null]);
  assert.equal(h.answers[0].blob.type, 'image/png');
  assert.deepEqual(h.answers[0].marks, [COVER]);
});

test('in memory: the caller\'s size limit turns a large PNG into a JPEG', async () => {
  const h = blobRig();
  await h.open({ maxBytes: 100 });
  await h.done([ARROW]);
  assert.deepEqual([h.answers[0].mimeType, h.answers[0].name], ['image/jpeg', 'my bank.jpg']);
});

test('in memory: a picture too large for a phone canvas is decoded smaller, in proportion', async () => {
  const h = blobRig({ width: 8000, height: 6000 });
  await h.open({ maxPixels: 12_000_000 });
  assert.deepEqual([h.decoded[1].resizeWidth, h.decoded[1].resizeHeight, h.decoded[1].imageOrientation], [4000, 3000, 'from-image']);
  assert.equal(h.closed(), 1, 'the full-size one is let go');
});

test('in memory: not over an open editor, nor for a file that has gone or is not a still picture', async () => {
  const h = blobRig();
  assert.equal(await h.open({ isShown: () => false }), false);
  assert.equal(h.closed(), 1);
  assert.equal(await h.open({ mimeType: 'image/gif' }), false);
  h.setOpen(true);
  assert.equal(await h.open(), false);
  assert.equal(h.target(), null);
  assert.deepEqual(['image/png', 'image/JPEG', 'image/webp', 'image/gif', ''].map(canMarkUp), [true, true, true, false, false]);
});

/* ── Fingers ── */

function fingers(h) {
  const finger = (type, id, x, y) => {
    const event = new h.dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x + 24, clientY: y + 16 });
    Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: 'touch' } });
    h.stage.dispatchEvent(event);
  };
  return finger;
}

test('one finger draws as the mouse does', async (t) => {
  const h = harness(t);
  const finger = fingers(h);
  finger('pointerdown', 1, 100, 100); finger('pointermove', 1, 300, 200); finger('pointerup', 1, 300, 200);
  assert.deepEqual(await h.done(), [{ type: 'cover', a: [100, 100], b: [300, 200] }]);
});

test('two fingers zoom around their middle and pan, and the mark being drawn is dropped', async (t) => {
  const h = harness(t);
  const finger = fingers(h);
  const transform = () => h.doc.querySelector('.image-markup-canvas').style.transform.match(/-?[\d.]+(?=px|\))/g).slice(-3).map(Number);
  const [x0, y0, zoom0] = transform();
  finger('pointerdown', 1, 400, 500); finger('pointermove', 1, 450, 520);
  finger('pointerdown', 2, 600, 520);
  // Twice as far apart, the middle moved 10 to the right.
  finger('pointermove', 1, 385, 520); finger('pointermove', 2, 685, 520);
  const [x1, y1, zoom1] = transform();
  assert.ok(Math.abs(zoom1 - zoom0 * 2) < 1e-9);
  // The picture point under the old middle (stage -> picture) is under the new middle.
  const under = (screen, pan, zoom, middle) => (screen - middle - pan) / zoom;
  assert.ok(Math.abs(under(525 + 24, x0, zoom0, 524) - under(535 + 24, x1, zoom1, 524)) < 1e-6, 'across');
  assert.ok(Math.abs(under(520 + 16, y0, zoom0, 572) - under(520 + 16, y1, zoom1, 572)) < 1e-6, 'down');
  finger('pointerup', 2, 685, 520); finger('pointermove', 1, 100, 100); finger('pointerup', 1, 100, 100);
  assert.equal(h.button('undo').disabled, true, 'no mark from either finger');
  finger('pointerdown', 3, 500, 500); finger('pointermove', 3, 560, 560); finger('pointerup', 3, 560, 560);
  assert.equal(h.button('undo').disabled, false, 'one finger draws again afterwards');
});
