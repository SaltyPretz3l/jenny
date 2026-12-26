'use strict';

// The Remote Control command router (row 229): check order, rate limit, idempotent chat.send, error hiding.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteCommandRouter } = require('../../services/remote/remote-command-router');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const contracts = require('../../services/remote/remote-contracts');
const { REMOTE_LIMITS, createSlidingWindowLimiter } = require('../../services/remote/remote-limits');
const { RemoteError, remoteError } = require('../../services/remote/remote-errors');

function actor(deviceId = 'rdev_AAAAAAAAAAAAAAAA') {
  return createDeviceActor({ deviceId, label: 'Phone', transport: 'loopback_https', sessionEpoch: 'epoch1' });
}

let seq = 0;
function body(operation, params, requestId) {
  seq += 1;
  return { v: 1, request_id: requestId || `req_${String(seq).padStart(8, '0')}`, operation, params };
}

async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err && err.message}`);
    return err;
  }
  assert.fail('expected a refusal');
}

function counting(result = { ok: 1 }) {
  const calls = [];
  const fn = async (a, params, ctx) => {
    calls.push({ actor: a, params, ctx });
    return typeof result === 'function' ? result(params) : result;
  };
  fn.calls = calls;
  return fn;
}

test('a desktop-only family answers desktop_only before its params are read', async () => {
  const handler = counting();
  const router = createRemoteCommandRouter({ handlers: { 'team.host.start': handler } });
  const err = await refusal(router.dispatch(actor(), body('team.host.start', { garbage: [1, 2, { x: 1 }] })));
  assert.equal(err.reason, 'desktop_only');
  assert.equal(handler.calls.length, 0);
});

test('an unknown operation and an unknown params key are invalid_request', async () => {
  const send = counting();
  const router = createRemoteCommandRouter({ handlers: { 'chat.send': send } });
  const unknown = await refusal(router.dispatch(actor(), body('nope.thing', {})));
  assert.equal(unknown.reason, 'invalid_request');
  const extra = await refusal(router.dispatch(actor(), body('chat.send', {
    session_id: 's1', text: 'hi', approval_mode: 'auto_run',
  })));
  assert.equal(extra.reason, 'invalid_request');
  assert.equal(send.calls.length, 0);
});

test('auto run mode and always_allow answer desktop_only and run no handler', async () => {
  const prefs = counting();
  const resolve = counting();
  const router = createRemoteCommandRouter({
    handlers: { 'sessions.preferences': prefs, 'approval.resolve': resolve },
  });
  const auto = await refusal(router.dispatch(actor(), body('sessions.preferences', { session_id: 's1', run_mode: 'auto' })));
  assert.equal(auto.reason, 'desktop_only');
  const always = await refusal(router.dispatch(actor(), body('approval.resolve', {
    session_id: 's1', stream_id: 'st1', approval_id: 'approval_s1_st1_c1', call_id: 'c1',
    decision_revision: `dec_${'a'.repeat(24)}`, input_digest: 'a'.repeat(64), decision: 'always_allow',
  })));
  assert.equal(always.reason, 'desktop_only');
  assert.equal(prefs.calls.length, 0);
  assert.equal(resolve.calls.length, 0);
});

test('a bad envelope is invalid_request', async () => {
  const router = createRemoteCommandRouter({ handlers: {} });
  const err = await refusal(router.dispatch(actor(), { v: 2, request_id: 'req_00000001', operation: 'inbox.list', params: {} }));
  assert.equal(err.reason, 'invalid_request');
});

test('isAdmitted refuses before anything runs', async () => {
  const handler = counting();
  const router = createRemoteCommandRouter({ handlers: { 'inbox.list': handler }, isAdmitted: () => 'force_local' });
  const err = await refusal(router.dispatch(actor(), body('inbox.list', {})));
  assert.equal(err.reason, 'force_local');
  const garbage = await refusal(router.dispatch(actor(), 'not even an object'));
  assert.equal(garbage.reason, 'force_local');
  assert.equal(handler.calls.length, 0);
});

test('the per-device rate limit holds for a minute, then lifts; other devices are unaffected', async () => {
  const clock = { at: 1_800_000_000_000 };
  const handler = counting();
  const router = createRemoteCommandRouter({ handlers: { 'inbox.list': handler }, now: () => clock.at });
  for (let i = 0; i < REMOTE_LIMITS.COMMAND_RATE_PER_MINUTE; i += 1) {
    await router.dispatch(actor(), body('inbox.list', {}));
  }
  const err = await refusal(router.dispatch(actor(), body('inbox.list', {})));
  assert.equal(err.reason, 'rate_limited');
  await router.dispatch(actor('rdev_BBBBBBBBBBBBBBBB'), body('inbox.list', {}));
  clock.at += 61_000;
  await router.dispatch(actor(), body('inbox.list', {}));
  assert.equal(handler.calls.length, REMOTE_LIMITS.COMMAND_RATE_PER_MINUTE + 2);
});

test('R5.2: the rate limit slides: a burst cannot straddle two windows to double the budget', async () => {
  const clock = { at: 1_800_000_000_000 };
  const handler = counting();
  const router = createRemoteCommandRouter({ handlers: { 'inbox.list': handler }, now: () => clock.at });
  const max = REMOTE_LIMITS.COMMAND_RATE_PER_MINUTE;
  await router.dispatch(actor(), body('inbox.list', {}));
  clock.at += 30_000;
  for (let i = 0; i < max - 1; i += 1) await router.dispatch(actor(), body('inbox.list', {}));
  assert.equal((await refusal(router.dispatch(actor(), body('inbox.list', {})))).reason, 'rate_limited');
  // Just past a minute after the first call: only that one has left the window.
  clock.at += 30_100;
  await router.dispatch(actor(), body('inbox.list', {}));
  assert.equal((await refusal(router.dispatch(actor(), body('inbox.list', {})))).reason, 'rate_limited');
  assert.equal(handler.calls.length, max + 1);
  // The window is empty again a minute after the last admitted call.
  clock.at += 60_000;
  await router.dispatch(actor(), body('inbox.list', {}));
});

test('R5.2: the sliding limiter bounds its table: refuse keeps old rows, evict drops the idlest', () => {
  const clock = { at: 1_000_000 };
  const refuse = createSlidingWindowLimiter({ now: () => clock.at, max: 1, windowMs: 1000, maxKeys: 2, onFull: 'refuse' });
  assert.equal(refuse.hit('a'), true);
  assert.equal(refuse.hit('b'), true);
  assert.equal(refuse.hit('c'), false);
  assert.equal(refuse.hit('a'), false);
  clock.at += 1000;
  assert.equal(refuse.hit('c'), true);
  assert.equal(refuse.size(), 1);

  const evict = createSlidingWindowLimiter({ now: () => clock.at, max: 1, windowMs: 1000, maxKeys: 2, onFull: 'evict' });
  assert.equal(evict.hit('a'), true);
  assert.equal(evict.hit('b'), true);
  assert.equal(evict.hit('c'), true);
  assert.equal(evict.size(), 2);
  assert.equal(evict.hit('b'), false);
  assert.throws(() => createSlidingWindowLimiter({ max: 0 }), TypeError);
});

test('a replayed chat.send runs once and returns the same result, also while in flight', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let runs = 0;
  const send = async () => {
    runs += 1;
    await gate;
    return { stream_id: 'stream_1', turn_id: 'turn_1', session_id: 's1' };
  };
  const router = createRemoteCommandRouter({ handlers: { 'chat.send': send } });
  const params = { session_id: 's1', text: 'hello' };
  const first = router.dispatch(actor(), body('chat.send', params, 'req_replay01'));
  const second = router.dispatch(actor(), body('chat.send', { text: 'hello', session_id: 's1' }, 'req_replay01'));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { ok: true, request_id: 'req_replay01', data: { stream_id: 'stream_1', turn_id: 'turn_1', session_id: 's1' } });
  const third = await router.dispatch(actor(), body('chat.send', params, 'req_replay01'));
  assert.deepEqual(third, a);
  assert.equal(runs, 1);
  // The same request id from another device is its own call.
  await router.dispatch(actor('rdev_BBBBBBBBBBBBBBBB'), body('chat.send', params, 'req_replay01'));
  assert.equal(runs, 2);
});

test('a reused request_id with other params or another operation is refused', async () => {
  const send = counting({ stream_id: 'x' });
  const create = counting({ session_id: 'y' });
  const router = createRemoteCommandRouter({ handlers: { 'chat.send': send, 'sessions.create': create } });
  await router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'one' }, 'req_reuse001'));
  const other = await refusal(router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'two' }, 'req_reuse001')));
  assert.equal(other.reason, 'invalid_request');
  assert.equal(other.detail, 'request_id_reused');
  const op = await refusal(router.dispatch(actor(), body('sessions.create', { project_id: 'project_general' }, 'req_reuse001')));
  assert.equal(op.detail, 'request_id_reused');
  assert.equal(send.calls.length, 1);
  assert.equal(create.calls.length, 0);
});

test('a failed chat.send is not cached and other operations are not cached', async () => {
  let fail = true;
  let runs = 0;
  const send = async () => {
    runs += 1;
    if (fail) throw remoteError('session_busy');
    return { stream_id: 'ok' };
  };
  const list = counting({ items: [] });
  const router = createRemoteCommandRouter({ handlers: { 'chat.send': send, 'inbox.list': list } });
  const err = await refusal(router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'a' }, 'req_fail0001')));
  assert.equal(err.reason, 'session_busy');
  fail = false;
  const ok = await router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'a' }, 'req_fail0001'));
  assert.deepEqual(ok.data, { stream_id: 'ok' });
  assert.equal(runs, 2);
  await router.dispatch(actor(), body('inbox.list', {}, 'req_list0001'));
  await router.dispatch(actor(), body('inbox.list', {}, 'req_list0001'));
  assert.equal(list.calls.length, 2);
});

test('the idempotency table is bounded and entries expire', async () => {
  const clock = { at: 1_800_000_000_000 };
  let runs = 0;
  const send = async () => { runs += 1; return { n: runs }; };
  const router = createRemoteCommandRouter({ handlers: { 'chat.send': send }, now: () => clock.at });
  await router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'a' }, 'req_ttl00001'));
  clock.at += REMOTE_LIMITS.IDEMPOTENCY_TTL_MS + 1;
  const again = await router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'b' }, 'req_ttl00001'));
  assert.deepEqual(again.data, { n: 2 });
  for (let i = 0; i < REMOTE_LIMITS.IDEMPOTENCY_ENTRIES; i += 1) {
    clock.at += 61_000 / REMOTE_LIMITS.COMMAND_RATE_PER_MINUTE * 2;
    await router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'c' }, `req_fill${String(i).padStart(5, '0')}`));
  }
  const evicted = await router.dispatch(actor(), body('chat.send', { session_id: 's1', text: 'b' }, 'req_ttl00001'));
  assert.equal(evicted.data.n, runs);
});

test('a plain handler error surfaces as not_reachable with nothing of its message', async () => {
  const router = createRemoteCommandRouter({
    handlers: { 'inbox.list': async () => { throw new Error('secret path C:\\x'); } },
  });
  const err = await refusal(router.dispatch(actor(), body('inbox.list', {})));
  assert.equal(err.reason, 'not_reachable');
  assert.equal(err.detail, 'backend');
  assert.ok(!String(err.message).includes('secret'));
  assert.ok(!JSON.stringify(err).includes('secret'));
});

test('data that is not a plain object becomes {}', async () => {
  const router = createRemoteCommandRouter({
    handlers: { 'inbox.list': async () => ['a'], 'chat.stop': async () => null },
  });
  assert.deepEqual((await router.dispatch(actor(), body('inbox.list', {}))).data, {});
  assert.deepEqual((await router.dispatch(actor(), body('chat.stop', { session_id: 's1' }))).data, {});
});

test('a known operation with no handler: team_unavailable for team.*, else not_reachable', async () => {
  const router = createRemoteCommandRouter({ handlers: {} });
  const push = await refusal(router.dispatch(actor(), body('push.unsubscribe', {})));
  assert.equal(push.reason, 'not_reachable');
  assert.equal(push.detail, 'not_available');
  // No team.* operation is in the closed table yet, so a table that knows one stands in for it.
  const teamContracts = {
    parseEnvelope: contracts.parseEnvelope,
    validateParams: (operation, params) => (operation === 'team.list' ? params : contracts.validateParams(operation, params)),
  };
  const teamPolicy = { assertOperationAllowed: () => {}, assertParamsAllowed: () => {} };
  const teamRouter = createRemoteCommandRouter({ handlers: {}, contracts: teamContracts, policy: teamPolicy });
  const team = await refusal(teamRouter.dispatch(actor(), body('team.list', {})));
  assert.equal(team.reason, 'team_unavailable');
});

test('the handler receives the actor, the params and the request id; operations() lists handlers', async () => {
  const handler = counting({ items: [] });
  const router = createRemoteCommandRouter({ handlers: { 'inbox.list': handler } });
  const a = actor();
  const result = await router.dispatch(a, body('inbox.list', {}, 'req_ctx00001'));
  assert.equal(result.request_id, 'req_ctx00001');
  assert.equal(handler.calls[0].actor, a);
  assert.deepEqual(handler.calls[0].params, {});
  const { authority, ...context } = handler.calls[0].ctx;
  assert.deepEqual(context, { requestId: 'req_ctx00001', origin: '', phoneKey: '', checkToken: '' });
  assert.equal(authority.isFull(), false, 'without Full control wired in, no phone has it');
  assert.deepEqual(router.operations(), ['inbox.list']);
  assert.ok(Object.isFrozen(router));
});
