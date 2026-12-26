'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const policy = require('../../services/remote/remote-policy');
const contracts = require('../../services/remote/remote-contracts');
const { RemoteError } = require('../../services/remote/remote-errors');

function refusal(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

function actor(transport = 'loopback_https') {
  return policy.createDeviceActor({
    deviceId: 'rdev_0123456789abcdef', label: 'Phone', transport, sessionEpoch: 'epoch1',
  });
}

const APPROVAL = {
  session_id: 's1', stream_id: 'st1', approval_id: 'a1', call_id: 'c1',
  decision_revision: 'dec_0123456789abcdefghijklmn', input_digest: 'a'.repeat(64),
};

test('a device actor is frozen and only HTTPS, relay and iroh are secure contexts', () => {
  const a = actor('lan_http');
  assert.equal(Object.isFrozen(a), true);
  assert.equal(a.secure_context, false);
  assert.equal(actor('loopback_https').secure_context, true);
  assert.equal(refusal(() => policy.createDeviceActor({ deviceId: 'x', transport: 'lan_http', sessionEpoch: 'e' })), 'unauthorized/null');
  assert.equal(refusal(() => policy.createDeviceActor({ deviceId: 'rdev_0123456789abcdef', transport: 'wan', sessionEpoch: 'e' })), 'unauthorized/null');
  assert.equal(refusal(() => policy.createDeviceActor({ deviceId: 'rdev_0123456789abcdef', transport: 'lan_http' })), 'unauthorized/null');
});

test('denial matrix: desktop families answer desktop_only, anything else unknown is invalid', () => {
  const desktopOnly = [
    'team.host.start', 'team.host', 'team.invite.create', 'team.pair.open', 'team.member.revoke',
    'team.board.read', 'team.model.offer', 'team.share.start', 'team.export', 'team.restore',
    'team.project.rules.set', 'team.project.settings.write', 'settings.write', 'settings',
    'credentials.read', 'full_auto.extend', 'computer.start', 'rules.create', 'schedule.change',
    'device.revoke', 'device.forget', 'pairing.open',
  ];
  for (const operation of desktopOnly) {
    assert.equal(policy.classifyOperation(operation), 'desktop_only', operation);
    const detail = operation.startsWith('team.') ? 'team_admin' : 'operation';
    assert.equal(refusal(() => policy.assertOperationAllowed(actor(), operation)), `desktop_only/${detail}`, operation);
  }
  for (const operation of ['fs.read', 'chat.send_raw', 'teamx.host', 'settingsx', '', null, 42, 'constructor']) {
    assert.equal(policy.classifyOperation(operation), 'unknown', String(operation));
    assert.equal(refusal(() => policy.assertOperationAllowed(actor(), operation)), 'invalid_request/unknown_operation');
  }
  assert.equal(refusal(() => policy.assertOperationAllowed(null, 'chat.send')), 'unauthorized/null');
});

test('R16: lan_http and HTTPS allow the same operations and the same params', () => {
  const paramCases = [
    ['approval.resolve', { ...APPROVAL, decision: 'approve_once' }],
    ['approval.resolve', { ...APPROVAL, decision: 'deny' }],
    ['approval.resolve', { ...APPROVAL, decision: 'deny_guided', guidance: 'use the other file' }],
    ['approval.resolve', { ...APPROVAL, decision: 'always_allow' }],
    ['parked.resolve', { parked_id: 'r1', call_id: 'c1', input_digest: 'b'.repeat(64), decision: 'approve_once' }],
    ['sessions.preferences', { session_id: 's1', run_mode: 'plan' }],
    ['sessions.preferences', { session_id: 's1', run_mode: 'auto' }],
  ];
  for (const operation of Object.keys(contracts.OPERATION_SCHEMAS)) {
    if (operation === 'push.vapid_key' || operation === 'push.subscribe') continue;
    assert.equal(
      refusal(() => policy.assertOperationAllowed(actor('lan_http'), operation)),
      refusal(() => policy.assertOperationAllowed(actor('loopback_https'), operation)),
      operation,
    );
    assert.equal(refusal(() => policy.assertOperationAllowed(actor('lan_http'), operation)), 'accepted', operation);
  }
  // assertParamsAllowed takes no actor at all: the transport cannot change it.
  assert.equal(policy.assertParamsAllowed.length, 2);
  for (const [operation, params] of paramCases) {
    contracts.validateParams(operation, params);
  }
  // The one difference is what the browser can do, not what the device may do.
  assert.equal(refusal(() => policy.assertOperationAllowed(actor('lan_http'), 'push.subscribe')), 'invalid_request/needs_https');
  assert.equal(refusal(() => policy.assertOperationAllowed(actor('loopback_https'), 'push.subscribe')), 'accepted');
  assert.equal(refusal(() => policy.assertOperationAllowed(actor('lan_http'), 'push.unsubscribe')), 'accepted');
  assert.deepEqual({ ...policy.transportCapabilities(actor('lan_http')) }, {
    transport: 'lan_http', secure_context: false, service_worker: false, web_push: false, live_mic: false,
  });
  assert.equal(policy.transportCapabilities(actor()).web_push, true);
});

test('approvals: one-off answers pass, every standing grant is desktop_only', () => {
  assert.equal(refusal(() => policy.assertParamsAllowed('approval.resolve', { ...APPROVAL, decision: 'approve_once' })), 'accepted');
  assert.equal(refusal(() => policy.assertParamsAllowed('approval.resolve', { ...APPROVAL, decision: 'deny' })), 'accepted');
  for (const decision of ['always_allow', 'approved_auto', 'allow_rule']) {
    assert.equal(
      refusal(() => policy.assertParamsAllowed('approval.resolve', { ...APPROVAL, decision })),
      'desktop_only/always_allow',
    );
  }
  for (const decision of ['always_allow', 'allow_rule']) {
    assert.equal(refusal(() => policy.assertParamsAllowed('parked.resolve', { decision })), 'desktop_only/always_allow');
  }
  assert.equal(
    refusal(() => policy.assertParamsAllowed('approval.resolve', { ...APPROVAL, decision: 'deny_guided', guidance: '  ' })),
    'invalid_request/guidance_required',
  );
  // Row 229 R5.3: a parked approval takes the same guided deny, with the same rules.
  assert.equal(refusal(() => policy.assertParamsAllowed('parked.resolve', { decision: 'deny_guided', guidance: 'Do X instead.' })), 'accepted');
  assert.equal(refusal(() => policy.assertParamsAllowed('parked.resolve', { decision: 'deny_guided', guidance: ' ' })), 'invalid_request/guidance_required');
  assert.equal(refusal(() => policy.assertParamsAllowed('parked.resolve', { decision: 'deny', guidance: 'x' })), 'invalid_request/guidance_unexpected');
  assert.equal(
    refusal(() => policy.assertParamsAllowed('approval.resolve', { ...APPROVAL, decision: 'approve_once', guidance: 'x' })),
    'invalid_request/guidance_unexpected',
  );
});

test('desktop-only tools are told apart from the ones any phone may answer', () => {
  for (const tool of policy.DESKTOP_ONLY_TOOLS) assert.equal(policy.isDesktopOnlyTool(tool), true);
  for (const tool of ['write_file', 'edit_file', 'run_command', 'read_file', '', undefined]) {
    assert.equal(policy.isDesktopOnlyTool(tool), false, String(tool));
  }
});

test('run mode: ask, plan and plan_plus map to stored fields; auto and Full Auto are refused', () => {
  assert.deepEqual({ ...policy.runModeIntent('ask') }, { run_mode: 'ask', plan_mode: false });
  assert.deepEqual({ ...policy.runModeIntent('plan') }, { run_mode: 'plan', plan_mode: true });
  assert.deepEqual({ ...policy.runModeIntent('plan_plus') }, { run_mode: 'propose', plan_mode: false });
  for (const word of ['auto', 'full_auto']) {
    assert.equal(refusal(() => policy.runModeIntent(word)), 'desktop_only/run_mode');
    assert.equal(
      refusal(() => policy.assertParamsAllowed('sessions.preferences', { session_id: 's1', run_mode: word })),
      'desktop_only/run_mode',
    );
  }
  assert.equal(refusal(() => policy.runModeIntent('yolo')), 'invalid_request/bad_params');
  // No intent a phone can ask for ever stores `auto`.
  for (const word of ['ask', 'plan', 'plan_plus']) assert.notEqual(policy.runModeIntent(word).run_mode, 'auto');
});

test('run mode word reports the stored chat, auto included, without making it settable', () => {
  assert.equal(policy.runModeWord({ run_mode: 'auto' }), 'auto');
  assert.equal(policy.runModeWord({ run_mode: 'ask', plan_mode: true }), 'plan');
  assert.equal(policy.runModeWord({ run_mode: 'plan' }), 'plan');
  assert.equal(policy.runModeWord({ run_mode: 'propose' }), 'plan_plus');
  assert.equal(policy.runModeWord({}), 'ask');
  assert.equal(policy.runModeWord({ run_mode: 'something_new' }), 'ask');
});

test('plan decisions: revise needs feedback, approve takes none', () => {
  assert.equal(refusal(() => policy.assertParamsAllowed('plan.decide', { decision: 'approve' })), 'accepted');
  assert.equal(refusal(() => policy.assertParamsAllowed('plan.decide', { decision: 'revise', feedback: 'smaller' })), 'accepted');
  assert.equal(refusal(() => policy.assertParamsAllowed('plan.decide', { decision: 'hold' })), 'accepted');
  assert.equal(refusal(() => policy.assertParamsAllowed('plan.decide', { decision: 'approve_auto' })), 'desktop_only/run_mode');
  assert.equal(refusal(() => policy.assertParamsAllowed('plan.decide', { decision: 'revise' })), 'invalid_request/feedback_required');
  assert.equal(
    refusal(() => policy.assertParamsAllowed('plan.decide', { decision: 'approve', feedback: 'x' })),
    'invalid_request/feedback_unexpected',
  );
});

test('a locked-down chat is invisible and reads as not_found, like an unknown id', () => {
  const calls = [];
  const lockdownGate = (flags, session) => {
    calls.push([flags, session.id]);
    return session.lockdown === true;
  };
  const flags = { session_lockdown: true };
  assert.equal(policy.isSessionVisible({ id: 'a' }, { featureFlags: flags, lockdownGate }), true);
  assert.equal(policy.isSessionVisible({ id: 'b', lockdown: true }, { featureFlags: flags, lockdownGate }), false);
  assert.deepEqual(calls, [[flags, 'a']]);
  assert.equal(policy.isSessionVisible(null, { featureFlags: flags, lockdownGate }), false);
  // A stored lockdown hides the chat even when the gate (its feature flag off) says it is inactive.
  assert.equal(policy.isSessionVisible({ id: 'd', lockdown: true }, { featureFlags: {}, lockdownGate: () => false }), false);
  // A gate that throws hides the chat: fail closed.
  assert.equal(policy.isSessionVisible({ id: 'c' }, { lockdownGate: () => { throw new Error('boom'); } }), false);
  const locked = refusal(() => policy.assertSessionVisible({ id: 'b', lockdown: true }, { featureFlags: flags, lockdownGate }));
  const missing = refusal(() => policy.assertSessionVisible(undefined, { featureFlags: flags, lockdownGate }));
  assert.equal(locked, 'not_found/null');
  assert.equal(missing, locked);
});

test('the real lockdown gate is used when none is injected', () => {
  // Shape check against the real module: a plain chat is visible.
  assert.equal(policy.isSessionVisible({ id: 'plain', run_mode: 'ask' }, { featureFlags: {} }), true);
});

test('every team.* name outside the closed table is refused by name as team administration', () => {
  const refused = [
    'team.host.start', 'team.host', 'team.invite.create', 'team.pair.open', 'team.member.revoke', 'team.board.read',
    'team.project.rules.set', 'team.project.settings.write', 'team.model.offer', 'team.share.start', 'team.export',
    'team.restore', 'team.project.approval.resume', 'team.chat.upload', 'team.anything.new', 'team.',
  ];
  for (const operation of refused) {
    assert.equal(policy.classifyOperation(operation), 'desktop_only', operation);
    assert.equal(refusal(() => policy.assertOperationAllowed(actor(), operation)), 'desktop_only/team_admin', operation);
  }
  for (const operation of Object.keys(contracts.OPERATION_SCHEMAS).filter((name) => name.startsWith('team.'))) {
    assert.equal(policy.classifyOperation(operation), 'allowed', operation);
    assert.equal(refusal(() => policy.assertOperationAllowed(actor('lan_http'), operation)), 'accepted', operation);
  }
  assert.equal(policy.classifyOperation('teamx.list'), 'unknown');
});

test('a team approval takes the same one-off words as a personal one and never a rule', () => {
  const base = { team_id: 'team_crew', session_id: 'sess_one', stream_id: 's1', approval_id: 'a1', decision_revision: 'd1' };
  const check = (extra) => refusal(() => policy.assertParamsAllowed('team.project.approval.resolve', { ...base, ...extra }));
  assert.equal(check({ decision: 'approve_once' }), 'accepted');
  assert.equal(check({ decision: 'deny' }), 'accepted');
  assert.equal(check({ decision: 'deny_guided', guidance: 'use the other file' }), 'accepted');
  assert.equal(check({ decision: 'always_allow' }), 'desktop_only/always_allow');
  assert.equal(check({ decision: 'allow_rule' }), 'desktop_only/always_allow');
  assert.equal(check({ decision: 'deny_guided', guidance: '  ' }), 'invalid_request/guidance_required');
  assert.equal(check({ decision: 'deny', guidance: 'x' }), 'invalid_request/guidance_unexpected');
});

test('A12: a phone may search and read, and a name nobody declared stays unknown', () => {
  for (const operation of ['chats.search', 'files.list', 'files.find', 'files.read', 'files.changes', 'files.change']) {
    for (const transport of ['lan_http', 'loopback_https']) {
      assert.equal(refusal(() => policy.assertOperationAllowed(actor(transport), operation)), 'accepted', `${operation} ${transport}`);
    }
  }
  for (const operation of ['files.write', 'files.edit', 'files.delete', 'files.upload', 'files']) {
    assert.equal(policy.classifyOperation(operation), 'unknown', operation);
    assert.equal(refusal(() => policy.assertOperationAllowed(actor(), operation)), 'invalid_request/unknown_operation', operation);
  }
});
