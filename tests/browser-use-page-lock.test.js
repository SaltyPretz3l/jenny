'use strict';

// Row 285: a local page the owner opens by hand is theirs. The model's browser cannot use it until they say so.

const test = require('node:test');
const assert = require('node:assert/strict');
const { KNOWN_ACTIONS } = require('../services/browser-use/service-support');
const { DEFAULT_REPLIES, READY_PROBE } = require('./helpers/browser-use-page-actions-harness');
const { createBrowserUseHarness, deferred, holdEventLoop, waitFor } = require('./helpers/fake-browser-use-electron');

holdEventLoop(test);

// A step that waits for a hand back never ends by itself, so a broken rule must fail here and not hang.
const lockTest = (name, run) => test(name, { timeout: 5000 }, run);

const TOOL = 'http://127.0.0.1:8738/';
const CANCEL = Object.freeze({ cancel: true });
const KEEP = { ...READY_PROBE, tag: 'button', inputType: '', name: 'Keep', isEditable: false, isAnchor: false, form: { present: false } };
const INPUTS = Object.freeze({
  navigate: { url: 'https://example.com/' }, find: { query: 'Keep' }, click: { ref: 'r12' }, type: { ref: 'r12', text: 'x' },
  select: { ref: 'r12', option: 'x' }, scroll: { direction: 'down' }, press: { key: 'Enter' }, ad_block: { enabled: false },
});

let calls = 0;
const ctx = (extra = {}) => {
  calls += 1;
  return { sessionId: 'chat-a', turnId: 'turn-1', callId: `call-${calls}`, userText: '', ...extra };
};

function setup(overrides = {}, readerOps = {}) {
  const saved = { ports: [...(overrides.savedPorts || [])], writes: 0 };
  delete overrides.savedPorts;
  const harness = createBrowserUseHarness({
    canOpenByHand: () => true, getRunningTurnId: () => '',
    loadLockedPorts: () => saved.ports, saveLockedPorts: (ports) => { saved.ports = [...ports]; saved.writes += 1; },
    ...overrides,
  }, { webContents: { readerOps: { ...DEFAULT_REPLIES, probe: KEEP, read: undefined, ...readerOps } } });
  const { service, electron } = harness;
  return {
    ...harness, saved,
    byHand: (url = TOOL, sessionId = 'chat-a') => service.navigate(sessionId, { url }),
    step: (input, extra) => service.execute(input, ctx(extra)),
    // The model opens an address the user named, so nothing asks.
    modelOpens: (url, extra) => service.execute({ action: 'navigate', url }, ctx({ userText: `please open ${url}`, ...extra })),
    state: (sessionId = 'chat-a') => service.getState(sessionId),
    page: () => electron.lastView().webContents,
  };
}

function refused(result, why = '') {
  assert.equal(result.status, 'refused', `${why} ${JSON.stringify(result)}`);
  assert.match(result.message, /keeps this local page to themselves/u, why);
  assert.equal(result.page, undefined, why);
}

const navigation = (url) => {
  const event = { url, isMainFrame: true, prevented: false, preventDefault() { event.prevented = true; } };
  return event;
};

lockTest('the model cannot press Keep on a local page the owner opened by hand', async () => {
  const h = setup();
  assert.deepEqual(h.byHand(), { ok: true });
  assert.equal(h.state().only_me, true);
  refused(await h.step({ action: 'click', ref: 'r12' }));
  assert.equal(h.page().log.some(({ name }) => name === 'sendInputEvent'), false);
  assert.equal(h.page().readerCalls.length, 0, 'the page was not even looked at');
});

lockTest('every browser action is refused there, close and going elsewhere included, and nothing asks', async () => {
  const h = setup();
  h.byHand();
  let asked = 0;
  // Full Auto answers a card with yes, so a refusal that never reaches a card is out of its hands.
  const authorize = async () => { asked += 1; return { approved: true }; };
  for (const action of KNOWN_ACTIONS) {
    refused(await h.step({ action, ...INPUTS[action] }, { authorize, userText: 'use 127.0.0.1:8738 please' }), action);
  }
  assert.equal(asked, 0);
  assert.equal(h.state().url, TOOL);
  assert.equal(h.state().user_touched, true, 'still the owner\'s page, so no other chat may evict it');
});

lockTest('one lock covers every name of this PC on that port, and no other port or site', async () => {
  const h = setup({ savedPorts: [8738], isOwnedServer: async () => true });
  for (const host of ['localhost', 'app.localhost', '127.0.0.1', '127.0.0.2', '[::1]']) {
    refused(await h.modelOpens(`http://${host}:8738/`), host);
  }
  refused(await h.modelOpens('localhost:8738'), 'no scheme');
  assert.equal(h.electron.views.length, 0, 'a refused address costs no page');
  assert.equal((await h.modelOpens('http://127.0.0.1:8739/')).ok, true);
  assert.equal((await h.modelOpens('http://example.com:8738/')).ok, true);
});

lockTest('a locked address does not cost another chat its page', async () => {
  const h = setup({ savedPorts: [8738], maxPages: 1 });
  await h.modelOpens('https://example.com/', { sessionId: 'chat-b' });
  refused(await h.modelOpens(TOOL));
  assert.equal(h.state('chat-b').open, true);
});

lockTest('the model cannot get there from another page: navigate, link, form, redirect, popup or script', async () => {
  const link = { ...KEEP, tag: 'a', isAnchor: true, name: 'Next', href: TOOL };
  const form = { ...KEEP, name: 'Next', inputType: 'submit', form: { present: true, method: 'get', action: TOOL } };
  let probe = link;
  const h = setup({ savedPorts: [8738] }, { probe: () => probe });
  await h.modelOpens('http://127.0.0.1:3000/');
  refused(await h.modelOpens(TOOL));
  refused(await h.step({ action: 'click', ref: 'r12' }), 'link');
  probe = form;
  refused(await h.step({ action: 'click', ref: 'r12' }), 'form');
  const wc = h.page();
  for (const name of ['will-navigate', 'will-redirect']) {
    const event = navigation(TOOL);
    wc.emit(name, event);
    assert.equal(event.prevented, true, name);
  }
  const loads = () => wc.log.filter(({ name }) => name === 'loadURL').length;
  const before = loads();
  wc.windowOpenHandler({ url: TOOL });
  assert.equal(loads(), before);
  assert.deepEqual(await wc.session.request({ url: TOOL, resourceType: 'mainFrame' }), CANCEL);
});

lockTest('a page on another port cannot call or frame it, though the owner typed that port', async () => {
  const h = setup();
  await h.modelOpens('http://127.0.0.1:3000/');
  h.byHand();
  h.byHand('http://127.0.0.1:3000/');
  const { session } = h.page();
  for (const [url, resourceType] of [[`${TOOL}do`, 'xhr'], [TOOL, 'subFrame'], ['ws://localhost:8738/', 'webSocket']]) {
    assert.deepEqual(await session.request({ url, resourceType }), CANCEL, resourceType);
  }
  assert.deepEqual(await session.request({ url: 'http://127.0.0.1:3000/a.js', resourceType: 'script' }), {});
});

lockTest('the locked page itself still loads, reloads and calls its own port and its API', async () => {
  const h = setup();
  h.byHand('http://127.0.0.1:3001/');
  h.byHand();
  const wc = h.page();
  h.timers.tick(60000); // long after the owner last touched it
  for (const [url, resourceType] of [[TOOL, 'mainFrame'], [`${TOOL}do`, 'xhr'], ['http://127.0.0.1:3001/api', 'xhr']]) {
    assert.deepEqual(await wc.session.request({ url, resourceType }), {}, url);
  }
  const event = navigation(`${TOOL}next`);
  wc.emit('will-navigate', event);
  assert.equal(event.prevented, false);
});

lockTest('opening one by hand stops a running step, and the step ends with the refusal instead of waiting', async () => {
  const gate = deferred();
  const h = setup({ getRunningTurnId: () => 'turn-1' }, { find: () => gate.promise });
  await h.modelOpens('https://example.com/');
  const step = h.step({ action: 'find', query: 'x' });
  await waitFor(() => h.state().busy && h.page().readerCalls.some(({ op }) => op === 'find'));
  h.byHand();
  // The owner's load goes out while the stopped step is still unwinding.
  assert.deepEqual(await h.page().session.request({ url: TOOL, resourceType: 'mainFrame' }), {});
  refused(await step);
  assert.equal(h.state().mode, 'model', 'nothing waits for a hand back');
  gate.resolve({ matches: [], total: 0 });
});

lockTest('a step already waiting for a hand back ends with the refusal', async () => {
  const h = setup({ getRunningTurnId: () => 'turn-1' });
  await h.modelOpens('https://example.com/');
  h.service.takeOver('chat-a');
  const step = h.step({ action: 'read' });
  await waitFor(() => h.state().waiting);
  h.byHand();
  refused(await step);
});

lockTest('using the page never makes a turn wait, and neither Take over nor Hand back lets Jenny in', async () => {
  const h = setup({ getRunningTurnId: () => 'turn-1' });
  await h.modelOpens('https://example.com/');
  h.byHand();
  h.page().emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  assert.equal(h.state().mode, 'model');
  h.service.takeOver('chat-a');
  h.service.handBack('chat-a');
  refused(await h.step({ action: 'read' }));
});

lockTest('a page that turns out to be locked is not shown to the model', async () => {
  const h = setup({ savedPorts: [8738] });
  await h.modelOpens('https://example.com/');
  // Back can restore a page without a request, so the filter never sees it.
  Object.assign(h.page(), { navigationHistory: { canGoBack: () => true, goBack: () => { h.page().state.url = TOOL; } } });
  refused(await h.step({ action: 'navigate', url: 'back' }));
});

lockTest('it stays locked after a crash, and after closing and opening again', async () => {
  const h = setup();
  h.byHand();
  h.electron.crash(h.electron.lastView());
  refused(await h.modelOpens(TOOL));
  await h.service.close('chat-a');
  refused(await h.modelOpens(TOOL));
});

lockTest('a port Jenny already used here does not lock when the owner goes there by hand', async () => {
  const h = setup();
  await h.modelOpens('http://localhost:3000/');
  h.byHand('localhost:3000/other');
  assert.equal(h.state().only_me, false);
  assert.equal((await h.step({ action: 'read' })).ok, true);
  assert.equal(h.saved.writes, 0);
});

lockTest('a local page the owner reaches by a link is theirs too; one Jenny reaches is not', async () => {
  const h = setup();
  await h.modelOpens('http://localhost:3000/');
  const wc = h.page();
  const arrive = (url) => { wc.state.url = url; wc.emit('did-navigate', {}, url); };
  arrive('http://localhost:4000/');
  assert.equal(h.state().only_me, false);
  wc.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  arrive('http://localhost:4001/');
  assert.equal(h.state().only_me, true);
});

lockTest('a sign-in through another local port during a take over does not lock, and the turn goes on', async () => {
  const h = setup({ getRunningTurnId: () => 'turn-1' });
  await h.modelOpens('http://localhost:3000/');
  h.service.takeOver('chat-a');
  const step = h.step({ action: 'read' });
  await waitFor(() => h.state().waiting);
  const wc = h.page();
  for (const url of ['http://localhost:4000/login', 'http://localhost:3000/']) {
    wc.state.url = url;
    wc.emit('did-navigate', {}, url);
    assert.equal(h.state().only_me, false, url);
  }
  h.service.handBack('chat-a');
  assert.equal((await step).status, 'handed_back');
});

lockTest('the control lets Jenny in until she quits; locking again is saved', async () => {
  const h = setup();
  h.byHand();
  assert.deepEqual(h.saved.ports, [8738]);
  assert.deepEqual(h.service.setPageLock('chat-a', false), { ok: true, only_me: false });
  assert.deepEqual(h.saved.ports, []);
  assert.equal((await h.step({ action: 'click', ref: 'r12' })).ok, true);
  h.byHand();
  assert.equal(h.state().only_me, false, 'opening it again does not take that back');

  const later = setup({ savedPorts: h.saved.ports });
  later.byHand();
  assert.equal(later.state().only_me, true, 'a new start locks it again');

  assert.deepEqual(h.service.setPageLock('chat-a', true), { ok: true, only_me: true });
  assert.deepEqual(h.saved.ports, [8738]);
  refused(await h.step({ action: 'read' }));
});

lockTest('the control reaches every chat on that port, and stops a step there', async () => {
  const gate = deferred();
  const h = setup({}, { find: () => gate.promise });
  await h.modelOpens(TOOL);
  await h.modelOpens(TOOL, { sessionId: 'chat-b' });
  const step = h.step({ action: 'find', query: 'x' }, { sessionId: 'chat-b' });
  await waitFor(() => h.state('chat-b').busy);
  h.events.length = 0;
  h.service.setPageLock('chat-a', true);
  refused(await step);
  assert.equal(h.state('chat-b').only_me, true);
  assert.ok(h.events.some(({ payload }) => payload.session_id === 'chat-b' && payload.only_me === true));
  gate.resolve({ matches: [], total: 0 });
});

lockTest('the control needs a local page', async () => {
  const h = setup();
  assert.deepEqual(h.service.setPageLock('chat-a', true), { ok: false, reason: 'no_page' });
  assert.equal(h.state().only_me, null);
  await h.modelOpens('https://example.com/');
  assert.equal(h.state().only_me, null);
  assert.deepEqual(h.service.setPageLock('chat-a', true), { ok: false, reason: 'not_local' });
});

lockTest('JB-644: every lock is saved, however many there are, and a failing store cannot open a page', () => {
  const { createPageLock } = require('../services/browser-use/page-lock');
  const at = (port) => ({ allowed: true, isLoopback: true, port });
  const full = Array.from({ length: 300 }, (_value, index) => 20000 + index);
  let saved = [];
  const lock = createPageLock({ load: () => full, save: (ports) => { saved = ports; } });
  lock.set(at(8738), true);
  assert.deepEqual(saved, [...full, 8738]);
  assert.equal(createPageLock({ load: () => saved }).isLocked(at(8738)), true, 'still locked after a restart');

  const broken = createPageLock({ load: () => { throw new Error('unreadable'); }, save: () => { throw new Error('disk full'); } });
  assert.equal(broken.noteOpenedByHand(at(8738)), true);
  assert.equal(broken.isLocked(at(8738)), true);
  assert.equal(broken.isLocked({ allowed: true, isLoopback: false, port: 8738 }), false);
});

lockTest('a page stopped from opening a locked one is told apart, by host and port only', async () => {
  const h = setup({ savedPorts: [8738] });
  await h.modelOpens('https://example.com/');
  for (const name of ['will-navigate', 'will-redirect']) {
    const event = navigation(`${TOOL}draft?token=abc#x`);
    h.page().emit(name, event, event.url, false, true);
    assert.equal(event.prevented, true, name);
    assert.deepEqual(h.state().note, { kind: 'blocked_only_me', host: '127.0.0.1:8738' }, name);
  }
});

lockTest('a locked page stays shut while the address that will replace it is still loading, or failed', async () => {
  for (const arrive of ['pending', 'failed']) {
    const h = setup({ savedPorts: [8738] });
    h.byHand();
    const wc = h.page();
    wc.state.url = TOOL;
    wc.emit('did-navigate', {}, TOOL);
    wc.emit('did-stop-loading');
    h.byHand('https://slow.example/');
    wc.state.url = TOOL; // the old page is still the one showing
    if (arrive === 'failed') wc.emit('did-fail-load', {}, -118, '', 'https://slow.example/', true);
    assert.equal(h.state().only_me, true, arrive);
    refused(await h.step({ action: 'click', ref: 'r12' }), arrive);
    refused(await h.step({ action: 'read' }), arrive);
    assert.deepEqual(h.service.setPageLock('chat-a', false), { ok: true, only_me: false }, arrive);
  }
});

lockTest('a script cannot use an old click of the owner to reach a locked page, but the click itself can', async () => {
  let time = 1_000_000;
  const h = setup({ savedPorts: [8738], now: () => time });
  await h.modelOpens('http://localhost:3000/');
  const wc = h.page();
  const open = (method = 'GET', page = 'keep') => wc.session.request({ url: `${TOOL}${page}`, resourceType: 'mainFrame', method });
  wc.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  assert.deepEqual(await open(), {}, 'the link just clicked');
  assert.deepEqual(await open('POST'), CANCEL, 'a form sent with that click (JB-627)');
  assert.deepEqual(await open('GET', 'draft?delete=1'), CANCEL, 'a form sent in the address (JB-652)');
  time += 5000;
  assert.deepEqual(await open(), CANCEL, 'a timer, seconds later');
  assert.equal(h.state().note.kind, 'blocked_only_me');
  h.service.takeOver('chat-a');
  time += 5000;
  assert.deepEqual(await open(), CANCEL, 'holding the page is not a click either');
});

const arriveAt = (h, url) => {
  h.page().state.url = url;
  h.page().emit('did-navigate', {}, url);
};
const signedInAt = (h) => h.page().session.cookieJar.map(({ domain }) => domain);
const signIn = (h) => {
  h.page().session.cookieJar = [
    { domain: '127.0.0.1', name: 'sid', path: '/' }, { domain: '.localhost', name: 'sid', path: '/' }, { domain: '.example.com', name: 'sid', path: '/' },
  ];
};

lockTest('JB-621: a sign-in on a locked page does not go along to a local page Jenny may use', async () => {
  const h = setup();
  await h.modelOpens('http://127.0.0.1:3000/');
  const load = (url, resourceType = 'mainFrame') => h.page().session.request({ url, resourceType });
  await load('http://127.0.0.1:3000/');
  signIn(h);
  await load('http://127.0.0.1:3000/api', 'xhr');
  assert.equal(signedInAt(h).length, 3, 'her own page keeps its sign-in');
  h.byHand();
  await load(TOOL);
  arriveAt(h, TOOL);
  await load(`${TOOL}do`, 'xhr');
  assert.equal(signedInAt(h).length, 3, 'and so does the owner on theirs');
  assert.deepEqual(await load('http://127.0.0.1:3000/'), {});
  assert.deepEqual(signedInAt(h), ['.example.com']);
});

lockTest('JB-621: when the sign-in cannot be removed the request does not go out, also not the second time', async () => {
  const h = createBrowserUseHarness({ canOpenByHand: () => true, loadLockedPorts: () => [8738] }, { session: { cookiesFail: true } });
  h.service.navigate('chat-a', { url: TOOL });
  const { session, state } = h.electron.lastView().webContents;
  const load = (url) => session.request({ url, resourceType: 'mainFrame' });
  assert.deepEqual(await load(TOOL), {});
  state.url = TOOL;
  for (let count = 0; count < 2; count += 1) assert.deepEqual(await load('http://127.0.0.1:3000/'), CANCEL);
});

lockTest('JB-626: letting Jenny into a page that shows another locked one loads it again first', async () => {
  const h = setup({ savedPorts: [8738, 3001] });
  h.byHand();
  h.byHand('http://127.0.0.1:3001/');
  arriveAt(h, 'http://127.0.0.1:3001/');
  h.page().emit('did-stop-loading');
  assert.deepEqual(await h.page().session.request({ url: TOOL, resourceType: 'subFrame' }), {});
  const loads = () => h.page().log.filter(({ name }) => name === 'loadURL').length;
  const before = loads();
  assert.deepEqual(h.service.setPageLock('chat-a', false), { ok: true, only_me: true });
  assert.equal(loads(), before + 1);
  refused(await h.step({ action: 'read' }), 'the old page is still showing');
  arriveAt(h, 'http://127.0.0.1:3001/');
  assert.equal(h.state().only_me, false);
  assert.deepEqual(await h.page().session.request({ url: TOOL, resourceType: 'subFrame' }), CANCEL);
  assert.equal((await h.step({ action: 'read' })).ok, true);
});

lockTest('JB-652: a page framed before it was locked counts too when the owner lets Jenny into the page around it', async () => {
  const h = setup();
  h.byHand();
  arriveAt(h, TOOL);
  h.page().emit('did-stop-loading');
  assert.deepEqual(h.service.setPageLock('chat-a', false), { ok: true, only_me: false });
  h.byHand('http://127.0.0.1:3001/');
  arriveAt(h, 'http://127.0.0.1:3001/');
  h.page().emit('did-stop-loading');
  assert.deepEqual(await h.page().session.request({ url: TOOL, resourceType: 'subFrame' }), {}, 'not locked yet');
  h.service.navigate('chat-b', { url: TOOL });
  arriveAt(h, TOOL);
  assert.equal(h.service.setPageLock('chat-b', true).ok, true, 'the owner locks it in another chat');
  assert.deepEqual(h.service.setPageLock('chat-a', false), { ok: true, only_me: true }, 'loaded again first');
});
