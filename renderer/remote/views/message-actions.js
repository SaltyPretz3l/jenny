'use strict';

// What can be done with one message (row 277, Wave 2), for a phone with Full control: the sheet behind a long press on
// the person's own message or behind More under the latest reply, and the editor it opens.
const { el, button, field } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { card, glyph } = require('../remote-places');
const { copyText } = require('../remote-markdown');
const { watchHold } = require('../remote-hold');
const { showToast } = require('../remote-toast');

function createMessageActions(doc, {
  jt, transport, state, nav, sessionId, host, wanted, running, onTurn, onProblem, problemText, isMarked, onMarked,
}) {
  let sheet = null;
  let held = []; // the rows of the open sheet that wait for a running reply to end

  function close() {
    if (sheet) sheet.close();
    sheet = null;
    held = [];
  }

  function show(title, children) {
    close();
    const mine = openSheet(doc, host, { title, children, onClose: () => { if (sheet === mine) { sheet = null; held = []; } } });
    sheet = mine;
  }

  function sync() {
    const busy = running();
    for (const { row, note } of held) {
      row.disabled = busy || row.hasAttribute('aria-busy');
      note.hidden = !busy;
    }
  }

  function failed(error) {
    if (wanted() && error?.reason !== 'check_needed') onProblem(problemText(error));
  }

  async function regenerate() {
    close();
    try {
      const reply = await transport.command('chat.regenerate', { session_id: sessionId });
      if (wanted()) onTurn(reply);
    } catch (error) {
      failed(error);
    }
  }

  async function branch(messageId) {
    close();
    try {
      const { session } = await transport.command('chats.branch', { session_id: sessionId, message_id: messageId });
      if (!wanted()) return;
      state.set({ sessions: [session, ...state.get().sessions.filter((row) => row.session_id !== session.session_id)] });
      nav.go('chat', { session_id: session.session_id });
    } catch (error) {
      failed(error);
    }
  }

  async function bookmark(messageId, on) {
    close();
    try {
      await transport.command('chats.bookmark', { session_id: sessionId, message_id: messageId, on });
      if (!wanted()) return;
      onMarked(messageId, on);
      showToast(doc, on ? jt('remote.pwa.bookmarks.added', 'Bookmarked.') : jt('remote.pwa.bookmarks.removed', 'Bookmark removed.'));
    } catch (error) {
      if (!wanted()) return;
      if (error?.detail === 'bookmarks_full') onProblem(jt('remote.pwa.bookmarks.full', 'This chat already has 100 bookmarks. Remove one first.'));
      else if (error?.detail === 'message_gone') onProblem(jt('remote.pwa.bookmarks.messageGone', 'That message is no longer in this chat.'));
      else failed(error);
    }
  }

  function edit(message) {
    const input = field(doc, { id: 'rp-edit', ariaLabel: jt('remote.pwa.chat.message', 'Message'), multiline: true, rows: 4 });
    input.control.value = message.text;
    const note = el(doc, 'p', { className: 'rp-note rp-notice', attrs: { role: 'status' } });
    const send = button(doc, { id: 'edit-send', variant: 'primary', label: jt('remote.pwa.chat.send', 'Send') });
    send.addEventListener('click', async () => {
      const text = input.control.value.trim();
      if (!text) return;
      const mine = sheet;
      send.disabled = true;
      send.setAttribute('aria-busy', 'true');
      note.textContent = '';
      try {
        const reply = await transport.command('chat.edit', { session_id: sessionId, message_id: message.message_id, text });
        if (!wanted()) return;
        if (sheet === mine) close();
        onTurn(reply);
      } catch (error) {
        send.removeAttribute('aria-busy');
        send.disabled = running();
        // An editor that was closed meanwhile cannot say why, so the chat does.
        if (sheet !== mine) failed(error);
        else if (error?.reason !== 'check_needed') note.textContent = problemText(error);
      }
    });
    const working = el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.message.working', 'Jenny is still working here.') });
    working.hidden = true;
    show(jt('remote.pwa.message.edit', 'Edit and send again'), [el(doc, 'div', { className: 'rp-sheet__body rp-checkpad', data: { role: 'edit-message' } }, [
      el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.message.replaces', 'Everything after this message is replaced.') }),
      el(doc, 'div', { className: 'rp-field' }, [input.root]),
      note,
      working,
      send,
    ])]);
    held = [{ row: send, note: working }];
    sync();
  }

  // `latest` marks the newest reply, the only one that can be done again.
  function open(message, latest) {
    const waiting = [];
    function choice(name, iconName, label, onPick, { waits = true } = {}) {
      const note = el(doc, 'span', { className: 'rp-set__note', text: jt('remote.pwa.message.working', 'Jenny is still working here.') });
      note.hidden = true;
      const row = button(doc, {
        plain: true,
        className: 'rp-set',
        dataset: { choice: name },
        children: [glyph(doc, iconName), el(doc, 'span', { className: 'rp-set__t' }, [label, note])],
      });
      row.addEventListener('click', onPick);
      if (waits) waiting.push({ row, note });
      return row;
    }
    const rows = [choice('copy', 'copy', jt('remote.pwa.md.copy', 'Copy'), () => { void copyText(doc, message.text); close(); }, { waits: false })];
    if (message.role === 'user' && !message.truncated) {
      rows.push(choice('edit', 'pen', jt('remote.pwa.message.edit', 'Edit and send again'), () => edit(message)));
    }
    if (latest) rows.push(choice('regenerate', 'redo', jt('remote.pwa.message.regenerate', 'New reply'), () => { void regenerate(); }));
    rows.push(choice('branch', 'branch', jt('remote.pwa.message.branch', 'Branch from here'), () => { void branch(message.message_id); }));
    const marked = isMarked(message.message_id);
    rows.push(choice('bookmark', 'ribbon', marked ? jt('remote.pwa.bookmarks.remove', 'Remove bookmark') : jt('remote.pwa.bookmarks.add', 'Bookmark'),
      () => { void bookmark(message.message_id, !marked); }, { waits: false }));
    show(jt('remote.pwa.chat.message', 'Message'), [card(doc, rows)]);
    held = waiting;
    sync();
  }

  // Makes the person's own bubble answer a long press. Its text is copied from the sheet, so it is not selectable.
  function hold(node, message) {
    node.setAttribute('data-hold', 'true');
    node.setAttribute('tabindex', '0');
    node.setAttribute('aria-haspopup', 'dialog');
    // Some phones send their menu gesture after the timer: the sheet already open stays.
    const ask = () => { if (!sheet && node.isConnected) open(message, false); };
    watchHold(node, { onHold: ask });
    node.addEventListener('keydown', (event) => { if (event.key === 'Enter') ask(); });
  }

  function more(message) {
    const control = button(doc, {
      id: 'msg-more',
      plain: true,
      className: 'rp-quietbtn',
      ariaHaspopup: 'dialog',
      children: [icon(doc, 'more'), jt('remote.pwa.message.more', 'More')],
    });
    control.addEventListener('click', () => open(message, true));
    return control;
  }

  // Under an earlier reply, which has no other way to its menu: a long press there selects its words.
  function options(message) {
    const control = button(doc, {
      id: 'msg-options',
      plain: true,
      className: 'rp-quietbtn',
      ariaHaspopup: 'dialog',
      ariaLabel: jt('remote.pwa.message.options', 'Message options'),
      children: [icon(doc, 'more')],
    });
    control.addEventListener('click', () => open(message, false));
    return control;
  }

  return Object.freeze({ hold, more, options, sync, close });
}

module.exports = { createMessageActions };
