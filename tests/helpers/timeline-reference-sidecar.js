'use strict';

// A scripted sidecar for the timeline reference recordings. Each step sends the notifications the
// real sidecar sends for it, in the same order: the wire was read from `python -m sidecar` on the
// replay engine (sidecar/runtime/chat_router_response.py writes the legacy notification first and
// its canonical `turn.event` second). Nothing here builds a payload for the page or a row: the
// production stream code does that from these notifications.

const { SidecarClient } = require('../../services/backend/sidecar-client');
const { annotateSidecarError } = require('../../services/backend/sidecar-client-transport-codec');

const API_VERSION = '2026-10-15';
const LIVE_REASONING = { kind: 'reasoning', persist: false };
// The acknowledgements a current sidecar gives in `initialize`; without them the turn runs as if
// against an old sidecar (no runtime admission, no steering).
const INITIALIZE_ACK = Object.freeze({
  runtime_inference_admission_version: 1,
  runtime_tool_resource_admission_version: 1,
  runtime_inference_budget_version: 1,
  runtime_continuation_version: 1,
  chat_workspace_version: 1,
  chat_workspace_capabilities: {
    schema_version: 1, producer_tools: [], context_kinds: ['session_message'], session_messages: true,
    mid_turn_mail: true, mid_turn_steer: true,
  },
});

class TurnWire {
  constructor(client, params, options, hooks) {
    this.client = client;
    this.params = params;
    this.options = options;
    this.hooks = hooks;
    this.streamId = params.request_id;
    this.turnId = params.logical_turn_id || params.request_id;
    this.seq = 0;
    this.iteration = 0;
    this.phaseOrdinal = 0;
    this.tokenIndex = 0;
    this.iterationText = '';
    this.deltasSinceFlush = 0;
  }

  get signal() { return this.options.signal; }

  notify(method, params) {
    this.options.onNotification({
      method,
      params: {
        api_version: API_VERSION, request_id: this.streamId, trace_id: this.params.trace_id,
        session_id: this.params.session_id, ...params,
      },
    });
  }

  event(type, payload, { callId = '', turnId = this.turnId } = {}) {
    this.seq += 1;
    this.notify('turn.event', {
      v: 1, turn_id: turnId, stream_id: this.streamId, seq: this.seq, type,
      event_id: `${this.streamId}:canonical:${this.seq}`, ts: new Date().toISOString(),
      payload: { ...payload, trace_id: this.params.trace_id },
      ...(callId ? { tool_call_id: callId } : {}),
    });
  }

  // One structural step reached the page, and the page has rendered it.
  settle() { return this.hooks.settle(); }

  async phase(status, fields, eventOptions) {
    this.notify(`chat.phase_${status}`, fields);
    this.event('status_part', { status_text: `phase_${status}`, ...fields }, eventOptions);
    await this.settle();
  }

  async beginIteration() {
    this.iteration += 1;
    this.phaseOrdinal = 0;
    this.tokenIndex = 0;
    this.iterationText = '';
    const thinkingId = `think_${this.streamId}_iter${this.iteration}`;
    const text = `Starting iteration ${this.iteration}/100000...`;
    this.notify('chat.thinking', { delta: text, thinking_id: thinkingId, kind: 'status', persist: false });
    this.event('status_part', { status_text: text, iteration: this.iteration, max_iterations: 100000 });
    await this.settle();
  }

  async streamPhase(kind, fields, body, complete = true) {
    this.phaseOrdinal += 1;
    const phase = {
      phase_id: fields.phaseId || `phase_${kind}_${this.streamId}_iter${this.iteration}_${this.phaseOrdinal}`,
      phase_kind: kind, iteration: this.iteration, ...fields.phase,
    };
    await this.phase('started', phase);
    await body();
    if (complete) await this.phase('completed', phase);
  }

  // The bridge sends a flush every two deltas at the pace of a 40 token/s model.
  async afterDelta() {
    this.deltasSinceFlush += 1;
    if (this.deltasSinceFlush % 2 === 0) await this.hooks.flushDeltas();
  }

  async reasoning(chunks, { phaseId = '', thinkingId = '' } = {}) {
    if (!this.iteration) await this.beginIteration();
    const thinking = thinkingId || `think_${this.streamId}_iter${this.iteration}`;
    const phase = { thinking_id: thinking, summary: 'Reasoning through the turn' };
    await this.streamPhase('reasoning', { phaseId, phase }, async () => {
      for (const delta of chunks) {
        this.notify('chat.thinking', { delta, thinking_id: thinking, ...LIVE_REASONING });
        this.event('reasoning_delta', { delta, thinking_id: thinking, ...LIVE_REASONING });
        await this.afterDelta();
      }
      this.notify('chat.thinking', { delta: '', thinking_id: thinking, kind: 'reasoning', persist: true });
      this.event('reasoning_delta', { delta: '', thinking_id: thinking, kind: 'reasoning', persist: true });
    });
  }

  async text(chunks, { complete = true } = {}) {
    if (!this.iteration) await this.beginIteration();
    const stream = async () => {
      for (const delta of chunks) {
        this.tokenIndex += 1;
        this.iterationText += delta;
        this.notify('chat.token', { delta, role: 'assistant', sequence: this.tokenIndex });
        this.event('text_delta', { delta, role: 'assistant', sequence: this.tokenIndex });
        await this.afterDelta();
      }
    };
    await this.streamPhase('text', { phase: { summary: 'Writing response' } }, stream, complete);
  }

  toolPhase(kind, callId, toolName, summary) {
    return {
      phase_id: `phase_${kind}_${this.streamId}_${callId}`, phase_kind: kind, iteration: this.iteration,
      tool_call_id: callId, tool_name: toolName, summary,
    };
  }

  async toolStart({ callId, name, input }) {
    if (!this.iteration) await this.beginIteration();
    await this.phase('started', this.toolPhase('tool_use', callId, name, `Running ${name}`), { callId });
    this.notify('tool.executing', { tool_name: name, tool_call_id: callId, tool_input: input });
    this.event('tool_execution_started', { tool_name: name, tool_input: input }, { callId });
    await this.settle();
  }

  async toolResult({ callId, name, input, output = 'ok', success = true, errorCode = '', metadata = null }) {
    await this.phase('completed', this.toolPhase('tool_use', callId, name, `Finished ${name}`), { callId });
    await this.phase('started', this.toolPhase('tool_result', callId, name, `Reading ${name} result`), { callId });
    const extra = {
      content_type: 'text', tool_input: input,
      ...(errorCode ? { error_code: errorCode } : {}), ...(metadata ? { metadata } : {}),
    };
    this.notify('tool.result', { tool_name: name, tool_call_id: callId, success, output, ...extra });
    this.event(success ? 'tool_execution_completed' : 'tool_execution_failed',
      { tool_name: name, success, tool_output_summary: output, ...extra }, { callId });
    await this.settle();
    await this.phase('completed', this.toolPhase('tool_result', callId, name, `Recorded ${name} result`), { callId });
  }

  async tool(call) {
    await this.toolStart(call);
    await this.toolResult(call);
  }

  // The answered value, or the pause object when the decision was parked. `answer` runs once the
  // page shows the card.
  async approval({ callId, name, input, answer, params = {} }) {
    if (!this.iteration) await this.beginIteration();
    const reason = `Tool policy requires approval: built-in default for ${name}`;
    const phase = {
      phase_id: `phase_approval_wait_${this.streamId}_${callId}`, phase_kind: 'approval_wait', iteration: 0,
      tool_call_id: callId, tool_name: name,
    };
    const eventOptions = { callId, turnId: this.streamId };
    await this.phase('started', { ...phase, summary: reason }, eventOptions);
    this.event('tool_approval_requested', { approval_state: 'pending', tool_name: name, summary: reason }, eventOptions);
    const waiting = this.options.onApprovalRequest({
      request_id: this.streamId, trace_id: this.params.trace_id, session_id: this.params.session_id,
      tool_name: name, reason, tool_input: input, mode: 'assist', tool_call_id: callId,
      policy_decision_id: `policy_${callId}`, policy_scope: 'Workspace files',
      policy_consequence: 'May change data or run code outside this reply.', ...params,
    });
    await this.hooks.until(() => this.hooks.pendingApproval(callId), `the approval card of ${callId}`);
    await this.settle();
    const [result] = await Promise.all([waiting, answer()]);
    await this.settle();
    const approved = result === true || result?.approved === true;
    await this.phase('completed', { ...phase, summary: 'Approval resolved' }, eventOptions);
    this.event('tool_approval_resolved',
      { approval_state: approved ? 'approved' : 'denied', approved, tool_name: name }, eventOptions);
    await this.settle();
    return { approved, result, decision: String(result?.decision || ''), feedback: String(result?.feedback || '') };
  }

  // A denied call ends the turn.
  async denied(name) {
    this.notify('chat.error', {
      code: 'CMP-APPROVAL-REJECTED', message: `User rejected approval for ${name}`, retryable: false,
    });
    await this.settle();
    return { request_id: this.streamId, status: 'denied', terminal_subcode: 'user_explicit' };
  }

  // The engine failed: the error notification, then the rejected `chat.send`.
  async fail(message, { retryable = false } = {}) {
    const code = 'CMP-LOOP-0003';
    this.notify('chat.error', { code, message, retryable });
    await this.settle();
    const error = new Error(message);
    error.rpc = { code: -32602, message, data: { code, retryable } };
    throw annotateSidecarError(error, { errorCode: code, category: 'rpc', retryable });
  }

  async electronTool({ callId, name, input, answer, params = {} }) {
    await this.toolStart({ callId, name, input });
    const waiting = this.options.onElectronToolRequest({
      request_id: this.streamId, trace_id: this.params.trace_id, session_id: this.params.session_id,
      tool_call_id: callId, tool_name: name, arguments: input, plan_mode: false, read_only: false,
      plan_decision: '', plan_feedback: '', ...params,
    });
    if (answer) {
      await this.hooks.until(() => this.hooks.pendingQuestion(callId), `the question of ${callId}`);
      await this.settle();
      await Promise.all([waiting, answer()]);
    }
    const result = await waiting;
    await this.toolResult({
      callId, name, input, output: result.output, success: result.success,
      errorCode: result.error_code || '', metadata: result.metadata,
    });
    return result;
  }

  async reset(reason) {
    this.notify('chat.stream_reset', { reason });
    this.event('status_part', { status_text: 'stream_reset', event: 'stream_reset', reason });
    await this.settle();
  }

  // The engine dropped the reply mid-stream: the same step starts over with a fresh stream state.
  async providerRetry() {
    await this.reset('provider_retry');
    this.phaseOrdinal = 0;
    this.tokenIndex = 0;
    this.iterationText = '';
  }

  async compacted() {
    this.notify('context.compaction_started', { phase: 'mid_turn', tokens_before: 24_000, message_count: 12 });
    await this.settle();
    this.notify('context.compacted', {
      strategy: 'full', tokens_before: 24_000, tokens_after: 6_000, phase: 'mid_turn', summary_status: 'created',
      input_complete: true, dropped_messages: 0, dropped_bytes: 0, summary_source_dropped_messages: 0, target_met: true,
    });
    this.event('status_part', {
      status_text: 'context_compacted', strategy: 'full', tokens_before: 24_000, tokens_after: 6_000,
      phase: 'mid_turn', summary_status: 'created', input_complete: true, reason_code: '', dropped_messages: 0, dropped_bytes: 0,
    });
    await this.settle();
  }

  // The model read the person's mid-turn messages at this step.
  async steerConsumed(itemIds) {
    this.notify('session.user_steer_consumed', { item_ids: itemIds, iteration: this.iteration });
    await this.settle();
  }

  async done() {
    const usage = {
      input_tokens: 1200, output_tokens: 40, total_tokens: 1240, provider: 'replay', model: 'replay-model', estimated: false,
      last_request_input_tokens: 1200, context_window: 32_768, context_used_tokens: 1200, context_used_source: 'provider',
    };
    this.event('text_part_completed', {
      text: this.iterationText, assistant_phase: 'final_answer', segment_id: `assistant_${this.streamId}_seg_0`,
      segment_group_index: 0, completion_source: 'model',
    });
    this.notify('chat.done', { usage, stop_reason: 'end_turn', model: 'replay-model', provider: 'replay' });
    this.event('turn_completed', { stop_reason: 'end_turn', model: 'replay-model', provider: 'replay' });
    await this.settle();
    return { request_id: this.streamId, status: 'completed', response_text: this.iterationText, completion_source: 'model' };
  }

  // Resolves when the person stops the turn, the way the transport rejects a cancelled request.
  untilStopped() {
    return new Promise((_resolve, reject) => {
      const stop = () => reject(this.client._createAbortError('chat.send', this.signal));
      if (this.signal.aborted) stop();
      else this.signal.addEventListener('abort', stop, { once: true });
    });
  }
}

/* A real SidecarClient whose process is absent: `initialize` is negotiated from INITIALIZE_ACK, and
 * `chat.send` runs the next queued turn script. */
async function createScriptedSidecar(hooks) {
  const client = new SidecarClient();
  const turns = [];
  client.process = {};
  client.connected = true;
  client.request = async () => ({ ...INITIALIZE_ACK });
  await client.initialize();
  client.dispose = () => {};
  client.chatSend = async (params, options) => {
    const script = turns.shift();
    if (!script) throw new Error('The scenario has no script for this turn.');
    await hooks.turnAccepted();
    return script(new TurnWire(client, params, options, hooks));
  };
  client.steers = [];
  client.notifyUserSteerArrived = (params) => { client.steers.push(params); return true; };
  return { client, queueTurn: (script) => turns.push(script) };
}

module.exports = { createScriptedSidecar };
