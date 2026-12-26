'use strict';

// Records any trace of the timeline reference by its id: a scenario, or the stored rows of the replay corpus.

const fs = require('node:fs');
const path = require('node:path');

const { CORPUS_ID } = require('./timeline-reference-files');
const { createNormalizer, digestLongText } = require('./timeline-reference-normalize');
const { recordScenario } = require('./timeline-reference-recorder');
const { projectStored } = require('./timeline-reference-rows');
const { SCENARIOS } = require('./timeline-reference-scenarios');

const CORPUS_DIR = path.resolve(__dirname, '../fixtures/timeline-replay');

const serializeTrace = (recording) => `${JSON.stringify(recording, null, 2)}\n`;

// What each saved session of the replay corpus shows when it is opened, with the production options.
function recordCorpusStored() {
  const sessions = fs.readdirSync(CORPUS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(CORPUS_DIR, entry.name, 'session.json')))
    .map((entry) => entry.name).sort();
  return Object.fromEntries(sessions.map((name) => {
    const messages = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, name, 'session.json'), 'utf8'));
    return [name, digestLongText(createNormalizer()({ rows: projectStored({ id: name, messages }) }))];
  }));
}

const recordingIds = () => [...SCENARIOS.map((scenario) => scenario.id), CORPUS_ID];

async function recordById(id) {
  if (id === CORPUS_ID) return recordCorpusStored();
  const scenario = SCENARIOS.find((entry) => entry.id === id);
  if (!scenario) throw new Error(`No timeline reference scenario is called "${id}".`);
  return recordScenario(scenario);
}

module.exports = { recordById, recordingIds, serializeTrace };
