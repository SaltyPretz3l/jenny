'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createSidebarController } = require('../renderer/shell/renderer-sidebar-utils');

test('W4-57-F12: pending audio attachments render neutral filename and duration metadata', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + '<main id="chatView"></main>'
    + '<div id="attachmentTray"></div>'
    + '<div id="attachmentNotice"></div>'
    + '</body></html>');
  const documentRef = dom.window.document;
  const attachmentTray = documentRef.getElementById('attachmentTray');
  const controller = createSidebarController({
    state: {
      attachments: {
        queued: [{
          id: 'audio-1',
          kind: 'audio',
          displayName: 'meeting-note.wav',
          durationMs: 12000,
          sourceKind: 'microphone',
          transcriptStatus: 'pending',
        }],
        dragDepth: 0,
      },
    },
    dom: {
      chatView: documentRef.getElementById('chatView'),
      attachmentTray,
      attachmentNotice: documentRef.getElementById('attachmentNotice'),
    },
    callbacks: {
      escapeHtml: (value) => String(value == null ? '' : value),
    },
  });

  controller.renderAttachmentTray();

  assert.equal(attachmentTray.querySelector('.composer-attachment--audio .composer-attachment-name').textContent, 'meeting-note.wav');
  assert.equal(attachmentTray.querySelector('.composer-attachment-meta').textContent, '0:12 · Jenny hears all of it');
  assert.equal(attachmentTray.querySelector('.composer-attachment-remove').getAttribute('title'), 'Remove attachment');
  assert.doesNotMatch(attachmentTray.textContent, /transcrib|transcript|voice/i);
});

// W3 review P3: with one pane, pane 0's tray reads the skill as its own session's, so a session
// switch drops a skill attached in another chat (the pre-split behaviour), instead of keeping it.
test('one pane: a pending skill from another session is dropped when the tray renders', () => {
  const previous = { visibility: globalThis.rendererPaneVisibilityUtils, skills: globalThis.rendererComposerV2State };
  globalThis.rendererPaneVisibilityUtils = require('../renderer/chat/renderer-pane-visibility-utils');
  globalThis.rendererComposerV2State = require('../renderer/chat/renderer-composer-v2-state');
  try {
    const dom = new JSDOM('<!DOCTYPE html><html><body><main id="chatView"></main><div id="attachmentTray"></div><div id="attachmentNotice"></div></body></html>');
    const documentRef = dom.window.document;
    const state = { ui: {}, currentSessionId: 'session-a', attachments: { queued: [], dragDepth: 0 } };
    const skills = globalThis.rendererComposerV2State;
    skills.setPendingSkillInvocation(state, { id: 'skill-1', name: 'Research', command: 'research' });
    const controller = createSidebarController({
      state,
      dom: { chatView: documentRef.getElementById('chatView'), attachmentTray: documentRef.getElementById('attachmentTray'), attachmentNotice: documentRef.getElementById('attachmentNotice') },
      callbacks: { escapeHtml: (value) => String(value == null ? '' : value) },
    });
    state.currentSessionId = 'session-b';
    controller.renderAttachmentTray();
    assert.equal(skills.peekPendingSkillInvocation(state, 'session-a'), null, 'the switch dropped the skill');
    state.currentSessionId = 'session-a';
    controller.renderAttachmentTray();
    assert.equal(documentRef.getElementById('attachmentTray').querySelector('[data-inv-chip="attached-skill"]'), null, 'no chip on return');
  } finally {
    globalThis.rendererPaneVisibilityUtils = previous.visibility;
    globalThis.rendererComposerV2State = previous.skills;
  }
});

// Row 153: the composer's attachment items inside the composer.
function trayRig(stateOverrides = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><main id="chatView"></main><div id="attachmentTray" class="attachment-tray hidden"></div><div id="attachmentNotice"></div></body></html>');
  const documentRef = dom.window.document;
  const state = { ui: {}, currentSessionId: 'session-a', attachments: { queued: [], dragDepth: 0 }, ...stateOverrides };
  const tray = documentRef.getElementById('attachmentTray');
  const controller = createSidebarController({
    state,
    dom: { chatView: documentRef.getElementById('chatView'), attachmentTray: tray, attachmentNotice: documentRef.getElementById('attachmentNotice') },
    callbacks: { escapeHtml: (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') },
  });
  return { state, tray, controller };
}

const image = (index, extra = {}) => ({ id: `img-${index}`, kind: 'image', displayName: `shot-${index}.png`, assetPath: `C:/a/shot-${index}.png`, sourceKind: 'capture', width: 800, height: 600, ...extra });
const file = (index, extra = {}) => ({ id: `file-${index}`, kind: 'file', displayName: `notes-${index}.markdown`, sizeBytes: 3 * 1024 * 1024 + 1, ...extra });

const visionGate = require('../renderer/chat/renderer-composer-vision-gate');
function withFit(t) {
  const before = globalThis.rendererComposerVisionGate;
  globalThis.rendererComposerVisionGate = visionGate;
  t.after(() => { globalThis.rendererComposerVisionGate = before; });
}

test('row 275: pictures are one row, those there is no room for marked, with the reason and both ways out under them', (t) => {
  withFit(t);
  const { state, tray, controller } = trayRig({ status: { model: 'Vision', effective_context_length: 5300 } });
  state.attachments.queued = [image(1), file(1), image(2), image(3), image(4), image(5)];
  controller.renderAttachmentTray();
  const over = [...tray.querySelectorAll('.composer-attachment--over')].map((node) => node.dataset.attachmentId);
  assert.deepEqual(over, ['img-5'], 'the fifth image in queue order, not the file');
  assert.match(tray.querySelector('[data-attachment-id="img-5"] .composer-attachment-thumb').title, /no room for this one$/);
  assert.equal(tray.querySelectorAll('.composer-pictures > .composer-attachment--image').length, 5);
  assert.equal(tray.querySelector('.composer-pictures + .composer-attachment--file').dataset.attachmentId, 'file-1');
  const line = tray.querySelector('.composer-picture-line');
  assert.match(line.textContent, /^4 of 5 fit\. Vision has room for about 3\.5k tokens here\./);
  assert.deepEqual([...line.querySelectorAll('[data-attachment-fit]')].map((node) => node.textContent), ['Make them smaller', 'Remove 1']);
  state.attachments.queued = [image(1), image(2)];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-picture-line').textContent, '2 pictures · about 1.6k of 5.3k tokensClear all');
  state.attachments.queued = [image(1)];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-picture-line'), null, 'one picture needs no line');
  state.attachments.queued = [image(1), file(1), image(2), image(3), image(4), image(5)];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('[data-attachment-id="img-4"] .composer-attachment-thumb').title, 'shot-4.png · Screen capture · 800 × 600');
});

test('row 279: a picture has a Mark up pencil when the app can, one that stays on a marked-up picture; each redraw settles', (t) => {
  t.after(() => { delete globalThis.rendererPictureMarkupController; });
  let settled = 0;
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [image(1), image(2), file(1)];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment-markup'), null);
  globalThis.rendererPictureMarkupController = { available: () => true, isMarked: (id) => id === 'img-3', settle: () => { settled += 1; } };
  state.attachments.queued = [image(1), image(3), file(1)];
  controller.renderAttachmentTray();
  assert.deepEqual([...tray.querySelectorAll('[data-attachment-markup]')].map((node) => [node.dataset.attachmentMarkup, node.dataset.changed, node.title]),
    [['img-1', 'false', 'Mark up'], ['img-3', 'true', 'Marked up. Change it']]);
  controller.renderAttachmentTray();
  assert.equal(settled, 2);
});

test('row 153: file meta names the type and size; a long extension falls back to File; truncated says so', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [file(1), file(2, { displayName: 'build.log', sizeBytes: 200, truncated: true }), file(3, { displayName: 'README' })];
  controller.renderAttachmentTray();
  const metas = [...tray.querySelectorAll('.composer-attachment-meta')].map((node) => node.textContent);
  assert.deepEqual(metas, ['File · 3.0 MB', 'LOG · 200 B · first part only', 'File · 3.0 MB']);
});

test('row 153: Clear all appears from three items; at the cap it follows "{count} of {max}"', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [file(1), file(2)];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('[data-attachment-clear]'), null);
  state.attachments.queued = [file(1), file(2), file(3)];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment-tail [data-attachment-clear]').textContent, 'Clear all');
  assert.equal(tray.querySelector('.composer-attachment-count'), null);
  state.attachments.queued = Array.from({ length: 20 }, (_, index) => file(index));
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment-count').textContent, '20 of 20');
});

test('row 153: placeholders render for the live session only, after the items; a drag keeps an empty tray hidden', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.dragDepth = 1;
  controller.renderAttachmentTray();
  assert.equal(tray.classList.contains('hidden'), true, 'the drop hint is CSS on the pane; the tray takes no space');
  state.attachments.dragDepth = 0;
  state.attachments.queued = [image(1)];
  state.attachmentPending = [
    { operationId: 'op-1', sessionId: 'session-a', kind: 'image', name: 'Pasted Image.png' },
    { operationId: 'op-2', sessionId: 'session-a', kind: 'file', name: 'notes.md' },
    { operationId: 'op-3', sessionId: 'session-other', kind: 'file', name: 'elsewhere.md' },
  ];
  controller.renderAttachmentTray();
  const items = [...tray.querySelectorAll('.composer-attachment')].map((node) => node.dataset.attachmentId || node.getAttribute('aria-label') || node.querySelector('.sr-only')?.textContent);
  assert.deepEqual(items, ['img-1', 'Preparing Pasted Image.png', 'Preparing notes.md']);
  assert.equal(tray.querySelector('.composer-attachment--pending .composer-attachment-meta').textContent, 'Preparing…');
  assert.equal(tray.querySelector('[data-attachment-clear]'), null, 'placeholders do not count towards Clear all');
});

test('row 153: pane 0 never rewrites unchanged markup, and a drag never rewrites it at all', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [image(1)];
  let writes = 0;
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object.getPrototypeOf(tray)), 'innerHTML')
    || Object.getOwnPropertyDescriptor(tray.ownerDocument.defaultView.Element.prototype, 'innerHTML');
  Object.defineProperty(tray, 'innerHTML', { get() { return descriptor.get.call(this); }, set(value) { writes += 1; descriptor.set.call(this, value); } });
  controller.renderAttachmentTray();
  assert.equal(writes, 1);
  for (let index = 0; index < 20; index += 1) {
    state.attachments.dragDepth = index % 2;
    controller.renderAttachmentTray();
  }
  assert.equal(writes, 1, 'drag enter and leave only toggle chat-drop-active');
  assert.equal(tray.ownerDocument.getElementById('chatView').classList.contains('chat-drop-active'), true);
});

test('row 153: a session switch with an identical tray still re-renders it (its chip listeners name the session)', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [file(1)];
  controller.renderAttachmentTray();
  const first = tray.firstElementChild;
  controller.renderAttachmentTray();
  assert.equal(tray.firstElementChild, first, 'same session, same markup: kept');
  state.currentSessionId = 'session-b';
  controller.renderAttachmentTray();
  assert.notEqual(tray.firstElementChild, first, 'another session: rebuilt');
});

test('audio without a duration still says what Jenny gets', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [{ id: 'a1', kind: 'audio', displayName: 'memo.wav' }];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment-meta').textContent, 'Jenny hears all of it');
});

// Row 143 S4: the gate's blocked kinds grey the matching tiles and repaint the tray when the model changes.
const BLOCK_AUDIO = { kinds: ['audio'], reasons: { audio: "Qwen4 can't listen to audio. Switch to a model that can or remove the clip." } };

test('row 143 S4: switching the model blocks, unblocks and blocks the audio tile again', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [{ id: 'a1', kind: 'audio', displayName: 'memo.wav', durationMs: 4000 }];
  state.ui.composerMediaBlock = null;
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment--blocked'), null);
  state.ui.composerMediaBlock = BLOCK_AUDIO;
  controller.renderAttachmentTray();
  const tile = tray.querySelector('[data-attachment-id="a1"]');
  assert.equal(tile.classList.contains('composer-attachment--blocked'), true);
  assert.equal(tile.getAttribute('title'), BLOCK_AUDIO.reasons.audio);
  state.ui.composerMediaBlock = null;
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment--blocked'), null);
  assert.equal(tray.querySelector('[data-attachment-id="a1"]').hasAttribute('title'), false);
  state.ui.composerMediaBlock = { kinds: ['audio'], reasons: { audio: 'Other model can\'t listen.' } };
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('[data-attachment-id="a1"]').getAttribute('title'), 'Other model can\'t listen.', 'a changed reason alone repaints');
});

const video = (index, extra = {}) => ({ id: `vid-${index}`, kind: 'video', displayName: `clip-${index}.mp4`, mimeType: 'video/mp4', durationMs: 83000, stillCount: 8, assetPath: `C:/a/clip-${index}-s01.jpg`, ...extra });
const NO_VIDEO = { kinds: ['video'], reasons: { video: "Qwen4 can't see video stills. Switch to a vision model or remove the video." } };

test('row 143 S4: a video is a poster tile reading what Jenny sees of it', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [video(1), video(2, { durationMs: 0, stillCount: undefined, displayName: 'nodur.mp4' })];
  controller.renderAttachmentTray();
  const tiles = tray.querySelectorAll('.composer-attachment--video');
  assert.equal(tiles.length, 2);
  assert.equal(tray.querySelector('.composer-attachment--file'), null);
  assert.equal(tiles[0].querySelector('.composer-attachment-meta').textContent, '1:23 · 8 stills, no sound');
  assert.equal(tiles[1].querySelector('.composer-attachment-meta').textContent, '8 stills, no sound', 'no duration, no stillCount: 8');
  assert.equal(tiles[0].querySelector('.composer-attachment-poster img').getAttribute('src'), 'file:///C:/a/clip-1-s01.jpg');
  assert.equal(tiles[0].getAttribute('title'), 'clip-1.mp4 · Jenny sends 8 stills from this video. Its sound is not sent.');
  state.attachments.queued = [video(3, { stillCount: 12 })];
  controller.renderAttachmentTray();
  assert.equal(tray.querySelector('.composer-attachment-meta').textContent, '1:23 · 12 stills, no sound');
  assert.match(tray.querySelector('.composer-attachment--video').title, /sends 12 stills/);
});

test('row 143 S4: a video without a first still shows the file icon, and a poster that fails to load falls back to it', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [video(1, { assetPath: '' }), video(2)];
  controller.renderAttachmentTray();
  const bare = tray.querySelector('[data-attachment-id="vid-1"]');
  assert.equal(bare.querySelector('.composer-attachment-poster'), null);
  assert.match(bare.querySelector('.composer-attachment-icon').innerHTML, />MP4</);
  const tile = tray.querySelector('[data-attachment-id="vid-2"]');
  tile.querySelector('.composer-attachment-poster img').dispatchEvent(new tray.ownerDocument.defaultView.Event('error'));
  assert.equal(tile.querySelector('.composer-attachment-poster'), null);
  assert.match(tile.querySelector('.composer-attachment-icon').innerHTML, />MP4</);
  assert.equal(tile.querySelector('.composer-attachment-name').textContent, 'clip-2.mp4');
});

test('row 143 S4: a pane tray takes its own block and falls back to the icon on a failed poster', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><main id="chatView"></main><div id="attachmentTray"></div><div id="attachmentNotice"></div><div id="paneTray"></div></body></html>');
  const doc = dom.window.document;
  const { controller } = trayRig();
  const paneTray = doc.getElementById('paneTray');
  const target = { tray: paneTray, notice: null, chatView: null, queued: [video(1), { id: 'a1', kind: 'audio', displayName: 'memo.wav' }], dragDepth: 0, sessionId: 'session-b' };
  controller.renderAttachmentTray(target);
  assert.equal(paneTray.querySelector('.composer-attachment--blocked'), null, 'no block input: nothing greyed');
  controller.renderAttachmentTray({ ...target, mediaBlock: NO_VIDEO });
  assert.deepEqual([...paneTray.querySelectorAll('.composer-attachment--blocked')].map((node) => node.dataset.attachmentId), ['vid-1']);
  paneTray.querySelector('.composer-attachment-poster img').dispatchEvent(new dom.window.Event('error'));
  assert.equal(paneTray.querySelector('.composer-attachment-poster'), null);
  assert.ok(paneTray.querySelector('.composer-attachment-icon svg'));
});

test('row 143 S4: audio and video both blocked grey both tiles; the remove button stays', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [{ id: 'a1', kind: 'audio', displayName: 'memo.wav' }, video(1), file(1)];
  state.ui.composerMediaBlock = { kinds: ['audio', 'video'], reasons: { audio: 'cannot hear', video: 'cannot see video' } };
  controller.renderAttachmentTray();
  assert.deepEqual([...tray.querySelectorAll('.composer-attachment--blocked')].map((node) => [node.dataset.attachmentId, node.getAttribute('title')]),
    [['a1', 'cannot hear'], ['vid-1', 'cannot see video']]);
  assert.equal(tray.querySelectorAll('.composer-attachment--blocked [data-attachment-remove]').length, 2);
  assert.equal(tray.querySelector('[data-attachment-id="file-1"]').classList.contains('composer-attachment--blocked'), false);
});

test('a model that cannot see greys every picture and says nothing about room', (t) => {
  withFit(t);
  const { state, tray, controller } = trayRig({ status: { model: 'Vision', effective_context_length: 4500 } });
  state.attachments.queued = [image(1), image(2), image(3), image(4), image(5)];
  controller.renderAttachmentTray();
  assert.deepEqual([...tray.querySelectorAll('.composer-attachment--over')].map((node) => node.dataset.attachmentId), ['img-5']);
  assert.equal(tray.querySelector('.composer-attachment--blocked'), null);
  state.ui.composerMediaBlock = { kinds: ['image'], reasons: { image: 'cannot see images' } };
  controller.renderAttachmentTray();
  assert.equal(tray.querySelectorAll('.composer-attachment--blocked').length, 5);
  assert.equal(tray.querySelector('.composer-attachment--over, .composer-picture-line'), null);
  assert.equal(tray.querySelector('[data-attachment-id="img-1"] .composer-attachment-thumb').title, 'cannot see images');
});

test('row 143 S4: an unchanged block does not rewrite the tray, a changed one does', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [{ id: 'a1', kind: 'audio', displayName: 'memo.wav' }];
  state.ui.composerMediaBlock = BLOCK_AUDIO;
  controller.renderAttachmentTray();
  const first = tray.firstElementChild;
  state.ui.composerMediaBlock = { kinds: [...BLOCK_AUDIO.kinds], reasons: { ...BLOCK_AUDIO.reasons } };
  controller.renderAttachmentTray();
  assert.equal(tray.firstElementChild, first, 'an equal block: kept');
  state.ui.composerMediaBlock = { kinds: [], reasons: {} };
  controller.renderAttachmentTray();
  assert.notEqual(tray.firstElementChild, first);
  assert.equal(tray.querySelector('.composer-attachment--blocked'), null, 'an empty kinds list is no block');
});

test('row 143 S4: a pending placeholder is greyed by the kind its name implies', () => {
  const { state, tray, controller } = trayRig();
  state.attachmentPending = [
    { operationId: 'op-1', sessionId: 'session-a', kind: 'file', name: 'clip.webm' },
    { operationId: 'op-2', sessionId: 'session-a', kind: 'file', name: 'Voice.MP3' },
    { operationId: 'op-3', sessionId: 'session-a', kind: 'file', name: 'notes.md' },
    { operationId: 'op-4', sessionId: 'session-a', kind: 'image', name: 'Pasted.png' },
    { operationId: 'op-5', sessionId: 'session-a', kind: 'file', name: 'README' },
  ];
  state.ui.composerMediaBlock = { kinds: ['video'], reasons: { video: 'no video' } };
  controller.renderAttachmentTray();
  const pending = [...tray.querySelectorAll('.composer-attachment--pending')];
  assert.deepEqual(pending.map((node) => node.classList.contains('composer-attachment--blocked')), [false, true, false, false, false], 'a .webm is a video; the picture is first');
  assert.equal(pending[1].getAttribute('title'), 'no video');
  state.ui.composerMediaBlock = { kinds: ['audio', 'image'], reasons: { audio: 'no audio', image: 'no images' } };
  controller.renderAttachmentTray();
  assert.deepEqual([...tray.querySelectorAll('.composer-attachment--pending')].map((node) => node.getAttribute('title')), ['no images', null, 'no audio', null, null]);
});

test('row 143 S4: a pending placeholder\'s extension lists equal the asset store\'s', () => {
  const store = require('../services/attachment-asset-store');
  const sidebar = require('../renderer/shell/renderer-sidebar-utils');
  const videoKeys = [...store.VIDEO_EXTENSION_TO_MIME.keys()].sort();
  const audioKeys = [...store.AUDIO_EXTENSION_TO_MIME.keys()].filter((key) => !videoKeys.includes(key)).sort();
  assert.deepEqual([...sidebar.VIDEO_EXTENSIONS].sort(), videoKeys);
  assert.deepEqual([...sidebar.AUDIO_EXTENSIONS].sort(), audioKeys);
  for (const key of store.AUDIO_EXTENSION_TO_MIME.keys()) {
    assert.equal(sidebar.pendingMediaKind({ kind: 'file', name: `x${key}` }), videoKeys.includes(key) ? 'video' : 'audio');
  }
});

test('row 143 S4: names keep the extension in its own span and the text stays the full name', () => {
  const { state, tray, controller } = trayRig();
  state.attachments.queued = [video(1, { displayName: 'a <b>.mp4' }), { id: 'a1', kind: 'audio', displayName: 'memo.wav' }, file(1, { displayName: 'README' }), file(2, { displayName: 'a.tar.gz' })];
  state.attachmentPending = [{ operationId: 'op-1', sessionId: 'session-a', kind: 'file', name: 'big.pdf' }];
  controller.renderAttachmentTray();
  const names = [...tray.querySelectorAll('.composer-attachment-name')];
  assert.deepEqual(names.map((node) => node.textContent), ['a <b>.mp4', 'memo.wav', 'README', 'a.tar.gz', 'big.pdf']);
  assert.deepEqual(names.map((node) => node.querySelector('.attachment-name-stem').textContent), ['a <b>', 'memo', 'README', 'a.tar', 'big']);
  assert.deepEqual(names.map((node) => node.querySelector('.attachment-name-ext')?.textContent ?? null), ['.mp4', '.wav', null, '.gz', '.pdf']);
  assert.equal(names[0].getAttribute('title'), 'a <b>.mp4');
  assert.equal(names[0].querySelector('b'), null, 'the name is escaped');
  assert.equal(names[4].hasAttribute('title'), false, 'a pending name keeps no tooltip');
});

test('pictures over the model\'s room keep "Clear all" beside "Remove N"', (t) => {
  withFit(t);
  const { state, tray, controller } = trayRig({ status: { model: 'Vision', effective_context_length: 5300 } });
  state.attachments.queued = [image(1), image(2), image(3), image(4), image(5), image(6)];
  controller.renderAttachmentTray();
  const line = tray.querySelector('.composer-picture-line[data-over="true"]');
  assert.ok(line.querySelector('[data-attachment-fit="remove"]'));
  assert.equal(line.querySelector('[data-attachment-clear]')?.textContent, 'Clear all');
});
