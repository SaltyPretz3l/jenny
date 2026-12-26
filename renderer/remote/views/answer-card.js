'use strict';

// What the waiting cards of Needs you, the chat room and the team rooms share: Allow once and Deny, how they look while
// an answer is on its way, and what an answered card does before it closes.
const { el, button, announce } = require('../remote-dom');
const { icon } = require('../remote-icons');

const READ_MS = 700;

// Allow once first and Deny last, as on the desktop. `why` says why Allow once is off, or is '' when it may be pressed.
function answerButtons(doc, jt, { why, onDecide }) {
  const deny = button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny'), size: 'sm', dataset: { decision: 'deny' } });
  const allow = button(doc, {
    id: 'allow-once',
    label: jt('remote.pwa.inbox.allowOnce', 'Allow once'),
    variant: 'primary',
    size: 'sm',
    disabled: Boolean(why),
    ariaDescription: why,
    dataset: why ? { decision: 'approve_once', locked: 'true' } : { decision: 'approve_once' },
  });
  for (const control of [allow, deny]) control.addEventListener('click', () => onDecide(control.dataset.decision));
  return el(doc, 'div', { className: 'rp-tray__acts' }, [allow, deny]);
}

// While an answer is on its way (`sent`) both buttons wait, and the pressed one says it is busy.
function markAnswering(node, sent) {
  for (const control of node.querySelectorAll('.rp-tray__acts button')) {
    control.disabled = Boolean(sent) || control.dataset.locked === 'true';
    if (sent && sent === control.dataset.decision) control.setAttribute('aria-busy', 'true'); else control.removeAttribute('aria-busy');
  }
}

// The `onLeave` of a keyed list (remote-list.js): the buttons give way to one word, which holds long enough to read.
// `decision` is what this phone sent for the card ('approve_once', 'deny' or 'deny_guided'); anything else means the
// answer came from somewhere else, and the card simply closes.
function receiptFor(node, decision, jt) {
  const allowed = decision === 'approve_once';
  if (!allowed && decision !== 'deny' && decision !== 'deny_guided') return {};
  const acts = node.querySelector('.rp-tray__acts');
  if (!acts) return {};
  const text = allowed ? jt('remote.pwa.inbox.allowed', 'Allowed once') : jt('remote.pwa.inbox.denied', 'Denied');
  acts.replaceWith(el(node.ownerDocument, 'p', { className: 'rp-receipt', data: { role: 'receipt', decision: allowed ? 'allow' : 'deny' } }, [
    icon(node.ownerDocument, allowed ? 'check' : 'x'), el(node.ownerDocument, 'span', { text }),
  ]));
  announce(node.ownerDocument, text);
  return { delay: READ_MS };
}

module.exports = { answerButtons, markAnswering, receiptFor };
