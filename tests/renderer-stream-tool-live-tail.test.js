'use strict';

// W2-1: live tool-output tail — ephemeral DOM patches on the running tool row.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createToolLiveTail } = require('../renderer/chat/renderer-stream-tool-live-tail');
const { createStreamToolHandlers } = require('../renderer/chat/renderer-stream-handler-tools');

function makeTimeline(callId, { status = 'running' } = {}) {
  const dom = new JSDOM(`
    <div id="chatTimeline">
      <div class="chat-row" data-tool-call-id="${callId}">
        <div class="tool-call-block" data-call-id="${callId}" data-tool-status="${status}"></div>
      </div>
    </div>
  `);
  const doc = dom.window.document;
  return {
    dom,
    doc,
    timeline: doc.getElementById('chatTimeline'),
    block: doc.querySelector('.tool-call-block'),
  };
}

function chunkPayload(callId, lines, extra = {}) {
  return { callId, lines, ...extra };
}

test('appendChunk creates the pane inside the running tool block and appends lines', () => {
  const { timeline, block } = makeTimeline('call-1');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  const accepted = tail.appendChunk(chunkPayload('call-1', [
    { stream: 'stdout', text: 'building...' },
    { stream: 'stderr', text: 'warn: slow' },
  ]));

  assert.equal(accepted, true);
  const pane = block.querySelector('[data-tool-live-output]');
  assert.ok(pane, 'live pane mounted inside the tool block');
  const text = pane.querySelector('.tool-live-output-text').textContent;
  assert.equal(text, 'building...\n! warn: slow');
  assert.equal(pane.querySelector('.tool-live-output-truncation').classList.contains('hidden'), true);
});

test('subsequent chunks append and keep one pane', () => {
  const { timeline, block } = makeTimeline('call-2');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  tail.appendChunk(chunkPayload('call-2', [{ stream: 'stdout', text: 'one' }]));
  tail.appendChunk(chunkPayload('call-2', [{ stream: 'stdout', text: 'two' }]));

  assert.equal(block.querySelectorAll('[data-tool-live-output]').length, 1);
  assert.equal(
    block.querySelector('.tool-live-output-text').textContent,
    'one\ntwo'
  );
});

test('local scrollback cap keeps the newest lines and shows the truncation marker', () => {
  const { timeline, block } = makeTimeline('call-3');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline, maxTailLines: 5 });

  const lines = Array.from({ length: 9 }, (_, i) => ({ stream: 'stdout', text: `line-${i}` }));
  tail.appendChunk(chunkPayload('call-3', lines));

  const text = block.querySelector('.tool-live-output-text').textContent;
  assert.equal(text, ['line-4', 'line-5', 'line-6', 'line-7', 'line-8'].join('\n'));
  const marker = block.querySelector('.tool-live-output-truncation');
  assert.equal(marker.classList.contains('hidden'), false);
  assert.match(marker.textContent, /4 lines omitted/);
});

test('upstream droppedLines surfaces the truncation marker even under the local cap', () => {
  const { timeline, block } = makeTimeline('call-4');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  tail.appendChunk(chunkPayload('call-4', [{ stream: 'stdout', text: 'tail' }], { droppedLines: 12 }));

  const marker = block.querySelector('.tool-live-output-truncation');
  assert.equal(marker.classList.contains('hidden'), false);
  assert.match(marker.textContent, /12 lines omitted/);
});

test('chunks that arrive before the tool row mounts are retained and painted after mount', () => {
  // The tool_use render is async — an early chunk must not
  // be lost just because .tool-call-block does not exist yet.
  const dom = new JSDOM('<div id="chatTimeline"></div>');
  const doc = dom.window.document;
  const timeline = doc.getElementById('chatTimeline');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  assert.equal(
    tail.appendChunk(chunkPayload('call-early', [{ stream: 'stdout', text: 'first burst' }])),
    false
  );

  const row = doc.createElement('div');
  row.className = 'chat-row';
  row.innerHTML = '<div class="tool-call-block" data-call-id="call-early" data-tool-status="running"></div>';
  timeline.appendChild(row);

  tail.appendChunk(chunkPayload('call-early', [{ stream: 'stdout', text: 'second burst' }]));
  const text = timeline.querySelector('.tool-live-output-text').textContent;
  assert.equal(text, 'first burst\nsecond burst');
});

test('one pre-mount chunk paints as soon as its tool row mounts', async (t) => {
  const dom = new JSDOM('<div id="chatTimeline"></div>');
  const doc = dom.window.document;
  const timeline = doc.getElementById('chatTimeline');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });
  t.after(() => {
    tail.reset();
    dom.window.close();
  });

  assert.equal(
    tail.appendChunk(chunkPayload('call-once', [{ stream: 'stdout', text: 'only burst' }])),
    false
  );
  const row = doc.createElement('div');
  row.innerHTML = '<div class="tool-call-block" data-call-id="call-once" data-tool-status="running"></div>';
  timeline.appendChild(row);
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

  assert.equal(timeline.querySelector('.tool-live-output-text')?.textContent, 'only burst');
});

test('partial snapshots render into a replaceable slot and clear when gone', () => {
  const { timeline, block } = makeTimeline('call-partial');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  tail.appendChunk({ callId: 'call-partial', lines: [], partial: 'progress 42%' });
  const partialNode = block.querySelector('.tool-live-output-partial');
  assert.equal(partialNode.classList.contains('hidden'), false);
  assert.equal(partialNode.textContent, 'progress 42%');

  tail.appendChunk({ callId: 'call-partial', lines: [{ stream: 'stdout', text: 'progress 100%' }], partial: '' });
  assert.equal(partialNode.classList.contains('hidden'), true);
  assert.equal(partialNode.textContent, '');
  assert.equal(block.querySelector('.tool-live-output-text').textContent, 'progress 100%');
});

test('retained tails are bounded: the oldest call is evicted past the cap', () => {
  // Interrupted turns never settle — the map must not grow
  // without bound across repeated cancelled commands.
  const dom = new JSDOM('<div id="chatTimeline"></div>');
  const timeline = dom.window.document.getElementById('chatTimeline');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline, maxTrackedCalls: 2 });

  tail.appendChunk(chunkPayload('call-a', [{ stream: 'stdout', text: 'a' }]));
  tail.appendChunk(chunkPayload('call-b', [{ stream: 'stdout', text: 'b' }]));
  tail.appendChunk(chunkPayload('call-c', [{ stream: 'stdout', text: 'c' }]));

  // call-a was evicted: mounting its row now starts from an empty tail.
  const row = dom.window.document.createElement('div');
  row.innerHTML = '<div class="tool-call-block" data-call-id="call-a" data-tool-status="running"></div>';
  timeline.appendChild(row);
  tail.appendChunk(chunkPayload('call-a', [{ stream: 'stdout', text: 'fresh' }]));
  assert.equal(timeline.querySelector('.tool-live-output-text').textContent, 'fresh');
});

test('chunks for a settled row are dropped', () => {
  const { timeline, block } = makeTimeline('call-5', { status: 'completed' });
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  const accepted = tail.appendChunk(chunkPayload('call-5', [{ stream: 'stdout', text: 'late' }]));

  assert.equal(accepted, false);
  assert.equal(block.querySelector('[data-tool-live-output]'), null);
});

test('chunks with no matching tool block are dropped without error', () => {
  const { timeline } = makeTimeline('call-6');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  assert.equal(
    tail.appendChunk(chunkPayload('call-other', [{ stream: 'stdout', text: 'x' }])),
    false
  );
});

test('settle removes the pane and forgets the retained tail', () => {
  const { timeline, block } = makeTimeline('call-7');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });

  tail.appendChunk(chunkPayload('call-7', [{ stream: 'stdout', text: 'running output' }]));
  assert.ok(block.querySelector('[data-tool-live-output]'));

  tail.settle('call-7');
  assert.equal(block.querySelector('[data-tool-live-output]'), null);

  // A late chunk after settle would recreate the pane only if the row still
  // reads as running — flip the status the way a settled render does and
  // assert the straggler is dropped.
  block.setAttribute('data-tool-status', 'completed');
  assert.equal(
    tail.appendChunk(chunkPayload('call-7', [{ stream: 'stdout', text: 'straggler' }])),
    false
  );
});

test('handleToolOutputChunk patches only the current session and never throws', async () => {
  const applied = [];
  const handlers = createStreamToolHandlers({
    state: { pendingToolApprovals: new Map(), toolCallsByStream: new Map() },
    isCurrentSession: (sessionId) => sessionId === 'session-visible',
    applyToolLiveOutputChunk: (payload) => applied.push(payload.callId),
  });

  const foreign = await handlers.handleToolOutputChunk({
    sessionId: 'session-hidden',
    callId: 'call-a',
    lines: [{ stream: 'stdout', text: 'x' }],
  });
  assert.deepEqual(foreign, { buffered: false, terminal: false });
  assert.deepEqual(applied, []);

  const visible = await handlers.handleToolOutputChunk({
    sessionId: 'session-visible',
    callId: 'call-b',
    lines: [{ stream: 'stdout', text: 'y' }],
  });
  assert.deepEqual(visible, { buffered: false, terminal: false });
  assert.deepEqual(applied, ['call-b']);
});

test('workspace waits reach the visible chat before the tool row exists', () => {
  const notices = [];
  const { timeline, block } = makeTimeline('call-1');
  let visible = false;
  const tail = createToolLiveTail({ getChatTimeline: () => visible ? timeline : null });
  const partial = 'jenny-notice:' + JSON.stringify({ code: 'workspace_busy_waiting', params: { tool: 'edit_file' } });
  const chunk = chunkPayload('call-1', [], { sequence: 0, toolName: 'edit_file', partial });
  tail.appendChunk(chunk, (text) => notices.push(text));
  assert.deepEqual(notices, ['Waiting for another chat to finish a command in this folder.']);
  visible = true;
  tail.appendChunk(chunk);
  assert.equal(block.querySelector('.tool-live-output-partial').textContent, notices[0]);
  tail.appendChunk({ ...chunk, sequence: 1 });
  assert.equal(block.querySelector('.tool-live-output-partial').textContent, partial);
});

test('a throwing live-tail callback does not break the chunk handler', async () => {
  const handlers = createStreamToolHandlers({
    state: { pendingToolApprovals: new Map(), toolCallsByStream: new Map() },
    isCurrentSession: () => true,
    applyToolLiveOutputChunk: () => {
      throw new Error('tail died');
    },
  });

  const result = await handlers.handleToolOutputChunk({
    sessionId: 'session-visible',
    callId: 'call-c',
    lines: [{ stream: 'stdout', text: 'z' }],
  });
  assert.deepEqual(result, { buffered: false, terminal: false });
});

test('steady chunks reuse the cached row, append to one text node and never wake the reconcile', async () => {
  const { dom, timeline, block } = makeTimeline('call-perf');
  const tail = createToolLiveTail({ getChatTimeline: () => timeline });
  tail.appendChunk(chunkPayload('call-perf', [{ stream: 'stdout', text: 'one' }]));
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  const textNode = block.querySelector('.tool-live-output-text').firstChild;

  let timelineQueries = 0;
  const original = timeline.querySelectorAll.bind(timeline);
  timeline.querySelectorAll = (selector) => { timelineQueries += 1; return original(selector); };
  tail.appendChunk(chunkPayload('call-perf', [{ stream: 'stdout', text: 'two' }]));
  tail.appendChunk(chunkPayload('call-perf', [{ stream: 'stderr', text: 'three' }]));
  // Let the MutationObserver deliver the pane writes.
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

  assert.equal(timelineQueries, 0, 'no timeline-wide lookup per chunk, and the own-pane writes skip the reconcile');
  const pre = block.querySelector('.tool-live-output-text');
  assert.equal(pre.firstChild, textNode, 'the text grows in place');
  assert.equal(pre.childNodes.length, 1);
  assert.equal(pre.textContent, 'one\ntwo\n! three');

  // A render that replaces the row drops the cache: the next chunk finds the new row.
  block.outerHTML = '<div class="tool-call-block" data-call-id="call-perf" data-tool-status="running"></div>';
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  tail.appendChunk(chunkPayload('call-perf', [{ stream: 'stdout', text: 'four' }]));
  assert.equal(timeline.querySelector('.tool-live-output-text').textContent, 'one\ntwo\n! three\nfour');
});

// Debt C5 (owner decision 2026-12-12): streaming command output repaints at most once per animation frame.
function makeFrameQueue() {
  const queue = new Map();
  let next = 1;
  const api = {
    requested: 0,
    cancelled: 0,
    requestFrame(callback) { api.requested += 1; const id = next++; queue.set(id, callback); return id; },
    cancelFrame(id) { if (queue.delete(id)) api.cancelled += 1; },
    pending: () => queue.size,
    run() { const callbacks = [...queue.values()]; queue.clear(); callbacks.forEach((callback) => callback()); },
  };
  return api;
}

function watchTimeline(dom, timeline) {
  const observer = new dom.window.MutationObserver(() => {});
  observer.observe(timeline, { childList: true, characterData: true, subtree: true, attributes: true });
  return observer;
}

function lineChunk(text) {
  return [{ stream: 'stdout', text }];
}

test('many chunks inside one frame write the DOM once, and the text matches the unbatched result', () => {
  const { dom, timeline, block } = makeTimeline('call-frame');
  const frames = makeFrameQueue();
  const tail = createToolLiveTail({ getChatTimeline: () => timeline, requestFrame: frames.requestFrame, cancelFrame: frames.cancelFrame });
  const observer = watchTimeline(dom, timeline);

  for (let i = 0; i < 25; i += 1) tail.appendChunk(chunkPayload('call-frame', lineChunk(`first-${i}`)));
  assert.equal(frames.requested, 1, 'one frame requested for the whole burst');
  assert.equal(observer.takeRecords().length, 0, 'no DOM write before the frame');

  frames.run();
  const text = block.querySelector('.tool-live-output-text');
  assert.equal(text.textContent, Array.from({ length: 25 }, (_, i) => `first-${i}`).join('\n'));
  observer.takeRecords();

  for (let i = 0; i < 25; i += 1) tail.appendChunk(chunkPayload('call-frame', lineChunk(`second-${i}`)));
  assert.equal(frames.requested, 2, 'the next burst asks for one more frame');
  assert.equal(observer.takeRecords().length, 0, 'still no DOM write before the second frame');
  frames.run();
  const writes = observer.takeRecords().filter((record) => record.type === 'characterData');
  assert.equal(writes.length, 1, 'the second burst is one text append');
  assert.equal(text.textContent.split('\n').length, 50);
  assert.equal(text.textContent.endsWith('second-24'), true);
  assert.equal(frames.pending(), 0, 'no frame loop keeps running');
});

test('flush paints pending output at once and cancels the frame; dispose does the same', () => {
  const { timeline, block } = makeTimeline('call-flush');
  const frames = makeFrameQueue();
  const tail = createToolLiveTail({ getChatTimeline: () => timeline, requestFrame: frames.requestFrame, cancelFrame: frames.cancelFrame });

  tail.appendChunk(chunkPayload('call-flush', lineChunk('a')));
  tail.appendChunk(chunkPayload('call-flush', lineChunk('b')));
  assert.equal(block.querySelector('[data-tool-live-output]'), null, 'nothing painted before the frame');
  tail.flush();
  assert.equal(block.querySelector('.tool-live-output-text').textContent, 'a\nb');
  assert.equal(frames.pending(), 0);
  assert.equal(frames.cancelled, 1);

  tail.appendChunk(chunkPayload('call-flush', lineChunk('c')));
  tail.dispose();
  assert.equal(block.querySelector('.tool-live-output-text').textContent, 'a\nb\nc', 'dispose writes what is pending');
  assert.equal(frames.pending(), 0);
});

test('settling the call drops the pending frame instead of painting a pane that is removed', () => {
  const { timeline, block } = makeTimeline('call-settle');
  const frames = makeFrameQueue();
  const tail = createToolLiveTail({ getChatTimeline: () => timeline, requestFrame: frames.requestFrame, cancelFrame: frames.cancelFrame });

  tail.appendChunk(chunkPayload('call-settle', lineChunk('a')));
  tail.settle({ callId: 'call-settle' });
  assert.equal(frames.pending(), 0, 'no frame left after the stream ended');
  frames.run();
  assert.equal(block.querySelector('[data-tool-live-output]'), null);

  tail.appendChunk(chunkPayload('call-settle', lineChunk('b')));
  tail.settleStream('');
  tail.reset();
  assert.equal(frames.pending(), 0);
});

test('a hidden session or a row that is gone never keeps a frame loop alive', () => {
  const { timeline, block } = makeTimeline('call-hidden');
  const frames = makeFrameQueue();
  let visible = false;
  const tail = createToolLiveTail({
    getChatTimeline: () => timeline,
    isSessionVisible: () => visible,
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
  });

  assert.equal(tail.appendChunk({ sessionId: 's1', callId: 'call-hidden', lines: lineChunk('a') }), false);
  assert.equal(frames.requested, 0, 'a hidden view asks for no frame');

  visible = true;
  tail.appendChunk({ sessionId: 's1', callId: 'call-hidden', lines: lineChunk('b') });
  block.setAttribute('data-tool-status', 'done'); // the row settled before the frame ran
  frames.run();
  assert.equal(block.querySelector('[data-tool-live-output]'), null);
  assert.equal(frames.requested, 1, 'the empty frame did not request another');
  assert.equal(frames.pending(), 0);
});
