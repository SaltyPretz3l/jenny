'use strict';

// A stand-in for the jenny-toolchain helper: same line protocol, behaviour chosen by argv[2].
// Test support only, never production code.

const { createFakeLsp } = require('./fake-toolchain-lsp');

const MODE = process.argv[2] || 'normal';
const MAX_FRAME_BYTES = 1024 * 1024;
let received = 0;
let buffered = '';

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function ready(protocol) {
  send({ v: 1, event: 'ready', params: { protocol, version: '0.0.0-fake', contained: false } });
}

const lsp = createFakeLsp(send);

function reply(id, method, params) {
  if (method.startsWith('lsp.')) {
    const { result, error } = lsp.handle(method, params);
    if (error) return send({ v: 1, id, ok: false, error: { code: error, message: error } });
    return send({ v: 1, id, ok: true, result });
  }
  if (method === 'ping') return send({ v: 1, id, ok: true, result: { protocol: 1, received } });
  if (method === 'env.capture') return send({ v: 1, id, ok: true, result: { echoed: params } });
  return send({ v: 1, id, ok: false, error: { code: 'not_implemented', message: 'fake: not implemented' } });
}

function onRequest(frame) {
  received += 1;
  if (frame.method === 'shutdown' && MODE !== 'ignore-shutdown') {
    send({ v: 1, id: frame.id, ok: true, result: {} });
    process.exit(0);
  }
  if (MODE === 'crash-on-request') process.exit(1);
  if (MODE === 'oversized') { process.stdout.write(`${'x'.repeat(MAX_FRAME_BYTES + 1)}\n`); return; }
  if (MODE === 'garbage') { process.stdout.write('not json\n'); return; }
  if (MODE === 'unknown-id') { send({ v: 1, id: 999, ok: true, result: {} }); return; }
  if (MODE === 'slow') { setTimeout(() => reply(frame.id, frame.method, frame.params), 500); return; }
  reply(frame.id, frame.method, frame.params);
}

if (MODE === 'exit-before-ready') process.exit(3);
if (MODE === 'no-ready') setInterval(() => {}, 1000);
else ready(MODE === 'bad-protocol' ? 2 : 1);

if (MODE === 'ignore-shutdown') setTimeout(() => process.exit(0), 15000);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let newline = buffered.indexOf('\n');
  while (newline >= 0) {
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (line) onRequest(JSON.parse(line));
    newline = buffered.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (MODE !== 'ignore-shutdown') process.exit(0);
});
