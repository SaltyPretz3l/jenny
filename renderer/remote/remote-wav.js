'use strict';

// Voice notes on the phone (row 229, phone C8, owner ruling R18): delegates 16 kHz mono PCM16 WAV
// encoding and audio length caps to shared/audio-wav-pcm16.js.
const { encodeWav16kMono, TARGET_RATE, MAX_SECONDS, MAX_SAMPLES } = require('../../shared/audio-wav-pcm16');

module.exports = {
  encodeWav16kMono, TARGET_RATE, MAX_SECONDS, MAX_SAMPLES,
};
