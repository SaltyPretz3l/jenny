'use strict';

// How Jenny works in one chat (row 277, G9): how hard she thinks, which kinds of tools she has, and summarizing the
// chat so far. What is set is the PC's answer in the chat's preferences; nothing here is remembered.
const { el, button, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, optionRow, switchRow, statusLine, glyph,
} = require('../remote-places');
const { reconcileList } = require('../remote-list');
const toggleSwitch = require('../../inventory/toggle-switch');
const { refusalText } = require('./inbox-view');

const WORK_EVERY_MS = 3000;
// A read that failed this way says nothing about the summary, so it is asked for again.
const PASSING = new Set(['network', 'not_reachable', 'rate_limited']);

const stillWorking = (jt) => jt('remote.pwa.how.busy', 'Jenny is still working here.');

// One line for a refusal of the PC, on either of the chat's sheets. A closed passkey check means nothing happened,
// so it has no words.
function problemWords(error, jt) {
  const reason = error && error.reason;
  if (reason === 'check_needed') return '';
  if (reason === 'session_busy') return stillWorking(jt);
  if (reason === 'desktop_only') return jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
  if (error && error.detail === 'not_running') return jt('remote.pwa.work.notRunning', 'It had already finished.');
  return refusalText(reason, jt);
}

const effortWords = (jt) => ({
  default: jt('remote.pwa.how.effortDefault', 'Automatic'),
  none: jt('remote.pwa.full.off', 'Off'),
  minimal: jt('remote.pwa.how.effortMinimal', 'Minimal'),
  low: jt('remote.pwa.how.effortLow', 'Low'),
  medium: jt('remote.pwa.how.effortMedium', 'Medium'),
  high: jt('remote.pwa.how.effortHigh', 'High'),
  xhigh: jt('remote.pwa.how.effortXhigh', 'Extra high'),
  max: jt('remote.pwa.how.effortMax', 'Maximum'),
});

// The families of tools in the order the sheet lists them, each with its glyph and name.
const families = (jt) => [
  ['files', 'file', jt('remote.pwa.files.title', 'Files')],
  ['web', 'search', jt('remote.pwa.how.web', 'Web')],
  ['python', 'play', jt('remote.pwa.how.python', 'Python')],
  ['terminal', 'terminal', jt('remote.pwa.how.commands', 'Commands')],
  ['git', 'branch', jt('remote.pwa.how.git', 'Git')],
  ['code', 'diff', jt('remote.pwa.how.code', 'Code tools')],
  ['checks', 'check', jt('remote.pwa.how.checks', 'Checks')],
  ['artifacts', 'pen', jt('remote.pwa.how.artifacts', 'Pages and files she makes')],
  ['images', 'image', jt('remote.pwa.how.images', 'Images')],
  ['knowledge', 'folder', jt('remote.pwa.how.knowledge', 'Knowledge')],
  ['home', 'home', jt('remote.pwa.how.home', 'Home')],
  ['helpers', 'team', jt('remote.pwa.how.helpers', 'Helpers')],
];

function busyMark(node, on) {
  if (on) node.setAttribute('aria-busy', 'true'); else node.removeAttribute('aria-busy');
}

function openChatHow(doc, host, {
  jt, transport, sessionId, getPreferences, onPreferences, busy,
}) {
  let prefs = getPreferences() || {};
  let open = true;
  let timer = null;
  // Whether the sheet has asked yet if one is on its way already.
  let asked = false;
  // '' when no summary is on its way, then 'asked' until the PC has taken it, then 'running'.
  let summary = '';
  let effortSent = false;
  // By family: the position a switch was moved to and the PC has not answered yet.
  const moved = new Map();

  const effortCard = card(doc, []);
  const toolCard = card(doc, []);
  const toolHead = el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.how.tools', 'Tools') });
  const toolHint = el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.how.toolsNote', 'For this chat only. Browser and Computer are in the mode sheet.') });
  const summaryNote = el(doc, 'span', { className: 'rp-set__note' });
  const summarizeRow = button(doc, {
    id: 'how-summarize',
    plain: true,
    className: 'rp-set',
    children: [glyph(doc, 'text'), el(doc, 'span', { className: 'rp-set__t', text: jt('remote.pwa.how.summarize', 'Summarize the chat so far') }, [summaryNote])],
  });
  const effortLine = statusLine(doc, 'effort-notice');
  const toolLine = statusLine(doc, 'tool-notice');
  const summaryLine = statusLine(doc, 'summary-notice');

  async function change(patch) {
    const answer = await transport.command('sessions.preferences', { session_id: sessionId, ...patch });
    prefs = answer.preferences;
    onPreferences(prefs);
  }

  async function pickEffort(value) {
    if (effortSent) return;
    effortSent = true;
    setText(effortLine, '');
    draw();
    try {
      await change({ reasoning_effort: value });
    } catch (error) {
      setText(effortLine, problemWords(error, jt));
    }
    effortSent = false;
    if (open) draw();
  }

  async function flip(family, next) {
    if (moved.has(family)) return;
    moved.set(family, next);
    setText(toolLine, '');
    draw();
    try {
      await change({ switches: { [family]: next } });
    } catch (error) {
      setText(toolLine, problemWords(error, jt));
    }
    moved.delete(family);
    if (open) draw();
  }

  async function summarize() {
    if (summary || busy()) return;
    summary = 'asked';
    setText(summaryLine, '');
    draw();
    try {
      await transport.command('chat.compact', { session_id: sessionId });
      summary = 'running';
      setText(summaryLine, jt('remote.pwa.how.summarizing', 'Summarizing…'));
    } catch (error) {
      summary = '';
      setText(summaryLine, problemWords(error, jt));
    }
    if (open) draw();
  }

  async function readSummary() {
    const first = !asked;
    try {
      const { compact } = await transport.command('chat.work', { session_id: sessionId });
      asked = true;
      if (!open || summary === 'asked') return;
      if (compact.state === 'running') {
        summary = 'running';
        setText(summaryLine, jt('remote.pwa.how.summarizing', 'Summarizing…'));
        return;
      }
      // How an earlier one ended is old news when the sheet opens.
      if (first && !summary) return;
      let words = '';
      if (compact.state === 'done') words = jt('remote.pwa.how.summarized', 'Done. She now works from the summary.');
      else if (compact.state === 'failed') {
        words = jt('remote.pwa.how.summaryFailed', 'It did not work. Try again later.');
        if (compact.reason === 'session_busy') words = stillWorking(jt);
        if (compact.reason === 'nothing_to_do') words = jt('remote.pwa.how.nothingToDo', 'This chat is still short enough.');
      }
      setText(summaryLine, words);
    } catch (error) {
      if (!open || PASSING.has(error && error.reason)) return;
      asked = true;
      if (first && !summary) return;
      setText(summaryLine, problemWords(error, jt));
    }
    summary = '';
  }

  function drawEfforts() {
    const words = effortWords(jt);
    const efforts = prefs.efforts?.length ? prefs.efforts : ['default'];
    const single = efforts.length === 1;
    reconcileList(effortCard, efforts, {
      key: (value) => value,
      signature: () => String(single),
      motion: false,
      build: (value) => optionRow(doc, {
        label: words[value] || value,
        note: single ? jt('remote.pwa.how.noLevels', 'This model has no thinking levels.') : '',
        pressed: false,
        disabled: single,
        data: { effort: value },
        onPick: () => { void pickEffort(value); },
      }),
    });
    for (const row of effortCard.children) {
      row.setAttribute('aria-pressed', String(single || row.getAttribute('data-effort') === (prefs.effort || 'default')));
      busyMark(row, effortSent);
    }
  }

  function drawTools() {
    const switches = prefs.switches || {};
    const offered = families(jt).filter(([family]) => Object.hasOwn(switches, family));
    reconcileList(toolCard, offered, {
      key: ([family]) => family,
      signature: () => '',
      motion: false,
      build: ([family, iconName, label]) => {
        const { root } = switchRow(doc, { id: `rp-how-${family}`, iconName, label, onTap: (next) => { void flip(family, next); } });
        root.setAttribute('data-switch', family);
        return root;
      },
    });
    for (const row of toolCard.children) {
      const family = row.getAttribute('data-switch');
      const track = row.querySelector('[role="switch"]');
      toggleSwitch.setChecked(track, moved.has(family) ? moved.get(family) : switches[family] === true);
      busyMark(track, moved.has(family));
    }
    for (const node of [toolHead, toolCard, toolHint]) node.hidden = !offered.length;
  }

  function drawSummary() {
    // The summary itself may count as work in this chat, so its own run does not grey the row.
    const blocked = !summary && busy();
    summarizeRow.disabled = blocked;
    if (blocked) summarizeRow.setAttribute('data-off', 'true'); else summarizeRow.removeAttribute('data-off');
    busyMark(summarizeRow, Boolean(summary));
    setText(summaryNote, blocked ? stillWorking(jt) : jt('remote.pwa.how.summarizeNote', 'Frees room when a long chat gets slow. Nothing is deleted.'));
  }

  function draw() {
    drawEfforts();
    drawTools();
    drawSummary();
  }

  // One timer while the sheet is open: a reply may start or end under it, and a summary is asked after.
  function wait() {
    timer = setTimeout(async () => {
      if ((summary === 'running' || !asked) && !doc.hidden) await readSummary();
      if (!open) return;
      // Another phone or the PC may have changed them meanwhile.
      if (!effortSent && !moved.size) prefs = getPreferences() || prefs;
      draw();
      wait();
    }, WORK_EVERY_MS);
    timer.unref?.();
  }

  summarizeRow.addEventListener('click', () => { void summarize(); });
  draw();
  const sheet = openSheet(doc, host, {
    title: jt('remote.pwa.how.title', 'How Jenny works here'),
    children: [
      el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.chat.thinking', 'Thinking') }),
      effortCard, effortLine,
      toolHead, toolCard, toolHint, toolLine,
      card(doc, [summarizeRow]), summaryLine,
    ],
    onClose: () => { open = false; clearTimeout(timer); },
  });
  wait();
  void readSummary().then(() => { if (open) draw(); });
  return sheet.close;
}

module.exports = { openChatHow, problemWords };
