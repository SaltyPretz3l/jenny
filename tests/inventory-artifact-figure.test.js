'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const figure = require('../renderer/inventory/artifact-figure');

const HOSTILE = '<&"\'>';
const LABELS = Object.fromEntries(['viewAria', 'unavailable', 'copy', 'saveAs', 'reveal', 'panel', 'actions'].map((key) => [key, HOSTILE]));
const parse = (html) => new JSDOM(html).window.document;

test('generated figure escapes every value, carries one identity and keeps tools beside, not inside, the frame', () => {
  const html = figure.renderFigure({ callId: HOSTILE, artifactId: HOSTILE, sessionId: HOSTILE, imageKey: HOSTILE,
    title: HOSTILE, width: 1024, height: 768, src: HOSTILE, meta: HOSTILE, prompt: HOSTILE, labels: LABELS });
  assert.ok(!html.includes(HOSTILE));
  const doc = parse(html);
  assert.equal(doc.querySelector('figure').dataset.artifactCallId, HOSTILE);
  const img = doc.querySelector('img');
  assert.equal(img.dataset.invArtifactImageKey, HOSTILE);
  assert.equal(img.getAttribute('src'), HOSTILE);
  assert.equal(img.getAttribute('width'), '1024');
  assert.equal(doc.querySelector('.inv-artifact-figure-media').style.getPropertyValue('--inv-image-ratio').trim(), '1024 / 768');
  const frame = doc.querySelector('.inv-artifact-figure-frame');
  assert.deepEqual({ ...frame.dataset }, { imageViewerOpen: 'artifact', imageId: HOSTILE, sessionId: HOSTILE });
  assert.equal(frame.getAttribute('aria-label'), HOSTILE);
  const tools = [...doc.querySelectorAll('.inv-artifact-figure-actions button')];
  assert.deepEqual(tools.map((button) => button.dataset.imageAction), ['copy', 'save-as', 'reveal', 'panel']);
  for (const button of tools) {
    assert.equal(button.type, 'button');
    assert.deepEqual([button.dataset.imageKind, button.dataset.imageId, button.dataset.sessionId], ['artifact', HOSTILE, HOSTILE]);
    assert.equal(button.getAttribute('aria-label'), HOSTILE);
    assert.equal(button.title, HOSTILE);
    assert.equal(frame.contains(button), false);
  }
  assert.equal(doc.querySelector('.inv-artifact-figure-actions').getAttribute('role'), 'group');
});

test('generated figure omits bad dimensions and empty captions, and an id-less figure has no viewer or tools', () => {
  const doc = parse(figure.renderFigure({ width: -1, height: 1.5, state: 'unavailable', labels: LABELS }));
  const img = doc.querySelector('img');
  for (const name of ['src', 'width', 'height']) assert.equal(img.hasAttribute(name), false);
  assert.equal(doc.querySelector('figure').dataset.invArtifactImageState, 'unavailable');
  assert.equal(doc.querySelector('figcaption'), null);
  assert.equal(doc.querySelector('button'), null);
  assert.equal(doc.querySelector('.inv-artifact-figure-media').hasAttribute('style'), false);
});

test('attached and tool figures share the frame with Copy and Save as only, and degrade without an id', () => {
  const doc = parse(figure.renderSourceFigure({ kind: 'attachment', id: 'att-1', sessionId: '', src: 'file:///a.png', alt: 'cat.png', caption: 'cat.png', labels: LABELS }));
  assert.ok(doc.querySelector('figure').classList.contains('inv-artifact-figure--attachment'));
  assert.equal(doc.querySelector('.inv-artifact-figure-frame').dataset.imageViewerOpen, 'attachment');
  assert.deepEqual([...doc.querySelectorAll('[data-image-action]')].map((b) => `${b.dataset.imageAction}:${b.dataset.imageKind}:${b.dataset.imageId}`),
    ['copy:attachment:att-1', 'save-as:attachment:att-1']);
  assert.equal(doc.querySelector('.inv-artifact-figure-title').textContent, 'cat.png');
  const legacy = parse(figure.renderSourceFigure({ kind: 'tool', src: 'data:image/png;base64,AA==', alt: 'chart', labels: LABELS }));
  assert.ok(legacy.querySelector('figure').classList.contains('inv-artifact-figure--tool'));
  assert.equal(legacy.querySelector('button'), null);
  assert.equal(legacy.querySelector('img').getAttribute('alt'), 'chart');
});

test('row 143 S4: a source figure takes a viewer kind, no tools, a class, a split caption and a meta line; the defaults stay', () => {
  const plain = figure.renderSourceFigure({ kind: 'attachment', id: 'att-1', sessionId: '', src: 'file:///a.png', alt: 'cat.png', caption: 'cat.png', labels: LABELS });
  assert.deepEqual([...parse(plain).querySelectorAll('[data-image-action]')].map((b) => b.dataset.imageAction), ['copy', 'save-as'], 'an image keeps its copy and save-as tools');
  assert.equal(parse(plain).querySelector('.inv-artifact-figure-meta'), null);
  assert.equal(parse(plain).querySelector('.inv-artifact-figure-title').innerHTML, 'cat.png');
  assert.equal(parse(plain).querySelector('.inv-artifact-figure-frame').getAttribute('title'), LABELS.viewAria);
  const video = parse(figure.renderSourceFigure({
    kind: 'attachment', viewerKind: 'video', id: 'vid-1', sessionId: '', src: 'file:///a_s01.jpg', alt: 'a<b>.mp4', caption: 'a<b>.mp4',
    captionParts: ['a<b>', '.mp4'], meta: '0:08 · 8 stills, no sound', actions: [], className: 'inv-artifact-figure--video',
    labels: { ...LABELS, viewAria: 'View the 8 stills from a', viewTitle: 'View the 8 stills' },
  }));
  const frame = video.querySelector('.inv-artifact-figure-frame');
  assert.deepEqual([frame.dataset.imageViewerOpen, frame.dataset.imageId, frame.getAttribute('aria-label'), frame.getAttribute('title')], ['video', 'vid-1', 'View the 8 stills from a', 'View the 8 stills']);
  assert.deepEqual([...video.querySelector('figure').classList], ['inv-artifact-figure', 'inv-artifact-figure--attachment', 'inv-artifact-figure--video']);
  assert.equal(video.querySelector('.inv-artifact-figure-actions'), null, 'no tools');
  const title = video.querySelector('.inv-artifact-figure-title');
  assert.deepEqual([title.getAttribute('title'), title.textContent, video.querySelector('.attachment-name-stem').textContent, video.querySelector('.attachment-name-ext').textContent], ['a<b>.mp4', 'a<b>.mp4', 'a<b>', '.mp4']);
  assert.equal(video.querySelector('figcaption b'), null);
  assert.equal(video.querySelector('.inv-artifact-figure-title + .inv-artifact-figure-meta').textContent, '0:08 · 8 stills, no sound');
  const noExt = parse(figure.renderSourceFigure({ kind: 'attachment', id: 'v', sessionId: '', src: 'file:///a.jpg', alt: 'x', caption: 'clip', captionParts: ['clip', ''], labels: LABELS }));
  assert.equal(noExt.querySelector('.attachment-name-ext'), null);
});

test('pending figure reserves the image ratio, numeric strings included, and escapes its caption', () => {
  for (const [opts, ratio, size] of [[{}, null, ''], [{ width: 0, height: 768 }, null, ''],
    [{ width: 1024, height: 768 }, '--inv-image-ratio: 1024 / 768', '1024 × 768 · '], [{ width: '512', height: '512' }, '--inv-image-ratio: 512 / 512', '512 × 512 · ']]) {
    const html = figure.renderPendingFigure({ ...opts, callId: HOSTILE, title: HOSTILE, prompt: HOSTILE, labels: { phase: HOSTILE, stop: HOSTILE } });
    assert.ok(!html.includes(HOSTILE));
    const doc = parse(html);
    const pending = doc.querySelector('.inv-artifact-figures > .inv-artifact-figure--pending');
    assert.equal(pending.getAttribute('data-inv-image-render'), HOSTILE);
    assert.equal(pending.getAttribute('aria-busy'), 'true');
    // The finished figure's frame: the media carries the ratio the image will have.
    assert.equal(pending.querySelector('.inv-artifact-figure-media').getAttribute('style'), ratio);
    assert.equal(pending.querySelector('.inv-artifact-figure-title').textContent, HOSTILE);
    assert.equal(pending.querySelector('.inv-artifact-figure-meta').textContent, `${size}${HOSTILE}`);
    assert.equal(pending.querySelector('.inv-artifact-figure-phase').getAttribute('role'), 'status');
    assert.equal(pending.querySelector('.inv-artifact-figure-prompt').textContent, HOSTILE);
    assert.equal(pending.querySelector('[data-inv-image-cancel]').textContent, HOSTILE);
  }
  const bare = parse(figure.renderPendingFigure({ callId: 'c', labels: { phase: 'Starting', stop: 'Stop' } }));
  assert.equal(bare.querySelector('.inv-artifact-figure-title'), null);
  assert.equal(bare.querySelector('.inv-artifact-figure-prompt'), null);
});

test('the markdown reference opens the viewer through the shared image attributes', () => {
  const button = parse(figure.renderViewerButton({ sessionId: 's', artifactId: 'a"1', label: 'View image' })).querySelector('button');
  assert.deepEqual({ ...button.dataset }, { imageViewerOpen: 'artifact', imageId: 'a"1', sessionId: 's' });
});

test('generation details map provenance, drop empty values and render escaped rows for the panel', () => {
  const details = figure.generationDetails({ duration_ms: 65600, metadata: { provenance: {
    image_prompt: ' a <b>boat</b> ', image_negative_prompt: 'blur', seed: '42', steps: 28, cfg_scale: 2.5, family: 'qwen-image', quant: 'Q4_K_M' } } },
  { display_path: 'C:\\images\\boat.png' });
  assert.deepEqual(details, { prompt: 'a <b>boat</b>', negativePrompt: 'blur', seed: 42, steps: 28, cfgScale: 2.5,
    model: 'qwen-image · Q4_K_M', seconds: 66, fileName: 'boat.png' });
  assert.equal(figure.generationDetails({}, {}), null);
  // F9: a saved label wins over the opaque set id.
  assert.equal(figure.generationDetails({ metadata: { provenance: { model_set_id: 'set-9f2c', model_label: 'Qwen-Image · Q4_K_M',
    family: 'qwen-image', quant: 'Q4_K_M' } } }, {}).model, 'Qwen-Image · Q4_K_M');
  assert.equal(figure.generationDetails({ metadata: { provenance: { model_set_id: 'set-9f2c' } } }, {}).model, undefined);
  assert.deepEqual(figure.detailRows(details, '1024 × 1024').map(([label]) => label), ['Size', 'Seed', 'Steps', 'Model', 'Time', 'File']);
  assert.deepEqual(figure.detailRows({ seed: 0 }, ''), [['Seed', '0']]);
  assert.deepEqual(figure.detailRows({ type: 'JPEG', bytes: 421888, fileName: 'a.jpg' }, '10 × 10'),
    [['Size', '10 × 10'], ['Type', 'JPEG'], ['File size', '412 KB'], ['File', 'a.jpg']]);
  const fileSize = (bytes) => figure.detailRows({ bytes }, '').map((row) => row[1]).join();
  assert.equal(fileSize(512), '512 B');
  assert.equal(fileSize(8601), '8.4 KB');
  assert.equal(fileSize(1468006), '1.4 MB');
  assert.equal(fileSize(1024), '1.0 KB');
  assert.equal(fileSize(0), '', 'a zero, negative or non-numeric size is not shown');
  assert.equal(fileSize(-5), '');
  assert.equal(fileSize('big'), '');
  assert.deepEqual(figure.detailRows({ seed: 1, steps: 2, model: 'm', seconds: 3, bytes: 2048, type: 'PNG', fileName: 'f.png' }, '1 × 1').map(([label]) => label),
    ['Size', 'Type', 'Seed', 'Steps', 'Model', 'Time', 'File size', 'File']);
  const html = figure.renderDetails(details, '1024 × 1024');
  assert.ok(!html.includes('<b>'));
  const doc = parse(html);
  assert.equal(doc.querySelector('.inv-image-details-prompt').textContent, 'a <b>boat</b>');
  assert.equal(doc.querySelector('.inv-image-details-prompt--avoid').textContent, 'blur');
  assert.ok(doc.querySelector('[data-image-copy-prompt]').getAttribute('aria-label'));
  assert.equal(doc.querySelectorAll('dt').length, 6);
  assert.equal(figure.renderDetails(null, ''), '');
  assert.equal(parse(figure.renderDetails({ seed: 7 }, '')).querySelector('[data-image-copy-prompt]'), null);
});

// Pin to board (row 150 slice C5): a Pin tool beside the picture's other tools, only while the chat's pin entry says the flag is on.
test('a generated or tool picture gets a Pin tool after its others while the flag is on; an attached one and an id-less one do not', (t) => {
  const generated = () => figure.renderFigure({ callId: 'c', artifactId: 'a1', sessionId: 's1', imageKey: 'k', title: 't', labels: LABELS });
  const tool = () => figure.renderSourceFigure({ kind: 'tool', id: 'chart-1', sessionId: 's1', src: 'file:///a.png', alt: 'a', labels: LABELS });
  const attached = () => figure.renderSourceFigure({ kind: 'attachment', id: 'att-1', sessionId: 's1', src: 'file:///a.png', alt: 'a', labels: LABELS });
  const tools = (html) => [...parse(html).querySelectorAll('.inv-artifact-figure-actions button')].map((button) => button.dataset.imageAction);
  const before = [generated(), tool(), attached()];
  globalThis.rendererChatMessageActionBindings = { pinEnabled: () => false };
  t.after(() => { delete globalThis.rendererChatMessageActionBindings; });
  assert.deepEqual([generated(), tool(), attached()], before, 'flag off: byte-identical');
  assert.equal(before.some((html) => html.includes('data-image-action="pin"')), false);
  globalThis.rendererChatMessageActionBindings = { pinEnabled: () => true };
  assert.deepEqual(tools(generated()), ['copy', 'save-as', 'reveal', 'panel', 'pin']);
  assert.deepEqual(tools(tool()), ['copy', 'save-as', 'pin']);
  assert.deepEqual(tools(attached()), ['copy', 'save-as'], 'a user-attached picture has no resolver in the main process');
  const pin = parse(generated()).querySelector('button[data-image-action="pin"]');
  assert.deepEqual([pin.dataset.imageKind, pin.dataset.imageId, pin.dataset.sessionId], ['artifact', 'a1', 's1']);
  assert.deepEqual([pin.getAttribute('aria-label'), pin.title], ['Pin to board', 'Pin to board']);
  assert.ok(pin.querySelector('svg[aria-hidden="true"]'));
  assert.equal(parse(figure.renderFigure({ labels: LABELS })).querySelector('button'), null, 'an id-less figure has no tools');
});

// Merged from tests/inventory-artifact-figure-css.test.js (row 235 W4.6)
(() => {
  const assert = require('node:assert/strict');
  const test = require('node:test');
  const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

  // Scoped to the figure's own sheet.
  const css = loadCascade({ sheets: ['renderer/inventory/inventory-artifact-figure.css'] });
  const NARROW = '@container invfigure (max-width: 239px)';

  // Gate 2026-10-14 F13: a 112 px chart thumbnail was covered by its hover
  // cluster, so a click in the middle hit Copy instead of opening the viewer.
  test('a narrow figure moves its tools out from over the image', () => {
    assertDeclares(css, '.inv-artifact-figure:not(.inv-artifact-figure--attachment):not(.inv-artifact-figure--pending)', { container: 'invfigure / inline-size' });
    assert.ok(css.rulesMatching(() => true, { at: NARROW }).length > 0, 'the narrow-figure container query exists');
    assertDeclares(css, '.inv-artifact-figure-actions', { position: 'static', opacity: '1', 'pointer-events': 'auto' }, { at: NARROW });
    // Off the dark overlay the light icon colour would vanish on a light theme.
    assertDeclares(css, '.inv-artifact-figure-tool', { color: 'var(--text-muted)' }, { at: NARROW });
  });

  test('the narrow-figure overrides come after the base tool rules they override', () => {
    const narrow = css.rulesMatching(() => true, { at: '@container invfigure' });
    const base = css.rulesFor('.inv-artifact-figure-tool:focus-visible', { at: null });
    assert.ok(narrow.length > 0 && base.length > 0);
    assert.ok(Math.min(...narrow.map((rule) => rule.order)) > Math.max(...base.map((rule) => rule.order)));
  });

  test('attachments size to their content, so they never become an inline-size container', () => {
    const attachment = css.rulesFor('.inv-artifact-figure--attachment');
    assert.ok(attachment.length > 0);
    assert.deepEqual(attachment.flatMap((rule) => rule.declarations.map(([prop]) => prop)).filter((prop) => /container/.test(prop)), []);
  });
})();
