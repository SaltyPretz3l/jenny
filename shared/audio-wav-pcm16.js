/**
 * shared/audio-wav-pcm16.js — Pure PCM16 / 16 kHz mono WAV encoding helpers shared across
 * Desktop media worker (services/main/media-worker-page.js), Desktop dictation capture
 * (renderer/features/renderer-dictation-capture.js), and Remote PWA voice notes
 * (renderer/remote/remote-wav.js).
 *
 * IMPORTANT: floatToPcm16, mixToMono, and encodeWavPcm16 are embedded directly into
 * the sandboxed media worker page via Function.prototype.toString(), so they MUST stay
 * self-contained with zero module-scope closures (except encodeWavPcm16 calling floatToPcm16).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  root.sharedAudioWavPcm16 = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TARGET_RATE = 16000;
  const MAX_SECONDS = 600;
  const HEADER_BYTES = 44;
  const MAX_WAV_BYTES = 19_300_000;
  const MAX_SAMPLES = Math.min(MAX_SECONDS * TARGET_RATE, Math.floor((MAX_WAV_BYTES - HEADER_BYTES) / 2));

  // Self-contained: embedded via Function.prototype.toString() into the media worker page.
  function floatToPcm16(samples) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      const s = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }

  function writeFloatToPcm16(samples, out, offset) {
    for (let i = 0; i < samples.length; i += 1) {
      const s = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
      out[offset + i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
  }

  // Self-contained: embedded via Function.prototype.toString() into the media worker page.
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

  // Self-contained (calls floatToPcm16 only): embedded via Function.prototype.toString() into the media worker page.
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

  function wavError(code, message) {
    const error = new RangeError(message);
    error.code = code;
    return error;
  }

  function monoAt(channels) {
    if (channels.length === 1) return (i) => channels[0][i];
    return (i) => {
      let sum = 0;
      for (const channel of channels) sum += channel[i];
      return sum / channels.length;
    };
  }

  function writeAscii(view, offset, text) {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  }

  // Single-pass resampling directly into one output Uint8Array (~1x WAV bytes peak memory on mobile).
  function encodeWav16kMono(channels, sampleRate) {
    const list = Array.isArray(channels) ? channels.filter((channel) => channel && channel.length > 0) : [];
    const rate = Number(sampleRate);
    if (list.length === 0 || !Number.isFinite(rate) || rate <= 0) throw wavError('empty', 'There is no audio to convert.');
    const inLength = Math.min(...list.map((channel) => channel.length));
    const outLength = Math.floor((inLength * TARGET_RATE) / rate);
    if (outLength < 1) throw wavError('empty', 'There is no audio to convert.');
    if (outLength > MAX_SAMPLES) throw wavError('too_long', 'That recording is too long.');
    const sample = monoAt(list);
    const dataBytes = outLength * 2;
    const bytes = new Uint8Array(HEADER_BYTES + dataBytes);
    const view = new DataView(bytes.buffer);
    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, TARGET_RATE, true);
    view.setUint32(28, TARGET_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, 'data');
    view.setUint32(40, dataBytes, true);
    const step = rate / TARGET_RATE;
    for (let i = 0; i < outLength; i += 1) {
      const position = i * step;
      const low = Math.floor(position);
      const high = Math.min(low + 1, inLength - 1);
      const fraction = position - low;
      const raw = rate === TARGET_RATE ? sample(low) : sample(low) * (1 - fraction) + sample(high) * fraction;
      const clamped = Math.max(-1, Math.min(1, Number.isFinite(raw) ? raw : 0));
      view.setInt16(HEADER_BYTES + i * 2, Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff), true);
    }
    return bytes;
  }

  return {
    TARGET_RATE,
    MAX_SECONDS,
    HEADER_BYTES,
    MAX_WAV_BYTES,
    MAX_SAMPLES,
    floatToPcm16,
    writeFloatToPcm16,
    mixToMono,
    encodeWavPcm16,
    encodeWav16kMono,
  };
});
