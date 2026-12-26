'use strict';

/* services/workspace-git-progress.js - live progress for the Git panel's long steps (row 269):
 * a commit's hooks, fetch, pull and push.
 *
 *   createGitProgressReader   turns the raw output of a running git into bounded updates:
 *                             the latest line, new log lines, a real count or percentage
 *   createGitOperationRegistry  one AbortController per renderer-made operation id, so the
 *                             panel can stop a step; every update carries that id
 *
 * Output is untrusted text: control and ANSI sequences are removed, tokens and URL
 * credentials are masked, and lines, history and update rate are all bounded. */

const { maskTokensInText } = require('./backend/sanitize-spawn-env');

const MAX_LINE_CHARS = 200;
const MAX_PENDING_LINES = 40;
const MAX_PARTIAL_CHARS = 4096;
const MIN_UPDATE_INTERVAL_MS = 250;
const OPERATION_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]|\p{Cf}/gu; // \p{Cf}: characters that hide or reorder text (JB-352)
// "RUN [7/50] name", "[1/3] Resolving packages": a hook's own count.
const COUNT_RE = /\[\s*(\d{1,5})\s*\/\s*(\d{1,5})\s*\]/;
// Git's own meter: "Writing objects:  45% (14/31)".
const PERCENT_RE = /^(?:remote:\s*)?[A-Z][A-Za-z ]{2,40}:\s+(\d{1,3})% \(\d+\/\d+\)/;

function redactUrlCredentials(text) {
  // Up to the LAST "@" before the path: a password may hold an unescaped one.
  return String(text == null ? '' : text)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]+@/gi, '$1')
    .replace(/([?&][\w-]*(?:token|key|secret|password)[\w-]*=)[^\s&'"]+/gi, '$1***');
}

function cleanLine(value) {
  // Cut first: only 200 characters are shown, and the masks are slow on one endless line.
  const text = redactUrlCredentials(maskTokensInText(String(value).slice(0, MAX_LINE_CHARS * 10).replace(ANSI_RE, '').replace(CONTROL_RE, ''))).trimEnd();
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS - 1)}…` : text;
}

// "check_no_utf8_bom.py" -> "no utf8 bom"; a label of several words stays as printed.
function stepLabel(line, match) {
  const after = line.slice(match.index + match[0].length).trim();
  const label = after || line.slice(0, match.index).trim();
  if (!label || /\s/.test(label)) return label;
  const name = label.split(/[\\/]/).pop().replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/^check[_-]/, '').replace(/[_-]+/g, ' ').trim();
  return name || label;
}

function readMeter(line) {
  const count = COUNT_RE.exec(line);
  if (count) {
    const step = Number(count[1]);
    const total = Number(count[2]);
    if (total >= 2 && step >= 1 && step <= total) return { step, total, label: stepLabel(line, count), percent: null };
  }
  const percent = PERCENT_RE.exec(line);
  return percent && Number(percent[1]) <= 100 ? { step: null, total: null, label: '', percent: Number(percent[1]) } : null;
}

function createGitProgressReader({
  onUpdate, now = () => Date.now(), setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  const partial = new Map();
  let state = { line: '', step: null, total: null, label: '', percent: null };
  let pending = [];
  let changed = false;
  let lastSentAt = -Infinity;
  let timer = null;

  function send() {
    if (timer !== null) clearTimeoutImpl(timer);
    timer = null;
    if (!changed) return;
    changed = false;
    lastSentAt = now();
    const lines = pending;
    pending = [];
    onUpdate({ ...state, lines });
  }

  function schedule() {
    const wait = lastSentAt + MIN_UPDATE_INTERVAL_MS - now();
    if (wait <= 0) send();
    else if (timer === null) {
      timer = setTimeoutImpl(send, wait);
      timer?.unref?.();
    }
  }

  function take(raw, finished) {
    const line = cleanLine(raw);
    if (!line.trim()) return;
    const meter = readMeter(line);
    state = { ...state, line: line.trim(), ...(meter || {}) };
    // A meter that redraws one line ("\r") is not worth a log line per redraw.
    if (finished) {
      pending.push(line);
      if (pending.length > MAX_PENDING_LINES) pending.shift();
    }
    changed = true;
  }

  return {
    push(chunk, stream = 'stdout') {
      const text = `${partial.get(stream) || ''}${String(chunk == null ? '' : chunk)}`;
      // A trailing "\r" may be the first half of a "\r\n" cut in two: keep it for the next chunk.
      const cut = text.endsWith('\r') ? text.length - 1 : text.length;
      const parts = text.slice(0, cut).split(/(\r\n|\n|\r)/);
      const rest = parts.pop() + text.slice(cut);
      for (let index = 0; index < parts.length; index += 2) take(parts[index], parts[index + 1] !== '\r');
      partial.set(stream, rest.slice(-MAX_PARTIAL_CHARS));
      if (changed) schedule();
    },
    // The last words, sent whatever the rate limit says.
    finish() {
      for (const rest of partial.values()) if (rest) take(rest, true);
      partial.clear();
      send();
    },
  };
}

function createGitOperationRegistry({ emit = () => {} } = {}) {
  const active = new Map();

  function refused(op, reason) {
    return { ok: false, available: true, isRepo: true, op, reason };
  }

  /* Run `start({ signal, onOutput, onPhase })` as the operation `operationId`. A caller
   * without an id gets no progress and no cancel; a malformed or running id is refused. */
  async function run(op, operationId, start) {
    if (operationId === undefined || operationId === null) return start({});
    if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId)) return refused(op, 'operation_id_invalid');
    if (active.has(operationId)) return refused(op, 'operation_id_in_use');
    const controller = new AbortController();
    active.set(operationId, controller);
    let phase = 'running';
    const send = (update) => emit({ operationId, op, phase, ...update });
    const reader = createGitProgressReader({ onUpdate: send });
    try {
      return await start({
        signal: controller.signal,
        onOutput: (text, stream) => reader.push(text, stream),
        onPhase: (next) => { phase = next; send({}); },
      });
    } finally {
      reader.finish();
      active.delete(operationId);
    }
  }

  function cancel({ operationId } = {}) {
    const controller = active.get(operationId);
    controller?.abort();
    return { ok: true, cancelled: Boolean(controller) };
  }

  return { run, cancel };
}

module.exports = {
  createGitOperationRegistry,
  createGitProgressReader,
  redactUrlCredentials,
};
