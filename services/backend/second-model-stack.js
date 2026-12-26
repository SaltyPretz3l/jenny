'use strict';

// Owner of the sidecar's `second` model stack (row 212): the cloud model a chat uses beside the model
// the app has loaded. Loads it when a turn needs it, loads it again when its settings or credential
// changed, and lets it go when the credential does. It never touches the loaded model's own state
// (currentModel, currentStatus, the lifecycle, the credential epoch); a failure fails only the turn that asked.

const { createHash } = require('node:crypto');
const { assertApiProviderAdmissible, assertApiProviderUsable } = require('./api-provider-runtime');
const { API_PROVIDER_ENGINE_TYPE } = require('./api-provider-sidecar-config');
const { parseNamespacedModelId } = require('./api-provider-config');
const { assertChatgptCredentialAdmissible } = require('./chat-turn-admission');
const { createModelUnavailableError } = require('./local-engine-status');
const { buildManagedSidecarConfig, buildManagedSidecarSecrets } = require('./managed-sidecar-config');
const { applyManagedInitializePayload, ensureSidecarClientAttached } = require('./managed-sidecar-lifecycle');
const { ensureManagedSidecarReadyForChat } = require('./managed-sidecar-chat-reconnect');
const { awaitWithTurnSignal } = require('./backend-chat-model-resolution');
const { SECOND_SLOT, createTurnView } = require('./turn-stack-slot');
const { assertForceLocalAllows } = require('./session-lockdown-gate');
const { SIDECAR_ERROR_CODES } = require('./error-codes');

// A cloud engine downloads nothing and holds no weights: seconds, not the minutes a local load may take.
const LOAD_TIMEOUT_MS = 60_000;

// `held` is every model the sidecar may be holding. A load is added before it is sent and is alone only once it is
// confirmed: one that failed or timed out may have left the previous model, with its credential, in place.
const stacks = new WeakMap(); // service -> { process, digest, view, held, releases, tail }

function stackOf(service) {
  let stack = stacks.get(service);
  if (!stack) {
    stack = { process: null, digest: '', view: null, held: [], releases: 0, tail: Promise.resolve() };
    stacks.set(service, stack);
  }
  return stack;
}

function forget(stack) {
  stack.process = null;
  stack.digest = '';
  stack.view = null;
}

function retryable(message) {
  return Object.assign(new Error(message), {
    error_code: SIDECAR_ERROR_CODES.ABORTED, category: 'provider', retryable: true,
  });
}

function assertAllowed(service, { engineType, view }) {
  assertForceLocalAllows(service, { engineType });
  if (engineType === API_PROVIDER_ENGINE_TYPE) {
    assertApiProviderUsable(service, view.currentModel);
    assertApiProviderAdmissible(view);
    return;
  }
  // The token travels with this load, so the epoch the loaded model's stack holds does not matter.
  assertChatgptCredentialAdmissible(Object.create(view, {
    _chatgptRuntimeCredentialEpoch: { value: service.chatgptAuthService?.getCredentialEpoch?.() },
  }));
}

async function unload(service, reason) {
  try {
    await service.sidecarClient?.modelsUnload?.({ stackSlot: SECOND_SLOT });
    service._emitServiceLog?.('INFO', 'backend.second_stack_released', { reason });
  } catch (error) {
    service._emitServiceLog?.('WARN', 'backend.second_stack_release_failed', {
      reason, message: String(error?.message || error).slice(0, 240),
    });
  }
}

async function load(service, stack, { engineType, model, signal, timeoutMs, ids }) {
  if (engineType === 'chatgpt') {
    // Refreshes a token about to expire. A failed refresh is not proof of a dead sign-in: the send says so.
    await awaitWithTurnSignal(Promise.resolve(service.chatgptAuthService?.getAccessToken?.()).catch(() => ''), signal);
  }
  await awaitWithTurnSignal(ensureManagedSidecarReadyForChat(service, ids), signal);
  ensureSidecarClientAttached(service);
  const process = service.sidecarManager.process;
  const releases = stack.releases;
  const view = createTurnView(service, { engineType, model });
  assertAllowed(service, { engineType, view });
  const config = buildManagedSidecarConfig(view, { workspaceRoot: service._managedWorkspaceRoot });
  const secrets = buildManagedSidecarSecrets(view);
  const digest = createHash('sha256').update(JSON.stringify([
    config, secrets, service.chatgptAuthService?.getCredentialEpoch?.() ?? null,
  ])).digest('hex');
  if (stack.view && stack.process === process && stack.digest === digest) return stack.view;
  forget(stack);
  const loading = { engineType, model };
  stack.held = [...stack.held.filter((entry) => entry.engineType !== engineType || entry.model !== model), loading];
  const status = service.currentStatus || {};
  const payload = await service.sidecarClient.initializeSecondStack(
    { config, secrets, clientVersion: service.appVersion },
    { signal, timeoutMs: timeoutMs + 1_000 } // the signal's own limit answers first; the client's default is 10 s
  );
  if (service.sidecarManager.process !== process) throw retryable('The sidecar restarted while the model was loading.');
  if (stack.releases !== releases) {
    // Signed out, or the key changed, while it loaded: what it holds is no longer allowed.
    await unload(service, 'released_while_loading');
    throw retryable('The provider changed while the model was loading. Send the message again.');
  }
  // Tools and memory are the process's own; the second stack's answer describes only its engine.
  applyManagedInitializePayload(view, {
    ...payload,
    tools_status: status.tools_status, tools_available: status.tools_available, memory: status.memory,
  });
  if (view._lastEngineFallback) {
    await unload(service, 'engine_unavailable');
    throw createModelUnavailableError(model, view._lastEngineFallback, engineType);
  }
  view.currentModel = model;
  view.currentEngineType = engineType;
  Object.assign(stack, { process, digest, view, held: [loading] });
  service._emitServiceLog?.('INFO', 'backend.second_stack_loaded', { engine: engineType, model });
  return view;
}

/** Loads `model` on the second stack unless it is there with the same settings; resolves the turn's view of it. */
async function ensureSecondStack(service, {
  engineType, model, signal = null, timeoutMs = LOAD_TIMEOUT_MS, ids = {},
}) {
  const stack = stackOf(service);
  const run = async () => {
    // The sidecar runs one load at a time. A local model's can take minutes, which are not this load's.
    const flight = service._managedInitializeFlight?.promise;
    if (flight && !(stack.view?.currentModel === model && stack.view.currentEngineType === engineType)) {
      const settled = Promise.resolve(flight).catch(() => null);
      await awaitWithTurnSignal(settled, signal);
    }
    const limit = AbortSignal.timeout(timeoutMs);
    try {
      return await load(service, stack, {
        engineType, model, ids, timeoutMs, signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
    } catch (error) {
      if (!limit.aborted || signal?.aborted) throw error;
      throw retryable(`${model} did not get ready in time. Send the message again.`);
    }
  };
  const result = stack.tail.then(run);
  stack.tail = result.catch(() => null);
  return awaitWithTurnSignal(result, signal);
}

/** Whether the second stack holds exactly this model, in the running sidecar. Checked in the same tick as a send. */
function secondStackHolds(service, { engineType, model }) {
  const stack = stacks.get(service);
  return Boolean(stack?.view) && stack.process === service.sidecarManager?.process
    && stack.view.currentEngineType === engineType && stack.view.currentModel === model;
}

/** The sidecar refused a request because this stack is empty there: it drops it when its own tools or policy change. */
function noteSecondStackMissing(service, error) {
  const missing = error?.rpc?.data?.reason === 'stack_slot_not_ready';
  if (missing && stacks.has(service)) forget(stacks.get(service)); // or the next load would see nothing to do
  return missing;
}

/**
 * Lets the second stack go when it may hold `engineType` (and `instanceId`, for an API provider), or
 * always when neither is given. A reply still running on it finishes (Force local stops it first, `cancelCloudReplies`);
 * the next turn loads it again, which needs a credential that is still allowed.
 */
function releaseSecondStack(service, { reason, engineType = '', instanceId = '' } = {}) {
  const stack = service && stacks.get(service);
  if (!stack?.held.some((held) => (!engineType || held.engineType === engineType)
    && (!instanceId || parseNamespacedModelId(held.model)?.instanceId === instanceId))) return false;
  stack.releases += 1;
  stack.held = [];
  forget(stack);
  // Queued, so a load asked for after this waits for the sidecar's answer (JB-446). `view` is set again only by a
  // load that was already waiting: it replaced what was released, and this must not take it away.
  stack.tail = stack.tail.then(() => (stack.view ? null : unload(service, reason)));
  return true;
}

/** One turn's handle on its stack. On `primary` it reads and resolves exactly as the service does. */
function createTurnStack(service, controller, { stackSlot, engineType, model, ids }) {
  if (stackSlot !== SECOND_SLOT) {
    return { second: false, view: service, resolve: (...args) => service._resolveModel(...args), sendFields: {} };
  }
  const target = { engineType: String(engineType).trim().toLowerCase(), model: String(model).trim(), ids };
  controller.stackSlot = SECOND_SLOT;
  controller.turnView = createTurnView(service, target);
  const reload = async ({ signal = controller.signal, timeoutMs } = {}) => {
    controller.turnView = await ensureSecondStack(service, { ...target, signal, timeoutMs });
  };
  return {
    second: true,
    get view() { return controller.turnView; },
    resolve: async () => { await reload(); return target.model; },
    reload,
    holds: () => secondStackHolds(service, target),
    wasMissing: (error) => noteSecondStackMissing(service, error),
    sendFields: { stack_slot: SECOND_SLOT },
  };
}

module.exports = { createTurnStack, ensureSecondStack, noteSecondStackMissing, releaseSecondStack, secondStackHolds };
