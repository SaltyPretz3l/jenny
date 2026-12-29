'use strict';

// The message box's sheets & media capture (row 229, phone C8 + v1.1 inline voice bar & thumbs; row 277). Add: Photo
// (with local object-URL thumbnail chip), File and Voice note (live level bar with Cancel, Attach chip, and Record &
// Send). Model and the mode have sheets of their own. Any phone picks Ask, Plan or Plan Plus; what needs Full control
// is in chat-pc.js and greyed without it. Nothing here is stored on phone.
const {
  el, clear, button, rowButton,
} = require('../remote-dom');
const { openSheet: openBottomSheet } = require('../remote-overlay');
const { enter, collapse } = require('../remote-motion');
const { icon } = require('../remote-icons');
const { card, optionRow } = require('../remote-places');
const inventoryFileInput = require('../../inventory/file-input.js');
const { encodeWav16kMono, MAX_SECONDS } = require('../remote-wav');
const { refusalText } = require('./inbox-view');
const { cards: pcCards, shownMode } = require('./chat-pc');
const { createPhoneMarkup, canMarkUp } = require('./picture-markup');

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
  if (word === 'auto') return jt('remote.pwa.chat.modeAuto', 'Auto');
  if (word === 'full_auto') return jt('remote.pwa.chat.modeFullAuto', 'Full Auto');
  return jt('remote.pwa.chat.modeAsk', 'Ask');
}

function modelLabel(id, models, jt) {
  if (!id) return jt('remote.pwa.chat.modelDefault', 'Default');
  const known = (models || []).find((model) => model.id === id);
  return (known && known.label) || id;
}

// How a model file was packed (its quantization, its format): the end of a long name, and no help on a small button.
const PACKING = /[-_.](?:i?q\d\w*|b?f(?:16|32)|gguf|ud)$/i;

function withoutPacking(label) {
  let text = label;
  while (PACKING.test(text)) text = text.replace(PACKING, '');
  return text || label;
}

// The name on the message box. Two models that differ only in how they were packed keep their full names.
function shortModelLabel(id, models, jt) {
  const label = modelLabel(id, models, jt);
  if (!id) return label;
  const short = withoutPacking(label);
  const shared = (models || []).some((model) => model.id !== id && withoutPacking(model.label || model.id) === short);
  return shared ? label : short;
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
  doc, host, state, transport, jt, sessionId, env = {}, getPreferences, getSession = () => null, onPreferences, onProblem, onChange,
  onVoiceSend, isSending = () => false,
}) {
  const node = el(doc, 'div', { className: 'rp-chips', data: { role: 'media' } });
  const chips = [];
  let openedSheet = null;
  let recording = null;
  let disposed = false;
  let marked = 0; // numbers the thumbnail buttons: a swapped chip keeps its number, so focus finds it again
  const markup = createPhoneMarkup(doc, { jt, host: () => host, onProblem });

  function urlApi() {
    const win = doc && doc.defaultView;
    return (win && win.URL) || globalThis.URL || null;
  }

  function revokeThumb(chip) {
    if (!chip || !chip.thumbUrl) return;
    try { urlApi()?.revokeObjectURL?.(chip.thumbUrl); } catch { /* already gone */ }
    chip.thumbUrl = '';
  }

  // A chip that leaves for good lets go of its picture, its original and its marks.
  function drop(chip) {
    revokeThumb(chip);
    chip.original = null;
    chip.marks = [];
  }

  function thumbFor(blob) {
    if (typeof urlApi()?.createObjectURL !== 'function') return '';
    try { return urlApi().createObjectURL(blob); } catch { return ''; }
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

  // ---- chips: shown as soon as something is picked, busy until the PC has it ----

  function createChip({ name, kind, thumbUrl, original = null, originalName = name, marks = [], markKey = '' }) {
    // `original` is kept for Mark up: it opens on that, with `marks` put back.
    const chip = { id: '', name, kind, thumbUrl, original, originalName, marks, markKey: '', failed: false };
    let preview = null;
    if (thumbUrl) {
      preview = doc.createElement('img');
      preview.className = 'rp-chip__img';
      preview.setAttribute('data-remote-thumb', '1');
      preview.setAttribute('alt', '');
      preview.src = thumbUrl;
    }
    chip.label = el(doc, 'span', { className: 'rp-chip__name' });
    chip.ring = el(doc, 'span', { className: 'rp-chip__ring', aria: { hidden: 'true' } });
    chip.remover = button(doc, { id: 'chip-remove', plain: true, className: 'rp-chip__x', children: ['×'] });
    chip.remover.addEventListener('click', () => { removeChip(chip); onChange(); });
    let picture = preview;
    if (kind === 'image' && original && canMarkUp(original.type)) {
      marked += markKey ? 0 : 1;
      chip.markKey = markKey || `markup:${marked}`;
      chip.mark = button(doc, {
        id: 'chip-markup', plain: true, className: 'rp-chip__mark', dataset: { key: chip.markKey },
        children: [preview, el(doc, 'span', { className: 'rp-chip__badge', aria: { hidden: 'true' } }, [icon(doc, 'pen', 'rp-ico--sm')])],
      });
      if (marks.length) chip.mark.setAttribute('data-marked', 'true');
      chip.mark.addEventListener('click', () => markUp(chip));
      picture = chip.mark;
    }
    chip.node = el(doc, 'span', { className: 'rp-chip', data: { role: 'chip' } }, [picture, chip.label, chip.ring, chip.remover]);
    paintChip(chip);
    return chip;
  }

  function paintChip(chip) {
    chip.label.textContent = chip.name;
    chip.remover.setAttribute('aria-label', jt('remote.pwa.chat.removeAttachment', 'Remove {name}', { name: chip.name }));
    chip.mark?.setAttribute('aria-label', chip.marks.length
      ? jt('remote.pwa.markup.change', 'Marked up. Change {name}', { name: chip.name })
      : jt('remote.pwa.markup.open', 'Mark up {name}', { name: chip.name }));
    chip.node.toggleAttribute('data-failed', chip.failed);
    if (chip.id || chip.failed) {
      chip.ring.remove();
      chip.node.removeAttribute('aria-busy');
    } else {
      chip.node.setAttribute('aria-busy', 'true');
    }
  }

  // The recording bar stays last; chips line up before it.
  function showChip(chip, before = node.querySelector('[data-role="recording"]')) {
    node.insertBefore(chip.node, before);
    enter(chip.node, 'pop');
  }

  function removeChip(chip) {
    const at = chips.indexOf(chip);
    if (at < 0) return;
    chips.splice(at, 1);
    drop(chip);
    collapse(chip.node);
  }

  // The ready chips, taken off the field with their pictures: they go with a message that is on its way.
  function takeAttachments() {
    const taken = chips.filter((chip) => chip.id);
    for (const chip of taken) {
      chips.splice(chips.indexOf(chip), 1);
      chip.node.remove();
    }
    return taken;
  }

  function restoreAttachments(taken) {
    const first = node.firstChild;
    chips.unshift(...taken);
    for (const chip of taken) showChip(chip, first);
  }

  function releaseAttachments(taken) {
    for (const chip of taken) drop(chip);
  }

  function uploadProblem(error) {
    const reason = (error && error.reason) || '';
    if (reason === 'payload_too_large') return jt('remote.pwa.chat.uploadTooBig', 'That is too big for the PC to take.');
    if (reason === 'invalid_request' && error.detail === 'bad_file_type') return jt('remote.pwa.chat.badType', 'That type of file is not supported.');
    if (reason === 'invalid_request' && error.detail === 'audio_unavailable') return jt('remote.pwa.chat.audioUnavailable', 'Jenny cannot use that recording.');
    if (reason === 'rate_limited') return jt('remote.pwa.chat.tooManyUploads', 'Too many uploads. Send this message first.');
    return refusalText(reason, jt);
  }

  // A chip that was taken away (or a closed page) drops whatever arrives for it later.
  function failChip(chip, text) {
    if (disposed || !chips.includes(chip)) return null;
    if (chip.marks.length) {
      // Kept with its marks, never sent: no id, so Send goes on refusing until it is added or removed.
      chip.failed = true;
      paintChip(chip);
      onProblem(`${text} ${jt('remote.pwa.markup.notAdded', 'The marked-up picture is not added. Open Mark up and press Done to try again, or remove it.')}`);
    } else {
      removeChip(chip);
      onProblem(text);
    }
    onChange();
    return null;
  }

  const uploadBytes = (kind, name, bytes) => transport.upload({
    kind, name, scope: 'personal', targetId: sessionId, bytes,
  });

  // `replaces`: a chip this one takes the place of. Whatever still arrives for that one is dropped with it.
  async function attach(kind, name, load, { sendImmediately = false, replaces = null, ...picture } = {}) {
    const { thumbUrl = '' } = picture;
    if (!replaces && chips.length >= MAX_ATTACHMENTS) {
      revokeThumb({ thumbUrl });
      onProblem(jt('remote.pwa.chat.tooManyAttachments', 'You can attach up to {count} things to one message.', { count: MAX_ATTACHMENTS }));
      return null;
    }
    const chip = createChip({ ...picture, name, kind, markKey: replaces?.markKey });
    // Kept so it can be sent up again after the PC used up an upload and refused the message (JB-485).
    chip.load = load;
    if (replaces) {
      chips.splice(chips.indexOf(replaces), 1, chip);
      replaces.node.replaceWith(chip.node);
      drop(replaces);
    } else {
      chips.push(chip);
      showChip(chip);
    }
    onChange();
    return sendChip(chip, sendImmediately);
  }

  async function sendChip(chip, sendImmediately = false) {
    const { kind, name } = chip;
    if (chip.failed) {
      chip.failed = false;
      chip.node.insertBefore(chip.ring, chip.remover);
      paintChip(chip);
      onChange();
    }
    let bytes;
    try { bytes = await chip.load(); } catch { return failChip(chip, jt('remote.pwa.chat.unreadable', 'Could not read that file.')); }
    if (!chips.includes(chip)) return null;
    try {
      const answer = await uploadBytes(kind, name, bytes);
      if (disposed || !chips.includes(chip)) return null;
      chip.id = answer.asset_id;
      chip.name = String(answer.name || name);
      paintChip(chip);
      onChange();
      if (sendImmediately && typeof onVoiceSend === 'function') onVoiceSend(answer.asset_id);
      return answer.asset_id;
    } catch (error) {
      return failChip(chip, uploadProblem(error));
    }
  }

  async function takeFile(kind, file) {
    if (!file) return;
    const limit = SIZE_LIMITS[kind];
    if (file.size > limit) {
      onProblem(jt('remote.pwa.chat.fileTooBig', 'That is too big. The limit is {size} MB.', { size: Math.round(limit / MIB) }));
      return;
    }
    const image = kind === 'image';
    await attach(kind, file.name, () => readBytes(file), { thumbUrl: image ? thumbFor(file) : '', original: image ? file : null });
  }

  // ---- mark up a waiting photo ----

  // Done: the new picture takes the chip's place at once, so the old upload can no longer go with a message. With
  // every mark taken away (`made` is null) that new picture is the original again.
  function swapPicture(chip, made) {
    if (disposed || !chips.includes(chip)) return;
    const blob = made ? made.blob : chip.original;
    void attach('image', made ? made.name : chip.originalName, () => readBytes(blob), {
      replaces: chip, thumbUrl: thumbFor(blob), original: chip.original, originalName: chip.originalName, marks: made ? made.marks : [],
    });
  }

  function editPicture(chip) {
    void markup.open({
      opener: chip.mark,
      blob: chip.original,
      name: chip.originalName,
      marks: chip.marks,
      mimeType: chip.original?.type,
      maxBytes: SIZE_LIMITS.image,
      isShown: () => !disposed && chips.includes(chip),
      onDone: async (made) => swapPicture(chip, made),
      // Done with nothing changed is the other try for a picture the PC did not take.
      onClose: (reason) => { if (reason === 'unchanged' && chip.failed && chips.includes(chip)) void sendChip(chip); },
    });
  }

  function markUp(chip) {
    // The message on its way already names this picture as it is.
    if (isSending()) {
      onProblem(jt('remote.pwa.markup.sending', 'This picture is being sent, so it cannot be changed now.'));
      return;
    }
    if (!chip.marks.length) { editPicture(chip); return; }
    showSheet(chip.name, [card(doc, [
      optionRow(doc, {
        label: jt('remote.pwa.markup.changeMarks', 'Change marks'), data: { markup: 'change' }, onPick: () => { closeSheet(); editPicture(chip); },
      }),
      optionRow(doc, {
        label: jt('remote.pwa.markup.startOver', 'Start over'), data: { markup: 'start-over' },
        onPick: () => {
          closeSheet();
          swapPicture(chip, null);
          // The sheet gave focus back to a button that has just been replaced.
          chips.find((other) => other.markKey === chip.markKey)?.mark?.focus({ preventScroll: true });
        },
      }),
    ])]);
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
    const bar = el(doc, 'div', { className: 'rp-field', data: { role: 'recording' } }, [
      el(doc, 'div', { className: 'rp-recbar' }, [
        cancel,
        el(doc, 'span', { className: 'rp-dot', data: { tone: 'waiting' } }),
        el(doc, 'div', { className: 'rp-recbar__bars', aria: { hidden: 'true' } }, rec.bars),
        rec.elapsed,
        attach,
        sendNow,
      ]),
    ]);
    node.appendChild(bar);
    enter(bar, 'rise', { duration: 'fast' });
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
      const wav = encodeWav16kMono(channels, audio.sampleRate);
      await attach('audio', 'voice-note.wav', async () => wav, { sendImmediately: rec.sendNow === true });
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
    if (openedSheet) openedSheet.close();
    openedSheet = null;
  }

  function showSheet(title, children) {
    closeSheet();
    openedSheet = openBottomSheet(doc, host, { title, children });
  }

  async function choose(patch, applied, operation = 'sessions.preferences') {
    closeSheet();
    try {
      const answer = await transport.command(operation, { session_id: sessionId, ...patch });
      if (disposed) return;
      onPreferences({ ...applied, ...((answer && answer.preferences) || {}) });
    } catch (error) {
      const reason = (error && error.reason) || '';
      // A check the person closed: nothing changed, and they know it.
      if (!disposed && reason !== 'check_needed') onProblem(reason === 'desktop_only' ? jt('remote.pwa.chat.changeOnPc', 'That can only be changed on your PC.') : refusalText(reason, jt));
    }
  }

  function openModels() {
    const current = getPreferences().model || '';
    const models = (state.get().bootstrap && state.get().bootstrap.models) || [];
    const choices = [{ id: '', label: jt('remote.pwa.chat.modelDefault', 'Default') }, ...models];
    showSheet(jt('remote.pwa.chat.modelTitle', 'Model'), [card(doc, choices.map((model) => optionRow(doc, {
      label: model.label || model.id,
      note: model.available === false ? jt('remote.pwa.chat.modelOff', 'Not available') : '',
      pressed: model.id === current,
      disabled: model.available === false,
      data: { model: model.id },
      onPick: () => { void choose({ preferred_model: model.id }, { model: model.id }); },
    })))]);
  }

  function openModes() {
    const prefs = getPreferences();
    const current = shownMode(prefs);
    const notes = {
      ask: jt('remote.pwa.chat.modeAskNote', 'Asks before each change or command'),
      plan: jt('remote.pwa.chat.modePlanNote', 'Looks and plans, changes nothing'),
      plan_plus: jt('remote.pwa.chat.modePlanPlusNote', 'Plans with you, then works through it'),
    };
    const picks = RUN_MODE_WORDS.map((word) => optionRow(doc, {
      label: modeLabel(word, jt),
      note: notes[word],
      pressed: word === current,
      data: { mode: word },
      onPick: () => { void choose({ run_mode: word }, { run_mode: word }); },
    }));
    showSheet(jt('remote.pwa.chat.mayDoTitle', 'What Jenny may do'), [
      card(doc, picks),
      ...pcCards(doc, {
        jt, prefs, desktopTools: getSession()?.desktop_only_tools, isJennyChat: getSession()?.is_primary_jenny === true, pick: pickOnPc,
      }),
    ]);
  }

  function pickOnPc(kind, value) {
    if (kind === 'mode') void choose({ run_mode: value }, { run_mode: value });
    else if (kind === 'full_auto') void choose({}, {}, 'full_auto.arm');
    else void choose({ tools: { [kind]: value } }, {});
  }

  function openSheet() {
    const voice = voiceAvailable();
    const rows = [
      ['photo', jt('remote.pwa.chat.photo', 'Photo'), jt('remote.pwa.chat.photoFact', 'Camera or library'), () => { closeSheet(); photoInput.click(); }],
      ['file', jt('remote.pwa.chat.file', 'File'), jt('remote.pwa.chat.fileFact', 'Text or code, up to {size} MB', { size: SIZE_LIMITS.file / MIB }), () => { closeSheet(); fileInput.click(); }],
      ['voice', jt('remote.pwa.chat.voice', 'Voice note'), voice ? jt('remote.pwa.chat.voiceFact', 'Jenny hears it as text') : voiceDisabledReason(jt), () => { void startVoice(); }],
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
    showSheet(jt('remote.pwa.chat.add', 'Add'), [el(doc, 'ul', { className: 'rp-list' }, rows)]);
  }

  // What has been sent leaves the field; anything added since stays (JB-520).
  function clearAttachments(ids) {
    for (const chip of chips.filter((other) => ids.includes(other.id))) removeChip(chip);
  }

  // The PC lets go of an upload when it reads it for a message, also one it then refuses: send those up again. A chip
  // whose upload fails keeps its old id, so the next refusal tries once more.
  async function renewAttachments(ids) {
    for (const chip of chips.filter((other) => ids.includes(other.id))) {
      const old = chip.id;
      chip.id = '';
      paintChip(chip);
      onChange();
      try {
        chip.id = (await uploadBytes(chip.kind, chip.name, await chip.load())).asset_id;
      } catch (error) {
        chip.id = old;
        if (!disposed && chips.includes(chip)) onProblem(uploadProblem(error));
      }
      if (disposed) return;
      paintChip(chip);
      onChange();
    }
  }

  function dispose() {
    disposed = true;
    markup.dispose();
    closeSheet();
    releaseAttachments(chips);
    chips.length = 0;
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
    openModels,
    openModes,
    closeSheet,
    startVoice,
    voiceAvailable,
    attachmentIds: () => chips.filter((chip) => chip.id).map((chip) => chip.id),
    clearAttachments,
    renewAttachments,
    // Only pictures can go with a change of course (JB-485).
    hasFiles: () => chips.some((chip) => chip.kind !== 'image'),
    takeAttachments,
    restoreAttachments,
    releaseAttachments,
    isBusy: () => recording !== null || chips.some((chip) => !chip.id),
    isRecording: () => recording !== null,
    dispose,
  });
}

module.exports = {
  createComposerMedia, modeLabel, modelLabel, shortModelLabel, voiceDisabledReason,
};
