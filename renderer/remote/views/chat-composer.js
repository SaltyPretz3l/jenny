'use strict';

// The message box of the phone's chat room (row 229, row 277): the text on top, and under it Add, the model, the mode,
// one side button (microphone, Stop or Resume) and Send; above the box the quick steers and the one line for what went
// wrong. Every button is made once. A change of state shows, hides or swaps the same nodes, so a tap is never lost to a
// redraw.
const { el, button, field } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { enter, expand, collapse } = require('../remote-motion');

const MAX_FIELD_PX = 144;

function roundIcon(doc, id, label, iconName, extra = '') {
  return button(doc, { id, plain: true, className: `rp-round${extra}`, ariaLabel: label, children: [icon(doc, iconName)] });
}

function desktopOnlyToolsNote(tools, jt) {
  const list = Array.isArray(tools) ? tools : [];
  const browser = list.includes('browser_use');
  const computer = list.includes('computer_use');
  if (browser && computer) return jt('remote.pwa.chat.desktopOnlyBoth', 'Browser and Computer run on Desktop only. Send from your PC to use them.');
  if (browser) return jt('remote.pwa.chat.desktopOnlyBrowser', 'Browser runs on Desktop only. Send from your PC to use it.');
  if (computer) return jt('remote.pwa.chat.desktopOnlyComputer', 'Computer runs on Desktop only. Send from your PC to use it.');
  return '';
}

function quickSteers(doc, host, { jt, onSteer }) {
  const labels = [
    jt('remote.pwa.chat.qSteerSummarize', 'Summarize so far'),
    jt('remote.pwa.chat.qSteerPauseEdit', 'Pause before editing'),
    jt('remote.pwa.chat.qSteerWrap', 'Wrap up'),
  ];
  const chips = labels.map((label) => {
    const chip = button(doc, { id: 'quick-steer', plain: true, className: 'rp-qsteer__chip', label });
    chip.addEventListener('click', () => onSteer(label));
    return chip;
  });
  let row = null;

  return function sync({ active, disabled }) {
    for (const chip of chips) chip.disabled = disabled;
    if (active && !row) {
      row = el(doc, 'div', { className: 'rp-qsteer__row' }, chips);
      host.appendChild(row);
      expand(row);
    } else if (!active && row) {
      const leaving = row;
      row = null;
      // The chips go with the next row if one opens before this one has closed.
      collapse(leaving);
    }
  };
}

function createComposer(doc, {
  jt, mediaNode, pcLine, queueLine, onPlus, onModel, onMode, onInput, onSend, onQueue, onStop, onResume, onVoice, onSteer,
}) {
  const plus = button(doc, {
    id: 'plus', plain: true, className: 'rp-tool', ariaLabel: jt('remote.pwa.chat.add', 'Add'), children: [icon(doc, 'plus')],
  });
  plus.addEventListener('click', onPlus);
  const modelName = el(doc, 'span', { className: 'rp-chipbtn__t' });
  const modelButton = button(doc, {
    id: 'model', plain: true, className: 'rp-chipbtn', ariaHaspopup: 'dialog', children: [modelName],
  });
  modelButton.addEventListener('click', onModel);
  const modeName = el(doc, 'span');
  const modeButton = button(doc, {
    id: 'mode', plain: true, className: 'rp-tool', ariaHaspopup: 'dialog', children: [icon(doc, 'shield'), modeName],
  });
  modeButton.addEventListener('click', onMode);
  const input = field(doc, { id: 'rp-message', ariaLabel: jt('remote.pwa.chat.message', 'Message'), multiline: true, rows: 1 });
  const control = input.control;
  control.addEventListener('input', onInput);
  control.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      // Not in the middle of composing a word, and not where the Send button itself would not send (JB-521).
      if (!event.isComposing && event.keyCode !== 229 && !send.disabled) onSend();
    }
  });
  const send = roundIcon(doc, 'send', jt('remote.pwa.chat.send', 'Send'), 'send', ' rp-round--go');
  send.addEventListener('click', onSend);
  const queue = roundIcon(doc, 'queue-send', jt('remote.pwa.queue.add', 'Send when she is done'), 'chat');
  queue.addEventListener('click', onQueue);
  queue.hidden = true;
  const sides = {
    mic: roundIcon(doc, 'mic', jt('remote.pwa.chat.voiceNote', 'Voice note'), 'mic'),
    stop: roundIcon(doc, 'stop', jt('remote.pwa.chat.stop', 'Stop'), 'stop', ' rp-round--stop'),
    resume: roundIcon(doc, 'resume', jt('remote.pwa.chat.resume', 'Resume'), 'play'),
  };
  sides.mic.addEventListener('click', onVoice);
  sides.stop.addEventListener('click', onStop);
  sides.resume.addEventListener('click', onResume);

  const desktopNote = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'desktop-only-tools' } });
  const problem = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'field-error' }, attrs: { role: 'status' } });
  const steerHost = el(doc, 'div', { className: 'rp-qsteer', data: { role: 'quick-steer' } });
  const tools = el(doc, 'div', { className: 'rp-tools' }, [plus, modelButton, modeButton, el(doc, 'span', { className: 'rp-grow' }), queue, send]);
  // It is the phone's one boxed field (.rp-field), with the tools inside the box.
  const box = el(doc, 'div', { className: 'rp-field rp-box', data: { role: 'field' } }, [input.root, tools]);
  const node = el(doc, 'div', { className: 'rp-composer' }, [steerHost, pcLine, mediaNode, desktopNote, problem, queueLine, box]);
  const syncSteers = quickSteers(doc, steerHost, { jt, onSteer });
  let side = null;
  let offers = [];
  let primed = false;

  function popIfShown(target, wasHidden) {
    if (primed && wasHidden && !target.hidden) enter(target, 'pop', { duration: 'fast' });
  }

  function syncSide(kind, { connected, hide, voiceAvailable, resumable }) {
    const next = sides[kind];
    const wasHidden = next !== side || next.hidden;
    if (next !== side) {
      if (side) side.remove();
      tools.insertBefore(next, queue);
      side = next;
    }
    next.hidden = hide;
    next.disabled = !connected || (kind === 'mic' && !voiceAvailable) || (kind === 'resume' && !resumable);
    if (kind === 'mic') {
      if (voiceAvailable) next.removeAttribute('aria-description');
      else next.setAttribute('aria-description', jt('remote.pwa.chat.voiceDisabled', 'Needs Tailscale. Use your keyboard’s dictation.'));
    }
    popIfShown(next, wasHidden);
  }

  // The model and the mode by their words. Ask is the usual mode, so only another one is written on the button.
  function syncChoices({
    model, modelShort, mode, runMode, disabled,
  }) {
    modelName.textContent = modelShort;
    modelButton.setAttribute('aria-label', jt('remote.pwa.chat.modelName', 'Model: {model}', { model }));
    const quiet = !runMode || runMode === 'ask';
    modeName.textContent = quiet ? '' : mode;
    modeName.hidden = quiet;
    modeButton.setAttribute('aria-label', jt('remote.pwa.chat.modeName', 'Mode: {mode}', { mode }));
    if (runMode === 'full_auto') modeButton.setAttribute('data-on', 'true'); else modeButton.removeAttribute('data-on');
    modelButton.disabled = disabled;
    modeButton.disabled = disabled;
  }

  function sync({
    connected, loaded, fresh, model, modelShort, mode, runMode, running, paused, sending, posting, recording, typed, mediaBusy, voiceAvailable,
    workId, workRevision, desktopOnlyTools, queuesOnly,
  }) {
    desktopNote.textContent = desktopOnlyToolsNote(desktopOnlyTools, jt);
    if (box.hidden && !recording) enter(box, 'rise', { duration: 'fast' });
    box.hidden = recording;
    // What a chat uses is the PC's: until it has been read there is nothing to change.
    syncChoices({
      model, modelShort, mode, runMode, disabled: !connected || !loaded,
    });
    // While running (not paused), Stop shows when the field is empty and gives way to Steer while typing.
    const steering = running && !paused;
    syncSide(paused ? 'resume' : (running ? 'stop' : 'mic'), {
      connected, hide: steering && typed, voiceAvailable, resumable: Boolean(workId) && workRevision >= 0,
    });

    // The field stays usable while reconnecting, so a brief drop never loses what is being written.
    control.disabled = false;
    const idleHint = fresh ? jt('remote.pwa.chat.helloHint', 'Ask anything, or start a job') : jt('remote.pwa.chat.hint', 'Message Jenny');
    control.placeholder = !connected ? jt('remote.pwa.chat.offlineDraft', 'Reconnecting… keep typing')
      : (running ? jt('remote.pwa.chat.steerHint', 'Steer Jenny…') : idleHint);
    plus.disabled = !connected;
    const sendWasHidden = send.hidden;
    send.hidden = steering && !typed;
    send.disabled = !connected || sending || mediaBusy || !typed;
    const waits = jt('remote.pwa.queue.add', 'Send when she is done');
    const busyLabel = queuesOnly ? waits : jt('remote.pwa.chat.steer', 'Steer');
    send.setAttribute('aria-label', running ? busyLabel : jt('remote.pwa.chat.send', 'Send'));
    // A new message already shows as its bubble; a steer has only the button to say it is on its way.
    if (sending && !posting) send.setAttribute('aria-busy', 'true'); else send.removeAttribute('aria-busy');
    popIfShown(send, sendWasHidden);
    const queueWasHidden = queue.hidden;
    queue.hidden = !steering || !typed;
    queue.disabled = send.disabled;
    popIfShown(queue, queueWasHidden);
    syncSteers({ active: steering && !recording, disabled: !connected || sending });
    primed = true;
  }

  // One line over the field. With `ways` it also offers the two other ways to send what a busy chat did not take.
  function setProblem(text, ways = null) {
    problem.textContent = text;
    for (const offer of offers) offer.remove();
    offers = [];
    if (!ways || !text) return;
    offers = [
      ['steer-offer', jt('remote.pwa.chat.steerInstead', 'Send it as a change of course'), ways.steer],
      ['queue-offer', jt('remote.pwa.queue.instead', 'Send it when she is done'), ways.queue],
    ].map(([id, label, act]) => {
      const offer = button(doc, { id, variant: 'ghost', size: 'sm', label });
      offer.addEventListener('click', act);
      return offer;
    });
    problem.after(...offers);
  }

  function autosize() {
    control.style.height = '';
    if (control.value && control.scrollHeight > 0) control.style.height = `${Math.min(control.scrollHeight, MAX_FIELD_PX)}px`;
  }

  return Object.freeze({
    node,
    sync,
    setProblem,
    autosize,
    value: () => control.value,
    setValue: (text) => { control.value = text; autosize(); },
  });
}

module.exports = { createComposer };
