'use strict';

// The language-server half of the stand-in helper (fake-toolchain-helper.js): `lsp.open`,
// `lsp.send` and `lsp.close` against a scripted server that lives in this process.
// Test support only, never production code.
//
// The scripted server answers `initialize`, tracks opened documents and publishes one
// diagnostics notification per open or change. Requests named `test/...` make it
// misbehave: `echo`, `spawn` (how it was opened), `docs`, `ask` (asks the client for
// configuration first), `error`, `hang`, `exit` (`{ reason, code }`: the session ends).
// A server opened with the argument `no-init` ends before it answers `initialize`; one
// opened with `hang-init` never answers it. One opened with `pull` advertises
// `diagnosticProvider`, publishes nothing and answers `textDocument/diagnostic` instead
// (as TypeScript 7's server does), `unchanged` when the client already has the version.
// One opened with `save` asks to hear about saves (`test/saves` lists the URIs it heard).

function createFakeLsp(send) {
  const sessions = new Map();
  let nextSession = 1;
  let opens = 0;

  function event(name, params) {
    send({ v: 1, event: name, params });
  }

  function toClient(session, message) {
    event('lsp.message', { session: session.id, message: { jsonrpc: '2.0', ...message } });
  }

  function end(session, reason, code = null) {
    if (!sessions.delete(session.id)) return;
    event('lsp.exit', { session: session.id, reason, code, memoryMb: reason === 'memory' ? 4096 : 0 });
  }

  function publish(session, uri) {
    if (session.spec.args.includes('pull')) return;
    const doc = session.docs.get(uri);
    toClient(session, { method: 'textDocument/publishDiagnostics', params: { uri, version: doc.version, diagnostics: [] } });
  }

  function onNotification(session, method, params) {
    if (method === 'textDocument/didOpen') {
      const { uri, version, text, languageId } = params.textDocument;
      session.docs.set(uri, { version, text, languageId });
      publish(session, uri);
    } else if (method === 'textDocument/didChange') {
      const doc = session.docs.get(params.textDocument.uri);
      if (!doc) return;
      doc.version = params.textDocument.version;
      doc.text = params.contentChanges[0].text;
      publish(session, params.textDocument.uri);
    } else if (method === 'textDocument/didClose') {
      session.docs.delete(params.textDocument.uri);
    } else if (method === 'textDocument/didSave') {
      (session.saves ||= []).push(params.textDocument.uri);
    } else if (method === '$/cancelRequest') {
      toClient(session, { method: 'test/cancelled', params: { id: params.id } });
    } else if (method === 'initialized') {
      session.initialized = true;
    }
  }

  function onRequest(session, id, method, params) {
    const answer = (result) => toClient(session, { id, result });
    switch (method) {
      case 'initialize':
        if (session.spec.args.includes('no-init')) return end(session, 'crashed', 1);
        if (session.spec.args.includes('hang-init')) return undefined;
        session.init = params;
        if (session.spec.args.includes('pull')) return answer({ capabilities: { textDocumentSync: 1, diagnosticProvider: { interFileDependencies: true } } });
        if (session.spec.args.includes('save')) return answer({ capabilities: { textDocumentSync: { openClose: true, change: 1, save: { includeText: false } } } });
        return answer({ capabilities: { textDocumentSync: 1, hoverProvider: true } });
      case 'textDocument/diagnostic': {
        const doc = session.docs.get(params.textDocument.uri);
        session.pulled = (session.pulled || 0) + 1;
        if (!doc) return toClient(session, { id, error: { code: -32602, message: 'not open' } });
        const resultId = `r${doc.version}`;
        if (params.previousResultId === resultId) return answer({ kind: 'unchanged', resultId });
        return answer({ kind: 'full', resultId, items: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: `v${doc.version}` }] });
      }
      case 'test/pulled': return answer(session.pulled || 0);
      case 'test/saves': return answer(session.saves || []);
      case 'test/echo': return answer(params);
      case 'test/spawn': return answer({ ...session.spec, env: Object.keys(session.spec.env || {}), opens, init: session.init, initialized: session.initialized });
      case 'test/docs':
        return answer([...session.docs].map(([uri, doc]) => ({ uri, version: doc.version, text: doc.text, languageId: doc.languageId })));
      case 'test/ask':
        session.asked = id;
        return toClient(session, { id: 'srv-1', method: params.method || 'workspace/configuration', params: params.params || { items: [{ section: 'a.b' }, {}] } });
      case 'test/error': return toClient(session, { id, error: { code: -32000, message: 'no' } });
      case 'test/hang': return undefined;
      case 'test/exit': return end(session, params.reason, params.code ?? null);
      default: return toClient(session, { id, error: { code: -32601, message: 'unknown' } });
    }
  }

  function onMessage(session, message) {
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) onRequest(session, message.id, message.method, message.params);
      else onNotification(session, message.method, message.params);
    } else if (message.id === 'srv-1' && session.asked !== undefined) {
      // The client's answer to `test/ask`: hand it back as that request's result.
      const asked = session.asked;
      session.asked = undefined;
      toClient(session, { id: asked, result: { answer: message.result ?? null, error: message.error ?? null } });
    }
  }

  /** The reply to one `lsp.*` request: `{ result }` or `{ error: code }`. */
  function handle(method, params) {
    if (method === 'lsp.open') {
      if (params.program === 'missing') return { error: 'spawn_failed' };
      for (const session of sessions.values()) {
        if (session.spec.root === params.root && session.spec.language === params.language) {
          return { result: { session: session.id, pid: 4242, existing: true } };
        }
      }
      opens += 1;
      const session = { id: `s${nextSession}`, spec: { ...params, args: params.args || [] }, docs: new Map() };
      nextSession += 1;
      sessions.set(session.id, session);
      return { result: { session: session.id, pid: 4242, existing: false } };
    }
    const session = sessions.get(params.session);
    if (!session) return { error: 'unknown_session' };
    if (method === 'lsp.close') {
      end(session, 'closed', 0);
      return { result: {} };
    }
    // The reply first, as the real helper does; the server's own output follows it.
    setImmediate(() => onMessage(session, params.message));
    return { result: {} };
  }

  return { handle };
}

module.exports = { createFakeLsp };
