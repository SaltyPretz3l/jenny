'use strict';

// new-test-file: what an offer's end does to a take that had already failed (services/team/model-incoming.js
// offerEnded). tests/team-model-team.test.js, which holds the other offer-end cases, is at the 600-line cap.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createModelIncoming } = require('../services/team/model-incoming');

const TEAM = 'team_abcdefghijklmnop';
const ME = 'member_abcdefghijklmnop';
const OLIVE = 'member_bcdefghijklmnopq';
const OFFER = `offer_${'7'.padStart(22, 'o')}`;
const MANIFEST = Object.freeze({ request_id: 'req_seven', audience: { kind: 'member', member_id: ME }, display_name: 'Qwen three',
  files: [{ name: 'Qwen3-8B-Q4_K_M.gguf', size: 5000, sha256: 'a'.repeat(64), segments: ['a'.repeat(64)] }],
  provenance: { licence: '', source_url: null, note: '' } });
const SUMMARY = Object.freeze({ offer_id: OFFER, sender_member_id: OLIVE, audience: 'member', display_name: 'Qwen three', files: 1,
  total_bytes: 5000, state: 'open' });

// Found 2026-11-25: a take that had failed on its own (Try again showing) vanished when its offer ended.
test('a take that already failed keeps its row and its reason when the offer ends, marked as not retryable', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-model-offer-end-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let changes = 0;
  const incoming = createModelIncoming({
    teamId: TEAM, hasher: { hash: async () => { throw new Error('unused'); } }, onChange: () => { changes += 1; },
    // Never the bytes the manifest names: the take fails by itself after its retries.
    transport: { accept: async () => {}, resume: async () => {}, takePart: async () => Buffer.alloc(5000, 7), pause: async () => {},
      cancel: async () => {}, complete: async () => {} },
    roots: () => [{ path: root, display: root }], discovery: async () => [], self: () => ({ memberId: ME, displayName: 'Mika Member' }),
    nameOf: () => 'Olive Owner', command: async (operation) => (operation === 'team.model.offer.read'
      ? { ok: true, offer: SUMMARY, manifest: MANIFEST } : { ok: true }),
  });
  t.after(() => incoming.dispose());
  await incoming.offerRead(OFFER, null);
  await incoming.accept(OFFER, 0);
  for (let i = 0; i < 400 && incoming.takeOf(OFFER)?.state !== 'failed'; i += 1) await new Promise((resolve) => { setTimeout(resolve, 5); });
  const failed = incoming.takeOf(OFFER);
  assert.deepEqual([failed?.state, failed?.offer_gone], ['failed', false], 'the fixture: a take that failed by itself');
  const before = changes;
  incoming.offerEnded(OFFER, 'expired');
  incoming.offerEnded(OFFER, 'expired');
  const kept = incoming.takeOf(OFFER);
  assert.deepEqual([kept?.state, kept?.reason, kept?.offer_gone], ['failed', failed.reason, true]);
  assert.equal(changes, before + 1, 'one change for the first word, none for the second');
  assert.deepEqual(await incoming.cancel(OFFER), { ok: true }, 'Dismiss still removes it');
  assert.equal(incoming.takeOf(OFFER), null);
});
