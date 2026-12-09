'use strict';

// Voice notes on the phone (row 229, phone C8, owner ruling R18): the server accepts audio in exactly one shape,
// a 16 kHz mono PCM16 WAV, so the phone converts what its microphone recorded before it uploads. Pure: samples in,
// bytes out, no DOM and no Web Audio. The cap follows the PC's audio limit (services/main/media-worker-page.js:
// ten minutes and 19.3 MB); a longer recording is refused, never cut without saying so.
const TARGET_RATE = 16000;
const MAX_SECONDS = 600;
const HEADER_BYTES = 44;
const MAX_WAV_BYTES = 19_300_000;
const MAX_SAMPLES = Math.min(MAX_SECONDS * TARGET_RATE, Math.floor((MAX_WAV_BYTES - HEADER_BYTES) / 2));

function wavError(code, message) {
  const error = new RangeError(message);
  error.code = code;
  return error;
}

function writeText(view, at, text) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i));
}

// The average of every channel, one sample at a time, read through `at`.
function monoAt(channels) {
  if (channels.length === 1) return (i) => channels[0][i];
  return (i) => {
    let sum = 0;
    for (const channel of channels) sum += channel[i];
    return sum / channels.length;
  };
}

function encodeWav16kMono(channels, sampleRate) {
  const list = Array.isArray(channels) ? channels.filter((channel) => channel && channel.length > 0) : [];
  const rate = Number(sampleRate);
  if (list.length === 0 || !Number.isFinite(rate) || rate <= 0) throw wavError('empty', 'There is no audio to convert.');
  const inLength = Math.min(...list.map((channel) => channel.length));
  const outLength = Math.floor((inLength * TARGET_RATE) / rate);
  if (outLength < 1) throw wavError('empty', 'There is no audio to convert.');
  if (outLength > MAX_SAMPLES) throw wavError('too_long', 'That recording is too long.');
  const sample = monoAt(list);
  const bytes = new Uint8Array(HEADER_BYTES + outLength * 2);
  const view = new DataView(bytes.buffer);
  const dataSize = outLength * 2;
  writeText(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeText(view, 8, 'WAVE');
  writeText(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(view, 36, 'data');
  view.setUint32(40, dataSize, true);
  const step = rate / TARGET_RATE;
  for (let i = 0; i < outLength; i += 1) {
    // Linear interpolation between the two input samples around this output sample.
    const position = i * step;
    const low = Math.floor(position);
    const high = Math.min(low + 1, inLength - 1);
    const fraction = position - low;
    const value = rate === TARGET_RATE ? sample(low) : sample(low) * (1 - fraction) + sample(high) * fraction;
    const clamped = Math.max(-1, Math.min(1, value));
    view.setInt16(HEADER_BYTES + i * 2, Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767), true);
  }
  return bytes;
}

module.exports = {
  encodeWav16kMono, TARGET_RATE, MAX_SECONDS, MAX_SAMPLES,
};
