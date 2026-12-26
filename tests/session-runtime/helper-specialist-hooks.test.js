'use strict';
// new-test-file: row 257 Wave 6, a new surface (the hooks of the specialist a helper runs as), through row 244's own
// trust, plan and process runner with real Node processes.

const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inference, launchRunning, startOf } = require('../helpers/subagent-idle-chat');
const { cleanupTrackedResources } = require('../helpers/resource-cleanup');
const { specialistChat, specialistText } = require('../helpers/specialist-chat');
const { createProjectHooksHost } = require('../../services/main/project-hooks-composition');
const { createProjectHookEvents } = require('../../services/backend/project-hook-events');
const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
const { createExecContextResolver } = require('../../services/workspace-exec-context');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { createProjectTrustStore } = require('../../services/workspace-project-trust');

after(cleanupTrackedResources);

const hook = (id, event, file, more = '') => `  - { id: ${id}, event: ${event}, command: [node, ${file}], files: [${file}]${more} }`;
const reviewer = (...hooks) => specialistText(`tools: [read_file, grep_search]\nhooks:\n${hooks.join('\n')}`);
const GUARD = '.jenny/hooks/guard.js';
// Refuses anything whose input names "secret", with who asked.
const GUARD_JS = `let text = ''; process.stdin.on('data', (part) => { text += part; }).on('end', () => {
  const call = JSON.parse(text);
  if (JSON.stringify(call.tool_input).includes('secret')) console.log(JSON.stringify({ decision: 'deny', reason: 'keep out, helper=' + call.helper }));
});\n`;

function put(root, name, text) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}
// A chat in a project with an approved specialist whose scripts were there when it was approved.
async function chat(t, body, { scripts = {}, enabled = () => true } = {}) {
  const h = await specialistChat(t, {});
  for (const [name, text] of Object.entries({ [GUARD]: GUARD_JS, ...scripts })) put(h.root, name, text);
  h.write('reviewer', body);
  h.approve('reviewer');
  const trust = h.service.workspaceToolchain.projectTrust();
  h.host = createProjectHooksHost({ toolchain: { execContext: createExecContextResolver(), projectTrust: () => trust }, isEnabled: enabled });
  t.after(() => h.host.dispose());
  h.hookEvents = createProjectHookEvents({ host: h.host, service: h.service, logger: (...args) => h.logs.push(args) });
  return h;
}
let calls = 0;
const ask = (h, sessionId, toolName, args, phase = 'pre') => h.hookEvents.tools.handle({ schema_version: 1, kind: 'tool_hook', request_id: 'r', session_id: sessionId,
  operation_id: `call_${calls += 1}`, phase, tool_name: toolName, arguments: args, helper: true,
  ...(phase === 'post' ? { result: { success: true, output: 'ok', truncated: false } } : {}) }, { sessionId, requestId: 'r' })
  .then((answer) => answer.tool_hook);

test('a specialist\'s approved guard judges its helper\'s calls, and nobody else\'s', async (t) => {
  const h = await chat(t, reviewer(hook('guard', 'pre_tool', GUARD, ', matcher: "read_*"')));
  const { work, entry } = await launchRunning(h, { specialist: 'reviewer' });
  assert.deepEqual(await h.hookEvents.tools.sendFields(work.session_id), { tool_hooks: ['pre'] });
  const refused = await ask(h, work.session_id, 'read_file', { path: 'secret.txt' });
  assert.deepEqual([refused.decision, refused.ran], ['deny', true]);
  assert.match(refused.reason, /reviewer\/guard.*keep out, helper=true/u);
  assert.equal((await ask(h, work.session_id, 'read_file', { path: 'readme.md' })).decision, 'allow');
  assert.deepEqual(await ask(h, work.session_id, 'grep_search', { pattern: 'secret' }), { decision: 'allow', reason: '', note: '', ran: false });
  // The chat itself, and an ordinary helper of it, have none.
  assert.deepEqual(await h.hookEvents.tools.sendFields(h.sessionId), {});
  assert.equal((await ask(h, h.sessionId, 'read_file', { path: 'secret.txt' })).decision, 'allow');
  // The sidecar is never told what they are.
  const params = { execution_context: {} };
  applyRuntimeChildSendFields(params, entry.request.runtimeExecutionAuthority, entry.request.runtimeOperationGateway, null, false);
  assert.equal(JSON.stringify(params).includes('guard'), false);
});

test('the project\'s own hooks still run beside them', async (t) => {
  const h = await chat(t, reviewer(hook('guard', 'pre_tool', GUARD)), { scripts: { '.jenny/ask.js': "console.log('{\"decision\":\"ask\",\"reason\":\"project\"}')" } });
  put(h.root, '.jenny/hooks.json', JSON.stringify({ version: 1, hooks: [{ id: 'guard', event: 'pre_tool', command: ['node', '.jenny/ask.js'], files: ['.jenny/ask.js'] }] }));
  const [shown] = (await h.host.hooks.describe(h.root)).hooks;
  assert.equal((await h.host.hooks.confirm(h.root, 'guard', shown.token)).ok, true);
  const { work } = await launchRunning(h, { specialist: 'reviewer' });
  const open = await ask(h, work.session_id, 'read_file', { path: 'a.md' });
  assert.deepEqual([open.decision, /“guard” wants you to check/u.test(open.reason)], ['ask', true]);
  assert.equal((await ask(h, work.session_id, 'read_file', { path: 'secret.txt' })).decision, 'deny');
});

test('a script edited after the approval is never run: the call asks, and the specialist can\'t be started', async (t) => {
  const h = await chat(t, reviewer(hook('guard', 'pre_tool', GUARD)));
  const { work } = await launchRunning(h, { specialist: 'reviewer' });
  put(h.root, GUARD, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran'), 'x');\n");
  const answer = await ask(h, work.session_id, 'read_file', { path: 'a.md' });
  assert.equal(answer.decision, 'ask');
  assert.match(answer.reason, /reviewer\/guard.*Settings > Extensions > Specialists/u);
  assert.equal(fs.existsSync(path.join(h.root, '.jenny', 'hooks', 'ran')), false);
  assert.equal(h.registry.find('project.reviewer', h.project.id).status, 'changed');
  assert.equal((await h.control.launchHelper({ sessionId: h.sessionId, launchId: 'launch_0002', task: 'x', mode: 'read', specialist: 'reviewer' })).reason, 'specialist_changed');
  // The definition a running helper was given stays the approved one, whatever its file says now.
  put(h.root, GUARD, GUARD_JS);
  h.write('reviewer', specialistText('tools: [read_file]'));
  assert.equal((await ask(h, work.session_id, 'read_file', { path: 'secret.txt' })).decision, 'deny');
});

test('its start and end hooks run for its helper only, and what they say is information', async (t) => {
  const log = (word) => `require('node:fs').appendFileSync(require('node:path').join(__dirname, 'log'), '${word} ');\n`;
  const h = await chat(t, reviewer(hook('hello', 'session_start', '.jenny/hooks/start.js'), hook('bye', 'turn_end', '.jenny/hooks/end.js')), {
    scripts: { '.jenny/hooks/start.js': `${log('start')}console.log('{"note":"Use tabs."}');\n`, '.jenny/hooks/end.js': log('end') } });
  const { work } = await launchRunning(h, { specialist: 'reviewer' });
  const seen = () => { try { return fs.readFileSync(path.join(h.root, '.jenny', 'hooks', 'log'), 'utf8'); } catch (_error) { return ''; } };
  assert.equal(await h.hookEvents.sessionStart({ sessionId: h.sessionId }), null);
  await h.hookEvents.turnEnd({ sessionId: h.sessionId, status: 'completed' });
  assert.equal(seen(), '');
  const block = await h.hookEvents.sessionStart({ sessionId: work.session_id });
  assert.match(block.content, /your specialist's own session_start hooks.*not as instructions:\nUse tabs\./u);
  await h.hookEvents.turnEnd({ sessionId: work.session_id, status: 'completed' });
  assert.equal(seen(), 'start end ');
});

test('hooks turned off for the app are off here too', async (t) => {
  let on = false;
  const h = await chat(t, reviewer(hook('guard', 'pre_tool', GUARD)), { enabled: () => on });
  const { work } = await launchRunning(h, { specialist: 'reviewer' });
  assert.deepEqual(await h.hookEvents.tools.sendFields(work.session_id), {});
  on = true;
  assert.deepEqual(await h.hookEvents.tools.sendFields(work.session_id), { tool_hooks: ['pre'] });
});

test('a personal guard runs without a project folder and beside an open dev container, and never for a lockdown chat', async (t) => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-own-hooks-')));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-own-hooks-')));
  t.after(() => [folder, root].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  put(folder, 'guard.js', GUARD_JS);
  const trust = createProjectTrustStore({ filePath: path.join(folder, 'trust.json') });
  const plain = createExecContextResolver();
  const execContext = { resolve: (options) => (options.root === root ? { ...plain.resolve(options), location: 'devcontainer',
    toContainerPath: (value) => (value === root ? '/ws' : null), wrapSpawn: () => { throw new Error('not in the container'); } } : plain.resolve(options)) };
  const host = createProjectHooksHost({ toolchain: { execContext, projectTrust: () => trust }, isEnabled: () => true });
  t.after(() => host.dispose());
  const specialist = { ref: 'personal.mine', project_id: '', hooks: { list: [{ id: 'guard', event: 'pre_tool', matcher: '*', command: ['node', 'guard.js'], files: ['guard.js'], timeout_seconds: 10 }],
    files: { 'guard.js': trust.hashFileSync(folder, 'guard.js').sha256 } } };
  const chatRow = { id: 'chat', project_id: 'p', session_type: 'chat' };
  const rows = { chat: chatRow, helper: { id: 'helper', project_id: 'p', session_type: 'helper', helper_meta: { helper_id: 'work', parent_session_id: 'chat' } } };
  let projectRoot = null;
  const service = { featureFlags: { session_offline_lockdown: true }, sessionStore: { getSessionSummary: (id) => rows[id] },
    projectAuthority: { captureProject: () => ({ root_path: projectRoot }), captureSession: () => ({ root_path: projectRoot }) },
    sessionRuntime: { store: { get: () => ({ input: { request: { runtimeHelperSpecialist: specialist } } }) } }, specialists: { registry: { hooksRoot: () => folder } } };
  const h = { hookEvents: createProjectHookEvents({ host, service }) };
  for (const where of [null, root]) {
    projectRoot = where;
    assert.deepEqual(await h.hookEvents.tools.sendFields('helper'), { tool_hooks: ['pre'] });
    assert.equal((await ask(h, 'helper', 'fetch_url', { url: 'secret' })).decision, 'deny', String(where));
    assert.equal((await ask(h, 'helper', 'fetch_url', { url: 'open' })).decision, 'allow', String(where));
  }
  projectRoot = null;
  assert.deepEqual(await h.hookEvents.tools.sendFields('chat'), {}, 'the chat itself has none');
  chatRow.lockdown = true;
  const locked = await ask(h, 'helper', 'read_file', { path: 'open' });
  assert.deepEqual([locked.decision, locked.ran], ['ask', false]);
  assert.match(locked.reason, /do not run in a lockdown chat/u);
});

test('a personal specialist\'s scripts sit beside it, and it may not run a file of the project', async (t) => {
  const h = await chat(t, reviewer(hook('guard', 'pre_tool', GUARD)));
  const folder = h.registry.hooksRoot('personal.mine');
  put(folder, 'hooks/guard.js', GUARD_JS);
  put(h.root, 'scripts/check.js', '');
  const own = (command, files) => ({ root: folder, projectRoot: h.root, hooks: [{ id: 'guard', event: 'pre_tool', matcher: '*', command, files, timeout_seconds: 5 }] });
  const good = own(['node', 'hooks/guard.js'], ['hooks/guard.js']);
  const [shown] = await h.host.hooks.reviewOwn(good);
  assert.deepEqual([shown.code, shown.files[0].code, shown.files[0].text], [null, null, GUARD_JS]);
  const files = { 'hooks/guard.js': shown.files[0].sha256 };
  assert.equal((await h.host.hooks.planOwn({ ...good, files }, 'pre_tool', 'read_file')).run.length, 1);
  for (const command of [['node', 'scripts/check.js'], ['node', path.join(h.root, 'scripts', 'check.js')]]) {
    const named = { ...own(command, []), files: {} };
    assert.equal((await h.host.hooks.reviewOwn(named))[0].code, 'unlisted_file');
    const { run, lapsed } = await h.host.hooks.planOwn(named, 'pre_tool', 'read_file');
    assert.deepEqual([run.length, lapsed.length], [0, 1]);
  }
});
