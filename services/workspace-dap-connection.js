'use strict';

// Row 224 C5: one Debug Adapter Protocol conversation, whatever carries it (a debug
// adapter behind the toolchain helper, or the in-process Node.js inspector adapter).
// Numbers Jenny's requests, matches each response to its request with a time limit, hands
// events on, and answers every request the adapter sends back with "not supported":
// Jenny runs no terminal or child session for an adapter.
//
// Everything the adapter sends is untrusted: a message that is not an object is ignored,
// and an adapter's error text is clipped before it is passed on.

const MAX_MESSAGE_CHARS = 300;
const MAX_PENDING = 256;

function codedError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clip(text) {
  const value = String(text ?? '').replace(/\s+/gu, ' ').trim();
  return value.length > MAX_MESSAGE_CHARS ? `${value.slice(0, MAX_MESSAGE_CHARS - 3)}...` : value;
}

/**
 * @param {object} deps
 * @param {(message: object) => (void|Promise<void>)} deps.send delivers one message to the adapter
 * @param {(event: object) => void} [deps.onEvent] each DAP event message
 * @param {number} [deps.timeoutMs] the default limit for a response
 */
function createDapConnection({ send, onEvent = () => {}, timeoutMs = 10000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let seq = 0;
  let closed = null;
  const pending = new Map();

  function deliver(message) {
    try {
      const sent = send(message);
      if (sent && typeof sent.then === 'function') sent.catch((error) => fail(message.seq, error));
    } catch (error) {
      fail(message.seq, error);
    }
  }

  function fail(requestSeq, error) {
    const entry = pending.get(requestSeq);
    if (!entry) return;
    pending.delete(requestSeq);
    clearTimer(entry.timer);
    const code = error?.code === 'unknown_session' ? 'closed' : error?.code === 'outside_container' ? 'outside_container' : 'send_failed';
    entry.reject(codedError(code, 'The debugger could not be reached.'));
  }

  /** Sends `command` and resolves with the response's body; rejects with `code` `request_failed`, `timeout`, `closed` or `busy`. */
  function request(command, args, { timeoutMs: limit = timeoutMs } = {}) {
    if (closed) return Promise.reject(codedError('closed', 'The debug session has ended.'));
    if (pending.size >= MAX_PENDING) return Promise.reject(codedError('busy', 'The debugger has too many questions waiting.'));
    seq += 1;
    const message = { seq, type: 'request', command };
    if (args !== undefined) message.arguments = args;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => {
        if (!pending.delete(message.seq)) return;
        reject(codedError('timeout', 'The debugger did not answer in time.'));
      }, limit);
      pending.set(message.seq, { command, resolve, reject, timer });
      deliver(message);
    });
  }

  function answerReverse(message) {
    if (closed) return;
    seq += 1;
    deliver({
      seq,
      type: 'response',
      request_seq: message.seq,
      command: typeof message.command === 'string' ? message.command : '',
      success: false,
      message: 'Jenny does not support this request.',
    });
  }

  /** One message from the adapter. */
  function receive(message) {
    if (closed || !isPlainObject(message)) return;
    if (message.type === 'response') {
      const entry = pending.get(message.request_seq);
      if (!entry) return;
      pending.delete(message.request_seq);
      clearTimer(entry.timer);
      if (message.success === true) {
        entry.resolve(isPlainObject(message.body) ? message.body : {});
      } else {
        const text = clip(message.message || message.body?.error?.format) || `The debugger could not do "${entry.command}".`;
        entry.reject(codedError('request_failed', text));
      }
      return;
    }
    if (message.type === 'event' && typeof message.event === 'string') {
      onEvent(message);
      return;
    }
    if (message.type === 'request' && Number.isInteger(message.seq)) answerReverse(message);
  }

  /** Ends the conversation: every waiting request is rejected with `closed`. */
  function close() {
    if (closed) return;
    closed = true;
    for (const [, entry] of pending) {
      clearTimer(entry.timer);
      entry.reject(codedError('closed', 'The debug session has ended.'));
    }
    pending.clear();
  }

  return { request, receive, close, isClosed: () => Boolean(closed), pendingCount: () => pending.size };
}

module.exports = { createDapConnection, clip };
