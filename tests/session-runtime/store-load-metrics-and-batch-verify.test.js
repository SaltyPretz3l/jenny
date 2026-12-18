'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { RuntimeStore, createRuntimeStoreIO } = require('../../services/session-runtime/store');
const { RETENTION_MS } = require('../../services/session-runtime/terminal-retention-contract');

const AUTHORITY = Object.freeze({
  device_id: null,
  inode: null,
  project_id: 'proj_row203',
  root_id: null,
  root_path: null,
  root_revision: 0,
});

function makeSubmission(id) {
  return {
    idempotencyKey: `idem_${id}`,
    workId: `work_${id}`,
    turnId: `turn_${id}`,
    projectId: AUTHORITY.project_id,
    sessionId: 'sess_1',
    purpose: 'chat',
    authority: AUTHORITY,
    input: {
      schema_version: 1,
      kind: 'immediate_chat',
      request: { sessionId: 'sess_1', prompt: `prompt ${id}` },
    },
  };
}

function seedCompleted(store, id) {
  const created = store.submit(makeSubmission(id)).record;
  const running = store.transition(created.work_id, {
    expectedRevision: created.revision,
    to: 'running',
    reason: 'admitted',
    attempt: { attempt_id: `att_${id}`, stream_id: `stream_${id}`, incarnation: 'inc_1', authority_revision: 'rev_1' },
  }).record;
  return store.transition(running.work_id, {
    expectedRevision: running.revision,
    to: 'completed',
    expectedAttempt: running.attempt,
    reason: 'producer_settled',
  }).record;
}

test('RuntimeStore populates bounded loadMetrics and verifies work directory identity across batch load', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-store-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'session-runtime');
  const writer = new RuntimeStore(root, { now: () => new Date('2026-10-01T00:00:00.000Z') });
  for (let i = 0; i < 25; i += 1) seedCompleted(writer, String(i).padStart(3, '0'));

  const reopened = new RuntimeStore(root);
  assert.equal(reopened.readOnly, false);
  assert.equal(reopened.loadMetrics.records, 25);
  assert.equal(reopened.loadMetrics.indexed, 25);
  assert.equal(reopened.loadMetrics.bodyReads, 25);
  assert.equal(reopened.loadMetrics.readOnly, false);
  assert.ok(Number.isFinite(reopened.loadMetrics.readMs) && reopened.loadMetrics.readMs >= 0);
  assert.ok(Number.isFinite(reopened.loadMetrics.validateMs) && reopened.loadMetrics.validateMs >= 0);
  assert.ok(Number.isFinite(reopened.loadMetrics.unattributedMs) && reopened.loadMetrics.unattributedMs >= 0);

  // If the work directory identity changes mid-load, store fails closed to read-only.
  const baseIo = createRuntimeStoreIO();
  let writes = 0;
  const tamperedIo = {
    ...baseIo,
    verifyDirectoryIdentity: () => false,
    writeJsonAtomic(...args) {
      writes += 1;
      return baseIo.writeJsonAtomic(...args);
    },
  };
  const failed = new RuntimeStore(root, { io: tamperedIo });
  assert.equal(failed.readOnly, true);
  assert.equal(failed.reason, 'work_directory_unreadable');
  assert.equal(writes, 0, 'zero repair writes before failed directory verification');
});

test('corrupt or future terminal body fails closed with zero repair writes even when index is valid', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-store-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'session-runtime');
  const writer = new RuntimeStore(root, { now: () => new Date('2026-10-01T00:00:00.000Z') });
  seedCompleted(writer, 'ok1');
  seedCompleted(writer, 'future1');

  const futurePath = path.join(root, 'work', 'work_future1.json');
  const parsed = JSON.parse(fs.readFileSync(futurePath, 'utf8'));
  parsed.schema_version = 999;
  fs.writeFileSync(futurePath, JSON.stringify(parsed), 'utf8');

  const baseIo = createRuntimeStoreIO();
  let writes = 0;
  const trackingIo = {
    ...baseIo,
    writeJsonAtomic(...args) {
      writes += 1;
      return baseIo.writeJsonAtomic(...args);
    },
  };
  const reopened = new RuntimeStore(root, { io: trackingIo });
  assert.equal(reopened.readOnly, true);
  assert.equal(reopened.loadMetrics.readOnly, true);
  assert.equal(writes, 0, 'no repair write when a terminal body has an unsupported schema');
});

test('compactTerminalDetail reports bounded skipped reason counts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-store-skip-reasons-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'session-runtime');
  let nowMs = Date.parse('2026-10-01T00:00:00.000Z');
  const store = new RuntimeStore(root, { now: () => new Date(nowMs) });
  store.submit(makeSubmission('pending'));
  seedCompleted(store, 'old_compact');
  seedCompleted(store, 'old_unconfirmed');
  nowMs += RETENTION_MS - 1000;
  seedCompleted(store, 'too_new');
  nowMs += 2000; // old_compact and old_unconfirmed are past RETENTION_MS; too_new is not

  const first = store.compactTerminalDetail({
    limit: 8,
    canCompact: (work) => work.work_id === 'work_old_compact',
  });
  assert.equal(first.compacted, 1);
  assert.deepEqual(first.skipped, {
    not_terminal: 1,
    too_new: 1,
    tombstone: 0,
    checkpoint_ref: 0,
    unconfirmed: 1,
  });

  // Second pass sees the compacted record counted as tombstone.
  const second = store.compactTerminalDetail({
    limit: 8,
    canCompact: () => false,
  });
  assert.equal(second.compacted, 0);
  assert.equal(second.skipped.tombstone, 1);
  assert.equal(second.skipped.not_terminal, 1);
  assert.equal(second.skipped.too_new, 1);
  assert.equal(second.skipped.unconfirmed, 1);
});
