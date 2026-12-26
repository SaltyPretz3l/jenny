'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { requirementFor } = require('../../services/remote/remote-authority');
const contracts = require('../../services/remote/remote-contracts');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const {
  REMOTE_ERROR_CODES, REMOTE_ERRORS, RemoteError, remoteError, toWireError,
} = require('../../services/remote/remote-errors');

function refusal(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

const envelope = (operation, params = {}) => ({ v: 1, request_id: 'req_12345678', operation, params });

test('error table: every code has one reason, the numbers avoid the retired block', () => {
  const codes = Object.values(REMOTE_ERROR_CODES);
  assert.equal(codes.length, 15);
  assert.equal(new Set(codes).size, 15);
  assert.deepEqual(Object.values(REMOTE_ERRORS).map((row) => row.code).sort(), [...codes].sort());
  for (const code of codes) {
    const number = Number(code.split('-').pop());
    assert.ok(number >= 101 && number <= 115, code);
  }
});

test('a refusal serializes to a code, a reason and at most one bounded detail word', () => {
  assert.deepEqual(toWireError(remoteError('desktop_only', 'run_mode')), {
    status: 403,
    body: { ok: false, error_code: REMOTE_ERROR_CODES.DESKTOP_ONLY, reason: 'desktop_only', detail: 'run_mode' },
  });
  // A detail that is not a plain word is dropped, never echoed.
  assert.equal(toWireError(remoteError('not_found', 'C:\\Users\\me\\secret.txt')).body.detail, undefined);
  // An unknown reason and a foreign error both collapse to a safe row.
  assert.equal(remoteError('nope').reason, 'invalid_request');
  const foreign = toWireError(new Error('ENOENT: C:\\profile\\sessions.db'));
  assert.deepEqual(foreign, {
    status: 503,
    body: { ok: false, error_code: REMOTE_ERROR_CODES.NOT_REACHABLE, reason: 'not_reachable' },
  });
});

test('envelope: version, request id, operation name and a plain params object are required', () => {
  assert.deepEqual(contracts.parseEnvelope(envelope('chat.stop', { session_id: 's1' })), {
    requestId: 'req_12345678', operation: 'chat.stop', params: { session_id: 's1' },
  });
  const bad = [
    null, [], 'x',
    { ...envelope('chat.stop'), v: 2 },
    { ...envelope('chat.stop'), request_id: 'short' },
    { ...envelope('chat.stop'), operation: 'Chat.Stop' },
    { ...envelope('chat.stop'), params: [] },
    { ...envelope('chat.stop'), params: null },
    { ...envelope('chat.stop'), extra: true },
    { v: 1, request_id: 'req_12345678', operation: 'chat.stop' },
  ];
  for (const body of bad) {
    assert.equal(refusal(() => contracts.parseEnvelope(body)), 'invalid_request/bad_envelope');
  }
});

test('every operation refuses an unknown key', () => {
  for (const operation of Object.keys(contracts.OPERATION_SCHEMAS)) {
    assert.equal(
      refusal(() => contracts.validateParams(operation, { backend: 'openai', tool_policy: 'auto' })),
      'invalid_request/bad_params',
      operation,
    );
  }
});

test('an operation outside the table is unknown', () => {
  assert.equal(contracts.isKnownOperation('chat.send'), true);
  for (const name of ['team.host.start', 'settings.write', 'constructor', 'toString', '__proto__']) {
    assert.equal(contracts.isKnownOperation(name), false, name);
    assert.equal(refusal(() => contracts.validateParams(name, {})), 'invalid_request/unknown_operation');
  }
});

test('chat.send takes a session, text and asset ids only, never a path or a setting', () => {
  const ok = { session_id: 'sess_1', text: 'hello', attachment_ids: ['rasset_0123456789abcdef'] };
  assert.equal(contracts.validateParams('chat.send', ok), ok);
  assert.equal(refusal(() => contracts.validateParams('chat.send', { session_id: 'sess_1' })), 'invalid_request/bad_params');
  for (const extra of [{ run_mode: 'auto' }, { model: 'x' }, { cwd: 'C:\\' }, { attachment_ids: ['C:\\a.png'] }]) {
    assert.equal(refusal(() => contracts.validateParams('chat.send', { ...ok, ...extra })), 'invalid_request/bad_params');
  }
  assert.equal(
    refusal(() => contracts.validateParams('chat.send', { session_id: '../../etc', text: 'x' })),
    'invalid_request/bad_params',
  );
});

test('text bounds are counted in bytes', () => {
  // 20000 three-byte characters pass the length bound and fail the 32 KiB byte bound.
  const wide = '\u20ac'.repeat(20000);
  assert.ok(wide.length < REMOTE_LIMITS.STEER_MAX_BYTES);
  assert.equal(
    refusal(() => contracts.validateParams('chat.steer', { session_id: 's1', text: wide })),
    'payload_too_large/field_too_large',
  );
  assert.equal(
    refusal(() => contracts.validateParams('chat.steer', { session_id: 's1', text: 'x'.repeat(REMOTE_LIMITS.STEER_MAX_BYTES + 1) })),
    'invalid_request/bad_params',
  );
});

test('approval.resolve binds session, stream, approval, call, revision and digest', () => {
  const full = {
    session_id: 's1', stream_id: 'st1', approval_id: 'a1', call_id: 'c1',
    decision_revision: 'dec_0123456789abcdefghijklmn', input_digest: 'a'.repeat(64), decision: 'approve_once',
  };
  assert.equal(contracts.validateParams('approval.resolve', full), full);
  for (const key of Object.keys(full)) {
    const partial = { ...full };
    delete partial[key];
    assert.equal(refusal(() => contracts.validateParams('approval.resolve', partial)), 'invalid_request/bad_params', key);
  }
  assert.equal(
    refusal(() => contracts.validateParams('approval.resolve', { ...full, decision: 'approve_forever' })),
    'invalid_request/bad_params',
  );
  // Words above the ceiling pass the schema so the policy can answer desktop_only.
  for (const decision of ['always_allow', 'approved_auto', 'allow_rule']) {
    assert.equal(contracts.validateParams('approval.resolve', { ...full, decision }).decision, decision);
  }
});

test('parked.resolve takes deny_guided with guidance bounded in bytes (row 229 R5.3)', () => {
  const base = { parked_id: 'parked_1', call_id: 'c1', input_digest: 'a'.repeat(64) };
  const guided = { ...base, decision: 'deny_guided', guidance: 'Use the staging copy instead.' };
  assert.equal(contracts.validateParams('parked.resolve', guided), guided);
  assert.equal(
    refusal(() => contracts.validateParams('parked.resolve', { ...guided, guidance: '€'.repeat(REMOTE_LIMITS.GUIDANCE_MAX_BYTES / 2) })),
    'payload_too_large/field_too_large',
  );
  assert.equal(refusal(() => contracts.validateParams('parked.resolve', { ...guided, why: 'x' })), 'invalid_request/bad_params');
});

test('list limits stop at 50 and pause needs a revision', () => {
  assert.equal(refusal(() => contracts.validateParams('sessions.list', { limit: 51 })), 'invalid_request/bad_params');
  assert.deepEqual(contracts.validateParams('sessions.list', { limit: 50 }), { limit: 50 });
  assert.equal(
    refusal(() => contracts.validateParams('chat.pause', { session_id: 's1', work_id: 'w1' })),
    'invalid_request/bad_params',
  );
  assert.equal(
    refusal(() => contracts.validateParams('sessions.preferences', { session_id: 's1' })),
    'invalid_request/bad_params',
  );
});

test('pair request: exactly one of token or code, and a cleaned label', () => {
  const token = 'A'.repeat(43);
  assert.deepEqual(contracts.parsePairRequest({ token, device_label: ' iPhone\u202e  Safari\n' }), {
    token, code: null, deviceLabel: 'iPhone Safari',
  });
  assert.deepEqual(contracts.parsePairRequest({ code: 'abcd2345', device_label: 'Pixel' }), {
    token: null, code: 'ABCD2345', deviceLabel: 'Pixel',
  });
  const bad = [
    { device_label: 'x' },
    { token, code: 'ABCD2345', device_label: 'x' },
    { token: 'short', device_label: 'x' },
    { code: 'ABCD-345', device_label: 'x' },
    { token, device_label: '\u200b\u200b' },
    { token, device_label: 'x'.repeat(REMOTE_LIMITS.DEVICE_LABEL_MAX + 1) },
    { token, device_label: 'x', admin: true },
  ];
  for (const body of bad) {
    assert.equal(refusal(() => contracts.parsePairRequest(body)), 'invalid_request/bad_pair_request');
  }
});

test('team operations every phone has: closed schemas for exactly the conversation surfaces, bounded ids, no attachments', () => {
  const team = 'team_crew';
  const session = 'sess_one';
  const project = 'project_p1';
  const names = Object.keys(contracts.OPERATION_SCHEMAS).filter((name) => name.startsWith('team.') && requirementFor(name).level === 'standard').sort();
  assert.deepEqual(names, [
    'team.channel.messages', 'team.channel.post', 'team.channel.react', 'team.channels.list', 'team.dm.open', 'team.list',
    'team.project.approval.resolve', 'team.project.ask_jenny', 'team.project.conversation.close',
    'team.project.conversation.snapshot', 'team.project.conversations', 'team.project.message.post',
    'team.project.queue.remove', 'team.project.thread.post', 'team.project.thread.read', 'team.projects.list',
  ]);
  const ok = { team_id: team, project_id: project, session_id: session, text: 'hi' };
  assert.equal(contracts.validateParams('team.project.message.post', ok), ok);
  assert.equal(contracts.validateParams('team.list', {}) !== null, true);
  for (const extra of [{ attachment_ids: ['rasset_0123456789abcdef'] }, { path: 'C:\\x' }, { member_id: 'member_x' }, { always: 'rule' }]) {
    assert.equal(refusal(() => contracts.validateParams('team.project.message.post', { ...ok, ...extra })), 'invalid_request/bad_params');
    assert.equal(refusal(() => contracts.validateParams('team.channel.post', { team_id: team, channel_id: 'chan_team', text: 'x', ...extra })), 'invalid_request/bad_params');
  }
  const bad = [
    ['team.channels.list', { team_id: '../team' }],
    ['team.channel.messages', { team_id: team, channel_id: 'chan_team', limit: 51 }],
    ['team.channel.messages', { team_id: team, channel_id: 'chan_team', before_seq: 0 }],
    ['team.channel.post', { team_id: team, channel_id: 'general', text: 'x' }],
    ['team.channel.post', { team_id: team, channel_id: 'chan_team', text: '' }],
    ['team.dm.open', { team_id: team, member_ids: [] }],
    ['team.dm.open', { team_id: team, member_ids: ['member_a', 'member_a'] }],
    ['team.dm.open', { team_id: team, member_ids: Array.from({ length: 8 }, (_, n) => `member_${n}`) }],
    ['team.project.conversation.snapshot', { team_id: team, session_id: 'session_1' }],
    ['team.project.thread.post', { team_id: team, project_id: project, session_id: session, root_id: 'm1', root_kind: 'attachment', text: 'x' }],
    ['team.project.approval.resolve', { team_id: team, session_id: session, stream_id: 's', approval_id: 'a', decision_revision: 'd', decision: 'always' }],
    // JB-240: Allow once names the digest of the text shown; the digest is 64 hex characters.
    ['team.project.approval.resolve', { team_id: team, session_id: session, stream_id: 's', approval_id: 'a', decision_revision: 'd', decision: 'approve_once' }],
    ['team.project.approval.resolve', { team_id: team, session_id: session, stream_id: 's', approval_id: 'a', decision_revision: 'd', decision: 'deny', display_digest: 'xyz' }],
    ['team.project.queue.remove', { team_id: team, project_id: project, session_id: session, queue_id: 'q_short' }],
  ];
  for (const [operation, params] of bad) {
    assert.equal(refusal(() => contracts.validateParams(operation, params)), 'invalid_request/bad_params', `${operation} ${JSON.stringify(params)}`);
  }
  const resolve = { team_id: team, session_id: session, stream_id: 's', approval_id: 'a', decision_revision: 'd' };
  assert.equal(refusal(() => contracts.validateParams('team.project.approval.resolve', { ...resolve, decision: 'approve_once', display_digest: 'a'.repeat(64) })), 'accepted');
  assert.equal(refusal(() => contracts.validateParams('team.project.approval.resolve', { ...resolve, decision: 'deny' })), 'accepted');
  const huge = 'é'.repeat(16000);
  assert.equal(refusal(() => contracts.validateParams('team.channel.post', { team_id: team, channel_id: 'chan_team', text: huge })), 'accepted');
  assert.equal(
    refusal(() => contracts.validateParams('team.project.approval.resolve', {
      team_id: team, session_id: session, stream_id: 's', approval_id: 'a', decision_revision: 'd', decision: 'deny_guided', guidance: 'é'.repeat(1500),
    })),
    'payload_too_large/field_too_large',
  );
});

test('A12: chat search and read-only files are closed operations with bounded paths and queries', () => {
  const check = (operation, params) => refusal(() => contracts.validateParams(operation, params));
  const query = (length) => 'q'.repeat(length);
  const path = 'p'.repeat(REMOTE_LIMITS.FILE_PATH_MAX);
  assert.equal(check('chats.search', { query: query(REMOTE_LIMITS.SEARCH_QUERY_MIN) }), 'accepted');
  assert.equal(check('chats.search', { query: query(REMOTE_LIMITS.SEARCH_QUERY_MAX) }), 'accepted');
  assert.equal(check('files.find', { session_id: 's1', query: 'q' }), 'accepted');
  assert.equal(check('files.list', { session_id: 's1', path: '' }), 'accepted');
  assert.equal(check('files.list', { session_id: 's1' }), 'accepted');
  assert.equal(check('files.read', { session_id: 's1', path }), 'accepted');
  assert.equal(check('files.change', { session_id: 's1', path }), 'accepted');
  assert.equal(check('files.changes', { session_id: 's1' }), 'accepted');
  const bad = [
    ['chats.search', {}],
    ['chats.search', { query: query(REMOTE_LIMITS.SEARCH_QUERY_MIN - 1) }],
    ['chats.search', { query: query(REMOTE_LIMITS.SEARCH_QUERY_MAX + 1) }],
    ['chats.search', { query: 'ok', project_id: 'project_general' }],
    ['files.find', { session_id: 's1', query: '' }],
    ['files.find', { session_id: 's1', query: query(REMOTE_LIMITS.SEARCH_QUERY_MAX + 1) }],
    ['files.find', { query: 'ok' }],
    ['files.list', { session_id: 's1', path: `${path}p` }],
    ['files.list', { path: 'src' }],
    ['files.list', { session_id: '../x' }],
    ['files.read', { session_id: 's1' }],
    ['files.read', { session_id: 's1', path: '' }],
    ['files.read', { session_id: 's1', path: `${path}p` }],
    ['files.read', { session_id: 's1', path: 'a', root: 'C:/' }],
    ['files.change', { session_id: 's1', path: '' }],
    ['files.changes', { session_id: 's1', path: 'a' }],
  ];
  for (const [operation, params] of bad) {
    assert.equal(check(operation, params), 'invalid_request/bad_params', `${operation} ${JSON.stringify(params).slice(0, 80)}`);
  }
});
