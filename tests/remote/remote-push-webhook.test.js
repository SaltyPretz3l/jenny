'use strict';

// The webhook's address is checked and used once (row 229 R5.2, owner ruling R20): the name is resolved a
// single time, every answer is checked, and the request connects to exactly the checked address with the
// original name as Host and TLS server name. A resolver whose answer changes between the check and the
// connect cannot move the request, and IPv6 forms that carry an IPv4 inside (6to4, Teredo) are checked
// on the address they carry.
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const { createRemotePush, isBlockedAddress, pinnedPost } = require('../../services/remote/remote-push');

const AT = Date.UTC(2026, 11, 9, 12, 0, 0);

function memoryStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key) || '',
    set: (key, value) => { map.set(key, value); },
    delete: (key) => { map.delete(key); },
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
  };
}

const NO_SUBS = { listPushSubscriptions: () => [], setPushSubscription: () => {} };

function setup({ answers, url = 'https://hook.example/jenny', status = 200, post = null, token = '' }) {
  const lookups = [];
  const posts = [];
  const store = memoryStore();
  const push = createRemotePush({
    getSecureStore: () => store,
    deviceStore: NO_SUBS,
    getConfig: () => ({ pushEnabled: false, webhookEnabled: true, webhookUrl: url }),
    // Each lookup answers the next entry: the first is what the check sees, any later one is a rebind.
    lookup: async (host, opts) => {
      lookups.push({ host, opts });
      const next = answers[Math.min(lookups.length - 1, answers.length - 1)];
      return next.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    },
    webhookPost: async (request) => { posts.push(request); return post ? post(request) : status; },
    fetchImpl: () => { throw new Error('the webhook never goes through fetch'); },
    now: () => AT,
  });
  if (token) push.setWebhookToken(token);
  return { push, lookups, posts };
}

test('the webhook resolves once and connects to exactly the address it checked, however the name answers later', async () => {
  const ctx = setup({ answers: [['93.184.216.34'], ['127.0.0.1'], ['169.254.169.254']] });
  const result = await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' });
  assert.deepEqual(result, { push: 0, webhook: true });
  assert.equal(ctx.lookups.length, 1, 'one lookup: the connect reuses the checked answer');
  assert.equal(ctx.posts.length, 1);
  assert.equal(ctx.posts[0].url, 'https://hook.example/jenny');
  assert.equal(ctx.posts[0].address, '93.184.216.34');
  assert.equal(ctx.posts[0].family, 4);
  assert.equal(JSON.parse(ctx.posts[0].body).event, 'run_finished');
});

test('a literal address is used as it is, with no lookup', async () => {
  const ctx = setup({ answers: [['127.0.0.1']], url: 'http://192.168.1.9:8080/x' });
  assert.deepEqual(await ctx.push.notify({ event: 'test', count: 1, surface: 'personal' }), { push: 0, webhook: true });
  assert.equal(ctx.lookups.length, 0);
  assert.equal(ctx.posts[0].address, '192.168.1.9');
});

test('a name whose first answer is blocked sends nothing', async () => {
  const ctx = setup({ answers: [['93.184.216.34', '::ffff:169.254.169.254']] });
  assert.deepEqual(await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' }), { push: 0, webhook: false });
  assert.equal(ctx.posts.length, 0);
});

test('6to4 and Teredo addresses are checked on the IPv4 they carry', () => {
  // 2002:AABB:CCDD::/48 carries AA.BB.CC.DD.
  assert.equal(isBlockedAddress('2002:7f00:1::1'), true, '6to4 of 127.0.0.1');
  assert.equal(isBlockedAddress('2002:a9fe:a9fe::1'), true, '6to4 of 169.254.169.254');
  assert.equal(isBlockedAddress('2002:0:0::1'), true, '6to4 of 0.0.0.0');
  assert.equal(isBlockedAddress('2002:5db8:d822::1'), false, '6to4 of a public address');
  // Teredo 2001:0::/32: the server IPv4 in groups 2 and 3, the client IPv4 inverted in groups 6 and 7.
  assert.equal(isBlockedAddress('2001:0:7f00:1::ffff:ffff'), true, 'Teredo server 127.0.0.1');
  assert.equal(isBlockedAddress('2001:0:5db8:d822::80ff:fffe'), true, 'Teredo client 127.0.0.1 (inverted)');
  assert.equal(isBlockedAddress('2001:0:5db8:d822::5601:5601'), true, 'Teredo client 169.254.169.254 (inverted)');
  assert.equal(isBlockedAddress('2001:0:5db8:d822::a247:27dc'), false, 'Teredo with public server and client');
  assert.equal(isBlockedAddress('2001:db8::1'), false, 'not Teredo: 2001:db8 is outside 2001:0::/32');
});

test('pinnedPost connects to the pinned address and keeps the original name as Host', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ host: req.headers.host, method: req.method, url: req.url, body, auth: req.headers.authorization });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const controller = new AbortController();
  const status = await pinnedPost({
    url: `http://hook.invalid:${port}/jenny?x=1`,
    address: '127.0.0.1',
    family: 4,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    body: '{"event":"test"}',
    signal: controller.signal,
  });
  assert.equal(status, 204);
  assert.deepEqual(seen, [{ host: `hook.invalid:${port}`, method: 'POST', url: '/jenny?x=1', body: '{"event":"test"}', auth: 'Bearer t' }]);
});

test('pinnedPost follows no redirect and ends when aborted', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/hang') return;
    res.writeHead(302, { Location: 'http://169.254.169.254/' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const base = { address: '127.0.0.1', family: 4, headers: {}, body: '{}' };
  assert.equal(await pinnedPost({ ...base, url: `http://hook.invalid:${port}/`, signal: new AbortController().signal }), 302);
  const controller = new AbortController();
  const pending = pinnedPost({ ...base, url: `http://hook.invalid:${port}/hang`, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending);
});

// M6 (1): a name that answers with several addresses is tried address by address; a connect error moves on.
const EVENT = { event: 'run_finished', count: 1, surface: 'personal' };

test('a connect error on the first address falls back to the next one the name answered', async () => {
  const ctx = setup({
    answers: [['2606:4700::1111', '93.184.216.34']],
    post: (request) => { if (request.family === 6) throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }); return 200; },
  });
  assert.deepEqual(await ctx.push.notify(EVENT), { push: 0, webhook: true });
  assert.deepEqual(ctx.posts.map((post) => post.address), ['2606:4700::1111', '93.184.216.34']);
  assert.equal(ctx.lookups.length, 1, 'still one lookup');
});

test('every address failing to connect is a failed send, and an answered status is not retried elsewhere', async () => {
  const down = setup({ answers: [['93.184.216.34', '93.184.216.35']], post: () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await down.push.notify(EVENT), { push: 0, webhook: false });
  assert.equal(down.posts.length, 2);
  const refused = setup({ answers: [['93.184.216.34', '93.184.216.35']], status: 503 });
  assert.deepEqual(await refused.push.notify(EVENT), { push: 0, webhook: false });
  assert.equal(refused.posts.length, 1, 'a 503 came from a server that answered: the next address is not tried');
});

// M6 (3): a plain-http webhook carries the bearer token in clear text, so every address its name resolves to must be private or Tailscale.
const TS_NAME = 'http://pc.tail1234.ts.net/hook';

test('a plain-http ts.net name that resolves to anything public never receives the token', async () => {
  for (const answer of [['93.184.216.34'], ['100.64.1.2', '93.184.216.34'], ['93.184.216.34', '100.64.1.2'], ['2606:4700::1111'], ['fd7a:115c:a1e1::1']]) {
    const ctx = setup({ answers: [answer], url: TS_NAME, token: 'tk_Secret-Token.123' });
    assert.deepEqual(await ctx.push.notify(EVENT), { push: 0, webhook: false }, answer.join(' '));
    assert.equal(ctx.posts.length, 0, `${answer.join(' ')}: nothing is sent`);
  }
});

test('a plain-http name resolving only to private, Tailscale or Tailscale IPv6 addresses is sent, with the token', async () => {
  for (const answer of [['100.64.1.2'], ['192.168.1.5', '10.0.0.2'], ['172.16.0.9'], ['fd7a:115c:a1e0::1'], ['fd7a:115c:a1e0:ab12::7', '100.101.102.103'], ['::ffff:192.168.1.5']]) {
    const ctx = setup({ answers: [answer], url: TS_NAME, token: 'tk_Secret-Token.123' });
    assert.deepEqual(await ctx.push.notify(EVENT), { push: 0, webhook: true }, answer.join(' '));
    assert.equal(ctx.posts[0].headers.Authorization, 'Bearer tk_Secret-Token.123');
  }
});

test('an https webhook to a public address is unchanged: only plain http needs private addresses', async () => {
  const ctx = setup({ answers: [['93.184.216.34']], url: 'https://pc.tail1234.ts.net/hook', token: 'tk_Secret-Token.123' });
  assert.equal((await ctx.push.notify(EVENT)).webhook, true);
});

// What the encrypted push may add (the chat that finished, the number waiting) never reaches the owner's own service.
test('an input that carries session_id and waiting still posts exactly four keys, for every event', async () => {
  for (const event of ['approval_waiting', 'run_finished', 'team_mention', 'test']) {
    const ctx = setup({ answers: [['93.184.216.34']] });
    const input = { event, count: 2, surface: 'personal', session_id: 'chat_1', waiting: 3, title: 'SECRET' };
    assert.deepEqual(await ctx.push.notify(input), { push: 0, webhook: true }, event);
    assert.deepEqual(JSON.parse(ctx.posts[0].body), { event, count: 2, surface: 'personal', timestamp: AT }, event);
    assert.deepEqual(Object.keys(JSON.parse(ctx.posts[0].body)), ['event', 'count', 'surface', 'timestamp'], event);
  }
});

test('the push body takes a chat id and a number waiting only when they are well formed', async () => {
  const sub = { device_id: 'rdev_' + 'a'.repeat(24), endpoint: 'https://fcm.googleapis.com/fcm/send/abc' };
  const ecdh = require('node:crypto').createECDH('prime256v1');
  ecdh.generateKeys();
  Object.assign(sub, { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, 7).toString('base64url') });
  const sizes = [];
  const store = memoryStore();
  const push = createRemotePush({
    getSecureStore: () => store,
    deviceStore: { listPushSubscriptions: () => [sub], setPushSubscription: () => {} },
    getConfig: () => ({ pushEnabled: true, webhookEnabled: false, webhookUrl: '' }),
    fetchImpl: async (url, init) => { sizes.push(init.body.length); return { status: 201 }; },
    now: () => AT,
  });
  const base = { event: 'run_finished', count: 1, surface: 'personal' };
  // The body is encrypted, so its length tells which fields went in: the bare body, then one with neither field.
  for (const extra of [{}, { session_id: 'bad id', waiting: 0 }, { session_id: 7, waiting: '3' }, { session_id: 'x'.repeat(129), waiting: -1 },
    { waiting: 1.5 }, { session_id: 'chat_1' }, { waiting: 500 }]) {
    assert.deepEqual(await push.notify({ ...base, ...extra }), { push: 1, webhook: false });
  }
  assert.deepEqual(sizes.slice(0, 5), Array(5).fill(sizes[0]));
  assert.equal(sizes[5] - sizes[0], ',"session_id":"chat_1"'.length);
  assert.equal(sizes[6] - sizes[0], ',"waiting":99'.length, 'clamped like count');
});
