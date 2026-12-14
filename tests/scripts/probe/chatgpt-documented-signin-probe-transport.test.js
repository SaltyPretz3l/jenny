// new-test-file: pure unit tests of the probe's own transport module (allowlist, error text, refresh time, stream reader); no fake server
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const probe = require('../../../scripts/probe/chatgpt-documented-signin-probe');
const transport = require('../../../scripts/probe/chatgpt-documented-signin-probe-transport');

function streamResponse(chunks, contentType = 'text/event-stream') {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': contentType } });
}

const sse = (event) => `data: ${JSON.stringify(event)}\n\n`;

test('the host allowlist admits only the two documented HTTPS origins', () => {
  const allowed = probe.PRODUCTION_ORIGINS;
  assert.equal(probe.checkAllowedUrl('https://auth.openai.com/api/accounts/oauth/token', allowed).host, 'auth.openai.com');
  assert.equal(probe.checkAllowedUrl('https://api.openai.com/v1/models', allowed).host, 'api.openai.com');
  for (const refused of ['http://auth.openai.com/x', 'https://chatgpt.com/backend-api/codex',
    'https://auth.openai.com.evil.example/x', 'https://api.openai.com:8443/v1', 'https://user@api.openai.com/v1',
    'https://evil.example/', 'not a url', 'http://127.0.0.1:1455/auth/callback']) {
    assert.throws(() => probe.checkAllowedUrl(refused, allowed), { code: 'host_not_allowed' }, refused);
  }
});

test('server free text is never printed: only code, param and the message length', () => {
  const secret = `rt${'a'.repeat(198)}`;
  const line = transport.describeRefusal({ error: { code: 'invalid_grant', param: 'refresh_token',
    message: `${'x'.repeat(100)} ${secret}` } });
  assert.match(line, /^refused: invalid_grant \(param refresh_token\); message \d+ chars$/);
  assert.equal(line.includes('aaaa'), false);
  assert.match(transport.describeRefusal({ error: 'invalid_grant', error_description: 'whatever' }), /invalid_grant; message 8 chars/);
  assert.match(transport.describeRefusal({ detail: 'Not Found' }), /no error code; message 9 chars/);
});

test('earliest_refresh_at is read as relative seconds, epoch seconds, epoch milliseconds or ISO text', () => {
  const base = Date.UTC(2026, 11, 13, 12, 0, 0);
  assert.deepEqual(transport.parseEarliestRefresh(300, base), { ms: base + 300_000, shape: 'seconds after issue' });
  assert.deepEqual(transport.parseEarliestRefresh(1_765_000_000, base), { ms: 1_765_000_000_000, shape: 'epoch seconds' });
  assert.deepEqual(transport.parseEarliestRefresh(1_765_000_000_123, base), { ms: 1_765_000_000_123, shape: 'epoch milliseconds' });
  assert.deepEqual(transport.parseEarliestRefresh('2026-12-13T12:05:00Z', base), { ms: base + 300_000, shape: 'date-time text' });
  assert.equal(transport.parseEarliestRefresh('soon', base), null);
});

test('the stream reader handles split events, split UTF-8, data-less events, failures and a missing end', async () => {
  const call = sse({ type: 'response.output_item.done', item: { type: 'function_call', name: 'café', call_id: 'c1', arguments: '{}' } });
  const bytes = Buffer.from(call);
  const cut = bytes.indexOf(Buffer.from('é')) + 1;
  const split = await transport.readEventStream(streamResponse([bytes.subarray(0, cut), bytes.subarray(cut),
    'event: ping\n\n', ': keep-alive\n\n', sse({ type: 'response.completed', response: {} }).slice(0, 10),
    sse({ type: 'response.completed', response: {} }).slice(10)]));
  assert.equal(split.functionCall.name, 'café');
  assert.equal(split.completed, true);
  assert.deepEqual(split.types, ['response.output_item.done', 'response.completed']);
  const failed = await transport.readEventStream(streamResponse([sse({ type: 'response.failed',
    response: { error: { code: 'subscription_sharing_usage_limit_exceeded', param: 'model', message: 'no' } } })]));
  assert.equal(failed.failure, 'subscription_sharing_usage_limit_exceeded (param model)');
  const errored = await transport.readEventStream(streamResponse([sse({ type: 'error', error: { code: 'server_error' } })]));
  assert.equal(errored.failure, 'server_error');
  const unfinished = await transport.readEventStream(streamResponse([sse({ type: 'response.output_text.delta', delta: 'o' })]));
  assert.deepEqual([unfinished.completed, unfinished.failure], [false, '']);
  const notStream = await transport.readEventStream(streamResponse(['{"output":[]}'], 'application/json'));
  assert.match(notStream.failure, /not an event stream \(content-type application\/json\)/);
});
