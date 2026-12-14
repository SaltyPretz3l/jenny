'use strict';

// new-test-file: covers the OS-verified owned-server check and its consent-gate/service integration;
// tests/browser-use-consent-gate.test.js is already over 500 lines.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createBackgroundJobTracker } = require('../services/main/background-job-tracker');
const { createUrlGuard } = require('../services/browser-use/url-guard');
const { createConsentGate, evaluateNavigate } = require('../services/browser-use/consent-gate');
const {
  createOwnedServerChecker,
  decodeLinuxHexAddress,
  listenerMatchesTargetHost,
  normalizeListenHost,
  parseDarwinNetstatListeners,
  parseLinuxProcTcpListeners,
  parseWindowsNetstatListeners,
  windowsTicksToUnixMs,
} = require('../services/browser-use/owned-server-check');
const { createBrowserUseHarness, holdEventLoop } = require('./helpers/fake-browser-use-electron');

holdEventLoop(test);

const OLLAMA = 11434;
const guard = createUrlGuard({
  resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
  reservedPorts: () => [OLLAMA],
});
const verdictFor = (url) => guard.classify(url);

const DOTNET_EPOCH = 621355968000000000n;
const ticksForMs = (ms) => String(DOTNET_EPOCH + BigInt(ms) * 10000n);

function makeTracker(t, { startTimeImpl = () => ticksForMs(1_700_000_000_000), statuses = new Map(), killImpl } = {}) {
  const tracker = createBackgroundJobTracker({
    getWorkspaceRoot: () => 'C:\\ws',
    readStatusFileImpl: (p) => (statuses.has(p) ? { ok: true, text: JSON.stringify(statuses.get(p)) } : { ok: false, reason: 'not_found' }),
    readProgressFileImpl: () => null,
    readLiveOutputImpl: () => null,
    isPidAliveImpl: () => true,
    getProcessStartTimeImpl: startTimeImpl,
    ...(killImpl ? { killPidTreeImpl: killImpl } : {}),
    pollIntervalMs: 3_600_000,
  });
  t.after(() => tracker.dispose());
  return tracker;
}

test('normalizeListenHost and listenerMatchesTargetHost match loopback families strictly', () => {
  assert.equal(normalizeListenHost('[::1%12]'), '::1');
  assert.equal(normalizeListenHost('[::ffff:127.0.0.1]'), '127.0.0.1');
  assert.equal(normalizeListenHost('[::ffff:0.0.0.0]'), '0.0.0.0');
  assert.equal(normalizeListenHost('0:0:0:0:0:0:0:0'), '::');

  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::', '*', '::ffff:127.0.0.1', '::ffff:0.0.0.0']) {
    assert.equal(listenerMatchesTargetHost(host, 'localhost'), true, `localhost <- ${host}`);
    assert.equal(listenerMatchesTargetHost(host, 'app.localhost'), true, `app.localhost <- ${host}`);
  }
  assert.equal(listenerMatchesTargetHost('192.168.1.5', 'localhost'), false);
  assert.equal(listenerMatchesTargetHost('127.0.0.2', 'localhost'), false);
  assert.equal(listenerMatchesTargetHost('*', 'example.com'), false, 'non-loopback target never matches wildcard');
  assert.equal(listenerMatchesTargetHost('::', '192.168.1.5'), false, 'private non-loopback target never matches');

  assert.equal(listenerMatchesTargetHost('127.0.0.1', '127.0.0.1'), true);
  assert.equal(listenerMatchesTargetHost('0.0.0.0', '127.0.0.1'), true);
  assert.equal(listenerMatchesTargetHost('::', '127.0.0.1'), true);
  assert.equal(listenerMatchesTargetHost('::ffff:127.0.0.1', '127.0.0.1'), true);
  assert.equal(listenerMatchesTargetHost('::ffff:0.0.0.0', '127.0.0.1'), true);
  assert.equal(listenerMatchesTargetHost('::1', '127.0.0.1'), false);

  assert.equal(listenerMatchesTargetHost('::1', '::1'), true);
  assert.equal(listenerMatchesTargetHost('::', '::1'), true);
  assert.equal(listenerMatchesTargetHost('127.0.0.1', '::1'), false);
  assert.equal(listenerMatchesTargetHost('0.0.0.0', '::1'), false);
});

test('parseWindowsNetstatListeners handles localized states, IPv4/IPv6, ignores non-listening rows, and fails closed on bad PID', () => {
  const sample = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4200',
    '  TCP    [::1]:5173             [::]:0                 ABHÖREN         4201',
    "  TCP    0.0.0.0:5173           0.0.0.0:0              À L'ÉCOUTE      4202",
    '  TCP    [::ffff:127.0.0.1]:5173 [::]:0                LISTENING       4203',
    '  TCP    127.0.0.1:5173         127.0.0.1:55555        ESTABLISHED     9999',
    '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       8888',
    '  UDP    0.0.0.0:5173           *:*                                    7777',
    '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       4',
  ].join('\r\n');
  assert.deepEqual(parseWindowsNetstatListeners(sample, 5173), {
    ok: true,
    listeners: [
      { host: '127.0.0.1', pid: 4200 },
      { host: '::1', pid: 4201 },
      { host: '0.0.0.0', pid: 4202 },
      { host: '127.0.0.1', pid: 4203 },
      { host: '0.0.0.0', pid: 4 },
    ],
  });
  const malformed = '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       NaN\r\n';
  assert.equal(parseWindowsNetstatListeners(malformed, 5173).ok, false);
});

test('parseDarwinNetstatListeners parses kernel-wide macOS netstat -anv -p tcp rows and fails closed on bad PID', () => {
  const sample = [
    'Active Internet connections (including servers)',
    'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)     rhiwat shiwat    pid   epid  state    options',
    'tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN      131072 131072   5001      0 0x0000 0x00000000',
    'tcp6       0      0  ::1.5173               *.*                    LISTEN      131072 131072   5001      0 0x0000 0x00000000',
    'tcp4       0      0  *.5173                 *.*                    LISTEN      131072 131072      0      0 0x0000 0x00000000',
    'tcp46      0      0  *.5173                 *.*                    LISTEN      131072 131072   5002      0 0x0000 0x00000000',
    'tcp4       0      0  127.0.0.1.5173         127.0.0.1.54321        ESTABLISHED 131072 131072   9999      0 0x0000 0x00000000',
    'tcp4       0      0  127.0.0.1.9999         *.*                    LISTEN      131072 131072   8888      0 0x0000 0x00000000',
  ].join('\n');
  assert.deepEqual(parseDarwinNetstatListeners(sample, 5173), {
    ok: true,
    listeners: [
      { host: '127.0.0.1', pid: 5001 },
      { host: '::1', pid: 5001 },
      { host: '0.0.0.0', pid: 0 },
      { host: '*', pid: 5002 },
    ],
  });
  const bad = 'tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN      131072 131072   badpid\n';
  assert.equal(parseDarwinNetstatListeners(bad, 5173).ok, false);
});

test('decodeLinuxHexAddress and parseLinuxProcTcpListeners decode IPv4/IPv6 LISTEN rows and fail closed on bad tables', () => {
  assert.equal(decodeLinuxHexAddress('0100007F'), '127.0.0.1');
  assert.equal(decodeLinuxHexAddress('00000000'), '0.0.0.0');
  assert.equal(decodeLinuxHexAddress('00000000000000000000000000000000'), '::');
  assert.equal(decodeLinuxHexAddress('00000000000000000000000001000000'), '::1');
  assert.equal(decodeLinuxHexAddress('0000000000000000FFFF00000100007F'), '127.0.0.1');

  const tcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55501 1 00000000 100 0 0 10 0',
    '   1: 0100007F:1435 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 55502 1 00000000 100 0 0 10 0',
  ].join('\n');
  assert.deepEqual(parseLinuxProcTcpListeners(tcp, 5173), {
    ok: true,
    listeners: [{ host: '127.0.0.1', inode: '55501' }],
  });
  assert.equal(parseLinuxProcTcpListeners('garbage', 5173).ok, false);
});

test('windowsTicksToUnixMs converts .NET ticks accurately and rejects invalid strings', () => {
  assert.equal(windowsTicksToUnixMs(ticksForMs(1_700_000_000_123)), 1_700_000_000_123);
  assert.equal(windowsTicksToUnixMs(''), null);
  assert.equal(windowsTicksToUnixMs('not-ticks'), null);
  assert.equal(windowsTicksToUnixMs('1000000000000000'), null);
});

test('Windows owned-server check enforces descendant ownership, sensitive-PID floor, killing/settled exclusion, and ignores spoofed status.json', async (t) => {
  const rootCreated = 1_700_000_000_000;
  const statusPath = 'C:\\ws\\.jenny\\tool-results\\aaaaaaaaaaaa\\status.json';
  const statuses = new Map([
    [statusPath, { job_id: 'aaaaaaaaaaaa', state: 'running', pid: 999 }], // spoofed workspace PID must be ignored
  ]);
  const tracker = makeTracker(t, {
    startTimeImpl: () => ticksForMs(rootCreated),
    statuses,
    killImpl: async () => ({ ok: true }),
  });
  tracker.registerJob({ jobId: 'aaaaaaaaaaaa', sessionId: 'chat-a', command: 'npm run dev', pid: 100 });
  tracker.registerJob({ jobId: 'eeeeeeeeeeee', sessionId: 'chat-a', command: 'bogus', pid: process.pid });
  tracker.registerJob({ jobId: 'ffffffffffff', sessionId: 'chat-a', command: 'bogus-sys', pid: 4 });
  tracker.pollNow();

  let netstatText = '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       300\r\n';
  let processRows = [
    { pid: 100, ppid: 50, createdMs: rootCreated },
    { pid: 200, ppid: 100, createdMs: rootCreated + 10 },
    { pid: 300, ppid: 200, createdMs: rootCreated + 20 },
    { pid: 999, ppid: 1, createdMs: rootCreated - 5000 },
    { pid: process.pid, ppid: 1, createdMs: rootCreated },
    { pid: 4, ppid: 0, createdMs: rootCreated },
  ];
  let osCalls = 0;
  const check = createOwnedServerChecker({
    getTracker: () => tracker,
    platform: 'win32',
    execFileImpl: (_cmd, _args, _opts, cb) => { osCalls += 1; cb(null, netstatText); },
    listProcessRowsImpl: async () => { osCalls += 1; return { ok: true, rows: processRows }; },
  });

  // Laziness: public host and chat with no running jobs make zero OS calls.
  assert.equal(await check('chat-a', verdictFor('https://example.com/')), false);
  assert.equal(await check('chat-b', verdictFor('http://localhost:5173/')), false);
  assert.equal(osCalls, 0, 'no OS probes on public host or chat without running jobs');

  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), true);
  assert.equal(await check('chat-a', verdictFor('http://127.0.0.1:5173/')), true);
  assert.equal(await check('chat-a', verdictFor('http://localhost:8123/')), false, 'unrelated port with no listener');

  // Sensitive PIDs (self, system PID 4) and spoofed status.json PID 999 never grant ownership.
  for (const badPid of [999, process.pid, 4]) {
    netstatText = `  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       ${badPid}\r\n`;
    assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false, `pid ${badPid} rejected`);
  }

  // Dual-stack hijack: unrelated PID 999 holds 127.0.0.1:5173 while Jenny's PID 300 holds [::1]:5173.
  netstatText = [
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       999',
    '  TCP    [::1]:5173             [::]:0                 LISTENING       300',
  ].join('\r\n');
  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false);
  assert.equal(await check('chat-a', verdictFor('http://127.0.0.1:5173/')), false);
  assert.equal(await check('chat-a', verdictFor('http://[::1]:5173/')), true);

  // Stale parent link & recycled root PID fail closed.
  netstatText = '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       300\r\n';
  processRows = [
    { pid: 100, ppid: 50, createdMs: rootCreated },
    { pid: 300, ppid: 100, createdMs: rootCreated - 500 },
  ];
  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false, 'stale parent link rejected');
  processRows = [
    { pid: 100, ppid: 50, createdMs: rootCreated + 90_000 },
    { pid: 300, ppid: 100, createdMs: rootCreated + 90_010 },
  ];
  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false, 'recycled root PID rejected');

  // Killing state excludes the job even before exit.
  processRows = [
    { pid: 100, ppid: 50, createdMs: rootCreated },
    { pid: 300, ppid: 100, createdMs: rootCreated + 20 },
  ];
  await tracker.killJob('aaaaaaaaaaaa');
  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false, 'killing job no longer grants ownership');

  // Disposed tracker fails closed even for an already-obtained job handle.
  const tracker2 = makeTracker(t, { startTimeImpl: () => ticksForMs(rootCreated) });
  tracker2.registerJob({ jobId: 'abababababab', sessionId: 'chat-z', command: 'npm run dev', pid: 100 });
  const running = tracker2.getRunningSessionJobs('chat-z');
  tracker2.dispose();
  assert.equal(await running[0].waitForStartTime(), '');
  assert.equal(await running[0].matchesIdentity(), false);
});

test('Linux owned-server check matches /proc socket inodes for job descendants and fails closed on extra unowned listener', async (t) => {
  const tracker = makeTracker(t, { startTimeImpl: () => '424242' });
  tracker.registerJob({ jobId: 'bbbbbbbbbbbb', sessionId: 'chat-a', command: 'python -m http.server 5173', pid: 100 });

  let tcpText = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 77701 1 00000000 100 0 0 10 0',
  ].join('\n');
  const check = createOwnedServerChecker({
    getTracker: () => tracker,
    platform: 'linux',
    listProcessRowsImpl: async () => ({
      ok: true,
      rows: [
        { pid: 100, ppid: 50, createdMs: null },
        { pid: 200, ppid: 100, createdMs: null },
      ],
    }),
    readFileImpl: async (filePath) => {
      if (filePath === '/proc/net/tcp') return tcpText;
      const err = new Error('no tcp6');
      err.code = 'ENOENT';
      throw err;
    },
    readdirImpl: async (dir) => (dir === '/proc/200/fd' ? ['3', '4'] : []),
    readlinkImpl: async (fdPath) => (fdPath === '/proc/200/fd/4' ? 'socket:[77701]' : '/dev/null'),
  });

  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), true);
  tcpText += '\n   1: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 88802 1 00000000 100 0 0 10 0';
  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false);
});

test('macOS owned-server check reads kernel-wide netstat -anv -p tcp and catches root/other-UID split listeners', async (t) => {
  const tracker = makeTracker(t, { startTimeImpl: () => 'Mon Dec 10 10:00:00 2026' });
  tracker.registerJob({ jobId: 'cccccccccccc', sessionId: 'chat-a', command: 'npm run dev', pid: 400 });

  let netstatOut = 'tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN      131072 131072    401      0 0x0000 0x00000000\n';
  const check = createOwnedServerChecker({
    getTracker: () => tracker,
    platform: 'darwin',
    execFileImpl: (_cmd, _args, _opts, cb) => cb(null, netstatOut),
    listProcessRowsImpl: async () => ({
      ok: true,
      rows: [
        { pid: 400, ppid: 10, createdMs: null },
        { pid: 401, ppid: 400, createdMs: null },
      ],
    }),
  });

  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), true);

  // Root/system daemon (PID 0 or root PID 88) on 127.0.0.1:5173 while Jenny owns ::1:5173 -> localhost fails closed!
  netstatOut = [
    'tcp4       0      0  127.0.0.1.5173         *.*                    LISTEN      131072 131072     88      0 0x0000 0x00000000',
    'tcp6       0      0  ::1.5173               *.*                    LISTEN      131072 131072    401      0 0x0000 0x00000000',
  ].join('\n');
  assert.equal(await check('chat-a', verdictFor('http://localhost:5173/')), false);
  assert.equal(await check('chat-a', verdictFor('http://[::1]:5173/')), true);
});

test('evaluateNavigate honors ownedServer only for allowed loopback verdicts', () => {
  assert.deepEqual(
    evaluateNavigate(verdictFor('http://localhost:5173/'), { ownedServer: true }),
    { tier: 'pass', reason: 'owned_server', kind: '', host: '', label: '' },
  );
  assert.equal(evaluateNavigate(verdictFor('https://example.com/'), { ownedServer: true }).tier, 'ask');
  assert.equal(evaluateNavigate(verdictFor(`http://localhost:${OLLAMA}/`), { ownedServer: true }).tier, 'refuse');
});

test('consent gate skips ask for owned server, isolates redirect host families, and fails closed on error or abort', async () => {
  let time = 1000;
  let currentUrl = '';
  let owned = true;
  let throwOnCheck = false;
  const asks = [];
  const consent = createConsentGate({
    urlGuard: guard,
    getCurrentUrl: () => currentUrl,
    isOwnedServer: async () => {
      if (throwOnCheck) throw new Error('probe boom');
      return owned;
    },
    now: () => time,
  });
  const authorize = async (params) => { asks.push(params); return true; };

  const gate = consent.forCall({ authorize, callId: 'c1', toolInput: { action: 'navigate' }, userText: 'check my app' });
  const answer = await gate.beforeNavigate('http://localhost:5173/');
  assert.equal(answer.proceed, true);
  assert.equal(asks.length, 0, 'no approval card for an owned server');
  assert.deepEqual(consent.otherGrantedSites(), [], 'not added to permanent chat grants');

  // localhost verification allows localhost/127.0.0.1/::1 on same port, NEVER 127.0.0.2 or another port/host.
  assert.equal(consent.reviewPageNavigation('http://localhost:5173/login').allow, true);
  assert.equal(consent.reviewPageNavigation('http://127.0.0.1:5173/login').allow, true);
  assert.equal(consent.reviewPageNavigation('http://[::1]:5173/login').allow, true);
  assert.equal(consent.reviewPageNavigation('http://127.0.0.2:5173/login').allow, false, '127.0.0.2 was never verified');
  assert.equal(consent.reviewPageNavigation('http://localhost:8123/').allow, false);
  assert.equal(consent.reviewPageNavigation('https://evil.example/').allow, false);

  // Explicit [::1] verification must NOT allow redirects to 127.0.0.1 or localhost (dual-stack isolation).
  assert.equal((await gate.beforeNavigate('http://[::1]:5173/')).proceed, true);
  assert.equal(consent.reviewPageNavigation('http://[::1]:5173/app').allow, true);
  assert.equal(consent.reviewPageNavigation('http://127.0.0.1:5173/app').allow, false);
  assert.equal(consent.reviewPageNavigation('http://localhost:5173/app').allow, false);

  // Explicit 127.0.0.1 verification must NOT allow redirects to [::1] or localhost.
  assert.equal((await gate.beforeNavigate('http://127.0.0.1:5173/')).proceed, true);
  assert.equal(consent.reviewPageNavigation('http://127.0.0.1:5173/app').allow, true);
  assert.equal(consent.reviewPageNavigation('http://[::1]:5173/app').allow, false);
  assert.equal(consent.reviewPageNavigation('http://localhost:5173/app').allow, false);

  // After the short redirect window expires and the server stops, navigating back asks.
  time += 15_000;
  owned = false;
  currentUrl = 'https://other.example/';
  assert.equal((await gate.beforeNavigate('http://localhost:5173/')).proceed, true);
  assert.equal(asks.length, 1);

  // Checker error fails closed to asking.
  throwOnCheck = true;
  assert.equal((await gate.beforeNavigate('http://localhost:5174/')).proceed, true);
  assert.equal(asks.length, 2);

  // Aborted while checking returns cancelled without asking.
  throwOnCheck = false;
  const ac = new AbortController();
  const slowConsent = createConsentGate({
    urlGuard: guard,
    getCurrentUrl: () => '',
    isOwnedServer: async () => { ac.abort(); return true; },
  });
  const slowGate = slowConsent.forCall({ authorize, callId: 'c2', toolInput: { action: 'navigate' }, signal: ac.signal });
  assert.deepEqual(
    await slowGate.beforeNavigate('http://localhost:5175/'),
    { proceed: false, status: 'cancelled', message: 'The user stopped this.' },
  );
  assert.equal(asks.length, 2);
});

test('browser-use service opens a chat-owned server without approval and still asks for another port/chat or refuses reserved ports', async (t) => {
  const rootCreated = 1_700_000_000_000;
  const tracker = makeTracker(t, { startTimeImpl: () => ticksForMs(rootCreated) });
  tracker.registerJob({ jobId: 'dddddddddddd', sessionId: 'chat-a', command: 'npm run dev', pid: 700 });

  let probeCalls = 0;
  const isOwnedServer = createOwnedServerChecker({
    getTracker: () => tracker,
    platform: 'win32',
    execFileImpl: (_cmd, _args, _opts, cb) => {
      probeCalls += 1;
      cb(null, '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       701\r\n');
    },
    listProcessRowsImpl: async () => ({
      ok: true,
      rows: [
        { pid: 700, ppid: 1, createdMs: rootCreated },
        { pid: 701, ppid: 700, createdMs: rootCreated + 5 },
      ],
    }),
  });
  const harness = createBrowserUseHarness({ isOwnedServer });
  t.after(() => harness.service.dispose());

  const asks = [];
  const authorize = async (params) => { asks.push(params); return false; };

  // User-named URL never triggers an OS probe.
  const named = await harness.service.execute(
    { action: 'navigate', url: 'https://example.com/' },
    { sessionId: 'chat-a', turnId: 't0', callId: 'c0', userText: 'open example.com', authorize },
  );
  assert.equal(named.ok, true);
  assert.equal(probeCalls, 0);

  // Reserved port is still refused without asking or probing.
  const reserved = await harness.service.execute(
    { action: 'navigate', url: `http://localhost:${OLLAMA}/` },
    { sessionId: 'chat-a', turnId: 't0', callId: 'c0b', userText: 'check server', authorize },
  );
  assert.equal(reserved.ok, false);
  assert.equal(reserved.status, 'refused');
  assert.equal(asks.length, 0);
  assert.equal(probeCalls, 0);

  // Chat-a opens its own server on 5173 with zero approval cards.
  const ok = await harness.service.execute(
    { action: 'navigate', url: 'http://localhost:5173/' },
    { sessionId: 'chat-a', turnId: 't1', callId: 'c1', userText: 'start the app and look at it', authorize },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(asks.length, 0);

  // Another port on the same chat still asks.
  const otherPort = await harness.service.execute(
    { action: 'navigate', url: 'http://localhost:8123/' },
    { sessionId: 'chat-a', turnId: 't1', callId: 'c1b', userText: 'check the app', authorize },
  );
  assert.equal(otherPort.ok, false);
  assert.equal(otherPort.status, 'declined');
  assert.equal(asks.length, 1);

  // Another chat still asks for chat-a's port.
  const otherChat = await harness.service.execute(
    { action: 'navigate', url: 'http://localhost:5173/' },
    { sessionId: 'chat-b', turnId: 't2', callId: 'c2', userText: 'check the app', authorize },
  );
  assert.equal(otherChat.ok, false);
  assert.equal(otherChat.status, 'declined');
  assert.equal(asks.length, 2);
});
