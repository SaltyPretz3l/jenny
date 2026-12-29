'use strict';

// Row 282: what the agent's `debug_read` tool may see of the Workspace debugger.
//
// The reader sends the debugger nothing. A live `variables` request runs program code in every debugger
// Jenny uses (debugpy calls `__repr__` and properties; V8 runs an Error's `stack` getter and some Proxy
// traps), so the debug host keeps what the Debug tab itself loaded at this pause (`createPauseRecord`) and
// the reader answers from that. A record belongs to one pause: the host makes a new one at each stop and
// drops it when the program moves, so an answer that arrives late lands in a record nobody reads.
//
// Ids are `<pause>.<number>`: one from an earlier stop is refused, and a value's id works only after this
// reader gave it out. What the program holds is untrusted and may be secret: names that read as
// credentials hide their value, and every text is redacted before it is cut to size.

const { redactText } = require('./session-runtime/context-fork');
const { redactUrlCredentials } = require('./workspace-git-progress');
const { jsonBytes } = require('./workspace-lsp-mapping');
const { rootKey } = require('./workspace-project-environment');

const HIDDEN = '[hidden]';
const MAX_ITEMS = 100;
const MAX_LISTS = 60;
const MAX_SCOPES = 8;
const MAX_NAME = 200;
const MAX_VALUE = 500;
const MAX_RAW = 1500;
const MAX_TYPE = 100;
const MAX_FILE = 400;
const MAX_RESULT_BYTES = 32 * 1024;
const DEFAULT_FRAMES = 30;
const DEFAULT_VARIABLES = 50;

const MESSAGES = Object.freeze({
  unavailable: 'The debugger cannot be read here.',
  no_session: 'Nothing is being debugged in this project.',
  other_project: 'The debug session belongs to another project. This chat can only read its own project\'s session.',
  not_loaded: 'The Debug tab has not loaded this. Ask the user to select the frame or expand the value in the Debug tab, then read again.',
  stale_id: 'That id is from an earlier stop. Read the stack or the variables again.',
  unknown_id: 'That id was not given out for this stop. Use a frame_id from stack or an id from variables.',
});

// A copy of its own: a cut string would keep the whole text it was cut from alive for the pause.
const copied = (text) => Buffer.from(String(text ?? '').slice(0, MAX_RAW), 'utf16le').toString('utf16le');
const refuse = (status, message = MESSAGES[status]) => ({ status, message });

/** What the Debug tab loaded while the program stands at one stop; the oldest lists go first. */
function createPauseRecord({ pause, reason, description, threadId }) {
  const lists = new Map();
  let stack = null;
  let lastFrame = null;
  const keep = (key, items, view = (item) => item) => {
    lists.delete(key);
    lists.set(key, { total: items.length, items: items.slice(0, MAX_ITEMS).map(view) });
    if (lists.size > MAX_LISTS) lists.delete(lists.keys().next().value);
  };
  return {
    pause, reason, description, threadId,
    given: new Set(), // the variable references the reader handed out
    noteStack(thread, frames) { if (thread === threadId) stack = frames; },
    // Only the stopped thread's frames are read, so another thread's is never the default one.
    noteScopes(frameId, scopes) { keep(`f${frameId}`, scopes); if (stack?.some((frame) => frame.id === frameId)) lastFrame = frameId; },
    noteVariables(reference, variables) {
      keep(`v${reference}`, variables, (item) => ({ ...item, name: copied(item.name), value: copied(item.value), type: copied(item.type) }));
    },
    stack: () => stack,
    lastFrame: () => lastFrame,
    scopes: (frameId) => lists.get(`f${frameId}`) || null,
    variables: (reference) => lists.get(`v${reference}`) || null,
  };
}

// ---- text ---------------------------------------------------------------------------------

const SECRET_NAME = /passwd|password|passphrase|passcode|secret|credential|api[^a-z0-9]?key|(?:^|[^a-z])(?:(?:db|user)?pass|pwd|pw|dsn|bearer|auth|authorization|jwt|creds?|cookies?)(?![a-z])|tokens?(?![a-z])|(?:private|access|encryption|signing)[^a-z0-9]?key|session[^a-z0-9]?id(?![a-z])|connection[^a-z0-9]?string/u;
const EMPTY_VALUE = /^(?:|''|""|None|null|nil|nullptr|undefined|true|false|True|False)$/u;
const PLAIN_COUNT = /^\d{1,9}(?:\.\d+)?$/u;
// A named entry inside a value: `'key': `, `key=`, `'key' => ` or the pair `('key', `.
const ENTRY = /(?<![\w$-])(["']?)([A-Za-z_$][\w$-]{0,80})\1\s{0,4}(=>|[:=,])\s{0,4}/gu;
const CLOSING = { '{': '}', '[': ']', '(': ')', '<': '>' };

const wordsOf = (name) => name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();

function isSecret(name, value) {
  const words = wordsOf(name);
  if (!SECRET_NAME.test(words) || EMPTY_VALUE.test(value)) return false;
  return !(words.includes('token') && PLAIN_COUNT.test(value));
}

/** Where the value that starts at `from` ends: a string, a bracketed value or one word; an unfinished one ends with the text. */
function endOfValue(text, from) {
  const word = /(?:(?:bearer|basic|token)\s+)?[\w.]*/iuy;
  word.lastIndex = from;
  let at = from + word.exec(text)[0].length;
  let quote = '';
  const open = [];
  if (!(text[at] in CLOSING) && text[at] !== '"' && text[at] !== "'") {
    while (at < text.length && !/[\s,;)}\]]/u.test(text[at])) at += 1;
    return at;
  }
  for (; at < text.length; at += 1) {
    const char = text[at];
    if (char === '\\') at += 1;
    else if (quote) { if (char === quote) quote = ''; } else if (char === '"' || char === "'") quote = char;
    else if (char in CLOSING) open.push(CLOSING[char]);
    else if (char === open.at(-1)) open.pop();
    if (!quote && !open.length) return at + 1;
  }
  return text.length;
}

/** `{'db_password': 'x'}` under an innocent name: the value of each entry whose name reads as a credential. */
function maskEntries(text) {
  let out = '';
  let done = 0;
  ENTRY.lastIndex = 0;
  for (let match = ENTRY.exec(text); match; match = ENTRY.exec(text)) {
    const [, quote, name, separator] = match;
    const from = ENTRY.lastIndex;
    if ((separator === ',' && !quote) || !SECRET_NAME.test(wordsOf(name))) continue;
    const end = endOfValue(text, from);
    if (!isSecret(name, text.slice(from, end))) continue;
    out += text.slice(done, from) + HIDDEN;
    done = end;
    ENTRY.lastIndex = end;
  }
  return out + text.slice(done);
}

function redact(text) {
  // JSON held in a string has escaped quotes, which would hide `\"password\":\"...\"` from the rules.
  const unescaped = text.replace(/\\(["'])/gu, '$1');
  const clean = (value) => redactUrlCredentials(redactText(maskEntries(value)));
  // As it stands first: there an escaped quote does not end a string.
  const cleaned = clean(text);
  const again = clean(cleaned.replace(/\\(["'])/gu, '$1'));
  return again === unescaped ? text : again;
}

// One line, no control or invisible characters, redacted, then cut. MAX_RAW bounds what the rules run over.
function shown(value, max) {
  return redact(String(value ?? '').slice(0, MAX_RAW).replace(/[\p{Cc}\p{Cf}]/gu, ' ')).slice(0, max);
}

// ---- what the model reads -----------------------------------------------------------------

function frameView(record, frame) {
  return {
    frame_id: `${record.pause}.${frame.id}`,
    function: shown(frame.name, MAX_NAME),
    file: shown(frame.source.path || frame.source.name, MAX_FILE),
    line: frame.line,
    column: frame.column,
    ...(frame.source.path ? {} : { outside_project: true }),
    ...(record.scopes(frame.id) ? { variables_loaded: true } : {}),
  };
}

function variableView(record, item) {
  const name = String(item.name ?? '');
  const view = { name: shown(name, MAX_NAME), value: HIDDEN, type: shown(item.type, MAX_TYPE) };
  if (isSecret(name, String(item.value ?? ''))) return view;
  view.value = shown(item.value, MAX_VALUE);
  if (String(item.value ?? '').length > MAX_VALUE) view.value_truncated = true;
  const reference = item.variablesReference;
  if (reference > 0) {
    record.given.add(reference);
    view.id = `${record.pause}.${reference}`;
    if (record.variables(reference)) view.loaded = true;
  }
  return view;
}

function listView(record, list, limit) {
  const variables = list.items.slice(0, limit).map((item) => variableView(record, item));
  return { total: list.total, ...(variables.length < list.total ? { truncated: true } : {}), variables };
}

// The answer with `limit` entries a list, halved until it fits.
function fitted(build, limit) {
  for (let count = limit; ; count = Math.floor(count / 2)) {
    const payload = build(count);
    if (count <= 1 || jsonBytes(payload) <= MAX_RESULT_BYTES) return payload;
  }
}

/** The number in `<pause>.<number>`, or the refusal. */
function numberOf(record, id) {
  const [pause, number] = id.split('.').map(Number);
  if (pause !== record.pause) return { refusal: refuse('stale_id') };
  return { number };
}

function readStack(record, limit = DEFAULT_FRAMES) {
  const frames = record.stack();
  if (!frames) return refuse('not_loaded');
  return fitted((count) => ({
    status: 'paused', pause: record.pause, thread_id: record.threadId, total: frames.length,
    ...(count < frames.length ? { truncated: true } : {}),
    frames: frames.slice(0, count).map((frame) => frameView(record, frame)),
  }), limit);
}

function readFrame(record, frameId, limit) {
  let number = record.lastFrame();
  if (frameId) {
    const asked = numberOf(record, frameId);
    if (asked.refusal) return asked.refusal;
    if (!record.stack()?.some((frame) => frame.id === asked.number)) return refuse('unknown_id');
    number = asked.number;
  }
  const scopes = number === null ? null : record.scopes(number);
  if (!scopes) return refuse('not_loaded');
  return fitted((count) => ({
    status: 'paused', pause: record.pause, frame_id: `${record.pause}.${number}`,
    ...(scopes.total > MAX_SCOPES ? { scopes_omitted: scopes.total - MAX_SCOPES } : {}),
    scopes: scopes.items.slice(0, MAX_SCOPES).map((scope) => {
      const list = record.variables(scope.variablesReference);
      return { name: shown(scope.name, MAX_NAME), ...(list ? listView(record, list, count) : { loaded: false }) };
    }),
  }), limit);
}

function readValue(record, id, limit) {
  const asked = numberOf(record, id);
  if (asked.refusal) return asked.refusal;
  if (!record.given.has(asked.number)) return refuse('unknown_id');
  const list = record.variables(asked.number);
  if (!list) return refuse('not_loaded');
  return fitted((count) => ({ status: 'paused', pause: record.pause, id, ...listView(record, list, count) }), limit);
}

function readStatus(session) {
  const base = { status: session.state, debugger: session.kind };
  const { record } = session;
  if (!record) return base;
  return {
    ...base, pause: record.pause, reason: record.reason,
    ...(record.description ? { description: shown(record.description, MAX_VALUE) } : {}),
    thread_id: record.threadId, threads: [...new Set([record.threadId, ...session.threads])].filter(Number.isInteger).slice(0, MAX_ITEMS),
  };
}

/**
 * @param {object} deps
 * @param {{inspect: () => (object|null)}} deps.dap the debug host
 * @param {() => boolean} [deps.isEnabled] the debugger's and this reader's flags
 */
function createDebugReader({ dap, isEnabled = () => true, platform = process.platform }) {
  const owns = (session, root) => rootKey(root, platform) !== '' && rootKey(session.root, platform) === rootKey(root, platform);

  /** Whether a turn in this project is offered the tool: a debug session is alive for exactly this root. */
  function offered(root) {
    const session = isEnabled() ? dap.inspect() : null;
    return Boolean(session) && owns(session, root);
  }

  /** `{ status, ... }`; a refusal also has its one-sentence `message`. `args`: `{ action, frameId?, id?, limit? }`, already checked. */
  function read(root, { action, frameId, id, limit }) {
    if (!isEnabled()) return refuse('unavailable');
    const session = dap.inspect();
    if (!session) return action === 'status' ? { status: 'no_session' } : refuse('no_session');
    if (!owns(session, root)) return refuse('other_project');
    if (action === 'status') return readStatus(session);
    if (!session.record) return refuse('not_paused', `The program is not paused (${session.state}). Ask the user to pause it or set a breakpoint.`);
    if (action === 'stack') return readStack(session.record, limit);
    return id ? readValue(session.record, id, limit || DEFAULT_VARIABLES) : readFrame(session.record, frameId, limit || DEFAULT_VARIABLES);
  }

  return { offered, read };
}

module.exports = { HIDDEN, MAX_LISTS, MAX_RESULT_BYTES, createDebugReader, createPauseRecord };
