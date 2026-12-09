'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { MAX_IMAGE_ATTACHMENTS } = require('../renderer/chat/renderer-composer-vision-gate');

test('renderer image cap matches the sidecar vision attachment cap', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', 'engines', 'vision_input.py'), 'utf8');
  const match = source.match(/MAX_VISION_ATTACHMENTS\s*=\s*(\d+)/);
  assert.ok(match, 'sidecar MAX_VISION_ATTACHMENTS constant is present');
  assert.equal(MAX_IMAGE_ATTACHMENTS, Number(match[1]));
});

test('the audio limits in Electron match the sidecar media_input limits', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', 'engines', 'media_input.py'), 'utf8');
  const constant = (name) => {
    const match = source.match(new RegExp(`^${name}\\s*=\\s*([\\d_]+)`, 'm'));
    assert.ok(match, `sidecar ${name} constant is present`);
    return Number(match[1].replace(/_/g, ''));
  };
  const { MAX_AUDIO_WAV_BYTES, MIN_AUDIO_MS } = require('../services/main/media-worker-page');
  const { MAX_AUDIO_CLIPS } = require('../services/attachment-media-intake');
  const { MAX_SEND_AUDIO_CLIPS } = require('../services/backend/managed-sidecar-attachments');
  assert.equal(MAX_AUDIO_WAV_BYTES, constant('MAX_AUDIO_CLIP_BYTES'));
  assert.equal(MIN_AUDIO_MS, constant('MIN_AUDIO_DURATION_MS'));
  assert.equal(MAX_AUDIO_CLIPS, constant('MAX_AUDIO_CLIPS'));
  assert.equal(MAX_SEND_AUDIO_CLIPS, constant('MAX_AUDIO_CLIPS'));
});
