'use strict';

// One terminal a phone, with Full control and its check (row 277, G20): the desktop's own shell service, started in the
// folder of a chat or a project. It is a program running as the owner, so the private-file list does not bind it; the
// passkey, the hour and the PC's notice do.
//
// It ends by itself when the hour of the check ends, when the phone is removed or signs out, when Remote Control stops,
// when the owner turns project files off, when a chat or project it was opened for is locked down, archived, deleted or
// moved to another folder, and once the phone has asked nothing of it for ten minutes. The PC sees "opened a terminal" with a button that ends it.
//
// Output waits here in a bounded text and the phone asks for what follows the last character it has; an ask with nothing
// new waits a while. It never goes through the event stream, which every paired phone hears.
const crypto = require('node:crypto');
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');

const COLS = 80;
const ROWS = 24;

function createRemoteTerminalAdapter({
  backendService,
  files,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  createShell = (options) => new (require('../workspace-pty-service').WorkspacePtyService)(options),
} = {}) {
  if (!backendService || !files) throw new TypeError('the terminal adapter needs the backend and the files');
  const terminals = new Map(); // device id -> terminal
  const ending = new Set(); // shells told to end that have not yet
  let ticking = null;
  let disposed = false;

  // JB-481: every chat or project the terminal was taken up from must still be open to a phone and name its folder.
  function requireStill(terminal) {
    for (const target of terminal.targets.values()) {
      files.requireOpen(target);
      if (files.folderOf(target).root !== terminal.root) throw remoteError('not_found', 'terminal_ended');
    }
  }

  function isStill(terminal) {
    try { requireStill(terminal); return true; } catch { return false; }
  }

  function takenUpFrom(terminal, params) {
    const target = params.session_id !== undefined ? { session_id: params.session_id } : { project_id: params.project_id };
    terminal.targets.set(JSON.stringify(target), target);
  }

  function tick() {
    ticking = null;
    for (const terminal of [...terminals.values()]) {
      if (terminal.ended) { if (now() - terminal.askedAt >= REMOTE_LIMITS.TERMINAL_IDLE_MS) terminals.delete(terminal.deviceId); }
      else if (!terminal.holdsCheck()) end(terminal, 'hour');
      else if (!isStill(terminal)) end(terminal, 'off');
      else if (now() - terminal.askedAt >= REMOTE_LIMITS.TERMINAL_IDLE_MS) end(terminal, 'idle');
    }
    follow();
  }

  function follow() {
    if (ticking || !terminals.size) return;
    ticking = setTimer(tick, REMOTE_LIMITS.TERMINAL_TICK_MS);
    ticking?.unref?.();
  }

  function wake(terminal) {
    const waiting = [...terminal.waiting];
    terminal.waiting.clear();
    for (const go of waiting) go();
  }

  // `reason` is why it ended: 'exit' by itself, else what ended it. Its last output can still be read.
  function end(terminal, reason, exitCode = null) {
    if (terminal.ended) return;
    terminal.ended = reason;
    terminal.exitCode = exitCode;
    terminal.release();
    const gone = Promise.resolve(terminal.shell.dispose()).catch(() => {}).finally(() => ending.delete(gone));
    ending.add(gone);
    wake(terminal);
  }

  function heard(terminal, data) {
    terminal.text += data;
    const extra = terminal.text.length - REMOTE_LIMITS.TERMINAL_TEXT_MAX;
    // Cut now and then, not at every piece: a cut copies the whole text.
    if (extra > REMOTE_LIMITS.TERMINAL_READ_MAX) {
      terminal.text = terminal.text.slice(extra);
      terminal.from += extra;
    }
    wake(terminal);
  }

  // The owner may have taken the folder away since it was opened.
  function requireFiles(terminal) {
    try { requireStill(terminal); } catch (err) { end(terminal, 'off'); throw err; }
  }

  function mine(actor, params) {
    const terminal = terminals.get(actor.device_id);
    if (!terminal || terminal.id !== params.terminal_id) throw remoteError('not_found', 'terminal');
    requireFiles(terminal);
    terminal.askedAt = now();
    return terminal;
  }

  function live(actor, params) {
    const terminal = mine(actor, params);
    if (terminal.ended) throw remoteError('not_found', 'terminal_ended');
    return terminal;
  }

  const seen = (terminal, resumed) => ({ terminal_id: terminal.id, from: terminal.from, shell: terminal.name, resumed });

  // The phone's terminal of this folder again, or a new one; one of another folder ends first.
  async function open(folder, params, { actor, authority }) {
    const deviceId = actor.device_id;
    const before = terminals.get(deviceId);
    if (before && !before.ended && before.root === folder.root && before.ready && isStill(before)) {
      takenUpFrom(before, params);
      before.askedAt = now();
      await before.shell.resize({ sessionId: before.ptyId, cols: params.cols, rows: params.rows });
      return seen(before, true);
    }
    if (before) end(before, 'replaced');
    if (disposed) throw remoteError('not_reachable', 'terminal');
    const terminal = {
      id: `rterm_${crypto.randomBytes(12).toString('hex')}`, deviceId, root: folder.root, ptyId: '', name: '', text: '', from: 0,
      ended: '', exitCode: null, waiting: new Set(), askedAt: now(), repliedAt: 0, ready: false, release: () => {}, holdsCheck: () => authority.holdsCheck(),
      targets: new Map(),
    };
    takenUpFrom(terminal, params);
    terminal.shell = createShell({
      configService: { getToolsWorkspaceRoot: () => folder.root },
      execContext: backendService.workspaceToolchain?.execContext || null,
      logger: (level, event, details) => backendService._emitServiceLog?.(level, event, details),
      sendBridgeEvent: (event, payload) => {
        if (event === 'workspacePty.onData') heard(terminal, String(payload?.data ?? ''));
        else if (event === 'workspacePty.onExit') end(terminal, 'exit', Number.isSafeInteger(payload?.exitCode) ? payload.exitCode : null);
      },
    });
    terminals.set(deviceId, terminal);
    follow();
    // Held before it starts, so a phone that is removed meanwhile never has one.
    terminal.release = authority.openedTerminal(() => end(terminal, 'pc'));
    // A quit waits for this too (JB-680). A shell that was ended meanwhile refuses to start.
    const starting = (async () => terminal.shell.spawn({ cols: params.cols || COLS, rows: params.rows || ROWS, slot: 1 }))()
      .catch(() => null) // refused below, like any that did not start
      .finally(() => ending.delete(starting));
    ending.add(starting);
    const started = await starting;
    if (terminal.ended && terminal.ended !== 'exit') throw remoteError('not_found', 'terminal_ended');
    if (started?.ok !== true) {
      end(terminal, 'failed');
      if (terminals.get(deviceId) === terminal) terminals.delete(deviceId);
      throw remoteError('not_reachable', 'terminal');
    }
    // Turned off, or the chat hidden, while it started: nobody could reach it.
    try { requireStill(terminal); } catch (err) { end(terminal, 'off'); throw err; }
    terminal.ptyId = started.sessionId;
    terminal.name = String(started.shell || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').slice(0, 40);
    terminal.ready = true;
    return seen(terminal, false);
  }

  function somethingNew(terminal) {
    return new Promise((resolve) => {
      const timer = setTimer(() => { terminal.waiting.delete(go); resolve(); }, REMOTE_LIMITS.TERMINAL_WAIT_MS);
      const go = () => { clearTimer(timer); resolve(); };
      terminal.waiting.add(go);
    });
  }

  const gapLeft = (terminal) => terminal.repliedAt + REMOTE_LIMITS.TERMINAL_GAP_MS - now();

  async function read(actor, params) {
    const terminal = mine(actor, params);
    const upTo = () => terminal.from + terminal.text.length;
    if (params.after > upTo()) throw remoteError('invalid_request', 'bad_params');
    if (params.after === upTo() && !terminal.ended) {
      // One ask at a time: a newer one, from a page that was loaded again, lets the older go.
      wake(terminal);
      await somethingNew(terminal);
      terminal.askedAt = now();
    }
    // More of what comes in a stream goes in one answer; a full one and the last one do not wait.
    if (!terminal.ended && upTo() - params.after < REMOTE_LIMITS.TERMINAL_READ_MAX && gapLeft(terminal) > 0) {
      await new Promise((resolve) => { setTimer(resolve, gapLeft(terminal)); });
    }
    // Either wait may have been long.
    requireFiles(terminal);
    terminal.repliedAt = now();
    const after = Math.max(params.after, terminal.from);
    let text = terminal.text.slice(after - terminal.from, after - terminal.from + REMOTE_LIMITS.TERMINAL_READ_MAX);
    // Not between the two halves of one character.
    if (text.length > 1 && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    const next = after + text.length;
    return {
      text, next, missed: after > params.after,
      ended: next === upTo() ? terminal.ended : '', exit_code: terminal.exitCode,
    };
  }

  async function write(actor, params) {
    const terminal = live(actor, params);
    if ((await terminal.shell.write({ sessionId: terminal.ptyId, data: params.data }))?.ok !== true) throw remoteError('not_found', 'terminal_ended');
    return {};
  }

  async function resize(actor, params) {
    const terminal = live(actor, params);
    await terminal.shell.resize({ sessionId: terminal.ptyId, cols: params.cols, rows: params.rows });
    return {};
  }

  function close(actor, params) {
    end(mine(actor, params), 'closed');
    return { closed: true };
  }

  return Object.freeze({
    handlers: Object.freeze({
      'terminal.open': files.within(open), 'terminal.read': read, 'terminal.write': write, 'terminal.resize': resize, 'terminal.close': close,
    }),
    dispose() {
      disposed = true;
      if (ticking) clearTimer(ticking);
      ticking = null;
      for (const terminal of terminals.values()) end(terminal, 'stopped');
      terminals.clear();
    },
    // Until every shell has ended, or has had its time to: what one started must not outlive Jenny (JB-645).
    async idle() { await Promise.all(ending); },
  });
}

module.exports = { createRemoteTerminalAdapter };
