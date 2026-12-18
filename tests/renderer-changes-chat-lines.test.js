'use strict';

// new-test-file: the This chat line opener is a new module (row 206 C39)

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const actionButton = require('../renderer/inventory/action-button');
const fileDiffView = require('../renderer/chat/renderer-file-diff-view');
const { createChatLines } = require('../renderer/features/renderer-changes-chat-lines');

const HASH = `sha256:${'AB'.repeat(32)}`;
const HASH_LOWER = HASH.toLowerCase();
const settle = async () => { for (let pass = 0; pass < 4; pass += 1) await new Promise((resolve) => setImmediate(resolve)); };

// Two hunks with a 6-line gap between them and a tail below the last: 20 old lines, 21 new lines.
function makeChange(overrides = {}) {
  return {
    changeId: 'c1', turnId: 't2', fileKey: 'src/a.js', path: 'src/a.js', afterHash: HASH, hashKind: 'diff_input_text',
    hunks: [
      { oldStart: 2, oldLines: 2, newStart: 2, newLines: 3, lines: [' keep', '-old', '+new', '+extra'] },
      { oldStart: 10, oldLines: 2, newStart: 11, newLines: 2, lines: [' keep2', '-old2', '+new2'] },
    ],
    ...overrides,
  };
}
const historyFor = (...turns) => ({ turns: turns.map(([turnId, ...paths]) => ({ turnId, files: paths.map((path) => ({ path })) })) });

function setup({ answer, session = 's1' } = {}) {
  const calls = [];
  const state = { session, changes: 0, logs: [], answer };
  const bridge = {
    getFileRange: async (request) => {
      calls.push(request);
      if (typeof state.answer === 'function') return state.answer(request);
      return state.answer;
    },
  };
  const lines = createChatLines({
    getBridge: () => state.bridge === undefined ? bridge : state.bridge,
    getSessionId: () => state.session,
    escapeHtml: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    actionButton,
    fileDiffView,
    codeHighlight: null,
    log: (...args) => state.logs.push(args),
    onChange: () => { state.changes += 1; },
  });
  return { lines, calls, state };
}

const parse = (html) => new JSDOM(`<!doctype html><body><div class="changes-detail-diff">${html}</div></body>`).window.document;
const history = historyFor(['t2', 'src/a.js'], ['t1', 'src/a.js']);

test('the chat\'s last write probes once with the after_hash form, then draws gap buttons', async () => {
  const { lines, calls, state } = setup({ answer: { ok: true, start_line: 1, lines: ['x'], total_lines: 30, after_hash: HASH_LOWER } });
  const change = makeChange();
  assert.equal(lines.renderBody(change, history), null, 'today\'s output while the probe is in flight');
  assert.equal(lines.renderBody(change, history), null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    schema_version: 1, session_id: 's1', path: 'src/a.js', scope: 'working_tree', start_line: 1, line_count: 1,
    after_hash: HASH_LOWER, hash_kind: 'diff_input_text',
  });
  await settle();
  assert.equal(state.changes, 1);
  const result = lines.renderBody(change, history);
  assert.equal(typeof result.html, 'string');
  const doc = parse(result.html);
  const buttons = Array.from(doc.querySelectorAll('[data-changes-gap]'));
  // Line 1 above the first hunk, new lines 5..10 between the hunks, and the tail 13..30 (total 30).
  assert.deepEqual(buttons.map((button) => button.getAttribute('data-changes-gap')), ['1-1', '5-10', '13-30']);
  assert.ok(buttons[2].hasAttribute('data-changes-gap-tail'));
  assert.equal(calls.length, 1, 'one probe only');
});

test('hash kinds: an empty kind and diff_input_text ask for diff_input_text, raw_bytes stays', async () => {
  for (const [hashKind, expected] of [['', 'diff_input_text'], ['diff_input_text', 'diff_input_text'], ['raw_bytes', 'raw_bytes']]) {
    const { lines, calls } = setup({ answer: { ok: false, reason: 'not_changed' } });
    lines.renderBody(makeChange({ hashKind }), history);
    assert.equal(calls[0].hash_kind, expected);
    await settle();
  }
});

test('an older change of a path, a suggestion and a bad hash never probe', () => {
  const { lines, calls } = setup({ answer: { ok: true, start_line: 1, lines: [], total_lines: 5 } });
  const older = makeChange({ turnId: 't1' });
  assert.equal(lines.renderBody(older, history), null);
  assert.equal(lines.renderBody({ path: 'src/a.js', hunks: makeChange().hunks }, history), null, 'suggestion shape');
  assert.equal(lines.renderBody(makeChange({ afterHash: null }), history), null);
  assert.equal(lines.renderBody(makeChange({ afterHash: 'sha256:abc' }), history), null);
  assert.equal(lines.renderBody(makeChange({ hunks: [] }), history), null);
  assert.equal(lines.renderBody(makeChange(), historyFor(['t3', 'src/a.js'], ['t2', 'src/a.js'])), null, 'a newer turn wrote the file');
  assert.equal(calls.length, 0);
});

test('without a bridge or getFileRange nothing is probed', () => {
  const { lines, calls, state } = setup({ answer: null });
  state.bridge = null;
  assert.equal(lines.renderBody(makeChange(), history), null);
  state.bridge = {};
  assert.equal(lines.renderBody(makeChange(), history), null);
  assert.equal(calls.length, 0);
});

test('file_changed becomes the changed outcome; other refusals and throws stay null with no second probe', async () => {
  const changed = setup({ answer: { ok: false, reason: 'file_changed' } });
  changed.lines.renderBody(makeChange(), history);
  await settle();
  assert.deepEqual(changed.lines.renderBody(makeChange(), history), { gapReason: 'This file changed after the chat.' });
  assert.equal(changed.state.changes, 1);

  for (const answer of [{ ok: false, reason: 'not_in_git' }, { ok: true, start_line: 1, lines: [], total_lines: 'many' }, null, 'junk']) {
    const refused = setup({ answer });
    refused.lines.renderBody(makeChange(), history);
    await settle();
    assert.equal(refused.lines.renderBody(makeChange(), history), null);
    assert.equal(refused.calls.length, 1, 'no retry loop');
  }

  const thrown = setup({ answer: () => { throw new Error(`boom ${'x'.repeat(400)} /secret/path.js`); } });
  thrown.lines.renderBody(makeChange(), history);
  await settle();
  assert.equal(thrown.lines.renderBody(makeChange(), history), null);
  assert.equal(thrown.calls.length, 1);
  assert.equal(thrown.state.logs.length, 1);
  assert.equal(thrown.state.logs[0][0], 'WARN');
  assert.equal(thrown.state.logs[0][1], 'changes_chat_lines.probe_failed');
  assert.ok(thrown.state.logs[0][2].reason.length <= 200);
});

test('totals that cannot hold the hunks leave today\'s output', async () => {
  // old total = 0 - 5 + 4 < 0
  const { lines } = setup({ answer: { ok: true, start_line: 1, lines: [], total_lines: 0 } });
  lines.renderBody(makeChange(), history);
  await settle();
  assert.equal(lines.renderBody(makeChange(), history), null);
});

async function readyLines(rangeAnswer) {
  let probed = false;
  const ctx = setup({
    answer: (request) => {
      if (!probed) { probed = true; return { ok: true, start_line: 1, lines: ['x'], total_lines: 30, after_hash: HASH_LOWER }; }
      return typeof rangeAnswer === 'function' ? rangeAnswer(request) : rangeAnswer;
    },
  });
  ctx.lines.renderBody(makeChange(), history);
  await settle();
  ctx.state.changes = 0;
  return ctx;
}
const click = (lines, html, selector) => {
  const doc = parse(html);
  return lines.handleClick(doc.querySelector(selector));
};

test('a gap click makes one request, ignores a second while busy, and opens the lines in place', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { lines, calls, state } = await readyLines(async (request) => {
    await gate;
    return { ok: true, start_line: request.start_line, lines: ['a', 'b', 'c', 'd', 'e', 'f'], total_lines: 30, after_hash: HASH_LOWER };
  });
  const html = lines.renderBody(makeChange(), history).html;
  assert.equal(click(lines, html, '[data-changes-gap="5-10"]'), true);
  assert.equal(state.changes, 1, 'busy redraw');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    schema_version: 1, session_id: 's1', path: 'src/a.js', scope: 'working_tree', start_line: 5, line_count: 6,
    after_hash: HASH_LOWER, hash_kind: 'diff_input_text',
  });
  const busyDoc = parse(lines.renderBody(makeChange(), history).html);
  assert.equal(busyDoc.querySelector('[data-changes-gap="5-10"]').disabled, true);
  assert.equal(click(lines, html, '[data-changes-gap="5-10"]'), true, 'handled, not requested again');
  assert.equal(calls.length, 2);
  release();
  await settle();
  assert.equal(state.changes, 2);
  const opened = parse(lines.renderBody(makeChange(), history).html);
  assert.equal(opened.querySelectorAll('[data-opened-line]').length, 6);
  assert.equal(opened.querySelector('[data-opened-line][data-new-line="5"] .diff-content').textContent, 'a');
  assert.equal(opened.querySelector('[data-changes-gap="5-10"]'), null);
  assert.ok(opened.querySelector('[data-changes-gap="13-30"]'));
});

test('a tail click asks for the first lines below the last change, capped at 400', async () => {
  const { lines, calls } = await readyLines({ ok: false, reason: 'other' });
  const html = lines.renderBody(makeChange(), history).html;
  click(lines, html, '[data-changes-gap="13-30"]');
  assert.equal(calls[1].start_line, 13);
  assert.equal(calls[1].line_count, 18);
});

test('a file_changed answer marks the gap stale; Refresh forgets and probes again', async () => {
  const { lines, calls, state } = await readyLines({ ok: false, reason: 'file_changed' });
  click(lines, lines.renderBody(makeChange(), history).html, '[data-changes-gap="5-10"]');
  await settle();
  const staleHtml = lines.renderBody(makeChange(), history).html;
  const stale = parse(staleHtml);
  assert.match(stale.querySelector('[data-changes-gap-refresh]').closest('.diff-gap').textContent, /This file changed\./);
  state.changes = 0;
  assert.equal(click(lines, staleHtml, '[data-changes-gap-refresh]'), true);
  assert.equal(state.changes, 1);
  assert.equal(calls.length, 2);
  assert.equal(lines.renderBody(makeChange(), history), null, 'probing again');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].line_count, 1);
});

test('a failed or malformed range answer marks the gap failed with Try again', async () => {
  for (const answer of [{ ok: true, start_line: 99, lines: ['a'] }, { ok: true, start_line: 5, lines: [1] }, { ok: false, reason: 'x' }, null]) {
    const { lines } = await readyLines(answer);
    click(lines, lines.renderBody(makeChange(), history).html, '[data-changes-gap="5-10"]');
    await settle();
    const doc = parse(lines.renderBody(makeChange(), history).html);
    assert.equal(doc.querySelector('button[data-changes-gap="5-10"]').textContent, 'Try again');
  }
});

test('a click outside any gap is not handled', async () => {
  const { lines } = await readyLines({ ok: false, reason: 'x' });
  lines.renderBody(makeChange(), history);
  const doc = parse('<p>hello</p>');
  assert.equal(lines.handleClick(doc.querySelector('p')), false);
});

test('a probe answer that arrives after the session changed or after reset is dropped', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const swapped = setup({ answer: async () => { await gate; return { ok: true, start_line: 1, lines: ['x'], total_lines: 30 }; } });
  swapped.lines.renderBody(makeChange(), history);
  swapped.state.session = 's2';
  release();
  await settle();
  assert.equal(swapped.state.changes, 0);
  swapped.state.session = 's1';
  assert.equal(swapped.lines.renderBody(makeChange(), history), null, 'not ready: the dropped answer left nothing behind');

  let release2;
  const gate2 = new Promise((resolve) => { release2 = resolve; });
  const reset = setup({ answer: async () => { await gate2; return { ok: true, start_line: 1, lines: ['x'], total_lines: 30 }; } });
  reset.lines.renderBody(makeChange(), history);
  reset.lines.reset();
  release2();
  await settle();
  assert.equal(reset.state.changes, 0);
});

test('a proposal renders static shared markup and never probes current disk', () => {
  const { lines, calls } = setup();
  const html = lines.renderDiff(makeChange(), history, { isProposal: true });
  assert.equal(calls.length, 0, 'proposals never probe disk');
  const doc = parse(`<div role="list">${html}</div>`);
  assert.ok(doc.querySelector('.diff-line-add'), 'shared body lines rendered');
  assert.equal(doc.querySelector('[data-changes-gap]'), null, 'no interactive disk gap button on proposal');
  assert.match(doc.querySelector('.diff-gap').getAttribute('title'), /Proposed edit/);
});
