'use strict';

// The message field of a Team room or side thread, and what ties it to the draft memory (audit R4, R5, R7). The field
// counts every input event as a revision, so a success clears the text that was sent and never the text typed since
// (even when it was typed back to the same words), and a composing keystroke never sends.
const { el, field, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { animate, enter } = require('../remote-motion');
const { refusalText } = require('./inbox-view');
const { teamWords } = require('./team-words');
const {
  peekDraft, beginSend, endSend, sendingEntry,
} = require('./team-room-drafts');

const MAX_FIELD_PX = 144;
// The keyCode a browser reports for a key pressed inside an IME composition.
const COMPOSING_KEYCODE = 229;

// The server's refusal, said plainly. A team refusal is not "answer it on your PC".
function teamProblem(error, jt) {
  const reason = (error && error.reason) || '';
  const detail = (error && error.detail) || '';
  if (reason === 'desktop_only') {
    return detail === 'team_read_only'
      ? jt('remote.pwa.team.readOnlyRefusal', 'You can read here, not write.')
      : jt('remote.pwa.team.refused', 'The team did not allow that.');
  }
  if (reason === 'team_unavailable') return jt('remote.pwa.team.unreachable', 'Your PC cannot reach the team right now.');
  if (reason === 'force_local') return jt('remote.pwa.team.forceLocal', 'Team is paused while Force local is on.');
  return refusalText(reason, jt);
}

// What a room's files, reactions and guided answers are refused with: the team's own word for the detail, else as above.
// A closed passkey check means nothing happened, so there is nothing to say: ''.
function roomProblem(error, jt) {
  const { reason, detail } = error || {};
  if (reason === 'check_needed') return '';
  if (detail === 'full_off' || detail === 'full_command') return jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
  const words = teamWords(jt);
  return detail && Object.hasOwn(words, detail) ? words[detail]() : teamProblem(error, jt);
}

function readerText(kind, jt) {
  if (kind === 'project') return jt('remote.pwa.team.readProject', 'You can read this project.');
  if (kind === 'dm') return jt('remote.pwa.team.readConversation', 'You can read this conversation.');
  return jt('remote.pwa.team.readChannel', 'You can read this channel.');
}

function grow(control) {
  control.style.height = '';
  if (control.value && control.scrollHeight > 0) {
    control.style.height = `${Math.min(control.scrollHeight, MAX_FIELD_PX)}px`;
  }
}

// The message field and its one line of trouble. `note` is a line that stays above the field whatever is typed.
function buildComposer(doc, jt, placeholder, { onInput, onSubmit, note } = {}) {
  const input = field(doc, {
    id: 'rp-team-message', ariaLabel: jt('remote.pwa.team.message', 'Message'), placeholder, multiline: true, rows: 1,
  });
  const send = button(doc, {
    id: 'send', plain: true, className: 'rp-round rp-round--go', ariaLabel: jt('remote.pwa.team.send', 'Send'), children: [icon(doc, 'send')],
  });
  const problem = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'field-error' }, attrs: { role: 'status' } });
  const row = el(doc, 'div', { className: 'rp-field', data: { role: 'field' } }, [input.root, send]);
  const control = input.control;
  let revision = 0;
  control.addEventListener('input', () => {
    revision += 1;
    grow(control);
    if (onInput) onInput();
  });
  control.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || !onSubmit) return;
    // A key that belongs to an IME composition commits the text; it is never a send.
    if (event.isComposing || event.keyCode === COMPOSING_KEYCODE) return;
    event.preventDefault();
    onSubmit();
  });
  return {
    node: el(doc, 'div', { className: 'rp-composer', data: { role: 'composer' } }, [problem, note || null, row]),
    control,
    send,
    problem,
    revision: () => revision,
    // Text put in by the page, not typed: the field grows to fit it.
    setText(text) {
      control.value = text;
      grow(control);
    },
    clear() {
      control.value = '';
      control.style.height = '';
    },
  };
}

// Where the message field sits, and the line that takes its place when this device may not write. The two cross-fade,
// one over the other; `show(node)` with the node already there changes nothing.
function createComposerHost(doc) {
  const node = el(doc, 'div', { className: 'rp-team__composerhost', data: { role: 'composer-host' } });
  let shown = null;
  let leaving = null;
  return Object.freeze({
    node,
    show(next) {
      if (next === shown) return;
      // The field is one node for the whole visit: it may be asked back while it is still fading out.
      if (leaving) leaving.finish();
      const before = shown;
      shown = next;
      for (const name of ['inert', 'aria-hidden', 'data-leaving']) next.removeAttribute(name);
      node.appendChild(next);
      if (!before) return;
      before.setAttribute('inert', '');
      before.setAttribute('aria-hidden', 'true');
      before.setAttribute('data-leaving', 'true');
      leaving = animate(before, [{ opacity: 1 }, { opacity: 0 }], { duration: 'regular', ease: 'standard' }, () => before.remove());
      enter(next, 'fade', { duration: 'regular', ease: 'standard' });
    },
  });
}

// The send button while a message is on its way: the same button, marked busy.
function markBusy(node, busy) {
  if (busy) node.setAttribute('aria-busy', 'true'); else node.removeAttribute('aria-busy');
}

// One send from a field. `current()` says whether the field is still the one that sent. Success clears it only when its
// text is still exactly what went and nothing was typed since; the stored draft of that room goes either way.
function startSubmission(composer, key, text, current) {
  const entry = beginSend(key, text);
  const revision = composer.revision();
  return {
    succeeded() {
      endSend(entry, true);
      if (!current() || composer.revision() !== revision || composer.control.value.trim() !== text) return false;
      composer.clear();
      return true;
    },
    failed() {
      endSend(entry, false);
    },
  };
}

// Puts a kept draft back in a freshly built field. A send of that very text may still be on its way: then the field stays
// empty and takes the text back only if that send fails and nothing was typed meanwhile. `after` runs when text goes in late.
function restoreDraft(composer, key, after) {
  const text = peekDraft(key);
  if (!text) return;
  const pending = sendingEntry(key, text);
  if (!pending) { composer.setText(text); return; }
  pending.listeners.add((ok) => {
    if (ok || composer.revision() !== 0 || composer.control.value) return;
    composer.setText(text);
    if (after) after();
  });
}

module.exports = {
  teamProblem, roomProblem, readerText, buildComposer, createComposerHost, markBusy, startSubmission, restoreDraft,
};
