'use strict';

// What Jenny is doing in the phone's chat (row 277, owner's pick D4 A): one quiet line for a turn, with her activity
// sprite while it runs, and the sheet the line opens, a timeline of the turn's steps that follows the live turn and
// stays after it.
const { el, clear, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { sprite, setActivity, activityOfTool } = require('../remote-sprite');
const { animate, enter } = require('../remote-motion');
const { reconcileList } = require('../remote-list');
const { nearBottom } = require('./jump-pill');

const BAD_STATUS = new Set(['denied', 'cancelled', 'timeout', 'error']);
const STEP_ICONS = Object.freeze({ run: 'terminal', make: 'pen', search: 'search', tool: 'check' });
// The thinking's key among the steps: no call has an empty id.
const THOUGHT = '';

const stepIcon = (step) => STEP_ICONS[activityOfTool(step.tool_name)];
const stepWords = (step, toolWords) => step.summary || toolWords(step.tool_name);
const stepActivity = (step) => (step.status === 'pending_approval' ? 'approve' : activityOfTool(step.tool_name));
const currentStep = (steps) => steps.filter((step) => step.status === 'running' || step.status === 'pending_approval').at(-1) || null;
const thoughtWord = (jt) => jt('remote.pwa.chat.thought', 'Thought');

function elapsedText(seconds) {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

// What the line says and the shape her sprite takes. A finished turn has no sprite.
function lineWords({
  steps, current, thinking = '', hasLiveText = false,
}, jt, toolWords) {
  if (current === 'paused') return [jt('remote.pwa.chat.paused', 'Paused'), 'wait'];
  if (current !== 'working') {
    if (steps.length === 1) return [jt('remote.pwa.chat.oneStep', '1 step'), ''];
    if (steps.length) return [jt('remote.pwa.chat.steps', '{count} steps', { count: steps.length }), ''];
    return [thinking ? thoughtWord(jt) : '', ''];
  }
  const step = currentStep(steps);
  if (step) return [stepWords(step, toolWords), stepActivity(step)];
  if (hasLiveText) return [jt('remote.pwa.chat.writing', 'Writing'), 'write'];
  return [thinking ? jt('remote.pwa.chat.thinking', 'Thinking') : jt('remote.pwa.chat.working', 'Working'), 'think'];
}

// One work line: made once, then told what to say. Its mark, label and seconds change in place.
function createWorkLine(doc, {
  jt, toolWords, onOpen, onPause,
}) {
  const label = el(doc, 'span', { className: 'rp-work__label' });
  const seconds = el(doc, 'span', { className: 'rp-work__secs' });
  const toggle = button(doc, {
    id: 'work-toggle',
    plain: true,
    className: 'rp-act',
    ariaHaspopup: 'dialog',
    children: [el(doc, 'span', { className: 'rp-work__text' }, [label, seconds]), icon(doc, 'chevRight')],
  });
  toggle.addEventListener('click', onOpen);
  const pause = button(doc, { id: 'pause', plain: true, className: 'rp-work__act', label: jt('remote.pwa.chat.pause', 'Pause') });
  pause.addEventListener('click', onPause);
  const node = el(doc, 'div', { className: 'rp-workwrap', data: { role: 'work' } }, [toggle]);
  let mark = null;

  function setLabel(text) {
    if (label.textContent === text) return;
    const changed = label.textContent !== '';
    label.textContent = text;
    if (changed) animate(label, [{ opacity: 0.2 }, { opacity: 1 }], { duration: 'fast', ease: 'standard' });
  }

  // A running turn has her sprite, a finished one a quiet icon for its last step, and a thought nothing.
  function setMark(steps, activity) {
    if (activity && mark) { setActivity(mark, activity); return; }
    const name = !activity && steps.length ? stepIcon(steps.at(-1)) : '';
    if (!activity && (mark?.getAttribute('data-rp-icon') || '') === name) return;
    mark?.remove();
    mark = null;
    if (activity) mark = sprite(doc, activity); else if (name) mark = icon(doc, name);
    if (mark) toggle.prepend(mark);
  }

  function update(model) {
    const [text, activity] = lineWords(model, jt, toolWords);
    setLabel(text);
    setMark(model.steps, activity);
    seconds.textContent = model.current === 'working' && model.elapsedSec >= 1 ? ` · ${elapsedText(model.elapsedSec)}` : '';
    if (model.current !== 'working' || model.pausable === false) { pause.remove(); return; }
    pause.disabled = model.pauseDisabled === true;
    if (model.pauseAriaDesc) pause.setAttribute('aria-description', model.pauseAriaDesc); else pause.removeAttribute('aria-description');
    if (pause.parentNode !== node) node.appendChild(pause);
  }

  return Object.freeze({ node, update });
}

// One item of the timeline. It keeps its node for as long as the sheet is open: its words, mark, status and what it
// shows when opened change in place.
function createTimelineItem(doc, { jt, renderDiff, onToggle }) {
  const mark = el(doc, 'span', { className: 'rp-timeline__mark', aria: { hidden: 'true' } });
  const node = el(doc, 'li', {}, [mark]);
  let head = null;
  let body = null;
  let spriteNode = null;
  let drawnHead = '';
  let drawnThought = '';
  let drawnDiff = null;

  // The step that is running has her sprite in place of its dot.
  function paintMark(activity) {
    if (!activity) {
      node.removeAttribute('data-live');
      spriteNode?.remove();
      spriteNode = null;
      return;
    }
    node.setAttribute('data-live', 'true');
    if (spriteNode) setActivity(spriteNode, activity);
    else { spriteNode = sprite(doc, activity); mark.appendChild(spriteNode); }
  }

  // A button only when there is more to show.
  function paintHead({
    iconName, words, status, expandable,
  }) {
    const next = JSON.stringify([iconName, words, status, expandable]);
    if (next === drawnHead) return;
    drawnHead = next;
    if (!head || (head.tagName === 'BUTTON') !== expandable) {
      const fresh = expandable
        ? button(doc, { id: 'step-toggle', plain: true, className: 'rp-timeline__head', children: [] })
        : el(doc, 'div', { className: 'rp-timeline__head' });
      if (expandable) fresh.addEventListener('click', () => onToggle(fresh.getAttribute('aria-expanded') !== 'true'));
      if (head) head.replaceWith(fresh); else node.appendChild(fresh);
      head = fresh;
    }
    clear(head);
    if (iconName) head.appendChild(icon(doc, iconName));
    head.appendChild(el(doc, 'span', { className: 'rp-timeline__words', text: words }));
    if (status) head.appendChild(el(doc, 'span', { className: 'rp-timeline__status', text: status }));
  }

  // Built when first opened, so a long turn's diffs cost nothing while they stay closed.
  function paintBody({
    expandable, open, thinking, diff,
  }) {
    if (!expandable || !open) { if (body) body.hidden = true; return; }
    if (!body) { body = el(doc, 'div', { className: 'rp-timeline__body' }); node.appendChild(body); }
    body.hidden = false;
    if (thinking) {
      if (!body.firstChild) body.appendChild(el(doc, 'p', { className: 'rp-thought', data: { role: 'thinking' }, text: thinking }));
      // It grows many times a second: only what is new is written.
      else if (drawnThought && thinking.startsWith(drawnThought)) body.firstChild.firstChild.appendData(thinking.slice(drawnThought.length));
      else body.firstChild.textContent = thinking;
      drawnThought = thinking;
      return;
    }
    // The same diff arrives with every redraw; a fresh reading of the chat brings an equal one.
    const same = diff === drawnDiff || JSON.stringify(diff) === JSON.stringify(drawnDiff);
    drawnDiff = diff;
    if (same) return;
    clear(body);
    body.appendChild(renderDiff(doc, diff, jt, { allowWrap: true }));
  }

  function paint(row) {
    node.setAttribute('data-role', row.role);
    paintMark(row.activity);
    paintHead(row);
    if (row.expandable) head.setAttribute('aria-expanded', String(row.open));
    paintBody(row);
  }

  return Object.freeze({ node, paint });
}

function createTimeline(doc, { jt, toolWords, renderDiff }) {
  const list = el(doc, 'ol', { className: 'rp-timeline', data: { role: 'steps' } });
  const waiting = el(doc, 'p', { className: 'rp-thought rp-timeline__waiting', text: jt('remote.pwa.chat.waitingModel', 'Waiting for model output…') });
  const node = el(doc, 'div', {}, [list]);
  const items = new Map();
  // What the person opened or closed, and the edit that starts open.
  const chosen = new Map();
  let editOpened = false;
  let filled = false;
  let model = null;

  function rowsOf({ steps, current, thinking = '' }) {
    const running = current ? currentStep(steps) : null;
    const rows = steps.map((step) => ({
      key: step.call_id,
      role: 'step',
      iconName: stepIcon(step),
      words: stepWords(step, toolWords),
      status: BAD_STATUS.has(step.status) ? step.status : '',
      activity: step === running ? stepActivity(step) : '',
      diff: step.diff,
      expandable: Boolean(step.diff),
      open: chosen.get(step.call_id) === true,
    }));
    // Open when it is all there is to read, closed once there are steps.
    if (thinking) {
      rows.unshift({
        key: THOUGHT, role: 'thought', words: thoughtWord(jt), thinking, expandable: true, open: chosen.get(THOUGHT) ?? !steps.length,
      });
    }
    return rows;
  }

  function draw() {
    const lastEdit = model.steps.filter((step) => step.diff).at(-1);
    if (lastEdit && !editOpened) { editOpened = true; chosen.set(lastEdit.call_id, true); }
    const rows = rowsOf(model);
    const fresh = [];
    reconcileList(list, rows, {
      key: (row) => row.key,
      // Never rebuilt: every change is painted onto the node that is there.
      signature: () => '',
      build: (row) => {
        const item = createTimelineItem(doc, { jt, renderDiff, onToggle: (open) => { chosen.set(row.key, open); draw(); } });
        items.set(row.key, item);
        fresh.push(item.node);
        return item.node;
      },
      motion: false,
    });
    for (const row of rows) items.get(row.key).paint(row);
    if (filled) for (const added of fresh) enter(added, 'fade');
    filled = true;
    if (!rows.length && model.current === 'working') node.appendChild(waiting); else waiting.remove();
  }

  return Object.freeze({ node, update: (next) => { model = next; draw(); } });
}

// The work lines of one chat by key ('live' for the running turn), and the one sheet they open. `host` is where the
// sheet belongs, and `finished()` is the last turn's steps and thinking as the conversation holds them.
function createWorkLines(doc, {
  jt, toolWords, renderDiff, onPause, host, finished,
}) {
  const made = new Map();
  let sheet = null;

  function close() {
    if (sheet) sheet.layer.close();
  }

  function open(key) {
    close();
    const opener = doc.activeElement;
    const opened = { key, model: made.get(key).model, timeline: createTimeline(doc, { jt, toolWords, renderDiff }) };
    opened.timeline.update(opened.model);
    opened.layer = openSheet(doc, host, {
      title: jt('remote.pwa.chat.activity', 'What Jenny did'),
      children: [opened.timeline.node],
      onClose: () => {
        if (sheet === opened) sheet = null;
        // The line it was opened from went with its turn: the newest line has the focus now.
        if (!opener.isConnected) [...host.querySelectorAll('[data-action="work-toggle"]')].at(-1)?.focus({ preventScroll: true });
      },
    });
    sheet = opened;
  }

  // A reader at the end of the sheet stays at the end as it grows.
  function follow(model) {
    const { panel } = sheet.layer;
    const height = panel.scrollHeight;
    const atEnd = nearBottom(panel);
    sheet.model = model;
    sheet.timeline.update(model);
    if (atEnd && panel.scrollHeight !== height) panel.scrollTop = panel.scrollHeight;
  }

  function line(key, model) {
    let entry = made.get(key);
    if (!entry) {
      entry = { model, view: createWorkLine(doc, { jt, toolWords, onPause, onOpen: () => open(key) }) };
      made.set(key, entry);
    }
    entry.model = model;
    entry.view.update(model);
    if (sheet && sheet.key === key) {
      // The next turn began before the end of this one was read: the sheet stays with the turn it was opened for.
      if (model.turn && sheet.model.turn && model.turn !== sheet.model.turn) release(sheet.model);
      else follow(model);
    }
    return entry.view.node;
  }

  function prune() {
    for (const [key, entry] of made) if (key !== 'live' && !entry.view.node.isConnected) made.delete(key);
  }

  // The open sheet keeps these steps and follows nothing more. Closing it is the person's.
  function release({ steps, thinking }) {
    follow({ current: '', steps, thinking });
    sheet.key = null;
  }

  // The turn is over: its open sheet takes the finished steps.
  function drop(key) {
    made.delete(key);
    if (!sheet || sheet.key !== key) return;
    const done = finished();
    release({ steps: done.steps.length ? done.steps : sheet.model.steps, thinking: done.thinking || sheet.model.thinking });
  }

  return Object.freeze({
    line, prune, drop, close,
  });
}

module.exports = { elapsedText, createWorkLines };
