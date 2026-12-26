'use strict';

// new-test-file: no other test records one chat as four references (live, terminal, stored,
// reopened) through the real main-process stream code, bridge and page.
//
// Holds today's chat timeline to tests/fixtures/timeline-reference/. When a change is meant, run
// `node scripts/dev/record-timeline-reference.js` and read the diff. The recordings of disturbed turns
// are in tests/timeline-reference-disturbed-turns.test.js; the comparisons below read the saved traces,
// which both files prove to be what the code does.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { compareRecording, describeDifference, matchDifferences } = require('./helpers/timeline-reference-compare');
const { COMPLETED_TURNS, SCENARIOS } = require('./helpers/timeline-reference-scenarios');
const { testSavedTraces } = require('./helpers/timeline-reference-trace-tests');
const { CORPUS_ID, observedStreamTypes, readDifferences, readTrace, savedTraceIds } = require('./helpers/timeline-reference-files');
const { recordingIds } = require('./helpers/timeline-reference-traces');

const CLASSES = new Set(['expected', 'keep', 'suspected-bug']);
const loadRecording = (id) => JSON.parse(readTrace(id));

test('every difference between the references is listed once, and every listed one exists', () => {
  const { version, differences } = readDifferences();
  assert.equal(version, 1);
  const found = SCENARIOS.flatMap(({ id }) => compareRecording(id, loadRecording(id)));
  const { unlisted, ambiguous, unused } = matchDifferences(differences, found);
  assert.equal(unlisted.length, 0, `${unlisted.length} unlisted differences:\n${unlisted.map(describeDifference).join('\n')}`);
  assert.deepEqual(ambiguous, [], 'a difference matches more than one entry');
  assert.deepEqual(unused, [], 'entries no recording shows');
  assert.equal(new Set(differences.map((entry) => entry.id)).size, differences.length, 'entry ids are unique');
  for (const entry of differences) {
    assert.ok(CLASSES.has(entry.class) && entry.why, `${entry.id} has a known class and a reason`);
    for (const id of entry.scenarios === '*' ? [] : entry.scenarios) {
      assert.deepEqual(matchDifferences([entry], found.filter((difference) => difference.scenario === id)).unused, [],
        `${entry.id} exists in ${id}`);
    }
  }
});

test('a changed tool state, a dropped approval row and a swapped order are each reported as unlisted', () => {
  const { differences } = readDifferences();
  const unlistedAfter = (change) => {
    const copy = loadRecording('approval-allowed');
    change(copy.stored.rows);
    return matchDifferences(differences, compareRecording('approval-allowed', copy)).unlisted
      .map(({ between, kind, field }) => `${between.join('->')} ${kind} ${field}`);
  };
  const indexOf = (rows, kind) => rows.findIndex((row) => row.kind === kind);

  assert.deepEqual(unlistedAfter(() => {}), []);
  assert.deepEqual(unlistedAfter((rows) => { rows[indexOf(rows, 'tool_call')].status = 'errored'; }),
    ['terminal->stored tool_call status', 'stored->reopened tool_call status']);
  assert.deepEqual(unlistedAfter((rows) => { rows.splice(indexOf(rows, 'approval_gap'), 1); }),
    ['terminal->stored approval_gap missing', 'stored->reopened approval_gap added']);
  assert.deepEqual(unlistedAfter((rows) => {
    const at = indexOf(rows, 'tool_call');
    [rows[at - 1], rows[at]] = [rows[at], rows[at - 1]];
  }), ['terminal->stored assistant_text order', 'stored->reopened tool_call order']);
});

test('the saved traces are the scenarios, and name the payload types the page received', () => {
  assert.deepEqual(savedTraceIds(), recordingIds().sort());
  for (const type of ['started', 'delta', 'tool_use', 'tool_result', 'complete', 'error']) {
    assert.ok(observedStreamTypes.has(type), `${type} was seen`);
  }
});

testSavedTraces([...COMPLETED_TURNS.map((scenario) => scenario.id), CORPUS_ID]);
