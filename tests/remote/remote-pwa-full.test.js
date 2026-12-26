'use strict';

// Full control on the phone page (row 277): the set-up screens, the check, and the two secrets, against the real PC
// side over HTTP with a real key pair standing in for the phone's passkey.
// new-test-file: a new surface of the phone page (remote-full.js, views/full-view.js).

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createApp } = require('../../renderer/remote/app');
const { CHECK_TOKEN, PHONE_KEY, createFullKeys, createFullControl } = require('../../renderer/remote/remote-full');
const { describeFull } = require('../../renderer/remote/views/full-view');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createRemoteState } = require('../../renderer/remote/remote-state');
const { createFakeAuthenticator } = require('./helpers/fake-authenticator');
const {
  ORIGIN, call, openEvents, pairPhone, setup: setupWorld, waitUntil,
} = require('./helpers/remote-e2e-world');

const SECRET = 'k'.repeat(43);
const bytes = (text) => Uint8Array.from(Buffer.from(text, 'base64url')).buffer;
const pages = [];
test.afterEach(() => { for (const dom of pages.splice(0)) dom.window.close(); });
const text = (buffer) => Buffer.from(buffer).toString('base64url');

function memoryStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: (key) => data.delete(key) };
}

// The browser's side of a passkey, over the same signed answers the PC's own tests use.
function browserCredentials(key) {
  const log = { asked: [], cancel: false };
  const answer = (parts, response) => ({ rawId: bytes(parts.credential_id), response: { clientDataJSON: bytes(parts.client_data), ...response } });
  const refuse = () => { if (log.cancel) throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); };
  return {
    log,
    async create({ publicKey }) {
      log.asked.push(publicKey);
      refuse();
      const made = key.create({ challenge: text(publicKey.challenge), rp_id: publicKey.rp.id }, { origin: ORIGIN });
      return answer(made, {
        getAuthenticatorData: () => bytes(made.authenticator_data), getPublicKey: () => bytes(made.public_key), getPublicKeyAlgorithm: () => made.algorithm,
      });
    },
    async get({ publicKey }) {
      log.asked.push(publicKey);
      refuse();
      const used = key.get({ challenge: text(publicKey.challenge), rp_id: publicKey.rpId }, { origin: ORIGIN });
      return answer(used, { authenticatorData: bytes(used.authenticator_data), signature: bytes(used.signature) });
    },
  };
}

class QuietEventSource {
  constructor() { this.readyState = 0; QuietEventSource.last = this; }

  addEventListener(_type, handler) { this.handler = handler; }

  close() { this.readyState = 2; }

  frame(type) { this.handler({ data: JSON.stringify({ event_type: type }), lastEventId: 'boot:1' }); }
}

// The page as one paired phone, talking to a real service. Pushes are sent by hand, so a test says when one arrives.
async function openPage(world, phone, { storage = memoryStorage(), key = createFakeAuthenticator(), hold = null } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>');
  pages.push(dom);
  const doc = dom.window.document;
  const credentials = browserCredentials(key);
  const sent = [];
  const fetchImpl = async (path, init = {}) => {
    sent.push(init.headers || {});
    const answer = await call(world.port, {
      method: init.method, path, headers: { ...init.headers, Origin: ORIGIN, Cookie: phone.cookie }, body: init.body ? JSON.parse(init.body) : null,
    });
    // Lets a test keep a reply back, or lose one.
    if (hold && init.body) await hold(JSON.parse(init.body).operation);
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.json };
  };
  const app = createApp({
    document: doc,
    location: { hash: '', pathname: '/', search: '', hostname: new URL(ORIGIN).hostname },
    history: { replaceState() {} },
    fetchImpl,
    EventSourceImpl: QuietEventSource,
    storage,
    navigator: { userAgent: 'iPhone', credentials },
  });
  await app.start();
  const q = (selector) => doc.querySelector(selector);
  return {
    app, doc, q, storage, credentials, sent, source: QuietEventSource.last,
    step: () => q('[data-role="full-setup"]')?.getAttribute('data-step') || '',
    until: (check, label) => waitUntil(check, label),
  };
}

async function world(t) {
  const w = await setupWorld(t);
  const phone = await pairPhone(w);
  const step = async (payload) => {
    const answer = await w.service.handle('setFullControl', { device_id: phone.deviceId, ...payload });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    return answer.state;
  };
  return { w, phone, step };
}

async function turnOn({ step }, page) {
  await step({ step: 'open' });
  page.source.frame('full_control_changed');
  await page.until(() => page.step() === 'ask' && !page.q('[data-action="full-continue"]').disabled, 'the set-up screen');
  page.q('[data-action="full-continue"]').click();
  await page.until(() => page.step() === 'code', 'the code');
  const code = page.q('[data-role="full-code"]').textContent.replace(' ', '');
  await step({ step: 'confirm', code });
  page.source.frame('full_control_changed');
  await page.until(() => page.step() === 'done', 'the last screen');
  return code;
}

test('the PC opens a set-up, the phone makes a passkey, both show one code, and the PC turns it on', async (t) => {
  const own = await world(t);
  const page = await openPage(own.w, own.phone);
  assert.equal(page.step(), '', 'nothing is asked until the PC starts it');
  await turnOn(own, page);
  const [asked] = page.credentials.log.asked;
  assert.equal(asked.authenticatorSelection.userVerification, 'required');
  assert.equal(asked.rp.id, new URL(ORIGIN).hostname);
  assert.match(page.storage.data.get(PHONE_KEY), /^[A-Za-z0-9_-]{43}$/);
  page.q('[data-action="full-close"]').click();
  assert.equal(page.q('.rp-shell').getAttribute('data-detail'), 'closed');
});

test('a set-up answered by someone else shows this phone no code and says to cancel', async (t) => {
  const own = await world(t);
  const thief = await openPage(own.w, own.phone);
  const page = await openPage(own.w, own.phone);
  await own.step({ step: 'open' });
  thief.source.frame('full_control_changed');
  await thief.until(() => thief.step() === 'ask' && !thief.q('[data-action="full-continue"]').disabled, 'the thief is asked');
  thief.q('[data-action="full-continue"]').click();
  await thief.until(() => thief.step() === 'code', 'the thief answers first');
  page.source.frame('full_control_changed');
  await page.until(() => page.step() === 'stranger', 'the warning');
  assert.equal(page.q('[data-role="full-code"]'), null);
  assert.match(page.q('[data-role="full-setup"]').textContent, /Cancel on your PC, then remove this phone/);
});

test('a passkey prompt that was closed can be tried again, and a set-up the PC cancels says so', async (t) => {
  const own = await world(t);
  const page = await openPage(own.w, own.phone);
  await own.step({ step: 'open' });
  page.source.frame('full_control_changed');
  const go = () => page.q('[data-action="full-continue"]');
  await page.until(() => go() && !go().disabled, 'the set-up screen');
  page.credentials.log.cancel = true;
  go().click();
  await page.until(() => /Not checked/.test(page.q('[data-role="full-problem"]').textContent), 'the reason');
  await page.until(() => !go().disabled, 'ready again');
  await own.step({ step: 'cancel' });
  page.source.frame('full_control_changed');
  await page.until(() => page.step() === 'closed', 'the set-up is over');
  assert.equal(page.storage.data.has(PHONE_KEY), false);
});

test('the check opens the hour, its token goes only in a header, and signing out forgets both secrets', async (t) => {
  const own = await world(t);
  const page = await openPage(own.w, own.phone);
  await turnOn(own, page);
  // The PC refuses the command itself; two taps at once share one question.
  const { transport } = page.app;
  const chatId = await own.w.fixture.createSession('A chat');
  const auto = () => transport.command('sessions.preferences', { session_id: chatId, run_mode: 'auto' });
  const answers = Promise.all([auto(), auto()]);
  await page.until(() => page.q('[data-action="full-check"]') && !page.q('[data-action="full-check"]').disabled, 'the check');
  assert.equal(page.doc.querySelectorAll('.rp-sheet').length, 1);
  assert.match(page.q('.rp-sheet').textContent, /In Auto, Jenny works in this chat without asking you first\./);
  page.q('[data-action="full-check"]').click();
  for (const answer of await answers) assert.equal(answer.preferences.run_mode, 'auto', 'the same request went again');
  assert.equal(page.sent.at(-1)['x-jenny-check'], page.storage.data.get(CHECK_TOKEN));
  assert.equal(page.sent.at(-1)['x-jenny-full'], page.storage.data.get(PHONE_KEY));

  page.storage.data.delete(CHECK_TOKEN);
  const closed = auto();
  await page.until(() => page.q('[data-action="sheet-close"]'), 'the check again');
  page.q('[data-action="sheet-close"]').click();
  await assert.rejects(closed, { reason: 'check_needed' });

  await own.w.service.handle('revokeDevice', { device_id: own.phone.deviceId });
  await page.app.refresh();
  assert.deepEqual([...page.storage.data.keys()].filter((name) => [PHONE_KEY, CHECK_TOKEN].includes(name)), []);
});

test('a second open page of the same phone reads the key the first one stored, and is not warned of a stranger', async (t) => {
  const own = await world(t);
  const storage = memoryStorage();
  const first = await openPage(own.w, own.phone, { storage });
  const second = await openPage(own.w, own.phone, { storage });
  await own.step({ step: 'open' });
  first.source.frame('full_control_changed');
  await first.until(() => first.step() === 'ask' && !first.q('[data-action="full-continue"]').disabled, 'the set-up screen');
  first.q('[data-action="full-continue"]').click();
  await first.until(() => first.step() === 'code', 'the code');
  second.source.frame('full_control_changed');
  await second.until(() => second.step() === 'code', 'the same code on the second page');
  assert.equal(second.q('[data-role="full-code"]').textContent, first.q('[data-role="full-code"]').textContent);
});

test('a set-up that ran out says so on the phone by itself, and a try on a closed one does too', async (t) => {
  const own = await world(t);
  const page = await openPage(own.w, own.phone);
  const go = () => page.q('[data-action="full-continue"]');
  await own.step({ step: 'open' });
  page.source.frame('full_control_changed');
  await page.until(() => go() && !go().disabled, 'the set-up screen');
  await own.step({ step: 'cancel' });
  // The signal is not heard. The PC refuses the answer, and the page asks what became of the set-up.
  go().click();
  await page.until(() => page.step() === 'closed', 'closed after a refused try');

  await own.step({ step: 'open' });
  page.source.frame('full_control_changed');
  await page.until(() => go() && !go().disabled, 'the set-up screen again');
  await own.step({ step: 'cancel' });
  page.app.state.set({ full: { ...page.app.state.get().full, setup_ends_in_ms: 1 } });
  await page.until(() => page.step() === 'closed', 'closed when its time is over');
});

test('a page that cannot answer the set-up points to the encrypted address, and goes when it ended there', async (t) => {
  const own = await world(t);
  const page = await openPage(own.w, own.phone);
  await own.step({ step: 'open' });
  page.source.frame('full_control_changed');
  await page.until(() => page.step() === 'ask', 'the set-up screen');
  page.app.state.set({ full: { state: 'needs_https', setup: 'other_address', checked_until: null } });
  assert.equal(page.step(), 'elsewhere');
  assert.match(page.q('[data-role="full-setup"]').textContent, /Tailscale or HTTPS address/);
  page.app.state.set({ full: { state: 'needs_https', setup: 'none', checked_until: null } });
  assert.equal(page.q('.rp-shell').getAttribute('data-detail'), 'closed');
});

test('a set-up opened, answered or ended on the PC reaches a listening phone as a bare signal', async (t) => {
  const own = await world(t);
  const events = await openEvents(t, own.w.port, own.phone);
  await own.step({ step: 'open' });
  await waitUntil(() => events.frames.some((frame) => frame.event_type === 'full_control_changed'), 'the signal');
  const [frame] = events.frames.filter((item) => item.event_type === 'full_control_changed');
  assert.deepEqual(Object.keys(frame).sort(), ['api_version', 'boot_epoch', 'cursor', 'event_type', 'id'], 'it names no phone and carries nothing');
});

test('secrets that are not secrets are never sent, and a phone without storage still works', () => {
  assert.deepEqual(createFullKeys({ storage: memoryStorage({ [PHONE_KEY]: 'x\r\ny' }) }).headers(), {});
  const keys = createFullKeys({ storage: { getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); }, removeItem() { throw new Error('no'); } } });
  keys.setPhoneKey(SECRET);
  assert.deepEqual(keys.headers(), { 'x-jenny-full': SECRET });
  keys.clear();
  assert.deepEqual(keys.headers(), {});
  const shared = memoryStorage();
  const [here, there] = [createFullKeys({ storage: shared }), createFullKeys({ storage: shared })];
  assert.deepEqual(there.headers(), {});
  here.setPhoneKey(SECRET);
  assert.deepEqual(there.headers(), { 'x-jenny-full': SECRET });
  here.clear();
  assert.deepEqual(there.headers(), {}, 'and what one page clears is gone for the other');
});

test('every state of Full control has its words, and every one that is off says why', () => {
  assert.deepEqual(describeFull({ state: 'on' }, 0, jt), { value: 'On', reason: '' });
  assert.match(describeFull({ state: 'on' }, Date.now() + 1000, jt).value, /^Open until /);
  for (const state of ['off', 'needs_https', 'other_address', 'no_key']) {
    const said = describeFull({ state }, 0, jt);
    assert.equal(said.value, 'Off');
    assert.ok(said.reason.length > 20, state);
  }
});

test('a signal that beats the PC\u2019s answer warns of no stranger, and the code shows even if the next read fails (JB-484)', async (t) => {
  const own = await world(t);
  const seen = [];
  let answered = false;
  let page = null;
  const hold = async (operation) => {
    if (operation === 'full.status' && answered) throw new Error('lost');
    if (operation !== 'full.enroll') return;
    // A PC that tells the phone before it replies.
    page.source.frame('full_control_changed');
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    seen.push(page.step());
    answered = true;
  };
  page = await openPage(own.w, own.phone, { hold });
  await own.step({ step: 'open' });
  page.source.frame('full_control_changed');
  await page.until(() => page.step() === 'ask' && !page.q('[data-action="full-continue"]').disabled, 'the set-up screen');
  page.q('[data-action="full-continue"]').click();
  await page.until(() => page.step() === 'code', 'the code');
  assert.deepEqual(seen, ['ask'], 'no warning while the answer was on its way');
  assert.match(page.q('[data-role="full-code"]').textContent, /^\S{3} \S{3}$/);
});

test('a passed check says Full control is on, also when its state was never read (JB-523)', async () => {
  const state = createRemoteState({ storage: memoryStorage() });
  const full = createFullControl({
    state,
    keys: createFullKeys({ storage: memoryStorage() }),
    credentials: browserCredentials({ get: () => ({ credential_id: 'aa', client_data: 'aa', authenticator_data: 'aa', signature: 'aa' }) }),
    transport: { command: async () => ({ check_token: SECRET, checked_for_ms: 60000 }) },
  });
  await full.passCheck({ challenge: 'aa', rp_id: 'x', credential_id: 'aa' });
  assert.equal(state.get().full.state, 'on');
  assert.ok(full.openUntil() > Date.now());
});
