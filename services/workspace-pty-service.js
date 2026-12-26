/* services/workspace-pty-service.js - real ConPTY terminal for the Workspace
 * IDE terminal rail (the only IDE terminal since the post-1.2.0 sweep retired
 * the piped line terminal and its workspace_pty_terminal flag). This drives
 * an actual pseudo-terminal via @lydell/node-pty (zero-toolchain prebuilds), so
 * interactive TUIs, colors, and line editing work. Multi-session with slots:
 * at most MAX_SESSIONS (4) concurrent sessions, one per renderer terminal-tab
 * slot (1..4; a missing or invalid slot means 1). Spawning an occupied slot
 * returns that slot's live session (alreadyRunning) so a reloaded renderer can
 * reattach; write/resize/kill route by sessionId; kill with no sessionId (the
 * workspace root switch) and dispose() terminate every session. cwd pinned
 * to the tools workspace root, env scrubbed (credentials + JENNY_* feature
 * vars), byte-capped output forwarded over the bridge as workspacePty.onData /
 * onExit events (both carry sessionId and slot).
 *
 * Output tail (row 94 P4 terminal_read): each live session also feeds a
 * bounded, ANSI-stripped text tail (workspace-terminal-tail.js) from onData,
 * before the output queue and fenced so a tail failure never touches the
 * bridge path. A spawn starts a fresh tail; exit, kill and dispose clear it.
 * liveTerminals() and readTail() are main-only read accessors (no IPC).
 *
 * Pinned invariant: the native module loader is NEVER invoked before the
 * workspace root is confirmed, so a rootless install never loads native
 * code. Public methods return plain structured results and never throw
 * across the IPC seam; the loader failing (missing prebuild / ABI mismatch)
 * fails soft to MODULE_LOAD_FAILED.
 *
 * node-pty quirk: this package reports pid === 0; the IPty handle itself is
 * held in the registry and pid is never fed to any kill-tree helper. */

'use strict';

const { TERMINAL_ERROR_CODES } = require('./backend/error-codes');
const { t } = require('./i18n-main');
const { createTerminalOutputQueue } = require('./workspace-terminal-output-queue');
const { createTerminalTail } = require('./workspace-terminal-tail');
const { detectProfiles, defaultProfileId, spawnCandidates, resolveContainedCwd, closeUnstarted, watchLateStart } = require('./workspace-pty-profiles');
const { createExecContextResolver } = require('./workspace-exec-context');
const { describeShellStartFailure } = require('./terminal-start-folder');

const MAX_CHUNK_BYTES = 64 * 1024; // per onData event (matches the run-task service)
const MAX_WRITE_BYTES = 16 * 1024; // per write() call
const COLS_MIN = 2;
const COLS_MAX = 500;
const ROWS_MIN = 2;
const ROWS_MAX = 300;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const TERMINATION_TIMEOUT_MS = 2000;
const START_TIMEOUT_MS = 20_000; // a shell that Windows has not created by then never comes (JB-371)
const MAX_SESSIONS = 4; // owner decision F3: at most 4 terminals
const DEFAULT_SLOT = 1;

// Integer 1..MAX_SESSIONS, else slot 1 (today's callers send no slot).
function normalizeSlot(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_SESSIONS ? value : DEFAULT_SLOT;
}

function clampInt(value, min, max, fallback) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, n));
}

function truncateUtf8(value, maxBytes) {
  const source = String(value ?? '');
  let bytes = 0;
  let end = 0;
  for (const codePoint of source) {
    const codePointBytes = Buffer.byteLength(codePoint, 'utf8');
    if (bytes + codePointBytes > maxBytes) break;
    bytes += codePointBytes;
    end += codePoint.length;
  }
  return { text: source.slice(0, end), bytes };
}

class WorkspacePtyService {
  constructor({
    configService,
    sendBridgeEvent,
    ptyModuleLoader = () => require('@lydell/node-pty'),
    env = process.env,
    execContext = null,
    logger = null,
    scheduleOutputFlush,
    cancelOutputFlush,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    terminationTimeoutMs = TERMINATION_TIMEOUT_MS,
    platform = process.platform,
    detectShellProfiles = null,
    fsPromises = undefined,
    startFolder = () => ({ ok: false, reason: 'start_folder_unavailable' }),
  } = {}) {
    if (!configService) {
      throw new TypeError('WorkspacePtyService requires configService');
    }
    this._configService = configService;
    this._sendBridgeEvent = typeof sendBridgeEvent === 'function' ? sendBridgeEvent : () => {};
    this._ptyModuleLoader = typeof ptyModuleLoader === 'function' ? ptyModuleLoader : () => require('@lydell/node-pty');
    const usable = execContext && typeof execContext.resolve === 'function';
    this._execContext = usable ? execContext : createExecContextResolver({ baseEnv: env });
    this._logger = typeof logger === 'function' ? logger : null;
    this._scheduleOutputFlush = scheduleOutputFlush;
    this._cancelOutputFlush = cancelOutputFlush;
    this._setTimeout = setTimeoutImpl;
    this._clearTimeout = clearTimeoutImpl;
    this._terminationTimeoutMs = clampInt(terminationTimeoutMs, 1, 30_000, TERMINATION_TIMEOUT_MS);
    this._ptyModule = null; // cached loaded module
    this._platform = platform;
    // Shell profiles (row 82 T2): file presence only, cached per process for 60 s; the
    // profile menu's listProfiles re-probes so a shell installed while the app runs shows
    // up (cleanup T2). Injectable for tests.
    this._detectShellProfiles = typeof detectShellProfiles === 'function'
      ? detectShellProfiles
      : (opts) => detectProfiles({ platform, env, ...opts });
    this._fsPromises = fsPromises;
    this._startFolder = typeof startFolder === 'function' ? startFolder : () => ({ ok: false }); // terminal-start-folder.js
    this._sessions = new Map(); // slot -> { id, slot, pty, shell, cwd, ... }
    this._sessionCounter = 0;
    this._outputSeq = 0; // orders slots by most recent output (ms timestamps tie)
    this._disposed = false;
    this._disposePromise = null;
  }

  _log(level, event, details = {}) {
    if (this._logger) {
      try {
        this._logger(level, event, details);
      } catch (_error) {
        /* logging must never break the terminal */
      }
    }
  }

  _requireRoot() {
    return String(this._configService.getToolsWorkspaceRoot?.() || '').trim();
  }

  _resolveStartFolder() {
    let answer = null;
    try { answer = this._startFolder(); } catch (_error) { /* refused below */ }
    return answer?.ok === true && typeof answer.folder === 'string' ? answer.folder : '';
  }

  // Lazy-load + cache the native module. Throws on loader failure; the caller
  // (spawn) catches and maps to MODULE_LOAD_FAILED.
  _loadPtyModule() {
    if (!this._ptyModule) {
      this._ptyModule = this._ptyModuleLoader();
    }
    return this._ptyModule;
  }

  _createOutputQueue(sessionId, slot) {
    return createTerminalOutputQueue({
      maxEventBytes: MAX_CHUNK_BYTES,
      schedule: this._scheduleOutputFlush,
      cancel: this._cancelOutputFlush,
      emit: (_stream, data, droppedBytes) => {
        const payload = { sessionId, slot, data };
        if (droppedBytes > 0) payload.droppedBytes = droppedBytes;
        try { this._sendBridgeEvent('workspacePty.onData', payload); } catch (_error) {
          this._log('WARN', 'workspace_pty.bridge_emit_failed', { event: 'data' });
        }
      },
      log: (droppedBytes) => this._log('WARN', 'workspace_pty.output_dropped', { dropped_bytes: droppedBytes }),
    });
  }

  _settleSession(session, info) {
    if (!session || session.settled) return false;
    session.settled = true;
    this._dropTail(session);
    session.outputQueue.dispose({ flushPending: true });
    if (this._sessions.get(session.slot) === session) this._sessions.delete(session.slot);
    const { exitCode, signal } = info || {};
    try {
      this._sendBridgeEvent('workspacePty.onExit', {
        sessionId: session.id,
        slot: session.slot,
        exitCode: Number(exitCode ?? -1),
        signal: signal == null ? '' : String(signal),
      });
    } catch (_error) {
      this._log('WARN', 'workspace_pty.bridge_emit_failed', { event: 'exit' });
    } finally {
      session.resolveExit({ confirmed: true });
    }
    return true;
  }

  _spawnFailed(error, folder) {
    const message = String(error?.message || error || '');
    this._log('WARN', 'workspace_pty.spawn_failed', { message });
    return {
      ok: false, available: true,
      code: TERMINAL_ERROR_CODES.SPAWN_FAILED,
      message: describeShellStartFailure(message, folder),
    };
  }

  _wire(session) {
    const { pty } = session;
    pty.onExit((info) => this._settleSession(session, info));
    pty.onData((data) => {
      this._feedTail(session, data);
      session.outputQueue.push('pty', data);
    });
  }

  // Never throws: a failing tail is dropped (logged once) and the queue path runs on.
  _feedTail(session, data) {
    try {
      session.lastOutputAt = Date.now();
      this._outputSeq += 1;
      session.outputSeq = this._outputSeq;
      session.tail?.push(data);
    } catch (error) {
      session.tail = null;
      session.tailFailed = true;
      this._log('WARN', 'workspace_pty.tail_failed', { message: String(error?.message || error || '').slice(0, 160) });
    }
  }

  _dropTail(session) {
    try { session.tail?.clear(); } catch (_error) { /* the tail is discarded either way */ }
    session.tail = null;
  }

  // null once the shell runs or its session ended (a kill, an exit), else why it did not start.
  async _startOutcome(lateStart, exitPromise) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = this._setTimeout(() => resolve(Object.assign(new Error('The shell did not start in time.'), { code: 'start_timeout' })), START_TIMEOUT_MS);
      timer?.unref?.();
    });
    const outcome = await Promise.race([lateStart, exitPromise.then(() => null), timeout]);
    this._clearTimeout(timer);
    return outcome;
  }

  async _waitForExit(session) {
    if (session.settled) return true;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = this._setTimeout(() => resolve({ confirmed: false }), this._terminationTimeoutMs);
      timer?.unref?.();
    });
    const outcome = await Promise.race([session.exitPromise, timeout]);
    if (timer !== null) this._clearTimeout(timer);
    return outcome?.confirmed === true;
  }

  async _terminateSession(session) {
    if (!session || session.settled) return true;
    if (session.terminationPromise) return session.terminationPromise;
    const termination = (async () => {
      try {
        session.pty.kill();
      } catch (error) {
        this._log('WARN', 'workspace_pty.kill_failed', { code: String(error?.code || 'unknown').slice(0, 40) });
        return false;
      }
      const confirmed = await this._waitForExit(session);
      if (!confirmed) this._log('WARN', 'workspace_pty.kill_unconfirmed', {});
      return confirmed;
    })();
    session.terminationPromise = termination;
    try {
      return await termination;
    } finally {
      if (!session.settled && session.terminationPromise === termination) session.terminationPromise = null;
    }
  }

  _profiles(opts) {
    try {
      const profiles = this._detectShellProfiles(opts);
      return Array.isArray(profiles) ? profiles : [];
    } catch (error) {
      this._log('WARN', 'workspace_pty.profile_detect_failed', { message: String(error?.message || error || '').slice(0, 160) });
      return [];
    }
  }

  // The shells this machine has: [{ id, label }] plus the platform default id. Ids are
  // the only thing the renderer may send back (spawn's profileId); paths stay in main.
  listProfiles() {
    const profiles = this._profiles({ refresh: true });
    return {
      ok: true,
      profiles: profiles.map((profile) => ({ id: profile.id, label: profile.label })),
      defaultId: defaultProfileId(profiles, this._platform),
    };
  }

  // spawn({ cols, rows, slot, profileId?, cwd?, place? }): profileId picks a detected shell
  // (unknown or absent -> the platform default chain); cwd is a root-relative folder that
  // must resolve inside the workspace root ('' or absent = the root itself). place
  // 'start_folder' (Jenny chat terminal_run) starts in main's start folder, no root needed.
  async spawn({ cols, rows, slot, profileId, cwd: requestedCwd, place } = {}) {
    // A slot whose session is being killed (a terminal closed and reopened at
    // once) is waited out, so the new tab never reattaches to the dying shell.
    for (let dying = this._sessions.get(normalizeSlot(slot)); dying?.terminationPromise && !this._disposed; dying = this._sessions.get(normalizeSlot(slot))) {
      await dying.terminationPromise.catch(() => {});
      if (this._sessions.get(normalizeSlot(slot)) === dying) break; // settled without leaving: reattach below
    }
    if (this._disposed) {
      return {
        ok: false,
        available: true,
        code: TERMINAL_ERROR_CODES.NO_SESSION,
        reason: 'disposed',
      };
    }
    // 1. Root check BEFORE lazy load - a rootless spawn must not load native code.
    const atStartFolder = place === 'start_folder';
    const startAt = atStartFolder ? this._resolveStartFolder() : null;
    if (atStartFolder && !startAt) {
      return { ok: false, available: true, code: TERMINAL_ERROR_CODES.START_FOLDER_UNAVAILABLE,
        message: t('main.workspacePty.startFolderUnavailable', 'The start folder for Jenny\'s commands is not an existing folder. Choose one in Settings > Editor > Terminal.') };
    }
    const root = atStartFolder ? startAt : this._requireRoot();
    if (!root) {
      return {
        ok: false,
        available: true,
        code: TERMINAL_ERROR_CODES.ROOT_MISSING,
        message: t('main.workspacePty.workspaceRootRequired', 'No workspace root is configured; choose a workspace folder first.'),
      };
    }
    // 2. The start folder resolves before the slot check, so no await separates that
    // check from the spawn (two quick spawns on one slot must not both start a shell);
    // a dispose or root switch during the await refuses the stale request.
    let cwd = root;
    if (!atStartFolder && typeof requestedCwd === 'string' && requestedCwd.trim() !== '') {
      const contained = await resolveContainedCwd(root, requestedCwd, this._fsPromises ? { fs: this._fsPromises } : undefined);
      const stale = this._disposed || this._requireRoot() !== root;
      if (!contained.ok || stale) {
        const reason = stale ? 'root_changed' : contained.reason;
        this._log('WARN', 'workspace_pty.cwd_refused', { reason });
        return {
          ok: false,
          available: true,
          code: TERMINAL_ERROR_CODES.CWD_OUTSIDE_ROOT,
          reason,
          message: t('main.workspacePty.cwdOutsideRoot', 'The terminal can only start in a folder inside the workspace.'),
        };
      }
      cwd = contained.cwd;
    }
    // 2b. One live session per slot; an occupied slot is reattached, not respawned.
    const safeSlot = normalizeSlot(slot);
    const existing = this._sessions.get(safeSlot);
    if (existing) {
      return {
        ok: true,
        available: true,
        alreadyRunning: true,
        sessionId: existing.id,
        slot: safeSlot,
        shell: existing.shell,
        cwd: existing.cwd,
        profileId: existing.profileId,
      };
    }
    // 3. Lazy-load the native module - fail soft.
    let ptyModule;
    try {
      ptyModule = this._loadPtyModule();
    } catch (error) {
      this._log('WARN', 'workspace_pty.module_load_failed', {
        message: String(error?.message || error || ''),
      });
      return {
        ok: false,
        available: true,
        code: TERMINAL_ERROR_CODES.MODULE_LOAD_FAILED,
        message: t('main.workspacePty.engineLoadFailed', 'The terminal engine could not be loaded.'),
      };
    }

    const safeCols = clampInt(cols, COLS_MIN, COLS_MAX, DEFAULT_COLS);
    const safeRows = clampInt(rows, ROWS_MIN, ROWS_MAX, DEFAULT_ROWS);
    // Keyed by the workspace root, never the sub-folder; a start-folder spawn has no root.
    const context = this._execContext.resolve({ root: atStartFolder ? null : root, purpose: 'terminal' });
    const opts = { cols: safeCols, rows: safeRows, cwd: context.location === 'devcontainer' ? context.cwd : cwd, env: context.env };

    // 4. Shell candidates: the requested profile when detected, then the platform
    // default chain (win32 Windows PowerShell -> cmd; posix bash -i). PowerShell loads
    // the user's profile (owner pick O4) and keeps -NoLogo.
    const candidates = spawnCandidates(this._profiles(), profileId, this._platform, context.location);

    let pty = null;
    let lateStart = null;
    let chosen = null;
    let chosenProfileId = '';
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const { file, args } = context.wrapSpawn(candidate.file, candidate.args, { cwd, term: true });
        pty = ptyModule.spawn(file, args, opts);
        lateStart = watchLateStart(pty);
        chosen = candidate.file;
        chosenProfileId = candidate.profileId;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!pty) return this._spawnFailed(lastError, cwd);

    // 5. Session id + registry (HOLD the IPty handle, never pty.pid).
    this._sessionCounter += 1;
    const id = `pty-${this._sessionCounter}`;
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const session = {
      id, slot: safeSlot, pty, shell: chosen, profileId: chosenProfileId, cwd, settled: false, resolveExit, exitPromise,
      cols: safeCols, rows: safeRows, // last applied size; resize() skips a no-op
      outputQueue: this._createOutputQueue(id, safeSlot),
      terminationPromise: null,
      tail: createTerminalTail(), tailFailed: false, lastOutputAt: null, outputSeq: 0,
    };
    this._sessions.set(safeSlot, session);
    // 6. Wire data/exit forwarding.
    try {
      this._wire(session);
    } catch (error) {
      this._log('WARN', 'workspace_pty.wire_failed', {
        message: String(error?.message || error || '').slice(0, 160),
      });
      const terminationConfirmed = await this._terminateSession(session);
      return {
        ok: false,
        available: true,
        code: TERMINAL_ERROR_CODES.SPAWN_FAILED,
        message: t('main.workspacePty.eventHandlersFailed', 'The terminal engine could not attach its event handlers.'),
        terminationConfirmed,
      };
    }

    const startError = lateStart ? await this._startOutcome(lateStart, exitPromise) : null;
    if (startError) {
      if (startError.code === 'start_timeout') closeUnstarted(pty);
      this._settleSession(session, {});
      return this._spawnFailed(startError);
    }

    this._log('INFO', 'workspace_pty.started', { profile: chosenProfileId, slot: safeSlot });
    return {
      ok: true,
      available: true,
      alreadyRunning: false,
      sessionId: id,
      slot: safeSlot,
      shell: chosen,
      profileId: chosenProfileId,
      cwd,
    };
  }

  // Resolve by session id across slots; an empty/unknown id resolves nothing.
  _sessionFor(sessionId) {
    const wanted = String(sessionId || '');
    if (!wanted) return null;
    for (const session of this._sessions.values()) {
      if (session.id === wanted) return session;
    }
    return null;
  }

  async write({ sessionId, data } = {}) {
    const session = this._sessionFor(sessionId);
    if (!session) {
      return { ok: false, code: TERMINAL_ERROR_CODES.NO_SESSION };
    }
    const { text, bytes } = truncateUtf8(data, MAX_WRITE_BYTES);
    try {
      session.pty.write(text);
    } catch (_error) {
      // A write racing the pty's own exit must not throw across the IPC seam.
      return { ok: false, code: TERMINAL_ERROR_CODES.NO_SESSION };
    }
    return { ok: true, written: bytes };
  }

  async resize({ sessionId, cols, rows } = {}) {
    const session = this._sessionFor(sessionId);
    if (!session) {
      return { ok: false, code: TERMINAL_ERROR_CODES.NO_SESSION };
    }
    const safeCols = clampInt(cols, COLS_MIN, COLS_MAX, DEFAULT_COLS);
    const safeRows = clampInt(rows, ROWS_MIN, ROWS_MAX, DEFAULT_ROWS);
    if (session.cols === safeCols && session.rows === safeRows) {
      return { ok: true, unchanged: true }; // same size: no ConPTY resize
    }
    try {
      session.pty.resize(safeCols, safeRows);
      session.cols = safeCols;
      session.rows = safeRows;
    } catch (error) {
      return {
        ok: false,
        code: TERMINAL_ERROR_CODES.SPAWN_FAILED,
        message: t('main.workspacePty.resizeFailed', 'Could not resize the terminal: {error}', { error: String(error?.message || error || '') }),
      };
    }
    return { ok: true };
  }

  // Terminate every live session in parallel; resolves the sessions whose
  // termination was not confirmed (empty = all confirmed).
  async _terminateAll() {
    const sessions = [...this._sessions.values()];
    const outcomes = await Promise.all(sessions.map((session) => this._terminateSession(session)));
    return sessions.filter((_session, index) => outcomes[index] !== true);
  }

  // kill({ sessionId }) kills that session; kill({}) with no sessionId (the
  // workspace root switch) kills every session.
  async kill({ sessionId } = {}) {
    let unconfirmed;
    if (String(sessionId || '')) {
      const session = this._sessionFor(sessionId);
      if (!session) {
        return { ok: true, killed: false };
      }
      unconfirmed = (await this._terminateSession(session)) === true ? [] : [session];
    } else {
      if (this._sessions.size === 0) {
        return { ok: true, killed: false };
      }
      unconfirmed = await this._terminateAll();
    }
    if (unconfirmed.length > 0) {
      return {
        ok: false,
        killed: false,
        terminationConfirmed: false,
        code: TERMINAL_ERROR_CODES.SPAWN_FAILED,
      };
    }
    return { ok: true, killed: true, terminationConfirmed: true };
  }

  hasSession() {
    return this._sessions.size > 0;
  }

  // Coordinator participant signal; same ownership state as hasSession().
  isRunning() {
    return this._sessions.size > 0;
  }

  // Live = registered, not settled and not being terminated.
  _liveSessions() {
    return [...this._sessions.values()]
      .filter((session) => !session.settled && !session.terminationPromise)
      .sort((a, b) => a.slot - b.slot);
  }

  liveTerminals() {
    return this._liveSessions().map((session) => ({
      slot: session.slot, session_id: session.id, last_output_at: session.lastOutputAt,
    }));
  }

  // readTail({ slot?, lines? }): slot 1..MAX_SESSIONS, or omitted/null for the live slot
  // with the most recent output (none yet: the lowest live slot).
  readTail({ slot = null, lines } = {}) {
    if (slot != null && !(Number.isInteger(slot) && slot >= 1 && slot <= MAX_SESSIONS)) {
      return { ok: false, reason: 'invalid_input' };
    }
    const live = this._liveSessions();
    const session = slot == null
      ? live.reduce((best, s) => (!best || s.outputSeq > best.outputSeq ? s : best), null)
      : live.find((s) => s.slot === slot);
    if (!session) return { ok: false, reason: 'no_terminal' };
    const tail = session.tail ? session.tail.read({ lines }) : { lines: [], truncated: session.tailFailed };
    return {
      ok: true, slot: session.slot, session_id: session.id, lines: tail.lines, truncated: tail.truncated,
      running: true, last_output_at: session.lastOutputAt,
    };
  }

  // Window close / app shutdown (will-quit guard): never orphan a pty, never throw.
  dispose() {
    this._disposed = true;
    for (const session of this._sessions.values()) this._dropTail(session);
    if (!this._disposePromise) {
      this._disposePromise = (async () => {
        if (this._sessions.size === 0) return { disposed: true, terminationConfirmed: true };
        const unconfirmed = await this._terminateAll();
        if (unconfirmed.length === 0) {
          return { disposed: true, terminationConfirmed: true };
        }
        const result = {
          disposed: false,
          sessionId: unconfirmed[0].id,
          terminationConfirmed: false,
          code: TERMINAL_ERROR_CODES.SPAWN_FAILED,
        };
        if (unconfirmed.length > 1) result.sessionIds = unconfirmed.map((session) => session.id);
        return result;
      })();
      void this._disposePromise.then((result) => {
        if (!result.disposed) this._disposePromise = null;
      });
    }
    return this._disposePromise;
  }
}

module.exports = {
  MAX_SESSIONS,
  MAX_WRITE_BYTES,
  WorkspacePtyService,
};
