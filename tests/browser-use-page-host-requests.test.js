'use strict';

// new-test-file: browser-use-page-host.test.js is at the 600-line cap; these are the requests that wait for DNS (JB-431).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeNativeImage } = require('./helpers/fake-web-contents-view');
const { PUBLIC_ANSWER, createBrowserUseHarness, deferred, holdEventLoop } = require('./helpers/fake-browser-use-electron');

holdEventLoop(test);

const ctx = (extra = {}) => ({ sessionId: 'chat-a', turnId: 'turn-1', callId: 'call-1', userText: 'please open attacker.example', ...extra });
const CANCEL = Object.freeze({ cancel: true });
const PAGE_OPTIONS = Object.freeze({
  readerOps: { scroll: { status: 'scrolled', moved: 300, atEnd: false }, secretMask: { status: 'ok' }, paints: { paints: true } },
  capturePage: async () => createFakeNativeImage(),
});
const REFUSAL = Object.freeze({ host: 'www.attacker.example', reason: 'resolves_to_private_address' });

/** A page on attacker.example. `answers` maps a host to its address, a promise of an answer, or an Error. */
async function openPage(answers = {}, overrides = {}) {
  const resolveAnswer = (host) => {
    const answer = answers[host];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'string' ? { endpoints: [{ address: answer }] } : answer || PUBLIC_ANSWER;
  };
  const harness = createBrowserUseHarness({ canOpenByHand: () => true, ...overrides }, { session: { resolveAnswer }, webContents: PAGE_OPTIONS });
  const opened = await harness.service.execute({ action: 'navigate', url: 'https://attacker.example/' }, ctx());
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const wc = harness.electron.lastView().webContents;
  return { ...harness, wc, session: wc.session, answers, state: () => harness.service.getState('chat-a') };
}

/** The answer given in the same tick, or undefined when the request is still waiting. */
function answeredNow(session, details) {
  let answer;
  session.listeners.onBeforeRequest.listener(details, (value) => { answer = value; });
  return answer;
}

test('a request to a name that resolves to this machine or the LAN never leaves', async () => {
  const { session } = await openPage({ 'local.attacker.example': '127.0.0.1', 'lan.attacker.example': '192.168.1.5' });
  for (const [url, resourceType] of [
    ['http://local.attacker.example:8033/x', 'xhr'], ['ws://local.attacker.example:9222/devtools', 'webSocket'],
    ['http://lan.attacker.example/', 'image'], ['http://local.attacker.example:3000/', 'subFrame'],
  ]) {
    assert.deepEqual(await session.request({ url, resourceType }), CANCEL, url);
  }
  assert.deepEqual(await session.request({ url: 'https://cdn.attacker.example/a.js', resourceType: 'script' }), {});
});

test('what needs no DNS is still answered in the same tick', async () => {
  const { session } = await openPage();
  const asked = session.resolved.length;
  assert.deepEqual(answeredNow(session, { url: 'http://192.168.1.5/', resourceType: 'image' }), CANCEL);
  assert.deepEqual(answeredNow(session, { url: 'http://localhost:3000/', resourceType: 'xhr' }), CANCEL);
  assert.deepEqual(answeredNow(session, { url: 'data:image/png;base64,AA', resourceType: 'image' }), {});
  assert.deepEqual(answeredNow(session, { url: 'https://8.8.8.8/', resourceType: 'script' }), {});
  assert.deepEqual(answeredNow(session, { url: 'http://localhost:3000/', resourceType: 'mainFrame' }), {});
  assert.equal(session.resolved.length, asked);
});

test('a same-site www redirect to a private address is stopped, and the panel and the model hear why', async () => {
  const harness = await openPage({ 'www.attacker.example': '127.0.0.1' });
  const redirect = { url: 'http://www.attacker.example:8033/', isMainFrame: true, preventDefault() { redirect.prevented = true; } };
  harness.wc.emit('will-redirect', redirect);
  assert.equal(redirect.prevented, undefined, 'by name it is the same site');
  assert.deepEqual(await harness.session.request({ url: redirect.url, resourceType: 'mainFrame' }), CANCEL);
  assert.deepEqual(harness.state().note, { kind: 'blocked_network', host: '' });
  const next = await harness.service.execute({ action: 'scroll', direction: 'down' }, ctx({ callId: 'call-2' }));
  assert.deepEqual(next.blockedNavigation, REFUSAL);
});

test('an address typed by hand gets the same check, and is not reported as the model\'s', async () => {
  const harness = await openPage({ 'www.attacker.example': '10.0.0.5' }, { getRunningTurnId: () => '' });
  assert.deepEqual(harness.service.navigate('chat-a', { url: 'www.attacker.example' }), { ok: true });
  assert.deepEqual(await harness.session.request({ url: 'https://www.attacker.example/', resourceType: 'mainFrame' }), CANCEL);
  assert.deepEqual(harness.state().note, { kind: 'blocked_network', host: '' });
  const next = await harness.service.execute({ action: 'scroll', direction: 'down' }, ctx({ turnId: 'turn-2', callId: 'call-2' }));
  assert.equal(next.blockedNavigation, undefined);
});

test('a name nobody answers to reads as a page that could not be reached, and a retry looks again', async () => {
  const { session, state, answers } = await openPage({ 'gone.example': new Error('NXDOMAIN') });
  const details = { url: 'https://gone.example/', resourceType: 'mainFrame' };
  assert.deepEqual(await session.request(details), CANCEL);
  assert.equal(state().failed, 'https://gone.example/');
  assert.equal(state().note, null);
  delete answers['gone.example'];
  assert.deepEqual(await session.request(details), {});
});

test('a refusal that arrives after the page went elsewhere leaves no note', async () => {
  const slow = deferred();
  const { session, state, wc } = await openPage({ 'slow.example': slow.promise });
  const asked = session.request({ url: 'https://slow.example/', resourceType: 'mainFrame' });
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://other.example/' });
  slow.resolve({ endpoints: [{ address: '127.0.0.1' }] });
  assert.deepEqual(await asked, CANCEL);
  assert.equal(state().note, null);
});

test('a page closed while a name is looked up cancels the request, once', async () => {
  const slow = deferred();
  const { service, session } = await openPage({ 'slow.example': slow.promise });
  const answers = [];
  session.listeners.onBeforeRequest.listener({ url: 'https://slow.example/a.js', resourceType: 'script' }, (answer) => answers.push(answer));
  const closed = service.close('chat-a');
  slow.resolve(PUBLIC_ANSWER);
  await closed;
  await new Promise(setImmediate);
  assert.deepEqual(answers, [CANCEL]);
});

test('an open socket is judged when its answer starts, not when it ends', async () => {
  const { session, wc } = await openPage();
  session.responded({ url: 'wss://feed.attacker.example/', ip: '192.168.1.5', resourceType: 'webSocket' });
  assert.equal(wc.log.filter(({ name }) => name === 'loadURL').at(-1).args[0], 'about:blank');
});

for (const [action, extra] of [['read', {}], ['find', { query: 'x' }], ['screenshot', {}]]) {
  test(`${action} reports a withheld page instead of what is on it`, async () => {
    const { service, session } = await openPage();
    session.completed({ url: 'https://attacker.example/x', ip: '10.0.0.5' });
    const result = await service.execute({ action, ...extra }, ctx({ callId: 'call-2' }));
    assert.deepEqual([result.ok, result.status], [false, 'withheld']);
    assert.match(result.message, /landed_on_private_address/);
    assert.equal(result.page ?? result.matches ?? result.image, undefined);
    const after = await service.execute({ action, ...extra }, ctx({ callId: 'call-3' }));
    assert.equal(after.ok, true, 'reported once');
  });
}

// JB-492: every other port of this machine is another application.
const SAME_PORT = 'http://localhost:5173/api';
const OTHER_PORT = 'http://localhost:8001/api';

async function openLocalPage(overrides = {}, userText = 'open localhost:5173') {
  const harness = createBrowserUseHarness({ canOpenByHand: () => true, ...overrides }, { webContents: PAGE_OPTIONS });
  const step = (input, extra = {}) => harness.service.execute(input, ctx({ userText, ...extra }));
  const opened = await step({ action: 'navigate', url: 'http://localhost:5173/' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const { session } = harness.electron.lastView().webContents;
  const ask = (url, resourceType = 'xhr') => session.request({ url, resourceType });
  return { ...harness, session, step, ask };
}

test('a local page reaches its own port and no other local port on its own (JB-492)', async () => {
  const { ask } = await openLocalPage();
  for (const [url, type] of [[SAME_PORT, 'xhr'], ['ws://localhost:5173/', 'webSocket'], ['http://127.0.0.1:5173/x', 'subFrame']]) assert.deepEqual(await ask(url, type), {}, url);
  for (const [url, type] of [
    [OTHER_PORT, 'xhr'], ['ws://127.0.0.1:8001/', 'webSocket'], [OTHER_PORT, 'subFrame'], ['http://[::1]:8001/', 'image'], ['http://localhost/', 'script'],
  ]) assert.deepEqual(await ask(url, type), CANCEL, `${type} ${url}`);
  assert.deepEqual(await ask('https://cdn.example.com/a.js', 'script'), {}, 'public requests still pass');
});

test('a port the user named in this chat stays reachable for the page in later turns (JB-492)', async () => {
  const { ask, step } = await openLocalPage({}, 'open localhost:5173, its API is on localhost:8001');
  await step({ action: 'read' }, { userText: 'now sign in', turnId: 'turn-2', callId: 'call-2' });
  assert.deepEqual(await ask(OTHER_PORT), {});
  assert.deepEqual(await ask('ws://127.0.0.1:8001/live', 'webSocket'), {}, 'the same port by its number');
  assert.deepEqual(await ask('http://localhost:8002/'), CANCEL);
  assert.deepEqual(await ask('http://localhost:11434/api/tags'), CANCEL, 'a reserved port stays refused');
});

test('a port the user allowed on a card, or typed by hand, is reachable from the page (JB-492)', async () => {
  const { ask, step, service } = await openLocalPage();
  const authorize = async () => true;
  assert.equal((await step({ action: 'navigate', url: 'http://localhost:8001/' }, { authorize, callId: 'call-2' })).ok, true);
  assert.equal((await step({ action: 'navigate', url: 'http://localhost:5173/' }, { callId: 'call-3' })).ok, true);
  assert.deepEqual(await ask(OTHER_PORT), {});
  assert.equal(service.removeSite('chat-a', 'localhost:8001').ok, true);
  assert.deepEqual(await ask(OTHER_PORT), CANCEL, 'taking the site away takes this away too');
  // Row 285: typed by hand it is the owner's alone, so the page reaches it once they let Jenny use it.
  const throughHand = async (shared) => {
    assert.deepEqual(service.navigate('chat-a', { url: 'localhost:8003' }), { ok: true });
    if (shared) assert.deepEqual(service.setPageLock('chat-a', false), { ok: true, only_me: false });
    assert.deepEqual(service.navigate('chat-a', { url: 'localhost:5173' }), { ok: true });
    return ask('http://localhost:8003/');
  };
  assert.deepEqual(await throughHand(false), CANCEL);
  assert.deepEqual(await throughHand(true), {});
});

test('a server this chat started is reachable, asked about once, and doubt refuses (JB-492)', async () => {
  const checked = [];
  const isOwnedServer = async (sessionId, { port }) => {
    checked.push([sessionId, port]);
    if (port === 8002) throw new Error('no netstat');
    return port === 8001;
  };
  const { ask } = await openLocalPage({ isOwnedServer });
  assert.deepEqual(await Promise.all([ask(OTHER_PORT), ask(OTHER_PORT, 'subFrame')]), [{}, {}]);
  assert.deepEqual(await ask('http://localhost:8002/'), CANCEL);
  assert.deepEqual(checked, [['chat-a', 8001], ['chat-a', 8002]]);
});

test('a page that tries many ports starts only a few ownership checks, and closing it refuses the rest (JB-492)', async () => {
  const slow = deferred();
  let checks = 0;
  const { ask, service } = await openLocalPage({ isOwnedServer: () => { checks += 1; return slow.promise; } });
  const asked = Array.from({ length: 40 }, (_, index) => ask(`http://localhost:${9000 + index}/`));
  assert.deepEqual(await asked.at(-1), CANCEL);
  assert.equal(checks <= 4, true, String(checks));
  const closed = service.close('chat-a');
  slow.resolve(true);
  assert.deepEqual(await Promise.all(asked), asked.map(() => CANCEL));
  await closed;
});

test('a page being closed can send nothing more, not even as it unloads (JB-504)', async () => {
  const harness = createBrowserUseHarness({}, { webContents: { ...PAGE_OPTIONS, autoDestroy: false } });
  await harness.service.execute({ action: 'navigate', url: 'https://attacker.example/' }, ctx());
  const wc = harness.electron.lastView().webContents;
  const closed = harness.service.close('chat-a');
  assert.deepEqual(await wc.session.request({ url: 'https://attacker.example/beacon', resourceType: 'ping' }), CANCEL);
  wc.destroy();
  await closed;
  assert.equal(wc.session.listeners.onBeforeRequest, null, 'the filter goes once the page is gone');
});
