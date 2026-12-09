'use strict';

// new-test-file: new surface (row 224 C8c): which turns are offered the `lsp` tool.

const test = require('node:test');
const assert = require('node:assert/strict');

const { lspToolOffered, withLspToolGate } = require('../services/backend/lsp-tool-gate');
const { managedToolPreferenceInput } = require('../services/backend/managed-sidecar-chat-helpers');

function serviceFor({ roots = { s1: 'C:\\work\\app' }, allowed = ['C:\\work\\app'], offered } = {}) {
  const asked = [];
  return {
    asked,
    projectAuthority: {
      captureSession(sessionId) {
        if (!Object.hasOwn(roots, sessionId)) throw new Error('session_not_found');
        return { project_id: 'p1', root_path: roots[sessionId] };
      },
    },
    workspaceToolchain: offered === null ? undefined : {
      lspToolOffered: offered || ((root) => { asked.push(root); return allowed.includes(root); }),
    },
  };
}

test('a chat in a project whose language tools are allowed keeps its preferences untouched', () => {
  const service = serviceFor();
  const preferences = { disabled_tools: ['browser'] };
  assert.equal(lspToolOffered(service, { sessionId: 's1' }), true);
  assert.equal(withLspToolGate(service, { sessionId: 's1' }, preferences), preferences);
  assert.deepEqual(service.asked, ['C:\\work\\app', 'C:\\work\\app']);
});

test('a project without the grant has lsp denied for the turn, other denials kept and sorted', () => {
  const service = serviceFor({ allowed: [] });
  const gated = withLspToolGate(service, { sessionId: 's1' }, { disabled_tools: ['verify', 'browser'], enabled_tools: ['read_file'] });
  assert.deepEqual(gated, { disabled_tools: ['browser', 'lsp', 'verify'], enabled_tools: ['read_file'] });
});

test('a worktree chat is asked about its own root, which has no grant', () => {
  const service = serviceFor({ roots: { s2: 'C:\\work\\app-worktrees\\fix' } });
  assert.deepEqual(withLspToolGate(service, { sessionId: 's2' }, null), { disabled_tools: ['lsp'] });
  assert.deepEqual(service.asked, ['C:\\work\\app-worktrees\\fix']);
});

test('anything that cannot be read hides the tool', () => {
  const denied = { disabled_tools: ['lsp'] };
  // no project root (a conversation-only chat)
  assert.deepEqual(withLspToolGate(serviceFor({ roots: { s1: '' } }), { sessionId: 's1' }, {}), denied);
  // an unknown chat
  assert.deepEqual(withLspToolGate(serviceFor(), { sessionId: 'missing' }, {}), denied);
  // no toolchain holder (hosted server, or before the Workspace wiring ran)
  assert.deepEqual(withLspToolGate(serviceFor({ offered: null }), { sessionId: 's1' }, {}), denied);
  // the holder throws, or answers something that is not `true`
  assert.deepEqual(withLspToolGate(serviceFor({ offered: () => { throw new Error('boom'); } }), { sessionId: 's1' }, {}), denied);
  assert.deepEqual(withLspToolGate(serviceFor({ offered: () => 'yes' }), { sessionId: 's1' }, {}), denied);
  assert.deepEqual(withLspToolGate(null, { sessionId: 's1' }, {}), denied);
});

test('a turn that already denies lsp is returned as it was', () => {
  const preferences = { disabled_tools: ['lsp'] };
  assert.equal(withLspToolGate(serviceFor({ allowed: [] }), { sessionId: 's1' }, preferences), preferences);
});

test('the session id falls back to the session object', () => {
  const service = serviceFor();
  assert.equal(lspToolOffered(service, { session: { id: 's1' } }), true);
});

test('a managed turn carries the denial, and the handoff preparation turn is left to its one tool', () => {
  const service = serviceFor({ allowed: [] });
  const turn = managedToolPreferenceInput({}, { service, sessionId: 's1', session: { id: 's1' } });
  assert.ok(turn.disabled_tools.includes('lsp'));
  const preparing = managedToolPreferenceInput({}, { service, sessionId: 's1', handoffPreparation: {} });
  assert.deepEqual(preparing.enabled_tools, ['complete_session_handoff']);
  assert.deepEqual(preparing.disabled_tools, []);
});

test('Docker sandbox mode hides the tool: the bridge would refuse every call', () => {
  const service = { ...serviceFor(), commandSandbox: { enabled: true } };
  assert.equal(lspToolOffered(service, { sessionId: 's1' }), false);
  assert.deepEqual(withLspToolGate(service, { sessionId: 's1' }, {}), { disabled_tools: ['lsp'] });
});
