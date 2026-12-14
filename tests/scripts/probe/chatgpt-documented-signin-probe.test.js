// new-test-file: row 213 P0 probe for OpenAI's documented ChatGPT sign-in, a new owner-run script surface
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const probe = require('../../../scripts/probe/chatgpt-documented-signin-probe');
const {
  BASE_SCOPES,
  CHILD_PRELUDE,
  PLAN_SCOPE,
  RESOURCE,
  mainTurn,
  overrides,
  runChild,
  runWithFake,
  simulateBrowser,
  startFake,
  step,
} = require('./chatgpt-documented-signin-probe-fixture');

test('the command line exposes no endpoint override, echoes no stray argument and documents the recipe', () => {
  assert.throws(() => probe.parseArgs(['--auth-base', 'http://127.0.0.1:1']), /Unknown option: --auth-base/);
  assert.throws(() => probe.parseArgs(['--out']), /needs a value/);
  const pasted = 'http://127.0.0.1:1455/auth/callback?code=private-code-value&state=s';
  assert.throws(() => probe.parseArgs([pasted]), (error) => /unexpected argument/i.test(error.message)
    && !error.message.includes('private-code-value'));
  const parsed = probe.parseArgs(['--out', 'report.txt', '--open', '--model=gpt-x', '--timeout', '90']);
  assert.equal(parsed.outPath, path.resolve('report.txt'));
  assert.deepEqual([parsed.open, parsed.model, parsed.signInTimeoutMs], [true, 'gpt-x', 90_000]);
  assert.equal(probe.parseArgs([]).open, false, 'no browser is opened unless --open is passed');
  assert.match(probe.HELP_TEXT, /node scripts\/probe\/chatgpt-documented-signin-probe\.js/);
  assert.match(probe.HELP_TEXT, /stores nothing/i);
  assert.match(probe.HELP_TEXT, /interactive terminal/i);
  assert.match(probe.HELP_TEXT, /SIGTERM|closing the terminal|any stop signal/i);
});

test('happy path: registers, checks scopes and nonce, lists models, runs the turn, refreshes, revokes and verifies', async () => {
  const { result, fake, stderr } = await runWithFake();
  const failing = result.steps.filter((entry) => entry.result !== 'PASS');
  assert.deepEqual(failing.map((entry) => `${entry.name}: ${entry.summary}`), []);
  assert.equal(result.stopRule, 'all_passed');
  assert.equal(result.exitCode, 0);
  assert.match(result.report, /Stop rule: all steps passed/);

  const params = fake.state.authorizeParams;
  assert.equal(params.client_id, 'dynamic_agent_client');
  assert.equal(params.agent_name_hint, 'Jenny');
  assert.match(params.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(params.scope, `${BASE_SCOPES} ${PLAN_SCOPE}`);
  assert.equal(params.resource, RESOURCE);
  assert.equal(params.code_challenge_method, 'S256');
  assert.ok(params.nonce && params.state && params.code_challenge);
  assert.match(params.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.match(stderr, /api\/accounts\/authorize\?/, 'the sign-in link is printed for the owner');

  const grants = fake.state.tokenForms.map((entry) => entry.fields.grant_type);
  assert.deepEqual(grants, ['authorization_code', 'refresh_token', 'refresh_token'], 'exchange, refresh, post-revoke check');
  const refresh = fake.state.tokenForms[1];
  assert.equal(refresh.contentType, 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.keys(refresh.fields).sort(), ['client_id', 'grant_type', 'refresh_token', 'resource']);
  assert.equal(fake.state.revocations.length, 1);
  const revoked = fake.state.revocations[0];
  assert.deepEqual([revoked.token_type_hint, revoked.client_id], ['refresh_token', fake.state.issuedClientId]);
  assert.equal(fake.state.tokenForms[2].fields.refresh_token, revoked.token, 'the revoked token is tried once more');
  assert.match(step(result, 'revocation').summary, /refresh with the revoked token: refused/);
  assert.match(step(result, 'revocation').summary, /old access token: still accepted/);

  assert.equal(fake.state.modelsCalls.length, 3, 'list, after refresh, after revocation');
  assert.equal(fake.state.modelsCalls[0].headers['chatgpt-account-id'], undefined, 'Authorization only');
  assert.equal(fake.state.modelsCalls[0].headers.originator, undefined);
  assert.match(step(result, 'refresh').summary, /new access token accepted by \/v1\/models/);

  const turn = mainTurn(fake);
  assert.deepEqual([turn.body.store, turn.body.stream, turn.body.tools[0].type, turn.body.reasoning.summary],
    [false, true, 'function', 'auto']);
  assert.ok(fake.state.responses.some((entry) => entry.body.input.some((i) => i.type === 'function_call_output')));
  for (const field of ['tool_choice', 'parallel_tool_calls']) {
    const sent = fake.state.responses.filter((entry) => field in entry.body);
    assert.ok(sent.length && sent.every((entry) => Array.isArray(entry.body.tools)), `${field} always rides with tools`);
  }
  const history = fake.state.responses.find((entry) => entry.body.input.some((i) => i.role === 'assistant'));
  assert.equal(history.body.input.find((i) => i.role === 'assistant').content[0].type, 'output_text');
  assert.equal(step(result, 'history_input').result, 'PASS');
  for (const name of ['engine_body', 'header:originator', 'header:user-agent', 'header:chatgpt-account-id']) {
    assert.equal(result.steps.some((entry) => entry.name === name), false, `${name} was removed`);
  }

  assert.match(result.report, /gpt-probe-1/);
  assert.doesNotMatch(result.report, /gpt-hidden-9/);
  assert.match(result.report, /function call returned: yes/i);
  assert.match(result.report, /x-codex-primary-used-percent: integer/);
  assert.doesNotMatch(result.report, /req_fake_identifier_value/, 'header values are not printed');
  assert.match(result.report, /email: present; account id: present/);
  assert.match(step(result, 'id_token').summary, /nonce matches/);
  assert.doesNotMatch(step(result, 'id_token').summary, /signature/);
});

test('an explicit refusal of registration fires the stop rule; nothing is revoked without a token', async () => {
  const { result, fake } = await runWithFake({ callbackError: 'unauthorized_client' });
  assert.equal(step(result, 'registration').result, 'FAIL');
  assert.match(step(result, 'registration').summary, /unauthorized_client/);
  assert.equal(result.stopRule, 'registration_refused');
  assert.match(result.report, /Stop rule: registration refused/);
  assert.match(step(result, 'revocation').summary, /nothing to revoke/);
  assert.equal(step(result, 'revocation').result, 'SKIPPED');
  assert.deepEqual([fake.state.tokenForms.length, fake.state.revocations.length, fake.state.responses.length], [0, 0, 0]);
  assert.equal(result.exitCode, 1);
});

test('access_denied reads as the owner cancelling, not as a hold', async () => {
  const { result } = await runWithFake({ callbackError: 'access_denied' });
  assert.equal(result.stopRule, 'not_evaluated');
  assert.match(step(result, 'registration').summary, /cancelled in the browser/);
  assert.doesNotMatch(result.report, /held with this report/);
});

test('a code without client_id falls back to the token claims and lists the callback parameter names', async () => {
  const { result, fake } = await runWithFake({ noClientId: true });
  assert.equal(fake.state.tokenForms[0].fields.client_id, 'dynamic_agent_client');
  const registration = step(result, 'registration');
  assert.equal(registration.result, 'PASS');
  assert.match(registration.summary, /no client_id parameter/);
  assert.match(registration.details.join('\n'), /callback parameters: code, scope, state/);
  assert.equal(fake.state.revocations[0].client_id, fake.state.issuedClientId);
  const refused = await runWithFake({ noClientId: true, rejectFallback: true });
  assert.equal(refused.result.stopRule, 'not_evaluated');
  assert.equal(step(refused.result, 'registration').result, 'FAIL');
});

test('a refused code exchange has its own outcome', async () => {
  const { result } = await runWithFake({ rejectExchange: true });
  assert.equal(result.stopRule, 'exchange_refused');
  assert.match(result.report, /code exchange refused, registration accepted/);
});

test('plan scope: an explicit list without it fires the stop rule; any source with it passes; none listed is unknown', async () => {
  const missing = await runWithFake({ omitPlanScope: true });
  assert.match(step(missing.result, 'scopes').summary, /chatgpt\.tokens\.use\.direct: not granted/);
  assert.equal(missing.result.stopRule, 'plan_permission_not_granted');
  assert.equal(step(missing.result, 'models').result, 'SKIPPED');
  assert.equal(missing.fake.state.responses.length, 0);
  assert.equal(step(missing.result, 'revocation').result, 'PASS');

  const inClaim = await runWithFake({ planOnlyInClaim: true });
  assert.equal(step(inClaim.result, 'scopes').result, 'PASS');
  assert.match(step(inClaim.result, 'scopes').details.join('\n'), /access token claim/);

  const unknown = await runWithFake({ noScopes: true });
  assert.match(step(unknown.result, 'scopes').summary, /unknown/);
  assert.equal(step(unknown.result, 'models').result, 'PASS', 'the API steps decide');
  assert.notEqual(unknown.result.stopRule, 'plan_permission_not_granted');
});

test('a nonce mismatch is a FAIL', async () => {
  const { result } = await runWithFake({ wrongNonce: true });
  assert.equal(step(result, 'id_token').result, 'FAIL');
  assert.match(step(result, 'id_token').summary, /nonce MISMATCH/);
});

test('a refused field is reported by code only and left out of the main turn; tool fields ride with tools', async () => {
  const { result, fake } = await runWithFake({ refuseField: 'prompt_cache_key' });
  const refused = step(result, 'field:prompt_cache_key');
  assert.deepEqual([refused.result, refused.status], ['FAIL', 400]);
  assert.match(refused.summary, /^refused: subscription_sharing_unsupported_capability \(param prompt_cache_key\); message 22 chars$/);
  assert.equal(step(result, 'turn').result, 'PASS');
  assert.equal('prompt_cache_key' in mainTurn(fake).body, false);
  assert.equal(result.stopRule, 'steps_failed');
});

test('a refused baseline skips inference once and still refreshes: one row per step', async () => {
  const { result } = await runWithFake({ refuseBaseline: true });
  assert.equal(step(result, 'baseline').result, 'FAIL');
  assert.equal(step(result, 'turn').result, 'SKIPPED');
  assert.equal(step(result, 'refresh').result, 'PASS');
});

test('secrets echoed in server errors never reach the report, whatever their length or case', async () => {
  const long = await runWithFake({ longRefresh: true, echoRefreshInError: true });
  const tokenValue = [...long.fake.state.secrets].find((value) => /^rt[0-9a-f]{198}$/.test(value));
  assert.ok(tokenValue, 'the fake issued a 200-character refresh token');
  assert.equal(step(long.result, 'refresh').result, 'FAIL');
  assert.equal(long.result.report.includes(tokenValue.slice(0, 24)), false);
  const email = await runWithFake({ echoEmailInError: true });
  assert.equal(email.result.report.toLowerCase().includes(email.fake.state.email.toLowerCase()), false);
  assert.equal(email.stderr.toLowerCase().includes(email.fake.state.email.toLowerCase()), false);
});

test('any redirect is refused and never followed', async () => {
  const { result, fetched } = await runWithFake({ modelsRedirect: 'https://evil.example/v1/models' },
    { options: { model: 'gpt-probe-1' } });
  assert.equal(step(result, 'models').result, 'FAIL');
  assert.match(step(result, 'models').summary, /redirect refused/);
  assert.ok(fetched.every((url) => !url.includes('evil.example')));
});

test('discovery failure names the status and the path, and the revocation endpoint must be on the auth host', async () => {
  const missing = await runWithFake({ discovery404: true });
  const discovery = step(missing.result, 'discovery');
  assert.deepEqual([discovery.result, discovery.status], ['FAIL', 404]);
  assert.match(discovery.details.join('\n'), /path tried: \/\.well-known\/openid-configuration/);
  assert.match(discovery.details.join('\n'), /the plan does not fix this path/);
  const onApi = await runWithFake({ revokeOnApi: true });
  assert.equal(step(onApi.result, 'discovery').result, 'FAIL');
  assert.equal(onApi.fake.state.authorizeParams, null, 'no sign-in starts without a usable revocation endpoint');
});

test('timeouts are recorded as FAIL steps and revocation still runs', async () => {
  const exchange = await runWithFake({ hangToken: 'authorization_code' }, { testOverrides: overrides({ requestDeadlineMs: 300 }) });
  assert.equal(step(exchange.result, 'token_exchange').result, 'FAIL');
  assert.match(step(exchange.result, 'token_exchange').summary, /no answer within/);
  assert.equal(exchange.result.steps.some((entry) => entry.name === 'interrupted'), false);
  assert.match(step(exchange.result, 'revocation').summary, /nothing to revoke/);
  const refresh = await runWithFake({ hangToken: 'refresh_token' }, { testOverrides: overrides({ requestDeadlineMs: 300 }) });
  assert.match(step(refresh.result, 'refresh').summary, /no answer within/);
  assert.equal(step(refresh.result, 'revocation').result, 'PASS');
});

test('revocation runs after a mid-run crash, and revokes the access token when no refresh token is held', async () => {
  const crash = await runWithFake({}, { testOverrides: overrides({ afterStep: (name) => {
    if (name === 'models') throw new Error('simulated crash carrying no secret');
  } }) });
  assert.equal(step(crash.result, 'interrupted').result, 'FAIL');
  assert.equal(crash.fake.state.responses.length, 0);
  assert.equal(step(crash.result, 'revocation').result, 'PASS');
  const accessOnly = await runWithFake({ omitRefresh: true });
  assert.equal(accessOnly.fake.state.revocations[0].token_type_hint, 'access_token');
  assert.equal(step(accessOnly.result, 'revocation').result, 'PASS');
});

test('a revocation that leaves the refresh token working is a FAIL and the new session is revoked too', async () => {
  const { result, fake } = await runWithFake({ revokeIgnored: true });
  assert.equal(step(result, 'revocation').result, 'FAIL');
  assert.match(step(result, 'revocation').summary, /still worked after revocation/);
  assert.equal(fake.state.revocations.length, 2);
});

test('a cancel during the listener start still closes the listener', async () => {
  const { result } = await runWithFake({}, { testOverrides: (cancel) => ({ afterStep: (name) => {
    if (name === 'listener') cancel.abort();
  } }) });
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(step(result, 'listener').summary)[1]);
  const reached = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/auth/callback' }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
  });
  assert.equal(reached, false, 'the listener port is closed');
});

test('a cancel during the refresh wait sends no refresh', async () => {
  const { result, fake } = await runWithFake({ earliest: 60 }, { testOverrides: (cancel) => ({ afterStep: (name) => {
    if (name === 'plan_headers') setTimeout(() => cancel.abort(), 100);
  } }) });
  assert.equal(fake.state.tokenForms.filter((entry) => entry.fields.grant_type === 'refresh_token').length, 0);
  assert.equal(step(result, 'revocation').result, 'PASS');
});

test('the refresh waits for earliest_refresh_at plus a margin, skips past the cap, and needs rotation', async () => {
  const capped = await runWithFake({ earliest: 3600 });
  assert.equal(step(capped.result, 'refresh').result, 'SKIPPED');
  const noRotate = await runWithFake({ noRotate: true });
  assert.match(step(noRotate.result, 'refresh').summary, /refresh token rotated: no/);
  assert.equal(step(noRotate.result, 'refresh').result, 'FAIL');
  const issuedAt = Date.now();
  const waited = await runWithFake({ earliest: 1 });
  const refreshAt = waited.fake.state.tokenForms.find((entry) => entry.fields.grant_type === 'refresh_token');
  assert.ok(refreshAt, 'the refresh was sent');
  assert.equal(step(waited.result, 'refresh').result, 'PASS');
  assert.ok(Date.now() - issuedAt >= 6000, 'one second plus the five second margin');
});

test('a foreign state is ignored and a pasted localhost address is rejected', async () => {
  const foreign = await runWithFake({}, { browser: { before: async (location) => {
    const wrong = new URL(location);
    wrong.searchParams.set('state', 'not-this-state');
    const res = await fetch(wrong);
    await res.text();
    if (res.status !== 400) throw new Error(`a foreign state was answered ${res.status}`);
  } } });
  assert.equal(step(foreign.result, 'registration').result, 'PASS');
  const stdin = new PassThrough();
  const pasted = await runWithFake({}, { stdin, browser: { before: async (location) => {
    stdin.write(`${location.replace('127.0.0.1', 'localhost')}\n`);
  } } });
  assert.match(pasted.stderr, /That was not this sign-in's address/);
  assert.match(step(pasted.result, 'registration').summary, /pasted/);
});

test('revocation stops waiting after its 5 second deadline and says it was not confirmed', async () => {
  const started = Date.now();
  const { result, fake } = await runWithFake({ hangRevoke: true });
  const waited = Date.now() - fake.state.revocations[0].at;
  assert.ok(waited >= 4500 && waited < 7000, `the revocation wait was ${waited} ms`);
  assert.ok(Date.now() - started < 20_000);
  assert.equal(step(result, 'revocation').result, 'FAIL');
  assert.match(step(result, 'revocation').summary, /not confirmed/);
  assert.match(result.report, /connected apps/i);
});

test('--out never overwrites an existing file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-p0-out-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const existing = path.join(dir, 'exists.txt');
  fs.writeFileSync(existing, 'keep me');
  const err = [];
  const io = { stdout: () => {}, stderr: (text) => err.push(text), stdin: null };
  const fake = await startFake();
  t.after(() => fake.close());
  const early = await probe.main(['--out', existing], { io, _test: { authBase: fake.authBase, apiBase: fake.apiBase } });
  assert.equal(early, 2);
  assert.match(err.join(''), /already exists/);
  assert.equal(fake.state.authorizeParams, null, 'nothing starts when the report file exists');
  const late = path.join(dir, 'late.txt');
  const code = await probe.main(['--out', late], { io, _test: { authBase: fake.authBase, apiBase: fake.apiBase,
    listenPorts: [0], onAuthorizeUrl: (url) => simulateBrowser(url).catch(() => {}),
    afterStep: (name) => name === 'models' && fs.writeFileSync(late, 'made meanwhile') } });
  assert.equal(code, 1);
  assert.equal(fs.readFileSync(late, 'utf8'), 'made meanwhile');
});

test('a stop signal cancels once, later signals are ignored, and the sign-in is still revoked', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const child = runChild(`${CHILD_PRELUDE}
    let sent = false;
    probe.main([], { _test: { ...base, afterStep: (name) => {
      if (name === 'models' && !sent) { sent = true; process.emit('SIGTERM'); process.emit('SIGINT'); process.emit('SIGHUP'); }
    } } }).then((code) => { process.exitCode = code; });
  `, [JSON.stringify({ authBase: fake.authBase, apiBase: fake.apiBase })]);
  try {
    const { code, stdout, stderr } = await child.done;
    assert.equal(code, 1, stderr);
    assert.match(stdout, /PASS\s+revocation/);
    assert.match(stdout, /run interrupted\s+-\s+stopped/);
    assert.equal((stderr.match(/Stopping:/g) || []).length, 1);
    assert.match(stderr, /already stopping/i);
    assert.equal(fake.state.revocations.length, 1);
  } finally {
    if (child.proc.exitCode === null) child.proc.kill();
  }
});

test('no secret reaches stdout, stderr, the report or the --out file', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-p0-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outPath = path.join(dir, 'report.txt');
  const child = runChild(`${CHILD_PRELUDE}
    probe.main(['--out', cfg.outPath], { _test: base }).then((code) => { process.exitCode = code; });
  `, [JSON.stringify({ outPath, authBase: fake.authBase, apiBase: fake.apiBase })]);
  try {
    const { code, stdout, stderr } = await child.done;
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Stop rule: all steps passed/);
    const file = fs.readFileSync(outPath, 'utf8');
    assert.equal(file.trim(), stdout.trim());
    assert.ok(fake.state.secrets.size >= 10, 'the fake issued the secrets the check looks for');
    for (const secret of fake.state.secrets) {
      for (const output of [stdout, stderr, file]) {
        assert.equal(output.toLowerCase().includes(secret.toLowerCase()), false, `a secret (${secret.length} chars) leaked`);
      }
    }
    assert.match(stdout, /access token: \d+ chars, sha256 [0-9a-f]{8}/);
  } finally {
    if (child.proc.exitCode === null) child.proc.kill();
  }
});
