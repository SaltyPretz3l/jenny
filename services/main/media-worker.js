/**
 * services/main/media-worker.js: decode one user-picked audio file into 16 kHz mono PCM16 WAV, or
 * one video into eight JPEG stills plus that WAV for its soundtrack, in a hidden, sandboxed
 * Chromium window (row 143 S2, S3).
 *
 * Security contract:
 *   - One hidden BrowserWindow on its own in-memory session: sandbox, context isolation, no Node,
 *     no preload, no devtools, web security on. Every request that is not jenny-media:// is
 *     cancelled, every permission is denied, navigation and new windows are refused.
 *   - On that session only, jenny-media://worker serves exactly: the worker page for the active
 *     job's token, that job's file bytes ONCE, and one result (size-capped) or one error code.
 *     The request never names a file: main reads the one file it was handed for this job.
 *   - One job at a time and a 60 s timeout. The window exists only while a job runs: it is destroyed
 *     after every job, and at once when every other window has closed, so it never holds the app
 *     open or stands in for the main window. Nothing logs a path, a file name or media bytes.
 *   - Everything the page returns is untrusted: main checks the WAV header and its length, each
 *     still's JPEG header frame size, byte size and count, and the video summary's numbers here; the asset store
 *     checks each still's header again, and the sidecar validates the stored files before any model sees them.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { Readable } = require('node:stream');

const { isVideoStill } = require('../attachment-video-group');

const {
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_SOURCE_BYTES,
  MAX_AUDIO_WAV_BYTES,
  MAX_STILL_BYTES,
  MAX_VIDEO_SECONDS,
  MAX_VIDEO_SOURCE_BYTES,
  MIN_AUDIO_MS,
  MEDIA_SAMPLE_RATE,
  MEDIA_WORKER_CSP,
  MEDIA_WORKER_ERROR_CODES,
  MEDIA_WORKER_HOST,
  MEDIA_WORKER_ORIGIN,
  MEDIA_WORKER_SCHEME,
  VIDEO_STILL_COUNT,
  buildMediaWorkerPageHtml,
} = require('./media-worker-page');

const WAV_HEADER_BYTES = 44;
const MAX_RESULT_BYTES = MAX_AUDIO_WAV_BYTES;
const MAX_ERROR_BYTES = 64;
const MAX_SUMMARY_BYTES = 512;
const SOURCE_CAP = Object.freeze({ audio: MAX_AUDIO_SOURCE_BYTES, video: MAX_VIDEO_SOURCE_BYTES });
// A summary number from the page: a finite, non-negative integer at most `max`, else -1.
function boundedInt(value, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= max ? Math.floor(number) : -1;
}
const JOB_TIMEOUT_MS = 60_000;
const TOKEN_PATTERN = /^[a-f0-9]{32}$/;

function workerError(code) {
  const error = new Error(`media worker: ${code}`);
  error.code = code;
  return error;
}

async function readCappedBody(request, limit) {
  if (!request.body || typeof request.body.getReader !== 'function') {
    const bytes = Buffer.from(await request.arrayBuffer());
    return bytes.length > limit ? null : bytes;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

// The page's WAV is untrusted: exact header layout we write, 16 kHz mono PCM16, data fills the file.
function wavDurationMs(wav) {
  if (!Buffer.isBuffer(wav) || wav.length < WAV_HEADER_BYTES) return -1;
  const ok = wav.toString('latin1', 0, 4) === 'RIFF' && wav.toString('latin1', 8, 16) === 'WAVEfmt '
    && wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1
    && wav.readUInt32LE(24) === MEDIA_SAMPLE_RATE && wav.readUInt16LE(34) === 16
    && wav.toString('latin1', 36, 40) === 'data'
    && wav.readUInt32LE(40) === wav.length - WAV_HEADER_BYTES;
  if (!ok) return -1;
  return Math.floor(((wav.length - WAV_HEADER_BYTES) / 2) * 1000 / MEDIA_SAMPLE_RATE);
}

// The page's video summary: the length, the picture size and the stills, re-checked here.
function videoResult(job, body) {
  let summary;
  try {
    summary = body ? JSON.parse(body.toString('utf8')) : null;
  } catch (_error) {
    summary = null;
  }
  if (!summary || typeof summary !== 'object' || job.stills.length !== VIDEO_STILL_COUNT) return workerError('decode_failed');
  const durationMs = boundedInt(summary.durationMs, Number.MAX_SAFE_INTEGER);
  if (durationMs > MAX_VIDEO_SECONDS * 1000) return workerError('too_long');
  const width = boundedInt(summary.width, 65535);
  const height = boundedInt(summary.height, 65535);
  if (durationMs <= 0 || width <= 0 || height <= 0) return workerError('decode_failed');
  return {
    stills: job.stills, wav: job.sound, durationMs, width, height,
  };
}

function createMediaWorker({
  BrowserWindow,
  sessionFactory,
  fsImpl = fs,
  randomToken = () => crypto.randomBytes(16).toString('hex'),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
  jobTimeoutMs = JOB_TIMEOUT_MS,
  watchOtherWindows = null,
} = {}) {
  let win = null;
  let workerSession = null;
  let active = null;
  let chain = Promise.resolve();

  function destroyWindow() {
    const current = win;
    win = null;
    if (current && typeof current.isDestroyed === 'function' && !current.isDestroyed()) current.destroy();
  }

  function settle(job, error, value) {
    if (!job || active !== job || job.settled) return;
    job.settled = true;
    active = null;
    clearTimer(job.timer);
    destroyWindow();
    if (error) job.reject(error);
    else job.resolve(value);
  }

  function notFound() {
    return new Response('', { status: 404 });
  }

  // Streamed, never held whole in main; the read stops at the source cap even if the file grows. Opened without
  // blocking and checked again: a named pipe put in the file's place would hold a file thread for good (JB-366).
  async function openSource(job) {
    let handle = null;
    try {
      const { O_RDONLY, O_NONBLOCK = 0 } = fs.constants;
      handle = await fsImpl.promises.open(job.filePath, O_RDONLY | O_NONBLOCK);
      if ((await handle.stat()).isFile()) return handle.createReadStream({ start: 0, end: SOURCE_CAP[job.kind] - 1 });
    } catch (_error) { /* answered below */ }
    await handle?.close().catch(() => {});
    return null;
  }

  async function handleRequest(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch (_error) {
      return notFound();
    }
    const job = active;
    const parts = url.pathname.split('/').filter(Boolean);
    if (url.protocol !== `${MEDIA_WORKER_SCHEME}:` || url.host !== MEDIA_WORKER_HOST || url.search
      || parts.length !== 2 || !job || parts[1] !== job.token || !TOKEN_PATTERN.test(parts[1])) {
      return notFound();
    }
    const [route] = parts;
    if (route === 'page' && request.method === 'GET') {
      return new Response(buildMediaWorkerPageHtml(job.token, job.kind), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': MEDIA_WORKER_CSP },
      });
    }
    if (route === 'job' && request.method === 'GET' && !job.served) {
      job.served = true;
      const stream = await openSource(job);
      if (!stream) {
        settle(job, workerError('decode_failed'));
        return notFound();
      }
      return new Response(Readable.toWeb(stream), {
        status: 200, headers: { 'content-type': 'application/octet-stream' },
      });
    }
    if (job.kind === 'video' && request.method === 'POST' && ['still', 'sound', 'done'].includes(route)) {
      return handleVideoPart(job, route, request);
    }
    if (route === 'result' && request.method === 'POST' && job.kind === 'audio') {
      const wav = await readCappedBody(request, MAX_RESULT_BYTES);
      const durationMs = wav ? wavDurationMs(wav) : -1;
      if (durationMs > MAX_AUDIO_SECONDS * 1000) settle(job, workerError('too_long'));
      else if (durationMs < 0) settle(job, workerError('decode_failed'));
      else if (durationMs < MIN_AUDIO_MS) settle(job, workerError('too_short'));
      else settle(job, null, { wav, durationMs });
      return new Response(null, { status: 204 });
    }
    if (route === 'error' && request.method === 'POST') {
      const body = await readCappedBody(request, MAX_ERROR_BYTES);
      const code = body ? body.toString('utf8').trim() : '';
      settle(job, workerError(MEDIA_WORKER_ERROR_CODES.includes(code) ? code : 'decode_failed'));
      return new Response(null, { status: 204 });
    }
    return notFound();
  }

  // A still past the count or size cap, or one that is not a JPEG, ends the job. A soundtrack
  // that is not the WAV we write is dropped (the stills still stand); only one is kept.
  async function handleVideoPart(job, route, request) {
    if (route === 'still') {
      const still = await readCappedBody(request, MAX_STILL_BYTES);
      if (!isVideoStill(still) || job.stills.length >= VIDEO_STILL_COUNT) {
        settle(job, workerError('decode_failed'));
        return new Response(null, { status: 409 });
      }
      job.stills.push(still);
      return new Response(null, { status: 204 });
    }
    if (route === 'sound') {
      const wav = await readCappedBody(request, MAX_RESULT_BYTES);
      const durationMs = wav ? wavDurationMs(wav) : -1;
      if (!job.sound && durationMs >= MIN_AUDIO_MS && durationMs <= MAX_AUDIO_SECONDS * 1000) job.sound = wav;
      return new Response(null, { status: 204 });
    }
    const result = videoResult(job, await readCappedBody(request, MAX_SUMMARY_BYTES));
    if (result instanceof Error) settle(job, result);
    else settle(job, null, result);
    return new Response(null, { status: 204 });
  }

  function ensureSession() {
    if (workerSession) return workerSession;
    const ses = sessionFactory(`jenny-media-worker-${randomToken().slice(0, 8)}`);
    ses.protocol.handle(MEDIA_WORKER_SCHEME, handleRequest);
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      callback({ cancel: !String(details?.url || '').startsWith(`${MEDIA_WORKER_ORIGIN}/`) });
    });
    if (typeof ses.setPermissionRequestHandler === 'function') {
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    }
    if (typeof ses.setPermissionCheckHandler === 'function') ses.setPermissionCheckHandler(() => false);
    workerSession = ses;
    return ses;
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win;
    const ses = ensureSession();
    win = new BrowserWindow({
      show: false,
      width: 320,
      height: 240,
      webPreferences: {
        session: ses,
        devTools: false,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        webviewTag: false,
        plugins: false,
        backgroundThrottling: false,
      },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    wc.on?.('will-navigate', (event) => event.preventDefault());
    wc.on?.('render-process-gone', () => settle(active, workerError('unavailable')));
    if (typeof watchOtherWindows === 'function') {
      watchOtherWindows(win, () => settle(active, workerError('unavailable')));
    }
    return win;
  }

  async function runJob(filePath, kind) {
    try {
      const stats = await fsImpl.promises.stat(filePath);
      if (!stats.isFile() || stats.size > SOURCE_CAP[kind]) throw workerError('decode_failed');
    } catch (error) {
      throw error?.code === 'decode_failed' ? error : workerError('decode_failed');
    }
    return new Promise((resolve, reject) => {
      const job = {
        token: randomToken(), kind, filePath, served: false, settled: false, resolve, reject, timer: null,
        stills: [], sound: null,
      };
      active = job;
      job.timer = setTimer(() => settle(job, workerError('timeout')), jobTimeoutMs);
      try {
        const target = ensureWindow();
        Promise.resolve(target.loadURL(`${MEDIA_WORKER_ORIGIN}/page/${job.token}`))
          .catch(() => settle(job, workerError('unavailable')));
      } catch (_error) {
        settle(job, workerError('unavailable'));
      }
    }).then((result) => {
      log('INFO', 'media_worker.decoded', {
        kind, durationMs: result.durationMs, wavBytes: result.wav ? result.wav.length : 0,
        ...(kind === 'video' ? { stills: result.stills.length, hasSound: Boolean(result.wav) } : {}),
      });
      return result;
    }, (error) => {
      log('WARN', 'media_worker.failed', { kind, code: error?.code || 'unavailable' });
      throw error;
    });
  }

  function enqueue(filePath, kind) {
    const next = chain.then(() => runJob(filePath, kind));
    chain = next.catch(() => {});
    return next;
  }

  const decodeAudio = (filePath) => enqueue(filePath, 'audio');
  const decodeVideo = (filePath) => enqueue(filePath, 'video');

  function dispose() {
    settle(active, workerError('unavailable'));
    destroyWindow();
  }

  return { decodeAudio, decodeVideo, dispose, handleRequest };
}

let shared = null;

// Ends the job when every window but the worker has closed: a hidden window must never keep the app
// alive (window-all-closed) or count as the main window on macOS activate.
function watchOtherWindowsWith(BrowserWindow) {
  const watched = new WeakSet();
  return (workerWindow, onAlone) => {
    for (const other of BrowserWindow.getAllWindows()) {
      if (other === workerWindow || watched.has(other)) continue;
      watched.add(other);
      other.once('closed', () => {
        if (BrowserWindow.getAllWindows().every((w) => w === workerWindow || w.isDestroyed())) onAlone();
      });
    }
  };
}

// The app's one worker, built on first use (never at startup).
function getSharedMediaWorker() {
  if (shared) return shared;
  const { app, BrowserWindow, session } = require('electron');
  shared = createMediaWorker({
    BrowserWindow,
    sessionFactory: (partition) => session.fromPartition(partition, { cache: false }),
    watchOtherWindows: watchOtherWindowsWith(BrowserWindow),
  });
  app.once('before-quit', () => shared?.dispose());
  return shared;
}

module.exports = {
  JOB_TIMEOUT_MS,
  MAX_AUDIO_SOURCE_BYTES,
  MAX_RESULT_BYTES,
  MAX_VIDEO_SOURCE_BYTES,
  createMediaWorker,
  getSharedMediaWorker,
  watchOtherWindowsWith,
  wavDurationMs,
};
