'use strict';

// new-test-file: the second half of tests/timeline-reference-behaviours.test.js. Recording all 24
// chats in one process takes 25 s on a free machine and over 60 s on a busy one, which is the safe
// runner's budget for a single file.

const { DISTURBED_TURNS } = require('./helpers/timeline-reference-scenarios');
const { testSavedTraces } = require('./helpers/timeline-reference-trace-tests');

testSavedTraces(DISTURBED_TURNS.map((scenario) => scenario.id));
