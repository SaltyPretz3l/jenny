/**
 * services/main/media-worker-page.js: the page the hidden media worker window runs (row 143 S2, S3).
 *
 * The worker decodes one user-picked audio file into 16 kHz mono PCM16 WAV, or one video into
 * eight JPEG stills plus that WAV for its soundtrack, inside a sandboxed Chromium page with no
 * Node, no preload and no network. Main serves this page, the one file of the
 * job and a result endpoint on the jenny-media:// scheme (services/main/media-worker.js).
 *
 * The pure helpers below are exported for Node tests and embedded into the page source with
 * Function.prototype.toString(), so the tests cover the same code the page runs. Keep them
 * self-contained: no closures over module scope, no require.
 */
/* global document, OfflineAudioContext -- runMediaJob and runVideoJob run inside the worker page, not in Node. */
'use strict';

const {
  TARGET_RATE: MEDIA_SAMPLE_RATE,
  MAX_SECONDS: MAX_AUDIO_SECONDS,
  MAX_WAV_BYTES: MAX_AUDIO_WAV_BYTES,
  floatToPcm16,
  mixToMono,
  encodeWavPcm16,
} = require('../../shared/audio-wav-pcm16');

const MEDIA_WORKER_SCHEME = 'jenny-media';
const MEDIA_WORKER_HOST = 'worker';
const MEDIA_WORKER_ORIGIN = `${MEDIA_WORKER_SCHEME}://${MEDIA_WORKER_HOST}`;
// fetch() needs supportFetchAPI on a custom scheme; nothing else is granted (no CORS bypass,
// no service workers, no streaming privileges).
const MEDIA_WORKER_PRIVILEGED_SCHEME = Object.freeze({
  scheme: MEDIA_WORKER_SCHEME,
  privileges: Object.freeze({ standard: true, secure: true, supportFetchAPI: true }),
});
const MEDIA_WORKER_CSP = "default-src 'none'; script-src 'unsafe-inline'; media-src blob:; "
  + "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
// Audio limits shared by the worker, the intake and the send-time check. The WAV cap and the
// minimum length must equal sidecar/ai/engines/media_input.py MAX_AUDIO_CLIP_BYTES and
// MIN_AUDIO_DURATION_MS (tests/attachment-image-cap-parity.test.js pins them).
const MIN_AUDIO_MS = 200;
const MAX_AUDIO_SOURCE_BYTES = 100 * 1024 * 1024;
// A compressed source above this size must prove its length by metadata before a full decode.
const MAX_UNPROBED_SOURCE_BYTES = 25 * 1024 * 1024;
// Error codes the page may report; main maps anything else to decode_failed. no_video: the file
// has no picture track (a .webm voice clip), so the intake retries it as audio.
const MEDIA_WORKER_ERROR_CODES = Object.freeze(['decode_failed', 'too_long', 'too_short', 'no_video', 'too_slow']);
// Video limits (row 143 S3). Eight stills (owner decision D6), long side at most 768 px, JPEG.
// The source cap bounds what main streams; the edge cap refuses a picture Chromium would decode
// into an enormous frame; the length cap bounds the summary main accepts.
const VIDEO_STILL_COUNT = 8;
const VIDEO_STILL_MAX_EDGE = 768;
const VIDEO_STILL_JPEG_QUALITY = 0.8;
const MAX_STILL_BYTES = 2 * 1024 * 1024;
const MAX_VIDEO_SOURCE_BYTES = 200 * 1024 * 1024;
const MAX_VIDEO_SOURCE_EDGE = 8192;
const MAX_VIDEO_SECONDS = 2 * 60 * 60;
// Every wait in a video job draws on one budget that ends before main's 60 s job timer, so a slow
// file ends as `too_slow` (with its own sentence) and the soundtrack never costs the stills.
const VIDEO_JOB_BUDGET_MS = 50_000;

// The midpoints of `count` equal segments of a `duration`-second video, in seconds.
function pickFrameTimes(duration, count) {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(count) || count <= 0) return [];
  const times = [];
  for (let index = 0; index < count; index += 1) times.push(((index + 0.5) * duration) / count);
  return times;
}

/* The page's job, run once on load. It asks only its own origin: the job bytes once, then one
 * result or one error code. The <audio> metadata probe refuses a long file before a full decode
 * allocates it; decodeAudioData on a 16 kHz OfflineAudioContext resamples while it decodes. */
async function runMediaJob(env) {
  const { origin, token, sampleRate, maxSeconds, maxUnprobedBytes } = env;
  const report = (code) => fetch(`${origin}/error/${token}`, { method: 'POST', body: code });
  try {
    const response = await fetch(`${origin}/job/${token}`);
    if (!response.ok) return report('decode_failed');
    const blob = await response.blob();
    const probed = await new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = document.createElement('audio');
      const done = (value) => {
        URL.revokeObjectURL(url);
        audio.removeAttribute('src');
        audio.load();
        resolve(value);
      };
      const timer = setTimeout(() => done(NaN), 10000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => { clearTimeout(timer); done(audio.duration); };
      audio.onerror = () => { clearTimeout(timer); done(NaN); };
      audio.src = url;
    });
    if (Number.isFinite(probed) && probed > maxSeconds) return report('too_long');
    // Without a known length a large file could decode into gigabytes: refuse instead.
    if (!Number.isFinite(probed) && blob.size > maxUnprobedBytes) return report('decode_failed');
    let decoded;
    try {
      decoded = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(await blob.arrayBuffer());
    } catch (_error) {
      return report('decode_failed');
    }
    if (!decoded || decoded.duration > maxSeconds) return report(decoded ? 'too_long' : 'decode_failed');
    const channels = [];
    for (let c = 0; c < decoded.numberOfChannels; c += 1) channels.push(decoded.getChannelData(c));
    const wav = encodeWavPcm16(mixToMono(channels), sampleRate);
    return fetch(`${origin}/result/${token}`, { method: 'POST', body: wav });
  } catch (_error) {
    return report('decode_failed');
  }
}

/* A video job: eight stills at the segment midpoints, each POSTed as it is drawn, then the
 * soundtrack through the audio decoder when the video is short enough to have one we keep, then a
 * small summary. Nothing here is trusted by main: it re-checks every part and the totals. */
async function runVideoJob(env) {
  const { origin, token, stillCount, maxEdge, quality, maxSeconds, maxSourceEdge, sampleRate, maxAudioSeconds, budgetMs } = env;
  const deadline = Date.now() + budgetMs;
  const left = (cap) => Math.max(0, Math.min(cap, deadline - Date.now()));
  const report = (code) => fetch(`${origin}/error/${token}`, { method: 'POST', body: code });
  const post = (route, body) => fetch(`${origin}/${route}/${token}`, { method: 'POST', body });
  const waitFor = (target, name, ms) => new Promise((resolve) => {
    const finish = (value) => {
      clearTimeout(timer);
      target.removeEventListener(name, onDone);
      target.removeEventListener('error', onError);
      resolve(value);
    };
    const onDone = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), ms);
    target.addEventListener(name, onDone);
    target.addEventListener('error', onError);
  });
  let url = '';
  try {
    const response = await fetch(`${origin}/job/${token}`);
    if (!response.ok) return report('decode_failed');
    const blob = await response.blob();
    url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    const loaded = waitFor(video, 'loadeddata', left(15000));
    video.src = url;
    const ready = await loaded;
    const { videoWidth: width, videoHeight: height } = video;
    if (!ready) return report(left(1) ? 'decode_failed' : 'too_slow');
    if (!(width > 0 && height > 0)) return report('no_video');
    let { duration } = video;
    if (duration === Infinity) {
      // A recorded WebM may not state its length: seeking past the end makes Chromium find it.
      const found = waitFor(video, 'durationchange', left(5000));
      video.currentTime = Number.MAX_SAFE_INTEGER;
      await found;
      duration = video.duration;
    }
    if (!Number.isFinite(duration) || duration <= 0) return report('decode_failed');
    if (duration > maxSeconds) return report('too_long');
    if (width > maxSourceEdge || height > maxSourceEdge) return report('decode_failed');
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    for (const time of pickFrameTimes(duration, stillCount)) {
      if (!left(1)) return report('too_slow');
      const seeked = waitFor(video, 'seeked', left(10000));
      video.currentTime = time;
      if (!(await seeked)) return report(left(1) ? 'decode_failed' : 'too_slow');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (!jpeg) return report('decode_failed');
      if (!(await post('still', jpeg)).ok) return undefined;
    }
    video.removeAttribute('src');
    video.load();
    // The soundtrack only with time to spare, raced against what is left: a slow or missing one
    // means no sound, never a failed video.
    if (duration <= maxAudioSeconds && left(5000) >= 5000) {
      try {
        const decode = blob.arrayBuffer().then((bytes) => new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(bytes));
        const late = new Promise((resolve) => setTimeout(() => resolve(null), left(Infinity) - 2000));
        const decoded = await Promise.race([decode, late]);
        if (decoded && decoded.duration <= maxAudioSeconds) {
          const channels = [];
          for (let c = 0; c < decoded.numberOfChannels; c += 1) channels.push(decoded.getChannelData(c));
          await post('sound', encodeWavPcm16(mixToMono(channels), sampleRate));
        }
      } catch (_error) {
        // No soundtrack, or one Chromium cannot decode: the stills still stand.
      }
    }
    return post('done', JSON.stringify({ durationMs: Math.round(duration * 1000), width, height }));
  } catch (_error) {
    return report('decode_failed');
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

function buildMediaWorkerPageHtml(token, kind = 'audio') {
  const safeToken = /^[a-f0-9]{32}$/.test(String(token || '')) ? String(token) : '';
  const isVideo = kind === 'video';
  const shared = { origin: MEDIA_WORKER_ORIGIN, token: safeToken, sampleRate: MEDIA_SAMPLE_RATE };
  const env = JSON.stringify(isVideo ? {
    ...shared, stillCount: VIDEO_STILL_COUNT, maxEdge: VIDEO_STILL_MAX_EDGE, quality: VIDEO_STILL_JPEG_QUALITY,
    maxSeconds: MAX_VIDEO_SECONDS, maxSourceEdge: MAX_VIDEO_SOURCE_EDGE, maxAudioSeconds: MAX_AUDIO_SECONDS,
    budgetMs: VIDEO_JOB_BUDGET_MS,
  } : { ...shared, maxSeconds: MAX_AUDIO_SECONDS, maxUnprobedBytes: MAX_UNPROBED_SOURCE_BYTES });
  const script = [floatToPcm16, mixToMono, encodeWavPcm16, pickFrameTimes, isVideo ? runVideoJob : runMediaJob]
    .map((fn) => fn.toString()).join('\n') + `\n${isVideo ? 'runVideoJob' : 'runMediaJob'}(${env});\n`;
  return '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${MEDIA_WORKER_CSP}">`
    + `<title>media</title></head><body><script>${script}</script></body></html>`;
}

module.exports = {
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_SOURCE_BYTES,
  MAX_AUDIO_WAV_BYTES,
  MAX_STILL_BYTES,
  MAX_UNPROBED_SOURCE_BYTES,
  MAX_VIDEO_SECONDS,
  MAX_VIDEO_SOURCE_BYTES,
  MIN_AUDIO_MS,
  MEDIA_SAMPLE_RATE,
  MEDIA_WORKER_CSP,
  MEDIA_WORKER_ERROR_CODES,
  VIDEO_JOB_BUDGET_MS,
  MEDIA_WORKER_HOST,
  MEDIA_WORKER_ORIGIN,
  MEDIA_WORKER_PRIVILEGED_SCHEME,
  MEDIA_WORKER_SCHEME,
  VIDEO_STILL_COUNT,
  VIDEO_STILL_MAX_EDGE,
  buildMediaWorkerPageHtml,
  encodeWavPcm16,
  floatToPcm16,
  mixToMono,
  pickFrameTimes,
};
