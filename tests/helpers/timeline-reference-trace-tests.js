'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { firstTraceDifference } = require('./timeline-reference-compare');
const { readTrace } = require('./timeline-reference-files');
const { recordById, serializeTrace } = require('./timeline-reference-traces');

// One test per scenario: what today's code does is, byte for byte, the saved trace.
function testSavedTraces(ids) {
  for (const id of ids) {
    test(`${id} records the same trace as the saved one`, async () => {
      const saved = readTrace(id);
      assert.ok(saved, `${id} has a saved trace`);
      const recorded = serializeTrace(await recordById(id));
      if (saved !== recorded) {
        assert.fail(`${id}: ${firstTraceDifference(JSON.parse(saved), JSON.parse(recorded)) || 'only the file format differs'}`);
      }
    });
  }
}

module.exports = { testSavedTraces };
