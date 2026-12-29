'use strict';

// What a Team room and a side thread share: the message, the keyed list of messages, the shape shown while the first
// read is on its way, and keeping the reader's place while things arrive. A message that did not change keeps its node,
// so a selection or a focused control in it survives a new one.
const { el, clear, button } = require('../remote-dom');
const { renderMarkdown } = require('../remote-markdown');
const { reconcileList } = require('../remote-list');
const { skeleton } = require('../remote-skeleton');
const { createJumpPill, nearBottom } = require('./jump-pill');

function initialOf(name) {
  const clean = String(name || '').trim();
  return clean ? clean[0].toUpperCase() : '?';
}

const isShown = (row) => row.role === 'system_note' || Boolean(row.text) || row.deleted === true;

// Whose PC ran a Project Chat reply.
function ranOnText({ name, mine }, jt) {
  if (mine) return jt('remote.pwa.team.ranOnYou', 'Ran on your PC');
  return name ? jt('remote.pwa.team.ranOnName', 'Ran on {name}’s PC', { name }) : jt('remote.pwa.team.ranOnUnknown', 'Ran on a teammate’s PC');
}

// A message: circular avatar + writer's name, then the text. Jenny's reply is Markdown with who asked and whose PC served it.
function messageNode(doc, row, jt) {
  if (!isShown(row)) return null;
  const jenny = Boolean(row.jenny) || row.role === 'assistant';
  if (row.role === 'system_note') return el(doc, 'p', { className: 'rp-note', data: { role: 'msg', from: 'note' }, text: row.text });
  const parts = [];
  const who = jenny ? jt('remote.pwa.team.jenny', 'Jenny') : (row.author_name || '');
  const edited = row.edited === true && row.deleted !== true
    ? el(doc, 'p', { className: 'rp-note', data: { role: 'edited' }, text: jt('remote.pwa.ticket.edited', 'edited') })
    : null;
  if (who) {
    parts.push(el(doc, 'div', { className: 'rp-tmsg__head' }, [
      el(doc, 'span', { className: jenny ? 'rp-avatar rp-avatar--jenny' : 'rp-avatar', aria: { hidden: 'true' }, text: initialOf(who) }),
      el(doc, 'p', { className: 'rp-tmsg__who', text: who }),
      edited,
    ].filter(Boolean)));
  } else if (edited) {
    parts.push(edited);
  }
  if (row.jenny && (row.jenny.asked_by || row.jenny.served_by)) {
    const how = row.jenny.asked_by && row.jenny.served_by
      ? jt('remote.pwa.team.askedServed', 'asked by {asker} · served by {server}’s PC', { asker: row.jenny.asked_by, server: row.jenny.served_by })
      : (row.jenny.asked_by ? jt('remote.pwa.team.askedBy', 'asked by {asker}', { asker: row.jenny.asked_by })
        : jt('remote.pwa.team.servedBy', 'served by {server}’s PC', { server: row.jenny.served_by }));
    parts.push(el(doc, 'p', { className: 'rp-note rp-tmsg__how', text: how }));
  }
  if (row.deleted === true) {
    parts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.team.deleted', 'This message was deleted.') }));
  } else if (jenny) {
    const body = el(doc, 'div', { className: 'rp-md' });
    body.appendChild(renderMarkdown(doc, row.text, { jt }));
    parts.push(body);
  } else {
    parts.push(el(doc, 'p', { className: 'rp-tmsg__text', text: row.text }));
  }
  if (row.ran_on) parts.push(el(doc, 'p', { className: 'rp-note rp-tmsg__how', data: { role: 'ran-on' }, text: ranOnText(row.ran_on, jt) }));
  return el(doc, 'div', { className: 'rp-tmsg', data: { role: 'msg', from: jenny ? 'jenny' : 'member' } }, parts);
}

function repliesText(count, jt) {
  return count === 1
    ? jt('remote.pwa.team.oneReply', '1 reply in a side thread ›')
    : jt('remote.pwa.team.replies', '{count} replies in a side thread ›', { count });
}

// Everything messageNode, the file rows and the thread link show.
function signatureOf(row, count, files) {
  const jenny = row.jenny || {};
  return JSON.stringify([row.role, Boolean(row.jenny), row.author_name, row.text, row.deleted === true, count, jenny.asked_by, jenny.served_by, files, row.edited, row.ran_on]);
}

// createMessageList(doc, jt, options) returns { node, render(rows, { motion }) }. `countOf(row)` is the number of
// replies in the row's side thread; `onOpenThread(row)` opens it. `filesOf(row)` are the files to show under it, each
// drawn by `fileRow(row, file)`. `decorate(node, row)` runs on every message after every drawing, for what changes in place.
function createMessageList(doc, jt, {
  countOf = () => 0, onOpenThread = () => {}, filesOf = () => [], fileRow = null, decorate = null,
} = {}) {
  const node = el(doc, 'div', { data: { role: 'messages' } });
  const built = new Map(); // key -> the message's node
  let keys = new Set();

  function build({ row, count, files, key }) {
    const message = messageNode(doc, row, jt);
    built.set(key, message);
    if (files.length) message.appendChild(el(doc, 'div', { className: 'rp-tfiles' }, files.map((file) => fileRow(row, file))));
    if (count > 0) {
      const link = button(doc, { id: 'open-thread', plain: true, className: 'rp-threadlink', label: repliesText(count, jt) });
      link.addEventListener('click', () => onOpenThread(row));
      message.appendChild(link);
    }
    return message;
  }

  function render(rows, { motion = true } = {}) {
    const seen = new Map();
    const items = rows.filter(isShown).map((row) => {
      const count = countOf(row);
      const files = filesOf(row);
      const signature = signatureOf(row, count, files);
      const id = row.message_id || signature;
      const nth = seen.get(id) || 0;
      seen.set(id, nth + 1);
      return { row, count, files, signature, key: nth ? `${id}#${nth}` : id };
    });
    // A window with nothing left of the last one (a long time away) is a new page, not many arrivals.
    const joins = !keys.size || items.some((item) => keys.has(item.key));
    keys = new Set(items.map((item) => item.key));
    reconcileList(node, items, {
      key: (item) => item.key, signature: (item) => item.signature, build, motion: motion && joins,
    });
    for (const id of built.keys()) if (!keys.has(id)) built.delete(id);
    if (decorate) for (const item of items) decorate(built.get(item.key), item.row);
  }

  return Object.freeze({ node, render });
}

// The first read: the shape of a conversation, then the words and a way to try again when it fails.
function createLoadState(doc, jt, { failedText, onRetry }) {
  const node = el(doc, 'div', { data: { role: 'load-state' } });
  let shown = 'none';
  function show(next) {
    if (next === shown) return;
    shown = next;
    clear(node);
    if (next === 'loading') {
      node.appendChild(skeleton(doc, 'chat', jt('remote.pwa.team.loading', 'Loading…')));
    } else if (next === 'failed') {
      const retry = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.retry', 'Try again') });
      retry.addEventListener('click', onRetry);
      node.appendChild(el(doc, 'p', { className: 'rp-note', data: { role: 'status' }, attrs: { role: 'status' }, text: failedText }));
      node.appendChild(retry);
    }
  }
  return Object.freeze({ node, show });
}

// The first few messages still on screen, with where they are now.
function onScreen(body, list) {
  const top = body.getBoundingClientRect().top;
  const found = [];
  for (const node of list.children) {
    const box = node.getBoundingClientRect();
    if (box.bottom > top) found.push([node, box.top]);
    if (found.length === 3) break;
  }
  return found;
}

// Keeps the newest line in view while the reader is at the bottom, through every animation, and keeps the reader's place
// while they are further up. `watched` are the parts of the body whose height can change. Returns { pill, change,
// restore, sync, dispose }; `pill` goes in the positioned box around `body`.
function createFollow(doc, jt, body, { list, watched }) {
  let pinned = true;
  let lastTop = 0;
  const pill = createJumpPill(doc, jt, body, () => { pinned = true; });

  function toEnd() {
    pill.toEnd();
    lastTop = body.scrollTop;
  }

  body.addEventListener('scroll', () => {
    // Only a scroll upwards lets go of the bottom: content growing under a pinned reader moves nothing upwards.
    if (nearBottom(body)) pinned = true;
    else if (body.scrollTop < lastTop) pinned = false;
    lastTop = body.scrollTop;
    pill.sync();
  });

  const Observer = doc.defaultView && doc.defaultView.ResizeObserver;
  const observer = typeof Observer === 'function' ? new Observer(() => { if (pinned) toEnd(); else pill.sync(); }) : null;
  if (observer) for (const node of [body, ...watched]) observer.observe(node);

  // `keepPlace` is for rows put in above the reader, who stays where they are even near the bottom.
  function change(apply, { keepPlace = false } = {}) {
    const stick = !keepPlace && nearBottom(body);
    const anchors = stick ? [] : onScreen(body, list);
    const height = body.scrollHeight;
    apply();
    pinned = stick;
    if (stick) { toEnd(); return; }
    const anchor = anchors.find(([node]) => node.isConnected);
    if (anchor) body.scrollTop += anchor[0].getBoundingClientRect().top - anchor[1];
    else if (keepPlace) body.scrollTop += body.scrollHeight - height;
    pinned = !keepPlace && nearBottom(body);
    lastTop = body.scrollTop;
    pill.sync();
  }

  function restore(top) {
    body.scrollTop = top;
    lastTop = body.scrollTop;
    pinned = nearBottom(body);
    pill.sync();
  }

  return Object.freeze({
    pill: pill.node, change, restore, sync: pill.sync, dispose: () => { if (observer) observer.disconnect(); },
  });
}

module.exports = {
  createMessageList, createLoadState, createFollow,
};
