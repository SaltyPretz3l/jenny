'use strict';
// new-test-file: row 286 slice A, a new surface (the web for helpers that only read: who gets it, and that it goes
// away while a helper runs).

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { idleChat, inference, launchArgs, launchRunning, reply, spawnHelper, startOf } = require('../helpers/subagent-idle-chat');
const { fixture } = require('../helpers/session-runtime-children-fixture');
const { projectRoot, reasonOf, specialistText, specialists, toolCall } = require('../helpers/specialist-chat');
const { helperWebTools } = require('../../services/session-runtime/helper-web');
const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');

function allowWeb(h) {
  h.service.featureFlags.subagent_web = true;
  h.state = { tools: { web: true } };
  h.chatUi = {};
  h.service.configService = { ...h.service.configService, getState: () => h.state, getChatUiState: () => h.chatUi };
}
async function chat(t, change = () => {}, files = {}) {
  const root = projectRoot(t);
  const h = specialists(await idleChat(t, { project: { root, runMode: 'ask', worktrees: false } }), root, files);
  allowWeb(h);
  change(h);
  return h;
}
function sent({ request }) {
  const params = { execution_context: {} };
  applyRuntimeChildSendFields(params, request.runtimeExecutionAuthority, request.runtimeOperationGateway, null, false);
  return params;
}
const search = (entry) => reasonOf(toolCall(entry, 'web_search', { query: 'x' }));
const fetchPage = (entry) => reasonOf(toolCall(entry, 'fetch_url', { url: 'https://example.com' }));

test('a helper that only reads may use the web its chat has, plain or as a built-in specialist', async (t) => {
  for (const patch of [{}, { specialist: 'builtin.explore' }]) {
    const h = await chat(t);
    const { entry, work } = await launchRunning(h, patch);
    assert.equal(sent(entry).runtime_helper_web, true, JSON.stringify(patch));
    assert.deepEqual([search(entry), fetchPage(entry)], ['granted', 'granted'], JSON.stringify(patch));
    // The stored record is what a follow-up is compared with, so it does not name the web.
    assert.equal(work.input.request.runtimeHelperSpecialist?.tools.includes('web_search') || false, false);
  }
});

test('it is not offered past the flag, the setting, Force local, the chat or the app\'s own web switch', async (t) => {
  const prefs = (h, value) => h.service.sessionStore.setSessionPreferences(h.sessionId, value);
  for (const [name, off] of Object.entries({
    flag: (h) => { h.service.featureFlags.subagent_web = false; },
    setting: (h) => { h.chatUi = { helpersWeb: false }; },
    app: (h) => { h.state = { tools: { web: false } }; },
    'force local': (h) => { h.service.offlineIntelligenceService = { getMode: () => 'local_only' }; },
    chat: (h) => prefs(h, { tool_category_overrides: { web: false } }),
    lockdown: (h) => { h.service.featureFlags.session_offline_lockdown = true; prefs(h, { lockdown: true }); },
    hosted: (h) => { h.service.hostMode = 'server'; },
  })) {
    const h = await chat(t);
    const { entry } = await launchRunning(h);
    off(h);
    // The same check answers the offer and every call, so a switch turned off reaches a helper that is running.
    assert.notEqual(search(entry), 'granted', name);
    assert.notEqual(fetchPage(entry), 'granted', name);
    assert.equal(reasonOf(toolCall(entry, 'read_file', { path: 'a.md' })), 'granted', name);
  }
  const h = await chat(t, (host) => { host.chatUi = { helpersWeb: false }; });
  const { entry } = await launchRunning(h);
  assert.equal('runtime_helper_web' in sent(entry), false);
});

test('an owner\'s specialist gets only what its file names', async (t) => {
  const files = { quiet: specialistText('mode: read'), named: specialistText('tools: [read_file, web_search]') };
  const quiet = await launchRunning(await chat(t, undefined, files), { specialist: 'project.quiet' });
  assert.equal('runtime_helper_web' in sent(quiet.entry), false);
  assert.equal(search(quiet.entry), 'tool_disabled');
  const named = await launchRunning(await chat(t, undefined, files), { specialist: 'project.named' });
  assert.equal('runtime_helper_web' in sent(named.entry), false);
  assert.deepEqual([search(named.entry), fetchPage(named.entry)], ['granted', 'tool_disabled']);
});

test('one tool the chat took away stays away, and a helper Jenny starts gets the web too', async (t) => {
  const h = await fixture(t, { turn: true });
  allowWeb(h);
  inference(h.starts[0], 'parent'); inference(h.starts[0], 'parent', 'settle');
  const { entry } = await spawnHelper(h);
  assert.equal(sent(entry).runtime_helper_web, true);
  const left = (toolPreferences) => helperWebTools(h.service, { ...entry.request, toolPreferences });
  assert.deepEqual(left(null), ['fetch_url', 'web_search']);
  assert.deepEqual(left({ disabled_tools: ['fetch_url'] }), ['web_search']);
  assert.deepEqual(left({ enabled_tools: ['read_file', 'fetch_url'] }), ['fetch_url']);
  assert.deepEqual(left({ disabled_tool_families: ['web'] }), []);
});

test('a helper from before this change is still followed up with its own transcript, and then has the web', async (t) => {
  for (const patch of [{}, { specialist: 'builtin.explore' }]) {
    const h = await chat(t, (host) => { host.service.featureFlags.subagent_web = false; });
    const first = await launchRunning(h, patch);
    assert.equal('runtime_helper_web' in sent(first.entry), false);
    reply(h, first.work, 'Found it.');
    first.entry.complete();
    await waitFor(() => h.runtime.store.get(first.work.work_id).status === 'completed', () => JSON.stringify(h.logs.slice(-5)));
    h.service.featureFlags.subagent_web = true;
    const next = await h.control.resumeHelper({ sessionId: h.sessionId, helperSessionId: first.work.session_id,
      resumeId: 'resume_0001', text: 'And the docs?', mode: 'auto' });
    assert.equal(next.mode, 'exact', JSON.stringify(next));
    assert.equal(next.ok, true, JSON.stringify(next));
    await waitFor(() => startOf(h, next.helperSessionId), () => JSON.stringify(h.logs.slice(-5)));
    assert.equal(sent(startOf(h, next.helperSessionId)).runtime_helper_web, true, JSON.stringify(patch));
  }
});

test('a built-in specialist queued while the web was off is told of it only if its calls go through', async (t) => {
  const h = await chat(t, (host) => { host.chatUi = { helpersWeb: false }; });
  const first = await launchRunning(h); // holds the one local slot
  const queued = await h.control.launchHelper(launchArgs(h, { specialist: 'builtin.explore', launchId: 'launch_0002' }));
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(startOf(h, queued.helperSessionId), undefined, 'still waiting');
  h.chatUi = {};
  first.entry.complete();
  await waitFor(() => startOf(h, queued.helperSessionId), () => JSON.stringify(h.logs.slice(-5)));
  const entry = startOf(h, queued.helperSessionId);
  assert.equal(sent(entry).runtime_helper_web, true);
  assert.deepEqual([search(entry), fetchPage(entry)], ['granted', 'granted']);
});

test('a helper that edits files never gets the web', async (t) => {
  const h = await chat(t);
  const { entry } = await launchRunning(h, { mode: 'write', confirmedShared: true, sharedFolder: h.root });
  assert.ok(sent(entry).runtime_helper_write);
  assert.equal('runtime_helper_web' in sent(entry), false);
  assert.notEqual(search(entry), 'granted');
});
