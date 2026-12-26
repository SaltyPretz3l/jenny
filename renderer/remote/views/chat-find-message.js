'use strict';

// Where a chat opens when it is not at its end (row 229): at the message a search found, or where it was left for the
// project's files. The message is looked for on the screen; earlier pages are read until it is there. Also home of the
// little memory both need, which lives only as long as the sign-in does.
const { showToast } = require('../remote-toast');

const PAGE_SIZE = 50;
// The PC's search index holds the newest 500 messages of a chat, and a page of long ones holds far fewer than fifty.
const MAX_PAGES = 40;
const LIT_MS = 2500;

const memories = new WeakMap();

// A value kept in memory for one signed-in page. A sign-out or a new pairing changes `session`, and it starts empty.
// `name` keeps the users of this apart.
function keptWhileSignedIn(state, name, create) {
  let memory = memories.get(state);
  if (!memory) {
    memory = { session: state.get().session, values: new Map() };
    memories.set(state, memory);
    state.subscribe((next) => {
      if (next.session === memory.session) return;
      memory.session = next.session;
      memory.values.clear();
    });
  }
  if (!memory.values.has(name)) memory.values.set(name, create());
  return memory.values.get(name);
}

const places = (state) => keptWhileSignedIn(state, 'chat-places', () => new Map());

function messageNode(list, id) {
  return [...list.querySelectorAll('[data-msg-id]')].find((node) => node.getAttribute('data-msg-id') === id) || null;
}

// The first message the reader can see, and how far below the top of the box it starts.
function readPlace(body, list) {
  const top = body.getBoundingClientRect().top;
  const row = [...list.querySelectorAll('[data-msg-id]')].find((node) => node.getBoundingClientRect().bottom > top);
  return row ? { messageId: row.getAttribute('data-msg-id'), offset: row.getBoundingClientRect().top - top } : null;
}

// createMessageFinder({ doc, state, sessionId, jt, at }), made when the chat mounts: `ready(screen)` once its first
// page is drawn, `keep(nodes)` before leaving for another screen of this chat, `stop()` when the person sends, and
// `dispose()` when the chat is left.
function createMessageFinder({
  doc, state, sessionId, jt, at = '',
}) {
  const left = places(state).get(sessionId) || null;
  places(state).delete(sessionId);
  let target = at ? { messageId: String(at), offset: null } : left;
  let alive = true;
  let litTimer = null;

  function keep({ body, list }) {
    const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 1;
    const place = atEnd ? null : readPlace(body, list);
    if (place) places(state).set(sessionId, place);
  }

  function light(node) {
    const win = doc.defaultView;
    const off = () => {
      node.classList.remove('rp-found');
      node.removeEventListener('animationend', off);
      if (litTimer !== null) win.clearTimeout(litTimer);
      litTimer = null;
    };
    node.classList.add('rp-found');
    node.addEventListener('animationend', off);
    litTimer = win.setTimeout(off, LIT_MS);
  }

  function place({ body }, node, offset) {
    const row = node.getBoundingClientRect();
    const want = offset === null ? Math.max(0, (body.clientHeight - row.height) / 2) : offset;
    body.scrollTop += row.top - body.getBoundingClientRect().top - want;
    // The scroll keeper reads a move up as the reader leaving the end: say so now, before anything new is drawn.
    body.dispatchEvent(new doc.defaultView.Event('scroll'));
  }

  // screen: { body, list, has(id), hasMore(), loadEarlier(size) -> Promise<boolean> }
  async function ready(screen) {
    const wanted = target;
    if (!wanted) return;
    for (let pages = 0; alive && target === wanted && !screen.has(wanted.messageId); pages += 1) {
      const more = screen.hasMore();
      if (pages >= MAX_PAGES || !more) {
        target = null;
        // A place left a moment ago that is gone needs no word: the chat stays at its end.
        if (wanted.offset === null) {
          showToast(doc, more ? jt('remote.pwa.search.messageFar', 'That message is further back in this chat.')
            : jt('remote.pwa.search.messageGone', 'That message is no longer in this chat.'));
        }
        return;
      }
      // A page that could not be read has said why itself.
      if (!await screen.loadEarlier(PAGE_SIZE)) return;
    }
    if (!alive || target !== wanted) return;
    target = null;
    const node = messageNode(screen.list, wanted.messageId);
    if (!node) return;
    place(screen, node, wanted.offset);
    if (wanted.offset === null) light(node);
  }

  return Object.freeze({
    keep,
    ready,
    stop: () => { target = null; },
    dispose: () => {
      alive = false;
      target = null;
      if (litTimer !== null) doc.defaultView.clearTimeout(litTimer);
      litTimer = null;
    },
  });
}

module.exports = { createMessageFinder, keptWhileSignedIn };
