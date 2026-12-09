'use strict';

// A small Debug Adapter Protocol adapter for Node.js programs, built on Node's own
// inspector (the Chrome DevTools Protocol over a local WebSocket). It runs in process:
// the host sends DAP requests to handle() and gets responses and events through send().
// The adapter never starts Node itself. The host does that (startProgram) and reports the
// inspector address, the program's output and its exit back through the methods below.
// Everything that comes from the inspector or the program is untrusted data.

const {
  MAX_NAME, SCOPE_NAMES, clip, isPlainObject, renderRemote, sourceFor, breakpointLocation, createStderrFilter,
} = require('./workspace-dap-node-format');

const THREAD_ID = 1;
const MAX_FRAMES = 200;
const MAX_VARIABLES = 500;
const MAX_REFS = 20000;
const MAX_SCRIPTS = 20000;
const MAX_PENDING_CDP = 1000;
const MAX_BREAKPOINTS_PER_FILE = 1000;
const MAX_EXPRESSION = 10000;
const MAX_ERROR_TEXT = 500;
const DEFAULT_TIMEOUTS = { inspector: 10000, cdp: 10000, lostGrace: 300 };
const INSPECTOR_ID = /^[0-9a-f-]{36}$/i;
const MSG = {
  ended: 'The program ended before the debugger attached.',
  lost: 'The debugger lost its connection to Node.',
  notPaused: 'The program is not paused.',
  alreadyPaused: 'The program is already paused.',
  staleFrame: 'That frame is no longer valid.',
  staleRef: 'That variable reference is no longer valid.',
  movedOn: 'The program moved on before the answer arrived.',
};

class DapError extends Error {}
const fail = (message) => new DapError(message);
const noop = () => {};
function createNodeInspectorAdapter(options = {}) {
  const { send, startProgram, stopProgram, WebSocketImpl = globalThis.WebSocket, platform = process.platform } = options;
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts || {}) };
  const windows = platform === 'win32';

  let seq = 1;
  let disposed = false;
  let launched = false;
  let launchFailed = false;
  let connected = false;
  let configured = false;
  let stopOnEntry = false;
  let state = 'idle'; // idle | launching | paused | running | ended
  let inspectorInfo = null;
  let inspectorWait = null;
  let launchPause = null;
  let openWait = null;
  let programEnded = false;
  let exitedSent = false;
  let terminatedSent = false;
  let disconnecting = false;
  let deferredExit = null;
  let lostTimer = null;
  let ws = null;
  let selfResume = false;
  let nextStopReason = null;
  let mainContextId = null;
  let nextCdpId = 1;
  let nextId = 1;
  let pauseGeneration = 0;
  let callFrames = [];
  let frameIds = [];
  const pending = new Map();
  const waits = new Set();
  const refs = new Map(); // frame and object references of the current pause only
  const scripts = new Map(); // scriptId -> url
  const fileBreakpoints = new Map(); // path -> CDP breakpoint ids

  // ---- messages out ----------------------------------------------------------------

  function out(message) {
    if (disposed) return;
    try { send({ seq, ...message }); } catch (_error) { /* a failing sink must not break the adapter */ }
    seq += 1;
  }
  const emit = (event, body) => out({ type: 'event', event, ...(body === undefined ? {} : { body }) });
  const emitOutput = (category, output) => { if (output) emit('output', { category, output }); };

  function emitTerminated() {
    stderr.flush();
    if (terminatedSent) return;
    terminatedSent = true;
    emit('terminated');
  }

  // ---- waits and CDP ---------------------------------------------------------------

  function makeWait(ms, message) {
    let entry = null;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waits.delete(entry); reject(fail(message)); }, ms);
      entry = {
        timer,
        resolve: (value) => { clearTimeout(timer); waits.delete(entry); resolve(value); },
        reject: (error) => { clearTimeout(timer); waits.delete(entry); reject(error); },
      };
      waits.add(entry);
    });
    promise.catch(noop);
    return { promise, resolve: entry.resolve, reject: entry.reject };
  }

  function rejectWaits(error) { for (const entry of [...waits]) entry.reject(error); }

  function rejectPending(error) {
    for (const [id, call] of [...pending]) {
      clearTimeout(call.timer);
      pending.delete(id);
      call.reject(error);
    }
  }

  function cdp(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!ws || pending.size >= MAX_PENDING_CDP) { reject(fail('The debugger is not connected.')); return; }
      const id = nextCdpId;
      nextCdpId += 1;
      const timer = setTimeout(() => { pending.delete(id); reject(fail('Node did not answer the debugger.')); }, timeouts.cdp);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (_error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(fail('The debugger is not connected.'));
      }
    });
  }

  function closeSocket() {
    const socket = ws;
    ws = null;
    if (!socket) return;
    try { socket.close(); } catch (_error) { /* already closing */ }
  }

  function onSocketMessage(socket, event) {
    if (socket !== ws || disposed) return;
    const data = event && event.data;
    if (typeof data !== 'string') return;
    let message;
    try { message = JSON.parse(data); } catch (_error) { return; }
    if (!isPlainObject(message)) return;
    if (typeof message.id === 'number') {
      const call = pending.get(message.id);
      if (!call) return;
      clearTimeout(call.timer);
      pending.delete(message.id);
      if (message.error) call.reject(fail('The debugger request failed.'));
      else call.resolve(isPlainObject(message.result) ? message.result : {});
    } else if (typeof message.method === 'string') {
      onCdpEvent(message.method, isPlainObject(message.params) ? message.params : {});
    }
  }

  function onSocketGone(socket) {
    if (socket !== ws || disposed) return;
    ws = null;
    rejectPending(fail(MSG.lost));
    if (!connected) { rejectWaits(fail('Could not connect to the Node debugger.')); return; }
    // The socket often closes a moment before the host sees the program exit; give the
    // exit time to arrive before calling it a lost connection.
    clearTimeout(lostTimer);
    lostTimer = setTimeout(() => {
      if (programEnded || terminatedSent || disposed) return;
      emitOutput('console', MSG.lost);
      emitTerminated();
    }, timeouts.lostGrace);
  }

  function openSocket(url) {
    return new Promise((resolve, reject) => {
      openWait = makeWait(timeouts.cdp, 'Node did not accept the debugger connection.');
      openWait.promise.then(resolve, reject);
      let socket;
      try { socket = new WebSocketImpl(url); } catch (_error) { openWait.reject(fail('Could not connect to the Node debugger.')); return; }
      ws = socket;
      const handlers = {
        open: () => { if (socket === ws) openWait.resolve(); },
        message: (event) => onSocketMessage(socket, event),
        error: () => onSocketGone(socket),
        close: () => onSocketGone(socket),
      };
      if (typeof socket.addEventListener === 'function') {
        for (const [name, handler] of Object.entries(handlers)) socket.addEventListener(name, handler);
      } else {
        for (const [name, handler] of Object.entries(handlers)) socket[`on${name}`] = handler;
      }
    });
  }

  // ---- inspector events ------------------------------------------------------------

  function onCdpEvent(method, params) {
    if (method === 'Debugger.scriptParsed') {
      if (typeof params.scriptId !== 'string' || typeof params.url !== 'string' || !params.url) return;
      if (scripts.size >= MAX_SCRIPTS && !scripts.has(params.scriptId)) scripts.delete(scripts.keys().next().value);
      scripts.set(params.scriptId, params.url);
    } else if (method === 'Debugger.paused') {
      onPaused(params);
    } else if (method === 'Debugger.resumed') {
      onResumed();
    } else if (method === 'Runtime.executionContextCreated') {
      const id = params.context && params.context.id;
      if (mainContextId === null && Number.isInteger(id)) mainContextId = id;
    } else if (method === 'Runtime.executionContextDestroyed') {
      // The main script has finished: Node waits for the debugger to let go before it exits.
      if (mainContextId !== null && params.executionContextId === mainContextId) closeSocket();
    }
  }

  function resetPause() {
    refs.clear();
    callFrames = [];
    frameIds = [];
    pauseGeneration += 1;
  }

  function onPaused(params) {
    resetPause();
    selfResume = false;
    callFrames = Array.isArray(params.callFrames) ? params.callFrames.filter(isPlainObject).slice(0, MAX_FRAMES) : [];
    frameIds = callFrames.map((frame) => allocRef({ kind: 'frame', frame }));
    state = 'paused';
    if (launchPause) {
      const wait = launchPause;
      launchPause = null;
      wait.resolve();
      return;
    }
    let reason = 'pause';
    if (Array.isArray(params.hitBreakpoints) && params.hitBreakpoints.length > 0) reason = 'breakpoint';
    else if (params.reason === 'exception' || params.reason === 'promiseRejection') reason = 'exception';
    else if (nextStopReason === 'step') reason = 'step';
    nextStopReason = null;
    emit('stopped', { reason, threadId: THREAD_ID, allThreadsStopped: true });
  }

  function onResumed() {
    if (selfResume) { selfResume = false; return; }
    if (state !== 'paused') return;
    resetPause();
    state = 'running';
    emit('continued', { threadId: THREAD_ID, allThreadsContinued: true });
  }

  // ---- references and value rendering ---------------------------------------------

  function allocRef(entry) {
    if (refs.size >= MAX_REFS) throw fail('Too many variables are open at once.');
    const id = nextId;
    nextId += 1;
    refs.set(id, entry);
    return id;
  }

  function render(remote) {
    return renderRemote(remote, (objectId) => allocRef({ kind: 'object', objectId }));
  }

  // ---- program output --------------------------------------------------------------

  const stderr = createStderrFilter((text) => emitOutput('stderr', text));

  function finishExit(code) {
    stderr.flush();
    if (!exitedSent) {
      exitedSent = true;
      emit('exited', { exitCode: Number.isInteger(code) ? code : 0 });
    }
    emitTerminated();
  }

  // ---- requests --------------------------------------------------------------------

  async function abortLaunch() {
    launchFailed = true;
    state = 'ended';
    rejectWaits(fail('The launch was cancelled.'));
    rejectPending(fail('The launch was cancelled.'));
    closeSocket();
    try { await stopProgram(); } catch (_error) { /* the launch error is the useful one */ }
  }

  function debuggerUrl(info) {
    const valid = isPlainObject(info) && Number.isInteger(info.port) && info.port >= 1 && info.port <= 65535
      && typeof info.id === 'string' && INSPECTOR_ID.test(info.id);
    if (!valid) throw fail('Node reported an invalid debugger address.');
    return `ws://127.0.0.1:${info.port}/${info.id}`;
  }

  async function awaitInspector() {
    if (programEnded) throw fail(MSG.ended);
    if (inspectorInfo) return inspectorInfo;
    inspectorWait = makeWait(timeouts.inspector, 'Node did not start its debugger.');
    try { return await inspectorWait.promise; } finally { inspectorWait = null; }
  }

  async function runLaunch(args) {
    const program = args.program;
    if (typeof program !== 'string' || !program || program.length > MAX_NAME) throw fail('The program to debug is missing.');
    const spec = {
      program,
      args: Array.isArray(args.args) ? args.args.filter((a) => typeof a === 'string') : [],
      cwd: typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined,
      env: isPlainObject(args.env) ? args.env : undefined,
    };
    stopOnEntry = args.stopOnEntry === true;
    state = 'launching';
    try { await startProgram(spec); } catch (_error) { throw fail('The program could not be started.'); }
    const url = debuggerUrl(await awaitInspector());
    await openSocket(url);
    const firstPause = makeWait(timeouts.cdp, 'Node did not stop at the start of the program.');
    launchPause = firstPause;
    await cdp('Runtime.enable');
    await cdp('Debugger.enable');
    await cdp('Runtime.runIfWaitingForDebugger');
    await firstPause.promise;
    connected = true;
    emit('initialized');
  }

  async function launch(args) {
    if (launched) throw fail('The program was already launched.');
    launched = true;
    try { await runLaunch(args); } catch (error) { await abortLaunch(); throw error; }
  }

  async function setBreakpoints(args) {
    const filePath = isPlainObject(args.source) ? args.source.path : null;
    if (typeof filePath !== 'string' || !filePath || filePath.length > MAX_NAME) throw fail('The breakpoint file is missing.');
    const wanted = Array.isArray(args.breakpoints) ? args.breakpoints : [];
    if (wanted.length > MAX_BREAKPOINTS_PER_FILE) throw fail('Too many breakpoints in one file.');
    const location = breakpointLocation(filePath, windows);
    for (const id of fileBreakpoints.get(filePath) || []) await cdp('Debugger.removeBreakpoint', { breakpointId: id }).catch(noop);
    const ids = [];
    fileBreakpoints.set(filePath, ids);
    const breakpoints = [];
    for (const wish of wanted) {
      const line = isPlainObject(wish) ? wish.line : null;
      const id = nextId;
      nextId += 1;
      if (!Number.isInteger(line) || line < 1) { breakpoints.push({ id, verified: false, line: Number.isInteger(line) ? line : 0 }); continue; }
      const params = { lineNumber: line - 1, columnNumber: 0, ...location };
      if (typeof wish.condition === 'string' && wish.condition) {
        if (wish.condition.length > MAX_EXPRESSION) throw fail('The breakpoint condition is too long.');
        params.condition = wish.condition;
      }
      const result = await cdp('Debugger.setBreakpointByUrl', params);
      if (typeof result.breakpointId === 'string') ids.push(result.breakpointId);
      const first = Array.isArray(result.locations) ? result.locations[0] : null;
      const verified = isPlainObject(first) && Number.isInteger(first.lineNumber);
      breakpoints.push({ id, verified, line: verified ? first.lineNumber + 1 : line });
    }
    return { breakpoints };
  }

  function requirePaused() {
    if (!connected || state !== 'paused') throw fail(MSG.notPaused);
  }

  async function resumeWith(method, stopReason) {
    requirePaused();
    resetPause();
    state = 'running';
    selfResume = true;
    nextStopReason = stopReason;
    try { await cdp(method); } catch (error) { selfResume = false; throw error; }
  }

  async function pauseProgram() {
    if (!connected || state === 'paused') throw fail(MSG.alreadyPaused);
    if (state !== 'running') throw fail('The program is not running.');
    nextStopReason = 'pause';
    try { await cdp('Debugger.pause'); } catch (error) { nextStopReason = null; throw error; }
    return {};
  }

  function stackTrace(args) {
    requirePaused();
    const start = Number.isInteger(args.startFrame) && args.startFrame > 0 ? args.startFrame : 0;
    const levels = Number.isInteger(args.levels) && args.levels > 0 ? Math.min(args.levels, MAX_FRAMES) : MAX_FRAMES;
    const stackFrames = callFrames.slice(start, start + levels).map((frame, offset) => {
      const location = isPlainObject(frame.location) ? frame.location : {};
      const url = scripts.get(location.scriptId) || (typeof frame.url === 'string' ? frame.url : '');
      return {
        id: frameIds[start + offset],
        name: typeof frame.functionName === 'string' && frame.functionName ? clip(frame.functionName, MAX_NAME) : '(anonymous)',
        line: (Number.isInteger(location.lineNumber) ? location.lineNumber : 0) + 1,
        column: (Number.isInteger(location.columnNumber) ? location.columnNumber : 0) + 1,
        source: sourceFor(url, windows),
      };
    });
    return { stackFrames, totalFrames: callFrames.length };
  }

  function scopes(args) {
    requirePaused();
    const entry = refs.get(args.frameId);
    if (!entry || entry.kind !== 'frame') throw fail(MSG.staleFrame);
    const chain = Array.isArray(entry.frame.scopeChain) ? entry.frame.scopeChain : [];
    const list = [];
    for (const scope of chain) {
      const objectId = isPlainObject(scope) && isPlainObject(scope.object) ? scope.object.objectId : null;
      if (typeof objectId !== 'string' || !objectId) continue;
      list.push({
        name: SCOPE_NAMES[scope.type] || 'Scope',
        variablesReference: allocRef({ kind: 'object', objectId }),
        expensive: scope.type === 'global',
      });
    }
    return { scopes: list };
  }

  async function variables(args) {
    const entry = refs.get(args.variablesReference);
    if (!entry || entry.kind !== 'object') throw fail(MSG.staleRef);
    const generation = pauseGeneration;
    const result = await cdp('Runtime.getProperties', { objectId: entry.objectId, ownProperties: true });
    if (generation !== pauseGeneration) throw fail(MSG.movedOn);
    const list = [];
    for (const prop of Array.isArray(result.result) ? result.result : []) {
      if (list.length >= MAX_VARIABLES) break;
      if (!isPlainObject(prop) || !isPlainObject(prop.value) || prop.name === '__proto__') continue;
      list.push({ name: clip(String(prop.name), MAX_NAME), ...render(prop.value) });
    }
    return { variables: list };
  }

  async function evaluate(args) {
    const expression = args.expression;
    if (typeof expression !== 'string' || !expression) throw fail('There is no expression to evaluate.');
    if (expression.length > MAX_EXPRESSION) throw fail('The expression is too long.');
    const entry = refs.get(args.frameId);
    const frame = entry && entry.kind === 'frame' ? entry.frame : null;
    const generation = pauseGeneration;
    const result = frame && typeof frame.callFrameId === 'string'
      ? await cdp('Debugger.evaluateOnCallFrame', { callFrameId: frame.callFrameId, expression, silent: true })
      : await cdp('Runtime.evaluate', { expression, silent: true });
    if (isPlainObject(result.exceptionDetails)) {
      const details = result.exceptionDetails;
      const text = (isPlainObject(details.exception) && details.exception.description) || details.text || 'The expression failed.';
      // The first line names the error; later lines are a stack trace with file paths.
      throw fail(clip(String(text).split('\n')[0], MAX_ERROR_TEXT));
    }
    if (generation !== pauseGeneration) throw fail(MSG.movedOn);
    const { value, type, variablesReference } = render(result.result);
    return { result: value, type, variablesReference };
  }

  async function disconnect(_args, context) {
    disconnecting = true;
    context.after = () => {
      disconnecting = false;
      if (deferredExit) finishExit(deferredExit.code);
      else emitTerminated();
    };
    rejectWaits(fail('The launch was cancelled.'));
    rejectPending(fail('The debugger was disconnected.'));
    closeSocket();
    if (!launched) return {};
    try { await stopProgram(); } catch (_error) { throw fail('The program could not be stopped.'); }
    return {};
  }

  const handlers = new Map([
    ['initialize', () => ({
      supportsConfigurationDoneRequest: true,
      supportsConditionalBreakpoints: true,
      supportsEvaluateForHovers: true,
      supportsTerminateRequest: true,
    })],
    ['launch', launch],
    ['setBreakpoints', setBreakpoints],
    ['configurationDone', (_args, context) => {
      if (!connected || configured || state !== 'paused') throw fail('The debugger is not ready for configuration.');
      configured = true;
      context.after = async () => {
        if (stopOnEntry) { emit('stopped', { reason: 'entry', threadId: THREAD_ID, allThreadsStopped: true }); return; }
        try { await resumeWith('Debugger.resume', null); } catch (_error) { emitOutput('console', 'The debugger could not start the program.'); }
      };
      return undefined;
    }],
    ['threads', () => ({ threads: [{ id: THREAD_ID, name: 'main' }] })],
    ['stackTrace', stackTrace],
    ['scopes', scopes],
    ['variables', variables],
    ['continue', async () => { await resumeWith('Debugger.resume', null); return { allThreadsContinued: true }; }],
    ['next', async () => { await resumeWith('Debugger.stepOver', 'step'); }],
    ['stepIn', async () => { await resumeWith('Debugger.stepInto', 'step'); }],
    ['stepOut', async () => { await resumeWith('Debugger.stepOut', 'step'); }],
    ['pause', pauseProgram],
    ['evaluate', evaluate],
    ['disconnect', disconnect],
    ['terminate', disconnect],
  ]);

  async function handle(request) {
    if (disposed || !isPlainObject(request) || typeof request.command !== 'string') return;
    const respond = (success, extra) => out({
      type: 'response', request_seq: request.seq, success, command: request.command, ...extra,
    });
    const handler = handlers.get(request.command);
    if (!handler) { respond(false, { message: 'This request is not supported for Node.js.' }); return; }
    const context = { after: null };
    try {
      const body = await handler(isPlainObject(request.arguments) ? request.arguments : {}, context);
      respond(true, body === undefined ? {} : { body });
    } catch (error) {
      respond(false, { message: error instanceof DapError ? error.message : 'The request failed.' });
    }
    if (context.after) {
      try { await context.after(); } catch (_error) { /* nothing more can be reported */ }
    }
  }

  // ---- host feedback ---------------------------------------------------------------

  function inspectorReady(info) {
    if (disposed || inspectorInfo) return;
    inspectorInfo = info;
    if (inspectorWait) inspectorWait.resolve(info);
  }

  function programOutput(chunk) {
    if (disposed || !isPlainObject(chunk) || typeof chunk.text !== 'string' || !chunk.text) return;
    if (chunk.category === 'stdout') emitOutput('stdout', chunk.text);
    else if (chunk.category === 'stderr') stderr.push(chunk.text);
  }

  function programExited(info) {
    if (disposed || programEnded) return;
    programEnded = true;
    clearTimeout(lostTimer);
    state = 'ended';
    rejectWaits(fail(MSG.ended));
    rejectPending(fail(MSG.ended));
    closeSocket();
    if (launchFailed || (launched && !connected)) return;
    const code = isPlainObject(info) ? info.code : null;
    if (disconnecting) deferredExit = { code };
    else finishExit(code);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(lostTimer);
    for (const entry of waits) clearTimeout(entry.timer);
    waits.clear();
    for (const call of pending.values()) clearTimeout(call.timer);
    pending.clear();
    refs.clear();
    closeSocket();
  }

  return { handle, inspectorReady, programOutput, programExited, dispose };
}

module.exports = { createNodeInspectorAdapter };
