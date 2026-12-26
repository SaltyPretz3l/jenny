'use strict';
// new-test-file: covers the new services/main/media-worker.js and media-worker-page.js (row 143 S2).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { jpegStill } = require('./helpers/jpeg-still');

const {
  MEDIA_WORKER_CSP,
  buildMediaWorkerPageHtml,
  encodeWavPcm16,
  floatToPcm16,
  mixToMono,
} = require('../services/main/media-worker-page');
const { createMediaWorker, watchOtherWindowsWith, wavDurationMs } = require('../services/main/media-worker');

const TOKEN = 'a'.repeat(32);

test('floatToPcm16 clamps and rounds like the dictation capture', () => {
  assert.deepEqual(Array.from(floatToPcm16([0, 1, -1, 2, -2, 0.5, -0.5, NaN])),
    [0, 32767, -32768, 32767, -32768, 16384, -16384, 0]);
});

test('mixToMono averages channels and keeps a single channel as is', () => {
  assert.deepEqual(Array.from(mixToMono([[1, 0.5], [0, 0.5]])), [0.5, 0.5]);
  assert.deepEqual(Array.from(mixToMono([[0.25, -0.25]])), [0.25, -0.25]);
  assert.equal(mixToMono([]).length, 0);
});

test('encodeWavPcm16 writes a canonical 16 kHz mono PCM16 header', () => {
  const wav = Buffer.from(encodeWavPcm16([0, 1, -1], 16000));
  assert.equal(wav.length, 44 + 6);
  assert.equal(wav.toString('latin1', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + 6);
  assert.equal(wav.toString('latin1', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(28), 32000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('latin1', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 6);
  assert.deepEqual([wav.readInt16LE(44), wav.readInt16LE(46), wav.readInt16LE(48)], [0, 32767, -32768]);
});

test('wavDurationMs accepts only the header the worker writes', () => {
  const second = Buffer.from(encodeWavPcm16(new Float32Array(16000), 16000));
  assert.equal(wavDurationMs(second), 1000);
  const stereo = Buffer.from(second);
  stereo.writeUInt16LE(2, 22);
  assert.equal(wavDurationMs(stereo), -1);
  assert.equal(wavDurationMs(second.subarray(0, second.length - 2)), -1);
  assert.equal(wavDurationMs(Buffer.from('not a wav')), -1);
});

test('the worker page embeds the tested helpers and only the hex token', () => {
  const html = buildMediaWorkerPageHtml(TOKEN);
  assert.match(html, /function encodeWavPcm16/);
  assert.match(html, /function runMediaJob/);
  assert.ok(html.includes(`"token":"${TOKEN}"`));
  const forged = buildMediaWorkerPageHtml(`${TOKEN}"><script>`);
  assert.ok(forged.includes('"token":""'), 'anything but a 32-hex token is dropped');
  assert.ok(!forged.includes('"><script>'));
  assert.ok(html.includes(MEDIA_WORKER_CSP));
});

function fakeElectron() {
  const state = { windows: [], handler: null, beforeRequest: null, permission: null, loads: [] };
  class FakeWindow {
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.listeners = {};
      this.webContents = {
        setWindowOpenHandler: (fn) => { this.openHandler = fn; },
        on: (name, fn) => { this.listeners[name] = fn; },
      };
      state.windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    loadURL(url) { state.loads.push(url); return Promise.resolve(); }
  }
  const sessionFactory = (partition) => ({
    partition,
    protocol: { handle: (scheme, fn) => { state.scheme = scheme; state.handler = fn; } },
    webRequest: { onBeforeRequest: (_filter, fn) => { state.beforeRequest = fn; } },
    setPermissionRequestHandler: (fn) => { state.permission = fn; },
    setPermissionCheckHandler: () => {},
  });
  return { state, BrowserWindow: FakeWindow, sessionFactory };
}

function fakeFs(bytes = Buffer.from('source-audio'), { becomesPipe = false } = {}) {
  const reads = [];
  return {
    reads,
    promises: {
      stat: async () => ({ isFile: () => true, size: bytes.length }),
      open: async (filePath) => ({
        stat: async () => ({ isFile: () => !becomesPipe }),
        createReadStream: (options) => { reads.push([filePath, options]); return Readable.from([bytes]); },
        close: async () => { reads.push([filePath, 'closed']); },
      }),
    },
  };
}

function timers() {
  const pending = [];
  return {
    pending,
    setTimer: (fn, ms) => { const entry = { fn, ms }; pending.push(entry); return entry; },
    clearTimer: (entry) => { const index = pending.indexOf(entry); if (index >= 0) pending.splice(index, 1); },
  };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function request(url, method = 'GET', body = undefined) {
  return new Request(url, { method, body });
}

test('JB-366: a named pipe put in the place of the picked file ends the job instead of holding a file thread', async () => {
  const electron = fakeElectron();
  const files = fakeFs(undefined, { becomesPipe: true });
  const worker = createMediaWorker({ ...electron, fsImpl: files, randomToken: () => TOKEN, ...timers() });
  const pending = assert.rejects(worker.decodeAudio('C:/clips/a.mp3'), { code: 'decode_failed' });
  await flush();
  assert.equal((await worker.handleRequest(request(`jenny-media://worker/job/${TOKEN}`))).status, 404);
  await pending;
  assert.deepEqual(files.reads, [['C:/clips/a.mp3', 'closed']]);
});

test('a job serves its page and bytes once, then resolves with the posted WAV', async () => {
  const electron = fakeElectron();
  const clock = timers();
  const files = fakeFs();
  const worker = createMediaWorker({ ...electron, fsImpl: files, randomToken: () => TOKEN, ...clock });
  const pending = worker.decodeAudio('C:/clips/a.mp3');
  await flush();
  const win = electron.state.windows[0];
  assert.equal(win.options.show, false);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.preload, undefined);
  assert.deepEqual(win.openHandler(), { action: 'deny' });
  assert.equal(electron.state.scheme, 'jenny-media');
  assert.deepEqual(electron.state.loads, [`jenny-media://worker/page/${TOKEN}`]);

  const allow = [];
  electron.state.beforeRequest({ url: 'https://example.com/x' }, (r) => allow.push(r.cancel));
  electron.state.beforeRequest({ url: `jenny-media://worker/job/${TOKEN}` }, (r) => allow.push(r.cancel));
  assert.deepEqual(allow, [true, false]);
  const denied = [];
  electron.state.permission(null, 'media', (granted) => denied.push(granted));
  assert.deepEqual(denied, [false]);

  const page = await electron.state.handler(request(`jenny-media://worker/page/${TOKEN}`));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-security-policy'), MEDIA_WORKER_CSP);
  const job = await electron.state.handler(request(`jenny-media://worker/job/${TOKEN}`));
  assert.equal(Buffer.from(await job.arrayBuffer()).toString(), 'source-audio');
  assert.deepEqual(files.reads, [['C:/clips/a.mp3', { start: 0, end: 100 * 1024 * 1024 - 1 }]],
    'the source is streamed and the read stops at the cap');
  const again = await electron.state.handler(request(`jenny-media://worker/job/${TOKEN}`));
  assert.equal(again.status, 404, 'the bytes are served once');
  const wrong = await electron.state.handler(request(`jenny-media://worker/job/${'b'.repeat(32)}`));
  assert.equal(wrong.status, 404);
  const outside = await electron.state.handler(request(`jenny-media://other/job/${TOKEN}`));
  assert.equal(outside.status, 404);

  const wav = Buffer.from(encodeWavPcm16(new Float32Array(8000), 16000));
  const posted = await electron.state.handler(request(`jenny-media://worker/result/${TOKEN}`, 'POST', wav));
  assert.equal(posted.status, 204);
  const result = await pending;
  assert.equal(result.durationMs, 500);
  assert.equal(result.wav.length, wav.length);
  assert.equal(win.destroyed, true, 'the window lives only while a job runs');
  assert.equal(clock.pending.length, 0, 'no timer is left running');
});

test('a clip under 200 ms is refused as too short', async () => {
  const electron = fakeElectron();
  const worker = createMediaWorker({ ...electron, fsImpl: fakeFs(), randomToken: () => TOKEN, ...timers() });
  const pending = worker.decodeAudio('C:/clips/click.wav');
  await flush();
  const wav = Buffer.from(encodeWavPcm16(new Float32Array(1600), 16000));
  await electron.state.handler(request(`jenny-media://worker/result/${TOKEN}`, 'POST', wav));
  await assert.rejects(pending, (error) => error.code === 'too_short');
});

test('the job ends when every other window has closed', async () => {
  const electron = fakeElectron();
  let alone = null;
  const worker = createMediaWorker({
    ...electron, fsImpl: fakeFs(), randomToken: () => TOKEN, ...timers(),
    watchOtherWindows: (_workerWindow, onAlone) => { alone = onAlone; },
  });
  const pending = worker.decodeAudio('C:/clips/a.mp3');
  await flush();
  alone();
  await assert.rejects(pending, (error) => error.code === 'unavailable');
  assert.equal(electron.state.windows[0].destroyed, true);
});

test('watchOtherWindowsWith fires once the worker is the only window left', () => {
  const makeWindow = () => {
    const listeners = {};
    return { destroyed: false, isDestroyed() { return this.destroyed; },
      once(name, fn) { listeners[name] = fn; }, close() { this.destroyed = true; listeners.closed?.(); } };
  };
  const worker = makeWindow(); const main = makeWindow(); const other = makeWindow();
  const all = [main, other, worker];
  const BrowserWindow = { getAllWindows: () => all.filter((w) => !w.destroyed) };
  let fired = 0;
  const watch = watchOtherWindowsWith(BrowserWindow);
  watch(worker, () => { fired += 1; });
  watch(worker, () => { fired += 1; });
  other.close();
  assert.equal(fired, 0, 'the main window is still open');
  main.close();
  assert.equal(fired, 1, 'each window is watched once');
});

test('a page error code rejects the job and destroys the window', async () => {
  const electron = fakeElectron();
  const worker = createMediaWorker({ ...electron, fsImpl: fakeFs(), randomToken: () => TOKEN, ...timers() });
  const pending = worker.decodeAudio('C:/clips/a.mp3');
  await flush();
  await electron.state.handler(request(`jenny-media://worker/error/${TOKEN}`, 'POST', 'too_long'));
  await assert.rejects(pending, (error) => error.code === 'too_long');
  assert.equal(electron.state.windows[0].destroyed, true);
});

test('an unknown error code and a malformed WAV both read as decode_failed', async () => {
  for (const [route, body] of [['error', 'rm -rf'], ['result', 'RIFF-not-really']]) {
    const electron = fakeElectron();
    const worker = createMediaWorker({ ...electron, fsImpl: fakeFs(), randomToken: () => TOKEN, ...timers() });
    const pending = worker.decodeAudio('C:/clips/a.mp3');
    await flush();
    await electron.state.handler(request(`jenny-media://worker/${route}/${TOKEN}`, 'POST', body));
    await assert.rejects(pending, (error) => error.code === 'decode_failed');
  }
});

test('the job times out, and jobs run one at a time', async () => {
  const electron = fakeElectron();
  const clock = timers();
  let n = 0;
  const worker = createMediaWorker({
    ...electron, fsImpl: fakeFs(), randomToken: () => String(n++).padStart(32, 'c').replace(/[^a-f0-9]/g, 'c'), ...clock,
  });
  const first = worker.decodeAudio('C:/clips/one.mp3');
  const second = worker.decodeAudio('C:/clips/two.mp3');
  await flush();
  assert.equal(electron.state.loads.length, 1, 'the second job waits');
  clock.pending.find((entry) => entry.ms === 60_000).fn();
  await assert.rejects(first, (error) => error.code === 'timeout');
  await flush();
  assert.equal(electron.state.loads.length, 2);
  worker.dispose();
  await assert.rejects(second, (error) => error.code === 'unavailable');
});

test('an over-size or unreadable source fails before any window opens', async () => {
  const electron = fakeElectron();
  const huge = { promises: { stat: async () => ({ isFile: () => true, size: 200 * 1024 * 1024 }) } };
  const worker = createMediaWorker({ ...electron, fsImpl: huge, ...timers() });
  await assert.rejects(worker.decodeAudio('C:/clips/huge.wav'), (error) => error.code === 'decode_failed');
  const missing = { promises: { stat: async () => { throw new Error('ENOENT'); } } };
  const worker2 = createMediaWorker({ ...electron, fsImpl: missing, ...timers() });
  await assert.rejects(worker2.decodeAudio('C:/clips/missing.wav'), (error) => error.code === 'decode_failed');
  assert.equal(electron.state.windows.length, 0);
});

test('a crashed worker page rejects the job as unavailable', async () => {
  const electron = fakeElectron();
  const worker = createMediaWorker({ ...electron, fsImpl: fakeFs(), randomToken: () => TOKEN, ...timers() });
  const pending = worker.decodeAudio('C:/clips/a.mp3');
  await flush();
  electron.state.windows[0].listeners['render-process-gone']();
  await assert.rejects(pending, (error) => error.code === 'unavailable');
});

// Row 143 S3: the video half. A job posts eight JPEG stills, an optional WAV soundtrack and a
// small JSON summary; main checks each part and the totals before anything is stored.
const {
  MAX_STILL_BYTES,
  MAX_VIDEO_SOURCE_BYTES,
  MEDIA_WORKER_ERROR_CODES,
  VIDEO_JOB_BUDGET_MS,
  VIDEO_STILL_COUNT,
  pickFrameTimes,
} = require('../services/main/media-worker-page');
const { JOB_TIMEOUT_MS } = require('../services/main/media-worker');

const JPEG = jpegStill({ tag: 3 });

test('pickFrameTimes takes the midpoints of equal segments', () => {
  assert.deepEqual(pickFrameTimes(8, 8), [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5]);
  const short = pickFrameTimes(0.5, 8);
  assert.equal(short.length, 8);
  assert.ok(short.every((time) => time > 0 && time < 0.5));
  const hour = pickFrameTimes(3600, 8);
  assert.equal(hour[0], 225);
  assert.equal(hour[7], 3375);
  assert.deepEqual(pickFrameTimes(NaN, 8), []);
  assert.deepEqual(pickFrameTimes(10, 0), []);
});

test('the video page embeds the frame picker and its own job', () => {
  const html = buildMediaWorkerPageHtml(TOKEN, 'video');
  assert.match(html, /function pickFrameTimes/);
  assert.match(html, /function runVideoJob/);
  assert.match(html, /runVideoJob\(/);
  assert.doesNotMatch(buildMediaWorkerPageHtml(TOKEN), /runVideoJob\(\{/, 'an audio job runs the audio half');
  // Every wait draws on one budget that ends before main's job timer, and a slow file says so.
  assert.match(html, new RegExp(`"budgetMs":${VIDEO_JOB_BUDGET_MS}`));
  assert.ok(VIDEO_JOB_BUDGET_MS < JOB_TIMEOUT_MS);
  assert.ok(MEDIA_WORKER_ERROR_CODES.includes('too_slow'));
});

async function startVideo(options = {}) {
  const electron = fakeElectron();
  const files = fakeFs(Buffer.from('source-video'));
  const worker = createMediaWorker({ ...electron, fsImpl: files, randomToken: () => TOKEN, ...timers() });
  const pending = worker.decodeVideo('C:/clips/a.mp4');
  pending.catch(() => {});
  await flush();
  const post = (route, body) => electron.state.handler(request(`jenny-media://worker/${route}/${TOKEN}`, 'POST', body));
  if (options.serve !== false) await electron.state.handler(request(`jenny-media://worker/job/${TOKEN}`));
  return { electron, files, pending, post };
}

test('a video job resolves with eight stills, the soundtrack and the summary', async () => {
  const { electron, files, pending, post } = await startVideo();
  assert.deepEqual(files.reads, [['C:/clips/a.mp4', { start: 0, end: MAX_VIDEO_SOURCE_BYTES - 1 }]]);
  for (let i = 0; i < VIDEO_STILL_COUNT; i += 1) assert.equal((await post('still', JPEG)).status, 204);
  const wav = Buffer.from(encodeWavPcm16(new Float32Array(16000), 16000));
  assert.equal((await post('sound', wav)).status, 204);
  await post('done', JSON.stringify({ durationMs: 8000.7, width: 640, height: 360, hasSound: true }));
  const result = await pending;
  assert.equal(result.stills.length, 8);
  assert.ok(result.stills.every((still) => still.equals(JPEG)));
  assert.equal(result.wav.length, wav.length);
  assert.deepEqual([result.durationMs, result.width, result.height], [8000, 640, 360]);
  assert.equal(electron.state.windows[0].destroyed, true);
});

test('a video with no soundtrack resolves with no WAV', async () => {
  const { pending, post } = await startVideo();
  for (let i = 0; i < VIDEO_STILL_COUNT; i += 1) await post('still', JPEG);
  await post('done', JSON.stringify({ durationMs: 3000, width: 320, height: 240, hasSound: false }));
  const result = await pending;
  assert.equal(result.wav, null);
  assert.equal(result.stills.length, 8);
});

test('a malformed soundtrack is dropped, never stored as sound', async () => {
  const { pending, post } = await startVideo();
  for (let i = 0; i < VIDEO_STILL_COUNT; i += 1) await post('still', JPEG);
  await post('sound', 'RIFF-not-really');
  await post('done', JSON.stringify({ durationMs: 3000, width: 320, height: 240, hasSound: true }));
  assert.equal((await pending).wav, null);
});

test('stills that are not JPEG, too large, too many or too few fail the job', async () => {
  const cases = [
    async (post) => { await post('still', Buffer.from('GIF89a')); },
    // Main reads the frame size from the header and never decodes: a huge or missing frame ends the job.
    async (post) => { await post('still', jpegStill({ width: 65000, height: 65000 })); },
    async (post) => { await post('still', Buffer.from([0xff, 0xd8, 0xff, 0xd9])); },
    async (post) => { await post('still', Buffer.concat([JPEG, Buffer.alloc(MAX_STILL_BYTES)])); },
    async (post) => { for (let i = 0; i <= VIDEO_STILL_COUNT; i += 1) await post('still', JPEG); },
    async (post) => {
      for (let i = 0; i < VIDEO_STILL_COUNT - 1; i += 1) await post('still', JPEG);
      await post('done', JSON.stringify({ durationMs: 3000, width: 320, height: 240, hasSound: false }));
    },
    async (post) => {
      for (let i = 0; i < VIDEO_STILL_COUNT; i += 1) await post('still', JPEG);
      await post('done', '{not json');
    },
  ];
  for (const run of cases) {
    const { pending, post } = await startVideo();
    await run(post);
    await assert.rejects(pending, (error) => error.code === 'decode_failed');
  }
});

test('a summary past the length cap reads as too long; the page may say no_video', async () => {
  const long = await startVideo();
  for (let i = 0; i < VIDEO_STILL_COUNT; i += 1) await long.post('still', JPEG);
  await long.post('done', JSON.stringify({ durationMs: 3 * 3600 * 1000, width: 320, height: 240 }));
  await assert.rejects(long.pending, (error) => error.code === 'too_long');
  const none = await startVideo();
  await none.post('error', 'no_video');
  await assert.rejects(none.pending, (error) => error.code === 'no_video');
});

test('video routes are refused on an audio job and audio results on a video job', async () => {
  const electron = fakeElectron();
  const worker = createMediaWorker({ ...electron, fsImpl: fakeFs(), randomToken: () => TOKEN, ...timers() });
  const pending = worker.decodeAudio('C:/clips/a.mp3');
  await flush();
  const still = await electron.state.handler(request(`jenny-media://worker/still/${TOKEN}`, 'POST', JPEG));
  assert.equal(still.status, 404);
  worker.dispose();
  await assert.rejects(pending, (error) => error.code === 'unavailable');
  const video = await startVideo();
  const wav = Buffer.from(encodeWavPcm16(new Float32Array(16000), 16000));
  assert.equal((await video.post('result', wav)).status, 404);
});
