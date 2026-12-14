'use strict';

// Release-compat upgrade proof for Row 235 W2.1 (SessionShadowStore retirement):
// a profile holding both the canonical session store and a stale
// session-shadow.json / session-shadow/ directory opens every canonical session
// cleanly without touching the stale shadow files, leaving them for the
// data-lifecycle cleanup service and storage-usage registry (S4).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const { categoryForUserDataChild } = require('../../services/data-lifecycle/storage-usage-registry');
const {
  cleanupTrackedResources,
  createTrackedTempDir,
} = require('../helpers/resource-cleanup');

const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'userdata-v30-current');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('release-compat: profile with canonical store plus stale session-shadow.json opens every session and leaves shadow files for cleanup', () => {
  const userDataPath = createTrackedTempDir('jenny-shadow-retired-compat-');
  const sessionsDir = path.join(userDataPath, 'sessions');
  fs.cpSync(path.join(FIXTURE_ROOT, 'sessions'), sessionsDir, { recursive: true });

  // Seed legacy monolithic session-shadow.json AND split session-shadow/ dir.
  const staleShadowFile = path.join(userDataPath, 'session-shadow.json');
  const staleShadowDir = path.join(userDataPath, 'session-shadow');
  fs.mkdirSync(staleShadowDir, { recursive: true });
  const staleShadowPayload = JSON.stringify({
    schema_version: 9,
    sessions: {
      sess_stale_shadow: { id: 'sess_stale_shadow', title: 'Stale Shadow', messages: [] },
    },
  });
  fs.writeFileSync(staleShadowFile, staleShadowPayload, 'utf8');
  fs.writeFileSync(path.join(staleShadowDir, '_index.json'), staleShadowPayload, 'utf8');

  const logs = [];
  const store = new ElectronSessionStore(path.join(userDataPath, 'sessions.json'), {
    logger: (level, event, details) => logs.push({ level, event, details }),
  });
  try {
    const ids = store.getSessionIds();
    assert.ok(ids.length > 0, 'canonical sessions must open');
    for (const id of ids) {
      const session = store.getSession(id);
      assert.ok(session, `canonical session ${id} must load`);
      assert.ok(Array.isArray(session.messages));
    }
    assert.equal(
      logs.filter((entry) => entry.level === 'ERROR').length,
      0,
      `unexpected ERROR logs: ${JSON.stringify(logs)}`,
    );
    // Stale shadow artifacts are untouched at startup and still tracked for cleanup.
    assert.equal(fs.readFileSync(staleShadowFile, 'utf8'), staleShadowPayload);
    assert.equal(fs.existsSync(path.join(staleShadowDir, '_index.json')), true);
    assert.equal(categoryForUserDataChild('session-shadow.json'), 'chats');
    assert.equal(categoryForUserDataChild('session-shadow'), 'chats');
  } finally {
    store.dispose();
  }
});
