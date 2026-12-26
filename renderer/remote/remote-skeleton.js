'use strict';

// The shape of a list or a chat while it loads. The words stay for a screen reader (and for anyone without the styles);
// everyone else sees quiet bars where the content will be.
const { el } = require('./remote-dom');

const ROWS = ['m', 'l', 's', 'm', 'l'];

function bar(doc, width) {
  return el(doc, 'span', { className: 'rp-skel__bar', data: { w: width } });
}

const SHAPES = {
  rows: (doc) => ROWS.map((width) => el(doc, 'span', { className: 'rp-skel__row' }, [bar(doc, 's'), bar(doc, width)])),
  chat: (doc) => [
    el(doc, 'span', { className: 'rp-skel__msg' }, [bar(doc, 'you')]),
    el(doc, 'span', { className: 'rp-skel__msg' }, [bar(doc, 'l'), bar(doc, 'full'), bar(doc, 'm')]),
    el(doc, 'span', { className: 'rp-skel__msg' }, [bar(doc, 'you')]),
    el(doc, 'span', { className: 'rp-skel__msg' }, [bar(doc, 'full'), bar(doc, 'l'), bar(doc, 's')]),
  ],
};

// kind: `rows` for a list, `chat` for a conversation. `label` is what is loading, in words.
function skeleton(doc, kind, label) {
  return el(doc, 'div', { className: 'rp-skel', data: { role: 'status' }, attrs: { role: 'status' } }, [
    el(doc, 'span', { className: 'rp-sr', text: label }),
    el(doc, 'div', { aria: { hidden: 'true' } }, SHAPES[kind](doc)),
  ]);
}

module.exports = { skeleton };
