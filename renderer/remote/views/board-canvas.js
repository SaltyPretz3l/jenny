'use strict';

// One board drawn (row 277, Wave 5): cards, groups and connections on a plane that one finger moves and two scale.
// It is built once; a gesture writes the transform of the one wrapper, so 500 cards are left alone under a finger.
const { el, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { baseName } = require('./files-parts');

const SVG = 'http://www.w3.org/2000/svg';
const MIN_SCALE = 0.05;
const MAX_SCALE = 2;
// Under this a card's own text cannot be read, so it shows its first words, larger.
const FAR_SCALE = 0.6;
const ZOOM_STEP = 1.25;
const DRAG_PX = 8;
const EDGE = 16;
const ARROW = 10;
const NAME_MAX = 120;

const KIND_WORDS = Object.freeze({
  note: (jt) => jt('remote.pwa.schedules.note', 'Note'),
  file: (jt) => jt('remote.pwa.chat.file', 'File'),
  image: (jt) => jt('remote.pwa.board.picture', 'Picture'),
  link: (jt) => jt('remote.pwa.board.link', 'Link'),
  chat: (jt) => jt('remote.pwa.shell.chat', 'Chat'),
  diagram: (jt) => jt('remote.pwa.board.diagram', 'Diagram'),
});

const kindText = (kind, jt) => (KIND_WORDS[kind] || KIND_WORDS.note)(jt);

const hiddenChatText = (jt) => jt('remote.pwa.board.hiddenChat', 'A chat you can open on your PC.');

const NAMES = Object.freeze({
  // Without the marks of a heading or a list, which only the desktop draws.
  note: (data) => String(data.text || '').split('\n')[0].replace(/^\s*(#{1,6}|[-*>])\s+/, ''),
  file: (data) => data.title || baseName(data.path),
  image: (data) => data.alt,
  link: (data) => data.title || data.url,
  chat: (data, jt) => (data.hidden ? hiddenChatText(jt) : data.title),
  diagram: (data) => data.title,
});

// What a card is called in one line: in the list, in a connection and to a screen reader.
function cardName(data, jt) {
  const name = String((NAMES[data.kind] || NAMES.note)(data, jt) || '').slice(0, NAME_MAX);
  return name || kindText(data.kind, jt);
}

// The line under the name on a card's face. A note is its own text and has none.
const DETAILS = Object.freeze({ file: (data) => data.path, link: (data) => data.url, chat: (data) => data.excerpt });

function faceOf(doc, data, jt) {
  if (data.kind === 'note') return [data.text || ''];
  const detail = DETAILS[data.kind]?.(data) || '';
  return [
    el(doc, 'span', { className: 'rp-bcard__name', text: cardName(data, jt) }),
    detail ? el(doc, 'span', { className: 'rp-bcard__detail', text: detail }) : null,
  ];
}

function placeBox(node, box) {
  node.style.transform = `translate(${box.x}px, ${box.y}px)`;
  node.style.setProperty('inline-size', `${box.w}px`);
  node.style.setProperty('block-size', `${box.h}px`);
  return node;
}

function cardNode(doc, data, jt, onCard) {
  const name = cardName(data, jt);
  const node = button(doc, {
    plain: true,
    className: 'rp-bcard',
    ariaLabel: name,
    dataset: { key: `card:${data.card_id}`, tone: data.tone || '' },
    children: [
      el(doc, 'span', { className: 'rp-bcard__full' }, faceOf(doc, data, jt)),
      el(doc, 'span', { className: 'rp-bcard__short', text: name.split(/\s+/).slice(0, 3).join(' '), aria: { hidden: 'true' } }),
    ],
  });
  node.addEventListener('click', () => onCard(data.card_id));
  return placeBox(node, data);
}

const groupNode = (doc, group) => placeBox(el(doc, 'div', { className: 'rp-bgroup', text: group.title, data: { tone: group.tone || '' } }), group);

// Where the straight line from a box's middle to another's leaves the box.
function edgePoint(box, toward) {
  const x = box.x + box.w / 2;
  const y = box.y + box.h / 2;
  const dx = toward.x + toward.w / 2 - x;
  const dy = toward.y + toward.h / 2 - y;
  const part = Math.min(1, dx ? box.w / 2 / Math.abs(dx) : 1, dy ? box.h / 2 / Math.abs(dy) : 1);
  return [x + dx * part, y + dy * part];
}

function arrowHead([fromX, fromY], [x, y]) {
  const angle = Math.atan2(y - fromY, x - fromX);
  const wing = (turn) => `${x - ARROW * Math.cos(angle + turn)} ${y - ARROW * Math.sin(angle + turn)}`;
  return `M${wing(-0.45)}L${x} ${y}L${wing(0.45)}`;
}

function svgNode(doc, tag, attrs) {
  const node = doc.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  return node;
}

// One drawing for every connection, under the cards. `ends` is the board model's word: none, end or both.
function connectorLayer(doc, board) {
  const boxes = new Map(board.cards.map((data) => [data.card_id, data]));
  const layer = svgNode(doc, 'svg', {
    class: 'rp-bconns', width: 1, height: 1, 'aria-hidden': 'true',
  });
  for (const link of board.connectors) {
    const from = boxes.get(link.from);
    const to = boxes.get(link.to);
    if (!from || !to) continue;
    const start = edgePoint(from, to);
    const end = edgePoint(to, from);
    const line = svgNode(doc, 'path', { class: 'rp-bconns__line', d: `M${start.join(' ')}L${end.join(' ')}` });
    if (link.dashed) line.setAttribute('data-dashed', '');
    layer.append(line);
    if (link.ends !== 'none') layer.append(svgNode(doc, 'path', { class: 'rp-bconns__end', d: arrowHead(start, end) }));
    if (link.ends === 'both') layer.append(svgNode(doc, 'path', { class: 'rp-bconns__end', d: arrowHead(end, start) }));
    if (link.label) {
      const label = svgNode(doc, 'text', { x: (start[0] + end[0]) / 2, y: (start[1] + end[1]) / 2 });
      label.textContent = link.label;
      layer.append(label);
    }
  }
  return layer;
}

// Where the plane stands: `place` is { x, y, scale, fitted } and outlives a rebuild, so a change does not move the view.
function createCamera(view, plane, place, boxes) {
  const win = view.ownerDocument.defaultView;
  let frame = 0;
  const write = () => {
    frame = 0;
    plane.style.transform = `translate(${place.x}px, ${place.y}px) scale(${place.scale})`;
    plane.toggleAttribute('data-far', place.scale < FAR_SCALE);
  };
  const paint = () => { frame ||= win.requestAnimationFrame(write); };
  const size = () => [view.clientWidth || 360, view.clientHeight || 480];

  function zoomAt(factor, point) {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, place.scale * factor));
    const ratio = scale / place.scale;
    place.x = point.x - (point.x - place.x) * ratio;
    place.y = point.y - (point.y - place.y) * ratio;
    place.scale = scale;
    paint();
  }

  // Everything on the screen at once, at most at its true size.
  function fit() {
    const [width, height] = size();
    const left = Math.min(...boxes.map((box) => box.x));
    const top = Math.min(...boxes.map((box) => box.y));
    const wide = Math.max(...boxes.map((box) => box.x + box.w)) - left;
    const high = Math.max(...boxes.map((box) => box.y + box.h)) - top;
    place.scale = Math.max(MIN_SCALE, Math.min(1, (width - 2 * EDGE) / wide, (height - 2 * EDGE) / high));
    place.x = (width - wide * place.scale) / 2 - left * place.scale;
    place.y = (height - high * place.scale) / 2 - top * place.scale;
    place.fitted = true;
    paint();
  }

  // The first fit waits a frame, for the plane to have a size.
  if (place.fitted) write(); else win.requestAnimationFrame(fit);

  return Object.freeze({
    fit,
    zoomAt,
    zoom(factor) {
      const [width, height] = size();
      zoomAt(factor, { x: width / 2, y: height / 2 });
    },
    pan(dx, dy) {
      place.x += dx;
      place.y += dy;
      paint();
    },
  });
}

// Two fingers: the point between them stays between them, and their distance is the scale.
function pinch(camera, was, now, other) {
  const middle = (point) => ({ x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 });
  const apart = (point) => Math.hypot(point.x - other.x, point.y - other.y);
  const before = middle(was);
  const after = middle(now);
  camera.zoomAt(apart(was) ? apart(now) / apart(was) : 1, before);
  camera.pan(after.x - before.x, after.y - before.y);
}

// A finger that travels more than a few pixels drags, and the tap it would end with is swallowed.
function followFingers(view, camera) {
  const fingers = new Map();
  let travelled = false;
  const pointOf = (event) => {
    const box = view.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  view.addEventListener('pointerdown', (event) => {
    if (!fingers.size) travelled = false;
    const point = pointOf(event);
    fingers.set(event.pointerId, { ...point, from: point });
    if (fingers.size > 1) travelled = true;
  });
  view.addEventListener('pointermove', (event) => {
    const finger = fingers.get(event.pointerId);
    if (!finger) return;
    const next = pointOf(event);
    if (!travelled && Math.hypot(next.x - finger.from.x, next.y - finger.from.y) <= DRAG_PX) return;
    travelled = true;
    // Only now: held from the start, the plane would take the tap a card is due.
    view.setPointerCapture?.(event.pointerId);
    const other = [...fingers].find(([id]) => id !== event.pointerId)?.[1];
    if (other) pinch(camera, finger, next, other); else camera.pan(next.x - finger.x, next.y - finger.y);
    Object.assign(finger, next);
  });
  for (const name of ['pointerup', 'pointercancel']) view.addEventListener(name, (event) => fingers.delete(event.pointerId));
  // A mouse that lets go outside the plane never says so to it.
  view.addEventListener('pointerleave', (event) => { if (!view.hasPointerCapture?.(event.pointerId)) fingers.delete(event.pointerId); });
  view.addEventListener('click', (event) => {
    // A key's click has no count and is never the end of a drag.
    if (!travelled || event.detail === 0) return;
    event.stopPropagation();
    event.preventDefault();
  }, true);
}

function createBoardCanvas(doc, board, { jt, place, onCard }) {
  const plane = el(doc, 'div', { className: 'rp-board__plane' }, [
    ...board.groups.map((group) => groupNode(doc, group)),
    connectorLayer(doc, board),
    ...[...board.cards].sort((left, right) => left.z - right.z).map((data) => cardNode(doc, data, jt, onCard)),
  ]);
  // A board is a fixed plane: east is on the same side in every language.
  const view = el(doc, 'div', { className: 'rp-board__view', attrs: { dir: 'ltr' } }, [plane]);
  const camera = createCamera(view, plane, place, [...board.cards, ...board.groups]);
  followFingers(view, camera);
  const round = (key, label, child, onTap) => {
    const node = button(doc, {
      plain: true, className: 'rp-roundbtn', ariaLabel: label, dataset: { key }, children: [child],
    });
    node.addEventListener('click', onTap);
    return node;
  };
  return el(doc, 'div', { className: 'rp-board__canvas' }, [view, el(doc, 'div', { className: 'rp-board__zoom' }, [
    round('zoom-in', jt('remote.pwa.board.zoomIn', 'Zoom in'), icon(doc, 'plus'), () => camera.zoom(ZOOM_STEP)),
    round('zoom-out', jt('remote.pwa.board.zoomOut', 'Zoom out'), '−', () => camera.zoom(1 / ZOOM_STEP)),
    round('zoom-fit', jt('remote.pwa.board.fit', 'Show the whole board'), icon(doc, 'board'), () => camera.fit()),
  ])]);
}

module.exports = {
  createBoardCanvas, cardName, kindText, hiddenChatText,
};
