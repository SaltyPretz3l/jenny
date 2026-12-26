'use strict';

// Route `terminal { target, name, backTo }` (row 277, Wave 4): the PC's own shell in the folder of a chat or a project.
// The output is read one request at a time and drawn by remote-terminal-screen.js; what is typed goes from the field and
// the keys row, in order. Leaving the screen leaves the terminal open on the PC, which closes it when nobody asks.
const { el, clear, button, field, setText } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { card, pad, statusLine } = require('../remote-places');
const { loadChunk } = require('../remote-chunk');
const { copyText } = require('../remote-markdown');
const { showToast } = require('../remote-toast');
const { skeleton } = require('../remote-skeleton');
const { createTerminalScreen } = require('../remote-terminal-screen');
const { createJumpPill, nearBottom } = require('./jump-pill');
const { actionRow, addNote, grey } = require('./run-parts');
const { targetOf, problemText } = require('./files-parts');

const RESIZE_EVERY_MS = 250;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15000;
const WRITE_MAX_BYTES = 16 * 1024;
// A read this long has more behind it (TERMINAL_READ_MAX, less a character that was not cut in two).
const FULL_READ_CHARS = 64 * 1024 - 1;
// Answered by the PC or the way to it, not a "no": asked again.
const PASSING = new Set(['network', 'not_reachable', 'rate_limited']);

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

const hourText = (jt) => jt('remote.pwa.terminal.hour', 'The check has ended, so the terminal was closed.');
const closedText = (jt) => jt('remote.pwa.terminal.closed', 'The terminal was closed.');
const tooLongText = (jt) => jt('remote.pwa.terminal.tooLong', 'That is too long for the terminal. At most 16 KB.');
const tooLong = (data) => new TextEncoder().encode(data).length > WRITE_MAX_BYTES;

function endedText(jt, reason, code) {
  if (reason === 'exit') {
    return code ? jt('remote.pwa.terminal.exitCode', 'It ended with code {code}.', { code }) : jt('remote.pwa.terminal.exit', 'It ended.');
  }
  if (reason === 'hour') return hourText(jt);
  if (reason === 'idle') return jt('remote.pwa.terminal.idle', 'Closed after 10 quiet minutes.');
  if (reason === 'pc') return jt('remote.pwa.terminal.pc', 'Closed on your PC.');
  return closedText(jt);
}

// Everything on the screen and above it, with a line that wrapped joined up again.
function allText(term) {
  const buffer = term.buffer.active;
  const lines = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    const text = line.translateToString(!buffer.getLine(y + 1)?.isWrapped);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n').replace(/\s+$/, '');
}

function createTerminalView({ transport, nav, jt, env = {} }) {
  const setTimer = env.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = env.clearTimer || ((id) => clearTimeout(id));
  let doc = null;
  let win = null;
  let host = null;
  let target = null;
  let name = '';
  let more = null;
  let scroller = null;
  let pill = null;
  let notice = null;
  let foot = null;
  let input = null;
  let sendButton = null;
  let observer = null;
  let sheet = null;
  let term = null;
  let screen = null;
  let shell = '';
  let id = '';
  let after = 0;
  let size = null; // what the PC was last told
  let live = false;
  let opening = false;
  let closing = false;
  let reconnecting = false;
  let replaying = false;
  let ended = false;
  let generation = 0;
  let queue = Promise.resolve();
  let sending = 0;
  let wake = null;
  let retryTimer = null;
  let resizeTimer = null;
  let frame = 0;
  let pinned = true;
  let history = [];
  let walk = 0;
  let draft = '';
  let writeProblem = '';

  const hidden = () => doc.visibilityState === 'hidden';

  function header() {
    nav.setHeader({
      title: jt('remote.pwa.terminal.title', 'Terminal'),
      sub: reconnecting ? jt('remote.pwa.shell.reconnecting', 'Reconnecting…') : [name, shell].filter(Boolean).join(' · '),
      trailing: more,
    });
  }

  function say(text) {
    writeProblem = '';
    setText(notice, text);
  }

  function follow() {
    if (pinned) pill.toEnd();
    else pill.sync();
  }

  // At most once a frame, and never while nobody looks.
  function schedule() {
    if (frame || !screen || hidden()) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      if (screen.paint()) follow();
    });
  }

  // ---- typing ----

  // One write after another, so what was typed arrives in order. One that fails is said, and what was typed behind it
  // is not sent: a command must not run without the one before it.
  function send(data) {
    if (!live) return;
    const terminal = id;
    const mine = sending;
    queue = queue.then(async () => {
      if (terminal !== id || ended || mine !== sending) return;
      try {
        await transport.command('terminal.write', { terminal_id: terminal, data });
        if (writeProblem && notice.textContent === writeProblem) say('');
      } catch (error) {
        if (!live) return;
        sending += 1;
        if (error?.reason === 'check_needed') { finish(hourText(jt)); return; }
        const text = problemText(error, jt);
        say(text);
        writeProblem = text;
      }
    });
  }

  function syncSend() {
    const empty = !input?.value;
    if (!sendButton) return;
    sendButton.disabled = empty;
    sendButton.toggleAttribute('data-off', empty);
  }

  // The field's text, with `end` after it: a return runs the line, a tab asks the shell to finish it.
  function sendLine(end) {
    if (!live) return;
    const value = input.value;
    if (tooLong(value + end)) { say(tooLongText(jt)); return; }
    input.value = '';
    syncSend();
    pinned = true;
    if (end === '\r') {
      if (value) history.push(value);
      walk = history.length;
      send(value + end);
    } else {
      if (value) send(value);
      send(end);
    }
  }

  function walkHistory(step) {
    const next = clamp(walk + step, 0, history.length);
    if (next === walk) return;
    if (walk === history.length) draft = input.value;
    walk = next;
    input.value = walk === history.length ? draft : history[walk];
    syncSend();
  }

  function press(key) {
    if (!live) return;
    if ((key === 'up' || key === 'down') && term.buffer.active.type !== 'alternate' && history.length
      && (doc.activeElement === input || input.value)) {
      walkHistory(key === 'up' ? -1 : 1);
      return;
    }
    const arrow = term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
    const bytes = {
      'ctrl-c': '\x03', esc: '\x1b', up: `${arrow}A`, down: `${arrow}B`, right: `${arrow}C`, left: `${arrow}D`, 'ctrl-d': '\x04', 'ctrl-z': '\x1a', 'ctrl-l': '\x0c',
    };
    if (key === 'tab') sendLine('\t');
    else send(bytes[key]);
  }

  // A tap on a key or on Send leaves the focus, and so the phone's keyboard, as it is.
  const keepKeyboard = (node) => node.addEventListener('pointerdown', (event) => event.preventDefault());

  function typingFoot() {
    const keys = [
      ['ctrl-c', jt('remote.pwa.terminal.ctrlC', 'Ctrl-C')],
      ['tab', jt('remote.pwa.terminal.tab', 'Tab')],
      ['esc', jt('remote.pwa.terminal.esc', 'Esc')],
      ['up', '↑', jt('remote.pwa.terminal.up', 'Up arrow')],
      ['down', '↓', jt('remote.pwa.terminal.down', 'Down arrow')],
      ['left', '←', jt('remote.pwa.terminal.left', 'Left arrow')],
      ['right', '→', jt('remote.pwa.terminal.right', 'Right arrow')],
      ['ctrl-d', jt('remote.pwa.terminal.ctrlD', 'Ctrl-D')],
      ['ctrl-z', jt('remote.pwa.terminal.ctrlZ', 'Ctrl-Z')],
      ['ctrl-l', jt('remote.pwa.terminal.ctrlL', 'Ctrl-L')],
    ].map(([key, label, spoken]) => {
      const node = button(doc, { plain: true, className: 'rp-termkey', label, ariaLabel: spoken, dataset: { key } });
      node.addEventListener('click', () => press(key));
      return node;
    });
    const row = el(doc, 'div', { className: 'rp-term__keys' }, keys);
    keepKeyboard(row);

    const words = jt('remote.pwa.terminal.typeHere', 'Type a command');
    const made = field(doc, { id: 'rp-term-line', ariaLabel: words, placeholder: words, spellcheck: false });
    input = made.control;
    input.setAttribute('data-key', 'line');
    for (const [attr, value] of [['autocapitalize', 'off'], ['autocorrect', 'off'], ['autocomplete', 'off'], ['enterkeyhint', 'send']]) {
      input.setAttribute(attr, value);
    }
    // The shared field takes its face from around it; the line typed here is code.
    input.style.setProperty('font-family', 'var(--font-family-mono)');
    input.addEventListener('input', () => { walk = history.length; syncSend(); });
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      const arrow = { ArrowUp: 'up', ArrowDown: 'down' }[event.key];
      if (event.key === 'Enter') sendLine('\r');
      else if (arrow) press(arrow);
      else return;
      event.preventDefault();
    });
    input.addEventListener('paste', (event) => {
      if (!tooLong(event.clipboardData?.getData('text') || '')) return;
      event.preventDefault();
      say(tooLongText(jt));
    });

    sendButton = button(doc, {
      plain: true, className: 'rp-roundbtn', ariaLabel: jt('remote.pwa.chat.send', 'Send'), dataset: { key: 'send' }, children: [icon(doc, 'send')],
    });
    keepKeyboard(sendButton);
    sendButton.addEventListener('click', () => { if (input.value) sendLine('\r'); });
    syncSend();
    return [row, el(doc, 'div', { className: 'rp-term__line' }, [el(doc, 'div', { className: 'rp-field' }, [made.root, sendButton])])];
  }

  // ---- reading ----

  const pause = (ms) => new Promise((resolve) => {
    wake = resolve;
    if (ms) retryTimer = setTimer(resolve, ms);
  });

  function setReconnecting(on) {
    if (on === reconnecting) return;
    reconnecting = on;
    header();
  }

  // The rows stay to be read; the field goes and one line says why. '' says nothing: a check that was just closed.
  function finish(words) {
    input = null;
    sendButton = null;
    live = false;
    opening = false;
    ended = true;
    setReconnecting(false);
    screen?.node.setAttribute('data-ended', '');
    const again = button(doc, { variant: 'secondary', label: jt('remote.pwa.terminal.open', 'Open a terminal'), dataset: { key: 'open' } });
    again.addEventListener('click', () => { void start(); });
    clear(foot);
    foot.append(el(doc, 'div', { className: 'rp-foot rp-foot--stack' }, [
      words ? el(doc, 'p', { className: 'rp-note rp-term__ended', text: words, data: { role: 'term-ended' }, attrs: { role: 'status' } }) : null,
      again,
    ]));
    schedule();
  }

  async function read(mine) {
    let tries = 0;
    const wanted = () => mine === generation && live;
    while (wanted()) {
      if (hidden()) { await pause(); continue; }
      let reply;
      try {
        reply = await transport.command('terminal.read', { terminal_id: id, after });
      } catch (error) {
        if (!wanted()) return;
        const reason = error?.reason;
        if (reason === 'check_needed') finish(hourText(jt));
        else if (reason && !PASSING.has(reason)) finish(reason === 'not_found' ? closedText(jt) : problemText(error, jt));
        else {
          setReconnecting(true);
          await pause(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** tries));
          tries += 1;
        }
        continue;
      }
      if (!wanted()) return;
      tries = 0;
      setReconnecting(false);
      if (reply.missed) {
        term.reset();
        say(jt('remote.pwa.terminal.dropped', 'Earlier output was dropped.'));
      }
      if (reply.text) await new Promise((resolve) => { term.write(reply.text, resolve); });
      if (!wanted()) return;
      after = reply.next;
      replaying = replaying && reply.text.length >= FULL_READ_CHARS;
      schedule();
      if (reply.ended) finish(endedText(jt, reply.ended, reply.exit_code));
    }
  }

  // ---- size ----

  // How many characters and lines of the code font fit, or null while the page has no size to measure.
  function measure() {
    const probe = el(doc, 'span', { className: 'rp-term__probe', text: 'MMMMMMMMMM', aria: { hidden: 'true' } });
    scroller.append(probe);
    const box = probe.getBoundingClientRect();
    probe.remove();
    const width = screen.node.clientWidth;
    const height = scroller.clientHeight;
    if (!(box.width > 0 && box.height > 0 && width > 0 && height > 0)) return null;
    return { cols: clamp(Math.floor(width / (box.width / 10)), 20, 400), rows: clamp(Math.floor(height / box.height), 5, 200) };
  }

  function applySize() {
    resizeTimer = null;
    const next = live ? measure() : null;
    if (!next || (size && next.cols === size.cols && next.rows === size.rows)) return;
    size = next;
    term.resize(next.cols, next.rows);
    schedule();
    // Told again at the next change if this one did not arrive.
    void transport.command('terminal.resize', { terminal_id: id, ...next }).catch(() => { size = null; });
  }

  function resized() {
    follow();
    if (!resizeTimer) resizeTimer = setTimer(applySize, RESIZE_EVERY_MS);
  }

  // ---- opening ----

  async function start() {
    if (opening) return;
    opening = true;
    generation += 1;
    const mine = generation;
    live = false;
    ended = false;
    id = '';
    shell = '';
    pinned = true;
    say('');
    header();
    clear(foot);
    foot.append(...typingFoot());
    term?.dispose();
    term = null;
    screen = null;
    scroller.replaceChildren(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
    let chunk;
    try {
      chunk = await loadChunk(doc, 'terminal');
    } catch {
      if (mine !== generation) return;
      scroller.replaceChildren();
      finish(jt('remote.pwa.terminal.noScript', 'The terminal did not load. Try again.'));
      return;
    }
    if (mine !== generation) return;
    term = new chunk.Terminal({ cols: 80, rows: 24, scrollback: 2000, allowProposedApi: true });
    screen = createTerminalScreen(doc, term);
    scroller.replaceChildren(screen.node);
    size = measure() || { cols: 80, rows: 24 };
    term.resize(size.cols, size.rows);
    // What the terminal owes a program that asked (where the cursor is); without it some wait for ever. Output that is
    // only shown again was answered the first time.
    term.onData((data) => { if (!replaying) send(data); });
    try {
      const reply = await transport.command('terminal.open', { ...target, ...size });
      if (mine !== generation) return;
      id = reply.terminal_id;
      after = reply.from;
      shell = reply.shell || '';
      replaying = reply.resumed === true;
      live = true;
      opening = false;
      header();
      schedule();
      // The keyboard may have come or gone while the PC was asked.
      resized();
      void read(mine);
    } catch (error) {
      if (mine !== generation) return;
      finish(error?.reason === 'not_reachable' && error.detail === 'terminal'
        ? jt('remote.pwa.terminal.noStart', 'Your PC could not start a terminal.') : problemText(error, jt));
    }
  }

  // ---- the "more" sheet ----

  function openMore() {
    const line = statusLine(doc);
    const copy = actionRow(doc, {
      iconName: 'copy',
      key: 'copy',
      label: jt('remote.pwa.terminal.copyAll', 'Copy all'),
      onTap: async () => {
        sheet.close();
        const ok = await copyText(doc, allText(term));
        showToast(doc, ok ? jt('remote.pwa.md.copied', 'Copied') : jt('remote.pwa.terminal.noCopy', 'Your phone did not copy it.'));
      },
    });
    const wipe = actionRow(doc, {
      iconName: 'x',
      key: 'clear',
      label: jt('remote.pwa.terminal.clear', 'Clear the screen'),
      onTap: () => { term.clear(); sheet.close(); schedule(); },
    });
    const close = actionRow(doc, {
      iconName: 'stop',
      key: 'close',
      label: jt('remote.pwa.terminal.close', 'Close the terminal'),
      onTap: () => { void closeTerminal(line, sheet); },
    });
    for (const row of [copy, wipe]) grey(row, !screen);
    grey(close, !live);
    if (!live) addNote(doc, close, jt('remote.pwa.terminal.notOpen', 'No terminal is open.'));
    const hint = (text) => el(doc, 'p', { className: 'rp-hint', text });
    sheet = openSheet(doc, host, {
      title: jt('remote.pwa.terminal.title', 'Terminal'),
      children: [
        pad(doc, [line]),
        card(doc, [copy, wipe, close]),
        hint(jt('remote.pwa.terminal.shown', 'What you type is shown here.')),
        hint(jt('remote.pwa.terminal.stays', 'The terminal stays open when you leave this screen. It closes after 10 quiet minutes.')),
      ],
    });
  }

  async function closeTerminal(line, mine) {
    if (closing || !live) return;
    closing = true;
    const terminal = id;
    let refused = null;
    try {
      await transport.command('terminal.close', { terminal_id: terminal });
    } catch (error) {
      // One that the PC no longer has is closed.
      if (error?.reason !== 'not_found') refused = error;
    }
    closing = false;
    if (terminal !== id || !host) return;
    if (refused) { setText(line, problemText(refused, jt)); return; }
    mine.close();
    if (live) finish(closedText(jt));
  }

  // ---- the screen ----

  function seen() {
    if (hidden()) return;
    wake?.();
    schedule();
  }

  function mount(container, params = {}) {
    host = container;
    doc = container.ownerDocument;
    win = doc.defaultView;
    target = targetOf(params);
    name = params.name || '';
    history = [];
    walk = 0;
    more = button(doc, {
      plain: true, className: 'rp-roundbtn', ariaLabel: jt('remote.pwa.message.more', 'More'), ariaHaspopup: 'dialog', dataset: { key: 'more' }, children: [icon(doc, 'more')],
    });
    more.addEventListener('click', openMore);
    scroller = el(doc, 'div', { className: 'rp-term__scroll', data: { role: 'term-scroll' } });
    pill = createJumpPill(doc, jt, scroller, () => { pinned = true; });
    scroller.addEventListener('scroll', () => { pinned = nearBottom(scroller); pill.sync(); });
    notice = statusLine(doc, 'term-notice');
    foot = el(doc, 'div', { className: 'rp-term__foot' });
    host.append(el(doc, 'div', { className: 'rp-term__stage' }, [scroller, pill.node]), notice, foot);
    doc.addEventListener('visibilitychange', seen);
    doc.addEventListener('selectionchange', schedule);
    // The keyboard and a turned phone change the room the rows have.
    if (win.ResizeObserver) {
      observer = new win.ResizeObserver(resized);
      observer.observe(scroller);
    } else win.addEventListener('resize', resized);
    void start();
  }

  function unmount() {
    generation += 1;
    live = false;
    clearTimer(retryTimer);
    clearTimer(resizeTimer);
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    doc.removeEventListener('visibilitychange', seen);
    doc.removeEventListener('selectionchange', schedule);
    win.removeEventListener('resize', resized);
    observer?.disconnect();
    sheet?.close();
    term?.dispose();
    screen = null;
    host = null;
  }

  return Object.freeze({ mount, unmount });
}

module.exports = { createTerminalView };
