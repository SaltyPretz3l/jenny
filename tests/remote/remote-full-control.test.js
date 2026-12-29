'use strict';

// Full control for one paired phone (row 277): who may run what, the passkey set-up and check, and the hour.
// new-test-file: a new surface (authority levels, passkeys, the action log) with its own files.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const authority = require('../../services/remote/remote-authority');
const { OPERATION_SCHEMAS } = require('../../services/remote/remote-contracts');
const { createRemoteActionLog, ENTRIES_MAX } = require('../../services/remote/remote-action-log');
const { createRemoteCommandRouter } = require('../../services/remote/remote-command-router');
const { createRemoteDeviceStore, RECORD_KEY } = require('../../services/remote/remote-device-store');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { createRemoteFullControl } = require('../../services/remote/remote-full-control');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { RemoteError } = require('../../services/remote/remote-errors');
const { createFakeAuthenticator } = require('./helpers/fake-authenticator');
const { API, ORIGIN, call, pairPhone, setup: setupWorld } = require('./helpers/remote-e2e-world');

const OTHER = 'https://jenny.example.net';
const LAN = 'http://192.168.1.20:41720';

async function refusal(run) {
  try { await run(); } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err && err.stack}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

function world(fullOptions = {}) {
  const clock = { at: 1_800_000_000_000 };
  const values = new Map();
  const secure = {
    fail: false,
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { if (secure.fail) throw new Error('locked'); values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
  const options = { getSecureStore: () => secure, now: () => clock.at };
  const store = createRemoteDeviceStore(options);
  const log = [];
  const full = createRemoteFullControl({ deviceStore: store, now: () => clock.at, record: (entry) => log.push(entry.action), ...fullOptions });
  // As the service wires it (remote-control-service.js).
  store.onChange((event) => { if (['revoked', 'signed_out', 'replaced'].includes(event.type)) full.forgetDevice(event.device_id); });
  const phones = new Map();
  function pair(label, origin = ORIGIN, forDeviceId = null) {
    const transport = origin.startsWith('https://') ? 'loopback_https' : 'lan_http';
    const paired = store.addSession({ label, origin, transport, forDeviceId });
    phones.set(paired.token, { origin, transport });
    return paired;
  }
  // The actor of a request arriving now, as the HTTP server builds it.
  function actorOf(paired) {
    const { origin, transport } = phones.get(paired.token);
    const session = store.authenticate(paired.token, origin);
    return createDeviceActor({ deviceId: session.deviceId, label: session.label, transport, sessionEpoch: session.epoch });
  }
  async function turnOn(paired, key) {
    const actor = actorOf(paired);
    full.open(actor.device_id);
    const asked = await full.handlers['full.enroll_options'](actor, {}, { origin: ORIGIN });
    const { code, phone_key: phoneKey } = await full.handlers['full.enroll'](actor, key.create(asked), { origin: ORIGIN });
    full.confirm(actor.device_id, code);
    return phoneKey;
  }
  async function check(paired, key, how) {
    const actor = actorOf(paired);
    const asked = await full.handlers['full.check_options'](actor, {}, { origin: ORIGIN });
    return full.handlers['full.check'](actor, key.get(asked, how), { origin: ORIGIN });
  }
  return { clock, values, secure, options, store, full, log, pair, actorOf, turnOn, check };
}

test('every command has one level, and one without a level cannot load', () => {
  authority.buildRequirements(Object.keys(OPERATION_SCHEMAS));
  assert.throws(() => authority.buildRequirements(['chat.send', 'files.write']), /exactly one authority row: files\.write/);
  assert.throws(() => authority.buildRequirements(['team.member.revoke']), /exactly one/);
  // A name nobody declared needs everything, so a missed check upstream still refuses.
  assert.equal(authority.requirementFor('files.write'), authority.FULL_CHECKED);
  const which = (test) => Object.keys(OPERATION_SCHEMAS).filter((operation) => test(authority.requirementFor(operation))).sort();
  // What any paired phone may do, outside a team; a new name here needs a reason (AGENTS.md, remote-control boundary).
  assert.deepEqual(which((need) => need.level === 'standard').filter((operation) => !operation.startsWith('team.')), [
    'approval.resolve', 'chat.pause', 'chat.queue_add', 'chat.queue_edit', 'chat.queue_remove', 'chat.resume', 'chat.send', 'chat.steer', 'chat.stop',
    'chats.bookmarks', 'chats.search', 'device.sign_out', 'files.change', 'files.changes', 'files.find', 'files.list', 'files.read', 'full.enroll', 'full.enroll_options',
    'full.status', 'full_auto.disarm', 'inbox.list', 'parked.resolve', 'plan.decide', 'push.subscribe', 'push.unsubscribe', 'push.vapid_key',
    'questions.answer', 'questions.decline', 'remote.bootstrap', 'sessions.create', 'sessions.list', 'sessions.preferences', 'sessions.snapshot']);
  assert.deepEqual(which((need) => need.check), [
    'chats.delete', 'connections.add', 'connections.approve', 'connections.remove', 'connections.test', 'edits.undo', 'files.create', 'files.move', 'files.put',
    'files.save', 'files.trash', 'full_auto.arm', 'git.commit', 'git.discard', 'git.fetch', 'git.pull', 'git.push', 'git.stage', 'git.switch', 'projects.delete', 'projects.set_folder', 'rules.remove',
    'team.member.admit', 'team.member.remove', 'team.member.set_role', 'team.project.conversation.delete', 'team.project.delete',
    'team.project.member_set', 'team.project.rules.add', 'team.project.rules.answer',
    'terminal.open', 'terminal.read', 'terminal.resize', 'terminal.write']);
  // A project without a chat of it is more than a chat's own folder: any phone reads the one, only Full control the other.
  for (const operation of ['files.list', 'files.find', 'files.read']) {
    assert.deepEqual(authority.contentRules(operation, { session_id: 's1' }), [], operation);
    assert.equal(authority.contentRules(operation, { project_id: 'p1' })[0].requirement.level, 'full', operation);
  }
  assert.equal(authority.requirementFor('full_auto.disarm').level, 'standard', 'any phone may end Full Auto');
});

test('the router refuses a full command until the phone, the address and the check are all right', async () => {
  const w = world();
  const key = createFakeAuthenticator();
  const phone = w.pair('iPhone');
  const lan = w.pair('iPhone', LAN, phone.device.device_id);
  const other = w.pair('iPhone', OTHER, phone.device.device_id);
  const stranger = w.pair('Tablet');
  const ran = [];
  const router = createRemoteCommandRouter({
    handlers: { 'files.write': (_actor, params) => { ran.push(params); return { done: true }; } },
    contracts: { parseEnvelope: (body) => ({ requestId: 'req_00000001', operation: body.operation, params: body.params }), validateParams: () => {} },
    policy: { assertOperationAllowed: () => {}, assertParamsAllowed: () => {} },
    fullControl: w.full,
  });
  let phoneKey = '';
  const write = (paired, origin, checkToken) => refusal(() => router.dispatch(
    w.actorOf(paired), { operation: 'files.write', params: {} }, { origin, phoneKey, checkToken },
  ));

  assert.equal(await write(phone, ORIGIN), 'desktop_only/full_off');
  const made = await w.turnOn(phone, key);
  // The session alone, as a stolen cookie has it, is refused before any check is asked.
  assert.equal(await write(phone, ORIGIN), 'desktop_only/full_no_key');
  phoneKey = 'x'.repeat(43);
  assert.equal(await write(phone, ORIGIN), 'desktop_only/full_no_key');
  phoneKey = made;
  assert.equal(await write(phone, ORIGIN), 'check_needed/null');
  assert.equal(await write(lan, LAN), 'desktop_only/full_needs_https');
  assert.equal(await write(other, OTHER), 'desktop_only/full_other_address');
  assert.equal(await write(stranger, ORIGIN), 'desktop_only/full_off');
  const { check_token: token } = await w.check(phone, key);
  assert.equal(await write(phone, ORIGIN, 'x'.repeat(43)), 'check_needed/null');
  // The token is worth nothing from another phone, or on plain Wi-Fi.
  assert.equal(await write(stranger, ORIGIN, token), 'desktop_only/full_off');
  assert.equal(await write(lan, LAN, token), 'desktop_only/full_needs_https');
  assert.equal(ran.length, 0);
  assert.equal(await write(phone, ORIGIN, token), 'accepted');
  assert.equal(ran.length, 1);
  // The router itself writes the line, once for a burst, and never for a refused command.
  const written = () => w.log.filter((action) => action === 'files_write').length;
  assert.equal(written(), 1);
  await write(phone, ORIGIN, token);
  assert.equal(written(), 1);
  w.clock.at += REMOTE_LIMITS.FULL_LOG_REPEAT_MS;
  await write(phone, ORIGIN, token);
  assert.equal(written(), 2);
});

test('a stolen session that answers the set-up first never gets its code onto the owner\'s own phone', async () => {
  const w = world();
  const phone = w.pair('iPhone');
  const id = phone.device.device_id;
  w.full.open(id);
  // Thief and owner share one cookie, so to the PC they are the same phone.
  const ask = () => w.full.handlers['full.enroll_options'](w.actorOf(phone), {}, { origin: ORIGIN });
  const thief = await w.full.handlers['full.enroll'](w.actorOf(phone), createFakeAuthenticator().create(await ask()), { origin: ORIGIN });
  assert.equal(await refusal(ask), 'pairing_closed/full_already_answered');
  const status = (phoneKey) => w.full.handlers['full.status'](w.actorOf(phone), {}, { origin: ORIGIN, phoneKey });
  const { setup_ends_in_ms: left, ...other } = await status('');
  assert.deepEqual(other, { state: 'off', setup: 'confirm_on_pc', checked_for_ms: 0 });
  assert.ok(left > 0 && left <= 3 * 60 * 1000, 'the time left, so a phone knows when it is over');
  assert.equal((await status(thief.phone_key)).code, thief.code, 'the page that made the passkey sees it again after a reload');
  // The same phone's page on plain Wi-Fi, or at another address, cannot answer: it is told so, and never warned.
  for (const [actor, origin] of [[{ ...w.actorOf(phone), secure_context: false }, 'http://192.168.1.5:47820'], [w.actorOf(phone), 'https://other.example']]) {
    const seen = await w.full.handlers['full.status'](actor, {}, { origin, phoneKey: thief.phone_key });
    assert.equal(seen.setup, 'other_address');
    assert.equal(seen.code, undefined);
  }

  // Pairing the phone again, or signing it out, ends the set-up with the session it came from.
  w.pair('iPhone', ORIGIN, id);
  assert.equal(w.full.view().setup, null);
  assert.equal(await refusal(() => w.full.confirm(id, thief.code)), 'pairing_closed/full_not_open');
});

test('set-up: only the named phone, over HTTPS, once, inside three minutes, and only after the PC confirms the code', async () => {
  const w = world();
  const phone = w.pair('iPhone');
  const lan = w.pair('iPhone', LAN, phone.device.device_id);
  const stranger = w.pair('Tablet');
  const ask = (paired, origin) => w.full.handlers['full.enroll_options'](w.actorOf(paired), {}, { origin });
  assert.equal(await refusal(() => ask(phone, ORIGIN)), 'pairing_closed/full_not_open');
  w.full.open(phone.device.device_id);
  assert.equal(await refusal(() => ask(stranger, ORIGIN)), 'pairing_closed/full_not_open');
  assert.equal(await refusal(() => ask(lan, LAN)), 'desktop_only/full_needs_https');

  const asked = await ask(phone, ORIGIN);
  assert.equal(asked.rp_id, new URL(ORIGIN).hostname);
  const { code, phone_key: phoneKey } = await w.full.handlers['full.enroll'](w.actorOf(phone), createFakeAuthenticator().create(asked), { origin: ORIGIN });
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.equal(w.full.view().setup.code, code);
  // A second answer gets no code, so two screens can never agree on a key the owner's phone did not make.
  const late = createFakeAuthenticator().create(asked);
  assert.equal(await refusal(() => w.full.handlers['full.enroll'](w.actorOf(phone), late, { origin: ORIGIN })), 'pairing_closed/full_already_answered');
  assert.equal(w.full.stateFor(w.actorOf(phone), { origin: ORIGIN, phoneKey }), 'off');
  assert.equal(await refusal(() => w.full.confirm(phone.device.device_id, 'ZZZZZZ')), 'invalid_request/full_code_changed');
  assert.equal(await refusal(() => w.full.confirm(stranger.device.device_id, code)), 'pairing_closed/full_not_open');
  w.full.confirm(phone.device.device_id, code);
  assert.equal(w.full.stateFor(w.actorOf(phone), { origin: ORIGIN, phoneKey }), 'on');
  assert.equal(w.full.view().setup, null);

  w.full.open(stranger.device.device_id);
  w.clock.at += REMOTE_LIMITS.FULL_ENROLL_TTL_MS;
  assert.equal(await refusal(() => ask(stranger, ORIGIN)), 'pairing_closed/full_not_open');
  assert.equal(await refusal(() => w.full.open('rdev_000000000000000000000000')), 'not_found/null');
});

test('a new passkey is refused unless it answers this challenge, here, with the person verified', async () => {
  const key = createFakeAuthenticator();
  const cases = [
    ['another origin', (asked) => key.create(asked, { origin: 'https://evil.example' }), 'passkey_origin'],
    ['another port', (asked) => key.create(asked, { origin: `${ORIGIN}:8443` }), 'passkey_origin'],
    ['another site', (asked) => key.create({ ...asked, rp_id: 'evil.example' }, { origin: ORIGIN }), 'passkey_origin'],
    ['a frame', (asked) => key.create(asked, { extra: { crossOrigin: true } }), 'passkey_origin'],
    ['another challenge', (asked) => key.create({ ...asked, challenge: 'A'.repeat(43) }), 'passkey_challenge'],
    ['a check instead', (asked) => key.create(asked, { type: 'webauthn.get' }), 'passkey_client_data'],
    ['a tap only', (asked) => key.create(asked, { flags: 0x41 }), 'passkey_not_verified'],
    ['another id', (asked) => ({ ...key.create(asked), credential_id: createFakeAuthenticator().credentialId }), 'passkey_credential'],
    ['a key of another kind', (asked) => ({ ...key.create(asked), algorithm: -257 }), 'passkey_key'],
    ['no key', (asked) => ({ ...key.create(asked), public_key: 'AAAA' }), 'passkey_key'],
  ];
  for (const [name, answer, detail] of cases) {
    const w = world();
    const phone = w.pair('iPhone');
    w.full.open(phone.device.device_id);
    const asked = await w.full.handlers['full.enroll_options'](w.actorOf(phone), {}, { origin: ORIGIN });
    assert.equal(await refusal(() => w.full.handlers['full.enroll'](w.actorOf(phone), answer(asked), { origin: ORIGIN })), `invalid_request/${detail}`, name);
    assert.equal(w.full.view().setup.step, 'waiting', name);
  }
});

test('a check is refused unless this passkey signed this challenge once, with the person verified', async () => {
  const w = world();
  const key = createFakeAuthenticator();
  const phone = w.pair('iPhone');
  await w.turnOn(phone, key);
  assert.equal(await refusal(() => w.check(phone, createFakeAuthenticator())), 'invalid_request/passkey_credential');
  assert.equal(await refusal(() => w.check(phone, key, { flags: 0x01 })), 'invalid_request/passkey_not_verified');
  assert.equal(await refusal(() => w.check(phone, key, { origin: 'https://evil.example' })), 'invalid_request/passkey_origin');
  assert.equal(await refusal(() => w.check(phone, key, { type: 'webauthn.create' })), 'invalid_request/passkey_client_data');
  const forger = createFakeAuthenticator();
  assert.equal(
    await refusal(() => w.check(phone, { get: (asked, how) => ({ ...forger.get(asked, how), credential_id: key.credentialId }) })),
    'invalid_request/passkey_signature',
  );

  const actor = w.actorOf(phone);
  const asked = await w.full.handlers['full.check_options'](actor, {}, { origin: ORIGIN });
  const answer = key.get(asked);
  assert.ok((await w.full.handlers['full.check'](actor, answer, { origin: ORIGIN })).check_token);
  // Replayed, late, and never asked for.
  assert.equal(await refusal(() => w.full.handlers['full.check'](actor, answer, { origin: ORIGIN })), 'invalid_request/passkey_challenge');
  const slow = await w.full.handlers['full.check_options'](actor, {}, { origin: ORIGIN });
  w.clock.at += REMOTE_LIMITS.FULL_CHALLENGE_TTL_MS;
  assert.equal(await refusal(() => w.full.handlers['full.check'](actor, key.get(slow), { origin: ORIGIN })), 'invalid_request/passkey_challenge');
  // A run of failed checks is one line a minute: it cannot push the earlier lines out of the log.
  assert.equal(w.log.filter((action) => action === 'check_failed').length, 1);
});

test('an RSA passkey works too', async () => {
  const w = world();
  const key = createFakeAuthenticator({ algorithm: -257 });
  const phone = w.pair('PC tablet');
  await w.turnOn(phone, key);
  assert.ok((await w.check(phone, key)).check_token);
});

test('the hour ends by itself, on a sign-out, a removal, a stop, and is per phone', async () => {
  assert.equal(REMOTE_LIMITS.FULL_CHECK_TTL_MS, 3_600_000);
  const enders = [
    ['one hour', (w) => { w.clock.at += REMOTE_LIMITS.FULL_CHECK_TTL_MS; }],
    ['a new session on this phone', (w, phone) => { w.pair('iPhone', ORIGIN, phone.device.device_id); }],
    ['Full control taken away', (w, phone) => { w.full.remove(phone.device.device_id); }],
    ['a stop, Force local or quit', (w) => { w.full.clear(); }],
    ['the phone removed', (w, phone) => { w.store.revokeDevice(phone.device.device_id); }],
  ];
  for (const [name, end] of enders) {
    const w = world();
    const key = createFakeAuthenticator();
    const phone = w.pair('iPhone');
    await w.turnOn(phone, key);
    const actor = w.actorOf(phone);
    const { check_token: checkToken, checked_for_ms: left } = await w.check(phone, key);
    // The same actor before and after: what ends the hour is the event, not a later request's epoch.
    const now = () => w.full.isChecked(actor, { origin: ORIGIN, checkToken });
    assert.equal(now(), true, name);
    assert.equal(left, 3_600_000, 'time left, as the two clocks may differ');
    end(w, phone);
    assert.equal(now(), false, name);
  }
});

test('Full Auto a phone turned on ends with that phone, its Full control or Remote Control, not with another phone', async () => {
  for (const [name, end] of [['stopped', (w) => w.full.clear()], ['taken away', (w, id) => w.full.remove(id)], ['removed', (w, id) => w.store.revokeDevice(id)]]) {
    const w = world();
    const phone = w.pair('iPhone');
    const other = w.pair('Tablet');
    const key = createFakeAuthenticator();
    await w.turnOn(phone, key);
    await w.check(phone, key);
    let ended = 0;
    w.full.armedFullAuto(w.actorOf(phone), () => { ended += 1; });
    w.full.armedFullAuto(w.actorOf(phone), () => { ended += 1; });
    assert.equal(w.log.filter((action) => action === 'full_auto_arm').length, 2, 'each time is in the log, so the PC says so each time');
    w.store.revokeDevice(other.device.device_id);
    assert.equal(ended, 0, name);
    end(w, phone.device.device_id);
    w.full.clear();
    assert.equal(ended, 1, name);
  }
});

test('Full Auto a phone turned on ends with the hour, and a new check in between carries it on (JB-552)', async () => {
  const waits = [];
  const w = world({ setTimer: (run, delay) => { waits.push({ run, delay }); return null; } });
  const key = createFakeAuthenticator();
  const phone = w.pair('iPhone');
  await w.turnOn(phone, key);
  await w.check(phone, key);
  let ended = 0;
  w.full.armedFullAuto(w.actorOf(phone), () => { ended += 1; });
  assert.deepEqual(waits.map((wait) => wait.delay), [REMOTE_LIMITS.FULL_CHECK_TTL_MS]);
  w.clock.at += REMOTE_LIMITS.FULL_CHECK_TTL_MS / 2;
  await w.check(phone, key);
  w.clock.at += REMOTE_LIMITS.FULL_CHECK_TTL_MS / 2;
  waits.shift().run();
  assert.equal(ended, 0, 'checked again half an hour ago');
  assert.equal(waits[0].delay, REMOTE_LIMITS.FULL_CHECK_TTL_MS / 2);
  w.clock.at += REMOTE_LIMITS.FULL_CHECK_TTL_MS / 2;
  waits.shift().run();
  assert.equal(ended, 1);
  assert.equal(waits.length, 0);
});

test('the chats a phone used the browser or this PC in are named once, to the PC\'s button (JB-555)', () => {
  const w = world();
  const phone = w.pair('iPhone');
  const id = phone.device.device_id;
  const may = authority.createAuthority({ stateFor: () => 'on', isChecked: () => true, noteUse: () => {}, usedPcIn: w.full.usedPcIn }, w.actorOf(phone), {});
  may.demand(authority.PC_TOOLS, 's1');
  may.demand(authority.PC_TOOLS, 's1');
  may.demand(authority.RAISES_RUN_MODE, 's2');
  assert.deepEqual(w.full.takePcChats(id), ['s1']);
  assert.deepEqual(w.full.takePcChats(id), []);
  // The switches stay on when the phone goes or Remote Control stops, so the button keeps its chats (JB-578).
  may.demand(authority.PC_TOOLS, 's1');
  w.full.forgetDevice(id);
  w.full.clear();
  assert.deepEqual(w.full.takePcChats(id), ['s1']);
});

test('a terminal is held for its own phone: the PC can end it, and it goes with the phone but not with another', async () => {
  const w = world();
  const [phone, other] = [w.pair('iPhone'), w.pair('Tablet')];
  const key = createFakeAuthenticator();
  await w.turnOn(phone, key);
  await w.check(phone, key);
  const id = phone.device.device_id;
  const ended = [];
  const open = (paired, name) => w.full.openedTerminal(w.actorOf(paired), () => { ended.push(name); });
  const letGo = open(phone, 'first');
  open(other, 'theirs');
  w.full.armedFullAuto(w.actorOf(phone), () => { ended.push('auto'); });
  letGo();
  w.full.endTerminal(id);
  assert.deepEqual(ended, [], 'one that ended by itself is not ended again');
  open(phone, 'second');
  letGo();
  w.full.endTerminal(id);
  assert.deepEqual(ended, ['second'], 'an old release does not let go of a newer one');
  open(phone, 'third');
  w.store.revokeDevice(id);
  assert.deepEqual(ended.sort(), ['auto', 'second', 'third']);
  w.full.clear();
  assert.deepEqual(ended.sort(), ['auto', 'second', 'theirs', 'third']);
  assert.equal(w.log.filter((action) => action === 'terminal_open').length, 4);
});

test('whether the hour still runs is asked without a check token, and ends with everything that ends it', async () => {
  const w = world();
  const key = createFakeAuthenticator();
  const phone = w.pair('iPhone');
  await w.turnOn(phone, key);
  const actor = w.actorOf(phone);
  assert.equal(w.full.holdsCheck(actor), false);
  await w.check(phone, key);
  assert.equal(w.full.holdsCheck(actor), true);
  w.clock.at += 3_600_000;
  assert.equal(w.full.holdsCheck(actor), false);
  await w.check(phone, key);
  w.full.remove(actor.device_id);
  assert.equal(w.full.holdsCheck(actor), false);
});

test('the store keeps the passkey, never projects it, and reads damage as a standard phone', async () => {
  const w = world();
  const phone = w.pair('iPhone');
  await w.turnOn(phone, createFakeAuthenticator());
  const id = phone.device.device_id;
  const listed = w.store.listDevices()[0];
  assert.deepEqual(listed.full_control, { origin: ORIGIN, confirmed_at: w.clock.at });
  const saved = w.store.fullControl(id);
  const seen = JSON.stringify([listed, w.full.view()]);
  assert.ok(!seen.includes(saved.publicKey) && !seen.includes(saved.keyHash));
  assert.deepEqual(createRemoteDeviceStore(w.options).fullControl(id), saved);

  const text = w.values.get(RECORD_KEY);
  for (const change of [{ key_hash: '' }, { public_key: 'AAAA' }, { origin: LAN }, { algorithm: -8 }, { confirmed_at: 0 }, { credential_id: '../x' }]) {
    const record = JSON.parse(text);
    Object.assign(record.devices[0].full_control, change);
    w.values.set(RECORD_KEY, JSON.stringify(record));
    const read = createRemoteDeviceStore(w.options);
    assert.equal(read.fullControl(id), null, JSON.stringify(change));
    assert.equal(read.count(), 1, 'the phone itself stays paired');
  }
});

test('a write that fails turns nothing on, and never leaves a check in force', async () => {
  const w = world();
  const key = createFakeAuthenticator();
  const phone = w.pair('iPhone');
  const id = phone.device.device_id;
  w.secure.fail = true;
  await assert.rejects(w.turnOn(phone, key), { reason: 'not_reachable' });
  w.secure.fail = false;
  assert.equal(w.full.stateFor(w.actorOf(phone), { origin: ORIGIN }), 'off');
  const phoneKey = await w.turnOn(phone, key);
  const { check_token: checkToken } = await w.check(phone, key);
  w.secure.fail = true;
  assert.throws(() => w.full.remove(id), { reason: 'not_reachable' });
  assert.equal(w.full.isChecked(w.actorOf(phone), { origin: ORIGIN, checkToken }), false);
  assert.equal(w.full.stateFor(w.actorOf(phone), { origin: ORIGIN, phoneKey }), 'off', 'taken away also when the write failed');
});

test('end to end: the PC opens it, the phone enrols and checks, and a stolen cookie alone gets nothing', async (t) => {
  const w = await setupWorld(t);
  const phone = await pairPhone(w);
  const key = createFakeAuthenticator();
  const step = (payload) => w.service.handle('setFullControl', { device_id: phone.deviceId, ...payload });
  let phoneKey = '';
  const post = (operation, params = {}, headers = {}) => call(w.port, {
    method: 'POST', path: `${API}/command`,
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Cookie: phone.cookie, 'x-jenny-csrf': phone.csrf, 'x-jenny-full': phoneKey, ...headers },
    body: { v: 1, request_id: `req_${Math.random().toString(36).slice(2, 12).padEnd(10, '0')}`, operation, params },
  });
  const send = async (operation, params) => (await post(operation, params)).json;
  assert.deepEqual((await send('full.status')).data, { state: 'off', setup: 'none', checked_for_ms: 0 });
  assert.equal((await send('full.check_options')).detail, 'full_off');
  assert.equal((await step({ step: 'open' })).ok, true);
  const enrolled = (await send('full.enroll', key.create((await send('full.enroll_options')).data))).data;
  const { code } = enrolled;
  phoneKey = enrolled.phone_key;
  const shown = (await w.service.handle('getState', {})).state.full_control;
  assert.equal(shown.setup.code, code);
  const on = await step({ step: 'confirm', code });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(on.state.devices[0].full_control.origin, ORIGIN);
  assert.equal(on.state.full_control.log[0].action, 'full_control_on');

  const { check_token: token } = (await send('full.check', key.get((await send('full.check_options')).data))).data;
  const status = (headers) => post('full.status', {}, headers);
  // The stolen cookie and its CSRF token, without the phone's key.
  assert.equal((await post('full.check_options', {}, { 'x-jenny-full': '' })).json.detail, 'full_no_key');
  assert.ok((await status({ 'x-jenny-check': token })).json.data.checked_for_ms > 3_500_000);
  assert.equal((await status({})).json.data.checked_for_ms, 0);

  // A phone lets Jenny use the browser in a chat; the PC's notice can stop it (JB-555).
  const { backend } = w.fixture;
  Object.assign(backend.featureFlags ||= {}, { tools_browser_use_enabled: true });
  backend.toolExecutor = { ...backend.toolExecutor, browserUse: {} };
  const made = await w.fixture.createSession('Bikes');
  const chat = made.id || made;
  const asked = await post('sessions.preferences', { session_id: chat, tools: { browser: true } }, { 'x-jenny-check': token });
  assert.equal(asked.json.ok, true, JSON.stringify(asked.json));
  const switches = () => backend.sessionStore.getSessionSummary(chat).tool_category_overrides;
  assert.equal(switches().browser_use, true);
  assert.equal((await w.service.handle('getState', {})).state.full_control.log[0].action, 'pc_tools');
  // One that could not be switched off is tried again at the next press.
  const save = backend.setSessionPreferences;
  backend.setSessionPreferences = async () => { throw new Error('disk'); };
  assert.equal((await step({ step: 'end_pc_tools' })).ok, false);
  backend.setSessionPreferences = save;
  assert.equal(switches().browser_use, true);
  // A chat deleted since has nothing to stop, and stops nothing else.
  const goneChat = await w.fixture.createSession('Gone');
  const gone = goneChat.id || goneChat;
  assert.equal((await post('sessions.preferences', { session_id: gone, tools: { browser: true } }, { 'x-jenny-check': token })).json.ok, true);
  const read = backend.sessionStore.getSessionSummary.bind(backend.sessionStore);
  backend.sessionStore.getSessionSummary = (id) => (id === gone ? null : read(id));
  assert.equal((await step({ step: 'end_pc_tools' })).ok, true);
  assert.equal(switches().browser_use, false);

  // The button still works once Remote Control is off, and after the phone lost Full control (JB-578).
  assert.equal((await post('sessions.preferences', { session_id: chat, tools: { browser: true } }, { 'x-jenny-check': token })).json.ok, true);
  assert.equal(switches().browser_use, true);
  await w.service.handle('updateSettings', { enabled: false });
  assert.equal((await step({ step: 'end_pc_tools' })).ok, true);
  assert.equal(switches().browser_use, false);
  await w.service.handle('updateSettings', { enabled: true });
  assert.equal((await status({ 'x-jenny-check': token })).json.data.checked_for_ms, 0, 'a stop ends the hour');
  assert.equal((await status({})).json.data.state, 'on', 'Full control itself stays');
});

test('the action log keeps the newest lines, fixed words only, across a restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'remote-action-log.json');
  const deviceId = 'rdev_0123456789abcdef01234567';
  let at = 1;
  const make = () => createRemoteActionLog({ filePath, now: () => { at += 1; return at; } });
  const log = make();
  for (let index = 0; index < ENTRIES_MAX + 5; index += 1) log.record({ action: 'check_passed', deviceId, label: 'iPhone' });
  log.record({ action: 'rm -rf C:\\secret', deviceId, label: 'iPhone' });
  log.record({ action: 'full_control_off', deviceId, label: 'iPhone' });
  const again = make().list();
  assert.equal(again.length, ENTRIES_MAX);
  assert.deepEqual(again[0], { at: ENTRIES_MAX + 8, action: 'full_control_off', device_id: deviceId, label: 'iPhone' });
  assert.ok(!fs.readFileSync(filePath, 'utf8').includes('secret'));
  // Every other command once, junk or not, pushes out none of the lines that matter (JB-558).
  for (let index = 0; index < ENTRIES_MAX; index += 1) log.record({ action: `chats_${'abcdefghij'[index % 10]}`, deviceId, label: 'iPhone' });
  const kept = make().list();
  assert.equal(kept.length, ENTRIES_MAX);
  assert.ok(kept.some((entry) => entry.action === 'full_control_off'));
  assert.equal(kept.filter((entry) => entry.action === 'check_passed').length, 99);
  assert.ok(kept.every((entry, index) => index === 0 || kept[index - 1].at > entry.at), 'still newest first');
  // One phone repeating itself pushes out its own lines only, in the file and in what Settings shows (JB-580).
  const other = 'rdev_fedcba9876543210fedcba98';
  for (const action of ['full_control_on', 'always_allow', 'pc_tools', 'check_passed']) log.record({ action, deviceId: other, label: 'iPad' });
  for (let index = 0; index < ENTRIES_MAX; index += 1) log.record({ action: index % 2 ? 'full_auto_arm' : 'terminal_open', deviceId, label: 'iPhone' });
  for (const rows of [make().list(), make().list(50)]) {
    assert.deepEqual(rows.filter((entry) => entry.device_id === other).map((entry) => entry.action), ['check_passed', 'pc_tools', 'always_allow', 'full_control_on']);
    assert.ok(rows.some((entry) => entry.action === 'full_control_off'));
  }
  assert.equal(make().list(50).length, 50);
  // A file that cannot be read now is not taken for an empty one.
  const locked = path.join(dir, 'locked.json');
  fs.mkdirSync(locked);
  const quiet = createRemoteActionLog({ filePath: locked });
  quiet.record({ action: 'check_passed', deviceId, label: 'iPhone' });
  assert.equal(quiet.list().length, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['locked.json', 'remote-action-log.json']);
  // A newer Jenny's file is read as empty and left alone.
  fs.writeFileSync(filePath, JSON.stringify({ schema_version: 2, entries: ['later'] }));
  make().record({ action: 'check_passed', deviceId, label: 'iPhone' });
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).schema_version, 2);
});

test('words that need Full control: refused as before without it, asked for the check with it, allowed after', () => {
  const asks = [
    ['approval.resolve', { decision: 'always_allow' }, 'always_allow'],
    ['plan.decide', { decision: 'approve_auto' }, 'run_mode'], ['sessions.preferences', { run_mode: 'auto' }, 'run_mode'],
  ];
  const used = [];
  const may = (state, checked) => authority.createAuthority(
    { stateFor: () => state, isChecked: () => checked, noteUse: (_actor, action) => used.push(action) }, {}, {},
  );
  for (const [operation, params, off] of asks) {
    const [rule] = authority.contentRules(operation, params);
    assert.throws(() => may('off', true).demand(rule), { reason: 'desktop_only', detail: off });
    assert.throws(() => may('needs_https', true).demand(rule), { reason: 'desktop_only', detail: 'full_needs_https' });
    assert.throws(() => may('no_key', true).demand(rule), { reason: 'desktop_only', detail: 'full_no_key' });
    assert.throws(() => may('on', false).demand(rule), { reason: 'check_needed' });
    assert.throws(() => authority.NO_AUTHORITY.demand(rule), { reason: 'desktop_only', detail: off });
  }
  assert.deepEqual(used, [], 'a refusal is not a use');
  authority.contentRules('approval.resolve', { decision: 'always_allow' }).forEach(may('on', true).demand);
  assert.deepEqual(used, ['always_allow']);
  for (const [operation, params] of [['approval.resolve', { decision: 'approve_once' }], ['team.project.approval.resolve', { decision: 'always_allow' }],
    ['sessions.preferences', { run_mode: 'ask' }], ['chat.send', { text: 'auto' }]]) assert.deepEqual(authority.contentRules(operation, params), []);
  const actions = (params) => authority.contentRules('sessions.preferences', params).map((rule) => [rule.action, rule.requirement.check]);
  assert.deepEqual(actions({ run_mode: 'auto', tools: { computer: true } }), [['run_mode_auto', true], ['pc_tools', true]], 'the log names both');
  assert.deepEqual(actions({ tools: { computer: false }, reasoning_effort: 'high' }), [['chat_settings', false], ['chat_settings', false]]);
});

test('JB-484: the set-up answer is handed back before anyone is told that it arrived', async () => {
  const w = world();
  const told = [];
  const full = createRemoteFullControl({ deviceStore: w.store, now: () => w.clock.at, onChange: () => told.push('changed') });
  const phone = w.pair('iPhone');
  const actor = w.actorOf(phone);
  full.open(actor.device_id);
  const asked = await full.handlers['full.enroll_options'](actor, {}, { origin: ORIGIN });
  const answer = await full.handlers['full.enroll'](actor, createFakeAuthenticator().create(asked), { origin: ORIGIN });
  assert.ok(answer.code && answer.phone_key);
  assert.deepEqual(told, [], 'the phone has its key before the event can reach it');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(told, ['changed'], 'the PC still learns of it');
});

test('JB-480: turning a connection on needs the check, turning it off does not', () => {
  assert.deepEqual(authority.contentRules('connections.set_enabled', { name: 'mail', on: false }), []);
  assert.deepEqual(authority.contentRules('connections.set_enabled', { name: 'mail', on: true }).map((rule) => rule.requirement), [authority.FULL_CHECKED]);
});
