'use strict';

// Shared world for the Remote Control end-to-end tests (row 229): the real service, runtime, router, adapters,
// forwarder and HTTP server over real sockets on 127.0.0.1 in front of a real BackendService, plus the phone's
// side of every call (pair, command, open an event stream).
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');

const { createRemoteControlService } = require('../../../services/remote/remote-control-service');
const { createRemoteRuntime } = require('../../../services/remote/remote-runtime');
const { normalizeRemoteControl } = require('../../../services/shell-config-remote-control');
const { createE2eBackend } = require('../../helpers/remote-e2e-backend');

const HOST = 'pc.tail1234.ts.net';
const ORIGIN = `https://${HOST}`;
const API = '/api/remote/v1';
const JSON_POST = { 'Content-Type': 'application/json', Origin: ORIGIN };
const TAILSCALE = {
  installed: true, running: true, dns_name: HOST, serve: { active: true, https_origin: ORIGIN },
  funnel: false, command: '', reason: '',
};
const PAGE = new Map([['/', { body: Buffer.from('<!doctype html><title>Jenny</title>'), contentType: 'text/html; charset=utf-8' }]]);

function memorySecureStore() {
  const values = new Map();
  return {
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
}

function waitUntil(check, label, ms = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try { value = check(); } catch (err) { reject(err); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > ms) { reject(new Error(`timed out waiting for ${label}`)); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Resolves true when something accepts a connection on the port.
function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

function canBind(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

function call(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
    const request = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { Host: HOST, ...(payload ? { 'Content-Length': payload.length } : {}), ...headers },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, headers: response.headers, json });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(payload || undefined);
  });
}

// An open GET /events: every `jenny` frame parsed, with its SSE id kept.
function openEvents(t, port, phone, { lastEventId = '' } = {}) {
  return new Promise((resolve, reject) => {
    const state = { frames: [], status: 0, ended: false };
    const request = http.request({
      host: '127.0.0.1', port, method: 'GET', path: `${API}/events`, agent: false,
      headers: { Host: HOST, Cookie: phone.cookie, ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}) },
    }, (response) => {
      state.status = response.statusCode;
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        buffer += chunk;
        let at = buffer.indexOf('\n\n');
        while (at >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          at = buffer.indexOf('\n\n');
          const id = /^id: (.+)$/m.exec(block);
          const data = /^data: (.+)$/m.exec(block);
          if (id && data) state.frames.push({ id: id[1], ...JSON.parse(data[1]) });
        }
      });
      const done = () => { state.ended = true; };
      response.on('close', done);
      response.on('error', done);
      resolve(Object.freeze({
        state,
        frames: state.frames,
        close: () => { request.destroy(); },
        frame: (match, label) => waitUntil(() => state.frames.find(match), label),
        type: (eventType) => waitUntil(() => state.frames.find((frame) => frame.event_type === eventType), eventType),
        ended: () => waitUntil(() => state.ended, 'the event stream to end'),
        status: response.statusCode,
      }));
    });
    request.on('error', (err) => { if (!state.ended) reject(err); });
    request.end();
    t.after(() => request.destroy());
  });
}

async function setup(t, { enable = true, trackSockets = false, team = null } = {}) {
  const fixture = await createE2eBackend(t);
  const config = { remoteControl: normalizeRemoteControl({}) };
  const shell = new EventEmitter();
  shell.getState = () => config;
  shell.updateRemoteControlSettings = (patch) => {
    config.remoteControl = normalizeRemoteControl({ ...config.remoteControl, ...patch });
    shell.emit('remote-control-changed', config.remoteControl);
  };
  const secureStore = memorySecureStore();
  const world = { mode: 'disabled', detects: 0, sockets: [] };
  const extra = trackSockets ? {
    // The real runtime; only the listener is observed so a test can see every socket the server accepted.
    createRuntime: (options) => createRemoteRuntime({
      ...options,
      serverOptions: {
        createServer: (handler) => {
          const server = http.createServer(handler);
          server.on('connection', (socket) => world.sockets.push(socket));
          return server;
        },
      },
    }),
  } : {};
  const service = createRemoteControlService({
    backendService: fixture.backend,
    shellConfigService: shell,
    getSecureStore: () => secureStore,
    readOfflineMode: () => world.mode,
    staticDir: 'unused',
    detect: async () => { world.detects += 1; return TAILSCALE; },
    listLan: async () => [],
    loadStatic: () => ({ ok: true, assets: PAGE }),
    team,
    ...extra,
  });
  t.after(() => service.dispose());
  const port = await freePort();
  const ctx = { fixture, service, world, port, bootEpoch: '' };
  if (enable) {
    const answer = await service.handle('updateSettings', { enabled: true, port });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.state.phase, 'running');
    assert.equal(answer.state.port, port);
  }
  return ctx;
}

async function pairPhone(ctx, label = 'Phone') {
  const opened = await ctx.service.handle('openPairing', { origin: ORIGIN });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const token = new URL(opened.pairing.url).hash.slice('#pair='.length);
  const answer = await call(ctx.port, {
    method: 'POST', path: `${API}/pair`, headers: JSON_POST, body: { token, device_label: label },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  const setCookie = String(answer.headers['set-cookie'][0]);
  ctx.bootEpoch = answer.json.boot_epoch;
  return {
    cookie: setCookie.split(';')[0],
    cookieValue: setCookie.split(';')[0].split('=')[1],
    csrf: answer.json.csrf_token,
    deviceId: answer.json.device.device_id,
    token,
    code: opened.pairing.code,
    setCookie,
  };
}

let sequence = 0;
async function command(ctx, phone, operation, params = {}, requestId = '') {
  sequence += 1;
  const id = requestId || `req_${String(sequence).padStart(5, '0')}_${operation.replace(/\W/g, '_')}`;
  return call(ctx.port, {
    method: 'POST', path: `${API}/command`,
    headers: { ...JSON_POST, Cookie: phone.cookie, 'x-jenny-csrf': phone.csrf },
    body: { v: 1, request_id: id, operation, params },
  });
}

function refused(answer, status, reason) {
  assert.equal(answer.status, status, JSON.stringify(answer.json));
  assert.equal(answer.json.ok, false);
  assert.equal(answer.json.reason, reason);
}

module.exports = {
  HOST,
  ORIGIN,
  API,
  JSON_POST,
  TAILSCALE,
  PAGE,
  memorySecureStore,
  waitUntil,
  freePort,
  portOpen,
  canBind,
  call,
  openEvents,
  setup,
  pairPhone,
  command,
  refused,
};
