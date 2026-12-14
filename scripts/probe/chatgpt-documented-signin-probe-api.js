'use strict';
// API half of the row 213 P0 probe's steps (scripts/probe/chatgpt-documented-signin-probe.js is the entry): the
// model list, the per-field requests, the tool turn and its replay, the plan headers, the refresh and the
// revocation with its check. All network traffic goes through the transport module's request().

const crypto = require('node:crypto');
const {
  ProbeError,
  STOPPED,
  attempt,
  bounded,
  describeRefusal,
  discardBody,
  parseEarliestRefresh,
  readEventStream,
  readJsonBody,
  request,
  scopeList,
  token,
  valueShape,
} = require('./chatgpt-documented-signin-probe-transport');
const {
  FIELD_NAMES,
  NEEDS_TOOLS,
  PLAN_SCOPE,
  RESOURCE,
  TOKEN_PATH,
  accessClaimScopes,
  failStatus,
  failSummary,
  keepTokens,
  postForm,
  record,
  tokenDetails,
} = require('./chatgpt-documented-signin-probe-signin');

const REVOKE_DEADLINE_MS = 5000;
const TURN_DEADLINE_MS = 90_000;
const MAX_REFRESH_WAIT_MS = 2 * 60_000;
const REFRESH_MARGIN_MS = 5000;
const PROBE_PROMPT = 'Reply with the single word: ok.';
const TOOL_PROMPT = 'Call the probe_echo tool once with the value "ping". Do not answer in text.';
const INSTRUCTIONS = 'You are a connectivity probe. Keep every answer to one word.';
// A 1x1 PNG: the plan's risk list asks whether pictures are accepted on this route.
const ONE_PIXEL_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PLAN_HEADER_RE = /(rate|limit|usage|plan|codex|quota|reset|retry|remaining|credit)/i;
const UNCONFIRMED = 'Remote revocation was not confirmed: open ChatGPT settings, connected apps, and disconnect Jenny.';

const PROBE_TOOL = Object.freeze({
  type: 'function',
  name: 'probe_echo',
  description: 'Echoes a value back to the caller.',
  strict: false,
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
});

function userMessage(text, images = []) {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }, ...images] };
}

// Mirrors build_responses_payload in sidecar/ai/engines/chatgpt_subscription_request.py plus the
// prompt_cache_key chatgpt_subscription.py adds, so each field line is one the engine really sends today.
function engineFields() {
  return {
    instructions: INSTRUCTIONS,
    tools: [PROBE_TOOL],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    reasoning: { summary: 'auto', effort: 'low' },
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: `jenny-probe-${crypto.randomUUID()}`,
  };
}

function minimalBody(model, input = [userMessage(PROBE_PROMPT)]) {
  return { model, input, store: false, stream: true };
}

function getModels(ctx, accessToken, options = {}) {
  return request(ctx, `${ctx.apiBase}/v1/models`, {
    method: 'GET', headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
  }, options);
}

function postResponses(ctx, body, deadlineMs = TURN_DEADLINE_MS) {
  return request(ctx, `${ctx.apiBase}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctx.tokens.access}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
  }, { deadlineMs, read: (response, ok) => (ok ? readEventStream(response) : readJsonBody(response)) });
}

function judgeInference({ res, error }) {
  if (error) return { result: 'FAIL', status: failStatus(error), summary: error.message };
  if (!res.ok) return { result: 'FAIL', status: res.status, summary: describeRefusal(res.body) };
  if (res.body.failure) return { result: 'FAIL', status: res.status, summary: `stream failed: ${res.body.failure}` };
  if (!res.body.completed) return { result: 'FAIL', status: res.status, summary: 'stream ended without response.completed' };
  return { result: 'PASS', status: res.status, summary: 'accepted' };
}

async function modelsStep(ctx) {
  const { res, error } = await attempt(() => getModels(ctx, ctx.tokens.access));
  if (error || !res.ok) {
    record(ctx, 'models', 'FAIL', failStatus(error, res), failSummary(error, res));
    return;
  }
  const rows = Array.isArray(res.body.models) ? res.body.models : Array.isArray(res.body.data) ? res.body.data : [];
  const listed = rows.filter((row) => row?.visibility === 'list').map((row) => token(row.slug) || token(row.id)).filter(Boolean);
  const details = [`response array: ${Array.isArray(res.body.models) ? 'models' : Array.isArray(res.body.data) ? 'data' : 'none'}`,
    `entries not listed: ${rows.length - listed.length}`];
  if (!ctx.model) ctx.model = listed[0] || '';
  record(ctx, 'models', listed.length ? 'PASS' : 'FAIL', res.status,
    listed.length ? `${listed.length} listed: ${listed.join(', ')}` : 'no model with visibility "list"', details);
}

async function probeInference(ctx, name, body) {
  const verdict = judgeInference(await attempt(() => postResponses(ctx, body)));
  record(ctx, name, verdict.result, verdict.status, verdict.summary);
  return verdict.result === 'PASS';
}

async function fieldSteps(ctx) {
  const extras = engineFields();
  const baseline = judgeInference(await attempt(() => postResponses(ctx, minimalBody(ctx.model))));
  record(ctx, 'baseline', baseline.result, baseline.status, `${baseline.summary} (model, input, store: false, stream: true)`);
  if (baseline.result !== 'PASS') return false;
  for (const field of FIELD_NAMES) {
    const body = { ...minimalBody(ctx.model), ...(NEEDS_TOOLS.has(field) ? { tools: extras.tools } : {}), [field]: extras[field] };
    if (await probeInference(ctx, `field:${field}`, body)) ctx.accepted.add(field);
  }
  // Every later turn in a Jenny chat carries the model's earlier reply as an output_text item.
  await probeInference(ctx, 'history_input', minimalBody(ctx.model, [userMessage('Say ok.'),
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }, userMessage(PROBE_PROMPT)]));
  const image = { type: 'input_image', image_url: ONE_PIXEL_PNG, detail: 'auto' };
  await probeInference(ctx, 'image_input', minimalBody(ctx.model, [userMessage(PROBE_PROMPT, [image])]));
  return true;
}

function turnBody(ctx, input) {
  const extras = engineFields();
  const body = { model: ctx.model, input, tools: extras.tools, reasoning: extras.reasoning, store: false, stream: true };
  // Tools and reasoning are the point of the turn; the other engine fields ride along only if accepted above.
  for (const field of ['instructions', 'tool_choice', 'parallel_tool_calls', 'include', 'prompt_cache_key']) {
    if (ctx.accepted.has(field)) body[field] = extras[field];
  }
  return body;
}

async function turnSteps(ctx) {
  const firstInput = [userMessage(TOOL_PROMPT)];
  const body = turnBody(ctx, firstInput);
  const outcome = await attempt(() => postResponses(ctx, body));
  const verdict = judgeInference(outcome);
  const stream = outcome.res?.ok ? outcome.res.body : null;
  if (verdict.result === 'PASS') ctx.okHeaders = outcome.res.headers;
  const dropped = ['instructions', 'tool_choice', 'parallel_tool_calls', 'include', 'prompt_cache_key'].filter((field) => !(field in body));
  const details = [
    `fields sent: ${Object.keys(body).join(', ')}${dropped.length ? `; left out as refused above: ${dropped.join(', ')}` : ''}`,
    stream ? `event types seen: ${stream.types.join(', ') || 'none'}` : '',
    stream ? `function call returned: ${stream.functionCall ? `yes (${token(stream.functionCall.name) || 'unnamed'})` : 'no'}` : '',
    stream ? `reasoning events: ${stream.reasoningEvents ? 'yes' : 'no'}; reasoning item with encrypted content: ${stream.reasoningItem ? 'yes' : 'no'}` : '',
  ];
  const noCall = verdict.result === 'PASS' && !stream.functionCall;
  record(ctx, 'turn', noCall ? 'FAIL' : verdict.result, verdict.status,
    noCall ? 'completed, but no function call came back' : verdict.result === 'PASS' ? 'completed with a function call' : verdict.summary, details);
  if (!stream?.functionCall || !stream.reasoningItem) {
    record(ctx, 'reasoning_replay', 'SKIPPED', '-', 'needs a function call and a reasoning item with encrypted content');
    return;
  }
  const call = stream.functionCall;
  const replayInput = [...firstInput, stream.reasoningItem,
    { type: 'function_call', name: call.name, arguments: call.arguments, call_id: call.call_id },
    { type: 'function_call_output', call_id: call.call_id, output: 'pong' }];
  const replay = judgeInference(await attempt(() => postResponses(ctx, turnBody(ctx, replayInput))));
  record(ctx, 'reasoning_replay', replay.result, replay.status,
    replay.result === 'PASS' ? 'accepted: the reasoning item replayed before its function call' : replay.summary);
}

function planHeadersStep(ctx) {
  if (!ctx.okHeaders) {
    record(ctx, 'plan_headers', 'SKIPPED', '-', 'no successful turn to read headers from');
    return;
  }
  const names = [...ctx.okHeaders.keys()].map((name) => token(name.toLowerCase(), 128)).filter(Boolean).sort();
  const planNames = names.filter((name) => PLAN_HEADER_RE.test(name));
  record(ctx, 'plan_headers', 'PASS', '-', planNames.length ? `${planNames.length} found (names and value shapes only)`
    : 'none found: the usage readout needs another source', [
    ...planNames.map((name) => `${name}: ${valueShape(ctx.okHeaders.get(name))}`),
    `all response header names: ${names.join(', ')}`,
  ]);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

async function refreshStep(ctx) {
  const earliest = parseEarliestRefresh(ctx.tokenBody.earliest_refresh_at, ctx.tokenReceivedAt);
  const waitMs = earliest ? earliest.ms + REFRESH_MARGIN_MS - Date.now() : 0;
  if (waitMs > MAX_REFRESH_WAIT_MS) {
    record(ctx, 'refresh', 'SKIPPED', '-', `earliest_refresh_at is ${Math.ceil(waitMs / 60_000)} min away; the probe waits at most ${MAX_REFRESH_WAIT_MS / 60_000} min`);
    return;
  }
  if (waitMs > 0) {
    ctx.io.stderr(`Waiting ${Math.ceil(waitMs / 1000)} s: OpenAI asks for no refresh before earliest_refresh_at.\n`);
    await sleep(waitMs, ctx.signal);
    if (ctx.signal.aborted) throw new ProbeError('cancelled', STOPPED);
  }
  const previousRefresh = ctx.tokens.refresh;
  const { res, error } = await attempt(() => postForm(ctx, `${ctx.authBase}${TOKEN_PATH}`, {
    grant_type: 'refresh_token', client_id: ctx.clientId, refresh_token: ctx.tokens.refresh, resource: RESOURCE,
  }));
  if (error || !res.ok) {
    record(ctx, 'refresh', 'FAIL', failStatus(error, res), failSummary(error, res));
    return;
  }
  ctx.tokenReceivedAt = Date.now();
  const hadAccess = Boolean(bounded(res.body.access_token, 131072));
  keepTokens(ctx, res.body);
  const rotated = Boolean(bounded(res.body.refresh_token, 131072)) && ctx.tokens.refresh !== previousRefresh;
  const listedScopes = [...new Set([...scopeList(res.body.scope), ...accessClaimScopes(ctx.tokens.access).scopes])];
  const planState = !listedScopes.length ? 'not listed' : listedScopes.includes(PLAN_SCOPE) ? 'kept' : 'LOST';
  const check = hadAccess ? await attempt(() => getModels(ctx, ctx.tokens.access)) : null;
  const modelsOk = Boolean(check?.res?.ok);
  const modelsWord = !hadAccess ? 'no new access token'
    : modelsOk ? `new access token accepted by /v1/models (HTTP ${check.res.status})`
      : `new access token REFUSED by /v1/models (${check.error ? check.error.message : `HTTP ${check.res.status}`})`;
  const pass = hadAccess && rotated && planState !== 'LOST' && modelsOk;
  record(ctx, 'refresh', pass ? 'PASS' : 'FAIL', res.status,
    `${modelsWord}; refresh token rotated: ${rotated ? 'yes' : 'no'}; plan scope: ${planState}`, tokenDetails(ctx, res.body));
}

async function revokeOnce(ctx, kind, value) {
  const { res, error } = await attempt(() => postForm(ctx, ctx.discovery.revocation,
    { token: value, token_type_hint: kind === 'refresh' ? 'refresh_token' : 'access_token', client_id: ctx.clientId },
    { deadlineMs: REVOKE_DEADLINE_MS, read: discardBody, cancellable: false }));
  return error || !res.ok ? { ok: false, status: failStatus(error, res), why: error ? error.message : `HTTP ${res.status}` }
    : { ok: true, status: res.status };
}

// Proves the revocation took: the revoked refresh token must be refused. The old access token may live to its
// expiry, so its answer is reported and never fails the step.
async function verifyRevocation(ctx, kind, revokedRefresh, oldAccess) {
  const notes = [];
  if (kind === 'refresh') {
    const retry = await attempt(() => postForm(ctx, `${ctx.authBase}${TOKEN_PATH}`, {
      grant_type: 'refresh_token', client_id: ctx.clientId, refresh_token: revokedRefresh, resource: RESOURCE,
    }, { deadlineMs: REVOKE_DEADLINE_MS, cancellable: false }));
    if (retry.error) return { verified: false, notes: [`not verified (${retry.error.message})`] };
    if (retry.res.ok) {
      keepTokens(ctx, retry.res.body);
      const again = ctx.tokens.refresh && ctx.tokens.refresh !== revokedRefresh
        ? await revokeOnce(ctx, 'refresh', ctx.tokens.refresh) : { ok: false, why: 'no new refresh token' };
      return { verified: true, broken: true, notes: [`the refresh token still worked after revocation (HTTP ${retry.res.status}); `
        + `the new session it opened was revoked again: ${again.ok ? 'yes' : `not confirmed (${again.why})`}`] };
    }
    notes.push(`refresh with the revoked token: refused (${describeRefusal(retry.res.body).replace(/^refused: /, '')}, HTTP ${retry.res.status})`);
  }
  if (oldAccess) {
    const check = await attempt(() => getModels(ctx, oldAccess, { deadlineMs: REVOKE_DEADLINE_MS, cancellable: false }));
    notes.push(check.error ? `old access token: not checked (${check.error.message})`
      : `old access token: ${check.res.ok ? 'still accepted' : 'refused'} by /v1/models (HTTP ${check.res.status})`);
  }
  return { verified: true, notes };
}

async function revocationStep(ctx) {
  const kind = ctx.tokens.refresh ? 'refresh' : ctx.tokens.access ? 'access' : '';
  if (!kind) {
    record(ctx, 'revocation', 'SKIPPED', '-', 'nothing to revoke: no token was issued');
    return;
  }
  if (!ctx.discovery?.revocation) {
    record(ctx, 'revocation', 'FAIL', '-', 'a token is held but no revocation endpoint is known', [UNCONFIRMED]);
    return;
  }
  const revokedRefresh = ctx.tokens.refresh;
  const oldAccess = ctx.tokens.access;
  const first = await revokeOnce(ctx, kind, ctx.tokens[kind]);
  if (!first.ok) {
    record(ctx, 'revocation', 'FAIL', first.status, `not confirmed (${first.why})`, [UNCONFIRMED]);
    return;
  }
  const what = kind === 'refresh' ? 'the refresh token was revoked' : 'the access token was revoked (no refresh token was held)';
  if (ctx.signal.aborted) {
    record(ctx, 'revocation', 'PASS', first.status, `${what}: accepted, not verified (the run was stopped)`);
    return;
  }
  const check = await verifyRevocation(ctx, kind, revokedRefresh, kind === 'refresh' ? oldAccess : ctx.tokens.access);
  if (check.broken) {
    record(ctx, 'revocation', 'FAIL', first.status, check.notes.join('; '), [UNCONFIRMED]);
    return;
  }
  record(ctx, 'revocation', 'PASS', first.status, check.verified ? `${what}; verified: ${check.notes.join('; ')}`
    : `${what}: accepted, ${check.notes.join('; ')}`);
}

module.exports = {
  REVOKE_DEADLINE_MS,
  fieldSteps,
  modelsStep,
  planHeadersStep,
  refreshStep,
  revocationStep,
  turnSteps,
};
