/**
 * services/main/media-worker-page.js: the page the hidden media worker window runs (row 143 S2).
 *
 * The worker decodes one user-picked audio file into 16 kHz mono PCM16 WAV, inside a sandboxed
 * Chromium page with no Node, no preload and no network. Main serves this page, the one file of the
 * job and a result endpoint on the jenny-media:// scheme (services/main/media-worker.js).
 *
 * The pure helpers below are exported for Node tests and embedded into the page source with
 * Function.prototype.toString(), so the tests cover the same code the page runs. Keep them
 * self-contained: no closures over module scope, no require.
 */
/* global document, OfflineAudioContext -- runMediaJob runs inside the worker page, not in Node. */
'use strict';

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
const MEDIA_SAMPLE_RATE = 16000;
const MAX_AUDIO_SECONDS = 600;
// Audio limits shared by the worker, the intake and the send-time check. The WAV cap and the
// minimum length must equal sidecar/ai/engines/media_input.py MAX_AUDIO_CLIP_BYTES and
// MIN_AUDIO_DURATION_MS (tests/attachment-image-cap-parity.test.js pins them).
const MAX_AUDIO_WAV_BYTES = 19_300_000;
const MIN_AUDIO_MS = 200;
const MAX_AUDIO_SOURCE_BYTES = 100 * 1024 * 1024;
// A compressed source above this size must prove its length by metadata before a full decode.
const MAX_UNPROBED_SOURCE_BYTES = 25 * 1024 * 1024;
// Error codes the page may report; main maps anything else to decode_failed.
const MEDIA_WORKER_ERROR_CODES = Object.freeze(['decode_failed', 'too_long', 'too_short']);

// Same rounding as renderer/features/renderer-dictation-capture.js floatToPcm16.
function floatToPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function mixToMono(channels) {
  const list = Array.isArray(channels) ? channels : [];
  if (list.length === 0) return new Float32Array(0);
  if (list.length === 1) return Float32Array.from(list[0]);
  const length = Math.min(...list.map((channel) => channel.length));
  const out = new Float32Array(length);
  for (let c = 0; c < list.length; c += 1) {
    const channel = list[c];
    for (let i = 0; i < length; i += 1) out[i] += channel[i] / list.length;
  }
  return out;
}

// A canonical 44-byte RIFF/WAVE header followed by little-endian PCM16 mono samples.
function encodeWavPcm16(samples, sampleRate) {
  const pcm = floatToPcm16(samples);
  const dataBytes = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i += 1) view.setInt16(44 + i * 2, pcm[i], true);
  return new Uint8Array(buffer);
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

function buildMediaWorkerPageHtml(token) {
  const safeToken = /^[a-f0-9]{32}$/.test(String(token || '')) ? String(token) : '';
  const env = JSON.stringify({
    origin: MEDIA_WORKER_ORIGIN, token: safeToken, sampleRate: MEDIA_SAMPLE_RATE, maxSeconds: MAX_AUDIO_SECONDS,
    maxUnprobedBytes: MAX_UNPROBED_SOURCE_BYTES,
  });
  const script = [floatToPcm16, mixToMono, encodeWavPcm16, runMediaJob]
    .map((fn) => fn.toString()).join('\n') + `\nrunMediaJob(${env});\n`;
  return '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${MEDIA_WORKER_CSP}">`
    + `<title>media</title></head><body><script>${script}</script></body></html>`;
}

module.exports = {
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_SOURCE_BYTES,
  MAX_AUDIO_WAV_BYTES,
  MAX_UNPROBED_SOURCE_BYTES,
  MIN_AUDIO_MS,
  MEDIA_SAMPLE_RATE,
  MEDIA_WORKER_CSP,
  MEDIA_WORKER_ERROR_CODES,
  MEDIA_WORKER_HOST,
  MEDIA_WORKER_ORIGIN,
  MEDIA_WORKER_PRIVILEGED_SCHEME,
  MEDIA_WORKER_SCHEME,
  buildMediaWorkerPageHtml,
  encodeWavPcm16,
  floatToPcm16,
  mixToMono,
};
