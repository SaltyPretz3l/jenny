'use strict';

/**
 * services/approval-explain-service.js
 *
 * Main-process owner of "Explain this" on a waiting permission card (row 289). One press asks the chat's own model,
 * in a side request that never enters the chat, what the request does, what it affects and what happens if it is
 * allowed.
 *
 * The window sends only the request's id. This service finds the request itself: a live one among the waiting
 * approvals, a stored one (row 186) by its parked id and only while its input still matches what was asked. It reads
 * that request, the last message and the last few steps of the same turn, and nothing else.
 *
 * It cannot answer a request, and nothing here may: the text goes back to the card and nowhere else. It is not
 * stored or logged. Any answer cancels it (`cancelForRequest`), so the reply gets the model back at once.
 */

const { API_VERSION } = require('./backend/sidecar-client');
const { requestRuntimeInference } = require('./backend/backend-runtime-inference');
const { parseNamespacedModelId } = require('./backend/api-provider-config');
const { resolveApiProviderSelection } = require('./backend/api-provider-sidecar-config');
const { convertToolResultToProviderMessage } = require('./backend/chat-stream-reasoning');
const { peekToolLookupMessages } = require('./backend/chat-stream-tool-payload-utils');
const { withoutDebugResults } = require('./backend/debug-read-tool-gate');
const { parkedRequest } = require('./backend/parked-approval-service');
const { sessionRootPath } = require('./backend/parked-approval-gate');
const { secondStackHolds } = require('./backend/second-model-stack');
const {
  LOCKDOWN_REMOTE_ENGINE, forceLocalBlocks, isChatOrParentLocked, isLocalEngine, openAiCompatibleUrlFromService,
} = require('./backend/session-lockdown-gate');
const { liveTeamSelection } = require('./backend/team-engine-models');
const { isHelperSession } = require('./backend/session-type');
const { SECOND_SLOT, chooseStackSlot, createTurnView, engineOfModel, turnView } = require('./backend/turn-stack-slot');
const { withoutUnshownInput } = require('./backend/tool-loop-input-sanitization');

const EXPLAIN_TIMEOUT_MS = 60_000;
const SCRIPTED_ENGINES = new Set(['', 'mock', 'replay']);
// Their cards show only the app's own reading, or are answered elsewhere (a plan, a question).
const NOT_EXPLAINED = new Set(['browser', 'computer', 'exit_plan_mode', 'ask_user']);
const BUSY_REASONS = new Set(['lane_capacity', 'downstream_capacity', 'runtime_unresolved_capacity']);
const MODEL_GONE_REASONS = new Set(['runtime_model_switched', 'stack_slot_not_ready']);
const MAX_STEPS = 6;
// Far above what the sidecar keeps, which does the exact clipping and says when it cut the request.
const MAX_ARGUMENT_CHARS = 40_000;
const MAX_TEXT_CHARS = 4_000;
const ENGINE_NAMES = Object.freeze({ chatgpt: 'ChatGPT', 'codex-cli': 'Codex', ollama: 'Ollama' });

const text = value => (typeof value === 'string' ? value : '');
const clip = (value, limit = MAX_TEXT_CHARS) => text(value).slice(0, limit);
const isRef = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });

function argumentsText(input) {
  try { return JSON.stringify(input ?? {}, null, 1).slice(0, MAX_ARGUMENT_CHARS); } catch (_error) { return ''; }
}

class ApprovalExplainService {
  constructor({ backendService, requestInference = requestRuntimeInference, logger = () => {} } = {}) {
    this._backend = backendService;
    this._requestInference = requestInference;
    this._log = typeof logger === 'function' ? logger : () => {};
    this._running = new Map(); // ref -> AbortController
    this._tail = Promise.resolve();
    // Rises when a reply takes the model back; an explanation that was queued before that does not start.
    this._gaveWay = 0;
    this._disposed = false;
  }

  isEnabled() {
    return !this._disposed && Boolean(this._backend) && this._backend.hostMode !== 'server'
      && this._backend.featureFlags?.approval_explain !== false;
  }

  /** The waiting request behind `ref`, or null: { sessionId, toolName, input, toolCall, streamId }. */
  _find(ref) {
    const svc = this._backend;
    const live = svc.pendingToolApprovals?.get?.(ref);
    if (live) {
      const row = this._rows(live.sessionId).findLast(message => message?.kind === 'tool_use'
        && message.id === live.messageId);
      return { sessionId: live.sessionId, toolName: live.toolName, input: live.toolInput, streamId: live.streamId,
        callId: live.callId, turnId: text(row?.turn_id), reason: text(live.reason), scope: text(live.policyScope),
        consequence: text(live.policyConsequence) };
    }
    const stored = parkedRequest(svc, ref);
    if (!stored) return null;
    const { record, toolCall } = stored;
    return { sessionId: record.session_id, toolName: record.tool_name, input: toolCall.input, streamId: '',
      callId: record.call_id, turnId: record.turn_id, reason: text(toolCall.reason), scope: text(toolCall.policy_scope),
      consequence: text(toolCall.policy_consequence) };
  }

  _rows(sessionId) {
    const rows = peekToolLookupMessages(this._backend, sessionId);
    return Array.isArray(rows) ? rows : [];
  }

  /**
   * The model that explains `request`: the one its turn runs on, or for a stored request the chat's own, and only when
   * it is loaded now. An explanation never loads or switches a model.
   */
  _route(request) {
    const svc = this._backend;
    const chat = svc.sessionStore.peekSessionSummary(request.sessionId);
    if (!chat) return refuse('request_gone');
    if (svc.sidecarManager?.getStatus?.()?.phase !== 'ready' || !svc.sidecarClient) return refuse('model_not_loaded');
    if (liveTeamSelection(svc)) return refuse('team_model_active');
    let view = svc;
    let second;
    const stream = request.streamId ? svc.activeStreams?.get?.(request.streamId) : null;
    if (stream) {
      view = turnView(svc, request.streamId);
      second = stream.stackSlot === SECOND_SLOT;
    } else {
      const model = text(chat.preferred_model).trim();
      const engineType = model ? engineOfModel(svc, model) : '';
      second = Boolean(model) && chooseStackSlot(svc, { engineType, model }) === SECOND_SLOT;
      if (second) view = createTurnView(svc, { engineType, model });
      else if (model && model !== text(svc.currentModel).trim()) {
        return refuse(engineType && forceLocalBlocks(svc, engineType, model) ? 'force_local_blocked' : 'model_not_loaded');
      }
    }
    const engineType = text(view.currentEngineType).trim().toLowerCase();
    const model = text(view.currentModel).trim();
    if (!model || SCRIPTED_ENGINES.has(engineType)) return refuse('model_not_loaded');
    const local = isLocalEngine(engineType, openAiCompatibleUrlFromService(svc), model);
    if (!local && isChatOrParentLocked(svc, chat)) return refuse('chat_locked');
    if (forceLocalBlocks(svc, engineType, model)) return refuse('force_local_blocked');
    if (second && !secondStackHolds(svc, { engineType, model })) return refuse('model_not_loaded');
    return { ok: true, engineType, model, local, view, stack: second ? { engineType, model } : null };
  }

  _packet(request, view) {
    const rows = this._rows(request.sessionId);
    const rootPath = sessionRootPath(this._backend, request.sessionId);
    const shown = input => argumentsText(withoutUnshownInput(input, { rootPath }));
    const lastAsk = rows.findLastIndex(message => message?.role === 'user' && text(message.content).trim());
    // What the person typed: not a prompt the app wrote (a wake, a scheduled check), nor a helper's brief.
    const typed = isHelperSession(this._backend.sessionStore.peekSessionSummary(request.sessionId)) ? null
      : rows.findLast(message => message?.role === 'user' && !message.application_turn && text(message.content).trim());
    const results = new Map();
    const steps = [];
    rows.forEach((message, index) => {
      if (request.turnId ? message?.turn_id !== request.turnId : index <= lastAsk) return;
      if (message?.kind === 'tool_result' && message.tool_result?.call_id) results.set(message.tool_result.call_id, message);
      else if (message?.kind === 'tool_use' && message.tool_call && message.tool_call.call_id !== request.callId) steps.push(message.tool_call);
    });
    return {
      tool: request.toolName,
      arguments: shown(request.input),
      purpose: clip(request.input?.purpose),
      scope: clip(request.scope),
      // Both, as on the card: the short line of a delete leaves out that it can be restored, the reason says it.
      consequence: clip([request.consequence, request.reason].filter(Boolean).join(' ')),
      last_message: clip(typed?.content),
      steps: steps.slice(-MAX_STEPS).map((call) => {
        const row = results.get(call.call_id);
        const provider = row ? convertToolResultToProviderMessage(row) : null;
        // Debugger values go only to a model on this PC (row 282), here as in the chat's own history.
        const [sent] = provider ? withoutDebugResults(view, [provider]) : [null];
        return { tool: clip(call.tool_name), arguments: clip(shown(call.input)), result: clip(sent?.content), status: clip(call.status) };
      }),
    };
  }

  _holders(sessionId) {
    return this._backend.sessionRuntime?.lanes?.localInferenceHolders(sessionId) || [];
  }

  /** Who has the model, for the card's words: a helper, or another chat. */
  _busy(sessionId) {
    // A request of the waiting chat itself is one of the helpers inside its turn.
    const ids = this._holders(sessionId);
    const helper = ids.length > 0 && ids.every(id => id === sessionId || isHelperSession(this._backend.sessionStore.peekSessionSummary(id)));
    return refuse('model_busy', { holder: helper ? 'helper' : 'chat' });
  }

  /** Whether an explanation could start now, for a link greyed out while the model is busy. Asks the model nothing. */
  status(ref) {
    if (!this.isEnabled()) return refuse('feature_disabled');
    try {
      const request = isRef(ref) ? this._find(ref) : null;
      if (!request || NOT_EXPLAINED.has(request.toolName)) return refuse('request_gone');
      const route = this._route(request);
      if (!route.ok) return route;
      // This PC's model does one thing at a time. A provider may take several, so there only a new press can tell.
      return route.local && this._holders(request.sessionId).length ? this._busy(request.sessionId) : { ok: true };
    } catch (_error) {
      return refuse('generation_failed');
    }
  }

  explain(ref) {
    if (!this.isEnabled()) return Promise.resolve(refuse('feature_disabled'));
    if (!isRef(ref)) return Promise.resolve(refuse('request_gone'));
    this.cancel(ref);
    const controller = new AbortController();
    this._running.set(ref, controller);
    // One at a time: a press right after a Stop, or on a second card, waits for the one before to let the model go
    // instead of being told that the model is busy.
    const gaveWay = this._gaveWay;
    const run = this._tail.then(() => (gaveWay === this._gaveWay ? this._run(ref, controller) : refuse('preempted'))).finally(() => {
      if (this._running.get(ref) === controller) this._running.delete(ref);
    });
    this._tail = run.catch(() => {});
    const stopped = new Promise((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(refuse('cancelled')), { once: true });
    });
    return Promise.race([run, stopped]);
  }

  async _run(ref, controller) {
    if (controller.signal.aborted || !this.isEnabled()) return refuse('cancelled');
    let request = null;
    try {
      request = this._find(ref);
      if (!request || NOT_EXPLAINED.has(request.toolName)) return refuse('request_gone');
      // Nothing waits from here to the request, so the route decided on is the route used.
      const route = this._route(request);
      if (!route.ok) return route;
      const result = await this._requestInference(this._backend, 'approval.explain', {
        accept_version: API_VERSION, packet: this._packet(request, route.view),
      }, { preemptible: true, cancelSignal: controller.signal, timeoutMs: EXPLAIN_TIMEOUT_MS,
        usageSessionId: request.sessionId, stack: route.stack });
      if (controller.signal.aborted) return refuse('cancelled');
      const parts = result?.status === 'ok' ? result.explanation : null;
      const explanation = { does: clip(parts?.does), affects: clip(parts?.affects), if_allowed: clip(parts?.if_allowed) };
      if (!Object.values(explanation).every(Boolean)) {
        this._note('WARN', request, 'error', clip(result?.reason, 80) || 'generation_failed');
        return refuse('generation_failed');
      }
      this._note('INFO', request, 'ok', '');
      return { ok: true, explanation, ...this._modelNames(route), local: route.local, request_truncated: result.request_truncated === true };
    } catch (error) {
      if (controller.signal.aborted) return refuse('cancelled');
      const reason = text(error?.reason) || text(error?.rpc?.data?.reason) || text(error?.code);
      if (BUSY_REASONS.has(reason)) return this._busy(request?.sessionId);
      this._note('WARN', request, 'error', clip(reason, 80) || 'request_failed');
      if (reason === 'auxiliary_preempted') {
        this._gaveWay += 1;
        return refuse('preempted');
      }
      if (reason === LOCKDOWN_REMOTE_ENGINE) return refuse('chat_locked');
      if (reason === 'force_local_inference') return refuse('force_local_blocked');
      return refuse(MODEL_GONE_REASONS.has(reason) ? 'model_not_loaded' : 'generation_failed');
    }
  }

  _modelNames({ engineType, model, local }) {
    const svc = this._backend;
    const selection = parseNamespacedModelId(model);
    const name = selection?.modelId || model;
    if (local) return { model: name, provider: '' };
    const label = selection ? resolveApiProviderSelection(svc, model)?.instance?.label || selection.instanceId : ENGINE_NAMES[engineType];
    if (label) return { model: name, provider: label };
    try { return { model: name, provider: new URL(openAiCompatibleUrlFromService(svc)).host }; } catch (_error) { return { model: name, provider: engineType }; }
  }

  _note(level, request, status, reason) {
    this._log(level, 'approval_explain.result', { sessionId: text(request?.sessionId), toolName: text(request?.toolName), status, ...(reason ? { reason } : {}) });
  }

  cancel(ref) {
    const controller = this._running.get(ref);
    if (controller) {
      this._running.delete(ref);
      controller.abort();
    }
    return { ok: true };
  }

  /** The request was answered, timed out, stopped or moved: called from the answer's own path, so it never throws. */
  cancelForRequest(ref) {
    if (this._running.has(ref)) this._gaveWay += 1;
    this.cancel(ref);
  }

  dispose() {
    this._disposed = true;
    for (const ref of [...this._running.keys()]) this.cancelForRequest(ref);
  }
}

module.exports = { ApprovalExplainService };
