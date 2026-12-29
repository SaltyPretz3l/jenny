'use strict';

// Bookmarks over the chat list: every marked message of the chats this phone may see, shown the way search results
// are and asked of the PC each time. Whether the list was open stays in memory, so Back from a message returns to it.
const { el, clear, button } = require('../remote-dom');
const { enter } = require('../remote-motion');
const { skeleton } = require('../remote-skeleton');
const { refusalText } = require('./inbox-view');
const { retryButton } = require('./files-parts');
const { keptWhileSignedIn } = require('./chat-find-message');
const { whenText } = require('./chats-groups');

function createChatsBookmarks({ state, transport, nav, jt, now = Date.now }) {
  let doc = null;
  let box = null;
  let covered = null;
  let opener = null;
  let bar = null;
  let closeButton = null;
  let results = null;
  let count = null;
  // The newest request: an answer to an older one is dropped.
  let asked = 0;

  const memory = () => keptWhileSignedIn(state, 'chat-bookmarks', () => ({ open: false, data: null, failed: '' }));

  function note(text, role, notice = false) {
    return el(doc, 'p', { className: notice ? 'rp-note rp-notice' : 'rp-note rp-empty', text, data: { role } });
  }

  function row(entry) {
    const fact = [
      entry.title || jt('remote.pwa.chats.untitled', 'Untitled chat'),
      entry.name ? whenText(entry.at, now(), jt) : '',
    ].filter(Boolean).join(' \u00b7 ');
    const name = entry.name || jt('remote.pwa.bookmarks.messageFrom', 'Message from {time}', { time: whenText(entry.at, now(), jt) });
    const node = button(doc, {
      plain: true,
      className: 'rp-row',
      dataset: { 'bookmark-id': entry.message_id },
      children: [el(doc, 'span', { className: 'rp-row__text' }, [
        el(doc, 'span', { className: 'rp-row__title rp-marks__name', text: name }),
        el(doc, 'span', { className: 'rp-row__fact', text: fact }),
      ])],
    });
    node.addEventListener('click', () => nav.go('chat', { session_id: entry.session_id, at: entry.message_id }));
    return el(doc, 'li', {}, [node]);
  }

  function listParts({ enabled, bookmarks, more }) {
    if (!enabled) return [note(jt('remote.pwa.bookmarks.off', 'Bookmarks are turned off on your PC.'), 'bookmarks-off')];
    if (!bookmarks.length) {
      const how = state.get().full?.state === 'on'
        ? jt('remote.pwa.bookmarks.emptyHow', 'Bookmark a message on your PC, or from its menu here, to keep it.')
        : jt('remote.pwa.bookmarks.emptyHowPc', 'Bookmark a message on your PC to keep it.');
      return [note(jt('remote.pwa.bookmarks.empty', 'No bookmarks yet.'), 'bookmarks-empty'), note(how, 'bookmarks-how')];
    }
    const parts = [el(doc, 'ul', { className: 'rp-list' }, bookmarks.map(row))];
    if (more) parts.push(note(jt('remote.pwa.bookmarks.newest', 'Only the newest {count} are shown.', { count: bookmarks.length }), 'bookmarks-more'));
    return parts;
  }

  function draw() {
    if (!results) return;
    const { data, failed } = memory();
    clear(results);
    let total = null;
    if (failed) {
      const line = note(failed, 'bookmarks-problem', true);
      line.setAttribute('role', 'status');
      results.append(line, retryButton(doc, 'retry-bookmarks', jt, () => { memory().failed = ''; draw(); void run(); }));
    } else if (data) {
      results.append(...listParts(data));
      if (data.enabled) total = data.bookmarks.length;
    } else {
      results.appendChild(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading\u2026')));
    }
    count.textContent = total === null ? '' : jt('remote.pwa.search.count', '{count} found', { count: total });
  }

  async function run() {
    asked += 1;
    const mine = asked;
    let answer = null;
    let problem = '';
    try {
      answer = await transport.command('chats.bookmarks', {});
    } catch (error) {
      problem = refusalText(error && error.reason, jt);
    }
    if (mine !== asked || !results) return;
    const kept = memory();
    kept.failed = problem;
    kept.data = problem ? null : {
      enabled: answer?.enabled !== false,
      bookmarks: Array.isArray(answer?.bookmarks) ? answer.bookmarks : [],
      more: answer?.more === true,
    };
    draw();
  }

  function open() {
    if (results) return;
    memory().open = true;
    memory().failed = '';
    bar.hidden = false;
    covered.setAttribute('inert', '');
    results = el(doc, 'div', { className: 'rp-results', data: { role: 'bookmarks-results' } });
    results.addEventListener('keydown', escape);
    box.appendChild(results);
    draw();
    enter(results, 'fade', { duration: 'fast', ease: 'standard' });
    void run();
  }

  function close() {
    asked += 1;
    Object.assign(memory(), { open: false, data: null, failed: '' });
    bar.hidden = true;
    covered.removeAttribute('inert');
    results?.remove();
    results = null;
    count.textContent = '';
    opener.focus({ preventScroll: true });
  }

  function escape(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  }

  function show() {
    open();
    closeButton.focus({ preventScroll: true });
  }

  // The heading goes above `list`'s box, hidden until asked for; `from` shows the list and gets the focus back.
  function mount(list, from) {
    covered = list;
    opener = from;
    box = list.parentNode;
    doc = box.ownerDocument;
    closeButton = button(doc, { id: 'bookmarks-close', variant: 'ghost', size: 'sm', className: 'rp-search__cancel', label: jt('remote.pwa.bookmarks.close', 'Close') });
    closeButton.addEventListener('click', close);
    count = el(doc, 'p', { className: 'rp-sr', data: { role: 'bookmarks-count' }, attrs: { role: 'status' } });
    bar = el(doc, 'div', { className: 'rp-search rp-marks' }, [
      el(doc, 'h2', { className: 'rp-marks__heading', text: jt('remote.pwa.bookmarks.title', 'Bookmarks') }),
      closeButton,
      count,
    ]);
    bar.hidden = true;
    bar.addEventListener('keydown', escape);
    box.parentNode.insertBefore(bar, box);
    if (memory().open) open();
  }

  function unmount() {
    asked += 1;
    box = null;
    results = null;
    covered = null;
    opener = null;
  }

  return Object.freeze({ mount, show, unmount });
}

module.exports = { createChatsBookmarks };
