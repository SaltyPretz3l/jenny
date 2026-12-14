'use strict';
/**
 * scripts/dev/media-worker-smoke.js: owner-run check of the hidden media worker (row 143 S2, S3).
 *
 *   npx electron scripts/dev/media-worker-smoke.js <audio or video file>
 *
 * Opens no visible window: only the worker's hidden, sandboxed window. Prints one JSON line
 * ({ kind, durationMs, wavBytes } for audio, { kind, durationMs, stills, hasSound, width, height }
 * for a video, or { kind, error }) and exits. Expected for the row 143 S0 samples: speech.wav gives
 * durationMs about 5600 and wavBytes about 180000; clip.mp4 gives 8 stills, hasSound true,
 * durationMs about 8000, width 640, height 360.
 */

const path = require('node:path');
const { app, protocol } = require('electron');

const { registerFramePrivilegedSchemes } = require('../../services/sketch-frame-protocol');
const { getSharedMediaWorker } = require('../../services/main/media-worker');
const { mediaKindOf } = require('../../services/attachment-media-intake');

registerFramePrivilegedSchemes(protocol);
app.on('window-all-closed', () => {});

const target = process.argv.slice(2).find((arg) => !arg.startsWith('-') && !arg.endsWith('media-worker-smoke.js'));

app.whenReady().then(async () => {
  let exitCode = 0;
  const kind = mediaKindOf(target) === 'video' ? 'video' : 'audio';
  if (!target) {
    process.stdout.write(`${JSON.stringify({ kind, error: 'usage: media-worker-smoke.js <file>' })}\n`);
    exitCode = 2;
  } else {
    const worker = getSharedMediaWorker();
    try {
      if (kind === 'video') {
        const result = await worker.decodeVideo(path.resolve(target));
        process.stdout.write(`${JSON.stringify({
          kind, durationMs: result.durationMs, stills: result.stills.length, hasSound: Boolean(result.wav),
          width: result.width, height: result.height,
        })}\n`);
      } else {
        const result = await worker.decodeAudio(path.resolve(target));
        process.stdout.write(`${JSON.stringify({ kind, durationMs: result.durationMs, wavBytes: result.wav.length })}\n`);
      }
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ kind, error: error?.code || 'unavailable' })}\n`);
      exitCode = 1;
    } finally {
      worker.dispose();
    }
  }
  app.exit(exitCode);
});
