const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const {
  cleanupTrackedResources,
  trackDirectory,
} = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('session store setSessionPreferences with sparse input preserves unmentioned fields', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-userdata-session-sparse-'));
  trackDirectory(userDataPath);

  const store = new ElectronSessionStore(path.join(userDataPath, 'sessions.json'));
  store.createSessionWithId('sess_sparse', { title: 'Sparse preferences' });

  store.setSessionPreferences('sess_sparse', {
    preferred_model: 'gemma12b',
    reasoning_effort: 'high',
    conversation_mode: 'interactive',
  });

  store.setSessionPreferences('sess_sparse', {
    conversation_mode: 'interactive',
    pending_question_batch: null,
    interactive_sequence_state: 'idle',
    interactive_round_count: 0,
  });

  const session = store.getSession('sess_sparse');
  assert.equal(session.preferred_model, 'gemma12b');
  assert.equal(session.reasoning_effort, 'high');
  store.dispose();
});
