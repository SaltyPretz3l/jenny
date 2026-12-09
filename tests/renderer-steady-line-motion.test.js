// new-test-file: new module renderer-steady-line-motion.js
'use strict';

// The steady line's small motions (docs/plans/THINKING_ROW_PACE_SPEC_2026-12-08.md, C2 and C5):
// one thinking sentence dissolves into the next, and the open window grows its paragraphs in place.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { crossfadeText, patchParagraphs } = require('../renderer/chat/renderer-steady-line-motion');

function makeDocument(t) {
  const dom = new JSDOM('<!doctype html><body><span id="label">old</span><div id="win"></div></body>');
  t.after(() => dom.window.close());
  return dom.window.document;
}

// A hand-cranked Web Animations stand-in: the test finishes each animation when it says so.
function stubAnimate(node) {
  const anims = [];
  node.animate = (keyframes, options) => {
    const anim = { keyframes, options, onfinish: null, cancelled: false, cancel() { this.cancelled = true; } };
    anims.push(anim);
    return anim;
  };
  return anims;
}

test('crossfadeText writes at once without the Web Animations API, and does nothing for the same text', (t) => {
  const label = makeDocument(t).getElementById('label');
  const written = [];
  crossfadeText(label, 'new', { onWritten: () => written.push(label.textContent) });
  assert.equal(label.textContent, 'new');
  crossfadeText(label, 'new', { onWritten: () => written.push('again') });
  assert.deepEqual(written, ['new'], 'onWritten fires once per actual write');
});

test('crossfadeText fades the old words out, writes the new ones, then fades them in', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'new', { onWritten: () => written.push(label.textContent) });
  assert.equal(label.textContent, 'old', 'the old words stay while they fade out');
  assert.equal(anims.length, 1);
  assert.equal(anims[0].options.duration, 120);
  assert.equal(anims[0].options.easing, 'ease-in');
  assert.equal(anims[0].options.fill, 'forwards');
  assert.deepEqual(anims[0].keyframes.map((frame) => frame.opacity), [1, 0]);
  assert.equal(anims[0].keyframes[1].transform, 'translateY(-3px)');

  anims[0].onfinish();
  assert.equal(label.textContent, 'new');
  assert.deepEqual(written, ['new']);
  assert.equal(anims[0].cancelled, true, 'the fade-out\'s fill does not linger');
  assert.equal(anims.length, 2);
  assert.equal(anims[1].options.duration, 200);
  assert.equal(anims[1].options.easing, 'ease-out');
  assert.deepEqual(anims[1].keyframes.map((frame) => frame.opacity), [0, 1]);
  assert.equal(anims[1].keyframes[0].transform, 'translateY(3px)');
});

test('a second crossfadeText mid-fade cancels the first and ends on the newest text', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'first', { onWritten: () => written.push('first') });
  crossfadeText(label, 'second', { onWritten: () => written.push('second') });
  assert.equal(anims[0].cancelled, true, 'the first fade is cancelled');
  assert.equal(anims.length, 2);
  anims[0].onfinish?.();
  assert.equal(label.textContent, 'old', 'a cancelled fade never writes');
  anims[1].onfinish();
  assert.equal(label.textContent, 'second');
  assert.deepEqual(written, ['second']);

  // The same words asked for again while they fade does not restart the fade.
  const other = makeDocument(t).getElementById('label');
  const otherAnims = stubAnimate(other);
  crossfadeText(other, 'x');
  crossfadeText(other, 'x');
  assert.equal(otherAnims.length, 1);

  // Asking for the words already on the node, mid-fade to others, puts the node back at them.
  const back = makeDocument(t).getElementById('label');
  const backAnims = stubAnimate(back);
  crossfadeText(back, 'elsewhere');
  crossfadeText(back, 'old');
  assert.equal(backAnims[0].cancelled, true);
  assert.equal(back.textContent, 'old');
  assert.equal(backAnims.length, 1, 'nothing left to fade');
});

test('a full render that rewrites the label mid-fade keeps its words; the old sentence is not written over them', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'next sentence', { onWritten: () => written.push(label.textContent) });
  label.textContent = 'Waiting for you'; // the morph of a full render, which never asks crossfadeText
  anims[0].onfinish();
  assert.equal(label.textContent, 'Waiting for you');
  assert.equal(anims[0].cancelled, true, 'no fade-out fill is left holding the label at opacity 0');
  assert.equal(anims.length, 1, 'no fade-in starts');
  assert.deepEqual(written, []);
  // The next real change fades as usual.
  crossfadeText(label, 'later', {});
  assert.equal(anims.length, 2);
});

test('reduced motion is read only when a fade would start, and may be given as a function', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  let reads = 0;
  const reduce = () => { reads += 1; return true; };
  crossfadeText(label, 'old', { reduceMotion: reduce });
  assert.equal(reads, 0, 'the same words need no fade and no media query');
  crossfadeText(label, 'new', { reduceMotion: reduce });
  assert.equal(reads, 1);
  assert.equal(label.textContent, 'new');
  assert.equal(anims.length, 0);
});

test('crossfadeText with reduced motion writes at once, even over a fade in flight', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'fading');
  crossfadeText(label, 'plain', { reduceMotion: true, onWritten: () => written.push(label.textContent) });
  assert.equal(label.textContent, 'plain');
  assert.equal(anims.length, 1, 'no animation is started');
  assert.equal(anims[0].cancelled, true);
  assert.deepEqual(written, ['plain']);
});

test('patchParagraphs keeps every paragraph a thought only grew, appending just the tail', (t) => {
  const document = makeDocument(t);
  const win = document.getElementById('win');
  patchParagraphs(win, ['First.', 'Second so'], 'para');
  const [first, second] = [...win.children];
  assert.deepEqual([...win.children].map((node) => node.className), ['para', 'para']);

  patchParagraphs(win, ['First.', 'Second so far.'], 'para');
  assert.equal(win.children[0], first);
  assert.equal(win.children[1], second, 'the last paragraph keeps its node');
  assert.equal(second.textContent, 'Second so far.');
  assert.equal(second.childNodes.length, 2, 'the tail went in as its own text node');
  assert.equal(second.lastChild.textContent, ' far.');

  patchParagraphs(win, ['First.', 'Second so far.', 'Third'], 'para');
  assert.equal(win.children.length, 3, 'a new paragraph appends one');
  assert.equal(win.children[0], first);
  assert.equal(win.children[1], second);
  assert.equal(win.children[2].className, 'para');
  assert.equal(win.children[2].textContent, 'Third');
});

test('patchParagraphs rewrites only the paragraph that changed, and drops extras', (t) => {
  const win = makeDocument(t).getElementById('win');
  patchParagraphs(win, ['One.', 'Two.', 'Three.'], 'para');
  const [one, two, three] = [...win.children];
  // The front was trimmed: every paragraph moved up one place.
  patchParagraphs(win, ['Two.', 'Three.'], 'para');
  assert.equal(win.children.length, 2, 'fewer paragraphs removes the extras');
  assert.equal(win.children[0], one);
  assert.equal(win.children[0].textContent, 'Two.');
  assert.equal(win.children[1], two);
  assert.equal(three.isConnected, false);
  patchParagraphs(win, ['Two.', 'Three.'], 'para');
  assert.deepEqual([...win.children], [one, two], 'the same paragraphs touch nothing');
  patchParagraphs(win, [], 'para');
  assert.equal(win.children.length, 0);
});

test('the chat workbench loads the motion module before the steady line that uses it', () => {
  const names = require('../renderer/shell/renderer-ide-script-manifest').chatWorkbench.map(([src]) => src);
  const motion = names.indexOf('renderer/chat/renderer-steady-line-motion.js');
  assert.ok(motion >= 0, 'the module is in the list');
  assert.ok(motion < names.indexOf('renderer/chat/renderer-steady-line.js'));
});
