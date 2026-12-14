'use strict';
// Shared fake for the row 213 P0 probe tests: a stand-in for auth.openai.com and api.openai.com on 127.0.0.1,
// a simulated browser, and runners for the probe in process and in a child process. Not a test file itself.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MODULE_PATH = path.resolve(__dirname, '../../../scripts/probe/chatgpt-documented-signin-probe.js');
const probe = require(MODULE_PATH);

const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const BASE_SCOPES = 'openid profile email offline_access resource.invoke';

const rand = (bytes = 12) => crypto.randomBytes(bytes).toString('hex');
const b64url = (value) => Buffer.from(value).toString('base64url');
// The probe never checks signatures (the plan asks for the nonce only), so the fake's JWTs are unsigned.
const jwt = (payload) => `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}.${b64url(rand(16))}`;

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

// A stand-in for auth.openai.com and api.openai.com as section 3 of the plan documents them.
async function startFake(scenario = {}) {
  const state = { authorizeParams: null, tokenForms: [], revocations: [], modelsCalls: [], responses: [],
    secrets: new Set(), issuedClientId: `client_${rand()}`, email: `Owner.${rand(4)}@example.com`,
    accountId: `acct-${rand()}`, codes: new Map(), liveRefresh: new Set(), liveAccess: new Set() };
  [state.issuedClientId, state.email, state.accountId].forEach((value) => state.secrets.add(value));
  const authServer = http.createServer();
  const apiServer = http.createServer();
  const authBase = `http://127.0.0.1:${await listen(authServer)}`;
  const apiBase = `http://127.0.0.1:${await listen(apiServer)}`;
  const now = () => Math.floor(Date.now() / 1000);
  const listed = scenario.noScopes ? '' : scenario.omitPlanScope || scenario.planOnlyInClaim ? BASE_SCOPES
    : `${BASE_SCOPES} ${PLAN_SCOPE}`;
  const claimScope = scenario.noScopes ? undefined : scenario.planOnlyInClaim ? `${BASE_SCOPES} ${PLAN_SCOPE}` : listed;

  function issueTokens(nonce, previousRefresh) {
    const accessToken = jwt({ iss: authBase, aud: RESOURCE, client_id: state.issuedClientId, scp: claimScope,
      exp: now() + 3600, sub: `user-${rand()}` });
    const refreshToken = scenario.noRotate && previousRefresh ? previousRefresh
      : scenario.longRefresh ? `rt${rand(99)}` : `rt.${rand(24)}`;
    const idToken = jwt({ iss: authBase, aud: state.issuedClientId, sub: `user-${rand()}`,
      nonce: scenario.wrongNonce ? 'not-the-nonce' : nonce, exp: now() + 3600, email: state.email,
      'https://api.openai.com/auth': { chatgpt_account_id: state.accountId, chatgpt_plan_type: 'plus' } });
    [accessToken, refreshToken, idToken].forEach((value) => state.secrets.add(value));
    state.liveAccess.add(accessToken);
    state.liveRefresh.add(refreshToken);
    const body = { access_token: accessToken, id_token: idToken, token_type: 'Bearer', expires_in: 3600,
      earliest_refresh_at: scenario.earliest !== undefined ? scenario.earliest : now() - 10 };
    if (listed) body.scope = listed;
    if (!scenario.omitRefresh) body.refresh_token = refreshToken;
    return body;
  }

  authServer.on('request', async (request, response) => {
    const url = new URL(request.url, authBase);
    if (url.pathname === '/.well-known/openid-configuration') {
      if (scenario.discovery404) return sendJson(response, 404, { detail: 'Not Found' });
      return sendJson(response, 200, { issuer: authBase, revocation_endpoint:
        `${scenario.revokeOnApi ? apiBase : authBase}/api/accounts/oauth/revoke` });
    }
    if (url.pathname === '/api/accounts/authorize') {
      const params = Object.fromEntries(url.searchParams);
      state.authorizeParams = params;
      const callback = new URL(params.redirect_uri);
      callback.searchParams.set('state', params.state);
      if (scenario.callbackError) {
        callback.searchParams.set('error', scenario.callbackError);
      } else {
        const code = `code-${rand(16)}`;
        state.secrets.add(code);
        state.codes.set(code, { challenge: params.code_challenge, nonce: params.nonce, redirect: params.redirect_uri });
        callback.searchParams.set('code', code);
        if (listed) callback.searchParams.set('scope', listed);
        if (!scenario.noClientId) callback.searchParams.set('client_id', state.issuedClientId);
      }
      response.writeHead(302, { location: callback.href });
      return response.end();
    }
    const form = Object.fromEntries(new URLSearchParams(await readBody(request)));
    if (url.pathname === '/api/accounts/oauth/token') {
      state.tokenForms.push({ contentType: request.headers['content-type'], fields: form });
      if (form.code_verifier) state.secrets.add(form.code_verifier);
      if (scenario.hangToken === form.grant_type) return undefined; // never answers
      const fallbackClient = scenario.noClientId && !scenario.rejectFallback && form.client_id === 'dynamic_agent_client';
      if ((form.client_id !== state.issuedClientId && !fallbackClient) || form.resource !== RESOURCE) {
        return sendJson(response, 400, { error: 'invalid_client' });
      }
      if (form.grant_type === 'authorization_code') {
        const issued = state.codes.get(form.code);
        const challenge = crypto.createHash('sha256').update(form.code_verifier || '').digest('base64url');
        if (scenario.rejectExchange || !issued || issued.challenge !== challenge || issued.redirect !== form.redirect_uri) {
          return sendJson(response, 400, { error: 'invalid_grant' });
        }
        state.codes.delete(form.code);
        return sendJson(response, 200, issueTokens(issued.nonce));
      }
      if (form.grant_type === 'refresh_token') {
        if (scenario.echoRefreshInError) {
          return sendJson(response, 400, { error: 'invalid_grant',
            error_description: `${'x'.repeat(100)} token ${form.refresh_token} was not accepted` });
        }
        if (state.liveRefresh.has(form.refresh_token)) {
          if (!scenario.noRotate) state.liveRefresh.delete(form.refresh_token);
          return sendJson(response, 200, issueTokens(undefined, form.refresh_token));
        }
      }
      return sendJson(response, 400, { error: 'invalid_grant' });
    }
    if (url.pathname === '/api/accounts/oauth/revoke') {
      state.revocations.push({ at: Date.now(), ...form });
      if (scenario.hangRevoke) return undefined; // never answers; the probe's own 5 s deadline ends the wait
      if (!scenario.revokeIgnored) {
        (form.token_type_hint === 'access_token' ? state.liveAccess : state.liveRefresh).delete(form.token);
      }
      response.writeHead(200);
      return response.end();
    }
    return sendJson(response, 404, { error: 'not_found' });
  });

  apiServer.on('request', async (request, response) => {
    const url = new URL(request.url, apiBase);
    const bearer = String(request.headers.authorization || '').replace(/^Bearer /, '');
    if (url.pathname === '/v1/models') {
      state.modelsCalls.push({ headers: { ...request.headers }, live: state.liveAccess.has(bearer) });
      if (scenario.modelsRedirect) {
        response.writeHead(302, { location: scenario.modelsRedirect });
        return response.end();
      }
      return sendJson(response, state.liveAccess.has(bearer) ? 200 : 401, { models: [
        { slug: 'gpt-probe-1', display_name: 'Probe One', visibility: 'list' },
        { slug: 'gpt-hidden-9', display_name: 'Hidden', visibility: 'hide' },
      ] });
    }
    const body = JSON.parse(await readBody(request) || '{}');
    state.responses.push({ headers: { ...request.headers }, body });
    if (!state.liveAccess.has(bearer)) return sendJson(response, 401, { error: { code: 'subscription_sharing_invalid_user' } });
    if (scenario.echoEmailInError) {
      return sendJson(response, 403, { error: { code: 'subscription_sharing_user_not_eligible',
        message: `The account ${state.email.toUpperCase()} cannot use this route.` } });
    }
    if (scenario.refuseBaseline) return sendJson(response, 403, { error: { code: 'subscription_sharing_user_not_eligible' } });
    if (scenario.refuseField && Object.prototype.hasOwnProperty.call(body, scenario.refuseField)) {
      return sendJson(response, 400, { error: { code: 'subscription_sharing_unsupported_capability',
        param: scenario.refuseField, message: 'Unsupported parameter.' } });
    }
    if (body.store !== false || body.stream !== true) return sendJson(response, 400, { error: { code: 'invalid_request' } });
    if (scenario.notStream) return sendJson(response, 200, { output: [] });
    const input = Array.isArray(body.input) ? body.input : [];
    const events = [{ type: 'response.created', response: { id: 'resp_1' } }];
    const callIndex = input.findIndex((item) => item.type === 'function_call');
    if (input.some((item) => item.type === 'function_call_output')) {
      if (callIndex < 1 || input[callIndex - 1].type !== 'reasoning' || !input[callIndex - 1].encrypted_content) {
        return sendJson(response, 400, { error: { code: 'missing_reasoning' } });
      }
      events.push({ type: 'response.output_text.delta', delta: 'pong received' });
    } else if (Array.isArray(body.tools) && body.tools.length) {
      events.push({ type: 'response.reasoning_summary_text.delta', delta: 'deciding' });
      events.push({ type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'deciding' }], encrypted_content: `enc-${rand(8)}` } });
      events.push({ type: 'response.output_item.done', item: { type: 'function_call', name: 'probe_echo',
        call_id: 'call_1', arguments: '{"value":"ping"}' } });
    } else {
      events.push({ type: 'response.output_text.delta', delta: 'ok' });
    }
    events.push({ type: 'response.completed', response: { id: 'resp_1', status: 'completed' } });
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-codex-primary-used-percent': '7',
      'x-codex-primary-reset-at': '1765000000', 'x-request-id': 'req_fake_identifier_value' });
    for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    return response.end();
  });

  return { authBase, apiBase, state, close: () => Promise.all([closeServer(authServer), closeServer(apiServer)]) };
}

// Plays the owner's browser. It throws on anything unexpected so a broken fake fails the test at once.
async function simulateBrowser(authorizeUrl, { paste = null, before = null } = {}) {
  const first = await fetch(authorizeUrl, { redirect: 'manual' });
  const location = first.headers.get('location');
  if (first.status !== 302 || !location) throw new Error(`authorize answered ${first.status} without a redirect`);
  if (before) await before(location);
  if (paste) return paste.write(`${location}\n`);
  const callback = await fetch(location);
  await callback.text();
  if (callback.status !== 200) throw new Error(`the probe's callback answered ${callback.status}`);
  return undefined;
}

async function runWithFake(scenario = {}, { options = {}, testOverrides = () => ({}), stdin = null, browser = {} } = {}) {
  const fake = await startFake(scenario);
  const fetched = [];
  const stderr = [];
  const browserErrors = [];
  const cancel = new AbortController();
  try {
    const result = await probe.runProbe({
      options: { signInTimeoutMs: 10_000, ...options },
      io: { stdout: () => {}, stderr: (text) => stderr.push(String(text)), stdin },
      cancelSignal: cancel.signal,
      _test: {
        authBase: fake.authBase,
        apiBase: fake.apiBase,
        listenPorts: [0],
        fetchImpl: (url, init) => {
          fetched.push(String(url));
          return fetch(url, init);
        },
        onAuthorizeUrl: (url) => {
          simulateBrowser(url, { paste: stdin, ...browser }).catch((error) => {
            browserErrors.push(error);
            cancel.abort();
          });
        },
        ...testOverrides(cancel),
      },
    });
    assert.deepEqual(browserErrors.map((error) => error.message), [], 'the simulated browser failed');
    const names = result.steps.map((entry) => entry.name);
    assert.deepEqual(names, [...new Set(names)], 'one row per step, always');
    return { result, fake, fetched, stderr: stderr.join(''), cancel };
  } finally {
    await fake.close();
  }
}

function overrides(value) {
  return () => value;
}

function step(result, name) {
  const found = result.steps.find((entry) => entry.name === name);
  assert.ok(found, `step ${name} missing from ${result.steps.map((entry) => entry.name).join(', ')}`);
  return found;
}

function mainTurn(fake) {
  const found = fake.state.responses.find((entry) => entry.body.input.length === 1
    && JSON.stringify(entry.body.input).includes('probe_echo'));
  assert.ok(found, 'the main turn was sent');
  return found;
}
function runChild(code, args, { timeoutMs = 30_000 } = {}) {
  const proc = spawn(process.execPath, ['-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk; });
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    proc.on('error', reject);
    proc.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ code: exitCode, stdout, stderr });
    });
  });
  return { proc, done };
}

const CHILD_PRELUDE = `
  const probe = require(${JSON.stringify(MODULE_PATH)});
  const cfg = JSON.parse(process.argv[1]);
  const browse = async (url) => {
    const first = await fetch(url, { redirect: 'manual' });
    await (await fetch(first.headers.get('location'))).text();
  };
  const base = { authBase: cfg.authBase, apiBase: cfg.apiBase, listenPorts: [0],
    onAuthorizeUrl: (url) => { browse(url).catch(() => {}); } };
`;

module.exports = {
  BASE_SCOPES,
  CHILD_PRELUDE,
  MODULE_PATH,
  PLAN_SCOPE,
  RESOURCE,
  mainTurn,
  overrides,
  runChild,
  runWithFake,
  simulateBrowser,
  startFake,
  step,
};
