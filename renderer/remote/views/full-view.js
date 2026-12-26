'use strict';

// Full control's screens on the phone (row 277): setting it up while the PC waits, and the check before a risky
// action. The PC starts a set-up, compares the code and turns it on; nothing here can turn Full control on by itself.
const { el, clear, button, formatClock } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { jennyPicture } = require('../remote-sprite');
const { PasskeyError } = require('../remote-full');

const CODE_HALF = 3;
// After the PC's own end of the set-up, so the PC says it is over.
const END_SLACK_MS = 500;

function problemText(error, jt) {
  if (error instanceof PasskeyError) {
    return error.reason === 'cancelled'
      ? jt('remote.pwa.full.cancelled', 'Not checked. Try again.')
      : jt('remote.pwa.full.noPasskey', 'This browser cannot use a passkey. Open Jenny in the phone’s own browser, with a screen lock on.');
  }
  const reason = error && error.reason;
  if (reason === 'network') return jt('remote.pwa.inbox.network', 'Could not reach your PC.');
  if (reason === 'rate_limited') return jt('remote.pwa.inbox.rateLimited', 'Too many requests. Wait a moment and try again.');
  return jt('remote.pwa.full.failed', 'Your PC did not accept that. Try again.');
}

// Runs one try at a time on a button and says under it what went wrong. `run` gets the options asked for earlier.
// They are asked for before the tap, as a browser opens a passkey prompt only right after one; a try uses them up. With
// `renew` they are asked for again when they run out, so a screen left open is still ready for a tap.
function passkeyAction(doc, { control, problem, prepare, run, jt, renew = false }) {
  const win = doc.defaultView;
  let renewal = null;
  let options = null;
  let failed = false;
  let busy = false;
  let live = true;

  function sync() {
    // After a failed ask the button stays usable: the next tap asks again.
    control.disabled = busy || (!options && !failed);
    if (busy) control.setAttribute('aria-busy', 'true'); else control.removeAttribute('aria-busy');
  }

  const usable = () => Boolean(options) && options.expires_at > Date.now();

  async function ready() {
    win.clearTimeout(renewal);
    options = null;
    failed = false;
    sync();
    try {
      options = await prepare();
    } catch (error) {
      failed = true;
      if (live) problem.textContent = problemText(error, jt);
    }
    if (!live) return;
    sync();
    if (renew && usable()) renewal = win.setTimeout(() => { if (!busy) void ready(); }, options.expires_at - Date.now());
  }

  control.addEventListener('click', async () => {
    if (busy) return;
    // Before anything is waited for: a second tap would ask for a second question, which ends the first.
    busy = true;
    problem.textContent = '';
    sync();
    // Left open longer than the question lasts: ask again, and this tap still counts in most browsers.
    if (!usable()) await ready();
    const mine = live ? options : null;
    if (mine) {
      options = null;
      try {
        await run(mine);
      } catch (error) {
        if (live) problem.textContent = problemText(error, jt);
      }
    }
    busy = false;
    if (!live) return;
    if (mine) await ready(); else sync();
  });
  void ready();
  return () => { live = false; win.clearTimeout(renewal); };
}

const problemLine = (doc) => el(doc, 'p', { className: 'rp-note rp-error', data: { role: 'full-problem' }, attrs: { role: 'status' } });

// Which of the set-up's screens the PC's answer means.
function setupStep(full, supported) {
  if (!full) return 'loading';
  if (full.setup === 'confirm_on_pc') return full.code ? 'code' : 'stranger';
  if (full.setup === 'ready') return supported ? 'ask' : 'unsupported';
  if (full.setup === 'other_address') return 'elsewhere';
  return full.state === 'on' ? 'done' : 'closed';
}

function createFullSetupView({ state, nav, jt, env }) {
  let container = null;
  let unsubscribe = null;
  let stopAction = null;
  let shown = '';
  let timed = null;
  let endTimer = null;

  const pcName = () => env.pcName || jt('remote.pwa.shell.thisPc', 'your PC');
  const text = (doc, value) => el(doc, 'p', { text: value });

  function closeButton(doc, label, variant = 'primary') {
    const control = button(doc, { id: 'full-close', variant, label });
    control.addEventListener('click', () => nav.back());
    return control;
  }

  const SCREENS = {
    ask(doc) {
      const go = button(doc, { id: 'full-continue', variant: 'primary', label: jt('remote.pwa.full.continue', 'Continue') });
      const problem = problemLine(doc);
      stopAction = passkeyAction(doc, {
        control: go, problem, jt, prepare: env.full.setupOptions, run: env.full.answerSetup,
      });
      return {
        title: jt('remote.pwa.full.askTitle', 'Full control of {name}', { name: pcName() }),
        parts: [
          text(doc, jt('remote.pwa.full.askWhat', 'This phone will be able to do what you can do in Jenny on the PC: rules, Full Auto, Computer Use, files and the terminal.')),
          text(doc, jt('remote.pwa.full.askPasskey', 'It makes a passkey here, so risky actions can ask for Face ID, your fingerprint or your PIN.')),
          go,
          problem,
          closeButton(doc, jt('remote.pwa.full.notNow', 'Not now'), 'ghost'),
        ],
      };
    },
    code: (doc, full) => ({
      title: jt('remote.pwa.full.codeTitle', 'Check the code on your PC'),
      parts: [
        // Read as letters, not as a word.
        el(doc, 'p', { className: 'rp-bigcode', data: { role: 'full-code' }, aria: { label: [...full.code].join(' ') }, text: `${full.code.slice(0, CODE_HALF)} ${full.code.slice(CODE_HALF)}` }),
        text(doc, jt('remote.pwa.full.codeWhat', 'If your PC shows the same code, press “Yes, turn it on” there. If it shows another one, cancel on the PC.')),
      ],
    }),
    // Someone else answered the set-up: the owner's page never gets their code.
    stranger: (doc) => ({
      title: jt('remote.pwa.full.strangerTitle', 'Press Cancel on your PC'),
      parts: [
        text(doc, jt('remote.pwa.full.strangerWhat', 'Something else answered as this phone first. Cancel on your PC, then remove this phone there and add it again.')),
        closeButton(doc, jt('remote.pwa.full.close', 'Close')),
      ],
    }),
    // This page cannot make the passkey: plain Wi-Fi, or another address than the one the set-up went on with.
    elsewhere: (doc) => ({
      title: jt('remote.pwa.full.elsewhereTitle', 'Go on at your encrypted address'),
      parts: [
        text(doc, jt('remote.pwa.full.elsewhereWhat', 'Full control cannot be set up on this page. On this phone, open Jenny at your Tailscale or HTTPS address: it asks you there.')),
        closeButton(doc, jt('remote.pwa.full.close', 'Close')),
      ],
    }),
    done: (doc) => ({
      title: jt('remote.pwa.full.doneTitle', 'Full control is on'),
      parts: [
        text(doc, jt('remote.pwa.full.doneWhat', 'Risky actions ask for Face ID, your fingerprint or your PIN, then stay open for 1 hour. You can turn this off on your PC at any time.')),
        closeButton(doc, jt('remote.pwa.full.done', 'Done')),
      ],
    }),
    closed: (doc) => ({
      title: jt('remote.pwa.full.closedTitle', 'Set-up has closed'),
      parts: [
        text(doc, jt('remote.pwa.full.closedWhat', 'Full control was not turned on. Start it again on your PC, under Settings, Remote Control.')),
        closeButton(doc, jt('remote.pwa.full.close', 'Close')),
      ],
    }),
    unsupported: (doc) => ({
      title: jt('remote.pwa.full.unsupportedTitle', 'This browser cannot do it'),
      parts: [text(doc, problemText(new PasskeyError('unavailable'), jt)), closeButton(doc, jt('remote.pwa.full.close', 'Close'))],
    }),
    loading: (doc) => ({ title: '', parts: [text(doc, jt('remote.pwa.full.loading', 'Asking your PC…'))] }),
  };

  // The PC closes a set-up after three minutes without a word: ask it again then.
  function watchEnd(full) {
    if (full === timed) return;
    timed = full;
    const win = container.ownerDocument.defaultView;
    win.clearTimeout(endTimer);
    endTimer = full && full.setup_ends_in_ms > 0 ? win.setTimeout(env.full.refresh, full.setup_ends_in_ms + END_SLACK_MS) : null;
  }

  function render() {
    const { full } = state.get();
    const step = setupStep(full, env.full.supported());
    watchEnd(full);
    // It ended at the other address, which has the rest to say.
    if (shown.startsWith('elsewhere') && step !== 'elsewhere') { nav.back(); return; }
    const drawn = `${step}:${(full && full.code) || ''}`;
    if (drawn === shown) return;
    shown = drawn;
    if (stopAction) stopAction();
    stopAction = null;
    const doc = container.ownerDocument;
    const { title, parts } = SCREENS[step](doc, full);
    const heading = el(doc, 'h1', { text: title, attrs: { tabindex: '-1' } });
    clear(container);
    container.appendChild(el(doc, 'div', { className: 'rp-center rp-center--full', data: { role: 'full-setup', step } }, [
      jennyPicture(doc, 'big'), title ? heading : null, ...parts,
    ]));
    // A new screen is read out, and the keyboard starts at its top.
    if (title) heading.focus({ preventScroll: true });
  }

  return Object.freeze({
    mount(host) {
      container = host;
      shown = '';
      render();
      unsubscribe = state.subscribe(() => { if (container) render(); });
    },
    unmount() {
      container.ownerDocument.defaultView.clearTimeout(endTimer);
      timed = null;
      if (stopAction) stopAction();
      stopAction = null;
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
      container = null;
    },
  });
}

// "Is it you?" over whatever is open. Resolves true once the PC accepted the check, false when it was closed.
function openCheck(doc, host, { full, jt, why = '' }) {
  return new Promise((resolve) => {
    let passed = false;
    let sheet = null;
    const go = button(doc, { id: 'full-check', variant: 'primary', label: jt('remote.pwa.full.checkGo', 'Check it is you') });
    const problem = problemLine(doc);
    const stop = passkeyAction(doc, {
      control: go,
      problem,
      jt,
      prepare: full.checkOptions,
      renew: true,
      run: async (options) => {
        await full.passCheck(options);
        passed = true;
        sheet.close();
      },
    });
    sheet = openSheet(doc, host, {
      title: jt('remote.pwa.full.checkTitle', 'Is it you?'),
      children: [el(doc, 'div', { className: 'rp-sheet__body rp-checkpad' }, [
        why ? el(doc, 'p', { text: why }) : null,
        el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.full.checkWhat', 'After this check, risky actions stay open on this phone for 1 hour.') }),
        go,
        problem,
      ])],
      onClose: () => { stop(); resolve(passed); },
    });
  });
}

// What the Settings row says about this phone's Full control, and why it is not there to use.
function describeFull(full, openUntil, jt) {
  if (!full) return { value: '', reason: '' };
  if (full.state === 'on') {
    return { value: openUntil ? jt('remote.pwa.full.openUntil', 'Open until {time}', { time: formatClock(openUntil) }) : jt('remote.pwa.full.on', 'On'), reason: '' };
  }
  const off = jt('remote.pwa.full.off', 'Off');
  if (full.state === 'needs_https') return { value: off, reason: jt('remote.pwa.full.needsHttps', 'Needs Tailscale or your own HTTPS address. Home Wi-Fi is not encrypted.') };
  if (full.state === 'other_address') return { value: off, reason: jt('remote.pwa.full.otherAddress', 'It was turned on at another address. Open Jenny there, or turn it on again on your PC.') };
  if (full.state === 'no_key') return { value: off, reason: jt('remote.pwa.full.noKey', 'This page lost its key. Turn Full control off and on again on your PC.') };
  return { value: off, reason: jt('remote.pwa.full.turnOnAtPc', 'Turn it on for this phone on your PC, under Settings, Remote Control.') };
}

module.exports = {
  createFullSetupView, openCheck, describeFull,
};
