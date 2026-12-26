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

test('the 20 MB total and the per-picture token count match the sidecar\'s (row 275)', () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', ...parts), 'utf8');
  const total = read('engines', 'vision_input.py').match(/^MAX_VISION_AGGREGATE_BYTES\s*=\s*([\d_]+)/m);
  assert.equal(require('../renderer/chat/renderer-composer-vision-gate').MAX_TOTAL_BYTES, Number(total[1].replace(/_/g, '')));
  const number = (file, name) => Number(read(...file).match(new RegExp(`^\\s*${name}(?:: int)?\\s*=\\s*(\\d+)`, 'm'))[1]);
  const perToken = number(['routing', 'vision_turn.py'], 'IMAGE_PIXELS_PER_TOKEN');
  const least = number(['routing', 'vision_turn.py'], 'MIN_IMAGE_TOKENS');
  const most = number(['engines', 'base.py'], 'image_token_limit');
  const { estimateImageTokens } = require('../renderer/chat/renderer-context-usage-model');
  for (const [width, height] of [[1, 1], [512, 384], [1920, 1080], [6000, 6000]]) {
    for (const limit of [undefined, 1024]) {
      assert.equal(estimateImageTokens({ width, height }, limit), Math.min(Math.max(Math.ceil(width * height / perToken), least), limit || most));
    }
  }
  assert.equal(require('../renderer/chat/renderer-composer-session-state').ATTACHMENT_CAP, require('../services/attachment-service').MAX_ATTACHMENTS);
});

test('the pixel cap matches the sidecar vision limit (JB-361)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', 'engines', 'vision_input.py'), 'utf8');
  const match = source.match(/^MAX_VISION_PIXELS\s*=\s*([\d_]+)/m);
  assert.ok(match, 'sidecar MAX_VISION_PIXELS constant is present');
  assert.equal(require('../services/image-pixel-guard').MAX_IMAGE_PIXELS, Number(match[1].replace(/_/g, '')));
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

test('the video limits in Electron match the sidecar media_input limits (row 143 S3)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', 'engines', 'media_input.py'), 'utf8');
  const constant = (name) => {
    const match = source.match(new RegExp(`^${name}\\s*=\\s*([\\d_]+)`, 'm'));
    assert.ok(match, `sidecar ${name} constant is present`);
    return Number(match[1].replace(/_/g, ''));
  };
  const { MAX_STILL_BYTES, VIDEO_STILL_COUNT, VIDEO_STILL_MAX_EDGE } = require('../services/main/media-worker-page');
  const { MAX_VIDEOS } = require('../services/attachment-media-intake');
  const {
    MAX_SEND_VIDEOS, MAX_SEND_VIDEO_STILLS, MAX_SEND_VIDEO_STILL_BYTES,
  } = require('../services/backend/managed-sidecar-attachments');
  assert.equal(MAX_STILL_BYTES, constant('MAX_VIDEO_STILL_BYTES'));
  assert.equal(VIDEO_STILL_MAX_EDGE, constant('MAX_VIDEO_STILL_EDGE'));
  assert.ok(VIDEO_STILL_COUNT <= constant('MAX_VIDEO_STILLS'));
  assert.equal(MAX_SEND_VIDEO_STILLS, constant('MAX_VIDEO_STILLS'));
  assert.equal(MAX_SEND_VIDEO_STILL_BYTES, constant('MAX_VIDEO_STILL_TOTAL_BYTES'));
  assert.equal(MAX_VIDEOS, constant('MAX_VIDEOS'));
  assert.equal(MAX_SEND_VIDEOS, constant('MAX_VIDEOS'));
});
