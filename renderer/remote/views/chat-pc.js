'use strict';

// Jenny on this PC, seen from the chat (row 277, Wave 1): the line that says Full Auto is on or that she may use the
// browser or the mouse and keyboard, the live picture it opens, and those choices in the mode sheet. What is on is the
// PC's answer in the chat's preferences; nothing here is remembered.
const { el, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { card, optionRow } = require('../remote-places');

const PICTURE_EVERY_MS = 2000;

const needsFull = (jt) => jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
const unlockFirst = (jt) => jt('remote.pwa.pc.locked', 'Your PC is locked. Unlock it before Jenny can use the mouse and keyboard.');

const isArmed = (prefs) => prefs.full_auto?.armed === true;
const shownMode = (prefs) => (isArmed(prefs) ? 'full_auto' : prefs.run_mode || 'ask');

// The rows of the mode sheet that act without asking. `pick(kind, value)` sends the choice.
function autoRows(doc, { prefs, jt, isJennyChat, pick }) {
  const full = Boolean(prefs.pc_tools);
  const current = shownMode(prefs);
  const rows = [optionRow(doc, {
    label: jt('remote.pwa.chat.modeAuto', 'Auto'),
    note: full ? jt('remote.pwa.pc.autoNote', 'Works in this chat without asking you first') : needsFull(jt),
    pressed: current === 'auto',
    disabled: !full,
    data: { mode: 'auto' },
    onPick: () => pick('mode', 'auto'),
  })];
  if (!isJennyChat) return rows;
  const available = prefs.full_auto?.available === true;
  let note = jt('remote.pwa.pc.fullAutoNote', 'Skips almost every approval, until you turn it off or Jenny restarts');
  if (!full) note = needsFull(jt);
  else if (!available) note = jt('remote.pwa.pc.fullAutoOff', 'Turned off in Jenny on your PC');
  rows.push(optionRow(doc, {
    label: jt('remote.pwa.chat.modeFullAuto', 'Full Auto'),
    note,
    pressed: current === 'full_auto',
    disabled: !full || !available,
    data: { mode: 'full_auto' },
    onPick: () => pick('full_auto', true),
  }));
  return rows;
}

// The browser and the computer for this chat. Without Full control they show what the PC set, greyed.
function toolRows(doc, { prefs, desktopTools, jt, pick }) {
  const tools = prefs.pc_tools;
  return [
    ['browser', 'browser_use', jt('remote.pwa.pc.browser', 'Browser'), jt('remote.pwa.pc.browserNote', 'Opens and uses web pages on your PC')],
    ['computer', 'computer_use', jt('remote.pwa.pc.computer', 'Mouse and keyboard'), jt('remote.pwa.pc.computerNote', 'Uses the programs on your PC')],
  ].map(([name, family, label, what]) => {
    const on = tools ? tools[name].on : (desktopTools || []).includes(family);
    // One that is on can always be turned off.
    const usable = Boolean(tools) && (tools[name].available || on);
    let note = what;
    if (!tools) note = needsFull(jt);
    else if (!usable) note = jt('remote.pwa.pc.toolOff', 'Not available: check it in Jenny’s settings on your PC');
    else if (name === 'computer' && tools.locked) note = unlockFirst(jt);
    return optionRow(doc, { label, note, pressed: on, disabled: !usable, data: { tool: name }, onPick: () => pick(name, !on) });
  });
}

const cards = (doc, options) => {
  const { jt } = options;
  return [
    el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.pc.withoutAsking', 'Without asking') }),
    card(doc, autoRows(doc, options)),
    el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.pc.onYourPc', 'Use your PC') }),
    card(doc, toolRows(doc, options)),
  ];
};

// The picture of what Jenny is using, asked for again while the sheet is open and the page is in view.
function openPicture(doc, host, {
  jt, transport, sessionId, canStop, onStop,
}) {
  const img = doc.createElement('img');
  img.className = 'rp-pcshot';
  img.setAttribute('alt', jt('remote.pwa.pc.pictureAlt', 'What Jenny sees on your PC'));
  img.hidden = true;
  const note = el(doc, 'p', { className: 'rp-note', attrs: { role: 'status' }, text: jt('remote.pwa.pc.looking', 'Getting the picture…') });
  const stop = button(doc, { id: 'pc-stop', variant: 'primary', label: jt('remote.pwa.pc.stop', 'Stop Jenny'), disabled: !canStop() });
  let open = true;
  let timer = null;
  let seen = '';

  async function look() {
    if (!open) return;
    if (!doc.hidden) {
      try {
        const answer = await transport.command('pc.picture', { session_id: sessionId, seen });
        if (!open) return;
        if (answer.picture) img.src = answer.picture;
        seen = answer.tag;
        img.hidden = !seen;
        if (answer.locked) note.textContent = unlockFirst(jt);
        else note.textContent = seen ? '' : jt('remote.pwa.pc.noPicture', 'Nothing to see yet. A picture comes when Jenny opens a page or a program.');
      } catch {
        if (!open) return;
        note.textContent = jt('remote.pwa.inbox.network', 'Could not reach your PC.');
      }
    }
    stop.disabled = !canStop();
    timer = setTimeout(look, PICTURE_EVERY_MS);
    timer.unref?.();
  }

  const sheet = openSheet(doc, host, {
    title: jt('remote.pwa.pc.pictureTitle', 'On your PC'),
    children: [el(doc, 'div', { className: 'rp-sheet__body rp-checkpad' }, [img, note, stop])],
    onClose: () => { open = false; clearTimeout(timer); },
  });
  stop.addEventListener('click', () => { sheet.close(); onStop(); });
  void look();
  return sheet.close;
}

// The line over the message box. Any phone may turn Full Auto off; the picture needs Full control.
function createPcLine(doc, { jt, onDisarm, onLook }) {
  const words = el(doc, 'span', { className: 'rp-grow' });
  const off = button(doc, { id: 'full-auto-off', size: 'sm', label: jt('remote.pwa.pc.turnOff', 'Turn off') });
  const look = button(doc, { id: 'pc-look', size: 'sm', label: jt('remote.pwa.pc.look', 'Look') });
  off.addEventListener('click', onDisarm);
  look.addEventListener('click', onLook);
  const node = el(doc, 'div', { className: 'rp-pcline', data: { role: 'pc-line' } }, [icon(doc, 'pc'), words, look, off]);
  node.hidden = true;

  function wordsFor(armed, browser, computer) {
    if (armed) return jt('remote.pwa.pc.armed', 'Full Auto is on');
    if (browser && computer) return jt('remote.pwa.pc.bothOn', 'Jenny can use your browser, mouse and keyboard');
    if (computer) return jt('remote.pwa.pc.computerOn', 'Jenny can use your mouse and keyboard');
    return jt('remote.pwa.pc.browserOn', 'Jenny can use the browser');
  }

  function sync(prefs, connected) {
    const armed = isArmed(prefs);
    const browser = prefs.pc_tools?.browser.on === true;
    const computer = prefs.pc_tools?.computer.on === true;
    node.hidden = !armed && !browser && !computer;
    if (node.hidden) return;
    const text = wordsFor(armed, browser, computer);
    if (words.textContent !== text) words.textContent = text;
    off.hidden = !armed;
    look.hidden = !browser && !computer;
    off.disabled = !connected;
    look.disabled = !connected;
  }

  return Object.freeze({ node, sync });
}

module.exports = { cards, shownMode, openPicture, createPcLine };
