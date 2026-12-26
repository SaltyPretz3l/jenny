'use strict';

// The saved files of the timeline reference. It loads no recorder, so a test can read the traces cheaply.

const fs = require('node:fs');
const path = require('node:path');

const FOLDER = path.resolve(__dirname, '../fixtures/timeline-reference');
const TRACE_DIR = path.join(FOLDER, 'traces');
const CORPUS_ID = 'corpus-stored';

const tracePath = (id) => path.join(TRACE_DIR, `${id}.json`);
const readTrace = (id) => (fs.existsSync(tracePath(id)) ? fs.readFileSync(tracePath(id), 'utf8') : '');
const savedTraceIds = () => fs.readdirSync(TRACE_DIR).map((file) => path.basename(file, '.json')).sort();
const readDifferences = () => JSON.parse(fs.readFileSync(path.join(FOLDER, 'differences.json'), 'utf8'));

// Every payload `type` the page received in the saved recordings.
const observedStreamTypes = new Set(savedTraceIds().filter((id) => id !== CORPUS_ID)
  .flatMap((id) => JSON.parse(readTrace(id)).payloads.map((payload) => payload.type)));

module.exports = { CORPUS_ID, TRACE_DIR, observedStreamTypes, readDifferences, readTrace, savedTraceIds, tracePath };
