'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fillRegion, featherMask, composite, maskedEdit } = require('../services/image-edit-mask');

const at = (mask, width, x, y) => mask[y * width + x];

test('box, ellipse and freehand fill exactly their shapes', () => {
  const box = fillRegion({ kind: 'box', points: [[10, 10], [20, 30]] }, 40, 40);
  assert.equal(at(box, 40, 10, 10), 255); assert.equal(at(box, 40, 19, 29), 255);
  assert.equal(at(box, 40, 9, 15), 0); assert.equal(at(box, 40, 20, 15), 0); assert.equal(at(box, 40, 15, 30), 0);
  assert.equal(box.reduce((sum, value) => sum + (value ? 1 : 0), 0), 10 * 20);

  const ellipse = fillRegion({ kind: 'ellipse', points: [[0, 0], [40, 20]] }, 40, 20);
  assert.equal(at(ellipse, 40, 20, 10), 255);
  assert.equal(at(ellipse, 40, 0, 0), 0); assert.equal(at(ellipse, 40, 39, 19), 0);

  const triangle = fillRegion({ kind: 'freehand', points: [[0, 0], [30, 0], [0, 30]] }, 30, 30);
  assert.equal(at(triangle, 30, 2, 2), 255); assert.equal(at(triangle, 30, 27, 27), 0);
});

test('alpha is full inside the region, also where it meets the image edge, and zero one band out', () => {
  const width = 200; const height = 200;
  const { alpha, band } = featherMask({ kind: 'box', points: [[80, 80], [120, 120]] }, width, height);
  assert.ok(band >= 2);
  for (const [x, y] of [[80, 80], [119, 119], [100, 100]]) assert.equal(at(alpha, width, x, y), 255);
  assert.equal(at(alpha, width, 80 - band - 1, 100), 0);
  assert.equal(at(alpha, width, 100, 120 + band), 0);
  assert.equal(at(alpha, width, 10, 10), 0);
  const corner = featherMask({ kind: 'box', points: [[0, 0], [100, 100]] }, width, height).alpha;
  for (const [x, y] of [[0, 0], [0, 50], [99, 0], [50, 50]]) assert.equal(at(corner, width, x, y), 255, `edge pixel ${x},${y}`);
  const whole = featherMask({ kind: 'box', points: [[0, 0], [200, 200]] }, width, height).alpha;
  assert.equal(whole.every((value) => value === 255), true, 'a whole-image region leaves no blended frame');
});

test('composite keeps every pixel outside the mask byte-identical and blends the edge', () => {
  const original = Buffer.alloc(4 * 4, 10);
  const edited = Buffer.alloc(4 * 4, 200);
  const result = composite(original, edited, Uint8Array.from([0, 255, 128, 0]));
  assert.deepEqual([...result.subarray(0, 4)], [10, 10, 10, 10]);
  assert.deepEqual([...result.subarray(4, 8)], [200, 200, 200, 200]);
  assert.deepEqual([...result.subarray(8, 12)], Array(4).fill(Math.round((200 * 128 + 10 * 127) / 255)));
  assert.deepEqual([...result.subarray(12, 16)], [10, 10, 10, 10]);
  assert.equal(original.every((value) => value === 10), true, 'the original bitmap is not modified');
});

function fakeImages(width, height) {
  const made = [];
  const imageOf = (bitmap, size) => ({ isEmpty: () => false, getSize: () => size, toBitmap: () => Buffer.from(bitmap) });
  const nativeImage = {
    createFromBitmap(bitmap, size) { made.push({ bitmap: Buffer.from(bitmap), size }); return { toPNG: () => Buffer.from(bitmap) }; },
    // "PNG" bytes here are raw bitmaps, so a decode is the identity.
    createFromBuffer(bytes) { return imageOf(bytes, { width, height }); },
  };
  return { made, nativeImage, source: imageOf(Buffer.alloc(width * height * 4, 10), { width, height }) };
}

test('maskedEdit writes a black-and-white mask and lays the render back over the original', () => {
  const width = 100; const height = 60;
  const { made, nativeImage, source } = fakeImages(width, height);
  const edit = maskedEdit(source, { kind: 'box', points: [[40, 20], [60, 40]] }, nativeImage);
  const mask = made[0].bitmap;
  const px = (bitmap, x, y) => [...bitmap.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
  assert.deepEqual(px(mask, 50, 30), [255, 255, 255, 255]);
  assert.deepEqual(px(mask, 0, 0), [0, 0, 0, 255]);
  const out = edit.apply(Buffer.alloc(width * height * 4, 200));
  assert.deepEqual(px(out, 50, 30), [200, 200, 200, 200]);
  assert.deepEqual(px(out, 0, 0), [10, 10, 10, 10]);
  assert.deepEqual(px(out, 99, 59), [10, 10, 10, 10]);
  assert.throws(() => edit.apply(Buffer.alloc(8)), /image_output_invalid/);
});
