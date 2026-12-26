'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fit = require('../renderer/chat/renderer-composer-vision-gate');
const preview = require('../renderer/chat/renderer-context-preview');
const { createAttachmentQueueController } = require('../renderer/features/renderer-attachment-queue-utils');

const picture = (index, extra = {}) => ({ id: `image_${index}`, kind: 'image', displayName: `Picture ${index}.png`, width: 1024, height: 1024, sizeBytes: 100_000, assetPath: `/m/${index}.png`, ...extra });
const many = (count, extra) => Array.from({ length: count }, (_, index) => picture(index, extra));
const measure = (queued, status = {}) => fit.measure({ state: { status, currentSessionId: 's' }, sessionId: 's', queued });

test('no pictures: nothing to say; no known window: only the 20 MB total stops a send', () => {
  assert.equal(measure([{ kind: 'text' }]), null);
  assert.equal(measure(many(20)).over, 0);
  const heavy = measure(many(5, { sizeBytes: 6_000_000 }));
  assert.deepEqual([heavy.fits, heavy.reason, heavy.smallerEdge], [3, 'size', 512]);
  assert.match(fit.whyText(heavy, 'X'), /20 MB/);
});

test('an old chat\'s messages do not count against pictures beyond what compaction keeps', (t) => {
  t.after(() => preview.resetForTests());
  const remember = (messages) => {
    preview.resetForTests();
    preview.remember('s', { used_tokens: 4000 + messages, capacity_tokens: 32000, image_token_limit: 1024, breakdown: {}, breakdown_detail: { version: 1, categories: [{ key: 'messages', tokens: messages }, { key: 'system_prompt', tokens: 4000 }] } });
    return measure(many(20));
  };
  assert.equal(remember(0).room, 24800);
  assert.equal(remember(26000).room, 18400, 'a nearly full chat still has room: it compacts first');
  assert.equal(remember(26000).over, 3, 'twenty at 1,024 tokens each');
  assert.equal(measure(many(12, { width: 2048, height: 2048 })).over, 0, 'a large picture never costs more than the engine takes (gate 2026-12-23)');
});

test('smaller pictures: the largest size that fits them all', () => {
  const tight = measure(many(10, { width: 3000, height: 2000 }), { effective_context_length: 14000 });
  assert.equal(tight.reason, 'room');
  assert.equal(tight.smallerEdge, 1024);
  assert.equal(measure(many(20), { effective_context_length: 3000 }).smallerEdge, 512, 'helps, though not all of them fit');
  assert.equal(measure(many(20, { width: 400, height: 400 }), { effective_context_length: 3000 }).smallerEdge, 0, 'nothing left to shrink');
});

test('a pasted picture is numbered past the chat\'s others', () => {
  assert.equal(fit.pastedName([], 'png'), 'Picture 1.png');
  assert.equal(fit.pastedName(['Picture 2.png', 'image.png', 'Picture 11.jpg', 'Picture x.png', undefined], 'jpg'), 'Picture 12.jpg');
});

function rig(queued, makePictureSmaller) {
  const released = []; const toasts = [];
  const state = { currentSessionId: 's', status: { effective_context_length: 14000 }, attachments: { queued }, messagesBySession: new Map([['s', [{ attachments: [{ displayName: 'Picture 7.png' }] }]]]) };
  const windowRef = { rendererComposerVisionGate: fit, jennyShell: { attachments: { makePictureSmaller, releaseAssets: async (paths) => { released.push(...paths); } } } };
  const controller = createAttachmentQueueController({ state, windowRef, constants: { TOAST_SOURCE: {} }, callbacks: { showToastMessage: (text) => toasts.push(text) } });
  return { state, windowRef, controller, released, toasts };
}

test('Remove N drops only the pictures that do not fit and releases their files', () => {
  const { state, windowRef, released } = rig([...many(10, { width: 3000, height: 2000 }), { id: 't', kind: 'text' }]);
  const before = measure(state.attachments.queued, state.status);
  assert.ok(before.over > 0);
  windowRef.rendererComposerPictures.removeUnfittingPictures();
  assert.equal(state.attachments.queued.length, before.fits + 1);
  assert.equal(released.length, before.over);
  assert.equal(measure(state.attachments.queued, state.status).over, 0);
});

test('Make them smaller swaps each picture, releases the originals, and a removed or failed one is handled', async () => {
  const asked = [];
  const h = rig(many(10, { width: 3000, height: 2000 }), async (request, scope) => {
    asked.push([request.id, request.maxEdge, scope.session_id]);
    if (request.id === 'image_1') throw new Error('gone');
    if (request.id === 'image_2') h.state.attachments.queued = h.state.attachments.queued.filter((entry) => entry.id !== 'image_2');
    return picture(`s${request.id}`, { width: 1024, height: 683, assetPath: `/m/small-${request.id}.png` });
  });
  await h.windowRef.rendererComposerPictures.makePicturesSmaller();
  assert.deepEqual(asked[0], ['image_0', 1024, 's']);
  assert.equal(h.state.attachments.queued.length, 9);
  assert.equal(h.state.attachments.queued.filter((entry) => entry.width === 1024).length, 8);
  assert.ok(h.released.includes('/m/0.png') && h.released.includes('/m/small-image_2.png') && !h.released.includes('/m/1.png'));
  assert.deepEqual(h.toasts, ['1 picture could not be made smaller.']);
  assert.equal(h.windowRef.rendererComposerPictures.pastedPictureName('image/jpeg'), 'Picture 8.jpg');
});
