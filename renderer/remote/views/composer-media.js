'use strict';

// The + sheet & media capture for the phone's message field (row 229, phone C8 + v1.1 inline voice bar & thumbs):
// Photo (with local object-URL thumbnail chip), File, Voice note (live level bar with Cancel, Attach chip, and
// Record & Send), plus Model and Mode (also reachable in 1 tap via openModelModeSheet from the chat header, D3 A).
// Mode offers Ask, Plan and Plan Plus only; Auto is set on the desktop. Nothing here is stored on phone.
const {
  el, clear, button, rowButton, sheet,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const inventoryFileInput = require('../../inventory/file-input.js');
const { encodeWav16kMono, MAX_SECONDS } = require('../remote-wav');
const { refusalText } = require('./inbox-view');

const MIB = 1024 * 1024;
const SIZE_LIMITS = Object.freeze({ image: 12 * MIB, audio: 20 * MIB, file: 8 * MIB });
const MAX_ATTACHMENTS = 8;
const RECORDING_STOP_SECONDS = MAX_SECONDS - 5;
const RUN_MODE_WORDS = Object.freeze(['ask', 'plan', 'plan_plus']);
const LEVEL_BARS = 12;
const voiceDisabledReason = (jt) => jt('remote.pwa.chat.voiceDisabled', 'Needs Tailscale. Use your keyboard’s dictation.');

function modeLabel(word, jt) {
  if (word === 'plan') return jt('remote.pwa.chat.modePlan', 'Plan');
  if (word === 'plan_plus') return jt('remote.pwa.chat.modePlanPlus', 'Plan Plus');
  if (word === 'auto' || word === 'full_auto') return jt('remote.pwa.chat.modeAuto', 'Auto');
  return jt('remote.pwa.chat.modeAsk', 'Ask');
}

function modelLabel(id, models, jt) {
  if (!id) return jt('remote.pwa.chat.modelDefault', 'Default');
  const known = (models || []).find((model) => model.id === id);
  return (known && known.label) || id;
}

function clock(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

async function readBytes(file) {
  if (typeof file.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer());
  throw new Error('unreadable');
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

function createComposerMedia({
  doc, host, state, transport, jt, sessionId, env = {}, getPreferences, onPreferences, onProblem, onChange, onVoiceSend,
}) {
  const node = el(doc, 'div', { className: 'rp-chips', data: { role: 'media' } });
  const chips = [];
  let sheetNode = null;
  let recording = null;
  let uploading = 0;
  let disposed = false;

  function urlApi() {
    const win = doc && doc.defaultView;
    return (win && win.URL) || globalThis.URL || null;
  }

  function revokeThumb(chip) {
    if (!chip || !chip.thumbUrl) return;
    try { urlApi()?.revokeObjectURL?.(chip.thumbUrl); } catch { /* already gone */ }
    chip.thumbUrl = '';
  }

  function support() {
    const media = env.media || {};
    const win = doc.defaultView || {};
    const devices = win.navigator && win.navigator.mediaDevices;
    const getUserMedia = media.getUserMedia || (devices && typeof devices.getUserMedia === 'function' ? devices.getUserMedia.bind(devices) : null);
    return {
      getUserMedia,
      Recorder: media.MediaRecorder || win.MediaRecorder,
      AudioContextClass: media.AudioContext || win.AudioContext || win.webkitAudioContext,
    };
  }

  function voiceAvailable() {
    const session = state.get().session;
    if (session && (session.transport === 'lan_http' || (session.capabilities && session.capabilities.live_mic === false))) return false;
    const have = support();
    return Boolean(have.getUserMedia && have.Recorder && have.AudioContextClass);
  }

  function renderChips() {
    for (const old of [...node.querySelectorAll('[data-role="chip"]')]) old.remove();
    for (const chip of chips) {
      const remove = button(doc, {
        id: 'chip-remove', plain: true, className: 'rp-chip__x', ariaLabel: jt('remote.pwa.chat.removeAttachment', 'Remove {name}', { name: chip.name }), children: ['×'],
      });
      remove.addEventListener('click', () => {
        const at = chips.indexOf(chip);
        if (at >= 0) {
          revokeThumb(chip);
          chips.splice(at, 1);
        }
        renderChips();
        onChange();
      });
      let preview = null;
      if (chip.thumbUrl) {
        preview = doc.createElement('img');
        preview.className = 'rp-chip__img';
        preview.setAttribute('data-remote-thumb', '1');
        preview.setAttribute('alt', '');
        preview.src = chip.thumbUrl;
      }
      node.appendChild(el(doc, 'span', { className: 'rp-chip', data: { role: 'chip' } }, [
        preview,
        el(doc, 'span', { className: 'rp-chip__name', text: chip.name }),
        remove,
      ]));
    }
  }

  function uploadProblem(error) {
    const reason = (error && error.reason) || '';
    if (reason === 'payload_too_large') return jt('remote.pwa.chat.uploadTooBig', 'That is too big for the PC to take.');
    if (reason === 'invalid_request' && error.detail === 'bad_file_type') return jt('remote.pwa.chat.badType', 'That type of file is not supported.');
    if (reason === 'invalid_request' && error.detail === 'audio_unavailable') return jt('remote.pwa.chat.audioUnavailable', 'Jenny cannot use that recording.');
    if (reason === 'rate_limited') return jt('remote.pwa.chat.tooManyUploads', 'Too many uploads. Send this message first.');
    return refusalText(reason, jt);
  }

  async function uploadBytes(kind, name, bytes, { thumbUrl = '', sendImmediately = false } = {}) {
    if (chips.length >= MAX_ATTACHMENTS) {
      if (thumbUrl) try { urlApi()?.revokeObjectURL?.(thumbUrl); } catch { /* ignore */ }
      onProblem(jt('remote.pwa.chat.tooManyAttachments', 'You can attach up to {count} things to one message.', { count: MAX_ATTACHMENTS }));
      return null;
    }
    uploading += 1;
    onChange();
    try {
      const answer = await transport.upload({
        kind, name, scope: 'personal', targetId: sessionId, bytes,
      });
      if (disposed) {
        if (thumbUrl) try { urlApi()?.revokeObjectURL?.(thumbUrl); } catch { /* ignore */ }
        return null;
      }
      chips.push({ id: answer.asset_id, name: String(answer.name || name), kind, thumbUrl });
      renderChips();
      if (sendImmediately && typeof onVoiceSend === 'function') onVoiceSend(answer.asset_id);
      return answer.asset_id;
    } catch (error) {
      if (thumbUrl) try { urlApi()?.revokeObjectURL?.(thumbUrl); } catch { /* ignore */ }
      if (!disposed) onProblem(uploadProblem(error));
      return null;
    } finally {
      uploading -= 1;
      if (!disposed) onChange();
    }
  }

  async function takeFile(kind, file) {
    if (!file) return;
    const limit = SIZE_LIMITS[kind];
    if (file.size > limit) {
      onProblem(jt('remote.pwa.chat.fileTooBig', 'That is too big. The limit is {size} MB.', { size: Math.round(limit / MIB) }));
      return;
    }
    let bytes;
    try { bytes = await readBytes(file); } catch { onProblem(jt('remote.pwa.chat.unreadable', 'Could not read that file.')); return; }
    let thumbUrl = '';
    if (kind === 'image' && typeof urlApi()?.createObjectURL === 'function') {
      try { thumbUrl = urlApi().createObjectURL(file); } catch { thumbUrl = ''; }
    }
    await uploadBytes(kind, file.name, bytes, { thumbUrl });
  }

  function fileChooser(pick, kind, accept) {
    const input = inventoryFileInput(doc, { accept, hidden: true });
    input.setAttribute('data-pick', pick);
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      try { input.value = ''; } catch { /* some phones refuse to reset a chooser */ }
      void takeFile(kind, file);
    });
    host.appendChild(input);
    return input;
  }

  const photoInput = fileChooser('photo', 'image', 'image/*');
  const fileInput = fileChooser('file', 'file', '');

  // ---- inline voice note recording with live level meter ----

  function releaseStream(rec) {
    if (rec.released) return;
    rec.released = true;
    try { if (rec.meterCtx && typeof rec.meterCtx.close === 'function') void rec.meterCtx.close(); } catch { /* ignore */ }
    try { for (const track of rec.stream.getTracks()) track.stop(); } catch { /* already stopped */ }
  }

  function setupMeter(rec, have) {
    try {
      const ctx = new have.AudioContextClass();
      if (typeof ctx.createMediaStreamSource !== 'function' || typeof ctx.createAnalyser !== 'function') {
        if (typeof ctx.close === 'function') void ctx.close();
        return;
      }
      const source = ctx.createMediaStreamSource(rec.stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);
      rec.meterCtx = ctx;
      rec.analyser = analyser;
      rec.bins = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      /* fallback pulse meter */
    }
  }

  function sampleMeter(rec, tick) {
    if (!rec.bars) return;
    if (rec.analyser && rec.bins) {
      rec.analyser.getByteFrequencyData(rec.bins);
      const step = Math.max(1, Math.floor(rec.bins.length / rec.bars.length));
      rec.bars.forEach((bar, i) => {
        const pct = Math.max(18, Math.min(96, Math.round((rec.bins[i * step] / 255) * 100)));
        bar.style.blockSize = `${pct}%`;
      });
      return;
    }
    rec.bars.forEach((bar, i) => {
      const pct = 24 + Math.round(Math.abs(Math.sin((tick + i) * 0.65)) * 64);
      bar.style.blockSize = `${pct}%`;
    });
  }

  function renderRecording() {
    for (const old of [...node.querySelectorAll('[data-role="recording"]')]) old.remove();
    if (!recording) return;
    const rec = recording;
    const cancel = button(doc, {
      id: 'rec-cancel', plain: true, className: 'rp-round', ariaLabel: jt('remote.pwa.chat.recCancel', 'Cancel'), children: [icon(doc, 'x')],
    });
    const attach = button(doc, {
      id: 'rec-stop', plain: true, className: 'rp-round', ariaLabel: jt('remote.pwa.chat.recAttach', 'Attach voice note'), children: [icon(doc, 'check')],
    });
    const sendNow = button(doc, {
      id: 'rec-send', plain: true, className: 'rp-round rp-round--go', ariaLabel: jt('remote.pwa.chat.recSend', 'Send voice note'), children: [icon(doc, 'send')],
    });
    rec.elapsed = el(doc, 'span', { className: 'rp-recbar__time', data: { role: 'elapsed' }, text: clock(0) });
    rec.bars = Array.from({ length: LEVEL_BARS }, () => el(doc, 'span', { className: 'rp-recbar__bar' }));
    cancel.addEventListener('click', () => stopRecording(rec, { cancelled: true, sendNow: false }));
    attach.addEventListener('click', () => stopRecording(rec, { cancelled: false, sendNow: false }));
    sendNow.addEventListener('click', () => stopRecording(rec, { cancelled: false, sendNow: true }));
    node.appendChild(el(doc, 'div', { className: 'rp-field', data: { role: 'recording' } }, [
      el(doc, 'div', { className: 'rp-recbar' }, [
        cancel,
        el(doc, 'span', { className: 'rp-dot', data: { tone: 'waiting' } }),
        el(doc, 'div', { className: 'rp-recbar__bars', aria: { hidden: 'true' } }, rec.bars),
        rec.elapsed,
        attach,
        sendNow,
      ]),
    ]));
    sampleMeter(rec, 0);
  }

  function stopRecording(rec, { cancelled = false, sendNow = false } = {}) {
    if (rec.stopping) return;
    rec.stopping = true;
    rec.cancelled = cancelled;
    rec.sendNow = sendNow;
    clearInterval(rec.timer);
    if (rec.recorder.state === 'inactive') { void finishRecording(rec); return; }
    try { rec.recorder.stop(); } catch { void finishRecording(rec); }
  }

  async function finishRecording(rec) {
    if (rec.finished) return;
    rec.finished = true;
    clearInterval(rec.timer);
    releaseStream(rec);
    if (recording === rec) recording = null;
    if (!disposed) {
      renderRecording();
      onChange();
    }
    if (rec.cancelled || disposed) return;
    try {
      const have = support();
      const parts = [];
      for (const chunk of rec.chunks) parts.push(await readBytes(chunk));
      const context = new have.AudioContextClass();
      let audio;
      try { audio = await context.decodeAudioData(concat(parts).buffer); } finally { if (typeof context.close === 'function') void context.close(); }
      const channels = [];
      for (let i = 0; i < audio.numberOfChannels; i += 1) channels.push(audio.getChannelData(i));
      await uploadBytes('audio', 'voice-note.wav', encodeWav16kMono(channels, audio.sampleRate), { sendImmediately: rec.sendNow === true });
    } catch (error) {
      if (error && error.code === 'too_long') onProblem(jt('remote.pwa.chat.recTooLong', 'That recording is too long. Keep it under ten minutes.'));
      else if (error && error.code === 'empty') onProblem(jt('remote.pwa.chat.recEmpty', 'That recording was empty.'));
      else if (!disposed) onProblem(jt('remote.pwa.chat.recFailed', 'Could not use that recording. Try again.'));
    }
  }

  async function startVoice() {
    closeSheet();
    if (recording || disposed || !voiceAvailable()) return;
    const have = support();
    let stream;
    try { stream = await have.getUserMedia({ audio: true }); } catch {
      onProblem(jt('remote.pwa.chat.micDenied', 'The microphone is not available. Check this page’s permission.'));
      return;
    }
    if (disposed || recording) { try { for (const track of stream.getTracks()) track.stop(); } catch { /* released */ } return; }
    const rec = { stream, chunks: [], startedAt: Date.now(), tick: 0 };
    try {
      rec.recorder = new have.Recorder(stream);
      rec.recorder.ondataavailable = (event) => { if (event.data && event.data.size > 0) rec.chunks.push(event.data); };
      rec.recorder.onstop = () => { void finishRecording(rec); };
      rec.recorder.start();
    } catch {
      releaseStream(rec);
      onProblem(jt('remote.pwa.chat.recFailed', 'Could not use that recording. Try again.'));
      return;
    }
    setupMeter(rec, have);
    recording = rec;
    renderRecording();
    rec.timer = setInterval(() => {
      rec.tick += 1;
      const seconds = (Date.now() - rec.startedAt) / 1000;
      if (rec.elapsed) rec.elapsed.textContent = clock(seconds);
      sampleMeter(rec, rec.tick);
      if (seconds >= RECORDING_STOP_SECONDS) stopRecording(rec, { cancelled: false, sendNow: false });
    }, 220);
    if (rec.timer && typeof rec.timer.unref === 'function') rec.timer.unref();
    onChange();
  }

  // ---- sheets ----

  function closeSheet() {
    if (sheetNode && sheetNode.parentNode) sheetNode.parentNode.removeChild(sheetNode);
    sheetNode = null;
  }

  function showSheet(title, children) {
    closeSheet();
    sheetNode = sheet(doc, { title, children, onDismiss: closeSheet });
    host.appendChild(sheetNode);
  }

  function tick() {
    return el(doc, 'span', { className: 'rp-tick', aria: { label: jt('remote.pwa.chat.selected', 'Selected') } });
  }

  async function choose(patch, applied) {
    closeSheet();
    try {
      const answer = await transport.command('sessions.preferences', { session_id: sessionId, ...patch });
      if (!disposed) onPreferences({ ...applied, ...((answer && answer.preferences) || {}) });
    } catch (error) {
      const reason = (error && error.reason) || '';
      if (!disposed) onProblem(reason === 'desktop_only' ? jt('remote.pwa.chat.changeOnPc', 'That can only be changed on your PC.') : refusalText(reason, jt));
    }
  }

  function modelRows() {
    const current = getPreferences().model || '';
    const models = (state.get().bootstrap && state.get().bootstrap.models) || [];
    const choices = [{ id: '', label: jt('remote.pwa.chat.modelDefault', 'Default'), available: true }, ...models];
    return choices.map((model) => {
      const row = rowButton(doc, {
        title: model.label || model.id,
        fact: model.available === false ? jt('remote.pwa.chat.modelOff', 'Not available') : '',
        trailing: model.id === current ? tick() : null,
        data: { model: model.id },
      });
      if (model.available === false) row.disabled = true;
      row.addEventListener('click', () => { void choose({ preferred_model: model.id }, { model: model.id }); });
      return el(doc, 'li', {}, [row]);
    });
  }

  function modeRows() {
    const current = getPreferences().run_mode || 'ask';
    return RUN_MODE_WORDS.map((word) => {
      const row = rowButton(doc, { title: modeLabel(word, jt), trailing: word === current ? tick() : null, data: { mode: word } });
      row.addEventListener('click', () => { void choose({ run_mode: word }, { run_mode: word }); });
      return el(doc, 'li', {}, [row]);
    });
  }

  function showModels() {
    showSheet(jt('remote.pwa.chat.modelTitle', 'Model'), [el(doc, 'ul', { className: 'rp-list' }, modelRows())]);
  }

  function showModes() {
    showSheet(jt('remote.pwa.chat.modeTitle', 'Mode'), [
      el(doc, 'ul', { className: 'rp-list' }, modeRows()),
      el(doc, 'p', { className: 'rp-note rp-note--block', text: jt('remote.pwa.chat.autoOnDesktop', 'Auto is set on the desktop.') }),
    ]);
  }

  // D3 A: 1-tap Model & Mode sheet opened directly from the chat header subtitle.
  function openModelModeSheet() {
    showSheet(jt('remote.pwa.chat.modelModeTitle', 'Model & Mode'), [
      el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.chat.modelTitle', 'Model') }),
      el(doc, 'ul', { className: 'rp-list' }, modelRows()),
      el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.chat.modeTitle', 'Mode') }),
      el(doc, 'ul', { className: 'rp-list' }, modeRows()),
      el(doc, 'p', { className: 'rp-note rp-note--block', text: jt('remote.pwa.chat.autoOnDesktop', 'Auto is set on the desktop.') }),
    ]);
  }

  function openSheet() {
    const prefs = getPreferences();
    const models = (state.get().bootstrap && state.get().bootstrap.models) || [];
    const voice = voiceAvailable();
    const rows = [
      ['photo', jt('remote.pwa.chat.photo', 'Photo'), jt('remote.pwa.chat.photoFact', 'Camera or library'), () => { closeSheet(); photoInput.click(); }],
      ['file', jt('remote.pwa.chat.file', 'File'), jt('remote.pwa.chat.fileFact', 'Text or code, up to {size} MB', { size: SIZE_LIMITS.file / MIB }), () => { closeSheet(); fileInput.click(); }],
      ['voice', jt('remote.pwa.chat.voice', 'Voice note'), voice ? jt('remote.pwa.chat.voiceFact', 'Jenny hears it as text') : voiceDisabledReason(jt), () => { void startVoice(); }],
      ['model', jt('remote.pwa.chat.model', 'Model'), modelLabel(prefs.model, models, jt), showModels],
      ['mode', jt('remote.pwa.chat.mode', 'Mode'), modeLabel(prefs.run_mode, jt), showModes],
    ].map(([name, title, fact, act]) => {
      const row = rowButton(doc, { title, fact, data: { row: name } });
      if (name === 'voice' && !voice) {
        row.disabled = true;
        row.setAttribute('aria-disabled', 'true');
      } else {
        row.addEventListener('click', act);
      }
      return el(doc, 'li', {}, [row]);
    });
    showSheet(jt('remote.pwa.chat.sheetTitle', 'Add or change'), [el(doc, 'ul', { className: 'rp-list' }, rows)]);
  }

  function clearAttachments() {
    for (const chip of chips) revokeThumb(chip);
    chips.length = 0;
    renderChips();
  }

  function dispose() {
    disposed = true;
    closeSheet();
    clearAttachments();
    const rec = recording;
    recording = null;
    if (rec) {
      rec.cancelled = true;
      clearInterval(rec.timer);
      try { if (rec.recorder.state !== 'inactive') rec.recorder.stop(); } catch { /* already stopped */ }
      releaseStream(rec);
    }
    for (const input of [photoInput, fileInput]) input.remove();
    clear(node);
  }

  return Object.freeze({
    node,
    openSheet,
    openModelModeSheet,
    closeSheet,
    startVoice,
    voiceAvailable,
    attachmentIds: () => chips.map((chip) => chip.id),
    clearAttachments,
    isBusy: () => uploading > 0 || recording !== null,
    isRecording: () => recording !== null,
    dispose,
  });
}

module.exports = {
  createComposerMedia, modeLabel, modelLabel, voiceDisabledReason, RUN_MODE_WORDS,
};
