'use strict';

// services/artifact-frame-protocol.js — one-shot jenny-artifact:// document
// host for the sandboxed HTML preview frame. Pins: single-use serving, TTL +
// capacity eviction, the strict CSP response header (single-sourced from the
// renderer factory constant), size-cap rejection, and 404 on anything that is
// not a freshly staged id.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  ARTIFACT_FRAME_SCHEME,
  createArtifactFrameProtocol,
  registerArtifactFramePrivilegedScheme,
} = require('../services/artifact-frame-protocol.js');
const { HTML_ARTIFACT_FRAME_CSP } = require('../renderer/features/renderer-html-artifact-frame-utils.js');
const {
  createTrustedSenderAuthorizer,
  unauthorizedIpcResult,
} = require('../services/main/ipc-sender-authorization');

function makeProtocol(overrides = {}) {
  let currentTime = 1_000;
  const instance = createArtifactFrameProtocol({
    now: () => currentTime,
    ...overrides,
  });
  return { instance, advance: (ms) => { currentTime += ms; } };
}

test('stageDocument returns a jenny-artifact URL and the entry serves exactly once', async () => {
  const { instance } = makeProtocol();
  const staged = instance.stageDocument('<!DOCTYPE html><p>doc</p>');
  assert.equal(staged.ok, true);
  assert.match(staged.url, new RegExp(`^${ARTIFACT_FRAME_SCHEME}://frame/[a-f0-9-]+$`));

  const first = instance.handleRequest({ url: staged.url });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), '<!DOCTYPE html><p>doc</p>');
  assert.equal(first.headers.get('Content-Type'), 'text/html; charset=utf-8');

  const second = instance.handleRequest({ url: staged.url });
  assert.equal(second.status, 404, 'entries are one-shot: a second fetch must 404');
});

test('every served document carries the strict frame CSP header (single-sourced)', () => {
  const { instance } = makeProtocol();
  const staged = instance.stageDocument('<p>x</p>');
  const response = instance.handleRequest({ url: staged.url });
  assert.equal(response.headers.get('Content-Security-Policy'), `${HTML_ARTIFACT_FRAME_CSP}; require-trusted-types-for 'script'`);
  assert.ok(HTML_ARTIFACT_FRAME_CSP.includes("connect-src 'none'"), 'no-network contract must hold');
});

test('unknown ids, wrong hosts, and malformed URLs all 404', () => {
  const { instance } = makeProtocol();
  instance.stageDocument('<p>x</p>');
  assert.equal(instance.handleRequest({ url: 'jenny-artifact://frame/nope' }).status, 404);
  assert.equal(instance.handleRequest({ url: 'jenny-artifact://other/nope' }).status, 404);
  assert.equal(instance.handleRequest({ url: 'not a url' }).status, 404);
  assert.equal(instance.handleRequest({}).status, 404);
});

test('expired entries are not served and are evicted', () => {
  const { instance, advance } = makeProtocol({ entryTtlMs: 500 });
  const staged = instance.stageDocument('<p>x</p>');
  advance(501);
  assert.equal(instance.handleRequest({ url: staged.url }).status, 404);
  assert.equal(instance.entryCount(), 0);
});

test('capacity cap evicts the oldest entry, never grows unbounded', () => {
  const { instance } = makeProtocol({ maxEntries: 2 });
  const first = instance.stageDocument('<p>1</p>');
  instance.stageDocument('<p>2</p>');
  instance.stageDocument('<p>3</p>');
  assert.equal(instance.entryCount(), 2);
  assert.equal(instance.handleRequest({ url: first.url }).status, 404, 'oldest entry must be evicted');
});

test('non-string, empty, and oversized documents are refused', () => {
  const { instance } = makeProtocol({ maxDocumentBytes: 16 });
  assert.equal(instance.stageDocument(null).ok, false);
  assert.equal(instance.stageDocument('   ').ok, false);
  assert.equal(instance.stageDocument('x'.repeat(17)).ok, false);
  assert.equal(instance.entryCount(), 0, 'refused documents must not be stored');
});

test('install registers the protocol handler and the artifactFrame.stage invoke channel', () => {
  const { instance } = makeProtocol();
  const handled = [];
  const invokeHandlers = new Map();
  instance.install({
    authorization: { authorize: () => true },
    sessionRef: { protocol: { handle: (scheme, handler) => handled.push({ scheme, handler }) } },
    ipcMainLike: { handle: (channel, handler) => invokeHandlers.set(channel, handler) },
  });
  assert.equal(handled.length, 1);
  assert.equal(handled[0].scheme, ARTIFACT_FRAME_SCHEME);
  assert.equal(typeof handled[0].handler, 'function');
  // Channel name comes from the ipc-contract descriptor, keeping the bridge
  // method path and the main-side registration in lockstep.
  assert.ok(invokeHandlers.has('artifact-frame:stage'), `channels registered: ${[...invokeHandlers.keys()]}`);
  const staged = invokeHandlers.get('artifact-frame:stage')({}, '<p>via ipc</p>');
  assert.equal(staged.ok, true);
});

test('install applies authorization before staging artifact documents', () => {
  const { instance } = makeProtocol();
  const invokeHandlers = new Map();
  const url = pathToFileURL(path.resolve(__dirname, '..', 'index.html')).href;
  const mainFrame = { url };
  const webContents = { id: 7, mainFrame, isDestroyed: () => false, getURL: () => url };
  const mainWindow = { isDestroyed: () => false, webContents };
  instance.install({
    ipcMainLike: { handle: (channel, handler) => invokeHandlers.set(channel, handler) },
    authorization: {
      authorize: createTrustedSenderAuthorizer({ getMainWindow: () => mainWindow }),
      unauthorizedResult: unauthorizedIpcResult,
    },
  });

  const handler = invokeHandlers.get('artifact-frame:stage');
  assert.deepEqual(handler({ sender: { id: 8 }, senderFrame: { url } }, '<p>blocked</p>'),
    unauthorizedIpcResult());
  assert.deepEqual(handler({ sender: webContents, senderFrame: { url } }, '<p>blocked</p>'),
    unauthorizedIpcResult());
  assert.equal(instance.entryCount(), 0);
  assert.equal(handler({ sender: webContents, senderFrame: mainFrame }, '<p>allowed</p>').ok, true);
  assert.equal(instance.entryCount(), 1);
});

test('dispose clears all staged entries', () => {
  const { instance } = makeProtocol();
  const staged = instance.stageDocument('<p>x</p>');
  instance.dispose();
  assert.equal(instance.entryCount(), 0);
  assert.equal(instance.handleRequest({ url: staged.url }).status, 404);
});

test('registerArtifactFramePrivilegedScheme registers standard+secure and nothing dangerous', () => {
  const calls = [];
  const registered = registerArtifactFramePrivilegedScheme({
    registerSchemesAsPrivileged: (schemes) => calls.push(schemes),
  });
  assert.equal(registered, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    { scheme: ARTIFACT_FRAME_SCHEME, privileges: { standard: true, secure: true } },
  ]);
  const privileges = calls[0][0].privileges;
  assert.ok(!('bypassCSP' in privileges), 'bypassCSP must never be granted');
  assert.ok(!('allowServiceWorkers' in privileges));
  assert.equal(registerArtifactFramePrivilegedScheme(null), false, 'fail-soft without a protocol module');
});

test('no script of the page finds WebRTC, and the page cannot put it back', () => {
  const { JSDOM } = require('jsdom');
  const { buildHtmlArtifactDocument } = require('../renderer/features/renderer-html-artifact-frame-utils');
  const page = '<script>try { window.RTCPeerConnection = 1; } catch {} window.seen = typeof RTCPeerConnection;</script>';
  const dom = new JSDOM(buildHtmlArtifactDocument(page, 'r1'), { runScripts: 'dangerously', beforeParse: (window) => { window.RTCPeerConnection = class {}; } });
  assert.equal(dom.window.seen, 'undefined');
});

test('a style sheet that nests deep enough to crash the engine is cut, and other pages are served as they are', async () => {
  const serve = async (html) => {
    const { instance } = makeProtocol();
    const staged = instance.stageDocument(html);
    return (await instance.handleRequest({ url: staged.url })).text();
  };
  const deep = await serve(`<STYLE media="all">${'.a { color: red;'.repeat(10000)}</STYLE><p>after</p>`);
  assert.equal(deep.split('{').length - 1, 200);
  assert.match(deep, /<\/STYLE><p>after<\/p>$/);
  assert.equal((await serve(`<style>${'@media all{'.repeat(9000)}`)).split('{').length - 1, 200, 'a sheet without an end');
  for (const page of [
    `<style>${'.a{color:red}'.repeat(5000)}</style><p>x</p>`,
    `<style>.a::before{content:"${'{'.repeat(900)}"}/* ${'{'.repeat(900)} */.b{color:red}</style>`,
    `<script>const text = '<style>' + "${'{'.repeat(900)}" + /${'\\{'.repeat(900)}${'('.repeat(900)}/;</script><style`,
  ]) assert.equal(await serve(page), page);
});
