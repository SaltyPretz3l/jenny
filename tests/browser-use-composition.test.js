'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createLazyBrowserUse, installAppHooks, isBrowsingOffline, jennyLoopbackUrls } = require('../services/main/browser-use-composition');

function setup() {
  const app = new EventEmitter();
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  const page = {};
  const seen = { hides: 0 };
  const service = { ownsContents: (candidate) => candidate === page, hideAll: () => { seen.hides += 1; } };
  const release = installAppHooks(app, contents, service);
  return { app, contents, page, seen, release };
}

test('a browser page is never handed a client certificate from the OS store', () => {
  const { app, page } = setup();
  let prevented = 0;
  const answers = [];
  app.emit('select-client-certificate', { preventDefault: () => { prevented += 1; } }, page, 'https://x.example', [{ subjectName: 'me' }], (...args) => answers.push(args));
  assert.equal(prevented, 1);
  assert.deepEqual(answers, [[]], 'answered with no certificate');
});

test('any other window keeps its ordinary certificate behaviour', () => {
  const { app } = setup();
  let prevented = 0;
  let answered = 0;
  app.emit('select-client-certificate', { preventDefault: () => { prevented += 1; } }, {}, 'https://x.example', [], () => { answered += 1; });
  assert.deepEqual([prevented, answered], [0, 0]);
});

test('a Stop asking about a browser wait never starts the browser', () => {
  assert.equal(createLazyBrowserUse({}).waitedOnUser('chat-a', 'c1'), false);
});

test('only a full reload of the app parks the pages', () => {
  const { contents, seen } = setup();
  contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(seen.hides, 0);
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(seen.hides, 1);
  contents.emit('did-start-navigation', {}, 'file:///index.html', false, true);
  assert.equal(seen.hides, 2, 'the older positional arguments work too');
  contents.emit('did-start-navigation', {}, 'file:///index.html', true, true);
  assert.equal(seen.hides, 2);
});

test('releasing the hooks removes them, and a destroyed window is left alone', () => {
  const { app, contents, release } = setup();
  release();
  assert.equal(app.listenerCount('select-client-certificate'), 0);
  assert.equal(contents.listenerCount('did-start-navigation'), 0);
  const next = setup();
  next.contents.isDestroyed = () => true;
  next.release();
  assert.equal(next.contents.listenerCount('did-start-navigation'), 1);
});

test('closing a deleted chat does not start the service just to find nothing', async () => {
  const lazy = createLazyBrowserUse({ getMainWindow: () => null });
  assert.equal(lazy.closeSession('chat-a'), null);
  assert.equal(lazy.closeFinished('chat-a'), false, 'nor does a chat reporting back');
  assert.equal(await lazy.closeAll(), undefined, 'nor does Force local going on');
  assert.equal(lazy.peek(), null, 'nor does a state read peeking at it');
  await lazy.dispose();
});

const portsOf = (backend) => jennyLoopbackUrls(backend).map((url) => Number(new URL(url).port));

test('every port of this PC Jenny listens on is one a page may not reach, running or not (JB-492)', () => {
  const at = (port) => () => ({ getBaseUrl: () => `http://127.0.0.1:${port}` });
  const state = { remoteControl: { port: 41999 }, localEngines: { vllm: { port: 8101 }, openaiCompatible: { port: 8102, apiUrl: 'http://localhost:8103/v1' } } };
  const backend = {
    options: { getLlamaServerManager: at(9001), getNinferManager: at(9002), getStrataManager: at(9003), getTeamEnginePort: at(9004) },
    semanticCatalogService: { embeddingManager: at(9005)() },
    configService: { getState: () => state },
  };
  assert.deepEqual(portsOf(backend).sort((a, b) => a - b), [1455, 1457, 8101, 8102, 8103, 9001, 9002, 9003, 9004, 9005, 41999]);
  state.localEngines.openaiCompatible.apiUrl = 'https://models.example:8103/v1';
  assert.equal(portsOf(backend).includes(8103), false, 'a server elsewhere says nothing about this PC');
});

test('one unreadable setting does not free the other ports (JB-492)', () => {
  const broken = () => { throw new Error('gone'); };
  const ports = portsOf({ options: { getLlamaServerManager: broken, getNinferManager: () => ({ getBaseUrl: () => 'http://127.0.0.1:9002' }) }, configService: { getState: broken } });
  assert.deepEqual(ports.sort((a, b) => a - b), [1455, 1457, 9002, 41720]);
});

test('browsing is off under Force local for every chat and under lockdown for that chat only (JB-504)', () => {
  let mode = 'disabled';
  const backend = {
    featureFlags: { session_offline_lockdown: true }, offlineIntelligenceService: { getMode: () => mode },
    sessionStore: { peekSession: (id) => ({ lockdown: id === 'locked' }) },
  };
  assert.deepEqual(['open', 'locked'].map((id) => isBrowsingOffline(backend, id)), [false, true]);
  mode = 'local_only';
  assert.equal(isBrowsingOffline(backend, 'open'), true);
  assert.equal(isBrowsingOffline(null, 'open'), true, 'no answer is a refusal');
});

test('row 285: the lazy holder hands the saved locks to the service and saves new ones', async (t) => {
  const Module = require('node:module');
  const { createFakeElectron } = require('./helpers/fake-browser-use-electron');
  const fake = createFakeElectron();
  const app = Object.assign(new EventEmitter(), { commandLine: { getSwitchValue: () => '' } });
  const electron = { app, session: { fromPartition: fake.sessionFromPartition }, WebContentsView: function WebContentsView(options) { return fake.createView(options); } };
  const load = Module._load;
  Module._load = function patched(request, ...rest) { return request === 'electron' ? electron : load.call(this, request, ...rest); };
  t.after(() => { Module._load = load; });
  const backend = {
    featureFlags: { tools_browser_use_enabled: true }, options: {}, offlineIntelligenceService: { getMode: () => 'disabled' },
    sessionStore: { peekSession: () => ({ tool_category_overrides: { browser_use: true } }) }, configService: { getState: () => ({}) },
  };
  const saves = [];
  const lazy = createLazyBrowserUse({
    getMainWindow: fake.getMainWindow, getBackendService: () => backend, getSafetyMode: () => 'normal', sendBridgeEvent() {},
    loadLockedPorts: () => [8737], saveLockedPorts: (ports) => saves.push(ports),
  });
  const service = lazy.get();
  assert.deepEqual(service.navigate('chat-a', { url: 'localhost:8738' }), { ok: true });
  assert.deepEqual(saves, [[8737, 8738]]);
  assert.equal(service.getState('chat-a').only_me, true);
  await lazy.dispose();
});
