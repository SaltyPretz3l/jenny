'use strict';

// Row 224 Track C (services/workspace-lsp-host.js): the pull-diagnostics scheduling, kept
// apart so the host stays inside its size limit, and what the helper starts for a server.

const { PULL_KINDS, isPlainObject } = require('./workspace-lsp-protocol');

/**
 * @param {object} deps
 * @param {(session: object, method: string, params: object) => Promise<{ok: boolean, result?: any}>} deps.rpc one request to the session's server
 * @param {(payload: object) => void} deps.emit hands a notification on to the host's listeners
 */
function createDiagnosticPuller({ rpc, emit }) {
  // A server that advertises `diagnosticProvider` answers diagnostics on request
  // (TypeScript 7 pushes none). One request per document at a time; a change while one
  // runs asks again once it ends. The answer is handed on as a pushed one would be.
  function pullsDiagnostics(session) {
    return Boolean(session.capabilities?.diagnosticProvider);
  }

  function schedulePull(session, doc) {
    if (!pullsDiagnostics(session) || session.state !== 'ready') return;
    const pull = session.pulls.get(doc.uri) || { running: false, again: false, resultId: null };
    session.pulls.set(doc.uri, pull);
    if (pull.running) { pull.again = true; return; }
    pull.running = true;
    void (async () => {
      try {
        do {
          pull.again = false;
          const generation = session.generation;
          const version = doc.version;
          const params = { textDocument: { uri: doc.uri } };
          if (pull.resultId) params.previousResultId = pull.resultId;
          const answer = await rpc(session, 'textDocument/diagnostic', params);
          // A restart or a closed document makes the answer stale.
          if (!answer.ok || session.generation !== generation || session.docs.get(doc.key) !== doc) continue;
          const report = answer.result;
          if (!isPlainObject(report) || !PULL_KINDS.has(report.kind)) continue;
          pull.resultId = typeof report.resultId === 'string' ? report.resultId.slice(0, 256) : null;
          if (report.kind === 'unchanged') continue;
          const diagnostics = Array.isArray(report.items) ? report.items : [];
          emit({ type: 'notification', root: session.root, language: session.language, method: 'textDocument/publishDiagnostics', params: { uri: doc.uri, version, diagnostics } });
        } while (pull.again && session.state === 'ready');
      } finally {
        pull.running = false;
      }
    })();
  }

  return { schedulePull };
}

// What the helper starts: the server itself, or (in an open dev container) the container
// tools' command that runs it there.
function launchFor(tools, server, env) {
  if (!tools) return { program: server.program, args: server.args, env };
  const wrapped = tools.wrapSpawn(server.program, server.args);
  if (typeof wrapped?.file !== 'string' || !Array.isArray(wrapped.args)) throw Object.assign(new Error('start_failed'), { code: 'start_failed' });
  return { program: wrapped.file, args: wrapped.args, env };
}

module.exports = { createDiagnosticPuller, launchFor };
