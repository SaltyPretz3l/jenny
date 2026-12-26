'use strict';

// Archived chats (row 277, G6): a sheet of them, newest first and a page at a time. A row can be brought back or deleted.
const { el, clear, button, rowButton } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, optionRow, statusLine } = require('../remote-places');
const { reconcileList } = require('../remote-list');
const { skeleton } = require('../remote-skeleton');
const { retryButton } = require('./files-parts');
const { problemWords, removedChats } = require('./chat-actions');
const { chatTitle, whenText } = require('./chats-groups');

const PAGE = 30;

// Returns a function that closes it. `actions` is the list's createChatActions, which owns the Delete confirm.
function openArchived(doc, host, {
  state, transport, nav, jt, actions, now = Date.now,
}) {
  let rows = [];
  let cursor = null;
  let loading = false;
  let failed = null;
  let choice = null;
  const list = el(doc, 'ul', { className: 'rp-list' });
  const status = el(doc, 'div');
  const more = button(doc, { id: 'more-archived', variant: 'ghost', size: 'sm', className: 'rp-morebtn' });

  more.addEventListener('click', () => { void load(); });

  function rowNode(row) {
    const at = now();
    const node = rowButton(doc, {
      title: chatTitle(row, jt),
      trailing: el(doc, 'span', { className: 'rp-row__when', text: whenText(row.updated_at, at, jt) }),
      data: { 'session-id': row.session_id },
    });
    node.addEventListener('click', () => openChoice(row));
    return el(doc, 'li', {}, [node]);
  }

  function draw() {
    reconcileList(list, rows, { key: (row) => row.session_id, signature: (row) => chatTitle(row, jt), build: rowNode });
    clear(status);
    if (loading && !rows.length) status.append(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
    else if (failed) {
      // A closed passkey check is not an error: only the way to ask again is left.
      if (failed.reason !== 'check_needed') {
        status.append(el(doc, 'p', { className: 'rp-note rp-notice', text: problemWords(failed, jt), attrs: { role: 'status' } }));
      }
      status.append(retryButton(doc, 'retry-archived', jt, () => { void load(); }));
    } else if (!rows.length && !cursor) {
      status.append(el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.manage.noArchived', 'No archived chats.') }));
    }
    if (cursor && !failed) {
      more.textContent = loading ? jt('remote.pwa.chats.loadingMore', 'Loading…') : jt('remote.pwa.chats.loadMore', 'Load earlier chats');
      more.disabled = loading;
      if (!more.isConnected) status.after(more);
    } else more.remove();
  }

  async function load() {
    if (loading) return;
    loading = true;
    failed = null;
    draw();
    const from = cursor;
    let again = false;
    try {
      const data = await transport.command('chats.archived', { limit: PAGE, ...(from ? { cursor: from } : {}) });
      const known = new Set(rows.map((row) => row.session_id));
      rows = rows.concat((data.sessions || []).filter((row) => row && !known.has(row.session_id)));
      cursor = data.next_cursor || null;
    } catch (error) {
      // The chat the next page starts from is gone: start over from the newest.
      again = Boolean(from) && error?.reason === 'invalid_request';
      if (again) { rows = []; cursor = null; } else failed = error || {};
    }
    loading = false;
    if (again) void load();
    else draw();
  }

  // Takes a row away, and answers with the way to put it back where it was.
  function drop(row) {
    const at = rows.indexOf(row);
    rows = rows.filter((other) => other !== row);
    draw();
    return () => { rows = [...rows.slice(0, at), row, ...rows.slice(at)]; draw(); };
  }

  function openChoice(row) {
    const id = row.session_id;
    const line = statusLine(doc);
    let asked = null;
    const bringBack = () => actions.run('chats.archive', { session_id: id, on: false }, {
      done: () => {
        asked.close();
        removedChats(state).delete(id);
        drop(row);
        void nav.refresh(['sessions']);
      },
      fail: actions.sayIn(line),
    });
    let restore = null;
    choice = openSheet(doc, host, {
      title: chatTitle(row, jt),
      children: [card(doc, [
        optionRow(doc, { label: jt('remote.pwa.manage.restore', 'Bring back'), data: { manage: 'restore' }, onPick: () => { void bringBack(); } }),
        optionRow(doc, {
          label: jt('remote.pwa.manage.delete', 'Delete'),
          data: { manage: 'delete' },
          onPick: () => {
            choice.close();
            actions.confirmDelete(doc, host, row, { gone: () => { restore = drop(row); }, back: () => restore?.() });
          },
        }),
      ]), line],
    });
    asked = choice;
  }

  const sheet = openSheet(doc, host, {
    title: jt('remote.pwa.manage.archivedTitle', 'Archived chats'), children: [list, status],
  });
  void load();
  return () => { choice?.close(); sheet.close(); };
}

module.exports = { openArchived };
