'use strict';

// The pairing screen (row 229, phone C3): one column, one code field, one button. A scanned address pairs
// without this screen (app.js reads the fragment); this is for typing the code and for the refusals.
const { el, clear, button, field } = require('../remote-dom');
const { animate, enter } = require('../remote-motion');

const CODE_LENGTH_MAX = 12;
// A short "no": the field moves side to side and settles.
const SHAKE = Object.freeze([0, -8, 7, -5, 3, -1, 0].map((x) => ({ transform: `translateX(${x}px)` })));

// A short label for the PC's device list, from the user agent. The server cleans and bounds it again.
function deviceLabelFor(userAgent, jt) {
  const agent = String(userAgent || '');
  if (/iPhone/i.test(agent)) return jt('remote.pwa.pair.labelIphone', 'iPhone');
  if (/iPad/i.test(agent)) return jt('remote.pwa.pair.labelIpad', 'iPad');
  if (/Android/i.test(agent)) return jt('remote.pwa.pair.labelAndroid', 'Android phone');
  return jt('remote.pwa.pair.labelPhone', 'Phone');
}

// The refusals that are about the code itself, as opposed to the connection or too many tries.
function codeRefused(error) {
  return Boolean(error) && (error.reason === 'pairing_closed' || error.reason === 'invalid_request');
}

// The server's reason, said in the person's words. The detail `bad_proof` is a wrong proof inside an open
// window; a closed reason with no detail is a window that is not open (expired, used or closed by failures).
function pairErrorMessage(error, jt) {
  const reason = error && error.reason;
  if (reason === 'pairing_closed' && error.detail !== 'bad_proof') {
    return jt('remote.pwa.pair.expired', 'That code has expired. Press Add a phone again on your PC.');
  }
  if (reason === 'pairing_closed' || reason === 'invalid_request') {
    return jt('remote.pwa.pair.wrong', 'That code did not work. Check it and try again.');
  }
  if (reason === 'rate_limited') return jt('remote.pwa.pair.rateLimited', 'Too many tries. Wait a minute and try again.');
  if (reason === 'network') return jt('remote.pwa.pair.network', 'Could not reach your PC. Check the connection and try again.');
  return jt('remote.pwa.pair.failed', 'Something went wrong. Try again.');
}

function createPairView({ transport, nav, jt, env = {} }) {
  let busy = false;
  let alive = false;

  function mount(container, params = {}) {
    alive = true;
    const doc = container.ownerDocument;
    clear(container);
    const code = field(doc, {
      id: 'rp-pair-code',
      ariaLabel: jt('remote.pwa.pair.codeLabel', 'Code from your PC'),
      maxLength: CODE_LENGTH_MAX,
      spellcheck: false,
      className: 'rp-codefield',
    });
    code.control.setAttribute('autocomplete', 'off');
    code.control.setAttribute('autocapitalize', 'characters');
    code.control.setAttribute('autocorrect', 'off');
    code.control.setAttribute('enterkeyhint', 'go');
    const message = el(doc, 'p', { className: 'rp-error', data: { role: 'pair-error' }, attrs: { role: 'alert' } });
    const connect = button(doc, { id: 'connect', label: jt('remote.pwa.pair.connect', 'Connect'), variant: 'primary' });
    const retry = button(doc, { id: 'retry', label: jt('remote.pwa.pair.retry', 'Try again'), variant: 'ghost' });
    retry.hidden = true;
    const show = (error) => {
      message.textContent = error ? pairErrorMessage(error, jt) : '';
      retry.hidden = !(error && error.reason === 'network');
    };
    show(params.error || null);
    // The code stays typed and selected, so the next keystroke replaces it.
    const refuse = () => {
      code.control.focus({ preventScroll: true });
      code.control.select();
      animate(code.root, SHAKE, { duration: 'emphasis', ease: 'standard' });
    };

    code.control.addEventListener('input', () => { code.control.value = code.control.value.toUpperCase(); });
    code.control.addEventListener('keydown', (event) => { if (event.key === 'Enter') connect.click(); });
    connect.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      connect.setAttribute('aria-busy', 'true');
      show(null);
      try {
        const proof = code.control.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        const session = await transport.pair({ code: proof, device_label: deviceLabelFor(env.userAgent, jt) });
        if (alive) nav.paired(session);
      } catch (error) {
        if (alive) {
          show(error);
          if (codeRefused(error)) refuse();
        }
      } finally {
        busy = false;
        connect.removeAttribute('aria-busy');
      }
    });
    retry.addEventListener('click', () => nav.retry());

    const screen = el(doc, 'div', { className: 'rp-center', data: { role: 'pair' } }, [
      el(doc, 'h1', { text: jt('remote.pwa.pair.title', 'Connect to your Jenny') }),
      el(doc, 'p', { text: jt('remote.pwa.pair.intro', 'On your PC, open Settings, Remote Control, and press Add a phone.') }),
      code.root,
      message,
      connect,
      retry,
      el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.pair.note', 'The code works once, for three minutes.') }),
    ]);
    container.appendChild(screen);
    enter(screen, 'rise');
  }

  function unmount() { alive = false; }

  return Object.freeze({ mount, unmount });
}

module.exports = { createPairView, deviceLabelFor, pairErrorMessage };
