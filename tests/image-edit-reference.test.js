'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateRegion, readEditReference } = require('../services/image-edit-reference');
const fs = require('node:fs');
const { makeViewerPng } = require('./helpers/image-viewer-fixture');

test('region rejects unsupported shapes, excessive points, nonfinite and outside coordinates', () => {
  for (const region of [{kind:'script',points:[[1,1],[8,8]]}, {kind:'box',points:[[0,0],[Infinity,8]]},
    {kind:'box',points:[[-1,0],[8,8]]}, {kind:'box',points:[[0,0],[17,8]]},
    {kind:'freehand',points:Array.from({length:129},()=>[1,1])}, {kind:'box',points:[[1,1],[2,2]]}]) {
    assert.throws(()=>validateRegion(region,16,16));
  }
  assert.deepEqual(validateRegion({kind:'ellipse',points:[[1,1],[14,14]]},16,16).kind,'ellipse');
});

test('reference reads by session and ID, rejects corrupt images, and retains original bytes without selection', async () => {
  const bytes=makeViewerPng(16,16);const calls=[];
  const artifactService={async readArtifact(...args){calls.push(args);return {artifact:{artifact_kind:'image'},asset_data_url:'data:image/png;base64,'+bytes.toString('base64')}}};
  const nativeImage={createFromBuffer:()=>({isEmpty:()=>false,getSize:()=>({width:16,height:16})})};
  const result=await readEditReference({artifactService,sessionId:'one',artifactId:'image-one',nativeImage});
  assert.deepEqual(calls,[['one','image-one']]);assert.deepEqual(result.buffer,bytes);
  await assert.rejects(readEditReference({artifactService,sessionId:'one',artifactId:'../escape',nativeImage}));
  await assert.rejects(readEditReference({artifactService:{readArtifact:async()=>({artifact:{artifact_kind:'image'},asset_data_url:'data:image/png;base64,YQ=='})},sessionId:'one',artifactId:'image-one',nativeImage}));
});

test('a region edit sends the clean picture and a mask, and keeps the original outside it', async (t) => {
  const { fixture, FAMILY } = require('./helpers/image-generate-fixture');
  const { createImageGenerateTool } = require('../services/tools/builtin/image-generate-tool');
  const bytes = makeViewerPng(1024, 1024); const written = {};
  const image = (fill) => ({ isEmpty: () => false, getSize: () => ({ width: 1024, height: 1024 }), toBitmap: () => Buffer.alloc(1024 * 1024 * 4, fill) });
  const nativeImage = { createFromBuffer: (buffer) => image(buffer.equals(bytes) ? 17 : 99),
    createFromBitmap: (bitmap) => ({ toPNG: () => { written.last = Buffer.from(bitmap); return bytes; } }) };
  const fx = fixture(t, { readReference: (options) => readEditReference({ ...options, nativeImage }) });
  fx.paths.vision_projector = 'vision.gguf';
  fx.context.artifactService.readArtifact = async () => ({ artifact: { artifact_kind: 'image' }, asset_data_url: 'data:image/png;base64,' + bytes.toString('base64') });
  fx.dependencies.loadFamilies = () => ({ families: { test_family: { ...FAMILY, vision_flag: '--llm_vision' } } });
  const region = { kind: 'box', points: [[20, 20], [300, 300]] };
  const result = await createImageGenerateTool(fx.dependencies).execute({ ...fx.input, source_artifact_id: 'original', region }, fx.context);
  assert.equal(result.isError, false);
  assert.deepEqual(result.metadata.provenance.image_edit_region, region);
  assert.equal(result.metadata.provenance.image_edit_mode, 'masked');
  const argv = fx.calls.find(([name]) => name === 'run')[1].argv;
  const reference = argv[argv.indexOf('-r') + 1];
  assert.equal(argv[argv.indexOf('-i') + 1], reference, 'the init image is the clean reference');
  assert.equal(argv[argv.indexOf('--strength') + 1], '1');
  assert.match(argv[argv.indexOf('-p') + 1], /masked area/);
  assert.equal(fs.existsSync(argv[argv.indexOf('--mask') + 1]), false, 'temporary mask removed after settlement');
  const px = (x, y) => written.last[(y * 1024 + x) * 4];
  assert.equal(px(100, 100), 99, 'inside the region the render is kept');
  assert.equal(px(900, 900), 17, 'outside the region the original is kept');
});

// Chat attachments as edit sources: looked up in this session's own messages only.
const os = require('node:os');
const path = require('node:path');
const { resolveAttachmentImage } = require('../services/chat-image-file-actions');
const PASTED = 'image_0f8fad5b-d9cb-469f-a165-70867728950e';

function attachmentWorld(t, bytes, { sessionId = 'one', mimeType = 'image/png' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-edit-attach-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'pasted.bin');
  fs.writeFileSync(file, bytes);
  const messages = { [sessionId]: [{ role: 'user', content: 'clean this up', attachments: [
    { id: PASTED, kind: 'image', displayName: 'panel.png', mimeType, assetPath: file }] }] };
  const service = {
    sessionStore: { peekSessionMessages: (id) => messages[id] || [] },
    attachmentAssetStore: { resolveManagedAssetRealPath: (assetPath, { kind }) => (kind === 'image' && assetPath === file ? file : '') },
  };
  return { file, service, resolveAttachment: (id, attachmentId) => resolveAttachmentImage(service, id, attachmentId) };
}

// A JPEG header with a baseline frame (SOF0) of the given size: enough for the header gate.
function jpeg(width, height) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03]);
  head.writeUInt16BE(height, 7); head.writeUInt16BE(width, 9);
  return Buffer.concat([head, Buffer.alloc(16)]);
}
const decodable = (width, height, png = Buffer.from('converted')) => ({
  createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => png }) });

test('an attached PNG in this session is an edit source, used as stored', async (t) => {
  const bytes = makeViewerPng(16, 16);
  const world = attachmentWorld(t, bytes);
  const artifactService = { readArtifact: async () => { throw new Error('artifact store must not be read'); } };
  const result = await readEditReference({ artifactService, resolveAttachment: world.resolveAttachment,
    sessionId: 'one', artifactId: PASTED, nativeImage: decodable(16, 16) });
  assert.deepEqual(result.buffer, bytes);
  assert.equal(result.artifactId, PASTED);
  assert.deepEqual([result.width, result.height], [16, 16]);
});

test('an attached JPEG is re-encoded to PNG before the edit', async (t) => {
  const png = makeViewerPng(16, 16);
  const world = attachmentWorld(t, jpeg(16, 16), { mimeType: 'image/jpeg' });
  const result = await readEditReference({ resolveAttachment: world.resolveAttachment,
    sessionId: 'one', artifactId: PASTED, nativeImage: decodable(16, 16, png) });
  assert.deepEqual(result.buffer, png);
});

test('another session\'s attachment, a path and a non-image are refused', async (t) => {
  const world = attachmentWorld(t, makeViewerPng(16, 16));
  const read = (sessionId, artifactId) => readEditReference({ resolveAttachment: world.resolveAttachment,
    artifactService: { readArtifact: async () => null }, sessionId, artifactId, nativeImage: decodable(16, 16) });
  await assert.rejects(read('two', PASTED), /image_edit_source_invalid/);
  await assert.rejects(read('one', world.file), /image_edit_source_invalid/);
  await assert.rejects(read('one', 'image_not-attached'), /image_edit_source_invalid/);
});

test('oversized and undecodable attachments are refused with their own reasons', async (t) => {
  const big = attachmentWorld(t, makeViewerPng(2049, 2048));
  await assert.rejects(readEditReference({ resolveAttachment: big.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage: decodable(2049, 2048) }), /image_edit_source_oversized/);
  // A huge JPEG is refused from its header: nothing is decoded.
  const never = { createFromBuffer: () => { throw new Error('decoded'); } };
  const wide = attachmentWorld(t, jpeg(2049, 2048));
  await assert.rejects(readEditReference({ resolveAttachment: wide.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage: never }), /image_edit_source_oversized/);
  // A PNG the validator refuses (a bomb, a corrupt file) never falls through to a decode.
  const corrupt = makeViewerPng(16, 16); corrupt[corrupt.length - 5] ^= 0xff;
  const bad = attachmentWorld(t, corrupt);
  await assert.rejects(readEditReference({ resolveAttachment: bad.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage: never }), /image_edit_source_format/);
  const heavy = attachmentWorld(t, Buffer.alloc(10 * 1024 * 1024 + 1));
  await assert.rejects(readEditReference({ resolveAttachment: heavy.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage: decodable(16, 16) }), /image_edit_source_oversized/);
  const webp = attachmentWorld(t, Buffer.from('RIFF0000WEBPVP8 '));
  await assert.rejects(readEditReference({ resolveAttachment: webp.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage: never }), /image_edit_source_format/);
});

test('tool edits a pasted image by its attachment id and names format and size refusals', async (t) => {
  const { fixture, FAMILY, failed } = require('./helpers/image-generate-fixture');
  const { createImageGenerateTool } = require('../services/tools/builtin/image-generate-tool');
  const bytes = makeViewerPng(1024, 1024);
  let nativeImage = decodable(1024, 1024);
  const fx = fixture(t, { readReference: (options) => readEditReference({ ...options, nativeImage }) });
  const world = attachmentWorld(t, bytes, { sessionId: 'session-1' });
  Object.assign(fx.context.backendService, world.service);
  fx.paths.vision_projector = 'vision.gguf';
  fx.dependencies.loadFamilies = () => ({ families: { test_family: { ...FAMILY, vision_flag: '--llm_vision' } } });
  const tool = createImageGenerateTool(fx.dependencies);
  const result = await tool.execute({ ...fx.input, source_artifact_id: PASTED }, fx.context);
  assert.equal(result.isError, false);
  assert.equal(result.metadata.provenance.source_artifact_id, PASTED);
  assert.equal(fx.calls.find(([name]) => name === 'run')[1].argv.includes('-r'), true);

  fs.writeFileSync(world.file, Buffer.from('not an image'));
  const format = await tool.execute({ ...fx.input, source_artifact_id: PASTED }, fx.context);
  failed(format, 'image_edit_source_format');
  assert.match(format.content, /PNG or JPEG/);
  fs.writeFileSync(world.file, jpeg(4096, 4096));
  const oversized = await tool.execute({ ...fx.input, source_artifact_id: PASTED }, fx.context);
  failed(oversized, 'image_edit_source_oversized');
  assert.match(oversized.metadata.remediation, /1024x1024/);
  const elsewhere = await tool.execute({ ...fx.input, source_artifact_id: PASTED }, { ...fx.context, sessionId: 'session-2' });
  failed(elsewhere, 'image_edit_source_invalid');
});

// Fitting an attached image to a supported size (letterbox, never crop or stretch).
const { pickFitSize } = require('../services/image-edit-reference');
const SIZES = require('../config/sdcpp-families.json').families.qwen_image.resolutions;

test('fit size: closest aspect ratio, larger area on a tie, a supported size the model asked for wins', () => {
  assert.deepEqual(pickFitSize(1920, 1080, SIZES), { width: 1664, height: 928 });
  assert.deepEqual(pickFitSize(1080, 1920, SIZES), { width: 928, height: 1664 });
  assert.deepEqual(pickFitSize(800, 800, SIZES), { width: 1344, height: 1344 });
  assert.deepEqual(pickFitSize(1920, 1080, SIZES, { width: 1472, height: 1120 }), { width: 1472, height: 1120 });
  assert.deepEqual(pickFitSize(1920, 1080, SIZES, { width: 1000, height: 500 }), { width: 1664, height: 928 });
});

function fitter(width, height) {
  const drawn = [];
  return { drawn, nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width, height }),
      resize: (size) => ({ toBitmap: () => Buffer.alloc(size.width * size.height * 4, 7) }) }),
    createFromBitmap: (bitmap, size) => { drawn.push({ bitmap, size });
      return { getSize: () => size, toBitmap: () => Buffer.from(bitmap), toPNG: () => makeViewerPng(size.width, size.height) }; },
  } };
}
const pixel = (bitmap, width, x, y) => bitmap[(y * width + x) * 4];

test('a wide attachment is scaled into the closest size with white bars at the sides', async (t) => {
  const world = attachmentWorld(t, makeViewerPng(1920, 1080));
  const { drawn, nativeImage } = fitter(1920, 1080);
  const result = await readEditReference({ resolveAttachment: world.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage, sizes: SIZES });
  assert.deepEqual([result.width, result.height], [1664, 928]);
  assert.deepEqual(result.fitted, { from: { width: 1920, height: 1080 }, letterboxed: true });
  const { bitmap, size } = drawn[0];
  // 1920x1080 at 928/1080 is 1650x928, centred: 7 px of white each side, no rows lost.
  assert.equal(pixel(bitmap, size.width, 6, 400), 255);
  assert.equal(pixel(bitmap, size.width, 7, 0), 7);
  assert.equal(pixel(bitmap, size.width, 1656, 927), 7);
  assert.equal(pixel(bitmap, size.width, 1657, 400), 255);
});

test('a tall attachment is letterboxed top and bottom', async (t) => {
  const world = attachmentWorld(t, makeViewerPng(1000, 2000));
  const { drawn, nativeImage } = fitter(1000, 2000);
  const result = await readEditReference({ resolveAttachment: world.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage, sizes: SIZES });
  assert.deepEqual([result.width, result.height], [928, 1664]);
  const { bitmap, size } = drawn[0];
  // 1000x2000 at 1664/2000 is 832x1664: 48 px white each side.
  assert.equal(pixel(bitmap, size.width, 47, 800), 255);
  assert.equal(pixel(bitmap, size.width, 48, 800), 7);
});

test('an already supported attachment and a generated artifact are not fitted', async (t) => {
  const bytes = makeViewerPng(1024, 1024);
  const world = attachmentWorld(t, bytes);
  const { drawn, nativeImage } = fitter(1024, 1024);
  const same = await readEditReference({ resolveAttachment: world.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage, sizes: SIZES });
  assert.deepEqual(same.buffer, bytes); assert.equal(same.fitted, undefined); assert.equal(drawn.length, 0);
  const wide = makeViewerPng(1920, 1080);
  const artifactService = { readArtifact: async () => ({ artifact: { artifact_kind: 'image' },
    asset_data_url: `data:image/png;base64,${wide.toString('base64')}` }) };
  const generated = await readEditReference({ artifactService, sessionId: 'one', artifactId: 'artifact_file_one_x_1',
    nativeImage: fitter(1920, 1080).nativeImage, sizes: SIZES });
  assert.deepEqual([generated.width, generated.height], [1920, 1080]);
});

test('a region drawn on the original is moved onto the fitted picture', async (t) => {
  const world = attachmentWorld(t, makeViewerPng(1920, 1080));
  const { nativeImage } = fitter(1920, 1080);
  const result = await readEditReference({ resolveAttachment: world.resolveAttachment, sessionId: 'one',
    artifactId: PASTED, nativeImage, sizes: SIZES, region: { kind: 'box', points: [[0, 0], [960, 540]] } });
  assert.deepEqual(result.region, { kind: 'box', points: [[7, 0], [832, 464]] });
});

test('the tool edits an off-size paste at the fitted size and says so', async (t) => {
  const { fixture, FAMILY } = require('./helpers/image-generate-fixture');
  const { createImageGenerateTool } = require('../services/tools/builtin/image-generate-tool');
  const { nativeImage } = fitter(1920, 1080);
  const fx = fixture(t, { readReference: (options) => readEditReference({ ...options, nativeImage }) });
  Object.assign(fx.context.backendService, attachmentWorld(t, makeViewerPng(1920, 1080), { sessionId: 'session-1' }).service);
  fx.paths.vision_projector = 'vision.gguf';
  fx.dependencies.loadFamilies = () => ({ families: { test_family: { ...FAMILY, resolutions: SIZES, vision_flag: '--llm_vision' } } });
  const result = await createImageGenerateTool(fx.dependencies).execute({ ...fx.input, source_artifact_id: PASTED }, fx.context);
  assert.equal(result.isError, false);
  assert.match(result.content, /attached 1920x1080 image was scaled to fit 1664x928 .*nothing was cropped/);
  assert.equal(result.metadata.provenance.image_edit_fitted_from, '1920x1080');
  assert.deepEqual([result.metadata.provenance.width, result.metadata.provenance.height], [1664, 928]);
});

test('a chat that cannot store an artifact is refused before the GPU handoff, for a render and an edit', async (t) => {
  const { fixture } = require('./helpers/image-generate-fixture');
  for (const extra of [{}, { source_artifact_id: 'original' }]) {
    const fx = fixture(t);
    const probed = [];
    fx.context.artifactService.canStoreSessionArtifacts = (id) => { probed.push(id); return false; };
    const result = await fx.tool.execute({ ...fx.input, ...extra }, fx.context);
    assert.equal(result.isError, true);
    assert.equal(result.metadata.reason, 'image_artifact_unavailable');
    assert.match(result.content, /can't be saved in this chat/);
    assert.deepEqual(probed, ['session-1']);
    assert.deepEqual(fx.calls, [], 'no engine lookup, no suspend, no render');
  }
  const ok = fixture(t);
  ok.context.artifactService.canStoreSessionArtifacts = () => true;
  assert.equal((await ok.tool.execute(ok.input, ok.context)).isError, false);
});
