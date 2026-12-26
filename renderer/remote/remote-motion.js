'use strict';

// Motion for the phone page: one place that decides whether anything moves and how long it takes. Durations and curves
// are Jenny's own tokens (styles/foundation.css). When nothing can or should move (reduced motion, a hidden page, a
// browser without Web Animations) the end state is applied at once, in the same call, so no caller ever waits on a
// picture that is not coming.
const FALLBACK_MS = Object.freeze({ press: 120, fast: 140, regular: 220, emphasis: 360 });
const FALLBACK_EASE = Object.freeze({ standard: 'ease', emphasis: 'cubic-bezier(0.22, 1, 0.36, 1)' });
const STILL = Object.freeze({ finish() {}, moving: false });

function reducedMotion(doc) {
  const win = doc && doc.defaultView;
  return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function canAnimate(node) {
  if (!node || typeof node.animate !== 'function' || !node.isConnected) return false;
  const doc = node.ownerDocument;
  // A hidden page paints no frames, so an animation there would never report that it finished.
  return doc.visibilityState !== 'hidden' && !reducedMotion(doc);
}

function token(node, name) {
  const win = node.ownerDocument.defaultView;
  return win.getComputedStyle(node.ownerDocument.documentElement).getPropertyValue(name).trim();
}

function durationMs(node, name) {
  const value = Number.parseFloat(token(node, `--motion-duration-${name}`));
  return Number.isFinite(value) && value > 0 ? value : FALLBACK_MS[name];
}

function easing(node, name) {
  const value = token(node, `--motion-ease-${name}`);
  return value && !value.includes('var(') ? value : FALLBACK_EASE[name];
}

// Plays `frames` on `node` and calls `done` exactly once: when it ends, when finish() is called, or right away when
// nothing moves. The node keeps its own styles afterwards.
function animate(node, frames, { duration = 'regular', ease = 'emphasis', delay = 0 } = {}, done = () => {}) {
  let called = false;
  const complete = () => {
    if (called) return;
    called = true;
    done();
  };
  if (!canAnimate(node)) { complete(); return STILL; }
  let run;
  try {
    run = node.animate(frames, { duration: durationMs(node, duration), easing: easing(node, ease), delay, fill: 'both' });
  } catch {
    complete();
    return STILL;
  }
  const settle = () => { complete(); run.onfinish = null; run.oncancel = null; run.cancel(); };
  run.onfinish = settle;
  run.oncancel = complete;
  return { finish: settle, moving: true };
}

const ENTER = Object.freeze({
  rise: [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
  fade: [{ opacity: 0 }, { opacity: 1 }],
  pop: [{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'none' }],
});

// Something arriving: `rise` for a message or a card, `pop` for a small chip or badge, `fade` for everything quiet.
function enter(node, kind = 'rise', options = {}, done) {
  return animate(node, ENTER[kind], options, done);
}

function boxFrames(node) {
  const style = node.ownerDocument.defaultView.getComputedStyle(node);
  const open = {
    blockSize: `${node.getBoundingClientRect().height}px`, marginBlockStart: style.marginBlockStart, marginBlockEnd: style.marginBlockEnd, opacity: 1, overflow: 'hidden',
  };
  const shut = {
    blockSize: '0px', marginBlockStart: '0px', marginBlockEnd: '0px', opacity: 0, overflow: 'hidden',
  };
  return { open, shut };
}

// Opens a node from nothing to its own height, so what is below it slides instead of jumping.
function expand(node, options = {}, done) {
  if (!canAnimate(node)) { if (done) done(); return STILL; }
  const { open, shut } = boxFrames(node);
  return animate(node, [shut, open], options, done);
}

// Closes a node and then removes it. It is out of reach (inert, hidden from assistive tech) from the first frame.
function collapse(node, options = {}, done) {
  const finish = () => { node.remove(); if (done) done(); };
  if (!canAnimate(node)) { finish(); return STILL; }
  node.setAttribute('inert', '');
  node.setAttribute('aria-hidden', 'true');
  node.setAttribute('data-leaving', 'true');
  const { open, shut } = boxFrames(node);
  return animate(node, [open, shut], options, finish);
}

module.exports = {
  animate, enter, expand, collapse, canAnimate, reducedMotion,
};
