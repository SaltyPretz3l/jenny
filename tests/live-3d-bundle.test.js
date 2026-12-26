'use strict';

// new-test-file: the 3D viewer bundle (scripts/build/build-live-3d.js) is a new surface with no tests yet.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { JSDOM, VirtualConsole } = require('jsdom');

const MODULES = path.resolve(__dirname, '..', 'scripts', 'build', 'live-3d');
const load = (name) => import(pathToFileURL(path.join(MODULES, `${name}.mjs`)).href);

function gltfWithTriangles(count, extra = {}) {
  return {
    asset: { version: '2.0' },
    accessors: [{ count: count * 3, componentType: 5126, type: 'VEC3' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    ...extra,
  };
}

function pngHeader(width, height) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

test('limits: triangles, accessor sizes and texture sides are bounded before anything is allocated', async () => {
  const limits = await load('limits');
  assert.doesNotThrow(() => limits.assertGltfLimits(gltfWithTriangles(5_000_000)));
  assert.throws(() => limits.assertGltfLimits(gltfWithTriangles(5_000_001)), { reason: 'too_big' });
  assert.throws(() => limits.assertGltfLimits(gltfWithTriangles(3_000_000, { nodes: [{ mesh: 0 }, { mesh: 0 }] })), { reason: 'too_big' });
  assert.throws(() => limits.assertGltfLimits(gltfWithTriangles(1, { accessors: [{ count: 1e12, componentType: 5126, type: 'VEC3' }] })), { reason: 'too_big' });
  assert.throws(() => limits.assertGltfLimits(gltfWithTriangles(1, { accessors: [{ count: -1, componentType: 5126, type: 'VEC3' }] })), { reason: 'unreadable' });

  const stl = new Uint8Array(84);
  new DataView(stl.buffer).setUint32(80, 4_000_000_000, true);
  assert.throws(() => limits.assertStlLimits(stl), { reason: 'too_big' });
  new DataView(stl.buffer).setUint32(80, 10, true);
  assert.throws(() => limits.assertStlLimits(stl), { reason: 'unreadable' });
  assert.throws(() => limits.assertObjLimits(`f ${'1 '.repeat(5_000_003)}`), { reason: 'too_big' });
  assert.doesNotThrow(() => limits.assertObjLimits('v 0 0 0\nf 1 2 3\n'));

  assert.deepEqual(limits.imageInfo(pngHeader(9000, 4)), { mime: 'image/png', width: 9000, height: 4 });
  assert.equal(limits.imageInfo(new Uint8Array([1, 2, 3, 4])), null);
  assert.throws(() => limits.assertTextureSize({ width: 8193, height: 1 }), { reason: 'too_big' });
  assert.doesNotThrow(() => limits.assertTextureSize({ width: 8192, height: 8192 }));
});

test('uris: only data: and relative references are ever followed', async () => {
  const uris = await load('uris');
  for (const uri of ['https://example.com/a.png', 'http://x/a', 'file:///etc/passwd', 'blob:null/1', 'javascript:alert(1)',
    'C:\\a.bin', '/a.bin', '\\\\host\\share', '//example.com/a.png', '%2Fetc%2Fpasswd', 'https%3A//x/a', '', 7]) {
    assert.equal(uris.classifyUri(uri).kind, 'blocked', String(uri));
  }
  assert.equal(uris.classifyUri('data:;base64,AAAA').kind, 'data');
  assert.deepEqual(uris.classifyUri('./textures/my%20map.png'), { kind: 'relative', path: 'textures/my map.png' });
  assert.deepEqual(uris.classifyUri('a\\b.bin'), { kind: 'relative', path: 'a/b.bin' });
  assert.deepEqual([...uris.decodeDataUri('data:application/octet-stream;base64,AQID', 10)], [1, 2, 3]);
  assert.deepEqual([...uris.decodeDataUri('data:,%41B', 10)], [65, 66]);
  assert.throws(() => uris.decodeDataUri('data:;base64,AQIDBAUG', 3), { reason: 'too_big' });
  assert.throws(() => uris.decodeDataUri('data:;base64,!!!', 10), { reason: 'unreadable' });
});

test('scheduler: a frame is drawn only when asked for, or while the last one asked for more', async () => {
  const { createDrawScheduler } = await load('scheduler');
  const queue = [];
  let drawn = 0;
  let more = 0;
  let visible = true;
  const scheduler = createDrawScheduler({
    requestFrame: (run) => queue.push(run),
    cancelFrame: () => { queue.length = 0; },
    canDraw: () => visible,
    draw: () => { drawn += 1; more -= 1; return more >= 0; },
  });
  const flush = () => { let guard = 0; while (queue.length && guard < 100) { queue.shift()(guard); guard += 1; } };

  flush();
  assert.equal(drawn, 0, 'nothing is drawn unasked');
  scheduler.request();
  scheduler.request();
  flush();
  assert.equal(drawn, 1, 'two requests share one frame and a still view stops');
  more = 3;
  scheduler.request();
  flush();
  assert.equal(drawn, 5, 'settling damping keeps drawing until it says no');
  visible = false;
  scheduler.request();
  flush();
  assert.equal(drawn, 5, 'a hidden or zero-sized host draws nothing');
  visible = true;
  scheduler.request();
  scheduler.dispose();
  scheduler.request();
  flush();
  assert.equal(drawn, 5);
});

// ---- The real bundle in JSDOM, with the GPU-bound pieces replaced ----

let bundleSource;
async function bundle() {
  if (!bundleSource) {
    const { buildLive3dBundle } = require('../scripts/build/build-live-3d');
    bundleSource = fs.readFileSync((await buildLive3dBundle()).path, 'utf8');
  }
  return bundleSource;
}

// A window whose fetch and XMLHttpRequest throw, as the page's policy would refuse blob: and data: reads.
async function openViewer(t, { fake = true, reduced = false, size = 400, options = {} } = {}) {
  const dom = new JSDOM('<div id="host"></div>', { runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  t.after(() => dom.window.close());
  const { window } = dom;
  const seen = { requests: [], frames: [], renders: 0, camera: null, errors: [], timers: [], blobs: [], closed: 0, lost: 0 };
  window.TextDecoder = TextDecoder;
  window.console.warn = () => {};
  window.console.error = () => {};
  window.fetch = (url) => { seen.requests.push(String(url)); throw new Error('fetch is blocked'); };
  window.XMLHttpRequest = function XMLHttpRequest() { seen.requests.push('xhr'); throw new Error('XHR is blocked'); };
  window.matchMedia = () => ({ matches: reduced });
  window.setTimeout = (run, ms) => seen.timers.push({ run, ms });
  window.clearTimeout = () => {};
  const host = window.document.getElementById('host');
  const sized = { value: size };
  for (const side of ['clientWidth', 'clientHeight']) Object.defineProperty(host, side, { get: () => sized.value });
  window.ResizeObserver = class { constructor(run) { seen.resize = run; } observe() {} disconnect() { seen.disconnected = true; } };
  window.eval(await bundle());
  const dependencies = fake ? {
    createRenderer: () => ({
      setPixelRatio() {}, setSize() {}, dispose() {}, forceContextLoss() { seen.lost += 1; },
      render(_scene, camera) { seen.renders += 1; seen.camera = camera; },
    }),
    createEnvironment: () => null,
    decodeImage: async (blob) => { seen.blobs.push(blob.type); return { width: 4, height: 4, close() { seen.closed += 1; } }; },
    requestFrame: (run) => seen.frames.push(run),
    cancelFrame: () => { seen.frames.length = 0; },
  } : undefined;
  const view = window.jennyLive3d.createModelView(host, { onError: (reason) => seen.errors.push(reason), ...options }, dependencies);
  const canvas = host.querySelector('canvas');
  if (canvas) canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: size, height: size });
  let clock = 0;
  // Runs queued frames and returns how many were drawn; a view that never settles stops at the limit.
  const drawAll = (limit = 500) => {
    const before = seen.renders;
    for (let run = 0; seen.frames.length && run < limit; run += 1) { clock += 16; seen.frames.shift()(clock); }
    return seen.renders - before;
  };
  return { window, view, host, canvas, seen, sized, drawAll };
}

// A 2 by 2 square in the XY plane centred on (1, 2, 0), as six vertices.
const SQUARE = [0, 1, 0, 2, 1, 0, 2, 3, 0, 0, 1, 0, 2, 3, 0, 0, 3, 0];
const squareBytes = (scale = 1) => new Uint8Array(new Float32Array(SQUARE.map((v) => v * scale)).buffer);
const utf8 = (text) => new TextEncoder().encode(text);
const dataUri = (bytes) => `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`;

function squareGltf({ uri, scale = 1, extra = {} } = {}) {
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Left.Wall [1]', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, count: 6, componentType: 5126, type: 'VEC3', min: [0, scale, 0], max: [2 * scale, 3 * scale, 0] }],
    bufferViews: [{ buffer: 0, byteLength: 72 }],
    buffers: [{ byteLength: 72, ...(uri ? { uri } : {}) }],
    ...extra,
  };
}

function glb(json, bin) {
  const pad = (bytes, fill) => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, fill)]);
  const chunk = (type, bytes) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(bytes.length, 0);
    header.writeUInt32LE(type, 4);
    return Buffer.concat([header, bytes]);
  };
  const body = Buffer.concat([chunk(0x4e4f534a, pad(Buffer.from(JSON.stringify(json)), 0x20)), chunk(0x004e4942, pad(Buffer.from(bin), 0))]);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return new Uint8Array(Buffer.concat([head, body]));
}

const squareGlb = (options) => ({ format: 'glb', name: 'square.glb', bytes: glb(squareGltf(options), squareBytes(options?.scale)) });
const asGltf = (json, resolve) => ({ format: 'gltf', name: 'a.gltf', bytes: utf8(JSON.stringify(json)), resolve });
// Results come from the page's realm; this makes them comparable with plain objects.
const plain = (value) => JSON.parse(JSON.stringify(value));
const OK = { ok: true, triangles: 2, meshes: 1 };

test('bundle: without WebGL it answers no_gpu and never throws', async (t) => {
  const { view, host } = await openViewer(t, { fake: false });
  assert.deepEqual(plain(await view.load(squareGlb())), { ok: false, reason: 'no_gpu' });
  assert.equal(host.querySelector('canvas'), null);
  assert.equal(view.pick(1, 1), null);
  view.resetView();
  view.dispose();
  view.dispose();
});

test('bundle: a .glb and a .gltf with data: or relative buffers parse with nothing requested', async (t) => {
  const { view, seen, canvas, drawAll } = await openViewer(t);
  assert.deepEqual(plain(await view.load(squareGlb())), OK);
  assert.equal(canvas.getAttribute('aria-label'), 'square.glb');
  assert.equal(canvas.getAttribute('role'), 'img');
  assert.equal(canvas.getAttribute('tabindex'), '0');
  assert.deepEqual(plain(await view.load(asGltf(squareGltf({ uri: dataUri(squareBytes()) })))), OK);
  const asked = [];
  const resolve = async (name) => { asked.push(name); return squareBytes(); };
  assert.deepEqual(plain(await view.load(asGltf(squareGltf({ uri: './data/sq%20uare.bin' }), resolve))), OK);
  assert.deepEqual(asked, ['data/sq uare.bin']);
  assert.deepEqual(plain(await view.load(asGltf(squareGltf({ uri: 'gone.bin' }), async () => null))), { ok: false, reason: 'unreadable' });
  assert.deepEqual(plain(await view.load(asGltf(squareGltf({ uri: 'https://example.com/a.bin' }), resolve))), { ok: false, reason: 'unreadable' });
  assert.equal(asked.length, 1);
  assert.deepEqual(seen.requests, []);
  drawAll();
  view.dispose();
});

const textured = (uri) => squareGltf({
  uri: dataUri(squareBytes()),
  extra: {
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    textures: [{ source: 0 }],
    images: [{ uri }],
  },
});

test('bundle: textures are decoded from held bytes; a foreign or missing one is skipped, a huge one refused', async (t) => {
  const { view, seen } = await openViewer(t);
  const asked = [];
  const resolve = async (name) => { asked.push(name); return name === 'huge.png' ? pngHeader(9000, 2) : null; };
  assert.deepEqual(plain(await view.load(asGltf(textured(dataUri(pngHeader(4, 4))), resolve))), OK);
  assert.deepEqual(seen.blobs, ['image/png']);
  for (const uri of ['https://example.com/a.png', 'file:///c:/a.png', 'missing.png']) {
    assert.deepEqual(plain(await view.load(asGltf(textured(uri), resolve))), OK, uri);
  }
  assert.deepEqual(asked, ['missing.png'], 'an https: or file: texture is never asked for');
  assert.deepEqual(seen.requests, []);
  assert.deepEqual(plain(await view.load(asGltf(textured('huge.png'), resolve))), { ok: false, reason: 'too_big' });
  assert.deepEqual(seen.blobs, ['image/png'], 'the huge picture was never decoded');
  view.dispose();
  assert.equal(seen.closed, 1, 'decoded pictures are closed with their model');
});

test('bundle: required compression answers compressed; optional Draco uses the plain data', async (t) => {
  const { view } = await openViewer(t);
  for (const name of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_texture_basisu']) {
    const json = squareGltf({ extra: { extensionsUsed: [name], extensionsRequired: [name] } });
    assert.deepEqual(plain(await view.load(asGltf(json))), { ok: false, reason: 'compressed' }, name);
  }
  const optional = squareGltf({ uri: dataUri(squareBytes()), extra: { extensionsUsed: ['KHR_draco_mesh_compression'] } });
  assert.deepEqual(plain(await view.load(asGltf(optional))), OK);
  view.dispose();
});

test('bundle: OBJ and STL draw, mtllib is ignored, and bad or empty files leave the old model', async (t) => {
  const { view, seen, canvas } = await openViewer(t);
  const obj = 'mtllib https://example.com/a.mtl\no Plate\nv 0 1 0\nv 2 1 0\nv 2 3 0\nv 0 3 0\nf 1 2 3 4\n';
  assert.deepEqual(plain(await view.load({ format: 'obj', name: 'plate.obj', bytes: utf8(obj) })), OK);
  assert.equal(view.pick(200, 200).name, 'Plate');
  const facet = (a, b, c) => `facet normal 0 0 0\nouter loop\nvertex ${a}\nvertex ${b}\nvertex ${c}\nendloop\nendfacet\n`;
  const stl = `solid s\n${facet('0 0 1', '2 0 1', '2 0 3')}${facet('0 0 1', '2 0 3', '0 0 3')}endsolid s\n`;
  assert.deepEqual(plain(await view.load({ format: 'stl', name: 'wall.stl', bytes: utf8(stl) })), OK);
  view.resetView();
  const picked = plain(view.pick(200, 200));
  assert.ok(Math.abs(picked.y) < 0.001, 'picked points are in the file\'s own Z-up axes');
  for (const [format, bytes, reason] of [['glb', utf8('not a model'), 'unreadable'], ['obj', utf8('# nothing\n'), 'empty'],
    ['stl', utf8('short'), 'unreadable'], ['fbx', utf8('x'), 'unreadable']]) {
    assert.deepEqual(plain(await view.load({ format, name: 'bad', bytes })), { ok: false, reason }, format);
  }
  assert.deepEqual(plain(await view.load(null)), { ok: false, reason: 'unreadable' });
  assert.equal(canvas.getAttribute('aria-label'), 'wall.stl');
  assert.ok(view.pick(200, 200), 'the last good model is still there');
  assert.deepEqual(seen.requests, []);
  view.dispose();
});

test('bundle: pick names the glTF node as written and gives model-space coordinates', async (t) => {
  const { view } = await openViewer(t);
  const moved = squareGltf({ uri: dataUri(squareBytes()) });
  moved.nodes[0].translation = [10, 0, 0];
  await view.load(asGltf(moved));
  assert.deepEqual(plain(view.pick(200, 200)), { name: 'Left.Wall [1]', x: 11, y: 2, z: 0 });
  assert.equal(view.pick(1, 1), null);
  view.dispose();
});

test('bundle: a still model draws once; the camera stays across versions and reframes on a big change', async (t) => {
  const { view, seen, canvas, window, sized, drawAll } = await openViewer(t, { reduced: true });
  drawAll();
  await view.load(squareGlb());
  assert.equal(drawAll(), 1);
  assert.equal(drawAll(), 0, 'nothing more is drawn for a still model');
  const framed = seen.camera.position.toArray();
  const press = (key) => {
    const event = new window.KeyboardEvent('keydown', { key, cancelable: true });
    canvas.dispatchEvent(event);
    drawAll();
    return event.defaultPrevented;
  };
  assert.ok(press('ArrowLeft'));
  assert.ok(press('+'));
  const turned = seen.camera.position.toArray();
  assert.notDeepEqual(turned, framed);
  await view.load(squareGlb({ scale: 1.2 }));
  drawAll();
  assert.deepEqual(seen.camera.position.toArray(), turned, 'a similar version keeps the person\'s view');
  await view.load(squareGlb({ scale: 40 }));
  drawAll();
  assert.ok(seen.camera.position.length() > 100, 'a far bigger one is framed again');
  assert.ok(!press('a'));
  const wheel = new window.WheelEvent('wheel', { deltaY: 100, cancelable: true });
  canvas.dispatchEvent(wheel);
  assert.ok(wheel.defaultPrevented);
  drawAll();
  sized.value = 0;
  seen.resize();
  press('ArrowLeft');
  assert.equal(drawAll(), 0, 'a zero-sized host draws nothing');
  sized.value = 400;
  seen.resize();
  assert.equal(drawAll(), 1);
  view.dispose();
});

test('bundle: damping settles, resetView eases, and an animation loops unless motion is reduced', async (t) => {
  const times = new Float32Array([0, 1]);
  const moves = new Float32Array([0, 0, 0, 1, 0, 0]);
  const bin = Buffer.concat([Buffer.from(squareBytes()), Buffer.from(times.buffer), Buffer.from(moves.buffer)]);
  const json = squareGltf();
  json.buffers = [{ byteLength: bin.length }];
  json.bufferViews.push({ buffer: 0, byteOffset: 72, byteLength: 8 }, { buffer: 0, byteOffset: 80, byteLength: 24 });
  json.accessors.push({ bufferView: 1, count: 2, componentType: 5126, type: 'SCALAR', min: [0], max: [1] },
    { bufferView: 2, count: 2, componentType: 5126, type: 'VEC3' });
  json.animations = [{ samplers: [{ input: 1, output: 2 }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }];
  const animated = { format: 'glb', name: 'move.glb', bytes: glb(json, bin) };

  const moving = await openViewer(t);
  await moving.view.load(animated);
  assert.equal(moving.drawAll(30), 15, 'an animation keeps going, drawn at about 30 a second: every other frame here');
  await moving.view.load(squareGlb());
  assert.ok(moving.drawAll() < 500, 'a still model settles');
  moving.canvas.dispatchEvent(new moving.window.KeyboardEvent('keydown', { key: 'ArrowLeft' }));
  moving.drawAll();
  moving.view.resetView();
  const frames = moving.drawAll();
  assert.ok(frames >= 18 && frames < 500, `resetView eases over about 300 ms: ${frames} frames`);
  moving.view.dispose();

  const still = await openViewer(t, { reduced: true });
  await still.view.load(animated);
  assert.equal(still.drawAll(), 1);
  still.view.dispose();
});

test('bundle: the later load wins, dispose ends a load, and a lost context is reported after 5 s', async (t) => {
  const { view, seen, canvas, window, host, drawAll } = await openViewer(t, { options: { background: 'rgb(1, 2, 3)' } });
  assert.equal(canvas.style.background, 'rgb(1, 2, 3)');
  const hang = () => new Promise(() => {});
  const first = view.load(asGltf(squareGltf({ uri: 'slow.bin' }), hang));
  const second = view.load(squareGlb());
  assert.deepEqual(plain(await first), { ok: false, reason: 'superseded' });
  assert.deepEqual(plain(await second), OK);
  drawAll();

  const lost = new window.Event('webglcontextlost', { cancelable: true });
  canvas.dispatchEvent(lost);
  assert.ok(lost.defaultPrevented);
  view.resetView();
  assert.equal(drawAll(), 0);
  assert.equal(seen.timers.at(-1).ms, 5000);
  canvas.dispatchEvent(new window.Event('webglcontextrestored'));
  assert.ok(drawAll() > 0);
  canvas.dispatchEvent(new window.Event('webglcontextlost', { cancelable: true }));
  seen.timers.at(-1).run();
  assert.deepEqual(seen.errors, ['no_gpu']);
  canvas.dispatchEvent(new window.Event('webglcontextrestored'));

  const pending = view.load(asGltf(squareGltf({ uri: 'slow.bin' }), hang));
  view.dispose();
  view.dispose();
  assert.deepEqual(plain(await pending), { ok: false, reason: 'superseded' });
  assert.equal(host.querySelector('canvas'), null);
  assert.equal(host.style.position, '');
  assert.ok(seen.disconnected);
  assert.equal(seen.lost, 1);
  assert.equal(view.pick(200, 200), null);
});

test('bundle: a picture embedded in a .glb and a binary STL both load', async (t) => {
  const { view, seen } = await openViewer(t);
  const png = Buffer.from(pngHeader(4, 4));
  const json = textured('unused');
  json.buffers = [{ byteLength: 72 + png.length }];
  json.bufferViews.push({ buffer: 0, byteOffset: 72, byteLength: png.length });
  json.images = [{ bufferView: 1, mimeType: 'image/png' }];
  const bytes = glb(json, Buffer.concat([Buffer.from(squareBytes()), png]));
  assert.deepEqual(plain(await view.load({ format: 'glb', name: 'embedded.glb', bytes })), OK);
  assert.deepEqual(seen.blobs, ['image/png']);

  const stl = Buffer.alloc(84 + 50);
  stl.writeUInt32LE(1, 80);
  [[0, 0, 0], [2, 0, 0], [0, 0, 2]].forEach((vertex, corner) => {
    vertex.forEach((value, axis) => stl.writeFloatLE(value, 84 + 12 + corner * 12 + axis * 4));
  });
  assert.deepEqual(plain(await view.load({ format: 'stl', name: 'one.stl', bytes: new Uint8Array(stl) })), { ok: true, triangles: 1, meshes: 1 });
  assert.deepEqual(seen.requests, []);
  view.dispose();
});
