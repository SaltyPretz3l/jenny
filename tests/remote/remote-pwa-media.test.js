'use strict';

// The phone's Add sheet (photo, file, voice note), its Model and mode sheets, and the WAV encoder behind voice notes
// (row 229, phone C8; row 277).
// new-test-file: new renderer modules (composer-media.js, remote-wav.js) with no earlier test file.

const assert = require('node:assert/strict');
const test = require('node:test');
const { afterEach } = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { encodeWav16kMono, MAX_SAMPLES } = require('../../renderer/remote/remote-wav');
const { createComposerMedia, voiceDisabledReason } = require('../../renderer/remote/views/composer-media');

const SESSION = 'sess_one';
const MODELS = [
  { id: 'mock-v1', label: 'Mock one', available: true },
  { id: 'mock-off', label: 'Mock off', available: false },
];
const rigs = [];
// A test that fails mid-recording must not leave a timer running.
afterEach(() => { for (const stale of rigs.splice(0)) stale.dispose(); });
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

function ramp(count, scale = 0.5) {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = Math.sin(i / 10) * scale;
  return out;
}

// ---- remote-wav ----

function header(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
  return {
    riff: tag(0), size: view.getUint32(4, true), wave: tag(8), fmt: tag(12), fmtSize: view.getUint32(16, true), format: view.getUint16(20, true),
    channels: view.getUint16(22, true), rate: view.getUint32(24, true), byteRate: view.getUint32(28, true), align: view.getUint16(32, true),
    bits: view.getUint16(34, true), data: tag(36), dataSize: view.getUint32(40, true), view,
  };
}

test('a WAV is 16 kHz mono PCM16 with an exact 44 byte header and a data length of samples times two', () => {
  const bytes = encodeWav16kMono([ramp(16000)], 16000);
  const h = header(bytes);
  assert.equal(h.riff, 'RIFF');
  assert.equal(h.wave, 'WAVE');
  assert.equal(h.fmt, 'fmt ');
  assert.equal(h.fmtSize, 16);
  assert.equal(h.format, 1);
  assert.equal(h.channels, 1);
  assert.equal(h.rate, 16000);
  assert.equal(h.byteRate, 32000);
  assert.equal(h.align, 2);
  assert.equal(h.bits, 16);
  assert.equal(h.data, 'data');
  assert.equal(h.dataSize, 16000 * 2);
  assert.equal(h.size, 36 + h.dataSize);
  assert.equal(bytes.length, 44 + h.dataSize);
});

test('48 kHz becomes one third of the samples and a stereo pair is averaged to mono', () => {
  const third = header(encodeWav16kMono([ramp(48000)], 48000));
  assert.ok(Math.abs(third.dataSize / 2 - 16000) <= 1, `${third.dataSize / 2} samples`);
  const left = new Float32Array(1600).fill(0.5);
  const right = new Float32Array(1600).fill(-0.25);
  const mixed = encodeWav16kMono([left, right], 16000);
  const h = header(mixed);
  assert.equal(h.channels, 1);
  assert.equal(h.view.getInt16(44, true), Math.round(0.125 * 32767));
});

test('samples are clamped to the PCM16 range and the same input always gives the same bytes', () => {
  const loud = Float32Array.from([2, -2, 0.5]);
  const once = encodeWav16kMono([loud], 16000);
  assert.equal(header(once).view.getInt16(44, true), 32767);
  assert.equal(header(once).view.getInt16(46, true), -32768);
  assert.deepEqual(once, encodeWav16kMono([loud], 16000));
});

test('a recording longer than the audio limit is refused, not cut', () => {
  assert.throws(() => encodeWav16kMono([new Float32Array(MAX_SAMPLES + 16000)], 16000), (error) => error.code === 'too_long');
  assert.throws(() => encodeWav16kMono([], 16000), (error) => error.code === 'empty');
});

// ---- the + sheet ----

function rig({
  transportName = 'loopback_https', media, models = MODELS, preferences = { model: '', run_mode: 'ask' }, session = {}, command, upload,
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ session: { transport: transportName, capabilities: { live_mic: transportName !== 'lan_http' } }, bootstrap: { models }, connection: 'open' });
  const calls = [];
  const uploads = [];
  const problems = [];
  const changes = [];
  const transport = {
    async command(operation, params) { calls.push({ operation, params }); return command ? command(operation, params) : { preferences: {} }; },
    async upload(args) {
      uploads.push(args);
      return upload ? upload(args) : { asset_id: `rasset_${'a'.repeat(16)}${uploads.length}`, kind: args.kind, name: args.name, size: args.bytes.length };
    },
  };
  const host = doc.getElementById('host');
  const prefs = { ...preferences };
  const picked = [];
  const mediaCtl = createComposerMedia({
    doc,
    host,
    state,
    transport,
    jt,
    sessionId: SESSION,
    env: { media },
    getPreferences: () => prefs,
    getSession: () => session,
    onPreferences: (next) => { Object.assign(prefs, next); picked.push(next); },
    onProblem: (text) => problems.push(text),
    onChange: () => changes.push(true),
  });
  host.appendChild(mediaCtl.node);
  rigs.push(mediaCtl);
  const q = (selector) => host.querySelector(selector);
  return {
    dom, doc, state, host, calls, uploads, problems, changes, picked, mediaCtl, q, all: (selector) => [...host.querySelectorAll(selector)],
  };
}

test('the Add sheet lists Photo, File and Voice note only', () => {
  const r = rig();
  r.mediaCtl.openSheet();
  assert.equal(r.q('[data-role="sheet"]').getAttribute('aria-label'), 'Add');
  assert.deepEqual(r.all('[data-row]').map((row) => row.getAttribute('data-row')), ['photo', 'file', 'voice']);
});

test('the mode sheet says what each mode does and shows Auto greyed without Full control', () => {
  const r = rig();
  r.mediaCtl.openModes();
  assert.equal(r.q('[data-role="sheet"]').getAttribute('aria-label'), 'What Jenny may do');
  assert.deepEqual(r.all('[data-mode]').map((row) => row.getAttribute('data-mode')), ['ask', 'plan', 'plan_plus', 'auto']);
  assert.deepEqual(r.all('[data-mode] .rp-opt__note').map((note) => note.textContent), [
    'Asks before each change or command', 'Looks and plans, changes nothing', 'Plans with you, then works through it',
    'Needs Full control, which you turn on at your PC.',
  ]);
  assert.deepEqual(r.all('.rp-subhead').map((head) => head.textContent), ['Without asking', 'Use your PC']);
  assert.equal(r.q('[data-mode="ask"]').getAttribute('aria-pressed'), 'true');
  assert.equal(r.q('[data-mode="auto"]').disabled, true);
  assert.equal(r.q('[data-mode="auto"]').getAttribute('aria-pressed'), 'false');
});

test('choosing a mode sends only ask, plan or plan_plus', async () => {
  const r = rig();
  for (const [word, label] of [['plan', 'Plan'], ['plan_plus', 'Plan Plus'], ['ask', 'Ask']]) {
    r.mediaCtl.openModes();
    const row = r.q(`[data-mode="${word}"]`);
    assert.match(row.textContent, new RegExp(label));
    row.click();
    await settle();
  }
  assert.deepEqual(r.calls.map((call) => [call.operation, call.params]), [
    ['sessions.preferences', { session_id: SESSION, run_mode: 'plan' }],
    ['sessions.preferences', { session_id: SESSION, run_mode: 'plan_plus' }],
    ['sessions.preferences', { session_id: SESSION, run_mode: 'ask' }],
  ]);
  assert.equal(r.q('[data-role="sheet"]'), null, 'the sheet closes after a choice');
});

test('a chat on Auto or Full Auto shows it pressed, and Full Auto is listed only in Jenny\'s own chat', () => {
  const auto = rig({ preferences: { model: '', run_mode: 'auto' } });
  auto.mediaCtl.openModes();
  assert.equal(auto.q('[data-mode="auto"]').getAttribute('aria-pressed'), 'true');
  assert.equal(auto.q('[data-mode="full_auto"]'), null);
  const jenny = rig({ preferences: { model: '', run_mode: 'full_auto' }, session: { is_primary_jenny: true } });
  jenny.mediaCtl.openModes();
  const full = jenny.q('[data-mode="full_auto"]');
  assert.equal(full.querySelector('.rp-opt__t').firstChild.textContent, 'Full Auto');
  assert.equal(full.disabled, true);
  assert.equal(full.getAttribute('aria-pressed'), 'true');
  assert.equal(jenny.q('[data-mode="auto"]').getAttribute('aria-pressed'), 'false');
});

test('a refused mode change shows the server refusal and leaves the mode alone', async () => {
  const r = rig({ command: async () => { const error = new Error('refused'); error.reason = 'desktop_only'; throw error; } });
  r.mediaCtl.openModes();
  r.q('[data-mode="plan"]').click();
  await settle();
  assert.equal(r.picked.length, 0);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /PC/);
});

test('the model list shows configured models, disables an unavailable one and sends the pick', async () => {
  const r = rig();
  r.mediaCtl.openModels();
  assert.equal(r.q('[data-role="sheet"]').getAttribute('aria-label'), 'Model');
  assert.equal(r.q('[data-model="mock-off"]').disabled, true);
  assert.match(r.q('[data-model="mock-off"]').textContent, /Not available/);
  assert.equal(r.q('[data-model=""]').getAttribute('aria-pressed'), 'true');
  r.q('[data-model="mock-v1"]').click();
  await settle();
  assert.deepEqual(r.calls[0], { operation: 'sessions.preferences', params: { session_id: SESSION, preferred_model: 'mock-v1' } });
  assert.deepEqual(r.picked[0].model, 'mock-v1');
});

// ---- voice note availability ----

test('the Voice note row is disabled with its reason on home Wi-Fi, never removed', () => {
  const r = rig({ transportName: 'lan_http', media: fakeMedia().media });
  r.mediaCtl.openSheet();
  const row = r.q('[data-row="voice"]');
  assert.ok(row, 'the row is still there');
  assert.equal(row.disabled, true);
  assert.equal(row.textContent.includes(voiceDisabledReason(jt)), true);
  assert.equal(voiceDisabledReason(jt), 'Needs Tailscale. Use your keyboard’s dictation.');
});

test('the Voice note row is disabled with the same reason when the phone has no MediaRecorder or microphone', () => {
  for (const media of [undefined, { getUserMedia: async () => ({}), AudioContext: function Ctx() {} }, { MediaRecorder: function Rec() {}, AudioContext: function Ctx() {} }]) {
    const r = rig({ media });
    r.mediaCtl.openSheet();
    assert.equal(r.q('[data-row="voice"]').disabled, true);
    assert.match(r.q('[data-row="voice"]').textContent, /Needs Tailscale/);
  }
});

// ---- voice note recording ----

function fakeMedia(counters = {}) {
  const dom = new JSDOM('<!doctype html><body></body>');
  const log = { stopped: 0, started: 0, closed: 0, ...counters };
  class FakeRecorder {
    constructor(stream) { this.stream = stream; this.state = 'inactive'; }

    start() { this.state = 'recording'; log.started += 1; }

    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new dom.window.Blob([new Uint8Array([1, 2, 3, 4])]) });
      this.onstop?.();
    }
  }
  class FakeAudioContext {
    async decodeAudioData() { return { sampleRate: 48000, numberOfChannels: 1, getChannelData: () => ramp(48000) }; }

    async close() { log.closed += 1; }
  }
  const media = {
    getUserMedia: async () => ({ getTracks: () => [{ stop: () => { log.stopped += 1; } }] }),
    MediaRecorder: FakeRecorder,
    AudioContext: FakeAudioContext,
  };
  return { media, log };
}

test('a voice note records, shows Stop and Cancel, converts to a 16 kHz mono WAV and uploads it for this chat', async () => {
  const { media, log } = fakeMedia();
  const r = rig({ media });
  r.mediaCtl.openSheet();
  assert.equal(r.q('[data-row="voice"]').disabled, false);
  r.q('[data-row="voice"]').click();
  await settle();
  assert.equal(r.mediaCtl.isRecording(), true);
  assert.ok(r.q('[data-action="rec-stop"]'));
  assert.ok(r.q('[data-action="rec-cancel"]'));
  assert.match(r.q('[data-role="elapsed"]').textContent, /^0:0\d$/);
  r.q('[data-action="rec-stop"]').click();
  await settle();
  assert.equal(r.uploads.length, 1);
  const upload = r.uploads[0];
  assert.equal(upload.kind, 'audio');
  assert.equal(upload.scope, 'personal');
  assert.equal(upload.targetId, SESSION);
  assert.match(upload.name, /\.wav$/);
  const h = header(upload.bytes);
  assert.equal(h.riff, 'RIFF');
  assert.equal(h.rate, 16000);
  assert.equal(h.channels, 1);
  assert.equal(r.mediaCtl.attachmentIds().length, 1);
  assert.equal(r.mediaCtl.isRecording(), false);
  assert.equal(log.stopped, 1, 'the microphone is released');
});

test('cancelling a recording uploads nothing and releases the microphone', async () => {
  const { media, log } = fakeMedia();
  const r = rig({ media });
  r.mediaCtl.openSheet();
  r.q('[data-row="voice"]').click();
  await settle();
  r.q('[data-action="rec-cancel"]').click();
  await settle();
  assert.equal(r.uploads.length, 0);
  assert.equal(log.stopped, 1);
  assert.equal(r.mediaCtl.isRecording(), false);
});

test('leaving the chat mid-recording stops the recorder and releases the microphone', async () => {
  const { media, log } = fakeMedia();
  const r = rig({ media });
  r.mediaCtl.openSheet();
  r.q('[data-row="voice"]').click();
  await settle();
  r.mediaCtl.dispose();
  await settle();
  assert.equal(log.stopped, 1);
  assert.equal(r.uploads.length, 0);
  assert.equal(r.mediaCtl.isRecording(), false);
});

// ---- photo and file ----

function choose(r, rowName, accept, file) {
  r.mediaCtl.openSheet();
  r.q(`[data-row="${rowName}"]`).click();
  const input = r.host.querySelector(`input[type="file"][data-pick="${rowName}"]`);
  assert.ok(input, 'a hidden file chooser exists');
  if (accept) assert.match(input.accept, accept);
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new r.dom.window.Event('change'));
}

test('a photo and a file upload with this chat as the target and show a chip per attachment', async () => {
  const r = rig();
  const File = r.dom.window.File;
  choose(r, 'photo', /image/, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'IMG_1.png', { type: 'image/png' }));
  await settle();
  choose(r, 'file', null, new File([new TextEncoder().encode('hello')], 'notes<b>.txt', { type: 'text/plain' }));
  await settle();
  assert.deepEqual(r.uploads.map((u) => [u.kind, u.name, u.scope, u.targetId]), [
    ['image', 'IMG_1.png', 'personal', SESSION],
    ['file', 'notes<b>.txt', 'personal', SESSION],
  ]);
  assert.equal(r.mediaCtl.attachmentIds().length, 2);
  const chips = r.all('[data-role="chip"]');
  assert.equal(chips.length, 2);
  assert.equal(chips[1].textContent.includes('notes<b>.txt'), true);
  assert.equal(chips[1].querySelector('b'), null, 'a file name is text, never markup');
  chips[0].querySelector('[data-action="chip-remove"]').click();
  assert.equal(r.mediaCtl.attachmentIds().length, 1);
  r.mediaCtl.clearAttachments(r.mediaCtl.attachmentIds());
  assert.equal(r.mediaCtl.attachmentIds().length, 0);
});

test('a file over the size limit is refused on the phone with a plain line and nothing is uploaded', async () => {
  const r = rig();
  const big = new r.dom.window.File([new Uint8Array(9 * 1024 * 1024)], 'big.txt', { type: 'text/plain' });
  choose(r, 'file', null, big);
  await settle();
  assert.equal(r.uploads.length, 0);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /too big/i);
});

test('a refused upload shows the server reason and adds no chip', async () => {
  const r = rig({ upload: async () => { const error = new Error('refused'); error.reason = 'invalid_request'; error.detail = 'bad_file_type'; throw error; } });
  choose(r, 'photo', /image/, new r.dom.window.File([new Uint8Array([1])], 'x.heic', { type: 'image/heic' }));
  await settle();
  assert.equal(r.all('[data-role="chip"]').length, 0);
  assert.match(r.problems[0], /type/i);
});

test('v1.1: Record & Send uploads WAV and invokes onVoiceSend callback immediately', async () => {
  const { media } = fakeMedia();
  let voiceSent = 0;
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ session: { transport: 'loopback_https', capabilities: { live_mic: true } }, bootstrap: { models: MODELS }, connection: 'open' });
  const uploads = [];
  const transport = {
    async command() { return { preferences: {} }; },
    async upload(args) { uploads.push(args); return { asset_id: `rasset_${'b'.repeat(20)}`, kind: args.kind, name: args.name, size: args.bytes.length }; },
  };
  const host = doc.getElementById('host');
  const mediaCtl = createComposerMedia({
    doc,
    host,
    state,
    transport,
    jt,
    sessionId: SESSION,
    env: { media },
    getPreferences: () => ({ model: '', run_mode: 'ask' }),
    onPreferences() {},
    onProblem() {},
    onChange() {},
    onVoiceSend: () => { voiceSent += 1; },
  });
  host.appendChild(mediaCtl.node);
  rigs.push(mediaCtl);
  mediaCtl.openSheet();
  host.querySelector('[data-row="voice"]').click();
  await settle();
  assert.ok(host.querySelector('[data-action="rec-send"]'));
  host.querySelector('[data-action="rec-send"]').click();
  await settle();
  assert.equal(uploads.length, 1);
  assert.equal(voiceSent, 1);
});

test('v1.1: photo chip renders an object-URL thumbnail and revokes it on remove', async () => {
  const r = rig();
  const revoked = [];
  r.dom.window.URL.createObjectURL = () => 'blob:mock-thumb-1';
  r.dom.window.URL.revokeObjectURL = (url) => revoked.push(url);
  choose(r, 'photo', /image/, new r.dom.window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' }));
  await settle();
  const thumb = r.q('.rp-chip__img');
  assert.ok(thumb);
  assert.equal(thumb.getAttribute('src'), 'blob:mock-thumb-1');
  r.q('[data-action="chip-remove"]').click();
  assert.deepEqual(revoked, ['blob:mock-thumb-1']);
});

// ---- Mark up on a waiting photo ----

const png = (r, name = 'shot.png', type = 'image/png') => new r.dom.window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type });

test('a waiting PNG, JPEG or WebP thumbnail is a Mark up button; other files are as they were', async () => {
  const r = rig();
  choose(r, 'photo', /image/, png(r));
  await settle();
  const mark = r.q('[data-action="chip-markup"]');
  assert.equal(mark.tagName, 'BUTTON');
  assert.equal(mark.getAttribute('aria-label'), 'Mark up shot.png');
  assert.ok(mark.querySelector('[data-rp-icon="pen"]'), 'the pencil shows without hover');
  assert.equal(mark.hasAttribute('data-marked'), false);
  choose(r, 'photo', /image/, png(r, 'a.gif', 'image/gif'));
  choose(r, 'file', null, png(r, 'b.png'));
  await settle();
  assert.equal(r.all('[data-action="chip-markup"]').length, 1);
});
