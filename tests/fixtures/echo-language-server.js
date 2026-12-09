'use strict';

// A minimal language server for the end-to-end lane: Content-Length frames on its
// standard streams. It answers `initialize`, answers any other request with its method,
// its params and its working directory, publishes one diagnostics notification per
// opened document, and leaves on `exit`. Test support only, never production code.

let buffered = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
}

function onMessage(message) {
  if (message.method === 'exit') process.exit(0);
  if (message.method === 'textDocument/didOpen') {
    const { uri, version } = message.params.textDocument;
    send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [] } });
  }
  if (message.id === undefined || typeof message.method !== 'string') return;
  if (message.method === 'initialize') send({ id: message.id, result: { capabilities: { textDocumentSync: 1 } } });
  else if (message.method === 'shutdown') send({ id: message.id, result: null });
  else send({ id: message.id, result: { method: message.method, params: message.params ?? null, cwd: process.cwd(), marker: process.env.ECHO_MARKER ?? null } });
}

process.stdin.on('data', (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  for (;;) {
    const headerEnd = buffered.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const length = Number(/content-length:\s*(\d+)/iu.exec(buffered.subarray(0, headerEnd).toString('ascii'))?.[1]);
    if (!Number.isInteger(length) || buffered.length < headerEnd + 4 + length) return;
    const body = buffered.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
    buffered = buffered.subarray(headerEnd + 4 + length);
    onMessage(JSON.parse(body));
  }
});
process.stdin.on('end', () => process.exit(0));
