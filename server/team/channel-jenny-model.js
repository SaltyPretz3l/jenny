'use strict';

// One model request of an @Jenny channel reply (row 223 Phase 3), run as a job on an active pool lease the way the
// team engine routes run one (engine-routes.js), never through the loopback gateway: the host builds the body, the
// scheduler hands it to the serving node, and the node's streamed bytes come back here.
//
// The node's output is untrusted model output. It is parsed as OpenAI chat-completion SSE frames and kept within
// fixed bounds: at most MAX_STREAM_BYTES of stream, the reply text within the chat text bound, at most
// MAX_TOOL_CALLS tool calls a request with arguments of at most MAX_ARGUMENT_CHARS each. Anything past a bound
// fails the request (`team_jenny_failed`), never truncates silently into a tool call. Reasoning deltas are ignored,
// and a reply that opens with a `<think>` block has it removed. Nothing here logs: no text, name or path leaves.

const { canonicalChatBody } = require('./engine-request-fields');
const { fitThinking } = require('./pool-gateway');
const { LIMITS } = require('./collab-contract');

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_TOOL_CALLS = 8;
const MAX_ARGUMENT_CHARS = 16 * 1024;
const MAX_TEXT_CHARS = LIMITS.JENNY_REPLY_MAX_CHARS * 2;
const MAX_TOKENS = 4096;
const THINK_BLOCK = /^\s*<think>[\s\S]*?<\/think>\s*/u;
const THINK_OPEN = /^\s*<think>/u;
const THINK_CLOSE = '</think>';
// Where the text a person may see starts, given the text so far and what was known after the previous delta (`from`:
// null while the start is undecided, -1 inside a leading think block, else the offset). A leading think block is never
// shown, also while it is still open or while its opening tag is still arriving. Each delta costs only its own length:
// the close tag is looked for in the new part (and the seven characters before it).
function visibleFrom(text, from, before) {
  if (from === null) {
    const head = text.trimStart();
    if (head.startsWith('<think>')) from = -1;
    else return head.length < '<think>'.length && '<think>'.startsWith(head) ? null : 0;
  }
  if (from !== -1) return from;
  const at = text.indexOf(THINK_CLOSE, Math.max(0, before - THINK_CLOSE.length));
  if (at < 0) return -1;
  let end = at + THINK_CLOSE.length;
  while (end < text.length && /\s/u.test(text[end])) end += 1;
  return end;
}

const failed = (reason) => ({ ok: false, reason });

// The parser's state for one stream: text so far, tool calls by index, a partial line and the byte count.
function createStreamParser({ onText = null } = {}) {
  const state = { text: '', calls: new Map(), carry: '', bytes: 0, done: false, error: null, from: null };
  const decoder = new TextDecoder('utf-8');

  function onFrame(frame) {
    if (frame === '[DONE]') { state.done = true; return; }
    let value;
    try { value = JSON.parse(frame); } catch { return; } // a malformed frame is skipped, as an engine's comment is
    if (value?.error) { state.error = 'team_jenny_failed'; return; }
    const delta = Array.isArray(value?.choices) ? value.choices[0]?.delta : null;
    if (!delta || typeof delta !== 'object') return;
    if (typeof delta.content === 'string' && delta.content) {
      if (state.text.length + delta.content.length > MAX_TEXT_CHARS) { state.error = 'team_jenny_failed'; return; }
      const before = state.text.length;
      state.text += delta.content;
      state.from = visibleFrom(state.text, state.from, before);
      if (onText) onText(state.from === null || state.from < 0 ? '' : state.text.slice(state.from));
    }
    if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) addCall(call);
  }

  function addCall(call) {
    const index = Number.isSafeInteger(call?.index) ? call.index : 0;
    if (index < 0 || index >= MAX_TOOL_CALLS) { state.error = 'team_jenny_failed'; return; }
    const held = state.calls.get(index) || { id: '', name: '', arguments: '' };
    if (typeof call.id === 'string' && call.id) held.id = call.id.slice(0, 128);
    const fn = call.function && typeof call.function === 'object' ? call.function : {};
    if (typeof fn.name === 'string' && fn.name) held.name = fn.name.slice(0, 64);
    if (typeof fn.arguments === 'string') {
      if (held.arguments.length + fn.arguments.length > MAX_ARGUMENT_CHARS) { state.error = 'team_jenny_failed'; return; }
      held.arguments += fn.arguments;
    }
    state.calls.set(index, held);
  }

  function push(bytes) {
    if (state.error || state.done) return;
    state.bytes += bytes.length;
    if (state.bytes > MAX_STREAM_BYTES) { state.error = 'team_jenny_failed'; return; }
    const lines = (state.carry + decoder.decode(bytes, { stream: true })).split(/\r?\n/u);
    state.carry = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data:')) onFrame(line.slice(5).trim());
      if (state.error || state.done) return;
    }
  }

  function finish() {
    if (!state.error && !state.done && state.carry.startsWith('data:')) onFrame(state.carry.slice(5).trim());
    const toolCalls = [...state.calls.entries()].sort(([a], [b]) => a - b).map(([, call], at) => ({
      id: call.id || `call_${at}`, name: call.name, arguments: call.arguments,
    }));
    // The finished text: a closed leading think block is cut; one never closed is all thinking, so no reply.
    const finished = THINK_BLOCK.test(state.text) ? state.text.replace(THINK_BLOCK, '') : THINK_OPEN.test(state.text) ? '' : state.text;
    return { text: finished, toolCalls, error: state.error };
  }

  return { push, finish, error: () => state.error };
}

// The request body the node reads: rebuilt through the team engine's allowlist, sized for the leased model. `effort`
// (a channel's saved thinking effort, or null) rides as `reasoning_effort`; a leased model that does not think drops it.
function requestBody(lease, { messages, tools, maxTokens = MAX_TOKENS, effort = null }) {
  const raw = { messages, stream: true, max_tokens: Math.min(MAX_TOKENS, maxTokens), ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
    ...(typeof effort === 'string' && effort ? { reasoning_effort: effort } : {}) };
  const checked = canonicalChatBody(raw);
  if (!checked.ok) return null;
  const body = checked.body;
  fitThinking(body, lease.model_info || { vision: false, thinking: false });
  body.model = lease.model;
  return body;
}

/**
 * Runs one request on `lease` through `scheduler` (createJob, watchJob, cancelJob). `onText(text)` sees the reply so
 * far; `effort` is the thinking effort to ask for (null: the model's own). Resolves { ok: true, text, toolCalls } or { ok: false, reason }; never rejects. An abort of `signal` cancels
 * the job and resolves `cancelled`.
 */
function runModelRequest({ scheduler, lease, messages, tools = [], signal = null, onText = null, maxTokens = MAX_TOKENS, effort = null }) {
  const body = requestBody(lease, { messages, tools, maxTokens, effort });
  if (!body) return Promise.resolve(failed('team_jenny_failed'));
  if (signal?.aborted) return Promise.resolve(failed('cancelled'));
  const created = scheduler.createJob(lease.lease_id, { requestBytes: Buffer.from(JSON.stringify(body)), stream: true });
  if (!created?.ok) return Promise.resolve(failed(String(created?.error?.reason || 'team_pool_unavailable')));
  const jobId = created.job.job_id;
  const parser = createStreamParser({ onText });
  return new Promise((resolve) => {
    let settled = false;
    let unwatch = null;
    const onAbort = () => { scheduler.cancelJob(jobId); settle(failed('cancelled')); };
    function settle(answer) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      try { unwatch?.(); } catch { /* the scheduler is gone */ }
      resolve(answer);
    }
    unwatch = scheduler.watchJob(jobId, (event) => {
      if (settled) return;
      if (event.type === 'data') {
        parser.push(event.bytes);
        const reason = parser.error();
        if (reason) { scheduler.cancelJob(jobId); settle(failed(reason)); }
        return;
      }
      if (event.state !== 'done') { settle(failed(String(event.reason || 'team_jenny_failed'))); return; }
      const out = parser.finish();
      settle(out.error ? failed(out.error) : { ok: true, text: out.text, toolCalls: out.toolCalls });
    });
    if (!unwatch) { scheduler.cancelJob(jobId); settle(failed('team_pool_unavailable')); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

module.exports = { MAX_ARGUMENT_CHARS, MAX_STREAM_BYTES, MAX_TOOL_CALLS, createStreamParser, runModelRequest };
