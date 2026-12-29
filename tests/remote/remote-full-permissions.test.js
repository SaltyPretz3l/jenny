'use strict';

// new-test-file: what Full control opens on approvals, run modes and the tools that drive the PC; remote-decisions.test.js is at the line cap.
// Row 277, Wave 1. Each case is asked by a phone without Full control, with it but no check, and with both.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteDecisionAdapter } = require('../../services/remote/remote-decision-adapter');
const { createRemoteTurnAdapter } = require('../../services/remote/remote-turn-adapter');
const { createRemotePersonalAdapter } = require('../../services/remote/remote-personal-adapter');
const { createRemotePcAdapter, endPcUse } = require('../../services/remote/remote-pc-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createAuthority } = require('../../services/remote/remote-authority');
const { createDeviceActor, DESKTOP_ONLY_TOOLS } = require('../../services/remote/remote-policy');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { createPrimaryFullAuto } = require('../../services/primary-full-auto');
const { buildExactApprovalPresentation, commandAlwaysAllowScope } = require('../../services/backend/chat-stream-exact-approval');

const phone = (letter) => createDeviceActor({ deviceId: `rdev_${letter.repeat(16)}`, transport: 'loopback_https', sessionEpoch: 'e1' });
const PHONE = phone('A');
const used = [];
const ends = [];
const ctx = (state, checked) => ({
  authority: createAuthority({ stateFor: () => state, isChecked: () => checked, noteUse: (_actor, action) => used.push(action), armedFullAuto: (_actor, end) => { used.push('full_auto_arm'); ends.push(end); } }, PHONE, {}),
});
const PLAIN = ctx('off', false);
const FULL = ctx('on', false);
const CHECKED = ctx('on', true);

function world(session = {}) {
  used.length = 0;
  const calls = { approve: [], deny: [], start: [], prefs: [], created: [], changed: [], parked: [] };
  const sessions = new Map([['s1', { id: 's1', title: 'One', run_mode: 'ask', session_role: 'primary', ...session }], ['s2', { id: 's2', title: 'Two', run_mode: 'ask' }]]);
  const fullAuto = createPrimaryFullAuto({ primarySessionId: () => 's1', getRunMode: (id) => sessions.get(id).run_mode, isEnabled: () => true });
  const parked = [];
  const backend = {
    featureFlags: { tools_browser_use_enabled: true, tools_computer_use_enabled: false },
    configService: { getState: () => ({ defaultRunMode: 'auto' }), getChatUiState: () => ({ safetyMode: 'normal' }) },
    toolExecutor: {
      browserUse: { peek: () => ({ capture: async () => ({ ok: true, data_url: 'data:image/jpeg;base64,QUJD', width: 2, height: 1 }) }) },
      computerUse: { peek: () => ({ lastPicture: (id) => (id === 's1' ? { buffer: Buffer.from('png') } : null) }) },
    },
    pendingToolApprovals: new Map(),
    pendingUserQuestions: new Map(),
    activeStreams: new Map(),
    sessionStore: {
      getSessionSummary: (id) => (sessions.has(id) ? { ...sessions.get(id) } : null), listSessions: () => [...sessions.values()], getSession: () => null,
    },
    approveToolCall(ref, options) { calls.approve.push(options); return backend.pendingToolApprovals.delete(ref); },
    denyToolCall(ref) { calls.deny.push(ref); return backend.pendingToolApprovals.delete(ref); },
    listParkedApprovals: () => ({ ok: true, parked }),
    async answerParkedApproval(answer) { calls.parked.push(answer); return { ok: true, status: 'approved' }; },
    async startChatStream(payload, options) { calls.start.push({ payload, options }); return { streamId: 'st', sessionId: payload.sessionId }; },
    async setSessionPreferences(id, prefs) { calls.prefs.push(prefs); sessions.set(id, { ...sessions.get(id), ...prefs }); return sessions.get(id); },
    async createSession(request) { calls.created.push(request); return { data: { id: 's9', project_id: request.projectId, title: '' } }; },
    emitSessionsChanged: (event) => calls.changed.push(event),
    primaryChatControls: { primarySessionId: () => 's1' },
    primaryFullAuto: fullAuto,
  };
  const sessionAccess = createSessionAccess({ backendService: backend });
  let locked = false;
  const pc = createRemotePcAdapter({ backendService: backend, sessionAccess, isScreenLocked: () => locked, platform: 'win32' });
  const decisions = createRemoteDecisionAdapter({ backendService: backend, sessionAccess });
  const turns = createRemoteTurnAdapter({ backendService: backend, sessionAccess, assets: { take: async () => ({ attachments: [] }) } });
  const personal = createRemotePersonalAdapter({ backendService: backend, sessionAccess, pc, getBootEpoch: () => 'b', getEventCursor: () => 0 });
  const h = { ...decisions.handlers, ...turns.handlers, ...personal.handlers, ...pc.handlers };
  function ask(toolName, toolInput, extra = {}) {
    const approvalId = `approval_${toolName}`;
    const exact = buildExactApprovalPresentation(toolName, toolInput);
    const scope = commandAlwaysAllowScope(toolName, toolInput);
    backend.pendingToolApprovals.set(approvalId, {
      approvalId, streamId: 'st1', sessionId: 's1', callId: 'c1', toolName, toolInput, summary: toolName,
      ...(exact ? { exactApproval: exact, exactApprovalSha256: exact.sha256 || '' } : {}), ...(scope ? { alwaysAllowScope: scope } : {}), ...extra,
    });
  }
  const card = (context) => decisions.listPending('s1', { full: context.authority.isFull() }).approvals[0];
  const answer = (decision, context, more = {}) => {
    const row = card(context);
    return h['approval.resolve'](PHONE, {
      session_id: 's1', stream_id: row.stream_id, approval_id: row.approval_id, call_id: row.call_id, decision_revision: row.decision_revision,
      input_digest: row.input_digest, decision, ...more,
    }, context);
  };
  const part = (n, context, actor = PHONE) => {
    const row = card(context);
    return h['approval.text'](actor, {
      session_id: 's1', stream_id: row.stream_id, approval_id: row.approval_id, call_id: row.call_id, decision_revision: row.decision_revision,
      input_digest: row.input_digest, part: n,
    }, context);
  };
  return { backend, calls, sessions, fullAuto, parked, h, pc, decisions, ask, card, answer, part, lock: (value) => { locked = value; } };
}

test('Always allow gives the rule Desktop\'s own card offers, says which, and nobody else may', async () => {
  const w = world();
  w.ask('run_command', { command: 'npm run lint' });
  assert.equal(w.card(PLAIN).always, undefined, 'a phone without Full control is offered none');
  assert.deepEqual(w.card(FULL).always, { kind: 'prefix', text: w.backend.pendingToolApprovals.get('approval_run_command').alwaysAllowScope.prefix });
  await assert.rejects(w.answer('always_allow', PLAIN), { reason: 'desktop_only', detail: 'always_allow' });
  assert.deepEqual(w.calls.approve, []);
  assert.deepEqual(await w.answer('always_allow', CHECKED), { resolved: true, decision: 'always_allow' });
  assert.deepEqual(w.calls.approve, [{ decision: 'approved', alwaysAllow: true }]);

  w.ask('read_file', { path: 'notes/a.md' });
  assert.deepEqual(w.card(FULL).always, { kind: 'path', text: 'notes/a.md' });
  w.backend.pendingToolApprovals.clear();
  // The words must be about what is saved: every Python run of this chat, or a whole tool by its name.
  w.ask('python_execute', { code: 'print(1)' }, { alwaysAllowScope: { kind: 'chat' } });
  assert.deepEqual(w.card(FULL).always, { kind: 'python', text: '' });
  w.backend.pendingToolApprovals.clear();
  w.ask('mcp_mail_send', { to: 'a@example.com', body: 'Hi' });
  assert.deepEqual(w.card(FULL).always, { kind: 'tool', text: 'mcp_mail_send' });
  w.backend.pendingToolApprovals.clear();
  for (const [tool, input, extra] of [['run_command', { command: 'npm test && rm x' }, {}], ['terminal_run', { command: 'ls' }, {}],
    ['read_file', { path: 'a' }, { oneOffOnly: true }], ['python_execute', { code: 'print(1)' }, {}]]) {
    w.ask(tool, input, extra);
    assert.equal(w.card(FULL).always, undefined, tool);
    await assert.rejects(w.answer('always_allow', CHECKED), { reason: 'invalid_request', detail: 'cannot_always' }, tool);
    w.backend.pendingToolApprovals.clear();
  }
  assert.equal(w.calls.approve.length, 1);
});

test('a tool that changes Jenny or the PC: details on the card, Allow only with the check, never blind', async () => {
  for (const tool of DESKTOP_ONLY_TOOLS) {
    const w = world();
    w.ask(tool, { command: 'whoami', purpose: 'Look around' });
    assert.equal(w.card(PLAIN).can_allow, false, tool);
    await assert.rejects(w.answer('approve_once', PLAIN), { reason: 'desktop_only', detail: 'tool' }, tool);
    assert.equal(w.card(FULL).can_allow, true, tool);
    assert.match(JSON.stringify(w.card(FULL).exact), /whoami/, `${tool} shows what it would do`);
    await assert.rejects(w.answer('approve_once', FULL), { reason: 'check_needed' }, tool);
    await w.answer('approve_once', CHECKED);
    assert.deepEqual(w.calls.approve, [{ decision: 'approved' }], tool);
    assert.deepEqual(used, ['full_tool']);
  }
  const w = world();
  w.ask('browser', { action: 'click', ref: 'e12' }, { cardFields: { browser_approval: { kind: 'click', host: 'shop.example', url: 'https://shop.example/cart', label: 'Buy' } } });
  assert.deepEqual(w.card(FULL).exact.fields.slice(0, 3), [
    { name: 'site', text: 'shop.example' }, { name: 'page', text: 'https://shop.example/cart' }, { name: 'button', text: 'Buy' }]);
  await w.answer('deny', PLAIN);
  assert.equal(w.calls.deny.length, 1, 'any phone may still say no');
});

test('Show all: a long command opens in parts, and Allow only after this phone got the last one', async () => {
  const w = world();
  const command = `echo ${'x'.repeat(REMOTE_LIMITS.APPROVAL_TEXT_PART_CHARS * 2)}`;
  w.ask('run_command', { command });
  assert.deepEqual([w.card(PLAIN).can_allow, w.card(PLAIN).show_all], [false, undefined]);
  assert.deepEqual([w.card(FULL).can_allow, w.card(FULL).show_all], [false, true]);
  const first = await w.part(0, FULL);
  assert.equal(first.parts, 3);
  await w.part(2, FULL);
  await assert.rejects(w.answer('approve_once', FULL), { detail: 'cannot_allow' }, 'a part is missing');
  await w.part(1, FULL, phone('B'));
  await assert.rejects(w.answer('approve_once', FULL), { detail: 'cannot_allow' }, 'another phone read it, not this one');
  await assert.rejects(w.part(3, FULL), { detail: 'bad_part' });
  const second = await w.part(1, FULL);
  assert.equal(first.text + second.text + (await w.part(2, FULL)).text, command);
  await assert.rejects(w.answer('approve_once', PLAIN), { detail: 'cannot_allow' });
  await w.answer('approve_once', FULL);
  assert.deepEqual(w.calls.approve, [{ decision: 'approved' }]);
  // Too long to be bound at all: Desktop cannot allow it either.
  w.ask('run_command', { command: 'y'.repeat(40 * 1024) });
  assert.equal(w.card(FULL).show_all, undefined);
  await assert.rejects(w.part(0, FULL), { detail: 'cannot_allow' });
});

test('a tool whose summary names only the tool shows its arguments, without the secrets Desktop hides', async () => {
  const w = world();
  w.ask('mcp_mail_send', { to: 'a@example.com', api_key: 'MARKER_KEY', headers: { Authorization: 'MARKER_AUTH' }, note: `key sk-${'a'.repeat(24)} end`, long: 'n'.repeat(900) });
  const fields = Object.fromEntries(w.card(FULL).exact.fields.map((field) => [field.name, field.text]));
  assert.equal(fields.to, 'a@example.com');
  assert.equal(fields.long.length, 900, 'never quietly shortened');
  assert.doesNotMatch(JSON.stringify(w.card(FULL)), /MARKER_|sk-a/);
  w.backend.pendingToolApprovals.clear();
  w.ask('computer', { action: 'type', text: 'MARKER_TYPED' });
  assert.doesNotMatch(JSON.stringify([w.card(FULL), await w.part(0, FULL)]), /MARKER_TYPED/);
});

test('a chat locked down while the teams are asked is not in the answer', async () => {
  const w = world();
  w.ask('read_file', { path: 'a' });
  const { handlers } = createRemoteDecisionAdapter({
    backendService: w.backend, sessionAccess: createSessionAccess({ backendService: w.backend }),
    getTeamInboxItems: async () => { w.sessions.get('s1').lockdown = true; return []; },
  });
  assert.deepEqual(await handlers['inbox.list'](PHONE, {}), { items: [] });
});

test('Show all never sends the hidden contents of a private file', async () => {
  const w = world();
  w.ask('write_file', { path: '.env', content: 'TOKEN=MARKER_SECRET\n' });
  const text = JSON.stringify([w.card(FULL), await w.part(0, FULL).catch((error) => error.detail)]);
  assert.doesNotMatch(text, /MARKER_SECRET/);
});

test('a stored request: Show all and Allow once with Full control, never Always allow, as on Desktop', async () => {
  const w = world();
  const long = 'z'.repeat(REMOTE_LIMITS.APPROVAL_TEXT_PART_CHARS + 5);
  w.parked.push({ parked_id: 'p1', status: 'parked', session_id: 's1', call_id: 'c9', tool_name: 'run_command', preview: 'Run', exact_approval: { fields: [{ name: 'command', text: long }], sha256: 'b'.repeat(64) } });
  const ids = { parked_id: 'p1', call_id: 'c9', input_digest: 'b'.repeat(64) };
  const resolve = (decision, context) => w.h['parked.resolve'](PHONE, { ...ids, decision }, context);
  await assert.rejects(resolve('approve_once', FULL), { detail: 'cannot_allow' });
  assert.equal((await w.h['parked.text'](PHONE, { ...ids, part: 0 }, FULL)).parts, 2);
  await w.h['parked.text'](PHONE, { ...ids, part: 1 }, FULL);
  for (const context of [PLAIN, CHECKED]) await assert.rejects(resolve('always_allow', context), { reason: 'desktop_only', detail: 'always_allow' });
  await resolve('approve_once', FULL);
  assert.deepEqual(w.calls.parked, [{ parked_id: 'p1', decision: 'approve' }]);
});

test('a plan into Auto is the plan tool\'s own answer, and only with Full control', async () => {
  const w = world();
  w.ask('exit_plan_mode', { title: 'T', steps: ['one', 'x'.repeat(REMOTE_LIMITS.APPROVAL_TEXT_PART_CHARS)], notes: 'n' });
  const long = w.card(FULL);
  assert.deepEqual([long.can_allow, long.show_all, long.always], [false, true, undefined]);
  await assert.rejects(w.h['plan.decide'](PHONE, {
    session_id: 's1', stream_id: 'st1', approval_id: long.approval_id, decision_revision: long.decision_revision, decision: 'approve_auto', input_digest: long.input_digest,
  }, CHECKED), { detail: 'cannot_allow' }, 'not read whole');
  w.ask('exit_plan_mode', { title: 'T', steps: ['one', 'two'], notes: 'n' });
  const row = w.card(FULL);
  assert.deepEqual(row.exact.fields, [{ name: 'title', text: 'T' }, { name: 'steps', text: '1. one\n2. two' }, { name: 'notes', text: 'n' }]);
  const params = { session_id: 's1', stream_id: 'st1', approval_id: row.approval_id, decision_revision: row.decision_revision, decision: 'approve_auto' };
  await assert.rejects(w.h['plan.decide'](PHONE, params, PLAIN), { reason: 'desktop_only', detail: 'run_mode' });
  await assert.rejects(w.h['plan.decide'](PHONE, { ...params, decision_revision: 'dec_AAAAAAAAAAAAAAAAAAAA' }, CHECKED), { reason: 'stale_approval' });
  await assert.rejects(w.h['plan.decide'](PHONE, params, CHECKED), { reason: 'stale_approval' }, 'the plan on screen must be named');
  await w.h['plan.decide'](PHONE, { ...params, input_digest: row.input_digest }, CHECKED);
  assert.deepEqual(w.calls.approve, [{ decision: 'approved_auto' }]);
});

test('Auto and Full Auto: only the Jenny chat arms, any phone may end it, and a new chat keeps Auto while the check holds', async () => {
  const w = world();
  await assert.rejects(w.h['sessions.preferences'](PHONE, { session_id: 's1', run_mode: 'auto' }, PLAIN), { reason: 'desktop_only', detail: 'run_mode' });
  const { preferences } = await w.h['sessions.preferences'](PHONE, { session_id: 's2', run_mode: 'auto' }, CHECKED);
  assert.equal(preferences.run_mode, 'auto');
  assert.equal(preferences.full_auto, undefined, 'another chat has no Full Auto');
  assert.deepEqual(w.calls.changed, [{ session_ids: ['s2'] }]);
  await assert.rejects(w.h['full_auto.arm'](PHONE, { session_id: 's2' }, CHECKED), { detail: 'full_auto_unavailable' });
  await w.h['full_auto.arm'](PHONE, { session_id: 's1' }, CHECKED);
  assert.deepEqual([w.fullAuto.isArmed('s1'), w.sessions.get('s1').run_mode], [true, 'auto']);
  assert.deepEqual(used, ['full_auto_arm'], 'logged once it is on, not when it was refused');
  await w.h['full_auto.disarm'](PHONE, { session_id: 's1' }, PLAIN);
  assert.equal(w.fullAuto.isArmed('s1'), false);
  // The owner turns it on at the PC; then the phone that once had it on is removed.
  const phoneGone = ends.pop();
  w.fullAuto.arm();
  phoneGone();
  assert.equal(w.fullAuto.isArmed('s1'), true, 'only what the phone turned on ends with it');
  w.fullAuto.disarm('test');
  await w.h['full_auto.arm'](PHONE, { session_id: 's1' }, CHECKED);
  ends.pop()();
  assert.equal(w.fullAuto.isArmed('s1'), false);

  for (const context of [PLAIN, FULL, CHECKED]) await w.h['sessions.create'](PHONE, { project_id: 'project_general' }, context);
  assert.deepEqual(w.calls.created.map((request) => request.preferences?.run_mode), ['ask', 'ask', undefined]);
  assert.equal(used.at(-1), 'run_mode_auto', 'a chat made in Auto is in the log too');
});

test('the browser and the computer: switched per chat, kept beside the other switches, and driven only after the check', async () => {
  const w = world({ tool_category_overrides: { web: false } });
  const switchTo = (tools, context) => w.h['sessions.preferences'](PHONE, { session_id: 's1', tools }, context);
  await assert.rejects(switchTo({ computer: true }, CHECKED), { detail: 'tool_unavailable' }, 'Computer Use is off in this Jenny');
  const { preferences } = await switchTo({ browser: true }, CHECKED);
  assert.deepEqual(w.calls.prefs, [{ tool_category_overrides: { web: false, browser_use: true } }]);
  assert.deepEqual(preferences.pc_tools, { computer: { on: false, available: false }, browser: { on: true, available: true }, locked: false });

  const send = (context) => w.h['chat.send'](PHONE, { session_id: 's1', text: 'Go' }, context);
  await send(PLAIN);
  assert.equal(w.calls.start[0].payload.toolPreferences.families.browser_use, false);
  assert.deepEqual(w.calls.start[0].options, { remoteControl: true, remoteDevice: true });
  await assert.rejects(send(FULL), { reason: 'check_needed' });
  await send(CHECKED);
  assert.equal(w.calls.start[1].payload.toolPreferences.families.browser_use, true);
  assert.deepEqual(w.calls.start[1].options, { remoteControl: false, remoteDevice: true }, 'the model is not told these tools are PC-only');
  await assert.rejects(w.h['chat.steer'](PHONE, { session_id: 's1', text: 'Left' }, PLAIN), { reason: 'desktop_only', detail: 'computer_use' });
  await assert.rejects(w.h['chat.steer'](PHONE, { session_id: 's1', text: 'Left' }, FULL), { reason: 'check_needed' });

  w.ask('read_file', { path: 'a' });
  await assert.rejects(w.answer('approve_once', PLAIN), { reason: 'desktop_only', detail: 'computer_use' });
  await assert.rejects(w.answer('approve_once', FULL), { reason: 'check_needed' });
});

test('the latest picture: the program first, then the page, nothing when both are off or the chat is hidden', async () => {
  const w = world({ tool_category_overrides: { computer_use: true, browser_use: true } });
  const look = async (id = 's1') => {
    const { tag, ...rest } = await w.h['pc.picture'](PHONE, { session_id: id });
    assert.equal(tag !== '', rest.picture !== '');
    return rest;
  };
  const { tag } = await w.h['pc.picture'](PHONE, { session_id: 's1' });
  assert.deepEqual(await w.h['pc.picture'](PHONE, { session_id: 's1', seen: tag }), { kind: 'computer', tag, picture: '', locked: false }, 'not sent twice');
  assert.deepEqual(await look(), { kind: 'computer', picture: `data:image/png;base64,${Buffer.from('png').toString('base64')}`, locked: false });
  w.lock(true);
  w.backend.toolExecutor.computerUse.peek = () => null;
  assert.deepEqual(await look(), { kind: 'browser', picture: 'data:image/jpeg;base64,QUJD', locked: true });
  assert.deepEqual(await look('s2'), { kind: '', picture: '', locked: true });
  w.sessions.get('s1').lockdown = true;
  await assert.rejects(look(), { reason: 'not_found' });
});

test('JB-516: Show all of a stored request with no text to show is refused, not a failure', async () => {
  const sha = 'b'.repeat(64);
  for (const exact of [undefined, null, { sha256: sha, too_large: true }, { sha256: sha }, { fields: [] }]) {
    const w = world();
    w.parked.push({ parked_id: 'p1', status: 'parked', session_id: 's1', call_id: 'c9', tool_name: 'run_command', preview: 'Run', exact_approval: exact });
    const ids = { parked_id: 'p1', call_id: 'c9', input_digest: exact?.sha256 || '0'.repeat(64) };
    await assert.rejects(w.h['parked.text'](PHONE, { ...ids, part: 0 }, FULL), { reason: 'invalid_request', detail: 'cannot_allow' }, JSON.stringify(exact) || 'none');
  }
});

test('more tools for a chat that runs in Auto asks for the check; in Ask it does not (JB-559)', async () => {
  const { WIDENS_AUTO } = require('../../services/remote/remote-authority');
  for (const [mode, asks] of [['auto', true], ['ask', false]]) {
    const w = world({ run_mode: mode });
    const on = () => w.h['sessions.preferences'](PHONE, { session_id: 's1', switches: { terminal: true } }, FULL);
    if (asks) await assert.rejects(on(), { reason: 'check_needed' }); else await on();
    await w.h['sessions.preferences'](PHONE, { session_id: 's1', switches: { terminal: false } }, FULL);
    await w.h['sessions.preferences'](PHONE, { session_id: 's1', switches: { terminal: true } }, CHECKED);
  }
  assert.equal(WIDENS_AUTO.requirement.check, true);
});

test('the PC\'s Stop on a phone\'s use of the browser or this PC: both switches go off, the others stay (JB-555)', async () => {
  const w = world({ tool_category_overrides: { browser_use: true, computer_use: true, web_search: false } });
  await endPcUse(w.backend, 's1');
  assert.deepEqual(w.calls.prefs, [{ tool_category_overrides: { browser_use: false, computer_use: false, web_search: false } }]);
});
