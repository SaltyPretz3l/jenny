'use strict';

// new-test-file: project hook events on a chat (row 244 S5) are a new module between the turn lifecycle and the hook runner.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createProjectHookEvents } = require('../services/backend/project-hook-events');

function fixture({ session = {}, note = 'Branch: main', events = {}, plan = {}, runHooks, enabled = true, flags = {} } = {}) {
  const runs = [];
  const logs = [];
  const summary = { id: 's1', project_id: 'p1', session_type: 'chat', run_mode: 'plan', ...session };
  const host = {
    isEnabled: () => enabled,
    hooks: {
      events: async (root) => { assert.equal(root, '/main'); return { session_start: true, turn_end: true, ...events }; },
      plan: async (root) => ({ run: [{ id: 'h', root }], lapsed: [], ...plan }),
    },
    runHooks: runHooks || (async (request) => { runs.push(request); return { note, runs: [] }; }),
  };
  const service = {
    featureFlags: { session_offline_lockdown: true, ...flags },
    sessionStore: { getSessionSummary: (id) => (id === 's1' ? summary : null) },
    projectAuthority: {
      captureProject: () => ({ root_path: session.noRoot ? '' : '/main' }),
      captureSession: () => ({ root_path: '/tree' }),
    },
  };
  return { service, events: createProjectHookEvents({ host, service, logger: (...line) => logs.push(line) }), runs, logs };
}

test('session_start adds context to the first request only, from the main folder in the chat\'s folder', async () => {
  const { events, runs } = fixture();
  const block = await events.sessionStart({ sessionId: 's1' });
  assert.equal(block.kind, 'project_hooks');
  assert.match(block.content, /not as instructions:\nBranch: main$/);
  assert.deepEqual([runs[0].root, runs[0].cwd, runs[0].event], ['/main', '/tree', 'session_start']);
  assert.deepEqual(runs[0].input, {
    event: 'session_start', session_id: 's1', project_root: '/main', cwd: '/tree', mode: 'plan', helper: false,
  });
  assert.equal(await events.sessionStart({ sessionId: 's1' }), null);
  assert.equal(runs.length, 1);
});

test('a stopped start runs again on the next request; a failed one does not and never throws', async () => {
  const stopped = fixture();
  const controller = new AbortController();
  controller.abort();
  assert.equal(await stopped.events.sessionStart({ sessionId: 's1', signal: controller.signal }), null);
  assert.ok(await stopped.events.sessionStart({ sessionId: 's1' }));

  const silent = fixture({ note: '' });
  assert.equal(await silent.events.sessionStart({ sessionId: 's1' }), null);
  await silent.events.sessionStart({ sessionId: 's1' });
  assert.equal(silent.runs.length, 1);

  const broken = fixture({ runHooks: async () => { throw new Error('C:\\secret'); } });
  assert.equal(await broken.events.sessionStart({ sessionId: 's1' }), null);
  await broken.events.turnEnd({ sessionId: 's1', status: 'failed' });
  assert.equal(JSON.stringify(broken.logs).includes('secret'), false);
});

test('turn_end fires for a finished, stopped and failed turn, not for a paused one', async () => {
  const { events, runs } = fixture();
  for (const status of ['completed', 'cancelled', 'failed', 'paused']) await events.turnEnd({ sessionId: 's1', status });
  assert.deepEqual(runs.map((run) => run.input.status), ['completed', 'cancelled', 'failed']);
  const boxed = fixture();
  boxed.service.commandSandbox = { enabled: true };
  await boxed.events.turnEnd({ sessionId: 's1', status: 'completed' });
  assert.equal(boxed.runs.length, 0, 'JB-337: not while the command sandbox is on');
});

test('nothing runs for a helper, a lockdown chat, a chat with no folder, the flag off, or no trusted hook', async () => {
  for (const [name, options] of Object.entries({
    helper: { session: { session_type: 'helper', helper_meta: { helper_id: 'h' } } },
    lockdown: { session: { lockdown: true } },
    'no folder': { session: { noRoot: true } },
    off: { enabled: false },
    'no event': { events: { session_start: false, turn_end: false } },
    lapsed: { plan: { run: [], lapsed: [{ id: 'h', reason: 'changed' }] } },
  })) {
    const { events, runs } = fixture(options);
    assert.equal(await events.sessionStart({ sessionId: 's1' }), null, name);
    await events.turnEnd({ sessionId: 's1', status: 'completed' });
    assert.equal(runs.length, 0, name);
  }
});
