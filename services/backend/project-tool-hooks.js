'use strict';
// Row 244 S4: the project hooks around one tool call. The sidecar asks through
// `runtime.operation` `kind: "tool_hook"`: `pre` before the approval step, `start` at dispatch,
// `post` once the result is in. The answer to `pre` is kept until the turn ends, so a hook runs
// once per call however often the call is asked about. A hook can only narrow: it never allows
// anything Jenny's own checks refuse. The owner picks H3 (a failed hook lets the call through)
// and H5 (a trusted guard that changed asks) are applied here.

const crypto = require('crypto');
const { HOOK_EVENTS, TOOL_EVENTS } = require('../workspace-project-hooks-schema');

const PHASES = new Set(['pre', 'start', 'post']);
const MAX_KEPT_ANSWERS = 2000;
const MAX_REASON_CHARS = 1000;
const REVIEW_WHERE = 'Review it in Settings > Permissions > Project hooks.';
const REVIEW_SPECIALIST = 'Review the specialist in Settings > Extensions > Specialists.';

const ALLOW = Object.freeze({ decision: 'allow', reason: '', note: '', ran: false });
const ask = (reason) => ({ ...ALLOW, decision: 'ask', reason: Array.from(reason).slice(0, MAX_REASON_CHARS).join('') });
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const names = (items) => items.map(({ id }) => `“${id}”`).join(', ');

function lapseReason(lapsed) {
  const where = [...new Set(lapsed.map((item) => (item.specialist ? REVIEW_SPECIALIST : REVIEW_WHERE)))].join(' ');
  return lapsed.length === 1
    ? `Your hook ${names(lapsed)} checks this and has changed since you trusted it. ${where}`
    : `Your hooks ${names(lapsed)} check this and have changed since you trusted them. ${where}`;
}

/**
 * What runs for one event: the project's own hooks, then those of the specialist a helper runs as (row 257 Wave 6),
 * which only ever add. A specialist's hook is named `<specialist>/<hook>`, which no project hook can be called.
 */
async function planAll(host, scope, event, toolName) {
  const plans = [!scope.root || (scope.helper && !TOOL_EVENTS.includes(event)) ? { run: [], lapsed: [] } : await host.hooks.plan(scope.root, event, toolName)];
  for (const own of scope.specialists?.() || []) {
    const { run, lapsed } = await host.hooks.planOwn(own, event, toolName);
    const named = (items) => items.map((item) => ({ ...item, id: `${own.label}/${item.id}`, specialist: true }));
    plans.push({ run: named(run), lapsed: named(lapsed) });
  }
  return { run: plans.flatMap((plan) => plan.run), lapsed: plans.flatMap((plan) => plan.lapsed) };
}

/** Whether any hook could run on `event` in this chat: `{ [event]: boolean }`. */
async function eventsOf(host, scope) {
  const events = scope.root ? { ...await host.hooks.events(scope.root) } : {};
  if (scope.helper) for (const event of HOOK_EVENTS) if (!TOOL_EVENTS.includes(event)) events[event] = false;
  for (const own of scope.specialists?.() || []) for (const hook of own.hooks) events[hook.event] = true;
  return events;
}

// Read by the model as the call's result, so it stays in English.
const denyReason = (id, reason) => `The user's hook “${id}” refused this call${reason ? `: ${reason}` : '.'}`;

function answerOf(outcome, lapsed) {
  const ran = outcome.runs.length > 0;
  if (outcome.decision === 'deny') {
    const { id } = outcome.runs.find((run) => run.kind === 'deny');
    return { ...ALLOW, ran, decision: 'deny', reason: denyReason(id, outcome.reason) };
  }
  if (lapsed.length) return { ...ask(lapseReason(lapsed)), ran };
  if (outcome.decision !== 'ask') return { ...ALLOW, ran };
  const run = outcome.runs.find((item) => item.kind === 'ask' || item.code === 'unlisted_file');
  if (run.kind !== 'ask') {
    return { ...ask(`Your hook “${run.id}” checks this but did not run: this chat's folder has a file it names that is not in its files list.`), ran };
  }
  return { ...ask(`Your hook “${run.id}” wants you to check this${outcome.reason ? `: ${outcome.reason}` : '.'}`), ran };
}

/**
 * @param {object} deps
 * @param {object} deps.host the holder from createProjectHooksHost
 * @param {(sessionId: string) => object|null} deps.scopeOf where a chat's hooks live and run
 * @param {(sessionId: string, event: string, found: object) => void} deps.noteFailures
 */
function createProjectToolHooks({ host, scopeOf, noteFailures, logger = () => {} }) {
  // `<session>` -> `<call, tool, arguments>` -> the promised answer of that call's pre_tool hooks.
  const answers = new Map();
  let kept = 0;
  // `<session>` -> `<call id>` -> `{ key, raised }`: the call a hook asked about (JB-349: a later call may reuse the id)
  // and whether its card was raised.
  const asked = new Map();

  function forget(sessionId) {
    kept -= answers.get(sessionId)?.size || 0;
    answers.delete(sessionId);
    asked.delete(sessionId);
  }

  function keep(sessionId, key, answer) {
    if (kept >= MAX_KEPT_ANSWERS) forget(answers.keys().next().value);
    if (!answers.has(sessionId)) answers.set(sessionId, new Map());
    answers.get(sessionId).set(key, answer);
    kept += 1;
  }

  const keyOf = (params) => [params.operation_id, params.tool_name,
    crypto.createHash('sha256').update(JSON.stringify(params.arguments)).digest('hex')].join('\n');

  /** The request field that says which events are worth an exchange, or `{}`. */
  async function sendFields(sessionId) {
    try {
      if (!host.isEnabled()) return {};
      const scope = scopeOf(sessionId);
      if (!scope) return {};
      const events = await eventsOf(host, scope);
      const active = [events.pre_tool && 'pre', events.post_tool && !scope.sandboxed && 'post'].filter(Boolean);
      return active.length ? { tool_hooks: active } : {};
    } catch (_error) {
      logger('WARN', 'project_hook.event_failed', { event: 'tool_hooks' });
      return {};
    }
  }

  function inputOf(event, scope, sessionId, params) {
    return {
      event, session_id: sessionId, project_root: scope.root, cwd: scope.cwd,
      mode: String(scope.session.run_mode || ''), helper: scope.helper || params.helper === true,
      tool_name: params.tool_name, tool_input: params.arguments,
      ...(event === 'post_tool' ? { tool_result: params.result } : {}),
    };
  }

  async function runEvent(event, scope, sessionId, params, signal, hooks) {
    if (!hooks.length) return { decision: 'allow', reason: '', note: '', runs: [] };
    const outcome = await host.runHooks({
      hooks, event, root: scope.root, cwd: scope.cwd, signal, input: inputOf(event, scope, sessionId, params),
    });
    noteFailures(sessionId, event, { runs: outcome.runs });
    return outcome;
  }

  async function runPre(scope, sessionId, params, signal) {
    const { run, lapsed } = await planAll(host, scope, 'pre_tool', params.tool_name);
    if (scope.lockdown) {
      const guards = [...run, ...lapsed];
      return guards.length
        ? ask(`Your hook ${names(guards)} checks this, but hooks do not run in a lockdown chat.`) : ALLOW;
    }
    return answerOf(await runEvent('pre_tool', scope, sessionId, params, signal, run), lapsed);
  }

  async function runPost(scope, sessionId, params, signal) {
    // JB-337: a formatter loads the project's own config, which the call it follows may just have written. With the command
    // sandbox on, no hook runs after a tool or a turn. A guard before a tool still does: skipping it would let more through.
    if (scope.lockdown || scope.sandboxed) return ALLOW;
    const { run, lapsed } = await planAll(host, scope, 'post_tool', params.tool_name);
    noteFailures(sessionId, 'post_tool', { lapsed });
    const outcome = await runEvent('post_tool', scope, sessionId, params, signal, run);
    return { ...ALLOW, note: outcome.note, ran: outcome.runs.length > 0 };
  }

  // A guard that cannot be judged is a lapsed guard, not a failed one: the owner is asked.
  const preAnswer = (scope, sessionId, params, signal) => runPre(scope, sessionId, params, signal).catch(() => {
    logger('WARN', 'project_hook.event_failed', { event: 'pre_tool' });
    return ask('Your project hooks could not be checked for this call.');
  });

  async function answerFor(params, { sessionId, signal }) {
    if (!host.isEnabled()) return ALLOW;
    const scope = scopeOf(sessionId);
    if (!scope) return ALLOW;
    if (params.phase === 'post') {
      return runPost(scope, sessionId, params, signal).catch(() => {
        logger('WARN', 'project_hook.event_failed', { event: 'post_tool' });
        return ALLOW;
      });
    }
    const key = keyOf(params);
    const earlier = answers.get(sessionId)?.get(key);
    if (!earlier) keep(sessionId, key, preAnswer(scope, sessionId, params, signal));
    const answer = await (earlier || answers.get(sessionId).get(key));
    // A stopped run judged nothing: the call is judged again if it comes back.
    if (signal?.aborted && !earlier && answers.get(sessionId)?.delete(key)) kept -= 1;
    if (answer.decision !== 'ask') return answer;
    const cards = asked.get(sessionId) || new Map();
    asked.set(sessionId, cards);
    // A call whose card was raised only reaches dispatch once the owner allowed it.
    const card = cards.get(params.operation_id);
    if (params.phase === 'start' && ((card?.key === key && card.raised) || params.approved === true)) return ALLOW;
    if (card?.key !== key) cards.set(params.operation_id, { key, raised: false });
    return answer;
  }

  /** Answers one exchange. `suspend` parks the turn's clocks while hooks run and returns the resume. */
  async function handle(params, { sessionId, requestId, signal, suspend }) {
    const valid = params.schema_version === 1 && PHASES.has(params.phase) && params.session_id === sessionId
      && params.request_id === requestId && isObject(params.arguments)
      && typeof params.operation_id === 'string' && params.operation_id && typeof params.tool_name === 'string' && params.tool_name
      && (params.phase === 'post') === isObject(params.result);
    if (!valid) return refused(params);
    const resume = suspend?.();
    try {
      const { decision, reason, note, ran } = await answerFor(params, { sessionId, signal });
      return { schema_version: 1, status: 'ok', operation_id: params.operation_id, tool_hook: { decision, reason, note, ran } };
    } finally {
      resume?.();
    }
  }

  /** Called as a card is raised: whether a hook asked for it, so only the owner may answer it. */
  function claimCard(sessionId, callId) {
    const card = asked.get(sessionId)?.get(callId);
    if (!card) return false;
    card.raised = true;
    return true;
  }

  return Object.freeze({ sendFields, handle, claimCard, forget });
}

const refused = (params) => ({ schema_version: 1, status: 'rejected', operation_id: String(params?.operation_id || '') });

/** The request handler's branch: a build without hooks refuses the exchange, which the sidecar reads as a failed hook. */
function handleToolHook(service, params, context) {
  const tools = service.projectHookEvents?.tools;
  return tools ? tools.handle(params, context) : refused(params);
}

module.exports = { createProjectToolHooks, eventsOf, handleToolHook, planAll };
