'use strict';

// Jenny's own marks on the phone page: her picture, and the activity sprite the desktop shows beside her work
// (styles/chat-sprite-dot.css, which the build puts in this page's sheet). The sheet alone runs the movement; here a
// sprite is only told which activity it is.
const { el } = require('./remote-dom');
const { SPRITE_ACTIVITIES } = require('../chat/renderer-sprite-activity');

const PICTURES = Object.freeze({ small: 'rp-jenny--small', row: 'rp-jenny--row', big: 'rp-jenny--big' });

const SEARCH_WORDS = /(?:^|_)(?:read|list|search|find|grep|glob|web|fetch|help|recall)(?:_|$)/;
const MAKE_WORDS = /(?:^|_)(?:write|edit|create|patch|artifact|draw)(?:_|$)/;
const RUN_WORDS = /(?:^|_)(?:run|command|execute|terminal|test|python|git)(?:_|$)/;

// The shape for a tool by its name, with the desktop's meaning: looking, making, running, or some other tool.
function activityOfTool(name) {
  const word = String(name || '').toLowerCase();
  if (RUN_WORDS.test(word)) return 'run';
  if (MAKE_WORDS.test(word)) return 'make';
  return SEARCH_WORDS.test(word) ? 'search' : 'tool';
}

function setActivity(node, activity) {
  const next = SPRITE_ACTIVITIES.includes(activity) ? activity : 'think';
  const dot = node.firstElementChild;
  if (dot.getAttribute('data-activity') !== next) dot.setAttribute('data-activity', next);
}

// A sprite in a box as wide as an icon. Decoration only: the words beside it say the same.
function sprite(doc, activity, extraClass = '') {
  const part = (className) => el(doc, 'div', { className }, [el(doc, 'div', { className: 'q' })]);
  const dot = el(doc, 'div', { className: 'chat-sprite-dot', data: { activity: 'think' } }, [
    el(doc, 'div', { className: 'w' }, [el(doc, 'span', { className: 'r' }), part('p p1'), part('p p2'), part('p p3')]),
  ]);
  const node = el(doc, 'span', { className: extraClass ? `rp-sprite ${extraClass}` : 'rp-sprite', aria: { hidden: 'true' } }, [dot]);
  setActivity(node, activity);
  return node;
}

// Her picture: `small` in the PC pill, `row` in a list, `big` on a screen of its own.
function jennyPicture(doc, size) {
  const img = doc.createElement('img');
  img.className = `rp-jenny ${PICTURES[size]}`;
  img.setAttribute('alt', '');
  img.src = '/icon-192.png';
  return img;
}

module.exports = { sprite, setActivity, activityOfTool, jennyPicture };
