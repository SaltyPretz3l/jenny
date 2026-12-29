'use strict';

// Row 224 C5: the debug host in Electron main. One debug session at a time, for the active
// project, after the owner confirmed the project's tooling (the `project_tooling` grant
// the language servers use).
//
// Two carriers, one conversation (workspace-dap-connection.js):
// - a debug adapter (debugpy, lldb-dap, gdb) started by the toolchain helper as
//   `dap.start { mode: 'adapter' }`; its DAP messages come back as `dap.message` events;
// - Node.js, started by the helper as `dap.start { mode: 'inspector' }` under the
//   in-process inspector adapter (workspace-dap-node.js), which speaks DAP to this host and
//   the Chrome DevTools Protocol to Node.
//
// In a dev container (row 224 D3) the adapter runs inside it, started through the owner's
// `devcontainer` CLI; `getContainer(root)` answers the tools for the open container or null.
// Every protocol message to and from that adapter goes through a path mapper
// (workspace-dap-container.js): this PC's paths out, container paths in.
//
// Paths: the renderer names files by project-relative path; each is checked by real path
// (workspace-lsp-mapping.js `containedPath`). Stack frames come back with a
// project-relative path, or with only a name for code outside the project. No absolute
// path, environment value or adapter argument leaves this module; nothing here logs
// anything but codes.
//
// Events to listeners (`onEvent`): `{ type: 'state', state, reason }`, `{ type: 'stopped',
// reason, threadId, description }`, `{ type: 'continued' }`, `{ type: 'output', category,
// text }`, `{ type: 'ended', reason, code }`. States: `idle`, `starting`, `running`,
// `paused`, `stopping`.

const path = require('node:path');

const { createDapConnection } = require('./workspace-dap-connection');
const { createPathMapper, resolveContainerAdapter } = require('./workspace-dap-container');
const { createPauseRecord } = require('./workspace-debug-reader');
const { cleanRelativePath, containedPath } = require('./workspace-lsp-mapping');
const { rootKey } = require('./workspace-project-environment');

const { UNMAPPED_SCHEME } = require('./workspace-container-paths');

const INSPECTOR_FLAG = '--inspect-brk=127.0.0.1:0';
const MAX_ARGS = 256;
const MAX_ARG_CHARS = 4096;
const MAX_BREAKPOINT_FILES = 500;
const MAX_BREAKPOINTS_PER_FILE = 1000;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_EXPRESSION_CHARS = 10000;
const MAX_CONDITION_CHARS = 1000;
// Helper events that arrive before the `dap.start` reply names the session.
const MAX_EARLY_EVENTS = 256;
const MAX_THREADS = 200;
const OUTPUT_CATEGORIES = new Set(['console', 'stdout', 'stderr', 'important']);
const STOP_REASONS = new Set(['step', 'breakpoint', 'exception', 'pause', 'entry', 'goto', 'function breakpoint', 'data breakpoint', 'instruction breakpoint']);

const DEFAULT_TIMEOUTS = Object.freeze({ request: 10000, initialize: 15000, launch: 30000, stop: 5000 });

function codedError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isWithin(base, target, platform) {
  const api = pathApi(platform);
  const relative = api.relative(base, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

function cleanArgs(args) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args) || args.length > MAX_ARGS
    || args.some((arg) => typeof arg !== 'string' || arg.length > MAX_ARG_CHARS || arg.includes('\u0000'))) return null;
  return [...args];
}

/** `[{ line, condition? }]` from the renderer, cleaned; null when it is not that. */
function cleanBreakpoints(list) {
  if (!Array.isArray(list) || list.length > MAX_BREAKPOINTS_PER_FILE) return null;
  const clean = [];
  for (const item of list) {
    const line = item?.line;
    if (!Number.isInteger(line) || line < 1 || line > 10_000_000) return null;
    const condition = typeof item.condition === 'string' && item.condition.trim() !== ''
      ? item.condition.slice(0, MAX_CONDITION_CHARS) : undefined;
    clean.push(condition ? { line, condition } : { line });
  }
  return clean;
}

/**
 * @param {object} deps
 * @param {{request: Function, onEvent: Function, onExit: Function, hold: Function}} deps.client the toolchain client
 * @param {(query: {languageId: string, env: object}) => object} deps.resolveAdapter workspace-dap-adapters.js `resolveAdapterForLanguage` (platform and overrides bound)
 * @param {(kind: string, options: object) => object} deps.launchArguments workspace-dap-adapters.js `launchArguments`
 * @param {(deps: object) => object} deps.createNodeAdapter workspace-dap-node.js `createNodeInspectorAdapter`
 * @param {(root: string) => Promise<{trusted: boolean, reason?: string}>} deps.checkTrust
 * @param {(root: string) => object} deps.getEnv the environment for purpose `debug-adapter`
 * @param {() => boolean} [deps.isEnabled]
 * @param {(root: string) => (object|null)} [deps.getContainer] the open dev container's tools for a project (workspace-toolchain-devcontainer.js `toolsFor`), or null
 */
function createDapHost({
  client, resolveAdapter, launchArguments, createNodeAdapter, checkTrust, getEnv,
  isEnabled = () => true, getContainer = () => null, logger = () => {}, platform = process.platform, fsImpl, timeouts = {},
}) {
  const limits = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const api = pathApi(platform);
  const listeners = new Set();
  let current = null;
  let lastStart = null;
  let pauses = 0;
  let disposed = false;

  function emit(event) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (_error) { /* a listener's failure is its own */ }
    }
  }

  function setState(session, state, reason = '') {
    if (current !== session || session.state === state) return;
    session.state = state;
    if (state !== 'paused') session.record = null;
    emit({ type: 'state', state, reason });
  }

  // ---- paths ------------------------------------------------------------------------------

  // A project path that must already exist as a file (`directory` false) or a folder.
  async function resolveFile(root, relative, code, directory = false) {
    const found = await containedPath(root, relative, { platform, ...(fsImpl ? { fsImpl } : {}) });
    if (!found.ok) throw codedError(code);
    let stat = null;
    try { stat = await (fsImpl || require('node:fs')).promises.stat(found.file); } catch (_error) { /* missing */ }
    if (!stat || (directory ? !stat.isDirectory() : !stat.isFile())) throw codedError(code);
    return found.file;
  }

  function sourceFor(session, source) {
    const file = typeof source?.path === 'string' ? source.path : '';
    const name = typeof source?.name === 'string' ? source.name.slice(0, 200) : '';
    // A path inside the container but outside the project: no file on this PC.
    if (file.startsWith(UNMAPPED_SCHEME)) return { path: null, name: name || path.posix.basename(file.slice(UNMAPPED_SCHEME.length)), outside: true };
    if (file && api.isAbsolute(file)) {
      for (const base of session.bases) {
        if (!isWithin(base, file, platform)) continue;
        const relative = api.relative(base, file).split(api.sep).join('/');
        if (relative) return { path: relative, name: api.basename(file) };
      }
      return { path: null, name: name || api.basename(file), outside: true };
    }
    return { path: null, name, outside: true };
  }

  function absoluteFor(session, relative) {
    const clean = cleanRelativePath(relative);
    if (!clean) throw codedError('bad_path');
    return api.join(session.root, ...clean.split('/'));
  }

  // ---- carrying messages ----------------------------------------------------------------

  function onAdapterEvent(session, message) {
    if (current !== session) return;
    const body = message.body && typeof message.body === 'object' ? message.body : {};
    switch (message.event) {
      case 'initialized':
        session.initialized?.resolve();
        break;
      case 'stopped': {
        const reason = STOP_REASONS.has(body.reason) ? body.reason : 'pause';
        session.threadId = Number.isInteger(body.threadId) ? body.threadId : session.threadId;
        const description = typeof body.description === 'string' ? body.description.slice(0, 300) : '';
        setState(session, 'paused', reason);
        pauses += 1;
        session.record = createPauseRecord({ pause: pauses, reason, description, threadId: session.threadId });
        emit({ type: 'stopped', reason, threadId: session.threadId, description });
        break;
      }
      case 'continued':
        if (session.state === 'paused') {
          setState(session, 'running');
          emit({ type: 'continued' });
        }
        break;
      case 'thread':
        if (body.reason === 'exited') session.threads.delete(body.threadId);
        else if (Number.isInteger(body.threadId) && session.threads.size < MAX_THREADS) session.threads.add(body.threadId);
        break;
      case 'output': {
        const category = OUTPUT_CATEGORIES.has(body.category) ? body.category : (body.category === undefined ? 'console' : null);
        if (category && typeof body.output === 'string' && body.output !== '') {
          emit({ type: 'output', category, text: body.output.slice(0, MAX_OUTPUT_CHARS) });
        }
        break;
      }
      case 'exited':
        if (Number.isInteger(body.exitCode)) session.exitCode = body.exitCode;
        break;
      case 'terminated':
        stopSession(session, 'terminated');
        break;
      default:
        break;
    }
  }

  function onHelperEvent(frame) {
    const session = current;
    if (!session || typeof frame?.params?.session !== 'string') return;
    // A program can print (and Node announce its inspector) before the reply that names
    // the session: keep those until it is known.
    if (!session.helperId && session.awaitingHelper) {
      if (session.early.length < MAX_EARLY_EVENTS) session.early.push(frame);
      return;
    }
    if (frame.params.session === session.helperId) handleHelperEvent(session, frame);
  }

  function handleHelperEvent(session, { event, params }) {
    if (event === 'dap.message') {
      session.connection.receive(session.mapper ? session.mapper.incoming(params.message) : params.message);
    } else if (event === 'dap.inspector') {
      session.node?.inspectorReady({ port: params.port, id: params.id });
    } else if (event === 'dap.output') {
      session.node?.programOutput({ category: params.category, text: params.text });
    } else if (event === 'dap.exit') {
      session.node?.programExited({ code: Number.isInteger(params.code) ? params.code : null });
      const reason = session.stopReason || (params.reason === 'crashed' ? 'crashed' : 'exited');
      finish(session, reason, Number.isInteger(params.code) ? params.code : null);
    }
  }

  // Subscribed on the first helper start, not when the host is built: building the host
  // must not start the helper.
  let unwire = null;
  function wire() {
    if (unwire) return;
    const offEvent = client.onEvent(onHelperEvent);
    const offExit = client.onExit?.(() => {
      if (current) finish(current, 'helper_exit', null);
    }) || (() => {});
    unwire = () => { offEvent?.(); offExit(); };
  }

  async function startHelper(session, params) {
    wire();
    session.release = client.hold();
    session.awaitingHelper = true;
    let started;
    try {
      started = await client.request('dap.start', params);
    } finally {
      session.awaitingHelper = false;
    }
    if (current !== session || session.stopping) {
      client.request('dap.stop', { session: started.session }).catch(() => {});
      throw codedError('cancelled');
    }
    session.helperId = started.session;
    const early = session.early.splice(0);
    for (const frame of early) {
      if (frame.params.session === session.helperId && current === session) handleHelperEvent(session, frame);
    }
  }

  function createCarrier(session, adapter, env) {
    if (adapter.mode === 'inspector') {
      session.node = createNodeAdapter({
        send: (message) => session.connection.receive(message),
        startProgram: ({ program, args, cwd }) => startHelper(session, {
          root: session.root, program: adapter.program, args: [INSPECTOR_FLAG, program, ...args], env, cwd, mode: 'inspector',
        }),
        stopProgram: async () => {
          if (session.helperId) await client.request('dap.stop', { session: session.helperId }).catch(() => {});
        },
      });
      return (message) => session.node.handle(message);
    }
    return async (message) => {
      if (!session.helperId) throw codedError('closed');
      let outgoing = message;
      if (session.mapper) {
        const mapped = session.mapper.outgoing(message);
        if (!mapped.ok) throw codedError(mapped.code);
        outgoing = mapped.message;
      }
      await client.request('dap.send', { session: session.helperId, message: outgoing });
    };
  }

  // ---- the session ----------------------------------------------------------------------

  function finish(session, reason, code) {
    if (session.ended) return;
    session.ended = true;
    session.connection.close();
    session.node?.dispose();
    session.release?.();
    session.release = null;
    session.initialized?.reject(codedError('ended'));
    session.whenEnded.resolve();
    if (current === session) {
      current = null;
      emit({ type: 'ended', reason, code: session.exitCode ?? code });
      emit({ type: 'state', state: 'idle', reason });
    }
  }

  async function stopSession(session, reason = 'stopped') {
    if (session.ended || session.stopping) return session.whenEnded.promise;
    session.stopping = true;
    session.stopReason = reason;
    setState(session, 'stopping', reason);
    if (session.connection && !session.connection.isClosed() && session.launched) {
      await session.connection.request('disconnect', { terminateDebuggee: true }, { timeoutMs: limits.stop }).catch(() => {});
    }
    if (!session.helperId) {
      // Nothing was started in the helper (or its start is still answering): nothing to wait for.
      finish(session, reason, null);
      return undefined;
    }
    await client.request('dap.stop', { session: session.helperId }).catch(() => {});
    const timer = setTimeout(() => finish(session, reason, null), limits.stop);
    await session.whenEnded.promise;
    clearTimeout(timer);
    return undefined;
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
    promise.catch(() => {});
    return { promise, resolve, reject };
  }

  async function prepare(options) {
    if (disposed || !isEnabled()) throw codedError('disabled');
    const root = typeof options?.root === 'string' && api.isAbsolute(options.root) ? options.root : '';
    if (!root) throw codedError('bad_root');
    const args = cleanArgs(options.args);
    if (!args) throw codedError('bad_args');
    const trust = await checkTrust(root);
    if (!trust?.trusted) throw codedError('needs_trust');
    let tools = null;
    try { tools = getContainer(root) || null; } catch (_error) { /* no container: the adapter runs on this PC */ }
    if (tools && !(typeof tools.exec === 'function' && typeof tools.wrapSpawn === 'function' && typeof tools.paths?.toContainer === 'function' && typeof tools.paths.toHost === 'function')) {
      throw codedError('container_unavailable');
    }
    const program = await resolveFile(root, options.program, 'bad_program');
    const cwd = options.cwd ? await resolveFile(root, options.cwd, 'bad_cwd', true) : root;
    const env = tools ? { ...tools.env } : (getEnv(root) || {});
    const found = tools ? await resolveContainerAdapter({ languageId: options.languageId, exec: tools.exec }) : resolveAdapter({ languageId: options.languageId, env });
    if (!found?.ok) throw Object.assign(codedError(found?.code || 'not_found'), { hint: found?.hint || null });
    const breakpoints = new Map();
    for (const [relative, list] of Object.entries(options.breakpoints || {}).slice(0, MAX_BREAKPOINT_FILES)) {
      const clean = cleanBreakpoints(list);
      if (clean && cleanRelativePath(relative)) breakpoints.set(cleanRelativePath(relative), clean);
    }
    let realRoot = root;
    try { realRoot = await (fsImpl || require('node:fs')).promises.realpath(root); } catch (_error) { /* the lexical root still maps */ }
    return { root, realRoot, args, program, cwd, env, tools, adapter: found.adapter, breakpoints, stopOnEntry: options.stopOnEntry === true };
  }

  async function sendBreakpoints(session, relative, list) {
    const body = await session.connection.request('setBreakpoints', {
      source: { path: absoluteFor(session, relative), name: api.basename(relative) },
      breakpoints: list,
    });
    const answered = Array.isArray(body.breakpoints) ? body.breakpoints : [];
    return list.map((asked, index) => {
      const item = answered[index] || {};
      return { line: Number.isInteger(item.line) ? item.line : asked.line, verified: item.verified === true };
    });
  }

  // The adapter's program and arguments as the container CLI runs them.
  function wrapSpawn(tools, adapter) {
    let wrapped = null;
    try { wrapped = tools.wrapSpawn(adapter.program, adapter.args); } catch (_error) { /* answered below */ }
    const args = Array.isArray(wrapped?.args) ? cleanArgs(wrapped.args) : null;
    if (typeof wrapped?.file !== 'string' || !wrapped.file || !args) throw codedError('container_unavailable');
    return { program: wrapped.file, args };
  }

  async function converse(session, plan) {
    const { connection } = session;
    const kind = plan.adapter.kind;
    const capabilities = await connection.request('initialize', {
      clientID: 'jenny', clientName: 'Jenny', adapterID: kind, locale: 'en',
      linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path',
      supportsVariableType: true, supportsRunInTerminalRequest: false, supportsStartDebuggingRequest: false,
    }, { timeoutMs: limits.initialize });
    session.capabilities = capabilities;
    session.initialized = deferred();
    const launch = connection.request('launch', launchArguments(kind, {
      program: plan.program, args: plan.args, cwd: plan.cwd, env: {}, stopOnEntry: plan.stopOnEntry,
    }), { timeoutMs: limits.launch });
    launch.catch(() => {});
    session.launched = true;
    await Promise.race([session.initialized.promise, launch.then(() => session.initialized.promise)]);
    for (const [relative, list] of plan.breakpoints) {
      await sendBreakpoints(session, relative, list).catch(() => {});
    }
    if (capabilities.supportsConfigurationDoneRequest) await connection.request('configurationDone', {});
    await launch;
  }

  /**
   * Starts a debug session. `options`: `{ root, languageId, program, args?, cwd?, stopOnEntry?,
   * breakpoints? }` with `program`, `cwd` and the breakpoint keys project-relative.
   * Answers `{ ok: true, state }` or `{ ok: false, code, hint? }`.
   */
  async function start(options) {
    if (current) return { ok: false, code: 'busy' };
    let plan;
    try {
      plan = await prepare(options);
    } catch (error) {
      return { ok: false, code: error.code || 'failed', hint: error.hint || null };
    }
    if (current) return { ok: false, code: 'busy' };
    const session = {
      root: plan.root, bases: [...new Set([plan.root, plan.realRoot])], state: 'idle', kind: plan.adapter.kind,
      helperId: null, release: null, node: null, threadId: null, exitCode: undefined, launched: false,
      ended: false, stopping: false, stopReason: '', whenEnded: deferred(), connection: null, capabilities: {},
      awaitingHelper: false, early: [], threads: new Set(), record: null, mapper: plan.tools ? createPathMapper(plan.tools.paths) : null,
    };
    current = session;
    lastStart = options;
    setState(session, 'starting');
    session.connection = createDapConnection({
      send: createCarrier(session, plan.adapter, plan.env),
      onEvent: (message) => onAdapterEvent(session, message),
      timeoutMs: limits.request,
    });
    try {
      if (plan.adapter.mode !== 'inspector') {
        const spawn = plan.tools ? wrapSpawn(plan.tools, plan.adapter) : plan.adapter;
        await startHelper(session, { root: plan.root, program: spawn.program, args: spawn.args, env: plan.env, cwd: plan.cwd, mode: 'adapter' });
      }
      await converse(session, plan);
      if (session.state === 'starting') setState(session, 'running');
      return { ok: true, state: session.state };
    } catch (error) {
      try { logger('warn', 'dap.start failed', { code: error?.code || 'failed', kind: plan.adapter.kind }); } catch (_error) { /* a logger never breaks the host */ }
      const code = session.ended ? 'adapter_failed' : (error?.code === 'request_failed' ? 'launch_failed' : (error?.code || 'failed'));
      const hint = code === 'adapter_failed' && plan.adapter.kind === 'python' ? 'install_debugpy' : null;
      await stopSession(session, 'start_failed');
      return { ok: false, code, hint, message: error?.code === 'request_failed' ? error.message : '' };
    }
  }

  function active() {
    if (!current || current.ended || current.state === 'starting' || current.state === 'stopping') throw codedError('no_session');
    return current;
  }

  function paused() {
    const session = active();
    if (session.state !== 'paused') throw codedError('not_paused');
    return session;
  }

  async function wrap(work) {
    try {
      return { ok: true, ...(await work()) };
    } catch (error) {
      return { ok: false, code: error?.code || 'failed', message: error?.code === 'request_failed' ? error.message : '' };
    }
  }

  const threadOf = (session, threadId) => (Number.isInteger(threadId) ? threadId : session.threadId ?? 1);

  function step(command) {
    return (threadId) => wrap(async () => {
      const session = command === 'pause' ? active() : paused();
      await session.connection.request(command, { threadId: threadOf(session, threadId) });
      if (command !== 'pause') {
        setState(session, 'running');
        emit({ type: 'continued' });
      }
      return {};
    });
  }

  return {
    start,
    stop: () => (current ? stopSession(current, 'stopped').then(() => ({ ok: true })) : Promise.resolve({ ok: true })),
    async restart() {
      const options = lastStart;
      if (!options) return { ok: false, code: 'no_session' };
      if (current) await stopSession(current, 'restart');
      return start(options);
    },
    continue: step('continue'),
    next: step('next'),
    stepIn: step('stepIn'),
    stepOut: step('stepOut'),
    pause: step('pause'),
    /** Sets one file's breakpoints; with no session they are only kept by the caller. */
    setBreakpoints: (relative, list) => wrap(async () => {
      const clean = cleanBreakpoints(list);
      if (!clean || !cleanRelativePath(relative)) throw codedError('bad_breakpoints');
      return { breakpoints: await sendBreakpoints(active(), relative, clean) };
    }),
    threads: () => wrap(async () => {
      const body = await active().connection.request('threads');
      const threads = (Array.isArray(body.threads) ? body.threads : []).slice(0, 200)
        .filter((thread) => Number.isInteger(thread?.id))
        .map((thread) => ({ id: thread.id, name: String(thread.name ?? '').slice(0, 200) }));
      return { threads };
    }),
    stackTrace: (threadId) => wrap(async () => {
      const session = paused();
      const { record } = session; // this pause's: an answer that comes after the program moved lands in it unread
      const thread = threadOf(session, threadId);
      const body = await session.connection.request('stackTrace', { threadId: thread, startFrame: 0, levels: 200 });
      const frames = (Array.isArray(body.stackFrames) ? body.stackFrames : []).slice(0, 200)
        .filter((frame) => Number.isInteger(frame?.id))
        .map((frame) => ({
          id: frame.id, name: String(frame.name ?? '').slice(0, 300),
          line: Number.isInteger(frame.line) ? frame.line : 0, column: Number.isInteger(frame.column) ? frame.column : 0,
          source: sourceFor(session, frame.source),
        }));
      record?.noteStack(thread, frames);
      return { frames };
    }),
    scopes: (frameId) => wrap(async () => {
      const { connection, record } = paused();
      const body = await connection.request('scopes', { frameId });
      const scopes = (Array.isArray(body.scopes) ? body.scopes : []).slice(0, 50)
        .map((scope) => ({
          name: String(scope?.name ?? '').slice(0, 100),
          variablesReference: Number.isInteger(scope?.variablesReference) ? scope.variablesReference : 0,
          expensive: scope?.expensive === true,
        }));
      record?.noteScopes(frameId, scopes);
      return { scopes };
    }),
    variables: (variablesReference) => wrap(async () => {
      if (!Number.isInteger(variablesReference) || variablesReference <= 0) throw codedError('bad_reference');
      const { connection, record } = paused();
      const body = await connection.request('variables', { variablesReference });
      const variables = (Array.isArray(body.variables) ? body.variables : []).slice(0, 500)
        .map((item) => ({
          name: String(item?.name ?? '').slice(0, 300),
          value: String(item?.value ?? '').slice(0, 4000),
          type: typeof item?.type === 'string' ? item.type.slice(0, 200) : '',
          variablesReference: Number.isInteger(item?.variablesReference) ? item.variablesReference : 0,
        }));
      record?.noteVariables(variablesReference, variables);
      return { variables };
    }),
    evaluate: (expression, frameId) => wrap(async () => {
      if (typeof expression !== 'string' || expression.trim() === '' || expression.length > MAX_EXPRESSION_CHARS) throw codedError('bad_expression');
      const session = active();
      const args = { expression, context: 'repl' };
      if (Number.isInteger(frameId)) args.frameId = frameId;
      const body = await session.connection.request('evaluate', args);
      return {
        result: String(body.result ?? '').slice(0, 4000),
        type: typeof body.type === 'string' ? body.type.slice(0, 200) : '',
        variablesReference: Number.isInteger(body.variablesReference) ? body.variablesReference : 0,
      };
    }),
    /** `{ state, kind }` of the session, or `{ state: 'idle' }`. */
    status: () => (current ? { state: current.state, kind: current.kind } : { state: 'idle', kind: null }),
    /** Row 282: the session as the agent's reader sees it, or null. Asks the debugger nothing; stays in main. */
    inspect: () => (current ? { root: current.root, state: current.state, kind: current.kind, threads: [...current.threads], record: current.record } : null),
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Ends the session when its project is closed or changed. */
    async stopRoot(root) {
      if (current && current.root === root) await stopSession(current, 'project_closed');
    },
    /** Ends the session unless it belongs to `root` (the project that is open now). */
    async keepRoot(root) {
      if (current && rootKey(current.root, platform) !== rootKey(String(root || ''), platform)) await stopSession(current, 'project_closed');
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (current) stopSession(current, 'disposed').catch(() => {});
      unwire?.();
      listeners.clear();
    },
  };
}

module.exports = { INSPECTOR_FLAG, createDapHost };
