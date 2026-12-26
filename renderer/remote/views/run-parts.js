'use strict';

// What the screens for running Jenny share (row 277, Wave 3): one read of the PC, drawn as cards of rows, read again
// after a change and every few seconds while something is going on. Nothing is kept once the screen closes.
const {
  el, clear, button, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { statusLine, glyph, pad } = require('../remote-places');
const { skeleton } = require('../remote-skeleton');
const { retryButton, turnedOff, offText } = require('./files-parts');
const { refusalText } = require('./inbox-view');

const EVERY_MS = 3000;
// A PC that does not answer is asked less and less often.
const EVERY_MAX_MS = 60000;

// The words for a refusal. `words` are one screen's own, by the refusal's detail; '' says nothing (a closed check).
function runProblem(error, jt, words = {}) {
  const { reason, detail } = error || {};
  if (reason === 'check_needed') return '';
  if (detail && Object.hasOwn(words, detail)) return words[detail]();
  if (turnedOff(error)) return offText(jt);
  if (reason === 'desktop_only') return jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
  if (reason === 'stale_approval') return jt('remote.pwa.run.changed', 'It changed since you opened it. Look again and try once more.');
  if (reason === 'not_reachable') return jt('remote.pwa.run.pcDidNot', 'Your PC could not do that. Try again.');
  return refusalText(reason, jt);
}

// A card row that does something at once, so it has no mark that it opens.
function actionRow(doc, {
  iconName, label, key, onTap,
}) {
  const row = button(doc, {
    plain: true, className: 'rp-set', dataset: { key }, children: [glyph(doc, iconName), el(doc, 'span', { className: 'rp-set__t', text: label })],
  });
  row.addEventListener('click', onTap);
  return row;
}

function grey(row, off) {
  row.disabled = off;
  row.toggleAttribute('data-off', off);
}

// A sheet over the screen it belongs to.
const sheetOn = (screen, title, children, more = {}) => openSheet(screen.host().ownerDocument, screen.host(), { title, children, ...more });

function addNote(doc, row, text) {
  row.querySelector('.rp-set__t').append(el(doc, 'span', { className: 'rp-set__note', text }));
}

// One tap at a time for each key: a second one meanwhile sends nothing and answers null. `node` says it is busy.
function createOnce() {
  const running = new Set();
  return async (key, work, node = null) => {
    if (running.has(key)) return null;
    running.add(key);
    node?.setAttribute('aria-busy', 'true');
    try { return await work(); } finally {
      running.delete(key);
      node?.removeAttribute('aria-busy');
    }
  };
}

// Asked once before something that cannot be taken back. `run(line)` answers with the PC's answer, or null after saying
// why not in `line`; `done(answer)` follows once the sheet is closed. With `off` it says why it cannot be done.
function confirmSheet({ host, once = createOnce() }, {
  title, note = '', yes, no, keys, variant = 'danger', off = '', run, done = () => {},
}) {
  const doc = host().ownerDocument;
  const line = statusLine(doc);
  const go = button(doc, {
    variant, label: yes, disabled: Boolean(off), ariaDescription: off, dataset: { key: keys[0] },
  });
  const keep = button(doc, { variant: 'ghost', label: no, dataset: { key: keys[1] } });
  const said = off || note;
  const sheet = openSheet(doc, host(), {
    title, children: [pad(doc, [said ? el(doc, 'p', { className: 'rp-note', text: said }) : null, line, go, keep])],
  });
  keep.addEventListener('click', sheet.close);
  go.addEventListener('click', () => {
    void once(keys[0], async () => {
      const answer = await run(line);
      if (!answer) return;
      sheet.close();
      // Someone who has left the screen meanwhile is not taken anywhere.
      if (host()) done(answer);
    }, go);
  });
}

// `paramsOf(params)` makes the read's own params from the route's, which `screen.params()` gives back; where they also
// say which operation it is, `command(params)` answers with both.
// `draw(doc, data, screen)` answers with the nodes under the notice line. Give every control `data: { key }`: after a
// new read the one that had focus gets it back by that name. `busy(data)` keeps reading while it answers true.
// `headerOf(params, jt)` is the page's header, where it needs nothing that was read.
function createRunScreen({
  operation, draw, busy = () => false, wordsOf = () => ({}), paramsOf = () => ({}), command = (params) => [operation, paramsOf(params)], headerOf = null,
}) {
  return function createView({
    transport, nav, jt, state, env = {},
  }) {
    const setTimer = env.setTimer || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = env.clearTimer || ((id) => clearTimeout(id));
    let host = null;
    let doc = null;
    let given = {};
    let notice = null;
    let body = null;
    let data = null;
    let drawn = '';
    let timer = null;
    let reading = null;
    let touched = false;
    let failures = 0;
    let unread = '';
    const words = wordsOf(jt);

    // Said at the top of the page, which may be scrolled away.
    const say = (text) => {
      if (!notice) return;
      if (notice.textContent === text) return;
      setText(notice, text);
      if (text) notice.scrollIntoView?.({ block: 'nearest' });
    };

    // Drawn only when the answer differs, and never between a finger's down and up: the row it is on would be another.
    function render(force = false) {
      if (!body || !data || (touched && !force)) return;
      const next = JSON.stringify(data);
      if (!force && next === drawn) return;
      drawn = next;
      const active = doc.activeElement;
      const key = active && body.contains(active) ? active.closest('[data-key]')?.getAttribute('data-key') : null;
      clear(body);
      body.append(...draw(doc, data, screen).filter(Boolean));
      if (key === null || key === undefined) return;
      const again = [...body.querySelectorAll('[data-key]')].find((node) => node.getAttribute('data-key') === key);
      (again?.matches('button, [role="switch"]') ? again : again?.querySelector('button, [role="switch"]'))?.focus({ preventScroll: true });
    }

    function follow() {
      clearTimer(timer);
      timer = null;
      if (!body || !data || !busy(data) || doc.visibilityState === 'hidden') return;
      timer = setTimer(() => { void reload(); }, Math.min(EVERY_MAX_MS, EVERY_MS * 2 ** failures));
    }

    // A page nobody looks at asks nothing; in front again it reads at once.
    const seenAgain = () => { if (doc.visibilityState !== 'hidden' && data && busy(data)) { failures = 0; void reload(); } };

    async function read() {
      try {
        const answer = await transport.command(...command(given));
        if (!body) return false;
        failures = 0;
        // Only the line a failed read left: why a change was refused stays.
        if (unread && notice.textContent === unread) say('');
        unread = '';
        const first = data === null;
        data = answer;
        render(first);
        return true;
      } catch (error) {
        if (!body) return false;
        failures += 1;
        const text = runProblem(error, jt, words);
        if (data === null) {
          clear(body);
          body.append(...[text ? el(doc, 'p', { className: 'rp-note rp-empty', text }) : null, retryButton(doc, 'retry-run', jt, () => { start(); })].filter(Boolean));
        } else {
          unread = text;
          say(text);
        }
        return false;
      } finally { follow(); }
    }

    // One read at a time; asked for during one, it reads once more after it, so a change is never missed.
    let again = false;
    function reload() {
      if (reading) { again = true; return reading; }
      reading = read().finally(() => {
        reading = null;
        if (again && body) { again = false; void reload(); }
      });
      return reading;
    }

    // A change that was answered with the new state is not read a second time.
    function take(answer) {
      if (!body) return;
      if (reading) again = true;
      data = answer;
      render();
      follow();
    }

    function start() {
      clear(body);
      body.append(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
      void reload();
    }

    // Sends one change and reads the screen again, or takes the answer where that is the `whole` new state. Answers with
    // the PC's answer, or null after saying why not: in `line`, the open sheet's own, else at the top of the page.
    // `refused(error)` is for a screen that does more about it.
    async function send(op, params, { line = null, whole = false, refused = () => {} } = {}) {
      const tell = (text) => { if (line?.isConnected) setText(line, text); else say(text); };
      tell('');
      try {
        const answer = await transport.command(op, params);
        if (whole) take(answer); else await reload();
        return answer;
      } catch (error) {
        tell(runProblem(error, jt, words));
        refused(error);
        // It is not as this screen shows it any more, and another try is made on what is there now.
        if (['not_found', 'stale_approval'].includes(error?.reason)) await reload();
        return null;
      }
    }

    const once = createOnce();
    const screen = Object.freeze({
      jt, nav, state, transport, words, send, once, reload, take, say, redraw: () => render(true), data: () => data, host: () => host, params: () => given,
    });

    const press = () => { touched = true; };
    // Heard on the window: a finger may lift over the header, a sheet or outside the page (JB-486).
    const lift = () => { if (!touched) return; touched = false; setTimer(() => render(), 0); };
    const LIFTS = ['pointerup', 'pointercancel', 'blur'];

    return Object.freeze({
      mount(container, params = {}) {
        host = container;
        given = params;
        doc = container.ownerDocument;
        if (headerOf) nav.setHeader(headerOf(params, jt));
        notice = statusLine(doc);
        body = el(doc, 'div');
        clear(container);
        const page = el(doc, 'div', { className: 'rp-body rp-body--flush' }, [notice, body]);
        page.addEventListener('pointerdown', press);
        touched = false;
        for (const name of LIFTS) doc.defaultView.addEventListener(name, lift);
        container.append(page);
        doc.addEventListener('visibilitychange', seenAgain);
        start();
      },
      unmount() {
        clearTimer(timer);
        doc?.removeEventListener('visibilitychange', seenAgain);
        for (const name of LIFTS) doc?.defaultView?.removeEventListener(name, lift);
        host = null;
        body = null;
        notice = null;
      },
    });
  };
}

module.exports = {
  createRunScreen, runProblem, createOnce, confirmSheet, actionRow, addNote, grey, sheetOn,
};
