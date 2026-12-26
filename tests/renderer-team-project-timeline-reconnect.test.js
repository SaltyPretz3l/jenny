'use strict';

// new-test-file: row 249 Step 3, the Team running turn across a reconnect snapshot and saved segments landing:
// savedTextEnd is whitespace- and repeat-safe, and streamAfter takes reasoning and running-step updates even when the
// snapshot's words are no longer than the held ones. renderer-team-project-timeline.test.js is near the 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const timeline = require('../renderer/team/renderer-team-project-timeline');

const { applyStream, streamAfter, projectStream, savedTextEnd, liveWords } = timeline;
const seg = (content, extra = {}) => ({ id: 'seg_' + content.length, role: 'assistant', kind: '', content, ...extra });
const ev = (type, extra = {}) => ({ stream_id: 's1', event: { type, ...extra } });
const running = (projection) => ({ active_turn: { stream_id: 's1', status: 'running' }, live_projection: { stream_id: 's1', ...projection } });
const held = () => applyStream(applyStream(null, ev('started'), 10), ev('delta', { content: 'Hello there' }), 20);

test('savedTextEnd: a saved segment whose whitespace differs from the live words still covers them once', () => {
  const words = 'Let me  look.\nThe file\tsays hello. And more';
  assert.equal(words.slice(savedTextEnd(words, [seg('Let me look. The file says hello.')])), ' And more',
    'the host joined the words with single spaces: the tail is only what follows');
  assert.equal(words.slice(savedTextEnd(words, [seg('Let me look.'), seg('The   file says hello.')])), ' And more', 'two segments, each re-spaced');
  assert.equal(savedTextEnd('Let melook.', [seg('Let me look.')]), 0, 'a space the words lack is no match');
});

test('savedTextEnd: a repeated segment covers its next occurrence, never swallows the tail or one already covered', () => {
  const words = 'Done.\n\nDone.\n\nNext step';
  assert.equal(words.slice(savedTextEnd(words, [seg('Done.')])).trim(), 'Done.\n\nNext step', 'one saved Done. covers the first only');
  assert.equal(words.slice(savedTextEnd(words, [seg('Done.'), seg('Done.')])).trim(), 'Next step', 'two cover both');
  const tail = liveWords('', words, [seg('Done.', { id: 'a1' }), seg('Done.', { id: 'a2' })]);
  assert.equal(tail, 'Next step', 'the live tail shows the unsaved words exactly once');
});

test('savedTextEnd: a saved segment replaces its live counterpart once, with no lost or doubled words', () => {
  let stream = held();
  stream = applyStream(stream, ev('delta', { content: '. Reading  the file.' }), 30);
  const saved = [seg('Hello there. Reading the file.')];
  assert.equal(stream.text.slice(savedTextEnd(stream.text, saved)), '');
  stream = applyStream(stream, ev('delta', { content: ' It says hi.' }), 40);
  assert.equal(stream.text.slice(savedTextEnd(stream.text, saved)).trim(), 'It says hi.');
});

test('streamAfter: a snapshot with no new words still brings its reasoning and the running step', () => {
  const h = held();
  const r = streamAfter(h, running({ assistant_text: 'Hel', reasoning: [{ id: 'r1', text: 'Checking the file' }] }), 30, false);
  assert.notEqual(r, h);
  assert.equal(r.text, 'Hello there', 'the held words stay: they are longer');
  assert.deepEqual(r.reasoning, [{ id: 'r1', text: 'Checking the file' }], 'the missed reasoning is taken');
  assert.deepEqual([r.reasonedAt, r.reasonLastAt, r.startedAt, r.textAt], [30, 30, 10, 20]);
  const grown = streamAfter(r, running({ assistant_text: 'Hello there', reasoning: [{ id: 'r1', text: 'Checking the file again' }] }), 40, false);
  assert.equal(grown.reasoning[0].text, 'Checking the file again', 'an entry the snapshot holds more of grows');
  const stale = streamAfter(grown, running({ assistant_text: '', reasoning: [{ id: 'r1', text: 'Checking' }] }), 50, false);
  assert.equal(stale, grown, 'a snapshot behind the events changes nothing');
  const step = streamAfter(h, running({ assistant_text: 'Hello', thinking_status: 'Running read_file', tool_name: 'read_file' }), 60, false);
  assert.equal(step.status, 'Running read_file', 'the status line');
  assert.deepEqual(step.tools, [], 'a projection\'s tool_name adds no tool: an id-less tool could never be settled');
  assert.equal(streamAfter(step, running({ assistant_text: 'Hello', thinking_status: 'Running read_file', tool_name: 'read_file' }), 70, false), step,
    'the same running step again: no change');
  assert.equal(projectStream(running({ assistant_text: 'Hi', tool_name: 'read_file' }), 90).tools.length, 0, 'no tool from a cold projection either');
});

test('streamAfter: a one-word thinking status survives a reconnect, from thinking_status and from the host\'s status', () => {
  const h = held();
  // The host's live projection `status` is the last thinking_status text (server/backend-events.js), so a word like Running is a real step.
  for (const field of ['thinking_status', 'status']) {
    const r = streamAfter(h, running({ assistant_text: 'Hello', [field]: 'Running' }), 60, false);
    assert.equal(r.status, 'Running', field + ': the one-word status line');
    assert.equal(projectStream(running({ [field]: 'Complete' }), 70).status, 'Complete', field + ': any word, none is filtered');
  }
});

// The whitespace-tolerant walk the fast path sits in front of: the reference the new coveredTo must equal on every input.
function referenceEnd(text, saved) {
  const SPACE = /\s/;
  const covered = (words, from, s) => {
    let i = from;
    while (i < words.length && SPACE.test(words[i])) i += 1;
    for (let j = 0; j < s.length;) {
      if (i >= words.length) return words.length;
      if (SPACE.test(s[j])) {
        if (!SPACE.test(words[i])) return -1;
        while (j < s.length && SPACE.test(s[j])) j += 1;
        while (i < words.length && SPACE.test(words[i])) i += 1;
      } else if (s[j] !== words[i]) return -1;
      else { i += 1; j += 1; }
    }
    return i;
  };
  let end = 0;
  for (const m of saved) {
    const to = covered(text, end, m.content.trim());
    if (to >= 0) end = to;
  }
  return end;
}

test('savedTextEnd: the native fast path gives the same end as the whitespace-tolerant walk on a fixed table', () => {
  const table = [
    ['Hello world. More', ['Hello world.'], 12],
    ['Let me  look.\nThe file\tsays hello. And more', ['Let me look. The file says hello.'], 34],
    ['Done.\n\nDone.\n\nNext step', ['Done.', 'Done.'], 12],
    ['ok ok', ['ok', 'ok'], 5],
    ['Hello wor', ['Hello world. More'], 9],
    ['Hello', ['Hello world.'], 5],
    ['Fresh start text', ['Old text before a reset'], 0],
    ['  lead space then words', ['lead space'], 12],
    ['Hello\n\n  world', ['Hello world'], 14],
    ['', ['anything'], 0],
    ['abc', [], 0],
    ['Hello world', ['Hello world'], 11],
    ['ab cd', ['ab', 'cd', 'ab'], 5],
  ];
  for (const [words, segs, expected] of table) {
    const saved = segs.map((content, n) => seg(content, { id: 'm' + n }));
    assert.equal(savedTextEnd(words, saved), referenceEnd(words, saved), JSON.stringify([words, segs]));
    assert.equal(savedTextEnd(words, saved), expected, 'the known end of ' + JSON.stringify([words, segs]));
  }
});

test('the running line counts from the turn\u2019s start when the host sends it, not from the reconnect', () => {
  const start = Date.UTC(2026, 11, 23, 14, 0, 0);
  const snapshot = (turn) => ({ active_turn: { stream_id: 's1', status: 'running', ...turn }, live_projection: { stream_id: 's1', assistant_text: 'alpha' } });
  const elapsed = (turn) => timeline.chipState({ turn: { status: 'running' }, stream: projectStream(snapshot(turn), start + 40_000), now: start + 41_000 }).elapsed;
  assert.equal(elapsed({ started_at: new Date(start).toISOString() }), '41s');
  assert.equal(elapsed({}), '1s', 'a host that sends none');
  assert.equal(elapsed({ started_at: new Date(start + 90_000).toISOString() }), '1s', 'a host clock ahead of this PC');
});
