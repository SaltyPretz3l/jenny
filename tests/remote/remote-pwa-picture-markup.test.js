'use strict';

// Mark up on the phone page (row 279): the shared editor over a waiting photo and a waiting Team file. What matters
// most: after Done the uncovered picture can no longer be sent.
// new-test-file: a new surface (views/picture-markup.js); the Add sheet's file only says which files offer it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { afterEach } = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { closeTopOverlay, closeAllOverlays, overlayOpen } = require('../../renderer/remote/remote-overlay');
const { createComposerMedia } = require('../../renderer/remote/views/composer-media');
require('../../renderer/remote/chunk-markup');
const room = require('./helpers/team-room-rig');

const CHUNK = globalThis.jennyRemoteChunks.markup;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const settle = () => sleep(5);
const saved = () => sleep(60); // past the pause that lets "Saving…" show

const rigs = [];
afterEach(() => { for (const stale of rigs.splice(0)) stale(); });

// What jsdom lacks and the editor needs: a decoded picture, a canvas, object URLs.
function fakeCanvas(win) {
  const ctx = new Proxy({}, { get: (store, key) => store[key] || (() => {}), set: (store, key, value) => { store[key] = value; return true; } });
  win.HTMLCanvasElement.prototype.getContext = () => ctx;
  win.HTMLCanvasElement.prototype.toDataURL = (type) => `data:${type};base64,${Buffer.from('covered').toString('base64')}`;
  const decoded = [];
  win.createImageBitmap = async (blob) => { decoded.push(blob); return { width: 100, height: 100, close() {} }; };
  const urls = { made: [], revoked: [] };
  win.URL.createObjectURL = () => { urls.made.push(`blob:${urls.made.length}`); return urls.made.at(-1); };
  win.URL.revokeObjectURL = (url) => urls.revoked.push(url);
  return { decoded, urls };
}

function editorOf(doc, win) {
  const dialog = () => doc.getElementById('pictureMarkup');
  const action = (name) => dialog().querySelector(`[data-picture-markup-action="${name}"]`);
  const key = (name, node = dialog().querySelector('.image-viewer-stage')) => node.dispatchEvent(new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  return {
    dialog, action, key,
    // The sheet answers as the phone's browser would, then the editor comes.
    async open(opener) {
      opener.click();
      doc.head.querySelector('link[href="/markup.css"]')?.dispatchEvent(new win.Event('load'));
      await settle();
    },
    cover() { key(' '); },
    async done() { action('done').click(); await saved(); },
  };
}

function rig({ chunk = true, upload, isSending } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>');
  const win = dom.window;
  const doc = win.document;
  const browser = fakeCanvas(win);
  if (chunk) win.jennyRemoteChunks = { markup: CHUNK };
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const uploads = [];
  const problems = [];
  const transport = {
    async command() { return {}; },
    async upload(args) {
      uploads.push(args);
      const answer = { asset_id: `asset_${uploads.length}`, name: args.name };
      return upload ? upload(args, answer, uploads.length) : answer;
    },
  };
  const host = doc.getElementById('host');
  const media = createComposerMedia({
    doc, host, state, transport, jt, sessionId: 'sess_one', getPreferences: () => ({}), onPreferences() {}, onProblem: (text) => problems.push(text), onChange() {}, isSending,
  });
  host.appendChild(media.node);
  rigs.push(() => { media.dispose(); closeAllOverlays(doc); });
  const q = (selector) => doc.querySelector(selector);
  const editor = editorOf(doc, win);
  const thumb = () => q('[data-action="chip-markup"]');
  return {
    win, doc, media, uploads, problems, q, editor, thumb, ...browser,
    async photo(name = 'bank.png') {
      media.openSheet();
      q('[data-row="photo"]').click();
      const input = q('input[data-pick="photo"]');
      const file = new win.File(['original'], name, { type: 'image/png' });
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new win.Event('change'));
      closeAllOverlays(doc);
      await settle();
      return file;
    },
    async mark() { await editor.open(thumb()); editor.cover(); await editor.done(); },
    async startOver() { thumb().click(); q('[data-markup="start-over"]').click(); await settle(); },
  };
}
const text = (bytes) => Buffer.from(bytes).toString();

test('Done swaps the chip for the covered picture, and the old upload is never sent', async () => {
  const r = rig();
  await r.photo();
  assert.deepEqual(r.media.attachmentIds(), ['asset_1']);
  await r.mark();
  assert.equal(r.editor.dialog(), null);
  assert.equal(r.doc.querySelectorAll('[data-role="chip"]').length, 1);
  assert.deepEqual(r.media.attachmentIds(), ['asset_2']);
  assert.equal(r.uploads[1].name, 'Picture.png', 'a covered picture loses its name');
  assert.equal(text(r.uploads[1].bytes), 'covered');
  assert.equal(r.thumb().getAttribute('aria-label'), 'Marked up. Change Picture.png');
  assert.equal(r.thumb().getAttribute('data-marked'), 'true');
  assert.equal(r.doc.activeElement, r.thumb(), 'focus is back on the thumbnail');
  assert.deepEqual(r.urls.revoked, ['blob:0']);
});

test('a first upload that answers after Done is ignored, and Send waits for the new one', async () => {
  const gates = [];
  const r = rig({ upload: (_args, answer) => new Promise((resolve) => { gates.push(() => resolve(answer)); }) });
  await r.photo();
  await r.mark();
  assert.equal(r.media.isBusy(), true);
  assert.deepEqual(r.media.attachmentIds(), []);
  gates[0]();
  await settle();
  assert.deepEqual(r.media.attachmentIds(), []);
  assert.equal(r.media.isBusy(), true);
  gates[1]();
  await settle();
  assert.deepEqual(r.media.attachmentIds(), ['asset_2']);
  assert.equal(r.media.isBusy(), false);
});

test('opened again it starts from the original with its marks; Start over puts the original back', async () => {
  const r = rig();
  const original = await r.photo();
  await r.mark();
  r.thumb().click();
  r.q('[data-markup="change"]').click();
  await settle();
  assert.equal(r.decoded.at(-1), original);
  assert.equal(r.editor.action('undo').disabled, true);
  await r.editor.done();
  assert.equal(r.uploads.length, 2, 'the marks came back unchanged, so nothing is swapped');
  await r.startOver();
  assert.equal(r.uploads[2].name, 'bank.png');
  assert.equal(text(r.uploads[2].bytes), 'original');
  assert.deepEqual(r.media.attachmentIds(), ['asset_3']);
  assert.equal(r.thumb().getAttribute('aria-label'), 'Mark up bank.png');
  assert.equal(r.doc.activeElement, r.thumb());
});

test('a photo removed or sent while the editor is open is not brought back by Done', async () => {
  for (const leave of ['remove', 'send']) {
    const r = rig();
    await r.photo();
    await r.editor.open(r.thumb());
    if (leave === 'remove') r.q('[data-action="chip-remove"]').click(); else r.media.releaseAttachments(r.media.takeAttachments());
    r.editor.cover();
    await r.editor.done();
    assert.equal(r.uploads.length, 1, leave);
    assert.deepEqual(r.media.attachmentIds(), [], leave);
    assert.equal(r.urls.revoked.length, 1, leave);
  }
});

test('a photo that a message on its way already names cannot be marked up until that is answered', async () => {
  let sending = true;
  const r = rig({ isSending: () => sending });
  await r.photo();
  await r.editor.open(r.thumb());
  assert.equal(r.editor.dialog(), null);
  assert.deepEqual(r.problems, ['This picture is being sent, so it cannot be changed now.']);
  sending = false;
  await r.mark();
  assert.deepEqual(r.media.attachmentIds(), ['asset_2']);
});

test('a chip given back after a failed message still holds the marked-up picture and its original', async () => {
  const r = rig();
  const original = await r.photo();
  await r.mark();
  r.media.restoreAttachments(r.media.takeAttachments());
  assert.deepEqual(r.media.attachmentIds(), ['asset_2']);
  r.thumb().click();
  r.q('[data-markup="change"]').click();
  await settle();
  assert.equal(r.decoded.at(-1), original);
});

test('a marked-up picture the PC refuses stays, unsendable, and Done tries it again', async () => {
  const r = rig({ upload: (_args, answer, count) => { if (count === 2) throw Object.assign(new Error('no'), { reason: 'payload_too_large' }); return answer; } });
  await r.photo();
  await r.mark();
  assert.deepEqual(r.media.attachmentIds(), [], 'neither the covered nor the uncovered picture goes');
  assert.equal(r.media.isBusy(), true, 'Send goes on refusing');
  assert.equal(r.q('[data-role="chip"]').hasAttribute('data-failed'), true);
  assert.equal(r.q('[data-role="chip"]').hasAttribute('aria-busy'), false);
  assert.match(r.problems.at(-1), /too big.*not added.*press Done to try again/i);
  r.thumb().click();
  r.q('[data-markup="change"]').click();
  await settle();
  await r.editor.done();
  assert.deepEqual(r.media.attachmentIds(), ['asset_3']);
  assert.equal(text(r.uploads[2].bytes), 'covered');
  assert.equal(r.q('[data-role="chip"]').hasAttribute('data-failed'), false);
});

test('the phone’s Back closes the words field, then the editor, and nothing under it', async () => {
  const r = rig();
  await r.photo();
  r.media.openSheet();
  await r.editor.open(r.thumb());
  r.editor.action('text').click();
  r.editor.cover();
  assert.ok(r.q('.image-markup-text'));
  closeTopOverlay(r.doc);
  assert.equal(r.q('.image-markup-text'), null);
  assert.ok(r.editor.dialog(), 'the first Back only drops the words');
  await settle();
  closeTopOverlay(r.doc);
  assert.equal(r.editor.dialog(), null);
  assert.ok(r.q('[data-role="sheet"]'), 'what was under it is still there');
  assert.equal(r.uploads.length, 1);
});

test('Escape drops the words first, then cancels', async () => {
  const r = rig();
  await r.photo();
  await r.editor.open(r.thumb());
  r.editor.action('text').click();
  r.editor.cover();
  r.editor.key('Escape', r.q('.image-markup-text'));
  assert.equal(r.q('.image-markup-text'), null);
  r.editor.key('Escape');
  assert.equal(r.editor.dialog(), null);
  assert.equal(overlayOpen(r.doc), false);
  assert.equal(r.doc.activeElement, r.thumb());
});

test('while it saves Back does nothing; clearing the whole page does not wait for it', async () => {
  const r = rig();
  await r.photo();
  await r.editor.open(r.thumb());
  r.editor.cover();
  r.editor.action('done').click();
  closeTopOverlay(r.doc);
  assert.ok(r.editor.dialog());
  await saved();
  assert.deepEqual(r.media.attachmentIds(), ['asset_2']);
  r.thumb().click();
  r.q('[data-markup="change"]').click();
  await settle();
  r.editor.cover();
  r.editor.action('done').click();
  closeAllOverlays(r.doc);
  assert.equal(r.editor.dialog(), null);
  await saved();
  assert.equal(r.uploads.length, 2);
});

test('leaving the chat closes the editor and lets the picture go', async () => {
  const r = rig();
  await r.photo();
  await r.editor.open(r.thumb());
  r.media.dispose();
  assert.equal(r.editor.dialog(), null);
  assert.equal(overlayOpen(r.doc), false);
  assert.deepEqual(r.urls.revoked, ['blob:0']);
});

test('a script that cannot load says so and leaves the photo as it was', async () => {
  const r = rig({ chunk: false });
  await r.photo();
  await r.editor.open(r.thumb());
  const script = r.doc.head.querySelector('script[src="/chunk-markup.js"]');
  script.dispatchEvent(new r.win.Event('error'));
  await settle();
  assert.equal(r.problems.at(-1), 'Mark up could not be opened.');
  assert.equal(r.editor.dialog(), null);
  assert.deepEqual(r.media.attachmentIds(), ['asset_1']);
});

/* ── Team rooms ── */

test('a waiting Team file is marked up on its row, sent as the new picture, and Start over restores it', async () => {
  const r = await room.mountRoom(room.CHANNEL_ROOM, { handlers: { 'team.channel.send_files': () => ({}) } });
  const win = r.dom.window;
  const doc = win.document;
  fakeCanvas(win);
  win.jennyRemoteChunks = { markup: CHUNK };
  rigs.push(() => { r.view.unmount?.(); closeAllOverlays(doc); });
  const uploads = [];
  r.ctx.transport.upload = async (args) => { uploads.push(args); return { asset_id: `asset_${uploads.length}` }; };
  r.state.set({ full: { state: 'on' } });
  const editor = editorOf(doc, win);
  const input = r.q('input[type="file"]');
  const original = new win.File(['original'], 'plan.png', { type: 'image/png' });
  Object.defineProperty(input, 'files', { configurable: true, value: [original, new win.File(['a,b'], 'sums.csv', { type: 'text/csv' })] });
  input.dispatchEvent(new win.Event('change'));
  const marks = () => [...r.host.querySelectorAll('[data-action="pick-markup"]')];
  assert.deepEqual(marks().map((node) => node.getAttribute('aria-label')), ['Mark up plan.png']);
  await editor.open(marks()[0]);
  editor.cover();
  await editor.done();
  assert.equal(marks()[0].getAttribute('aria-label'), 'Marked up. Change Picture.png');
  assert.equal(doc.activeElement, marks()[0]);
  marks()[0].click();
  doc.querySelector('[data-markup="start-over"]').click();
  assert.equal(marks()[0].getAttribute('aria-label'), 'Mark up plan.png');
  await editor.open(marks()[0]);
  editor.cover();
  await editor.done();
  r.type('the plan');
  r.q('[data-action="send"]').click();
  await settle();
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].bytes.name, 'Picture.png');
  assert.equal(uploads[0].bytes.size, 'covered'.length);
});

test('a send that starts while a Team file is still being read keeps the editor shut', async () => {
  const r = await room.mountRoom(room.CHANNEL_ROOM, { handlers: { 'team.channel.send_files': () => ({}) } });
  const win = r.dom.window;
  const doc = win.document;
  fakeCanvas(win);
  win.jennyRemoteChunks = { markup: CHUNK };
  rigs.push(() => { closeAllOverlays(doc); });
  let decode;
  win.createImageBitmap = () => new Promise((resolve) => { decode = () => resolve({ width: 100, height: 100, close() {} }); });
  r.ctx.transport.upload = () => new Promise(() => {});
  r.state.set({ full: { state: 'on' } });
  const input = r.q('input[type="file"]');
  Object.defineProperty(input, 'files', { configurable: true, value: [new win.File(['original'], 'plan.png', { type: 'image/png' })] });
  input.dispatchEvent(new win.Event('change'));
  await editorOf(doc, win).open(r.q('[data-action="pick-markup"]'));
  r.type('the plan');
  r.q('[data-action="send"]').click();
  decode();
  await settle();
  assert.equal(doc.getElementById('pictureMarkup'), null);
});
