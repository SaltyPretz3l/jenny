'use strict';
// Sign-in half of the row 213 P0 probe's steps (scripts/probe/chatgpt-documented-signin-probe.js is the entry):
// discovery, the loopback listener and paste fallback, registration, the code exchange, scopes, the ID token and
// identity, plus the step plumbing (record, skip, form posts) both step modules share. All network traffic goes
// through the transport module's request().

const crypto = require('node:crypto');
const readline = require('node:readline');
const {
  ProbeError,
  STOPPED,
  attempt,
  base64Url,
  bounded,
  checkAllowedUrl,
  decodeJwtPayload,
  describeRefusal,
  fingerprint,
  parseEarliestRefresh,
  readCallback,
  request,
  scopeList,
  sha256,
  startListener,
  stateMatches,
  token,
} = require('./chatgpt-documented-signin-probe-transport');

const DISCOVERY_PATH = '/.well-known/openid-configuration';
const AUTHORIZE_PATH = '/api/accounts/authorize';
const TOKEN_PATH = '/api/accounts/oauth/token';
const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const REGISTRATION_CLIENT = 'dynamic_agent_client';
const AGENT_NAME = 'Jenny';
const FIELD_NAMES = Object.freeze(['instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning',
  'include', 'prompt_cache_key']);
// The engine sends these two only beside tools, so they are tried that way.
const NEEDS_TOOLS = new Set(['tool_choice', 'parallel_tool_calls']);
const INFERENCE_STEPS = Object.freeze(['baseline', 'turn', 'reasoning_replay', ...FIELD_NAMES.map((field) => `field:${field}`),
  'history_input', 'image_input', 'plan_headers']);
const STEP_PLAN = Object.freeze([
  ['discovery', 'discovery document'], ['listener', 'callback listener'], ['registration', 'registration'],
  ['token_exchange', 'token exchange'], ['scopes', 'granted scopes'], ['id_token', 'ID token checks'],
  ['identity', 'identity claims'], ['models', 'model list'], ['baseline', 'minimal documented request'],
  ['turn', 'turn: function tool + reasoning'], ['reasoning_replay', 'reasoning replay (store: false)'],
  ...FIELD_NAMES.map((field) => [`field:${field}`, `field ${field}${NEEDS_TOOLS.has(field) ? ' (with tools)' : ''}`]),
  ['history_input', 'earlier assistant reply in input'], ['image_input', 'image input'],
  ['plan_headers', 'plan and rate-limit headers'], ['refresh', 'refresh'], ['interrupted', 'run interrupted'],
  ['revocation', 'revocation'],
]);
const STEP_LABELS = new Map(STEP_PLAN);
const STEP_ORDER = new Map(STEP_PLAN.map(([name], index) => [name, index]));

function failStatus(error, res) {
  return error ? error.status ?? '-' : res?.status ?? '-';
}

function failSummary(error, res) {
  return error ? error.message : describeRefusal(res.body);
}

function record(ctx, name, result, status, summary, details = []) {
  const entry = { name, label: STEP_LABELS.get(name) || name, result, status: status ?? '-',
    summary: ctx.vault.redact(summary), details: details.filter(Boolean).map((line) => ctx.vault.redact(line)) };
  ctx.steps.push(entry);
  ctx.io.stderr(`  ${result.padEnd(7)} ${entry.label}\n`);
  if (ctx.hooksLive && ctx.afterStep) ctx.afterStep(name);
  // A stop signal ends the run at the next step boundary; runProbe's finally still revokes.
  if (ctx.hooksLive && ctx.signal.aborted) throw new ProbeError('cancelled', STOPPED);
  return entry;
}

function skipRemaining(ctx, reason, names = STEP_PLAN.map(([name]) => name)) {
  const done = new Set(ctx.steps.map((entry) => entry.name));
  for (const name of names) {
    if (!done.has(name) && name !== 'revocation' && name !== 'interrupted') record(ctx, name, 'SKIPPED', '-', reason);
  }
}

function postForm(ctx, url, fields, options = {}) {
  return request(ctx, url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields).toString(),
  }, options);
}

async function discoveryStep(ctx) {
  const { res, error } = await attempt(() => request(ctx, `${ctx.authBase}${DISCOVERY_PATH}`,
    { method: 'GET', headers: { accept: 'application/json' } }));
  if (error || !res.ok) {
    record(ctx, 'discovery', 'FAIL', failStatus(error, res), failSummary(error, res), [
      `path tried: ${DISCOVERY_PATH} on ${ctx.authBase}`,
      'the path comes from OpenAI\'s sign-out documentation; the plan does not fix this path, so a failure here means '
        + 'the documented address moved, not that the probe broke',
    ]);
    return false;
  }
  const doc = res.body;
  let revocation;
  try {
    // Pinned to the auth host: the refresh token never goes to the API host.
    revocation = checkAllowedUrl(doc.revocation_endpoint, [ctx.authBase]).href;
  } catch {
    revocation = '';
  }
  ctx.discovery = { issuer: bounded(doc.issuer, 256) || ctx.authBase, revocation };
  const details = [`revocation_endpoint: ${revocation ? new URL(revocation).pathname : `missing or not on ${ctx.authBase}`}`];
  if (!revocation) {
    // Fail closed: a sign-in the probe cannot revoke is not started at all.
    record(ctx, 'discovery', 'FAIL', res.status, 'no usable revocation endpoint, so the sign-in was not started', details);
    return false;
  }
  record(ctx, 'discovery', 'PASS', res.status, 'revocation endpoint found', details);
  return true;
}

// The paste fallback of chatgpt-auth-service.js completeFromPastedUrl, limited to 127.0.0.1 as the new
// flow requires. The pasted line is never echoed: it carries the authorization code.
function attachPaste(ctx, listener, expectedState) {
  if (!ctx.stdin) return () => {};
  const rl = readline.createInterface({ input: ctx.stdin, terminal: false });
  rl.on('line', (line) => {
    let url;
    try {
      url = new URL(line.trim());
    } catch {
      url = null;
    }
    const valid = url && url.protocol === 'http:' && url.hostname === '127.0.0.1'
      && url.port === String(listener.port) && url.pathname === '/auth/callback'
      && stateMatches(expectedState, url.searchParams.get('state'));
    if (!valid) {
      ctx.io.stderr(`That was not this sign-in's address. Paste the one starting http://127.0.0.1:${listener.port}/auth/callback\n`);
      return;
    }
    listener.deliver(readCallback(ctx, url.searchParams, 'a pasted address'));
  });
  return () => rl.close();
}

async function signInStep(ctx) {
  const verifier = ctx.vault.keep(base64Url(crypto.randomBytes(64)));
  const state = base64Url(crypto.randomBytes(32));
  const nonce = base64Url(crypto.randomBytes(32));
  // A throwaway host id: the probe stores nothing, so the app's real one (plan 5.3) is made later.
  const hostId = `urn:uuid:${crypto.randomUUID()}`;
  let listener;
  try {
    listener = await startListener(ctx, state);
  } catch (error) {
    if (!(error instanceof ProbeError)) throw error;
    record(ctx, 'listener', 'FAIL', '-', error.message);
    return null;
  }
  let closePaste = () => {};
  let timer = null;
  const onCancel = () => listener.deliver({ cancelled: true });
  try {
    // Inside the try: a stop signal raised while this row is recorded must still close the listener.
    record(ctx, 'listener', 'PASS', '-', `listening on 127.0.0.1:${listener.port}`);
    const redirectUri = `http://127.0.0.1:${listener.port}/auth/callback`;
    const authorizeUrl = new URL(`${ctx.authBase}${AUTHORIZE_PATH}`);
    for (const [key, value] of [['client_id', REGISTRATION_CLIENT], ['agent_name_hint', AGENT_NAME],
      ['ext_agent_host_id', hostId], ['response_type', 'code'], ['redirect_uri', redirectUri], ['scope', SCOPES],
      ['resource', RESOURCE], ['state', state], ['nonce', nonce], ['code_challenge_method', 'S256'],
      ['code_challenge', base64Url(sha256(verifier))]]) {
      authorizeUrl.searchParams.set(key, value);
    }
    const wait = ctx.signInTimeoutMs >= 60_000 ? `${Math.round(ctx.signInTimeoutMs / 60_000)} minute(s)`
      : `${Math.round(ctx.signInTimeoutMs / 1000)} seconds`;
    ctx.io.stderr(`\nSign in to ChatGPT in your own browser with this link (it waits ${wait}):\n\n  ${authorizeUrl.href}\n\n`
      + 'When the tab says you can close it, come back here. If it shows an error page whose address starts with\n'
      + 'http://127.0.0.1, copy that whole address, paste it here and press Enter.\n\n');
    closePaste = attachPaste(ctx, listener, state);
    timer = setTimeout(() => listener.deliver({ timedOut: true }), ctx.signInTimeoutMs);
    ctx.signal.addEventListener('abort', onCancel, { once: true });
    if (ctx.signal.aborted) onCancel();
    Promise.resolve().then(() => ctx.onAuthorizeUrl(authorizeUrl.href)).catch(() => {});
    const callback = await listener.result;
    return { ...callback, verifier, nonce, redirectUri };
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', onCancel);
    closePaste();
    await listener.close();
  }
}

// Returns 'ok', 'fallback' (a code but no client_id: decided after the exchange) or false.
function registrationStep(ctx, callback) {
  const fail = (outcome, summary) => {
    ctx.outcome = outcome;
    record(ctx, 'registration', 'FAIL', '-', summary, [`callback parameters: ${(callback.names || []).join(', ') || 'none'}`]);
    return false;
  };
  if (callback.cancelled) return fail('not_evaluated', 'stopped before the sign-in finished');
  if (callback.timedOut) return fail('not_evaluated', 'no sign-in arrived before the timeout');
  if (callback.error === 'access_denied') return fail('not_evaluated', 'cancelled in the browser (access_denied): run the probe again and allow Jenny');
  if (callback.error) return fail('registration_refused', `refused: ${callback.error}`);
  if (!callback.code) return fail('not_evaluated', 'neither an authorization code nor an error came back');
  if (!callback.clientId) return 'fallback';
  ctx.clientId = callback.clientId;
  record(ctx, 'registration', 'PASS', '-', `client id issued; code received through ${callback.via}`, [
    `issued client id: ${fingerprint(callback.clientId)}`,
  ]);
  return 'ok';
}

function tokenDetails(ctx, body) {
  const earliest = parseEarliestRefresh(body.earliest_refresh_at, ctx.tokenReceivedAt);
  const inSeconds = earliest ? Math.round((earliest.ms - ctx.tokenReceivedAt) / 1000) : 0;
  return [
    `response fields: ${Object.keys(body).map((key) => token(key, 64) || '?').sort().join(', ')}`,
    ...[['access token', body.access_token], ['refresh token', body.refresh_token], ['ID token', body.id_token]]
      .map(([label, value]) => `${label}: ${typeof value === 'string' && value ? fingerprint(value) : 'absent'}`),
    `token_type: ${token(body.token_type, 32) || 'absent'}; expires_in: ${Number.isFinite(body.expires_in) ? body.expires_in : 'absent'}`,
    `earliest_refresh_at: ${earliest ? `${earliest.shape}, ${inSeconds} s after issue` : 'absent or unreadable'}`,
  ];
}

function keepTokens(ctx, body) {
  for (const [key, field] of [['access', 'access_token'], ['refresh', 'refresh_token'], ['id', 'id_token']]) {
    const value = bounded(body[field], 131072);
    if (value) ctx.tokens[key] = ctx.vault.keep(value);
  }
}

async function exchangeStep(ctx, callback, fallback) {
  const { res, error } = await attempt(() => postForm(ctx, `${ctx.authBase}${TOKEN_PATH}`, {
    grant_type: 'authorization_code', client_id: fallback ? REGISTRATION_CLIENT : ctx.clientId, code: callback.code,
    code_verifier: callback.verifier, redirect_uri: callback.redirectUri, resource: RESOURCE,
  }));
  const paramsLine = `callback parameters: ${callback.names.join(', ')}`;
  if (error || !res.ok) {
    record(ctx, 'token_exchange', 'FAIL', failStatus(error, res), failSummary(error, res));
    if (fallback) {
      ctx.outcome = 'not_evaluated';
      record(ctx, 'registration', 'FAIL', '-', `a code arrived with no client_id parameter, and the exchange with ${REGISTRATION_CLIENT} failed`, [paramsLine]);
    } else {
      ctx.outcome = 'exchange_refused';
    }
    return false;
  }
  ctx.tokenReceivedAt = Date.now();
  keepTokens(ctx, res.body);
  ctx.tokenBody = res.body;
  if (fallback) {
    // The docs return the issued id on the callback; without it, the token claims are the only other source.
    const idClaims = decodeJwtPayload(ctx.tokens.id) || {};
    const derived = bounded(decodeJwtPayload(ctx.tokens.access)?.client_id, 512)
      || bounded(Array.isArray(idClaims.aud) ? idClaims.aud[0] : idClaims.aud, 512);
    ctx.clientId = ctx.vault.keep(derived || REGISTRATION_CLIENT);
    record(ctx, 'registration', derived ? 'PASS' : 'FAIL', '-', derived
      ? 'client id issued, but the callback had no client_id parameter; it was taken from the token claims'
      : 'the callback had no client_id parameter and the tokens name none', [paramsLine,
      derived ? `issued client id: ${fingerprint(derived)}` : '']);
  }
  const missing = ['access_token', 'refresh_token', 'id_token'].filter((field) => !bounded(res.body[field], 131072));
  record(ctx, 'token_exchange', missing.length ? 'FAIL' : 'PASS', res.status,
    missing.length ? `response incomplete: ${missing.join(', ')} missing` : 'tokens issued', tokenDetails(ctx, res.body));
  if (missing.length) ctx.outcome = 'exchange_incomplete';
  return missing.length === 0;
}

function accessClaimScopes(accessToken) {
  const claims = decodeJwtPayload(accessToken) || {};
  return { claims, scopes: scopeList(claims.scope ?? claims.scp) };
}

// Any source listing the plan scope counts; only an explicit list without it fires the stop rule.
function scopesStep(ctx, callback) {
  const { claims, scopes: claimScopes } = accessClaimScopes(ctx.tokens.access);
  const sources = [['token response', scopeList(ctx.tokenBody.scope)], ['callback', scopeList(callback.scope)],
    ['access token claim', claimScopes]];
  const details = [...sources.map(([name, list]) => `${name}: ${list.join(' ') || 'none listed'}`),
    `access token aud is ${RESOURCE}: ${Object.keys(claims).length ? ([claims.aud].flat().includes(RESOURCE) ? 'yes' : 'no') : 'not readable'}`];
  const union = [...new Set(sources.flatMap(([, list]) => list))];
  if (!union.length) {
    record(ctx, 'scopes', 'SKIPPED', '-', 'unknown: no source listed any scope; the API requests below show whether plan use works', details);
    return true;
  }
  const hasPlan = union.includes(PLAN_SCOPE);
  if (!hasPlan) ctx.outcome = 'plan_permission_not_granted';
  record(ctx, 'scopes', hasPlan ? 'PASS' : 'FAIL', '-', `granted: ${union.join(' ')}; ${PLAN_SCOPE}: ${hasPlan ? 'granted' : 'not granted'}`, details);
  return hasPlan;
}

function idTokenStep(ctx, callback) {
  const claims = decodeJwtPayload(ctx.tokens.id);
  if (!claims) {
    record(ctx, 'id_token', 'FAIL', '-', 'the ID token is not a readable JWT');
    return null;
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const checks = [
    stateMatches(callback.nonce, claims.nonce) ? 'nonce matches' : 'nonce MISMATCH',
    audiences.includes(ctx.clientId) ? 'audience is the issued client id' : 'audience is NOT the issued client id',
    claims.iss === ctx.discovery.issuer ? 'issuer matches discovery' : 'issuer does NOT match discovery',
    Number(claims.exp) * 1000 > Date.now() ? 'not expired' : 'EXPIRED or no exp',
  ];
  const ok = checks.every((check) => !/MISMATCH|NOT|EXPIRED/.test(check));
  record(ctx, 'id_token', ok ? 'PASS' : 'FAIL', '-', checks.join('; '));
  return claims;
}

function identityStep(ctx, claims) {
  const authClaim = claims?.['https://api.openai.com/auth'];
  const auth = authClaim && typeof authClaim === 'object' ? authClaim : {};
  const profile = claims?.['https://api.openai.com/profile'] || {};
  const email = ctx.vault.keep(bounded(claims?.email || profile.email, 320));
  ctx.vault.keep(bounded(claims?.sub, 256));
  ctx.accountId = ctx.vault.keep(bounded(auth.chatgpt_account_id, 256));
  const plan = typeof auth.chatgpt_plan_type === 'string' && /^[a-z_]{1,32}$/.test(auth.chatgpt_plan_type)
    ? auth.chatgpt_plan_type : auth.chatgpt_plan_type ? 'present' : 'absent';
  record(ctx, 'identity', 'PASS', '-',
    `email: ${email ? 'present' : 'absent'}; account id: ${ctx.accountId ? 'present' : 'absent'}; plan type: ${plan}`,
    [`auth claim names: ${Object.keys(auth).map((key) => token(key, 64) || '?').sort().join(', ') || 'none'}`]);
}

module.exports = {
  FIELD_NAMES,
  accessClaimScopes,
  INFERENCE_STEPS,
  NEEDS_TOOLS,
  PLAN_SCOPE,
  RESOURCE,
  STEP_ORDER,
  TOKEN_PATH,
  discoveryStep,
  exchangeStep,
  failStatus,
  failSummary,
  idTokenStep,
  identityStep,
  keepTokens,
  postForm,
  record,
  registrationStep,
  scopesStep,
  signInStep,
  skipRemaining,
  tokenDetails,
};
