'use strict';

// The sheet of one chat (row 277, G6): rename, pin, move, save a copy, archive and delete. The PC decides each; the
// page shows what it answered. Delete and Archive offer Undo in a line that outlives the sheet.
const { el, button, field } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine,
} = require('../remote-places');
const { saveFile } = require('../remote-save');
const { showToast } = require('../remote-toast');
const { refusalText } = require('./inbox-view');
const { keptWhileSignedIn } = require('./chat-find-message');
const { fullOn, filesOn, offText } = require('./files-parts');
const { addNote, grey } = require('./run-parts');
const { projectChoices, chatTitle, GENERAL_PROJECT_ID } = require('./chats-groups');

const ARCHIVE_UNDO_MS = 6000;
const TITLE_MAX = 120;

// Chats this page archived or deleted. A project's older chats are remembered apart from the shared list, so the list
// asks here before it shows one of them.
const removedChats = (state) => keptWhileSignedIn(state, 'chats-removed', () => new Set());

function problemWords(error, jt) {
  const { reason, detail } = error || {};
  if (detail === 'primary_chat') return jt('remote.pwa.manage.primaryChat', "That cannot be done to Jenny's own chat.");
  if (detail === 'cannot_move') return jt('remote.pwa.manage.cannotMove', 'This chat cannot be moved.');
  if (detail === 'waiting') return jt('remote.pwa.manage.waiting', 'Something is still waiting in this chat. Answer it or take it back first.');
  if (reason === 'session_busy') return jt('remote.pwa.manage.busy', 'Jenny is working in this chat. Try again when the reply ends.');
  if (reason === 'payload_too_large') return jt('remote.pwa.manage.tooLarge', 'This chat is too large to save on this phone.');
  if (reason === 'desktop_only') return jt('remote.pwa.pc.needsFull', 'Needs Full control, which you turn on at your PC.');
  return refusalText(reason, jt);
}

const pad = (doc, children) => el(doc, 'div', { className: 'rp-sheet__body rp-checkpad' }, children);

function createChatActions({
  state, transport, nav, jt, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
}) {
  let sheet = null;
  // What is on its way, so a second tap sends nothing.
  const sending = new Set();

  function close() {
    if (sheet) sheet.close();
    sheet = null;
  }

  // An answer closes the sheet it was asked from, never one opened since.
  const shut = (line) => { if (line.isConnected) close(); };

  function show(doc, host, title, children) {
    close();
    sheet = openSheet(doc, host, { title, children });
    return sheet;
  }

  const toast = (doc, text, options = {}) => showToast(doc, text, { setTimer, clearTimer, ...options });

  // A refusal is said where the person asked; once that sheet is gone, in a line.
  const sayIn = (line) => (text) => {
    if (line.isConnected && !line.closest('[data-leaving]')) line.textContent = text;
    else toast(line.ownerDocument, text);
  };

  // Says what happened, with a way back while `ms` lasts.
  const undoToast = (doc, text, ms, onPick) => toast(doc, text, { ms, action: { label: jt('remote.pwa.manage.undo', 'Undo'), onPick } });

  async function run(operation, params, { done, fail, refused = () => {} }) {
    const key = `${operation}:${params.session_id}`;
    if (sending.has(key)) return;
    sending.add(key);
    let answer;
    try {
      answer = await transport.command(operation, params);
    } catch (error) {
      refused();
      // A closed passkey check means nothing happened, and there is nothing to say.
      if (error?.reason !== 'check_needed') fail(problemWords(error, jt), error);
      return;
    } finally {
      sending.delete(key);
    }
    done(answer);
  }

  // Puts the PC's row where the old one was. One that is not in the shared list joins at its front, never past the row
  // the paging starts from.
  function putRow(row) {
    const { sessions } = state.get();
    const known = sessions.some((other) => other.session_id === row.session_id);
    state.set({ sessions: known ? sessions.map((other) => (other.session_id === row.session_id ? row : other)) : [row, ...sessions] });
  }

  // For a command that answers with the chat's new row.
  const rowAnswer = (line) => ({ done: (data) => { shut(line); putRow(data.session); }, fail: sayIn(line) });

  // Notes where a chat stands before the PC is asked, because its `session_gone` may take the row before the answer
  // does: that one is no news here. The result takes the chat off the list and answers with the way to put it back;
  // its `stays` is for a refusal.
  function leaving(id) {
    const start = state.get();
    const at = start.sessions.findIndex((other) => other.session_id === id);
    const was = start.sessions[at];
    const pagedFrom = start.sessionsNextCursor === id;
    removedChats(state).add(id);
    const takeOut = () => {
      const { sessions, sessionsNextCursor } = state.get();
      const left = sessions.filter((other) => other.session_id !== id);
      state.set({
        sessions: left,
        // The next page is asked for from a chat that is still there.
        sessionsNextCursor: sessionsNextCursor === id && left.length ? left.at(-1).session_id : sessionsNextCursor,
      });
      return () => {
        removedChats(state).delete(id);
        if (!was) return;
        const now = state.get().sessions.filter((other) => other.session_id !== id);
        now.splice(at, 0, was);
        state.set({ sessions: now, ...(pagedFrom ? { sessionsNextCursor: id } : {}) });
      };
    };
    takeOut.stays = () => { removedChats(state).delete(id); };
    return takeOut;
  }

  // Delete, for the chat's sheet and for Archived chats. `gone` and `back` follow the chat out and, on Undo, in again.
  function confirmDelete(doc, host, row, { gone = () => {}, back = () => {} } = {}) {
    const id = row.session_id;
    const title = chatTitle(row, jt);
    const line = statusLine(doc);
    const remove = button(doc, { id: 'delete-chat', variant: 'danger', label: jt('remote.pwa.manage.delete', 'Delete') });
    const keep = button(doc, { id: 'keep-chat', variant: 'ghost', label: jt('remote.pwa.manage.keep', 'Keep it') });
    keep.addEventListener('click', close);
    remove.addEventListener('click', () => {
      const takeOut = leaving(id);
      void run('chats.delete', { session_id: id }, {
        done: (data) => {
          shut(line);
          gone();
          const restore = takeOut();
          undoToast(doc, jt('remote.pwa.manage.deleted', 'Deleted {title}.', { title }), data.undo_ms, () => {
            void run('chats.delete_undo', { session_id: id }, {
              done: () => { restore(); back(); void nav.refresh(['sessions']); },
              fail: (text, error) => toast(doc, error?.reason === 'not_found'
                ? jt('remote.pwa.manage.tooLate', 'Too late to undo. {title} is already deleted.', { title }) : text),
            });
          });
        },
        fail: sayIn(line),
        refused: takeOut.stays,
      });
    });
    show(doc, host, jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title }), [pad(doc, [
      el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.manage.deleteNote', 'Its files and memories in Jenny go too. This cannot be undone after a few seconds.') }),
      line, remove, keep,
    ])]);
  }

  function rename(doc, host, row) {
    const id = row.session_id;
    const present = row.title || '';
    const input = field(doc, { id: 'chat-title', ariaLabel: jt('remote.pwa.manage.name', 'Name'), value: present, maxLength: TITLE_MAX });
    const line = statusLine(doc);
    const save = button(doc, { id: 'save-title', variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), disabled: true });
    const wanted = () => input.control.value.trim();
    const usable = () => wanted() !== '' && wanted() !== present;
    const send = () => {
      if (!usable()) return;
      line.textContent = '';
      void run('chats.rename', { session_id: id, title: wanted() }, rowAnswer(line));
    };
    input.control.addEventListener('input', () => { save.disabled = !usable(); });
    input.control.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      send();
    });
    save.addEventListener('click', send);
    show(doc, host, jt('remote.pwa.manage.rename', 'Rename'), [pad(doc, [input.root, line, save])]);
    input.control.focus();
  }

  function move(doc, host, row) {
    const present = row.project_id || GENERAL_PROJECT_ID;
    const line = statusLine(doc);
    const rows = projectChoices(state.get().bootstrap?.projects, jt).map(({ id, name }) => optionRow(doc, {
      label: name,
      pressed: id === present,
      data: { 'project-id': id },
      onPick: () => {
        if (id === present) { close(); return; }
        void run('chats.move', { session_id: row.session_id, project_id: id }, rowAnswer(line));
      },
    }));
    show(doc, host, jt('remote.pwa.manage.move', 'Move to a project'), [card(doc, rows), line]);
  }

  function offerFile(doc, panel, data, line) {
    const save = button(doc, { id: 'save-file', variant: 'primary', label: jt('remote.pwa.manage.saveFile', 'Save the file') });
    save.addEventListener('click', () => {
      saveFile(doc, { name: data.file_name, parts: [data.text], type: 'text/plain' }, { setTimer }).then(() => shut(line), (error) => {
        // Closing the share sheet is a choice, not a failure.
        if (error?.name !== 'AbortError') sayIn(line)(refusalText('', jt));
      });
    });
    panel.append(pad(doc, [save, el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.manage.fileNote', 'The file holds the whole chat, pictures included.') })]));
    save.focus();
  }

  function open(doc, host, session, extras) {
    const id = session.session_id;
    const row = state.get().sessions.find((other) => other.session_id === id) || session;
    const title = chatTitle(row, jt);
    const own = Boolean(row.is_primary_jenny);
    const line = statusLine(doc);
    const rows = [];
    // `opens` marks a row that leads to another sheet or screen; the rest act at once.
    const add = (name, iconName, label, onPick, { value = '', opens = false } = {}) => {
      const node = cardRow(doc, { iconName, label, value, data: { manage: name } });
      if (!opens) node.lastElementChild.remove();
      node.addEventListener('click', onPick);
      rows.push(node);
      return node;
    };
    if (extras?.how) add('how', 'gear', jt('remote.pwa.how.title', 'How Jenny works here'), () => { close(); extras.how(); }, { opens: true });
    if (extras?.work) add('work', 'terminal', jt('remote.pwa.work.title', 'Helpers and jobs'), () => { close(); extras.work(); }, { opens: true });
    add('rename', 'pen', jt('remote.pwa.manage.rename', 'Rename'), () => rename(doc, host, row), { opens: true });
    add('pin', 'pin', row.pinned ? jt('remote.pwa.manage.unpin', 'Unpin') : jt('remote.pwa.manage.pin', 'Pin to top'), () => {
      void run('chats.pin', { session_id: id, on: !row.pinned }, rowAnswer(line));
    });
    const project = projectChoices(state.get().bootstrap?.projects, jt).find((choice) => choice.id === (row.project_id || GENERAL_PROJECT_ID));
    if (!own) {
      add('move', 'folder', jt('remote.pwa.manage.move', 'Move to a project'), () => move(doc, host, row), {
        value: project ? project.name : jt('remote.pwa.chats.untitledProject', 'Untitled project'), opens: true,
      });
    }
    const copy = add('export', 'file', jt('remote.pwa.manage.copy', 'Save a copy'), () => {
      const asked = sheet;
      void run('chats.export', { session_id: id }, {
        done: (data) => {
          if (sheet !== asked || !copy.isConnected || copy.disabled) return;
          copy.disabled = true;
          offerFile(doc, asked.panel, data, line);
        },
        fail: sayIn(line),
      });
    });
    if (fullOn(state)) {
      // Back goes into the chat only when this was opened from inside it, which `extras` says (JB-548).
      const back = extras ? { backTo: { route: 'chat', params: { session_id: id } } } : {};
      add('made', 'image', jt('remote.pwa.made.title', 'Made in this chat'), () => {
        close();
        nav.go('made', { session_id: id, ...back });
      }, { opens: true });
      const edits = add('edits', 'undo', jt('remote.pwa.edits.title', "Undo Jenny's edits"), () => {
        close();
        nav.go('edits', { session_id: id, name: project ? project.name : '', ...back });
      }, { opens: true });
      if (!filesOn(state)) {
        addNote(doc, edits, offText(jt));
        grey(edits, true);
      }
    }
    if (!own) {
      add('archive', 'archive', jt('remote.pwa.manage.archive', 'Archive'), () => {
        // The chat screen passes `extras`: its chat is the one that is open, and it is left before the chat goes.
        const place = nav.place();
        const takeOut = leaving(id);
        void run('chats.archive', { session_id: id, on: true }, {
          done: () => {
            shut(line);
            if (extras && nav.place() === place) nav.back();
            const restore = takeOut();
            undoToast(doc, jt('remote.pwa.manage.archived', 'Archived {title}.', { title }), ARCHIVE_UNDO_MS, () => {
              void run('chats.archive', { session_id: id, on: false }, {
                done: () => { restore(); void nav.refresh(['sessions']); }, fail: (text) => toast(doc, text),
              });
            });
          },
          fail: sayIn(line),
          refused: takeOut.stays,
        });
      });
      add('delete', 'trash', jt('remote.pwa.manage.delete', 'Delete'), () => {
        const place = nav.place();
        confirmDelete(doc, host, row, { gone: () => { if (extras && nav.place() === place) nav.back(); } });
      }, { opens: true });
    }
    show(doc, host, title, [card(doc, rows), line]);
  }

  // `run` and `sayIn` are for the sheets that send a command of their own about a chat.
  return Object.freeze({
    open, close, confirmDelete, run, sayIn,
  });
}

module.exports = { createChatActions, problemWords, removedChats };
