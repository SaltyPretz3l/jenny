'use strict';
/**
 * scripts/dev/media-worker-smoke.js: owner-run check of the hidden media worker (row 143 S2).
 *
 *   npx electron scripts/dev/media-worker-smoke.js <audio file>
 *
 * Opens no visible window: only the worker's hidden, sandboxed window. Prints one JSON line
 * ({ kind, durationMs, wavBytes } or { kind, error }) and exits. Expected for
 * the row 143 S0 speech sample (about 5.6 s of speech): durationMs about 5600, wavBytes about 180000.
 */

const path = require('node:path');
const { app, protocol } = require('electron');

const { registerFramePrivilegedSchemes } = require('../../services/sketch-frame-protocol');
const { getSharedMediaWorker } = require('../../services/main/media-worker');

registerFramePrivilegedSchemes(protocol);
app.on('window-all-closed', () => {});

const target = process.argv.slice(2).find((arg) => !arg.startsWith('-') && !arg.endsWith('media-worker-smoke.js'));

app.whenReady().then(async () => {
  let exitCode = 0;
  if (!target) {
    process.stdout.write(`${JSON.stringify({ kind: 'audio', error: 'usage: media-worker-smoke.js <file>' })}\n`);
    exitCode = 2;
  } else {
    const worker = getSharedMediaWorker();
    try {
      const result = await worker.decodeAudio(path.resolve(target));
      process.stdout.write(`${JSON.stringify({ kind: 'audio', durationMs: result.durationMs, wavBytes: result.wav.length })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ kind: 'audio', error: error?.code || 'unavailable' })}\n`);
      exitCode = 1;
    } finally {
      worker.dispose();
    }
  }
  app.exit(exitCode);
});
