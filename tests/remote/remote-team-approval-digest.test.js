'use strict';

// new-test-file: remote-team-proxy.test.js is at the 600-line cap; this is the JB-240 surface (what a phone is shown
// for a Team approval is bound by a digest the Allow command carries back).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteTeamProxy } = require('../../services/remote/remote-team-proxy');
const { createRemoteCommandRouter } = require('../../services/remote/remote-command-router');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { displayDigestOf } = require('../../services/remote/remote-team-projection');
const { TEAM, SESSION, PROJECT, READ_PROJECT, CHAN, createFakeTeamService, snapshot } = require('./helpers/fake-team-service');

const PHONE = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });
const APPROVAL = { team_id: TEAM, session_id: SESSION, stream_id: 'stream_1', approval_id: 'appr_1', decision_revision: 'drev_1' };
const pendingRow = (snap = snapshot()) => snap.snapshot.pending_approvals[0];

function setup() {
  const service = createFakeTeamService();
  const proxy = createRemoteTeamProxy({ getService: () => service, isForceLocal: () => false, now: () => 1_000_000 });
  const router = createRemoteCommandRouter({ handlers: proxy.handlers });
  let n = 0;
  const run = async (operation, params) => {
    n += 1;
    return (await router.dispatch(PHONE, { v: 1, request_id: `req_${String(n).padStart(8, '0')}`, operation, params })).data;
  };
  const refusal = async (promise) => {
    try { await promise; } catch (err) { return `${err.reason}/${err.detail}`; }
    return 'no refusal';
  };
  const decided = () => service.calls.filter((call) => call.method === 'conversationDecide').length;
  return { service, run, refusal, decided, decide: (extra) => run('team.project.approval.resolve', { ...APPROVAL, ...extra }) };
}

test('JB-240: the projection carries a digest of the text the phone shows, the same for the same row and different for another', async () => {
  const t = setup();
  const view = await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  const digest = displayDigestOf(pendingRow(), false);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(view.approvals[0].display_digest, digest);
  assert.notEqual(view.approvals[1].display_digest, digest);
  const edited = snapshot({ pending_approvals: [{ ...pendingRow(), summary: 'Write other.md' }] });
  assert.notEqual(displayDigestOf(pendingRow(edited), false), digest, 'the summary is rendered');
});

test('JB-240: Allow once needs the digest and refuses a wrong one or a text that changed at the same revision; Deny needs none', async () => {
  const t = setup();
  const digest = displayDigestOf(pendingRow(), false);
  assert.equal(await t.refusal(t.decide({ decision: 'approve_once' })), 'invalid_request/bad_params');
  assert.equal(await t.refusal(t.decide({ decision: 'approve_once', display_digest: 'not a digest' })), 'invalid_request/bad_params');
  assert.equal(await t.refusal(t.decide({ decision: 'approve_once', display_digest: 'f'.repeat(64) })), 'stale_approval/null');
  // The same decision revision, but the host now holds other text than the phone was shown.
  const exact = { ...pendingRow().exact_approval, fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'changed' }] };
  t.service.set('conversationOpen', () => snapshot({ pending_approvals: [{ ...pendingRow(), exact_approval: exact }] }));
  assert.equal(await t.refusal(t.decide({ decision: 'approve_once', display_digest: digest })), 'stale_approval/null');
  assert.equal(t.decided(), 0);
  await t.decide({ decision: 'deny' });
  await t.decide({ decision: 'deny_guided', guidance: 'no' });
  assert.equal(t.decided(), 2);
});

test('JB-240: Allow once with the digest of the row as the host holds it is spent exactly once', async () => {
  const t = setup();
  const digest = displayDigestOf(pendingRow(), false);
  assert.deepEqual(await t.decide({ decision: 'approve_once', display_digest: digest }), { resolved: true, decision: 'approve_once' });
  assert.equal(t.decided(), 1);
  // The digest is not forwarded to the host: it is the phone's proof, checked here.
  const sent = t.service.calls.filter((call) => call.method === 'conversationDecide').at(-1).payload;
  assert.equal('display_digest' in sent, false);
});

test('JB-525: a #project channel is named after its project and a reader cannot post to it', async () => {
  const t = setup();
  await t.run('team.list', {});
  const { channels } = await t.run('team.channels.list', { team_id: TEAM });
  const row = channels.find((entry) => entry.channel_id === CHAN.project);
  assert.deepEqual([row.project_id, row.name], [PROJECT, 'Apollo']);
  const zeus = `chan_${READ_PROJECT}`;
  assert.equal(await t.refusal(t.run('team.channel.post', { team_id: TEAM, channel_id: zeus, text: 'hi' })), 'desktop_only/team_read_only');
  assert.equal(t.service.calls.filter((call) => call.method === 'chatPost').length, 0);
});

test('JB-527: a Deny from a phone that has not opened the chat opens it first, and evicts no room', async () => {
  const t = setup();
  const open = () => t.service.calls.map((call) => call.method);
  for (const n of [1, 2, 3, 4]) await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: `sess_room${n}` });
  t.service.calls.length = 0;
  await t.decide({ decision: 'deny' });
  assert.deepEqual(open(), ['conversationOpen', 'conversationDecide', 'conversationClose']);
  assert.equal(t.service.calls.at(-1).payload.session_id, SESSION, 'only the look made for this decision is closed');
});

test('JB-527: a decision that reaches the host before the view does is sent again, not refused', async () => {
  const t = setup();
  let opens = 0;
  t.service.set('conversationOpen', () => { opens += 1; return snapshot(); });
  // The host knows the phone is looking only after a full round trip past the first open.
  t.service.set('conversationDecide', () => (opens < 2
    ? { ok: false, error: { code: 'CMP-HOST-0003', reason: 'approval_not_viewing' } } : { ok: true, revision: 'rev_5' }));
  assert.deepEqual(await t.decide({ decision: 'deny' }), { resolved: true, decision: 'deny' });
  const digest = displayDigestOf(pendingRow(), false);
  opens = 0;
  assert.deepEqual(await t.decide({ decision: 'approve_once', display_digest: digest }), { resolved: true, decision: 'approve_once' });
  // A host that keeps refusing ends the retries.
  t.service.set('conversationDecide', () => ({ ok: false, error: { code: 'CMP-HOST-0003', reason: 'approval_not_viewing' } }));
  assert.equal(await t.refusal(t.decide({ decision: 'deny' })), 'desktop_only/team_refused');
});
