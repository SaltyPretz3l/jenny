'use strict';

// The real Remote Control service on loopback sockets, and a Node stand-in for the phone browser's `fetch` and
// `EventSource` (cookie jar, Host and Origin headers) so the phone page's own transport module can talk to it.
// Shared by tests/remote/remote-e2e-phone.test.js; its setup follows tests/remote/remote-e2e.test.js.
const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');

const { createRemoteControlService } = require('../../../services/remote/remote-control-service');
const { normalizeRemoteControl } = require('../../../services/shell-config-remote-control');
const { createE2eBackend } = require('../../helpers/remote-e2e-backend');

const HOST = 'pc.tail1234.ts.net';
const ORIGIN = `https://${HOST}`;
const TAILSCALE = {
  installed: true, running: true, dns_name: HOST, serve: { active: true, https_origin: ORIGIN }, funnel: false, command: '', reason: '',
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

async function setup(t) {
  const fixture = await createE2eBackend(t);
  const config = { remoteControl: normalizeRemoteControl({}) };
  const shell = new EventEmitter();
  shell.getState = () => config;
  shell.updateRemoteControlSettings = (patch) => {
    config.remoteControl = normalizeRemoteControl({ ...config.remoteControl, ...patch });
    shell.emit('remote-control-changed', config.remoteControl);
  };
  const secureStore = memorySecureStore();
  const service = createRemoteControlService({
    backendService: fixture.backend,
    shellConfigService: shell,
    getSecureStore: () => secureStore,
    readOfflineMode: () => 'disabled',
    staticDir: 'unused',
    detect: async () => TAILSCALE,
    listLan: async () => [],
    loadStatic: () => ({ ok: true, assets: PAGE }),
  });
  t.after(() => service.dispose());
  const port = await freePort();
  const answer = await service.handle('updateSettings', { enabled: true, port });
  if (!answer.ok) throw new Error(`the service did not start: ${JSON.stringify(answer)}`);
  return { fixture, service, port };
}

async function pairingToken(ctx) {
  const opened = await ctx.service.handle('openPairing', { origin: ORIGIN });
  if (!opened.ok) throw new Error(`pairing did not open: ${JSON.stringify(opened)}`);
  return new URL(opened.pairing.url).hash.slice('#pair='.length);
}

// A phone's network: one cookie jar shared by `fetchImpl` and every EventSource it opens.
function createPhoneNetwork(port) {
  const jar = new Map();

  function request(path, { method = 'GET', headers = {}, body = null } = {}, onResponse) {
    const payload = body === null || body === undefined ? null : Buffer.from(body);
    const sent = { Host: HOST, Origin: ORIGIN, ...headers };
    if (jar.size) sent.Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    if (payload) sent['Content-Length'] = payload.length;
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false, headers: sent,
    }, (response) => {
      for (const cookie of response.headers['set-cookie'] || []) {
        const pair = cookie.split(';')[0];
        const at = pair.indexOf('=');
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      onResponse(response);
    });
    return { req, end: () => req.end(payload || undefined) };
  }

  function fetchImpl(path, init = {}) {
    return new Promise((resolve, reject) => {
      const call = request(path, init, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ ok: response.statusCode < 300, status: response.statusCode, headers: { get: () => null }, json: async () => JSON.parse(text) });
        });
        response.on('error', reject);
      });
      call.req.on('error', reject);
      call.end();
    });
  }

  class NodeEventSource {
    constructor(path) {
      this.readyState = 0;
      this.listeners = new Map();
      const call = request(path, {}, (response) => {
        this.readyState = 1;
        this.onopen?.({});
        let buffer = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          buffer += chunk;
          let at = buffer.indexOf('\n\n');
          while (at >= 0) {
            const block = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            at = buffer.indexOf('\n\n');
            const data = /^data: (.+)$/m.exec(block);
            const id = /^id: (.+)$/m.exec(block);
            if (data) this.listeners.get('jenny')?.({ data: data[1], lastEventId: id ? id[1] : '' });
          }
        });
        response.on('close', () => { if (this.readyState !== 2) { this.readyState = 2; this.onerror?.({}); } });
      });
      this.req = call.req;
      call.req.on('error', () => { if (this.readyState !== 2) { this.readyState = 2; this.onerror?.({}); } });
      call.end();
    }

    addEventListener(type, listener) { this.listeners.set(type, listener); }

    close() {
      this.readyState = 2;
      this.req.destroy();
    }
  }

  return { fetchImpl, EventSourceImpl: NodeEventSource };
}

module.exports = {
  HOST, ORIGIN, setup, pairingToken, createPhoneNetwork, waitUntil,
};
