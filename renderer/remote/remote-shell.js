'use strict';

// The frame around every screen: two columns with their headers. The chat list is home and carries the PC-name pill that
// opens the other places (remote-places.js); those have a Back button instead. It draws what it is told and changes
// only what differs, so a header button is never replaced under a finger.
const { el, clear, button } = require('./remote-dom');
const { icon } = require('./remote-icons');
const { enter } = require('./remote-motion');
const { jennyPicture } = require('./remote-sprite');

const COUNT_CAP = 99;

function createShell({
  doc, root, jt, encrypted, onPlaces, onBack,
}) {
  function column(kind) {
    const title = el(doc, 'span', { data: { role: 'title' } });
    const sub = el(doc, 'span', { className: 'rp-sub', data: { role: 'sub' } });
    const trailing = el(doc, 'div', { className: 'rp-head__trailing', data: { role: 'trailing' } });
    const back = button(doc, {
      id: 'back', plain: true, className: 'rp-roundbtn rp-back', ariaLabel: jt('remote.pwa.shell.back', 'Back'), children: [icon(doc, 'back')],
    });
    back.addEventListener('click', () => onBack(kind));
    const parts = [back, el(doc, 'div', { className: 'rp-head__main' }, [el(doc, 'h1', {}, [title]), sub]), trailing];
    if (!encrypted) {
      parts.push(el(doc, 'span', { className: 'rp-open', data: { role: 'open-badge' }, text: jt('remote.pwa.shell.notEncrypted', 'Not encrypted') }));
    }
    const stage = el(doc, 'div', { className: 'rp-stage' });
    const head = el(doc, 'header', { className: 'rp-head' }, parts);
    const node = el(doc, 'section', { className: `rp-col rp-col--${kind}` }, [head, stage]);
    return {
      node, head, back, title, sub, trailing, stage, drawn: '', onTitle: null,
    };
  }

  const list = column('list');
  const detail = column('detail');
  // The way to the other places and the PC's name, on the chat list only (owner's pick D3 A, row 277).
  const live = el(doc, 'span', { className: 'rp-live' });
  const pcName = el(doc, 'span', { className: 'rp-pcpill__name' });
  const pill = button(doc, {
    id: 'places', plain: true, className: 'rp-pcpill', ariaHaspopup: 'dialog', children: [jennyPicture(doc, 'small'), pcName, live, icon(doc, 'chevDown')],
  });
  pill.addEventListener('click', () => onPlaces());
  list.head.prepend(pill);
  const node = el(doc, 'div', { className: 'rp-shell', attrs: { 'data-detail': 'closed' } }, [list.node, detail.node]);
  clear(root);
  root.className = 'rp-app';
  root.appendChild(node);
  // Said once by a screen reader, for things that are on screen only a moment (remote-dom.js `announce`).
  node.appendChild(el(doc, 'p', { className: 'rp-sr', data: { role: 'announcer' }, attrs: { role: 'status' } }));

  // header: { title, sub, onTitle, trailing, busy }. The newest handler is always the one that runs.
  function setHeader(target, header) {
    const drawn = JSON.stringify([header.title, header.sub, Boolean(header.onTitle), Boolean(header.busy)]);
    target.onTitle = header.onTitle || null;
    if (target.trailing.firstChild !== (header.trailing || null)) {
      clear(target.trailing);
      if (header.trailing) target.trailing.appendChild(header.trailing);
    }
    if (drawn === target.drawn) return;
    target.drawn = drawn;
    if (header.onTitle) {
      const control = button(doc, {
        id: 'team-picker', plain: true, ariaHaspopup: 'dialog', className: 'rp-titlebtn', children: [el(doc, 'span', { text: header.title }), el(doc, 'span', { className: 'rp-titlebtn__caret', text: '▾' })],
      });
      control.addEventListener('click', () => target.onTitle && target.onTitle());
      target.title.replaceChildren(control);
    } else target.title.textContent = header.title;
    target.sub.textContent = header.sub || '';
    if (header.busy) target.sub.setAttribute('data-busy', 'true'); else target.sub.removeAttribute('data-busy');
  }

  function nameOf(control, words) {
    if (control.getAttribute('aria-label') !== words) control.setAttribute('aria-label', words);
  }

  function setCount(host, waiting) {
    const count = host.querySelector('.rp-count');
    const text = String(Math.min(waiting, COUNT_CAP));
    if (waiting <= 0) { if (count) count.remove(); return; }
    if (!count) {
      const badge = el(doc, 'span', { className: 'rp-count', text });
      host.appendChild(badge);
      enter(badge, 'pop');
    } else if (count.textContent !== text) {
      count.textContent = text;
      enter(count, 'pop');
    }
  }

  // The chat list is home: the pill stands where the other places have a Back button and a title. `waiting` is what
  // waits for the person elsewhere: unread Team messages on the pill, Needs you on Back.
  function setPlace({ home, name, connected, unread = 0, waiting = 0 }) {
    // A control of the header that goes with its place hands the focus to the way back.
    const held = list.head.hasAttribute('data-home') !== home && list.head.contains(doc.activeElement);
    list.head.toggleAttribute('data-home', home);
    pill.hidden = !home;
    list.back.hidden = home;
    if (held) (home ? pill : list.back).focus({ preventScroll: true });
    if (pcName.textContent !== name) pcName.textContent = name;
    live.setAttribute('data-live', connected ? 'true' : 'false');
    setCount(pill, unread);
    setCount(list.back, waiting);
    // The number alone says nothing to a screen reader.
    nameOf(pill, unread > 0 ? jt('remote.pwa.shell.pillUnread', '{name}, {count} unread in Team', { name, count: unread }) : name);
    nameOf(list.back, waiting > 0 ? jt('remote.pwa.shell.backWaiting', 'Back, {count} waiting for you', { count: waiting }) : jt('remote.pwa.shell.back', 'Back'));
  }

  return Object.freeze({
    root: node, list, detail, setHeader, setPlace,
  });
}

module.exports = { createShell };
