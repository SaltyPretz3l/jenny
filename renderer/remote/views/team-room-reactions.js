'use strict';

// Reactions on a team message, and the sheet behind a long press on it (row 277, Wave 5): the team's emoji, Copy text and
// the side thread. A tap changes the count at once and takes it back when the PC refuses. The chips are changed in place,
// so the one under the finger stays.
const { el, button, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, statusLine } = require('../remote-places');
const { copyText } = require('../remote-markdown');
const { watchHold } = require('../remote-hold');
const { fullOn } = require('./files-parts');
const { roomProblem } = require('./team-room-composer');
const { actionRow } = require('./run-parts');

// The team's host accepts these and no others (services/host/team-chat-emoji.js, which this page may not import).
const REACTION_EMOJI = Object.freeze([
  '\u{1F44D}', '\u{1F44E}', '❤️', '\u{1F602}', '\u{1F389}', '\u{1F62E}', '\u{1F622}', '\u{1F64F}',
  '\u{1F525}', '\u{1F440}', '✅', '❌', '\u{1F680}', '\u{1F4AF}', '\u{1F44F}', '\u{1F914}', '\u{1F60D}', '\u{1F605}',
  '\u{1F64C}', '\u{1F4AA}', '\u{1F44C}', '\u{1F60A}', '\u{1F60E}', '\u{1F91D}', '⭐', '✨', '\u{1F4A1}', '⚠️',
  '\u{1F3AF}', '\u{1F62D}', '\u{1F92F}', '\u{1F973}', '\u{1F601}', '\u{1F609}', '\u{1F642}', '\u{1F62C}', '\u{1F937}',
  '\u{1F494}', '\u{1F4CC}', '☕', '\u{1F41B}',
]);

// The counts with this person's own reaction on or off. Saying it twice changes nothing.
function withReaction(reactions, emoji, on) {
  const list = Array.isArray(reactions) ? reactions : [];
  const old = list.find((item) => item.emoji === emoji) || { emoji, count: 0, mine: false };
  if (old.mine === on) return list;
  const next = { emoji, count: old.count + (on ? 1 : -1), mine: on };
  const all = list.includes(old) ? list.map((item) => (item === old ? next : item)) : list.concat(next);
  return all.filter((item) => item.count > 0);
}

// createReactions returns { decorate(node, row), close() }. `where()` names the room for the PC, `find(id)` is the row as
// the screen holds it now, `redraw()` draws the list again, `say(text)` is the room's line of trouble and `threadOf(row)`
// answers what opens the row's side thread, or null.
function createReactions(doc, {
  jt, state, transport, host, project = false, where, canPress, readOnlyText, find, redraw, say, threadOf = () => null,
}) {
  const latest = new WeakMap(); // message node -> its row as last drawn
  const bound = new WeakSet();
  const pending = new Map(); // `message id\nemoji` -> the position asked for
  let sheet = null;
  let closed = false;

  const sheetable = (row) => row.role !== 'system_note' && row.deleted !== true && (!project || fullOn(state));
  // In a project chat only what a person wrote takes reactions.
  const takes = (row) => sheetable(row) && (!project || row.kind === 'team_message');

  function shown(row) {
    let list = Array.isArray(row.reactions) ? row.reactions : [];
    for (const [key, on] of pending) {
      const [id, emoji] = key.split('\n');
      if (id === row.message_id) list = withReaction(list, emoji, on);
    }
    return list;
  }

  const isMine = (row, emoji) => shown(row).some((item) => item.emoji === emoji && item.mine);

  // Answers true once the PC agreed. A second tap while one is on its way sends nothing.
  async function toggle(id, emoji, tell) {
    const row = find(id);
    const key = `${id}\n${emoji}`;
    if (!row || !canPress() || pending.has(key)) return false;
    const on = !isMine(row, emoji);
    pending.set(key, on);
    tell('');
    redraw();
    try {
      await transport.command(project ? 'team.project.message.react' : 'team.channel.react', {
        ...where(), message_id: id, emoji, on,
      });
      const now = find(id);
      if (now) now.reactions = withReaction(now.reactions, emoji, on);
      return true;
    } catch (error) {
      if (!closed) tell(roomProblem(error, jt));
      return false;
    } finally {
      pending.delete(key);
      if (!closed) redraw();
    }
  }

  function chip(node, emoji) {
    const control = button(doc, {
      plain: true, className: 'rp-react', dataset: { key: `react:${latest.get(node).message_id}:${emoji}`, emoji }, children: [el(doc, 'span', { className: 'rp-react__t' })],
    });
    control.addEventListener('click', () => { void toggle(latest.get(node).message_id, emoji, say); });
    return control;
  }

  function paint(node, row) {
    const list = takes(row) ? shown(row) : [];
    let bar = [...node.children].find((child) => child.classList.contains('rp-reacts'));
    if (!list.length) { bar?.remove(); return; }
    if (!bar) {
      bar = el(doc, 'div', { className: 'rp-reacts' });
      node.insertBefore(bar, [...node.children].find((child) => child.classList.contains('rp-threadlink')) || null);
    }
    const gone = new Map([...bar.children].map((child) => [child.getAttribute('data-emoji'), child]));
    const press = canPress();
    for (const item of list) {
      let control = gone.get(item.emoji);
      gone.delete(item.emoji);
      if (!control) control = bar.appendChild(chip(node, item.emoji));
      setText(control.firstElementChild, `${item.emoji} ${item.count}`);
      control.setAttribute('aria-pressed', String(item.mine === true));
      control.disabled = !press;
      if (press) control.removeAttribute('aria-description'); else control.setAttribute('aria-description', readOnlyText());
      if (pending.has(`${row.message_id}\n${item.emoji}`)) control.setAttribute('aria-busy', 'true'); else control.removeAttribute('aria-busy');
    }
    for (const control of gone.values()) control.remove();
  }

  function close() {
    if (sheet) sheet.close();
    sheet = null;
  }

  function open(row) {
    const id = row.message_id;
    const line = statusLine(doc);
    const parts = [];
    let mine = null;
    if (takes(row)) {
      const press = canPress();
      parts.push(el(doc, 'div', { className: 'rp-emojis' }, REACTION_EMOJI.map((emoji) => {
        const cell = button(doc, {
          plain: true, className: 'rp-emoji', label: emoji, ariaPressed: isMine(row, emoji), disabled: !press, dataset: { key: `emoji:${emoji}` },
        });
        cell.addEventListener('click', async () => {
          // A sheet that was closed meanwhile cannot say why, so the room does.
          if (await toggle(id, emoji, (text) => (sheet === mine ? setText(line, text) : say(text)))) mine.close();
        });
        return cell;
      })));
      if (!press) parts.push(el(doc, 'p', { className: 'rp-hint', text: readOnlyText() }));
    }
    const rows = [actionRow(doc, {
      iconName: 'copy', label: jt('remote.pwa.team.copyText', 'Copy text'), key: 'copy', onTap: () => { void copyText(doc, row.text); close(); },
    })];
    const thread = threadOf(row);
    if (thread) {
      rows.push(actionRow(doc, {
        iconName: 'chat', label: jt('remote.pwa.team.sideThread', 'Side thread'), key: 'thread', onTap: () => { close(); thread(); },
      }));
    }
    mine = openSheet(doc, host(), {
      title: jt('remote.pwa.team.message', 'Message'),
      children: [...parts, line, card(doc, rows)],
      onClose: () => { if (sheet === mine) sheet = null; },
    });
    sheet = mine;
  }

  // Makes a message answer a long press (and Enter, for a keyboard or a screen reader) and draws its reactions.
  function decorate(node, row) {
    latest.set(node, row);
    const holds = sheetable(row);
    node.toggleAttribute('data-hold', holds);
    if (holds) {
      node.setAttribute('tabindex', '0');
      node.setAttribute('aria-haspopup', 'dialog');
    } else {
      node.removeAttribute('tabindex');
      node.removeAttribute('aria-haspopup');
    }
    if (!bound.has(node)) {
      bound.add(node);
      const wanted = () => sheetable(latest.get(node));
      // Some phones send their menu gesture after the timer: the sheet already open stays.
      const ask = () => { if (!sheet && node.isConnected && wanted()) open(latest.get(node)); };
      watchHold(node, { canHold: wanted, onHold: ask });
      // Enter on a button inside the message is that button's own.
      node.addEventListener('keydown', (event) => { if (event.key === 'Enter' && event.target === node) ask(); });
    }
    paint(node, row);
  }

  return Object.freeze({
    decorate,
    close() {
      closed = true;
      close();
    },
  });
}

module.exports = { createReactions, REACTION_EMOJI };
