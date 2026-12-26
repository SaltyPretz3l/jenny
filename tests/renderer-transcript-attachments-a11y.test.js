'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTranscriptAttachmentsRenderer, createMessageAudioController } = require('../renderer/chat/renderer-transcript-attachments');
const { createTranscriptEventBindings } = require('../renderer/chat/renderer-chat-event-transcript-bindings');
const { JSDOM } = require('jsdom');

const escapeHtml = (value) => String(value == null ? '' : value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

test('image attachments use figure/caption semantics and reject unusable media sources', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const valid = renderer.renderMessageAttachments({
    id: 'm1',
    attachments: [{ kind: 'image', assetPath: 'C:\\managed\\image.png', displayName: 'Chart' }],
  });
  const figure = new JSDOM(valid).window.document.querySelector('figure.inv-artifact-figure--attachment');
  assert.equal(figure.querySelector('figcaption').textContent, 'Chart');
  assert.equal(figure.closest('.message-attachment-card'), null, 'an image has no card wrapper');
  assert.doesNotMatch(valid, /src=""/);

  const rejected = renderer.renderMessageAttachments({
    id: 'm2',
    attachments: [{ kind: 'image', assetPath: 'https://example.invalid/private.png', displayName: 'Private chart' }],
  });
  assert.match(rejected, /role="status"/);
  assert.match(rejected, /Image unavailable/);
  assert.doesNotMatch(rejected, /<img\b/);
  assert.doesNotMatch(rejected, /example\.invalid|private\.png/);
});

test('image attachments with an id are keyboard-operable image viewer buttons', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const html = [
    { id: 'att-1', kind: 'image', assetPath: '/managed/cat.png', displayName: 'Cat "1"' },
    { kind: 'image', assetPath: '/managed/legacy.png', displayName: 'Legacy' },
  ].map((attachment) => renderer.renderMessageAttachments({ id: 'm1', attachments: [attachment] })).join('');
  const [cat, legacy] = new JSDOM(html).window.document.querySelectorAll('figure.inv-artifact-figure');
  const frame = cat.querySelector('button.inv-artifact-figure-frame');
  assert.deepEqual([frame.getAttribute('aria-label'), frame.dataset.imageViewerOpen, frame.dataset.imageId, frame.dataset.sessionId],
    ['View Cat "1"', 'attachment', 'att-1', '']);
  assert.equal(frame.querySelector('img').getAttribute('src'), 'file:///managed/cat.png');
  assert.deepEqual([...cat.querySelectorAll('[data-image-action]')].map((tool) => [tool.dataset.imageAction, tool.dataset.imageKind, tool.getAttribute('aria-label')]),
    [['copy', 'attachment', 'Copy image'], ['save-as', 'attachment', 'Save as…']]);
  assert.equal(cat.querySelector('figcaption').textContent, 'Cat "1"');
  assert.equal(legacy.querySelector('button'), null, 'an attachment without an id stays a plain framed image');
  assert.equal(legacy.querySelector('img').getAttribute('src'), 'file:///managed/legacy.png');
});

test('audio attachments with rejected paths render a bounded placeholder', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const html = renderer.renderMessageAttachments({
    id: 'm3',
    attachments: [{ kind: 'audio', assetPath: '', displayName: 'Voice memo', sourceKind: 'assistant_tts' }],
  });
  assert.match(html, /Audio unavailable/);
  assert.doesNotMatch(html, /<audio\b/);
});

test('historical assistant audio renders as a standard audio attachment', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const html = renderer.renderMessageAttachments({
    id: 'm4',
    attachments: [{
      id: 'audio-1',
      kind: 'audio',
      assetPath: 'C:\\managed\\assistant-reply.wav',
      displayName: 'Assistant reply',
      sourceKind: 'assistant_tts',
      durationMs: 12000,
    }],
  });

  const doc = new JSDOM(html).window.document;
  assert.equal(doc.querySelector('.message-audio .message-file-name').textContent, 'Assistant reply');
  assert.equal(doc.querySelector('.message-audio [data-message-audio-meta]').textContent, 'voice attachment', 'a voice clip keeps its words');
  assert.equal(doc.querySelector('audio').hasAttribute('controls'), false, 'no browser controls');
  assert.equal(doc.querySelector('.message-attachment-audio'), null);
  assert.doesNotMatch(html, /data-assistant-tts|assistant-reply-audio/);
});

test('a skill is a quiet caption mark: the slash command, the skill named in its tooltip, no card and no control', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const html = renderer.renderMessageAttachments({
    id: 'm5',
    role: 'user',
    skill_invocation: { id: 'bundled/verify', name: 'Verifier <safe>', scope: 'bundled', command: 'verify <x>' },
    attachments: [],
  });
  const doc = new JSDOM(html).window.document;
  const mark = doc.querySelector('.message-attachments > .message-marks > .message-mark[data-message-mark="skill"]');
  assert.ok(mark);
  assert.equal(mark.getAttribute('title'), 'Sent with the Verifier <safe> skill');
  assert.equal(mark.querySelector('.message-mark-label').textContent, 'Skill: /verify <x>');
  assert.equal(mark.querySelector('.sr-only').textContent.trim(), 'Skill:', 'the screen reader hears what the mark is');
  assert.equal(mark.querySelector('svg').getAttribute('aria-hidden'), 'true');
  assert.doesNotMatch(html, /<script|<x>|<safe>/, 'every value is escaped');
  assert.doesNotMatch(html, /message-attachment-card|message-files|<button/);
  const byName = renderer.renderMessageAttachments({ role: 'user', skill_invocation: { id: 'a', name: 'tidy', scope: 'user', command: '' } });
  assert.match(byName, /<\/span>tidy<\/span>/, 'a skill with no command shows its plain name, no slash');
});

test('marks run skill, image, board on one line, above the files; nothing at all renders an empty string', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const html = renderer.renderMessageAttachments({
    role: 'user',
    board_id: 'board_not_named',
    image_prompt_pin: { seed: 1 },
    skill_invocation: { id: 'b/one', name: 'one-shot', scope: 'bundled', command: 'one-shot' },
    attachments: [{ id: 't1', kind: 'text', displayName: 'ci.log', extension: '.log', sizeBytes: 18 * 1024 }],
  });
  const root = new JSDOM(html).window.document.querySelector('.message-attachments');
  assert.deepEqual([...root.children].map((el) => el.className), ['message-marks', 'message-files']);
  assert.deepEqual([...root.querySelectorAll('.message-mark')].map((el) => el.dataset.messageMark), ['skill', 'image', 'board']);
  assert.equal(root.querySelector('[data-message-mark="image"] .message-mark-label').textContent, 'Drawn as written');
  assert.equal(root.querySelector('[data-message-mark="board"] .message-mark-label').textContent, 'From a board');
  assert.equal(renderer.renderMessageAttachments({ role: 'user', attachments: [] }), '');
  assert.equal(renderer.renderMessageAttachments({ role: 'assistant', image_prompt_pin: {}, board_id: 'board_x' }), '', 'only a user turn is marked');
});

test('a sent text file is a tile: name, type and size, "first part only" when cut; no remove and no open control', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const html = renderer.renderMessageAttachments({
    attachments: [
      { id: 't1', kind: 'text', displayName: 'ci-run-4182.log', extension: '.log', sizeBytes: 18 * 1024 },
      { id: 't2', kind: 'text', displayName: 'notes "<b>".markdown', extension: '.markdown', sizeBytes: 4300, truncated: true },
      { id: 't3', kind: 'text', displayName: 'README', sizeBytes: 0 },
    ],
  });
  const doc = new JSDOM(html).window.document;
  const tiles = [...doc.querySelectorAll('.message-files > .message-file')];
  assert.deepEqual(tiles.map((tile) => tile.querySelector('.message-file-meta').textContent),
    ['LOG · 18 KB', 'MARK · 4.2 KB · first part only', 'text attachment']);
  assert.equal(tiles[1].getAttribute('title'), 'notes "<b>".markdown', 'the full name is the tooltip');
  assert.equal(tiles[1].querySelector('.message-file-name').textContent, 'notes "<b>".markdown');
  assert.equal(tiles[0].querySelector('svg text').textContent, 'LOG');
  assert.equal(tiles[2].querySelector('svg text'), null, 'no type, no word on the icon');
  assert.equal(doc.querySelector('button, .message-attachment-card'), null);
});

test('attached and tool-output image buttons open the chat gallery at that image; a failed open is reported', async () => {
  const attachmentMarkup = createTranscriptAttachmentsRenderer({ escapeHtml }).renderMessageAttachments({
    attachments: [{ id: 'att-1', kind: 'image', assetPath: 'C:\\managed\\cat.png', displayName: 'Cat' }],
  });
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="chatTimeline">' + attachmentMarkup
    + '<button type="button" data-image-viewer-open="tool" data-image-id="chart-1" data-session-id="sess_other"><img></button>'
    + '</div></body></html>');
  const window = dom.window;
  const chatTimeline = window.document.getElementById('chatTimeline');
  const opens = [];
  const errors = [];
  let result = true;
  window.rendererImageViewerController = { open: async (target) => { opens.push(target); return result; } };
  const bindings = createTranscriptEventBindings({
    chatTimeline, state: {}, thinkingController: {},
    getSessionId: () => 'sess_pane',
    showComposerActionError: (error, title) => errors.push([error.message, title]),
  });
  bindings.bindTranscriptEvents((target, eventName, handler, options) => target.addEventListener(eventName, handler, options));
  const attachmentButton = chatTimeline.querySelector('[data-image-viewer-open="attachment"]');
  assert.equal(attachmentButton.getAttribute('aria-label'), 'View Cat');
  assert.ok(attachmentButton.querySelector('img.inv-artifact-figure-image'));
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  attachmentButton.querySelector('img').click();
  chatTimeline.querySelector('[data-image-viewer-open="tool"]').click();
  await settle();
  assert.deepEqual(opens, [
    { sessionId: 'sess_pane', select: { kind: 'attachment', id: 'att-1' }, contextNode: attachmentButton },
    { sessionId: 'sess_other', select: { kind: 'tool', id: 'chart-1' }, contextNode: chatTimeline.querySelector('[data-image-viewer-open="tool"]') },
  ]);
  assert.deepEqual(errors, []);

  result = false;
  attachmentButton.click();
  delete window.rendererImageViewerController;
  attachmentButton.click();
  await settle();
  assert.deepEqual(errors, [['Image unavailable', 'Artifact Action Failed'], ['Image unavailable', 'Artifact Action Failed']]);
});

test('an audio file says Jenny heard it and a microphone clip still reads as a voice attachment', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const meta = (attachment) => new JSDOM(renderer.renderMessageAttachments({
    id: 'm-audio-meta', attachments: [{ kind: 'audio', assetPath: 'C:\\managed\\clip.wav', displayName: 'Clip', ...attachment }],
  })).window.document.querySelector('[data-message-audio-meta]').textContent;
  assert.equal(meta({ sourceKind: 'file' }), 'Jenny heard all of it');
  assert.equal(meta({ sourceKind: 'file', durationMs: 83400 }), '1:23 · Jenny heard all of it');
  assert.equal(meta({ sourceKind: 'microphone' }), 'voice attachment');
  assert.equal(meta({ sourceKind: 'microphone', transcriptStatus: 'complete' }), 'voice attachment - transcript ready');
  assert.equal(meta({ sourceKind: 'microphone', transcriptStatus: 'error' }), 'voice attachment - transcript failed');
});

test('row 143 S4: a sent video is the file tile with its first still, which opens the viewer on the video', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const figure = (attachment) => new JSDOM(renderer.renderMessageAttachments({
    id: 'm-video', attachments: [{ id: 'vid-1', kind: 'video', assetPath: 'C:\\managed\\clip_s01.jpg', displayName: 'Trip <b>.mp4', ...attachment }],
  })).window.document;
  const doc = figure({ durationMs: 83000, stillCount: 6 });
  const frame = doc.querySelector('.message-video button.message-file-lead');
  assert.deepEqual([frame.dataset.imageViewerOpen, frame.dataset.imageId, frame.getAttribute('aria-label'), frame.getAttribute('title')],
    ['video', 'vid-1', 'View the 6 stills from Trip <b>.mp4', 'View the 6 stills']);
  assert.equal(frame.querySelector('img').getAttribute('src'), 'file:///C:/managed/clip_s01.jpg');
  assert.equal(doc.querySelector('[data-image-action]'), null, 'no copy or save-as on a video');
  assert.equal(doc.querySelector('.message-file-name').getAttribute('title'), 'Trip <b>.mp4');
  assert.deepEqual([doc.querySelector('.attachment-name-stem').textContent, doc.querySelector('.attachment-name-ext').textContent], ['Trip <b>', '.mp4']);
  assert.equal(doc.querySelector('.message-file-meta').textContent, '1:23 · Jenny saw 6 stills, no sound');
  assert.equal(doc.querySelector('.message-file b'), null, 'the name is escaped');
  assert.equal(figure({}).querySelector('.message-file-meta').textContent, 'Jenny saw 8 stills, no sound');
  assert.equal(figure({ durationMs: 8000 }).querySelector('.message-file-meta').textContent, '0:08 · Jenny saw 8 stills, no sound');
  const plain = figure({ id: '' });
  assert.equal(plain.querySelector('button'), null, 'a video without an id stays a plain framed still');

  const gone = renderer.renderMessageAttachments({ attachments: [{ id: 'v2', kind: 'video', assetPath: 'https://example.invalid/x_s01.jpg', displayName: 'x.mp4' }] });
  assert.match(gone, /message-attachment-card message-attachment-unavailable" role="status">Video unavailable</);
  assert.doesNotMatch(gone, /<img\b|example\.invalid/);
});

test('row 143 S4: sent tile names keep their extension in a span of their own; a name without one is all stem', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const doc = new JSDOM(renderer.renderMessageAttachments({
    attachments: [
      { id: 't1', kind: 'text', displayName: 'ci-run-4182.log', extension: '.log', sizeBytes: 100 },
      { id: 't2', kind: 'text', displayName: 'README', sizeBytes: 100 },
      { kind: 'audio', sourceKind: 'file', displayName: 'a <i>b</i>.m4a', assetPath: '/managed/a.wav' },
    ],
  })).window.document;
  const names = [...doc.querySelectorAll('.message-file-name')];
  assert.deepEqual(names.map((el) => [el.querySelector('.attachment-name-stem').textContent, el.querySelector('.attachment-name-ext')?.textContent ?? null, el.textContent, el.getAttribute('dir')]),
    [['ci-run-4182', '.log', 'ci-run-4182.log', 'auto'], ['README', null, 'README', 'auto'], ['a <i>b</i>', '.m4a', 'a <i>b</i>.m4a', 'auto']]);
  assert.equal(names[2].getAttribute('title'), 'a <i>b</i>.m4a');
  assert.equal(doc.querySelector('.message-file-name i'), null);
});

test('row 275: two or more pictures are one block; past four, +N shows the rest in place and a re-render keeps them', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const pictures = (count) => Array.from({ length: count }, (_, index) => ({ id: `image_${index}`, kind: 'image', assetPath: `C:\\m\\${index}.png`, displayName: `Picture ${index + 1} <b>` }));
  const render = (count) => renderer.renderMessageAttachments({ id: `m-block-${count}`, attachments: [...pictures(count), { id: 't', kind: 'text', displayName: 'a.txt', sizeBytes: 9 }] });
  const window = new JSDOM(`<div id="t">${render(3)}${render(8)}</div>`).window;
  const [three, eight] = window.document.querySelectorAll('.message-pictures');
  assert.equal(three.querySelector('[data-message-pictures-more]'), null);
  assert.equal(window.document.querySelectorAll('.message-files .message-file').length, 2, 'the text file stays a tile');
  const more = eight.querySelector('[data-message-pictures-more]');
  assert.deepEqual([more.textContent, more.getAttribute('aria-label'), more.previousElementSibling.dataset.imageId, eight.dataset.expanded], ['+4', 'Show 4 more pictures', 'image_3', 'false']);
  assert.equal(eight.querySelector('.message-picture').getAttribute('aria-label'), 'View Picture 1 <b>');
  assert.equal(createMessageAudioController().handleClick({ target: more }), true);
  assert.equal(eight.dataset.expanded, 'true');
  assert.equal(window.document.activeElement.dataset.imageId, 'image_4', 'focus moves to the first picture it revealed');
  const again = new JSDOM(render(8)).window.document;
  assert.deepEqual([again.querySelector('.message-pictures').dataset.expanded, again.querySelector('[data-message-pictures-more]')], ['true', null]);
});

test('row 143 S4: a sent audio file is a tile with Jenny\'s own play button and what Jenny got of it', () => {
  const renderer = createTranscriptAttachmentsRenderer({ escapeHtml });
  const doc = new JSDOM(renderer.renderMessageAttachments({
    id: 'm-audio-red',
    attachments: [{ kind: 'audio', sourceKind: 'file', displayName: 'voice-note.m4a', durationMs: 42000, assetPath: 'C:\\managed\\a.wav' }],
  })).window.document;
  const tile = doc.querySelector('.message-audio');
  assert.ok(tile, 'the audio is a .message-audio tile');
  assert.equal(tile.querySelector('button.message-media-play').getAttribute('aria-label'), 'Play voice-note.m4a');
  assert.equal(tile.querySelector('[data-message-audio-meta]').textContent, '0:42 · Jenny heard all of it');
});

// jsdom has no media playback: give each <audio> a small state machine and fire the media events ourselves.
function audioTimeline(attachments, { wire = true } = {}) {
  const markup = createTranscriptAttachmentsRenderer({ escapeHtml }).renderMessageAttachments({ attachments });
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="chatTimeline">${markup}</div></body></html>`);
  const { window } = dom;
  const states = new WeakMap();
  const stateOf = (el) => { if (!states.has(el)) states.set(el, { paused: true, currentTime: 0, duration: NaN }); return states.get(el); };
  const proto = window.HTMLMediaElement.prototype;
  Object.defineProperty(proto, 'paused', { configurable: true, get() { return stateOf(this).paused; } });
  Object.defineProperty(proto, 'currentTime', { configurable: true, get() { return stateOf(this).currentTime; }, set(value) { stateOf(this).currentTime = value; } });
  Object.defineProperty(proto, 'duration', { configurable: true, get() { return stateOf(this).duration; } });
  const calls = [];
  proto.play = function play() { calls.push(['play', this.getAttribute('src')]); stateOf(this).paused = false; this.dispatchEvent(new window.Event('play')); return Promise.resolve(); };
  proto.pause = function pause() { calls.push(['pause', this.getAttribute('src')]); stateOf(this).paused = true; this.dispatchEvent(new window.Event('pause')); };
  const timeline = window.document.getElementById('chatTimeline');
  const controller = createMessageAudioController();
  const tiles = [...timeline.querySelectorAll('.message-audio')];
  const tile = (index) => ({
    el: tiles[index],
    audio: tiles[index].querySelector('audio'),
    play: tiles[index].querySelector('[data-message-audio-play]'),
    track: tiles[index].querySelector('[data-message-audio-seek]'),
    meta: tiles[index].querySelector('[data-message-audio-meta]'),
    fill: tiles[index].querySelector('.message-audio-fill'),
    state: stateOf(tiles[index].querySelector('audio')),
  });
  const click = (target, init) => {
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  // The bindings hand each event to the controller first; mirror that with the same delegated listeners.
  if (wire) {
    timeline.addEventListener('click', (event) => { controller.handleClick(event); });
    timeline.addEventListener('keydown', (event) => { controller.handleKeydown(event); });
  }
  const key = (target, name) => {
    const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };
  return { window, timeline, controller, tile, calls, click, key, fire: (audio, name) => audio.dispatchEvent(new window.Event(name)) };
}
const AUDIO_FILE = (name, extra) => ({ kind: 'audio', sourceKind: 'file', displayName: name, assetPath: `C:\\managed\\${name}.wav`, durationMs: 42000, ...extra });

test('row 143 S4: the play button toggles its clip and the tile follows the media events', () => {
  const h = audioTimeline([AUDIO_FILE('a')]);
  const a = h.tile(0);
  assert.equal(a.el.dataset.audioState, 'paused');
  assert.equal(a.audio.hasAttribute('hidden'), true);
  assert.equal(a.el.getAttribute('title'), 'a · plays the copy Jenny sent to the model');
  h.click(a.play);
  assert.equal(a.state.paused, false);
  assert.equal(a.el.dataset.audioState, 'playing');
  assert.equal(a.play.getAttribute('aria-label'), 'Pause a');
  assert.match(a.play.innerHTML, /M5 3\.5h2v9H5z/, 'the pause icon');
  a.state.currentTime = 13.4;
  h.fire(a.audio, 'timeupdate');
  assert.equal(a.meta.textContent, '0:13 / 0:42');
  assert.equal(parseFloat(a.fill.style.getPropertyValue('inline-size')), 31.9);
  assert.deepEqual([a.track.getAttribute('aria-valuenow'), a.track.getAttribute('aria-valuetext')], ['13', '0:13 of 0:42']);
  h.click(a.play);
  assert.equal(a.el.dataset.audioState, 'paused');
  assert.equal(a.play.getAttribute('aria-label'), 'Play a');
  assert.equal(a.meta.textContent, '0:13 / 0:42', 'paused mid-way keeps the position');
  a.state.currentTime = 42;
  h.fire(a.audio, 'ended');
  assert.equal(a.state.currentTime, 0, 'the clip rewinds at the end');
  assert.equal(a.meta.textContent, '0:42 · Jenny heard all of it', 'the end returns to the stopped meta');
  assert.equal(parseFloat(a.fill.style.getPropertyValue('inline-size')), 0);
});

test('row 143 S4: starting one clip pauses the other; a voice clip returns to its own words', () => {
  const h = audioTimeline([AUDIO_FILE('a'), { ...AUDIO_FILE('b'), sourceKind: 'microphone', transcriptStatus: 'complete' }]);
  const [a, b] = [h.tile(0), h.tile(1)];
  h.click(a.play);
  h.click(b.play);
  assert.equal(a.state.paused, true);
  assert.equal(a.el.dataset.audioState, 'paused');
  assert.equal(b.el.dataset.audioState, 'playing');
  assert.equal(b.meta.textContent, '0:00 / 0:42');
  b.state.currentTime = 42;
  h.fire(b.audio, 'ended');
  assert.equal(b.meta.textContent, 'voice attachment - transcript ready');
});

test('row 143 S4: the seek line jumps on a click and moves 5 seconds, to the start and to the end on keys', () => {
  const h = audioTimeline([AUDIO_FILE('a')]);
  const a = h.tile(0);
  a.track.getBoundingClientRect = () => ({ left: 100, width: 200, top: 0, height: 3 });
  h.click(a.track.querySelector('.message-audio-fill'), { clientX: 200 });
  assert.equal(a.state.currentTime, 21, 'half way along the line is half way along the clip');
  assert.equal(a.meta.textContent, '0:21 / 0:42');
  assert.equal(a.state.paused, true, 'a seek does not start playback');
  assert.equal(h.key(a.track, 'ArrowRight').defaultPrevented, true);
  assert.equal(a.state.currentTime, 26);
  h.key(a.track, 'ArrowLeft');
  h.key(a.track, 'ArrowLeft');
  assert.equal(a.state.currentTime, 16);
  h.key(a.track, 'End');
  assert.equal(a.state.currentTime, 42);
  h.key(a.track, 'ArrowRight');
  assert.equal(a.state.currentTime, 42, 'clamped at the end');
  h.key(a.track, 'Home');
  h.key(a.track, 'ArrowLeft');
  assert.equal(a.state.currentTime, 0, 'clamped at the start');
  assert.equal(h.key(a.play, 'Enter').defaultPrevented, false, 'Enter on the button is the native activation');
  assert.equal(a.track.getAttribute('aria-valuenow'), '0');
});

test('row 143 S4: a clip without a stored length takes it from the element once it loads', () => {
  const h = audioTimeline([AUDIO_FILE('a', { durationMs: undefined })]);
  const a = h.tile(0);
  assert.equal(a.meta.textContent, 'Jenny heard all of it');
  assert.equal(a.track.getAttribute('aria-valuemax'), '0');
  h.click(a.play);
  a.state.duration = 30.2;
  a.state.currentTime = 15;
  h.fire(a.audio, 'loadedmetadata');
  assert.equal(a.track.getAttribute('aria-valuemax'), '30');
  assert.equal(a.meta.textContent, '0:15 / 0:30');
  h.click(a.play);
  h.fire(a.audio, 'pause');
  a.state.currentTime = 0;
  h.fire(a.audio, 'timeupdate');
  assert.equal(a.meta.textContent, 'Jenny heard all of it', 'back at the start shows the stopped meta');
});

test('row 143 S4: a re-rendered tile stops its clip on the next event, and dispose pauses everything', () => {
  const h = audioTimeline([AUDIO_FILE('a'), AUDIO_FILE('b')]);
  const [a, b] = [h.tile(0), h.tile(1)];
  h.click(a.play);
  a.el.remove();
  assert.equal(a.state.paused, false);
  h.fire(a.audio, 'timeupdate');
  assert.equal(a.state.paused, true, 'a removed tile stops at its clip\'s next event, with no click needed');
  h.click(b.play);
  assert.equal(a.state.paused, true, 'the removed tile stopped when the next handler ran');
  h.fire(a.audio, 'play');
  assert.equal(h.controller.handleClick({ target: h.timeline }), false, 'a click elsewhere is not handled');
  h.controller.dispose();
  assert.equal(b.state.paused, true, 'dispose pauses what it started');
  b.state.currentTime = 9;
  h.fire(b.audio, 'timeupdate');
  assert.equal(b.meta.textContent, '0:42 · Jenny heard all of it', 'a disposed controller no longer listens to the clip');
});

test('row 143 S4: the transcript bindings hand clicks and keys to the audio controller and dispose it with them', () => {
  const h = audioTimeline([AUDIO_FILE('a')], { wire: false });
  const a = h.tile(0);
  const bindings = createTranscriptEventBindings({
    chatTimeline: h.timeline, state: {}, thinkingController: {}, getSessionId: () => 's1', showComposerActionError() {},
  });
  bindings.bindTranscriptEvents((target, eventName, handler, options) => target.addEventListener(eventName, handler, options));
  h.click(a.play);
  assert.equal(a.state.paused, false, 'a click on the play button reaches the controller');
  h.key(a.track, 'End');
  assert.equal(a.state.currentTime, 42, 'a key on the seek line reaches the controller');
  bindings.dispose();
  assert.equal(a.state.paused, true, 'disposing the bindings pauses the clip');
});
