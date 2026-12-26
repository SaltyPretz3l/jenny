'use strict';

// The live reply in the phone's chat room (row 229): the turn's running state, when to redraw it, and the Markdown
// itself. Blocks that are finished are drawn once and left alone. The unfinished tail is redrawn on each tick, and only
// the text that just arrived fades in: an earlier arrival that is still fading is wrapped again with a negative delay,
// so its fade carries on instead of starting over.
const { el, clear } = require('../remote-dom');
const { renderMarkdown, splitSettledMarkdownBlocks } = require('../remote-markdown');
const { reducedMotion } = require('../remote-motion');

const FADE_MS = 250;
// An unfinished block longer than this is drawn without the fade, which would have to walk all of it.
const FADE_TAIL_MAX = 4000;
// A redraw may take a third of the time, so a long block slows the ticks and not the page.
const REST_PER_DRAW = 3;
const SHOW_TEXT = 4;

function newLive(streamId) {
  return {
    streamId: streamId || '', text: '', thinking: '', seq: null, startedAt: Date.now(), closed: false, calls: new Set(), stored: new Set(),
  };
}

// The text so far is a finished piece: what comes next starts a paragraph of its own.
function closePiece(live) {
  if (live && live.text) live.closed = true;
}

// A new step ends the piece before it; news of a step already seen does not.
function noteStep(live, callId) {
  if (live.calls.has(callId)) return;
  live.calls.add(callId);
  closePiece(live);
}

// The PC stores each finished piece as a message of its own while the turn goes on. Once such a message is in the
// conversation, its text leaves the live reply, so nothing shows twice.
function dropStored(live, messages) {
  const own = `assistant_${live.streamId}`;
  for (const row of messages) {
    const text = row.role === 'assistant' && row.text ? row.text.trim() : '';
    if (!text || !live.streamId || !row.message_id.startsWith(own) || live.stored.has(row.message_id)) continue;
    const rest = live.text.trimStart();
    if (!rest.startsWith(text)) continue;
    live.stored.add(row.message_id);
    live.text = rest.slice(text.length).trimStart();
    live.closed = live.closed && live.text !== '';
  }
}

// The PC took back the text of this turn so far. The clock and the count of pieces go on.
function discardDraft(live, streamId) {
  if (!live || (streamId && live.streamId && streamId !== live.streamId)) return;
  live.text = '';
  live.thinking = '';
  live.closed = false;
}

function applyStreamDelta(currentLive, data) {
  const channel = data.channel === 'thinking' ? 'thinking' : (data.channel === 'text' ? 'text' : '');
  if (!channel || typeof data.text !== 'string') return null;
  const stream = String(data.stream_id || '');
  let live = currentLive;
  let gap = false;
  if (!live || (stream && live.streamId && stream !== live.streamId)) {
    live = newLive(stream);
    gap = true;
  } else if (!live.streamId) {
    live.streamId = stream;
  }
  if (Number.isSafeInteger(data.seq)) {
    if (live.seq !== null && data.seq !== live.seq + 1) gap = true;
    live.seq = data.seq;
  }
  if (channel === 'thinking') {
    live.thinking = gap && live.thinking ? '' : live.thinking;
    live.thinking += data.text;
  } else {
    live.text = gap && live.text ? '' : live.text;
    if (live.closed && data.text.trim()) {
      if (live.text) live.text += '\n\n';
      live.closed = false;
    }
    live.text += data.text;
  }
  return { live, gap };
}

// What the live work line says. `starting` is a message the PC has not answered yet: nothing is known of its turn, and
// the steps on screen belong to the turn before.
function liveLineModel({
  live, work, steps, starting, jt,
}) {
  return {
    turn: starting || !live ? '' : live.streamId,
    steps: starting ? [] : steps,
    current: work.paused && !starting ? 'paused' : 'working',
    thinking: live && live.thinking ? live.thinking : '',
    elapsedSec: live && live.startedAt ? Math.max(0, Math.floor((Date.now() - live.startedAt) / 1000)) : 0,
    hasLiveText: Boolean(live && live.text),
    pausable: !starting,
    pauseDisabled: !work.id || work.revision < 0,
    pauseAriaDesc: work.id ? '' : jt('remote.pwa.chat.pauseOff', 'Pausing is not available for this turn.'),
  };
}

// Runs `render` at most once per `delayMs`, or less often when drawing takes long: at once after a pause, else at the
// next frame after the wait.
function createRenderPacer({ getWindow, delayMs, render }) {
  let timer = null;
  let frame = null;
  let drawnAt = -Infinity;
  let cost = 0;

  function cancel() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    const win = getWindow();
    if (frame !== null && win && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(frame);
    frame = null;
  }

  function schedule() {
    const wait = drawnAt + (delayMs && Math.max(delayMs, cost * REST_PER_DRAW)) - Date.now();
    const fire = () => {
      timer = null;
      frame = null;
      const from = Date.now();
      render();
      cost = Date.now() - from;
    };
    const win = getWindow();
    const raf = win && typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : null;
    if (wait <= 0) {
      if (delayMs === 0 || !raf) { render(); return; }
      if (frame === null) frame = raf(fire);
    } else if (timer === null && frame === null) {
      timer = setTimeout(() => {
        timer = null;
        if (raf) frame = raf(fire);
        else fire();
      }, wait);
    }
  }

  // The caller says it has just drawn, whoever asked for it.
  function drew() {
    cancel();
    drawnAt = Date.now();
  }

  return Object.freeze({ schedule, cancel, drew });
}

// The text a reader sees, node by node: the line breaks between blocks and a code block's header are not part of it.
function textRuns(doc, root) {
  const walker = doc.createTreeWalker(root, SHOW_TEXT);
  const runs = [];
  let at = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.nodeValue;
    if (value.includes('\n') && !value.trim()) continue;
    if (node.parentElement.closest('.rp-codehead')) continue;
    runs.push({ node, start: at, code: Boolean(node.parentElement.closest('pre')) });
    at += value.length;
  }
  return { runs, length: at };
}

// Wraps the part of each text node that arrived lately. Latest first, so a split never moves an offset still to be used.
function wrapArrivals(doc, runs, arrivals, now) {
  const latestFirst = [...arrivals].reverse();
  for (const { node, start, code } of runs) {
    if (code) continue;
    for (const arrival of latestFirst) {
      const from = Math.max(arrival.start - start, 0);
      const to = Math.min(arrival.end - start, node.nodeValue.length);
      if (to <= from) continue;
      if (to < node.nodeValue.length) node.splitText(to);
      const part = from > 0 ? node.splitText(from) : node;
      const span = el(doc, 'span', { className: 'rp-new' });
      span.style.animationDelay = `${arrival.at - now}ms`;
      part.replaceWith(span);
      span.appendChild(part);
      if (from === 0) break;
    }
  }
}

function createLiveStreamRenderer(jt) {
  let settledBlocks = [];
  let lastTailText = '';
  let arrivals = [];
  let seen = 0;

  function forgetFade() {
    arrivals = [];
    seen = 0;
  }

  function forgetTail() {
    lastTailText = '';
    forgetFade();
  }

  function reset() {
    settledBlocks = [];
    forgetTail();
  }

  function fadeNewText(doc, tailHost) {
    const { runs, length } = textRuns(doc, tailHost);
    const now = Date.now();
    if (length > seen) arrivals.push({ start: seen, end: length, at: now });
    seen = length;
    arrivals = arrivals.filter((arrival) => now - arrival.at < FADE_MS && arrival.start < length);
    wrapArrivals(doc, runs, arrivals, now);
  }

  function hostsIn(doc, liveWrap) {
    let host = liveWrap.firstElementChild;
    if (!host) {
      const settledHost = el(doc, 'div', { data: { role: 'live-settled' } });
      const tailHost = el(doc, 'div', { data: { role: 'live-tail' } });
      host = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'live' } }, [settledHost, tailHost]);
      liveWrap.appendChild(host);
      // Holds the room "Copy reply" will take, so the finished reply lands exactly where this one is.
      liveWrap.appendChild(el(doc, 'div', { className: 'rp-msg-acts rp-msg-acts--room', aria: { hidden: 'true' } }));
    }
    return { settledHost: host.childNodes[0], tailHost: host.childNodes[1] };
  }

  function render(doc, liveWrap, { loaded, active, text }) {
    if (!loaded || !active || !text) {
      clear(liveWrap);
      reset();
      liveWrap.hidden = true;
      return;
    }
    liveWrap.hidden = false;
    const { settledHost, tailHost } = hostsIn(doc, liveWrap);
    const { settled, tail } = splitSettledMarkdownBlocks(text);

    // Keep finished Markdown blocks in the DOM while the text before them has not changed.
    const matches = settled.length >= settledBlocks.length && settledBlocks.every((block, i) => settled[i] === block);
    if (!matches) {
      clear(settledHost);
      settledBlocks = [];
      forgetTail();
    }
    if (settled.length > settledBlocks.length) forgetTail();
    for (let i = settledBlocks.length; i < settled.length; i += 1) {
      const block = el(doc, 'div', { data: { 'live-block': String(i) } });
      block.appendChild(renderMarkdown(doc, settled[i], { jt }));
      settledHost.appendChild(block);
      settledBlocks.push(settled[i]);
    }
    if (tail === lastTailText) return;
    if (!tail.startsWith(lastTailText)) forgetTail();
    clear(tailHost);
    if (tail) tailHost.appendChild(renderMarkdown(doc, tail, { jt }));
    lastTailText = tail;
    if (tail.length <= FADE_TAIL_MAX && !reducedMotion(doc)) fadeNewText(doc, tailHost); else forgetFade();
  }

  return Object.freeze({ render, reset });
}

module.exports = {
  newLive, applyStreamDelta, closePiece, noteStep, dropStored, discardDraft, liveLineModel, createRenderPacer, createLiveStreamRenderer,
};
